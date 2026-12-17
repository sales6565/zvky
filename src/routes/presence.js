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
const { authenticate, can } = require('../middleware/auth');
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

/* ---------------------------------------------------------------------------
 * WHO WAS ONLINE, FOR ONE PERSON AND ONE DAY (Prompt 90 Part E).
 *
 * The read that answers "why is my Tuesday evening worth twenty minutes".
 *
 * YOUR OWN NEEDS NO PERMISSION. Somebody whose hours the rule has reduced is
 * entitled to see the evidence it used; making that a grantable key would mean
 * a studio could run the rule on people and refuse them the reason.
 *
 * SOMEBODY ELSE'S NEEDS time.view_presence, Super Admin only by default and
 * marked dangerous. The counted FIGURE is ordinary reporting and the keys on
 * the Artist Report already cover it; the INTERVALS are a list of when a named
 * person was and was not at their machine, which is attendance data and a
 * separate decision.
 *
 * INTERVALS AND NOTHING ELSE. No page, no project, no asset, no address, no
 * user agent — there is nothing else in the table to leak, which is the point
 * of having built it that way.
 */
router.get('/:userId', authenticate, async (req, res) => {
  const target = String(req.params.userId || '');
  const own = target === req.user.id;
  if (!own && !can(req, 'time.view_presence')) {
    return res.status(403).json({
      error: 'You cannot see who was online after the cutoff.',
      code: 'forbidden',
    });
  }

  const date = String((req.query || {}).date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'A date is needed, as YYYY-MM-DD.', code: 'bad_date' });
  }
  const workingTime = require('../working-time');
  const day = workingTime.istPartsOf(new Date(`${date}T06:00:00+05:30`).getTime()).day;
  const window = presence.windowOnDay(day);
  if (!window) {
    /* NOT AN ERROR. A day the studio was shut, or a cutoff that does not leave
       an evening, simply has no window — and saying so is more useful than an
       empty list that reads as "nobody was online". */
    return res.json({ date, window: null, intervals: [], reason: 'no-evening-window' });
  }
  const intervals = await presence.intervalsFor(db, target, window[0], window[1]);
  return res.json({
    date,
    window: [new Date(window[0]).toISOString(), new Date(window[1]).toISOString()],
    intervals: intervals.map(([from, to]) => ({
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      seconds: Math.round((to - from) / 1000),
    })),
  });
});

module.exports = router;
