/* BUILDING AND RUNNING A DATASET'S QUERY, from the registry and nothing else.
 *
 * ===========================================================================
 * EVERY VALUE IS BOUND. Not one filter value, date, limit or cursor key is
 * interpolated into SQL anywhere in this file. The only strings that reach the
 * query text are the registry's own — its `from`, its field expressions and its
 * filter clauses — which are source code, not input. A filter the caller sends
 * is matched BY NAME against the registry's declared list and its value is
 * pushed as a parameter; a name that is not declared is a 400 before any SQL
 * exists.
 *
 * That is why the injection fuzz in tests/api-filters.test.js can only ever
 * produce a 400 or an empty page: there is no path from a query parameter to
 * the text of a statement.
 *
 * ===========================================================================
 * DATES ARE THE STUDIO'S, AND THE DATABASE DOES THE CONVERTING.
 *
 * `from` and `to` are plain calendar dates in the studio's timezone (IST,
 * +05:30) and are INCLUSIVE at both ends. A DATE column is already a studio
 * calendar date and is compared directly; a DATETIME column is shifted by the
 * registry's IST_DATE() before comparison, in SQL, so the answer does not
 * depend on the server's clock being set to anything in particular. A server
 * in UTC and a server in IST return the same rows for the same `from`, which
 * is the whole point and is what tests/api-dates.test.js runs under TZ=UTC and
 * TZ=Asia/Kolkata to prove.
 */
const registry = require('./api-registry');
const cursors = require('./api-cursor');

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 5000;
/* HOW LONG ONE PAGE MAY SPEND IN THE DATABASE. Shared hosting: a query that
   runs for a minute is one nobody else's request gets served during. MariaDB
   10.11 honours max_statement_time per session, in seconds. */
const QUERY_TIMEOUT_SECONDS = 20;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

/* ===========================================================================
 * VALIDATING THE QUERY STRING.
 *
 * Returns { ok, value } or { ok: false, status, error, field }. Every refusal
 * is a 400 naming the parameter, because a reporting tool is configured by a
 * person who needs to know which box to fix.
 */
