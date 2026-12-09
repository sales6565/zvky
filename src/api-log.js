/* THE REPORTING API'S USAGE LOG.
 *
 * ===========================================================================
 * WHAT IT RECORDS AND WHAT IT MUST NEVER RECORD.
 *
 * RECORDS: that a pull happened. Which client, which dataset, the status, how
 * many rows went out, how long it took, from which address, when. That is
 * enough to answer every question a studio has about this surface — who is
 * using it, how much, from where, and whether something is failing — and to
 * notice a token being used at an hour or from an address nobody expected.
 *
 * NEVER RECORDS: the token, and the data. Not a prefix of the token, not a
 * hash of it, not one row of what was returned. Two reasons, both worth
 * stating:
 *
 *   A TOKEN IN A LOG IS A CREDENTIAL IN A SECOND PLACE. The whole design keeps
 *     exactly one derived copy of it, in one column, which cannot be reversed.
 *     A log line holding it would undo that for the benefit of nobody.
 *   ROW CONTENT IN A LOG IS A SECOND COPY OF THE STUDIO'S DATA, with a
 *     different retention, a different access rule and no allowlist. The
 *     allowlist in src/api-registry.js is what decides who may see what; a log
 *     that quoted responses would route around it.
 *
 * ===========================================================================
 * THE QUERY STRING IS SANITISED, NOT STORED.
 *
 * Kept: the names the registry declares, with their values. Dropped: anything
 * else — which is precisely where a token would be if somebody put one in the
 * URL. src/api-query.js refuses such a request with a 401, and this makes sure
 * that the refusal itself does not write the thing it refused into the log.
 *
 * ===========================================================================
 * 90 DAYS, pruned by a sweep in the same shape as every other sweep in this
 * application: a pass now, then a timer, unref'd so a stopped server is not
 * held open by it, and a missing table treated as nothing to do rather than as
 * a failure. See src/integration-idempotency.js, which this follows.
 */
const registry = require('./api-registry');
const notifications = require('./notifications');
const rolePermissions = require('./role-permissions');

const RETENTION_DAYS = 90;
const SWEEP_HOURS = 24;
const QUERY_MAX = 480;

const unavailable = (err) => /doesn't exist|no such table|Unknown column/i.test(
  (err && (err.sqlMessage || err.message)) || ''
);

/* THE ALLOWED PARAMETER NAMES, generated from the registry plus the shared
   ones, so a filter added to a dataset is loggable without anybody editing
   this file and a name that is not a filter cannot be logged at all. */
function allowedKeys() {
  const keys = new Set(['limit', 'cursor', 'updated_since', 'from', 'to', 'format']);
  for (const dataset of registry.DATASETS) {
    for (const filter of dataset.filters || []) keys.add(filter.name);
  }
  return keys;
}
let KEYS = null;

/* ONE SANITISED QUERY STRING.
 *
 * Values are truncated and stripped of anything that is not plainly a value:
 * an id, a date, a status, a cursor. A filter value is at most 191 characters
 * by the time it reaches here (src/api-query.js refuses longer), and the whole
 * string is capped at the column's width.
 */
function sanitiseQuery(query) {
  if (!query || typeof query !== 'object') return null;
  if (!KEYS) KEYS = allowedKeys();
  const parts = [];
  for (const key of Object.keys(query).sort()) {
    if (!KEYS.has(key)) continue;
    const raw = Array.isArray(query[key]) ? query[key][0] : query[key];
    const value = String(raw === undefined || raw === null ? '' : raw).slice(0, 64)
      .replace(/[^\w.:+-]/g, '');
    parts.push(`${key}=${value}`);
  }
  const text = parts.join('&');
  return text.length ? text.slice(0, QUERY_MAX) : null;
}

/* WRITE ONE LINE. Never throws and never awaited on the request path by
   anything that matters: a log that can fail a read is a log that takes the
   API down. An unmigrated deployment writes nothing and says nothing. */
