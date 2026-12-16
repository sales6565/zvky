/* AUTHENTICATING A REPORTING CLIENT, and the safeguards around it.
 *
 * ===========================================================================
 * NO req.user, NO req.permissions, AND THE SAME ARGUMENT AS service-auth.js.
 *
 * That file says it best and the reasoning is unchanged here: a credential is
 * not an account. Putting one in req.user would make every hasFullAccess(),
 * canViewAsset() and projectScope check in the codebase start answering
 * questions about a BI tool, and the answers would be whatever the shape
 * happened to produce rather than anything anybody chose. A reporting client's
 * reach is its SCOPES and its PROJECT RESTRICTION, set when the token was
 * issued, and conflating that with a designation's permissions would let a
 * change to a role silently widen what an outside tool can read.
 *
 * What this leaves behind is `req.apiClient`. The v1 routes read that and
 * nothing else.
 *
 * ===========================================================================
 * THE ORDER OF THE CHECKS, AND WHY.
 *
 *   1. THE SWITCH          404 for everything. Ahead of all of it, so a
 *                          switched-off deployment does no database work for an
 *                          unauthenticated flood, and so that turning the
 *                          switch off is an instant total revocation.
 *   2. THE METHOD          405 for anything but GET. Ahead of authentication
 *                          deliberately: a POST to a read-only API is a
 *                          mistake worth naming even to a caller with no
 *                          token, and answering 401 first would send somebody
 *                          hunting for a credential problem they do not have.
 *   3. THE HEADER          Authorization: Bearer <token>, and nowhere else. A
 *                          token in the query string is refused, loudly — see
 *                          src/api-query.js for why.
 *   4. FAILED-AUTH THROTTLE per address, before the lookup, so guessing costs
 *                          the guesser rather than the database.
 *   5. THE TOKEN           one indexed read on a hash; expiry, revocation,
 *                          rotation window and IP allowlist.
 *   6. CONCURRENCY         at most two in flight per client.
 *   7. THE RATE LIMIT      per client, with RateLimit headers.
 *
 * ===========================================================================
 * ONE 401 BODY FOR EVERY AUTHENTICATION FAILURE. Missing, malformed, unknown,
 * expired, revoked, out-of-grace and wrong-address all return the same bytes.
 * Distinguishing them tells somebody holding a stolen token which of six things
 * to work around, and tells somebody holding none that a given token string
 * exists. The reason is written to the call log, where the studio can see it and
 * the caller cannot.
 */
const apiSettings = require('../api-settings');
const clients = require('../api-clients');
const log = require('../api-log');

/* THE ONE 401. Spelled once so six code paths cannot word it five ways. */
const UNAUTHORISED = {
  error: 'That token is not usable. Check it is the current token for an active client, that it '
    + 'has not expired, and that this address is allowed.',
  code: 'unauthorised',
};

/* ===========================================================================
 * FAILED ATTEMPTS, PER ADDRESS, IN MEMORY.
 *
 * In memory and not in the database on purpose: this is a throttle, not a
 * record. The record is the call log, which is written for every failure. A
 * throttle that costs a database write per guess is a throttle that helps the
 * guesser.
 *
 * ONE PROCESS'S VIEW, and under Passenger there may be more than one worker, so
 * a determined guesser gets N times the budget. That is acknowledged rather
 * than papered over: the budget is low enough that N times it is still slow,
 * the real defence is that a token is 256 bits of entropy, and the notice to
 * api.manage holders fires on the aggregate in the log rather than on this
 * counter.
 */
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_MAX = 20;
const failures = new Map();

function noteFailure(ip) {
  const now = Date.now();
  const key = String(ip || 'unknown');
  const seen = (failures.get(key) || []).filter((t) => now - t < FAIL_WINDOW_MS);
  seen.push(now);
  failures.set(key, seen);
  /* A bounded map: an attacker rotating source addresses must not be able to
     grow this without limit. Oldest-first eviction when it gets silly. */
  if (failures.size > 5000) {
    const oldest = [...failures.keys()].slice(0, 1000);
    for (const k of oldest) failures.delete(k);
  }
  return seen.length;
}

function throttled(ip) {
  const now = Date.now();
  const seen = (failures.get(String(ip || 'unknown')) || []).filter((t) => now - t < FAIL_WINDOW_MS);
  return seen.length >= FAIL_MAX;
}

const resetFailures = () => failures.clear();

/* ===========================================================================
 * PER-CLIENT RATE LIMIT AND CONCURRENCY, both in memory for the same reason.
 */
const buckets = new Map();
const inFlight = new Map();

