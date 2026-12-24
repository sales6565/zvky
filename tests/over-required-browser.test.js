/* THE REASON LINE AND THE COVERAGE SUMMARY IN CHROME (Prompt 98).
 *
 * The owner saw a figure above eight hours with nothing on screen to explain
 * it. These read the explanation the way they would: the form's own sentence
 * for a day the rule did not cover, and the Settings section that says whether
 * the rule covers anybody at all.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON,
  setRecordingWindows } = require('./helpers');

let chromium = null;
try { chromium = require('playwright-core').chromium; } catch { chromium = null; }
const CANDIDATES = [process.env.CHROMIUM_PATH, '/opt/pw-browsers/chromium', '/usr/bin/chromium']
  .filter(Boolean);
const EXECUTABLE = CANDIDATES.find((p) => {
  try { return require('fs').existsSync(p); } catch { return false; }
});

const cfg = config('over98browser');
const PASSWORD = 'Over-98-Browser-1!';
const IST = 5.5 * 3600000;
const at = (d, hh, mm = 0) => new Date(Date.parse(`${d}T00:00:00Z`) - IST + (hh * 60 + mm) * 60000);
const SKIP = !cfg ? SKIP_REASON
  : (!chromium ? 'playwright-core is not installed' : (!EXECUTABLE ? 'no chromium binary' : false));

test('the over-hours reason on screen', { skip: SKIP }, async (t) => {
  let server; let browser; let origin; let root; let me; let ana; let asset; let DAY;

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'ob98',
      DEFAULT_USER_PASSWORD: PASSWORD, WORK_HOURS_SWEEP_MINUTES: '0' });
    origin = server.base.replace(/\/api$/, '');
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'ob98', name: 'Owner', email: 'owner@ob98.test', password: PASSWORD } });
    root = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@ob98.test', password: PASSWORD } })).body.token;
    me = (await api(server.base, '/auth/me', { token: root })).body.user;
    await api(server.base, '/auth/tour-seen', { token: root, method: 'POST' });

    const made = await api(server.base, '/users', { token: root, method: 'POST', body: {
      name: 'Ana Reyes', email: 'ana@ob98.test', password: PASSWORD, role: 'game_artist' } });
    ana = made.body.user.id;
    const theirs = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'ana@ob98.test', password: PASSWORD } })).body.token;
    await api(server.base, '/auth/tour-seen', { token: theirs, method: 'POST' });

    /* Nine recordable hours against a requirement of eight — the owner's shape. */
    await setRecordingWindows(server.base, root, [
      { startTime: '09:30', endTime: '11:15', spansMidnight: false, type: 'recording', label: 'Early' },
      { startTime: '11:30', endTime: '13:00', spansMidnight: false, type: 'recording', label: 'Late morning' },
      { startTime: '14:00', endTime: '16:15', spansMidnight: false, type: 'recording', label: 'Afternoon' },
      { startTime: '16:30', endTime: '20:00', spansMidnight: false, type: 'recording', label: 'Evening' },
    ]);
    await api(server.base, '/admin/settings/timesheet', { token: root, method: 'PUT', body: {
      maxDayHours: 8, minLineHours: 0.25, maxLineHours: 24, loggableDays: [1, 2, 3, 4, 5],
      backdateDays: 14 } });

    const client = (await sql(cfg, 'SELECT id FROM clients LIMIT 1'))[0];
    await sql(cfg, 'INSERT INTO projects (id, `name`, client_id, owner_id) VALUES (?,?,?,?)',
      ['p-ob98', 'Quantum Fortune', client.id, me.id]);
    const r = await api(server.base, '/assets/project/p-ob98', { token: root, method: 'POST',
      body: { name: 'CHR-300 All day', type: 'prop', assigneeId: ana } });
    asset = (r.body.asset || r.body.assets[0]).id;
    await sql(cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['in_progress', asset]);

    const istToday = new Date(Date.now() + IST).toISOString().slice(0, 10);
    let d = Date.parse(`${istToday}T00:00:00Z`) - 86400000;
    while ([0, 6].includes(new Date(d).getUTCDay())) d -= 86400000;
    DAY = new Date(d).toISOString().slice(0, 10);
    await sql(cfg,
      'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, ended_reason) '
      + "VALUES (?,?,?,1,?,?,'off_hours')", ['ob-1', asset, ana, at(DAY, 9, 30), at(DAY, 20, 0)]);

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
    page.on('pageerror', (e) => errors.push(
      String((e && e.stack) ? e.stack.split('\n').slice(0, 3).join(' <- ') : e)));
    await page.goto(origin, { waitUntil: 'load' });
    await page.fill('#loginEmail', email);
    await page.fill('#loginPassword', PASSWORD);
    await page.click('#loginBtn');
    await page.waitForFunction('typeof state !== "undefined" && !!state.token', null, { timeout: 45000 });
    await page.waitForFunction('document.querySelectorAll("#projectSelect option").length > 0',
      null, { timeout: 45000 });
    /* WAIT FOR BOOT'S OWN LANDING TAB BEFORE CHOOSING ONE. boot ends by setting
       a tab, and a setTab() that arrives before it is wiped: the Settings view
       is emptied under renderers whose fetches are still in flight, which
       throws out of a dozen unrelated sections at once and leaves the section
       asked for never rendered. state.view is set by that landing call. */
    await page.waitForFunction('typeof state !== "undefined" && !!state.view',
      null, { timeout: 45000 });
    return { page, errors, close: () => context.close() };
  }

  /* The add-line form for one day, with the client and project chosen first —
     the asset list is empty until a project is picked. */
  async function hintFor(v, day) {
    await v.page.evaluate(() => setTab('timesheet'));
    await v.page.waitForTimeout(800);
    await v.page.evaluate((d) => openTimesheetLine(d), day);
    await v.page.waitForSelector('#tl_asset', { timeout: 30000 });
    for (const sel of ['#tl_client', '#tl_project']) {
      const first = await v.page.evaluate((id) => {
        const el = document.querySelector(id);
        const opt = [...(el ? el.options : [])].find((o) => o.value);
        return opt ? opt.value : null;
      }, sel);
      if (first) {
        await v.page.selectOption(sel, first);
        await v.page.evaluate((id) => {
          const el = document.querySelector(id);
          if (el) el.dispatchEvent(new Event('change', { bubbles: true }));
        }, sel);
        await v.page.waitForTimeout(500);
      }
    }
    await v.page.waitForFunction(
      () => document.querySelectorAll('#tl_asset option').length > 1, null, { timeout: 30000 });
    const value = await v.page.evaluate(() => {
      const opt = [...document.querySelectorAll('#tl_asset option')].find((o) => o.value);
      return opt ? opt.value : null;
    });
    assert.ok(value, 'the asset is offered');
    await v.page.selectOption('#tl_asset', value);
    return v.page.evaluate(async () => {
      await tlSuggest();
      const el = (id) => document.getElementById(id) || {};
      return { hours: el('tl_hours').value, note: (el('tl_suggest').textContent || '').trim() };
    });
  }

  await t.test('a day the rule did not cover shows its true total and the reason', async () => {
    const v = await visit('ana@ob98.test');
    try {
      const got = await hintFor(v, DAY);
      assert.equal(got.hours, '9', 'the full nine recordable hours');
      assert.match(got.note, /recorded today, all assets: 9 h of 8 h/,
        `the day beside the asset — got: ${got.note}`);
      assert.match(got.note, /Above the required 8 h: the daily stop was not active on this day\./);
      assert.deepEqual(v.errors, []);
    } finally { await v.close(); }
  });

  await t.test('armed from before the day, it tops out at the requirement and says nothing', async () => {
    const past = new Date(Date.parse(`${DAY}T00:00:00Z`) - 7 * 86400000)
      .toISOString().slice(0, 19).replace('T', ' ');
    const armed = await api(server.base, '/admin/settings/daily-stop', { token: root,
      method: 'PUT', body: { enabled: true, warnMinutes: 10, effectiveFrom: past } });
    assert.ok(armed.status < 400, JSON.stringify(armed.body));
    /* The anchor the first start of that day would have written. */
    const wt = require('../src/working-time');
    const day = wt.istPartsOf(Date.parse(`${DAY}T00:00:00Z`) - IST).day;
    await sql(cfg, 'INSERT INTO user_day_anchors (`day`, user_id, anchor_at) VALUES (?,?,?)',
      [day, ana, at(DAY, 9, 30)]).catch(() => {});

    const v = await visit('ana@ob98.test');
    try {
      const got = await hintFor(v, DAY);
      assert.equal(got.hours, '8', 'clipped to the requirement');
      assert.ok(!/Above the required/.test(got.note),
        `nothing to explain — got: ${got.note}`);
      assert.deepEqual(v.errors, []);
    } finally { await v.close(); }
  });

  await t.test('an exempt role keeps the lot, and is told which reason', async () => {
    /* The owner's own account: a Super Admin holds every key, so the rule never
       stops them — the likeliest first reading of "it does not work". */
    const r = await api(server.base, '/assets/project/p-ob98', { token: root, method: 'POST',
      body: { name: 'CHR-301 The owner\'s own', type: 'prop', assigneeId: me.id } });
    const theirs = (r.body.asset || r.body.assets[0]).id;
    await sql(cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['in_progress', theirs]);
    await sql(cfg,
      'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, ended_reason) '
      + "VALUES (?,?,?,1,?,?,'off_hours')", ['ob-2', theirs, me.id, at(DAY, 9, 30), at(DAY, 20, 0)]);

    const got = await api(server.base, `/timesheets/suggest?assetId=${theirs}&date=${DAY}`,
      { token: root });
    assert.equal(got.body.overReason, 'exempt');
    assert.match(got.body.overMessage, /your role is exempt from the daily stop/);
  });

  await t.test('Settings says who the rule covers', async () => {
    /* DRIVEN THE WAY tests/daily-stop-browser.test.js DRIVES THE SAME SECTION,
       deliberately: signed in and nothing else waited on, then the tab and the
       section opened together on each attempt. Waiting for the board to finish
       first — which this file's other cases do, because they need the project
       dropdown — puts the Settings render alongside the board's own async work,
       and renderSettings then throws out of whichever section is between its
       innerHTML write and its lookups. That race is older than this work; it is
       recorded in docs/prompt-98-report.md rather than fixed here. */
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e && e.message)));
    try {
      await page.goto(origin, { waitUntil: 'load' });
      await page.fill('#loginEmail', 'owner@ob98.test');
      await page.fill('#loginPassword', PASSWORD);
      await page.click('#loginBtn');
      await page.waitForFunction('typeof state !== "undefined" && !!state.token',
        null, { timeout: 45000 });

      let seen = null;
      for (let i = 0; i < 30 && !seen; i += 1) {
        await page.evaluate(() => setTab('settings'));
        await page.waitForTimeout(600);
        seen = await page.evaluate(() => {
          try { openSettingsSection('Daily Stop'); } catch { return null; }
          const el = document.getElementById('dailyStopSection');
          if (!el || !/Who it covers/.test(el.textContent)) return null;
          return el.textContent.replace(/\s+/g, ' ');
        });
      }
      assert.ok(seen, 'the coverage line is drawn');
      assert.match(seen, /In force from \d{4}-\d{2}-\d{2}/, `got: ${seen.slice(0, 400)}`);
      assert.match(seen, /Applies to \d+ active (person|people)/);
      assert.match(seen, /Exempt: .*Super Admin/i);
      assert.match(seen, /always exempt/);
      /* The daily stop's own section must not be the thing that threw. */
      assert.deepEqual(errors.filter((e) => /dailyStop|renderDailyStop|coverage/i.test(e)), []);
    } finally { await context.close(); }
  });
});
