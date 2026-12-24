// When work started and when it was handed in.
//
// One row in work_sessions per stretch of work: opened when somebody clicks
// Accept and Start or Resume, closed when they submit for review, put the task
// on hold, or the asset moves to somebody else. `seconds` on the closed row is
// the elapsed wall-clock time between those two stamps.
//
// WHAT THIS USED TO BE, AND WHERE IT HAS ARRIVED. This was a running timer with
// Pause and Resume, and `seconds` meant active worked time — a round could hold
// several rows, one per unpaused stretch. The studio removed that: a round
// recorded two timestamps and nothing else, and Time Spent was the difference
// between them, lunch and evenings and weekends included.
//
// Hold reopens the middle ground, deliberately and with the cost understood.
// Time Spent is once again the SUM of a round's rows rather than the span of
// it, so declared holds are excluded — but nothing forces anybody to declare
// one. The number is therefore neither turnaround nor effort: it is elapsed
// time less whatever was actually put down on purpose, and its accuracy rests
// on people clicking the button, exactly as the Time Sheet's does. That is the
// studio's agreed definition, arrived at knowingly, not an oversight.
//
// The invariant everything here protects is unchanged: AT MOST ONE OPEN SESSION
// PER ASSET. start() refuses while one is open, which is what makes a
// double-click, a second tab, or two people racing each other harmless —
// whoever is second gets a clear 409, not a second start stamp.
//
// Note it is per ASSET, not per person. Nothing stops one person holding
// several assets open at once, and under wall-clock each of them counts the
// same hours. src/idle.js takes the union of the intervals rather than their
// sum for exactly that reason.

const { v4: uuid } = require('uuid');
const workingTime = require('./working-time');
const workSchedule = require('./work-schedule');
const holidays = require('./holidays');
/* No cycle: asset-settings reads only the database. */
const assetSettings = require('./asset-settings');

/* Why a session ended. Absent on every row written before this change, which is
 * what tells the reports where the meaning of `seconds` switches from active
 * time to elapsed time — see cutover() below. */
const REASONS = {
  submitted: 'submitted',     // handed in for review
  reassigned: 'reassigned',   // somebody else has it now
  unassigned: 'unassigned',   // taken off everybody
  moved: 'moved',             // the asset was put in a status nobody works in
  held: 'held',               // put down on purpose, to be picked up again
  off_hours: 'off_hours',     // the studio shut with this still running
  on_leave: 'on_leave',       // the person is on leave for this part of the day
  /* THE WHOLE PROJECT WAS PAUSED (Prompt 82). A pause like the three above it,
     and like on_leave it is never resumed on anybody's behalf: taking a project
     off Hold restarts nothing, because the studio deciding to resume a project
     is not the same as each artist being back at their desk on it. */
  project_hold: 'project_hold',
  /* THE PERSON'S OWN DAY IS COMPLETE (Prompt 92). A pause like the four above
     it, and like on_leave and project_hold it is never resumed on anybody's
     behalf — there is nothing left of the day to resume into. It is the first
     reason here that is about the PERSON rather than the studio or the asset,
     which is why the sweep has to ask it per session owner rather than once. */
  daily_hours_reached: 'daily_hours_reached',
};

/* The two reasons that are a PAUSE rather than a hand-in.
 *
 * 'held' is somebody putting the work down; 'off_hours' is the studio closing
 * around them. They differ in who decided and in what the screen says, and in
 * nothing else: both leave the round open, both free the one-active-task slot,
 * both are picked up again with Resume, and neither is a submission. So every
 * predicate that used to ask `= 'held'` asks this list instead, and the two
 * cannot drift apart — a new pause reason is one entry here rather than a grep
 * for the word 'held' across three files.
 */
/* 'on_leave' JOINS THEM, AND IS THE ONE THAT IS NEVER RESUMED AUTOMATICALLY.
 * It is a pause in every sense the two above are — the round stays open, the
 * one-active-task slot is freed, Resume picks it up — which is why it is on
 * this list rather than being a close. What it is not is a thing the studio can
 * undo on the person's behalf: resumeOverdue() reopens sessions whose reason is
 * off_hours and only those, so a leave pause falls out of that sweep by being a
 * different word, and the person starts again themselves when their window
 * ends. That is what the brief asked for, and it is also the honest reading —
 * the studio closing is the studio's doing, somebody being away is not. */
const PAUSE_REASONS = [REASONS.held, REASONS.off_hours, REASONS.on_leave,
  REASONS.project_hold, REASONS.daily_hours_reached];
const PAUSED_SQL = `IN (${PAUSE_REASONS.map((r) => `'${r}'`).join(', ')})`;

/* When the studio is open, read fresh on every call.
 *
 * work-schedule keeps one row mirrored in memory, so this is a property read
 * rather than a query — but it is read at the moment it is needed rather than
 * captured once, because a Super Admin can change the window in Settings while
 * the server is up and a timer started before that change must be measured
 * against the window in force when it is closed, not when this module loaded.
 *
 * Before the schedule has been loaded — a very early request, or a deployment
 * whose work_schedule table could not be created — this hands back the
 * defaults, which are the studio's real answer: Monday to Friday, half past
 * nine to seven, with lunch. So the worst case is the right window rather than
 * no window, and no window would mean counting the weekend again.
 */
const schedule = () => workSchedule.trackingWindow();

/* HOLD, AND WHY IT NEEDS NO NEW TABLE.
 *
 * Hold closes the open session with reason 'held'; Resume opens a new one. So a
 * round is once again several rows whose `seconds` sum to the time actually
 * worked — which is the shape this table had under pause/resume and never lost.
 * Every reader already sums rather than subtracting stamps, so the held gap
 * falls out of Time Spent with no arithmetic added anywhere.
 *
 * Three consequences worth stating, because each is a decision:
 *
 *   THE ONE-ACTIVE-TASK SLOT IS FREED. openForUser() reads ended_at IS NULL,
 *   so a hold releases the person to start something else — which is the point
 *   of the feature — and Resume goes through the same check, or holding would
 *   be a way around the rule rather than a use of it.
 *
 *   THE ROUND SURVIVES. currentRound() counts submissions, and a hold submits
 *   nothing, so the resumed session lands back in the round it left. Nothing
 *   has to be carried across the gap.
 *
 *   HELD IS DERIVED, NOT STORED ON THE ASSET. There is no on_hold status and no
 *   column: an asset is held when the newest session belonging to whoever holds
 *   it now ended 'held'. Scoping to the current assignee is what makes a
 *   reassignment clear it for free — the new person has no rows yet, so they
 *   inherit somebody else's pause as a fresh start, which is right.
 */

/* The statuses in which somebody's stretch of work is legitimately still open.
 *
 * A session is opened by Accept and Start and closed by submitting, by a
 * handover, or by the asset being unassigned. Nothing else closed one, and
 * every OTHER way an asset's status can change — a lead moving a started asset
 * back to Assigned, a Super Admin forcing a stage — left the session open on an
 * asset that no longer looked like it was being worked on.
 *
 * That is not a cosmetic leak. The open session is what "one active task at a
 * time" reads, so the person is blocked on every other asset they hold; and
 * because the asset is back in Assigned they can neither submit it ("start the
 * work before submitting it") nor start it again ("work has already been
 * started on this asset"). Deadlocked, with nothing on screen to explain it.
 *
 * So the rule is stated once, here, and asked at every point that writes a
 * status: work stays open only while the asset is in a state its holder is
 * actually working in.
 */
const WORK_CONTINUES = ['in_progress', 'tl_changes_requested', 'cd_changes_requested'];
const worksIn = (status) => WORK_CONTINUES.includes(status);

/* Close whatever is open if this status change means the work is not.
 *
 * Deliberately a no-op when the status has not changed — the relay leaves an
 * asset in CD Feedbacks and hands the notes on, which is the middle of a round,
 * not the end of one — and when nothing was open, which is the ordinary case.
 */
async function closeIfWorkStopped(db, assetId, fromStatus, toStatus, reason = 'moved') {
  if (!toStatus || toStatus === fromStatus || worksIn(toStatus)) return { ok: true, wasOpen: false };
  return close(db, assetId, reason);
}

// Which spell of work this is: 1 until the first submission, 2 for the rework
// after the first change request, and so on. Derived from how many submissions
// exist at the moment the session opens, then stored on the row — so the
// breakdown survives later resubmissions.
async function currentRound(db, assetId) {
  const { rows } = await db.query(
    'SELECT COUNT(*) AS n FROM asset_versions WHERE asset_id = $1',
    [assetId]
  );
  return Number(rows[0].n) + 1;
}

/* The one thing this person has started and not yet finished, anywhere.
 *
 * The studio's rule is one active task at a time, and this is what it is
 * checked against. Note what it is NOT checked against: the in_progress
 * status. A round returned through TL or CD Feedbacks is started with the same
 * Accept and Start button and worked on with the asset still sitting in
 * tl_changes_requested — the status never becomes in_progress for rework. A
 * rule written against the status would let somebody hold a rework round and a
 * fresh task at the same time, which is the case it most needs to catch.
 *
 * An open session is the honest signal: it opens on Accept and Start and closes
 * on submit, reassign or unassign, so it is exactly "started, not yet handed
 * on" whatever the asset's status happens to say.
 *
 * The asset's code and name come back with it so a refusal can name what to go
 * and finish. A block that cannot say what is blocking you is indistinguishable
 * from the application being broken.
 */
async function openForUser(db, userId, exceptAssetId = null) {
  const params = [userId];
  /* AGE IN SECONDS, FROM THE DATABASE'S OWN CLOCK, alongside the stamp.
   *
   * Added for the top-bar indicator, which has to show a live elapsed time and
   * must not be the first screen in this application to parse a DATETIME — see
   * the note above AGE on why no stamp is ever converted. Every existing caller
   * ignores the extra column, and nothing else about this function moved. */
  let sql = `SELECT s.id, s.asset_id AS assetId, s.started_at AS since,
                    ${AGE('s.started_at')} AS age_seconds,
                    a.\`code\`, a.\`name\`, a.status, a.project_id AS projectId
               FROM work_sessions s
               JOIN assets a ON a.id = s.asset_id
              WHERE s.user_id = $1 AND s.ended_at IS NULL`;
  if (exceptAssetId) {
    params.push(exceptAssetId);
    sql += ' AND s.asset_id <> $2';
  }
  sql += ' ORDER BY s.started_at LIMIT 1';
  const { rows } = await db.query(sql, params).catch((err) => {
    if (!unavailable(err)) throw err;
    /* No table means no sessions to find, which means nobody is blocked. The
       right failure for a deployment that cannot record time is that this rule
       does not apply, rather than that nobody can start anything. */
    return { rows: [] };
  });
  return rows[0] || null;
}

/* HOW A STORED STAMP BECOMES AN INSTANT, WITHOUT TRUSTING ANY TIMEZONE.
 *
 * started_at is a DATETIME: a wall clock with no zone in it. Reading it as an
 * instant means knowing which zone the database wrote it in, and the driver
 * instead parses it in whatever zone the Node process happens to be in. On one
 * machine those agree; the studio asked for time that is right regardless.
 *
 * So no stamp is ever converted. Every query that needs one asks the database
 * how long ago it was — TIMESTAMPDIFF against its own NOW(), in its own clock,
 * a plain number of seconds — and the caller anchors that to Date.now(). The
 * only thing this assumes is that the two machines agree on what time it is
 * now, which is a far weaker assumption than agreeing on a timezone, and one
 * every other part of the application already makes.
 */
const AGE = (col = 'started_at') => `TIMESTAMPDIFF(SECOND, ${col}, NOW())`;
const instantFromAge = (ageSeconds, now) => now - (Number(ageSeconds) || 0) * 1000;

/* What a still-running session has accrued so far.
 *
 * THE FIGURE ON SCREEN HAS TO BE THE FIGURE THAT GETS STORED. A closed session
 * holds the working seconds close() worked out; an open one has no stored
 * figure at all, and the old expression — COALESCE(seconds, TIMESTAMPDIFF(…))
 * — filled that gap with the raw span. Leaving it would have meant a task
 * started at half past twelve reading two hours at half past two on the panel
 * and one hour the moment it was submitted, with nothing on screen to say why
 * an hour had gone. So the live figure is intersected with the window too, by
 * the same function, and the number does not move when the session closes.
 *
 * Takes the age from the database rather than a stamp, for the reason given
 * above AGE. Null — no open session in this group — is nothing to add.
 */
function liveSeconds(ageSeconds, now = Date.now(), windows = []) {
  if (ageSeconds === null || ageSeconds === undefined) return 0;
  const from = instantFromAge(ageSeconds, now);
  /* THE SAME SUBTRACTION A CLOSED SESSION GETS, so the number on screen does
     not jump when the sweep catches up. src/day-status.js's countedSeconds IS
     workingSecondsBetween with the leave windows removed, and with no windows
     it is exactly workingSecondsBetween — which is what makes this safe to put
     on the path every open session takes. */
  if (!windows.length) return workingTime.workingSecondsBetween(from, now, schedule());
  return require('./day-status').countedSeconds(from, now, { schedule: schedule(), windows });
}

/* WHO IS ON LEAVE RIGHT NOW, FOR EVERY OPEN SESSION ON SCREEN, in one query.
 *
 * The figures above are drawn for four hundred assets at a time, so this cannot
 * be a lookup per row — and it is not one per user either: leave is rare, so
 * the whole of the studio's recent leave is a handful of rows and is fetched
 * without a user filter at all. The window below is why that stays small, and
 * why it is a window rather than "everything": an open session older than this
 * is one the pause sweep failed to close for a week, which is a different fault
 * and not one a longer scan would fix.
 *
 * Returns a Map userId -> intervals, ready for liveSeconds above. An empty Map
 * — no leave anywhere, which is every studio until somebody switches the
 * feature on — costs one indexed read and changes nothing. */
