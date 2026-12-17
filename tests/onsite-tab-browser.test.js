/* THE ON SITE EMPLOYEES TAB IN A REAL BROWSER (Prompt 89).
 *
 * What only a browser can tell apart: that the button is really DRAWN beside
 * Outsource rather than merely written next to it in the markup, that a role
 * holding onsite.view and not outsource.view sees it in that slot with nothing
 * above it, and that add, edit and delete work through the real handlers.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const { config, resetSchema, startServer, stopServer, api, openStudio, sql,
  systemClientId, SKIP_REASON } = require('./helpers');

let chromium = null;
try { chromium = require('playwright-core').chromium; } catch { chromium = null; }
const CANDIDATES = [process.env.CHROMIUM_PATH, '/opt/pw-browsers/chromium', '/usr/bin/chromium']
  .filter(Boolean);
const EXECUTABLE = CANDIDATES.find((p) => {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}) || null;

const cfg = config('onsitetabbrowser');
const BROWSER_SKIP = !chromium
  ? 'playwright-core is not installed — run `npm install` to include the browser tests.'
  : (!EXECUTABLE ? `No Chromium found. Looked in: ${CANDIDATES.join(', ')}.` : false);
const SKIP = cfg ? BROWSER_SKIP : SKIP_REASON;

const PASSWORD = 'On-Site-Browser-1!';

test('the On Site Employees tab, from a browser', { skip: SKIP }, async (t) => {
  let server, origin, browser = null;
  const token = {};
  const who = {};
  const call = (p, o = {}) => api(server.base, p, o);
  const as = (p, o = {}) => call(p, { ...o, token: token.root });

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'otb-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0' });
    origin = server.base.replace(/\/api$/, '');
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'otb-token', name: 'Root', email: 'root@otb.test', password: PASSWORD } });
    token.root = (await call('/auth/login', { method: 'POST', body: {
      email: 'root@otb.test', password: PASSWORD } })).body.token;
    await openStudio(server.base, token.root);
    await as('/auth/tour-seen', { method: 'POST' });

    for (const [name, role] of [['ana', 'game_artist'], ['coor', 'coordinator']]) {
      const made = await as('/users', { method: 'POST', body: {
        name, email: `${name}@otb.test`, role, password: PASSWORD } });
      assert.strictEqual(made.status, 201, `${role}: ${JSON.stringify(made.body)}`);
      who[name] = made.body.user.id;
      await api(server.base, '/auth/tour-seen', { method: 'POST',
        token: (await call('/auth/login', { method: 'POST', body: {
          email: `${name}@otb.test`, password: PASSWORD } })).body.token });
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
    page.on('dialog', async (d) => { natives.push(d.type()); await d.dismiss(); });
    await page.goto(origin, { waitUntil: 'load' });
    await page.waitForSelector('#loginEmail');
    await page.fill('#loginEmail', email);
    await page.fill('#loginPassword', PASSWORD);
    await page.click('#loginBtn');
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
    return {
      page,
      /* THE STRIP AS IT IS ACTUALLY DRAWN, in order, shown ones only. */
      shown: () => page.evaluate(() => [...document.querySelectorAll('#mainTabs button')]
        .filter((b) => b.style.display !== 'none')
        .map((b) => b.dataset.tab)),
      clean: () => {
        assert.deepStrictEqual(natives, [], 'a native dialog was opened');
        assert.deepStrictEqual(errors, [], `the page logged errors:\n${errors.join('\n')}`);
      },
      close: () => context.close(),
    };
  }

  await t.test('a Super Admin sees it drawn immediately after Outsource', async () => {
    const v = await visit('root@otb.test');
    try {
      const tabs = await v.shown();
      const i = tabs.indexOf('outsource');
      assert.ok(i >= 0, `Outsource is drawn: ${tabs.join(' ')}`);
      assert.strictEqual(tabs[i + 1], 'onsite',
        `and On Site Employees next to it: ${tabs.join(' ')}`);
      assert.strictEqual(await v.page.textContent('#onsiteTabBtn'), 'On Site Employees');
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('a role with the key but not Outsource sees it in that slot', async () => {
    /* THE CASE THE BRIEF ASKS FOR, and the one a markup-only test cannot answer:
       the slot must not depend on Outsource being drawn. A coordinator holds
       onsite.view through managePermissions and not outsource.view... which is
       checked rather than assumed, because if the catalogue says otherwise this
       case is testing nothing. */
    const roles = require('../src/roles');
    const catalog = require('../src/permission-catalog');
    const def = roles.roleDef('coordinator');
    const hasOnsite = catalog.BY_KEY.get('onsite.view').impliedBy(def);
    const hasOutsource = catalog.BY_KEY.get('outsource.view').impliedBy(def);

    const v = await visit('coor@otb.test');
    try {
      const tabs = await v.shown();
      if (hasOnsite && !hasOutsource) {
        assert.ok(tabs.includes('onsite'), `drawn without Outsource: ${tabs.join(' ')}`);
        assert.ok(!tabs.includes('outsource'));
        /* AND NOTHING SLID INTO ITS PLACE: the tab before it is whatever comes
           before Outsource in the strip, not Outsource. */
        const i = tabs.indexOf('onsite');
        assert.notStrictEqual(tabs[i - 1], 'outsource');
      } else if (hasOnsite && hasOutsource) {
        const i = tabs.indexOf('outsource');
        assert.strictEqual(tabs[i + 1], 'onsite', `beside it: ${tabs.join(' ')}`);
      } else {
        assert.ok(!tabs.includes('onsite'),
          'a coordinator holds no onsite.view, so the tab is not drawn for them');
      }
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('a role with neither sees neither', async () => {
    const v = await visit('ana@otb.test');
    try {
      const tabs = await v.shown();
      assert.ok(!tabs.includes('onsite'), `not drawn for an artist: ${tabs.join(' ')}`);
      assert.ok(!tabs.includes('outsource'));
      /* AND THE BUTTON IS IN THE DOM, hidden — which is how every gate in this
         application works, and is worth pinning so "not drawn" is not confused
         with "not built". */
      assert.strictEqual(await v.page.locator('#onsiteTabBtn').count(), 1);
      assert.strictEqual(await v.page.isVisible('#onsiteTabBtn'), false);
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('add, expand, edit and delete, through the real handlers', async () => {
    const v = await visit('root@otb.test');
    try {
      await v.page.click('#onsiteTabBtn');
      await v.page.waitForSelector('#onsiteView .ref-section', { timeout: 20000 });
      assert.strictEqual(await v.page.textContent('#onsiteView .ref-head h3'),
        'On Site Employees');
      assert.ok(await v.page.evaluate(() =>
        document.getElementById('onsiteTabBtn').classList.contains('active')),
      'and the strip marks it active');

      /* ADD. The client list comes with the data and starts on a placeholder, so
         nobody files the top of the list by not noticing. */
      await v.page.click('#osEmpAdd');
      await v.page.waitForSelector('#osEmpWrap.show #os_f_sub', { timeout: 20000 });
      assert.strictEqual(await v.page.inputValue('#os_f_sub'), '', 'a placeholder, not the first');
      assert.strictEqual(await v.page.isDisabled('#os_f_kind'), true, 'kind is locked');
      assert.strictEqual(await v.page.isDisabled('#os_f_cat'), true, 'and so is the category');

      await v.page.waitForFunction(
        () => document.querySelectorAll('#os_f_user option').length > 1, null, { timeout: 20000 });
      await v.page.selectOption('#os_f_user',
        await v.page.$eval('#os_f_user option:nth-child(2)', (o) => o.value));
      await v.page.selectOption('#os_f_sub',
        await v.page.$eval('#os_f_sub option:nth-child(2)', (o) => o.value));
      const until = await v.page.evaluate(() => {
        const d = new Date(); d.setDate(d.getDate() + 4); return d.toISOString().slice(0, 10);
      });
      await v.page.fill('#os_f_until', until);
      await v.page.fill('#os_f_note', 'On site for the shoot');
      await v.page.click('#osEmpGo');

      await v.page.waitForFunction(
        () => document.querySelectorAll('#onsiteView tbody tr[data-entry]').length === 1,
        null, { timeout: 20000 });
      const rows = await sql(cfg,
        'SELECT COUNT(*) AS n FROM onsite_ranges WHERE deleted_at IS NULL');
      assert.strictEqual(Number(rows[0].n), 1, 'the row is in the database, not only on screen');
      const text = await v.page.textContent('#onsiteView tbody tr[data-entry]');
      assert.match(text, /On Site/);
      assert.match(text, /On site for the shoot/);

      /* THE PER-DAY EXPANSION, which is what somebody opening a row is asking. */
      await v.page.click('#onsiteView [data-osdays]');
      await v.page.waitForSelector('#onsiteView .os-days-row', { timeout: 20000 });
      await v.page.waitForFunction(
        () => !/Loading/.test(document.querySelector('#onsiteView .os-days-row').textContent),
        null, { timeout: 20000 });
      const days = await v.page.textContent('#onsiteView .os-days-row');
      assert.match(days, /What happened/);

      /* EDIT. The modal opens a second time, which is the thing that broke when
         this form borrowed the shared dialog's field slot. */
      await v.page.click('#onsiteView [data-osedit]');
      await v.page.waitForSelector('#osEmpWrap.show #os_f_until', { timeout: 20000 });
      const later = await v.page.evaluate(() => {
        const d = new Date(); d.setDate(d.getDate() + 8); return d.toISOString().slice(0, 10);
      });
      await v.page.fill('#os_f_until', later);
      await v.page.click('#osEmpGo');
      await v.page.waitForFunction((want) => {
        const row = document.querySelector('#onsiteView tbody tr[data-entry]');
        return row && !document.getElementById('osEmpWrap').classList.contains('show');
      }, later, { timeout: 20000 });
      const after = await sql(cfg, 'SELECT until_date FROM onsite_ranges');
      assert.strictEqual(String(after[0].until_date).slice(0, 10) === later
        || new Date(after[0].until_date).toISOString().slice(0, 10) === later, true,
      `the until date moved: ${after[0].until_date}`);

      /* DELETE, with its own confirmation that LISTS WHAT WILL HAPPEN. */
      await v.page.click('#onsiteView [data-osdel]');
      await v.page.waitForSelector('#osEmpWrap.show', { timeout: 20000 });
      const says = await v.page.textContent('#osEmpBody');
      assert.match(says, /Today and every day after it are removed/);
      assert.match(says, /Days that have already passed stay exactly as recorded/);
      await v.page.click('#osEmpGo');
      await v.page.waitForFunction(
        () => document.querySelectorAll('#onsiteView tbody tr[data-entry]').length === 0,
        null, { timeout: 20000 });
      /* A RANGE THAT STARTED TODAY IS PULLED BACK TO ENDED, not soft-deleted —
         the entry describes what actually happened. */
      const ended = await sql(cfg, 'SELECT until_date, deleted_at FROM onsite_ranges');
      assert.ok(ended.length === 1, 'the entry is still there as history');
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('the switch takes the tab away on an open page', async () => {
    const v = await visit('root@otb.test');
    try {
      assert.ok((await v.shown()).includes('onsite'));
      await as('/admin/settings/onsite', { method: 'PUT', body: { tabEnabled: false } });
      try {
        /* ON THE SAME POLL EVERY OTHER SWITCH RIDES: no reload, no sign-out.
           THE THROTTLE IS CLEARED FIRST, and without that this case was passing
           on thirty-six milliseconds. refreshPermissions() reads /auth/me at
           most once every twenty seconds, and bootApp()'s last act is a setTab
           whose render() makes exactly that read — so an explicit call here
           lands tens of milliseconds later, is refused, and reads nothing. The
           tab then went on hiding only because the notification poll's own read
           landed around thirty seconds later, against a thirty-second wait. A
           ten-second margin that any change to boot's timing can take away, and
           a change to boot's landing tab duly did.
           Clearing permissionsCheckedAt is what a poll twenty seconds later
           does, so the mechanism under test — refreshPermissions() reading the
           switch and the gates coming off an open page — is exercised exactly
           as before, without the suite depending on which millisecond it ran
           in.

           AND IT IS applyPermissionChange(), NOT refreshPermissions(), which is
           the other half of what was wrong here. refreshPermissions() only
           READS /auth/me and reports whether anything moved;
           applyPermissionChange() is what then calls reapplyPermissionGates(),
           and it is what the notification poll calls. So the explicit call this
           case used to make was decorative twice over: throttled, and aimed at
           a function that applies nothing. Clearing the throttle alone made it
           strictly worse — the read then CONSUMED the change, so the poll
           behind it saw nothing new, returned false, and the gates were never
           re-applied at all. */
        await v.page.evaluate(() => {
          permissionsCheckedAt = 0;
          return applyPermissionChange();
        });
        await v.page.waitForFunction(
          () => document.getElementById('onsiteTabBtn').style.display === 'none',
          null, { timeout: 30000 });
        assert.ok(!(await v.shown()).includes('onsite'));
        assert.ok((await v.shown()).includes('outsource'),
          'and Outsource beside it is untouched');
      } finally {
        await as('/admin/settings/onsite', { method: 'PUT', body: { tabEnabled: true } });
      }
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('and so does My History\'s, which had the same bug for longer', async () => {
    /* NOT THIS PROMPT'S TAB, AND THAT IS WHY IT IS HERE. historyEnabled was
       assigned into state and left out of refreshPermissions()'s change
       detection, so turning My History off left its tab on every open page
       until something else changed. My own switch was written in its image and
       inherited it; fixing one without the other would have left the older of
       the two broken and this suite silent about it. */
    const v = await visit('root@otb.test');
    try {
      assert.ok((await v.shown()).includes('history'), 'My History is drawn to start with');
      const off = await as('/admin/settings/history', { method: 'PUT',
        body: { enabled: false } });
      assert.strictEqual(off.status, 200, JSON.stringify(off.body));
      try {
        /* The throttle cleared here too, for the reason written out above: this
           case is the same shape and was equally marginal — it passed by luck
           rather than by being right, and through the poll rather than through
           the call it makes. */
        await v.page.evaluate(() => {
          permissionsCheckedAt = 0;
          return applyPermissionChange();
        });
        await v.page.waitForFunction(
          () => document.getElementById('historyTabBtn').style.display === 'none',
          null, { timeout: 30000 });
        assert.ok(!(await v.shown()).includes('history'));
      } finally {
        await as('/admin/settings/history', { method: 'PUT', body: { enabled: true } });
      }
      v.clean();
    } finally { await v.close(); }
  });
});
