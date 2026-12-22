/* THE LEDGER BEHIND THE NEXT-WORKING-DAY RESUME (Prompt 95 item 2).
 *
 * ===========================================================================
 * WHAT THIS IS, AND — MORE IMPORTANTLY — WHAT IT IS NOT.
 *
 * It is NOT a queue that drives the resume. The resume is driven by the paused
 * session row, as it has been since the lunch resume was built: resumeOverdue()
 * in src/work-log.js reads the sessions put down with a day-end reason and
 * starts them again through the same start() a person's own button calls. A
 * second structure deciding "should this come back" would be a second answer to
 * that question, and two answers drift the first time something closes a session
 * without remembering to dequeue it.
 *
 * It IS the record of what was owed and what became of it. Before this, a timer
 * that did not come back in the morning left a line in a server log and nothing
 * on screen — which is exactly the kind of thing somebody asks about and nobody
 * can answer. Each day-end pause writes one row here; the sweep settles it as
 * `done` or `lapsed` with the reason; scripts/time-audit.js prints it, the page
 * explains it, and the one-working-day staleness rule is read off it.
 *
 * ===========================================================================
 * THE STALENESS RULE IS A DATE, NOT AN AGE.
 *
 * `eligible_date` is the IST date the resume is FOR: the first working day at or
 * after the pause. A row still pending once that date has passed has missed its
 * day and lapses as `stale`. The brief asks for exactly one working day of
 * patience — "resume at 09:30 on the next working day" — and a date says that
 * precisely, where an age in hours would have to be re-derived against weekends
 * and holidays at every reading.
 *
 * ===========================================================================
 * THREE THINGS STOP A ROW BEING WRITTEN AT ALL, and all three are asked here
 * rather than at the three call sites: the switch being off, the person not
 * holding `timer.auto_resume`, and the pause being a BREAK rather than a day end
 * (recording picks up again on the same IST day, so nothing about the day was
 * taken away and the existing same-day resume handles it untouched).
 */
const crypto = require('crypto');
const workingTime = require('./working-time');

const unavailable = (err) => /doesn't exist|no such table|Unknown column/i.test(
  (err && (err.sqlMessage || err.message)) || ''
);

/* WHY A LAPSE HAPPENED, as one list rather than free text: the page and the
   audit script both read these, and a typo in a sentence would be a reason that
   matches nothing. */
const LAPSE = {
  stale: 'stale',                   // its working day came and went
  switch_off: 'switch_off',         // the studio turned the resume off meanwhile
  no_permission: 'no_permission',   // timer.auto_resume was taken away meanwhile
  not_working_day: 'not_working_day',   // on leave or on vacation all of it
  timesheet_owed: 'timesheet_owed',     // the previous-day gate blocks the start
  stage_changed: 'stage_changed',       // submitted, delivered, moved
  reassigned: 'reassigned',             // somebody else holds it now
  on_hold: 'on_hold',                   // the asset or its project is on Hold
  user_inactive: 'user_inactive',       // deactivated overnight
  day_complete: 'day_complete',         // their hours were already done
  started_by_hand: 'started_by_hand',   // they pressed Start before the sweep
  busy_elsewhere: 'busy_elsewhere',     // another round of theirs is running
  freelancer: 'freelancer',             // outsourced work never has a timer
};

/* May this person's timer come back at all? The switch first, because it is a
   synchronous read of a mirror and the permission is a query. */