const LIVE_LEAVE_LOOKBACK_DAYS = 14;
async function liveLeaveIndex(db, now = Date.now()) {
  const dayStatus = require('./day-status');
  const today = workingTime.istDateOf(workingTime.istPartsOf(now).day);
  const from = workingTime.istDateOf(workingTime.istPartsOf(now).day - LIVE_LEAVE_LOOKBACK_DAYS);
  const index = new Map();
  let rows = [];
  try {
    const got = await db.query(
      `SELECT user_id AS userId, DATE_FORMAT(\`date\`, '%Y-%m-%d') AS \`date\`,
              kind, \`portion\` AS \`portion\`, window_start_time AS windowStart, window_end_time AS windowEnd
         FROM user_day_status
        WHERE cleared_at IS NULL AND kind = 'leave' AND \`date\` >= $1 AND \`date\` <= $2`,
      [from, today]
    );
    rows = got.rows;
  } catch (err) {
    /* No table — an unmigrated deployment, which has no leave and therefore
       nothing to subtract. Never a reason to refuse to draw a figure. */
    return index;
  }
  for (const row of rows) {
    const wins = dayStatus.windowsFromRow({
      ...row,
      windowStart: row.windowStart === null ? null : Number(row.windowStart),
      windowEnd: row.windowEnd === null ? null : Number(row.windowEnd),
    });
    if (!wins.length) continue;
    index.set(row.userId, (index.get(row.userId) || []).concat(wins));
  }

  /* AND THE EVENING RULE, ON THE SAME INDEX (Prompt 90).
   *
   * liveSeconds() subtracts whatever this map holds for a person, so the
   * unattended stretches after the cutoff belong here beside their leave rather
   * than in a second lookup beside the first.
   *
   * ASKED FOR THE PEOPLE WITH AN OPEN SESSION, not for everybody with leave:
   * this index is keyed by person and the leave half is built from the leave
   * rows, so a person with no leave is simply absent from it — which is the
   * right answer for leave and the WRONG one for presence, where somebody with
   * a running timer and no ping is exactly the case the rule exists for. Open
   * sessions are a handful at any moment, so the extra question is cheap and
   * precisely aimed.
   *
   * Nothing is added while the rule is off: unattendedIndex() returns an empty
   * map, and liveSeconds() goes on answering what it always answered. */
  try {
    const presence = require('./presence');
    const { rows: open } = await db.query(
      'SELECT DISTINCT user_id AS userId FROM work_sessions WHERE ended_at IS NULL'
    );
    const ids = open.map((r) => r.userId).filter(Boolean);
    const span = [
      workingTime.instantAt(workingTime.istPartsOf(now).day - LIVE_LEAVE_LOOKBACK_DAYS, 0),
      now,
    ];
    const unattended = await presence.unattendedIndex(db, ids, span[0], span[1]);
    for (const [userId, wins] of unattended) {
      index.set(userId, (index.get(userId) || []).concat(wins));
    }

    /* AND THE PERSONAL DAILY STOP (Prompt 92), aimed at the same people for the
       same reason: somebody with a running timer and no leave is absent from the
       leave half of this index, and they are precisely the person whose day may
       already be complete. A sweep that has not run yet is why this matters —
       the figure on the screen has to be right the moment the hours are done,
       not whenever the timer is next closed. */
    const stopped = await require('./daily-stop').stoppedIndex(db, ids, span[0], span[1]);
    for (const [userId, wins] of stopped) {
      index.set(userId, (index.get(userId) || []).concat(wins));
    }
  } catch { /* no presence table, or no sessions table — nothing to subtract */ }

  return index;
}

async function openSession(db, assetId) {
  const { rows } = await db.query(
    `SELECT *, ${AGE()} AS age_seconds FROM work_sessions WHERE asset_id = $1 AND ended_at IS NULL LIMIT 1`,
    [assetId]
  ).catch((err) => {
    if (!unavailable(err)) throw err;
    return { rows: [] };
  });
  return rows[0] || null;
}

// Whether anything can be recorded at all. Asked before start/close, so a
// missing table produces "time recording is not available on this deployment
// yet" rather than a database error the person cannot act on.
async function available(db) {
  try {
    await db.query('SELECT 1 FROM work_sessions LIMIT 1');
    return true;
  } catch (err) {
    if (unavailable(err)) return false;
    throw err;
  }
}

/* Stamp the start. Refuses if one is already open — the caller turns that into
 * a 409, and the button that was clicked twice does nothing twice.
 *
 * `at` opens the session at a moment that has already passed rather than now,
 * and is the mirror of the same option on close(). Only the auto-resume sweep
 * passes it: the studio's answer to "when did this start again" is half past
 * nine, not whenever the sweep got round to it, so a tick that is a minute late
 * — or an hour late after a restart — writes the same stamp either way. See
 * resumeOverdue().
 *
 * Written as an offset from the database's own NOW() rather than as a stamp,
 * for the reason given above AGE: this codebase never converts a DATETIME,
 * because doing so means trusting two machines to agree about a timezone. An
 * interval in seconds needs them to agree only about now.
 */
async function start(db, assetId, userId, assignmentId, { at = null } = {}) {
  const running = await openSession(db, assetId);
  if (running) return { ok: false, alreadyOpen: true, since: running.started_at };

  /* THE DAY ALREADY COMPLETE (Prompt 92).
   *
   * Asked before the row is written, not after: a session opened and
   * immediately closed would leave a dead row and a round that looks as though
   * work resumed. The off-hours case below does open-then-close, deliberately,
   * because there the person DID take the work on and the panel has to say so;
   * here they have finished their day and there is nothing to record.
   *
   * ONLY ON THE DAY ITSELF. A start back-dated into a day whose hours were
   * complete is not refused — the back-dating paths are the resume sweep
   * reinstating a stretch the studio was open for, and refusing those would
   * fight the sweep rather than the person. The stop's own windows take the
   * time back either way. */
  const stopped = await dayComplete(db, userId, at === null ? Date.now() : at);
  if (stopped) return { ok: false, dayComplete: true, ...stopped };

  const id = uuid();
  const round = await currentRound(db, assetId);
  /* Never in the future, and never more than a day back: a clock nudged
     forward, or an `at` computed from a stale schedule, must not write a stamp
     that reads as work not yet done or as a week of it.
     
     FLOOR, NOT ROUND, and it is load-bearing rather than fussy. The resume
     back-dates to the start of the stretch being recorded — a boundary instant,
     exactly 09:30 or 11:15 — and a span includes its start but not its end.
     Rounding up puts the stamp a fraction BEFORE that boundary, which is
     outside every span, and the pause sweep then closes the session at its own
     start for nought seconds; the resume opens another one on the next tick,
     and the pair trade the row back and forth for ever, a dead row a minute.
     Flooring the offset can only move the stamp later, so it stays inside. */
  const back = at === null ? 0 : Math.min(Math.max(0, Math.floor((Date.now() - at) / 1000)), 86400);
  const startedAt = back > 0 ? `DATE_SUB(NOW(), INTERVAL ${back} SECOND)` : 'NOW()';
  // Which stretch-with-one-person this belongs to. It is what makes a new
  // assignee's Time Spent start at nothing without anything having to "reset":
  // their episode simply has no sessions in it yet.
  try {
    await db.query(
      `INSERT INTO work_sessions (id, asset_id, user_id, round, assignment_id, started_at)
       VALUES ($1,$2,$3,$4,$5,${startedAt})`,
      [id, assetId, userId, round, assignmentId || null]
    );
  } catch (err) {
    // A deployment whose work_sessions predates episodes still records the
    // stamps; it just cannot attribute them to one.
    if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
    await db.query(
      `INSERT INTO work_sessions (id, asset_id, user_id, round, started_at)
       VALUES ($1,$2,$3,$4,${startedAt})`,
      [id, assetId, userId, round]
    );
  }
  /* STARTED WITH THE STUDIO SHUT.
   *
   * The click is never refused — somebody sitting down at nine in the evening
   * is taking the work on, and blocking that would only teach them to start it
   * the next morning and mis-state when they began. What is refused is the
   * time: the session is opened and immediately put down again with the reason
   * that explains it, so it accrues nothing and needs Resume to carry on.
   *
   * That is the same state a timer gets into by running past seven, reached by
   * the same route and shown by the same label. Two ways in, one state — which
   * is what keeps "it started outside hours" and "it ran past the end of the
   * day" from needing two explanations on screen and two rules in here. */
  if (!workingTime.isRecording(Date.now(), schedule())) {
    await close(db, assetId, REASONS.off_hours);
    return { ok: true, sessionId: id, round, pausedOffHours: true, opensAt: nextOpening() };
  }

  /* THE DAY ANCHOR (Prompt 92), written AFTER the session rather than before.
   *
   * The order is what makes a refused start harmless: a click that loses the
   * race to a colleague, or one the studio turns away for being outside hours,
   * must not leave behind an anchor that shortens somebody's day for work they
   * never began. Here the session exists and is running, so this really is
   * their first start of the day if nothing has claimed it yet.
   *
   * SWALLOWED, because a studio with no anchor table still has a timer. The
   * stop simply does not apply until the migration has run. */
  try { await require('./daily-stop').noteStart(db, userId, Date.now()); } catch { /* no table */ }
  return { ok: true, sessionId: id, round };
}

/* IS THIS PERSON'S DAY ALREADY COMPLETE at this instant? Null when it is not,
 * and the facts a refusal needs when it is. Separate from start() so Resume and
 * any later caller ask the same question rather than each forming its own.
 *
 * Returns nothing at all while the switch is off, so every start behaves
 * exactly as it did before Prompt 92. */
async function dayComplete(db, userId, at = Date.now()) {
  if (!userId) return null;
  let stop;
  try { stop = require('./daily-stop'); } catch { return null; }
  try {
    if (!require('./daily-stop-settings').effectiveAt(at)) return null;
    const day = workingTime.istPartsOf(at).day;
    const dayStatus = require('./day-status');
    const mark = await dayStatus.userDayStatus(db, userId, workingTime.istDateOf(day));
    const end = await stop.endFor(db, userId, day, {
      schedule: schedule(), mark, timesheetRequired: stop.markRequires(mark) });
    if (!end.applies || Number(at) < end.at) return null;
    if (await stop.isExempt(db, userId)) return null;
    return {
      completedAt: new Date(end.at).toISOString(),
      requiredHours: Math.round((end.requiredMs / 3600000) * 100) / 100,
      opensAt: nextOpening(end.at),
    };
  } catch { return null; }
}

/* When the studio next opens, as an ISO instant — what a screen says next to a
   paused timer. Null only if the schedule has no working days at all, which
   Settings will not save but a hand-edited database could hold. */
function nextOpening(from = Date.now()) {
  const at = workingTime.resumesAt(from, schedule());
  return at === null ? null : new Date(at).toISOString();
}

/* PUT DOWN EVERY TIMER THE STUDIO CLOSED AROUND.
 *
 * Walks the open sessions and closes any whose working window has ended, at
 * the instant it ended rather than the instant this ran. That distinction is
 * the whole design: the sweep is a label, not a measurement. Run it at seven
 * o'clock sharp or at midnight and the recorded figure is identical, because
 * close() intersects the span with the window either way — so a missed tick, a
 * restart, or a server asleep for an hour cannot cost anybody a correct number.
 * What being late costs is only how long the panel goes on saying "in progress"
 * after it stopped counting.
 *
 * Returns what it paused, so the caller can tell those people. It tells nobody
 * itself: this module records time and does not know about notifications, and
 * keeping it that way is what lets the whole of it be tested without them.
 */
async function pauseOverdue(db) {
  const now = Date.now();
  const window = schedule();
  /* Required here rather than at the top of the file, for the reason given
     above resumeOverdue's requires: src/timer-resume.js reaches role-permissions
     and the settings mirrors, and a top-level require would risk a cycle. */
  const timerResume = require('./timer-resume');
  const { rows } = await db.query(
    `SELECT w.id, w.asset_id AS assetId, w.user_id AS userId, w.round,
            ${AGE('w.started_at')} AS age_seconds,
            a.\`code\`, a.\`name\`
       FROM work_sessions w
       JOIN assets a ON a.id = w.asset_id
      WHERE w.ended_at IS NULL`
  ).catch((err) => {
    if (!unavailable(err)) throw err;
    return { rows: [] };
  });

  /* NOTHING IS OVERDUE WHILE RECORDING IS HAPPENING.
   *
   * This asked each session when the stretch it BEGAN in ends, and put it down
   * there. For a sweep running on time that is the same answer as the one
   * below — the stretch it began in is the stretch we are leaving. For a sweep
   * that is late it is badly wrong, and it is the bug this rule replaces.
   *
   * A session open since half past ten, with the sweep stopped at eleven by a
   * restart and back at twenty past four, was put down at ELEVEN — the first
   * boundary after it began — and a new one opened at quarter past four. The
   * two stretches in between, three hours and forty-five minutes of them, were
   * never recorded and nothing on any screen said so. The figure read 2h 20m
   * for a day that was 6h 05m.
   *
   * So the question is asked of NOW rather than of the session. If recording is
   * happening at this moment, no open session is overdue however many
   * boundaries it has slept through: its seconds are worked out by intersecting
   * its span with the window, and that already skips every break and every
   * evening inside it. It is still running, so it keeps running.
   */
  /* FIRST, THE PEOPLE WHOSE OWN DAY IS COMPLETE (Prompt 92).
   *
   * BEFORE the recording check below, and that order is the whole of why this
   * could not simply be folded into it: a personal end at half past seven is
   * INSIDE the studio's window, so the early return would have sent the sweep
   * home before it ever looked. The rule above — "nothing is overdue while
   * recording is happening" — is about the studio's day and stays exactly as
   * it was; this is about one person's, and it is asked per session owner.
   *
   * A session whose owner's day finished before the session even began is left
   * to the off-hours path, where it accrues nothing, rather than closed here at
   * its own start with a reason that would read as "they worked their hours on
   * this" when they did not. */
  const paused = [];
  const completed = await dayCompleteBoundaries(db, rows, now, window);
  for (const row of rows) {
    const at = completed.get(row.id);
    if (at === undefined) continue;
    const done = await close(db, row.assetId, REASONS.daily_hours_reached, null, { at });
    if (!done.wasOpen) continue;                          // somebody closed it first
    /* WHAT IS OWED TOMORROW (Prompt 95). The ledger, not a queue — see the note
       at the top of src/timer-resume.js. A day-complete pause always takes the
       rest of the day, so there is no break case to exclude here. */
    await timerResume.queue(db, {
      userId: row.userId, assetId: row.assetId, sessionId: row.id,
      reason: REASONS.daily_hours_reached, at, schedule: window,
    }).catch(() => ({ queued: false }));
    paused.push({
      assetId: row.assetId,
      userId: row.userId,
      code: row.code,
      name: row.name,
      round: Number(row.round) || null,
      at: new Date(at).toISOString(),
      seconds: done.seconds,
      startedOutsideHours: false,
      dayComplete: true,
    });
  }

  if (workingTime.isRecording(now, window)) return paused;

  /* Recording has stopped, so everything open goes down — at the moment it
     stopped, which is the LAST boundary behind us and not the first one in
     front of the session's start. Null is a studio that has never recorded at
     all, or a hand-edited schedule with no working days; the session is then
     put down at its own start and accrues nothing, which is what it did
     before. */
  const stoppedAt = workingTime.lastStoppedAt(now, window);

  for (const row of rows) {
    if (completed.has(row.id)) continue;          // already put down just above
    const startedAt = instantFromAge(row.age_seconds, now);
    /* Before the session even began: it started inside a break or after the
       day ended, so there is nothing for it to have run for. close() clamps to
       the start either way; this is here so the flag below is honest. */
    const outside = stoppedAt === null || stoppedAt <= startedAt;
    const at = outside ? startedAt : stoppedAt;

    const done = await close(db, row.assetId, REASONS.off_hours, null, { at });
    if (!done.wasOpen) continue;                          // somebody closed it first
    /* AND THE SAME FOR A DAY END (Prompt 95). queue() itself decides whether
       this was a day end or a break: recording picking up again on the same IST
       day is a break, which the existing same-day resume already handles and
       which is owed no ledger row. */
    await timerResume.queue(db, {
      userId: row.userId, assetId: row.assetId, sessionId: row.id,
      reason: REASONS.off_hours, at, schedule: window,
    }).catch(() => ({ queued: false }));
    paused.push({
      assetId: row.assetId,
      userId: row.userId,
      code: row.code,
      name: row.name,
      round: Number(row.round) || null,
      at: new Date(at).toISOString(),
      seconds: done.seconds,
      startedOutsideHours: outside,
    });
  }
  return paused;
}

/* WHERE EACH OPEN SESSION'S OWNER FINISHED THEIR DAY, when that moment is
 * behind us and falls inside the session.
 *
 * ONLY THE SESSION'S OWN START DAY IS ASKED ABOUT, which looks like a shortcut
 * and is not. A personal end can never be later than its day's close, so on the
 * day a session began the personal end is the FIRST boundary of the two — and
 * if it has already gone by when the session starts, the next boundary is that
 * day's close, which the off-hours path handles at exactly the right instant.
 * Walking later days would only ever find boundaries behind one the off-hours
 * path has already passed, so the two together give the brief's "closes at the
 * first missed boundary" without either needing to know about the other.
 *
 * Returns a Map of session id -> instant. Empty while the switch is off, which
 * is also the only query-free path: nothing below runs for a studio that has
 * not armed the rule.
 */
