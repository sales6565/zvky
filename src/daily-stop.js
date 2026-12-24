/* THE PERSONAL DAILY STOP (Prompt 92).
 *
 * Each person owes the studio exactly the day's required hours of counted
 * working time (Prompt 64). This module answers one question — "when is THIS
 * person's day complete?" — and expresses the answer the way every other rule
 * about somebody's day is expressed here: as WINDOWS SUBTRACTED from the one
 * function that decides what working hours are.
 *
 * WHY SUBTRACTION RATHER THAN A CLIP. The brief asks that counted time be
 * clipped at the personal end "so numbers are right even if a sweep runs late",
 * and a clip is the obvious reading. It was not taken, because leave, holidays
 * and the evening rule are all already windows handed to countedMsByDay(), and
 * a clip would be a SECOND mechanism deciding what a day is worth. The one that
 * exists has a property a clip does not: day-status.recount() rewrites a
 * session's cached seconds through windowsForSpan(), so a recount is
 * stop-aware for free. A clip at the call sites would have left recount()
 * quietly overwriting a stop-aware number with a blind one, on a path nobody
 * would think to test — which is the exact bug the presence comment beside it
 * describes having avoided the same way.
 *
 * So the stop is "the stretch from this person's personal end to the close of
 * their day, removed", and everything that already subtracts leave gets it.
 *
 * THE ANCHOR IS STORED, NOT DERIVED, and the reason is in the migration beside
 * the table: work_sessions rows are deleted by CASCADE with their asset, so a
 * derived anchor moves LATER when the asset somebody started their morning on
 * is deleted — handing them extra hours because a project was tidied up. The
 * first start writes a row, nothing moves it, and first-writer-wins through the
 * primary key is also what makes two tabs starting at once safe without a lock.
 * Days older than the table have no row; for those the earliest surviving
 * session is the only answer available, and it is reached only when there is
 * nothing to read.
 *
 * NOTHING HERE STOPS A TIMER. The sweep does that (src/work-log.js), and it
 * asks this module where the boundary is. Keeping the arithmetic separate from
 * the act is what lets the Settings preview show an owner what the rule would
 * do before it does anything.
 */

const workingTime = require('./working-time');
const workSchedule = require('./work-schedule');
const dailyStopSettings = require('./daily-stop-settings');
const hoursRule = require('./timesheet-hours-rule');

const MS_PER_CENTIHOUR = 36000;          // a hundredth of an hour
const MAX_SPAN_DAYS = 400;               // the cap windowsForSpan() uses

/* True when a missing table or column is the reason, rather than the query
   being wrong — the same reading day-status and presence use, so an unmigrated
   deployment keeps a clock instead of serving a database error. */
function unavailable(err) {
  const code = err && (err.code || err.errno);
  return code === 'ER_NO_SUCH_TABLE' || code === 1146
    || code === 'ER_BAD_FIELD_ERROR' || code === 1054;
}

/* ---------------------------------------------------------------------------
 * THE ANCHOR
 */

/* Record this instant as the person's first start of the day, if nothing has
 * been recorded yet. Returns the anchor in force afterwards, which is the
 * EARLIER of what was there and what arrived — so a caller can use the return
 * value without re-reading.
 *
 * INSERT IGNORE rather than a read-then-write: two tabs, two devices or a tab
 * and the resume sweep can arrive in the same millisecond, and the primary key
 * is the whole of the arbitration. */
async function noteStart(db, userId, at = Date.now()) {
  const ms = Number(at);
  if (!userId || !Number.isFinite(ms)) return null;
  const day = workingTime.istPartsOf(ms).day;
  /* CLAMPED TO THE OPENING. Somebody who starts before the studio opens has not
     earned an earlier end of day; their day begins when recording does. */
  const spans = workingTime.spansOn(day, workSchedule.trackingWindow());
  if (!spans.length) return null;             // a shut day has no anchor
  const opensAt = workingTime.instantAt(day, spans[0][0]);
  const anchor = Math.max(opensAt, ms);
  try {
    await db.query(
      'INSERT IGNORE INTO user_day_anchors (`day`, user_id, anchor_at) VALUES ($1, $2, $3)',
      [day, userId, new Date(anchor)]
    );
  } catch (err) {
    if (!unavailable(err)) throw err;
    return anchor;
  }
  const stored = await anchorFor(db, userId, day);
  return stored === null ? anchor : stored;
}

