/* THE ON SITE DAY ON SCREEN (Prompt 100).
 *
 * The owner's report was a screenshot: three day cards reading "4h of 8h
 * logged, 4h to go" with a line saying "On Site (second half)". These read the
 * same cards in Chrome — a full day, then a half somebody chose — because a
 * figure that is right in the database and wrong on the card is still wrong.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON } = require('./helpers');

let chromium = null;
try { chromium = require('playwright-core').chromium; } catch { chromium = null; }
const CANDIDATES = [process.env.CHROMIUM_PATH, '/opt/pw-browsers/chromium', '/usr/bin/chromium']
  .filter(Boolean);
const EXECUTABLE = CANDIDATES.find((p) => {
  try { return require('fs').existsSync(p); } catch { return false; }
});

const cfg = config('os100browser');
const PASSWORD = 'OnSite-100-Browser!';
const IST = 5.5 * 3600000;
const SKIP = !cfg ? SKIP_REASON
  : (!chromium ? 'playwright-core is not installed' : (!EXECUTABLE ? 'no chromium binary' : false));

test('an On Site day on the Timesheet', { skip: SKIP }, async (t) => {
  let server; let browser; let origin; let root; let tam; let client; let days;

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'ob100',
      DEFAULT_USER_PASSWORD: PASSWORD, WORK_HOURS_SWEEP_MINUTES: '0', VACATION_SWEEP_MS: '0' });
    origin = server.base.replace(/\/api$/, '');
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'ob100', name: 'Owner', email: 'owner@ob100.test', password: PASSWORD } });
    root = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@ob100.test', password: PASSWORD } })).body.token;
    await api(server.base, '/auth/tour-seen', { token: root, method: 'POST' });

    const made = await api(server.base, '/users', { token: root, method: 'POST', body: {
      name: 'Tam Das', email: 'tam@ob100.test', password: PASSWORD, role: 'game_artist' } });
    tam = made.body.user.id;
    const theirs = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'tam@ob100.test', password: PASSWORD } })).body.token;
    await api(server.base, '/auth/tour-seen', { token: theirs, method: 'POST' });

    const istToday = new Date(Date.now() + IST).toISOString().slice(0, 10);
    const ruleFrom = new Date(Date.parse(`${istToday}T00:00:00Z`) - 60 * 86400000)
      .toISOString().slice(0, 10);
    await api(server.base, '/admin/settings/timesheet', { token: root, method: 'PUT', body: {
      maxDayHours: 8, minLineHours: 0.25, maxLineHours: 24, loggableDays: [1, 2, 3, 4, 5],
      hoursRuleEnabled: true, hoursRuleFrom: ruleFrom } });

    client = ((await api(server.base, '/onsite', { token: root })).body.clients || [])[0].key;

    days = [];
    let d = Date.parse(`${istToday}T00:00:00Z`) - 86400000;
    while (days.length < 2) {
      if (![0, 6].includes(new Date(d).getUTCDay())) days.unshift(new Date(d).toISOString().slice(0, 10));
      d -= 86400000;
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
    page.on('pageerror', (e) => errors.push(String(e && e.message)));
    await page.goto(origin, { waitUntil: 'load' });
    await page.fill('#loginEmail', email);
    await page.fill('#loginPassword', PASSWORD);
    await page.click('#loginBtn');
    await page.waitForFunction('typeof state !== "undefined" && !!state.token', null, { timeout: 45000 });
    /* BOOT'S OWN LANDING TAB FIRST. It ends by setting one, and a setTab()
       that arrives before it is wiped — the view then stays hidden with its
       content already drawn, which reads as "the Timesheet will not open". */
    await page.waitForFunction('typeof state !== "undefined" && !!state.view',
      null, { timeout: 45000 });
    await page.waitForFunction('document.querySelectorAll("#projectSelect option").length > 0',
      null, { timeout: 45000 });
    return { page, errors, close: () => context.close() };
  }

  /* The day card as a person reads it: the hours bar's sentence and the lines. */
  async function cardFor(v, date) {
    await v.page.evaluate(() => setTab('timesheet'));
    await v.page.waitForTimeout(800);
    await v.page.waitForSelector('#timesheetView', { state: 'visible', timeout: 30000 });
    return v.page.evaluate(async (d) => {
      /* The week is loaded by renderTimesheet() from tsState.date, so the date
         is set and the tab redrawn rather than a loader being called by a name
         the page does not have. */
      tsState.date = d;
      await renderTimesheet();
      const cards = [...document.querySelectorAll('#timesheetView .ts-day')];
      /* FOUND BY POSITION, not by looking for the ISO date in the text: the
         card prints "Mon Dec 21", so matching on "2026-12-21" silently fell
         through to whichever card happened to carry a rule — and the figure
         read as 0h for a day that had 8h on it. The cards map over
         tsState.week.days in order, so the index is exact. */
      const at = ((tsState.week || {}).days || []).findIndex((x) => x.date === d);
      const card = at >= 0 ? cards[at] : null;
      if (!card) return null;
      const rule = card.querySelector('.ts-rule-text');
      return {
        rule: rule ? rule.textContent.trim() : null,
        lines: [...card.querySelectorAll('.ts-lines tr')].map((tr) => tr.textContent
          .replace(/\s+/g, ' ').trim()),
        note: (card.querySelector('.ts-note') || {}).textContent || null,
        all: card.textContent.replace(/\s+/g, ' ').trim(),
      };
    }, date);
  }

  await t.test('a full day fills the whole day and names no half', async () => {
    const made = await api(server.base, '/onsite', { token: root, method: 'POST', body: {
      userId: tam, from: days[0], until: days[0], onsightSub: client } });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    const v = await visit('tam@ob100.test');
    try {
      const card = await cardFor(v, days[0]);
      assert.ok(card, 'the day card is drawn');
      assert.match(card.all, /8h of 8h|8h of 8h, ready to submit|Submitted/,
        `the card should show the whole day — got: ${card.all.slice(0, 300)}`);
      assert.ok(!/4h of 8h/.test(card.all),
        `this is the screenshot's sentence and it must be gone: ${card.all.slice(0, 300)}`);
      assert.ok(!/second half/i.test(card.all),
        `and no half nobody chose: ${card.all.slice(0, 300)}`);
      assert.deepEqual(v.errors, []);
    } finally { await v.close(); }
  });

  await t.test('a half somebody chose fills half, and says which', async () => {
    const made = await api(server.base, '/onsite', { token: root, method: 'POST', body: {
      userId: tam, from: days[1], until: days[1], onsightSub: client, dayPart: 'second_half' } });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    const v = await visit('tam@ob100.test');
    try {
      const card = await cardFor(v, days[1]);
      assert.ok(card, 'the day card is drawn');
      assert.match(card.all, /4h of 8h/,
        `a chosen half leaves the rest to fill: ${card.all.slice(0, 300)}`);
      assert.match(card.all, /second half/i, 'and the line says which half it was');
      assert.deepEqual(v.errors, []);
    } finally { await v.close(); }
  });

  await t.test('the form offers the choice, with Full day chosen', async () => {
    const v = await visit('owner@ob100.test');
    try {
      await v.page.waitForFunction('typeof can === "function" && can("onsite.view")',
        null, { timeout: 30000 });
      await v.page.evaluate(() => setTab('onsite'));
      await v.page.waitForSelector('#osEmpAdd', { timeout: 30000 });
      await v.page.click('#osEmpAdd');
      await v.page.waitForSelector('#os_f_part', { timeout: 15000 });
      const form = await v.page.evaluate(() => {
        const sel = document.getElementById('os_f_part');
        return {
          value: sel.value,
          options: [...sel.options].map((o) => `${o.value}:${o.textContent}`),
          help: (document.getElementById('osEmpBody').textContent || '')
            .replace(/\s+/g, ' ').trim(),
        };
      });
      assert.equal(form.value, 'full', 'Full day is what it offers first');
      assert.deepEqual(form.options,
        ['full:Full day', 'first_half:First half', 'second_half:Second half']);
      assert.match(form.help, /Use a half day only when the person works on site for half the day/);
      assert.deepEqual(v.errors, []);
    } finally { await v.close(); }
  });

  await t.test('a half-day range wears its badge and offers the correction', async () => {
    const v = await visit('owner@ob100.test');
    try {
      await v.page.waitForFunction('typeof can === "function" && can("onsite.view")',
        null, { timeout: 30000 });
      await v.page.evaluate(() => setTab('onsite'));
      await v.page.waitForSelector('#osEmpAdd', { timeout: 30000 });
      /* The half-day range is in the past, so the list has to be asked for it. */
      const seen = await v.page.evaluate(async () => {
        osEmpState.show = 'all';
        osEmpState.data = null;
        await renderOnsite();
        const table = document.getElementById('onsiteView');
        return {
          badge: /Half day/.test(table.textContent),
          action: Boolean(table.querySelector('[data-osfull]')),
        };
      });
      assert.equal(seen.badge, true, 'the row says it is a half day');
      assert.equal(seen.action, true, 'and offers to make it a whole one');
      assert.deepEqual(v.errors, []);
    } finally { await v.close(); }
  });
});
