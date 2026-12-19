/* WHAT THE EVENING RULE ACTUALLY CREDITED (Prompt 90 Part D), and the two
 * defects that building the explanation uncovered.
 *
 * The first two tests here are the ones that matter most, because each pins a
 * bug that shipped and that nothing contradicted:
 *
 *   1. the rule never reached the clock. recordingEndFor() extended `dayEnd`
 *      and every screen reported the later hour, but spansOn() prefers the
 *      named recording windows over the four time pairs whenever it has them,
 *      and those still ended at the old hour. Every migrated studio has named
 *      windows, so the rule was inert everywhere — and inert looks exactly like
 *      "the rule is off", which is a plausible number rather than a wrong one.
 *
 *   2. two windows covering the same minutes were subtracted twice. A leave
 *      running into the evening overlaps the rule's unattended stretches
 *      exactly, and the floor at zero hid it wherever little enough was left.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON } = require('./helpers');
const workingTime = require('../src/working-time');
const workSchedule = require('../src/work-schedule');
const presenceSettings = require('../src/presence-settings');
const dayStatus = require('../src/day-status');

const cfg = config('presbreak');
const SKIP = cfg ? false : SKIP_REASON;
const PASSWORD = 'Evening-Breakdown-1!';

/* ---- the counting fix, with no server in the way ----------------------- */

test('overlapping windows are subtracted once, not twice', () => {
  /* The reproduction, in minutes of a day whose schedule is wide open so that
     nothing but the windows is doing any subtracting. */
  const schedule = { workingDays: [0, 1, 2, 3, 4, 5, 6], dayStart: 0, dayEnd: 1440,
    breaks: [], holidays: [], timezone: 'Asia/Kolkata' };
  const day = workingTime.istPartsOf(Date.now()).day;
  const at = (min) => workingTime.instantAt(day, min);

  /* A leave window and an unattended window that overlap for fifteen minutes. */
  const windows = [{ from: at(1080), to: at(1155) }, { from: at(1140), to: at(1200) }];
  const counted = dayStatus.countedSeconds(at(1020), at(1200), { schedule, windows }) / 60;
  /* 17:00 to 20:00 is 180 minutes; the UNION of the two windows is 18:00 to
     20:00, which is 120, so 60 are left. Subtracting each window separately
     takes out 75 + 60 = 135 and answers 45. */
  assert.equal(counted, 60);

  /* A window listed twice is still one window. */
  const twice = dayStatus.countedSeconds(at(1020), at(1200),
    { schedule, windows: [windows[0], windows[0]] }) / 60;
  assert.equal(twice, 105);

  /* And windows that do NOT overlap are unaffected, which is the case every
     existing figure in the studio depends on. */
  const disjoint = dayStatus.countedSeconds(at(1020), at(1200),
    { schedule, windows: [{ from: at(1080), to: at(1095) }, { from: at(1140), to: at(1155) }] }) / 60;
  assert.equal(disjoint, 150);
});

/* ---- the schedule fix, through a real studio --------------------------- */

