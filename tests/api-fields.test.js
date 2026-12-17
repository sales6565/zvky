/* PROMPT 80: WHAT THE REPORTING API MAY AND MAY NOT RETURN.
 *
 * ===========================================================================
 * THE TWO PROMISES THIS SUITE HOLDS, and they are the ones worth the most.
 *
 *   1. EVERY DATASET'S FIELD SET IS EXACTLY WHAT THE REGISTRY DECLARES. Pinned
 *      field by field, so adding one is a visible change in a diff rather than
 *      something that happens. A new field in a response that nobody chose is
 *      the shape every data leak in a reporting API has.
 *
 *   2. NOTHING SENSITIVE APPEARS, by NAME or by VALUE SHAPE. The name scan
 *      catches a column called `password_hash` or `token`; the value scan
 *      catches the far more dangerous case, which is a sensible-looking field
 *      that happens to contain a bcrypt hash or an email address. Both run
 *      recursively over every response the API can produce.
 *
 * ===========================================================================
 * AND THE CLAIM THAT MAKES BOTH DURABLE: adding a column to a table changes no
 * response. Proved by actually adding one — a real ALTER on a real table, with
 * a real value in it — and re-reading every dataset.
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { config, resetSchema, startServer, stopServer, api, openStudio, sql,
  systemClientId, SKIP_REASON } = require('./helpers');

const registry = require('../src/api-registry');

const cfg = config('apifields');
const PASSWORD = 'Api-Fields-1!';

/* ===========================================================================
 * THE NEVER-EXPOSE LIST, as a value.
 *
 * Built from the Step 0 survey of this schema rather than from a generic list
 * of scary words, so it names the columns this application actually has. A
 * field whose name matches any of these must not be in any dataset.
 */
/* ===========================================================================
 * TWO LISTS, BECAUSE THERE ARE TWO DIFFERENT BANS, and the first draft of this
 * suite conflated them and failed on openapi.json for the word "description".
 *
 * A CREDENTIAL MUST NOT APPEAR ANYWHERE in any response, at any depth. That is
 * a security property and the scan below enforces it over every endpoint.
 *
 * BUSINESS CONTENT MUST NOT BE A DATASET FIELD — the asset brief, a client's
 * internal notes, the lead notes that are gated on their own permission inside
 * the application. That is a data-minimisation property about what this API
 * CHOOSES to expose, and it belongs on the registry's declared field names
 * rather than on the shape of a response: "description" is also OpenAPI's own
 * key for the sentence beside every field, and banning the word everywhere
 * would have meant banning the spec from describing itself.
 */
const FORBIDDEN_ANYWHERE = [
  /password/i, /passwd/i, /pass_hash/i,
  /token/i, /secret/i, /\bkey_hash\b/i, /api_key/i, /apikey/i,
  /encrypted/i, /cipher/i, /passphrase/i,
  /* A LOGIN SESSION, NOT A WORK SESSION, and the distinction cost a test
     failure worth keeping. /session/i rejected time_recorded.sessions — which
     is a COUNT of stretches of recorded work and is exactly the sort of field
     a report wants. The pattern names the thing that must never appear (a
     session identifier or token) rather than the word. */
  /session[_-]?(id|token|key|secret)/i, /sess_id/i, /jwt/i, /bearer/i,
  /avatar/i,              // users.avatar is a MEDIUMBLOB of somebody's face
];

/* AND THESE AS WELL, ON A DATASET'S DECLARED FIELD NAMES ONLY. */
const FORBIDDEN_DATASET_FIELDS = [
  ...FORBIDDEN_ANYWHERE,
  /must_change_password/i, /password_changed_at/i, /password_reset_at/i,
  /lead_notes/i,          // gated on its own permission inside the application
  /\bnotes\b/i,           // clients.notes and asset notes are internal commentary
  /description/i,         // the asset brief; not a reporting field
  /reference_link/i,
];