async function dayCompleteBoundaries(db, rows, now, window) {
  const out = new Map();
  if (!rows.length) return out;
  let stop; let stopSettings;
  try {
    stop = require('./daily-stop');
    stopSettings = require('./daily-stop-settings');
  } catch { return out; }
  if (!stopSettings.current().enabled) return out;

  const dayStatus = require('./day-status');
  /* Memoised per person per day: several assets of one artist are the ordinary
     case for a lead, and the answer does not depend on which session is asking. */
  const ends = new Map();
  for (const row of rows) {
    if (!row.userId) continue;
    const startedAt = instantFromAge(row.age_seconds, now);
    if (!Number.isFinite(startedAt)) continue;
    const day = workingTime.istPartsOf(startedAt).day;
    if (!stopSettings.effectiveAt(workingTime.instantAt(day, 0))) continue;

    const key = `${row.userId}|${day}`;
    if (!ends.has(key)) {
      let end = { applies: false };
      try {
        const mark = await dayStatus.userDayStatus(db, row.userId, workingTime.istDateOf(day));
        end = await stop.endFor(db, row.userId, day, {
          schedule: window, mark, timesheetRequired: stop.markRequires(mark) });
        if (end.applies && await stop.isExempt(db, row.userId)) end = { applies: false };
      } catch { end = { applies: false }; }
      ends.set(key, end);
    }
    const end = ends.get(key);
    if (!end.applies) continue;
    /* Behind us, and inside this session. Equal to the start is not inside: a
       session opened at the very instant the day completed accrues nothing and
       belongs to the off-hours path. */
    if (end.at > startedAt && end.at <= now) out.set(row.id, end.at);
  }
  return out;
}

/* PICK UP AGAIN EVERY TIMER THE STUDIO CLOSED AROUND.
 *
 * The other half of pauseOverdue, and the studio's decision about what should
 * happen overnight. A timer put down at seven because the day ended is picked
 * up again at half past nine the next WORKING morning, on its own, with nobody
 * pressing anything — provided the work is still there to be done.
 *
 * "STILL THERE TO BE DONE" IS ASKED NOW, NOT ASSUMED FROM LAST NIGHT. Four
 * things can have changed between the two, and each of them means no:
 *
 *   it was submitted      the status left the set work continues in, so there
 *                         is nothing to accrue against. Submitted work that
 *                         went on counting overnight is the worst outcome here
 *                         and the one this is most careful about.
 *   it was reassigned     assignee_id is somebody else now. Their round is
 *                         theirs; resuming the old one would put two people's
 *                         hours on one asset.
 *   it was unassigned     nobody holds it, so nobody's clock should run.
 *   they started something else   the studio's one-active-task rule. Resuming
 *                         would be a way around it rather than a use of it —
 *                         exactly what POST /resume refuses by hand.
 *
 * And the project itself has to still be open, for the same reason its assets
 * cannot be edited when it is not.
 *
 * ONLY THE STUDIO'S PAUSE, NEVER A PERSON'S. A deliberate hold is a decision
 * somebody made and is left exactly where they left it; undoing it overnight
 * would be the application overruling them. That is the whole reason this
 * asks for off_hours specifically rather than reusing PAUSE_REASONS, which
 * every other predicate in this file is right to use.
 *
 * THE STAMP IS THE OPENING, NOT THE TICK. The resumed session is back-dated to
 * when the studio opened, so somebody who signs in at eleven finds the morning
 * already counted rather than an hour and a half missing — which is what the
 * studio asked for. It is bounded to the CURRENT window's opening: a server
 * that was down for three days resumes this morning at half past nine and
 * credits nothing for the days it was asleep.
 *
 * Returns what it resumed, so the caller can tell those people. Like
 * pauseOverdue it tells nobody itself.
 */
async function resumeOverdue(db) {
  const now = Date.now();
  const window = schedule();
  // Shut: nothing to resume into. This is also what makes the sweep a no-op all
  // evening and all weekend rather than something that has to be scheduled.
  if (!workingTime.isRecording(now, window)) return [];

  /* Required here rather than at the top of the file, and not for tidiness:
     src/assignments.js requires THIS module, so a require up there would be a
     cycle. Same reason scheduleAutoPause reaches for notifications the same
     way. lifecycle has no requires at all and rides along for locality. */
  const assignments = require('./assignments');
  const lifecycle = require('./lifecycle');
  // Same reason as the two above: src/timesheet-gate.js reaches the settings
  // and holiday mirrors, and a top-level require here would be a cycle.
  const timesheetGate = require('./timesheet-gate');
  const timerResume = require('./timer-resume');

  /* STALE FIRST (Prompt 95). A row whose working day has come and gone is
     lapsed before anything looks at it, so a sweep that was down for a week
     cannot hand somebody back a timer they stopped expecting on Tuesday. The
     brief asks for exactly one working day of patience; see the note on
     eligible_date in src/timer-resume.js. */
  const stale = await timerResume.lapseStale(db, now).catch(() => []);
  for (const row of stale) {
    console.log(`[resume sweep] a resume owed to ${row.userId} on ${row.assetId} `
      + 'lapsed: its working day passed.');
  }

  /* Recording is happening, so there is a stretch to resume into. Asked twice
     on purpose: isRecording above is the cheap early-out that skips the query
     all evening and all weekend, and this is what makes the back-dating below
     safe without checking again. They are the same walk over the same spans,
     so the second can never fire — and removing either as dead code brings
     back a resume that fires inside a break. */
  if (workingTime.startsAt(now, window) === null) return [];

  const { rows } = await db.query(
    `SELECT w.id, w.asset_id AS assetId, w.user_id AS userId,
            ${AGE('w.ended_at')} AS paused_age,
            a.\`code\`, a.\`name\`, a.status, a.assignee_id, a.project_id,
            -- For the timesheet gate's joined-after-that-day check, so the
            -- sweep asks the same question /start asks rather than a weaker one.
            u.created_at AS userCreatedAt
       FROM work_sessions w
       JOIN assets a ON a.id = w.asset_id
       LEFT JOIN users u ON u.id = w.user_id
      /* BOTH DAY-END REASONS (Prompt 95). off_hours is the studio's own day and
         the breaks inside it, and has always been resumed here. daily_hours_reached
         is the person's own day (Prompt 92): until now it was left down for ever,
         which is what made the screen tell somebody to press a Resume the rule
         then refused them. The two pauses resume by the same route because they
         are the same event from two directions — the day ended, and the round is
         still theirs. The guards below are what decide whether it comes back, and
         they are asked identically for both. */
      WHERE w.ended_reason IN ('${REASONS.off_hours}', '${REASONS.daily_hours_reached}')
        AND ${HELD_ROW}`
  ).catch((err) => {
    if (!unavailable(err)) throw err;
    return { rows: [] };
  });

  const resumed = [];
  const lapsed = [];
  /* EVERY GUARD BELOW SETTLES THE LEDGER (Prompt 95), rather than only skipping.
   *
   * A `continue` on its own is what this sweep did before, and it is why "my
   * timer did not come back" was unanswerable: the row stayed pending, the sweep
   * re-asked the same refused question every minute, and the person was told
   * nothing. lapse() records the reason once, stops the row being re-examined,
   * and gives the notice and scripts/time-audit.js something to print.
   *
   * It is deliberately the SAME list of guards as before. Not one of them has
   * moved or softened: a round still comes back only to its own assignee, in a
   * workable stage, in a live project, with yesterday's timesheet filled and
   * nothing else of theirs running. */
  const lapse = async (row, why) => {
    await timerResume.settle(db, row.id, 'lapsed', why).catch(() => {});
    lapsed.push({ assetId: row.assetId, userId: row.userId, code: row.code,
      name: row.name, why });
  };

  for (const row of rows) {
    /* STILL OWED? (Prompt 95) Asked FIRST, and only of a pause that crossed a
       day. A break has no ledger row and never needed one — the same-day resume
       predates all of this and is untouched. A cross-day pause whose row has
       lapsed, has been settled, or was never written (the switch was off when it
       happened) is not resumed, which is what makes the ledger's answer and the
       sweep's answer the same answer. */
    const pausedAtMs = instantFromAge(row.paused_age, now);
    /* "Did this pause cross a day" is asked of the PAUSE AND TODAY, not of the
       schedule. queue() asks the schedule, and rightly: at the moment of the
       pause, "recording picks up again later today" is exactly what makes it a
       break. Asked here, the same question answers about the pause's OWN day —
       a session put down last Tuesday morning has a Tuesday afternoon to resume
       into — and every stale row would slip through the veto as a break. */
    const crossedADay = workingTime.istPartsOf(pausedAtMs).day
      !== workingTime.istPartsOf(now).day;
    if (crossedADay && !(await timerResume.isOwed(db, row.id).catch(() => true))) continue;

    // Submitted, moved to a status nobody works in, reassigned, or unassigned.
    if (!worksIn(row.status)) { await lapse(row, timerResume.LAPSE.stage_changed); continue; }
    if (!row.assignee_id || row.assignee_id !== row.userId) {
      await lapse(row, timerResume.LAPSE.reassigned); continue;
    }

    /* THE SWITCH AND THE KEY, ASKED AGAIN HERE (Prompt 95). queue() asked them
       when the pause was written, and a studio that turns the resume off
       overnight — or takes the key off a role — has changed its mind about this
       morning, not only about future evenings. Asked of the person rather than
       once for the sweep, because the key is per role. */
    const may = await timerResume.mayResume(db, row.userId).catch(() => ({ ok: false,
      reason: timerResume.LAPSE.no_permission }));
    if (!may.ok) { await lapse(row, may.reason); continue; }

    const { rows: project } = await db.query(
      'SELECT id, `name`, is_active, closed_at FROM projects WHERE id = $1', [row.project_id]
    );
    if (lifecycle.projectRefusal(project[0])) {
      await lapse(row, timerResume.LAPSE.on_hold); continue;
    }

    /* The one-active-task rule, asked the way POST /resume asks it: anything
       open ANYWHERE, this asset excepted. A person who started something else
       this morning keeps it, and last night's timer stays down for them to
       pick up by hand when they are ready. */
    if (await openForUser(db, row.userId, row.assetId)) {
      /* Something of theirs is already running. If it is THIS round — they
         pressed Start before the sweep reached them — the ledger is settled as
         started_by_hand; anything else is a round they chose this morning and
         this one lapses as busy. openForUser excepts this asset, so reaching
         here means the open round is a different one. */
      await lapse(row, timerResume.LAPSE.busy_elsewhere); continue;
    }

    /* NOT INTO A DAY THEY ARE NOT WORKING (Prompt 95). Leave and vacation
       marked for the whole of today mean there is no day to resume into, and
       the brief is explicit that this lapses rather than waiting: a timer owed
       from Friday does not sit pending through a week off and start itself on
       the person's return. A HALF day is not a lapse — the remaining half is a
       working stretch, and the schedule's own windows already exclude the part
       they are away for. */
    const away = await require('./day-status')
      .userDayStatus(db, row.userId, workingTime.istDateOf(workingTime.istPartsOf(now).day))
      .catch(() => null);
    if (away && away.kind === 'leave' && away.portion === 'full') {
      await lapse(row, timerResume.LAPSE.not_working_day); continue;
    }

    /* AND NOT INTO A BLOCKED STATE. If the studio asks for yesterday's
     * timesheet and this person has not filled it, the session STAYS PAUSED.
     *
     * Not resumed-then-refused, which is the shape worth avoiding: the sweep
     * would open a stretch the person is not allowed to have, and /start would
     * then refuse them while their clock ran. Leaving it down means the first
     * thing they meet in the morning is the explanation on the Start button,
     * with the date and the link, and the round is still there to pick up the
     * moment they fill it.
     *
     * The reason is logged per person rather than silently skipped, because a
     * timer that did not come back is the kind of thing somebody asks about.
     * Fails open with everything else in check(). */
    const owed = await timesheetGate.check(db, { id: row.userId, created_at: row.userCreatedAt });
    if (owed.blocked) {
      console.log(`[resume sweep] ${row.code || row.assetId} stays paused: `
        + `${row.userId} has not filled ${owed.date}.`);
      await lapse(row, timerResume.LAPSE.timesheet_owed);
      continue;
    }

    /* WHERE THE PAUSE LEFT OFF, not where this stretch began.
     *
     * This took the start of the stretch we are in NOW, which is the same
     * answer on an ordinary evening — nothing between seven and half past nine
     * is recordable, so anchoring at either end of that gap gives the same
     * seconds — and the wrong one whenever the sweep has been away longer than
     * one break.
     *
     * A session paused at eleven and resumed at twenty past four by a sweep
     * that restarted in between got a stretch beginning at quarter past four.
     * The two stretches the schedule had promised to resume it for — quarter
     * past eleven to one, and two to four — belonged to no session at all, and
     * three hours and forty-five minutes simply were not there. The day read
     * 2h 20m instead of 6h 05m.
     *
     * The rule this restores is the one the rest of the sweep already obeys:
     * THE RECORDED FIGURE DOES NOT DEPEND ON WHETHER THE SWEEP WAS RUNNING.
     * Anchoring where the pause left off gives the same number as a sweep that
     * ticked every minute, because close() intersects the span with the window
     * and that skips every break and every evening inside it.
     *
     * resumesAt rather than the pause instant itself, so the stamp is honest:
     * a session put down at eleven says it picked up at quarter past, not at
     * eleven. The seconds are identical either way — the quarter hour between
     * them is a break — and the stamp is what somebody reads. */
    const pausedAt = instantFromAge(row.paused_age, now);
    const resumeAt = workingTime.resumesAt(pausedAt, window);
    let at = Math.min(now, resumeAt === null ? now : resumeAt);
    /* AND NEVER BEFORE TODAY'S OWN STRETCH, when the pause crossed a day
       (Prompt 95).
     *
     * The back-dating above is right and stays: anchoring where the pause left
     * off is what makes the recorded figure independent of whether the sweep was
     * running, because close() intersects the span with the window and that
     * skips every break and every evening inside it.
     *
     * It leans on the window being SHUT overnight, which it is for every
     * schedule a studio can save. A hand-edited one that is open across a night
     * would have the intersection credit that night to a round nobody worked,
     * and "the resume backfilled the hours it missed" is the one failure here
     * that would be invisible in a total. One clamp closes it: a round that
     * crossed a day starts no earlier than the stretch we are in now. Same-day
     * resumes — the lunch case — are untouched, which is why the clamp is
     * conditional rather than unconditional. */
    if (crossedADay) {
      const startsNow = workingTime.startsAt(now, window);
      if (startsNow !== null) at = Math.min(now, Math.max(at, startsNow));
    }

    const episode = await assignments.current(db, row.assetId).catch(() => null);
    const started = await start(db, row.assetId, row.userId, episode && episode.id, { at });
    /* NOT PAST A PERSON'S OWN END OF DAY (Prompt 92). start() refuses once the
       hours are complete, so this sweep cannot hand somebody an evening the
       rule has just taken away — and it is refused there rather than checked
       again here, because two places deciding when a day is over is how a sweep
       and a button end up disagreeing. Logged for the reason the timesheet gate
       above logs: a timer that did not come back is the kind of thing somebody
       asks about. */
    if (!started.ok && started.dayComplete) {
      console.log(`[resume sweep] ${row.code || row.assetId} stays paused: `
        + `${row.userId} completed their hours at ${started.completedAt}.`);
      await lapse(row, timerResume.LAPSE.day_complete);
      continue;
    }
    /* Somebody started it themselves in the moment between the read and this —
       their session is the real one and this changed nothing. */
    if (!started.ok) { await lapse(row, timerResume.LAPSE.started_by_hand); continue; }

    await timerResume.settle(db, row.id, 'done', null, started.sessionId || null).catch(() => {});
    resumed.push({
      assetId: row.assetId,
      userId: row.userId,
      code: row.code,
      name: row.name,
      round: started.round,
      at: new Date(at).toISOString(),
    });
  }
  /* The lapses ride along so scheduleAutoPause can tell each person once. The
     shape is deliberately the same as `resumed` so tell() takes either. */
  resumed.lapsed = lapsed;
  return resumed;
}

