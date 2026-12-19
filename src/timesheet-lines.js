/* WHAT KIND OF LINE IS THIS, AND WHICH HOURS DOES IT CARRY (Prompt 91 Part A).
 *
 * The brief asks for one function that both the Timesheet screen and the
 * downloaded report read, "so they cannot drift". This is that function — and
 * it is deliberately a CLASSIFIER rather than a fetcher, which is worth
 * explaining because the literal reading would have been worse.
 *
 * WHY NOT timesheetLinesForDay(userId, date) AS THE FETCH. The two readers want
 * genuinely different rows of genuinely different shapes:
 *
 *   the screen   one person, one week, with the editing metadata (the flag, the
 *                clock minutes) and a tolerance ladder for a schema that
 *                predates four of the columns — see ENTRY_EXTRAS.
 *   the report   many people, a month at a time, submitted days only, with the
 *                asset's type and man hours, the person's department and the
 *                day's submitted stamp, ordered across everybody.
 *
 * A per-user-per-day fetch for the report means one query per person per day:
 * forty people over a month is twelve hundred round trips in place of one, on
 * shared hosting, for an endpoint whose own comments say the point of it is
 * that it is cheap. The drift the brief is guarding against is not two queries
 * — it is two OPINIONS about what a line means. So the opinion lives here, in
 * one place, and each reader goes on fetching what it needs.
 *
 * Everything below is pure: no database, no settings, no clock. That is what
 * lets the screen, the report's first sheet, its Submissions sheet and the
 * audit script all ask the same question and get the same answer.
 */

/* THE NORMALISED TYPES. One word per kind of line, which is what a reader of
   either surface is really being shown. */
const LINE_TYPES = {
  project: 'project',          // work on an asset
  meeting: 'meeting',          // Project Meeting, or a lead's TL Action
  nonProject: 'non_project',   // idle, training, On Site, whatever a studio adds
  leave: 'leave',              // leave and approved vacation alike
};

/* The category key that means leave, from the one module that owns the mapping
   from a day-status mark to a timesheet category — so this file cannot drift
   from the admin form that writes it. */
const LEAVE_CATEGORY = require('./day-status').TIMESHEET_CATEGORY.leave;

/* WHICH TYPE A STORED LINE IS.
 *
 * Reads only the four fields that decide it, by the names BOTH readers' queries
 * use: `nonProject` (the category, null for project-side work), `tlAction` and
 * `projectMeeting` (the two halves of one question — was this somebody's time
 * in a meeting rather than work on an asset). A row is exactly one type, which
 * is what lets the four hour buckets add up to a day's total.
 */
function typeOf(line) {
  const category = line.nonProject === undefined ? line.category : line.nonProject;
  if (category) {
    return category === LEAVE_CATEGORY ? LINE_TYPES.leave : LINE_TYPES.nonProject;
  }
  if (line.tlAction || Number(line.projectMeeting)) return LINE_TYPES.meeting;
  return LINE_TYPES.project;
}

/* WAS THIS LINE FILED BY THE SYSTEM rather than typed by the person.
 *
 * Prompts 67 and 78 materialise leave, vacation and On Site days. Those lines
 * are read-only to their owner, they do not count toward the exact-hours rule,
 * and — the reason this predicate is here rather than inline — a day that holds
 * ONLY system lines has not been filled in by anybody, which is what decides
 * whether the report may add a synthesised line beside them.
 */
function isSystem(line) {
  return Boolean(line.systemSource || line.leaveRequestId);
}

/* ---- days a studio recorded before anything materialised them -------------
 *
 * A leave or vacation day marked before Prompt 67C has a user_day_status row
 * and no timesheet line at all. The screen shows it as a mark beside the day,
 * so a reader of the screen knows; the downloaded report reads
 * timesheet_entries and so has always shown that day as blank, which reads as
 * "this person filed nothing" rather than "this person was on leave".
 *
 * synthesiseFor() fills that gap FOR READING ONLY. It writes nothing, it is
 * never offered to the person as a line they can edit, and it yields nothing at
 * all when the day already carries a line of its own — a materialised system
 * line or one the person typed — so no day can be counted twice.
 */

/* The hours a mark is worth, from the studio's own full-day figure. Half a day
   for a half-day mark, which is the same split the materialiser makes. */
function hoursForMark(mark, fullDayHours) {
  const full = Number(fullDayHours);
  if (!Number.isFinite(full) || full <= 0) return null;
  const portion = mark && mark.portion;
  if (portion === 'first_half' || portion === 'second_half') return Math.round(full * 50) / 100;
  return Math.round(full * 100) / 100;
}

/* WHAT TO SAY ABOUT THE MARK BESIDE THE CATEGORY'S OWN NAME — a suffix, not a
   whole description. The report already writes the category ("Leave") and
   appends a sub-option to it, so returning "Leave" here produced "Leave —
   Leave" in the first draft. Null means the category's name says it all. */
function labelForMark(mark) {
  if (!mark) return null;
  const vacation = mark.source && mark.source !== 'manual';
  const half = mark.portion === 'first_half' ? '1st half'
    : (mark.portion === 'second_half' ? '2nd half' : null);
  if (vacation && half) return `Vacation (approved) — ${half}`;
  if (vacation) return 'Vacation (approved)';
  return half;
}

/* Returns a line to READ, or null when the day needs none.
 *
 *   mark     the user_day_status row for that person and day (day-status's
 *            shaped form), or null
 *   lines    whatever the day already holds, stored
 *   options  { fullDayHours } — the studio's full-day figure
 */
function synthesiseFor(mark, lines = [], { fullDayHours = 8 } = {}) {
  if (!mark || mark.kind !== 'leave') return null;
  /* ALREADY ACCOUNTED FOR. One line of any sort on the day means the day is
     described: either the materialiser got to it, or the person filed their
     own hours, and in both cases a second leave line would double the day. */
  if (lines.length) return null;

  const hours = hoursForMark(mark, fullDayHours);
  if (hours === null) return null;
  return {
    synthesised: true,
    type: LINE_TYPES.leave,
    nonProject: LEAVE_CATEGORY,
    hours,
    label: labelForMark(mark),
    note: mark.note || null,
    date: mark.date,
    userId: mark.userId,
  };
}

module.exports = {
  LINE_TYPES, LEAVE_CATEGORY,
  typeOf, isSystem,
  synthesiseFor, hoursForMark, labelForMark,
};
