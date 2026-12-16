/* MANAGING REPORTING API CLIENTS: the Super Admin screen's routes.
 *
 * ===========================================================================
 * THESE ARE PERSON ROUTES, not machine routes. They sit behind the ordinary
 * authenticate() and requirePermission(), under /api/admin/reporting-api, and
 * they are the only way a token comes into existence. Nothing here is reachable
 * with a reporting token: a client cannot create, rotate, revoke or even list
 * clients, which is what "read-only" has to mean to be worth saying.
 *
 * ===========================================================================
 * STEP-UP ON THE THREE THAT MATTER.
 *
 * Create, rotate and revoke each ask for the signed-in person's own password
 * again. src/step-up.js makes the argument for what that buys and what it does
 * not, and the case here is the one it was written for: issuing a token hands
 * a machine somewhere a standing, unattended read of the studio's business
 * data for up to a year. An unattended laptop or a stolen session token should
 * not be enough on its own to do that.
 *
 * REVOKE ASKS TOO, which is worth defending because revoking is the SAFE
 * direction. It asks because the attack is not "an intruder revokes a token" —
 * that is a nuisance — but "an intruder revokes the studio's token and issues
 * their own", and a password on the issue alone would leave the first half of
 * that free. It also means the three dangerous buttons behave identically,
 * which is one rule for a person to learn rather than three.
 *
 * ===========================================================================
 * THE TOKEN IS IN EXACTLY ONE RESPONSE, EVER: the 201 from create and the 200
 * from rotate. It is not in the list, not in a re-read, not in the audit entry
 * and not in the log. After that response this application cannot produce it.
 */
const { asyncRouter } = require('../async-router');
const db = require('../db');
const { authenticate, requirePermission } = require('../middleware/auth');
const stepUp = require('../step-up');
const clients = require('../api-clients');
const apiSettings = require('../api-settings');
/* THE MIDDLEWARE'S OWN RATE COUNTER, so "Test connection" reports the same
   headroom a real request would meet rather than a second tally of its own.
   No cycle: api-auth requires api-settings, api-clients and api-log, not this. */
const apiAuth = require('../middleware/api-auth');
const registry = require('../api-registry');
const log = require('../api-log');
const activity = require('../activity');

const router = asyncRouter();
router.use(authenticate);

/* EITHER OF TWO KEYS, as a local gate.
 *
 * src/middleware/auth.js requirePermission() takes exactly one key, and that is
 * right for the ninety-odd routes that use it — a route gated on "any of
 * several" is usually a route that has not decided what it is for. This screen
 * genuinely is: api.manage issues tokens and api.view_log reads usage, they are
 * deliberately separate (see the permission catalogue), and both need to reach
 * the payload — the log holder simply gets no client list in it.
 *
 * WRITTEN HERE RATHER THAN ADDED TO THE SHARED MIDDLEWARE, because widening
 * that function would hand ninety routes a capability none of them asked for,
 * and the permission snapshot would then have to be re-reasoned for all of
 * them. One local gate, named, in the one file that needs it. */
const requireAny = (...keys) => (req, res, next) => {
  if (!req.permissions || !keys.some((key) => req.permissions.has(key))) {
    return res.status(403).json({ error: 'You do not have permission to do that' });
  }
  return next();
};

/* ===========================================================================
 * GET / — the screen's whole payload.
 *
 * One request, because the screen draws the switch, the client list, the
 * grantable scopes and the docs panel together and three round trips would
 * show them arriving one at a time.
 */