/* THE ROUND ENDED WHILE THE CLOCK WAS ALREADY DOWN.
 *
 * Nothing open to close is usually nothing to do — and once was not. An artist
 * still going at seven, or at one o'clock, has their stretch put down by the
 * schedule; when they then submit, close() finds no open session and the row
 * keeps saying off_hours. The round is over and the record says it is paused.
 *
 * Two things read that row and both believed it. The panel offered no Accept
 * and Start, because a task that reads as paused has not stopped; and it
 * offered no Resume either, because the schedule's pauses have no button. An
 * artist came back from TL Feedbacks to a panel with nothing on it. The submit
 * stamp went the same way — submitStamp reads a paused row as "not handed in",
 * so an asset that was plainly submitted had no submitted_at.
 *
 * So the reason that actually ended the round is written over the pause. Only
 * the reason: `ended_at` and `seconds` stay exactly where they were, because
 * work really did stop at seven and not at the moment Submit was pressed.
 *
 * NOT WHEN THE NEW REASON IS ITSELF A PAUSE. A pause replacing a pause is the
 * sweep doing its job — the studio shutting on a task that was already down at
 * lunchtime — and overwriting it would say a person put it down when the clock
 * did.
 *
 * Scoped to the CURRENT round, so settling the end of this round cannot reach
 * back and rewrite a pause inside one that was handed in weeks ago. At submit
 * time close() runs BEFORE the version row is written, which is what makes the
 * round being settled the round being submitted.
 */
async function settlePaused(db, assetId, reason) {
  if (!reason || PAUSE_REASONS.includes(reason)) return false;
  const { result } = await db.query(
    `UPDATE work_sessions
        SET ended_reason = $1
      WHERE asset_id = $2
        AND ended_reason ${PAUSED_SQL}
        AND round = (SELECT COUNT(*) + 1 FROM asset_versions WHERE asset_id = $2)`,
    [reason, assetId]
  ).catch((err) => {
    /* A deployment without the reason column has never recorded a pause, so
       there is nothing to settle and nothing to report. */
    if (unavailable(err)) return { result: null };
    throw err;
  });
  return Boolean(result && result.affectedRows);
}

/* Stamp the end, and record what ended it.
 *
 * Idempotent: closing a closed session is not an error, it is nothing. Closing
 * one that cannot exist is likewise nothing — submitting closes the session
 * first, and on a deployment whose work_sessions table could not be created
 * that raw query used to throw, so the artist could not submit at all with
 * "a database error" as the only explanation.
 *
 * WHAT `seconds` MEANS NOW, AND WHY IT CHANGED. It was the raw wall-clock span
 * between the two stamps: TIMESTAMPDIFF, straight from the database. That made
 * every evening, every weekend and every lunch hour part of what an asset cost.
 * It is now the part of that span the studio was actually open — the span
 * intersected with the configured working days, working hours and breaks, in
 * IST. See src/working-time.js for the arithmetic and why it lives apart.
 *
 * THIS IS THE SOURCE, AND THAT IS THE POINT. work_sessions.seconds is the one
 * column behind Time Spent, the Efficiency report, the Time Sheet's suggested
 * hours and the Fixed and Actual P&L. Correcting it here corrects all of them
 * at once; correcting them one by one would have been five chances to write the
 * same rule five slightly different ways.
 *
 * `at` closes the session at a moment that has already passed rather than now.
 * Only the auto-pause sweep passes it, and it is what makes the seven o'clock
 * cutoff exact no matter when the sweep gets round to it — see pauseOverdue().
 *
 * Stored rather than derived on read, as before, so a later edit to either
 * stamp cannot silently rewrite history and the reports can sum one column.
 */
async function close(db, assetId, reason, note = null, { at = null, byPerson = false } = {}) {
  /* NOBODY BUT A PERSON PUTS WORK ON HOLD (Prompt 95).
   *
   * One assertion, at the one line a hold is written, rather than a rule each
   * sweep is trusted to remember. Hold is a close with reason 'held' and
   * nothing else — there is no hold status and no hold transition — so this is
   * the whole of the gate, and hold() below is the only caller that opens it.
   *
   * It is a throw and not a silent downgrade on purpose: an automatic path
   * reaching for this reason is a bug in that path, and a sweep that quietly
   * wrote off_hours instead would hide it. The studio reported exactly this
   * class of problem — work it had not touched reading as held — and a thrown
   * error is what stops a future sweep from reintroducing it. */
  if (reason === REASONS.held && !byPerson) {
    throw new Error('work-log: a hold must come from a person — see close()\'s byPerson gate.');
  }
  const running = await openSession(db, assetId);
  if (!running) return { ok: true, wasOpen: false, settled: await settlePaused(db, assetId, reason) };
  const why = REASONS[reason] || null;
  const text = typeof note === 'string' && note.trim() ? note.trim().slice(0, 255) : null;

  const now = Date.now();
  const startedAt = instantFromAge(running.age_seconds, now);
  /* Never in the future, and never before the session began. A clock nudged
     backwards between the start and this call would otherwise write a negative
     span; the intersection would return zero anyway, but the ended_at stamp
     would read as before the started_at one and no report expects that. */
  const endedAt = Math.min(now, Math.max(startedAt, at === null ? now : Number(at)));
  /* LEAVE IS TAKEN OUT HERE, at the one point the figure is written.
   *
   * `seconds` is a CACHE of countedSeconds() over this session's span, not a
   * second opinion about it — which is what lets the four reports that sum this
   * column go on summing it. The cache is rewritten whenever a leave is marked
   * or undone over a span it covers (see src/day-status.js's recount), so a
   * mark made after the session closed reaches these totals too, and an undo
   * puts back exactly the number that was there before. */
  const windows = await require('./day-status')
    .windowsForSpan(db, running.user_id, startedAt, endedAt)
    .catch(() => []);
  const seconds = require('./day-status')
    .countedSeconds(startedAt, endedAt, { schedule: schedule(), windows });

  /* The end stamp as an offset from the database's own NOW(), for the same
     reason the age above is read that way: it lands in the database's clock
     without this process having to know what that clock is. Zero is the
     ordinary case and MySQL folds `NOW() - INTERVAL 0 SECOND` away. */
  /* FLOOR, NOT ROUND, and for the same reason start() floors: MySQL's NOW()
     truncates to the second, so an offset rounded UP lands the stamp a second
     BEFORE the boundary it is meant to be. That reads as "paused at 12:59:59"
     for a break that begins at 13:00 — the studio asked for exactly 13:00, and
     a second early is the one direction that looks like a different rule.
     The recorded figure is unaffected either way: `seconds` above is computed
     from the instants, not from this stamp. */
  const back = Math.max(0, Math.floor((now - endedAt) / 1000));
  const STAMP = `ended_at = NOW() - INTERVAL ${back} SECOND, seconds = ${Number(seconds) || 0}`;
  const attempts = [
    [`${STAMP}, ended_reason = $1, hold_note = $2`, [why, text, running.id], '$3'],
    [`${STAMP}, ended_reason = $1`, [why, running.id], '$2'],
    [STAMP, [running.id], '$1'],
  ];
  for (const [sets, params, idParam] of attempts) {
    try {
      await db.query(
        `UPDATE work_sessions SET ${sets} WHERE id = ${idParam} AND ended_at IS NULL`,
        params
      );
      break;
    } catch (err) {
      if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
    }
  }
  return { ok: true, wasOpen: true, round: running.round, reason: why, note: text, seconds };
}

/* Put the open stretch down, keeping the round.
 *
 * Nothing more than a close with a particular reason — which is the whole
 * economy of doing it this way. The gap between this row's ended_at and the
 * next row's started_at is time nobody is charged for, because no row covers
 * it, and every reader was already summing rows.
 */
async function hold(db, assetId, note = null) {
  // The one caller allowed to write REASONS.held — see the gate in close().
  return close(db, assetId, 'held', note, { byPerson: true });
}

/* Is this asset held, and what was said about it?
 *
 * The newest session for whoever holds the asset now. Held when that session
 * ended with reason 'held' — which also means nothing is open, since a row
 * newer than it would be the open one.
 *
 * Scoped by user rather than by assignment episode on purpose: the question is
 * about the person looking at the asset today, and a deployment whose
 * asset_assignments could not be created must still answer it. A reassignment
 * therefore clears the hold without anything having to clear it.
 */
async function heldFor(db, assetId, userId) {
  if (!userId) return null;
  const { rows } = await selectHeld(db, 'w.asset_id = $1 AND w.user_id = $2', [assetId, userId]);
  return rows[0] ? describePause(rows[0]) : null;
}

/* THE SAME QUESTION ASKED OF A PERSON RATHER THAN OF AN ASSET.
 *
 * "Has this person got a task on hold" — which the top-bar indicator needs and
 * heldFor() above cannot answer, because it takes an asset. One query, through
 * the same selectHeld() and the same describePause(), so the indicator's held
 * state and the asset panel's are the same state and cannot drift.
 *
 * NEWEST FIRST, and one of them: somebody with two held rounds is told about
 * the one they put down last, which is the one they would resume.
 */
async function heldAnyFor(db, userId) {
  if (!userId) return null;
  const { rows } = await selectHeld(db, 'w.user_id = $1', [userId]);
  if (!rows.length) return null;
  const newest = rows.slice().sort((a, b) => String(b.ended_at).localeCompare(String(a.ended_at)))[0];
  return { ...describePause(newest), assetId: newest.asset_id };
}

/* WHICH KIND OF PAUSE THIS IS, from the reason alone.
 *
 * MIRRORED ON THE PAGE, character for character, because the page chooses the
 * sentence and the server chooses the reason, and the two deciding separately
 * is how this went wrong in the first place. The page used to ask one boolean,
 * `byStudio`, which was true for off_hours and false for everything else — so
 * every pause that was not the studio's own clock fell through to the words
 * "On hold". That was right while the only other reason was somebody pressing
 * Hold, and became wrong the moment the clock started stopping for a person's
 * completed hours (Prompt 92) and for leave: both are automatic, neither is a
 * hold, and both were being announced as one.
 *
 * Five kinds, because five things stop a clock and they do not share a
 * sentence: the studio's own day, the person's hours being done, the person
 * being on leave, the project being on Hold, and somebody choosing to put the
 * work down. An unknown or missing reason reads as the last of those, which is
 * what every row written before the reason column existed was.
 */
/* ===== MIRROR START: pause-class ===== */
function pauseClass(reason) {
  if (reason === 'off_hours') return 'studio';
  if (reason === 'daily_hours_reached') return 'day_complete';
  if (reason === 'on_leave') return 'leave';
  if (reason === 'project_hold') return 'project';
  return 'person';
}
/* ===== MIRROR END: pause-class ===== */

/* THE START OF A LATER DAY, never a stretch still to come today.
 *
 * nextOpening() answers "when does recording happen next", which is the right
 * question for the studio's own pauses — a break ends later this morning and
 * the session comes back into it. It is the wrong question for a pause that has
 * taken the REST OF THE DAY away: asked at a personal end of half past seven it
 * answers half past seven, because that instant is inside the studio's window,
 * and the screen then promises a resume "on the next working day" at a time
 * today. Walking from the day's end rather than from the instant is what makes
 * the answer the next working morning. */
function nextWorkingOpening(from = Date.now()) {
  const window = schedule();
  const at = Number(from);
  if (!Number.isFinite(at)) return null;
  /* One minute past this IST day's last minute, so resumesAt() cannot find a
     span today however late in it the pause landed. */
  const midnight = workingTime.instantAt(workingTime.istPartsOf(at).day + 1, 0);
  const opens = workingTime.resumesAt(midnight, window);
  return opens === null ? null : new Date(opens).toISOString();
}

/* A paused row, as a screen needs it.
 *
 * `byStudio` is the whole reason the reason travels: the two pauses need
 * different words. "You put this down" and "the studio closed around this" are
 * not the same message, and a person who did not touch the button needs telling
 * which one happened and when work can resume. A row written before the reason
 * column existed reads as a hold, which is what every such row was.
 */
function describePause(row) {
  const kind = pauseClass(row.ended_reason);
  const byStudio = kind === 'studio';
  /* Only worth saying for a pause something will undo. Somebody who chose to
     stop knows perfectly well when they can start again; a project on Hold
     comes back when the studio says so and not on a clock.
     THE STUDIO'S PAUSES ask nextOpening(), which may be later this morning.
     A DAY-TAKING PAUSE asks for a later day, because there is nothing left of
     this one to come back into — see nextWorkingOpening above. */
  const opensAt = byStudio ? nextOpening()
    : (kind === 'day_complete' || kind === 'leave' ? nextWorkingOpening(Date.now()) : null);
  // Is the studio shut for a holiday at this moment? See pausedFor below.
  const closedToday = byStudio ? holidays.at() : null;
  return {
    since: row.ended_at,
    note: row.hold_note || null,
    round: Number(row.round) || null,
    reason: row.ended_reason || REASONS.held,
    byStudio,
    /* The page branches on this, not on byStudio. Carried alongside it rather
       than instead of it because byStudio still answers the narrower question
       the holiday and break sentences ask, and both are read on the page. */
    pauseClass: kind,
    opensAt,
    /* WHICH scheduled stop this is, because the two need different sentences.
     *
     * "The working day ended" is the wrong thing to tell somebody at ten past
     * eleven — the studio is open, they are at their desk, and it is the
     * morning break that stopped the clock. The screen said that for every
     * automatic pause, which was true when the only one was seven o'clock and
     * became wrong the moment breaks started stopping the clock too.
     *
     * Worked out from WHEN it starts again rather than from the stamp: a
     * resume later the same IST day is a break, and one on another day is the
     * end of the day or a day the studio does not work. That avoids converting
     * a stored DATETIME, which this module never does — see the note above
     * AGE.
     *
     * THREE scheduled stops now, not two. A holiday reads as 'day' under the
     * rule above — recording picks up on another date, so it is not a break —
     * and "the working day ended" is the wrong sentence for somebody looking at
     * this at eleven in the morning on Diwali, for exactly the reason the
     * break/day split exists. So a closed day is named, and the panel has a
     * third sentence and the holiday's own name to put in it.
     *
     * Asked of NOW rather than of the pause stamp, deliberately: the question
     * the screen is answering is "why is my clock down at this moment", and a
     * session paused last Friday evening that is being looked at on a holiday
     * is down because of the holiday. */
    pausedFor: byStudio ? (closedToday ? 'holiday' : (sameDayResume(opensAt) ? 'break' : 'day')) : null,
    /* The name, so the panel can say which holiday rather than just that it is
       one. Null on every other kind of pause, which is what lets the page
       choose its sentence from one field instead of two. */
    holiday: byStudio && closedToday ? { date: closedToday.date, name: closedToday.name } : null,
  };
}