/* VALUE SHAPES THAT MUST NEVER APPEAR, whatever the field is called. */
const FORBIDDEN_VALUES = [
  [/^\$2[aby]\$\d{2}\$/, 'a bcrypt hash'],
  [/^[0-9a-f]{64}$/i, 'a 64-character hex digest (a SHA-256)'],
  [/^frg_rpt_/, 'a Reporting API token'],
  [/^eyJ[A-Za-z0-9_-]{10,}\./, 'a JWT'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
];

/* AN EMAIL ADDRESS IS ITS OWN CASE: allowed, but only with the contact scope.
   So the scan takes whether that scope is held and asserts accordingly. */
const EMAIL_SHAPE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

function scan(node, { path = 'root', hasContact = false, found = [] } = {}) {
  if (node === null || node === undefined) return found;
  if (Array.isArray(node)) {
    node.forEach((item, i) => scan(item, { path: `${path}[${i}]`, hasContact, found }));
    return found;
  }
  if (typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      /* THE NAME CHECK APPLIES TO A VALUE THAT COULD CARRY A SECRET, which
         means a string of meaningful length. A BOOLEAN NAMED
         `using_previous_token` carries no token — it is /v1/ping saying that a
         rotation window is still open, which is the one thing a tool mid-
         rotation cannot learn anywhere else — and failing on its name would
         have pushed that field into a worse name for no gain.
         
         A FORBIDDEN NAME IS STILL BANNED OUTRIGHT where it matters: the
         registry test above refuses one at declaration time, for every dataset
         field, whatever its value. This scan is about what actually went out. */
      const couldCarry = typeof value === 'string' && value.length >= 8;
      if (couldCarry) {
        for (const rx of FORBIDDEN_ANYWHERE) {
          if (rx.test(key)) found.push(`${path}.${key}: the name matches ${rx}`);
        }
      }
      scan(value, { path: `${path}.${key}`, hasContact, found });
    }
    return found;
  }
  const text = String(node);
  for (const [rx, what] of FORBIDDEN_VALUES) {
    if (rx.test(text)) found.push(`${path}: the value looks like ${what}`);
  }
  if (!hasContact && EMAIL_SHAPE.test(text)) {
    found.push(`${path}: an email address without the ${registry.CONTACT_SCOPE} scope`);
  }
  return found;
}

/* ---- the registry, as a value ------------------------------------------- */

