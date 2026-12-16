/* GETTING BACK IN (Prompt 88 Part B).
 *
 * THE THING THIS MUST NOT DO is tell anybody whether an account exists. Every
 * path through request() ends in the same answer, and that is not a nicety: the
 * form is public, so a reply that differed between "sent" and "no such person"
 * would turn it into a way to ask whether an address works here — and the answer
 * "yes, and they are a director" is worth having before writing a phishing mail.
 *
 * SO THE WORK IS DONE AFTER THE ANSWER IS DECIDED, not before. request() settles
 * what it will say first and then does as much or as little as the case needs,
 * which also keeps the shapes of the two cases closer in time than a branch that
 * returns early would.
 *
 * WHAT IS STORED: a SHA-256 of 32 random bytes, an expiry, and who asked from
 * where. Not the token. A reader of this table — a backup, a dump, a support
 * query — holds nothing that can be presented, which is the same bargain
 * src/auth-sessions.js makes and for the same reason.
 */
const crypto = require('crypto');

const TOKEN_BYTES = 32;
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

/* THE ONE SENTENCE THE FORM EVER GETS. Exported so the route, the tests and the
   page cannot each have their own idea of it. */
const GENERIC = 'If an account matches, a reset link has been sent to its email address.';
const INVALID = 'This link is invalid or has expired. Request a new one.';

const unavailable = (err) => /doesn't exist|no such table|Unknown column/i
  .test((err && (err.sqlMessage || err.message)) || '');

/* WHO, BY EITHER NAME. The form takes "username or work email", so both are
   tried — and `lower()` on the column because an address is one mailbox
   however it is typed. */
async function findAccount(db, identifier) {
  const id = String(identifier || '').trim();
  if (!id) return null;
  try {
    const { rows } = await db.query(
      `SELECT id, \`name\`, email, \`role\`, is_active
         FROM users
        WHERE lower(email) = lower($1) OR lower(\`name\`) = lower($1)
        LIMIT 1`,
      [id]
    );
    return rows[0] || null;
  } catch (err) {
    if (unavailable(err)) return null;
    throw err;
  }
}

/* A NEW LINK INVALIDATES THE OLD ONES. Somebody who asks twice because the
   first mail was slow must not end up with two live links, and somebody who
   asked by mistake should be able to make the first one dead by asking again. */
async function issue(db, { userId, minutes, ip = null, userAgent = null }) {
  const token = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
  const id = crypto.randomUUID();
  await db.query(
    `UPDATE password_resets SET used_at = NOW()
      WHERE user_id = $1 AND used_at IS NULL`,
    [userId]
  );
  await db.query(
    `INSERT INTO password_resets
       (id, user_id, token_hash, expires_at, requested_ip, user_agent)
     VALUES ($1, $2, $3, DATE_ADD(NOW(), INTERVAL $4 MINUTE), $5, $6)`,
    [id, userId, sha256(token), Number(minutes) || 30, ip || null,
      String(userAgent || '').slice(0, 255) || null]
  );
  return { id, token };
}

/* IS THIS LINK GOOD? One answer for every way of being bad, for the same reason
   the request is one answer: "expired" tells somebody holding a stale link that
   it was once real, and "already used" tells them somebody acted on it. */
async function claim(db, token) {
  const presented = String(token || '');
  if (!presented) return { ok: false };
  try {
    const { rows } = await db.query(
      `SELECT * FROM password_resets
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
        LIMIT 1`,
      [sha256(presented)]
    );
    const row = rows[0];
    if (!row) return { ok: false };
    return { ok: true, row };
  } catch (err) {
    if (unavailable(err)) return { ok: false };
    throw err;
  }
}

/* SPENT, AND EVERY OTHER ONE OF THEIRS WITH IT. Single use is enforced by this
   UPDATE's own WHERE rather than by the caller having checked a moment ago:
   two requests arriving together both pass claim(), and only one of them can
   change a row that is still unused. The caller treats a false as a refusal. */
async function spend(db, rowId, userId) {
  const { result } = await db.query(
    'UPDATE password_resets SET used_at = NOW() WHERE id = $1 AND used_at IS NULL',
    [rowId]
  );
  const won = Number((result && (result.affectedRows ?? result.rowCount)) || 0) > 0;
  if (!won) return false;
  await db.query(
    'UPDATE password_resets SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL',
    [userId]
  );
  return true;
}

/* HOUSEKEEPING (item 8). Touches password_resets and nothing else, and only
   rows older than a week — a used or expired row is kept that long because it
   is the only record that a reset happened at all, and the audit entry names
   the act but not the row. */
const PURGE_AFTER_DAYS = 7;
async function purge(db) {
  try {
    const { result } = await db.query(
      `DELETE FROM password_resets
        WHERE created_at < DATE_SUB(NOW(), INTERVAL ${PURGE_AFTER_DAYS} DAY)`
    );
    return Number((result && (result.affectedRows ?? result.rowCount)) || 0);
  } catch (err) {
    if (unavailable(err)) return 0;
    throw err;
  }
}

/* THE LINK. Built from the configured base URL and NEVER from the request's
 * Host header — a header the caller sets is a header the caller can set to
 * their own site, and a reset link is exactly what they would want to point
 * there. With no APP_URL configured this returns null and the caller sends
 * NOTHING, which is the safe end of that: a studio that has not set it gets no
 * mail rather than a link to wherever the request claimed to be going. */
function linkFor(token) {
  const base = String(process.env.APP_URL || '').replace(/\/+$/, '');
  if (!base) return null;
  return `${base}/?reset=${encodeURIComponent(token)}`;
}

/* THE MESSAGE. No password, no token in the subject, and the person's FIRST
   NAME only — a mail that spelled out the account's username would be a
   username in whatever inbox it reached, including a wrong one. */
function message({ name, link, minutes }) {
  const first = String(name || '').trim().split(/\s+/)[0] || 'there';
  const text = [
    `Hello ${first},`,
    '',
    'Somebody asked to reset the password for your Forge account. If that was you, '
      + 'open this link to choose a new one:',
    '',
    link,
    '',
    `The link works once and expires in ${minutes} minutes.`,
    '',
    'If you did not ask for this, ignore this email. Your password has not changed '
      + 'and nobody has been told that this address has an account.',
  ].join('\n');
  return { subject: 'Reset your Forge password', text };
}

const changedMessage = ({ name }) => {
  const first = String(name || '').trim().split(/\s+/)[0] || 'there';
  return {
    subject: 'Your Forge password was changed',
    text: [
      `Hello ${first},`,
      '',
      'Your Forge password has just been changed, and every device that was signed in '
        + 'has been signed out.',
      '',
      'If this was not you, tell your administrator now — whoever changed it can sign in '
        + 'as you until it is changed again.',
    ].join('\n'),
  };
};

module.exports = {
  TOKEN_BYTES, GENERIC, INVALID, PURGE_AFTER_DAYS,
  sha256, findAccount, issue, claim, spend, purge, linkFor, message, changedMessage,
};
