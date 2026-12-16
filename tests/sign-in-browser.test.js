/* THE SIGN-IN SCREEN, IN A REAL BROWSER (Prompt 88).
 *
 * What only a browser can tell apart: that the form is a FORM, that the box's
 * default follows the device, that both panels are in-page with no native
 * dialog anywhere, that the emailed link opens its own screen without touching
 * whatever token the browser was holding, and that a password reaches no
 * storage on any of it.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const crypto = require('node:crypto');

const { config, resetSchema, startServer, stopServer, api, openStudio, sql,
  SKIP_REASON } = require('./helpers');

let chromium = null;
try { chromium = require('playwright-core').chromium; } catch { chromium = null; }
const CANDIDATES = [process.env.CHROMIUM_PATH, '/opt/pw-browsers/chromium', '/usr/bin/chromium']
  .filter(Boolean);
const EXECUTABLE = CANDIDATES.find((p) => {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}) || null;

const cfg = config('signinbrowser');
const BROWSER_SKIP = !chromium
  ? 'playwright-core is not installed — run `npm install` to include the browser tests.'
  : (!EXECUTABLE ? `No Chromium found. Looked in: ${CANDIDATES.join(', ')}.` : false);
const SKIP = cfg ? BROWSER_SKIP : SKIP_REASON;

const PASSWORD = 'Sign-In-Browser-1!';
/* A desktop user agent, which is how the page knows it is in the wrapper: the
   wrapper itself exposes NOTHING to the hosted page, on purpose — see
   desktop/src/preload.js. */
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/130.0.0.0 Electron/33.0.0 Safari/537.36';