test('the evening rule reaches the clock, not only the setting', { skip: SKIP }, async (t) => {
  let server; let token; let me; let db; let conn; let day;
  const at = (min) => workingTime.instantAt(day, min);

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, {
      BOOTSTRAP_TOKEN: 'brk',
      EMAIL_ENCRYPTION_KEY: 'brk-key-0123456789abcdef',
      DEFAULT_USER_PASSWORD: PASSWORD,
      WORK_HOURS_SWEEP_MINUTES: '0',
    });
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'brk', name: 'Owner', email: 'owner@brk.test', password: PASSWORD } });
    token = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@brk.test', password: PASSWORD } })).body.token;
    me = (await api(server.base, '/auth/me', { token })).body.user;

    /* A weekday, so the studio is open: the seeded week is Monday to Friday,
       and a fixture that marked "yesterday" would fail every Saturday and
       Sunday — which is exactly how tests/day-status.test.js behaves. */
    let d = workingTime.istPartsOf(Date.now()).day - 1;
    while (![1, 2, 3, 4, 5].includes(workingTime.dowOf(d))) d -= 1;
    day = d;

    conn = await (async () => {
      const mysql = require('mysql2/promise');
      return mysql.createConnection({ host: cfg.host, port: cfg.port, user: cfg.user,
        password: cfg.password, database: cfg.database });
    })();
    db = { query: async (text, params = []) => {
      const values = [];
      const translated = String(text).replace(/\$(\d+)/g, (_, n) => {
        values.push(params[Number(n) - 1]); return '?';
      });
      const [rows] = await conn.query(translated, values.length ? values : params);
      return { rows: Array.isArray(rows) ? rows : [], result: rows };
    } };
  });

  t.after(async () => {
    if (conn) await conn.end();
    if (server) await stopServer(server);
  });

  await t.test('the recording day really ends later once the rule is armed', async () => {
    await workSchedule.load(db);
    await presenceSettings.load(db);
    const before = workingTime.spansOn(day, workSchedule.trackingWindow());
    const endsBefore = Math.max(...before.map(([, to]) => to));

    await api(server.base, '/admin/settings/presence', { token, method: 'PUT', body: {
      enabled: true, effectiveFrom: new Date(at(0)).toISOString(),
      cutoffMin: 19 * 60, dayEndMin: 20 * 60 } });
    await presenceSettings.load(db);
    await workSchedule.load(db);

    const after = workingTime.spansOn(day, workSchedule.trackingWindow());
    const endsAfter = Math.max(...after.map(([, to]) => to));

    /* THE WHOLE BUG IN ONE ASSERTION. dayEnd reported the later hour all
       along; what was wrong is that the SPANS did not, because the named
       windows take precedence over it. */
    assert.equal(endsBefore, 19 * 60, 'the studio records until seven');
    assert.equal(endsAfter, 20 * 60, 'and until eight once the rule is armed');
    assert.equal(workSchedule.trackingWindow().dayEnd, 20 * 60);

    /* A break is not a day end and must not have moved. */
    const lunch = after.find(([a]) => a === 14 * 60);
    assert.ok(lunch, 'the gap after lunch is still there');
  });

  await t.test('and the rule cannot be set to shorten the day', async () => {
    /* A day end before the cutoff is refused outright rather than stored and
       then ignored — which is the better of the two, and worth pinning so that
       a later change cannot quietly turn it into "accepted, no effect". */
    const bad = await api(server.base, '/admin/settings/presence', { token, method: 'PUT',
      body: { dayEndMin: 18 * 60 } });
    assert.notEqual(bad.status, 200, `expected a refusal, got ${bad.status}`);
    await presenceSettings.load(db);
    await workSchedule.load(db);
    const spans = workingTime.spansOn(day, workSchedule.trackingWindow());
    assert.equal(Math.max(...spans.map(([, to]) => to)), 20 * 60,
      'the studio is left exactly as it was');
  });

  await t.test('the brief\'s own scenario, end to end', async () => {
    const q = (text, params) => sql(cfg, text, params);
    const client = (await q('SELECT id FROM clients LIMIT 1'))[0];
    await q('INSERT INTO projects (id, `name`, client_id, owner_id) VALUES (?, ?, ?, ?)',
      ['p-brk', 'Evening Project', client.id, me.id]);
    await q('INSERT INTO assets (id, project_id, code, `name`, `type`, status, assignee_id)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?)',
    ['a-brk', 'p-brk', 'EVE-001', 'Evening Asset', 'character', 'in_progress', me.id]);

    /* 18:30 to 19:45, with Forge open 19:10 to 19:30. `seconds` is what close()
       would have cached for the span; the split beside it is recomputed from
       the stamps and does not read that column. */
    await q(`INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds)
             VALUES ('ws-brk', 'a-brk', ?, 1, FROM_UNIXTIME(?), FROM_UNIXTIME(?), 3000)`,
    [me.id, Math.floor(at(18 * 60 + 30) / 1000), Math.floor(at(19 * 60 + 45) / 1000)]);
    await q(`INSERT INTO user_presence (id, user_id, start_at, end_at, last_ping_at)
             VALUES ('up-brk', ?, FROM_UNIXTIME(?), FROM_UNIXTIME(?), FROM_UNIXTIME(?))`,
    [me.id, Math.floor(at(19 * 60 + 10) / 1000), Math.floor(at(19 * 60 + 30) / 1000),
      Math.floor(at(19 * 60 + 30) / 1000)]);

    const res = await api(server.base, '/assets/a-brk/worklog', { token });
    assert.equal(res.status, 200);
    const [round] = res.body.work.rounds;
    /* 30 minutes to the cutoff, unconditionally, plus the 20 with Forge open. */
    assert.equal(round.seconds, 3000, 'fifty minutes counted');
    assert.equal(round.eveningSeconds, 1200, 'twenty of them earned after seven');
    assert.equal(round.crossedCutoff, true);
  });

  await t.test('a stretch that earned NOTHING in the evening still says so', async () => {
    const q = (text, params) => sql(cfg, text, params);
    /* A DIFFERENT PERSON, who recorded no presence at all that evening — the
       colleague who closed the laptop at seven. The first draft of this case
       reused the owner, who HAS presence that evening, so it asserted zero and
       got twenty: the fixture was wrong, not the code. */
    const other = (await api(server.base, '/users', { token, method: 'POST', body: {
      name: 'Closed Laptop', email: 'laptop@brk.test', password: PASSWORD,
      role: 'game_artist' } })).body.user;
    await q('INSERT INTO assets (id, project_id, code, `name`, `type`, status, assignee_id)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?)',
    ['a-brk2', 'p-brk', 'EVE-002', 'Closed Laptop', 'character', 'in_progress', other.id]);
    await q(`INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds)
             VALUES ('ws-brk2', 'a-brk2', ?, 1, FROM_UNIXTIME(?), FROM_UNIXTIME(?), 1800)`,
    [other.id, Math.floor(at(18 * 60 + 30) / 1000), Math.floor(at(19 * 60 + 45) / 1000)]);

    const res = await api(server.base, '/assets/a-brk2/worklog', { token });
    const [round] = res.body.work.rounds;
    /* The case a reader reports as a bug: the clock ran for seventy-five
       minutes and fifty of them were after seven with nobody present. */
    assert.equal(round.eveningSeconds, 0);
    assert.equal(round.crossedCutoff, true, 'so the panel explains itself anyway');
  });

  await t.test('a day stretch says nothing about an evening it never reached', async () => {
    const q = (text, params) => sql(cfg, text, params);
    await q('INSERT INTO assets (id, project_id, code, `name`, `type`, status, assignee_id)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?)',
    ['a-brk3', 'p-brk', 'EVE-003', 'Daytime', 'character', 'in_progress', me.id]);
    await q(`INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds)
             VALUES ('ws-brk3', 'a-brk3', ?, 1, FROM_UNIXTIME(?), FROM_UNIXTIME(?), 3600)`,
    [me.id, Math.floor(at(10 * 60) / 1000), Math.floor(at(11 * 60) / 1000)]);

    const res = await api(server.base, '/assets/a-brk3/worklog', { token });
    const [round] = res.body.work.rounds;
    assert.equal(round.crossedCutoff, false, 'no note for a studio working its own hours');
    assert.equal(round.eveningSeconds, 0);
  });

  await t.test('with the rule off, nothing is explained and nothing is credited', async () => {
    await api(server.base, '/admin/settings/presence', { token, method: 'PUT',
      body: { enabled: false } });
    const res = await api(server.base, '/assets/a-brk/worklog', { token });
    const [round] = res.body.work.rounds;
    assert.equal(round.crossedCutoff, false);
    assert.equal(round.eveningSeconds, 0);
    await api(server.base, '/admin/settings/presence', { token, method: 'PUT',
      body: { enabled: true } });
  });
});
