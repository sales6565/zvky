/* THE PUBLIC HALF OF GETTING BACK IN (Prompt 88 Part B).
 *
 * BOTH ROUTES ARE PRE-LOGIN, which is the whole difficulty: there is no
 * req.user to scope anything by, so every refusal has to be shaped so that it
 * refuses without reporting. Read the two handlers with that in mind — the
 * sameness of their answers is the feature, not a missing branch.
 */
const { asyncRouter } = require('../async-router');
const db = require('../db');
const bcrypt = require('bcryptjs');
const reset = require('../password-reset');
const authSettings = require('../auth-settings');
const authSessions = require('../auth-sessions');
const emailOutbox = require('../email-outbox');
const passwordPolicy = require('../password-policy');
const activity = require('../activity');

const router = asyncRouter();

/* PER-ACCOUNT, ON TOP OF THE PER-ADDRESS LIMIT THE SERVER MOUNTS.
 *
 * express-rate-limit counts by address, which is the wrong unit on its own
 * twice over: a studio behind one office address shares a budget, and somebody
 * working through a list of addresses from many hosts is never counted at all.
 * So the account is counted here as well — by the identifier as TYPED, lowered,
 * because the point is to limit how often one mailbox can be mailed.
 *
 * IN MEMORY, AND THAT IS A STATED LIMIT: two workers keep two tallies, so the
 * real ceiling on a two-process deployment is twice this. It still bounds the
 * mail a mailbox can be sent and costs no table; a shared counter would need
 * one and this is not the thing to add it for.
 */
const PER_ACCOUNT_MAX = 5;
const PER_ACCOUNT_WINDOW_MS = 15 * 60 * 1000;
const tally = new Map();

function overAccountLimit(identifier) {
  const key = String(identifier || '').trim().toLowerCase();
  if (!key) return false;
  const now = Date.now();
  const hits = (tally.get(key) || []).filter((t) => now - t < PER_ACCOUNT_WINDOW_MS);
  if (hits.length >= PER_ACCOUNT_MAX) {
    tally.set(key, hits);
    return true;
  }
  hits.push(now);
  tally.set(key, hits);
  return false;
}

/* For the tests, and for a process that has been running long enough to have
   accumulated keys nobody will ask about again. */
const resetLimits = () => tally.clear();

/* ===========================================================================
 * POST /api/password-reset — "Send reset link".
 */
router.post('/', async (req, res) => {
  /* THE SWITCH IS A 404, NOT A 403. With the feature off the link is not drawn,
     so a request arriving here is either an old page or somebody poking; either
     way "this does not exist" is the honest answer and reveals nothing about
     whether it ever did. */
  if (!authSettings.forgotEnabled()) {
    return res.status(404).json({ error: 'Not found' });
  }

  const identifier = String((req.body || {}).identifier || '').trim();

  /* THE ANSWER IS DECIDED HERE, BEFORE ANY OF THE WORK. Everything below is
     done or not done behind this one sentence. */
  const answer = { ok: true, message: reset.GENERIC };

  if (!identifier) return res.json(answer);

  if (overAccountLimit(identifier)) {
    /* THE SAME SENTENCE, AND NOTHING SENT. The brief is explicit that a
       generic 200 which quietly stops sending is what a limited request gets —
       a 429 here would tell somebody probing that they had found a real
       account worth rate limiting. Logged internally so a studio can see it. */
    console.warn(`[password reset] per-account limit reached for an identifier from ${req.ip}`);
    return res.json(answer);
  }

  try {
    const user = await reset.findAccount(db, identifier);

    /* FOUR REASONS TO SEND NOTHING, and the caller is told none of them:
         no such account, no email address on it, the account is deactivated,
         and — handled further down, at the email chokepoint — the role takes no
       email at all. Each is a fact about the account, which is the one thing
       this endpoint must not be a way to ask about. */
    const sendable = Boolean(user && user.email && Number(user.is_active) !== 0);
    if (!sendable) return res.json(answer);

    const minutes = authSettings.resetMinutes();
    const issued = await reset.issue(db, {
      userId: user.id, minutes, ip: req.ip, userAgent: req.get('user-agent'),
    });

    const link = reset.linkFor(issued.token);
    if (!link) {
      /* NO CONFIGURED BASE URL, SO NO MAIL. Never the request's Host — see
         password-reset.linkFor(). The row stays, harmlessly: it expires. */
      console.warn('[password reset] APP_URL is not configured, so no link could be built.');
      return res.json(answer);
    }

    const body = reset.message({ name: user.name, link, minutes });
    /* THE CHOKEPOINT DECIDES SUPPRESSION, including the narrow exception for
       this kind of mail — see src/email-outbox.js. Not awaited for its verdict
       beyond logging: whether it was suppressed is not this reply's business. */
    const sent = await emailOutbox.enqueue(db, {
      kind: emailOutbox.KIND.passwordReset,
      to: user.email,
      recipientId: user.id,
      subject: body.subject,
      text: body.text,
    }).catch((err) => ({ ok: false, error: err.message }));

    if (!sent.ok) {
      console.warn(`[password reset] could not queue the mail: ${sent.error}`);
    }
  } catch (err) {
    /* AND AN ERROR CHANGES NOTHING THE CALLER SEES. A 500 here would be a
       signal of its own — the shape of the input that caused it. */
    console.error(`[password reset] request failed: ${err.stack || err.message}`);
  }

  return res.json(answer);
});