/* The person's first start on that IST day, or null if they never started. */
async function anchorFor(db, userId, day) {
  if (!userId || !Number.isInteger(day)) return null;
  try {
    const { rows } = await db.query(
      'SELECT anchor_at AS at FROM user_day_anchors WHERE `day` = $1 AND user_id = $2',
      [day, userId]
    );
    if (rows.length && rows[0].at) return new Date(rows[0].at).getTime();
  } catch (err) {
    if (!unavailable(err)) throw err;
  }
  return derivedAnchor(db, userId, day);
}

/* THE FALLBACK, for days that closed before the anchor table existed. Reached
   only when there is no row, which is also why it is allowed to be the weaker
   answer: there is no better one for a day already recorded. */
async function derivedAnchor(db, userId, day) {
  const from = workingTime.instantAt(day, 0);
  const to = from + 24 * 60 * 60 * 1000;
  try {
    const { rows } = await db.query(
      `SELECT MIN(started_at) AS at FROM work_sessions
        WHERE user_id = $1 AND started_at >= $2 AND started_at < $3`,
      [userId, new Date(from), new Date(to)]
    );
    if (!rows.length || !rows[0].at) return null;
    const spans = workingTime.spansOn(day, workSchedule.trackingWindow());
    if (!spans.length) return null;
    return Math.max(workingTime.instantAt(day, spans[0][0]), new Date(rows[0].at).getTime());
  } catch (err) {
    if (!unavailable(err)) throw err;
    return null;
  }
}

/* ---------------------------------------------------------------------------
 * THE REQUIREMENT, AND THE END
 */

/* How much counted time the day asks of this person, in milliseconds.
 *
 * Straight through Prompt 64's own function, which is what makes a half-day
 * leave a four-hour day and a full day of leave or vacation no day at all —
 * rather than this module forming a second opinion about what a day is worth. */
function requiredMsFor(mark, { requiredHours = null, timesheetRequired = true } = {}) {
  const hours = requiredHours === null
    ? Number(require('./timesheet-settings').current().maxDayHours)
    : Number(requiredHours);
  const centi = hoursRule.requiredCentiFor({ requiredHours: hours, mark, timesheetRequired });
  return centi > 0 ? centi * MS_PER_CENTIHOUR : 0;
}

/* When this person's day is complete, as personalDayEnd()'s own answer plus the
 * two facts a caller needs beside it: whether the rule applies at all, and what
 * the day asked for. Null `at` means there is nothing to stop — no anchor, a
 * shut day, or a day that owes nothing.
 *
 * `marks` is day-status's own map, passed in rather than fetched, because the
 * caller that matters already has it and a second query per day on the hot path
 * is the difference between one request and four hundred. */
async function endFor(db, userId, day, {
  schedule = workSchedule.trackingWindow(),
  mark = null,
  requiredHours = null,
  timesheetRequired = true,
} = {}) {
  const off = { at: null, applies: false, anchorAt: null, requiredMs: 0 };
  if (!userId || !Number.isInteger(day)) return off;
  const requiredMs = requiredMsFor(mark, { requiredHours, timesheetRequired });
  if (requiredMs <= 0) return off;
  const anchorAt = await anchorFor(db, userId, day);
  if (anchorAt === null) return off;
  const end = workingTime.personalDayEnd(schedule, anchorAt, requiredMs);
  if (!end) return off;
  return { at: end.at, applies: true, anchorAt: end.anchorAt, requiredMs, capped: end.capped,
    countedMs: end.countedMs };
}

/* ---------------------------------------------------------------------------
 * WHAT IS SUBTRACTED
 */

/* The stretches of this span that fall after the person's day was complete, for
 * day-status.windowsForSpan() to hand to countedMsByDay() beside leave and the
 * evening rule.
 *
 * Empty while the switch is off or before the shared effective date, so this
 * function answers exactly what the application answered before Prompt 92.
 */
