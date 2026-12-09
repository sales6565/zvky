/* PROMPT 80: THE REPORTING API'S FRONT DOOR.
 *
 * ===========================================================================
 * WHAT THIS SUITE IS FOR, and why it is the first of the five.
 *
 * Everything else about this API — the datasets, the fields, the paging, the
 * numbers — only matters if the door holds. This suite is the door: the switch,
 * the method, where the token may travel, what happens to a token that is
 * wrong in each of the six ways it can be wrong, the address list, the
 * rotation window, and the promise that the token itself is never stored,
 * never logged and never returned twice.
 *
 * ===========================================================================
 * THE THING IT CHECKS THAT IS EASIEST TO GET WRONG: that every failure looks
 * the same from outside. Six causes, one body, byte for byte. A test that
 * only checked "401" would pass while the messages differed — and differing
 * messages are exactly what tells somebody holding a stolen token which of
 * the six to work around. So the bodies are compared with each other, not
 * with a constant.
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { config, resetSchema, startServer, stopServer, api, raw, openStudio, sql,
  SKIP_REASON } = require('./helpers');

const clients = require('../src/api-clients');
const registry = require('../src/api-registry');

const cfg = config('apiauth');
const PASSWORD = 'Api-Auth-Test-1!';

/* ---- the token, as a value ---------------------------------------------- */

test('a token is 256 bits of entropy behind a findable prefix', () => {
  const a = clients.mint();
  const b = clients.mint();
  assert.notStrictEqual(a.token, b.token, 'two mints are not the same token');
  assert.match(a.token, /^frg_rpt_[A-Za-z0-9_-]{43}$/,
    `32 bytes base64url behind the prefix: ${a.token.length} characters`);
  /* 43 base64url characters IS 32 bytes — 256 bits, which is the number the
     brief asks for and the number that makes a slow hash pointless. */
  assert.strictEqual(Buffer.from(a.token.slice('frg_rpt_'.length), 'base64url').length, 32);

  assert.strictEqual(a.hash, crypto.createHash('sha256').update(a.token).digest('hex'));
  assert.strictEqual(a.hash.length, 64);
  assert.strictEqual(a.prefix, a.token.slice(0, 12));
  /* THE PREFIX IS NOT THE TOKEN. Twelve characters of a 51-character string
     identifies it to whoever holds it and is useless to anybody else. */
  assert.ok(!a.hash.includes(a.token));
});

test('the digest comparison is constant-time, and length-safe', () => {
  const a = 'a'.repeat(64);
  assert.strictEqual(clients.sameDigest(a, a), true);
  assert.strictEqual(clients.sameDigest(a, 'b'.repeat(64)), false);
  /* A LENGTH MISMATCH IS AN ORDINARY MISMATCH, not a throw. timingSafeEqual
     throws on one, which would itself be a timing signal and a 500. */
  assert.strictEqual(clients.sameDigest(a, 'short'), false);
  assert.strictEqual(clients.sameDigest('', ''), false);
  assert.strictEqual(clients.sameDigest(null, undefined), false);

  /* AND IT IS crypto.timingSafeEqual DOING IT, not ===. Read off the source,
     because the behaviour of the two is identical and only the source can say
     which is there — which is precisely why a mutation to === needs a test
     that looks. */
  const src = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '..', 'src', 'api-clients.js'), 'utf8'
  );
  const fn = src.slice(src.indexOf('function sameDigest'), src.indexOf('const csv ='));
  assert.match(fn, /crypto\.timingSafeEqual/, 'the comparison is constant-time');
});