test('every dataset declares what the generators need, or they could not generate', () => {
  assert.ok(registry.DATASETS.length >= 11, `${registry.DATASETS.length} datasets`);
  const seenScopes = new Set();
  const seenNames = new Set();

  for (const d of registry.DATASETS) {
    assert.match(d.name, /^[a-z][a-z0-9_]*$/, `${d.name} is a usable path segment`);
    assert.ok(!seenNames.has(d.name), `${d.name} is declared once`);
    seenNames.add(d.name);
    assert.ok(!seenScopes.has(d.scope), `${d.scope} belongs to one dataset`);
    seenScopes.add(d.scope);

    assert.ok(d.describe && d.describe.length > 20, `${d.name} explains itself`);
    assert.ok(d.key, `${d.name} has a unique pagination key`);
    assert.ok(d.fields.length, `${d.name} has fields`);

    /* EVERY FIELD HAS A TYPE THE SERIALISER KNOWS AND A SENTENCE SOMEBODY
       WROTE. The sentence is not decoration: it is what the docs panel and the
       OpenAPI document show, and a field without one is a field whose meaning
       lives only in whoever added it. */
    for (const f of d.fields) {
      assert.match(f.name, /^[a-z][a-z0-9_]*$/, `${d.name}.${f.name} is snake_case`);
      assert.ok(['string', 'number', 'boolean', 'date', 'timestamp'].includes(f.type),
        `${d.name}.${f.name} has a known type, not "${f.type}"`);
      assert.ok(f.describe && f.describe.length > 5,
        `${d.name}.${f.name} has a description`);
      /* AND NO FIELD IS NAMED SOMETHING FORBIDDEN, checked against the
         registry itself as well as against responses — so a bad field is
         caught the moment it is declared, without waiting for a server. */
      for (const rx of FORBIDDEN_DATASET_FIELDS) {
        assert.ok(!rx.test(f.name), `${d.name}.${f.name} must not exist: matches ${rx}`);
      }
    }

    /* THE PAGINATION KEY IS SELECTABLE. A dataset whose key is not in its
       field list is fine — the key is always selected separately — but a key
       that is not an expression at all could not be ordered by. */
    assert.strictEqual(typeof d.key, 'string');

    /* A DATASET EITHER HAS SQL OR A NAMED CUSTOM HANDLER, never neither. */
    assert.ok(d.from || d.custom, `${d.name} has a source`);
    if (d.custom) {
      const custom = require('../src/api-custom');
      assert.ok(custom.HANDLERS[d.custom], `${d.name}'s handler "${d.custom}" exists`);
    }

    /* AND ITS FILTERS ARE DECLARED WITH A NAME, A TYPE AND A SENTENCE, because
       src/api-query.js matches an incoming parameter against this list BY NAME
       and refuses anything else — which is the whole reason no query parameter
       can reach the text of a statement. */
    for (const f of d.filters || []) {
      assert.match(f.name, /^[a-z][a-z0-9_]*$/, `${d.name} filter ${f.name}`);
      assert.ok(f.describe, `${d.name} filter ${f.name} explains itself`);
    }
  }

  /* THE SCOPES ARE GENERATED FROM THE DATASETS, so a scope can never be
     offered for a dataset that is not served. */
  assert.deepStrictEqual(
    registry.SCOPES,
    [...new Set([...registry.DATASETS.map((d) => d.scope), registry.CONTACT_SCOPE])].sort()
  );
  assert.ok(registry.SCOPES.includes(registry.CONTACT_SCOPE));
});

test('the exact field set of every dataset is pinned', () => {
  /* WRITTEN OUT, DELIBERATELY. A loop comparing the registry to itself would
     pass for ever; this is the list somebody has to edit, in a diff a reviewer
     reads, to change what the API exposes. */
  const expected = {
    clients: ['id', 'name', 'contact_name', 'contact_email', 'is_active', 'is_system',
      'deal_closed_at', 'archived_at', 'created_at', 'updated_at'],
    projects: ['id', 'name', 'code', 'client_id', 'client_name', 'category', 'owner_id',
      'owner_name', 'start_date', 'end_date', 'is_active', 'closed_at', 'archived_at',
      'created_at', 'updated_at'],
    assets: ['id', 'code', 'name', 'type', 'category', 'discipline', 'status', 'priority',
      'project_id', 'project_name', 'client_id', 'assignee_id', 'assignee_name', 'man_hours',
      'start_date', 'due_date', 'created_at', 'updated_at'],
    asset_events: ['seq', 'id', 'asset_id', 'project_id', 'action', 'from_status', 'to_status',
      'actor_id', 'actor_email', 'created_at'],
    time_recorded: ['key', 'date', 'asset_id', 'asset_code', 'asset_name', 'project_id',
      'user_id', 'user_name', 'seconds', 'hours', 'sessions', 'rounds'],
    timesheet_entries: ['id', 'date', 'user_id', 'artist', 'client_name', 'project_name',
      'asset_name', 'department', 'bid_hours', 'task_hours', 'idle_hours', 'remarks',
      'non_project', 'project_id', 'updated_at'],
    timesheet_days: ['id', 'date', 'user_id', 'user_name', 'status', 'is_submitted',
      'auto_submitted', 'submitted_at', 'required_hours', 'logged_hours', 'decider_email',
      'updated_at'],
    day_status: ['seq', 'id', 'date', 'user_id', 'user_name', 'kind', 'portion', 'onsite_sub',
      'source', 'request_id', 'set_at', 'updated_at'],
    efficiency: ['id', 'code', 'name', 'project_id', 'project_name', 'client_name',
      'assignee_name', 'category', 'scope', 'man_hours', 'first_pass_hours', 'total_hours',
      'first_pass_percent', 'total_percent', 'rounds', 'contributors', 'delivered',
      'finished_at', 'excluded_reason'],
    holidays: ['id', 'date', 'name', 'note', 'created_at', 'updated_at'],
    /* `department` added by Prompt 91: the NAME only, and in the `users` scope
       rather than behind users.contact — a department is how a studio
       describes somebody's place in the company, which is what this scope is
       already for, while an email address is personal, which is why that one
       is gated. This pin is what stops a second department field, or the id,
       following it out of the building. */
    users: ['id', 'name', 'email', 'role', 'role_label', 'department', 'is_active', 'deactivated_at',
      'created_at', 'updated_at'],
  };

  assert.deepStrictEqual(registry.NAMES.slice().sort(), Object.keys(expected).sort(),
    'the datasets are exactly these');
  for (const [name, fields] of Object.entries(expected)) {
    assert.deepStrictEqual(registry.get(name).fields.map((f) => f.name), fields,
      `${name}'s fields, in order`);
  }
});