// Does recording pick up again later on the same IST day it stopped?
function sameDayResume(opensAt) {
  if (!opensAt) return false;
  const now = Date.now();
  return workingTime.istPartsOf(now).day === workingTime.istPartsOf(Date.parse(opensAt)).day;
}

/* "This row is the newest stretch of this person's CURRENT round on this asset,
 * and it ended paused."
 *
 * Written once and used by both the single-asset question above and the
 * list-wide one in totalsFor, because a panel and a list that disagree about
 * who is paused is precisely the bug this shape exists to prevent.
 *
 * THE ROUND CLAUSE IS WHAT MAKES A PAUSE EXPIRE, and leaving it out was a real
 * bug with a nasty shape. A paused stretch means "this work is down and will be
 * picked up again". Submitting ends the round, so nothing is waiting to be
 * picked up any more — but the row still says off_hours, and without this it
 * went on reading as a live pause for ever.
 *
 * What that did: an artist who was still going at seven, or at one o'clock, and
 * who then submitted while the clock was down, came back from TL Feedbacks to a
 * panel with NO BUTTONS AT ALL. Accept and Start is not offered while a task
 * reads as paused, and Resume is not offered for a pause the schedule made —
 * each rule right on its own, and between them an artist who could not touch
 * their own rework. It was reported as "Reassign to Same User breaks Start",
 * which is where it is most visible: handing the asset to somebody ELSE moves
 * the question to a person with no stale row, so that path looked fine.
 *
 * The round is the asset's submission count plus one — the same expression
 * currentRound() uses to stamp a session on the way in — so a stretch from a
 * round that has been handed in no longer matches, whoever holds the asset now.
 *
 * The other two clauses are unchanged and still needed. Nothing OPEN, or a
 * resume has already happened and the pause is over. Nothing started LATER, or
 * an older pause inside the same round would still read as current.
 *
 * The tie-break on ended_at is for the second-granularity of DATETIME: a pause
 * and a resume in the same second sort equally by start, and the open row is
 * what separates them. The one case left indistinguishable — pause, resume and
 * submit inside a single second — describes a round with no work in it.
 */
const HELD_ROW = `w.ended_reason ${PAUSED_SQL}
    AND w.round = (SELECT COUNT(*) + 1 FROM asset_versions v WHERE v.asset_id = w.asset_id)
    AND NOT EXISTS (
      SELECT 1 FROM work_sessions n
       WHERE n.asset_id = w.asset_id AND n.user_id = w.user_id
         AND (n.ended_at IS NULL
              OR n.started_at > w.started_at
              OR (n.started_at = w.started_at AND n.ended_at > w.ended_at)))`;

/* The end of a stretch that was a HAND-IN rather than a hold.
 *
 * MAX(ended_at) across a round used to be the submit stamp, and with one row
 * per round it was exactly that. A held round's newest row also carries an
 * ended_at, so without this a task somebody put down at 11am reads as submitted
 * at 11am — on the asset panel, in the Assets List, and to every lead looking
 * for something to review that was never handed in.
 *
 * Only 'held' is excluded, not every reason that is not 'submitted'. Rows
 * written before the reason column existed carry NULL and WERE submissions, and
 * excluding those would erase the very history that column was added to keep.
 */
const submitStamp = (prefix = '') =>
  `CASE WHEN ${prefix}ended_reason ${PAUSED_SQL} THEN NULL ELSE ${prefix}ended_at END`;

/* Ask with the hold-aware stamp, and fall back to the plain one.
 *
 * A deployment that has not run the reason migration has never recorded a hold,
 * so plain ended_at is not an approximation there — it is the same answer. The
 * retry exists so that asking about holds cannot cost such a deployment its
 * work log entirely, which is what the surrounding catch would otherwise do:
 * it treats a missing column exactly like a missing table, and returns nothing.
 */
async function askStamped(db, build, params, ifUnavailable) {
  let last = null;
  for (const stamp of [submitStamp, (prefix = '') => `${prefix}ended_at`]) {
    try {
      return await db.query(build(stamp), params);
    } catch (err) {
      if (!unavailable(err)) throw err;
      last = err;
    }
  }
  /* Callers that have an answer for a schema this cannot query say so. One that
     does not gets the error, so it can log which piece is missing rather than
     silently reporting no time at all — the failure mode a report cannot
     distinguish from a studio that did no work. */
  if (ifUnavailable === undefined) throw last;
  return ifUnavailable;
}

/* Held rows matching a scope, tolerating a schema that predates either column.
 *
 * A deployment mid-migration still learns that an asset is held; it just
 * cannot say why. No ended_reason column at all means no holds have ever been
 * recorded, so nothing is held — which is the honest answer, not a guess. */
async function selectHeld(db, where, params) {
  const ask = (noteColumn) => db.query(
    `SELECT w.asset_id, w.ended_at, ${noteColumn} AS hold_note, w.round, w.ended_reason
       FROM work_sessions w WHERE ${where} AND ${HELD_ROW}`,
    params
  );
  return ask('w.hold_note').catch((err) => {
    if (!unavailable(err)) throw err;
    return ask('NULL').catch((again) => {
      if (!unavailable(again)) throw again;
      return { rows: [] };
    });
  });
}

// Everything below tolerates work_sessions not existing yet.
//
// The table arrives with a migration step, and a step can fail — on shared
// hosting, usually because the database user has no CREATE. When that happens
// nothing can be recorded, but the board, the asset list and the whole review
// pipeline have nothing to do with it and must still draw. Reporting no time is
// right; taking the studio's main screen down for it is not.
function unavailable(err) {
  const code = err && err.code;
  return code === 'ER_NO_SUCH_TABLE' || code === 'ER_BAD_FIELD_ERROR';
}

/* How much of this person's work on an asset happened on ONE calendar day.
 *
 * THE FIGURE A TIMESHEET LINE IS WORTH, and the only reading of the clock that
 * belongs in a timesheet: what THIS person recorded on THAT asset on THAT day,
 * inside THAT day's working hours, and nothing else.
 *
 * ---------------------------------------------------------------------------
 * THE RULE, in one line: intersect this person's sessions on this asset with
 * day D's working windows, and sum the overlaps.
 *
 * The worked example the studio gave, which is the acceptance test: a task
 * started at 18:00 on day 1 and finished at 11:00 on day 2, against a studio
 * open 09:30 to 19:00 with lunch 13:00 to 14:00.
 *
 *     day 1    18:00 → 19:00          1 h
 *     day 2    09:30 → 11:00          1 h 30 m
 *     asset    the two, added         2 h 30 m
 *
 * Never the asset's total, never a midnight split (which gives about 6 h and
 * 11 h), and never the wall clock between the first start and the last end
 * (17 h).
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS DID BEFORE, AND WHY IT WAS WRONG. Twice.
 *
 * FIRST it summed work_sessions.seconds for rows whose start and end fell on
 * the same IST date and DROPPED every row that crossed midnight. Dropping those
 * is what pushed the Time Sheet onto the whole-asset total, which is what put
 * five hours on a three-hour day.
 *
 * THEN it split a crossing row by APPORTIONING its stored `seconds` across the
 * days in proportion to each day's working milliseconds. That looks right, and
 * on a row written by today's close() it IS right — because `seconds` is itself
 * the working-hours intersection of the same span, so dividing it by the
 * per-day working weights hands each day back exactly its own overlap.
 *
 * IT IS ONLY RIGHT WHILE THAT HOLDS, and it does not hold:
 *
 *   A PRE-CUTOVER ROW holds a different figure. src/migrate.js says so in as
 *      many words — rows written before `seconds` became the intersection hold
 *      active or elapsed time and were deliberately not backfilled, because
 *      backfilling would destroy the distinction. Apportioning a 17-hour wall
 *      clock by a 40/60 weighting gives 6.8 h and 10.2 h. MEASURED: that is
 *      exactly the "about 6 h and 11 h" the studio reported.
 *   A SCHEDULE CHANGE breaks it too. `seconds` was computed under the schedule
 *      that applied when the row closed; the weights are computed now. Change
 *      the day end from 19:00 to 18:00 and the stored whole no longer matches
 *      the weights it is being divided by, so neither day gets its own figure.
 *
 * SO THE STORED COLUMN IS NOT READ HERE AT ALL ANY MORE. The overlap is
 * computed from the two stamps and the schedule, which is the definition rather
 * than a proxy for it. Four properties fall out, and each was a test before it
 * was a sentence:
 *
 *   THE SWEEP CANNOT CHANGE THE ANSWER. Overlap is additive, so one row from
 *      18:00 to 11:00 and two rows — 18:00→19:00 closed by the evening sweep,
 *      09:30→11:00 opened by the overnight resume — give the identical figure
 *      on both days. The old apportionment got the split right only because the
 *      stored whole happened to agree with it; this needs no agreement.
 *   THE PARTS SUM TO THE WHOLE, EXACTLY. Both this and
 *      workingSecondsBetween() are the same walk over the same spans, so the
 *      per-day milliseconds add up to the session's working milliseconds by
 *      construction — not by handing out leftover seconds. Rounding happens
 *      once, at display, which is why this returns `ms` as well as seconds.
 *   PAUSED TIME IS STILL EXCLUDED, with nothing subtracted. A hold CLOSES a row
 *      and a resume opens another, so a pause is the gap between two rows and
 *      was never inside one.
 *   LUNCH, THE EVENING, A WEEKEND AND A HOLIDAY ALL CONTRIBUTE NOUGHT, with no
 *      clause here for any of them: spansOn() in src/working-time.js returns no
 *      spans for a closed day and leaves the breaks out of an open one. Nothing
 *      in this file knows the words lunch, weekend or holiday, and that is the
 *      point — there is one place to change the studio's hours.
 *
 * WHAT IS LOST, AND IT IS A REAL DECISION: a pre-cutover row for work done
 * entirely outside the configured hours now contributes NOTHING to a timesheet
 * figure, where the apportionment put its hours on the days they elapsed. The
 * hours are not destroyed — Time Spent, the Efficiency report and the P&L all
 * read `seconds` and are untouched — but the timesheet will not offer them. It
 * is reported rather than hidden: `outside` counts sessions that overlap the day
 * and contribute no working time, so the form can say that instead of "nothing
 * recorded".
 *
 * AN OPEN SESSION counts up to NOW, and only for the day that holds now: the
 * same figure the timer on the panel is showing, so the two cannot disagree. A
 * day that has already ended gets that day's own overlap and no more — an open
 * row spanning a past day means the pause sweep never closed it, and running it
 * to now would put today's hours on last week's line. Those are counted in
 * `openCapped` so a caller can say the figure stops at the end of that day. The
 * end of the working day is enforced by the schedule, not by a number here.
 *
 * THE SPAN IS CLIPPED TO THE DAY BEFORE THE WALK, which is both the right
 * answer and the cheap one: an open row from three months ago would otherwise
 * have the walk step over every day since to produce shares nobody asked for.
 * Clipped, the walk is one day.
 *
 * A DAY THAT HAS NOT STARTED YET returns nothing, which is what makes a future
 * date zero rather than an error at the edge of the route.
 *
 * THE SCHEDULE KEEPS NO HISTORY, and that is worth knowing here because this
 * function is where it bites: work_schedule is one row and
 * recording_hour_configs has no validity dates, so a past day is recomputed
 * under whatever the hours are TODAY. An admin who shortens the working day
 * changes what last Tuesday was worth. Said on the form's help text too, and
 * see the README for the recommendation.
 *
 * NO STAMP IS CONVERTED. Ages from the database's own NOW(), anchored to this
 * process's clock, exactly as every other query in this file does — see the
 * note above AGE. The alternative, comparing a DATETIME against a formatted
 * string, would be this file's only assumption about the database's timezone.
 *
 * Scoped to ONE PERSON on purpose: this is their timesheet, and an asset they
 * hold now may have been worked on by somebody else last week.
 */
const MS_PER_DAY_LOG = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS_LOG = workingTime.IST_OFFSET_MINUTES * 60 * 1000;

/* WHICH DAYS DID THIS SESSION BELONG TO, AND HOW MUCH OF IT EACH? (Prompt 93)
 *
 * ===========================================================================
 * THE BUG THIS ENDS. Two screens sit next to each other and both answer "what
 * did I record on this asset on this day": the Timesheet's add-line figure and
 * My History's per-day list. The Timesheet split a session across the days it
 * covered; My History grouped by DATE(started_at) and put the WHOLE session on
 * the day it began. For anybody who worked an evening into the next morning the
 * two disagreed — and under the wall-clock measure My History credited a Friday
 * with sixty-four hours for a session that ran to Monday morning, because the
 * weekend the studio was shut went on the Friday too.
 *
 * So the attribution is written once, here, and both readers call it.
 *
 * ===========================================================================
 * THE RULE: a session belongs to the days it COVERED, in the proportions it
 * covered them, in the studio's own calendar. Not to the day it began.
 *
 * The Timesheet has always worked this way and had to: the exact-hours rule
 * requires a day's lines to add up to the required figure, and a day cannot be
 * made to add up out of hours worked on a different one. The argument is the
 * same for every other per-day reader, which is why this is now the only
 * answer rather than one of two.
 *
 * ===========================================================================
 * BOTH MEASURES, because My History follows the "Time spent is measured as"
 * switch and the Timesheet never does (see the note above dayTotalFor). The
 * SPLIT is the same question either way; only what is being split changes:
 *
 *   working   the part of the span inside the studio's hours, less leave, the
 *             evening rule and the daily stop — countedMsByDay() already
 *             buckets exactly that, per IST day, and is reused rather than
 *             reimplemented.
 *   elapsed   the wall clock, cut at IST midnight. Nothing is removed, which is
 *             what elapsed means; it is simply attributed to the right days.
 *
 * Returns a Map of 'YYYY-MM-DD' -> milliseconds. An empty map for a span that
 * is not a span.
 */
function msByDay(startMs, endMs, { measure = null, schedule: hours = null, windows = [] } = {}) {
  const out = new Map();
  const a = Number(startMs);
  const b = Number(endMs);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return out;

  const how = measure || assetSettings.timeMeasure();
  if (how !== 'elapsed') {
    const byDay = require('./day-status').countedMsByDay(a, b, {
      schedule: hours || schedule(), windows,
    }).byDay;
    for (const [day, ms] of byDay) if (ms > 0) out.set(day, ms);
    return out;
  }

  /* THE WALL CLOCK, CUT AT MIDNIGHT. A day at a time rather than arithmetic on
     the whole span, so a session that ran for a week lands on seven days
     instead of on its first — which is the elapsed half of the same fault. */
  let day = workingTime.istPartsOf(a).day;
  const lastDay = workingTime.istPartsOf(b - 1).day;
  /* A runaway open row can span years. The cap is the same one windowsForSpan()
     uses, and a figure already decided is not worth a four-hundred-step walk. */
  if (lastDay - day > 400) return out;
  for (; day <= lastDay; day += 1) {
    const from = Math.max(a, workingTime.instantAt(day, 0));
    const to = Math.min(b, workingTime.instantAt(day + 1, 0));
    if (to > from) out.set(workingTime.istDateOf(day), to - from);
  }
  return out;
}

/* ALWAYS WORKING TIME, AND NEVER THE SWITCH (Prompt 85).
 *
 * This is the one figure in the application that "Time spent is measured as"
 * must not reach, and the reason is the exact-hours rule. The timesheet fills
 * its locked Hours field from this, and a person's day is then required to add
 * up to the studio's required hours. Measured as elapsed, an hour of lunch
 * inside a long stretch would count towards that requirement — a day could be
 * complete on time nobody worked, and the studio would be paying for it twice:
 * once in the timesheet and once in whatever the hours were billed against.
 *
 * A timesheet is a record of WORKING hours by definition. The setting changes
 * how long a piece of WORK took; it does not change what a person owes their
 * day.
 */
