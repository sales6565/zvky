/* GET /api/v1/... — the read-only Reporting API's routes.
 *
 * ===========================================================================
 * THERE IS ONE HANDLER, NOT ELEVEN.
 *
 * Every dataset is served by the same function, parameterised by its registry
 * entry. That is not brevity for its own sake: eleven handlers would be eleven
 * places to forget the scope check, eleven places to forget the project
 * restriction, and eleven places where a `SELECT *` could creep in. One
 * handler means the checks happen once, in an order a reader can verify, for
 * every dataset that exists now or is added later.
 *
 * ===========================================================================
 * THE ORDER OF THE CHECKS IN THE HANDLER, each refusing before the next could
 * matter:
 *
 *   1. the dataset exists        404 — and the 404 lists what does exist,
 *                                because the commonest cause is a typo.
 *   2. the client holds its scope 403, naming the scope to add.
 *   3. the restriction is possible 403 if the client is project-restricted and
 *                                this dataset cannot be narrowed to a project.
 *                                Never served unfiltered, never served empty.
 *   4. the query parses          400, naming the parameter.
 *   5. the rows                  with a statement timeout and a bounded page.
 *
 * ===========================================================================
 * EVERY RESPONSE IS STREAMED AND EVERY CALL IS LOGGED, including the refusals.
 * The log line is written on `finish`, so it carries the status actually sent
 * and never delays the response.
 */
const { asyncRouter } = require('../async-router');
const db = require('../db');
const registry = require('../api-registry');
const query = require('../api-query');
const serialise = require('../api-serialise');
const cursors = require('../api-cursor');
const custom = require('../api-custom');
const referenceData = require('../reference-data');
const clients = require('../api-clients');

const router = asyncRouter();

/* ===========================================================================
 * GET /api/v1/ping — "is my token working, and what may it do".
 *
 * The first call any integration makes, and the one to point somebody at when
 * a report will not connect: it proves the address, the switch, the token, the
 * expiry and the address list in one request, without reading any studio data
 * at all. The same reasoning the Dev & QA integration's own first endpoint was
 * built on.
 */
/* ===========================================================================
 * GET /api/v1 (and /api/v1/) — what this key can do.
 *
 * WHY IT DID NOT EXIST, and why the absence mattered more than it looks.
 * Nothing matched `/` in this router, so the request fell to the catch-all
 * below. That answered honestly — "There is nothing at that path", with the
 * dataset list in it — but only once a key had got past the auth middleware.
 * With the studio switch OFF, which is how Prompt 80 ships, every path here
 * answers {"error":"Not found.","code":"not_found"} instead, and that is
 * indistinguishable from nothing being deployed. The owner read it as a broken
 * API. The switch was off.
 *
 * THE LIST IS GENERATED FROM THE ROUTER'S OWN STACK, not written out. Express
 * records every path registered on a router; this reads them back and names
 * them, so a route added without a line here appears by itself, and
 * tests/api-root.test.js fails if one somehow does not. A hand-kept list is a
 * second description of the API, and this file already argues against those
 * for the OpenAPI spec.
 *
 * SCOPED TO THE KEY. The dataset routes a client has no scope for are left out
 * — not as a security measure, since asking for one answers 403 either way,
 * but because a discovery endpoint listing things the caller cannot call is a
 * worse answer than one listing what it can.
 */
function literalPaths() {
  /* The router's own registered paths, minus the parameterised dataset route
     (expanded per dataset below) and minus middleware with no path of its
     own. Read at request time rather than at load, because a route registered
     after this file's top-level code would be invisible otherwise. */
  const out = [];
  for (const layer of router.stack) {
    if (!layer.route || !layer.route.path) continue;
    const path = String(layer.route.path);
    if (path.includes(':')) continue;
    if (!out.includes(path)) out.push(path);
  }
  return out;
}

const ROOT_DESCRIPTIONS = {
  '/': 'This list: what this key may call, and the server\'s time.',
  '/ping': 'Check the key works. Returns the client name, its scopes, how much '
    + 'of the rate limit is left and when the key expires. No data.',
  '/openapi.json': 'The OpenAPI 3.0 description of every dataset and field, '
    + 'generated from the same registry the data routes read.',
};

