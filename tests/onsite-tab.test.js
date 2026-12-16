/* THE ON SITE EMPLOYEES TAB, AND WHERE IT SITS (Prompt 89).
 *
 * The owner's complaint was that the tab was not beside Outsource. It was not
 * anywhere: Prompt 84 built the server, the keys, the table and the switch and
 * never built the tab, so /api/onsite had been answering with nothing able to
 * call it. These cases pin both halves of the fix — that the tab EXISTS, and
 * that it sits immediately after Outsource for every role that can see it.
 *
 * THE ORDER IS READ FROM THE MARKUP, not from a list written here. #mainTabs is
 * one strip of buttons in document order and each is shown or hidden on its
 * own, so the document IS the ordering — a test carrying its own copy of the
 * order would pass while the strip said something else.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { config, resetSchema, startServer, stopServer, api, openStudio, sql,
  systemClientId } = require('./helpers');

const cfg = config('onsitetab');
const PASSWORD = 'On-Site-Tab-Test-1!';
const PAGE = fs.readFileSync(path.join(__dirname, '..', 'public/index.html'), 'utf8');

/* THE BUTTONS, IN DOCUMENT ORDER, with the id each one's gate is keyed on. */
function navButtons() {
  const strip = PAGE.slice(PAGE.indexOf('id="mainTabs"'));
  const end = strip.indexOf('</div>');
  return [...strip.slice(0, end).matchAll(/<button[^>]*data-tab="([^"]+)"[^>]*id="([^"]+)"[^>]*>([^<]*)</g)]
    .map((m) => ({ tab: m[1], id: m[2], label: m[3].trim() }));
}

test('the tab exists, and it is beside Outsource', async (t) => {
  await t.test('the markup puts it immediately after Outsource, once', () => {
    const buttons = navButtons();
    const ids = buttons.map((b) => b.id);
    assert.ok(ids.includes('onsiteTabBtn'), `the button exists: ${ids.join(' ')}`);
    assert.strictEqual(ids.filter((x) => x === 'onsiteTabBtn').length, 1, 'exactly once');

    const i = ids.indexOf('outsourceTabBtn');
    assert.ok(i >= 0, 'Outsource is in the strip');
    assert.strictEqual(ids[i + 1], 'onsiteTabBtn',
      `On Site Employees comes straight after Outsource: ${ids.join(' ')}`);

    const onsite = buttons.find((b) => b.id === 'onsiteTabBtn');
    assert.strictEqual(onsite.label, 'On Site Employees', 'and the label is the brief\'s');
    assert.strictEqual(onsite.tab, 'onsite');
  });

  await t.test('and no other tab moved', () => {
    /* THE ORDER AROUND IT, pinned as it was before this change. The brief says
       to reorder nothing else, and the way that goes wrong is an insertion that
       pushes a neighbour past something — so the whole strip is the assertion,
       not only the two entries next to the new one. */
    assert.deepStrictEqual(navButtons().map((b) => b.tab), [
      'admin', 'pending', 'projects', 'team', 'timesheet', 'history',
      'reports', 'pnl', 'outsource', 'onsite', 'server', 'users', 'settings',
    ]);
  });

  await t.test('its gate is the key and the switch, and nothing else', () => {
    /* READ FROM UI_GATES ITSELF. The failure this guards against is a gate
       written against Outsource's key, or against a role tier — both of which
       would look right on a Super Admin's screen and wrong on everybody
       else's. */
    const gate = PAGE.match(/onsiteTabBtn:\s*\(\)\s*=>\s*([^\n]+)/);
    assert.ok(gate, 'the gate is in UI_GATES');
    const rule = gate[1];
    assert.match(rule, /can\('onsite\.view'\)/, 'the key');
    assert.match(rule, /state\.onsiteTabEnabled !== false/, 'and the studio switch');
    assert.ok(!/outsource/.test(rule), 'and NOT Outsource\'s key');
    assert.ok(!/tier|role\s*===|isSuperAdmin/.test(rule), 'and no role tier');

    /* AND IT IS IN THE LIST THE POLL RE-APPLIES, which is what makes a key or a
       switch changed elsewhere take the tab away without a reload. */
    assert.match(PAGE, /const TAB_GATE_IDS = Object\.keys\(UI_GATES\)\.filter\(id=>id\.endsWith\('TabBtn'\)\)/,
      'TAB_GATE_IDS derives from UI_GATES, so a new gate is in it by construction');
  });

  await t.test('the view and the renderer are wired', () => {
    assert.match(PAGE, /<div id="onsiteView"/, 'the container exists');
    assert.match(PAGE, /getElementById\('onsiteView'\)\.style\.display = tab==='onsite'/,
      'setTab shows and hides it like every other view');
    assert.match(PAGE, /state\.view==='onsite'\) await renderOnsite\(\)/,
      'and render dispatches to it');
  });
});