/* THIS CHECK CONSUMES, which is what a check on a real request has to do — it is
 * both the question and the tally. `consume: false` asks the same question
 * WITHOUT spending anything, for Settings' "Test connection" (Prompt 87): a
 * diagnostic that ate one of the client's requests every time somebody pressed
 * it would, on a client limited to a few a minute, lock out the very caller it
 * was pressed to help. The default is the consuming form so that no existing
 * caller changes behaviour by being left alone.
 */
function rateCheck(clientId, perMin, { consume = true } = {}) {
  const now = Date.now();
  const windowMs = 60 * 1000;
  const bucket = (buckets.get(clientId) || []).filter((t) => now - t < windowMs);
  const limit = Number(perMin) || clients.DEFAULT_RATE_PER_MIN;
  if (bucket.length >= limit) {
    const oldest = bucket[0];
    return {
      ok: false,
      limit,
      remaining: 0,
      resetSeconds: Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000)),
    };
  }
  if (!consume) {
    return { ok: true, limit, remaining: Math.max(0, limit - bucket.length), resetSeconds: 60 };
  }
  bucket.push(now);
  buckets.set(clientId, bucket);
  return { ok: true, limit, remaining: Math.max(0, limit - bucket.length), resetSeconds: 60 };
}

const resetLimits = () => { buckets.clear(); inFlight.clear(); };

/* ===========================================================================
 * THE MIDDLEWARE.
 */