async function mayResume(db, userId) {
  try {
    if (!require('./auto-resume-settings').enabled()) return { ok: false, reason: LAPSE.switch_off };
  } catch { return { ok: false, reason: LAPSE.switch_off }; }
  try {
    const { rows } = await db.query('SELECT role, is_active FROM users WHERE id = $1', [userId]);
    if (!rows.length) return { ok: false, reason: LAPSE.user_inactive };
    if (rows[0].is_active !== undefined && rows[0].is_active !== null
        && !Number(rows[0].is_active)) {
      return { ok: false, reason: LAPSE.user_inactive };
    }
    const keys = await require('./role-permissions').effectiveFor(db, rows[0].role, userId);
    if (!keys.has('timer.auto_resume')) return { ok: false, reason: LAPSE.no_permission };
    return { ok: true, reason: null };
  } catch (err) {
    /* AN UNMIGRATED DEPLOYMENT OWES NOTHING. Failing open here would queue a
       resume for a studio whose permissions table does not exist yet, and the
       sweep would then start timers nobody had been told about. */
    if (!unavailable(err)) throw err;
    return { ok: false, reason: LAPSE.no_permission };
  }
}

/* The IST date a pause at `at` should come back on: the first working day at or
   after it. Null when the schedule has no working days at all, which Settings
   will not save but a hand-edited database could hold. */
function eligibleDateFor(at, schedule) {
  const opens = workingTime.resumesAt(Number(at), schedule);
  if (opens === null) return null;
  return workingTime.istDateOf(workingTime.istPartsOf(opens).day);
}

/* Does recording pick up again on the same IST day this pause landed on? Then it
   is a break, not a day end, and the ledger wants nothing to do with it. */
function sameDay(at, schedule) {
  const opens = workingTime.resumesAt(Number(at), schedule);
  if (opens === null) return false;
  return workingTime.istPartsOf(Number(at)).day === workingTime.istPartsOf(opens).day;
}

/* ONE ROW PER DAY-END PAUSE. Returns what it did, so the sweep can log it and a
   test can assert it rather than inferring from the table. */
async function queue(db, { userId, assetId, sessionId, reason, at, schedule }) {
  if (!userId || !assetId) return { queued: false, why: 'incomplete' };
  if (sameDay(at, schedule)) return { queued: false, why: 'break' };

  /* OUTSOURCED WORK NEVER HAS A TIMER (Prompt 86), so it is never owed a
     resume. Asked here as well as at the start, because a row written for one
     would be a promise the start function is bound to refuse. */
  try {
    const { rows } = await db.query(
      `SELECT 1 AS outsourced FROM outsource_assignments oa
        WHERE oa.asset_id = $1 AND oa.status <> 'cancelled' LIMIT 1`, [assetId]
    );
    if (rows.length) return { queued: false, why: LAPSE.freelancer };
  } catch (err) { if (!unavailable(err)) throw err; }

  const may = await mayResume(db, userId);
  if (!may.ok) return { queued: false, why: may.reason };

  const date = eligibleDateFor(at, schedule);
  if (date === null) return { queued: false, why: 'no working days' };

  try {
    await db.query(
      `INSERT INTO pending_timer_resumes
         (id, user_id, asset_id, source_session_id, eligible_date, state, reason)
       VALUES ($1,$2,$3,$4,$5,'pending',$6)
       ON DUPLICATE KEY UPDATE eligible_date = $5`,
      [crypto.randomUUID(), userId, assetId, sessionId || null, date, reason || null]
    );
  } catch (err) {
    if (!unavailable(err)) throw err;
    return { queued: false, why: 'unmigrated' };
  }
  return { queued: true, eligibleDate: date };
}

/* Settle the row a resume came from. Keyed on the SOURCE session, which is what
   the unique index is on, so a double sweep settles the same row twice to the
   same value rather than writing a second one. */
async function settle(db, sessionId, state, reason = null, resumedSessionId = null) {
  if (!sessionId) return false;
  try {
    const { result } = await db.query(
      `UPDATE pending_timer_resumes
          SET state = $1, reason = COALESCE($2, reason), resolved_at = NOW(),
              resumed_session_id = COALESCE($3, resumed_session_id)
        WHERE source_session_id = $4 AND state = 'pending'`,
      [state, reason, resumedSessionId, sessionId]
    );
    return Boolean(result && result.affectedRows);
  } catch (err) {
    if (!unavailable(err)) throw err;
    return false;
  }
}