function parseQuery(dataset, query = {}, { scopes = [] } = {}) {
  const out = { filters: {}, limit: DEFAULT_LIMIT, format: 'json' };

  /* THE TOKEN MUST NOT BE IN THE URL, and this is where that is enforced for
     the query string as a whole rather than for one parameter name. A URL is
     logged by proxies, kept in shell history and pasted into tickets; a token
     that travelled in one is a token to rotate. Refused loudly rather than
     ignored, because a caller who put it there believes it is working. */
  for (const key of ['token', 'access_token', 'api_key', 'apikey', 'authorization', 'bearer']) {
    if (Object.prototype.hasOwnProperty.call(query, key)) {
      return {
        ok: false, status: 401, field: key,
        error: 'Send the token in the Authorization header, never in the URL. A URL is logged by '
          + 'proxies and kept in shell history, so a token that has been in one should be rotated.',
      };
    }
  }

  const declared = new Map((dataset.filters || []).map((f) => [f.name, f]));
  const reserved = new Set(['limit', 'cursor', 'updated_since', 'from', 'to', 'format']);

  for (const key of Object.keys(query)) {
    if (reserved.has(key)) continue;
    if (!declared.has(key)) {
      return {
        ok: false, status: 400, field: key,
        error: `This dataset has no filter called "${key}". It takes: `
          + `${[...declared.keys(), ...reserved].sort().join(', ')}.`,
      };
    }
    const filter = declared.get(key);
    const raw = query[key];
    if (Array.isArray(raw)) {
      return { ok: false, status: 400, field: key, error: `Give "${key}" once, not several times.` };
    }
    const value = String(raw === undefined || raw === null ? '' : raw);
    if (!value.length) continue;
    if (value.length > 191) {
      return { ok: false, status: 400, field: key, error: `"${key}" is too long.` };
    }
    if (filter.type === 'boolean') {
      if (!['0', '1', 'true', 'false'].includes(value.toLowerCase())) {
        return { ok: false, status: 400, field: key, error: `"${key}" is true or false.` };
      }
      out.filters[key] = ['1', 'true'].includes(value.toLowerCase()) ? 1 : 0;
      continue;
    }
    out.filters[key] = value;
  }

  if (query.limit !== undefined && query.limit !== '') {
    const n = Number(query.limit);
    if (!Number.isInteger(n) || n < 1) {
      return { ok: false, status: 400, field: 'limit', error: 'limit is a whole number of rows, at least 1.' };
    }
    if (n > MAX_LIMIT) {
      return {
        ok: false, status: 400, field: 'limit',
        error: `limit is at most ${MAX_LIMIT} rows. Page through with the next_cursor instead.`,
      };
    }
    out.limit = n;
  }

  if (query.updated_since !== undefined && query.updated_since !== '') {
    if (!dataset.updatedColumn) {
      return {
        ok: false, status: 400, field: 'updated_since',
        error: `The ${dataset.name} dataset has no "when did this row change" column: a row here `
          + 'is derived from several others, so there is nothing that moves when it does. Use '
          + 'from and to instead.',
      };
    }
    const value = String(query.updated_since);
    if (!TIMESTAMP_RE.test(value)) {
      return {
        ok: false, status: 400, field: 'updated_since',
        error: 'updated_since is an ISO-8601 timestamp, for example 2026-01-31T00:00:00Z.',
      };
    }
    const parsed = new Date(value.includes('T') || value.includes(' ') ? value : `${value}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime())) {
      return { ok: false, status: 400, field: 'updated_since', error: 'updated_since is not a real time.' };
    }
    /* HELD AS UTC 'YYYY-MM-DD HH:MM:SS', because the DATETIME columns it is
       compared against hold UTC. Converting here rather than in SQL means the
       caller's offset is honoured exactly once. */
    out.updatedSince = parsed.toISOString().slice(0, 19).replace('T', ' ');
  }

  for (const key of ['from', 'to']) {
    if (query[key] === undefined || query[key] === '') continue;
    if (!dataset.dateColumn) {
      return {
        ok: false, status: 400, field: key,
        error: `The ${dataset.name} dataset has no date to range over. Use updated_since instead.`,
      };
    }
    const value = String(query[key]);
    if (!DATE_RE.test(value)) {
      return { ok: false, status: 400, field: key, error: `${key} is a plain date, YYYY-MM-DD, in the studio's timezone.` };
    }
    out[key] = value;
  }
  if (out.from && out.to && out.from > out.to) {
    return { ok: false, status: 400, field: 'to', error: '"to" is before "from".' };
  }

  const format = String(query.format || '').toLowerCase();
  if (format && !['json', 'csv'].includes(format)) {
    return { ok: false, status: 400, field: 'format', error: 'format is json or csv.' };
  }
  if (format) out.format = format;

  if (query.cursor !== undefined && query.cursor !== '') {
    const decoded = cursors.decode(query.cursor, { dataset: dataset.name, filters: cursorFilters(out) });
    if (!decoded.ok) return { ok: false, status: 400, field: 'cursor', error: decoded.error };
    out.after = decoded.key;
  }

  out.fields = registry.fieldsFor(dataset, scopes);
  return { ok: true, value: out };
}

/* WHAT A CURSOR IS BOUND TO: everything that changes which rows match, and
   nothing that does not. See the note in src/api-cursor.js. */
const cursorFilters = (parsed) => ({
  ...parsed.filters,
  ...(parsed.updatedSince ? { updated_since: parsed.updatedSince } : {}),
  ...(parsed.from ? { from: parsed.from } : {}),
  ...(parsed.to ? { to: parsed.to } : {}),
});

/* ===========================================================================
 * BUILDING THE STATEMENT.
 */
