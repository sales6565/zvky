/* THE LONGER RECORDING DAY, AND WHAT ARMS IT (Prompt 92 build item 1).
 *
 * The studio works 09:30 to 20:00 Monday to Friday. Forge's schedule ended the
 * recordable day at 19:00, which is exactly eight hours once the day's 1h30 of
 * breaks come out — so an eight-hour requirement was only reachable by starting
 * dead on half past nine, and the personal daily stop would have had nothing to
 * stop inside.
 *
 * Prompt 90 already stored a 20:00 day end, beside the evening rule that makes
 * the last hour conditional on Forge being open. Prompt 92 reuses that pair
 * rather than adding a second one, and splits what they each decide:
 *
 *    the DATE   says how long the day is
 *    the SWITCH says what the evening is worth
 *
 * These cases pin both halves of that split, and the consequence it carries:
 * with the date set and the switch off, the last hour counts for everybody.
 * That is stated rather than hidden, because it is an hour a day of counted
 * time and an owner who turns one on without the other should not find it by
 * reading a report.
 */
const test = require('node:test');
const assert = require('node:assert');

const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON } = require('./helpers');
const workingTime = require('../src/working-time');
const workSchedule = require('../src/work-schedule');
const presenceSettings = require('../src/presence-settings');
const recordingHours = require('../src/recording-hours');
const dayStatus = require('../src/day-status');

const cfg = config('dayend');
const SKIP = cfg ? false : SKIP_REASON;
const PASSWORD = 'Longer-Day-1!';

const EVENING = 20 * 60;      // 1200
const STUDIO_CLOSE = 19 * 60; // 1140, what the migration seeds