async function dayTotalFor(db, { assetId, userId, day, now = Date.now() }) {
  const nothing = { ms: 0, seconds: 0, sessions: 0, crossing: 0, openCapped: 0,
    outside: 0, open: false, future: false };
  if (!assetId || !userId || !/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return { ...nothing };
  const dayStart = Date.parse(`${day}T00:00:00Z`) - IST_OFFSET_MS_LOG;
  if (!Number.isFinite(dayStart)) return { ...nothing };
  const dayEnd = dayStart + MS_PER_DAY_LOG;
  // Not yet begun, in the studio's own day. Nothing can have been recorded on it.
  if (dayStart > now) return { ...nothing, future: true };

  const { rows } = await db.query(
    `SELECT ${AGE('started_at')} AS start_age,
            ${AGE('ended_at')} AS end_age,
            ended_at IS NULL AS still_open
       FROM work_sessions
      WHERE asset_id = $1 AND user_id = $2`,
    [assetId, userId]
  ).catch((err) => {
    /* No table, no figure — and that is the right failure. The hours are the
       server's to calculate, but refusing to draw the form because time
       recording is unavailable would take the timesheet down with it. */
    if (!unavailable(err)) throw err;
    return { rows: [] };
  });

  let ms = 0;
  let sessions = 0;
  let crossing = 0;
  let openCapped = 0;
  let outside = 0;
  let open = false;

  /* THE DAY'S LEAVE, FETCHED ONCE. This is the figure the Time Sheet compares a
     line against, so it is the one place where "the hours do not count" has to
     be true even for a session that closed before anybody marked the leave. */
  const leaveWindows = await require('./day-status')
    .windowsForSpan(db, userId, dayStart, dayEnd).catch(() => []);

  for (const row of rows) {
    const startMs = instantFromAge(row.start_age, now);
    const isOpen = Number(row.still_open) === 1 || row.end_age === null;
    const endMs = isOpen ? now : instantFromAge(row.end_age, now);
    if (endMs <= startMs) continue;
    // Does this session touch the day at all?
    if (startMs >= dayEnd || endMs <= dayStart) continue;

    /* CLIPPED TO THE DAY, then intersected with the day's own working windows.
       This is the rule, not an approximation of it: the stored `seconds` column
       is deliberately not read. */
    const from = Math.max(startMs, dayStart);
    /* THE CLIP AT THE END OF THE DAY IS DEFENCE IN DEPTH, not the cap itself:
       workingMsByDay buckets per IST day, so this day takes the same
       milliseconds whether the walk stops at midnight or runs on to now. Kept
       because an open row left by a failed sweep can span years, and walking
       them is work for an answer already decided. Removing it changes no figure
       — it was run as a mutation and survived, which is why this says so. */
    const to = Math.min(endMs, dayEnd);
    const mine = require('./day-status')
      .countedMsByDay(from, to, { schedule: schedule(), windows: leaveWindows }).byDay.get(day) || 0;

    if (startMs < dayStart || endMs > dayEnd) crossing += 1;
    if (isOpen) {
      open = true;
      if (now > dayEnd) openCapped += 1;
    }
    if (mine <= 0) {
      /* It overlapped the day and was worth nothing: outside the hours, inside
         the lunch blackout, or on a day the studio is shut. Counted so the form
         can say which rather than "nothing recorded". */
      outside += 1;
      continue;
    }
    ms += mine;
    sessions += 1;
  }

  /* MILLISECONDS AND SECONDS. The caller rounds once, for display; the exact
     figure is what makes the days sum to the session total. */
  return { ms, seconds: ms / 1000, sessions, crossing, openCapped, outside, open, future: false };
}

/* THIS PERSON'S WHOLE DAY, ACROSS EVERY ASSET, COUNTED ONCE (Prompt 98).
 *
 * ===========================================================================
 * WHY NOT JUST ADD THE PER-ASSET FIGURES UP.
 *
 * Because a minute covered by two of their sessions would then be counted
 * twice, and the sum could exceed the day even where the daily stop clipped
 * every part of it. That is not hypothetical arithmetic: the diagnostic
 * scripts/over-hours-days.js summed per-asset figures for a person with one
 * planted overlapping row and reported eleven hours and forty-four minutes for
 * a day whose real content was nine.
 *
 * No ROUTE can produce such an overlap today — POST /:id/start and
 * POST /:id/resume both refuse a second timer with a 409 through
 * openForUser() — so this is a guard rather than a repair. It is worth having
 * as a guard because the figure it feeds is the one a person checks their day
 * against, and "two tabs produced an impossible number" is exactly the kind of
 * thing that gets reported and cannot then be explained.
 *
 * ===========================================================================
 * THE UNION FIRST, THE COUNTING SECOND, and that order is the whole of it. The
 * raw intervals are merged, and only then intersected with the schedule and the
 * windows — so a moment belongs to the day once however many rows cover it, and
 * the stop and leave are subtracted from a span that is already honest.
 *
 * ONE SHARED SOURCE OF WINDOWS. It asks windowsForSpan() exactly as
 * dayTotalFor() does, so the daily stop, the evening rule and leave reach this
 * figure by the same route and no consumer clips on its own.
 */
async function dayUnionFor(db, { userId, day, now = Date.now() }) {
  const nothing = { ms: 0, seconds: 0, sessions: 0, assets: 0, overlapped: false, open: false };
  if (!userId || !/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return { ...nothing };
  const dayStart = Date.parse(`${day}T00:00:00Z`) - IST_OFFSET_MS_LOG;
  if (!Number.isFinite(dayStart)) return { ...nothing };
  const dayEnd = dayStart + MS_PER_DAY_LOG;
  if (dayStart > now) return { ...nothing };

  const { rows } = await db.query(
    `SELECT ${AGE('started_at')} AS start_age,
            ${AGE('ended_at')} AS end_age,
            ended_at IS NULL AS still_open,
            asset_id AS assetId
       FROM work_sessions
      WHERE user_id = $1`,
    [userId]
  ).catch((err) => { if (!unavailable(err)) throw err; return { rows: [] }; });

  const spans = [];
  const assets = new Set();
  let open = false;
  for (const row of rows) {
    const isOpen = Number(row.still_open) === 1 || row.end_age === null;
    const startMs = instantFromAge(row.start_age, now);
    const endMs = isOpen ? Math.min(now, dayEnd) : instantFromAge(row.end_age, now);
    /* Clipped to the day before merging, so a session that ran for a week does
       not drag the union across it. */
    const from = Math.max(startMs, dayStart);
    const to = Math.min(endMs, dayEnd);
    if (to <= from) continue;
    if (isOpen) open = true;
    assets.add(row.assetId);
    spans.push({ from, to });
  }
  if (!spans.length) return { ...nothing };

  spans.sort((a, b) => a.from - b.from);
  const merged = [];
  let overlapped = false;
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span.from < last.to) {
      overlapped = true;
      last.to = Math.max(last.to, span.to);
    } else if (last && span.from === last.to) {
      // Touching, not overlapping: joined without being reported as a double.
      last.to = Math.max(last.to, span.to);
    } else {
      merged.push({ ...span });
    }
  }

  const windows = await require('./day-status')
    .windowsForSpan(db, userId, dayStart, dayEnd).catch(() => []);
  let ms = 0;
  for (const span of merged) {
    ms += require('./day-status')
      .countedMsByDay(span.from, span.to, { schedule: schedule(), windows }).byDay
      .get(day) || 0;
  }
  return { ms, seconds: ms / 1000, sessions: spans.length, assets: assets.size, overlapped, open };
}

/* WHICH ASSETS THIS PERSON RECORDED TIME ON, ON ONE DAY (Prompt 81).
 *
 * ===========================================================================
 * WHY THIS LIVES HERE, beside dayTotalFor() rather than in the timesheet.
 *
 * The Time Sheet has to offer exactly the assets whose clock figure it is about
 * to show. If this function said "you worked on it" and dayTotalFor() then said
 * "nought hours", the person would be offered an asset the save refuses — which
 * is the asymmetry the asset rule's own comment warns about, in the other
 * direction. So the two share one day window, one age convention, and in the
 * end one definition of counted time: the SQL below only NARROWS, and every
 * candidate it finds is confirmed by calling dayTotalFor() itself.
 *
 * ===========================================================================
 * THE NARROWING IS IN AGES, not in dates, and that is deliberate.
 *
 * dayTotalFor reads session stamps as TIMESTAMPDIFF(SECOND, col, NOW()) and
 * does its arithmetic on instants in JS, so it never depends on how the
 * database renders a timezone. A WHERE clause written against started_at as a
 * date would have introduced a second convention — and the one place the two
 * could disagree is the midnight boundary, which is precisely the case a
 * studio working past midnight hits every night.
 *
 * An age is seconds BEFORE now, so a larger age is earlier:
 *
 *   the session began before the day ended   start_t < dayEnd
 *                                         <=> start_age > age(dayEnd)
 *   the session ended after the day began    end_t > dayStart
 *                                         <=> end_age < age(dayStart)
 *
 * An open session has no end: it is still running, so it reaches now and the
 * second test is satisfied by being open.
 *
 * COST. One indexed read of one person's sessions in a four-way-bounded window
 * (idx_ws_user_started covers user_id, started_at), then one dayTotalFor per
 * candidate asset — which is a handful on any real day, because it is the
 * number of different things one person touched between two midnights.
 */
