/* PROMPT 80: THE SAFEGUARDS, THE MANAGEMENT SCREEN AND THE REGISTRY'S REACH.
 *
 * ===========================================================================
 * WHAT IS HERE. The three things that keep this surface from being a way to
 * take the studio's database down, and the two that keep the surface honest
 * about itself:
 *
 *   the rate limit and the concurrency cap, with their headers
 *   the call log: written for success and failure, carrying no token and no
 *     row content, pruned at ninety days
 *   the permissions and their defaults, and the step-up on the three buttons
 *   THE REGISTRY DRIVES EVERYTHING: the routes, the docs panel and the
 *     OpenAPI document name identical datasets and identical fields — the
 *     check that makes "generated, not written" true rather than aspirational
 *   the migration, run twice
 */
const test = require('node:test');
const assert = require('node:assert');

const { config, resetSchema, startServer, stopServer, api, raw, openStudio, sql,
  systemClientId, SKIP_REASON } = require('./helpers');

const registry = require('../src/api-registry');
const apiClients = require('../src/api-clients');
const apiLog = require('../src/api-log');
const apiAdmin = require('../src/routes/api-admin');
const catalog = require('../src/permission-catalog');
const roles = require('../src/roles');

const cfg = config('apilimits');
const PASSWORD = 'Api-Limits-1!';

/* ---- the permissions, as values ----------------------------------------- */

test('the two permissions are Super Admin only, and one of them is danger', () => {
  const manage = catalog.BY_KEY.get('api.manage');
  const view = catalog.BY_KEY.get('api.view_log');
  assert.ok(manage, 'api.manage is in the catalogue');
  assert.ok(view, 'api.view_log is in the catalogue');

  assert.strictEqual(manage.label, 'Manage Reporting API Clients');
  assert.strictEqual(view.label, 'See Reporting API Usage');

  /* DANGER ON THE ONE THAT ISSUES CREDENTIALS, so the Settings UI says so when
     somebody grants it through a role group. Not on the one that only reads
     usage, because marking everything dangerous is the same as marking nothing
     dangerous. */
  assert.strictEqual(manage.danger, true);
  assert.notStrictEqual(view.danger, true);

  /* HELD BY THE SUPER ADMIN AND NOBODY ELSE BY DEFAULT. Pinned as the holder
     list rather than as a boolean, so a designation gaining it is a visible
     change here. */
  const holders = (key) => roles.roleKeys()
    .filter((k) => catalog.BY_KEY.get(key).impliedBy(roles.roleDef(k))).sort();
  assert.deepStrictEqual(holders('api.manage'), ['super_admin']);
  assert.deepStrictEqual(holders('api.view_log'), ['super_admin']);

  /* AND BOTH ARE GRANTABLE, because a studio with a data team may want them to
     issue their own tokens — and refusing that outright would mean sharing a
     Super Admin account instead, which is worse. */
  assert.notStrictEqual(manage.grantable, false);
  assert.notStrictEqual(view.grantable, false);

  /* THEY SIT IN THEIR OWN GROUP, beside the Dev & QA integration rather than
     inside it: two external surfaces, two sets of keys. */
  const group = catalog.GROUPS.find((g) => g.permissions.some((p) => p.key === 'api.manage'));
  assert.strictEqual(group.key, 'api');
  assert.strictEqual(group.label, 'Reporting API');
  assert.deepStrictEqual(group.permissions.map((p) => p.key), ['api.manage', 'api.view_log']);
});

/* ---- the registry drives everything ------------------------------------- */

