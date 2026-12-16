/* STAYING SIGNED IN (Prompt 88 Part A).
 *
 * The cases are mostly about what a remembered session is NOT allowed to do.
 * A longer-lived credential is only safe if every rule that governs a 12-hour
 * one governs it too, and if it can be taken away — so most of what follows is
 * the five revocation paths and the three rules it must not bypass.
 *
 * AND ONE GOLDEN CASE: a sign-in without the box is byte-for-byte the session
 * it was before this prompt. That is the claim the whole design rests on.
 */
const test = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');
const crypto = require('node:crypto');

const { config, resetSchema, startServer, stopServer, api, openStudio, sql } = require('./helpers');

const cfg = config('rememberme');
const PASSWORD = 'Remember-Me-Test-1!';

test('a remembered session, and everything that ends one', async (t) => {
  let server;
  const token = {};
  const who = {};
  const call = (p, o = {}) => api(server.base, p, o);
  const as = (k, p, o = {}) => call(p, { ...o, token: token[k] });
  const login = (email, body = {}) => call('/auth/login', { method: 'POST',
    body: { email, password: PASSWORD, ...body } });
  const liveSessions = async (userId) => Number((await sql(cfg,
    `SELECT COUNT(*) AS n FROM auth_sessions
      WHERE user_id = '${userId}' AND revoked_at IS NULL AND expires_at > NOW()`))[0].n);

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'rm-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
      /* AN ADMINISTRATOR'S RESET NEEDS A DEFAULT TO INSTALL (Prompt 70), and
         without one this server refuses with no_default_password — so a case
         asserting that a reset revokes sessions could never reach the reset.
         A fixture value, like every password in this suite. */
      DEFAULT_USER_PASSWORD: 'Remember-Me-Fixture-Default-1!' });
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'rm-token', name: 'Root', email: 'root@rm.test', password: PASSWORD } });
    token.root = (await login('root@rm.test')).body.token;
    await openStudio(server.base, token.root);
    const made = await as('root', '/users', { method: 'POST', body: {
      name: 'Ana', email: 'ana@rm.test', role: 'game_artist', password: PASSWORD } });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    who.ana = made.body.user.id;
    token.ana = (await login('ana@rm.test')).body.token;
    const lee = await as('root', '/users', { method: 'POST', body: {
      name: 'Lee', email: 'lee@rm.test', role: 'team_lead', password: PASSWORD } });
    who.lee = lee.body.user.id;
    token.lee = (await login('lee@rm.test')).body.token;
  });

  t.after(async () => { if (server) await stopServer(server); });

  await t.test('without the box, the session is exactly what it was', async () => {
    /* THE GOLDEN CASE. Three things have to still be true of an unticked
       sign-in: twelve hours, no `sid`, and NO ROW — because authenticate()
       takes the remembered branch only on a `sid`, so a token without one runs
       the code this prompt did not touch. */
    const r = await login('ana@rm.test');
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const payload = jwt.decode(r.body.token);
    assert.strictEqual(payload.sid, undefined, 'no session id');
    assert.strictEqual(payload.exp - payload.iat, 12 * 3600, 'twelve hours, as before');
    assert.strictEqual(await liveSessions(who.ana), 0, 'and nothing recorded');

    /* AND `remember: false` IS THE SAME AS NOT SAYING IT. */
    const explicit = await login('ana@rm.test', { remember: false });
    assert.strictEqual(jwt.decode(explicit.body.token).sid, undefined);
    assert.strictEqual(await liveSessions(who.ana), 0);
  });

  await t.test('with the box, a longer session that the server can take away', async () => {
    const r = await login('ana@rm.test', { remember: true });
    const payload = jwt.decode(r.body.token);
    assert.ok(payload.sid, 'the token names its session');
    assert.strictEqual(payload.exp - payload.iat, 30 * 86400, 'thirty days, the shipped default');
    assert.strictEqual(await liveSessions(who.ana), 1);

    const row = (await sql(cfg, `SELECT * FROM auth_sessions WHERE id = '${payload.sid}'`))[0];
    /* THE HASH, AND NOT THE TOKEN. This is the security rule the whole design
       hangs on, so it is compared rather than asserted about: the stored value
       must BE the digest of the token that was handed over, and the token
       itself must appear in no column. */
    assert.strictEqual(row.token_hash,
      crypto.createHash('sha256').update(r.body.token).digest('hex'));
    for (const [col, v] of Object.entries(row)) {
      assert.ok(!String(v).includes(r.body.token), `the token itself is in ${col}`);
      assert.ok(!String(v).includes(PASSWORD), `the password is in ${col}`);
    }

    const me = await call('/auth/me', { token: r.body.token });
    assert.strictEqual(me.status, 200, 'and it works');
  });

  await t.test('the five ways a session ends', async () => {
    const mint = async () => (await login('ana@rm.test', { remember: true })).body.token;
    const works = async (tok) => (await call('/auth/me', { token: tok })).status;
    /* FROM A KNOWN NUMBER. The case above left a live session behind, so the
       revoke-all count below read 3 where it expected 2 — a fact about test
       order, not about the code, and the kind of thing that makes a suite fail
       only when its cases are run together. */
    await sql(cfg, `UPDATE auth_sessions SET revoked_at = NOW()
      WHERE user_id = '${who.ana}' AND revoked_at IS NULL`);
    assert.strictEqual(await liveSessions(who.ana), 0, 'starting from none');

    /* 1. SIGNING OUT THIS DEVICE. */
    let tok = await mint();
    const list = await call('/auth/sessions', { token: tok });
    assert.strictEqual(list.status, 200);
    const mine = list.body.sessions.find((s) => s.current);
    assert.ok(mine, 'the list says which one is this device');
    const gone = await call(`/auth/sessions/${mine.id}`, { method: 'DELETE', token: tok });
    assert.strictEqual(gone.status, 200);
    assert.strictEqual(await works(tok), 401, 'the token is dead at once');

    /* 2. SIGNING OUT OF ALL DEVICES — including the one asking, deliberately:
       somebody who thinks their password is known should not be left signed in
       on the browser they typed it into. */
    const a = await mint();
    const b = await mint();
    const all = await call('/auth/sessions/revoke-all', { method: 'POST', token: a });
    assert.strictEqual(all.status, 200);
    assert.strictEqual(all.body.revoked, 2);
    assert.strictEqual(await works(a), 401, 'this one too');
    assert.strictEqual(await works(b), 401, 'and the other');

    /* 3. THEIR OWN PASSWORD CHANGE. */
    tok = await mint();
    const changed = await call('/auth/password', { method: 'POST', token: tok, body: {
      currentPassword: PASSWORD, newPassword: 'Remember-Me-Test-2!' } });
    assert.strictEqual(changed.status, 200, JSON.stringify(changed.body));
    assert.strictEqual(await liveSessions(who.ana), 0, 'no remembered session survives it');
    await call('/auth/password', { method: 'POST', token: changed.body.token, body: {
      currentPassword: 'Remember-Me-Test-2!', newPassword: PASSWORD } });

    /* 4. AN ADMINISTRATOR'S RESET. A reset exists to take an account back from
       whoever has it, so a 30-day session on a device somebody else holds must
       not outlive it. */
    tok = await mint();
    const reset = await as('root', `/users/${who.ana}/reset-password`, { method: 'POST', body: {} });
    assert.ok(reset.status === 200 || reset.status === 201, JSON.stringify(reset.body));
    assert.strictEqual(await liveSessions(who.ana), 0);
    assert.strictEqual(await works(tok), 401);
    await sql(cfg, `UPDATE users SET must_change_password = 0, password_reset_at = NULL
      WHERE id = '${who.ana}'`);
    await sql(cfg, `UPDATE users SET password_hash = (SELECT h FROM (SELECT password_hash AS h
      FROM users WHERE id = '${who.lee}') x) WHERE id = '${who.ana}'`);

    /* 5. DEACTIVATION. Access was already gone — authenticate() refuses a
       deactivated account — so what this asserts is that the ROW goes too, and
       the device list stops claiming they are signed in somewhere. */
    const leeTok = (await login('lee@rm.test', { remember: true })).body.token;
    assert.strictEqual(await liveSessions(who.lee), 1);
    const off = await as('root', `/users/${who.lee}/deactivate`, { method: 'POST', body: {} });
    assert.strictEqual(off.status, 200, JSON.stringify(off.body));
    assert.strictEqual(await liveSessions(who.lee), 0, 'the row is revoked, not merely ignored');
    assert.strictEqual(await works(leeTok), 401);
    await as('root', `/users/${who.lee}/reactivate`, { method: 'POST', body: {} });
  });

  await t.test('and the three rules it must not bypass', async () => {
    const tok = (await login('lee@rm.test', { remember: true })).body.token;
    assert.strictEqual((await call('/auth/me', { token: tok })).status, 200);

    /* A FORCED PASSWORD CHANGE still blocks the application. The flag is set
       directly here because an administrator's reset would revoke the session
       first, and what this case is about is the OTHER order: a session that was
       already open when the flag arrived. */
    await sql(cfg, `UPDATE users SET must_change_password = 1 WHERE id = '${who.lee}'`);
    const locked = await call('/assets/project/none', { token: tok });
    assert.strictEqual(locked.status, 403, JSON.stringify(locked.body));
    assert.strictEqual(locked.body.code, 'MUST_CHANGE_PASSWORD');
    await sql(cfg, `UPDATE users SET must_change_password = 0 WHERE id = '${who.lee}'`);

    /* A DEACTIVATED ACCOUNT is refused even with a live row — the row is
       revoked on deactivation, so this sets the column alone to prove the
       account check stands on its own rather than relying on that. */
    await sql(cfg, `UPDATE users SET is_active = 0 WHERE id = '${who.lee}'`);
    const dead = await call('/auth/me', { token: tok });
    assert.strictEqual(dead.status, 401);
    assert.strictEqual(dead.body.deactivated, true);
    await sql(cfg, `UPDATE users SET is_active = 1 WHERE id = '${who.lee}'`);

    /* AND PERMISSIONS ARE STILL READ PER REQUEST, which is what makes a role
       change take effect without a new sign-in. Read through the same token
       before and after. */
    const before = (await call('/auth/me', { token: tok })).body.user.permissions || [];
    await as('root', `/users/${who.lee}`, { method: 'PATCH', body: { role: 'game_artist' } });
    const after = (await call('/auth/me', { token: tok })).body.user.permissions || [];
    assert.notDeepStrictEqual(before.slice().sort(), after.slice().sort(),
      'the same remembered token sees the new role');
    await as('root', `/users/${who.lee}`, { method: 'PATCH', body: { role: 'team_lead' } });
  });

  await t.test('the device list is private, and so is ending one', async () => {
    const anaTok = (await login('ana@rm.test', { remember: true })).body.token;
    const anaList = await call('/auth/sessions', { token: anaTok });
    const anaSession = anaList.body.sessions.find((s) => s.current);

    /* SOMEBODY ELSE'S SESSION IS NOT IN YOUR LIST and cannot be ended by you.
       The 404 is the same answer as "no such session", on purpose: telling the
       two apart would let an account holder enumerate session ids. */
    const leeTok = (await login('lee@rm.test', { remember: true })).body.token;
    const leeList = await call('/auth/sessions', { token: leeTok });
    assert.ok(!leeList.body.sessions.some((s) => s.id === anaSession.id),
      'not in somebody else\'s list');
    const poke = await call(`/auth/sessions/${anaSession.id}`, { method: 'DELETE', token: leeTok });
    assert.strictEqual(poke.status, 404);
    assert.strictEqual((await call('/auth/me', { token: anaTok })).status, 200,
      'and it still works');

    /* AND NOT EVEN A SUPER ADMIN REACHES IT THROUGH THIS ROUTE — the user id in
       every query comes from req.user, so there is no shape of call that reads
       another account's. A Super Admin acts through the user admin screen,
       where every act upon another account already lives and is audited. */
    const root = await call(`/auth/sessions/${anaSession.id}`, { method: 'DELETE', token: token.root });
    assert.strictEqual(root.status, 404);
    assert.strictEqual((await call('/auth/me', { token: anaTok })).status, 200);
  });

  await t.test('an expired session is refused, and the row is the thing that expires', async () => {
    const tok = (await login('ana@rm.test', { remember: true })).body.token;
    const sid = jwt.decode(tok).sid;
    /* THE JWT IS STILL VALID — thirty days of it — and the row is not. Backdated
       rather than waited for, which is the only way to test an expiry at all,
       and it proves the row is load-bearing: if authenticate() trusted the JWT
       alone this would still pass. */
    await sql(cfg, `UPDATE auth_sessions SET expires_at = DATE_SUB(NOW(), INTERVAL 1 HOUR)
      WHERE id = '${sid}'`);
    const r = await call('/auth/me', { token: tok });
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.body.code, 'SESSION_REVOKED');
    /* DECODED, NOT VERIFIED: the server runs in its own process with its own
       JWT_SECRET, which this one does not have — verifying here only ever
       tested whether the two happened to share a secret. The claim is about the
       token's own expiry, which is in the payload either way. */
    const payload = jwt.decode(tok);
    assert.ok(payload.exp * 1000 > Date.now(), 'while the token itself has weeks left');
  });

  await t.test('the switch, and the key', async () => {
    /* THE SWITCH OFF: the flag is ignored and an ORDINARY session is issued —
       not a refusal. Refusing the sign-in would lock somebody out of the
       application to enforce a preference about its convenience. */
    const off = await as('root', '/admin/settings/auth', { method: 'PUT',
      body: { rememberEnabled: false } });
    assert.strictEqual(off.status, 200, JSON.stringify(off.body));
    const r = await login('ana@rm.test', { remember: true });
    assert.strictEqual(r.status, 200, 'still signed in');
    assert.strictEqual(jwt.decode(r.body.token).sid, undefined, 'with an ordinary session');

    /* AND THE SCREEN IS TOLD, before anybody types, by the one endpoint that
       can answer without a sign-in. */
    const opts = await call('/auth/sign-in-options');
    assert.strictEqual(opts.status, 200);
    assert.strictEqual(opts.body.remember, false);
    assert.strictEqual(opts.body.forgot, true, 'and the other switch is independent');

    await as('root', '/admin/settings/auth', { method: 'PUT', body: { rememberEnabled: true } });
    assert.strictEqual((await call('/auth/sign-in-options')).body.remember, true);

    /* THE KEY IS HELD BY EVERY ROLE, which is the shipped default and is pinned
       here as well as in the permission-defaults test — a non-restrictive
       feature that quietly became restrictive would not show up anywhere else. */
    const roles = require('../src/roles');
    const catalog = require('../src/permission-catalog');
    const without = roles.roleKeys()
      .filter((k) => { const d = roles.roleDef(k); return d && !catalog.BY_KEY.get('auth.remember_me').impliedBy(d); });
    assert.deepStrictEqual(without, [], 'every designation may stay signed in');
  });

  await t.test('a designation the studio withheld it from gets an ordinary session', async () => {
    /* THE CASE THAT MAKES THE SERVER'S KEY CHECK REACHABLE AT ALL.
     *
     * The key's default is "every role", so a mutation deleting the check
     * survived the whole suite — I took that for unobservable at first, the way
     * Prompt 86's F8 genuinely is. It is not: src/role-permissions.js reads a
     * role's EXPLICIT rows when it has them, so a Super Admin editing a
     * designation on the Role Permissions screen can leave this key out, and
     * from then on the check decides something.
     *
     * AND WHAT IT DECIDES IS NOT A REFUSAL. An ordinary session is issued —
     * locking somebody out of the application to enforce a preference about its
     * convenience would be the wrong trade, and the person at the screen cannot
     * tell a withheld check box from a broken password. */
    /* WITHHELD IS AN EXPLICIT `enabled = 0`, NOT A MISSING ROW. An absent row is
       a GAP, and ownFor() tops gaps up at their catalogue default on purpose —
       so that a key added to the catalogue after a role was edited reads as its
       default rather than as "not allowed". My first version of this deleted
       every row and inserted the others, which left this key absent and
       therefore still held. */
    await sql(cfg,
      `REPLACE INTO role_permissions (role_key, permission_key, enabled) VALUES (?, ?, 0)`,
      ['game_artist', 'auth.remember_me']);
    /* AND FROM A KNOWN NUMBER — the third case in this suite to need it. Every
       case that COUNTS rows has to clear them first, because the cases above
       leave live sessions behind by design; a count is only an assertion about
       this case if this case is the only thing that could have made a row. */
    await sql(cfg, `UPDATE auth_sessions SET revoked_at = NOW()
      WHERE user_id = '${who.ana}' AND revoked_at IS NULL`);

    const r = await login('ana@rm.test', { remember: true });
    assert.strictEqual(r.status, 200, `still signed in: ${JSON.stringify(r.body)}`);
    assert.strictEqual(jwt.decode(r.body.token).sid, undefined,
      'and with an ordinary session rather than a remembered one');
    assert.strictEqual(await liveSessions(who.ana), 0, 'nothing was recorded');

    /* AND GRANTING IT BACK IS ENOUGH — no restart, no new catalogue, because
       the check reads the effective set per sign-in. */
    await sql(cfg,
      `REPLACE INTO role_permissions (role_key, permission_key, enabled) VALUES (?, ?, 1)`,
      ['game_artist', 'auth.remember_me']);
    const again = await login('ana@rm.test', { remember: true });
    assert.ok(jwt.decode(again.body.token).sid, 'remembered again');
    await sql(cfg,
      `DELETE FROM role_permissions WHERE role_key = 'game_artist'
        AND permission_key = 'auth.remember_me'`);
  });

  await t.test('the page and the server agree about which surfaces tick it', () => {
    /* THE MIRROR, CHARACTER FOR CHARACTER. There is no build step, so the page
       carries a copy; this is what stops the two drifting. Named markers
       because public/index.html holds several mirrored blocks and an unnamed
       pair matched the wrong one when this was first written. */
    const fs = require('node:fs');
    const path = require('node:path');
    const cut = (text) => {
      const m = text.match(
        /\/\* ===== MIRROR START: surface ===== \*\/\n([\s\S]*?)\/\* ===== MIRROR END: surface ===== \*\//);
      return m && m[1];
    };
    const root = path.join(__dirname, '..');
    const serverCopy = cut(fs.readFileSync(path.join(root, 'src/auth-sessions.js'), 'utf8'));
    const pageCopy = cut(fs.readFileSync(path.join(root, 'public/index.html'), 'utf8'));
    assert.ok(serverCopy && serverCopy.length > 200, 'the server block is there');
    assert.strictEqual(pageCopy, serverCopy, 'the page copy is identical');

    const authSessions = require('../src/auth-sessions');
    const UA = {
      desktop: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130 Electron/33.0.0 Safari/537.36',
      browser: 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/130 Safari/537.36',
      iphoneBrowser: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/604.1',
    };
    assert.strictEqual(authSessions.surfaceOf(UA.desktop), 'desktop');
    assert.strictEqual(authSessions.surfaceOf(UA.browser), 'browser');
    /* SAFARI ON AN IPHONE IS A BROWSER, which is the case worth pinning: it is
       a phone, and without the native bridge it is somebody's browser on it. */
    assert.strictEqual(authSessions.surfaceOf(UA.iphoneBrowser), 'browser');
    assert.strictEqual(authSessions.surfaceOf(UA.iphoneBrowser, true), 'app',
      'the installed app says so through the bridge, not the user agent');

    assert.strictEqual(authSessions.rememberDefaultFor('desktop'), true);
    assert.strictEqual(authSessions.rememberDefaultFor('app'), true);
    assert.strictEqual(authSessions.rememberDefaultFor('browser'), false);
  });

  await t.test('the page markup carries what a password manager looks for', () => {
    /* ITEM A7, ASSERTED ON THE MARKUP rather than only in a browser: these four
       attributes are the whole of "remember my password", because the password
       is remembered by the BROWSER'S store and nothing else may remember it. */
    const fs = require('node:fs');
    const page = fs.readFileSync(require('node:path').join(__dirname, '..', 'public/index.html'), 'utf8');
    assert.match(page, /<form class="login-panel" id="loginForm"/, 'a real form');
    assert.match(page, /id="loginBtn"[^>]*type="submit"/,
      'and a submit button — a click handler is not a form submission, and a '
      + 'submission is what Chrome and Safari offer to save on');
    assert.match(page, /id="loginEmail"[^>]*autocomplete="username"/);
    assert.match(page, /id="loginPassword"[^>]*autocomplete="current-password"/);
    for (const id of ['resetPw', 'resetPw2']) {
      assert.ok(new RegExp(`id="${id}"[^>]*autocomplete="new-password"`).test(page),
        `${id} is marked new-password`);
    }
    /* AND NOTHING KEEPS A PASSWORD. The username may be kept on the device;
       the password may not, by anything, anywhere. */
    assert.match(page, /localStorage\.setItem\('zvky_last_user'/, 'the username may be kept');
    assert.ok(!/localStorage\.setItem\([^)]*[Pp]assword/.test(page),
      'and no password is ever written to storage');
  });
});