async function write(db, {
  client_id = null, client_name = null, dataset = null, query = null,
  status, rows_returned = null, duration_ms = null, ip = null,
} = {}) {
  try {
    await db.query(
      `INSERT INTO api_call_log
         (client_id, client_name, dataset, query, status, rows_returned, duration_ms, ip)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [client_id, client_name, dataset,
        typeof query === 'string' ? query.slice(0, QUERY_MAX) : sanitiseQuery(query),
        Number(status) || 0,
        rows_returned === null ? null : Number(rows_returned),
        duration_ms === null ? null : Number(duration_ms),
        ip ? String(ip).slice(0, 45) : null]
    );
  } catch (err) {
    if (!unavailable(err)) {
      /* Logged to the console rather than thrown, for the reason above. A
         studio whose log table is broken should still get its reports. */
      // eslint-disable-next-line no-console
      console.warn(`[api] call log write failed: ${err.sqlMessage || err.message}`);
    }
  }
}

/* THE LIST A STUDIO READS, newest first, with its own explicit field list —
   same discipline as the datasets, for the same reason. */
async function list(db, { limit = 100, clientId = null } = {}) {
  const capped = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const params = [];
  const where = [];
  if (clientId) { params.push(clientId); where.push(`client_id = $${params.length}`); }
  const { rows } = await db.query(
    `SELECT id, DATE_FORMAT(at, '%Y-%m-%dT%H:%i:%sZ') AS at, client_id, client_name,
            dataset, query, status, rows_returned, duration_ms, ip
       FROM api_call_log
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY id DESC
      LIMIT ${capped}`,
    params
  ).catch((err) => {
    if (unavailable(err)) return { rows: [] };
    throw err;
  });
  return rows.map((r) => ({
    id: Number(r.id),
    at: r.at,
    clientId: r.client_id,
    clientName: r.client_name,
    dataset: r.dataset,
    query: r.query,
    status: Number(r.status),
    rows: r.rows_returned === null ? null : Number(r.rows_returned),
    durationMs: r.duration_ms === null ? null : Number(r.duration_ms),
    ip: r.ip,
  }));
}

/* THE NOTICE, to whoever may manage clients. Fire-and-forget by every caller:
   a notification that cannot be raised must never fail a refusal. */
async function raiseFailureNotice(db, { ip, count, window }) {
  const minutes = Math.round((Number(window) || 0) / 60000);
  const detail = `${count} Reporting API calls from ${ip || 'an unknown address'} were refused in `
    + `the last ${minutes} minutes. If that is not one of your own tools with an old token, `
    + 'check the usage log and revoke what you do not recognise.';
  let people = [];
  try {
    people = await rolePermissions.usersWithPermission(db, 'api.manage');
  } catch { people = []; }
  for (const person of people) {
    await notifications.raise(db, {
      recipientId: person.id || person,
      actorId: null,
      kind: notifications.KINDS.api_auth_failures,
      detail,
    }).catch(() => {});
  }
  return people.length;
}

async function sweep(db, days = RETENTION_DAYS) {
  const window = Number.isFinite(days) && days > 0 ? days : RETENTION_DAYS;
  const { result } = await db.query(
    `DELETE FROM api_call_log WHERE at < (NOW() - INTERVAL ${Number(window)} DAY)`
  ).catch((err) => {
    if (unavailable(err)) return { result: { affectedRows: 0 } };
    throw err;
  });
  return { removed: (result && result.affectedRows) || 0, days: window };
}

function schedule(db, logLine = console.log) {
  const run = () => sweep(db)
    .then((r) => {
      if (r.removed) logLine(`[api] forgot ${r.removed} Reporting API log line(s) older than ${r.days} days.`);
    })
    .catch((err) => logLine(`[api] usage log sweep failed: ${err.sqlMessage || err.message}`));
  run();
  const timer = setInterval(run, SWEEP_HOURS * 60 * 60 * 1000);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = {
  RETENTION_DAYS, SWEEP_HOURS, QUERY_MAX,
  write, list, sweep, schedule, sanitiseQuery, allowedKeys, raiseFailureNotice,
};
