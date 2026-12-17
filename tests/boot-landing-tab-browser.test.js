/* BOOT MUST NOT THROW AWAY A TAB THE PERSON HAS ALREADY PRESSED.
 *
 * bootApp() ends by putting somebody on the Dashboard, and #mainTabs is in the
 * static markup with its click listener attached at script load — so the
 * buttons are live from the first paint, long before boot has finished
 * fetching. Press Assets List in that window and setTab() moved you, then
 * boot's own setTab moved you back: no message, no sign the press was seen.
 *
 * HELD OPEN RATHER THAN RACED. Every case here delays the one /api/projects
 * reply that bootApp() awaits — and it awaits it AFTER revealing the tabs — so
 * the press lands inside boot every time instead of depending on a slow
 * machine. That is what tests/acting-lead-freshness-browser.test.js and ten
 * other suites were doing by accident, which is how this was found.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const { config, resetSchema, startServer, stopServer, api, SKIP_REASON } = require('./helpers');

let chromium = null;
try { chromium = require('playwright-core').chromium; } catch { chromium = null; }
const CANDIDATES = [process.env.CHROMIUM_PATH, '/opt/pw-browsers/chromium', '/usr/bin/chromium']
  .filter(Boolean);
const EXECUTABLE = CANDIDATES.find((p) => {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}) || null;

const cfg = config('bootlandingtab');
const BROWSER_SKIP = !chromium
  ? 'playwright-core is not installed — run `npm install` to include the browser tests.'
  : (!EXECUTABLE ? `No Chromium found. Looked in: ${CANDIDATES.join(', ')}.` : false);
const SKIP = cfg ? BROWSER_SKIP : SKIP_REASON;

const PASSWORD = 'Boot-Landing-1!';
/* Long enough that the press is unambiguously inside boot, short enough that
   six sign-ins do not dominate the suite. */
const HOLD = 4000;

test('a tab pressed while the app is still loading', { skip: SKIP }, async (t) => {
  let server; let origin; let browser = null;
  const errors = [];
  const natives = [];
  const call = (p, o = {}) => api(server.base, p, o);

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'blt-token', WORK_HOURS_SWEEP_MINUTES: '0' });
    origin = server.base.replace(/\/api$/, '');
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'blt-token', name: 'Owner', email: 'owner@blt.test', password: PASSWORD } });
    const token = (await call('/auth/login', { method: 'POST', body: {
      email: 'owner@blt.test', password: PASSWORD } })).body.token;
    const client = await call('/clients', { method: 'POST', token, body: { name: 'Landing Co' } });
    await call('/projects', { method: 'POST', token,
      body: { name: 'Alpha', clientId: client.body.client.id } });
    browser = await chromium.launch({
      executablePath: EXECUTABLE, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  });

  t.after(async () => {
    if (browser) await browser.close();
    if (server) await stopServer(server);
  });

  /* Signs in with boot held open at /projects, optionally presses a tab in that
     window, and returns once boot has finished. `press` is null for the case
     that presses nothing, which is the golden one. */
  const signIn = async (press) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(String(e && e.message)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    page.on('dialog', async (d) => { natives.push(d.type()); await d.dismiss(); });

    let held = 0;
    await page.route('**/api/projects*', async (route) => {
      if (route.request().method() === 'GET' && held === 0) {
        held += 1;
        await new Promise((r) => setTimeout(r, HOLD));
      }
      await route.continue();
    });

    await page.goto(origin, { waitUntil: 'load' });
    await page.waitForSelector('#loginEmail');
    await page.fill('#loginEmail', 'owner@blt.test');
    await page.fill('#loginPassword', PASSWORD);
    await page.click('#loginBtn');
    await page.waitForFunction('typeof state !== "undefined" && !!state.token',
      null, { timeout: 45000 });

    if (press) {
      /* THE PRESS IS PROVED TO BE INSIDE BOOT, not assumed: the projects have
         not arrived and the button is already on the screen. A case that
         pressed after boot would pass whatever the landing rule does. */
      assert.strictEqual(await page.evaluate(() => (state.projects || []).length), 0,
        'the press has to land while boot is still waiting for /projects');
      await page.waitForSelector(press, { state: 'visible', timeout: 45000 });
      await page.click(press);
    }

    /* Boot finishing is #projectSelect gaining an option: renderContextPickers()
       fills it for everybody and nothing awaits between that and boot's landing
       setTab, so once an option exists the landing decision has been made. */
    await page.waitForFunction(
      'document.querySelectorAll("#projectSelect option").length > 0',
      null, { timeout: 45000 });
    await page.waitForTimeout(400);
    return { page, context };
  };

  const screen = (page) => page.evaluate(() => ({
    view: state.view,
    active: (document.querySelector('#mainTabs button.active') || {}).dataset.tab,
    shown: ['boardView', 'listView', 'timesheetView']
      .filter((id) => document.getElementById(id).style.display !== 'none'),
    listText: (document.getElementById('listView').textContent || '').trim(),
  }));

  await t.test('the Assets List stays open, and is drawn from the data boot loaded', async () => {
    const { page, context } = await signIn('#mainTabs button[data-tab="list"]');
    try {
      const s = await screen(page);
      assert.strictEqual(s.view, 'list', 'the press was thrown away by boot');
      assert.strictEqual(s.active, 'list', 'and the strip says so');
      assert.deepStrictEqual(s.shown, ['listView'], 'the Assets List is the screen on show');

      /* NOT THE EMPTY STATE. This is the half of the fix that a "did boot leave
         the tab alone" test would miss: the press rendered before the projects
         arrived, so renderList() answered a falsy state.currentProjectId with
         "No projects assigned to you yet." Boot has to draw the chosen tab
         AGAIN from what it then loaded, not merely decline to move away from
         it. A fix that skipped boot's setTab instead of redirecting it leaves
         that sentence on the screen for ever. */
      assert.ok(!/No projects assigned to you yet/.test(s.listText),
        `the chosen tab was never redrawn from boot's data: ${s.listText.slice(0, 120)}`);
      assert.ok(s.listText.includes('Alpha') || s.listText.length > 100,
        `the Assets List looks undrawn: ${s.listText.slice(0, 120)}`);
    } finally { await context.close(); }
  });

  await t.test('and so does the Timesheet, so no one tab is special-cased', async () => {
    const { page, context } = await signIn('#timesheetTabBtn');
    try {
      const s = await screen(page);
      assert.strictEqual(s.view, 'timesheet');
      assert.strictEqual(s.active, 'timesheet');
      assert.deepStrictEqual(s.shown, ['timesheetView']);
    } finally { await context.close(); }
  });

  await t.test('pressing nothing still lands on the Dashboard', async () => {
    const { page, context } = await signIn(null);
    try {
      const s = await screen(page);
      assert.strictEqual(s.view, 'board', 'the default landing tab is unchanged');
      assert.strictEqual(s.active, 'board');
      assert.deepStrictEqual(s.shown, ['boardView']);
    } finally { await context.close(); }
  });

  await t.test('a later boot still lands on the Dashboard, as it always has', async () => {
    const { page, context } = await signIn('#mainTabs button[data-tab="list"]');
    try {
      assert.strictEqual((await screen(page)).view, 'list');

      /* bootApp() CALLED DIRECTLY, which is the contract under test rather than
         a detour through a screen. It is what act() in wireProjects(), the
         client modal and Edit Project all call to reload the app's data after a
         change, and each of them relies on landing on the Dashboard afterwards
         or navigates itself. Clearing the flag at the top of bootApp() is what
         keeps that true, and this is the case that holds me to it: the fix is
         meant to reach a press made DURING a boot and nothing else. */
      await page.evaluate(() => bootApp());
      await page.waitForFunction('state.view === "board"', null, { timeout: 45000 })
        .catch(() => {});
      const s = await screen(page);
      assert.strictEqual(s.view, 'board',
        'a reload of the app data no longer returns to the Dashboard');
      assert.deepStrictEqual(s.shown, ['boardView']);
    } finally { await context.close(); }
  });

  await t.test('no page errors, no native dialogs', () => {
    assert.deepStrictEqual(natives, [], 'a native dialog was opened');
    assert.deepStrictEqual(errors, [], `the page logged errors:\n${errors.join('\n')}`);
  });
});