/* ROWS WHOSE DAY HAS PASSED. Run at the top of the resume sweep, so a stale row
   is lapsed before anything looks at it rather than resumed late. */
async function lapseStale(db, now = Date.now()) {
  const today = workingTime.istDateOf(workingTime.istPartsOf(now).day);
  try {
    const { rows } = await db.query(
      `SELECT source_session_id AS sessionId, user_id AS userId, asset_id AS assetId
         FROM pending_timer_resumes
        WHERE state = 'pending' AND eligible_date < $1`, [today]
    );
    if (!rows.length) return [];
    await db.query(
      `UPDATE pending_timer_resumes
          SET state = 'lapsed', reason = $1, resolved_at = NOW()
        WHERE state = 'pending' AND eligible_date < $2`, [LAPSE.stale, today]
    );
    return rows;
  } catch (err) {
    if (!unavailable(err)) throw err;
    return [];
  }
}

/* What is owed, or was owed, for one person on one IST date — what
   scripts/time-audit.js prints and what a test reads. */
async function forDay(db, userId, date) {
  try {
    const { rows } = await db.query(
      `SELECT p.id, p.asset_id AS assetId, a.\`code\`, a.\`name\`,
              p.source_session_id AS sessionId, p.eligible_date AS eligibleDate,
              p.state, p.reason, p.created_at AS createdAt, p.resolved_at AS resolvedAt,
              p.resumed_session_id AS resumedSessionId
         FROM pending_timer_resumes p
         LEFT JOIN assets a ON a.id = p.asset_id
        WHERE p.user_id = $1 AND p.eligible_date = $2
        ORDER BY p.created_at`, [userId, date]
    );
    return rows;
  } catch (err) {
    if (!unavailable(err)) throw err;
    return [];
  }
}

/* IS THIS PAUSE STILL OWED A RESUME? The veto half of the ledger.
 *
 * The session row says WHAT could come back; this says WHETHER it is still
 * owed. Without it the ledger would only be a diary: lapseStale() would write
 * `lapsed` and the sweep, which reads sessions rather than rows, would resume
 * the session anyway and the two would say opposite things about the same
 * morning. The staleness rule, the switch and the key are all enforced through
 * this one answer.
 *
 * It is asked ONLY of a cross-day pause. A break has no ledger row by design —
 * see queue() — and gating it on one would stop the same-day resume that has
 * worked since lunch breaks were built.
 */
async function isOwed(db, sessionId) {
  if (!sessionId) return true;
  try {
    const { rows } = await db.query(
      "SELECT state FROM pending_timer_resumes WHERE source_session_id = $1", [sessionId]
    );
    /* NO ROW MEANS "NOT THIS LEDGER'S BUSINESS", NOT "NOT OWED", and getting
     * that the wrong way round broke the overnight resume outright.
     *
     * Every session paused before this table existed has no row — including the
     * one somebody left running the evening before the deployment. Reading the
     * absence as a refusal meant those rounds would never come back, silently,
     * and the first version of this function did exactly that: a holiday test
     * that had always resumed its stretch stopped, and in production it would
     * have been every pause older than the migration.
     *
     * So the veto is only ever exercised by a row that EXISTS and has been
     * settled — lapsed or done. That is what the staleness rule needs it for,
     * and nothing else: the switch and the key are asked again per person
     * inside the sweep, so a pause from a time the switch was off is refused
     * there rather than by the lack of a row here. */
    if (!rows.length) return true;
    return rows[0].state === 'pending';
  } catch (err) {
    /* AN UNMIGRATED DEPLOYMENT KEEPS ITS OLD BEHAVIOUR: before this table
       existed every cross-day off_hours pause was resumed, and a studio that has
       not run the migration must not silently lose that. */
    if (!unavailable(err)) throw err;
    return true;
  }
}

module.exports = {
  LAPSE, mayResume, eligibleDateFor, sameDay, queue, settle, lapseStale, forDay, isOwed,
};