test('the recording day, and the date that lengthens it', { skip: SKIP }, async (t) => {
  let server; let db; let conn; let me;

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'de', WORK_HOURS_SWEEP_MINUTES: '0' });
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'de', name: 'Owner', email: 'owner@de.test', password: PASSWORD } });
    const token = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@de.test', password: PASSWORD } })).body.token;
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
    await recordingHours.load(db);
    await workSchedule.load(db);
    await presenceSettings.load(db);
  });

  t.after(async () => {
    if (conn) await conn.end();
    if (server) await stopServer(server);
  });

  /* ALL THREE CACHES, because the day end is a fact these modules agree on and
     a test that reloaded one would be asking a half-updated question.
     recording-hours is the one that is easy to forget and the one that decides
     the answer: spansOn() prefers its named windows over the legacy time pairs
     whenever there are any, and the migration seeds them for every studio, so
     leaving it unloaded quietly tests a code path no real deployment is on.
     Which is what the first run of this file did, and the giveaway was a window
     declared to 21:00 being reported as closing at 20:00. */
  const reload = async () => {
    await recordingHours.load(db);
    await workSchedule.load(db);
    await presenceSettings.load(db);
  };
  const armDate = async (from) => {
    await presenceSettings.save(db, { enabled: false, effectiveFrom: from }, me.id);
    await reload();
  };
  const armBoth = async (from) => {
    await presenceSettings.save(db, { enabled: true, effectiveFrom: from }, me.id);
    await reload();
  };
  const disarm = async () => {
    await presenceSettings.save(db, { enabled: false, effectiveFrom: null }, me.id);
    await reload();
  };
  const yesterday = () => new Date(Date.now() - 86400000);

  /* The last minute the clock is open on a given weekday, asked of the one
     function every consumer reaches the schedule through. Not of dayEnd: a day
     whose dayEnd said 20:00 while its named windows still closed at 19:00 is
     the exact defect Prompt 90 shipped with, so these cases ask the spans. */
  const closesAt = (dow) => {
    const window = workSchedule.trackingWindow();
    for (let i = 0; i < 14; i += 1) {
      const day = workingTime.istPartsOf(Date.now()).day + i;
      if (workingTime.dowOf(day) !== dow) continue;
      const spans = workingTime.spansOn(day, window);
      return spans.length ? spans[spans.length - 1][1] : null;
    }
    return null;
  };

  await t.test('with nothing set, the day closes where the studio seeded it', async () => {
    await disarm();
    assert.strictEqual(closesAt(1), STUDIO_CLOSE, 'Monday');
    assert.strictEqual(closesAt(5), STUDIO_CLOSE, 'Friday');
    assert.strictEqual(workSchedule.trackingWindow().dayEnd, workSchedule.rawWindow().dayEnd,
      'and nothing is overriding the figure the screens read either');
  });

  /* THE HEADLINE. The date alone, with the presence switch untouched and off. */
  await t.test('the date alone lengthens the day, with the switch off', async () => {
    await armDate(yesterday());
    assert.strictEqual(presenceSettings.current().enabled, false, 'the switch really is off');
    assert.strictEqual(closesAt(1), EVENING, 'Monday closes at eight');
    assert.strictEqual(closesAt(5), EVENING, 'and so does Friday');
    assert.strictEqual(workSchedule.trackingWindow().dayEnd, EVENING,
      'dayEnd moved with the spans, so no screen disagrees with the clock');
  });

  await t.test('the switch adds nothing to the day on its own account', async () => {
    await armBoth(yesterday());
    assert.strictEqual(closesAt(1), EVENING);
    assert.strictEqual(closesAt(5), EVENING);
  });

  await t.test('a date in the future leaves the day where it was', async () => {
    await armDate(new Date(Date.now() + 30 * 86400000));
    assert.strictEqual(closesAt(1), STUDIO_CLOSE);
    assert.strictEqual(workSchedule.trackingWindow().dayEnd, STUDIO_CLOSE);
  });

  await t.test('and clearing the date puts it back', async () => {
    await disarm();
    assert.strictEqual(closesAt(1), STUDIO_CLOSE);
  });

  /* ---- the weekday overrides the brief says are superseded ---------------- */

  const setWindows = async (rows) => {
    await sql(cfg, 'DELETE FROM recording_hour_configs');
    for (const [i, r] of rows.entries()) {
      await sql(cfg, `INSERT INTO recording_hour_configs
          (id, type, label, start_min, end_min, spans_midnight, days_of_week, enabled, sort_order, created_by)
          VALUES (?, ?, ?, ?, ?, 0, ?, 1, ?, NULL)`,
        [`rh-${i}`, r.type || 'recording', r.label || null, r.start, r.end, r.days, i]);
    }
    await reload();
  };

  await t.test('a Friday that closed an hour early is superseded', async () => {
    /* The shape that broke the earlier reading: Monday to Thursday already at
       eight, Friday alone at seven. A single studio-wide maximum made 20:00 the
       figure to beat, so the Friday window was not the latest anywhere and was
       skipped — the one day the owner asked about went on closing early. */
    await setWindows([
      { start: 9 * 60 + 30, end: EVENING, days: '1,2,3,4' },
      { start: 9 * 60 + 30, end: STUDIO_CLOSE, days: '5' },
    ]);
    await armDate(yesterday());
    assert.strictEqual(closesAt(4), EVENING, 'Thursday, which was already right');
    assert.strictEqual(closesAt(5), EVENING, 'and Friday, which was not');
  });

  await t.test('a weekend day keeps its own shape', async () => {
    /* One window across the whole week. The five weekdays the rule names gain
       their evening; Saturday is not a working week and keeps its end. */
    await setWindows([{ start: 9 * 60 + 30, end: STUDIO_CLOSE, days: '1,2,3,4,5,6' }]);
    await armDate(yesterday());
    assert.strictEqual(closesAt(1), EVENING, 'Monday');
    assert.strictEqual(closesAt(5), EVENING, 'Friday');
    assert.strictEqual(closesAt(6), STUDIO_CLOSE, 'Saturday, untouched');
  });

  await t.test('only the last window of the day moves', async () => {
    /* A studio with a long midday gap declared as two windows rather than a
       blackout. The evening belongs to the afternoon window; a morning that
       gained an hour would be recording through lunch. */
    await setWindows([
      { start: 9 * 60 + 30, end: 13 * 60, days: '1,2,3,4,5' },
      { start: 14 * 60, end: STUDIO_CLOSE, days: '1,2,3,4,5' },
    ]);
    await armDate(yesterday());
    const spans = workingTime.spansOn(
      (() => { for (let i = 0; i < 14; i += 1) {
        const d = workingTime.istPartsOf(Date.now()).day + i;
        if (workingTime.dowOf(d) === 1) return d;
      } return null; })(), workSchedule.trackingWindow());
    assert.deepStrictEqual(spans, [[9 * 60 + 30, 13 * 60], [14 * 60, EVENING]]);
  });

  await t.test('a day that already runs later is never shortened', async () => {
    await setWindows([{ start: 9 * 60 + 30, end: 21 * 60, days: '1,2,3,4,5' }]);
    await armDate(yesterday());
    assert.strictEqual(closesAt(1), 21 * 60, 'nine in the evening, left alone');
  });

  await t.test('a blackout is not a day end', async () => {
    await setWindows([
      { start: 9 * 60 + 30, end: STUDIO_CLOSE, days: '1,2,3,4,5' },
      { type: 'non_recording', label: 'Lunch', start: 13 * 60, end: 14 * 60, days: '1,2,3,4,5' },
    ]);
    await armDate(yesterday());
    const day = (() => { for (let i = 0; i < 14; i += 1) {
      const d = workingTime.istPartsOf(Date.now()).day + i;
      if (workingTime.dowOf(d) === 1) return d;
    } return null; })();
    assert.deepStrictEqual(
      workingTime.spansOn(day, workSchedule.trackingWindow()),
      [[9 * 60 + 30, 13 * 60], [14 * 60, EVENING]],
      'lunch is still an hour, and the evening went on the end of the day');
  });

  /* ---- what the longer day does to time already recorded ------------------
   *
   * The brief's hard promise: "before that date the old schedule applies
   * exactly". It is not free. A schedule object carries no instant, so the
   * moment the date passes, every reader sees a 20:00 day — including readers
   * asking about last Tuesday. The take-back inside presence.unattendedWindows()
   * is what keeps the promise, by subtracting the hour the longer day ADDED on
   * any day before the date.
   *
   * These cases are the proof the brief asks for, as hours rather than as a
   * schedule shape, because the shape was never the thing at risk.
   */

  const seeded = async () => setWindows([
    { start: 9 * 60 + 30, end: STUDIO_CLOSE, days: '1,2,3,4,5' },
    { type: 'non_recording', label: 'Morning', start: 11 * 60, end: 11 * 60 + 15, days: '1,2,3,4,5' },
    { type: 'non_recording', label: 'Lunch', start: 13 * 60, end: 14 * 60, days: '1,2,3,4,5' },
    { type: 'non_recording', label: 'Evening', start: 16 * 60, end: 16 * 60 + 15, days: '1,2,3,4,5' },
  ]);

  const openDayBefore = (offset) => {
    for (let i = offset; i < offset + 14; i += 1) {
      const d = workingTime.istPartsOf(Date.now()).day - i;
      if (workingTime.spansOn(d, workSchedule.trackingWindow()).length) return d;
    }
    return null;
  };

  /* Through windowsForSpan and countedSeconds, which is the chain every
     consumer reaches the clock through — not countedSeconds() on hand-made
     windows, because the gatherer is the part that has to be right. */
  const minutesOn = async (day, fromMin, toMin) => {
    const a = workingTime.instantAt(day, fromMin);
    const b = workingTime.instantAt(day, toMin);
    const windows = await dayStatus.windowsForSpan(db, me.id, a, b);
    return dayStatus.countedSeconds(a, b, { schedule: workSchedule.trackingWindow(), windows }) / 60;
  };

  await t.test('an evening before the date is not credited the extra hour', async () => {
    await seeded();
    await disarm();
    const day = openDayBefore(3);
    assert.ok(day, 'the fixture needs an open day in the past fortnight');
    const before = await minutesOn(day, 18 * 60 + 30, 19 * 60 + 45);
    assert.strictEqual(before, 30, 'the old answer: the studio shut at seven');

    /* The date arrives TODAY, so that day is before it. */
    await armDate(new Date(workingTime.instantAt(workingTime.istPartsOf(Date.now()).day, 0)));
    assert.strictEqual(closesAt(1), EVENING, 'the day really did lengthen');
    assert.strictEqual(await minutesOn(day, 18 * 60 + 30, 19 * 60 + 45), before,
      'and that evening still answers exactly what it did');
  });

  await t.test('from the date, the last hour counts for everybody', async () => {
    /* THE CONSEQUENCE, PINNED. With the date set and the presence switch off,
       nobody has to be at their desk for the evening to count. It is the old
       unconditional behaviour applied to a longer day, and the only reason it
       is written as a test is so that turning it off again is a decision
       somebody takes rather than a surprise somebody finds. */
    await seeded();
    const day = openDayBefore(0);
    await armDate(new Date(workingTime.instantAt(day, 0) - 86400000));
    assert.strictEqual(presenceSettings.current().enabled, false);
    assert.strictEqual(await minutesOn(day, 18 * 60 + 30, 19 * 60 + 45), 75,
      'eighteen-thirty to a quarter to eight, all of it');
  });

  await t.test('every past session counts the same as it did', async () => {
    /* The golden sweep. Every open day of the past fortnight, at four spans
       each — a morning, one across lunch, one across the old close, and one
       into the evening — counted with nothing armed and again with the date
       set to midnight tonight. Any day before that moment has to answer
       identically, and the arithmetic is the schedule's rather than a list of
       numbers somebody typed. */
    await seeded();
    await disarm();
    const spans = [[10 * 60, 12 * 60], [12 * 60 + 30, 14 * 60 + 30],
      [18 * 60, 19 * 60 + 30], [19 * 60 + 15, 20 * 60]];
    const days = [];
    for (let i = 1; i < 15; i += 1) {
      const d = workingTime.istPartsOf(Date.now()).day - i;
      if (workingTime.spansOn(d, workSchedule.trackingWindow()).length) days.push(d);
    }
    assert.ok(days.length >= 5, `the fixture needs open days to sweep: ${days.length}`);

    const before = [];
    for (const d of days) for (const [a, b] of spans) before.push(await minutesOn(d, a, b));

    await armDate(new Date(workingTime.instantAt(workingTime.istPartsOf(Date.now()).day, 0)));
    const after = [];
    for (const d of days) for (const [a, b] of spans) after.push(await minutesOn(d, a, b));

    assert.deepStrictEqual(after, before,
      `${days.length} days x ${spans.length} spans, unchanged by the longer day`);
    assert.ok(before.some((m) => m > 0), 'and the sweep actually counted something');
    await disarm();
  });
});
