/* WHICH DAY DID THAT HOUR BELONG TO? (Prompt 93)
 *
 * ===========================================================================
 * THE REPORT. One time on the asset, a different one on the Timesheet, for
 * what looked like the same work. Three things turned out to be behind it and
 * only one of them is a fault:
 *
 *   the asset's figure is the WHOLE asset across everybody who ever held it,
 *     and the Timesheet's is one person on one day. Different questions, and
 *     the screens said so nowhere.
 *
 *   with "Time spent is measured as" set to the wall clock, the asset follows
 *     the switch and the Timesheet never does \u2014 deliberate, argued above
 *     dayTotalFor, and again invisible on screen.
 *
 *   AND THE FAULT: My History attributed a whole session to the day it
 *     STARTED, while the Timesheet split it across the days it covered. Those
 *     two sit next to each other, both say "what you recorded on this asset on
 *     this day", and for anybody who worked an evening into the next morning
 *     they disagreed. Under the wall-clock measure My History put 64 hours on a
 *     Friday for a session that ran to Monday morning.
 *
 * This file is about the third. The first two are labels, not arithmetic, and
 * are checked where the labels are.
 *
 * ===========================================================================
 * THE RULE, STATED ONCE: a session belongs to the days it COVERED, in the
 * proportions it covered them, in the studio's own calendar. Not to the day it
 * began. The Timesheet has always done it this way and had to \u2014 the
 * exact-hours rule requires a day's hours to add up to the required figure, and
 * a day cannot be made to add up out of hours that were worked on another one.
 */
const test = require('node:test');
const assert = require('node:assert');

const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON } = require('./helpers');
const workingTime = require('../src/working-time');
const workSchedule = require('../src/work-schedule');
const dayStatus = require('../src/day-status');
const workLog = require('../src/work-log');
const history = require('../src/history');

const cfg = config('dayattr');
const SKIP = cfg ? false : SKIP_REASON;
const PASSWORD = 'Day-Attribution-1!';

/* ---------------------------------------------------------------------------
 * AND THE TWO DIFFERENCES THAT ARE NOT FAULTS, which are labels rather than
 * arithmetic — so they are pinned as page source rather than as figures.
 *
 * Both were already TRUE before this prompt and said nowhere, which is how one
 * correct number and another correct number became a bug report.
 */
test('the screens say which question they are answering', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

  /* THE REAL FUNCTION, RUN — not its source, scanned.
   *
   * The first version of this case asserted that the page CONTAINED the
   * sentences, and three mutations walked past it: wrapping the push in a
   * condition, swapping the measure test for `false`, and renaming the field on
   * /auth/me all left every string exactly where it was. There is no build
   * step, so the honest thing is to lift the function out and call it with the
   * four things it reads. What is pinned then is what the panel SAYS. */
  const from = page.indexOf('function timeScopeNoteHTML(a){');
  assert.ok(from > 0, 'the scope note is in the page');
  const src = page.slice(from, page.indexOf('\n}', from) + 2);

  const make = (measure) => {
    const scope = {
      state: { timeMeasure: measure },
      escapeHTML: (x) => String(x),
      fmtDuration: (sec) => `${Math.round(Number(sec) / 3600)}h`,
      currentEpisode: (a) => a.episode || null,
      roundSeconds: (a) => Number(a.round_seconds) || 0,
    };
    // eslint-disable-next-line no-new-func
    const fn = new Function('state', 'escapeHTML', 'fmtDuration', 'currentEpisode',
      'roundSeconds', `${src}; return timeScopeNoteHTML;`)(
      scope.state, scope.escapeHTML, scope.fmtDuration, scope.currentEpisode, scope.roundSeconds);
    return fn;
  };

  const held = { time_spent_seconds: 7200, round_seconds: 7200, episode: { userName: 'Ana' } };
  const shared = { time_spent_seconds: 10800, round_seconds: 3600, episode: { userName: 'Ana' } };

  /* ONE PERSON THROUGHOUT: the totals are equal, and this is exactly the case
     the old conditional note stayed silent on. */
  const one = make('working')(held);
  assert.match(one, /your Time Sheet asks about one day/,
    'an asset one person has held still says what the figure covers');
  assert.ok(!/across everyone who has held it/.test(one),
    'and does not claim a second holder that does not exist');

  /* MORE THAN ONE: both sentences. */
  const many = make('working')(shared);
  assert.match(many, /across everyone who has held it/);
  assert.match(many, /your Time Sheet asks about one day/);

  /* AND THE MEASURE, NAMED ONLY WHEN IT IS THE UNUSUAL ONE. */
  assert.ok(!/wall clock/.test(many), 'working time is the default and needs no sentence');
  assert.match(make('elapsed')(shared), /wall clock/,
    'the wall clock does, because it counts breaks and closed hours');

  /* NOTHING AT ALL for an asset with no recorded time: a scope note about a
     figure that is not there is noise. */
  assert.strictEqual(make('working')({ time_spent_seconds: 0, round_seconds: 0 }), '');

  /* THE FIELD THE PAGE READS IS THE FIELD THE SERVER SENDS. Renaming either
     end silently turns the wall-clock sentence off for ever. */
  assert.match(page, /state\.timeMeasure = timeMeasure/,
    'the page stores what /auth/me sent');
  const auth = fs.readFileSync(path.join(__dirname, '..', 'src/routes/auth.js'), 'utf8');
  assert.match(auth, /\n\s*timeMeasure: require\('\.\.\/asset-settings'\)\.timeMeasure\(\),/,
    'and /auth/me sends it under that name');

  /* THE TIMESHEET SIDE WAS ALREADY RIGHT and must stay so: its help text says
     whose time and which day, in the form, not in a tooltip. */
  assert.match(page, /your time on this asset on the selected day/,
    'the add-line form says whose time and which day');
});

