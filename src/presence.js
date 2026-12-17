/* WHO HAD FORGE OPEN, AND FOR WHICH MINUTES (Prompt 90 Part B).
 *
 * The evening rule needs one fact and no others: between the cutoff and the end
 * of the studio's day, which minutes did this person have Forge open and signed
 * in. Everything here exists to answer that and to answer nothing else.
 *
 * WHAT IS DELIBERATELY NOT COLLECTED, because a presence log is the kind of
 * thing that grows into attendance surveillance a feature at a time:
 *
 *   nothing outside the evening window. A ping at 11am is answered and
 *     dropped. The rule has no use for it, so keeping it would be recording
 *     when people are at their desks for no stated purpose.
 *   nothing on a day the studio is shut, for the same reason.
 *   nothing at all while the rule is off or not yet effective.
 *   no page, no project, no asset, no address, no user agent. An interval and
 *     a boolean.
 *
 * THE SERVER'S CLOCK ONLY. A ping carries no time. A page that could name its
 * own minutes could name minutes it was not open for, and the one thing this
 * table is evidence OF is exactly that.
 *
 * MERGED INTERVALS, NOT A ROW PER PING. A sixty-second ping per person is some
 * thousands of rows a day on shared hosting, to answer a question that only
 * ever asks whether a minute was covered. A ping extends the last interval when
 * it falls within the gap setting and starts a new one when it does not — which
 * is the whole of the "is the app still open" judgement, in one place.
 *
 * AND THE INTERVAL IS first-ping-to-last-ping, which UNDER-claims by design. A
 * ping at 19:10 and another at 19:11 prove the app was open from 19:10 to
 * 19:11; they say nothing about 19:09. Opening the interval at the first ping
 * rather than a minute before it means a person is never credited with a minute
 * there is no signal for — the right direction to be wrong in for a rule that
 * can only subtract.
 */

const crypto = require('crypto');
const workingTime = require('./working-time');
const workSchedule = require('./work-schedule');
const presenceSettings = require('./presence-settings');

const RETENTION_DAYS = 90;
const SWEEP_HOURS = 6;

function unavailable(err) {
  const code = err && (err.code || err.errno);
  return code === 'ER_NO_SUCH_TABLE' || code === 1146;
}

/* THE EVENING WINDOW ON THE IST DAY THAT CONTAINS `at`, or null when there is
 * not one. Null means "do not store, do not consult" and covers all three
 * reasons at once: the studio is shut that day, the instant is before the
 * cutoff, or it is at or after the end of recording.
 *
 * spansOn() IS WHAT DECIDES WHETHER THE STUDIO IS OPEN, not a weekday test of
 * its own: it is already the one funnel that knows about holidays, weekly offs
 * and named recording windows, and a second opinion here is how a holiday ends
 * up recorded by one half of a feature and not the other. */
function windowFor(at, schedule = workSchedule.trackingWindow(), settings = presenceSettings.current()) {
  const { day } = workingTime.istPartsOf(Number(at));
  if (!workingTime.spansOn(day, schedule).length) return null;
  const cutoff = Number(settings.cutoffMin);
  const end = Number(schedule.dayEnd);
  if (!Number.isInteger(cutoff) || !Number.isInteger(end) || cutoff >= end) return null;
  const from = workingTime.instantAt(day, cutoff);
  const to = workingTime.instantAt(day, end);
  if (Number(at) < from || Number(at) >= to) return null;
  return [from, to];
}

/* Record a ping. Returns what happened, for the route's reply and for tests:
 *   { stored:false, reason }            nothing was written, and why
 *   { stored:true, extended:true,  id } the open interval grew to this instant
 *   { stored:true, extended:false, id } a new interval began here
 */