function apiAuth(db) {
  return async function middleware(req, res, next) {
    /* NO COOKIES, NO SESSION, NO CORS, NO CACHE — set before anything can
     * fail, so even a 401 carries them.
     *
     * THE CORS HEADER IS REMOVED RATHER THAN NOT ADDED, and that is the whole
     * reason this block exists: src/server.js mounts cors({ origin: '*' })
     * globally, ahead of every route, so a new surface INHERITS a permissive
     * header unless it takes it off. Left in place, any web page on the
     * internet could read this API from a visitor's browser if that visitor's
     * machine held a token. This is a server-to-server API; a browser has no
     * business calling it. */
    res.removeHeader('Access-Control-Allow-Origin');
    res.removeHeader('Access-Control-Allow-Credentials');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Vary', 'Authorization');

    const started = Date.now();
    const ip = req.ip || (req.connection && req.connection.remoteAddress) || null;
    const record = (status, extra = {}) => log.write(db, {
      status, ip, duration_ms: Date.now() - started, ...extra,
    });

    /* 1. THE SWITCH. 404, as if the surface were not deployed. */
    if (!apiSettings.enabled()) {
      return res.status(404).json({ error: 'Not found.', code: 'not_found' });
    }

    /* 2. THE METHOD. Read-only means read-only, and a 405 names it. */
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET');
      record(405, { dataset: null, query: null });
      return res.status(405).json({
        error: 'This API is read-only. Only GET is allowed.',
        code: 'method_not_allowed',
      });
    }

    /* 3. THE HEADER — EITHER OF TWO (Prompt 87).
     *
     * Authorization: Bearer <key> is the one this was built for and remains the
     * one documented first. X-API-Key carries the same key under the same
     * rules because some shared hosts — Passenger behind Apache among them —
     * strip or rewrite Authorization before it reaches Node, and a studio
     * cannot tell that apart from a bad key: both answer with the same 401,
     * which is deliberate and which makes this exact fault invisible.
     *
     * I HAVE NOT VERIFIED THAT THIS STUDIO'S HOST STRIPS IT. I cannot reach
     * their server from here, and claiming either way would be a guess
     * presented as a finding. The second header is added because it costs one
     * line and removes a whole class of unfalsifiable support question.
     *
     * AUTHORIZATION WINS WHEN BOTH ARE SENT, and the answer says which was
     * used, so a tool sending a stale key in one header and a fresh one in the
     * other finds out rather than guessing. X-API-Key is the raw key with no
     * scheme word in front of it — that is the convention every host that
     * recommends this header uses. */
    const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.get('authorization') || '').trim());
    const apiKeyHeader = String(req.get('x-api-key') || '').trim();
    const token = bearer ? bearer[1] : (apiKeyHeader || null);
    req.apiKeyVia = bearer ? 'authorization' : (apiKeyHeader ? 'x-api-key' : null);

    /* 4. THE THROTTLE, before the lookup. */
    if (throttled(ip)) {
      record(429, { dataset: null, query: 'auth' });
      res.setHeader('Retry-After', '600');
      return res.status(429).json({
        error: 'Too many failed attempts from this address. Try again later.',
        code: 'too_many_attempts',
      });
    }

    if (!token) {
      noteFailure(ip);
      record(401, { dataset: null, query: 'no-token' });
      return res.status(401).json(UNAUTHORISED);
    }

    /* 5. THE TOKEN. */
    const verdict = await clients.verify(db, token, { ip });
    if (!verdict.ok) {
      const count = noteFailure(ip);
      /* THE REASON GOES TO THE LOG, NOT THE RESPONSE. */
      record(401, {
        client_id: verdict.clientId || null,
        client_name: verdict.name || null,
        dataset: null,
        query: `auth:${verdict.reason}`,
      });
      /* AND A NOTICE TO WHOEVER LOOKS AFTER THIS, once a run of failures looks
         like somebody trying rather than somebody misconfigured. Fire-and-
         forget: a notification must never delay or fail a refusal. */
      if (count === FAIL_MAX) {
        log.raiseFailureNotice(db, { ip, count, window: FAIL_WINDOW_MS }).catch(() => {});
      }
      return res.status(401).json(UNAUTHORISED);
    }

    const client = verdict.client;

    /* 6. CONCURRENCY. Two at a time; the third waits for nothing and is told so
          rather than queued, because a queued request on shared hosting holds a
          worker that somebody else's page needs. */
    const running = inFlight.get(client.id) || 0;
    if (running >= clients.MAX_CONCURRENT) {
      record(429, { client_id: client.id, client_name: client.name, dataset: null, query: 'concurrency' });
      res.setHeader('Retry-After', '2');
      return res.status(429).json({
        error: `At most ${clients.MAX_CONCURRENT} requests at a time for one client. Wait for the `
          + 'one in flight to finish.',
        code: 'too_many_concurrent',
      });
    }

    /* 7. THE RATE LIMIT, with the headers a well-behaved caller backs off on. */
    const rate = rateCheck(client.id, client.ratePerMin);
    res.setHeader('RateLimit-Limit', String(rate.limit));
    res.setHeader('RateLimit-Remaining', String(rate.remaining));
    res.setHeader('RateLimit-Reset', String(rate.resetSeconds));
    if (!rate.ok) {
      record(429, { client_id: client.id, client_name: client.name, dataset: null, query: 'rate' });
      res.setHeader('Retry-After', String(rate.resetSeconds));
      return res.status(429).json({
        error: `This client may make ${rate.limit} requests a minute. Try again in `
          + `${rate.resetSeconds} seconds.`,
        code: 'rate_limited',
      });
    }

    req.apiClient = { ...client, usedPreviousToken: Boolean(verdict.usedPrevious) };
    req.apiStarted = started;
    req.apiRateHeadroom = rate;
    /* WHAT THE ROUTE KNOWS AND THIS MIDDLEWARE DOES NOT: which dataset was
       asked for and how many rows went out. The route fills this in; the one
       writer below reads it. */
    req.apiLog = {};

    inFlight.set(client.id, running + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const n = (inFlight.get(client.id) || 1) - 1;
      if (n <= 0) inFlight.delete(client.id);
      else inFlight.set(client.id, n);
    };
    res.on('finish', release);
    res.on('close', release);

    /* ===== EVERY AUTHENTICATED CALL IS LOGGED FROM HERE, AND ONLY FROM HERE.
     *
     * One writer, in the middleware, on the response's own `finish` — so it
     * carries the status actually sent, never delays it, and cannot be
     * forgotten by a route added later. The first version of this logged from
     * the dataset route instead, which meant /ping and /openapi.json wrote
     * nothing at all: two endpoints a studio would reasonably expect to see in
     * its usage log, missing because each route had to remember. A test
     * asserting "the call was logged" after a successful ping is what found
     * it.
     *
     * The failures above write their own line and return, because they never
     * reach here. */
    res.on('finish', () => {
      log.write(db, {
        client_id: client.id,
        client_name: client.name,
        dataset: req.apiLog.dataset || null,
        query: log.sanitiseQuery(req.query),
        status: res.statusCode,
        rows_returned: req.apiLog.rows === undefined ? null : req.apiLog.rows,
        duration_ms: Date.now() - started,
        ip,
      }).catch(() => {});
    });

    /* THE COUNTER AND THE TIMESTAMP, not awaited: a running total must never
       delay a read or fail one. */
    clients.touch(db, client.id).catch(() => {});

    return next();
  };
}

module.exports = {
  apiAuth, UNAUTHORISED, FAIL_MAX, FAIL_WINDOW_MS,
  resetFailures, resetLimits, noteFailure, throttled, rateCheck,
};
