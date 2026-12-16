/* STAYING SIGNED IN (Prompt 88 Part A).
 *
 * WHAT THIS IS, AND WHAT IT IS NOT. It is a REVOCABLE RECORD of a long-lived
 * sign-in. It is not a password store: nothing here can be turned back into a
 * password, and nothing here is a password. The brief's first security rule is
 * that Forge never stores one, and "Remember me" is delivered as this plus the
 * autocomplete markers that let the BROWSER'S OWN password manager do the
 * remembering — which is the only component in the chain that is allowed to.
 *
 * THE MECHANISM IS THE EXISTING ONE, which the brief permits and asks to be
 * reported. Forge signs in with a bearer JWT the page keeps in localStorage;
 * there is no cookie anywhere in the application. Moving to an httpOnly cookie
 * would be better in itself, and would also touch every request path, the
 * Electron shell's session, both Capacitor shells and the Reporting API's
 * middleware ordering — a rewrite of authentication inside a change that was
 * asked to add a check box. So a remembered token is the same kind of token,
 * with two differences:
 *
 *   1. it lasts for the studio's chosen number of days instead of 12 hours, and
 *   2. it carries `sid`, the id of a row in auth_sessions, so the server can
 *      take it away. A 12-hour token has no row and behaves exactly as before —
 *      that is what keeps "unticked" a golden path rather than a new one.
 *
 * ROTATION: NOT DONE, AND THE REASON IS THE MECHANISM. The brief prefers
 * rotating the token on use. With an httpOnly cookie that is nearly free: the
 * server sets a new one on any response. With a bearer token in localStorage,
 * every response would have to carry a fresh credential and the page would have
 * to store it — on every request, including ones made by a tab that is about to
 * be closed mid-flight, which is how a rotating bearer token locks somebody out
 * of their own session. What rotation buys is that a copied token stops working
 * once the real one is used; what is in place instead is that the token is
 * revocable at all, which the 12-hour token never was, plus the hash-only
 * store, the device list, and an expiry the studio sets. Said plainly here so
 * the next person weighing it has the argument rather than my conclusion.
 */
const crypto = require('crypto');

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

/* DEVICE LABEL — A HINT, NEVER EVIDENCE. The user agent is whatever the client
   says it is, so this is only ever shown to a person deciding which of their own
   sessions to end. Nothing is authorised by it. */