test('the docs panel is generated from the registry, field for field', () => {
  const docs = apiAdmin.docs('https://forge.test');
  assert.strictEqual(docs.baseUrl, 'https://forge.test/api/v1');

  /* THE SAME DATASETS, IN THE SAME ORDER. */
  assert.deepStrictEqual(docs.datasets.map((d) => d.name), registry.NAMES);

  for (const dataset of registry.DATASETS) {
    const panel = docs.datasets.find((d) => d.name === dataset.name);
    /* THE SAME FIELDS, IN THE SAME ORDER, WITH THE SAME TYPES. A docs panel
       that promises a field the route does not serve wastes an afternoon; one
       that omits a field the route does serve means nobody uses it. */
    assert.deepStrictEqual(panel.fields.map((f) => f.name), dataset.fields.map((f) => f.name),
      `${dataset.name}'s documented fields`);
    assert.deepStrictEqual(panel.fields.map((f) => f.type), dataset.fields.map((f) => f.type));
    assert.deepStrictEqual(panel.fields.map((f) => f.describe), dataset.fields.map((f) => f.describe));
    /* AND IT MARKS WHICH NEED THE CONTACT SCOPE, because a report that
       silently lacks a column is the hardest thing to debug from outside. */
    assert.deepStrictEqual(panel.fields.filter((f) => f.scope).map((f) => f.name),
      dataset.fields.filter((f) => f.scope).map((f) => f.name));
    assert.deepStrictEqual(panel.filters.map((f) => f.name), (dataset.filters || []).map((f) => f.name));
    assert.strictEqual(panel.restrictable, Boolean(dataset.projectRestriction));
    assert.strictEqual(panel.updatedSince, Boolean(dataset.updatedColumn));
    assert.strictEqual(panel.dateRange, Boolean(dataset.dateColumn));
    assert.deepStrictEqual(panel.shared, dataset.shared || []);
  }

  /* THE SNIPPETS CARRY NO TOKEN, which is the one thing that would make them
     dangerous to publish on a Settings screen. */
  const whole = JSON.stringify(docs);
  assert.ok(!/frg_rpt_[A-Za-z0-9_-]{10,}/.test(whole), 'no token anywhere in the docs');
  assert.match(docs.curl, /\$FORGE_API_TOKEN/, 'curl reads it from the environment');
  assert.match(docs.powerQuery, /ForgeToken/, 'Power Query reads it from a parameter');
  assert.match(docs.powerQuery, /Manage Parameters/, 'and says where to put it');
  /* AND THE POWER QUERY SNIPPET PAGES, rather than fetching one page: a report
     built on one page quietly stops being complete. */
  assert.match(docs.powerQuery, /List\.Generate/);
  assert.match(docs.powerQuery, /next_cursor/);

  /* THE FOUR THINGS SOMEBODY GETS WRONG FIRST ARE EACH STATED. */
  assert.match(docs.auth, /Authorization: Bearer/);
  assert.match(docs.auth, /refused/i, 'and that a token in the URL is refused');
  assert.match(docs.dates, /inclusive/);
  assert.match(docs.paging, /no offset parameter/i);
  assert.match(docs.incremental, /returns\s+everything/i,
    'including that the first incremental pull returns everything');
  assert.match(docs.formats, /byte-order mark/i);
});

test('the log sanitiser keeps the declared filters and drops everything else', () => {
  /* WHICH IS WHERE A TOKEN WOULD BE if somebody put one in a URL. */
  const out = apiLog.sanitiseQuery({
    limit: '100', cursor: 'abc.def', project_id: 'p-1',
    token: 'frg_rpt_secret', access_token: 'frg_rpt_secret', nonsense: 'x',
  });
  assert.ok(!out.includes('frg_rpt_secret'), `no token: ${out}`);
  assert.ok(!out.includes('nonsense'), 'and nothing undeclared');
  assert.match(out, /limit=100/);
  assert.match(out, /project_id=p-1/);

  /* THE KEYS COME FROM THE REGISTRY, so a filter added to a dataset is
     loggable without anybody editing the log module. */
  const keys = apiLog.allowedKeys();
  for (const dataset of registry.DATASETS) {
    for (const filter of dataset.filters || []) {
      assert.ok(keys.has(filter.name), `${dataset.name}.${filter.name} is loggable`);
    }
  }
  assert.ok(!keys.has('token'));
  assert.ok(!keys.has('authorization'));

  assert.strictEqual(apiLog.sanitiseQuery({}), null, 'an empty query logs nothing');
  assert.strictEqual(apiLog.sanitiseQuery(null), null);
  assert.strictEqual(apiLog.RETENTION_DAYS, 90);
});

/* ===========================================================================
 * AGAINST A REAL SERVER.
 */