test('validation refuses a client that could never work', () => {
  /* NO DATASET IS NOT A CLIENT. The contact scope unlocks a field inside other
     datasets; on its own it grants nothing, and such a client would
     authenticate and then be refused everything, which reads as a bug. */
  const contactOnly = clients.validate({ name: 'X', scopes: [registry.CONTACT_SCOPE] });
  assert.strictEqual(contactOnly.ok, false);
  assert.match(contactOnly.errors[0].message, /at least one dataset/i);

  /* A SCOPE THAT NAMES NO DATASET is refused rather than stored: a grant that
     can never be used is a grant somebody will believe in. */
  const bogus = clients.validate({ name: 'X', scopes: ['assets', 'not_a_dataset'] });
  assert.strictEqual(bogus.ok, false);
  assert.match(bogus.errors[0].message, /not_a_dataset/);

  /* A PROJECT-RESTRICTED CLIENT GIVEN ONLY UN-RESTRICTABLE DATASETS is refused
     at creation rather than discovered at the first call. */
  const stuck = clients.validate({
    name: 'X', scopes: ['holidays', 'users'], projectIds: ['p1'],
  });
  assert.strictEqual(stuck.ok, false);
  assert.match(stuck.errors[0].message, /narrowed to a project/i);

  /* THE CEILINGS. */
  assert.strictEqual(clients.validate({ name: 'X', scopes: ['assets'], expiryDays: 400 }).ok, false);
  assert.strictEqual(clients.validate({ name: 'X', scopes: ['assets'], expiryDays: 0 }).ok, false);
  assert.strictEqual(clients.validate({ name: '', scopes: ['assets'] }).ok, false);
  assert.strictEqual(clients.validate({ name: 'X', scopes: ['assets'], ipAllowlist: ['nonsense'] }).ok, false);
  assert.strictEqual(clients.validate({ name: 'X', scopes: ['assets'], ratePerMin: 9999 }).ok, false);

  /* THE DEFAULT IS 90 DAYS, which is the brief's figure and the one a studio
     gets without thinking about it. */
  const fine = clients.validate({ name: 'Finance BI', scopes: ['assets', 'projects'] });
  assert.strictEqual(fine.ok, true, JSON.stringify(fine.errors));
  assert.strictEqual(fine.value.expiryDays, 90);
  assert.strictEqual(clients.DEFAULT_EXPIRY_DAYS, 90);
  assert.strictEqual(clients.MAX_EXPIRY_DAYS, 365);
  assert.strictEqual(clients.MAX_GRACE_DAYS, 7);
  /* AND THE SCOPES ARE STORED SORTED, so two clients granted the same set
     compare equal in a database client and in a diff. */
  assert.strictEqual(fine.value.scopes, 'assets,projects');
});

test('a grace window is 0 to 7 days, and 0 is offered', () => {
  assert.strictEqual(clients.validateGrace(0).value, 0);
  assert.strictEqual(clients.validateGrace(7).value, 7);
  assert.strictEqual(clients.validateGrace(undefined).value, 0);
  assert.strictEqual(clients.validateGrace(8).ok, false);
  assert.strictEqual(clients.validateGrace(-1).ok, false);
  assert.match(clients.validateGrace(8).errors[0].message, /may have been seen/i,
    'and the refusal says why 0 exists');
});

test('describe() has an explicit field list and cannot leak a hash', () => {
  /* THE SAME DISCIPLINE THE DATASETS HAVE, and for a sharper reason: this row
     holds token_hash and prev_token_hash, so a spread of it would be the worst
     single thing this module could do. A column added to api_clients must not
     change what this returns. */
  const row = {
    id: 'c1', name: 'BI', token_prefix: 'frg_rpt_abcd',
    token_hash: 'a'.repeat(64), prev_token_hash: 'b'.repeat(64),
    prev_expires_at: null, scopes: 'assets,projects', project_ids: '',
    ip_allowlist: '', rate_per_min: 60, expires_at: new Date(Date.now() + 86400000),
    last_used_at: null, call_count: 3, is_active: 1, revoked_at: null,
    created_at: new Date(), created_by_email: 'root@x.test',
    /* A COLUMN A LATER PROMPT MIGHT ADD, carrying something it should not. */
    some_future_secret: 'must-not-appear',
  };
  const out = clients.describe(row);
  const json = JSON.stringify(out);
  assert.ok(!json.includes('a'.repeat(64)), 'the hash is absent');
  assert.ok(!json.includes('b'.repeat(64)), 'the previous hash is absent');
  assert.ok(!json.includes('must-not-appear'), 'a new column is not exposed');
  assert.deepStrictEqual(Object.keys(out).sort(), [
    'callCount', 'callsLast30Days', 'createdAt', 'createdByEmail', 'expiresAt', 'id',
    'ipAllowlist', 'lastUsedAt', 'name', 'projectIds', 'ratePerMin', 'revokedAt',
    'rotating', 'rotationEndsAt', 'scopes', 'status', 'tokenPrefix',
  ]);
  assert.strictEqual(out.status, 'active');
  assert.strictEqual(clients.describe({ ...row, is_active: 0 }).status, 'revoked');
  assert.strictEqual(
    clients.describe({ ...row, expires_at: new Date(Date.now() - 1000) }).status, 'expired'
  );
});