async function assetsWorkedOn(db, { userId, day, now = Date.now() }) {
  if (!userId || !/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return [];
  const dayStart = Date.parse(`${day}T00:00:00Z`) - IST_OFFSET_MS_LOG;
  if (!Number.isFinite(dayStart)) return [];
  const dayEnd = dayStart + MS_PER_DAY_LOG;
  // Not yet begun in the studio's own day: nothing can have been recorded on it.
  if (dayStart > now) return [];

  const ageOf = (instant) => (now - instant) / 1000;
  const { rows } = await db.query(
    `SELECT DISTINCT asset_id
       FROM work_sessions
      WHERE user_id = $1
        AND asset_id IS NOT NULL
        AND ${AGE('started_at')} > $2
        AND (ended_at IS NULL OR ${AGE('ended_at')} < $3)`,
    [userId, ageOf(dayEnd), ageOf(dayStart)]
  ).catch((err) => {
    /* No table, no answer — and an empty list is the right failure. It leaves
       the Time Sheet offering what it always offered (the assets you hold)
       rather than refusing to draw the form because time recording is
       unavailable. */
    if (!unavailable(err)) throw err;
    return { rows: [] };
  });

  /* AND NOW THE CONFIRMATION, which is the half that makes this honest. A
     session can overlap the day and still be worth nothing — outside the
     studio's hours, inside the lunch blackout, on a day the studio is shut, or
     wholly inside a leave window. dayTotalFor() is the function that knows all
     four, so it is asked rather than approximated. */
  const worked = [];
  for (const row of rows) {
    const assetId = row.asset_id;
    // eslint-disable-next-line no-await-in-loop
    const figure = await dayTotalFor(db, { assetId, userId, day, now });
    if (figure && figure.seconds > 0) worked.push(assetId);
  }
  return worked;
}

/* Everything THIS PERSON has recorded against ONE asset, whenever it happened.
 *
 * What the Time Sheet's Hours field is filled from, together with what they
 * have already filed — see hoursLoggedOn() in src/timesheets.js. The pair is
 * "how much of my recorded time on this asset is not yet on a timesheet".
 *
 * SCOPED TO ONE USER, and that is not a detail. An asset's Time Spent on the
 * Efficiency report is the sum over everybody who has held it, because that is
 * what the asset cost. A hand-over means the previous holder's hours are in
 * that number, and they are not this person's to file. So this query filters on
 * user_id and the two figures are deliberately allowed to differ.
 *
 * OPEN SESSIONS COUNT LIVE. COALESCE(seconds, TIMESTAMPDIFF(... NOW())) is the
 * same expression totalsFor() uses two functions below, on purpose: an asset
 * still in progress must offer the same elapsed figure the panel and the report
 * are showing, or the studio has three numbers for one thing.
 *
 * HELD TIME NEEDS NO EXCLUDING. A hold CLOSES a session row and a resume opens
 * a new one, so the held gap is the space between two rows and was never in any
 * of them. Summing rows excludes it by construction — there is no subtraction
 * here to get wrong, which is why the hold feature was built that way.
 */
/* THE TWO EXPRESSIONS THAT DEFINE RECORDED TIME, exported as text.
 *
 * recordedFor() below answers for one asset and one person and is the
 * definition every screen uses. A report over thousands of rows cannot call it
 * per row — that is the N+1 shape — so it has to GROUP BY in SQL, and the only
 * safe way to do that is to build the grouped query out of the same expressions
 * rather than retyping them. `totalsFor` below already makes that bargain with
 * a comment; these constants make it structural, and
 * tests/artist-report.test.js asserts the grouped figure equals recordedFor()
 * for every pair in a fixture.
 *
 * `w.` is the alias the callers use; recordedFor uses the unaliased column
 * names, which is why it passes ''. */
const RECORDED_SECONDS_SQL = (alias = 'w.') => `COALESCE(SUM(COALESCE(${alias}seconds, 0)), 0)`;

/* ELAPSED, AS OPPOSED TO COUNTED — the expression the SCREENS use (Prompt 83).
 *
 * ===========================================================================
 * TWO FIGURES, AND UNTIL THIS PROMPT THEY WERE MIXED TOGETHER.
 *
 *   COUNTED   what `work_sessions.seconds` caches: countedSeconds() over the
 *             session's span, with the studio's recording hours, its breaks,
 *             its closed days and the person's leave all removed. close()
 *             writes it; the four reports sum it; it is NOT changed here.
 *   ELAPSED   wall-clock, from Accept and Start to Submit for Review, breaks
 *             included. This expression.
 *
 * THE BUG THIS ENDS. The Assets List read COUNTED and the asset panel read
 * ELAPSED for the live part of an open session and COUNTED for its closed
 * parts — so one asset showed two different "Time Spent" figures, and the gap
 * was exactly one lunch hour per elapsed day. Measured on a studio with a
 * 09:30-19:00 day and a 13:00-14:00 lunch: an asset running 30h27m read
 * "29h 27m" in the list and "30h 27m" in the panel; at 1000h, "959h 00m"
 * against "1000h 00m".
 *
 * A STUDIO WITH NO SCHEDULE SEES NO DIFFERENCE AT ALL, which is why this
 * survived so long and why every test fixture missed it:
 * recording_hour_configs ships EMPTY, an empty table means recording 24 hours a
 * day 7 days a week, and with nothing to remove counted EQUALS elapsed.
 *
 * WHY ELAPSED IS THE ONE THE SCREENS KEEP. It is what they already say they
 * show: the panel's own line reads "elapsed so far, from the start above", the
 * Efficiency legend reads "Time Spent is elapsed, not worked", and the cutover
 * note says post-cutover time is "the elapsed span from Accept and Start to
 * Submit for Review, breaks included". Three labels, one meaning — and the
 * list was the surface disagreeing with all three.
 *
 * NULL ended_at IS THE OPEN SESSION, measured to NOW() — the same arithmetic a
 * closed row gets, so the figure does not jump when the sweep catches up.
 */
const ELAPSED_SECONDS_SQL = (alias = 'w.') => 'COALESCE(SUM(GREATEST(TIMESTAMPDIFF(SECOND, '
  + `${alias}started_at, COALESCE(${alias}ended_at, NOW())), 0)), 0)`;
/* ===========================================================================
 * THE ONE MEASURE (Prompt 85) — which of the two expressions above every
 * surface uses, decided in ONE place from ONE setting.
 *
 * Prompt 83 moved the Assets List to elapsed to make it agree with the asset
 * panel, and that fixed the reported bug by breaking a bigger invariant: the
 * Assets List and Profit & Loss cost the same rows and must agree, which
 * tests/time-spent-total.test.js states in those words. The owner's answer is
 * that the studio's definition of time spent is WORKING TIME — the part of the
 * span inside its working hours, with lunch, weekly offs, holidays and leave
 * removed — and that the wall clock is an option, not the rule.
 *
 * So there is no per-surface choice any more. There is a studio-wide setting
 * with two values, and every reader asks this function which expression to use.
 * A surface cannot drift from the others, because no surface decides.
 *
 * THE PAIRING IS THE WHOLE TRICK, and getting it wrong is a double count:
 *
 *   working   sums the CACHED work_sessions.seconds column, which close()
 *             already intersected with the schedule. It is NULL until a
 *             session closes, so a running session contributes NOTHING and the
 *             caller MUST add liveSeconds() for it.
 *   elapsed   computes NOW() - started_at from the stamps, so an open session
 *             is ALREADY in the figure and the caller must NOT add anything.
 *
 * measureAddsLive() answers that question so no caller has to remember which
 * way round it is. roundsFor() added a live figure on top of the elapsed
 * expression for exactly one commit, which double counted every running round;
 * tests/time-spent-total.test.js caught it by checking that the rounds still
 * add up to the total they explain.
 *
 * ASKED FRESH EVERY TIME, never captured at boot: a Super Admin can move the
 * setting while the process runs, and a figure held from startup would make one
 * screen disagree with the next — which is the entire class of bug this exists
 * to end.
 */
const MEASURE_SQL = (alias = 'w.') => (assetSettings.measuresElapsed()
  ? ELAPSED_SECONDS_SQL(alias) : RECORDED_SECONDS_SQL(alias));

/* True when the chosen expression leaves a running session out, so the caller
   has to add it. Working time does; elapsed does not. */
const measureAddsLive = () => !assetSettings.measuresElapsed();

/* The same measure, summed over only the rows matching a condition — for a
   figure about ONE person's share of an asset rather than the whole of it. */
const MEASURE_SQL_WHEN = (cond, alias = 'w.') => (assetSettings.measuresElapsed()
  ? `COALESCE(SUM(CASE WHEN ${cond} THEN GREATEST(TIMESTAMPDIFF(SECOND, `
    + `${alias}started_at, COALESCE(${alias}ended_at, NOW())), 0) ELSE 0 END), 0)`
  : `COALESCE(SUM(CASE WHEN ${cond} THEN COALESCE(${alias}seconds, 0) ELSE 0 END), 0)`);

/* And the same question for a caller that must have ONE named measure whatever
   the switch says — see the timesheet's use of recordedFor(). */
const MEASURE_SQL_FOR = (measure, alias = 'w.') => (measure === 'elapsed'
  ? ELAPSED_SECONDS_SQL(alias) : RECORDED_SECONDS_SQL(alias));
const measureAddsLiveFor = (measure) => measure !== 'elapsed';

const RECORDED_OPEN_AGE_SQL = (alias = 'w.') =>
  `MIN(CASE WHEN ${alias}ended_at IS NULL THEN ${AGE(`${alias}started_at`)} END)`;

/* ONE PERSON'S RECORDED TIME ON ONE ASSET.
 *
 * `measure` defaults to the studio's setting, like every other reader, and can
 * be NAMED by a caller that must have one particular measure whatever the
 * switch says.
 *
 * NOTHING IN src/ CALLS THIS TODAY — the timesheet uses dayTotalFor() below,
 * My History and the Artist Report have their own grouped queries, and the
 * tests are what exercise it. It is kept because those queries are asserted
 * equal to it, which is the invariant that stops a day card and the Artist
 * Report printing different hours; it follows the switch so that assertion
 * still holds at either setting.
 */
async function recordedFor(db, { assetId, userId, measure = null }) {
  if (!assetId || !userId) return { seconds: 0, sessions: 0, open: false };
  const how = measure || assetSettings.timeMeasure();
  const { rows } = await db.query(
    `SELECT ${MEASURE_SQL_FOR(how, '')} AS seconds,
            COUNT(*) AS sessions,
            SUM(ended_at IS NULL) AS still_open,
            ${RECORDED_OPEN_AGE_SQL('')} AS open_age
       FROM work_sessions
      WHERE asset_id = $1 AND user_id = $2`,
    [assetId, userId]
  ).catch((err) => {
    /* No table, no figure — and that is the right failure. The field is filled
       in by hand anyway; refusing to draw the form because time recording is
       unavailable would take the timesheet down with it. */
    if (!unavailable(err)) throw err;
    return { rows: [{ seconds: 0, sessions: 0, still_open: 0, open_age: null }] };
  });
  const addLive = measureAddsLiveFor(how);
  const live = addLive ? await liveLeaveIndex(db) : new Map();
  return {
    seconds: (Number(rows[0].seconds) || 0)
      + (addLive ? liveSeconds(rows[0].open_age, Date.now(), live.get(userId) || []) : 0),
    sessions: Number(rows[0].sessions) || 0,
    open: Number(rows[0].still_open) > 0,
  };
}

/* Where the meaning of `seconds` changes.
 *
 * Rows written before this change hold ACTIVE worked time, summed across
 * however many pause/resume stretches a round had. Rows written after it hold
 * ELAPSED time between one start and one submit. The same column, two meanings,
 * and a report that silently mixes them would be comparing hours to hours that
 * are not the same hours.
 *
 * The discriminator is the data itself rather than a date stamped at deploy
 * time: every session closed under the new rule carries an ended_reason and no
 * old one does. So the earliest such row IS the cutover, it cannot drift out of
 * step with what actually happened, and a deployment with no history at all
 * reports no cutover — which is right, because there is nothing to warn about.
 */
async function cutover(db) {
  const { rows } = await db.query(
    `SELECT MIN(CASE WHEN ended_reason IS NOT NULL THEN started_at END) AS at,
            SUM(ended_reason IS NULL AND ended_at IS NOT NULL) AS legacy
       FROM work_sessions`
  ).catch((err) => {
    if (!unavailable(err)) throw err;
    return { rows: [{ at: null, legacy: 0 }] };
  });
  const legacyRows = Number(rows[0].legacy) || 0;
  const at = rows[0].at || null;
  /* Two shapes because two readers need different things, and neither should
     have to guess. The driver hands back a Date for a DATETIME, and String()ing
     one gives "Fri Aug 28 2026 15:00:00 GMT+0000 (…)" — a spreadsheet that
     slices the front off that prints "Fri Aug 28", with no year, which is worse
     than useless in a file somebody opens next year. */
  const date = at ? new Date(at).toISOString().slice(0, 10) : null;
  return { at: at ? new Date(at).toISOString() : null, date, legacyRows, mixed: legacyRows > 0 };
}

/* HOW MUCH OF A ROUND WAS CREDITED BY THE EVENING RULE (Prompt 90 Part D).
 *
 * The question a reader actually asks of this panel: somebody started at half
 * past six and stopped at a quarter to eight, so why does it say fifty minutes?
 * The answer is that after seven o'clock only the minutes with Forge open
 * count — and a panel that shows the figure without the reason invites somebody
 * to report it as a bug.
 *
 * NOT CACHED, DELIBERATELY. work_sessions.seconds is a cache of countedSeconds()
 * and it has to be rewritten whenever a leave is marked over a span it covers
 * (see day-status's recount). A second cached column beside it would be a
 * second thing to keep in step, and the day it fell behind the panel would
 * explain a figure with a number that was no longer true. This is computed when
 * a panel is opened, for ONE asset, from current state — which is cheap because
 * nothing else calls it and bounded because an asset has as many sessions as it
 * has, not as many as the studio does.
 *
 * THE SUBTRACTION IS THE DEFINITION. Each session is counted twice through the
 * same function — once as it really is, once with the whole evening removed —
 * and the difference is what the evening contributed. There is no second
 * opinion about a minute anywhere in here.
 */
async function eveningByRound(db, assetId) {
  /* Required here rather than at the top, the same way unattendedIndex is
     reached above: src/presence.js requires src/work-schedule.js, which this
     file is in the middle of, and a cycle at load time is the kind of thing
     that works until the order of two requires changes. */
  const presence = require('./presence');
  const presenceSettings = require('./presence-settings');
  const settings = presenceSettings.current();
  const byRound = new Map();
  /* Nothing to explain when the rule is not in force, and no query either. */
  if (!settings.enabled || !settings.effectiveFrom) return byRound;

  const dayStatus = require('./day-status');
  const { rows } = await askStamped(db, (stamp) =>
    `SELECT round, user_id, ${AGE('started_at')} AS start_age, ${AGE(stamp())} AS end_age
       FROM work_sessions WHERE asset_id = $1 ORDER BY round, started_at`,
  [assetId], { rows: [] });

  const now = Date.now();
  for (const row of rows) {
    const startedAt = instantFromAge(row.start_age, now);
    const endedAt = instantFromAge(row.end_age, now);
    if (!(endedAt > startedAt)) continue;

    const evening = presence.eveningWindows(startedAt, endedAt, { settings });
    if (!evening.length) continue;              // the session missed the evening

    const windows = await dayStatus
      .windowsForSpan(db, row.user_id, startedAt, endedAt).catch(() => []);
    const counted = dayStatus.countedSeconds(startedAt, endedAt,
      { schedule: schedule(), windows });
    const withoutEvening = dayStatus.countedSeconds(startedAt, endedAt,
      { schedule: schedule(), windows: windows.concat(evening) });

    const round = Number(row.round) || 0;
    const sum = byRound.get(round) || { eveningSeconds: 0, crossedCutoff: false };
    sum.eveningSeconds += Math.max(0, counted - withoutEvening);
    /* CROSSING IS WHAT MAKES THE NOTE WORTH SHOWING, not the figure. A stretch
       that ran into the evening and earned nothing there — the person closed
       the laptop at seven — is exactly the case a reader queries, and it has
       eveningSeconds of zero. */
    sum.crossedCutoff = true;
    byRound.set(round, sum);
  }
  return byRound;
}

// The summary a screen needs: the stamps, the elapsed total, and the per-round
// breakdown. A round still open counts up to now — that is elapsed-so-far, not
// a clock, and nothing on screen ticks it.
async function summary(db, assetId, assignmentId, assigneeId) {
  /* THROUGH THE SHARED MEASURE (Prompt 85), like every other reader.
     
     Both queries in this function wrote out SUM(COALESCE(seconds, 0)) by hand,
     which is the counted expression spelled rather than named — so the guard
     that looks for RECORDED_SECONDS_SQL and ELAPSED_SECONDS_SQL walked straight
     past them, and this panel went on showing working time while the Assets
     List beside it showed elapsed. The equality test found it as "the rounds
     sum to 82742s but the list says 86342s": one break hour, in a panel nobody
     had thought to look at. The guard now matches the shape as well as the
     name. */
  const addLive = measureAddsLive();
  /* Fetched once for the whole panel, and not at all when the measure already
     includes the running session — see liveLeaveIndex. */
  const liveIdx = addLive ? await liveLeaveIndex(db) : new Map();
  const { rows } = await askStamped(db, (stamp) =>
    `SELECT round,
            ${MEASURE_SQL('')} AS seconds,
            MIN(started_at) AS started_at,
            MAX(${stamp()}) AS ended_at,
            SUM(ended_at IS NULL) AS still_open,
            MIN(CASE WHEN ended_at IS NULL THEN ${AGE()} END) AS open_age,
            MIN(CASE WHEN ended_at IS NULL THEN user_id END) AS open_user_id
       FROM work_sessions WHERE asset_id = $1 GROUP BY round ORDER BY round`,
  [assetId], { rows: [] });
  /* Per round, how much of it the evening rule credited — see eveningByRound.
     An empty map when the rule is not in force, which is the ordinary case and
     costs no query. */
  const evening = await eveningByRound(db, assetId).catch(() => new Map());
  const rounds = rows.map((r) => ({
    round: Number(r.round),
    seconds: (Number(r.seconds) || 0)
      + (addLive ? liveSeconds(r.open_age, Date.now(), liveIdx.get(r.open_user_id) || []) : 0),
    /* Both, because the two say different things: whether the round ran into
       the evening at all, and how much it earned there. Zero with crossed true
       is a real answer — the person stopped at seven. */
    eveningSeconds: (evening.get(Number(r.round)) || {}).eveningSeconds || 0,
    crossedCutoff: Boolean((evening.get(Number(r.round)) || {}).crossedCutoff),
    startedAt: r.started_at || null,
    // An open round has no submit stamp yet. Reporting MAX(ended_at) there
    // would hand back the end of some earlier closed row in the same round,
    // which reads as "submitted" on a panel where nothing has been.
    submittedAt: Number(r.still_open) > 0 ? null : (r.ended_at || null),
    open: Number(r.still_open) > 0,
  }));

  // Two numbers, and the difference between them matters.
  //
  //   totalSeconds    every hour ever spent on this asset, by anyone. The
  //                   historical record, which a reassignment must never
  //                   shorten.
  //   currentSeconds  the hours spent by whoever holds it now, in the stretch
  //                   they have held it. This is the figure they see. Hand work
  //                   to somebody new and theirs reads nothing, because it is
  //                   a different stretch — nothing was reset, and the last
  //                   person's hours are still in the total above.
  //
  // Send work back to the SAME person and no new stretch begins, so their
  // number keeps climbing across the round. That is the older rule, unchanged.
  // Scoped to the assignment episode when there is one. When there is not —
  // a deployment where asset_assignments could not be created — fall back to
  // the sessions belonging to whoever holds the asset now, which answers the
  // same question from a table that is definitely there.
  //
  // Falling back to the lifetime total, which is what this did, was the bug
  // behind "the new assignee has no Accept and Start button": their figure
  // showed the previous person's hours, so the panel decided work was already
  // under way. Never fall back to somebody else's time.
  let currentSeconds = null;
  let currentStamps = null;
  const scope = assignmentId
    ? { sql: 'assignment_id = $1', value: assignmentId }
    : (assigneeId ? { sql: 'user_id = $1', value: assigneeId } : null);
  if (scope) {
    const { rows: mine } = await askStamped(db, (stamp) =>
      `SELECT ${MEASURE_SQL('')} AS seconds,
              MIN(started_at) AS started_at,
              MAX(${stamp()}) AS ended_at,
              SUM(ended_at IS NULL) AS still_open,
              MIN(CASE WHEN ended_at IS NULL THEN ${AGE()} END) AS open_age
         FROM work_sessions WHERE asset_id = $2 AND ${scope.sql}`,
    [scope.value, assetId],
    { rows: [{ seconds: null, started_at: null, ended_at: null, still_open: 0, open_age: null }] });
    currentSeconds = (Number(mine[0].seconds) || 0)
      + (addLive
        ? liveSeconds(mine[0].open_age, Date.now(), assigneeId ? (liveIdx.get(assigneeId) || []) : [])
        : 0);
    currentStamps = {
      startedAt: mine[0].started_at || null,
      submittedAt: Number(mine[0].still_open) > 0 ? null : (mine[0].ended_at || null),
      open: Number(mine[0].still_open) > 0,
    };
  }

  const totalSeconds = rounds.reduce((sum, r) => sum + r.seconds, 0);
  const latest = rounds.length ? rounds[rounds.length - 1] : null;
  const stamps = currentStamps || (latest
    ? { startedAt: latest.startedAt, submittedAt: latest.submittedAt, open: latest.open }
    : { startedAt: null, submittedAt: null, open: false });
  return {
    totalSeconds,
    currentSeconds: currentSeconds === null ? totalSeconds : currentSeconds,
    rounds,
    ...stamps,
    /* Held, and since when. Asked about the ASSIGNEE rather than the reader, so
       a lead opening the panel sees that the artist has put it down — which is
       the whole reason this state is visible rather than private. */
    held: await heldFor(db, assetId, assigneeId),
  };
}

// Totals for a set of assets in one query — what the Assets List shows.
//
// Two figures per asset, for the same reason summary reports two: `seconds` is
// the lifetime, and `currentSeconds` is what the person holding it now has put
// in. A screen that shows the lifetime to a new assignee is telling them
// somebody else's hours are theirs.
async function totalsFor(db, assetIds) {
  if (!assetIds.length) return new Map();
  const { rows } = await askStamped(db, (stamp) =>
    `SELECT w.asset_id,
            ${MEASURE_SQL('w.')} AS seconds,
            SUM(w.ended_at IS NULL) AS still_open,
            MIN(CASE WHEN w.user_id = a.assignee_id THEN w.started_at END) AS started_at,
            MAX(CASE WHEN w.user_id = a.assignee_id THEN ${stamp('w.')} END) AS ended_at,
            COUNT(DISTINCT CASE WHEN w.user_id = a.assignee_id THEN w.round END) AS rounds,
            ${MEASURE_SQL_WHEN('w.user_id = a.assignee_id', 'w.')} AS current_seconds,
            MIN(CASE WHEN w.ended_at IS NULL THEN ${AGE('w.started_at')} END) AS open_age,
            MIN(CASE WHEN w.ended_at IS NULL THEN w.user_id END) AS open_user_id,
            MIN(CASE WHEN w.ended_at IS NULL AND w.user_id = a.assignee_id
                     THEN ${AGE('w.started_at')} END) AS current_open_age
       FROM work_sessions w
       JOIN assets a ON a.id = w.asset_id
      WHERE w.asset_id IN ($1) GROUP BY w.asset_id`,
  [assetIds], { rows: [] });

  /* Who is held, asked once for the whole list rather than per row.
   *
   * A separate query because "the newest row ended on hold" is not something a
   * GROUP BY can answer without picking a row, and the alternative — a
   * correlated subquery per asset — is the shape that makes an Assets List of
   * four hundred assets slow. It uses the same HELD_ROW predicate the single
   * asset panel uses, so the two cannot come to different conclusions. */
  const { rows: heldRows } = await selectHeld(
    db,
    'w.asset_id IN ($1) AND w.user_id = (SELECT assignee_id FROM assets WHERE id = w.asset_id)',
    [assetIds]
  );
  const heldBy = new Map(heldRows.map((r) => [r.asset_id, describePause(r)]));
  const addLive = measureAddsLive();
  /* One query for the whole list, not one per asset — see liveLeaveIndex. And
     not asked at all when the measure does not need it. */
  const liveIdx = addLive ? await liveLeaveIndex(db) : new Map();
  const now = Date.now();

  return new Map(rows.map((r) => [r.asset_id, {
    /* THE LIVE FIGURE ONLY WHEN THE MEASURE LEAVES IT OUT (Prompt 85). Working
       time sums a cached column that is NULL until a session closes, so a
       running session needs adding; elapsed already measured it from the
       stamps, and adding anything would count it twice. measureAddsLive()
       answers which, so this does not have to know. */
    seconds: (Number(r.seconds) || 0)
      + (addLive ? liveSeconds(r.open_age, now, liveIdx.get(r.open_user_id) || []) : 0),
    currentSeconds: (Number(r.current_seconds) || 0)
      + (addLive ? liveSeconds(r.current_open_age, now, liveIdx.get(r.open_user_id) || []) : 0),
    open: Number(r.still_open) > 0,
    startedAt: r.started_at || null,
    submittedAt: Number(r.still_open) > 0 ? null : (r.ended_at || null),
    rounds: Number(r.rounds) || 0,
    held: heldBy.get(r.asset_id) || null,
  }]));
}

/* THE PER-ROUND BREAKDOWN, for a whole list of assets at once.
 *
 * Time Spent on the Assets List is the sum of every round an asset has been
 * through, and a single number that people cannot take apart is a number they
 * end up not trusting — particularly here, where a reassignment opens a new
 * round and the obvious suspicion is that the old one has been lost. So the
 * parts travel with the total.
 *
 * Grouped by work_sessions.round, which is the studio's own idea of a round:
 * one until the first submission, two for the rework after the first change
 * request, and so on. NOT by assignment episode, which is a different question
 * — "who held it" rather than "which cycle of work" — and which splits in
 * places a person would not expect, such as a hand-over inside one round.
 * Whoever worked each round travels with it, which is the part an episode was
 * carrying and is worth keeping.
 *
 * The same shape and the same arithmetic as summary()'s `rounds`, including the
 * live seconds of a round still running, so the panel's breakdown and the
 * list's cannot disagree about a number they both show.
 */
async function roundsFor(db, assetIds) {
  if (!assetIds.length) return new Map();
  const { rows } = await db.query(
    /* THE SAME MEASURE AS EVERY OTHER SURFACE (Prompt 85), through the one
       function that decides it. This query is what Profit & Loss costs each
       round from, so its measure is the studio's definition of time spent and
       not a choice made here.
       
       I had this as elapsed for one commit, to match a total that was itself
       wrong, and tests/time-spent-total.test.js said why in a comment that
       predates all of this: "Summing rounds must not put back what the
       recording schedule took out ... a check that nothing along the way
       re-derives the number from the stamps." Under the default setting it
       does not. Under 'elapsed' every surface re-derives together, which is
       the studio's decision to make and its consequence to read. */
    `SELECT w.asset_id, w.round,
            ${MEASURE_SQL('w.')} AS seconds,
            SUM(w.ended_at IS NULL) AS still_open,
            MIN(CASE WHEN w.ended_at IS NULL THEN ${AGE('w.started_at')} END) AS open_age,
            MIN(CASE WHEN w.ended_at IS NULL THEN w.user_id END) AS open_user_id,
            GROUP_CONCAT(DISTINCT u.\`name\` ORDER BY u.\`name\` SEPARATOR ', ') AS who
       FROM work_sessions w
       LEFT JOIN users u ON u.id = w.user_id
      WHERE w.asset_id IN ($1)
      GROUP BY w.asset_id, w.round
      ORDER BY w.asset_id, w.round`,
    [assetIds]
  ).catch((err) => {
    /* A deployment that cannot record time has no rounds to break down, and
       the list must still draw. Same tolerance as every other enrichment. */
    if (!unavailable(err)) throw err;
    return { rows: [] };
  });

  const addLive = measureAddsLive();
  const liveIdx = addLive ? await liveLeaveIndex(db) : new Map();
  const now = Date.now();
  const byAsset = new Map();
  for (const r of rows) {
    if (!byAsset.has(r.asset_id)) byAsset.set(r.asset_id, []);
    byAsset.get(r.asset_id).push({
      round: Number(r.round) || 0,
      /* THE LIVE FIGURE ONLY WHEN THE MEASURE LEAVES IT OUT — the same pairing
         as totalsFor above. Adding it on top of the elapsed expression was a
         double count that shipped for exactly one commit. */
      seconds: (Number(r.seconds) || 0)
        + (addLive ? liveSeconds(r.open_age, now, liveIdx.get(r.open_user_id) || []) : 0),
      open: Number(r.still_open) > 0,
      who: r.who || null,
    });
  }
  return byAsset;
}

/* Run the sweep, tell the people it affected, and keep doing it.
 *
 * THE INTERVAL IS ABOUT THE SCREEN, NOT THE NUMBER. Every minute, because the
 * studio asked for the pause to land at seven o'clock and a person watching
 * their own task should not see "in progress" for long after it stopped
 * counting. It is emphatically not how the cutoff is measured — pauseOverdue
 * closes at the boundary instant whatever time it is called, so this could run
 * hourly and every recorded figure would be identical. That is what makes a
 * restart, a missed tick or a sleeping server harmless.
 *
 * SAFE ON MORE THAN ONE WORKER, by the same argument the chat sweep uses:
 * close() updates `WHERE id = ? AND ended_at IS NULL`, so of two processes
 * racing the same session one updates a row and the other updates nothing and
 * reports wasOpen false. Nobody is told twice.
 *
 * The first pass runs immediately rather than in a minute's time: a process
 * that was restarted comes back holding sessions the studio closed around
 * while it was down, and no timer ever fired for those.
 */
function scheduleAutoPause(db, log = console.log) {
  const minutes = Number(process.env.WORK_HOURS_SWEEP_MINUTES ?? 1);
  const notifications = require('./notifications');

  const tell = async (rows, kind) => {
    for (const row of rows) {
      /* No actor: the clock did this, not a person. raise() drops a recipient
         who is also the actor, so passing null is also what makes sure this
         reaches somebody who paused their own work by starting it late. */
      await notifications.raise(db, {
        recipientId: row.userId,
        actorId: null,
        kind,
        assetId: row.assetId,
      }).catch(() => {});
    }
  };

  const run = async () => {
    /* LEAVE FIRST, and the order matters for the same reason pausing comes
       before resuming below: a session put down because its owner is on leave
       must not be a candidate for anything else this tick, and a second-half
       window that opened at two o'clock is the one stop that nobody has called
       a route to ask for. This is the "evaluate it server-side" half of the
       brief; the timer endpoints and /auth/me are the lazy half. */
    const onLeave = await require('./day-status').sweepLeave(db, { log })
      .catch((err) => { log(`[leave] sweep failed: ${err.sqlMessage || err.message}`); return []; });
    await tell(onLeave, notifications.KINDS.work_paused);

    /* AND THE TIMESHEET HALF OF THE SAME QUESTION (Prompt 67 Part C, widened by
       Prompt 78): the system lines for every COVERED day as it arrives rather
       than in advance — an approved vacation's, and an admin-marked Leave or On
       Site range's.
       
       sweepAll AND NOT THE TWO HALVES, so this tick has one thing to call and
       cannot come to call one and not the other — which is exactly the kind of
       omission that leaves a feature working for the source somebody tested and
       silently dead for the other. Each half answers its own switch and neither
       can stop the other.
       
       HERE, BESIDE THE SWEEP THAT STOPS THE TIMERS, because the two are about
       the same people on the same days — one for the clock, one for the sheet.
       Database-driven and idempotent, so it is restart-safe by construction and
       two workers running this tick do the same work rather than twice the
       work. Nothing is held in memory between ticks. */
    await require('./vacation-timesheet').sweepAll(db, { log })
      .catch((err) => { log(`[day-fill] timesheet sweep failed: ${err.sqlMessage || err.message}`); return []; });

    const paused = await pauseOverdue(db);
    /* TWO SENTENCES, SPLIT BY WHY (Prompt 92). pauseOverdue() now closes timers
       for two different reasons in one pass, and telling somebody their day's
       hours are complete with the words "it starts again on its own when the
       studio next opens" would be telling them to wait for something that is
       not coming. The flag the sweep sets is what separates them. */
    await tell(paused.filter((r) => !r.dayComplete), notifications.KINDS.work_paused);
    await tell(paused.filter((r) => r.dayComplete),
      notifications.KINDS.work_paused_day_complete);
    if (paused.length) {
      const done = paused.filter((r) => r.dayComplete).length;
      log(`[hours] paused ${paused.length - done} timer(s) outside working hours`
        + (done ? `, and ${done} whose day's hours were complete.` : '.'));
    }

    /* And the other direction. Pausing first is not an accident of order: a
       session the studio has already closed around is not a candidate for
       resuming, and doing it the other way round could pick one up a
       millisecond before putting it down again. */
    const resumed = await resumeOverdue(db);
    await tell(resumed, notifications.KINDS.work_resumed);
    /* AND THE ONES THAT DID NOT COME BACK (Prompt 95). Told for the reason the
       resume is told: a clock that is NOT running when its owner expects it to
       be is time nobody is recording, and the only lapse they can do anything
       about — yesterday's timesheet — is invisible otherwise.
       `resumed.lapsed` rather than a second return value, so this stays one
       sweep with one result; see the note at the end of resumeOverdue. */
    const lapsedRows = Array.isArray(resumed.lapsed) ? resumed.lapsed : [];
    await tell(lapsedRows, notifications.KINDS.work_resume_lapsed);
    if (lapsedRows.length) {
      log(`[hours] ${lapsedRows.length} timer(s) were owed a resume and did not get one: `
        + `${[...new Set(lapsedRows.map((r) => r.why))].join(', ')}.`);
    }
    if (resumed.length) {
      log(`[hours] resumed ${resumed.length} timer(s) at the start of the working day.`);
    }
  };

  const tick = () => run().catch((err) => log(`[hours] sweep failed: ${err.sqlMessage || err.message}`));
  tick();
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  const timer = setInterval(tick, minutes * 60 * 1000);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = {
  REASONS, PAUSE_REASONS, WORK_CONTINUES, start, close, closeIfWorkStopped, hold, heldFor,
  dayComplete,
  liveLeaveIndex,
  heldAnyFor,
  summary, totalsFor, roundsFor, pauseOverdue, resumeOverdue, scheduleAutoPause, nextOpening,
  /* Prompt 95: which kind of pause a reason is, and when a day-taking pause
     comes back. pauseClass is mirrored on the page; nextWorkingOpening is the
     one answer to "the next working morning" that the refusal message, the
     day-end notice and the paused panel all read. */
  pauseClass, nextWorkingOpening,
  /* Prompt 93: which days a session belonged to, and how much of it each. The
     one answer, for the Timesheet and My History alike. */
  msByDay,
  /* Prompt 90: how much of a round the evening rule credited, which the
     asset panel explains. Exported so a test can ask it directly rather
     than inferring it from a rendered sentence. */
  eveningByRound,
  openSession, openForUser, currentRound, available, cutover, dayTotalFor, recordedFor,
  /* Prompt 98: the person's whole day across every asset, a minute counted
     once. The Timesheet shows it beside the per-asset figure. */
  dayUnionFor,
  /* Prompt 81: which assets a person's clock touched on one day. The Time
     Sheet's asset list is built from it, so it is deliberately defined beside
     dayTotalFor() and confirmed by it. */
  assetsWorkedOn,
  // Exported so every reader of a submit stamp uses the same expression. There
  // are three, and the third was found by a test rather than by reading.
  submitStamp, askStamped,
  /* And the expression that turns a stored age into WORKING seconds, for the
     same reason: src/day-state.js shows a live elapsed figure in the top bar,
     and a second conversion there would be a number beside the timesheet's that
     disagreed with it over every lunch hour. */
  liveSeconds, instantFromAge,
  /* And the two expressions a grouped reader needs, so there is one definition
     of recorded time rather than one per report. See the note above
     recordedFor. */
  RECORDED_SECONDS_SQL, ELAPSED_SECONDS_SQL, RECORDED_OPEN_AGE_SQL,
  MEASURE_SQL, measureAddsLive, MEASURE_SQL_WHEN, MEASURE_SQL_FOR, measureAddsLiveFor,
};
