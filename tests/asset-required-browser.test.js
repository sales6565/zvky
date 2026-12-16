/* PROMPT 79, IN A REAL BROWSER: THE ASSET FIELD IS MANDATORY.
 *
 * ===========================================================================
 * WHY THIS SUITE EXISTS BESIDE tests/asset-required.test.js. That one proves
 * what the server accepts and reads the form's rules out of the page as text.
 * This one proves what somebody filling in a timesheet can actually DO: that
 * Add line is unpressable with no asset chosen, that the sentence telling them
 * why is on screen, that "No specific asset" is not in the dropdown to be
 * picked, that the hours are not a field they can type in, and that a project
 * with nothing assigned to them says who can fix it.
 *
 * THE WHOLE APPLICATION, NOT A FIXTURE. The server serves public/index.html
 * itself, so this signs in through the real login form and clicks the real
 * tab — no lifted blocks, no stubs, nothing retyped. A form rule that works in
 * a fixture and not in the page is exactly the failure a lifted fixture cannot
 * see, and this feature is almost entirely form rules.
 *
 * NO NATIVE DIALOGS (Prompt 39). Every message is in the page; a dialog opened
 * here fails the case that opened it.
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

const cfg = config('assetreqbrowser');
const BROWSER_SKIP = !chromium
  ? 'playwright-core is not installed — run `npm install` to include the browser tests.'
  : (!EXECUTABLE ? `No Chromium found. Looked in: ${CANDIDATES.join(', ')}.` : false);
const SKIP = cfg ? BROWSER_SKIP : SKIP_REASON;

const PASSWORD = 'Asset-Browser-1!';

test('an asset is mandatory on the Add a line form', { skip: SKIP }, async (t) => {
  let server;
  let origin;
  let browser = null;
  const token = {};
  const people = {};
  const id = {};
  const call = (p, opts = {}) => api(server.base, p, opts);
  const as = (who, p, opts = {}) => api(server.base, p, { ...opts, token: token[who] });
  const q = (text, params) => sql(cfg, text, params);
  const gate = require('../src/timesheet-gate');

  /* A WORKING DAY, WALKED BACK FROM TODAY, for the same reason every other
     timesheet suite does it: the studio logs Monday to Friday, so a fixed
     offset is a weekend two days in seven. */
  const workingDay = () => {
    for (let back = 0; back < 14; back += 1) {
      const date = gate.shiftDays(gate.istDate(), -back);
      if ([1, 2, 3, 4, 5].includes(new Date(`${date}T00:00:00Z`).getUTCDay())) return date;
    }
    throw new Error('no working day in a fortnight');
  };
  const DAY = workingDay();

  const setSwitch = async (on) => {
    const res = await as('root', '/admin/settings/timesheet', { method: 'PUT',
      body: { maxDayHours: 24, minLineHours: 0.25, maxLineHours: 24,
        loggableDays: [1, 2, 3, 4, 5], requireAssetOnProjectWork: on } });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
  };
  const wipeDay = async (who) => {
    const week = await as(who, `/timesheets/week?date=${DAY}`);
    const day = week.body.days.find((d) => d.date === DAY);
    if (!day) return;
    if (day.locked) await as(who, '/timesheets/reopen', { method: 'POST', body: { date: DAY } });
    const again = await as(who, `/timesheets/week?date=${DAY}`);
    for (const e of again.body.days.find((d) => d.date === DAY).entries) {
      await as(who, `/timesheets/entries/${e.id}`, { method: 'DELETE' });
    }
  };

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, {
      BOOTSTRAP_TOKEN: 'asset-browser-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
    });
    origin = server.base.replace(/\/api$/, '');
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'asset-browser-token', name: 'Root', email: 'root@arb.test', password: PASSWORD } });
    const login = async (email) => (await call('/auth/login', {
      method: 'POST', body: { email, password: PASSWORD } })).body.token;
    token.root = await login('root@arb.test');
    await openStudio(server.base, token.root);
    id.client = await systemClientId(server.base, token.root);

    const made = await call('/users', { token: token.root, method: 'POST',
      body: { name: 'Ana', email: 'ana@arb.test', role: 'game_artist', password: PASSWORD } });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    people.ana = made.body.user.id;
    token.ana = await login('ana@arb.test');

    /* THE QUICK TOUR IS DISMISSED THROUGH THE ENDPOINT THE APPLICATION USES
       FOR IT. A brand new account gets the guided tour on its first sign-in,
       and its veils lie across the page and swallow every click. */
    assert.strictEqual((await as('ana', '/auth/tour-seen', { method: 'POST' })).status, 200);

    /* TWO PROJECTS, AND THE SECOND ONE HAS NOTHING ANA CAN LOG AGAINST. That
       is not a degenerate fixture: it is the brief's own case, and the one
       where a mandatory dropdown becomes a dead end unless the form says who
       can fix it. */
    const mkProject = async (key, name) => {
      const r = await as('root', '/projects', { method: 'POST',
        body: { name, clientId: id.client } });
      assert.strictEqual(r.status, 201, JSON.stringify(r.body));
      id[key] = r.body.project.id;
    };
    await mkProject('alpha', 'Alpha');
    await mkProject('empty', 'Nothing Assigned');
    for (const project of [id.alpha, id.empty]) {
      await q('INSERT IGNORE INTO project_members (project_id, user_id) VALUES (?,?)',
        [project, people.ana]);
    }

    const asset = await as('root', `/assets/project/${id.alpha}`, { method: 'POST',
      body: { name: 'River Spirit', type: 'character', assigneeId: people.ana } });
    assert.strictEqual(asset.status, 201, JSON.stringify(asset.body));
    id.asset = asset.body.asset.id;
    id.assetCode = asset.body.asset.code;

    /* AND THE TIMER RAN ON IT, because a line against an asset is worth
       whatever the timer recorded — so a form that cannot reach a figure
       cannot reach a successful Add either. Two hours. */
    await q(`INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)
             VALUES (UUID(), ?, ?, 1, ?, ?, 7200, 'submitted')`,
    [id.asset, people.ana, `${DAY} 10:00:00`, `${DAY} 12:00:00`]);

    await setSwitch(true);
    browser = await chromium.launch({ executablePath: EXECUTABLE,
      args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  });

  t.after(async () => {
    if (browser) await browser.close();
    if (server) await stopServer(server);
  });

  /* A fresh context each time, so no token and no stale week leaks between
     cases. */
  async function visit() {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    const natives = [];
    page.on('pageerror', (e) => errors.push(String(e && e.message)));
    page.on('dialog', async (d) => { natives.push(d.type()); await d.dismiss(); });
    await page.goto(origin, { waitUntil: 'load' });
    await page.waitForSelector('#loginEmail');
    await page.fill('#loginEmail', 'ana@arb.test');
    await page.fill('#loginPassword', PASSWORD);
    await page.click('#loginBtn');
    /* `state` IS A TOP-LEVEL const IN A CLASSIC SCRIPT, so it is a lexical
       binding and never a property of window: a bare `state` resolves and
       `window.state` is undefined forever. */
    await page.waitForFunction('typeof state !== "undefined" && !!state.token',
      null, { timeout: 45000 });

    /* BOOT FINISHES BEFORE THE TAB IS CLICKED. bootApp() ends with
       setTab('board'), its last UI act, so a click sent while boot is still
       running is silently overridden and the app stays on the Dashboard — the
       screen this then reads is one the renderer never touched.
       #projectSelect is the race-free signal: renderContextPickers() fills it
       for everybody (with "Choose a client first" at worst) and nothing awaits
       between that and setTab('board'), so once an option exists the stomp has
       already happened. Waiting on state.view after the click instead is the
       opposite mistake — satisfied at once, with the stomp landing after it.
       tests/timesheet-worked-browser.test.js carries the long version. */
    await page.waitForFunction(
      'document.querySelectorAll("#projectSelect option").length > 0',
      null, { timeout: 45000 });
    await page.click('#timesheetTabBtn');
    await page.waitForFunction('state.view === "timesheet"', null, { timeout: 45000 });
    await page.waitForSelector(`.ts-add[data-day="${DAY}"]`, { timeout: 45000 });
    await page.click(`.ts-add[data-day="${DAY}"]`);
    await page.waitForSelector('#tl_asset', { state: 'visible', timeout: 45000 });

    const clean = () => {
      assert.deepStrictEqual(natives, [], 'a native dialog was opened');
      assert.deepStrictEqual(errors, [], `the page logged errors:\n${errors.join('\n')}`);
    };
    /* CHOOSING THE PROJECT THE WAY THE FORM REQUIRES IT: the client first,
       because the project list is a cascade off it, and selectOption waits for
       the option to exist.
       
       `expectedOptions` IS NOT OPTIONAL, and that is a lesson rather than a
       preference. The first version waited for the asset select to hold "more
       than nothing", which is true the instant the placeholder is written —
       before the fetch has landed — so the case asserting that Ana's asset is
       OFFERED read a list that only ever had the placeholder in it and failed
       for the wrong reason. Waiting for the count the case expects is the only
       condition that distinguishes "not loaded yet" from "loaded, and empty",
       and the project with nothing assigned needs exactly that distinction. */
    const chooseProject = async (projectId, expectedOptions) => {
      await page.selectOption('#tl_client', id.client);
      await page.waitForFunction(
        (pid) => [...document.getElementById('tl_project').options].some((o) => o.value === pid),
        projectId, { timeout: 45000 });
      await page.selectOption('#tl_project', projectId);
      await page.waitForFunction(
        (want) => document.getElementById('tl_asset').options.length === want,
        expectedOptions, { timeout: 45000 });
    };
    return { page, context, errors, natives, clean, chooseProject, close: () => context.close() };
  }

  await t.test('project work cannot be added without an asset, and the form says why', async () => {
    await setSwitch(true);
    await wipeDay('ana');
    const v = await visit();
    try {
      await v.chooseProject(id.alpha, 2);

      /* THE LABEL CARRIES THE REQUIRED MARKER AND NOT "(optional)". */
      const label = await v.page.textContent('#tl_assetLabel');
      assert.match(label, /^Asset\s*\*?$/, `the label reads "${label}"`);
      assert.ok(!/optional/i.test(label), 'and never "(optional)" while one is mandatory');
      assert.strictEqual(await v.page.getAttribute('#tl_assetLabel', 'class'), null);
      assert.strictEqual(await v.page.locator('#tl_assetLabel .tl-req').count(), 1,
        'the marker is there');

      /* "NO SPECIFIC ASSET" IS NOT A CHOICE ANY MORE. Read off the real
         options rather than off the page's source. */
      const options = await v.page.$$eval('#tl_asset option',
        (os) => os.map((o) => ({ value: o.value, text: o.textContent.trim() })));
      assert.ok(!options.some((o) => /no specific asset/i.test(o.text)),
        `the old option is gone: ${JSON.stringify(options)}`);
      assert.deepStrictEqual(options[0], { value: '', text: 'Choose an asset…' },
        'and the placeholder is in its place');
      assert.ok(options.some((o) => o.value === id.asset), 'Ana\'s asset is offered');

      /* ADD LINE IS UNPRESSABLE, and the sentence under the field says what to
         do about it. */
      assert.strictEqual(await v.page.isDisabled('#tl_save'), true);
      assert.strictEqual((await v.page.textContent('#tl_assetErr')).trim(),
        'Select the asset you worked on.');

      /* AND THE HOURS ARE NOT A FIELD SOMEBODY CAN TYPE IN. This is the
         owner's own instruction — "don't allow them to type hours manually,
         it should be automatic" — and it is what closes the hole the old
         "No specific asset" option left: a figure with nothing behind it. */
      assert.strictEqual(await v.page.getAttribute('#tl_hours', 'readonly'), '',
        'read-only until an asset says what to read');
      assert.strictEqual(await v.page.inputValue('#tl_hours'), '');
      /* NO FLAG BOX YET, because there is no figure to flag. */
      assert.strictEqual(await v.page.isVisible('#tl_flagWrap'), false);

      /* PRESSING IT ANYWAY FILES NOTHING. A disabled button is the courtesy;
         the day staying empty is the proof. */
      await v.page.click('#tl_save', { force: true }).catch(() => {});
      const week = await as('ana', `/timesheets/week?date=${DAY}`);
      assert.deepStrictEqual(week.body.days.find((d) => d.date === DAY).entries, []);
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('with an asset the hours are worked out and Add line files it', async () => {
    await setSwitch(true);
    await wipeDay('ana');
    const v = await visit();
    try {
      await v.chooseProject(id.alpha, 2);
      await v.page.selectOption('#tl_asset', id.asset);

      /* THE FIGURE COMES FROM THE CLOCK, unchanged by this prompt: two hours
         recorded, two hours offered, and the field locked on them. */
      await v.page.waitForFunction(
        () => document.getElementById('tl_hours').value !== '', null, { timeout: 45000 });
      assert.strictEqual(await v.page.inputValue('#tl_hours'), '2');
      assert.strictEqual(await v.page.getAttribute('#tl_hours', 'readonly'), '');
      /* AND NOW THERE IS A FIGURE, so the flag box is offered. */
      assert.strictEqual(await v.page.isVisible('#tl_flagWrap'), true);

      assert.strictEqual((await v.page.textContent('#tl_assetErr')).trim(), '',
        'and the sentence under the field has gone');
      assert.strictEqual(await v.page.isDisabled('#tl_save'), false);

      await v.page.click('#tl_save');
      await v.page.waitForFunction(
        () => !document.getElementById('timesheetLineWrap').classList.contains('show'),
        null, { timeout: 45000 });

      const week = await as('ana', `/timesheets/week?date=${DAY}`);
      const entries = week.body.days.find((d) => d.date === DAY).entries;
      assert.strictEqual(entries.length, 1, JSON.stringify(entries));
      assert.strictEqual(entries[0].assetCode, id.assetCode);
      assert.strictEqual(Number(entries[0].hours), 2);
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('a project with nothing assigned says who can fix it', async () => {
    await setSwitch(true);
    await wipeDay('ana');
    const v = await visit();
    try {
      await v.chooseProject(id.empty, 1);
      const options = await v.page.$$eval('#tl_asset option', (os) => os.map((o) => o.value));
      assert.deepStrictEqual(options, [''], 'nothing but the placeholder');
      assert.strictEqual((await v.page.textContent('#tl_assetErr')).trim(),
        'You have no assets in this project to log time against. Ask your Team Lead to assign '
        + 'one, or use Non-Project or Project Meeting.');
      assert.strictEqual(await v.page.isDisabled('#tl_save'), true,
        'and Add line stays shut rather than offering a dead end');
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('Non-Project time still needs no asset', async () => {
    await setSwitch(true);
    await wipeDay('ana');
    const v = await visit();
    try {
      /* THE WHOLE PROJECT HALF OF THE FORM GOES, asset field and all, and Add
         line is pressable with a typed figure — which is how Leave, Training
         and Idle have always been filed and what this rule must not change. */
      await v.page.selectOption('#tl_kind', 'non');
      await v.page.waitForFunction(
        () => document.getElementById('tl_projectFields').style.display === 'none',
        null, { timeout: 45000 });
      assert.strictEqual(await v.page.isVisible('#tl_assetWrap'), false,
        'no asset field on non-project time');
      await v.page.fill('#tl_hours', '3');
      assert.strictEqual(await v.page.isDisabled('#tl_save'), false,
        'and nothing about the asset rule shuts Add line');

      /* AND IT FILES, which is the claim that matters: a rule that merely
         hid the field but still demanded one on the way out would pass every
         assertion above and refuse every Leave line in the studio. */
      await v.page.click('#tl_save');
      await v.page.waitForFunction(
        () => !document.getElementById('timesheetLineWrap').classList.contains('show'),
        null, { timeout: 45000 });
      const week = await as('ana', `/timesheets/week?date=${DAY}`);
      const entries = week.body.days.find((d) => d.date === DAY).entries;
      assert.strictEqual(entries.length, 1, JSON.stringify(entries));
      assert.ok(entries[0].nonProject, 'filed as non-project time');
      assert.strictEqual(entries[0].assetCode, null);
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('a Project Meeting line needs no asset either', async () => {
    await setSwitch(true);
    await wipeDay('ana');
    const v = await visit();
    try {
      await v.chooseProject(id.alpha, 2);
      /* THE BOX IS THERE because Ana is on Alpha and does not lead it — the
         server's own answer, sent with the week. */
      await v.page.waitForSelector('#pm_wrap', { state: 'visible', timeout: 45000 });
      assert.strictEqual(await v.page.isDisabled('#tl_save'), true,
        'shut while the line is still ordinary project work with no asset');

      await v.page.check('#pm_box');
      /* TICKING IT TAKES THE ASSET FIELD OFF THE FORM, and with it the reason
         Add line was shut. */
      await v.page.waitForFunction(
        () => document.getElementById('tl_assetWrap').style.display === 'none',
        null, { timeout: 45000 });
      await v.page.fill('#tl_hours', '1.5');
      assert.strictEqual(await v.page.isDisabled('#tl_save'), false);

      await v.page.click('#tl_save');
      await v.page.waitForFunction(
        () => !document.getElementById('timesheetLineWrap').classList.contains('show'),
        null, { timeout: 45000 });
      const week = await as('ana', `/timesheets/week?date=${DAY}`);
      const entries = week.body.days.find((d) => d.date === DAY).entries;
      assert.strictEqual(entries.length, 1, JSON.stringify(entries));
      assert.strictEqual(entries[0].projectMeeting, true);
      assert.strictEqual(entries[0].assetCode, null);
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('the switch off restores the optional field exactly', async () => {
    await setSwitch(false);
    await wipeDay('ana');
    const v = await visit();
    try {
      await v.chooseProject(id.alpha, 2);

      const label = await v.page.textContent('#tl_assetLabel');
      assert.match(label, /optional/i, `the label reads "${label}"`);
      assert.strictEqual(await v.page.locator('#tl_assetLabel .tl-req').count(), 0);

      const options = await v.page.$$eval('#tl_asset option',
        (os) => os.map((o) => o.textContent.trim()));
      assert.strictEqual(options[0], 'No specific asset',
        'the old option is back, word for word');

      assert.strictEqual((await v.page.textContent('#tl_assetErr')).trim(), '',
        'and no sentence demanding one');
      assert.strictEqual(await v.page.isDisabled('#tl_save'), false,
        'Add line is pressable with no asset chosen');
      /* AND THE HOURS ARE TYPED AGAIN, which is what off restoring today
         means for this field. */
      assert.strictEqual(await v.page.getAttribute('#tl_hours', 'readonly'), null);

      await v.page.fill('#tl_hours', '1.5');
      await v.page.click('#tl_save');
      await v.page.waitForFunction(
        () => !document.getElementById('timesheetLineWrap').classList.contains('show'),
        null, { timeout: 45000 });
      const week = await as('ana', `/timesheets/week?date=${DAY}`);
      const entries = week.body.days.find((d) => d.date === DAY).entries;
      assert.strictEqual(entries.length, 1, JSON.stringify(entries));
      assert.strictEqual(entries[0].assetCode, null, 'filed with no asset, as before');
      v.clean();
    } finally {
      await v.close();
      await setSwitch(true);
    }
  });

  await t.test('a legacy asset-less line is marked, and its hours stay editable', async () => {
    /* FILED WITH THE SWITCH OFF — which is how every legacy line in a real
       studio came to exist — then read back with the rule on. */
    await setSwitch(false);
    await wipeDay('ana');
    const made = await as('ana', '/timesheets/entries', { method: 'POST',
      body: { date: DAY, hours: 2, clientId: id.client, projectId: id.alpha,
        notes: 'filed under the old rule' } });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    await setSwitch(true);

    const v = await visit();
    try {
      /* THE MARKER IS ON THE LINE, in the week's own list. */
      await v.page.waitForSelector('.ts-noasset', { timeout: 45000 });
      assert.strictEqual((await v.page.textContent('.ts-noasset')).trim(), 'No asset');

      /* AND ITS HOURS ARE STILL THE PERSON'S TO FIX, through the real route,
         which is what lets a day be brought to exactly its required figure. */
      const fixed = await as('ana', `/timesheets/entries/${made.body.entry.id}`,
        { method: 'PATCH', body: { hours: 3 } });
      assert.strictEqual(fixed.status, 200, JSON.stringify(fixed.body));
      v.clean();
    } finally {
      await v.close();
      await wipeDay('ana');
    }
  });
});