/* ===========================================================================
 * AGAINST A REAL SERVER.
 */
test('the Reporting API door, end to end', { skip: cfg ? false : SKIP_REASON }, async (t) => {
  let server;
  const token = {};
  const ids = {};
  let issued = null;
  const call = (p, opts = {}) => api(server.base, p, opts);
  const as = (p, opts = {}) => api(server.base, p, { ...opts, token: token.root });
  const bearer = (value, p = '/v1/projects', opts = {}) => call(p, {
    ...opts, headers: { Authorization: `Bearer ${value}`, ...(opts.headers || {}) },
  });

  const createClient = async (over = {}) => {
    const res = await as('/admin/reporting-api/clients', {
      method: 'POST',
      body: { name: 'BI', scopes: ['projects', 'assets'], password: PASSWORD, ...over },
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body;
  };

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, {
      BOOTSTRAP_TOKEN: 'api-auth-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
      APP_URL: 'https://forge.test',
    });
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'api-auth-token', name: 'Root', email: 'root@aa.test', password: PASSWORD } });
    token.root = (await call('/auth/login', { method: 'POST', body: {
      email: 'root@aa.test', password: PASSWORD } })).body.token;
    ids.root = (await as('/auth/me')).body.user.id;
    await openStudio(server.base, token.root);
  });
  t.after(async () => { if (server) await stopServer(server); });

  /* ---- the switch ------------------------------------------------------- */

  await t.test('while the switch is off every route is 404 and no token validates', async () => {
    /* A CLIENT CAN BE CREATED WHILE IT IS OFF, which is the sane order to set
       one up in — and its token still must not work. */
    const made = await createClient({ name: 'Made While Off' });
    const off = await bearer(made.token);
    assert.strictEqual(off.status, 404, JSON.stringify(off.body));
    assert.strictEqual(off.body.code, 'not_found');
    /* NOT 503. A 503 confirms that this deployment has a reporting API and is
       resting, which is a fact worth not publishing. */
    assert.ok(!/disabled|switched off|not enabled/i.test(JSON.stringify(off.body)),
      'off does not announce itself');

    for (const path of ['/v1/ping', '/v1/openapi.json', '/v1/assets', '/v1/nonsense']) {
      const res = await bearer(made.token, path);
      assert.strictEqual(res.status, 404, `${path}: ${JSON.stringify(res.body)}`);
    }

    /* AND NOTHING WAS LOOKED UP. The gate is ahead of authentication, so the
       client's last_used_at is untouched — which is what makes the switch an
       instant total revocation rather than a per-client sweep. */
    const rows = await sql(cfg, 'SELECT last_used_at, call_count FROM api_clients WHERE id = ?',
      [made.client.id]);
    assert.strictEqual(rows[0].last_used_at, null);
    assert.strictEqual(Number(rows[0].call_count), 0);

    await as('/admin/reporting-api/settings', { method: 'PUT', body: { enabled: true } });
  });

  /* ---- the token's one and only appearance ------------------------------ */

  await t.test('the token is stored only as a hash, shown once, and never returned again',
    async () => {
      issued = await createClient({ name: 'Finance BI', scopes: ['projects', 'assets', 'users'] });
      assert.ok(issued.token, 'the creating response carries it');
      assert.strictEqual(issued.shownOnce, true);

      /* NOT IN THE ROW. The whole table is scanned for the string, not only
         the column it would obviously be in. */
      const rows = await sql(cfg, 'SELECT * FROM api_clients WHERE id = ?', [issued.client.id]);
      const whole = JSON.stringify(rows[0]);
      assert.ok(!whole.includes(issued.token), 'the token is not in its own row');
      assert.ok(whole.includes(crypto.createHash('sha256').update(issued.token).digest('hex')),
        'but its hash is');

      /* NOT IN THE LIST, NOT IN A RE-READ. */
      const list = await as('/admin/reporting-api');
      assert.ok(!JSON.stringify(list.body).includes(issued.token),
        'the management payload does not carry it');
      const row = list.body.clients.find((c) => c.id === issued.client.id);
      assert.strictEqual(row.tokenPrefix, issued.token.slice(0, 12));

      /* AND NOT IN THE CALL LOG, after it has been used.
         
         POLLED, BECAUSE THE WRITE IS DELIBERATELY NOT AWAITED. src/api-log.js
         says why: a log that can delay or fail a read is a log that takes the
         API down, so the row is written from the response's own completion and
         a test that read immediately raced it. The same shape every
         fire-and-forget write in this codebase is tested in. */
      const ok = await bearer(issued.token, '/v1/ping');
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
      let log = [];
      for (let i = 0; i < 40 && !log.length; i += 1) {
        log = await sql(cfg, 'SELECT * FROM api_call_log');
        if (!log.length) await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(log.length, 'the call was logged');
      assert.ok(!JSON.stringify(log).includes(issued.token), 'with no token in it');
    });

  /* ---- every way a token can be wrong looks identical ------------------- */

  await t.test('missing, malformed, unknown, expired, revoked and rotated all give one 401',
    async () => {
      const expired = await createClient({ name: 'Expired', expiryDays: 1 });
      await sql(cfg, 'UPDATE api_clients SET expires_at = (NOW() - INTERVAL 1 DAY) WHERE id = ?',
        [expired.client.id]);

      const revoked = await createClient({ name: 'Revoked' });
      await as(`/admin/reporting-api/clients/${revoked.client.id}/revoke`,
        { method: 'POST', body: { password: PASSWORD } });

      const rotated = await createClient({ name: 'Rotated' });
      const rot = await as(`/admin/reporting-api/clients/${rotated.client.id}/rotate`,
        { method: 'POST', body: { password: PASSWORD, graceDays: 0 } });
      assert.strictEqual(rot.status, 200, JSON.stringify(rot.body));

      const attempts = [
        ['no header', await call('/v1/projects')],
        ['a malformed header', await call('/v1/projects', { headers: { Authorization: 'Basic abc' } })],
        ['the word Bearer alone', await call('/v1/projects', { headers: { Authorization: 'Bearer' } })],
        ['an unknown token', await bearer('frg_rpt_definitely-not-a-real-token-at-all')],
        ['an expired token', await bearer(expired.token)],
        ['a revoked token', await bearer(revoked.token)],
        ['a rotated-out token', await bearer(rotated.token)],
      ];

      for (const [what, res] of attempts) {
        assert.strictEqual(res.status, 401, `${what}: ${res.status} ${JSON.stringify(res.body)}`);
      }
      /* THE BODIES ARE COMPARED WITH EACH OTHER, not with a constant. That is
         the assertion that catches a message which distinguishes one cause
         from another — the exact thing that tells somebody holding a stolen
         token which of six things to work around. */
      const bodies = attempts.map(([, res]) => JSON.stringify(res.body));
      for (const body of bodies) {
        assert.strictEqual(body, bodies[0],
          `every failure is the same body:\n${bodies.join('\n')}`);
      }
      /* AND IT IS THE ONE CONSTANT, not a message assembled per cause.
         
         MY FIRST VERSION OF THIS BANNED THE WORDS "expired", "revoked" and
         "address" from the body, and that was the wrong assertion — it failed
         against a body that is perfectly safe. The shipped message LISTS every
         possibility ("check it is the current token for an active client, that
         it has not expired, and that this address is allowed"), which is the
         opposite of revealing: a caller is told the whole set and never which
         member of it applied. What must be true is that there is exactly one
         body, and that it is the module's single constant rather than anything
         derived from the verdict — so that is what is asserted. */
      const auth = require('../src/middleware/api-auth');
      assert.deepStrictEqual(JSON.parse(bodies[0]), auth.UNAUTHORISED,
        'every failure returns the one constant body');

      /* THE REASON IS IN THE LOG, WHERE THE STUDIO CAN SEE IT. */
      const log = await sql(cfg,
        "SELECT query FROM api_call_log WHERE status = 401 AND query LIKE 'auth:%'");
      const reasons = new Set(log.map((r) => r.query));
      for (const reason of ['auth:expired', 'auth:revoked', 'auth:rotated', 'auth:unknown']) {
        assert.ok(reasons.has(reason), `the log distinguishes ${reason}: ${[...reasons].join(', ')}`);
      }
    });

  /* ---- rotation --------------------------------------------------------- */

  await t.test('rotation honours the grace window, then stops', async () => {
    const made = await createClient({ name: 'Rotating' });
    const first = made.token;

    const rot = await as(`/admin/reporting-api/clients/${made.client.id}/rotate`,
      { method: 'POST', body: { password: PASSWORD, graceDays: 7 } });
    assert.strictEqual(rot.status, 200, JSON.stringify(rot.body));
    const second = rot.body.token;
    assert.notStrictEqual(second, first, 'a new token');

    /* BOTH WORK, which is the whole point: issuing a new token must not break
       a report that has not been updated yet. */
    assert.strictEqual((await bearer(second, '/v1/ping')).status, 200);
    const old = await bearer(first, '/v1/ping');
    assert.strictEqual(old.status, 200, 'the previous token still answers');
    /* AND THE OLD ONE SAYS SO, which is the only way a tool mid-rotation can
       find out it is about to stop at a moment nobody chose. */
    assert.strictEqual(old.body.using_previous_token, true);
    assert.strictEqual((await bearer(second, '/v1/ping')).body.using_previous_token, false);

    /* ONCE THE WINDOW CLOSES, the old one is just another 401. */
    await sql(cfg, 'UPDATE api_clients SET prev_expires_at = (NOW() - INTERVAL 1 HOUR) WHERE id = ?',
      [made.client.id]);
    assert.strictEqual((await bearer(first, '/v1/ping')).status, 401);
    assert.strictEqual((await bearer(second, '/v1/ping')).status, 200);

    /* AND REVOKING TAKES THE WINDOW WITH IT. Leaving the previous hash alive
       would mean revoking a client mid-rotation left its old token working,
       which is the opposite of what the word means. */
    await sql(cfg, 'UPDATE api_clients SET prev_expires_at = (NOW() + INTERVAL 1 DAY) WHERE id = ?',
      [made.client.id]);
    assert.strictEqual((await bearer(first, '/v1/ping')).status, 200, 'alive again');
    await as(`/admin/reporting-api/clients/${made.client.id}/revoke`,
      { method: 'POST', body: { password: PASSWORD } });
    assert.strictEqual((await bearer(first, '/v1/ping')).status, 401, 'and gone with the revoke');
    assert.strictEqual((await bearer(second, '/v1/ping')).status, 401);
  });

  /* ---- where a token may travel ---------------------------------------- */

  await t.test('a token in the URL is refused, under every name somebody might use', async () => {
    for (const name of ['token', 'access_token', 'api_key', 'apikey', 'authorization', 'bearer']) {
      const res = await bearer(issued.token, `/v1/projects?${name}=${issued.token}`);
      assert.strictEqual(res.status, 401, `?${name}=: ${JSON.stringify(res.body)}`);
      assert.match(res.body.error, /Authorization header/i);
      assert.match(res.body.error, /rotated/i, 'and it says to rotate it');
    }
    /* AND THE REFUSAL DOES NOT WRITE THE TOKEN INTO THE LOG, which would undo
       the point of refusing. */
    const log = await sql(cfg, 'SELECT query FROM api_call_log');
    assert.ok(!JSON.stringify(log).includes(issued.token), 'no token in the log');
  });

  /* ---- the method ------------------------------------------------------- */

  await t.test('only GET, and the 405 comes before authentication', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await bearer(issued.token, '/v1/projects', { method });
      assert.strictEqual(res.status, 405, `${method}: ${JSON.stringify(res.body)}`);
      assert.match(res.body.error, /read-only/i);
      assert.strictEqual(res.body.code, 'method_not_allowed');
    }
    /* WITH NO TOKEN AT ALL IT IS STILL A 405, not a 401: a POST to a read-only
       API is a mistake worth naming even to a caller with no credential, and
       answering 401 first sends somebody hunting a problem they do not have. */
    const anon = await call('/v1/projects', { method: 'POST' });
    assert.strictEqual(anon.status, 405, JSON.stringify(anon.body));
  });

  /* ---- the address list ------------------------------------------------- */

  await t.test('an IP allowlist is enforced, and reads as the same 401', async () => {
    const fenced = await createClient({ name: 'Fenced', ipAllowlist: ['203.0.113.0/24'] });
    const res = await bearer(fenced.token, '/v1/ping');
    assert.strictEqual(res.status, 401, JSON.stringify(res.body));

    const open = await createClient({ name: 'Open', ipAllowlist: [] });
    assert.strictEqual((await bearer(open.token, '/v1/ping')).status, 200,
      'an empty list means anywhere, which is what a cloud tool needs');

    /* AND A LIST THAT INCLUDES THIS MACHINE LETS IT THROUGH, so the test is
       about the rule rather than about everything being refused. */
    const here = await createClient({ name: 'Here', ipAllowlist: ['127.0.0.1', '::1'] });
    const mine = await bearer(here.token, '/v1/ping');
    assert.strictEqual(mine.status, 200, `a listed address is allowed: ${JSON.stringify(mine.body)}`);
  });

  /* ---- no CORS, no cookies, no cache ----------------------------------- */

  await t.test('the response carries no CORS header, and says not to cache it', async () => {
    /* THE Origin HEADER IS THE WHOLE POINT OF THIS CASE, and leaving it out is
     * why the first version could not fail.
     *
     * src/server.js mounts cors({ origin: CORS_ORIGIN or '*' }) ahead of every
     * route. tests/helpers.js sets CORS_ORIGIN to the test server's own origin,
     * so the cors package emits Access-Control-Allow-Origin only for a request
     * whose Origin MATCHES — and a request with no Origin at all gets nothing
     * from it either way. A test that sent no Origin therefore asserted an
     * absence that was already there, and the mutation which deleted the
     * removeHeader calls passed it.
     *
     * So this sends the one Origin the global CORS would allow. That is also
     * the realistic threat for a server-to-server API: not some unrelated site,
     * but script running on the studio's OWN origin — where a cross-origin
     * read would be permitted by that global policy if this surface did not
     * take the header off. */
    /* THE ORIGIN THE HARNESS ALLOWS, built the way tests/helpers.js builds it:
       `http://localhost:<port>`. Not server.base, which spells the same server
       `http://127.0.0.1:<port>` — and the two are different strings to the
       cors package, so using the wrong one asserted that a policy was live
       when it was simply not matching. */
    const port = new URL(server.base).port;
    const allowedOrigin = `http://localhost:${port}`;

    /* FIRST, PROOF THAT THE GLOBAL POLICY IS LIVE: an ordinary route does get
       the header for that Origin. Without this the assertion below could pass
       because CORS is switched off rather than because this surface removed
       it. */
    const ordinary = await raw(server.base, '/health', { headers: { Origin: allowedOrigin } });
    assert.strictEqual(ordinary.headers['access-control-allow-origin'], allowedOrigin,
      `the global CORS policy is active for ${allowedOrigin}`);

    const res = await raw(server.base, '/v1/ping',
      { headers: { Authorization: `Bearer ${issued.token}`, Origin: allowedOrigin } });
    assert.strictEqual(res.status, 200, res.text.slice(0, 200));
    const headers = res.headers || {};
    /* THE ONE THAT WOULD HAVE BEEN SILENTLY WRONG. src/server.js mounts
       cors({origin:'*'}) globally ahead of every route, so this surface
       INHERITS a permissive header unless it takes it off — and left in place,
       any web page could read this API from the browser of a visitor whose
       machine held a token. */
    assert.strictEqual(headers['access-control-allow-origin'], undefined,
      `no CORS: ${JSON.stringify(headers)}`);
    assert.strictEqual(headers['access-control-allow-credentials'], undefined);
    assert.match(String(headers['cache-control'] || ''), /no-store/);
    assert.strictEqual(headers['x-content-type-options'], 'nosniff');
    assert.ok(!headers['set-cookie'], 'and it sets no cookie');
  });

  /* ---- the step-up ----------------------------------------------------- */

  await t.test('create, rotate and revoke each need the password again', async () => {
    const made = await createClient({ name: 'Step Up' });

    for (const [what, path] of [
      ['create', '/admin/reporting-api/clients'],
      ['rotate', `/admin/reporting-api/clients/${made.client.id}/rotate`],
      ['revoke', `/admin/reporting-api/clients/${made.client.id}/revoke`],
    ]) {
      /* NO PASSWORD IS A 400 AND A WRONG ONE IS A 403, which is src/step-up.js's
         own distinction and worth keeping rather than flattening: the first is
         a request that forgot a field and the second is a request that failed a
         check. Both refuse; only the second is worth a studio noticing. */
      const none = await as(path, { method: 'POST', body: { name: 'X', scopes: ['assets'] } });
      assert.strictEqual(none.status, 400, `${what} with no password: ${JSON.stringify(none.body)}`);
      assert.strictEqual(none.body.field, 'password');
      const wrong = await as(path, {
        method: 'POST', body: { name: 'X', scopes: ['assets'], password: 'not-the-password' },
      });
      assert.strictEqual(wrong.status, 403, `${what} with the wrong one: ${JSON.stringify(wrong.body)}`);
    }

    /* AND THE PASSWORD IS NOWHERE IN THE AUDIT TRAIL. */
    const log = await sql(cfg,
      "SELECT summary, changes FROM activity_log WHERE summary LIKE '%Reporting API%'");
    assert.ok(log.length, 'the actions are audited');
    const whole = JSON.stringify(log);
    assert.ok(!whole.includes(PASSWORD), 'no password in the audit trail');
    assert.ok(!whole.includes(made.token), 'and no token either');
    assert.match(whole, /password re-entered/, 'but the fact of the step-up is recorded');
  });

  /* ---- failed-auth throttling and the notice --------------------------- */

  await t.test('repeated failures are throttled and raise a notice', async () => {
    const auth = require('../src/middleware/api-auth');
    assert.strictEqual(auth.FAIL_MAX, 20);

    let got429 = false;
    for (let i = 0; i < auth.FAIL_MAX + 2; i += 1) {
      const res = await bearer(`frg_rpt_wrong-${i}`, '/v1/ping');
      if (res.status === 429) { got429 = true; break; }
      assert.strictEqual(res.status, 401, `attempt ${i}: ${JSON.stringify(res.body)}`);
    }
    assert.ok(got429, 'a run of failures is eventually throttled');

    /* THE NOTICE, TO WHOEVER MAY MANAGE CLIENTS. It names the address and the
       count and nothing about what was attempted.
       
       POLLED, like the call log and for the same reason: it is raised
       fire-and-forget from the refusal path, because a notification that
       cannot be raised must never fail a refusal. */
    let notices = [];
    for (let i = 0; i < 60 && !notices.length; i += 1) {
      notices = await sql(cfg,
        "SELECT detail FROM notifications WHERE kind = 'api_auth_failures'");
      if (!notices.length) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(notices.length, 'a notice was raised');
    assert.match(notices[0].detail, /were refused/i);
    assert.ok(!/frg_rpt_wrong/.test(notices[0].detail), 'with no attempted token in it');
  });
});