function build(dataset, parsed, { projectIds = null } = {}) {
  const params = [];
  const bind = (value) => { params.push(value); return `$${params.length}`; };

  const where = [...(dataset.where || [])];
  /* GROUPED DATASETS HAVE TWO PLACES A CLAUSE CAN GO, and which one is not a
     style choice: a condition on a row's own column is a WHERE and narrows
     what is grouped, while a condition on an AGGREGATE of the group is a
     HAVING and cannot be evaluated until the group exists. Putting the second
     in WHERE is a SQL error; putting the first in HAVING groups rows it then
     throws away, which on shared hosting is the difference between an index
     scan and a table scan. */
  const having = [];

  if (projectIds && projectIds.length) {
    /* THE RESTRICTION'S OWN CLAUSE, FROM THE REGISTRY, with the project list
       bound. `:projects` is the registry's placeholder for it — a marker in
       source code, replaced by a bound parameter here, never by a value. */
    where.push(dataset.projectRestriction.replace(':projects', bind(projectIds)));
  }

  for (const filter of dataset.filters || []) {
    if (!filter.sql) continue;
    const value = parsed.filters[filter.name];
    if (value === undefined) continue;
    where.push(filter.sql.replace('?', bind(value)));
  }

  if (parsed.updatedSince) {
    const clause = `${dataset.updatedColumn} >= ${bind(parsed.updatedSince)}`;
    (dataset.updatedIsAggregate ? having : where).push(clause);
  }

  if (parsed.from || parsed.to) {
    /* THE COLUMN AS A STUDIO CALENDAR DATE. A DATE column already is one; a
       DATETIME holds UTC and is shifted in SQL, so the answer does not depend
       on the server's own timezone. */
    const asDate = dataset.dateIsTimestamp
      ? registry.IST_DATE(dataset.dateColumn)
      : dataset.dateColumn;
    if (parsed.from) where.push(`${asDate} >= ${bind(parsed.from)}`);
    if (parsed.to) where.push(`${asDate} <= ${bind(parsed.to)}`);
  }

  /* THE KEYSET BOUNDARY. One clause — `key > the last key of the previous
     page` — ordered by that same key, which is what makes a walk neither
     repeat nor skip a row while the table changes underneath it. On a grouped
     dataset the key is built from the grouping columns, so it is a HAVING. */
  if (parsed.after !== undefined) {
    const clause = `${dataset.key} > ${bind(parsed.after)}`;
    (dataset.groupBy ? having : where).push(clause);
  }

  /* A FIELD'S EXPRESSION MAY BE DEFERRED (Prompt 85). Most are plain strings
     written once in the registry; a few must be built per request, because
     what they measure is a studio setting a Super Admin can move while the
     process runs. A string frozen at require time would make this API the one
     reader that kept answering with yesterday's definition. */
  const selected = parsed.fields
    .filter((field) => field.sql)
    .map((field) => `${typeof field.sql === 'function' ? field.sql() : field.sql} `
      + `AS \`${field.name}\``);
  /* THE KEY IS ALWAYS SELECTED, under a reserved name, even when it is not an
     allowlisted field — the next cursor is built from it. `__key` cannot
     collide with a field name because the serialiser only ever emits names
     from the allowlist. */
  selected.push(`${dataset.key} AS \`__key\``);

  const sql = [
    `SELECT ${selected.join(',\n       ')}`,
    dataset.from,
    where.length ? `WHERE ${where.join('\n    AND ')}` : '',
    dataset.groupBy ? `GROUP BY ${dataset.groupBy}` : '',
    having.length ? `HAVING ${having.join('\n    AND ')}` : '',
    `ORDER BY ${dataset.key} ASC`,
    /* ONE MORE THAN ASKED FOR, so "is there another page" is answered by the
       rows themselves rather than by a second COUNT over the same WHERE. */
    `LIMIT ${Number(parsed.limit) + 1}`,
  ].filter(Boolean).join('\n  ');

  return { sql, params };
}

module.exports = {
  DEFAULT_LIMIT, MAX_LIMIT, QUERY_TIMEOUT_SECONDS,
  parseQuery, build, cursorFilters, DATE_RE, TIMESTAMP_RE,
};
