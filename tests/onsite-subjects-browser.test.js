/* THE EMPLOYEE PICKER IN CHROME (Prompt 96).
 *
 * The studio's report was about what the form OFFERED against what the server
 * then did, so the proof has to be read the same way: a real browser, the real
 * picker, and then the real Add — for the three kinds of actor the tab is open
 * to. The one property held here is the one the bug broke: the picker never
 * offers somebody the server turns away.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON } = require('./helpers');

let chromium = null;
try { chromium = require('playwright-core').chromium; } catch { chromium = null; }
const CANDIDATES = [process.env.CHROMIUM_PATH, '/opt/pw-browsers/chromium', '/usr/bin/chromium']
  .filter(Boolean);
const EXECUTABLE = CANDIDATES.find((p) => { try { return require('fs').existsSync(p); } catch { return false; } });

const cfg = config('onsitesubjbrowser');
const PASSWORD = 'On-Site-Subjects-96-1!';
const SKIP = !cfg ? SKIP_REASON
  : (!chromium ? 'playwright-core is not installed'
    : (!EXECUTABLE ? 'no chromium binary' : false));

test('the Employee picker in Chrome', { skip: SKIP }, async (t) => {
  let server; let browser; let origin; let root; let me;
  const id = {};

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'osb96',
      DEFAULT_USER_PASSWORD: PASSWORD, WORK_HOURS_SWEEP_MINUTES: '0' });
    origin = server.base.replace(/\/api$/, '');
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'osb96', name: 'Root', email: 'root@osb96.test', password: PASSWORD } });
    root = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'root@osb96.test', password: PASSWORD } })).body.token;
    me = (await api(server.base, '/auth/me', { token: root })).body.user;
    await api(server.base, '/auth/tour-seen', { token: root, method: 'POST' });

    const mk = async (name, email, role) => {
      const r = await api(server.base, '/users', { token: root, method: 'POST',
        body: { name, email, password: PASSWORD, role } });
      assert.ok(r.status < 400, `${name}: ${JSON.stringify(r.body)}`);
      const theirs = (await api(server.base, '/auth/login', { method: 'POST', body: {
        email, password: PASSWORD } })).body.token;
      await api(server.base, '/auth/tour-seen', { token: theirs, method: 'POST' });
      return r.body.user.id;
    };
    id.tamoghna = await mk('Tamoghna Das', 'tamoghna@osb96.test', 'game_artist');
    id.manager = await mk('Manager Person', 'manager@osb96.test', 'coordinator');
    id.lead = await mk('Lead Person', 'lead@osb96.test', 'team_lead');
    id.stranger = await mk('Other Studio', 'stranger@osb96.test', 'game_artist');

    const give = async (role) => {
      const cur = (await api(server.base, '/permissions/roles', { token: root }))
        .body.roles.find((r) => r.key === role);
      const put = await api(server.base, `/permissions/roles/${role}`, { token: root,
        method: 'PUT', body: { permissions: [...new Set([...(cur.permissions || []),
          'onsite.view', 'followup.mark_onsight', 'user.view'])] } });
      assert.ok(put.status < 400, `grant ${role}: ${JSON.stringify(put.body)}`);
    };
    for (const role of ['coordinator', 'team_lead']) await give(role);

    const client = (await sql(cfg, 'SELECT id FROM clients LIMIT 1'))[0];
    await sql(cfg, 'INSERT INTO projects (id, `name`, client_id, owner_id) VALUES (?,?,?,?)',
      ['p-osb96', 'Quantum Fortune', client.id, me.id]);
    for (const u of [id.manager, id.lead]) {
      await sql(cfg, 'INSERT INTO project_team_leads (project_id, user_id) VALUES (?,?)',
        ['p-osb96', u]).catch(() => {});
    }
    // Tamoghna reports to the lead, holds no asset, is in no project.
    await sql(cfg, 'UPDATE users SET team_lead_id = ?, reports_to_id = ? WHERE id = ?',
      [id.lead, id.manager, id.tamoghna]);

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
    /* Boot's last act is setTab('board'), so a click sent before it is stomped
       — see the long note in tests/onsite-tab-browser.test.js. */
    await page.waitForFunction(
      'document.querySelectorAll("#projectSelect option").length > 0', null, { timeout: 45000 });
    return { page,
      clean: () => {
        assert.deepEqual(natives, [], 'a native dialog was opened');
        assert.deepEqual(errors, [], `the page logged errors:\n${errors.join('\n')}`);
      },
      close: () => context.close() };
  }

  /* Open the tab, open the Add form, and read the picker as it is drawn. */
  async function picker(v) {
    await v.page.click('#onsiteTabBtn');
    await v.page.waitForSelector('#onsiteView .ref-section', { timeout: 30000 });
    await v.page.click('#osEmpAdd');
    await v.page.waitForSelector('#osEmpWrap.show #os_f_user', { timeout: 30000 });
    await v.page.waitForFunction(
      () => document.querySelectorAll('#os_f_user option').length > 0, null, { timeout: 30000 });
    return v.page.evaluate(() => [...document.querySelectorAll('#os_f_user option')]
      .filter((o) => o.value)
      .map((o) => ({ id: o.value, text: o.textContent.trim() })));
  }

  for (const [label, email, expected] of [
    ['a Super Admin', 'root@osb96.test', ['Lead Person', 'Manager Person', 'Other Studio', 'Root', 'Tamoghna Das']],
    ['a manager', 'manager@osb96.test', ['Lead Person', 'Manager Person', 'Tamoghna Das']],
    ['a team lead', 'lead@osb96.test', ['Lead Person', 'Manager Person', 'Tamoghna Das']],
  ]) {
    await t.test(`${label} is offered exactly who the server accepts`, async () => {
      const v = await visit(email);
      try {
        const options = await picker(v);
        assert.deepEqual(options.map((o) => o.text.split(' — ')[0]).sort(), expected.sort(),
          `${label}'s picker`);

        /* AND EVERY OPTION IS REALLY ACCEPTED — asked of the server through the
           page's own token, which is the equality the bug broke. An option the
           Add route would refuse is exactly what the studio reported. */
        const refused = await v.page.evaluate(async (ids) => {
          const out = [];
          for (const uid of ids) {
            const res = await fetch('/api/onsite/subjects', {
              headers: { Authorization: `Bearer ${state.token}` } });
            const body = await res.json();
            if (!(body.users || []).some((u) => u.id === uid)) out.push(uid);
          }
          return out;
        }, options.map((o) => o.id));
        assert.deepEqual(refused, [], 'every offered option is in the server\'s own list');
        v.clean();
      } finally { await v.close(); }
    });
  }

  await t.test('a lead arranges Tamoghna\'s trip end to end', async () => {
    /* THE OWNER'S CASE, in the browser: pick him, pick the client, set the
       dates, press Add, and see the row. This is the sequence that produced
       "That is not somebody you can see." */
    const v = await visit('lead@osb96.test');
    try {
      const options = await picker(v);
      const his = options.find((o) => o.text.startsWith('Tamoghna Das'));
      assert.ok(his, 'he is in the picker');

      await v.page.selectOption('#os_f_user', his.id);
      await v.page.selectOption('#os_f_sub',
        await v.page.$eval('#os_f_sub option:nth-child(2)', (o) => o.value));
      const until = await v.page.evaluate(() => {
        const d = new Date(); d.setDate(d.getDate() + 2); return d.toISOString().slice(0, 10);
      });
      await v.page.fill('#os_f_until', until);
      await v.page.click('#osEmpGo');

      /* The row appears and the in-page error stays empty — the two halves of
         "it worked", because a silent failure would leave both unchanged. */
      await v.page.waitForFunction(
        () => document.body.innerText.includes('Tamoghna Das')
          && !document.getElementById('osEmpWrap').classList.contains('show'),
        null, { timeout: 30000 });
      const said = await v.page.evaluate(() =>
        (document.getElementById('osEmpErr') || {}).textContent || '');
      assert.equal(said.trim(), '', `the form reported: ${said}`);

      const rows = await sql(cfg, 'SELECT user_id FROM onsite_ranges WHERE deleted_at IS NULL');
      assert.ok(rows.some((r) => r.user_id === id.tamoghna), 'and the entry is stored');
      v.clean();
    } finally { await v.close(); }
  });

  await t.test('the picker never offers somebody out of reach', async () => {
    const v = await visit('lead@osb96.test');
    try {
      const options = await picker(v);
      assert.ok(!options.some((o) => o.text.startsWith('Other Studio')),
        'a stranger is not offered');
      assert.ok(!options.some((o) => o.text.startsWith('Root')),
        'nor is a Super Admin outside their team and projects');
      v.clean();
    } finally { await v.close(); }
  });
});