/* ===========================================================================
 * GET /api/password-reset/:token — is this link worth drawing a form for?
 *
 * Does NOT spend the token: somebody opening the mail on their phone and then
 * finishing on a laptop must not have burned it by looking.
 */
router.get('/:token', async (req, res) => {
  if (!authSettings.forgotEnabled()) return res.status(404).json({ error: 'Not found' });
  const got = await reset.claim(db, req.params.token);
  if (!got.ok) return res.status(400).json({ error: reset.INVALID, code: 'RESET_INVALID' });
  /* NOTHING ABOUT WHOSE IT IS. The form needs to know the link is good and the
     rules to type against; it does not need the name, and a page that greeted
     somebody by name would put that name on any screen the link reached. */
  return res.json({ ok: true, policy: passwordPolicy.describe() });
});

/* ===========================================================================
 * POST /api/password-reset/:token — set the new password.
 */
router.post('/:token', async (req, res) => {
  if (!authSettings.forgotEnabled()) return res.status(404).json({ error: 'Not found' });

  const got = await reset.claim(db, req.params.token);
  if (!got.ok) return res.status(400).json({ error: reset.INVALID, code: 'RESET_INVALID' });

  const password = String((req.body || {}).password || '');
  const again = String((req.body || {}).confirm || '');
  if (password !== again) {
    return res.status(400).json({ error: 'The two passwords do not match.', field: 'confirm' });
  }
  /* THE POLICY'S OWN SHAPE — { valid, failed, message } — and the same reply
     the change-password route gives, `failed` included, so the reset form can
     tick the rules off the way the modal in the application does. I wrote
     { ok, error } from memory first and the probe refused every valid password
     with an undefined message, which is the third shape I have invented in this
     codebase rather than looked up. */
  const verdict = passwordPolicy.check(password);
  if (!verdict.valid) {
    return res.status(400).json({ error: verdict.message, field: 'password', failed: verdict.failed });
  }

  /* SPENT FIRST, AND THE RACE IS SETTLED BY THE UPDATE rather than by the read
     above — see password-reset.spend(). Two tabs submitting together: one wins
     the row, the other is told the link is invalid, which by then it is. */
  const won = await reset.spend(db, got.row.id, got.row.user_id);
  if (!won) return res.status(400).json({ error: reset.INVALID, code: 'RESET_INVALID' });

  const { rows } = await db.query(
    'SELECT id, `name`, email FROM users WHERE id = $1', [got.row.user_id]);
  const user = rows[0];
  if (!user) return res.status(400).json({ error: reset.INVALID, code: 'RESET_INVALID' });

  const hash = await bcrypt.hash(password, 10);
  const changedAt = Date.now();
  /* AND THE FORCED-CHANGE FLAG IS CLEARED, with password_reset_at. Somebody who
     got here chose this password themselves, so the state that exists to make
     an administrator's temporary password unusable has nothing left to do —
     leaving it set would send them straight into the change-password modal. */
  await db.query(
    `UPDATE users SET password_hash = $1, password_changed_at = $2,
       must_change_password = 0, password_reset_at = NULL WHERE id = $3`,
    [hash, changedAt, user.id]
  );

  /* EVERY SESSION, AND NO AUTO-LOGIN.
   *
   * The `pwd` claim already refuses every token minted under the old password;
   * the rows are revoked so the device list agrees with that. And this route
   * hands back NO TOKEN on purpose: whoever is holding this link has proved
   * they can read the mailbox, which is not the same as having been the
   * account's owner all along, and making them type the new password once is
   * the cheapest check there is that they know it. */
  await authSessions.revokeAllFor(db, user.id, null).catch(() => {});

  const notice = reset.changedMessage({ name: user.name });
  await emailOutbox.enqueue(db, {
    kind: emailOutbox.KIND.passwordReset,
    to: user.email,
    recipientId: user.id,
    subject: notice.subject,
    text: notice.text,
  }).catch(() => {});

  /* THE AUDIT ENTRY, WITH NO TOKEN AND NO PASSWORD IN IT. Written directly
     rather than through req.activity(), because that middleware attaches the
     acting user from the request and there is nobody signed in here — the actor
     IS the account, which is what this records. */
  await activity.record(db, {
    actor: { id: user.id, name: user.name, role: null },
    module: 'auth',
    action: 'auth.password_reset_completed',
    entityType: 'user',
    entityId: user.id,
    entityLabel: user.name,
    summary: 'Set a new password using a reset link, and every device was signed out',
  }).catch(() => {});

  console.log(`Password reset completed for ${user.email}.`);
  return res.json({ ok: true, message: 'Your password has been changed. Sign in with it now.' });
});

module.exports = router;
module.exports.resetLimits = resetLimits;
module.exports.PER_ACCOUNT_MAX = PER_ACCOUNT_MAX;
