/* REPORTING API CLIENTS: minting, storing and verifying a token.
 *
 * ===========================================================================
 * WHAT A TOKEN IS, AND WHY IT IS NOT A PASSWORD.
 *
 * 32 random bytes from the system CSPRNG, printed base64url, behind a short
 * readable prefix. That is 256 bits of entropy, which is the number the brief
 * asks for and the number that makes the rest of the design simple: there is
 * nothing to guess, so the store needs no slow hash and the verify costs one
 * indexed read. src/migrate.js says the same thing about integration_clients
 * at length, and the argument has not changed — bcrypt protects a short
 * human-chosen secret, and spending 100ms of CPU per request to protect a
 * 256-bit random one buys nothing and costs a report.
 *
 * SHA-256, STORED, AND THE TOKEN NEVER. Not in the row, not in the audit entry,
 * not in the call log, not in a response after the one that issues it. It is
 * returned exactly once, by the call that creates or rotates it, and after that
 * this application genuinely cannot tell anybody what it was.
 *
 * ===========================================================================
 * THE PREFIX IS NOT A SECRET AND IS NOT DECORATION.
 *
 * `frg_rpt_` in front, and the first 12 characters kept in clear in
 * token_prefix. Two jobs, both real:
 *
 *   SOMEBODY CAN TELL TWO CREDENTIALS APART on the management screen, which is
 *     what makes revoking the right one possible rather than guesswork.
 *   SECRET SCANNERS CAN FIND IT. A token with a distinctive prefix pasted into
 *     a commit, a ticket or a Slack message is findable by the tools that look
 *     for exactly that, which is how a leaked credential gets noticed at all.
 *
 * Twelve characters of a 43-character random string identifies a token to
 * somebody who already holds it and is useless to anybody who does not.
 *
 * ===========================================================================
 * EXPIRY IS NOT OPTIONAL. 90 days by default, 365 at most. A reporting token
 * that never expires is one nobody ever revisits — it outlives the project it
 * was made for, the person who asked for it and sometimes the tool it was
 * pasted into. The ceiling is here rather than in a CHECK constraint because
 * "90 days from when it was issued" is not something a column default can say.
 *
 * ===========================================================================
 * ROTATION KEEPS THE OLD TOKEN ALIVE FOR A WINDOW THE OWNER PICKS (0 to 7
 * days), because the alternative is that issuing a new token breaks every
 * running report at the moment it is issued — and a studio that has learned
 * that will stop rotating. Zero is offered and is the right answer when the old
 * token is believed compromised; that is a different action from housekeeping
 * and the screen asks which.
 */
const crypto = require('node:crypto');
const ipMatch = require('./ip-match');
const registry = require('./api-registry');

const PREFIX = 'frg_rpt_';
const PREFIX_KEPT = 12;
const TOKEN_BYTES = 32;

const DEFAULT_EXPIRY_DAYS = 90;
const MAX_EXPIRY_DAYS = 365;
const MAX_GRACE_DAYS = 7;

const DEFAULT_RATE_PER_MIN = 60;
const MAX_RATE_PER_MIN = 600;
/* TWO AT A TIME, per client. Not a throughput limit — the rate limit is that —
   but a guard against one tool with a thread pool turning a shared-hosting
   database into a queue for everybody else. Two is enough to page through a
   dataset while a second report starts. */
const MAX_CONCURRENT = 2;

const NAME_MAX = 120;

const sha256Hex = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

/* A FRESH TOKEN. Returned once, to one caller, and never recoverable. */
function mint() {
  const token = PREFIX + crypto.randomBytes(TOKEN_BYTES).toString('base64url');
  return { token, hash: sha256Hex(token), prefix: token.slice(0, PREFIX_KEPT) };
}

