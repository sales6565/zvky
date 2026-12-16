/* THE ROOT, THE PING, AND THE SECOND HEADER (Prompt 87).
 *
 * GET /api/v1 answered 404 because no route matched "/", and the owner of this
 * studio read that as the API being broken. It was not: the 404 he quoted is
 * the SWITCH-OFF response, which every path under /api/v1 gives while the
 * Reporting API is off — byte-identical to "nothing is deployed here", which is
 * why it read as a fault. Both halves are pinned here: the root that now
 * answers, and the off-state that still answers 404 for everything.
 */
const test = require('node:test');
const assert = require('node:assert');

const { config, resetSchema, startServer, stopServer, api, openStudio, sql } = require('./helpers');

const cfg = config('apiroot');
const PASSWORD = 'Api-Root-Test-1!';

test('the root, the ping, and the header a shared host cannot strip', async (t) => {
  let server;
  const token = {};
  const key = {};
  const call = (p, o = {}) => api(server.base, p, o);
  const as = (p, o = {}) => call(p, { ...o, token: token.root });
  const bearer = (p, k = key.wide) => call(p, { headers: { Authorization: `Bearer ${k}` } });

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'root-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
      APP_URL: 'https://forge.test' });
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'root-token', name: 'Root', email: 'root@ar.test', password: PASSWORD } });
    token.root = (await call('/auth/login', { method: 'POST', body: {
      email: 'root@ar.test', password: PASSWORD } })).body.token;
    await openStudio(server.base, token.root);

    /* TWO CLIENTS WITH DIFFERENT REACH, because the root's whole claim is that
       the list it returns is SCOPED to the key that asked. One list for every
       key would be a directory of what exists. */
    key.wide = (await as('/admin/reporting-api/clients', { method: 'POST', body: {
      name: 'Wide', scopes: ['clients', 'projects', 'assets'], expiryDays: 30,
      password: PASSWORD } })).body.token;
    key.narrow = (await as('/admin/reporting-api/clients', { method: 'POST', body: {
      name: 'Narrow', scopes: ['clients'], expiryDays: 30, password: PASSWORD } })).body.token;
  });

  t.after(async () => { if (server) await stopServer(server); });

  await t.test('while the switch is off, every path answers the same 404', async () => {
    /* THE BODY THE OWNER QUOTED, proved to be this and not a missing route. The
       API ships off, so this is the state a fresh deployment is in. */
    for (const path of ['/v1', '/v1/', '/v1/ping', '/v1/openapi.json', '/v1/clients', '/v1/nonsense']) {
      const r = await bearer(path);
      assert.strictEqual(r.status, 404, `${path} while off`);
      assert.deepStrictEqual(r.body, { error: 'Not found.', code: 'not_found' },
        `${path} gives the switch-off body, with no hint that anything exists`);
    }
    /* AND NO KEY VALIDATES WHILE IT IS OFF, which is what makes the switch an
       instant total revocation rather than a per-client chore. */
    const none = await call('/v1');
    assert.strictEqual(none.status, 404, 'and no key is even asked for');
  });

  await t.test('switched on, the root lists what THIS key may call', async () => {
    await as('/admin/reporting-api/settings', { method: 'PUT', body: {
      enabled: true, password: PASSWORD } });

    const r = await bearer('/v1');
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.client.name, 'Wide');
    assert.deepStrictEqual(r.body.client.scopes.slice().sort(), ['assets', 'clients', 'projects']);
    assert.ok(r.body.time && !Number.isNaN(Date.parse(r.body.time)), 'a server time in UTC');
    assert.match(r.body.time, /Z$/, 'as ISO-8601 with a Z');
    assert.strictEqual(r.body.authenticated_via, 'authorization',
      'and says which header actually got through');

    const paths = r.body.endpoints.map((e) => e.path);
    for (const p of ['/api/v1', '/api/v1/ping', '/api/v1/openapi.json',
      '/api/v1/clients', '/api/v1/projects', '/api/v1/assets']) {
      assert.ok(paths.includes(p), `${p} is offered: ${paths.join(' ')}`);
    }
    assert.ok(!paths.includes('/api/v1/timesheet_entries'),
      'and a dataset this key has no scope for is not');

    const narrow = (await bearer('/v1', key.narrow)).body.endpoints.map((e) => e.path);
    assert.ok(narrow.includes('/api/v1/clients'));
    assert.ok(!narrow.includes('/api/v1/projects'),
      'the narrow key is offered only its own dataset');

    /* THE TRAILING SLASH IS THE SAME ANSWER. Somebody typing the base URL into
       a browser or a Power Query parameter gets one or the other. */
    const slash = await bearer('/v1/');
    assert.strictEqual(slash.status, 200);
    assert.deepStrictEqual(slash.body.endpoints.map((e) => e.path), paths);

    /* AND NO TOKEN COMES BACK IN ANY OF IT. */
    for (const body of [JSON.stringify(r.body), JSON.stringify(slash.body)]) {
      assert.ok(!body.includes(key.wide), 'the key it was called with is not echoed');
      assert.ok(!/token_hash|[A-Za-z0-9_-]{43,}/.test(body), 'nor anything token-shaped');
    }
  });

  await t.test('the list is generated from the router, not maintained by hand', async () => {
    /* THE BRIEF ASKS FOR A TEST THAT FAILS IF A ROUTE IS ADDED WITHOUT
       APPEARING IN IT. Read from the router's own stack rather than from a list
       here: a literal path the router serves and the root does not describe is
       the drift this exists to catch. */
    const router = require('../src/routes/api-v1');
    const served = router.stack.filter((l) => l.route)
      .map((l) => l.route.path)
      .filter((p) => typeof p === 'string' && !p.includes(':') && p !== '*');

    const listed = (await bearer('/v1')).body.endpoints.map((e) => e.path.replace(/^\/api\/v1/, '') || '/');
    for (const p of served) {
      const want = p === '/' ? '/' : p;
      assert.ok(listed.includes(want),
        `the router serves ${p} and the root does not describe it: ${listed.join(' ')}`);
    }
    for (const e of (await bearer('/v1')).body.endpoints) {
      assert.ok(e.description, `${e.path} carries a description`);
      assert.ok('scope' in e, `${e.path} says which scope it needs`);
    }
  });

  await t.test('ping answers, and says the time', async () => {
    const r = await bearer('/v1/ping');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ok, true);
    assert.ok(r.body.time && !Number.isNaN(Date.parse(r.body.time)));
    assert.strictEqual((await call('/v1/ping')).status, 401, 'and needs a key like everything else');
  });

  await t.test('an unknown path: 404 with a hint for a key, 401 for none', async () => {
    /* TWO SHAPES OF 404, AND BOTH CARRY THE HINT. A mistyped DATASET name is
       matched by the /:dataset route and answered by name; a path that is not a
       dataset at all falls to the catch-all. The first is the common mistake,
       and it had no hint until this case asked for one. */
    const keyed = await bearer('/v1/no-such-dataset');
    assert.strictEqual(keyed.status, 404);
    assert.strictEqual(keyed.body.code, 'unknown_dataset');
    assert.match(keyed.body.hint, /GET \/api\/v1 lists the endpoints available to your key/);
    /* AND THE LIST IT OFFERS IS SCOPED TO THIS KEY. The root and the spec both
       scope theirs; this one used to hand back every dataset that exists to
       anybody holding any valid key. */
    assert.deepStrictEqual((await call('/v1/nope', { headers: { Authorization: `Bearer ${key.narrow}` } }))
      .body.datasets, ['clients'], 'the narrow key is told only about its own');

    const notADataset = await bearer('/v1/a/b/c');
    assert.strictEqual(notADataset.status, 404);
    assert.strictEqual(notADataset.body.code, 'not_found');
    assert.match(notADataset.body.hint, /GET \/api\/v1 lists the endpoints available to your key/);

    /* NO KEY MEANS 401, NOT 404 — before the router is reached, so nothing
       distinguishes a path that exists from one that does not. */
    for (const path of ['/v1/no-such-dataset', '/v1/clients']) {
      const r = await call(path);
      assert.strictEqual(r.status, 401, path);
      assert.strictEqual(r.body.code, 'unauthorised');
      assert.ok(!r.body.hint, 'and no hint, which would itself be a hint');
    }
  });

  await t.test('X-API-Key is the same key by another name, and Bearer wins a tie', async () => {
    const viaHeader = await call('/v1', { headers: { 'X-API-Key': key.wide } });
    assert.strictEqual(viaHeader.status, 200, JSON.stringify(viaHeader.body));
    assert.strictEqual(viaHeader.body.client.name, 'Wide');
    assert.strictEqual(viaHeader.body.authenticated_via, 'x-api-key');

    const dataset = await call('/v1/clients', { headers: { 'X-API-Key': key.wide } });
    assert.strictEqual(dataset.status, 200, 'and it works on a dataset, not only the root');

    /* BOTH SENT: Authorization wins, and the reply says so rather than leaving
       a caller to guess which of two keys was used. */
    const both = await call('/v1', { headers: {
      Authorization: `Bearer ${key.narrow}`, 'X-API-Key': key.wide } });
    assert.strictEqual(both.status, 200);
    assert.strictEqual(both.body.client.name, 'Narrow', 'the Bearer key is the one that counted');
    assert.strictEqual(both.body.authenticated_via, 'authorization');

    const bad = await call('/v1', { headers: { 'X-API-Key': 'not-a-real-key' } });
    assert.strictEqual(bad.status, 401, 'and a wrong one in that header is refused the same way');
    assert.strictEqual(bad.body.code, 'unauthorised');
  });

  await t.test('a key in the query string is not a key', async () => {
    const r = await call(`/v1?token=${key.wide}`);
    assert.strictEqual(r.status, 401,
      'a URL ends up in access logs, proxy logs and browser history');
    const r2 = await call(`/v1/clients?api_key=${key.wide}`);
    assert.strictEqual(r2.status, 401);
  });

  await t.test('revoked, expired and wrong-address keys answer the same 401', async () => {
    const made = await as('/admin/reporting-api/clients', { method: 'POST', body: {
      name: 'Doomed', scopes: ['clients'], expiryDays: 30, password: PASSWORD } });
    const doomed = made.body.token;
    const id = made.body.client.id;
    assert.strictEqual((await bearer('/v1', doomed)).status, 200, 'it works first');

    const bodies = [];
    await sql(cfg, `UPDATE api_clients SET expires_at = DATE_SUB(NOW(), INTERVAL 1 DAY) WHERE id = '${id}'`);
    bodies.push((await bearer('/v1', doomed)).body);
    await sql(cfg, `UPDATE api_clients SET expires_at = DATE_ADD(NOW(), INTERVAL 30 DAY),
      ip_allowlist = '203.0.113.7/32' WHERE id = '${id}'`);
    bodies.push((await bearer('/v1', doomed)).body);
    await sql(cfg, `UPDATE api_clients SET ip_allowlist = '', is_active = 0 WHERE id = '${id}'`);
    bodies.push((await bearer('/v1', doomed)).body);
    bodies.push((await bearer('/v1', 'forge_not_a_real_token_at_all_xxxxxxxxxxxx')).body);

    /* ONE BODY FOR ALL FOUR. Anything that distinguished expired from revoked
       from unknown from wrong-address would tell somebody holding a stolen
       token exactly which to work around. */
    for (const b of bodies) {
      assert.deepStrictEqual(b, bodies[0], `every refusal is the same bytes: ${JSON.stringify(b)}`);
      assert.strictEqual(b.code, 'unauthorised');
    }
  });

  await t.test('only GET, and the root says so', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await call('/v1', { method, headers: { Authorization: `Bearer ${key.wide}` } });
      assert.strictEqual(r.status, 405, `${method} on the root`);
    }
    const r = await call('/v1/clients', { method: 'POST',
      headers: { Authorization: `Bearer ${key.wide}` } });
    assert.strictEqual(r.status, 405, 'and on a dataset');
  });
});
