/* PROMPT 80, IN A REAL BROWSER: ISSUING A TOKEN AND WATCHING IT WORK.
 *
 * ===========================================================================
 * WHY A BROWSER SUITE FOR AN API. Because the API is not the part somebody
 * gets wrong. The part somebody gets wrong is the screen that issues the
 * token: a token shown once and lost, a password field that does not refuse,
 * a Revoke that does not take effect, a client list that does not say a token
 * has expired. Every one of those is a Settings screen behaviour, and none of
 * them is visible from the server's own tests.
 *
 * THE WHOLE APPLICATION, NOT A FIXTURE. The server serves public/index.html
 * itself, so this signs in through the real login form and clicks the real
 * Settings section. Then it takes the token the screen showed and calls the
 * API with it from this process — which is the thing a studio actually does,
 * and the one assertion that proves the screen and the API agree.
 *
 * NO NATIVE DIALOGS (Prompt 39). Every message is in the page; a dialog opened
 * here fails the case that opened it.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const { config, resetSchema, startServer, stopServer, api, openStudio, sql,
  SKIP_REASON } = require('./helpers');

let chromium = null;
try { chromium = require('playwright-core').chromium; } catch { chromium = null; }
const CANDIDATES = [process.env.CHROMIUM_PATH, '/opt/pw-browsers/chromium', '/usr/bin/chromium']
  .filter(Boolean);
const EXECUTABLE = CANDIDATES.find((p) => {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}) || null;

const cfg = config('apibrowser');
const BROWSER_SKIP = !chromium
  ? 'playwright-core is not installed — run `npm install` to include the browser tests.'
  : (!EXECUTABLE ? `No Chromium found. Looked in: ${CANDIDATES.join(', ')}.` : false);
const SKIP = cfg ? BROWSER_SKIP : SKIP_REASON;

const PASSWORD = 'Api-Browser-1!';

test('the Reporting API, from the Settings screen', { skip: SKIP }, async (t) => {
  let server;
  let origin;
  let browser = null;
  const token = {};
  const ids = {};
  const call = (p, opts = {}) => api(server.base, p, opts);
  const as = (p, opts = {}) => api(server.base, p, { ...opts, token: token.root });
  /* THE API, CALLED FROM THIS PROCESS with whatever the screen showed. */
  const pull = (p, bearer) => call(p, { headers: { Authorization: `Bearer ${bearer}` } });

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, {
      BOOTSTRAP_TOKEN: 'api-browser-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
      APP_URL: 'https://forge.test',
    });
    origin = server.base.replace(/\/api$/, '');
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'api-browser-token', name: 'Root', email: 'root@ab.test', password: PASSWORD } });
    token.root = (await call('/auth/login', { method: 'POST', body: {
      email: 'root@ab.test', password: PASSWORD } })).body.token;
    await openStudio(server.base, token.root);
    /* THE QUICK TOUR IS DISMISSED THROUGH THE ENDPOINT THE APPLICATION USES
       FOR IT: its veils lie across the page and swallow every click. */
    await as('/auth/tour-seen', { method: 'POST' });

    const client = (await as('/clients')).body.clients[0];
    const project = await as('/projects', { method: 'POST', body: {
      name: 'Shadow Realm', clientId: client.id } });
    ids.project = project.body.project.id;

    const lead = await as('/users', { method: 'POST', body: {
      name: 'Lee', email: 'lee@ab.test', role: 'team_lead', password: PASSWORD } });
    ids.lead = lead.body.user.id;
    await api(server.base, '/auth/tour-seen', { method: 'POST',
      token: (await call('/auth/login', { method: 'POST', body: {
        email: 'lee@ab.test', password: PASSWORD } })).body.token });

    browser = await chromium.launch({ executablePath: EXECUTABLE,
      args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  });

  t.after(async () => {
    if (browser) await browser.close();
    if (server) await stopServer(server);
  });

  async function visit(email = 'root@ab.test') {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    const natives = [];
    page.on('pageerror', (e) => errors.push(String(e && e.message)));
    page.on('dialog', async (d) => { natives.push(d.type()); await d.dismiss(); });
    await page.goto(origin, { waitUntil: 'load' });
    await page.waitForSelector('#loginEmail');
    await page.fill('#loginEmail', email);
    await page.fill('#loginPassword', PASSWORD);
    await page.click('#loginBtn');
    /* `state` IS A TOP-LEVEL const IN A CLASSIC SCRIPT, so it is a lexical
       binding and never a property of window. */
    await page.waitForFunction('typeof state !== "undefined" && !!state.token',
      null, { timeout: 45000 });
    /* AND THEN BOOT FINISHES, which state.token does not mean. bootApp() sets the
       token early and ends with setTab('board'), its last UI act, so any tab
       click sent in between is silently overridden and the app sits on the
       Dashboard while the test waits for a section nobody drew.
       #projectSelect is the race-free signal: renderContextPickers() fills it
       for everybody — "Choose a client first" at worst — and nothing awaits
       between that and setTab('board'), so once an option exists the stomp has
       already happened and cannot come back. Waiting on state.view after the
       click instead is the opposite mistake: satisfied at once, with the stomp
       landing after it. tests/timesheet-worked-browser.test.js has the long
       version and the wrong diagnosis it replaced. */
    await page.waitForFunction(
      'document.querySelectorAll("#projectSelect option").length > 0',
      null, { timeout: 45000 });
    /* THE BUTTON HAS TO BE REVEALED BEFORE IT CAN BE PRESSED. Every top-level
       nav button ships display:none and is shown by the UI_GATES pass that runs
       off can(), so clicking it the instant state.token appears does NOTHING —
       silently, because Playwright is happy to click a hidden element's box and
       the handler is not there to hear it. Settings then never renders, and the
       first thing to notice is a 45-second wait for a section that was never
       drawn. Waiting for `visible` is what tests/project-hold-browser.test.js
       does for the same button and the same reason. */
    await page.waitForSelector('#settingsTabBtn', { state: 'visible', timeout: 45000 });
    await page.click('#settingsTabBtn');

    const clean = () => {
      assert.deepStrictEqual(natives, [], 'a native dialog was opened');
      assert.deepStrictEqual(errors, [], `the page logged errors:\n${errors.join('\n')}`);
    };

    /* THE SECTION, DRAWN AND THEN OPENED.
     *
     * Settings is an accordion and every section starts collapsed, so each
     * control in it is present in the DOM and NOT VISIBLE — which is how the
     * first version of this suite spent thirty seconds waiting for a check box
     * it could already see. Pressing "Expand all" on arrival does not help
     * either: this panel is drawn asynchronously, so it is added AFTER that
     * click and arrives collapsed like any new section.
     *
     * So: wait for it to exist, then open it through the page's own accordion
     * function. toggleSettingsSection() rather than openSettingsSection(),
     * which is the second thing this got wrong: the latter also calls
     * scrollIntoView({ behavior: 'smooth' }), so the element it just revealed
     * is in motion and Playwright refuses to click something "not stable".
     * Both are the page's own code; this one is the half that opens, without
     * the half that animates.
     *
     * Driving the real mechanism rather than reaching in and setting a style
     * means a change to how the accordion works breaks this suite instead of
     * being missed by it. */
    const openSection = async () => {
      await page.waitForSelector('#reportingApiSection .ref-section', { timeout: 45000 });
      await page.evaluate(() => toggleSettingsSection('Reporting API', true));
      /* WAITING ON A CONTROL INSIDE THE SECTION, not on the section itself.
         Measured rather than assumed: the .ref-section wrapper is
         display:block whether the accordion is open or shut — what the
         accordion hides is the CONTENT — so waiting for the wrapper to become
         "visible" waits for a transition that never happens. The check box (or
         the note, for a reader who gets no switch) is the thing a case is
         about to touch, so it is the thing to wait for. */
      /* AND HELD OPEN ACROSS A RE-RENDER.
       *
       * The panel draws itself asynchronously and the accordion re-applies
       * itself from a MutationObserver on #settingsView, so a section opened
       * the instant its markup appears can be collapsed again a moment later
       * by that observer running over the freshly written DOM. The symptom was
       * precise and confusing: the wait for the check box SUCCEEDED and the
       * click that followed said "element is not visible".
       *
       * So: open, confirm, and confirm again after a pause — twice in
       * agreement before acting. Not a blanket sleep: it fails in the same
       * 45 seconds if the section genuinely never opens, and it re-presses the
       * page's own toggle rather than reaching in and setting a style.
       *
       * AND WHY THE CASES CLICK LABELS RATHER THAN CHECK BOXES. The real cause
       * of the long hunt that produced this helper: a raw
       * <input type="checkbox"> in this application's markup renders at ZERO
       * SIZE inside its <label class="rh-day"> — the row is the control a
       * person sees and clicks. Playwright is right to refuse to click a
       * zero-size element, and my first diagnosis was wrong because the check I
       * probed with (`getClientRects().length`) is 1 even for a box with no
       * dimensions. So every case here clicks the label, which toggles the
       * input natively: the real interaction, not a way round the accordion. */
      const visible = () => page.evaluate(() => {
        const el = document.getElementById('rapiEnabled')
          || document.querySelector('#reportingApiSection .ref-note');
        return Boolean(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
      });
      const deadline = Date.now() + 45000;
      for (;;) {
        await page.evaluate(() => toggleSettingsSection('Reporting API', true));
        if (await visible()) {
          await page.waitForTimeout(250);
          if (await visible()) break;
        }
        if (Date.now() > deadline) {
          throw new Error('the Reporting API section never stayed open');
        }
        await page.waitForTimeout(150);
      }
    };

    return { page, context, errors, natives, clean, openSection, close: () => context.close() };
  }

  await t.test('a role without the keys sees no Reporting API section at all', async () => {
    const v = await visit('lee@ab.test');
    try {
      /* THE SECTION'S CONTAINER IS NOT DRAWN, which is the gating this proves —
         and the index above it does not offer it either, so there is nothing to
         click towards. */
      await v.page.waitForTimeout(500);
      assert.strictEqual(await v.page.locator('#reportingApiSection').count(), 0);
      /* AND THE SETTINGS INDEX DOES NOT OFFER IT, so there is nothing to click
         towards either. Scoped to the index rather than the whole body: the
         words "Reporting API" are also the permission GROUP's label, which
         appears on the Role Permissions screen for whoever can grant it — and
         banning them from the document entirely would be asserting that a
         Super Admin cannot be shown the key they are granting. */
      const index = await v.page.locator('.set-index').count()
        ? await v.page.textContent('.set-index') : '';
      assert.ok(!/Reporting API/.test(index),
        `the index does not offer it: ${index.slice(0, 200)}`);
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('issuing a token: the screen shows it once, and it works', async () => {
    const v = await visit();
    try {
      await v.openSection();
      /* THE SWITCH IS OFF, which is where a studio starts. */
      assert.strictEqual(await v.page.isChecked('#rapiEnabled'), false);
      /* ONE OF IT, which is worth asserting before clicking: a panel that drew
         itself twice would leave Playwright resolving a stale copy. */
      assert.strictEqual(await v.page.locator('#rapiEnabled').count(), 1);

      /* TURNED ON BY CLICKING ITS LABEL, which is what a person clicks — the
         check box is a 16-pixel square inside a sentence, and the whole row is
         a <label> wrapping it. Clicking the label toggles the input natively,
         so this is the real interaction and not a way round the accordion. */
      await v.page.click('#reportingApiSection label.rh-day');
      await v.page.waitForFunction(
        () => document.querySelector('#rapiEnabled') && document.querySelector('#rapiEnabled').checked,
        null, { timeout: 45000 });
      const settings = await as('/admin/reporting-api');
      assert.strictEqual(settings.body.enabled, true, 'the server agrees it is on');

      /* CREATE, THROUGH THE REAL MODAL. */
      await v.page.click('#rapiCreate');
      await v.page.waitForSelector('#rapiCreateWrap.show #rapiName', { timeout: 45000 });
      await v.page.fill('#rapiName', 'Finance Power BI');

      /* THE DATASET CHECK BOXES COME FROM THE SERVER'S REGISTRY, so the screen
         holds no list of its own — asserted by counting them against it. */
      const registry = require('../src/api-registry');
      const boxes = await v.page.$$eval('.rapi-scope', (els) => els.map((e) => e.value));
      assert.deepStrictEqual(boxes.slice().sort(), registry.SCOPES,
        'every grantable scope is offered, and nothing else');

      /* THE SAME LABEL CLICK AS THE SWITCH, and for the same reason — see the
         note in openSection(): the raw <input type="checkbox"> in this
         application's markup renders at zero size inside its <label>, so
         Playwright correctly refuses to click one and a person clicks the row.
         :has() picks the label that wraps a particular dataset's box. */
      await v.page.click('label.rh-day:has(.rapi-scope[value="projects"])');
      await v.page.click('label.rh-day:has(.rapi-scope[value="assets"])');
      assert.strictEqual(await v.page.isChecked('.rapi-scope[value="projects"]'), true,
        'the label click ticked the box');
      await v.page.fill('#rapiExpiry', '30');

      /* NO PASSWORD: REFUSED, IN THE PAGE. */
      await v.page.click('#rapiCreateGo');
      await v.page.waitForFunction(
        () => (document.getElementById('rapiCreateErr').textContent || '').length > 0,
        null, { timeout: 45000 });
      const refusal = await v.page.textContent('#rapiCreateErr');
      assert.match(refusal, /password/i, `the refusal is on screen: ${refusal}`);
      assert.ok(await v.page.isVisible('#rapiCreateWrap'), 'and the modal stays open');

      /* WITH THE PASSWORD: ISSUED, AND SHOWN ONCE. */
      await v.page.fill('#rapiPass', PASSWORD);
      await v.page.click('#rapiCreateGo');
      await v.page.waitForSelector('#rapiDismissToken', { timeout: 45000 });

      const shown = (await v.page.textContent('#reportingApiSection code')).trim();
      assert.match(shown, /^frg_rpt_[A-Za-z0-9_-]{43}$/, `a whole token is on screen: ${shown.slice(0, 16)}…`);
      const banner = await v.page.textContent('#reportingApiSection .ref-note');
      assert.ok(/will not be shown again/i.test(await v.page.textContent('#reportingApiSection')),
        'and the screen says so');

      /* AND IT WORKS, called from here — which is the assertion that proves the
         screen and the API agree about what was issued. */
      const ping = await pull('/v1/ping', shown);
      assert.strictEqual(ping.status, 200, JSON.stringify(ping.body));
      assert.strictEqual(ping.body.client, 'Finance Power BI');
      assert.deepStrictEqual(ping.body.datasets.slice().sort(), ['assets', 'projects']);

      const projects = await pull('/v1/projects', shown);
      assert.strictEqual(projects.status, 200, JSON.stringify(projects.body));
      assert.ok(projects.body.data.some((p) => p.id === ids.project), 'and reads the studio');

      /* A DATASET IT WAS NOT GIVEN IS REFUSED. */
      assert.strictEqual((await pull('/v1/users', shown)).status, 403);

      /* DISMISSED, AND IT IS GONE FROM THE SCREEN FOR GOOD. */
      await v.page.click('#rapiDismissToken');
      await v.page.waitForFunction(
        () => !document.querySelector('#rapiDismissToken'), null, { timeout: 45000 });
      const after = await v.page.textContent('#reportingApiSection');
      assert.ok(!after.includes(shown), 'the token is no longer anywhere on the screen');
      /* THE PREFIX IS, which is what lets somebody tell two credentials apart
         when deciding which to revoke. */
      assert.ok(after.includes(shown.slice(0, 12)), 'but its prefix is');

      ids.token = shown;
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('the usage count and the log entry appear on the screen', async () => {
    /* CALLED A FEW TIMES FROM HERE, then the screen reloaded — which is how a
       studio checks that its BI tool is actually pulling. */
    for (let i = 0; i < 3; i += 1) await pull('/v1/projects?limit=5', ids.token);

    /* THE WRITES ARE FIRE-AND-FORGET, so wait for them before drawing. */
    for (let i = 0; i < 40; i += 1) {
      const rows = await sql(cfg, "SELECT COUNT(*) AS n FROM api_call_log WHERE dataset = 'projects'");
      if (Number(rows[0].n) >= 3) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const v = await visit();
    try {
      await v.openSection();
      const text = await v.page.textContent('#reportingApiSection');

      /* THE CLIENT IS LISTED, ACTIVE, WITH ITS DATASETS AND ITS EXPIRY. */
      assert.ok(text.includes('Finance Power BI'), 'the client is listed');
      assert.ok(/Active/.test(text), 'and reads as active');

      /* AND THE USAGE TABLE HAS THE CALLS, with the dataset named and no token
         anywhere on the screen. */
      assert.ok(/projects/.test(text), 'the dataset appears in the usage table');
      assert.ok(!text.includes(ids.token), 'and the token does not');

      const rows = await v.page.$$eval('#reportingApiSection table tbody tr',
        (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
      assert.ok(rows.some((r) => /projects/.test(r) && /200/.test(r)),
        `a served call is on the screen: ${rows.slice(0, 4).join(' || ')}`);
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('rotating with a grace period keeps the old token working', async () => {
    const v = await visit();
    try {
      await v.openSection();
      await v.page.click('[data-rapi-rotate]');
      await v.page.waitForSelector('#rapiRotateWrap.show', { timeout: 45000 });

      /* THE GRACE WINDOW IS THE ONE DECISION THIS MODAL CARRIES, and it says
         what 0 is for. */
      const note = (await v.page.textContent('#rapiRotateWrap .ref-note')).replace(/\s+/g, ' ');
      assert.match(note, /Choose 0/i, `the modal explains the choice: ${note.slice(0, 120)}`);
      await v.page.selectOption('#rapiGrace', '7');
      await v.page.fill('#rapiRotatePass', PASSWORD);
      await v.page.click('#rapiRotateGo');
      await v.page.waitForSelector('#rapiDismissToken', { timeout: 45000 });

      const fresh = (await v.page.textContent('#reportingApiSection code')).trim();
      assert.match(fresh, /^frg_rpt_/);
      assert.notStrictEqual(fresh, ids.token, 'a new token');
      assert.ok((await v.page.textContent('#reportingApiSection')).includes('previous token'),
        'and the screen says the old one still works');

      /* BOTH WORK, which is the whole purpose of a grace window: issuing a new
         token must not break a report that has not been updated yet. */
      const newOne = await pull('/v1/ping', fresh);
      assert.strictEqual(newOne.status, 200, JSON.stringify(newOne.body));
      assert.strictEqual(newOne.body.using_previous_token, false);

      const oldOne = await pull('/v1/ping', ids.token);
      assert.strictEqual(oldOne.status, 200, 'the previous token still answers');
      assert.strictEqual(oldOne.body.using_previous_token, true,
        'and tells a tool it is about to stop');

      ids.rotated = fresh;
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('revoking stops both tokens at once, and the row says revoked', async () => {
    const v = await visit();
    try {
      await v.openSection();
      await v.page.click('[data-rapi-revoke]');
      await v.page.waitForSelector('#rapiRevokeWrap.show', { timeout: 45000 });
      /* THE MODAL SAYS WHAT IT WILL BREAK, rather than asking "are you sure".
         Whitespace normalised before matching: the sentence is wrapped across
         lines in the HTML source, so textContent carries the newlines and
         indentation with it — /at once/ does not match "at\n      once". */
      const warning = (await v.page.textContent('#rapiRevokeWrap .ref-note'))
        .replace(/\s+/g, ' ');
      assert.match(warning, /at once/i);
      assert.match(warning, /no undo/i);

      await v.page.fill('#rapiRevokePass', PASSWORD);
      await v.page.click('#rapiRevokeGo');
      await v.page.waitForFunction(
        () => !document.getElementById('rapiRevokeWrap').classList.contains('show'),
        null, { timeout: 45000 });
      await v.page.waitForFunction(
        () => /Revoked/.test(document.getElementById('reportingApiSection').textContent),
        null, { timeout: 45000 });

      /* BOTH TOKENS STOP — including the one inside the rotation window, which
         is what the word has to mean. */
      assert.strictEqual((await pull('/v1/ping', ids.rotated)).status, 401, 'the current token');
      assert.strictEqual((await pull('/v1/ping', ids.token)).status, 401, 'and the previous one');

      /* AND THE BUTTONS ARE GONE FROM THE ROW, because there is nothing left to
         do to a revoked client. */
      assert.strictEqual(await v.page.locator('[data-rapi-rotate]').count(), 0);
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('an expired client reads as expired, and its token does not work', async () => {
    const made = await as('/admin/reporting-api/clients', { method: 'POST', body: {
      name: 'Short Lived', scopes: ['projects'], expiryDays: 1, password: PASSWORD } });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    await sql(cfg, 'UPDATE api_clients SET expires_at = (NOW() - INTERVAL 1 DAY) WHERE id = ?',
      [made.body.client.id]);

    const v = await visit();
    try {
      await v.openSection();
      const text = await v.page.textContent('#reportingApiSection');
      assert.ok(/Expired/.test(text), 'the screen says expired rather than active');
      assert.strictEqual((await pull('/v1/ping', made.body.token)).status, 401);
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('the docs panel on the screen carries no token and offers a paging snippet',
    async () => {
      const v = await visit();
      try {
        await v.openSection();
        const text = await v.page.textContent('#reportingApiSection');

        /* THE BASE URL FROM APP_URL, so somebody can copy it rather than guess. */
        assert.ok(text.includes('https://forge.test/api/v1'), 'the base URL is on screen');
        assert.match(text, /\$FORGE_API_TOKEN/, 'curl reads the token from the environment');
        assert.match(text, /ForgeToken/, 'and Power Query from a parameter');
        assert.match(text, /List\.Generate/, 'which pages rather than fetching one page');

        /* NO TOKEN ANYWHERE ON THE WHOLE SCREEN. */
        assert.ok(!/frg_rpt_[A-Za-z0-9_-]{20,}/.test(text),
          'no token in the documentation or the list');

        /* EVERY DATASET IS DOCUMENTED, with its fields, generated from the
           registry — so this panel cannot promise something the routes do not
           serve. */
        const registry = require('../src/api-registry');
        for (const name of registry.NAMES) {
          assert.ok(text.includes(name), `${name} is documented on the screen`);
        }
        const summaries = await v.page.$$eval('#reportingApiSection details summary',
          (els) => els.map((e) => e.textContent.trim()));
        assert.strictEqual(summaries.length, registry.NAMES.length,
          'one expandable entry per dataset');
        v.clean();
      } finally { await v.close(); }
    });
});