test('exactly four fields are gated on the contact scope', () => {
  /* ALL FOUR, NAMED. The survey for this prompt found three email columns
     besides users.email, hiding in denormalised columns — and an email column
     that nobody noticed is an email column with no gate on it. */
  const gated = registry.DATASETS.flatMap(
    (d) => d.fields.filter((f) => f.scope).map((f) => `${d.name}.${f.name}`)
  ).sort();
  assert.deepStrictEqual(gated, [
    'asset_events.actor_email',
    'clients.contact_email',
    'timesheet_days.decider_email',
    'users.email',
  ]);
  for (const d of registry.DATASETS) {
    for (const f of d.fields) {
      if (f.scope) assert.strictEqual(f.scope, registry.CONTACT_SCOPE);
      /* AND EVERY FIELD WHOSE NAME SAYS "EMAIL" IS ONE OF THEM — which is the
         assertion that catches a fifth one being added without a gate. */
      if (/email/i.test(f.name)) {
        assert.strictEqual(f.scope, registry.CONTACT_SCOPE,
          `${d.name}.${f.name} looks like an email address and must be gated`);
      }
    }
  }

  /* AND fieldsFor() OMITS THEM, rather than nulling them. */
  const users = registry.get('users');
  assert.ok(!registry.fieldsFor(users, ['users']).some((f) => f.name === 'email'));
  assert.ok(registry.fieldsFor(users, ['users', registry.CONTACT_SCOPE])
    .some((f) => f.name === 'email'));
});

test('the restrictable and un-restrictable datasets are named', () => {
  const can = registry.DATASETS.filter((d) => registry.restrictable(d)).map((d) => d.name).sort();
  const cannot = registry.DATASETS.filter((d) => !registry.restrictable(d)).map((d) => d.name).sort();
  assert.deepStrictEqual(can, ['asset_events', 'assets', 'clients', 'efficiency', 'projects',
    'time_recorded', 'timesheet_entries']);
  /* THE FOUR THAT CANNOT, and the brief asks that these be stated: they are
     about PEOPLE or the STUDIO rather than about work. */
  assert.deepStrictEqual(cannot, ['day_status', 'holidays', 'timesheet_days', 'users']);
});

/* ===========================================================================
 * AGAINST A REAL SERVER, with real rows in every dataset.
 */