async function stoppedWindows(db, userId, startMs, endMs, {
  schedule = workSchedule.trackingWindow(),
  marks = null,
  settings = null,
} = {}) {
  if (!userId) return [];
  const from = Number(startMs);
  const to = Number(endMs);
  if (!(to > from)) return [];
  /* THE SWITCH AND THE SHARED DATE, asked about the span's own start rather
     than about now: a day that closed before the studio armed the rule keeps
     the hours it was credited with, and nothing stored is recomputed. */
  const stop = settings || dailyStopSettings.current();
  if (!stop.enabled) return [];
  if (!dailyStopSettings.effectiveAt(from) && !dailyStopSettings.effectiveAt(to)) return [];

  const firstDay = workingTime.istPartsOf(from).day;
  const lastDay = workingTime.istPartsOf(to).day;
  if (lastDay - firstDay > MAX_SPAN_DAYS) return [];

  const out = [];
  for (let day = firstDay; day <= lastDay; day += 1) {
    const dayOpen = workingTime.instantAt(day, 0);
    /* A WHOLE DAY AT A TIME. The rule applies to days from the effective date,
       which is the brief's own wording — not to the hours after a moment
       inside one. Asking about the day's own midnight is what makes that a
       statement rather than a special case. */
    if (!dailyStopSettings.effectiveAt(dayOpen)) continue;
    const spans = workingTime.spansOn(day, schedule);
    if (!spans.length) continue;                      // shut
    const closesAt = workingTime.instantAt(day, spans[spans.length - 1][1]);

    const mark = marks ? (marks.get(`${userId}|${workingTime.istDateOf(day)}`) || null) : null;
    const end = await endFor(db, userId, day, { schedule, mark,
      timesheetRequired: mark ? markRequires(mark) : true });
    if (!end.applies) continue;

    const a = Math.max(end.at, from);
    const b = Math.min(closesAt, to);
    if (b > a) out.push({ from: a, to: b });
  }
  /* THE EXEMPTION, ASKED LAST AND ONLY WHEN IT COULD MATTER.
   *
   * timer.beyond_daily_hours means this person is not stopped at all, so the
   * cheap reading is to ask first and skip the arithmetic. It is asked LAST on
   * purpose: resolving a permission set costs two or three queries, and asking
   * before the windows are built would pay that for every person on every
   * gather — including the overwhelming majority who have no stop to be exempt
   * from, because they are not working, the day is shut, or they owe nothing.
   * Asked here, the cost falls only on people actually being stopped.
   *
   * REQUIRED LAZILY: src/permissions.js reaches back into the settings mirrors
   * and a static require here is a cycle. */
  if (!out.length) return out;
  return (await isExempt(db, userId)) ? [] : out;
}

/* Does this person keep recording past their required hours?
 *
 * Through role-permissions' own effectiveFor(), not a SQL join that re-derives
 * the grant rules: a second opinion about who holds a key is how a page and a
 * server end up disagreeing, and the groups of Prompt 73 are exactly the part a
 * hand-written join gets wrong. */
async function isExempt(db, userId) {
  try {
    const { rows } = await db.query('SELECT role FROM users WHERE id = $1', [userId]);
    if (!rows.length) return false;
    const keys = await require('./role-permissions').effectiveFor(db, rows[0].role, userId);
    return keys.has('timer.beyond_daily_hours');
  } catch (err) {
    /* AN UNMIGRATED DEPLOYMENT IS NOT EXEMPT. The safe direction for a rule that
       takes time away would be to exempt everybody, and it is the wrong one:
       the switch is what decides whether the rule runs, and a missing
       permissions table must not quietly turn an armed rule off for the studio.
       It cannot be armed without the migration having run anyway. */
    if (!unavailable(err)) throw err;
    return false;
  }
}

/* Whether a mark leaves a timesheet owed at all, asked of the row's own fields
   so this module does not require day-status and make a cycle of it. The two
   kinds that owe nothing are a full day of leave and an approved vacation; a
   half day owes half, which requiredCentiFor() works out for itself. */
function markRequires(mark) {
  if (!mark) return true;
  if (mark.kind === 'leave' && mark.portion === 'full_day') return false;
  if (mark.kind === 'vacation') return false;
  return true;
}

