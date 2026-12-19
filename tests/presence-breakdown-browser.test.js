/* THE PANEL'S OWN SENTENCE (Prompt 90 Part D), in Chrome.
 *
 * The server figures have their own suite. What is on trial here is the one
 * thing a test of the route cannot establish: that the asset panel actually
 * draws the explanation, with the studio's own cutoff in it, and draws nothing
 * when there is nothing to explain.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON } = require('./helpers');
const workingTime = require('../src/working-time');

const cfg = config('presbrowse');
const PASSWORD = 'Evening-Browser-1!';

let chromium = null;
try { ({ chromium } = require('playwright-core')); } catch { chromium = null; }
const SKIP = cfg ? (chromium ? false : 'playwright-core is not installed') : SKIP_REASON;

test('the asset panel explains an evening it was paid less for', { skip: SKIP }, async (t) => {
  let server; let token; let me; let browser; let day;
  const at = (min) => workingTime.instantAt(day, min);

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, {
      BOOTSTRAP_TOKEN: 'brw',
      EMAIL_ENCRYPTION_KEY: 'brw-key-0123456789abcdef',
      DEFAULT_USER_PASSWORD: PASSWORD,
      WORK_HOURS_SWEEP_MINUTES: '0',
    });
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'brw', name: 'Owner', email: 'owner@brw.test', password: PASSWORD } });
    token = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@brw.test', password: PASSWORD } })).body.token;
    me = (await api(server.base, '/auth/me', { token })).body.user;
    /* The tour veil swallows every click until it is dismissed. */
    await api(server.base, '/auth/tour-seen', { token, method: 'POST' });

    /* A weekday, so the studio is open — see the note in
       tests/presence-breakdown.test.js about the suites that fail on a
       Saturday for want of this. */
    let d = workingTime.istPartsOf(Date.now()).day - 1;
    while (![1, 2, 3, 4, 5].includes(workingTime.dowOf(d))) d -= 1;
    day = d;

    await api(server.base, '/admin/settings/presence', { token, method: 'PUT', body: {
      enabled: true, effectiveFrom: new Date(at(0)).toISOString(),
      cutoffMin: 19 * 60, dayEndMin: 20 * 60 } });

    const q = (text, params) => sql(cfg, text, params);
    const client = (await q('SELECT id FROM clients LIMIT 1'))[0];
    await q('INSERT INTO projects (id, `name`, client_id, owner_id) VALUES (?, ?, ?, ?)',
      ['p-brw', 'Evening Project', client.id, me.id]);

    /* One asset whose round ran into the evening, and one that never did. */
    for (const [id, code, name, from, to] of [
      ['a-eve', 'EVE-001', 'Evening Asset', 18 * 60 + 30, 19 * 60 + 45],
      ['a-day', 'DAY-001', 'Daytime Asset', 10 * 60, 11 * 60],
    ]) {
      await q('INSERT INTO assets (id, project_id, code, `name`, `type`, status, assignee_id)'
        + ' VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, 'p-brw', code, name, 'character', 'in_progress', me.id]);
      await q(`INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds)
               VALUES (?, ?, ?, 1, FROM_UNIXTIME(?), FROM_UNIXTIME(?), ?)`,
      [`ws-${id}`, id, me.id, Math.floor(at(from) / 1000), Math.floor(at(to) / 1000),
        (to - from) * 60]);
    }
    await q(`INSERT INTO user_presence (id, user_id, start_at, end_at, last_ping_at)
             VALUES ('up-brw', ?, FROM_UNIXTIME(?), FROM_UNIXTIME(?), FROM_UNIXTIME(?))`,
    [me.id, Math.floor(at(19 * 60 + 10) / 1000), Math.floor(at(19 * 60 + 30) / 1000),
      Math.floor(at(19 * 60 + 30) / 1000)]);

    browser = await chromium.launch({
      executablePath: '/opt/pw-browsers/chromium', args: ['--no-sandbox'],
    });
  });

  t.after(async () => {
    if (browser) await browser.close();
    if (server) await stopServer(server);
  });

  /* Signing in and waiting until boot has finished. #projectSelect is the
     race-free signal — see the long note in tests/onsite-tab-browser.test.js. */
  const signIn = async () => {
    const page = await (await browser.newContext()).newPage();
    const errors = [];
    const natives = [];
    page.on('pageerror', (e) => errors.push(String(e && e.message)));
    page.on('dialog', async (d) => { natives.push(d.type()); await d.dismiss(); });
    await page.goto(server.base.replace(/\/api$/, ''), { waitUntil: 'load' });
    await page.waitForSelector('#loginEmail');
    await page.fill('#loginEmail', 'owner@brw.test');
    await page.fill('#loginPassword', PASSWORD);
    await page.click('#loginBtn');
    await page.waitForFunction('typeof state !== "undefined" && !!state.token', null, { timeout: 45000 });
    await page.waitForFunction('document.querySelectorAll("#projectSelect option").length > 0',
      null, { timeout: 45000 });
    return { page, errors, natives };
  };

  /* Opening the detail panel by id, which is what a click on a card does.
   *
   * openDrawer() reads state.assets, so the project has to be the current one
   * and its assets loaded first — a fixture that writes rows straight into the
   * database after boot is invisible to the page until then. And #d_rounds is
   * an EMPTY div until the worklog call lands, so it is waited for as attached
   * rather than visible; waiting for visible times out on a box with no text in
   * it, which is what the first draft of this did. */
  const openPanel = async (page, id) => {
    await page.evaluate(async () => {
      state.currentProjectId = 'p-brw';
      await loadAssets();
    });
    await page.waitForFunction((assetId) => (state.assets || []).some((a) => a.id === assetId),
      id, { timeout: 15000 });
    await page.evaluate((assetId) => openDrawer(assetId), id);
    await page.waitForSelector('#d_rounds', { state: 'attached', timeout: 15000 });
    /* The note is drawn by the worklog fetch that follows the panel. Give that
       call a moment to land; its absence is itself one of the answers under
       test, so this cannot wait for the element to appear. */
    await page.waitForTimeout(1500);
  };

  await t.test('the note names the cutoff and the minutes it credited', async () => {
    const { page, errors, natives } = await signIn();
    await openPanel(page, 'a-eve');
    const note = await page.evaluate(() => {
      const el = document.getElementById('d_eveningNote');
      return el ? el.textContent.replace(/\s+/g, ' ').trim() : null;
    });
    assert.ok(note, 'the panel explains itself');
    assert.match(note, /Counted until 7:00 PM/);
    assert.match(note, /only while Forge was open/);
    /* Twenty minutes: 19:10 to 19:30, the only stretch with Forge open. */
    assert.match(note, /\(20m counted\)/);
    assert.deepEqual(errors, []);
    assert.deepEqual(natives, [], 'in-page only, no native dialog');
    await page.close();
  });

  await t.test('a daytime asset says nothing at all', async () => {
    const { page, errors } = await signIn();
    await openPanel(page, 'a-day');
    const note = await page.evaluate(() =>
      (document.getElementById('d_eveningNote') || {}).textContent || null);
    assert.equal(note, null, 'no word about a rule that has not touched it');
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('with the rule off the note is gone', async () => {
    await api(server.base, '/admin/settings/presence', { token, method: 'PUT',
      body: { enabled: false } });
    const { page, errors } = await signIn();
    await openPanel(page, 'a-eve');
    const note = await page.evaluate(() =>
      (document.getElementById('d_eveningNote') || {}).textContent || null);
    assert.equal(note, null);
    assert.deepEqual(errors, []);
    await page.close();
    await api(server.base, '/admin/settings/presence', { token, method: 'PUT',
      body: { enabled: true } });
  });
});
