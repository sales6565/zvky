/* WHAT THE EVENING RULE ACTUALLY COUNTS (Prompt 90 Part C).
 *
 * The rule is expressed as WINDOWS SUBTRACTED from the one function that
 * decides what working hours are, exactly as leave is — so these cases are
 * really asking one thing: does countedMsByDay() receive the right windows, and
 * does it receive none at all while the rule is off.
 *
 * Every instant is injected. Nothing here waits for a clock.
 */
const test = require('node:test');
const assert = require('node:assert');

const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON } = require('./helpers');
const workingTime = require('../src/working-time');
const workSchedule = require('../src/work-schedule');
const presenceSettings = require('../src/presence-settings');
const presence = require('../src/presence');
const dayStatus = require('../src/day-status');

const cfg = config('prescount');
const SKIP = cfg ? false : SKIP_REASON;
const PASSWORD = 'Counted-Rule-1!';

test('the evening rule, as hours', { skip: SKIP }, async (t) => {
  let server; let db; let conn; let me; let DAY;
  const at = (min, day = DAY) => workingTime.instantAt(day, min);

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'pc', WORK_HOURS_SWEEP_MINUTES: '0' });
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'pc', name: 'Owner', email: 'owner@pc.test', password: PASSWORD } });
    const token = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@pc.test', password: PASSWORD } })).body.token;
    me = (await api(server.base, '/auth/me', { token })).body.user;

    const mysql = require('mysql2/promise');
    conn = await mysql.createConnection({
      host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, database: cfg.database });
    db = { query: async (text, params = []) => {
      const values = [];
      const translated = String(text).replace(/\$(\d+)/g, (_, n) => {
        values.push(params[Number(n) - 1]); return '?';
      });
      const [rows] = await conn.query(translated, values.length ? values : params);
      return { rows: Array.isArray(rows) ? rows : [], result: rows };
    } };
    await workSchedule.load(db);
    await presenceSettings.load(db);
    for (let i = 7; i < 21; i += 1) {
      const d = workingTime.istPartsOf(Date.now()).day - i;
      if (workingTime.spansOn(d, workSchedule.trackingWindow()).length) { DAY = d; break; }
    }
    assert.ok(DAY, 'the fixture needs one open day in the past fortnight');
  });

  t.after(async () => {
    if (conn) await conn.end();
    if (server) await stopServer(server);
  });

  /* THE WHOLE CHAIN, not countedSeconds() on hand-made windows: the gatherer is
     the part that has to be right, because every consumer reaches the rule
     through it and through nothing else. */
  const minutes = async (fromMin, toMin, opts = {}) => {
    const a = at(fromMin, opts.day); const b = at(toMin, opts.dayTo || opts.day);
    const windows = await dayStatus.windowsForSpan(db, me.id, a, b);
    return dayStatus.countedSeconds(a, b, { schedule: workSchedule.trackingWindow(), windows }) / 60;
  };
  const clear = () => sql(cfg, 'DELETE FROM user_presence');
  const arm = (extra = {}) => presenceSettings.save(db,
    { enabled: true, effectiveFrom: new Date(at(0) - 7 * 86400000), ...extra }, me.id);
  const disarm = () => presenceSettings.save(db, { enabled: false, effectiveFrom: null }, me.id);
  const presentFor = async (fromMin, toMin, active = true) => {
    for (let m = fromMin; m <= toMin; m += 1) await presence.record(db, me.id, { at: at(m), active });
  };

  /* The studio's own day, in minutes, so the expectations below are arithmetic
     on the schedule rather than numbers somebody typed. */
  let MORNING;
  await t.test('what a day is worth before any of this applies', async () => {
    await disarm();
    await clear();
    MORNING = await minutes(10 * 60, 12 * 60);
    assert.ok(MORNING > 0 && MORNING <= 120, `a two-hour morning, less breaks: ${MORNING}`);
    assert.strictEqual(workSchedule.trackingWindow().dayEnd, workSchedule.rawWindow().dayEnd,
      'and the day ends where the schedule says, with nothing overriding it');
  });

  await t.test('with the rule off, the gatherer hands over nothing extra', async () => {
    await disarm();
    await clear();
    await presentFor(19 * 60 + 10, 19 * 60 + 30);   // stored? no — the rule is off
    assert.deepStrictEqual(await sql(cfg, 'SELECT id FROM user_presence'), []);
    const windows = await dayStatus.windowsForSpan(db, me.id, at(18 * 60), at(20 * 60));
    assert.deepStrictEqual(windows, [],
      'no leave and no evening windows: countedMsByDay() is handed exactly what it always was');
    assert.strictEqual(await minutes(18 * 60 + 30, 19 * 60 + 45), 30,
      'and the answer is the old one — the day ended at 19:00');
  });

  await t.test("the owner's own example: 18:30 to 19:45, present 19:10 to 19:30", async () => {
    await arm();
    await clear();
    await presentFor(19 * 60 + 10, 19 * 60 + 30);
    assert.strictEqual(await minutes(18 * 60 + 30, 19 * 60 + 45), 50,
      '30 minutes always counted, then the 20 the app was open for');
    assert.strictEqual(await minutes(19 * 60, 20 * 60), 20,
      'and the evening on its own is just the presence');
  });

  await t.test('the same evening with nobody signed in counts the first half and no more', async () => {
    await arm();
    await clear();
    assert.strictEqual(await minutes(18 * 60 + 30, 19 * 60 + 45), 30);
    assert.strictEqual(await minutes(19 * 60, 20 * 60), 0,
      'an evening with no signal is an evening with no evidence');
  });

  await t.test('a session that starts after the cutoff', async () => {
    await arm();
    await clear();
    await presentFor(19 * 60 + 30, 19 * 60 + 50);
    assert.strictEqual(await minutes(19 * 60 + 15, 19 * 60 + 55), 20,
      'only the overlap with presence, with nothing "always counted" to fall back on');
  });

  await t.test('a timer left running past the end of the day is clipped at it', async () => {
    await arm();
    await clear();
    await presentFor(19 * 60 + 10, 19 * 60 + 30);
    assert.strictEqual(await minutes(18 * 60 + 30, 23 * 60), 50,
      'nothing after 20:00, however long the timer was left');
    assert.strictEqual(await minutes(20 * 60, 23 * 60), 0);
  });

  await t.test('the morning is not touched by any of it', async () => {
    await arm();
    await clear();
    await presentFor(19 * 60 + 10, 19 * 60 + 30);
    assert.strictEqual(await minutes(10 * 60, 12 * 60), MORNING,
      'the same figure as before the rule existed');
    assert.strictEqual(await minutes(11 * 60, 14 * 60), await (async () => {
      await disarm(); const n = await minutes(11 * 60, 14 * 60); await arm(); return n;
    })(), 'and so is a span across lunch');
  });

  await t.test('a gap in the pings is a gap in the credit', async () => {
    await arm({ gapMinutes: 3 });
    await clear();
    await presentFor(19 * 60 + 10, 19 * 60 + 15);
    await presentFor(19 * 60 + 40, 19 * 60 + 45);   // 25 minutes of silence
    assert.strictEqual(await minutes(19 * 60, 20 * 60), 10,
      'two stretches of five, and nothing for the twenty-five between them');
  });

  await t.test('a day the studio is shut counts nothing, armed or not', async () => {
    await arm();
    await clear();
    let closed = null;
    for (let i = 1; i < 14; i += 1) {
      const d = workingTime.istPartsOf(Date.now()).day - i;
      if (!workingTime.spansOn(d, workSchedule.trackingWindow()).length) { closed = d; break; }
    }
    assert.ok(closed, 'the fixture needs a weekly off in the past fortnight');
    assert.strictEqual(await minutes(19 * 60, 20 * 60, { day: closed }), 0);
    assert.strictEqual(await minutes(10 * 60, 12 * 60, { day: closed }), 0);
  });

  await t.test('Friday evening to Monday morning, which is the Prompt 85 regression', async () => {
    await arm();
    await clear();
    let fri = DAY; let guard = 0;
    while (workingTime.dowOf(fri) !== 5 && guard < 14) { fri -= 1; guard += 1; }
    assert.strictEqual(workingTime.dowOf(fri), 5, 'the fixture needs a Friday');
    const a = workingTime.instantAt(fri, 18 * 60);
    const b = workingTime.instantAt(fri + 3, 10 * 60);
    const windows = await dayStatus.windowsForSpan(db, me.id, a, b);
    const got = dayStatus.countedSeconds(a, b,
      { schedule: workSchedule.trackingWindow(), windows }) / 60;

    /* THE SAME SPAN WITH THE RULE OFF is the number this must not exceed and
       must not fall below: the weekend contributes nothing either way, and the
       Friday evening after the cutoff has no presence, so the rule can only
       remove the hour its own override added. */
    await disarm();
    const off = dayStatus.countedSeconds(a, b, {
      schedule: workSchedule.trackingWindow(),
      windows: await dayStatus.windowsForSpan(db, me.id, a, b),
    }) / 60;
    await arm();
    assert.strictEqual(got, off,
      `arming the rule must not change a weekend: ${got} armed vs ${off} off`);
  });

  await t.test('nothing before the effective-from moment is counted differently', async () => {
    await clear();
    /* ARMED FROM TOMORROW, so this whole day is "before the rule". The override
       pushes trackingWindow().dayEnd to 20:00 the moment the switch is on — and
       a probe caught exactly this: without taking the extension back, arming the
       rule silently added 19:00-20:00 to every historical evening,
       unconditionally, because nobody was pinging then. */
    await presenceSettings.save(db,
      { enabled: true, effectiveFrom: new Date(at(0, DAY + 1)) }, me.id);
    assert.strictEqual(workSchedule.trackingWindow().dayEnd, 1200, 'the day is extended');
    assert.strictEqual(await minutes(18 * 60 + 30, 19 * 60 + 45), 30,
      'and yet this evening answers exactly what it answered before');
    assert.strictEqual(await minutes(19 * 60, 20 * 60), 0);
  });

  await t.test('a session spanning the moment is split at it, with no special case', async () => {
    await clear();
    await presenceSettings.save(db,
      { enabled: true, effectiveFrom: new Date(at(19 * 60 + 20)) }, me.id);
    await presentFor(19 * 60 + 10, 19 * 60 + 30);
    /* 18:30-19:00 is inside the day the studio had before the rule, so 30.
       19:00-19:20 is AFTER that day ended and BEFORE the rule began, so it is
       worth nothing — this is the part I reasoned wrong first and the probe
       corrected: there was no "unconditional" evening before the rule, because
       the evening was not recorded at all.
       19:20-19:30 is in force and has presence, so 10. */
    assert.strictEqual(await minutes(18 * 60 + 30, 19 * 60 + 45), 40);
    await arm();
  });

  await t.test('the activity switch decides whether an idle hour counts', async () => {
    await arm({ requireActivity: false });
    await clear();
    await presentFor(19 * 60 + 10, 19 * 60 + 20, true);
    await presentFor(19 * 60 + 21, 19 * 60 + 40, false);
    assert.strictEqual(await minutes(19 * 60, 20 * 60), 10 + 19,
      'off: the app being open is the whole question');
    await arm({ requireActivity: true });
    assert.strictEqual(await minutes(19 * 60, 20 * 60), 10,
      'on: only the stretch somebody was at the keyboard for');
    await arm({ requireActivity: false });
  });

  await t.test('the rule and leave are subtracted by one mechanism, not two', async () => {
    await arm();
    await clear();
    await presentFor(19 * 60, 20 * 60);          // present for the whole evening
    const presentOnly = await minutes(18 * 60, 20 * 60);
    assert.ok(presentOnly > 60,
      `the evening counts when the app was open: ${presentOnly}`);

    /* NOW A SECOND-HALF LEAVE OVER THE SAME AFTERNOON AND EVENING. Presence
       would keep the evening; leave takes it away. The answer has to be the
       intersection of both rules rather than whichever was asked last — which
       is only true because they are the SAME list of windows subtracted by the
       same function, and would not be if the evening rule had been given a
       mechanism of its own. */
    await dayStatus.mark(db, {
      userId: me.id,
      date: workingTime.istDateOf(DAY),
      kind: 'leave',
      portion: 'second_half',
      setBy: me.id,
    });
    const withLeave = await minutes(18 * 60, 20 * 60);
    assert.strictEqual(withLeave, 0,
      `a second-half leave removes the afternoon and the evening whatever presence says, `
      + `got ${withLeave}`);

    const windows = await dayStatus.windowsForSpan(db, me.id, at(18 * 60), at(20 * 60));
    assert.ok(windows.length >= 1, 'and it arrives as windows, in the one list');
    assert.ok(windows.every((w) => Number.isFinite(w.from) && w.to > w.from),
      `every window handed over is a real interval: ${JSON.stringify(windows)}`);

    await sql(cfg, 'DELETE FROM user_day_status');
    assert.strictEqual(await minutes(18 * 60, 20 * 60), presentOnly,
      'and undoing the leave puts back exactly the number that was there before');
  });
});