async function record(db, userId, { at = Date.now(), active = true } = {}) {
  const settings = presenceSettings.current();
  /* THE SWITCH AND THE EFFECTIVE-FROM MOMENT, ASKED FIRST. While the rule is
     not running there is nothing to be evidence for, so there is nothing to
     keep — see the note at the top. */
  if (!presenceSettings.effectiveAt(at)) return { stored: false, reason: 'rule-not-effective' };
  const window = windowFor(at);
  if (!window) return { stored: false, reason: 'outside-window' };

  const flag = active ? 1 : 0;
  let rows = [];
  try {
    ({ rows } = await db.query(
      `SELECT id, start_at, end_at, active,
              TIMESTAMPDIFF(SECOND, end_at, FROM_UNIXTIME($1)) AS gapSeconds
         FROM user_presence
        WHERE user_id = $2 AND end_at >= FROM_UNIXTIME($3) AND end_at <= FROM_UNIXTIME($4)
        ORDER BY end_at DESC
        LIMIT 1`,
      [Math.floor(at / 1000), userId, Math.floor(window[0] / 1000), Math.floor(at / 1000)]
    ));
  } catch (err) {
    if (unavailable(err)) return { stored: false, reason: 'no-table' };
    throw err;
  }

  const last = rows[0];
  const gapAllowed = Number(settings.gapMinutes) * 60;
  /* EXTENDED ONLY WHEN THE FLAG MATCHES TOO. With the activity switch on, a
     stretch where nobody touched the keyboard is a DIFFERENT interval, not a
     continuation of the one before it — otherwise an idle hour inside an open
     tab would be swallowed by the active minute that preceded it. */
  const extend = last
    && Number(last.gapSeconds) >= 0
    && Number(last.gapSeconds) <= gapAllowed
    && Number(last.active) === flag;

  if (extend) {
    await db.query(
      `UPDATE user_presence
          SET end_at = FROM_UNIXTIME($1), last_ping_at = FROM_UNIXTIME($2)
        WHERE id = $3`,
      [Math.floor(at / 1000), Math.floor(at / 1000), last.id]
    );
    return { stored: true, extended: true, id: last.id };
  }

  const id = crypto.randomUUID();
  await db.query(
    `INSERT INTO user_presence (id, user_id, start_at, end_at, last_ping_at, active)
     VALUES ($1, $2, FROM_UNIXTIME($3), FROM_UNIXTIME($4), FROM_UNIXTIME($5), $6)`,
    [id, userId, Math.floor(at / 1000), Math.floor(at / 1000), Math.floor(at / 1000), flag]
  );
  return { stored: true, extended: false, id };
}

/* The intervals to CREDIT, for one person over one span, as [startMs, endMs]
 * pairs clipped to that span and merged.
 *
 * `active` is filtered here rather than at write time so that turning the
 * activity switch on or off changes what counts from that moment WITHOUT
 * needing a backfill of a flag nobody recorded — the flag is always stored, and
 * only consulted while the switch asks for it. */
async function intervalsFor(db, userId, fromMs, toMs, settings = presenceSettings.current()) {
  if (!(Number(toMs) > Number(fromMs))) return [];
  let rows = [];
  try {
    ({ rows } = await db.query(
      `SELECT UNIX_TIMESTAMP(start_at) AS s, UNIX_TIMESTAMP(end_at) AS e, active
         FROM user_presence
        WHERE user_id = $1 AND end_at >= FROM_UNIXTIME($2) AND start_at <= FROM_UNIXTIME($3)
        ORDER BY start_at`,
      [userId, Math.floor(Number(fromMs) / 1000), Math.ceil(Number(toMs) / 1000)]
    ));
  } catch (err) {
    if (unavailable(err)) return [];
    throw err;
  }
  const wanted = rows
    .filter((r) => (settings.requireActivity ? Number(r.active) === 1 : true))
    .map((r) => [
      Math.max(Number(fromMs), Number(r.s) * 1000),
      Math.min(Number(toMs), Number(r.e) * 1000),
    ])
    .filter(([a, b]) => b > a);
  return workingTime.merge(wanted);
}

/* THE INVERSE, which is what the counting function actually wants: the stretches
 * of [from, to) that presence does NOT cover. Expressed this way because
 * countedSeconds() already takes windows to SUBTRACT — leave windows — so the
 * evening rule becomes more of those rather than a second mechanism beside
 * them. One subtraction path, one counting function. */
async function absentWindows(db, userId, fromMs, toMs, settings = presenceSettings.current()) {
  const present = await intervalsFor(db, userId, fromMs, toMs, settings);
  return workingTime.subtract([[Number(fromMs), Number(toMs)]], present);
}

async function sweep(db, days = null) {
  const configured = Number(presenceSettings.current().retentionDays);
  const window = Number.isFinite(Number(days)) && Number(days) > 0 ? Number(days)
    : (Number.isFinite(configured) && configured > 0 ? configured : RETENTION_DAYS);
  const { result } = await db.query(
    `DELETE FROM user_presence WHERE end_at < (NOW() - INTERVAL ${Number(window)} DAY)`
  ).catch((err) => {
    if (unavailable(err)) return { result: { affectedRows: 0 } };
    throw err;
  });
  return { removed: (result && result.affectedRows) || 0, days: window };
}

function schedule(db, logLine = console.log) {
  const run = () => sweep(db)
    .then((r) => {
      if (r.removed) logLine(`[presence] forgot ${r.removed} interval(s) older than ${r.days} days.`);
    })
    .catch((err) => logLine(`[presence] sweep failed: ${err.sqlMessage || err.message}`));
  run();
  const timer = setInterval(run, SWEEP_HOURS * 60 * 60 * 1000);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = {
  RETENTION_DAYS, SWEEP_HOURS,
  windowFor, record, intervalsFor, absentWindows, sweep, schedule,
};