test('who sees it, and what the server does about it', async (t) => {
  let server;
  const token = {};
  const who = {};
  const id = {};
  const call = (p, o = {}) => api(server.base, p, o);
  const as = (k, p, o = {}) => call(p, { ...o, token: token[k] });

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'ot-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0' });
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'ot-token', name: 'Root', email: 'root@ot.test', password: PASSWORD } });
    token.root = (await call('/auth/login', { method: 'POST', body: {
      email: 'root@ot.test', password: PASSWORD } })).body.token;
    await openStudio(server.base, token.root);
    id.client = await systemClientId(server.base, token.root);

    for (const [name, role] of [['lee', 'team_lead'], ['ana', 'game_artist']]) {
      const made = await as('root', '/users', { method: 'POST', body: {
        name, email: `${name}@ot.test`, role, password: PASSWORD } });
      assert.strictEqual(made.status, 201, JSON.stringify(made.body));
      who[name] = made.body.user.id;
      token[name] = (await call('/auth/login', { method: 'POST', body: {
        email: `${name}@ot.test`, password: PASSWORD } })).body.token;
    }
  });

  t.after(async () => { if (server) await stopServer(server); });

  const holds = (key, roleKey) => {
    const roles = require('../src/roles');
    const catalog = require('../src/permission-catalog');
    const def = roles.roleDef(roleKey);
    return Boolean(def && catalog.BY_KEY.get(key).impliedBy(def));
  };

  await t.test('the two keys are independent, which is the whole point', () => {
    /* THE FOUR COMBINATIONS THE BRIEF ASKS ABOUT, answered from the catalogue:
       the tab must never be tied to Outsource's key, in either direction. */
    const roles = require('../src/roles');
    const rows = roles.roleKeys().map((k) => ({
      role: k, onsite: holds('onsite.view', k), outsource: holds('outsource.view', k),
    }));
    assert.ok(rows.some((r) => r.onsite && r.outsource), 'some role holds both');
    assert.ok(rows.some((r) => !r.onsite && r.outsource),
      'and some role holds Outsource WITHOUT On Site — so the tab cannot ride on it');
    assert.ok(rows.some((r) => !r.onsite && !r.outsource), 'and some role holds neither');
    assert.ok(holds('onsite.view', 'super_admin') && holds('outsource.view', 'super_admin'),
      'a Super Admin sees both');
  });

  await t.test('a role without the key is refused by the server', async () => {
    assert.ok(!holds('onsite.view', 'game_artist'), 'an artist holds no key');
    for (const [method, p] of [['GET', '/onsite'], ['POST', '/onsite'],
      ['GET', '/onsite/none/days'], ['PATCH', '/onsite/none'], ['DELETE', '/onsite/none']]) {
      /* NO BODY ON A GET — fetch refuses to send one, which failed this case
         before it could refuse anything. */
      const r = await as('ana', p, method === 'GET' ? {} : { method, body: {} });
      assert.strictEqual(r.status, 403, `${method} ${p}: ${JSON.stringify(r.body)}`);
    }
    assert.strictEqual((await as('root', '/onsite')).status, 200, 'and a holder is not');
  });

  await t.test('the switch reaches the page, and off refuses the routes', async () => {
    const on = await as('root', '/auth/me');
    assert.strictEqual(on.body.onsiteTabEnabled, true,
      'the payload carries it, so the tab strip can be gated on it');

    const off = await as('root', '/admin/settings/onsite', { method: 'PUT',
      body: { tabEnabled: false } });
    assert.strictEqual(off.status, 200, JSON.stringify(off.body));
    try {
      assert.strictEqual((await as('root', '/auth/me')).body.onsiteTabEnabled, false,
        'and the page is told within the poll');
      /* 404 WITH THE SWITCH OFF — checked before authenticate(), so it does not
         matter who is asking. */
      assert.strictEqual((await as('root', '/onsite')).status, 404);
      assert.strictEqual((await as('root', '/onsite', { method: 'POST', body: {} })).status, 404);

      /* AND THE ADMIN DASHBOARD'S OWN MARKING CARRIES ON, which Prompt 84
         requires: the switch is about the tab, not about the feature. */
      const dash = await as('root', '/admin-dashboard/follow-up');
      assert.strictEqual(dash.status, 200, 'the follow-up screen still answers');
    } finally {
      await as('root', '/admin/settings/onsite', { method: 'PUT', body: { tabEnabled: true } });
    }
  });

  await t.test('an entry made here shows the data the row needs', async () => {
    const sub = (await as('root', '/onsite')).body.clients[0];
    assert.ok(sub, 'the On Site Client list comes with the data');

    const made = await as('root', '/onsite', { method: 'POST', body: {
      userId: who.lee, onsightSub: sub.key, until: null, note: 'shoot week' } });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));

    const list = await as('root', '/onsite');
    const row = list.body.entries.find((e) => e.userId === who.lee);
    assert.ok(row, 'it is listed');
    assert.strictEqual(row.category, 'On Site');
    assert.strictEqual(row.clientLabel, sub.label, 'the client by its label');
    /* THE DESIGNATION AS A LABEL, not as a key — the row shows it to a person. */
    assert.strictEqual(row.userRoleLabel, require('../src/roles').roleDef('team_lead').label);
    assert.ok(row.workingDays >= 1, 'and a working-day count the page never computes');
    assert.ok(row.version >= 1, 'and the version the form carries back');

    /* WHAT A PERSON MAY DO ARRIVES WITH THE DATA, so the screen holds no second
       copy of who may press what. */
    assert.strictEqual(list.body.mayManage, true);
    assert.strictEqual(typeof list.body.mayEditPast, 'boolean');
    const leeList = await as('lee', '/onsite').catch(() => ({ status: 403 }));
    if (leeList.status === 200) {
      assert.strictEqual(typeof leeList.body.mayManage, 'boolean',
        'and every reader is told, not only a Super Admin');
    }
  });

  await t.test('the Timesheet and the dashboard read the same On Site Clients', async () => {
    /* ONE SOURCE, WHICH IS THE BRIEF'S POINT: the tab's dropdown is the
       Timesheet's on_site sub-options, not the studio's client list. Compared
       against the Timesheet's own options rather than against a list here. */
    const fromTab = (await as('root', '/onsite')).body.clients.map((c) => c.key).sort();
    /* THE TIMESHEET'S OWN WEEK PAYLOAD, which is where nonProjectTypes lives —
       there is no /timesheets/options route, which is the shape I assumed and
       which answered with nothing until this case said what it had looked in. */
    const week = await as('root', '/timesheets/week');
    assert.strictEqual(week.status, 200, JSON.stringify(week.body).slice(0, 200));
    const cats = week.body.nonProjectTypes || [];
    const onSite = cats.find((c) => /on.?site/i.test(c.key || c.label || ''));
    assert.ok(onSite, `the Timesheet has an On Site category: ${JSON.stringify(cats).slice(0, 220)}`);
    const fromSheet = (onSite.subOptions || []).map((o) => o.key).sort();
    assert.deepStrictEqual(fromTab, fromSheet,
      'the tab offers exactly the Timesheet\'s own On Site Clients');
  });
});
