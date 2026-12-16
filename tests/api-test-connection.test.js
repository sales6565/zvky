/* "TEST CONNECTION", AND WHAT IT CAN HONESTLY ANSWER (Prompt 87 item 5).
 *
 * The button on each client's row in Settings. It cannot present a token —
 * only a one-way hash of one is stored, so nobody can read one back — so what
 * it reports is every OTHER question the API asks, through the API's own
 * ladder rather than a copy of it. These cases are mostly about that honesty:
 * that `tokenChecked` is false in every answer, that each refusal is the one
 * the API would give, and that the diagnostic COSTS THE CLIENT NOTHING.
 */
const test = require('node:test');
const assert = require('node:assert');

const { config, resetSchema, startServer, stopServer, api, openStudio, sql } = require('./helpers');

const cfg = config('apitestconn');
const PASSWORD = 'Api-Test-Conn-1!';

test('what Test connection can and cannot answer', async (t) => {
  let server;
  const token = {};
  const call = (p, o = {}) => api(server.base, p, o);
  const as = (p, o = {}) => call(p, { ...o, token: token.root });
  const testIt = (id, password = PASSWORD) =>
    as(`/admin/reporting-api/clients/${id}/test`, { method: 'POST', body: { password } });

  const makeClient = async (name, extra = {}) => {
    const r = await as('/admin/reporting-api/clients', { method: 'POST', body: {
      name, scopes: ['clients'], expiryDays: 30, ratePerMin: 60, password: PASSWORD, ...extra } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    return r.body.client.id;
  };

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'tc-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
      APP_URL: 'https://forge.test' });
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'tc-token', name: 'Root', email: 'root@tc.test', password: PASSWORD } });
    token.root = (await call('/auth/login', { method: 'POST', body: {
      email: 'root@tc.test', password: PASSWORD } })).body.token;
    await openStudio(server.base, token.root);
    await as('/users', { method: 'POST', body: {
      name: 'Lee', email: 'lee@tc.test', role: 'team_lead', password: PASSWORD } });
    token.lee = (await call('/auth/login', { method: 'POST', body: {
      email: 'lee@tc.test', password: PASSWORD } })).body.token;
  });

  t.after(async () => { if (server) await stopServer(server); });

  await t.test('the switch is asked first, because the middleware asks it first', async () => {
    /* THE API SHIPS OFF, so this is the state a studio pressing the button for
       the first time is actually in — and it is the one the owner of this
       studio read as "the API is broken". A client can be perfect and still
       unreachable. */
    const id = await makeClient('Before the switch');
    const r = await testIt(id);
    assert.strictEqual(r.status, 200, 'the diagnostic itself succeeded');
    assert.strictEqual(r.body.ok, false);
    assert.strictEqual(r.body.reason, 'switched_off');
    assert.strictEqual(r.body.status, 404, 'which is what every path would answer');
    assert.match(r.body.message, /switched off/);
    assert.match(r.body.message, /Enable the Reporting API/, 'and says where to turn it on');
  });

  await t.test('an active client reads as ready, and says what it cannot vouch for', async () => {
    await as('/admin/reporting-api/settings', { method: 'PUT', body: {
      enabled: true, password: PASSWORD } });
    const id = await makeClient('Ready One');
    const r = await testIt(id);
    assert.strictEqual(r.body.ok, true);
    assert.strictEqual(r.body.reason, 'ready');
    assert.strictEqual(r.body.status, 200);
    assert.strictEqual(r.body.tokenChecked, false, 'and never claims otherwise');
    assert.match(r.body.message, /token itself cannot be checked/,
      'the answer says in words what it did not check');
    assert.deepStrictEqual(r.body.client.scopes, ['clients']);
    assert.strictEqual(r.body.client.rateLimit, 60);
  });

  await t.test('each refusal is the one the API would give, by its own reason', async () => {
    const id = await makeClient('Refused Ones');

    await sql(cfg, `UPDATE api_clients SET expires_at = DATE_SUB(NOW(), INTERVAL 1 DAY) WHERE id = '${id}'`);
    let r = await testIt(id);
    assert.strictEqual(r.body.reason, 'expired');
    assert.strictEqual(r.body.status, 401);
    assert.match(r.body.message, /Rotate it/, 'and what to do about it');

    await sql(cfg, `UPDATE api_clients SET expires_at = DATE_ADD(NOW(), INTERVAL 30 DAY),
      ip_allowlist = '203.0.113.7/32' WHERE id = '${id}'`);
    r = await testIt(id);
    assert.strictEqual(r.body.reason, 'ip');
    assert.match(r.body.message, /ran from the SERVER/,
      'and warns that the address it judged is this one, not the caller\'s');

    await sql(cfg, `UPDATE api_clients SET ip_allowlist = '' WHERE id = '${id}'`);
    await as(`/admin/reporting-api/clients/${id}/revoke`, { method: 'POST', body: { password: PASSWORD } });
    r = await testIt(id);
    assert.strictEqual(r.body.reason, 'revoked');
    assert.strictEqual(r.body.status, 401);

    /* AND IT IS STILL OFFERED ON A REVOKED CLIENT, which is deliberate: "why
       has this stopped working" is the question somebody brings to this screen,
       and a row that hid the button exactly when the answer matters is no help. */
    assert.strictEqual(r.status, 200, 'the button still answers for a revoked client');

    const gone = await testIt('00000000-0000-4000-8000-000000000000');
    assert.strictEqual(gone.status, 404);
  });

  await t.test('the rate limit is READ, not spent', async () => {
    /* THE DEFECT THIS CASE EXISTS FOR. rateCheck() is both the question and the
       tally — it pushes into the bucket — so the first version of this route
       took one of the client's requests every time somebody pressed Test. On a
       client limited to two a minute, two presses would have locked out the
       caller the button was pressed to help. */
    const id = await makeClient('Thrifty', { ratePerMin: 2 });
    const first = await testIt(id);
    assert.strictEqual(first.body.ok, true);
    assert.strictEqual(first.body.client.rateRemaining, 2, 'nothing spent yet');

    for (let i = 0; i < 5; i += 1) {
      const again = await testIt(id);
      assert.strictEqual(again.body.ok, true, `press ${i + 2} still reads ready`);
      assert.strictEqual(again.body.client.rateRemaining, 2,
        'and the headroom has not moved — the diagnostic costs the client nothing');
    }

    /* AND A REAL REQUEST STILL GETS ITS FULL ALLOWANCE. Six presses did not
       take any of the two it is entitled to. */
    const made = await as('/admin/reporting-api/clients', { method: 'POST', body: {
      name: 'Thrifty Real', scopes: ['clients'], expiryDays: 30, ratePerMin: 2, password: PASSWORD } });
    const bearer = made.body.token;
    const hit = () => call('/v1/clients', { headers: { Authorization: `Bearer ${bearer}` } });
    assert.strictEqual((await hit()).status, 200, 'first of two');
    assert.strictEqual((await hit()).status, 200, 'second of two');
    assert.strictEqual((await hit()).status, 429, 'and the third is over the limit');
  });

  await t.test('the permission, the step-up, and no token in any answer', async () => {
    const id = await makeClient('Guarded');

    const noKey = await call(`/admin/reporting-api/clients/${id}/test`, {
      method: 'POST', body: { password: PASSWORD }, token: token.lee });
    assert.strictEqual(noKey.status, 403, 'a role without api.manage is refused');

    const noPass = await as(`/admin/reporting-api/clients/${id}/test`, { method: 'POST', body: {} });
    assert.strictEqual(noPass.status, 400, 'and the step-up is required');
    const wrongPass = await testIt(id, 'Not-The-Password-1!');
    assert.strictEqual(wrongPass.status, 403, 'and checked');

    /* NOTHING TOKEN-SHAPED COMES BACK, from any of the answers above. Scanned
       rather than reasoned about: the point of the whole feature is that the
       screen can report on a credential without ever handling one. */
    const bodies = [];
    for (const r of [await testIt(id), noPass, wrongPass, noKey]) bodies.push(JSON.stringify(r.body));
    for (const body of bodies) {
      assert.ok(!/forge_[A-Za-z0-9_-]{8,}/.test(body), `a token prefix appears: ${body.slice(0, 160)}`);
      assert.ok(!/token_hash|prev_token_hash/.test(body), `a hash column appears: ${body.slice(0, 160)}`);
      assert.ok(!/[A-Za-z0-9_-]{43,}/.test(body), `something token-length appears: ${body.slice(0, 160)}`);
    }
  });

  await t.test('the snippets carry a placeholder and this site\'s real base URL', async () => {
    const docs = (await as('/admin/reporting-api')).body.docs;
    for (const [name, snippet] of [['curl', docs.curl], ['powershell', docs.powershell],
      ['powerQuery', docs.powerQuery]]) {
      assert.ok(snippet, `${name} is offered`);
      assert.ok(snippet.includes('https://forge.test/api/v1'),
        `${name} carries the configured base URL, not the request's Host`);
      assert.ok(!/forge_[A-Za-z0-9_-]{8,}/.test(snippet), `${name} carries no real token`);
    }
    assert.match(docs.curl, /<your-key>/, 'curl names the placeholder');
    assert.match(docs.powershell, /<your-key>/, 'and so does PowerShell');
    /* THE KEY IS SET ON ITS OWN LINE AND READ FROM THE ENVIRONMENT IN THE
       REQUESTS, in both. A snippet with the key inside the request line is a
       key in the shell history and in every screenshot of it. */
    for (const [name, snippet] of [['curl', docs.curl], ['powershell', docs.powershell]]) {
      for (const line of snippet.split('\n')) {
        if (!/<your-key>/.test(line)) continue;
        assert.ok(!/(curl|Invoke-RestMethod)/.test(line),
          `${name} puts the placeholder in a request line: ${line}`);
      }
    }
    assert.match(docs.powershell, /X-API-Key/, 'and PowerShell shows the other header too');
  });
});