function deviceLabel(userAgent) {
  const ua = String(userAgent || '');
  if (!ua) return 'Unknown device';
  const app = /Electron\//i.test(ua) ? 'Forge desktop app'
    : (/Android/i.test(ua) ? 'Android app'
      : (/iPhone|iPad|iPod/i.test(ua) ? 'iPhone or iPad' : null));
  const browser = /Edg\//.test(ua) ? 'Edge'
    : (/OPR\//.test(ua) ? 'Opera'
      : (/Chrome\//.test(ua) ? 'Chrome'
        : (/Safari\//.test(ua) ? 'Safari'
          : (/Firefox\//.test(ua) ? 'Firefox' : null))));
  const os = /Windows/i.test(ua) ? 'Windows'
    : (/Mac OS X|Macintosh/i.test(ua) ? 'macOS'
      : (/Android/i.test(ua) ? 'Android'
        : (/iPhone|iPad|iPod/i.test(ua) ? 'iOS'
          : (/Linux/i.test(ua) ? 'Linux' : null))));
  const parts = [app || browser, os].filter(Boolean);
  return parts.length ? parts.join(' on ') : 'Unknown device';
}

const unavailable = (err) => /doesn't exist|no such table|Unknown column/i
  .test((err && (err.sqlMessage || err.message)) || '');

/* ===========================================================================
 * THE MIRROR, so the page and the server cannot disagree about which surfaces
 * tick the box by default. There is no build step, so the page carries a copy
 * of the block between the markers and a test compares the two character for
 * character.
 *
 * WHY THE USER AGENT AND NOT SOMETHING BETTER. The desktop wrapper
 * (desktop/src/preload.js) deliberately exposes NOTHING to the hosted page —
 * its own header says `window.zvky` is not defined there and "the web
 * application cannot detect this wrapper". That is a good decision and this
 * does not undo it: the surface decides a CHECK BOX'S DEFAULT and nothing else.
 * Nobody gains access from it, no rule is relaxed by it, and a person who
 * disagrees with the default simply unticks the box. A weak signal is the right
 * tool for a question whose wrong answer costs one click.
 */
/* ===== MIRROR START: surface ===== */
function surfaceOf(userAgent, hasNativeBridge) {
  if (hasNativeBridge === true) return 'app';
  const ua = String(userAgent || '');
  if (/Electron\//i.test(ua)) return 'desktop';
  if (/\bForgeApp\b/.test(ua)) return 'app';
  return 'browser';
}

/* Ticked where the device belongs to one person, unticked in a browser that may
   be a shared machine. The desktop app and the installed app are both installed
   deliberately on a device somebody owns; a browser is where a borrowed
   computer signs in. */
function rememberDefaultFor(surface) {
  return surface === 'desktop' || surface === 'app';
}
/* ===== MIRROR END: surface ===== */

/* ===========================================================================
 * ISSUING, CHECKING AND ENDING.
 */

/* A NEW SESSION, IN TWO STEPS, AND THE ORDER IS FORCED BY THE MECHANISM.
 *
 * The token that will be presented is a JWT, and it cannot be signed until the
 * row exists, because the row's id goes INSIDE it as `sid`. So the row is
 * created first, holding the hash of a random nonce — a value nothing will ever
 * present, which satisfies the NOT NULL and leaves the row unmatched by
 * anything in the meantime — and bind() replaces it with the hash of the real
 * token once that is signed.
 *
 * I had this wrong first and the probe caught it: open() stored the hash of a
 * random token that was then thrown away, while authenticate() presented the
 * JWT, so the two never matched and EVERY remembered session was refused on its
 * first request. A session store that cannot recognise its own session is worse
 * than no session store, and it failed closed, which is the only good thing to
 * say about it.
 */
async function open(db, { userId, days, userAgent = null, ip = null }) {
  const id = crypto.randomUUID();
  await db.query(
    `INSERT INTO auth_sessions (id, user_id, token_hash, device_label, ip, last_seen_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, NOW(), DATE_ADD(NOW(), INTERVAL $6 DAY))`,
    [id, userId, sha256(crypto.randomBytes(32).toString('base64url')),
      deviceLabel(userAgent), ip || null, Number(days) || 30]
  );
  return { id, days: Number(days) || 30 };
}

/* THE TOKEN THIS ROW IS FOR. Only its SHA-256 — the token is handed to the
   browser and never stored, so a reader of this table holds nothing that can be
   presented. */
async function bind(db, sessionId, token) {
  await db.query('UPDATE auth_sessions SET token_hash = $1 WHERE id = $2',
    [sha256(token), sessionId]);
}

/* IS THIS SESSION STILL GOOD? Asked on every request that carries a `sid`, so
   it is one indexed read and no more. Returns the row or null; a null is a
   refusal, and the caller does not get to know which of the three reasons it
   was, because none of them is the caller's business. */
async function live(db, sessionId, token) {
  if (!sessionId) return null;
  try {
    const { rows } = await db.query(
      `SELECT * FROM auth_sessions
        WHERE id = $1 AND revoked_at IS NULL AND expires_at > NOW() LIMIT 1`,
      [sessionId]
    );
    const row = rows[0];
    if (!row) return null;
    /* THE TOKEN MUST MATCH THE ROW, compared in constant time. The JWT's
       signature already proves it was minted here; this proves it is the token
       THIS session was opened with, so a token from a session that has been
       signed out and replaced cannot ride on the new row's id. */
    const want = Buffer.from(String(row.token_hash || ''), 'utf8');
    const got = Buffer.from(sha256(token), 'utf8');
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
    return row;
  } catch (err) {
    if (unavailable(err)) return null;
    throw err;
  }
}

/* NOT AWAITED BY THE REQUEST THAT CAUSES IT — "last seen" is a convenience for
   the device list and must never slow a page down or fail one. */
async function touch(db, sessionId) {
  try {
    await db.query('UPDATE auth_sessions SET last_seen_at = NOW() WHERE id = $1', [sessionId]);
  } catch { /* a stamp is not worth an error */ }
}

async function listFor(db, userId) {
  try {
    const { rows } = await db.query(
      `SELECT id, device_label AS deviceLabel, ip, created_at AS createdAt,
              last_seen_at AS lastSeenAt, expires_at AS expiresAt
         FROM auth_sessions
        WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()
        ORDER BY last_seen_at DESC, created_at DESC`,
      [userId]
    );
    return rows;
  } catch (err) {
    if (unavailable(err)) return [];
    throw err;
  }
}

/* ONE SESSION, and only if it belongs to the person asking. The ownership check
   is in the WHERE rather than in the caller, so no route can forget it. */
async function revoke(db, { sessionId, userId, actorId = null }) {
  try {
    const { result } = await db.query(
      `UPDATE auth_sessions SET revoked_at = NOW(), revoked_by = $1
        WHERE id = $2 AND user_id = $3 AND revoked_at IS NULL`,
      [actorId, sessionId, userId]
    );
    return Number((result && (result.affectedRows ?? result.rowCount)) || 0) > 0;
  } catch (err) {
    if (unavailable(err)) return false;
    throw err;
  }
}

/* EVERY SESSION A PERSON HAS. Called on "Sign out of all devices", on a password
   change, on an administrator's reset, on deactivation, and by a Super Admin
   revoking somebody's sessions — one function so none of those five can be the
   one that forgets. */
async function revokeAllFor(db, userId, actorId = null) {
  try {
    const { result } = await db.query(
      `UPDATE auth_sessions SET revoked_at = NOW(), revoked_by = $1
        WHERE user_id = $2 AND revoked_at IS NULL`,
      [actorId, userId]
    );
    return Number((result && (result.affectedRows ?? result.rowCount)) || 0);
  } catch (err) {
    if (unavailable(err)) return 0;
    throw err;
  }
}

async function countFor(db, userId) {
  try {
    const { rows } = await db.query(
      `SELECT COUNT(*) AS n FROM auth_sessions
        WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()`,
      [userId]
    );
    return Number(rows[0].n || 0);
  } catch (err) {
    if (unavailable(err)) return 0;
    throw err;
  }
}

module.exports = {
  sha256, deviceLabel, surfaceOf, rememberDefaultFor,
  open, bind, live, touch, listFor, revoke, revokeAllFor, countFor,
};