test('no response carries anything it should not', { skip: cfg ? false : SKIP_REASON },
  async (t) => {
    let server;
    const token = {};
    const ids = {};
    const tokens = {};
    const call = (p, opts = {}) => api(server.base, p, opts);
    const as = (p, opts = {}) => api(server.base, p, { ...opts, token: token.root });
    const pull = (which, path) => call(path, {
      headers: { Authorization: `Bearer ${tokens[which]}` },
    });

    t.before(async () => {
      await resetSchema(cfg);
      server = await startServer(cfg, {
        BOOTSTRAP_TOKEN: 'api-fields-token',
        WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
      });
      await call('/auth/bootstrap', { method: 'POST', body: {
        token: 'api-fields-token', name: 'Root', email: 'root@af.test', password: PASSWORD } });
      token.root = (await call('/auth/login', { method: 'POST', body: {
        email: 'root@af.test', password: PASSWORD } })).body.token;
      ids.root = (await as('/auth/me')).body.user.id;
      await openStudio(server.base, token.root);
      ids.client = await systemClientId(server.base, token.root);

      /* A STUDIO WITH SOMETHING IN EVERY TABLE, because a scan over empty
         responses proves nothing at all. */
      const artist = await as('/users', { method: 'POST', body: {
        name: 'Ana', email: 'ana@af.test', role: 'game_artist', password: PASSWORD } });
      ids.artist = artist.body.user.id;

      const project = await as('/projects', { method: 'POST', body: {
        name: 'Shadow Realm', clientId: ids.client } });
      ids.project = project.body.project.id;
      await sql(cfg, 'INSERT IGNORE INTO project_members (project_id, user_id) VALUES (?,?)',
        [ids.project, ids.artist]);

      const asset = await as(`/assets/project/${ids.project}`, { method: 'POST', body: {
        name: 'River Spirit', type: 'character', assigneeId: ids.artist, manHours: 8 } });
      ids.asset = asset.body.asset.id;

      /* RECORDED TIME, A SUBMITTED DAY, A LEAVE MARK AND A HOLIDAY, so
         time_recorded, timesheet_entries, timesheet_days, day_status and
         holidays all have rows. */
      const gate = require('../src/timesheet-gate');
      let day = gate.istDate();
      for (let back = 0; back < 7; back += 1) {
        const d = gate.shiftDays(gate.istDate(), -back);
        if ([1, 2, 3, 4, 5].includes(new Date(`${d}T00:00:00Z`).getUTCDay())) { day = d; break; }
      }
      ids.day = day;
      await sql(cfg,
        `INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)
         VALUES (UUID(), ?, ?, 1, ?, ?, 7200, 'submitted')`,
        [ids.asset, ids.artist, `${day} 10:00:00`, `${day} 12:00:00`]);

      const artistToken = (await call('/auth/login', { method: 'POST', body: {
        email: 'ana@af.test', password: PASSWORD } })).body.token;
      await api(server.base, '/timesheets/entries', { token: artistToken, method: 'POST',
        body: { date: day, hours: 2, clientId: ids.client, projectId: ids.project,
          assetId: ids.asset } });
      await api(server.base, '/timesheets/submit', { token: artistToken, method: 'POST',
        body: { date: day } });

      /* THE FIXTURE ASSERTS ITS OWN SETUP. A missing row here surfaced later as
         "day_status has rows to check", which is a confusing way to be told
         that a mark was never made — so each call that a dataset depends on
         says so where it happens. */
      /* IDLE IS MARKED ON SOMEBODY WITH NOTHING ASSIGNED, because the
         follow-up route refuses it otherwise — "Ana has 1 asset assigned, so
         there is something for them to do" — which is the rule working
         correctly and a sensible thing for the fixture to respect rather than
         route around. */
      const idler = await as('/users', { method: 'POST', body: {
        name: 'Bo', email: 'bo@af.test', role: 'game_artist', password: PASSWORD } });
      assert.strictEqual(idler.status, 201, JSON.stringify(idler.body));
      const marked = await as('/admin-dashboard/follow-up/day-status', { method: 'POST', body: {
        userId: idler.body.user.id, date: day, kind: 'idle', note: 'nothing on the board' } });
      assert.strictEqual(marked.status, 200, `the idle mark: ${JSON.stringify(marked.body)}`);

      const holiday = await as('/admin/settings/holidays', { method: 'POST', body: {
        date: '2026-12-25', name: 'Christmas' } });
      assert.strictEqual(holiday.status, 201, `the holiday: ${JSON.stringify(holiday.body)}`);

      await as('/admin/reporting-api/settings', { method: 'PUT', body: { enabled: true } });

      /* TWO CLIENTS: one with every dataset and no contact scope, one with the
         contact scope as well. The difference between the two responses IS the
         gate. */
      const every = registry.DATASETS.map((d) => d.scope);
      const plain = await as('/admin/reporting-api/clients', { method: 'POST', body: {
        name: 'Everything', scopes: every, password: PASSWORD } });
      assert.strictEqual(plain.status, 201, JSON.stringify(plain.body));
      tokens.plain = plain.body.token;

      const withContact = await as('/admin/reporting-api/clients', { method: 'POST', body: {
        name: 'Everything plus contact', scopes: [...every, registry.CONTACT_SCOPE],
        password: PASSWORD } });
      tokens.contact = withContact.body.token;
    });
    t.after(async () => { if (server) await stopServer(server); });

    await t.test('every dataset returns exactly its allowlisted fields and nothing else',
      async () => {
        for (const dataset of registry.DATASETS) {
          const res = await pull('contact', `/v1/${dataset.name}`);
          assert.strictEqual(res.status, 200, `${dataset.name}: ${JSON.stringify(res.body)}`);
          assert.strictEqual(res.body.dataset, dataset.name);
          assert.strictEqual(typeof res.body.schema_version, 'number');
          assert.ok(res.body.generated_at, 'it says when');
          assert.ok(Array.isArray(res.body.data));
          assert.ok(res.body.data.length, `${dataset.name} has rows to check`);

          const want = dataset.fields.map((f) => f.name);
          for (const row of res.body.data) {
            assert.deepStrictEqual(Object.keys(row), want,
              `${dataset.name}: exactly the allowlist, in order`);
            /* AND NO INTERNAL KEY ESCAPED. __key is selected for the cursor and
               must never be serialised. */
            assert.ok(!('__key' in row), `${dataset.name}: __key is not in the response`);
          }
        }
      });

    await t.test('a recursive scan of every response finds nothing sensitive', async () => {
      for (const dataset of registry.DATASETS) {
        /* WITHOUT THE CONTACT SCOPE: an email address anywhere is a failure. */
        const plain = await pull('plain', `/v1/${dataset.name}`);
        assert.strictEqual(plain.status, 200, `${dataset.name}: ${JSON.stringify(plain.body)}`);
        assert.deepStrictEqual(scan(plain.body, { hasContact: false }), [],
          `${dataset.name}, without ${registry.CONTACT_SCOPE}`);

        /* WITH IT: emails are allowed, everything else still is not. */
        const contact = await pull('contact', `/v1/${dataset.name}`);
        assert.deepStrictEqual(scan(contact.body, { hasContact: true }), [],
          `${dataset.name}, with ${registry.CONTACT_SCOPE}`);
      }

      /* AND THE TWO OTHER ENDPOINTS. ping and openapi.json are responses too,
         and the spec in particular is a description of the whole surface. */
      for (const path of ['/v1/ping', '/v1/openapi.json']) {
        const res = await pull('contact', path);
        assert.strictEqual(res.status, 200, path);
        assert.deepStrictEqual(scan(res.body, { hasContact: true }), [], path);
      }
    });

    await t.test('the contact scope is the only thing that produces an email address',
      async () => {
        /* THE FOUR GATED FIELDS, EACH CHECKED ON ITS OWN DATASET. */
        for (const [dataset, field] of [
          ['users', 'email'],
          ['clients', 'contact_email'],
          ['asset_events', 'actor_email'],
          ['timesheet_days', 'decider_email'],
        ]) {
          const without = await pull('plain', `/v1/${dataset}`);
          const with_ = await pull('contact', `/v1/${dataset}`);
          assert.strictEqual(without.status, 200);
          assert.strictEqual(with_.status, 200);
          assert.ok(without.body.data.length, `${dataset} has rows`);
          /* OMITTED, NOT NULLED. A null would assert that the person has no
             email address, which is a different and false claim. */
          assert.ok(!(field in without.body.data[0]),
            `${dataset}.${field} is absent without the scope, not null`);
          assert.ok(field in with_.body.data[0],
            `${dataset}.${field} is present with it`);
        }

        /* AND AT LEAST ONE OF THEM ACTUALLY HOLDS AN ADDRESS, so the test is
           about the gate rather than about four empty columns. */
        const users = await pull('contact', '/v1/users');
        assert.ok(users.body.data.some((u) => EMAIL_SHAPE.test(String(u.email || ''))),
          'a real address came through with the scope');
      });

    await t.test('adding a column to a table changes no response', async () => {
      const before = {};
      for (const dataset of registry.DATASETS) {
        before[dataset.name] = (await pull('contact', `/v1/${dataset.name}`)).body;
      }

      /* A REAL ALTER ON REAL TABLES, with a value a scan would catch. This is
         the claim the allowlist exists to make, and the only way to prove it is
         to do the thing a future prompt will do. */
      /* THE COLUMN ARRIVES WITH ITS VALUE AS A DEFAULT rather than being filled
         in by an UPDATE, and that is not a shortcut — the first version used an
         UPDATE and the comparison failed on clients.updated_at.
         
         IT FAILED CORRECTLY. This prompt's migration gave these tables
         `ON UPDATE CURRENT_TIMESTAMP`, so ANY write to a row moves its stamp,
         which is precisely what makes updated_since honest. An UPDATE touching
         every row is a change to every row, and a test that then demanded the
         responses be identical would have been demanding that incremental
         pulls not work. ADD COLUMN ... DEFAULT fills existing rows without
         writing to them, which is the thing being tested: a new COLUMN, not a
         new value. */
      const added = [];
      for (const table of ['assets', 'projects', 'clients', 'users', 'timesheet_days',
        'user_day_status', 'studio_holidays', 'work_sessions', 'asset_events',
        'timesheet_entries']) {
        const planted = `frg_rpt_${crypto.randomBytes(8).toString('hex')}`;
        await sql(cfg, `ALTER TABLE \`${table}\` ADD COLUMN zz_future_secret VARCHAR(64) `
          + `NULL DEFAULT ${JSON.stringify(planted)}`);
        added.push(table);
      }
      assert.strictEqual(added.length, 10, 'the columns were added');

      try {
        for (const dataset of registry.DATASETS) {
          const after = await pull('contact', `/v1/${dataset.name}`);
          assert.strictEqual(after.status, 200, `${dataset.name}: ${JSON.stringify(after.body)}`);
          /* THE ROWS ARE IDENTICAL. generated_at moves, so the comparison is of
             the data rather than of the whole envelope. */
          assert.deepStrictEqual(after.body.data, before[dataset.name].data,
            `${dataset.name} is unchanged by a new column`);
          assert.ok(!JSON.stringify(after.body).includes('zz_future_secret'),
            `${dataset.name} does not mention the new column`);
          assert.deepStrictEqual(scan(after.body, { hasContact: true }), [],
            `${dataset.name} still leaks nothing`);
        }
      } finally {
        for (const table of added) {
          await sql(cfg, `ALTER TABLE \`${table}\` DROP COLUMN zz_future_secret`).catch(() => {});
        }
      }
    });

    await t.test('a scope is needed per dataset, and the refusal names it', async () => {
      const narrow = await as('/admin/reporting-api/clients', { method: 'POST', body: {
        name: 'Assets only', scopes: ['assets'], password: PASSWORD } });
      assert.strictEqual(narrow.status, 201, JSON.stringify(narrow.body));
      tokens.narrow = narrow.body.token;

      assert.strictEqual((await pull('narrow', '/v1/assets')).status, 200);
      for (const dataset of registry.NAMES.filter((n) => n !== 'assets')) {
        const res = await pull('narrow', `/v1/${dataset}`);
        assert.strictEqual(res.status, 403, `${dataset}: ${JSON.stringify(res.body)}`);
        assert.strictEqual(res.body.code, 'missing_scope');
        assert.strictEqual(res.body.scope, registry.get(dataset).scope,
          'and it names the scope to add');
      }

      /* AND THE SPEC AND THE PING AGREE WITH THE ROUTES about what it can
         reach, which is the drift this would otherwise develop. */
      const ping = await pull('narrow', '/v1/ping');
      assert.deepStrictEqual(ping.body.datasets, ['assets']);
      const spec = await pull('narrow', '/v1/openapi.json');
      assert.deepStrictEqual(Object.keys(spec.body.paths), ['/assets']);
    });

    await t.test('a project-restricted client sees only its projects, and is refused the rest',
      async () => {
        const other = await as('/projects', { method: 'POST', body: {
          name: 'Somebody Else\'s Project', clientId: ids.client } });
        const otherId = other.body.project.id;
        const otherAsset = await as(`/assets/project/${otherId}`, { method: 'POST', body: {
          name: 'Not Yours', type: 'prop' } });
        assert.strictEqual(otherAsset.status, 201, JSON.stringify(otherAsset.body));

        const limited = await as('/admin/reporting-api/clients', { method: 'POST', body: {
          name: 'One project only',
          scopes: ['projects', 'assets', 'asset_events', 'time_recorded', 'timesheet_entries',
            'efficiency', 'clients'],
          projectIds: [ids.project],
          password: PASSWORD } });
        assert.strictEqual(limited.status, 201, JSON.stringify(limited.body));
        tokens.limited = limited.body.token;

        const projects = await pull('limited', '/v1/projects');
        assert.strictEqual(projects.status, 200, JSON.stringify(projects.body));
        assert.deepStrictEqual(projects.body.data.map((p) => p.id), [ids.project],
          'exactly its own project');

        const assets = await pull('limited', '/v1/assets');
        assert.ok(assets.body.data.length, 'it sees assets');
        for (const a of assets.body.data) {
          assert.strictEqual(a.project_id, ids.project, 'and only its own project\'s');
        }

        /* THE FOUR THAT CANNOT BE NARROWED ARE REFUSED, with the reason —
           never served unfiltered and never served empty. */
        for (const dataset of ['timesheet_days', 'day_status', 'holidays', 'users']) {
          const wider = await as('/admin/reporting-api/clients', { method: 'POST', body: {
            name: `Limited plus ${dataset}`,
            scopes: ['assets', registry.get(dataset).scope],
            projectIds: [ids.project],
            password: PASSWORD } });
          assert.strictEqual(wider.status, 201, JSON.stringify(wider.body));
          const res = await call(`/v1/${dataset}`, {
            headers: { Authorization: `Bearer ${wider.body.token}` },
          });
          assert.strictEqual(res.status, 403, `${dataset}: ${JSON.stringify(res.body)}`);
          assert.strictEqual(res.body.code, 'not_restrictable');
          assert.match(res.body.error, new RegExp(dataset));
        }

        /* AND THE SPEC LEAVES THEM OUT for such a client, rather than
           promising a path that answers 403. */
        const spec = await pull('limited', '/v1/openapi.json');
        for (const dataset of ['timesheet_days', 'day_status', 'holidays', 'users']) {
          assert.ok(!(`/${dataset}` in spec.body.paths),
            `the spec does not offer /${dataset} to a restricted client`);
        }
      });
  });
