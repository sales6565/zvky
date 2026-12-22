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