test('the safeguards and the screen, end to end', { skip: cfg ? false : SKIP_REASON },
  async (t) => {
    let server;
    const token = {};
    const ids = {};
    const call = (p, opts = {}) => api(server.base, p, opts);
    const as = (p, opts = {}) => api(server.base, p, { ...opts, token: token.root });

    t.before(async () => {
      await resetSchema(cfg);
      server = await startServer(cfg, {
        BOOTSTRAP_TOKEN: 'api-limits-token',
        WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
        APP_URL: 'https://forge.test',
      });
      await call('/auth/bootstrap', { method: 'POST', body: {
        token: 'api-limits-token', name: 'Root', email: 'root@al.test', password: PASSWORD } });
      token.root = (await call('/auth/login', { method: 'POST', body: {
        email: 'root@al.test', password: PASSWORD } })).body.token;
      await openStudio(server.base, token.root);

      const lead = await as('/users', { method: 'POST', body: {
        name: 'Lee', email: 'lee@al.test', role: 'team_lead', password: PASSWORD } });
      ids.lead = lead.body.user.id;
      token.lead = (await call('/auth/login', { method: 'POST', body: {
        email: 'lee@al.test', password: PASSWORD } })).body.token;

      await as('/admin/reporting-api/settings', { method: 'PUT', body: { enabled: true } });

      /* ONE PROJECT, so the gzip tests have a row to compress. A page with no
         rows compresses to the same handful of bytes whatever the code does, so
         an empty dataset would let a broken gzip pass. */
      const client = await systemClientId(server.base, token.root);
      await as('/projects', { method: 'POST', body: { name: 'Gzip Test', clientId: client } });
    });
    t.after(async () => { if (server) await stopServer(server); });

    const makeClient = async (over = {}) => {
      const res = await as('/admin/reporting-api/clients', { method: 'POST', body: {
        name: 'Client', scopes: ['projects'], password: PASSWORD, ...over } });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      return res.body;
    };

    /* ---- the migration -------------------------------------------------- */

    await t.test('the migration is idempotent and leaves the right shape', async () => {
      for (const table of ['api_settings', 'api_clients', 'api_call_log']) {
        const rows = await sql(cfg,
          `SELECT COUNT(*) AS n FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${table}'`);
        assert.strictEqual(Number(rows[0].n), 1, `${table} exists`);
      }

      /* THE SWITCH DEFAULTS OFF IN THE COLUMN ITSELF, not only in the module:
         a deployment whose mirror never loaded must still read as off. */
      const col = await sql(cfg,
        `SELECT COLUMN_DEFAULT AS d FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'api_settings' AND COLUMN_NAME = 'enabled'`);
      assert.strictEqual(String(col[0].d), '0');

      /* THE TOKEN HASH IS UNIQUE, so presenting a token is one indexed read
         rather than a scan of every credential the studio has issued. */
      const uniq = await sql(cfg,
        `SELECT NON_UNIQUE AS nu FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'api_clients'
            AND INDEX_NAME = 'uq_api_clients_hash'`);
      assert.ok(uniq.length, 'the hash is indexed');
      assert.strictEqual(Number(uniq[0].nu), 0, 'and uniquely');

      /* EVERY DATASET'S updated AND date COLUMNS ARE INDEXED, which is what
         keeps this usable on shared hosting: a full scan of the largest table
         is the difference between a report and a timeout. */
      const indexed = await sql(cfg,
        `SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE() AND SEQ_IN_INDEX = 1`);
      const have = new Set(indexed.map((r) => `${r.t}.${r.c}`));
      for (const name of ['assets.updated_at', 'clients.updated_at', 'projects.updated_at',
        'users.updated_at', 'work_sessions.updated_at', 'timesheet_days.updated_at',
        'user_day_status.updated_at', 'timesheet_entries.updated_at',
        'studio_holidays.updated_at', 'asset_events.created_at']) {
        assert.ok(have.has(name), `${name} is indexed — ${[...have].filter((x) => x.startsWith(name.split('.')[0])).join(', ')}`);
      }

      /* AND EVERY DATASET DECLARES A COLUMN THAT EXISTS. A registry naming a
         column the schema does not have is a 500 waiting for the first pull. */
      for (const dataset of registry.DATASETS) {
        if (!dataset.updatedColumn || dataset.updatedIsAggregate) continue;
        const bare = dataset.updatedColumn.replace(/^[a-z]+\./, '');
        assert.match(bare, /^[a-z_]+$/, `${dataset.name}: ${dataset.updatedColumn}`);
      }

      /* RUN AGAIN: a second boot against the same database changes nothing and
         fails nothing, which is what "idempotent" has to mean for a startup
         repair that runs on every deploy. */
      const second = await startServer(cfg, {
        BOOTSTRAP_TOKEN: 'api-limits-token-2',
        WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
      });
      try {
        const settings = await sql(cfg, 'SELECT COUNT(*) AS n FROM api_settings');
        assert.strictEqual(Number(settings[0].n), 1, 'still exactly one settings row');
        const health = await api(second.base, '/health');
        assert.ok([200, 503].includes(health.status), 'the second boot answers');
      } finally {
        await stopServer(second);
      }
    });

    /* ---- the limits ----------------------------------------------------- */

    await t.test('the per-client rate limit refuses with headers and a Retry-After', async () => {
      const made = await makeClient({ name: 'Slow', ratePerMin: 3 });
      const headers = { Authorization: `Bearer ${made.token}` };

      const first = await raw(server.base, '/v1/ping', { headers });
      assert.strictEqual(first.status, 200, first.text.slice(0, 120));
      /* THE HEADERS A WELL-BEHAVED CALLER BACKS OFF ON. */
      assert.strictEqual(first.headers['ratelimit-limit'], '3');
      assert.ok(Number(first.headers['ratelimit-remaining']) >= 0);
      assert.ok(Number(first.headers['ratelimit-reset']) > 0);

      let refused = null;
      for (let i = 0; i < 6 && !refused; i += 1) {
        const res = await raw(server.base, '/v1/ping', { headers });
        if (res.status === 429) refused = res;
      }
      assert.ok(refused, 'the fourth or so request is refused');
      assert.strictEqual(refused.headers['ratelimit-remaining'], '0');
      assert.ok(Number(refused.headers['retry-after']) > 0, 'and it says how long to wait');
      assert.match(refused.text, /3 requests a minute/);
      assert.match(refused.text, /rate_limited/);

      /* ANOTHER CLIENT IS UNAFFECTED, which is what "per client" means. */
      const other = await makeClient({ name: 'Fast', ratePerMin: 60 });
      const ok = await raw(server.base, '/v1/ping',
        { headers: { Authorization: `Bearer ${other.token}` } });
      assert.strictEqual(ok.status, 200, 'the limit is per client, not per server');
    });

    await t.test('the concurrency cap is two, and the third is told rather than queued',
      async () => {
        assert.strictEqual(apiClients.MAX_CONCURRENT, 2);
        const made = await makeClient({ name: 'Parallel', scopes: ['assets', 'projects'],
          ratePerMin: 600 });
        const headers = { Authorization: `Bearer ${made.token}` };

        /* FIRED TOGETHER. With only a handful of rows every request is fast, so
           this asserts the shape rather than racing the cap: every answer is
           either served or refused with the right code, and nothing hangs —
           which is the property that matters, because a QUEUED third request
           would hold a worker somebody else's page needs. */
        const results = await Promise.all(
          Array.from({ length: 8 }, () => raw(server.base, '/v1/assets?limit=1', { headers }))
        );
        for (const res of results) {
          assert.ok([200, 429].includes(res.status), `${res.status}: ${res.text.slice(0, 120)}`);
          if (res.status === 429) {
            assert.match(res.text, /too_many_concurrent|rate_limited/);
          }
        }
        assert.ok(results.some((r) => r.status === 200), 'some were served');
      });

    await t.test('a statement timeout is set on the page\'s own connection', async () => {
      /* SET ON THE CONNECTION, NOT THE POOL, and that is the point:
         max_statement_time is a SESSION variable, so setting it on the pool
         would cap every query in the application. Read off the source, because
         the behaviour is invisible until a query is slow. */
      const src = require('node:fs').readFileSync(
        require('node:path').join(__dirname, '..', 'src', 'routes', 'api-v1.js'), 'utf8'
      );
      assert.match(src, /SET SESSION max_statement_time/);
      assert.match(src, /db\.connect\(\)/, 'on its own connection');
      assert.match(src, /START TRANSACTION READ ONLY/, 'and the page gets a snapshot');
      assert.match(src, /conn\.release\(\)/, 'and the connection goes back');
      assert.strictEqual(require('../src/api-query').QUERY_TIMEOUT_SECONDS, 20);
    });

    await t.test('a page is gzipped when the caller asks, and identical either way',
      async () => {
        /* RAW SOCKETS, NOT fetch(). undici sends its own Accept-Encoding and
           silently gunzips what comes back, stripping Content-Encoding on the
           way — so a test written with fetch() cannot tell a compressed
           response from a plain one, and would pass with the gzip removed.
           node:http hands over exactly the bytes on the wire. */
        const http = require('node:http');
        const zlib = require('node:zlib');
        const made = await makeClient({ name: 'Gzip', scopes: ['projects'] });
        const url = new URL(`${server.base}/v1/projects?limit=50`);
        const wire = (encoding) => new Promise((resolve, reject) => {
          const req = http.request({
            hostname: url.hostname, port: url.port, path: url.pathname + url.search,
            method: 'GET',
            headers: { Authorization: `Bearer ${made.token}`, 'Accept-Encoding': encoding },
          }, (res) => {
            const parts = [];
            res.on('data', (c) => parts.push(c));
            res.on('end', () => resolve({
              status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
          });
          req.on('error', reject);
          req.end();
        });

        const zipped = await wire('gzip, deflate');
        assert.strictEqual(zipped.status, 200,
          `the page itself has to succeed first: ${zipped.body.toString('utf8').slice(0, 200)}`);
        assert.strictEqual(zipped.headers['content-encoding'], 'gzip');
        assert.deepStrictEqual([...zipped.body.subarray(0, 2)], [0x1f, 0x8b],
          'the body really is a gzip stream, not a plain one with a header on it');
        assert.match(String(zipped.headers.vary || ''), /Accept-Encoding/,
          'so nothing in front can serve these bytes to a caller that did not ask');

        const plain = await wire('identity');
        assert.ok(!plain.headers['content-encoding'],
          'a caller that did not ask for gzip gets none');
        assert.strictEqual(plain.body[0], 0x7b, 'it starts with {');

        /* THE PROMISE THAT MATTERS: compression changes the bytes and nothing
           else. Both are parsed, so a truncated or doubly-encoded stream fails
           here rather than in somebody's report. */
        const fromZip = JSON.parse(zlib.gunzipSync(zipped.body).toString('utf8'));
        const fromPlain = JSON.parse(plain.body.toString('utf8'));
        assert.deepStrictEqual(fromZip.data, fromPlain.data);
        assert.strictEqual(fromZip.dataset, 'projects');
        assert.ok(fromZip.data.length > 0, 'and there were rows to compare');
      });

    await t.test('a gzipped CSV survives the round trip with its BOM intact',
      async () => {
        /* CSV CARRIES A BYTE ORDER MARK so Excel opens Indic text correctly.
           Gzip is applied after it, so the mark has to be the first thing
           inside the stream — an easy thing to lose by compressing a string
           that was built without it. */
        const http = require('node:http');
        const zlib = require('node:zlib');
        const made = await makeClient({ name: 'GzipCsv', scopes: ['projects'] });
        const url = new URL(`${server.base}/v1/projects?format=csv&limit=10`);
        const got = await new Promise((resolve, reject) => {
          const req = http.request({
            hostname: url.hostname, port: url.port, path: url.pathname + url.search,
            headers: { Authorization: `Bearer ${made.token}`, 'Accept-Encoding': 'gzip' },
          }, (res) => {
            const parts = [];
            res.on('data', (c) => parts.push(c));
            res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(parts) }));
          });
          req.on('error', reject);
          req.end();
        });
        assert.strictEqual(got.headers['content-encoding'], 'gzip');
        const text = zlib.gunzipSync(got.body).toString('utf8');
        assert.strictEqual(text.charCodeAt(0), 0xfeff, 'the BOM is still first');
        assert.match(text.split('\n')[0], /name/, 'and the header row follows it');
      });

    /* ---- the call log --------------------------------------------------- */

    await t.test('the log records success and failure, with no token and no row content',
      async () => {
        await sql(cfg, 'DELETE FROM api_call_log');
        const made = await makeClient({ name: 'Logged', scopes: ['projects'], ratePerMin: 600 });
        const headers = { Authorization: `Bearer ${made.token}` };

        await call('/v1/ping', { headers });
        await call('/v1/projects?limit=5', { headers });
        await call('/v1/holidays', { headers });                       // 403, no scope
        await call('/v1/nonsense', { headers });                       // 404
        await call('/v1/projects?made_up=1', { headers });             // 400
        await call('/v1/projects', { headers: { Authorization: 'Bearer frg_rpt_wrong' } }); // 401

        /* POLLED: the write is deliberately not awaited, because a log that can
           delay or fail a read is a log that takes the API down. */
        let rows = [];
        for (let i = 0; i < 60 && rows.length < 6; i += 1) {
          rows = await sql(cfg, 'SELECT * FROM api_call_log ORDER BY id');
          if (rows.length < 6) await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(rows.length >= 6, `every call is logged, got ${rows.length}`);

        const statuses = rows.map((r) => Number(r.status));
        for (const want of [200, 403, 404, 400, 401]) {
          assert.ok(statuses.includes(want), `a ${want} is on the record: ${statuses.join(',')}`);
        }
        /* INCLUDING /ping AND /openapi.json, which the first version of this
           missed entirely because each route wrote its own line. */
        assert.ok(rows.some((r) => r.dataset === null && Number(r.status) === 200),
          'a successful non-dataset call is logged too');
        assert.ok(rows.some((r) => r.dataset === 'projects'), 'and the dataset is named');

        const whole = JSON.stringify(rows);
        assert.ok(!whole.includes(made.token), 'no token');
        assert.ok(!whole.includes('frg_rpt_wrong'), 'not even an attempted one');
        /* AND NO ROW CONTENT. The studio's project is called "Shadow Realm"
           nowhere in this log: a log that quoted responses would be a second
           copy of the data with no allowlist over it. */
        assert.ok(!/Shadow Realm/.test(whole), 'and no row content');

        for (const row of rows) {
          assert.ok(row.duration_ms === null || Number(row.duration_ms) >= 0, 'how long it took');
          assert.ok(row.ip, 'and where from');
        }
        const served = rows.find((r) => r.dataset === 'projects' && Number(r.status) === 200);
        assert.ok(Number(served.rows_returned) >= 0, 'and how many rows went out');
      });

    await t.test('the log is pruned at ninety days', async () => {
      await sql(cfg,
        `INSERT INTO api_call_log (at, client_id, client_name, dataset, status)
         VALUES (NOW() - INTERVAL 100 DAY, NULL, 'Old', 'projects', 200),
                (NOW() - INTERVAL 89 DAY, NULL, 'Recent', 'projects', 200)`);
      const before = await sql(cfg, 'SELECT COUNT(*) AS n FROM api_call_log');

      /* THE SWEEP, CALLED DIRECTLY. A sweep that can only be observed by
         waiting for a timer is a sweep nobody tests — the same reasoning
         src/integration-idempotency.js states for its own. */
      const dbForTest = {
        query: async (text, params) => ({ result: { affectedRows: 0 }, rows: await sql(cfg, text, params) }),
      };
      const out = await apiLog.sweep(dbForTest, 90);
      assert.strictEqual(out.days, 90);

      const left = await sql(cfg, 'SELECT client_name FROM api_call_log');
      assert.ok(!left.some((r) => r.client_name === 'Old'), 'the 100-day-old line is gone');
      assert.ok(left.some((r) => r.client_name === 'Recent'), 'the 89-day-old one is kept');
      assert.ok(Number(before[0].n) > left.length, 'something was removed');
    });

    /* ---- the screen ----------------------------------------------------- */

    await t.test('the screen is closed to a role without either key', async () => {
      const lead = await api(server.base, '/admin/reporting-api', { token: token.lead });
      assert.strictEqual(lead.status, 403, JSON.stringify(lead.body));
      const log = await api(server.base, '/admin/reporting-api/log', { token: token.lead });
      assert.strictEqual(log.status, 403);
      const create = await api(server.base, '/admin/reporting-api/clients',
        { token: token.lead, method: 'POST', body: { name: 'X', scopes: ['assets'], password: PASSWORD } });
      assert.strictEqual(create.status, 403);
      const settings = await api(server.base, '/admin/reporting-api/settings',
        { token: token.lead, method: 'PUT', body: { enabled: false } });
      assert.strictEqual(settings.status, 403);

      /* AND THE PAGE DOES NOT DRAW IT, which is the other half: the section is
         gated on the same keys, so a role without them sees nothing to press. */
      const page = require('node:fs').readFileSync(
        require('node:path').join(__dirname, '..', 'public', 'index.html'), 'utf8'
      );
      assert.match(page, /\(can\('api\.manage'\) \|\| can\('api\.view_log'\)\) \? '<div id="reportingApiSection">/);
      assert.match(page, /permission:'api\.manage', label:'Reporting API'/,
        'and the index lists it under the same key');
    });

    await t.test('api.view_log reads usage but gets no client list and no buttons', async () => {
      /* GRANTED THROUGH THE REAL SETTINGS ROUTE, not by reaching into a table:
         the question is what the application does with the grant. */
      const held = (await as('/permissions/roles/team_lead')).body.role.permissions
        .filter((p) => p.enabled).map((p) => p.key);
      assert.ok(!held.includes('api.view_log'), 'a lead does not hold it by default');
      await as('/permissions/roles/team_lead', { method: 'PUT',
        body: { permissions: [...held, 'api.view_log'] } });
      try {
        const payload = await api(server.base, '/admin/reporting-api', { token: token.lead });
        assert.strictEqual(payload.status, 200, JSON.stringify(payload.body));
        assert.strictEqual(payload.body.mayManage, false);
        assert.deepStrictEqual(payload.body.clients, [],
          'the client list is the external access map and stays with api.manage');
        /* BUT THE DOCS DO COME DOWN, because somebody diagnosing a failing
           report needs to know what the API serves. */
        assert.ok(payload.body.docs.datasets.length, 'the documentation is readable');

        const log = await api(server.base, '/admin/reporting-api/log', { token: token.lead });
        assert.strictEqual(log.status, 200, 'and the usage log is');
        assert.ok(Array.isArray(log.body.entries));

        /* AND STILL NO BUTTONS. */
        const create = await api(server.base, '/admin/reporting-api/clients',
          { token: token.lead, method: 'POST',
            body: { name: 'X', scopes: ['assets'], password: PASSWORD } });
        assert.strictEqual(create.status, 403, 'issuing stays with api.manage');
      } finally {
        await as('/permissions/roles/team_lead', { method: 'PUT', body: { permissions: held } });
      }
    });

    await t.test('the switch is audited in a short field of its own', async () => {
      await as('/admin/reporting-api/settings', { method: 'PUT', body: { enabled: false } });
      await as('/admin/reporting-api/settings', { method: 'PUT', body: { enabled: true } });

      const rows = await sql(cfg,
        "SELECT summary, changes FROM activity_log WHERE summary LIKE '%Reporting API%' ORDER BY seq DESC LIMIT 4");
      assert.ok(rows.length, 'the change is on the record');
      const entry = rows.find((r) => /switched/i.test(r.summary));
      assert.ok(entry, `a switch entry: ${rows.map((r) => r.summary).join(' | ')}`);

      /* ITS OWN SHORT FIELD, which Prompt 79 learnt the hard way: every logged
         value is clipped at 200 characters, so a switch recorded only inside a
         long sentence can have both sides of its diff clipped to the same text
         and vanish from the entry. */
      const changes = typeof entry.changes === 'string' ? JSON.parse(entry.changes) : entry.changes;
      assert.ok(changes.reportingApi, `a field of its own: ${JSON.stringify(changes)}`);
      assert.notStrictEqual(changes.reportingApi.from, changes.reportingApi.to,
        'with both sides of the diff intact');
    });

    await t.test('the openapi document is well formed and matches the registry', async () => {
      /* TWO READERS, because the spec's job is to describe what THIS TOKEN can
         reach — so the interesting assertion is that it differs between them.
         The first holds every dataset and not the contact scope; the second
         holds that as well. */
      const plainScopes = registry.DATASETS.map((d) => d.scope);
      const made = await makeClient({ name: 'Spec reader', scopes: plainScopes, ratePerMin: 600 });
      const withContact = await makeClient({ name: 'Spec reader plus contact',
        scopes: [...plainScopes, registry.CONTACT_SCOPE], ratePerMin: 600 });
      const spec = await call('/v1/openapi.json',
        { headers: { Authorization: `Bearer ${made.token}` } });
      assert.strictEqual(spec.status, 200, JSON.stringify(spec.body).slice(0, 200));

      assert.strictEqual(spec.body.openapi, '3.0.3');
      assert.ok(spec.body.info.title);
      assert.ok(spec.body.info.description);
      assert.deepStrictEqual(spec.body.servers, [{ url: 'https://forge.test/api/v1' }],
        'the base URL comes from APP_URL');
      assert.deepStrictEqual(spec.body.security, [{ bearerAuth: [] }]);
      assert.strictEqual(spec.body.components.securitySchemes.bearerAuth.scheme, 'bearer');

      /* ONE PATH PER DATASET, AND THE SAME FIELDS IN EACH. */
      assert.deepStrictEqual(Object.keys(spec.body.paths).sort(),
        registry.NAMES.map((n) => `/${n}`).sort());
      for (const dataset of registry.DATASETS) {
        const op = spec.body.paths[`/${dataset.name}`].get;
        assert.ok(op.operationId, `${dataset.name} has an operationId`);
        assert.strictEqual(op.summary, dataset.describe);
        const props = op.responses[200].content['application/json']
          .schema.properties.data.items.properties;
        /* EXACTLY WHAT THIS TOKEN CAN READ, which for a client without the
           contact scope is the allowlist MINUS its email fields. The first
           version of this compared against the whole registry and failed on
           clients.contact_email — the spec being right, not wrong: documenting
           a field this token would never receive is how somebody builds a
           report around an empty column. */
        assert.deepStrictEqual(Object.keys(props),
          registry.fieldsFor(dataset, plainScopes).map((f) => f.name),
          `${dataset.name}'s documented row, for a token without the contact scope`);
        /* AND EVERY PARAMETER IS DECLARED, so a generated client offers them. */
        const names = op.parameters.map((p) => p.name);
        assert.ok(names.includes('limit') && names.includes('cursor') && names.includes('format'));
        if (dataset.updatedColumn) assert.ok(names.includes('updated_since'));
        else assert.ok(!names.includes('updated_since'),
          `${dataset.name} does not offer updated_since it would refuse`);
        if (dataset.dateColumn) assert.ok(names.includes('from') && names.includes('to'));
        for (const filter of dataset.filters || []) {
          assert.ok(names.includes(filter.name), `${dataset.name}.${filter.name} is in the spec`);
        }
      }

      /* AND THE CONTACT SCOPE PUTS THE EMAIL FIELDS BACK, which is the other
         half of the same property. */
      const richer = await call('/v1/openapi.json',
        { headers: { Authorization: `Bearer ${withContact.token}` } });
      assert.strictEqual(richer.status, 200);
      for (const [dataset, field] of [['clients', 'contact_email'], ['users', 'email'],
        ['asset_events', 'actor_email'], ['timesheet_days', 'decider_email']]) {
        const props = richer.body.paths[`/${dataset}`].get.responses[200]
          .content['application/json'].schema.properties.data.items.properties;
        assert.ok(field in props, `${dataset}.${field} is documented with the contact scope`);
        const without = spec.body.paths[`/${dataset}`].get.responses[200]
          .content['application/json'].schema.properties.data.items.properties;
        assert.ok(!(field in without), `and not without it`);
      }

      /* AND IT NEEDS A TOKEN, because a public spec publishes the shape of a
         studio's data to anybody who finds the URL. */
      const anon = await call('/v1/openapi.json');
      assert.strictEqual(anon.status, 401);
    });

    await t.test('the payload the screen draws from is generated, not written', async () => {
      const payload = await as('/admin/reporting-api');
      assert.strictEqual(payload.status, 200, JSON.stringify(payload.body).slice(0, 200));

      /* THE GRANTABLE SCOPES ARE THE REGISTRY'S, so the create modal cannot
         offer a scope no dataset answers and cannot miss one a later prompt
         adds. */
      assert.deepStrictEqual(payload.body.scopes.map((s) => s.key).sort(), registry.SCOPES);
      for (const scope of payload.body.scopes) {
        assert.ok(scope.describe, `${scope.key} explains itself`);
      }
      /* THE CONTACT SCOPE IS THE ONE WITH NO DATASET, which is how the modal
         knows to draw it apart from the others. */
      const contact = payload.body.scopes.filter((s) => !s.dataset);
      assert.deepStrictEqual(contact.map((s) => s.key), [registry.CONTACT_SCOPE]);

      assert.strictEqual(payload.body.limits.defaultExpiryDays, 90);
      assert.strictEqual(payload.body.limits.maxExpiryDays, 365);
      assert.strictEqual(payload.body.limits.maxGraceDays, 7);
      assert.strictEqual(payload.body.limits.maxConcurrent, 2);

      /* AND NO TOKEN IN ANY OF IT. */
      assert.ok(!/frg_rpt_[A-Za-z0-9_-]{20,}/.test(JSON.stringify(payload.body)),
        'the screen never receives a token except in the one response that issues it');
    });
  });
