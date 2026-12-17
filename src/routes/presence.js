/* "FORGE IS OPEN" (Prompt 90 Part B).
 *
 * One route. A signed-in page says so about once a minute and the server
 * decides, from its own clock, whether that minute is one the evening rule
 * needs evidence for.
 *
 * WHAT THIS ROUTE DOES NOT DO, and each is deliberate:
 *
 *   it does not read a time from the caller. The body carries no instant and
 *     none would be read if it did. A page that could name its own minutes
 *     could name minutes it was not open for, and those minutes are the one
 *     thing this table is evidence OF.
 *   it does not check the session itself. authenticate() already re-reads the
 *     account on every request, refuses an inactive one, and refuses a
 *     remembered session that has been revoked or has expired
 *     (SESSION_REVOKED, Prompt 88). A second opinion here would be a second
 *     place to get it wrong, and the brief's "valid session, user active" is
 *     exactly what that middleware already answers.
 *   it does not accept anything after the fact. There is no queue, no catch-up
 *     and no backfill: a page that was closed, offline or signed out simply
 *     sent nothing, and nothing is what that minute is worth. Said plainly
 *     because an offline queue is the obvious next feature request and it
 *     would turn evidence into assertion.
 *   it does not tell a caller whether the rule is running. The reply says
 *     whether this ping was kept and nothing more; a page polls /auth/me for
 *     the switch like every other setting.
 *
 * IT IS NOT GATED BY A SWITCH CHECK OF ITS OWN. presence.record() asks
 * presenceSettings.effectiveAt() and stores nothing while the rule is off, so
 * the route is always mounted and always answers 200 — which is what lets a
 * page keep pinging across the switch being armed without a reload. There is
 * nothing to hide: the route reveals no data and writes nothing while off.
 */
const { asyncRouter } = require('../async-router');

const router = asyncRouter();
const db = require('../db');
const { authenticate } = require('../middleware/auth');
const presence = require('../presence');

/* PER-PERSON AND IN MEMORY, like the per-account tally on the password-reset
 * route. A page pings once a minute; this allows a generous twelve, which
 * covers a desktop app, an installed app and a browser all open at once on
 * three devices without any of them being refused, and still stops a loop.
 *
 * In memory and not in the database on purpose: it is a rate limit, not a
 * record, and a restart forgetting it is the correct behaviour rather than a
 * gap. Two processes each allow twelve; the limit is a brake, not a quota. */
const WINDOW_MS = 60 * 1000;
const PER_WINDOW = 12;
const tally = new Map();

function tooMany(userId, now = Date.now()) {
  const seen = (tally.get(userId) || []).filter((t) => now - t < WINDOW_MS);
  /* Swept on read rather than on a timer: the map only grows for people who are
     pinging, and their own next ping is what tidies them up. */
  if (seen.length >= PER_WINDOW) { tally.set(userId, seen); return true; }
  seen.push(now);
  tally.set(userId, seen);
  return false;
}

router.post('/ping', authenticate, async (req, res) => {
  if (tooMany(req.user.id)) {
    return res.status(429).json({ error: 'Too many signals. Slow down.', code: 'rate_limited' });
  }
  /* THE ONLY THING THE BODY MAY SAY. A boolean, and only consulted while the
     activity switch is on. Never what was done, never where. */
  const active = req.body && req.body.active === false ? false : true;
  const outcome = await presence.record(db, req.user.id, { active });
  return res.json({ stored: Boolean(outcome.stored) });
});

module.exports = router;