/* WHAT THIS KEY CAN REACH — its scopes, minus the datasets a project-restricted
   client cannot be restricted to. The root, the spec and the unknown-dataset
   refusal all answer from this one predicate: each of them names datasets back
   to a caller, and a list that was right in two of the three and a directory of
   everything in the third is how an unscoped list gets out. */
const reachableFor = (client) => registry.DATASETS
  .filter((d) => client.scopes.includes(d.scope))
  .filter((d) => !(client.projectIds.length && !registry.restrictable(d)));

async function rootPayload(req) {
  const client = req.apiClient;
  const reachable = reachableFor(client);

  const endpoints = literalPaths().map((path) => ({
    path: `/api/v1${path === '/' ? '' : path}`,
    description: ROOT_DESCRIPTIONS[path] || 'No description recorded.',
    /* null, not omitted: "this endpoint needs no scope" is an answer, and a
       missing key reads as "we did not say". */
    scope: null,
  }));
  for (const d of reachable) {
    endpoints.push({
      path: `/api/v1/${d.name}`,
      description: d.describe || `The ${d.name} dataset.`,
      scope: d.scope,
    });
  }

  return {
    name: 'Forge Reporting API',
    version: `1.${serialise.SCHEMA_VERSION}`,
    time: new Date().toISOString(),
    /* THE CLIENT, NEVER THE KEY. Not the token, not a prefix of it, not a hash
       — the name and the scopes are what a caller needs to confirm it is using
       the credential it thinks it is. */
    client: { name: client.name, scopes: client.scopes },
    /* WHICH HEADER THIS REQUEST ARRIVED WITH, so a tool that set both, or that
       is on a host which strips Authorization, can see what actually got
       through rather than inferring it from a 401. */
    authenticated_via: req.apiKeyVia || null,
    endpoints,
    /* The two headers, so a tool that cannot send one knows about the other
       without reading the README. */
    authentication: {
      headers: ['Authorization: Bearer <your-key>', 'X-API-Key: <your-key>'],
      note: 'Either header works. If both are sent, Authorization wins.',
    },
  };
}

router.get('/', async (req, res) => { res.json(await rootPayload(req)); });

router.get('/ping', async (req, res) => {
  const client = req.apiClient;
  res.json({
    ok: true,
    /* THE SERVER'S OWN CLOCK, in UTC (Prompt 87). A reporting tool comparing
       its machine's time with the studio's is the commonest cause of an
       incremental pull that silently misses a row, and this is the cheapest
       place to let it check. */
    time: new Date().toISOString(),
    client: client.name,
    scopes: client.scopes,
    /* WHICH DATASETS THOSE SCOPES ACTUALLY REACH, resolved rather than left for
       the caller to work out: a scope list is not a dataset list once
       users.contact is in it, and a restricted client cannot reach some of
       them at all. */
    datasets: registry.DATASETS
      .filter((d) => client.scopes.includes(d.scope))
      .filter((d) => !(client.projectIds.length && !registry.restrictable(d)))
      .map((d) => d.name),
    project_restricted: client.projectIds.length > 0,
    projects: client.projectIds.length,
    expires_at: client.expiresAt,
    /* AND A WARNING WHILE THE OLD TOKEN IS STILL BEING USED, which is the one
       thing a studio mid-rotation needs to know and cannot see from anywhere
       else: a tool that has not been updated goes on working silently until the
       grace window closes, and then stops at a moment nobody chose. */
    using_previous_token: Boolean(client.usedPreviousToken),
    rate_limit: {
      per_minute: req.apiRateHeadroom.limit,
      remaining: req.apiRateHeadroom.remaining,
      reset_seconds: req.apiRateHeadroom.resetSeconds,
    },
  });
});