/* ---------------------------------------------------------------------------
 * The shape of it, readable without a browser or a database.
 *
 * Two of the three things that make this work are orderings, and an ordering is
 * exactly what somebody tidying the file will change without noticing: the
 * flag is cleared BEFORE boot's first await, and set AFTER the Theme guard's
 * early return. Both are a line's move away from being wrong in a way no
 * screen would show.
 * ------------------------------------------------------------------------- */
test('boot and setTab agree about who chose the tab', () => {
  const page = fs.readFileSync('public/index.html', 'utf8');
  const grab = (opener, closer = '\n}') => {
    const at = page.indexOf(opener);
    assert.ok(at !== -1, `could not find ${opener} in the page`);
    const rest = page.slice(at);
    return rest.slice(0, rest.indexOf(closer) + closer.length);
  };

  assert.strictEqual((page.match(/^let tabChosenSinceBoot = false;$/gm) || []).length, 1,
    'one declaration, so there is one answer to the question');

  const boot = grab('async function bootApp(){');
  const cleared = boot.indexOf('tabChosenSinceBoot = false;');
  const firstAwait = boot.indexOf('await ');
  assert.ok(cleared !== -1, 'bootApp must clear the flag');
  assert.ok(cleared < firstAwait,
    'cleared before the first await, or a press made during the PREVIOUS boot '
    + 'would still be answering for this one');
  assert.match(boot, /setTab\(tabChosenSinceBoot \? state\.view : 'board'\);/,
    "boot's landing tab must yield to a tab already chosen — and must still be a "
    + 'setTab, so the screen it ends on is drawn from the data it just loaded');
  assert.ok(!/setTab\('board'\);/.test(boot),
    'and the unconditional landing call must be gone, not merely joined by a new one');

  const tab = grab('function setTab(tab){');
  const guardReturn = tab.indexOf('    return;');
  const set = tab.indexOf('tabChosenSinceBoot = true;');
  assert.ok(guardReturn !== -1, 'the Theme-editor guard still returns early');
  assert.ok(set !== -1, 'setTab must record that a tab was chosen');
  assert.ok(set > guardReturn,
    'recorded after the Theme guard returns: a tab change the person then '
    + 'cancels is not a choice, and counting it would leave boot honouring a '
    + 'tab nobody went to');
});
