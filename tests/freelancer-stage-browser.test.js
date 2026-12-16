/* MOVING A FREELANCER'S ASSET, IN A REAL BROWSER (Prompt 86 Part B).
 *
 * What only a browser can tell apart: that the buttons are drawn FROM THE
 * SERVER'S OWN TABLE rather than from a copy in the page, that pressing one
 * really moves the asset through the real handler, that moving back will not
 * proceed without a reason, and that a role without the key is shown nothing.
 * The server's rules are covered by tests/freelancer-stage.test.js; this suite
 * is about the screen.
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

const cfg = config('flstagebrowser');
const BROWSER_SKIP = !chromium
  ? 'playwright-core is not installed — run `npm install` to include the browser tests.'
  : (!EXECUTABLE ? `No Chromium found. Looked in: ${CANDIDATES.join(', ')}.` : false);
const SKIP = cfg ? BROWSER_SKIP : SKIP_REASON;

const PASSWORD = 'Freelancer-Browser-1!';

test('a freelancer\'s stages, from the asset panel', { skip: SKIP }, async (t) => {
  let server, origin, browser = null;
  const token = {}, who = {}, id = {};
  const call = (p, o = {}) => api(server.base, p, o);
  const as = (k, p, o = {}) => api(server.base, p, { ...o, token: token[k] });
  const statusOf = async (assetId) => (await sql(cfg,
    `SELECT status FROM assets WHERE id = '${assetId}'`))[0].status;

  const outsourced = async (name) => {
    const a = await as('root', `/assets/project/${id.project}`, { method: 'POST',
      body: { name, type: 'prop', manHours: 8 } });
    assert.strictEqual(a.status, 201, JSON.stringify(a.body));
    const r = await as('root', '/outsource/assignments', { method: 'POST', body: {
      freelancerId: id.freelancer, projectId: id.project, assetId: a.body.asset.id,
      decidedManHours: 8 } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    return a.body.asset;
  };

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'fls-browser-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0' });
    origin = server.base.replace(/\/api$/, '');
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'fls-browser-token', name: 'Root', email: 'root@flb.test', password: PASSWORD } });
    token.root = (await call('/auth/login', { method: 'POST', body: {
      email: 'root@flb.test', password: PASSWORD } })).body.token;
    await openStudio(server.base, token.root);
    await as('root', '/auth/tour-seen', { method: 'POST' });
    id.client = await systemClientId(server.base, token.root);

    for (const [name, role] of [['lee', 'team_lead'], ['ana', 'game_artist']]) {
      const made = await as('root', '/users', { method: 'POST', body: {
        name, email: `${name}@flb.test`, role, password: PASSWORD } });
      assert.strictEqual(made.status, 201, JSON.stringify(made.body));
      who[name] = made.body.user.id;
      token[name] = (await call('/auth/login', { method: 'POST', body: {
        email: `${name}@flb.test`, password: PASSWORD } })).body.token;
      await as(name, '/auth/tour-seen', { method: 'POST' });
    }

    id.project = (await as('root', '/projects', { method: 'POST', body: {
      name: 'Outsourced Pipeline', clientId: id.client, teamLeadIds: [who.lee] } }))
      .body.project.id;
    id.freelancer = (await as('root', '/outsource/freelancers', { method: 'POST', body: {
      name: 'Ravi Kumar', discipline: 'Rigging', ratePerHour: 700 } })).body.freelancer.id;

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
    const errors = [], natives = [];
    page.on('pageerror', (e) => errors.push(String(e && e.message)));
    page.on('dialog', async (d) => { natives.push(d.type()); await d.dismiss(); });
    await page.goto(origin, { waitUntil: 'load' });
    await page.waitForSelector('#loginEmail');
    await page.fill('#loginEmail', email);
    await page.fill('#loginPassword', PASSWORD);
    await page.click('#loginBtn');
    await page.waitForFunction('typeof state !== "undefined" && !!state.token',
      null, { timeout: 45000 });
    /* THE ASSETS LIST, SO THE PAGE HAS THE ASSETS. openDrawer() reads
       state.assets, and state.assets is filled by opening a project — the first
       version of this suite called openDrawer() straight after logging in,
       which found nothing and timed out waiting for a panel that had no asset
       to draw. Two of its cases "passed" through that, because asserting a
       panel is ABSENT is also true of a page that never loaded one. */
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
    await page.click('[data-tab="list"]');
    await page.waitForFunction('state.view === "list"', null, { timeout: 45000 });
    /* TOLERATED, NOT REQUIRED: an artist with no work has no project to open, so
       currentProjectId never arrives for them — and that is the state their case
       is about rather than a failure to reach the screen. */
    await page.waitForFunction('typeof state !== "undefined" && !!state.currentProjectId',
      null, { timeout: 20000 }).catch(() => {});
    await page.waitForFunction('(state.assets || []).length > 0', null, { timeout: 20000 })
      .catch(() => {});
    return {
      page,
      clean: () => {
        assert.deepStrictEqual(natives, [], 'a native dialog was opened');
        assert.deepStrictEqual(errors, [], `the page logged errors:\n${errors.join('\n')}`);
      },
      close: () => context.close(),
    };
  }

  /* THE PANEL, OPENED THROUGH THE PAGE'S OWN DRAWER rather than by reaching into
     the DOM — openDrawer() is what a click on an asset row calls. */
  const openPanel = async (page, assetId) => {
    await page.evaluate(async (aid) => { await openDrawer(aid); }, assetId);
    await page.waitForSelector(`.fl-stage[data-asset="${assetId}"]`, { timeout: 20000 });
  };

  await t.test('the panel offers exactly what the server says, and no more', async () => {
    const asset = await outsourced('FLB_Hero');
    assert.strictEqual(await statusOf(asset.id), 'assigned',
      'Part A: sending it out put it in Assigned');

    const v = await visit('root@flb.test');
    try {
      await openPanel(v.page, asset.id);

      /* THE CHIP NAMES WHOSE WORK IT IS. A row of buttons that looked like the
         studio's own would invite somebody to press them without noticing. */
      const head = await v.page.textContent(`.fl-stage[data-asset="${asset.id}"] .fl-stage-head`);
      assert.match(head, /On behalf of/);
      assert.match(head, /Ravi Kumar/);
      const note = await v.page.textContent(`.fl-stage[data-asset="${asset.id}"] .fl-stage-note`);
      assert.match(note, /No timer/i, 'and says no timer runs');

      /* AND THE BUTTONS ARE THE SERVER'S TABLE, not a copy. Compared against
         what /auth/me sent rather than against a list written here: the page
         holding its own copy of the table is exactly how a button comes to
         offer a move the server refuses. */
      const labels = await v.page.$$eval(`.fl-stage[data-asset="${asset.id}"] .flMove`,
        (els) => els.map((e) => e.textContent.trim()));
      const fromServer = await v.page.evaluate((aid) => {
        const a = (state.assets || []).find((x) => x.id === aid);
        /* A FLAT LIST FILTERED BY `from`, which is the shape /auth/me sends —
           read here the way the page reads it, so this compares the screen
           against the payload and not against a second idea of the payload. */
        return ((state.freelancerStage || {}).moves || [])
          .filter((m) => m.from === a.status).map((m) => m.label);
      }, asset.id);
      assert.deepStrictEqual(labels, fromServer,
        'every button, and only those, come from the payload');
      assert.deepStrictEqual(labels, ['Freelancer started'],
        'and from Assigned that is the one move there is');
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('pressing one really moves it, and the panel follows', async () => {
    const asset = await outsourced('FLB_Started');
    const v = await visit('root@flb.test');
    try {
      await openPanel(v.page, asset.id);
      await v.page.click(`.fl-stage[data-asset="${asset.id}"] .flMove`);

      /* AND CONFIRMED IN PAGE. Every move asks first — the dialog explains that
         no clock is started, which is the thing somebody pressing this for
         another person most needs told. The note is optional here, so the
         confirm button is live straight away. */
      await v.page.waitForSelector('#ask_confirm', { state: 'visible', timeout: 20000 });
      const says = await v.page.textContent('#ask_message');
      assert.match(says, /No clock is started/i, 'and it says so before anything happens');
      await v.page.click('#ask_confirm');

      /* THE DATABASE, not the screen's own word for it. */
      await v.page.waitForFunction((aid) => {
        const a = (state.assets || []).find((x) => x.id === aid);
        return a && a.status === 'in_progress';
      }, asset.id, { timeout: 20000 });
      assert.strictEqual(await statusOf(asset.id), 'in_progress');

      /* AND NO CLOCK WAS STARTED. A freelancer is not a Forge user; the panel
         says so and this is the assertion behind the sentence. */
      const sessions = await sql(cfg,
        `SELECT COUNT(*) AS n FROM work_sessions WHERE asset_id = '${asset.id}'`);
      assert.strictEqual(Number(sessions[0].n), 0, 'no work session exists');

      /* THE NEXT MOVE IS OFFERED NOW, which is what makes the panel follow the
         asset rather than show a fixed row. */
      await openPanel(v.page, asset.id);
      const labels = await v.page.$$eval(`.fl-stage[data-asset="${asset.id}"] .flMove`,
        (els) => els.map((e) => e.textContent.trim()));
      assert.deepStrictEqual(labels, ['Freelancer submitted']);
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('moving back will not proceed without a reason', async () => {
    const asset = await outsourced('FLB_Back');
    await as('root', `/assets/${asset.id}/freelancer-stage`, { method: 'POST',
      body: { to: 'in_progress' } });
    assert.strictEqual(await statusOf(asset.id), 'in_progress');

    const v = await visit('root@flb.test');
    try {
      await openPanel(v.page, asset.id);
      const backs = await v.page.$$(`.fl-stage[data-asset="${asset.id}"] .flBack`);
      assert.ok(backs.length >= 1, 'a way back is offered');

      await backs[0].click();
      /* IN-PAGE, NOT NATIVE — v.clean() asserts no native dialog opened at all. */
      await v.page.waitForSelector('#ask_title', { state: 'visible', timeout: 20000 });

      /* THE PAGE WILL NOT EVEN LET IT BE TRIED. I expected to press confirm on
         an empty reason and watch the server refuse it; the button is DISABLED
         until something is typed, which is the better behaviour of the two and
         is what this now asserts. The server refuses it as well — there is a
         case for that in tests/freelancer-stage.test.js — so the two agree
         without the screen relying on it. */
      assert.ok(await v.page.getAttribute('#ask_confirm', 'disabled') !== null,
        'the confirm button is disabled while the reason is empty');
      assert.strictEqual(await statusOf(asset.id), 'in_progress', 'and nothing has moved');

      const field = (await v.page.$('#ask_textarea')) ? '#ask_textarea' : '#ask_input';
      await v.page.fill(field, 'Sent to the wrong stage by mistake');
      await v.page.click('#ask_confirm');
      await v.page.waitForFunction((aid) => {
        const a = (state.assets || []).find((x) => x.id === aid);
        return a && a.status === 'assigned';
      }, asset.id, { timeout: 20000 });
      assert.strictEqual(await statusOf(asset.id), 'assigned', 'with a reason, it moves');

      /* AND THE REASON IS ON THE RECORD, which is the whole argument for
         requiring it: an asset that went backwards with no note is a mystery
         three weeks later. */
      const ev = await sql(cfg, `SELECT note FROM asset_events
        WHERE asset_id = '${asset.id}' ORDER BY created_at DESC LIMIT 5`);
      assert.ok(ev.some((e) => /Sent to the wrong stage by mistake/.test(e.note || '')),
        `the reason is in the history: ${JSON.stringify(ev)}`);
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('a role without the key is shown no stage buttons at all', async () => {
    const asset = await outsourced('FLB_Hidden');
    const v = await visit('ana@flb.test');
    try {
      /* NOT DRAWN, rather than drawn and refused. The payload says mayMove is
         false and the component returns nothing — asserted on the artist's own
         session, because "the button is missing" has to be true of the screen
         they actually see. */
      const mayMove = await v.page.evaluate(() => (state.freelancerStage || {}).mayMove);
      assert.ok(!mayMove, 'the payload does not offer it to an artist');
      /* AND THE ARTIST CANNOT REACH THE ASSET AT ALL, which is the honest
         statement of what they see: a freelancer's asset has no assignee, and an
         artist's scope is their own work. Asserted rather than left implicit,
         because "no panel" is also true of a page holding no assets — which is
         how this case passed while every other one in the suite was failing. */
      const inState = await v.page.evaluate((aid) => (state.assets || []).some((a) => a.id === aid),
        asset.id);
      assert.ok(!inState, 'the asset is not even in their list');
      await v.page.evaluate(async (aid) => { try { await openDrawer(aid); } catch { /* may not reach it */ } },
        asset.id);
      await v.page.waitForTimeout(800);
      assert.strictEqual(await v.page.locator('.fl-stage').count(), 0,
        'and no panel is drawn');
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('the switch removes it from the screen, and Part A carries on', async () => {
    const asset = await outsourced('FLB_Switched');
    const off = await as('root', '/admin/settings/freelancer-stage', { method: 'PUT',
      body: { stageMoves: false } });
    assert.strictEqual(off.status, 200, JSON.stringify(off.body));
    try {
      const v = await visit('root@flb.test');
      try {
        /* THE ASSET IS THERE AND THE PANEL IS NOT — both halves, so this cannot
           pass on a page that simply holds nothing. */
        assert.ok(await v.page.evaluate((aid) => (state.assets || []).some((a) => a.id === aid),
          asset.id), 'root has the asset in their list');
        await v.page.evaluate(async (aid) => { await openDrawer(aid); }, asset.id);
        await v.page.waitForSelector('#drawer', { state: 'visible', timeout: 20000 }).catch(() => {});
        await v.page.waitForTimeout(800);
        assert.strictEqual(await v.page.locator('.fl-stage').count(), 0,
          'the panel is gone with the switch off');
        v.clean();
      } finally { await v.close(); }

      /* AND PART A IS UNTOUCHED BY IT: sending work out still moves the asset
         to Assigned, which is the half of this prompt the switch does not
         govern. */
      const another = await outsourced('FLB_StillAssigned');
      assert.strictEqual(await statusOf(another.id), 'assigned');
    } finally {
      await as('root', '/admin/settings/freelancer-stage', { method: 'PUT',
        body: { stageMoves: true } });
    }
  });
});