/* ===========================================================================
 * GET /api/v1/openapi.json — the spec, generated from the registry.
 *
 * REQUIRES A VALID TOKEN, like every other route here. A public spec would
 * publish the shape of a studio's data to anybody who found the URL, and the
 * tools that consume a spec are the same tools that hold a token.
 *
 * GENERATED, NOT WRITTEN. A hand-maintained spec is a second description of
 * the API that drifts from the first; tests/api-registry.test.js asserts that
 * the spec, the docs panel and the routes name identical datasets and fields.
 */
router.get('/openapi.json', async (req, res) => {
  const client = req.apiClient;
  const base = String(process.env.APP_URL || '').replace(/\/+$/, '');
  const paths = {};

  const visible = registry.DATASETS
    .filter((d) => client.scopes.includes(d.scope))
    .filter((d) => !(client.projectIds.length && !registry.restrictable(d)));

  for (const dataset of visible) {
    const fields = registry.fieldsFor(dataset, client.scopes);
    paths[`/${dataset.name}`] = {
      get: {
        summary: dataset.describe,
        operationId: `get_${dataset.name}`,
        parameters: [
          ...commonParameters(dataset),
          ...(dataset.filters || []).map((f) => ({
            name: f.name, in: 'query', required: false,
            description: f.describe,
            schema: { type: f.type === 'number' ? 'integer' : 'string' },
          })),
        ],
        responses: {
          200: {
            description: 'A page of rows.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    dataset: { type: 'string' },
                    schema_version: { type: 'integer' },
                    generated_at: { type: 'string', format: 'date-time' },
                    count: { type: 'integer' },
                    next_cursor: { type: 'string', nullable: true },
                    data: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: Object.fromEntries(fields.map((f) => [f.name, {
                          type: f.type === 'number' ? 'number'
                            : (f.type === 'boolean' ? 'boolean' : 'string'),
                          ...(f.type === 'date' ? { format: 'date' } : {}),
                          ...(f.type === 'timestamp' ? { format: 'date-time' } : {}),
                          nullable: true,
                          description: f.describe,
                        }])),
                      },
                    },
                  },
                },
              },
              'text/csv': { schema: { type: 'string' } },
            },
          },
          400: { description: 'A parameter is not valid. The body names it.' },
          401: { description: 'The token is not usable.' },
          403: { description: 'This client does not hold that dataset\'s scope.' },
          429: { description: 'Rate or concurrency limit.' },
        },
      },
    };
  }

  /* GZIPPED LIKE A DATASET PAGE, and for the same reason: with eleven datasets
     and their fields this document is the second-largest body the API serves.
     res.json() would send it plain, so it is written through the sink. */
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const out = serialise.sinkFor(req, res);
  out.end(JSON.stringify({
    openapi: '3.0.3',
    info: {
      title: 'Forge Reporting API',
      version: `1.${serialise.SCHEMA_VERSION}`,
      description: 'Read-only access to this studio\'s own data, for reporting. GET only. Dates '
        + 'without a time are plain calendar dates in the studio\'s timezone; timestamps are UTC '
        + 'ISO-8601. Page with next_cursor, never with an offset.',
    },
    servers: base ? [{ url: `${base}/api/v1` }] : [{ url: '/api/v1' }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', description: 'The client\'s token.' },
      },
    },
    security: [{ bearerAuth: [] }],
    paths,
  }));
});

function commonParameters(dataset) {
  const list = [
    { name: 'limit', in: 'query', required: false,
      description: `Rows per page. Default ${query.DEFAULT_LIMIT}, maximum ${query.MAX_LIMIT}.`,
      schema: { type: 'integer', default: query.DEFAULT_LIMIT, maximum: query.MAX_LIMIT } },
    { name: 'cursor', in: 'query', required: false,
      description: 'The next_cursor from the previous page. Opaque — pass it back unchanged.',
      schema: { type: 'string' } },
    { name: 'format', in: 'query', required: false,
      description: 'json (default) or csv. Accept: text/csv does the same.',
      schema: { type: 'string', enum: ['json', 'csv'] } },
  ];
  if (dataset.updatedColumn) {
    list.push({ name: 'updated_since', in: 'query', required: false,
      description: 'Only rows changed at or after this UTC timestamp, for incremental pulls.',
      schema: { type: 'string', format: 'date-time' } });
  }
  if (dataset.dateColumn) {
    list.push(
      { name: 'from', in: 'query', required: false,
        description: 'Earliest date, inclusive. A plain date in the studio\'s timezone.',
        schema: { type: 'string', format: 'date' } },
      { name: 'to', in: 'query', required: false,
        description: 'Latest date, inclusive. A plain date in the studio\'s timezone.',
        schema: { type: 'string', format: 'date' } }
    );
  }
  return list;
}

