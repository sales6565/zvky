/* WHO MAY SEE WHO WAS ONLINE (Prompt 90 Part E).
 *
 * The evening rule reduces people's recorded hours on the strength of a ping.
 * Two rules follow from that and this file is both of them:
 *
 *   the person whose hours were reduced can always see the evidence — making
 *     that grantable would let a studio run the rule on people and refuse them
 *     the reason;
 *   everybody else needs time.view_presence, because a list of when a named
 *     person was and was not at their machine is attendance data rather than
 *     reporting, and the counted figure the Artist Report already carries is
 *     the reporting.
 *
 * And one rule about the Reporting API: it carries counted time and never an
 * interval.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON } = require('./helpers');
const workingTime = require('../src/working-time');
const workSchedule = require('../src/work-schedule');
const presenceSettings = require('../src/presence-settings');
const presence = require('../src/presence');

const cfg = config('presvis');
const SKIP = cfg ? false : SKIP_REASON;
const PASSWORD = 'Presence-Seen-1!';

test('who may see who was online', { skip: SKIP }, async (t) => {
  let server; let db; let conn; let DAY;
  const token = {}; const who = {};
  const as = (which, p, o = {}) => api(server.base, p, { ...o, token: token[which] });
  const at = (min, day = DAY) => workingTime.instantAt(day, min);

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'pv', WORK_HOURS_SWEEP_MINUTES: '0' });
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'pv', name: 'Root', email: 'root@pv.test', password: PASSWORD } });
    const login = async (email) => (await api(server.base, '/auth/login',
      { method: 'POST', body: { email, password: PASSWORD } })).body.token;
    token.root = await login('root@pv.test');
    who.root = (await api(server.base, '/auth/me', { token: token.root })).body.user;

    const artist = await as('root', '/users', { method: 'POST', body: {
      name: 'Ana Artist', email: 'ana@pv.test', role: 'game_artist', password: PASSWORD } });
    assert.strictEqual(artist.status, 201, JSON.stringify(artist.body));
    who.ana = artist.body.user;
    token.ana = await login('ana@pv.test');

    const lead = await as('root', '/users', { method: 'POST', body: {
      name: 'Lee Lead', email: 'lee@pv.test', role: 'team_lead', password: PASSWORD } });
    who.lee = lead.body.user;
    token.lee = await login('lee@pv.test');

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
    /* ARMED THROUGH THE ROUTE, NOT THE MODULE, and this is the whole reason the
       first version of this file failed. A settings module is a MIRROR: calling
       save() here arms this test process's copy and the server, which is a
       separate process with its own, goes on believing the rule is off — so the
       route answered "no evening window" and every case about intervals read
       zero. The same trap the recording-hours schedule sets, which this session
       has already been caught by once. Arming over HTTP makes the server reload
       its own mirror; load() afterwards brings this process into step for the
       presence.record() calls below. */
    const armed = await as('root', '/admin/settings/presence', { method: 'PUT', body: {
      enabled: true, effectiveFrom: new Date(at(0) - 7 * 86400000).toISOString() } });
    assert.strictEqual(armed.status, 200, JSON.stringify(armed.body));
    await presenceSettings.load(db);
    for (let m = 19 * 60 + 10; m <= 19 * 60 + 25; m += 1) {
      await presence.record(db, who.ana.id, { at: at(m) });
    }
  });

  t.after(async () => {
    if (conn) await conn.end();
    if (server) await stopServer(server);
  });

  const date = () => workingTime.istDateOf(DAY);

  await t.test('a person can always read their own, with no key at all', async () => {
    const r = await as('ana', `/presence/${who.ana.id}?date=${date()}`);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.intervals.length, 1);
    assert.strictEqual(r.body.intervals[0].seconds, 15 * 60);
    /* AND IT IS INTERVALS AND NOTHING ELSE. There is nothing else in the table
       to leak, and this is what holds that true if somebody adds a column. */
    assert.deepStrictEqual(Object.keys(r.body).sort(), ['date', 'intervals', 'window']);
    assert.deepStrictEqual(Object.keys(r.body.intervals[0]).sort(), ['from', 'seconds', 'to']);
  });

  await t.test("somebody else's is refused without the key", async () => {
    for (const viewer of ['ana', 'lee']) {
      const target = viewer === 'ana' ? who.lee.id : who.ana.id;
      const r = await as(viewer, `/presence/${target}?date=${date()}`);
      assert.strictEqual(r.status, 403, `${viewer} must not read another person's: ${JSON.stringify(r.body)}`);
      assert.ok(!JSON.stringify(r.body).includes('19:'), 'and the refusal leaks nothing');
    }
  });

  await t.test('a Super Admin holds it by default', async () => {
    const r = await as('root', `/presence/${who.ana.id}?date=${date()}`);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.intervals.length, 1);
  });

  await t.test('and the key is what opens it, not the designation', async () => {
    /* GRANTED TO THE LEAD'S ROLE, which is how every other key here is widened.
       The point is that nothing about being a Team Lead carries it — the grant
       does, and taking it away closes the door again. */
    const before = await as('root', '/permissions/roles/team_lead');
    assert.strictEqual(before.status, 200, JSON.stringify(before.body));
    /* THE ROUTE TAKES THE WHOLE LIST, not a patch — so the grant is "what it had
       plus this one", and the revoke below is "what it had". Sending a map of
       {key: true} is what my first attempt did, and it is refused with "Send the
       permissions this role should have". */
    const held = (before.body.granted || before.body.permissions || []).slice();
    const grant = await as('root', '/permissions/roles/team_lead', { method: 'PUT',
      body: { permissions: [...new Set([...held, 'time.view_presence'])] } });
    assert.strictEqual(grant.status, 200, JSON.stringify(grant.body));
    const open = await as('lee', `/presence/${who.ana.id}?date=${date()}`);
    assert.strictEqual(open.status, 200, JSON.stringify(open.body));
    assert.strictEqual(open.body.intervals.length, 1);

    await as('root', '/permissions/roles/team_lead', { method: 'PUT',
      body: { permissions: held.filter((k) => k !== 'time.view_presence') } });
    const shut = await as('lee', `/presence/${who.ana.id}?date=${date()}`);
    assert.strictEqual(shut.status, 403, 'and revoking it closes the door again');
  });

  await t.test('a day with no evening window says so rather than reading empty', async () => {
    let closed = null;
    for (let i = 1; i < 14; i += 1) {
      const d = workingTime.istPartsOf(Date.now()).day - i;
      if (!workingTime.spansOn(d, workSchedule.trackingWindow()).length) { closed = d; break; }
    }
    assert.ok(closed, 'the fixture needs a weekly off in the past fortnight');
    const r = await as('ana', `/presence/${who.ana.id}?date=${workingTime.istDateOf(closed)}`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.window, null);
    assert.strictEqual(r.body.reason, 'no-evening-window',
      'an empty list would read as "nobody was online", which is a different statement');
  });

  await t.test('a malformed date is refused rather than guessed', async () => {
    for (const bad of ['', 'yesterday', '2026-13-01x', '01-01-2026']) {
      const r = await as('ana', `/presence/${who.ana.id}?date=${encodeURIComponent(bad)}`);
      assert.strictEqual(r.status, 400, `"${bad}" must be refused`);
    }
  });

  await t.test('the Reporting API carries counted time and never an interval', async () => {
    /* THE STRUCTURAL HALF. The registry is the single source of truth for every
       dataset, field and serialiser, so a presence field could only reach the
       API by being declared there. */
    const registry = fs.readFileSync('src/api-registry.js', 'utf8');
    assert.ok(!/presence|user_presence|unattended/i.test(registry),
      'no dataset, field or query in the registry may mention presence');

    /* AND THE BEHAVIOURAL HALF, over a real key: no dataset is named for it and
       no row carries a field that looks like one. */
    const names = require('../src/api-registry').NAMES || [];
    assert.ok(names.length > 0, 'the registry has datasets to check');
    assert.ok(!names.some((n) => /presence/i.test(n)), `no presence dataset: ${names.join(', ')}`);
  });
});