/* ---------------------------------------------------------------------------
 * THE SWEEP, which needed no code change at all — and that is the claim here.
 *
 * scheduleAutoPause() closes an overdue session at workingTime.lastStoppedAt(),
 * which reads the day end out of trackingWindow(). So putting the override
 * THERE rather than inventing a second end-of-day means the pause sweep, the
 * overnight resume, isRecording() and stopsAt() all moved together and none of
 * them was touched. Asserted rather than asserted-in-a-comment: if somebody
 * later gives the rule its own boundary, these stop agreeing.
 * ------------------------------------------------------------------------- */
test('the end of the day moves once, and everything that reads it follows', () => {
  const base = workSchedule.rawWindow();
  const day = workingTime.istPartsOf(Date.now()).day;
  /* A day the studio is open, so the spans exist to have an end. */
  let open = day;
  for (let i = 0; i < 14 && !workingTime.spansOn(open, { ...base, holidays: [] }).length; i += 1) {
    open = day - i;
  }
  const at = (min) => workingTime.instantAt(open, min);
  const as = (dayEnd) => ({ ...base, dayEnd, holidays: [] });

  /* NINE PM, past both candidate boundaries, so "where did the day end" is the
     only question being asked. */
  const late = at(21 * 60);
  assert.strictEqual(workingTime.lastStoppedAt(late, as(1140)), at(1140),
    'with the stored day end, an overdue session is put down at 19:00');
  assert.strictEqual(workingTime.lastStoppedAt(late, as(1200)), at(1200),
    'and with the rule armed, at 20:00 — the sweep asks the schedule, not the rule');

  /* AND A TIMER AT HALF PAST SEVEN IS NOT STOPPED, which is the brief's "a
     running timer is NOT stopped when presence is missing". The sweep's first
     question is isRecording(now), and with the day extended the answer is yes
     however little presence there is — presence decides what the evening is
     WORTH, never whether the clock runs. */
  assert.strictEqual(workingTime.isRecording(at(19 * 60 + 30), as(1140)), false,
    'before the rule, half past seven was outside the day');
  assert.strictEqual(workingTime.isRecording(at(19 * 60 + 30), as(1200)), true,
    'armed, it is inside it — so nothing puts the timer down for a missing ping');

  /* A LATE SWEEP STILL CLOSES AT THE FIRST MISSED BOUNDARY (Prompt 85), not at
     the time it happens to wake up: a process restarted at 02:00 must not
     record the night. */
  const twoAm = workingTime.instantAt(open + 1, 2 * 60);
  assert.strictEqual(workingTime.lastStoppedAt(twoAm, as(1200)), at(1200),
    'a sweep at two in the morning closes the session at 20:00 the evening before');
});