/* ===========================================================================
 * GET /api/v1/<dataset>
 */
router.get('/:dataset', async (req, res) => {
  const client = req.apiClient;
  const name = String(req.params.dataset || '');

  /* THE ROUTE DOES NOT WRITE THE LOG LINE. src/middleware/api-auth.js writes
     exactly one, from the response's own `finish`, for every authenticated
     call — so /ping and /openapi.json are logged too and a route added later
     cannot forget. All this does is hand that writer the two things only the
     route knows. */
  req.apiLog.dataset = name;
  const noteRows = (n) => { req.apiLog.rows = n; };

  /* 1. THE DATASET EXISTS, and the 404 says what does. */
  const dataset = registry.get(name);
  if (!dataset) {
    /* THE DATASETS THIS KEY MAY CALL, not every dataset that exists. The root
       and the spec both scope their lists on purpose — "one list for every key
       would be a directory of what exists" — and this refusal was handing that
       directory to anybody with any valid key, which is the common path for a
       mistyped name. */
    return res.status(404).json({
      error: `There is no dataset called "${name}".`,
      code: 'unknown_dataset',
      datasets: reachableFor(client).map((d) => d.name),
      hint: 'GET /api/v1 lists the endpoints available to your key.',
    });
  }

  /* 2. THE SCOPE. */
  if (!client.scopes.includes(dataset.scope)) {
    return res.status(403).json({
      error: `This client does not have the "${dataset.scope}" scope.`,
      code: 'missing_scope',
      scope: dataset.scope,
    });
  }

  /* 3. THE RESTRICTION. Refused with the reason, never served unfiltered and
        never served empty — see the note in src/api-registry.js. */
  const restricted = client.projectIds.length > 0;
  if (restricted && !registry.restrictable(dataset)) {
    return res.status(403).json({
      error: `The "${dataset.name}" dataset cannot be narrowed to particular projects — it is `
        + 'about people or about the studio rather than about work — so a client restricted to '
        + 'projects is not given it. Ask for an unrestricted client if a report needs it.',
      code: 'not_restrictable',
    });
  }

  /* 4. THE QUERY. */
  const parsed = query.parseQuery(dataset, req.query, { scopes: client.scopes });
  if (!parsed.ok) {
    return res.status(parsed.status).json({
      error: parsed.error, code: 'bad_request', field: parsed.field,
    });
  }
  const want = parsed.value;

  /* 5. THE ROWS.
   *
   * A STATEMENT TIMEOUT ON ITS OWN CONNECTION, which is what "consistent
   * snapshot per page and a query timeout" needs: max_statement_time is a
   * session variable, so setting it on the pool would change it for the whole
   * application. One connection, set, used, released.
   *
   * InnoDB's REPEATABLE READ gives the page its snapshot for free — every
   * statement in one transaction sees the database as of the first read — which
   * is what stops a page that runs two queries (the rows, then a lookup) from
   * mixing two moments. */
  const conn = await db.connect();
  let rows = [];
  try {
    await conn.query(`SET SESSION max_statement_time = ${Number(query.QUERY_TIMEOUT_SECONDS)}`)
      .catch(() => { /* an older MariaDB without it still answers, just without the cap */ });
    await conn.query('START TRANSACTION READ ONLY').catch(() => {});

    if (dataset.custom) {
      const handler = custom.HANDLERS[dataset.custom];
      const result = await handler(conn, dataset, want, {
        projectIds: restricted ? client.projectIds : null,
      });
      if (result.error) {
        await conn.query('ROLLBACK').catch(() => {});
        return res.status(result.error.status).json({
          error: result.error.error, code: 'bad_request', field: result.error.field,
        });
      }
      rows = result.rows;
    } else {
      const built = query.build(dataset, want, {
        projectIds: restricted ? client.projectIds : null,
      });
      const out = await conn.query(built.sql, built.params);
      rows = out.rows;
    }
    await conn.query('COMMIT').catch(() => {});
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    /* A UNIFORM ERROR BODY THAT REVEALS NOTHING. A timeout, a missing table and
       a syntax fault all read the same to the caller; the detail goes to the
       server's own log, where the studio can see it. */
    // eslint-disable-next-line no-console
    console.warn(`[api] ${name} failed: ${err.sqlMessage || err.message}`);
    const timedOut = /max_statement_time|Query execution was interrupted/i.test(
      (err && (err.sqlMessage || err.message)) || ''
    );
    return res.status(timedOut ? 504 : 500).json(timedOut
      ? { error: 'That request took too long. Ask for a shorter period or a smaller limit.',
        code: 'timeout' }
      : { error: 'That request could not be completed.', code: 'server_error' });
  } finally {
    conn.release();
  }

  /* THE EXTRA ROW IS THE "IS THERE MORE" ANSWER, not a row to send. */
  const hasMore = rows.length > want.limit;
  const page = hasMore ? rows.slice(0, want.limit) : rows;

  /* THE DATASET'S OWN POST-PROCESSING, where a value comes from a shared
     function rather than from SQL. */
  if (dataset.transform) {
    dataset.transform(page, { disciplines: referenceData.categoryDisciplines() });
  }

  const nextCursor = hasMore && page.length
    ? cursors.encode({
      dataset: dataset.name,
      filters: query.cursorFilters(want),
      key: page[page.length - 1].__key,
    })
    : null;

  const wantsCsv = want.format === 'csv'
    || /text\/csv/i.test(String(req.get('accept') || ''));
  const generatedAt = new Date().toISOString();

  res.setHeader('X-Schema-Version', String(serialise.SCHEMA_VERSION));

  if (wantsCsv) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition',
      `attachment; filename="${dataset.name}-${generatedAt.slice(0, 10)}.csv"`);
    /* THE CURSOR TRAVELS IN A HEADER FOR CSV, because a CSV body has nowhere to
       put it and a trailing comment line would corrupt the file for every
       parser. Named so a caller paging in CSV can find it. */
    if (nextCursor) res.setHeader('X-Next-Cursor', nextCursor);
    /* EVERY HEADER IS SET BEFORE THE SINK EXISTS, because asking for the sink
       can add Content-Encoding and the first write sends them all. */
    const out = serialise.sinkFor(req, res);
    out.write(serialise.CSV_BOM);
    out.write(serialise.csvLine(want.fields.map((f) => f.name)));
    for (const row of page) {
      const shaped = serialise.rowFor(want.fields, row);
      out.write(serialise.csvLine(want.fields.map((f) => shaped[f.name])));
    }
    out.end();
  } else {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const out = serialise.sinkFor(req, res);
    serialise.startJson(out, { dataset: dataset.name, generatedAt });
    let first = true;
    for (const row of page) {
      if (!first) out.write(',');
      first = false;
      out.write(JSON.stringify(serialise.rowFor(want.fields, row)));
    }
    serialise.endJson(out, { nextCursor, count: page.length });
    out.end();
  }

  noteRows(page.length);
  return undefined;
});

/* ANY OTHER PATH UNDER /api/v1. A 404 that lists the datasets, for the same
   reason the dataset 404 does: the commonest cause is a typo in a URL somebody
   typed into a reporting tool. */
router.use((req, res) => {
  res.status(404).json({
    error: 'There is nothing at that path.',
    code: 'not_found',
    /* THE HINT POINTS AT THE ROOT (Prompt 87) rather than repeating a list that
       is now generated there and scoped to the caller's own key. The dataset
       names stay because a typo in a dataset name is the commonest cause of
       reaching here and the answer is one line away. */
    hint: 'GET /api/v1 lists the endpoints available to your key.',
    datasets: registry.NAMES,
  });
});

module.exports = router;
module.exports.commonParameters = commonParameters;
