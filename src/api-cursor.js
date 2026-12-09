/* OPAQUE KEYSET CURSORS.
 *
 * ===========================================================================
 * WHY KEYSET AND NOT OFFSET, which is the thing this file exists to prevent.
 *
 * `LIMIT 500 OFFSET 1000` asks the database for "the rows after the first
 * thousand AS THEY ARE NOW". A studio is not still while a report pages
 * through it: somebody submits a timesheet, a lead approves an asset, an
 * import adds forty rows. Every insert before the offset pushes one row from
 * page 3 into page 4 — so that row is read twice — and every delete pulls one
 * back, so a row is never read at all. Neither is detectable from the outside.
 * A report that silently double-counts one asset's hours and silently omits
 * another's is worse than one that fails, because somebody acts on it.
 *
 * Keyset asks instead for "the rows whose key is after THIS ONE", ordered by a
 * key that is unique and never changes. Inserts and deletes elsewhere in the
 * table cannot move a row across that boundary, so a walk neither repeats nor
 * skips. tests/api-pagination.test.js inserts and updates rows mid-pull and
 * asserts exactly that.
 *
 * ===========================================================================
 * WHY OPAQUE, AND WHY SIGNED.
 *
 * OPAQUE because a cursor that reads as `{"after":"abc"}` is an invitation to
 * construct one, and then the shape of this file's internals becomes part of
 * the API's contract for ever.
 *
 * SIGNED because opaque is not the same as tamper-proof. The payload carries
 * the dataset it belongs to and the filters it was issued under, and a cursor
 * from one query replayed against another would quietly return the wrong page
 * — which looks like data rather than like an error. So it is HMAC'd, and a
 * tampered or foreign cursor is a 400 that says the cursor is not valid rather
 * than a page of something else.
 *
 * NOT A SECRET, AND NOT A SECURITY BOUNDARY. The signature stops a cursor
 * being edited; it is not what stops a client reading another client's rows —
 * the scope and project checks do that, on every request, after the cursor is
 * decoded. A cursor stolen from one client and presented by another still only
 * ever returns rows that second client was already entitled to.
 *
 * ===========================================================================
 * THE KEY IT SIGNS WITH. Derived from the application's JWT secret, which every
 * deployment already has and already protects, with a label so the derived key
 * cannot be confused with the one that signs sessions. No new secret to
 * configure, nothing new to leak, and rotating the JWT secret invalidates
 * outstanding cursors — which is correct: a page boundary is not worth keeping
 * across a credential rotation.
 */
const crypto = require('node:crypto');

const LABEL = 'forge.reporting-api.cursor.v1';

/* The signing key, derived once. Falls back to a per-process random key when
   no JWT secret is configured — which happens only in a misconfigured
   deployment, and the honest behaviour there is that cursors stop working at a
   restart rather than that they are signed with a guessable constant. */
let cachedKey = null;
function signingKey() {
  if (cachedKey) return cachedKey;
  const base = process.env.JWT_SECRET || process.env.SESSION_SECRET || '';
  cachedKey = base
    ? crypto.createHmac('sha256', base).update(LABEL).digest()
    : crypto.randomBytes(32);
  return cachedKey;
}

const sign = (payload) => crypto.createHmac('sha256', signingKey())
  .update(payload).digest('base64url').slice(0, 24);

/* WHAT A CURSOR IDENTIFIES: the dataset, a fingerprint of the query it was
   issued under, and the last key of the page it ends.

   THE FINGERPRINT IS OF THE FILTERS, NOT OF THE WHOLE QUERY STRING. `limit`
   and `format` are deliberately excluded: asking for the next page in CSV, or
   in pages of 100 after a page of 500, is a reasonable thing to do and must not
   invalidate the walk. Everything that changes WHICH ROWS MATCH is in it. */
function fingerprint(dataset, filters) {
  const stable = JSON.stringify([
    dataset,
    Object.keys(filters || {}).sort().map((k) => [k, String(filters[k])]),
  ]);
  return crypto.createHash('sha256').update(stable).digest('base64url').slice(0, 16);
}

function encode({ dataset, filters, key }) {
  const body = JSON.stringify({ d: dataset, q: fingerprint(dataset, filters), k: String(key) });
  const payload = Buffer.from(body, 'utf8').toString('base64url');
  return `${payload}.${sign(payload)}`;
}

/* Decode and verify. Returns { ok, key } or { ok: false, error }.
 *
 * ONE MESSAGE FOR EVERY WAY A CURSOR CAN BE WRONG — malformed, re-signed,
 * truncated, from another dataset, from another set of filters. They are all
 * the same mistake from the caller's point of view ("do not build these
 * yourself, pass back the one you were given"), and distinguishing them would
 * describe the format to somebody trying to forge one.
 */
function decode(cursor, { dataset, filters }) {
  const bad = { ok: false, error: 'That cursor is not one this API issued for this request. Pass '
    + 'back the next_cursor from the previous page, unchanged.' };
  const raw = String(cursor || '');
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return bad;
  const payload = raw.slice(0, dot);
  const mac = raw.slice(dot + 1);

  const expected = sign(payload);
  /* Constant-time, like every other digest comparison in this application. The
     value being protected here is integrity rather than secrecy, but the
     comparison costs the same either way. */
  const a = Buffer.from(mac, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || a.length === 0 || !crypto.timingSafeEqual(a, b)) return bad;

  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch { return bad; }
  if (!parsed || parsed.d !== dataset) return bad;
  if (parsed.q !== fingerprint(dataset, filters)) return bad;
  if (typeof parsed.k !== 'string' || !parsed.k.length) return bad;
  return { ok: true, key: parsed.k };
}

module.exports = { encode, decode, fingerprint };
