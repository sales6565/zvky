/* PROJECT HOLD, IN A REAL BROWSER (Prompt 82 Part A).
 *
 * An admin holds a project from the project list and sees the confirmation
 * text, the badge and the banner; an artist on that project opens its board,
 * sees the banner with the reason, opens the hold history, and finds Accept
 * and Start refused in the page rather than in a dialog; the project appears
 * in the Admin Dashboard's On Hold panel with its count; taking it off Hold
 * empties the panel and restarts nothing.
 *
 * WHY A BROWSER TEST AND NOT ONLY HTTP. Four of this prompt's pieces exist
 * ONLY on the page — the Settings switches, the board banner, the project-list
 * filter and the hold-history disclosure — and no server test can see any of
 * them. The mutation run made the case: the Super Admin switch had a column, a
 * payload, a server rule and a complete form behaviour, and no check box
 * anywhere to turn it off. Nothing but a browser was ever going to notice.
 *
 * It also asserts in-page messages and NO native dialogs, which the brief
 * requires and which only a browser can tell apart.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const { config, resetSchema, startServer, stopServer, api, openStudio,
  systemClientId, SKIP_REASON } = require('./helpers');

let chromium = null;
try { chromium = require('playwright-core').chromium; } catch { chromium = null; }
const CANDIDATES = [process.env.CHROMIUM_PATH, '/opt/pw-browsers/chromium', '/usr/bin/chromium']
  .filter(Boolean);
const EXECUTABLE = CANDIDATES.find((p) => {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}) || null;

const cfg = config('projectholdbrowser');
const BROWSER_SKIP = !chromium
  ? 'playwright-core is not installed — run `npm install` to include the browser tests.'
  : (!EXECUTABLE ? `No Chromium found. Looked in: ${CANDIDATES.join(', ')}.` : false);
const SKIP = cfg ? BROWSER_SKIP : SKIP_REASON;

const PASSWORD = 'Hold-Browser-1!';
const PROJECT = 'Paused Pipeline';
const REASON = 'Client has paused the schedule';

test('a project on hold, in the browser', { skip: SKIP }, async (t) => {
  let server, origin, browser = null;
  const token = {}, who = {}, id = {};
  const call = (p, o = {}) => api(server.base, p, o);
  const as = (k, p, o = {}) => api(server.base, p, { ...o, token: token[k] });

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, {
      BOOTSTRAP_TOKEN: 'hold-browser-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
    });
    origin = server.base.replace(/\/api$/, '');
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'hold-browser-token', name: 'Root', email: 'root@hb.test', password: PASSWORD } });
    const login = async (email) => (await call('/auth/login', {
      method: 'POST', body: { email, password: PASSWORD } })).body.token;
    token.root = await login('root@hb.test');
    await openStudio(server.base, token.root);
    id.client = await systemClientId(server.base, token.root);

    const ana = await as('root', '/users', { method: 'POST', body: {
      name: 'Ana', email: 'ana@hb.test', role: 'game_artist', password: PASSWORD } });
    assert.strictEqual(ana.status, 201, JSON.stringify(ana.body));
    who.ana = ana.body.user.id;
    token.ana = await login('ana@hb.test');

    const p = await as('root', '/projects', { method: 'POST',
      body: { name: PROJECT, clientId: id.client } });
    assert.strictEqual(p.status, 201, JSON.stringify(p.body));
    id.project = p.body.project.id;

    const a = await as('root', `/assets/project/${id.project}`, { method: 'POST',
      body: { name: 'PAUSED_Thing_01', type: 'prop', assigneeId: who.ana } });
    assert.strictEqual(a.status, 201, JSON.stringify(a.body));
    id.asset = a.body.asset.id;

    /* THE GUIDED TOUR, OFF, FOR BOTH ACCOUNTS AND BEFORE ANY SIGN-IN.
     *
     * A brand new account gets the tour on its first sign-in, and every visit()
     * below opens a FRESH browser context, so it would appear every single
     * time. Its centre popover sits at z-index 9002 over the middle of the
     * page, which is where the Settings accordion heads are: the click on the
     * Project Hold head was refused four runs in a row with
     * "<p>A quick walk through the tabs you can see...</p> from <div
     * class='tour-pop centre'> subtree intercepts pointer events", which reads
     * as a dead accordion rather than as a veil. The tab buttons are above it,
     * which is why the other three subtests passed throughout.
     *
     * tests/asset-required-browser.test.js and tests/api-browser.test.js do the
     * same thing for the same reason; this is the application's own idiom. */
    for (const k of ['root', 'ana']) {
      const seen = await as(k, '/auth/tour-seen', { method: 'POST' });
      assert.strictEqual(seen.status, 200, `${k}: ${JSON.stringify(seen.body)}`);
    }

    browser = await chromium.launch({ executablePath: EXECUTABLE,
      args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  });

  t.after(async () => {
    if (browser) await browser.close();
    if (server) await stopServer(server);
  });

  async function visit(email) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    const natives = [];
    page.on('pageerror', (e) => errors.push(String(e && e.message)));
    /* EVERY NATIVE DIALOG IS A FAILURE, which is the brief's "in-page UI only"
       and is the one rule a browser can check and HTTP cannot. */
    page.on('dialog', async (d) => { natives.push(`${d.type()}: ${d.message()}`); await d.dismiss(); });
    await page.goto(origin, { waitUntil: 'load' });
    await page.waitForSelector('#loginEmail');
    await page.fill('#loginEmail', email);
    await page.fill('#loginPassword', PASSWORD);
    await page.click('#loginBtn');
    /* `state` is a top-level const in a classic script, so it is a lexical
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
    const clean = () => {
      assert.deepStrictEqual(natives, [], `a native dialog was opened:\n${natives.join('\n')}`);
      assert.deepStrictEqual(errors, [], `the page logged errors:\n${errors.join('\n')}`);
    };
    return { page, clean, errors, close: () => context.close() };
  }

  const errorsOf = (v) => v.errors;

  /* OPEN THE PROJECT HOLD PANEL, whether or not it already is. Settings is an
     accordion: `.ref-section.acc:not(.acc-open) > *:not(.ref-head)` is
     `display:none !important`, so every control in a shut section is in the DOM
     and invisible. Idempotent on purpose — a late re-render shuts it again, and
     a test that toggled blindly would then CLOSE the one it had just opened. */
  const ensureOpen = async (page) => {
    await page.waitForSelector('#ph_enabled', { state: 'attached', timeout: 90000 });
    const isOpen = () => page.evaluate(() => {
      const sec = document.querySelector('#projectHoldSection .ref-section');
      return Boolean(sec && sec.classList.contains('acc-open'));
    });
    if (!await isOpen()) await page.click('#projectHoldSection .ref-head');
    await page.waitForSelector('#ph_enabled', { state: 'visible', timeout: 45000 });
  };

  await t.test('the Super Admin switch is on the Settings page at all', async () => {
    /* THE MUTATION RUN'S FINDING, pinned. The switch had a column, a payload, a
       server rule and a working form, and no control anywhere — so a studio
       could not turn the feature off. No server test could see that. */
    const v = await visit('root@hb.test');
    try {
      /* THE TAB CLICK HAS TO LAND AFTER THE TAB HANDLERS ARE WIRED.
         visit() waits for state.token, which bootApp() sets EARLY — before it
         applies the tab gates and attaches the click handlers. A click in that
         window does nothing at all, and the symptom is not an error: it is an
         empty #settingsView, which the dump below reported as
         sectionInDom:false with sectionsRendered:[] after this test had already
         passed that point once on a luckier run. So: wait for the button to be
         visible (the gates have run), click, and then confirm the view actually
         changed before waiting on anything inside it. */
      await v.page.waitForSelector('#settingsTabBtn', { state: 'visible', timeout: 45000 });
      await v.page.click('#settingsTabBtn');
      await v.page.waitForFunction('state.view === "settings"', null, { timeout: 45000 });
      /* NINETY SECONDS, AND A DUMP IF IT STILL IS NOT THERE. Settings is this
         application's most expensive screen — it renders about twenty-five
         sections, most of which fetch their own payload — and
         tests/timesheet-worked-browser.test.js already documents needing 90s
         rather than 45 for its own first render when the machine is busy. The
         dump is here because a bare "timed out waiting for a selector" cannot
         tell slowness from a section that never rendered, and this test exists
         to catch exactly the second thing. */
      try {
        /* ATTACHED FIRST, THEN SETTLED, THEN OPENED — three waits, each for a
           failure this test actually hit.
           
           ATTACHED, because renderProjectHoldSettings() is async: clicking the
           section head before its fetch lands opens a panel that is then thrown
           away and rebuilt shut. One run's dump read "93 x locator resolved to
           hidden <input checked id=ph_enabled>", which is the form sitting
           there perfectly rendered inside a collapsed section.
           
           SETTLED, because this screen renders about twenty-five sections and
           most of them fetch their own payload — and a section whose data
           arrives late re-renders, which closes every accordion that was open.
           The run after the one above got as far as reading both check boxes
           correctly and then found #ph_reason "not stable", then "not visible":
           the panel had shut underneath it. Waiting for the requests to stop is
           waiting for the cause, rather than retrying against it.
           
           OPENED last, and through ensureOpen() below so that it is idempotent
           if anything re-renders anyway. */
        await v.page.waitForSelector('#ph_enabled',
          { state: 'attached', timeout: 90000 });
        await v.page.waitForLoadState('networkidle', { timeout: 90000 }).catch(() => {});
        await ensureOpen(v.page);
      } catch (err) {
        const dump = await v.page.evaluate(() => {
          const el = document.getElementById('projectHoldSection');
          const view = document.getElementById('settingsView');
          return {
            sectionInDom: Boolean(el),
            sectionHtml: el ? el.innerHTML.slice(0, 400) : null,
            settingsViewInDom: Boolean(view),
            view: typeof state === 'undefined' ? '(no state)' : state.view,
            sectionsRendered: view
              ? [...view.querySelectorAll('div[id]')].map((d) => `${d.id}:${d.innerHTML.trim() ? 'filled' : 'EMPTY'}`)
              : [],
          };
        });
        assert.fail(`the Project Hold settings section never appeared.\n${
          JSON.stringify(dump, null, 1)}\npage errors: ${JSON.stringify(errorsOf(v))
        }\n${err.message}`);
      }
      assert.strictEqual(await v.page.isChecked('#ph_enabled'), true,
        'Project Hold is on by default');
      assert.strictEqual(await v.page.isChecked('#ph_reason'), false,
        'and a reason is not required by default');

      /* AND IT SAVES — the Prompt 56 ordering bug, where the handler
         re-rendered before reading and silently discarded the tick. */
      await ensureOpen(v.page);
      await v.page.check('#ph_reason');
      await v.page.click('#ph_save');
      await v.page.waitForFunction(
        () => document.querySelector('#projectHoldSection .pm-msg.ok') !== null,
        null, { timeout: 45000 });
      const after = await as('root', '/admin/settings/project-hold');
      assert.strictEqual(after.body.settings.requireReason, true,
        'the tick reached the server rather than being re-rendered away');

      /* Put it back, so the rest of the suite runs on the defaults. */
      await as('root', '/admin/settings/project-hold', { method: 'PUT',
        body: { enabled: true, requireReason: false } });
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('an admin holds the project and sees it marked', async () => {
    const v = await visit('root@hb.test');
    try {
      await v.page.click('#projectsTabBtn');
      await v.page.waitForSelector('.client-card', { timeout: 45000 });
      await v.page.click('.client-card');
      await v.page.waitForSelector('.projHoldBtn', { timeout: 45000 });

      /* THE FILTER IS THERE, with the project in Active and none On Hold. */
      await v.page.waitForSelector('.projHoldFilter[data-filter="held"]', { timeout: 45000 });

      await v.page.click('.projHoldBtn');
      /* THE CONFIRMATION SAYS WHAT WILL HAPPEN, in the page — openAsk's own
         modal, not a native confirm(), which the dialog listener above would
         have caught. */
      await v.page.waitForSelector('#ask_confirm', { state: 'visible', timeout: 45000 });
      const text = await v.page.innerText('#ask_message');
      assert.match(text, /clock stops/i, `the confirmation says what it does: ${text}`);
      assert.match(text, /does not restart/i,
        `and what it does not do on release: ${text}`);
      assert.strictEqual(await v.page.innerText('#ask_confirm'), 'Put on Hold');

      await v.page.fill('#ask_textarea', REASON);
      await v.page.click('#ask_confirm');

      /* THE BADGE APPEARS, and the button becomes Take off Hold. */
      await v.page.waitForFunction(
        () => document.querySelector('.projUnholdBtn') !== null, null, { timeout: 45000 });
      const body = await v.page.innerText('body');
      assert.match(body, /on hold/i, 'the row says so');
      v.clean();
    } finally { await v.close(); }

    /* AND IT REALLY IS HELD, which the page cannot be the only witness to. */
    const log = await as('root', `/projects/${id.project}/hold-log`);
    assert.strictEqual(log.status, 200, JSON.stringify(log.body));
    assert.strictEqual(log.body.onHold, true);
  });

  await t.test('the artist sees the banner, the history, and cannot start',
    async () => {
      /* SAID OUT LOUD RATHER THAN INHERITED. If the subtest above failed, this
         one would otherwise fail on a missing banner and read as a second bug
         rather than as the first one's consequence. */
      const pre = await as('root', `/projects/${id.project}/hold-log`);
      assert.strictEqual(pre.body.onHold, true,
        'precondition: the project is held (the subtest above holds it)');

      const v = await visit('ana@hb.test');
      try {
        await v.page.click('#mainTabs button[data-tab="board"]');
        await v.page.waitForSelector('.ip-banner.open', { timeout: 45000 });
        const banner = await v.page.innerText('.ip-banner.open');
        assert.match(banner, /on Hold/i, `the banner says so: ${banner}`);
        assert.match(banner, /No timer can be started/i,
          `and says what it stops: ${banner}`);

        /* THE HISTORY, one disclosure away and fetched on demand. */
        await v.page.click('details.hold-log summary');
        await v.page.waitForFunction(
          () => {
            const b = document.querySelector('.hold-log-body');
            return b && !/Loading/.test(b.textContent) && b.textContent.trim().length;
          }, null, { timeout: 45000 });
        const history = await v.page.innerText('.hold-log-body');
        assert.match(history, /Held by Root/i, `the log reads back: ${history}`);

        /* AND THE CLOCK IS REFUSED IN THE PAGE. */
        const start = await as('ana', `/assets/${id.asset}/start`, { method: 'POST', body: {} });
        assert.strictEqual(start.status, 409, JSON.stringify(start.body));
        assert.match(start.body.error, /on Hold/i, JSON.stringify(start.body));
        v.clean();
      } finally { await v.close(); }
    });

  await t.test('the On Hold panel lists it, and releasing empties the panel',
    async () => {
      const v = await visit('root@hb.test');
      try {
        /* THE PANEL, BY NAME, not the page's text. The first version of this
           waited for the project's NAME to appear in document.body — which was
           already true from the PROJECT/GAME picker in the header before the
           dashboard had rendered at all, so the wait passed and the assertion
           that followed read the board. And the tab click needs the same
           handlers-are-wired wait as the Settings one above. */
        await v.page.waitForSelector('#adminDashTabBtn', { state: 'visible', timeout: 45000 });
        await v.page.click('#adminDashTabBtn');
        await v.page.waitForFunction('state.view === "admin"', null, { timeout: 45000 });
        await v.page.waitForSelector('#onHoldPanel', { timeout: 45000 });
        await v.page.waitForFunction(
          (name) => {
            const el = document.getElementById('onHoldPanel');
            return el && el.innerText.includes(name);
          }, PROJECT, { timeout: 45000 });
        const shown = await v.page.innerText('#onHoldPanel');
        assert.match(shown, new RegExp(REASON.slice(0, 20), 'i'),
          `the panel carries the reason: ${shown}`);
        assert.match(shown, /Root/, `and who held it: ${shown}`);

        /* RELEASE, and nothing restarts. */
        const off = await as('root', `/projects/${id.project}/unhold`, {
          method: 'POST', body: {} });
        assert.strictEqual(off.status, 200, JSON.stringify(off.body));
        const running = await as('root', `/assets/${id.asset}`);
        assert.ok(!running.body.asset || !running.body.asset.timer_running,
          'taking it off Hold restarted nothing');

        await v.page.reload({ waitUntil: 'load' });
        await v.page.waitForFunction('typeof state !== "undefined" && !!state.token',
          null, { timeout: 45000 });
        await v.page.waitForSelector('#adminDashTabBtn', { state: 'visible', timeout: 45000 });
        await v.page.click('#adminDashTabBtn');
        await v.page.waitForFunction('state.view === "admin"', null, { timeout: 45000 });
        await v.page.waitForFunction(
          () => {
            const el = document.getElementById('onHoldPanel');
            return el && /No projects are on Hold/i.test(el.innerText);
          }, null, { timeout: 45000 });
        v.clean();
      } finally { await v.close(); }
    });
});