router.get('/', requireAny('api.manage', 'api.view_log'), async (req, res) => {
  const mayManage = (req.permissions && req.permissions.has('api.manage')) || false;
  const base = String(process.env.APP_URL || '').replace(/\/+$/, '');

  res.json({
    settings: apiSettings.current(),
    enabled: apiSettings.enabled(),
    /* THE LIST ONLY FOR SOMEBODY WHO MAY MANAGE IT. A api.view_log holder reads
       usage, which is a different job — see the permission catalogue — and the
       client list carries the project restrictions and address lists that make
       up the studio's external access map. */
    clients: mayManage ? await clients.list(db) : [],
    mayManage,
    /* WHAT MAY BE GRANTED, GENERATED FROM THE REGISTRY, so the create modal
       cannot offer a scope that no dataset answers and cannot miss one that a
       later prompt adds. */
    scopes: registry.SCOPES.map((scope) => ({
      key: scope,
      describe: registry.SCOPE_DESCRIPTIONS[scope] || '',
      dataset: (registry.DATASETS.find((d) => d.scope === scope) || {}).name || null,
      restrictable: Boolean((registry.DATASETS.find((d) => d.scope === scope) || {}).projectRestriction),
    })),
    limits: {
      defaultExpiryDays: clients.DEFAULT_EXPIRY_DAYS,
      maxExpiryDays: clients.MAX_EXPIRY_DAYS,
      maxGraceDays: clients.MAX_GRACE_DAYS,
      defaultRatePerMin: clients.DEFAULT_RATE_PER_MIN,
      maxRatePerMin: clients.MAX_RATE_PER_MIN,
      maxConcurrent: clients.MAX_CONCURRENT,
    },
    /* THE DOCS, GENERATED. See docs() below for why this is not a written
       page. */
    docs: docs(base),
  });
});

/* GET /log — usage, for api.view_log as well as api.manage. */
router.get('/log', requireAny('api.view_log', 'api.manage'), async (req, res) => {
  res.json({
    entries: await log.list(db, { limit: req.query.limit, clientId: req.query.clientId || null }),
    retentionDays: log.RETENTION_DAYS,
  });
});

/* PUT /settings — the switch. */
router.put('/settings', requirePermission('api.manage'), async (req, res) => {
  const saved = await apiSettings.save(db, req.body || {}, req.user.id);
  if (!saved.ok) return res.status(saved.status || 422).json({ errors: saved.errors });
  /* THE SWITCH IN A SHORT FIELD OF ITS OWN, beside the sentence. Prompt 79
     learnt this the hard way: src/activity.js clips every logged value at 200
     characters, so a switch recorded only inside a long policy sentence can
     have both sides of its diff clipped to the same text and vanish from the
     entry. One clause and one field. */
  req.activity({
    summary: `Reporting API ${saved.settings.enabled ? 'switched ON' : 'switched off'}`,
    changes: {
      reportingApi: {
        from: saved.before.enabled ? 'on' : 'off',
        to: saved.settings.enabled ? 'on' : 'off',
      },
    },
  });
  res.json({ ok: true, settings: saved.settings });
});

/* ===========================================================================
 * POST /clients — create. Step-up, then one token, shown once.
 */
router.post('/clients', requirePermission('api.manage'), async (req, res) => {
  const step = await stepUp.verify(db, req.user, (req.body || {})[stepUp.FIELD]);
  if (!step.ok) return res.status(step.status).json({ error: step.error, field: step.field });

  const checked = clients.validate(req.body || {});
  if (!checked.ok) return res.status(422).json({ errors: checked.errors });

  const made = await clients.create(db, checked.value, {
    userId: req.user.id, userEmail: req.user.email,
  });

  /* THE AUDIT ENTRY, WITHOUT THE TOKEN AND WITHOUT THE PASSWORD. What it
     records is that somebody issued a credential, to what, for how long: the
     facts a studio needs months later when it asks why a tool can read its
     hours. */
  req.activity({
    summary: `Issued a Reporting API token for "${made.client.name}"`,
    entity: { type: 'api_client', id: made.client.id, label: made.client.name },
    changes: {
      scopes: { from: null, to: made.client.scopes.join(', ') },
      expiresAt: { from: null, to: made.client.expiresAt },
      projects: { from: null, to: made.client.projectIds.length ? String(made.client.projectIds.length) : 'all' },
      addresses: { from: null, to: made.client.ipAllowlist.length ? made.client.ipAllowlist.join(', ') : 'any' },
      stepUp: { from: null, to: 'password re-entered' },
    },
  });

  res.status(201).json({
    client: made.client,
    /* ONCE. The screen says so beside it, and this is the only response in the
       application that carries it. */
    token: made.token,
    shownOnce: true,
  });
});