test('a session belongs to the days it covered', { skip: SKIP }, async (t) => {
  let server; let db; let conn; let root; let ana; let asset; let d1; let d2;

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'da', DEFAULT_USER_PASSWORD: PASSWORD,
      WORK_HOURS_SWEEP_MINUTES: '0' });
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'da', name: 'Owner', email: 'owner@da.test', password: PASSWORD } });
    root = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@da.test', password: PASSWORD } })).body.token;
    const me = (await api(server.base, '/auth/me', { token: root })).body.user;

    const made = await api(server.base, '/users', { token: root, method: 'POST', body: {
      name: 'Ana Reyes', email: 'ana@da.test', password: PASSWORD, role: 'game_artist' } });
    assert.ok(made.status < 400, JSON.stringify(made.body));
    ana = made.body.user.id;

    const client = (await sql(cfg, 'SELECT id FROM clients LIMIT 1'))[0];
    await sql(cfg, 'INSERT INTO projects (id, `name`, client_id, owner_id) VALUES (?, ?, ?, ?)',
      ['p-da', 'Quantum Fortune', client.id, me.id]);
    const a = await api(server.base, '/assets/project/p-da', { token: root, method: 'POST',
      body: { name: 'Chicken_WILD_04', type: 'prop', assigneeId: ana, bidHours: 10 } });
    assert.ok(a.status < 400, JSON.stringify(a.body));
    asset = (a.body.asset || a.body.assets[0]).id;
    await sql(cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['in_progress', asset]);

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
    await require('../src/recording-hours').load(db);
    await workSchedule.load(db);
    await require('../src/asset-settings').load(db);

    /* TWO CONSECUTIVE WORKING DAYS IN THE PAST, so every instant on them is
       behind us whatever hour this suite runs at. */
    d2 = workingTime.istPartsOf(Date.now()).day - 1;
    while (!workingTime.spansOn(d2, workSchedule.trackingWindow()).length) d2 -= 1;
    d1 = d2 - 1;
    while (!workingTime.spansOn(d1, workSchedule.trackingWindow()).length) d1 -= 1;
  });

  t.after(async () => {
    if (conn) await conn.end();
    if (server) await stopServer(server);
  });

  const date = (day) => workingTime.istDateOf(day);
  const at = (day, min) => new Date(workingTime.instantAt(day, min));

  /* THE EVENING THAT RAN INTO THE NEXT MORNING. Half past six to half past ten
     the next working day: thirty minutes of it inside the first day's hours and
     an hour inside the second's, with the studio shut in between. */
  const EVENING_MIN = 18 * 60 + 30;
  const MORNING_MIN = 10 * 60 + 30;

  const seed = async () => {
    await sql(cfg, 'DELETE FROM work_sessions WHERE asset_id = ?', [asset]);
    const a = at(d1, EVENING_MIN);
    const b = at(d2, MORNING_MIN);
    const seconds = Math.round(dayStatus.countedSeconds(a.getTime(), b.getTime(),
      { schedule: workSchedule.trackingWindow(), windows: [] }));
    await sql(cfg,
      'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)'
      + ' VALUES (?, ?, ?, 1, ?, ?, ?, ?)',
      ['ws-da-1', asset, ana, a, b, seconds, 'submitted']);
    return seconds;
  };

  /* WITHIN A SECOND, not to the millisecond, and the reason is in work-log.js:
     that file never converts a DATETIME, so it reconstructs an instant as
     `Date.now() - ageSeconds * 1000` from an integer-second age. The
     reconstruction can sit up to 999 ms from the stored stamp, and a clip at
     the end of the day then loses a fraction of a second. Nothing on any screen
     can show it — both figures round to the same minute — but an assertion
     written to the millisecond would fail on an honest answer. */
  const AGREE_SECONDS = 1;
  const near = (a, b) => Math.abs(a - b) <= AGREE_SECONDS;

  const sheetOn = async (day) => {
    const f = await workLog.dayTotalFor(db, { assetId: asset, userId: ana, day: date(day) });
    return Math.round(Number(f.seconds));
  };
  const historyOn = async (day) => {
    const byDay = await history.recordedByDay(db, ana, date(d1), date(d2));
    const row = (byDay.get(date(day)) || []).find((r) => r.assetId === asset);
    return row ? Math.round(Number(row.seconds)) : 0;
  };

  await t.test('the two days are what the schedule says they are', async () => {
    const total = await seed();
    const first = await sheetOn(d1);
    const second = await sheetOn(d2);
    /* The fixture has to actually straddle the boundary, or everything below is
       asserting about a session that never crossed one. */
    assert.ok(first > 0, `the evening is worth something: ${first}s`);
    assert.ok(second > 0, `and so is the morning: ${second}s`);
    assert.ok(Math.abs(first + second - total) <= 1,
      `the two days together are the session: ${first} + ${second} against ${total}`);
  });

  await t.test('My History and the Timesheet agree about each day', async () => {
    /* THE FAULT, IN ONE ASSERTION. These two screens sit next to each other and
       both answer "what did I record on this asset on this day". */
    await seed();
    for (const day of [d1, d2]) {
      const hist = await historyOn(day);
      const sheet = await sheetOn(day);
      assert.ok(near(hist, sheet),
        `${date(day)}: My History says ${hist}s and the Timesheet says ${sheet}s`);
    }
  });

  await t.test('neither day is credited with the whole session', async () => {
    const total = await seed();
    for (const day of [d1, d2]) {
      const seen = await historyOn(day);
      assert.ok(seen < total,
        `${date(day)} was credited with the whole session (${seen}s of ${total}s) — `
        + 'a session belongs to the days it covered');
    }
  });

  await t.test('and the days still add up to the session', async () => {
    const total = await seed();
    assert.ok(near(await historyOn(d1) + await historyOn(d2), total),
      'splitting a session must not lose or invent time');
  });

  await t.test('a session inside one day is untouched by any of this', async () => {
    await sql(cfg, 'DELETE FROM work_sessions WHERE asset_id = ?', [asset]);
    const a = at(d2, 10 * 60);
    const b = at(d2, 12 * 60);
    const seconds = Math.round(dayStatus.countedSeconds(a.getTime(), b.getTime(),
      { schedule: workSchedule.trackingWindow(), windows: [] }));
    await sql(cfg,
      'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)'
      + ' VALUES (?, ?, ?, 1, ?, ?, ?, ?)',
      ['ws-da-2', asset, ana, a, b, seconds, 'submitted']);
    assert.ok(near(await historyOn(d2), seconds));
    assert.ok(near(await sheetOn(d2), seconds));
    assert.strictEqual(await historyOn(d1), 0, 'and the day before gets nothing');
  });

  await t.test('the seconds survive, not just the minutes', async () => {
    /* A SESSION THAT IS NOT A WHOLE NUMBER OF MINUTES, because a fixture made
       of round half-hours cannot tell a correct figure from one rounded to the
       nearest minute — a mutation that did exactly that passed every case above
       it. Seventeen seconds past the half hour, carried through the split. */
    await sql(cfg, 'DELETE FROM work_sessions WHERE asset_id = ?', [asset]);
    const a = new Date(workingTime.instantAt(d2, 10 * 60) + 17000);
    const b = new Date(workingTime.instantAt(d2, 12 * 60) + 43000);
    const seconds = Math.round(dayStatus.countedSeconds(a.getTime(), b.getTime(),
      { schedule: workSchedule.trackingWindow(), windows: [] }));
    assert.notStrictEqual(seconds % 60, 0, 'the fixture really is off the minute');
    await sql(cfg,
      'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)'
      + ' VALUES (?, ?, ?, 1, ?, ?, ?, ?)',
      ['ws-da-3', asset, ana, a, b, seconds, 'submitted']);
    const seen = await historyOn(d2);
    assert.ok(near(seen, seconds), `${seen}s against ${seconds}s`);
    assert.notStrictEqual(seen % 60, 0, 'and it was not rounded to the minute on the way');
  });

  await t.test('a day cell is one person\'s, not the asset\'s', async () => {
    /* TWO PEOPLE ON ONE ASSET ON ONE DAY. My History is "what I did", and the
       asset's own figure is everybody's — that difference is half of what the
       owner reported, so it is worth an assertion rather than an assumption. A
       mutation that dropped the user filter passed every other case here, and
       it would have put a colleague's hours on somebody's own history card. */
    await sql(cfg, 'DELETE FROM work_sessions WHERE asset_id = ?', [asset]);
    const other = await api(server.base, '/users', { token: root, method: 'POST', body: {
      name: 'Bo Chen', email: 'bo@da.test', password: PASSWORD, role: 'game_artist' } });
    assert.ok(other.status < 400, JSON.stringify(other.body));
    const bo = other.body.user.id;

    const add = async (id, who, fromMin, toMin) => {
      const a = at(d2, fromMin);
      const b = at(d2, toMin);
      const seconds = Math.round(dayStatus.countedSeconds(a.getTime(), b.getTime(),
        { schedule: workSchedule.trackingWindow(), windows: [] }));
      await sql(cfg,
        'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)'
        + ' VALUES (?, ?, ?, 1, ?, ?, ?, ?)', [id, asset, who, a, b, seconds, 'submitted']);
      return seconds;
    };
    const hers = await add('ws-da-5', ana, 10 * 60, 11 * 60);
    const his = await add('ws-da-6', bo, 14 * 60, 16 * 60);
    assert.ok(his > hers, 'the two shares are different, so one cannot pass for the other');

    assert.ok(near(await historyOn(d2), hers), 'her card shows her hour');
    const byDay = await history.recordedByDay(db, bo, date(d1), date(d2));
    const row = (byDay.get(date(d2)) || []).find((r) => r.assetId === asset);
    assert.ok(row && near(Math.round(Number(row.seconds)), his), 'and his shows his two');
  });

  await t.test('the day boundary is the studio\'s midnight, not the server\'s', async () => {
    /* ELEVEN AT NIGHT TO ONE IN THE MORNING, which crosses IST midnight and
       does NOT cross UTC midnight: in UTC that span is 17:30 to 19:30 on one
       day. A reader splitting on the wrong midnight puts the whole two hours on
       a single day, and every other case in this file would still pass — a
       mutation that did it survived until this case existed.
       
       Under the wall clock, because the studio is shut at that hour and working
       time is nought on both sides; the question here is which DAY, not how
       much. */
    await sql(cfg, 'DELETE FROM work_sessions WHERE asset_id = ?', [asset]);
    const a = new Date(workingTime.instantAt(d2, 23 * 60));
    const b = new Date(workingTime.instantAt(d2 + 1, 60));
    await sql(cfg,
      'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)'
      + ' VALUES (?, ?, ?, 1, ?, ?, ?, ?)',
      ['ws-da-4', asset, ana, a, b, 0, 'off_hours']);
    const split = workLog.msByDay(a.getTime(), b.getTime(), { measure: 'elapsed' });
    assert.deepStrictEqual([...split.keys()].sort(),
      [date(d2), date(d2 + 1)].sort(),
      'the two IST days the night ran across');
    assert.strictEqual(split.get(date(d2)), 3600000, 'an hour before the studio\'s midnight');
    assert.strictEqual(split.get(date(d2 + 1)), 3600000, 'and an hour after it');
  });

  await t.test('under the wall clock they agree too', async () => {
    /* THE WORST VERSION OF THE FAULT. Elapsed counts the studio being shut, so
       a session from Friday evening to Monday morning is sixty-four hours \u2014 and
       My History put every one of them on the Friday.
       
       The two readers answer different QUESTIONS here by design (the Timesheet
       is always working time; see the note above dayTotalFor), so what is
       asserted is not that they match but that neither one hands a single day
       more than the days it covered can hold. */
    const total = await seed();
    const sw = await api(server.base, '/admin/settings/asset-names', { token: root, method: 'PUT',
      body: { timeMeasure: 'elapsed', renameEnabled: false } });
    assert.strictEqual(sw.status, 200, JSON.stringify(sw.body));
    await require('../src/asset-settings').load(db);
    try {
      const first = await historyOn(d1);
      const second = await historyOn(d2);
      assert.ok(first <= 24 * 3600,
        `${date(d1)} was credited with ${Math.round(first / 3600)}h, which is more than a day`);
      assert.ok(second <= 24 * 3600,
        `${date(d2)} was credited with ${Math.round(second / 3600)}h, which is more than a day`);
      assert.ok(first > 0 && second > 0,
        'and both days the session ran across are credited with some of it');
      assert.ok(total > 0);
    } finally {
      const back = await api(server.base, '/admin/settings/asset-names', { token: root, method: 'PUT',
        body: { timeMeasure: 'working', renameEnabled: false } });
      assert.strictEqual(back.status, 200, JSON.stringify(back.body));
      await require('../src/asset-settings').load(db);
    }
  });
});