/* ---------------------------------------------------------------------------
 * The diagnostic, readable without a database.
 *
 * scripts/time-audit.js exists to answer "why is this evening worth this much",
 * and the one thing it must never do is change the answer while reading it.
 * "Make the diagnostic write" is a mutation this has to fail.
 * ------------------------------------------------------------------------- */
test('the time audit reads and never writes', () => {
  const fs = require('node:fs');
  const source = fs.readFileSync('scripts/time-audit.js', 'utf8');

  const writes = source.match(/\b(INSERT|UPDATE|DELETE|REPLACE|TRUNCATE|ALTER|DROP)\b/gi) || [];
  assert.deepStrictEqual(writes, [],
    `a diagnostic that writes is not a diagnostic: ${writes.join(', ')}`);

  /* AND IT ASKS THE APPLICATION'S OWN FUNCTIONS rather than carrying a second
     copy of the rule — a diagnostic with its own arithmetic tells you what the
     diagnostic thinks, which is the opposite of useful when the question is
     what the server thinks. */
  for (const fn of ['windowsForSpan', 'countedSeconds', 'trackingWindow', 'intervalsFor']) {
    assert.match(source, new RegExp(`\\b${fn}\\(`), `it must reach the answer through ${fn}()`);
  }
  assert.ok(!/cutoffMin\s*\*|dayEnd\s*-\s*cutoff|\/\s*60000/.test(source),
    'and must not work the window out for itself');
});