/* POST /clients/:id/rotate — a new token, the old one alive for a window. */
router.post('/clients/:id/rotate', requirePermission('api.manage'), async (req, res) => {
  const step = await stepUp.verify(db, req.user, (req.body || {})[stepUp.FIELD]);
  if (!step.ok) return res.status(step.status).json({ error: step.error, field: step.field });

  const grace = clients.validateGrace((req.body || {}).graceDays);
  if (!grace.ok) return res.status(422).json({ errors: grace.errors });

  const done = await clients.rotate(db, req.params.id, grace.value);
  if (!done.ok) return res.status(done.status).json({ error: done.error });

  req.activity({
    summary: `Rotated the Reporting API token for "${done.client.name}"`,
    entity: { type: 'api_client', id: done.client.id, label: done.client.name },
    changes: {
      graceDays: { from: null, to: String(done.graceDays) },
      stepUp: { from: null, to: 'password re-entered' },
    },
  });

  res.json({ client: done.client, token: done.token, graceDays: done.graceDays, shownOnce: true });
});

/* POST /clients/:id/revoke — immediate. */
router.post('/clients/:id/revoke', requirePermission('api.manage'), async (req, res) => {
  const step = await stepUp.verify(db, req.user, (req.body || {})[stepUp.FIELD]);
  if (!step.ok) return res.status(step.status).json({ error: step.error, field: step.field });

  const done = await clients.revoke(db, req.params.id);
  if (!done.ok) return res.status(done.status).json({ error: done.error });

  req.activity({
    summary: `Revoked the Reporting API token for "${done.client.name}"`,
    entity: { type: 'api_client', id: done.client.id, label: done.client.name },
    changes: {
      status: { from: 'active', to: 'revoked' },
      stepUp: { from: null, to: 'password re-entered' },
    },
  });

  res.json({ client: done.client });
});

/* ===========================================================================
 * POST /clients/:id/test — "Test connection" (Prompt 87).
 *
 * WHAT IT CAN AND CANNOT ANSWER, said here because the screen has to say it
 * too. Only a one-way hash of a token is stored, so nobody — the studio
 * included — can read one back to present it. What this asks is every OTHER
 * question the API asks of a request, in the API's own order and through the
 * API's own code (api-clients.dryRun, which shares its ladder with verify):
 * is the API switched on, is this client revoked, has it expired, would this
 * address be allowed, is there rate headroom left. A caller holding the WRONG
 * token is still refused, and the reply carries tokenChecked:false so the
 * screen cannot imply otherwise.
 *
 * THE STEP-UP IS THE BRIEF'S CALL, and there is an argument for it: an answer
 * about whether a credential is live is reconnaissance, and this route will
 * answer it for any client in the studio. It changes nothing, which is the
 * argument the other way.
 */
router.post('/clients/:id/test', requirePermission('api.manage'), async (req, res) => {
  const step = await stepUp.verify(db, req.user, (req.body || {})[stepUp.FIELD]);
  if (!step.ok) return res.status(step.status).json({ error: step.error, field: step.field });

  const client = await clients.byId(db, req.params.id);
  if (!client) return res.status(404).json({ error: 'That client no longer exists.' });

  /* THE SWITCH FIRST, because it is what the middleware asks first: with the
     API off every path answers 404 and no token validates, so a client that is
     otherwise perfect still cannot be reached. */
  if (!apiSettings.current().enabled) {
    return res.json({
      ok: false,
      status: 404,
      reason: 'switched_off',
      tokenChecked: false,
      message: 'The Reporting API is switched off for this studio, so every path answers '
        + '404 and no token is accepted. Turn on "Enable the Reporting API" above.',
    });
  }

  const verdict = await clients.dryRun(db, req.params.id, { ip: req.ip });
  /* READ, NOT SPEND. See the note on rateCheck: the consuming form is what a
     real request uses, and a diagnostic must not take a request away from the
     caller it is being run for. */
  const rate = apiAuth.rateCheck(req.params.id, client.ratePerMin, { consume: false });

  const SAID = {
    revoked: [401, 'This client has been revoked, so its tokens are refused. Issue a new client.'],
    expired: [401, 'This client expired, so its token is refused. Rotate it to set a new expiry.'],
    rotated: [401, 'The grace period after the last rotation has ended, so only the newest token works.'],
    ip: [401, 'This address is not on the client\'s IP allowlist. The list is checked against the '
      + 'address the request arrives from — note that this test ran from the SERVER, so a client '
      + 'calling from elsewhere is judged on its own address, not this one.'],
    unknown: [401, 'That client no longer exists.'],
  };

  if (!verdict.ok) {
    const [status, message] = SAID[verdict.reason] || [401, 'This client would be refused.'];
    return res.json({ ok: false, status, reason: verdict.reason, tokenChecked: false, message });
  }

  if (!rate.ok) {
    return res.json({
      ok: false,
      status: 429,
      reason: 'rate_limited',
      tokenChecked: false,
      message: `This client has used its ${rate.limit} requests for this minute. It will be `
        + `accepted again in ${rate.resetSeconds} seconds.`,
    });
  }

  res.json({
    ok: true,
    status: 200,
    reason: 'ready',
    tokenChecked: false,
    message: 'Ready. Everything this studio controls is in order: the API is on, the client is '
      + 'active and in date, and it has rate headroom. The token itself cannot be checked from '
      + 'here — only a one-way hash of it is stored — so a caller presenting the wrong token is '
      + 'still refused.',
    client: {
      name: verdict.client.name,
      scopes: verdict.client.scopes,
      expiresAt: verdict.client.expiresAt,
      rateLimit: rate.limit,
      rateRemaining: rate.remaining,
    },
  });
});

