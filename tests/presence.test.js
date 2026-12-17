/* "FORGE IS OPEN" — the evidence the evening rule runs on (Prompt 90 Part B).
 *
 * The clock is INJECTED rather than waited for: presence.record() takes the
 * instant it is recording, so every boundary is exercised at the exact minute
 * instead of by a test that sleeps and hopes. The route is driven over HTTP,
 * where the instant is the server's own and cannot be injected — which is the
 * property being tested there.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON } = require('./helpers');
const workingTime = require('../src/working-time');
const workSchedule = require('../src/work-schedule');
const presenceSettings = require('../src/presence-settings');
const presence = require('../src/presence');

const cfg = config('presence');
const SKIP = cfg ? false : SKIP_REASON;
const PASSWORD = 'Presence-Rule-1!';

/* A Wednesday a week back, so an effective-from moment can sit behind it and
   nothing here depends on which day the suite happens to run. */
const dayOf = (offset) => workingTime.istPartsOf(Date.now()).day + offset;
const hhmm = (ms) => new Date(ms + (5 * 60 + 30) * 60000).toISOString().slice(11, 16);

test('who had Forge open, and for which minutes', { skip: SKIP }, async (t) => {
  let server; let db; let conn; let me;
  const at = (day, min) => workingTime.instantAt(day, min);
  let DAY;

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'pres', WORK_HOURS_SWEEP_MINUTES: '0' });
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'pres', name: 'Owner', email: 'owner@pres.test', password: PASSWORD } });
    const token = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@pres.test', password: PASSWORD } })).body.token;
    server.token = token;
    me = (await api(server.base, '/auth/me', { token })).body.user;

    /* THE ADAPTER EVERY SUITE HERE USES to hand a src/ module a database
       without this process requiring src/db. It repeats a parameter for each
       $n it sees, which matters: a naive replace would silently drop the second
       use of a repeated placeholder. */
    const mysql = require('mysql2/promise');
    conn = await mysql.createConnection({
      host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, database: cfg.database,
    });
    db = {
      query: async (text, params = []) => {
        const values = [];
        const translated = String(text).replace(/\$(\d+)/g, (_, n) => {
          values.push(params[Number(n) - 1]); return '?';
        });
        const [rows] = await conn.query(translated, values.length ? values : params);
        return { rows: Array.isArray(rows) ? rows : [], result: rows };
      },
    };
    await workSchedule.load(db);
    await presenceSettings.load(db);
    /* A day the studio is open, far enough back that effective-from precedes it. */
    for (let i = 7; i < 21; i += 1) {
      const d = dayOf(-i);
      if (workingTime.spansOn(d, workSchedule.trackingWindow()).length) { DAY = d; break; }
    }
    assert.ok(DAY, 'the fixture needs one open day in the past fortnight');
  });

  t.after(async () => {
    if (conn) await conn.end();
    if (server) await stopServer(server);
  });

  const rows = () => sql(cfg,
    'SELECT UNIX_TIMESTAMP(start_at) s, UNIX_TIMESTAMP(end_at) e, active FROM user_presence ORDER BY start_at');
  const clear = () => sql(cfg, 'DELETE FROM user_presence');
  const arm = (extra = {}) => presenceSettings.save(db,
    { enabled: true, effectiveFrom: new Date(at(DAY, 0) - 86400000), ...extra }, me.id);
  const disarm = () => presenceSettings.save(db, { enabled: false, effectiveFrom: null }, me.id);

  await t.test('while the rule is off, nothing at all is kept', async () => {
    await disarm();
    await clear();
    const out = await presence.record(db, me.id, { at: at(DAY, 19 * 60 + 10) });
    assert.strictEqual(out.stored, false);
    assert.strictEqual(out.reason, 'rule-not-effective');
    assert.deepStrictEqual(await rows(), [],
      'a presence log kept for a rule that is not running is attendance data for no stated purpose');
    /* And the day has not moved either. */
    assert.strictEqual(workSchedule.trackingWindow().dayEnd, 1140);
  });

  await t.test('and nothing before the moment the studio armed it', async () => {
    await clear();
    /* Armed from TOMORROW: a ping inside today's window is still not evidence
       for a rule that was not yet running when it happened. */
    await presenceSettings.save(db,
      { enabled: true, effectiveFrom: new Date(at(DAY + 1, 0)) }, me.id);
    const out = await presence.record(db, me.id, { at: at(DAY, 19 * 60 + 10) });
    assert.strictEqual(out.stored, false);
    assert.strictEqual(out.reason, 'rule-not-effective');
    assert.deepStrictEqual(await rows(), []);
  });

  await t.test('the window is the cutoff up to the end of the day, and nothing else', async () => {
    await arm();
    assert.strictEqual(workSchedule.trackingWindow().dayEnd, 1200,
      'armed, the clock records to 20:00');
    assert.strictEqual(workSchedule.timesheetWindow().dayEnd, 1140,
      'and the Time Sheet window never moves — it would let somebody file an unrecorded hour');

    const table = [
      [18 * 60 + 59, null, 'a minute before the cutoff'],
      [19 * 60, '19:00–20:00', 'the cutoff itself is in'],
      [19 * 60 + 30, '19:00–20:00', 'the middle'],
      [20 * 60 - 1, '19:00–20:00', 'the last minute'],
      [20 * 60, null, 'the end is exclusive'],
      [21 * 60, null, 'after the studio has shut'],
      [10 * 60, null, 'the morning is not presence business'],
    ];
    for (const [min, want, why] of table) {
      const w = presence.windowFor(at(DAY, min));
      assert.strictEqual(w ? `${hhmm(w[0])}–${hhmm(w[1])}` : null, want, `${why} (${min})`);
    }
  });

  await t.test('a day the studio is shut has no window, however late it is', async () => {
    await arm();
    let closed = null;
    for (let i = 1; i < 14; i += 1) {
      const d = dayOf(-i);
      if (!workingTime.spansOn(d, workSchedule.trackingWindow()).length) { closed = d; break; }
    }
    assert.ok(closed, 'the fixture needs a weekly off in the past fortnight');
    assert.strictEqual(presence.windowFor(at(closed, 19 * 60 + 30)), null);
    await clear();
    const out = await presence.record(db, me.id, { at: at(closed, 19 * 60 + 30) });
    assert.strictEqual(out.stored, false);
    assert.strictEqual(out.reason, 'outside-window');
    assert.deepStrictEqual(await rows(), []);
  });

  await t.test('a minute of pings is one interval, not sixty rows', async () => {
    await arm();
    await clear();
    for (let m = 19 * 60 + 10; m <= 19 * 60 + 30; m += 1) {
      await presence.record(db, me.id, { at: at(DAY, m) });
    }
    const got = await rows();
    assert.strictEqual(got.length, 1, `21 pings should be one interval, got ${got.length}`);
    assert.strictEqual(hhmm(got[0].s * 1000), '19:10');
    assert.strictEqual(hhmm(got[0].e * 1000), '19:30');
  });

  await t.test('a gap wider than the setting starts a new interval; a narrow one extends', async () => {
    await arm({ gapMinutes: 3 });
    await clear();
    await presence.record(db, me.id, { at: at(DAY, 19 * 60 + 10) });
    await presence.record(db, me.id, { at: at(DAY, 19 * 60 + 12) });   // 2 min — within
    assert.strictEqual((await rows()).length, 1, 'two minutes is still the same open app');
    await presence.record(db, me.id, { at: at(DAY, 19 * 60 + 27) });   // 15 min — beyond
    const got = await rows();
    assert.strictEqual(got.length, 2, 'fifteen minutes of silence is not an open app');
    assert.deepStrictEqual(got.map((r) => `${hhmm(r.s * 1000)}–${hhmm(r.e * 1000)}`),
      ['19:10–19:12', '19:27–19:27']);

    /* THE BOUNDARY ITSELF: exactly the gap still counts as open, because a
       hidden tab's throttled timer lands on it rather than inside it. */
    await clear();
    await presence.record(db, me.id, { at: at(DAY, 19 * 60 + 10) });
    await presence.record(db, me.id, { at: at(DAY, 19 * 60 + 13) });   // exactly 3
    assert.strictEqual((await rows()).length, 1, 'a gap of exactly the setting is tolerated');
  });

  await t.test('what the counting function will subtract', async () => {
    await arm();
    await clear();
    for (const m of [10, 11, 12, 13, 14, 15]) await presence.record(db, me.id, { at: at(DAY, 19 * 60 + m) });
    for (const m of [40, 41, 42]) await presence.record(db, me.id, { at: at(DAY, 19 * 60 + m) });

    const present = await presence.intervalsFor(db, me.id, at(DAY, 19 * 60), at(DAY, 20 * 60));
    assert.deepStrictEqual(present.map((w) => `${hhmm(w[0])}–${hhmm(w[1])}`),
      ['19:10–19:15', '19:40–19:42']);

    const absent = await presence.absentWindows(db, me.id, at(DAY, 19 * 60), at(DAY, 20 * 60));
    assert.deepStrictEqual(absent.map((w) => `${hhmm(w[0])}–${hhmm(w[1])}`),
      ['19:00–19:10', '19:15–19:40', '19:42–20:00'],
      'the inverse of presence, which is what countedSeconds() already takes as windows');

    /* CLIPPED TO THE SPAN ASKED ABOUT, not to the window: the counting function
       asks about one session, which may start and end anywhere. */
    const narrow = await presence.intervalsFor(db, me.id, at(DAY, 19 * 60 + 12), at(DAY, 19 * 60 + 41));
    assert.deepStrictEqual(narrow.map((w) => `${hhmm(w[0])}–${hhmm(w[1])}`),
      ['19:12–19:15', '19:40–19:41']);
  });

  await t.test('the activity switch, off and on', async () => {
    await arm({ requireActivity: false });
    await clear();
    /* RUNS OF PINGS, a minute apart, because that is the cadence a page keeps
       and because a LONE ping is worth nothing: an interval opens and closes at
       the same instant, so it credits no time at all. That is deliberate — a
       ping proves the app was open at that instant and says nothing about the
       minute before it — and it is why the first attempt at this case asserted
       one merged stretch and got none. */
    for (const m of [10, 11, 12, 13, 14, 15]) {
      await presence.record(db, me.id, { at: at(DAY, 19 * 60 + m), active: true });
    }
    for (const m of [16, 17, 18, 19, 20]) {
      await presence.record(db, me.id, { at: at(DAY, 19 * 60 + m), active: false });
    }
    const got = await rows();
    assert.strictEqual(got.length, 2,
      'an idle stretch is its own interval, so it can be excluded without splitting one later');
    assert.deepStrictEqual(got.map((r) => Number(r.active)), [1, 0]);

    /* OFF: the flag is recorded but never consulted, so both stretches count —
       presence alone means the app was open, which is what the owner asked for. */
    const bothCount = await presence.intervalsFor(db, me.id, at(DAY, 19 * 60), at(DAY, 20 * 60));
    assert.deepStrictEqual(bothCount.map((w) => `${hhmm(w[0])}–${hhmm(w[1])}`),
      ['19:10–19:15', '19:16–19:20']);

    /* ON: only the active stretch. No backfill was needed to get here — the
       flag was stored all along and the switch only decides whether it is
       read, so arming it does not need a history nobody recorded. */
    await arm({ requireActivity: true });
    const activeOnly = await presence.intervalsFor(db, me.id, at(DAY, 19 * 60), at(DAY, 20 * 60));
    assert.deepStrictEqual(activeOnly.map((w) => `${hhmm(w[0])}–${hhmm(w[1])}`), ['19:10–19:15']);
    await arm({ requireActivity: false });
  });

  await t.test('a lone ping credits nothing, and says so', async () => {
    /* THE DIRECTION THIS ERRS IN, stated as a test rather than left in a
       comment. One ping opens and closes an interval at the same instant: it
       proves the app was open at 19:10 and nothing about 19:09, so it credits
       no time. A rule that can only subtract should under-claim rather than
       invent a minute there is no signal for. */
    await arm();
    await clear();
    await presence.record(db, me.id, { at: at(DAY, 19 * 60 + 10) });
    assert.strictEqual((await rows()).length, 1, 'the ping is recorded');
    assert.deepStrictEqual(
      await presence.intervalsFor(db, me.id, at(DAY, 19 * 60), at(DAY, 20 * 60)), [],
      'and credits nothing, because it covers no span');
  });

  await t.test('the route: a signed-in page only, and rate limited', async () => {
    const ok = await api(server.base, '/presence/ping', { method: 'POST', token: server.token, body: {} });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(typeof ok.body.stored, 'boolean');

    const anon = await api(server.base, '/presence/ping', { method: 'POST', body: {} });
    assert.strictEqual(anon.status, 401, 'a ping is evidence about a signed-in person');

    let limited = 0;
    for (let i = 0; i < 20; i += 1) {
      const r = await api(server.base, '/presence/ping', { method: 'POST', token: server.token, body: {} });
      if (r.status === 429) limited += 1;
    }
    assert.ok(limited > 0, 'the per-person limit is a brake on a loop');
  });

  await t.test('the server names the minute, and the caller never does', async () => {
    /* OVER HTTP the instant is the server's own, so the evidence cannot be
       dictated. Asserted on the SHAPE as well, because the only way to prove a
       field is not read is to show it is not referenced — and "accept a
       client-supplied time" is a mutation this has to fail. */
    const source = fs.readFileSync('src/routes/presence.js', 'utf8');
    const bodyReads = source.match(/req\.body[^\n]*/g) || [];
    assert.strictEqual(bodyReads.length, 1,
      `the body is read once, for the activity flag: ${bodyReads.join(' | ')}`);
    assert.match(bodyReads[0], /active/, 'and that one read is the boolean');
    assert.ok(!/req\.body\s*\.\s*(at|now|time|start|end|when)\b/.test(source),
      'no instant is ever taken from the caller');

    const handler = source.slice(source.indexOf("router.post('/ping'"));
    assert.ok(!/Date\.now\(\)\s*\+|clientNow|body\.at/.test(handler),
      'and nothing in the handler shifts the clock by anything the caller sent');
  });

  await t.test('retention forgets the old and keeps the recent', async () => {
    await arm({ retentionDays: 90 });
    await clear();
    await presence.record(db, me.id, { at: at(DAY, 19 * 60 + 10) });
    await sql(cfg, 'INSERT INTO user_presence (id, user_id, start_at, end_at, last_ping_at, active) '
      + "VALUES (UUID(), ?, NOW() - INTERVAL 200 DAY, NOW() - INTERVAL 200 DAY, NOW() - INTERVAL 200 DAY, 1)",
      [me.id]);
    assert.strictEqual((await rows()).length, 2);

    const swept = await presence.sweep(db);
    assert.strictEqual(swept.removed, 1, 'only the aged row');
    assert.strictEqual(swept.days, 90, 'and the window is the setting, not a constant');
    assert.strictEqual((await rows()).length, 1, 'the recent interval stays');

    /* THE SETTING, NOT A CONSTANT. A studio that wants to keep less than
       ninety days of when its people were at their desks can say so. */
    await arm({ retentionDays: 7 });
    assert.strictEqual((await presence.sweep(db)).days, 7);
    await arm({ retentionDays: 90 });
  });
});