test('signing in, and getting back in, from a browser', { skip: SKIP }, async (t) => {
  let server, origin, browser = null;
  const token = {};
  const who = {};
  const call = (p, o = {}) => api(server.base, p, o);
  const as = (p, o = {}) => call(p, { ...o, token: token.root });

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'sib-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
      APP_URL: 'https://forge.test', PASSWORD_RESET_RATE_MAX: '1000' });
    origin = server.base.replace(/\/api$/, '');
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'sib-token', name: 'Root', email: 'root@sib.test', password: PASSWORD } });
    token.root = (await call('/auth/login', { method: 'POST', body: {
      email: 'root@sib.test', password: PASSWORD } })).body.token;
    await openStudio(server.base, token.root);
    await as('/auth/tour-seen', { method: 'POST' });
    const made = await as('/users', { method: 'POST', body: {
      name: 'Ana', email: 'ana@sib.test', role: 'game_artist', password: PASSWORD } });
    who.ana = made.body.user.id;
    await api(server.base, '/auth/tour-seen', { method: 'POST',
      token: (await call('/auth/login', { method: 'POST', body: {
        email: 'ana@sib.test', password: PASSWORD } })).body.token });

    browser = await chromium.launch({ executablePath: EXECUTABLE,
      args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  });

  t.after(async () => {
    if (browser) await browser.close();
    if (server) await stopServer(server);
  });

  async function visit(url = origin, userAgent = null) {
    const context = await browser.newContext(userAgent ? { userAgent } : {});
    const page = await context.newPage();
    const errors = [];
    const natives = [];
    page.on('pageerror', (e) => errors.push(String(e && e.message)));
    page.on('dialog', async (d) => { natives.push(d.type()); await d.dismiss(); });
    await page.goto(url, { waitUntil: 'load' });
    return {
      page,
      context,
      clean: () => {
        assert.deepStrictEqual(natives, [], 'a native dialog was opened');
        assert.deepStrictEqual(errors, [], `the page logged errors:\n${errors.join('\n')}`);
      },
      close: () => context.close(),
    };
  }

  /* THE LIVE LINK, FOUND BY ITS ROW. email_outbox is keyed by a uuid, so
     "the latest mail" cannot be asked for — see tests/forgot-password.test.js. */
  const liveLinkFor = async (userId, email) => {
    const rows = await sql(cfg, `SELECT token_hash FROM password_resets
      WHERE user_id = '${userId}' AND used_at IS NULL AND expires_at > NOW()`);
    assert.strictEqual(rows.length, 1, 'exactly one live reset row');
    for (const m of await sql(cfg,
      `SELECT body_text FROM email_outbox WHERE recipient = '${email}'`)) {
      const tok = decodeURIComponent(((String(m.body_text).match(/reset=([^\s&]+)/) || [])[1]) || '');
      if (tok && crypto.createHash('sha256').update(tok).digest('hex') === rows[0].token_hash) return tok;
    }
    throw new Error('no mail carries the live token');
  };

  await t.test('the markers a credential store looks for are all there', async () => {
    const v = await visit();
    try {
      await v.page.waitForSelector('#loginEmail');
      await v.page.waitForSelector('#loginRememberRow:not([style*="display: none"])',
        { timeout: 20000 });
      const got = await v.page.evaluate(() => ({
        /* THE FORM AND ITS SUBMIT BUTTON. Chrome and Safari offer to save on a
           SUBMISSION; a click handler on a button that is not type=submit is
           not one, so the attributes alone would not have been enough. */
        isForm: (document.getElementById('loginForm') || {}).tagName,
        buttonType: (document.getElementById('loginBtn') || {}).type,
        user: (document.getElementById('loginEmail') || {}).autocomplete,
        pass: (document.getElementById('loginPassword') || {}).autocomplete,
        names: [(document.getElementById('loginEmail') || {}).name,
          (document.getElementById('loginPassword') || {}).name],
      }));
      assert.strictEqual(got.isForm, 'FORM');
      assert.strictEqual(got.buttonType, 'submit');
      assert.strictEqual(got.user, 'username');
      assert.strictEqual(got.pass, 'current-password');
      assert.deepStrictEqual(got.names, ['username', 'password']);
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('the default follows the device, and the person can overrule it', async () => {
    const inBrowser = await visit();
    try {
      await inBrowser.page.waitForSelector('#loginRemember');
      await inBrowser.page.waitForTimeout(900);
      assert.strictEqual(await inBrowser.page.isChecked('#loginRemember'), false,
        'a browser may be a shared machine');
      inBrowser.clean();
    } finally { await inBrowser.close(); }

    const inDesktop = await visit(origin, DESKTOP_UA);
    try {
      await inDesktop.page.waitForSelector('#loginRemember');
      await inDesktop.page.waitForTimeout(900);
      assert.strictEqual(await inDesktop.page.isChecked('#loginRemember'), true,
        'the desktop app is installed on a device somebody owns');
      /* AND UNTICKING STICKS ACROSS A FAILED SIGN-IN. Somebody who unticked it
         and then mistyped their password must not have it re-ticked under them
         on the retry. */
      await inDesktop.page.click('.login-check[for="loginRemember"]');
      assert.strictEqual(await inDesktop.page.isChecked('#loginRemember'), false);
      await inDesktop.page.fill('#loginEmail', 'root@sib.test');
      await inDesktop.page.fill('#loginPassword', 'wrong-on-purpose-1!');
      await inDesktop.page.click('#loginBtn');
      await inDesktop.page.waitForTimeout(1200);
      assert.strictEqual(await inDesktop.page.isChecked('#loginRemember'), false,
        'still unticked after a refusal');
      inDesktop.clean();
    } finally { await inDesktop.close(); }
  });

  await t.test('ticked: the session is recorded, survives a reload, and can be ended', async () => {
    const v = await visit();
    try {
      await v.page.waitForSelector('#loginRemember');
      await v.page.waitForTimeout(900);
      await v.page.click('.login-check[for="loginRemember"]');
      await v.page.fill('#loginEmail', 'ana@sib.test');
      await v.page.fill('#loginPassword', PASSWORD);
      await v.page.click('#loginBtn');
      await v.page.waitForFunction('typeof state !== "undefined" && !!state.token',
        null, { timeout: 45000 });

      const live = await sql(cfg, `SELECT COUNT(*) AS n FROM auth_sessions
        WHERE user_id = '${who.ana}' AND revoked_at IS NULL`);
      assert.strictEqual(Number(live[0].n), 1);

      /* THE USERNAME IS KEPT; THE PASSWORD IS NOWHERE. Scanned across all of
         localStorage rather than checked key by key — the claim is about the
         whole store. */
      const store = await v.page.evaluate(() => {
        const out = {};
        for (const k of Object.keys(localStorage)) out[k] = localStorage.getItem(k);
        return out;
      });
      assert.strictEqual(store.zvky_last_user, 'ana@sib.test');
      for (const [k, val] of Object.entries(store)) {
        assert.ok(!String(val).includes(PASSWORD), `the password is in localStorage under ${k}`);
      }

      /* CLOSED AND REOPENED, which is the owner's own words for what this is
         for: the same browser profile, a fresh page load. */
      await v.page.reload({ waitUntil: 'load' });
      await v.page.waitForFunction('typeof state !== "undefined" && !!state.token',
        null, { timeout: 45000 });

      /* AND ENDED FROM PROFILE. The list names the device and marks this one. */
      await v.page.evaluate(() => openProfileModal());
      await v.page.waitForSelector('#pf_devices .pf-device', { timeout: 20000 });
      const text = await v.page.textContent('#pf_devices');
      assert.match(text, /this device/);
      await v.page.click('#pf_devices [data-signout]');
      /* SIGNING OUT THE DEVICE YOU ARE ON ends this session, so the page leaves. */
      await v.page.waitForSelector('#loginEmail', { state: 'visible', timeout: 20000 });
      const after = await sql(cfg, `SELECT COUNT(*) AS n FROM auth_sessions
        WHERE user_id = '${who.ana}' AND revoked_at IS NULL`);
      assert.strictEqual(Number(after[0].n), 0);
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('unticked: no row, and the reload asks for a password again', async () => {
    /* FROM A KNOWN NUMBER. The case above leaves a session behind when it fails
       part way, and this one's whole claim is "nothing was recorded" — which a
       leftover row contradicts for a reason that has nothing to do with it. */
    await sql(cfg, `UPDATE auth_sessions SET revoked_at = NOW()
      WHERE user_id = '${who.ana}' AND revoked_at IS NULL`);
    const v = await visit();
    try {
      await v.page.waitForSelector('#loginEmail');
      await v.page.waitForTimeout(900);
      assert.strictEqual(await v.page.isChecked('#loginRemember'), false);
      await v.page.fill('#loginEmail', 'ana@sib.test');
      await v.page.fill('#loginPassword', PASSWORD);
      await v.page.click('#loginBtn');
      await v.page.waitForFunction('typeof state !== "undefined" && !!state.token',
        null, { timeout: 45000 });
      const live = await sql(cfg, `SELECT COUNT(*) AS n FROM auth_sessions
        WHERE user_id = '${who.ana}' AND revoked_at IS NULL`);
      assert.strictEqual(Number(live[0].n), 0, 'nothing is recorded for an ordinary session');
      /* AND THE USERNAME IS CLEARED, which is how somebody takes it off a
         machine they are leaving. */
      assert.strictEqual(await v.page.evaluate(() => localStorage.getItem('zvky_last_user')), null);
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('forgot password: one sentence, in page, for anybody', async () => {
    const v = await visit();
    try {
      await v.page.waitForSelector('#forgotOpen:not([style*="display: none"])', { timeout: 20000 });
      await v.page.click('#forgotOpen');
      await v.page.waitForSelector('#forgotWho', { state: 'visible' });

      const said = [];
      for (const whoStr of ['ana@sib.test', 'nobody@nowhere.test']) {
        await v.page.fill('#forgotWho', whoStr);
        await v.page.click('#forgotSend');
        await v.page.waitForSelector('#forgotOk', { state: 'visible', timeout: 20000 });
        said.push((await v.page.textContent('#forgotOk')).trim());
      }
      assert.strictEqual(said[0], said[1],
        'a real account and a made-up one are told the same thing');
      assert.match(said[0], /If an account matches/);

      /* AND BACK, so somebody who typed the wrong thing is not stuck. */
      await v.page.click('#forgotBack');
      await v.page.waitForSelector('#loginPassword', { state: 'visible' });
      /* v.clean() asserts no NATIVE dialog was opened anywhere in this. */
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('the emailed link: its own screen, used once', async () => {
    const link = await liveLinkFor(who.ana, 'ana@sib.test');
    const v = await visit(`${origin}/?reset=${encodeURIComponent(link)}`);
    try {
      await v.page.waitForSelector('#resetPw', { state: 'visible', timeout: 20000 });
      /* THE TOKEN IS OUT OF THE ADDRESS BAR, because a reset link left in a URL
         ends up in history, in a screenshot, and in the next person's bar. */
      assert.strictEqual(await v.page.evaluate(() => location.search), '');
      /* AND THE SIGN-IN SCREEN IS NOT SHOWN UNDERNEATH IT. */
      assert.ok(!(await v.page.isVisible('#loginPassword')), 'the sign-in panel is put away');

      /* SHOW WHAT I AM TYPING, which is the one thing a password field makes
         hard and the reason somebody mistypes a new password twice. */
      await v.page.fill('#resetPw', 'Ana-From-Browser-4!');
      assert.strictEqual(await v.page.getAttribute('#resetPw', 'type'), 'password');
      await v.page.click('.login-check[for="resetShow"]');
      assert.strictEqual(await v.page.getAttribute('#resetPw', 'type'), 'text');

      await v.page.fill('#resetPw2', 'Ana-From-Browser-5!');
      await v.page.click('#resetGo');
      await v.page.waitForSelector('#resetErr', { timeout: 20000 });
      assert.match(await v.page.textContent('#resetErr'), /do not match/);

      await v.page.fill('#resetPw2', 'Ana-From-Browser-4!');
      await v.page.click('#resetGo');
      await v.page.waitForSelector('#resetOk', { state: 'visible', timeout: 20000 });
      assert.match(await v.page.textContent('#resetOk'), /Sign in with it now/);
      /* NO AUTO-LOGIN: the page does not hold a token afterwards. */
      assert.strictEqual(await v.page.evaluate(() => localStorage.getItem('zvky_token')), null);
      v.clean();
    } finally { await v.close(); }

    assert.strictEqual((await call('/auth/login', { method: 'POST', body: {
      email: 'ana@sib.test', password: PASSWORD } })).status, 401, 'the old password is dead');
    assert.strictEqual((await call('/auth/login', { method: 'POST', body: {
      email: 'ana@sib.test', password: 'Ana-From-Browser-4!' } })).status, 200);

    /* REUSED, FROM A FRESH BROWSER: the panel says the link is spent and offers
       a way onward rather than leaving a dead end. */
    const again = await visit(`${origin}/?reset=${encodeURIComponent(link)}`);
    try {
      await again.page.waitForSelector('#resetErr', { timeout: 20000 });
      assert.match(await again.page.textContent('#resetErr'), /invalid or has expired/);
      assert.strictEqual(await again.page.isDisabled('#resetGo'), true);
      await again.page.click('#resetBack');
      await again.page.waitForSelector('#loginPassword', { state: 'visible' });
      again.clean();
    } finally { await again.close(); }
  });

  await t.test('both switches off, and neither control is drawn', async () => {
    const off = await as('/admin/settings/auth', { method: 'PUT',
      body: { rememberEnabled: false, forgotEnabled: false } });
    assert.strictEqual(off.status, 200, JSON.stringify(off.body));
    try {
      const v = await visit();
      try {
        await v.page.waitForSelector('#loginEmail');
        await v.page.waitForTimeout(1200);
        assert.strictEqual(await v.page.isVisible('#loginRememberRow'), false);
        assert.strictEqual(await v.page.isVisible('#forgotOpen'), false);
        /* AND SIGNING IN STILL WORKS, which is the whole point of the switches
           being about the controls and not about the sign-in. */
        await v.page.fill('#loginEmail', 'root@sib.test');
        await v.page.fill('#loginPassword', PASSWORD);
        await v.page.click('#loginBtn');
        await v.page.waitForFunction('typeof state !== "undefined" && !!state.token',
          null, { timeout: 45000 });
        v.clean();
      } finally { await v.close(); }
    } finally {
      await as('/admin/settings/auth', { method: 'PUT',
        body: { rememberEnabled: true, forgotEnabled: true } });
    }
  });
});