/* CONSTANT-TIME COMPARISON OF TWO HEX DIGESTS.
 *
 * WHAT IT IS AND IS NOT WORTH, stated plainly because a reader should not have
 * to guess. The token is FOUND by an indexed lookup on its hash, so the
 * database's B-tree does the matching and this comparison is the second check
 * on a row already found. It is cheap, it is correct, and it closes the one
 * place in our own code where two secrets meet — including the rotation path,
 * where a row found by its current hash must not reveal through timing whether
 * the previous hash would also have matched.
 *
 * timingSafeEqual THROWS on a length mismatch, which would itself be a timing
 * signal and a 500, so length is checked first and answered as an ordinary
 * mismatch. Both sides are hex digests of fixed width, so a wrong length means
 * a malformed value rather than a near miss. Lifted in shape from
 * src/middleware/service-auth.js, which made the same argument first.
 */
function sameDigest(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

const csv = (list) => (list || []).filter(Boolean).map(String).sort().join(',');
const fromCsv = (value) => String(value || '').split(',').map((s) => s.trim()).filter(Boolean);

/* ===========================================================================
 * VALIDATION, as one function the routes share, so create and rotate cannot
 * disagree about what a legal client looks like.
 */
function validate(input = {}, { existing = null } = {}) {
  const errors = [];
  const out = {};

  const name = String(input.name === undefined && existing ? existing.name : (input.name || '')).trim();
  if (!name) errors.push({ field: 'name', message: 'Give the client a name.' });
  else if (name.length > NAME_MAX) {
    errors.push({ field: 'name', message: `A name is at most ${NAME_MAX} characters.` });
  }
  out.name = name;

  /* SCOPES ARE CHECKED AGAINST THE REGISTRY, never against a list written
     here: a scope that names no dataset would be a grant that can never be
     used, and a dataset added to the registry is grantable the moment it
     exists. */
  const scopes = Array.isArray(input.scopes) ? input.scopes : fromCsv(input.scopes);
  const unknown = scopes.filter((s) => !registry.SCOPES.includes(s));
  if (unknown.length) {
    errors.push({ field: 'scopes', message: `Not a dataset this API serves: ${unknown.join(', ')}.` });
  }
  const dataScopes = scopes.filter((s) => s !== registry.CONTACT_SCOPE);
  if (!dataScopes.length) {
    /* THE CONTACT SCOPE ALONE IS NOT A CLIENT. It unlocks a field inside other
       datasets; on its own it grants access to nothing, and a client created
       that way would authenticate successfully and then be refused everything,
       which reads as a bug. */
    errors.push({ field: 'scopes', message: 'Choose at least one dataset.' });
  }
  out.scopes = csv(scopes);

  const projectIds = Array.isArray(input.projectIds) ? input.projectIds : fromCsv(input.projectIds);
  out.projectIds = csv(projectIds);
  /* A RESTRICTED CLIENT MUST NOT BE GIVEN ONLY DATASETS IT CANNOT USE, and
     this is refused at creation rather than discovered at the first call: a
     client restricted to two projects and scoped only to `holidays` and `users`
     would authenticate and then get 403 on everything it holds. */
  if (projectIds.length) {
    const usable = dataScopes.filter((s) => {
      const d = registry.DATASETS.find((x) => x.scope === s);
      return d && registry.restrictable(d);
    });
    if (!usable.length) {
      errors.push({
        field: 'projectIds',
        message: 'A client restricted to projects needs at least one dataset that can be '
          + 'narrowed to a project. These cannot be: '
          + registry.DATASETS.filter((d) => !registry.restrictable(d)).map((d) => d.name).join(', ')
          + '.',
      });
    }
  }

  const days = input.expiryDays === undefined || input.expiryDays === null || input.expiryDays === ''
    ? DEFAULT_EXPIRY_DAYS : Number(input.expiryDays);
  if (!Number.isInteger(days) || days < 1 || days > MAX_EXPIRY_DAYS) {
    errors.push({
      field: 'expiryDays',
      message: `An expiry is between 1 and ${MAX_EXPIRY_DAYS} days. The default is ${DEFAULT_EXPIRY_DAYS}.`,
    });
  }
  out.expiryDays = days;

  const ips = Array.isArray(input.ipAllowlist) ? input.ipAllowlist : fromCsv(input.ipAllowlist);
  const badIps = ips.filter((entry) => !ipMatch.isValidEntry(entry));
  if (badIps.length) {
    errors.push({ field: 'ipAllowlist', message: `Not an address or range: ${badIps.join(', ')}.` });
  }
  out.ipAllowlist = csv(ips.map((e) => ipMatch.normaliseEntry(e) || e));

  const rate = input.ratePerMin === undefined || input.ratePerMin === null || input.ratePerMin === ''
    ? DEFAULT_RATE_PER_MIN : Number(input.ratePerMin);
  if (!Number.isInteger(rate) || rate < 1 || rate > MAX_RATE_PER_MIN) {
    errors.push({
      field: 'ratePerMin',
      message: `A rate limit is between 1 and ${MAX_RATE_PER_MIN} requests a minute.`,
    });
  }
  out.ratePerMin = rate;

  if (errors.length) return { ok: false, errors };
  return { ok: true, value: out };
}

function validateGrace(input) {
  const raw = input === undefined || input === null || input === '' ? 0 : Number(input);
  if (!Number.isInteger(raw) || raw < 0 || raw > MAX_GRACE_DAYS) {
    return {
      ok: false,
      errors: [{
        field: 'graceDays',
        message: `A grace window is 0 to ${MAX_GRACE_DAYS} days. Choose 0 if the old token may `
          + 'have been seen by somebody it should not have been.',
      }],
    };
  }
  return { ok: true, value: raw };
}

/* ===========================================================================
 * THE SHAPE THE MANAGEMENT SCREEN READS.
 *
 * AN EXPLICIT FIELD LIST, exactly as the datasets have one and for the same
 * reason: this row holds token_hash and prev_token_hash, and a spread of it
 * into a response is the single worst thing this file could do. Adding a
 * column to api_clients must not change what this returns.
 */
function describe(row, { now = Date.now() } = {}) {
  const expiresAt = row.expires_at ? new Date(row.expires_at) : null;
  const expired = Boolean(expiresAt && expiresAt.getTime() <= now);
  const rotating = Boolean(row.prev_token_hash && row.prev_expires_at
    && new Date(row.prev_expires_at).getTime() > now);
  return {
    id: row.id,
    name: row.name,
    /* THE PREFIX, NEVER THE TOKEN. Twelve characters, which identifies it to
       whoever holds it and is useless to anybody else. */
    tokenPrefix: row.token_prefix || null,
    scopes: fromCsv(row.scopes),
    projectIds: fromCsv(row.project_ids),
    ipAllowlist: fromCsv(row.ip_allowlist),
    ratePerMin: Number(row.rate_per_min) || DEFAULT_RATE_PER_MIN,
    expiresAt: expiresAt ? expiresAt.toISOString() : null,
    lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null,
    callCount: Number(row.call_count) || 0,
    callsLast30Days: row.calls_30d === undefined ? null : Number(row.calls_30d) || 0,
    /* ONE WORD FOR WHAT IT IS, computed here so the screen and the API agree:
       a screen that worked out "expired" itself would eventually disagree with
       the gate that refuses the token. */
    status: !Number(row.is_active) ? 'revoked' : (expired ? 'expired' : 'active'),
    rotating,
    rotationEndsAt: rotating ? new Date(row.prev_expires_at).toISOString() : null,
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    createdByEmail: row.created_by_email || null,
  };
}

/* ===========================================================================
 * VERIFYING A PRESENTED TOKEN.
 *
 * ONE 401 FOR EVERY FAILURE, and the reason is in `reason` for the LOG only —
 * never for the response. An error body that distinguished "expired" from
 * "revoked" from "unknown" from "not from your address" would tell somebody
 * holding a stolen token exactly which of those four to work around, and tell
 * somebody holding none that a given token string exists at all.
 */
async function verify(db, token, { ip = null, now = Date.now() } = {}) {
  const presented = String(token || '');
  if (!presented) return { ok: false, reason: 'missing' };
  const hash = sha256Hex(presented);

  const { rows } = await db.query(
    `SELECT * FROM api_clients WHERE token_hash = $1 OR prev_token_hash = $1 LIMIT 1`,
    [hash]
  ).catch((err) => {
    if (/doesn't exist|no such table|Unknown column/i.test((err && (err.sqlMessage || err.message)) || '')) {
      return { rows: [] };
    }
    throw err;
  });
  const row = rows[0];
  if (!row) return { ok: false, reason: 'unknown' };

  /* WHICH OF THE TWO HASHES MATCHED, compared in constant time. The lookup
     above found the row; this decides whether the caller presented the current
     token or the one being retired, and does so without the comparison itself
     distinguishing them by duration. */
  const isCurrent = sameDigest(row.token_hash, hash);
  const isPrevious = !isCurrent && sameDigest(row.prev_token_hash || '', hash);
  if (!isCurrent && !isPrevious) return { ok: false, reason: 'unknown' };

  return judge(row, { ip, now, isPrevious });
}

/* EVERYTHING A PRESENTED TOKEN IS JUDGED ON EXCEPT THE TOKEN ITSELF — revoked,
 * out of its rotation grace, expired, wrong address — in the order the API asks
 * them, and the client it resolves to when none of them refuses.
 *
 * SPLIT OUT SO THE SETTINGS SCREEN'S "Test connection" CAN ASK THE SAME
 * QUESTIONS (Prompt 87). That button has no token to present: only a one-way
 * hash of it is stored, so nobody — the studio included — can read one back.
 * Everything else it reports has to be the SAME ladder this is, or the screen
 * tells a studio its client is fine while the API refuses it, which is worse
 * than having no button. Hence one function with two callers rather than a copy.
 */
function judge(row, { ip = null, now = Date.now(), isPrevious = false } = {}) {
  const named = { clientId: row.id, name: row.name };
  if (!Number(row.is_active)) return { ok: false, reason: 'revoked', ...named };

  if (isPrevious) {
    const until = row.prev_expires_at ? new Date(row.prev_expires_at).getTime() : 0;
    if (!until || until <= now) return { ok: false, reason: 'rotated', ...named };
  }

  const expiresAt = row.expires_at ? new Date(row.expires_at).getTime() : 0;
  if (!expiresAt || expiresAt <= now) return { ok: false, reason: 'expired', ...named };

  const allowed = fromCsv(row.ip_allowlist);
  /* findMatch() TAKES THE LIST; matches() takes ONE entry. Using the second
     with an array silently refused every address, including the listed ones —
     caught by the test that lists this machine's own address and expects to be
     let through, which is why that assertion is in the suite rather than only
     the refusals. */
  if (allowed.length && !ipMatch.findMatch(ip, allowed)) {
    return { ok: false, reason: 'ip', ...named };
  }

  return {
    ok: true,
    usedPrevious: isPrevious,
    client: {
      id: row.id,
      name: row.name,
      scopes: fromCsv(row.scopes),
      projectIds: fromCsv(row.project_ids),
      ratePerMin: Number(row.rate_per_min) || DEFAULT_RATE_PER_MIN,
      expiresAt: new Date(expiresAt).toISOString(),
    },
  };
}

/* THE SAME LADDER, ASKED OF A CLIENT BY ID AND WITHOUT A TOKEN. What the
 * Settings screen's "Test connection" runs. `tokenChecked: false` is carried in
 * the answer rather than left implicit, so the screen has to say so: a client
 * this reports as ready can still be refused by a caller holding the WRONG
 * token, and a button that quietly implied otherwise would be the lie above.
 */
async function dryRun(db, clientId, { ip = null, now = Date.now() } = {}) {
  const { rows } = await db.query('SELECT * FROM api_clients WHERE id = $1 LIMIT 1', [clientId])
    .catch((err) => {
      if (/doesn't exist|no such table|Unknown column/i.test((err && (err.sqlMessage || err.message)) || '')) {
        return { rows: [] };
      }
      throw err;
    });
  const row = rows[0];
  if (!row) return { ok: false, reason: 'unknown', tokenChecked: false };
  return { ...judge(row, { ip, now, isPrevious: false }), tokenChecked: false };
}

/* A successful call, recorded on the client row: when it was last used and how
   many times. Not awaited by the caller — see src/routes/api-v1.js — because a
   counter must never delay a response or fail a read. */
async function touch(db, clientId) {
  if (!clientId) return;
  await db.query(
    'UPDATE api_clients SET last_used_at = NOW(), call_count = call_count + 1 WHERE id = $1',
    [clientId]
  ).catch(() => {});
}

async function create(db, value, { userId = null, userEmail = null } = {}) {
  const token = mint();
  const id = crypto.randomUUID();
  await db.query(
    `INSERT INTO api_clients
       (id, \`name\`, token_hash, token_prefix, scopes, project_ids, expires_at,
        ip_allowlist, rate_per_min, is_active, created_by, created_by_email)
     VALUES ($1,$2,$3,$4,$5,$6, DATE_ADD(NOW(), INTERVAL ${Number(value.expiryDays)} DAY),
             $7,$8,1,$9,$10)`,
    [id, value.name, token.hash, token.prefix, value.scopes, value.projectIds || null,
      value.ipAllowlist || null, value.ratePerMin, userId, userEmail]
  );
  const row = await byId(db, id);
  /* THE TOKEN TRAVELS BACK ON ITS OWN, beside the row rather than inside it, so
     no describe() anywhere can accidentally include it. */
  return { client: row, token: token.token };
}

async function rotate(db, id, graceDays) {
  const existing = await rawById(db, id);
  if (!existing) return { ok: false, status: 404, error: 'There is no such client.' };
  if (!Number(existing.is_active)) {
    return { ok: false, status: 409, error: 'That client is revoked. Create a new one instead.' };
  }
  const token = mint();
  /* THE OLD HASH BECOMES THE PREVIOUS ONE, with a window. A grace of 0 writes
     a window that has already closed, which is the same thing as none and is
     one code path rather than two. */
  await db.query(
    `UPDATE api_clients
        SET prev_token_hash = token_hash,
            prev_expires_at = DATE_ADD(NOW(), INTERVAL ${Number(graceDays)} DAY),
            token_hash = $1, token_prefix = $2
      WHERE id = $3`,
    [token.hash, token.prefix, id]
  );
  return { ok: true, client: await byId(db, id), token: token.token, graceDays };
}

async function revoke(db, id) {
  const existing = await rawById(db, id);
  if (!existing) return { ok: false, status: 404, error: 'There is no such client.' };
  /* IMMEDIATE, AND IT TAKES THE ROTATION WINDOW WITH IT. Leaving
     prev_token_hash alive would mean revoking a client that was mid-rotation
     left the old token working, which is the opposite of what the word means. */
  await db.query(
    `UPDATE api_clients
        SET is_active = 0, revoked_at = NOW(), prev_token_hash = NULL, prev_expires_at = NULL
      WHERE id = $1`,
    [id]
  );
  return { ok: true, client: await byId(db, id) };
}

async function rawById(db, id) {
  const { rows } = await db.query('SELECT * FROM api_clients WHERE id = $1', [id]);
  return rows[0] || null;
}

async function byId(db, id) {
  const row = await rawById(db, id);
  return row ? describe(row) : null;
}

/* THE LIST, WITH A 30-DAY CALL COUNT. One query with a correlated count rather
   than a join, because the log is the big table and grouping all of it to
   decorate a handful of rows is the wrong way round on shared hosting. */
async function list(db) {
  const { rows } = await db.query(
    `SELECT c.*,
            (SELECT COUNT(*) FROM api_call_log l
              WHERE l.client_id = c.id AND l.at >= (NOW() - INTERVAL 30 DAY)) AS calls_30d
       FROM api_clients c
      ORDER BY c.is_active DESC, c.created_at DESC`
  );
  return rows.map((row) => describe(row));
}

module.exports = {
  PREFIX, PREFIX_KEPT, TOKEN_BYTES,
  DEFAULT_EXPIRY_DAYS, MAX_EXPIRY_DAYS, MAX_GRACE_DAYS,
  DEFAULT_RATE_PER_MIN, MAX_RATE_PER_MIN, MAX_CONCURRENT, NAME_MAX,
  mint, sha256Hex, sameDigest, validate, validateGrace, describe,
  verify, dryRun, touch, create, rotate, revoke, byId, list, fromCsv, csv,
};
