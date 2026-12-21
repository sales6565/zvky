/* THE OWNER'S CASE, IN A REAL BROWSER (Prompt 81).
 *
 * A works COL-002 Chicken_WILD_04 in Quantum Fortune, submits it, the asset is
 * handed to B — and A opens his Time Sheet for that day, picks the client and
 * the project, finds the asset in the dropdown, sees the clock's hours in the
 * locked field, and saves. Then B sees it for his own day, and A still cannot
 * open it on the board.
 *
 * WHY A BROWSER TEST FOR THIS AND NOT ONLY HTTP. The asset dropdown is a
 * cascade — client, then project, then asset — and the day travels with the
 * request for the last two. Three of this prompt's four changes are on the page
 * (which endpoint each dropdown asks, and the day it sends), and an HTTP test
 * cannot see a page that asks the right endpoint with the wrong day, or asks
 * before the day is known. That failure would look exactly like the bug.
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

const cfg = config('tsworkedbrowser');
const BROWSER_SKIP = !chromium
  ? 'playwright-core is not installed — run `npm install` to include the browser tests.'
  : (!EXECUTABLE ? `No Chromium found. Looked in: ${CANDIDATES.join(', ')}.` : false);
const SKIP = cfg ? BROWSER_SKIP : SKIP_REASON;

const PASSWORD = 'Worked-Browser-1!';
const PROJECT = 'Quantum Fortune';
const ASSET = 'Chicken_WILD_04';

test('an asset handed on is still in the artist\'s Time Sheet', { skip: SKIP }, async (t) => {
  let server;
  let origin;
  let browser = null;
  const token = {};
  const who = {};
  const id = {};
  const call = (p, opts = {}) => api(server.base, p, opts);
  const as = (name, p, opts = {}) => api(server.base, p, { ...opts, token: token[name] });
  const q = (text, params) => sql(cfg, text, params);
  const gate = require('../src/timesheet-gate');

  /* A WORKING DAY STRICTLY BEFORE TODAY, and the `1` is the whole point.
   *
   * THE FLAKE THIS FIXES. The fixture records two stretches at fixed clock
   * times — A at 10:00 and B at 14:00, both inside the studio's 09:30–19:00
   * day and either side of its 13:00–14:00 lunch. With the day set to TODAY,
   * whether each of them has happened yet depends on the hour the suite runs
   * at: at 12:16 IST A's two hours are recorded and B's hour is still in the
   * future, so B's clock figure is nought, the Hours field never fills, and the
   * wait times out 45 seconds later. It passed in the afternoon and failed in
   * the morning, which is the worst kind of test.
   *
   * On a day that is over, every fixed time on it is in the past whatever the
   * clock says. Backdating is permitted — tests/timesheet-worked-assets.test.js
   * files against a date two months back in the same default fixture — so this
   * costs nothing.
   *
   * Monday to Friday, because the studio logs Monday to Friday and a fixed
   * offset would be a weekend two days in seven. */
  const workingDay = () => {
    for (let back = 1; back < 14; back += 1) {
      const date = gate.shiftDays(gate.istDate(), -back);
      if ([1, 2, 3, 4, 5].includes(new Date(`${date}T00:00:00Z`).getUTCDay())) return date;
    }
    throw new Error('no working day in a fortnight');
  };
  const DAY = workingDay();

  const wipeDay = async (name) => {
    const week = await as(name, `/timesheets/week?date=${DAY}`);
    const day = (week.body.days || []).find((d) => d.date === DAY);
    if (!day) return;
    if (day.locked) await as(name, '/timesheets/reopen', { method: 'POST', body: { date: DAY } });
    const again = await as(name, `/timesheets/week?date=${DAY}`);
    for (const e of (again.body.days.find((d) => d.date === DAY) || {}).entries || []) {
      await as(name, `/timesheets/entries/${e.id}`, { method: 'DELETE' });
    }
  };

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, {
      BOOTSTRAP_TOKEN: 'worked-browser-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
    });
    origin = server.base.replace(/\/api$/, '');
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'worked-browser-token', name: 'Root', email: 'root@wb.test', password: PASSWORD } });
    const login = async (email) => (await call('/auth/login', {
      method: 'POST', body: { email, password: PASSWORD } })).body.token;
    token.root = await login('root@wb.test');
    await openStudio(server.base, token.root);
    id.client = await systemClientId(server.base, token.root);

    for (const [name, label] of [['a', 'Artist A'], ['b', 'Artist B']]) {
      const made = await as('root', '/users', { method: 'POST', body: {
        name: label, email: `${name}@wb.test`, role: 'game_artist', password: PASSWORD } });
      assert.strictEqual(made.status, 201, JSON.stringify(made.body));
      who[name] = made.body.user.id;
      token[name] = await login(`${name}@wb.test`);
      /* THE QUICK TOUR, DISMISSED THROUGH ITS OWN ENDPOINT. A new account gets
         the guided tour on first sign-in and its veils swallow every click. */
      assert.strictEqual((await as(name, '/auth/tour-seen', { method: 'POST' })).status, 200);
    }

    const project = await as('root', '/projects', { method: 'POST',
      body: { name: PROJECT, clientId: id.client } });
    assert.strictEqual(project.status, 201, JSON.stringify(project.body));
    id.project = project.body.project.id;

    /* NO project_members ROW FOR A. That is the owner's case: his only link to
       the project is the asset he holds, so when it is handed on the project
       leaves his list too. Granting membership here would hide half the bug. */
    await q('INSERT IGNORE INTO project_members (project_id, user_id) VALUES (?,?)',
      [id.project, who.b]);

    const asset = await as('root', `/assets/project/${id.project}`, { method: 'POST',
      body: { name: ASSET, type: 'character', assigneeId: who.a } });
    assert.strictEqual(asset.status, 201, JSON.stringify(asset.body));
    id.asset = asset.body.asset.id;
    id.code = asset.body.asset.code;

    // A's two hours, as round 1, inside any plausible working day.
    await q(`INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at,
               seconds, ended_reason)
             VALUES (UUID(), ?, ?, 1, ?, ?, 7200, 'submitted')`,
    [id.asset, who.a, `${DAY} 10:00:00`, `${DAY} 12:00:00`]);
    // And an hour of B's on the same day, as round 2, after the handover.
    await q(`INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at,
               seconds, ended_reason)
             VALUES (UUID(), ?, ?, 2, ?, ?, 3600, 'submitted')`,
    [id.asset, who.b, `${DAY} 14:00:00`, `${DAY} 15:00:00`]);

    /* THE HANDOVER, through the route a lead really uses. */
    const moved = await as('root', `/assets/${id.asset}`, { method: 'PATCH',
      body: { assigneeId: who.b } });
    assert.strictEqual(moved.status, 200, JSON.stringify(moved.body));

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
    /* `state` IS A TOP-LEVEL const IN A CLASSIC SCRIPT, so it is a lexical
       binding and never a property of window. */
    await page.waitForFunction('typeof state !== "undefined" && !!state.token',
      null, { timeout: 45000 });
    /* BOOT FINISHES BEFORE THE TAB IS CLICKED, and that — not patience — is what
       stopped this suite timing out under load.

       bootApp() ends with setTab('board'), its very last UI act, and the wait
       above is on state.token, which login sets long before boot finishes. A
       click sent in that gap is silently overridden: the app stays on the
       Dashboard, the week is never rendered, and the wait below times out on a
       selector that was never going to appear.

       I DIAGNOSED THIS WRONG ONCE, and the note that used to sit here said so
       at length: that a failure moving between subtests and vanishing on an
       idle machine was "the suite competing with itself for a CPU, not a fault
       in the page". It is a fault in the test. Load does not cause it, it only
       widens the window — and the note's own evidence, that
       asset-required-browser waits for the same selector with less patience and
       survived those runs, was the race not firing rather than proof of
       contention. tests/acting-lead-freshness-browser.test.js failed the same
       way, was diagnosed properly, and this is that fix.

       #projectSelect IS THE SIGNAL, and it is race-free rather than a sleep.
       renderContextPickers() fills it — with "Choose a client first" at worst,
       so it is filled for everybody, including somebody with no projects at
       all — and from there to setTab('board') there is not one await. A
       page-side poll cannot observe a moment inside a synchronous stretch, so
       once an option exists, boot's setTab has already run and cannot come
       back. Waiting on state.view after the click would be the opposite
       mistake: it is satisfied immediately and the stomp lands after it. */
    await page.waitForFunction(
      'document.querySelectorAll("#projectSelect option").length > 0',
      null, { timeout: 45000 });
    await page.click('#timesheetTabBtn');
    await page.waitForFunction('state.view === "timesheet"', null, { timeout: 45000 });
    /* The ninety seconds stay. This suite signs in twice and renders a week each
       time, which is the most expensive thing any suite here does, and patience
       costs nothing on an idle machine. It masks nothing now that the click is
       guaranteed to have landed: the selector still has to appear. */
    /* THE WEEK CONTAINING DAY, NAVIGATED TO (and this suite failed every Monday
       without it).
       
       DAY is deliberately a day that is OVER — see the note above the picker —
       which on any weekday but Monday is earlier in the SAME week, so the
       Timesheet opening on the current week happened to show it. On a Monday it
       is last Friday, in the PREVIOUS week, and the Add button the wait is
       looking for is simply not on the screen: the figure was never wrong, the
       week was. Ninety seconds later the suite reported a timeout against a
       page that was working perfectly.
       
       tsState.date is what renderTimesheet() reads, so setting it and
       re-rendering is exactly what the back arrow does. */
    await page.evaluate((d) => { tsState.date = d; renderTimesheet(); }, DAY);
    await page.waitForSelector(`.ts-add[data-day="${DAY}"]`, { timeout: 90000 });
    await page.click(`.ts-add[data-day="${DAY}"]`);
    await page.waitForSelector('#tl_asset', { state: 'visible', timeout: 45000 });

    const clean = () => {
      assert.deepStrictEqual(natives, [], 'a native dialog was opened');
      assert.deepStrictEqual(errors, [], `the page logged errors:\n${errors.join('\n')}`);
    };
    return { page, context, clean, close: () => context.close() };
  }

  await t.test('A picks the asset he handed on, sees his hours and saves', async () => {
    await wipeDay('a');
    const v = await visit('a@wb.test');
    try {
      /* THE CLIENT FIRST, because the project list is a cascade off it — and
         waiting for the PROJECT to appear is itself an assertion: A has no
         membership row, so this option exists only because the Time Sheet's
         own project endpoint added the project he worked in that day. */
      await v.page.selectOption('#tl_client', id.client);
      await v.page.waitForFunction(
        (pid) => [...document.getElementById('tl_project').options].some((o) => o.value === pid),
        id.project, { timeout: 45000 });
      await v.page.selectOption('#tl_project', id.project);

      /* AND THE ASSET. Waiting for the option itself rather than for a count:
         the placeholder is written the instant the project changes, so "more
         than nothing" is true before the fetch has landed and would pass with
         the fix reverted. */
      await v.page.waitForFunction(
        (aid) => [...document.getElementById('tl_asset').options].some((o) => o.value === aid),
        id.asset, { timeout: 45000 });

      const shown = await v.page.textContent('#tl_asset');
      assert.match(shown, new RegExp(ASSET), `the dropdown names it: ${shown}`);

      await v.page.selectOption('#tl_asset', id.asset);

      /* THE CLOCK'S FIGURE, IN THE LOCKED FIELD. Two hours — his own, not the
         three the asset came to once B's hour is counted. */
      await v.page.waitForFunction(
        () => document.getElementById('tl_hours').value !== '', null, { timeout: 45000 });
      const hours = await v.page.inputValue('#tl_hours');
      assert.strictEqual(Number(hours), 2, `his own two hours, not the asset's three: ${hours}`);
      const locked = await v.page.getAttribute('#tl_hours', 'readonly');
      assert.ok(locked !== null, 'and the field is the clock\'s, not his to type');

      /* AND SAVED. The button is the form's own, and Add line is enabled
         because an asset is chosen. */
      await v.page.click('#tl_save');
      /* THE FORM CLOSING IS THE ONLY SIGNAL THAT MEANS "FILED", and the first
         version of this waited for the asset's CODE to appear in the page text
         instead — which was already true, because the code is in the dropdown
         option the form had just selected. So the wait passed instantly, the
         save had actually failed, and only the HTTP read afterwards caught it.
         A wait that is satisfied by the thing you are about to do is not a
         wait. The page removes .show from the wrapper on success and leaves it
         up with a message in #tl_err on failure, so this distinguishes them —
         and the error text goes into the assertion when it does not. */
      await v.page.waitForFunction(
        () => !document.getElementById('timesheetLineWrap').classList.contains('show'),
        null, { timeout: 45000 }
      ).catch(async () => {
        const said = await v.page.textContent('#tl_err').catch(() => '(unreadable)');
        assert.fail(`the form stayed open: ${said}`);
      });
      v.clean();
    } finally { await v.close(); }

    /* THE LINE IS REALLY THERE, read back over HTTP rather than off the page. */
    const week = await as('a', `/timesheets/week?date=${DAY}`);
    const day = week.body.days.find((d) => d.date === DAY);
    const line = (day.entries || []).find((e) => e.assetId === id.asset);
    assert.ok(line, 'the line was filed');
    assert.strictEqual(Number(line.hours), 2);
    assert.strictEqual(line.assetName, ASSET);
  });

  await t.test('B sees the same asset for his own day, with his own hour', async () => {
    await wipeDay('b');
    const v = await visit('b@wb.test');
    try {
      await v.page.selectOption('#tl_client', id.client);
      await v.page.waitForFunction(
        (pid) => [...document.getElementById('tl_project').options].some((o) => o.value === pid),
        id.project, { timeout: 45000 });
      await v.page.selectOption('#tl_project', id.project);
      await v.page.waitForFunction(
        (aid) => [...document.getElementById('tl_asset').options].some((o) => o.value === aid),
        id.asset, { timeout: 45000 });
      /* THE SERVER'S ANSWER FIRST, so that a failure here says which half
         broke. This wait has timed out intermittently and an unexplained
         45-second timeout on a locked field tells you nothing about whether
         the clock endpoint or the page is at fault. */
      const direct = await as('b', `/timesheets/suggest?assetId=${id.asset}&date=${DAY}`);
      assert.strictEqual(direct.status, 200, `the clock endpoint: ${JSON.stringify(direct.body)}`);
      assert.strictEqual(direct.body.onThisDay, 1,
        `the server has his hour: ${JSON.stringify(direct.body)}`);

      await v.page.selectOption('#tl_asset', id.asset);
      await v.page.waitForFunction(
        () => document.getElementById('tl_hours').value !== '', null, { timeout: 45000 }
      ).catch(async () => {
        const note = await v.page.textContent('#tl_suggest').catch(() => '(unreadable)');
        const err = await v.page.textContent('#tl_err').catch(() => '(unreadable)');
        assert.fail(`the Hours field never filled. note="${note}" err="${err}" `
          + `server said ${JSON.stringify(direct.body)}`);
      });
      const hours = await v.page.inputValue('#tl_hours');
      assert.strictEqual(Number(hours), 1,
        `B is offered his own hour and not A's two: ${hours}`);
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('and A still cannot open the asset on the board', async () => {
    /* NO BROWSER IN THIS ONE, DELIBERATELY — and it used to launch one.
     *
     * Every assertion here is an HTTP call: the board's JSON, and the two
     * routes behind the asset detail. The page was never part of the claim, so
     * the browser round trip bought nothing and cost a 45-second selector wait
     * — which is exactly what it spent, timing out under the full suite while
     * passing alone. A browser that asserts nothing about the browser is a
     * flake with no upside.
     *
     * The claim itself is worth keeping here, beside the two cases that prove
     * the asset IS reachable in the Time Sheet: being offered one in a
     * timesheet must not put it on a board. */
    const board = await as('a', `/assets/project/${id.project}`);
    /* 403 OR 200-WITHOUT-IT. A has no membership row and no longer holds
       anything in Quantum Fortune, so canAccessProject refuses him the board
       outright; which of the two answers it is depends on the fixture rather
       than on this change, so both are accepted and the list is checked when
       there is one. */
    assert.ok(board.status === 403 || board.status === 200,
      `the board answered cleanly: ${board.status}`);
    if (board.status === 200) {
      assert.ok(!(board.body.assets || []).map((x) => x.id).includes(id.asset),
        'the board does not list an asset he no longer holds');
    }
    for (const path of [`/assets/${id.asset}/tasks`, `/assets/${id.asset}/worklog`]) {
      const res = await as('a', path);
      assert.strictEqual(res.status, 403, `${path}: ${JSON.stringify(res.body)}`);
    }
  });
});