/* The same answer for many people at once, for the paths that draw four hundred
   assets and must not ask per row. Shaped like presence.unattendedIndex()'s so
   the two can simply be concatenated. */
async function stoppedIndex(db, userIds, startMs, endMs, opts = {}) {
  const index = new Map();
  const ids = [...new Set((userIds || []).filter(Boolean))];
  if (!ids.length) return index;
  const settings = opts.settings || dailyStopSettings.current();
  if (!settings.enabled) return index;
  for (const id of ids) {
    const windows = await stoppedWindows(db, id, startMs, endMs, { ...opts, settings });
    if (windows.length) index.set(id, windows);
  }
  return index;
}

/* ---------------------------------------------------------------------------
 * WHAT A REFUSED START IS TOLD
 *
 * MIRRORED ON THE PAGE, character for character, so the message beside a
 * disabled button and the message in a 409 are one sentence and not two that
 * drifted. The hours come from the day's own requirement rather than the word
 * "eight", because a half-day leave makes it four and a studio may not ask for
 * eight at all.
 */
/* ===== MIRROR START: daily-stop-message ===== */
function completedMessage({ requiredHours = 8, opensAt = null } = {}) {
  const hours = Number(requiredHours);
  const shown = Number.isFinite(hours) && hours > 0
    ? (Math.round(hours * 100) / 100).toString().replace(/\.0+$/, '')
    : '8';
  const when = opensAt ? clockOf(opensAt) : null;
  return `You have completed your ${shown} hours for today.`
    + (when ? ` Timers can start again at ${when} on the next working day.` : '');
}

/* The studio's own clock, in the twelve-hour form every screen here uses. */
function clockOf(iso) {
  const at = new Date(iso).getTime();
  if (!Number.isFinite(at)) return null;
  const ist = new Date(at + 5.5 * 3600000);
  const h24 = ist.getUTCHours();
  const h = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h}:${String(ist.getUTCMinutes()).padStart(2, '0')} ${h24 < 12 ? 'AM' : 'PM'}`;
}
/* ===== MIRROR END: daily-stop-message ===== */

/* ---------------------------------------------------------------------------
 * WHY A DAY IS WORTH MORE THAN THE STUDIO ASKED FOR (Prompt 98)
 *
 * MIRRORED ON THE PAGE, character for character, because the Timesheet prints
 * this and the diagnostic classifies by it, and two answers to "why is this
 * nine hours" is how a studio stops believing either.
 *
 * The owner reported a Timesheet figure above the required eight hours. It was
 * not a miscount: the studio's recordable day — half past nine to eight, less
 * the breaks — is NINE hours against a requirement of eight, and the daily stop
 * that would cut it back ships OFF. So the honest reply names the
 * configuration, rather than a number apologising for itself.
 *
 * `unexplained` is the one that means a bug, and it is deliberately given its
 * own wording: the rule applied, the person is not exempt, and the day is still
 * over. Nothing should ever print it.
 */
/* ===== MIRROR START: over-required-reason ===== */
function overRequiredReason({ overBy = 0, inForce = false, exempt = false } = {}) {
  if (!(Number(overBy) > 0)) return null;
  if (!inForce) return 'not_in_force';
  if (exempt) return 'exempt';
  return 'unexplained';
}

function overRequiredMessage(reason, { requiredLabel = '8h' } = {}) {
  if (reason === 'not_in_force') {
    return `Above the required ${requiredLabel}: the daily stop was not active on this day.`;
  }
  if (reason === 'exempt') {
    return `Above the required ${requiredLabel}: your role is exempt from the daily stop.`;
  }
  if (reason === 'unexplained') {
    return `Above the required ${requiredLabel}, and the daily stop was active — `
      + 'please report this day.';
  }
  return '';
}
/* ===== MIRROR END: over-required-reason ===== */

module.exports = {
  completedMessage, clockOf,
  /* Prompt 98: why a day exceeded its requirement, in one word and one
     sentence. Mirrored on the page. */
  overRequiredReason, overRequiredMessage,
  noteStart, anchorFor, endFor, requiredMsFor, stoppedWindows, stoppedIndex, markRequires,
  isExempt,
};