/* ===========================================================================
 * THE DOCS PANEL, GENERATED FROM THE REGISTRY.
 *
 * WHY GENERATED AND NOT WRITTEN. A written page is a second description of the
 * API, and the moment a field is added it is a wrong one — and wrong
 * documentation for a reporting API is expensive in a particular way: somebody
 * builds a report against a field that does not exist, and the error they get
 * is an empty column rather than a failure.
 *
 * NO REAL TOKEN ANYWHERE IN IT. The curl example and the Power Query snippet
 * both read the token from outside: an environment variable for curl, a named
 * PARAMETER for Power Query. A snippet with a token pasted in is a snippet
 * somebody will paste back into a shared workbook.
 */
function docs(base) {
  const url = base || 'https://your-forge-host';
  return {
    baseUrl: `${url}/api/v1`,
    /* SAID FIRST, because it is the thing that goes wrong first. */
    auth: 'Send the token as "Authorization: Bearer <token>". A token in the URL is refused: a '
      + 'URL is logged by proxies and kept in shell history.',
    dates: 'Timestamps are UTC ISO-8601 (2026-01-31T09:30:00Z). Plain dates — the "from" and '
      + '"to" parameters, and every field named as a date — are calendar dates in the studio\'s '
      + 'own timezone (IST, +05:30), and both ends of a range are inclusive.',
    paging: 'Pass the "next_cursor" from a page back as "cursor" to get the next one. The cursor '
      + 'is opaque; do not build one. There is no offset parameter on purpose: an offset repeats '
      + 'and skips rows while the studio changes underneath a long pull.',
    incremental: 'Pass "updated_since" with the timestamp of your last successful pull to get '
      + 'only what changed. Note that the first pull after this feature was installed returns '
      + 'everything, because that is when the "last changed" stamps were created.',
    formats: 'JSON by default; add "format=csv" or send "Accept: text/csv" for CSV. CSV is UTF-8 '
      + 'with a byte-order mark so Excel reads Indic text and emoji correctly, and any cell that '
      + 'would otherwise be read as a formula is prefixed with an apostrophe.',
    limits: `Up to ${require('../api-query').MAX_LIMIT} rows a page, `
      + `${clients.MAX_CONCURRENT} requests at a time per client, and whatever per-minute rate `
      + 'the client was given. The response carries RateLimit-Limit, RateLimit-Remaining and '
      + 'RateLimit-Reset.',
    /* GZIP, SAID OUT LOUD, because a reader looking at the response size wants
       to know whether asking would help. Most callers already ask without
       being told, which is why this sits under the limits rather than above
       them. */
    compression: 'Send "Accept-Encoding: gzip" and the page comes back compressed; send nothing '
      + 'and it comes back plain. Power Query, curl and every HTTP library ask by default and '
      + 'decompress for you, so there is normally nothing to do.',
    endpoints: [
      { path: '/ping', describe: 'Proves the token works. Returns the client name, its scopes, '
        + 'its expiry and its rate-limit headroom. Reads no studio data — point an integration '
        + 'at this first.' },
      { path: '/openapi.json', describe: 'The machine-readable spec for everything this token '
        + 'can reach.' },
    ],
    datasets: registry.DATASETS.map((dataset) => ({
      name: dataset.name,
      scope: dataset.scope,
      describe: dataset.describe,
      restrictable: Boolean(dataset.projectRestriction),
      updatedSince: Boolean(dataset.updatedColumn),
      /* WHICH COLUMN updated_since READS, said out loud, because for one
         dataset it is the creation time (an append-only table never changes)
         and a reader comparing two datasets' incremental behaviour deserves to
         know that rather than deduce it. */
      updatedFrom: dataset.updatedColumn
        ? String(dataset.updatedColumn).replace(/^[a-z]\./, '').replace(/MAX\((.*)\)/, '$1')
        : null,
      dateRange: Boolean(dataset.dateColumn),
      shared: dataset.shared || [],
      filters: (dataset.filters || []).map((f) => ({
        name: f.name, type: f.type, describe: f.describe,
      })),
      fields: dataset.fields.map((field) => ({
        name: field.name,
        type: field.type,
        describe: field.describe,
        /* AND WHICH FIELDS NEED THE CONTACT SCOPE, marked, because a report
           that silently lacks a column is the hardest kind of thing to debug
           from the outside. */
        scope: field.scope || null,
      })),
    })),
    curl: `# The token goes in the environment, not in the command: a key typed into a\n`
      + `# command line is a key in the shell history and in every screenshot of it.\n`
      + `export FORGE_API_TOKEN='<your-key>'\n\n`
      + `# What this key may call, straight from the server:\n`
      + `curl -sS -H "Authorization: Bearer $FORGE_API_TOKEN" "${url}/api/v1"\n\n`
      + `# And a dataset:\n`
      + `curl -sS -H "Authorization: Bearer $FORGE_API_TOKEN" \\\n`
      + `  "${url}/api/v1/assets?limit=100&updated_since=2026-01-01T00:00:00Z"`,
    /* POWERSHELL, FOR A STUDIO ON WINDOWS — the same shape as the curl above and
       for the same reason: the key is put in the environment on its own line,
       with <your-key> as the placeholder, and the request lines never contain
       it. Invoke-RestMethod parses the JSON, so $r.data is a usable array. */
    powershell: [
      '# Paste the key here once. It stays out of the request lines below, so a',
      '# screenshot of the commands does not carry it.',
      "$env:FORGE_API_TOKEN = '<your-key>'",
      '$headers = @{ Authorization = \"Bearer $env:FORGE_API_TOKEN\" }',
      '',
      '# What this key may call:',
      `Invoke-RestMethod -Uri "${url}/api/v1" -Headers $headers | ConvertTo-Json -Depth 6`,
      '',
      '# A dataset, and the first row of it:',
      `$r = Invoke-RestMethod -Uri "${url}/api/v1/assets?limit=100" -Headers $headers`,
      '\"$($r.count) rows, next_cursor = $($r.next_cursor)\"',
      '$r.data[0]',
      '',
      '# If this host strips the Authorization header, send the key the other way:',
      `# Invoke-RestMethod -Uri "${url}/api/v1/ping" -Headers @{ 'X-API-Key' = $env:FORGE_API_TOKEN }`,
    ].join('\n'),
    /* POWER QUERY, READING THE TOKEN FROM A PARAMETER. Written to page through
       with the cursor rather than to fetch one page, because a report built on
       one page of 500 is a report that quietly stops being complete. */
    powerQuery: [
      '// In Power BI or Excel: Home > Transform data > Manage Parameters',
      '// Add a text parameter named ForgeToken and paste the token into it there,',
      '// NOT into this query. Then: New Source > Blank Query > Advanced Editor.',
      'let',
      `    BaseUrl = "${url}/api/v1",`,
      '    Dataset = "assets",',
      '    GetPage = (cursor as nullable text) as record =>',
      '        let',
      '            Query = [ limit = "1000" ] & (if cursor = null then [] else [ cursor = cursor ]),',
      '            Response = Json.Document(Web.Contents(BaseUrl, [',
      '                RelativePath = Dataset,',
      '                Query = Query,',
      '                Headers = [ #"Authorization" = "Bearer " & ForgeToken ]',
      '            ]))',
      '        in',
      '            Response,',
      '    Pages = List.Generate(',
      '        () => GetPage(null),',
      '        (page) => page <> null,',
      '        (page) => if page[next_cursor] = null then null else GetPage(page[next_cursor])',
      '    ),',
      '    Rows = List.Combine(List.Transform(Pages, each _[data])),',
      '    Table = Table.FromRecords(Rows)',
      'in',
      '    Table',
    ].join('\n'),
  };
}

module.exports = router;
module.exports.docs = docs;
