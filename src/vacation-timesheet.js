/* A COVERED DAY FILLS THE TIMESHEET IN. THE ONLY CODE THAT WRITES A SYSTEM LINE.
 *
 * ===========================================================================
 * THREE SOURCES, ONE MECHANISM, AND THE FILE IS STILL CALLED
 * vacation-timesheet.js.
 *
 * Prompt 67 built this for one source: an approved vacation. Prompt 78 added two
 * more — an admin-marked Leave range and an admin-marked On Site range, both
 * from People to follow up — and asked in so many words for ONE materialiser
 * rather than a second one beside this. So the three arrive here as the same
 * shape, a COVERED DAY, and everything below this line treats them alike except
 * where the brief says they differ (the table in RULES).
 *
 * THE NAME IS NARROWER THAN THE CONTENTS, deliberately. Renaming the file would
 * touch src/work-log.js, src/vacation.js, src/routes/leave.js, the admin
 * dashboard route and four test suites to say nothing new; the brief says
 * "extend the Prompt 67 one", and a module that is required under one name and
 * read under another is worse than a name that has outgrown itself. If it is
 * ever renamed, src/day-timesheet-fill.js is the name it wants.
 *
 * ===========================================================================
 * WHAT THE OWNER ASKED FOR, and the whole of it: "if a user's Vacation is
 * approved, automatically fill their timesheet as a leave", and then the same
 * for the days an admin marks by hand. Somebody who is away for a fortnight
 * should not come back to fourteen empty days, a previous-day gate that will
 * not let them start work, and a fortnight of submissions to make for time they
 * were not here for.
 *
 * ===========================================================================
 * WHAT IS CREATED, AND WHEN.
 *
 * For each WORKING day the vacation covers — src/vacation.js daysOf() already
 * decides which those are, skipping weekly offs and holidays — ONE Leave line
 * on that person's timesheet, for the studio's full-day hours, noted "Vacation
 * (approved)", with no client and no project. The day is then marked submitted
 * by the system.
 *
 * NEVER BEFORE THE DAY ARRIVES. On approval, the days that are already today
 * or past are filled in; every later day waits for its own morning. That is not
 * tidiness — a fortnight of rows written in advance is a fortnight of rows to
 * find and remove if the vacation is cancelled on the third day, and anything
 * missed is a submitted day of leave for time somebody actually worked. The
 * sweep below brings each day in as it comes, which makes the stale row
 * impossible rather than merely unlikely.
 *
 * ===========================================================================
 * WHAT IS NEVER TOUCHED.
 *
 *   A DAY WITH A LINE ON IT ALREADY. If the person has filed anything for that
 *   day, this writes nothing: their record of their own day wins over an
 *   inference from a date range. Listed in the audit entry as skipped, with
 *   why, so it is visible rather than silent.
 *
 *   A DAY THEY SUBMITTED THEMSELVES. Same reason, and submitting is the
 *   stronger statement of the two.
 *
 *   A DAY THAT IS NOT A WORKING DAY. daysOf() has already dropped it.
 *
 *   THE PAST, ON CANCELLATION. A vacation cancelled or ended early clears only
 *   TODAY AND THE DAYS AFTER IT. The days already lived through stay exactly as
 *   recorded — rewriting them would be editing history, and the person was in
 *   fact away for them. The brief says this in those words and it is the rule
 *   with the most ways to get it subtly wrong, so it is one function, here.
 *
 *   ANY LINE A PERSON TYPED. Every statement in this module is keyed on
 *   `leave_request_id`, which only this module ever sets. A line without one is
 *   not ours and is not read, moved or deleted by anything here.
 *
 * ===========================================================================
 * IT IS NOT WORKED TIME. A Leave line is already excluded from everything that
 * counts work: the timesheet export writes its row with BOTH hour cells empty
 * (HOURS_BLANK in src/timesheet-export.js — Prompt 77 put the row in the file,
 * named, where Prompt 62 left it out altogether, and left its hours out of
 * both columns for the same reason Prompt 62 left the row out),
 * nothing about an asset reads the timesheet at all
 * (Time Spent, efficiency, bid-vs-spent, the Artist Report and the P&L all read
 * work_sessions), and a full-day leave day requires no hours, so the
 * exact-hours rule and the previous-day gate have nothing to ask of it. These
 * lines inherit all of that by being ordinary Leave lines; what makes them
 * different is only who wrote them.
 */

const dayStatus = require('./day-status');
const vacation = require('./vacation');
const timesheetGate = require('./timesheet-gate');
const leaveSettings = require('./leave-settings');
const timesheetSettings = require('./timesheet-settings');
const hoursRule = require('./timesheet-hours-rule');
const onsiteDay = require('./onsite-day');

/* WHICH SOURCE COVERED A DAY. Stored on the line in
   timesheet_entries.system_source, so a reader can tell a system Leave line
   (which must never help somebody reach the exact-hours requirement) from a
   system On Site line (which must, because they were at work). */
const SOURCES = { vacation: 'vacation', leave: 'leave', onsight: 'onsight' };

/* THE WHOLE OF WHAT DIFFERS BETWEEN THE THREE, as one table.
 *
 * Everything else in this module is shared. Putting the differences in a value
 * rather than in branches is what makes "one mechanism" checkable: a reader can
 * see that the only things a source decides are its note, its label, its
 * category and what it does with a half day.
 *
 *   note        the words on the line.
 *   submittedBy what the Timesheet and History show in place of a person's name
 *               against a day the system submitted.
 *   category    the studio's OWN timesheet category, never one of this
 *               feature's: a vacation IS leave, and a second word for it would
 *               split every figure that groups by category. Taken from
 *               src/day-status.js's TIMESHEET_CATEGORY so the admin form (which
 *               validates the On Site Client against that category's
 *               sub-options), this writer and the download all use one word.
 *   halfDays    'skip' or 'fill', and this is the one place the three genuinely
 *               disagree — see the note on HALF DAYS below.
 */
const RULES = {
  [SOURCES.vacation]: {
    note: 'Vacation (approved)',
    submittedBy: 'Auto (Vacation)',
    category: dayStatus.TIMESHEET_CATEGORY.leave,
    halfDays: 'skip',
  },
  [SOURCES.leave]: {
    note: 'Leave',
    submittedBy: 'Auto (Leave)',
    category: dayStatus.TIMESHEET_CATEGORY.leave,
    halfDays: 'fill',
  },
  [SOURCES.onsight]: {
    note: 'On Site',
    submittedBy: 'Auto (On Site)',
    category: dayStatus.TIMESHEET_CATEGORY.onsight,
    halfDays: 'fill',
  },
};

/* A LINE WRITTEN BEFORE system_source EXISTED IS A VACATION LINE, because a
   vacation was the only source there was when leave_request_id became the
   marker. Stated once, here, so no reader guesses. */
const sourceOf = (row) => (row && row.systemSource) || SOURCES.vacation;
const ruleFor = (source) => RULES[source] || RULES[SOURCES.vacation];

/* Prompt 67's names, kept as exports because four suites and three modules read
   them. They are the vacation's own row in the table above. */
const NOTE = RULES[SOURCES.vacation].note;
const SUBMITTED_BY = RULES[SOURCES.vacation].submittedBy;
const CATEGORY = RULES[SOURCES.vacation].category;

/* THE FULL-DAY HOURS, from the studio's setting, with the brief's fallback.
 *
 * Read at the moment a line is written and never again: a line already filed
 * keeps the hours it was filed with, so moving the studio's day from 8 to 9
 * does not silently rewrite last month's leave. That is the same promise every
 * other filed line makes. */
function fullDayHours(settings = null) {
  const s = settings || timesheetSettings.current() || {};
  const n = Number(s.maxDayHours);
  return Number.isFinite(n) && n > 0 ? n : 8;
}

/* ===========================================================================
 * HALF DAYS, WHICH IS THE ONE THING THE THREE SOURCES DO DIFFERENTLY.
 *
 * PROMPT 67'S REASONING, WHICH WAS RIGHT AND IS WORTH KEEPING. A vacation can
 * start after lunch, so daysOf() hands back a portion per day. The first design
 * filed half the hours for a half day — arithmetically right, and wrong in
 * practice, because that feature SUBMITS the day it fills, a submitted day
 * takes no more lines, and the person who worked the morning would have been
 * locked out of filing the only hours on that day that were theirs. Four hours
 * of leave, submitted, and a morning's work with nowhere to go. So a vacation's
 * part day is skipped and named as skipped.
 *
 * PROMPT 78 DISSOLVED THAT TRAP FOR THE MARKS, AND SO TAKES THE OTHER ROAD. The
 * brief asks that a half-day LEAVE MARK be filled at half the hours and the day
 * NOT be submitted. With no submission there is nothing to lock anybody out of:
 * the person files the half they worked beside the half the system filed, and
 * submits the day themselves. The objection was never to the half line, it was
 * to the submission that came with it.
 *
 * SO WHY NOT UNIFY, and fill a vacation's half day too? Because the brief says
 * the vacation behaves "exactly as Prompt 67 Part C", and changing what a
 * fortnight of booked leave writes is not this prompt's business. The rule is a
 * VALUE in RULES above rather than a branch here, so a studio that wants them
 * unified later changes one word. Reported as a decision rather than left to be
 * discovered.
 *
 * isFullDay IS EXPORTED AND IS STILL EXACTLY WHAT IT WAS: three suites read it. */
const isFullDay = (portion) => portion === dayStatus.PORTIONS.full;

/* HALF THE DAY'S HOURS, as a number the hours column can hold. DECIMAL(5,2)
   holds hundredths, and src/timesheet-settings.js already refuses a required
   figure whose half is not a whole centihour — see the note in
   src/timesheet-hours-rule.js — so this division is exact for every value the
   setting can have. Rounded to two places all the same, because a hand-edited
   row could hold 8.33 and a third of that is not storable. */
const halfOf = (hours) => Math.round((Number(hours) / 2) * 100) / 100;

const unavailable = (err) => /doesn't exist|no such table|Unknown column/i.test(
  (err && (err.sqlMessage || err.message)) || ''
);

/* A DATE COLUMN AS 'YYYY-MM-DD', WHATEVER THE DRIVER HANDED BACK.
 *
 * src/db.js asks mysql2 for `dateStrings: ['DATE']`, so in the application a
 * DATE arrives as a string and slicing ten characters off it is right. It is
 * not right for every caller: a handle built another way — which is how the
 * tests drive this module against their own database — hands back a Date, and
 * String(new Date(...)).slice(0, 10) is 'Mon Nov 0'.
 *
 * THE COST OF GETTING THIS WRONG IS NOT A CRASH, which is why it is a function
 * with a comment rather than an inline slice. A mis-keyed date means the lookup
 * for "is our line already on this day" never matches, so every sweep writes
 * the day again: duplicate leave lines, multiplying every minute, found by the
 * idempotency test and by nothing else. */
function isoDate(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  const text = String(value === undefined || value === null ? '' : value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : null;
}

/* IS THE FILL SWITCHED ON FOR THIS SOURCE?
 *
 * TWO SWITCHES, because the studio was given two: Prompt 67's
 * vacation_auto_timesheet for a booked vacation, and Prompt 78's
 * auto_timesheet_marks for the two marks an admin makes by hand. A studio may
 * well want its approved vacations filled in and not want a lead's on-site mark
 * writing submitted days, so they are separate rather than one.
 *
 * OFF STOPS CREATION AND NOTHING ELSE. Lines already written stay, and stay
 * submitted: they record days the person really was away or on site, and
 * withdrawing them because a switch moved would be rewriting that record. So
 * this is asked by the writers and never by clearRange() below.
 *
 * isOn() KEEPS ITS NAME AND ITS MEANING — the vacation switch — because
 * src/vacation.js and two suites read it. */
const isOnFor = (source) => {
  const s = leaveSettings.current() || {};
  if (source === SOURCES.vacation) return s.vacationAutoTimesheet !== false;
  return s.autoTimesheetMarks !== false;
};
const isOn = () => isOnFor(SOURCES.vacation);

/* ---- reading what is already there -------------------------------------- */

/* Every line on this person's day, split into ours and theirs.
 *
 * ONE QUERY FOR THE WHOLE RANGE rather than one per day: a fortnight's
 * vacation would otherwise be fourteen round trips every time the sweep runs,
 * on every person who is away. */
async function linesIn(db, userId, dates) {
  if (!dates.length) return new Map();
  const { rows } = await db.query(
    `SELECT id, entry_date AS entryDate, leave_request_id AS requestId,
            system_source AS systemSource
       FROM timesheet_entries
      WHERE user_id = $1 AND entry_date IN ($2)`,
    [userId, dates]
  ).catch(async (err) => {
    /* A DEPLOYMENT PART-WAY THROUGH ITS MIGRATION still answers, without the
       column Prompt 78 added. Every line then reads as a vacation line, which
       is what sourceOf() says a line with no source is. */
    if (!/Unknown column/i.test((err && (err.sqlMessage || err.message)) || '')) throw err;
    return db.query(
      `SELECT id, entry_date AS entryDate, leave_request_id AS requestId
         FROM timesheet_entries
        WHERE user_id = $1 AND entry_date IN ($2)`,
      [userId, dates]
    );
  });
  const by = new Map();
  for (const row of rows) {
    const date = isoDate(row.entryDate);
    if (!date) continue;
    if (!by.has(date)) by.set(date, []);
    by.get(date).push(row);
  }
  return by;
}

async function daysIn(db, userId, dates) {
  if (!dates.length) return new Map();
  const { rows } = await db.query(
    `SELECT id, work_date AS workDate, status, auto_submitted AS autoSubmitted
       FROM timesheet_days
      WHERE user_id = $1 AND work_date IN ($2)`,
    [userId, dates]
  );
  return new Map(rows.map((r) => [isoDate(r.workDate), r]).filter(([d]) => d));
}

/* ---- filling in --------------------------------------------------------- */

/* THE DAYS OF A REQUEST THAT ARE DUE: working days at or before today.
 *
 * `daysOf` is src/vacation.js's, so which days a vacation covers is decided in
 * exactly one place and this one does not re-derive weekends or holidays. */
function dueDays(request, now = Date.now(), options = {}) {
  const today = timesheetGate.istDate(now);
  return vacation.daysOf(request, options).filter((d) => d.date <= today);
}

/* ===========================================================================
 * THE ONE FUNCTION THAT WRITES A SYSTEM TIMESHEET LINE.
 *
 * Takes a RANGE OF COVERED DAYS — whatever covered them — and files one line
 * per day that is due, idempotently. Everything about the three sources that
 * differs is in RULES at the top of this file; nothing below here branches on
 * which one it is except by reading that table.
 *
 *   userId      whose timesheet.
 *   rangeId     the link. A leave_requests id for a vacation, a user_day_status
 *               range id for an admin mark. Stored in
 *               timesheet_entries.leave_request_id, which IS the read-only
 *               check every route already makes — see src/migrate.js.
 *   source      one of SOURCES, which picks the row of RULES.
 *   days        [{ date, portion }], already filtered to WORKING days by the
 *               caller through the shared helper. This function never decides
 *               whether a date is a working day; two answers to that would be
 *               one too many.
 *   onsightSub  the On Site Client, as the Timesheet's sub-option key. Ignored
 *               for the two leave sources.
 *   note        the admin's own words, for an On Site mark. Leave uses the
 *               rule's note so that every leave line reads the same.
 *
 * DUE MEANS "TODAY OR EARLIER", AND NEVER BEFORE THE DAY ARRIVES. That is not
 * tidiness — a fortnight of rows written in advance is a fortnight of rows to
 * find and remove if the range is ended on the third day, and anything missed
 * is a submitted day of leave for time somebody actually worked. The sweep
 * brings each day in as it comes, which makes the stale row impossible rather
 * than merely unlikely.
 *
 * IDEMPOTENT, AND THAT IS WHAT MAKES IT SAFE TO RUN EVERY MINUTE AND SAFE TO
 * RUN TWICE AT ONCE. Three things, not one:
 *   the read      a day that already has OUR line for THIS range is skipped;
 *   the key       uq_tse_system_line (user_id, entry_date, leave_request_id)
 *                 refuses the second insert outright, so two processes that
 *                 both read "nothing there" cannot both write. A duplicate is
 *                 caught and treated as somebody else having done the work,
 *                 because that is exactly what it means;
 *   the submit    ON DUPLICATE KEY, so submitting an already-submitted day is
 *                 a no-op rather than an error.
 * Lines a person typed carry leave_request_id NULL, and a unique key ignores
 * NULLs in MariaDB — which is why that key can exist on a table whose whole
 * point is several lines a day.
 */
async function materialise(db, { userId, rangeId, source, days = [],
  onsightSub = null, note = null }, { now = Date.now(), settings = null } = {}) {
  const created = [];
  const skipped = [];
  if (!userId || !rangeId || !days.length) return { created, skipped };

  const rule = ruleFor(source);
  const today = timesheetGate.istDate(now);
  const due = days.filter((d) => d && d.date && d.date <= today);
  if (!due.length) return { created, skipped };
  const dates = due.map((d) => d.date);

  let existing;
  let dayRows;
  try {
    existing = await linesIn(db, userId, dates);
    dayRows = await daysIn(db, userId, dates);
  } catch (err) {
    if (unavailable(err)) return { created, skipped, reason: 'timesheet tables are not there' };
    throw err;
  }

  const full = fullDayHours(settings);
  const crypto = require('node:crypto');

  for (const day of due) {
    const theirs = existing.get(day.date) || [];
    /* ALREADY OURS. Not a skip and not an error — the work is done. */
    if (theirs.some((l) => l.requestId === rangeId)) continue;
    /* A LINE SOMEBODY TYPED. Theirs wins — this writes nothing and says so.
       Their record of their own day beats an inference from a date range. */
    if (theirs.length) {
      skipped.push({ date: day.date, why: 'the day already has lines on it' });
      continue;
    }
    /* A MISSING PORTION IS A FULL DAY (Prompt 100), stated here rather than
       left to isFullDay()'s `=== 'full'`.
       
       THE BUG. day-status's mark() writes `portion` for LEAVE and NULL for
       every other kind, deliberately -- a portion is a leave window. So an On
       Site day's portion was always NULL, `undefined !== 'full'` was false,
       and every On Site day was filed as HALF the hours and labelled "(second
       half)" while the exact-hours rule went on asking for the whole day. The
       screen read "4h of 8h logged, 4h to go" for a day spent at a client.
       
       sweepMarks() below never had the bug -- it coalesces
       `row.portion || PORTIONS.full` -- so this module's two fill paths
       disagreed, and the immediate one won because the sweep skips a day that
       already has a line. This is the two of them agreeing. Leave is
       unaffected: every leave caller supplies a portion. */
    const part = day.portion || dayStatus.PORTIONS.full;
    const whole = isFullDay(part);
    if (!whole && rule.halfDays === 'skip') {
      skipped.push({ date: day.date, why: 'a half day — the other half is theirs to file' });
      continue;
    }
    /* A DAY THEY SUBMITTED THEMSELVES. Same reason as a typed line, and
       submitting is the stronger statement of the two. A day the SYSTEM
       submitted is ours to write over, which is what auto_submitted is for. */
    const existingDay = dayRows.get(day.date);
    if (existingDay && existingDay.status !== 'draft' && !Number(existingDay.autoSubmitted)) {
      skipped.push({ date: day.date, why: `the day is already ${existingDay.status}` });
      continue;
    }

    /* THE HOURS AND THE WORDS, from onsiteHoursFor() for an On Site day so the
       page, the fill and the repair cannot come to three different answers.
       
       THE DAY'S OWN REQUIREMENT is what it fills, asked of the exact-hours
       rule rather than taken as a constant, so the fill and the rule it has to
       satisfy cannot drift. Today only a half-day LEAVE mark varies it, and a
       day holds one mark, so an On Site day asks for the whole of it -- but
       the fill no longer has an opinion of its own about that. */
    const required = source === SOURCES.onsight
      ? hoursRule.requiredCentiFor({ requiredHours: full, mark: { kind: dayStatus.KINDS.onsight },
        timesheetRequired: true }) / 100
      : full;
    const figure = onsiteDay.onsiteHoursFor(part, required, { base: rule.note });
    const hours = source === SOURCES.onsight ? figure.hours : (whole ? full : halfOf(full));
    /* THE WORDS ON THE LINE. The admin's own note for a full On Site day,
       because "at Acme for the integration" is worth keeping; the rule's note
       for leave, so every leave line reads the same whoever filed it; and the
       half named in it when it is a half, which is the only way somebody
       reading the line alone can tell four hours at a client from a short full
       day. A FULL DAY NAMES NO HALF -- that label on a day nobody shortened is
       what the owner saw. */
    const half = part === dayStatus.PORTIONS.first_half ? 'first half' : 'second half';
    const lineNote = source === SOURCES.onsight
      ? (whole && note ? String(note).slice(0, 500) : figure.label)
      : (whole ? rule.note : `${rule.note} (${half})`);

    try {
      await db.query(
        `INSERT INTO timesheet_entries
           (id, user_id, entry_date, non_project, non_project_sub, hours, notes,
            leave_request_id, system_source)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [crypto.randomUUID(), userId, day.date, rule.category,
          source === SOURCES.onsight ? (onsightSub || null) : null,
          hours, lineNote, rangeId, source]
      );
    } catch (err) {
      /* THE OTHER PROCESS GOT THERE FIRST. The unique key did its job; the day
         is filled, which is all this function wanted. */
      if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) continue;
      if (unavailable(err)) return { created, skipped, reason: 'timesheet tables are not there' };
      throw err;
    }

    /* A FULL DAY IS SUBMITTED BY THE SYSTEM; A HALF DAY IS NOT.
       The person owes the other half, and a submitted day takes no more
       lines — see the HALF DAYS note at the top of this file. */
    if (whole) await submitDay(db, userId, day.date);
    created.push(day.date);
  }
  return { created, skipped };
}

/* Fill in one approved vacation, as far as today.
 *
 * A THIN WRAPPER OVER materialise() SINCE PROMPT 78, and it keeps its name and
 * its signature because src/vacation.js, src/routes/leave.js and three suites
 * call it. What it knows that the core does not is how to turn a leave_requests
 * row into covered days — which is src/vacation.js daysOf()'s job, not this
 * module's. */
async function fill(db, request, { now = Date.now(), settings = null,
  loggableDays = null, isHoliday = null } = {}) {
  if (!request || !request.userId) return { created: [], skipped: [] };
  if (!vacation.LIVE.includes(request.status)) {
    return { created: [], skipped: [], reason: 'not an approved vacation' };
  }
  if (!isOnFor(SOURCES.vacation)) {
    return { created: [], skipped: [], reason: 'switched off' };
  }

  return materialise(db, {
    userId: request.userId,
    rangeId: request.id,
    source: SOURCES.vacation,
    days: dueDays(request, now, { loggableDays, isHoliday }),
  }, { now, settings });
}

/* THE DAY, SUBMITTED BY THE SYSTEM.
 *
 * `auto_submitted` is what tells this apart from a person pressing Submit, and
 * it is what lets the removal below know which submissions are ours to reopen.
 * ON DUPLICATE KEY, because the day row may already exist as a draft. */
async function submitDay(db, userId, date) {
  const crypto = require('node:crypto');
  await db.query(
    `INSERT INTO timesheet_days (id, user_id, work_date, status, submitted_at, auto_submitted)
     VALUES ($1,$2,$3,'submitted',NOW(),1)
     ON DUPLICATE KEY UPDATE status = 'submitted', submitted_at = NOW(), auto_submitted = 1`,
    [crypto.randomUUID(), userId, date]
  ).catch((err) => { if (!unavailable(err)) throw err; });
}

/* ---- taking it back ----------------------------------------------------- */

/* Remove this vacation's system lines from TODAY ONWARDS, and nothing else.
 *
 * THE PAST STAYS. A vacation cancelled on Wednesday does not un-say that
 * Monday and Tuesday were leave — the person was away for them, the days are
 * submitted, and rewriting a submitted past is the one thing this feature must
 * never do. The brief is explicit and this is the function that keeps it.
 *
 * ONLY OUR LINES, and only our submissions: `leave_request_id` and
 * `auto_submitted` are set by this module and by nothing else, so a day the
 * person filed or submitted themselves is untouched even if it falls inside the
 * range.
 */
async function clearRange(db, { rangeId, userId, from = null, to = null,
  includePast = false, now = Date.now() } = {}) {
  if (!rangeId || !userId) return { removed: [], reopened: [] };
  const today = timesheetGate.istDate(now);
  /* THE LATER OF THE CUT AND TODAY, WHICH IS THE WHOLE OF "THE PAST STAYS".
     A holder of leave.manage_all may cut a vacation from a past date and an
     admin may end a marked range — the DAY ROWS go, because an exclusion is a
     claim about availability that somebody with that key may revise — but the
     TIMESHEET is a record of what was done, and the person really was away on
     Monday. Removing a submitted Monday would be rewriting history. */
  /* AND THE ONE WAY THROUGH THE FLOOR (Prompt 84). `includePast` is the
     caller saying, in so many words, that it has checked the actor holds
     followup.mark_past_dates — the key whose whole purpose is "record or undo
     a mark on a date that has already passed". It is NOT a convenience flag:
     with it, this deletes system timesheet lines for days that are over and
     reopens submissions a studio may already have reported on, which is why
     the key is Super Admin by default and why no route may pass this without
     having asked. Default false, so every existing caller keeps the floor it
     has always had. */
  const edge = includePast
    ? (from || '0000-01-01')
    : (from && from > today ? from : today);
  /* AN UPPER BOUND, FOR UNDOING ONE DAY RATHER THAN A RANGE.
     
     Undoing today's mark on People to follow up must take back today's system
     line and nobody else's: without it the person is left with a submitted day
     carrying a leave line they cannot remove and no mark to explain it. Passing
     to = from makes this the one-day operation; leaving it out makes it the
     end-early operation.
     
     NO SEPARATE CHECK THAT `to` IS NOT IN THE PAST, and the mutation run is why
     there is a comment here instead of one. The floor above already does it:
     for a past-day undo `edge` is today and `to` is the past day, so the WHERE
     reads `>= today AND <= that past day` and matches nothing. An explicit
     early return beside it was unobservable — no input could tell it from its
     absence — and an unobservable branch is a line no test can defend. The past
     stays by arithmetic, which is stronger than a second rule that could drift
     from the first. */
  const upper = to || null;

  let rows;
  try {
    ({ rows } = await db.query(
      `SELECT id, entry_date AS entryDate FROM timesheet_entries
        WHERE leave_request_id = $1 AND user_id = $2 AND entry_date >= $3
          ${upper ? 'AND entry_date <= $4' : ''}
      /* AND NOT A DAY SOMEBODY ELSE CLOSED (Prompt 100). The reopen below has
         always been scoped to auto_submitted = 1 -- a submission the system
         made is ours to undo, one a person made is not -- but the DELETE above
         it was not, so a correction reaching into the past could take the
         lines off a day an approver had already decided and leave it empty:
         materialise() then refuses to refile it, correctly, because it is not
         a draft. The same rule governs both halves now. A day with no row at
         all is a draft that was never submitted, which is why the LEFT JOIN's
         NULL counts as ours. */
      AND NOT EXISTS (
        SELECT 1 FROM timesheet_days d
         WHERE d.user_id = timesheet_entries.user_id AND d.work_date = timesheet_entries.entry_date
           AND d.status <> 'draft' AND COALESCE(d.auto_submitted, 0) <> 1
      )`,
      upper ? [rangeId, userId, edge, upper] : [rangeId, userId, edge]
    ));
  } catch (err) {
    if (unavailable(err)) return { removed: [], reopened: [] };
    throw err;
  }
  if (!rows.length) return { removed: [], reopened: [] };

  const dates = [...new Set(rows.map((r) => isoDate(r.entryDate)).filter(Boolean))];
  await db.query(
    `DELETE FROM timesheet_entries
      WHERE leave_request_id = $1 AND user_id = $2 AND entry_date >= $3
        ${upper ? 'AND entry_date <= $4' : ''}
      /* AND NOT A DAY SOMEBODY ELSE CLOSED (Prompt 100). The reopen below has
         always been scoped to auto_submitted = 1 -- a submission the system
         made is ours to undo, one a person made is not -- but the DELETE above
         it was not, so a correction reaching into the past could take the
         lines off a day an approver had already decided and leave it empty:
         materialise() then refuses to refile it, correctly, because it is not
         a draft. The same rule governs both halves now. A day with no row at
         all is a draft that was never submitted, which is why the LEFT JOIN's
         NULL counts as ours. */
      AND NOT EXISTS (
        SELECT 1 FROM timesheet_days d
         WHERE d.user_id = timesheet_entries.user_id AND d.work_date = timesheet_entries.entry_date
           AND d.status <> 'draft' AND COALESCE(d.auto_submitted, 0) <> 1
      )`,
    upper ? [rangeId, userId, edge, upper] : [rangeId, userId, edge]
  );

  /* AND THE SUBMISSION THAT WENT WITH IT. Only where the system made it: a day
     the person had submitted themselves before the vacation existed keeps its
     submission, because it was never ours to undo. The day goes back to draft
     rather than being deleted, so an admin reading the week sees an empty day
     and not a missing one. */
  const reopened = [];
  for (const date of dates) {
    const { result } = await db.query(
      `UPDATE timesheet_days SET status = 'draft', submitted_at = NULL, auto_submitted = NULL
        WHERE user_id = $1 AND work_date = $2 AND auto_submitted = 1`,
      [userId, date]
    ).catch(() => ({ result: null }));
    if (result && result.affectedRows) reopened.push(date);
  }
  return { removed: dates, reopened };
}

/* Prompt 67's signature, kept because src/vacation.js and src/routes/leave.js
   call it with a request. The vacation's request id IS its range id. */
async function clear(db, request, { now = Date.now(), from = null } = {}) {
  if (!request || !request.id || !request.userId) return { removed: [], reopened: [] };
  return clearRange(db, { rangeId: request.id, userId: request.userId, from, now });
}

/* ---- the sweep ---------------------------------------------------------- */

/* Every live vacation whose days have started arriving, filled in as far as
 * today. Driven by the database rather than by anything held in memory, so it
 * is restart-safe by construction and two processes running it at once do the
 * same idempotent work.
 *
 * Called from the minute tick in src/work-log.js, beside the leave sweep that
 * stops running timers — the two answer the same question about the same
 * people, one for the clock and one for the sheet.
 */
/* ===========================================================================
 * THE ADMIN-MARKED RANGES, SWEPT.
 *
 * DRIVEN BY user_day_status, which is the only state there is: a marked range is
 * already stored as ordinary per-day rows (that is the whole design — every
 * reader of day status keeps working unchanged), so "which days are covered" is
 * a SELECT and not something held in memory. Restart-safe by construction, and
 * two processes running it do the same idempotent work.
 *
 * ONE QUERY FOR THE WHOLE STUDIO, grouped into ranges in JavaScript. The
 * alternative — a query per person, or per range — would be a round trip per
 * absent person every minute.
 *
 * ONLY DAYS THAT HAVE ARRIVED, only live rows, only the two kinds that
 * materialise, and only rows that carry a range id. A row from before Prompt 78
 * has none and is left alone, which is correct: nothing promised to fill it in,
 * and filling somebody's historic marked day with a submitted leave line
 * months later would be a surprise, not a fix.
 */
async function sweepMarks(db, { now = Date.now(), log = null, userId = null,
  settings = null } = {}) {
  if (!isOnFor(SOURCES.leave)) return [];
  const today = timesheetGate.istDate(now);
  let rows;
  try {
    ({ rows } = await db.query(
      `SELECT s.request_id AS rangeId, s.user_id AS userId, s.kind,
              DATE_FORMAT(s.\`date\`, '%Y-%m-%d') AS \`date\`,
              s.\`portion\` AS \`portion\`, s.onsight_sub AS onsightSub, s.note
         FROM user_day_status s
        WHERE s.cleared_at IS NULL
          AND s.source = $1
          AND s.request_id IS NOT NULL
          AND s.kind IN ($2)
          AND s.\`date\` <= $3
          ${userId ? 'AND s.user_id = $4' : ''}
        ORDER BY s.user_id, s.request_id, s.\`date\``,
      userId
        ? [dayStatus.SOURCES.manual, [dayStatus.KINDS.leave, dayStatus.KINDS.onsight], today, userId]
        : [dayStatus.SOURCES.manual, [dayStatus.KINDS.leave, dayStatus.KINDS.onsight], today]
    ));
  } catch (err) {
    if (unavailable(err)) return [];
    throw err;
  }

  /* GROUPED BY RANGE, so materialise() is called once per range with all its
     due days and reads the lines for them in one query — not once per day. */
  const ranges = new Map();
  for (const row of rows) {
    const key = `${row.userId}|${row.rangeId}`;
    if (!ranges.has(key)) {
      ranges.set(key, {
        userId: row.userId,
        rangeId: row.rangeId,
        source: row.kind === dayStatus.KINDS.onsight ? SOURCES.onsight : SOURCES.leave,
        /* THE CLIENT AND THE NOTE COME FROM THE RANGE'S OWN ROWS, and the first
           row's are taken: every row of one press carries the same two, because
           one press wrote them all. A row corrected afterwards changes its own
           day's line through the no-op check in mark(), which treats a changed
           client as a change. */
        onsightSub: row.onsightSub || null,
        note: row.note || null,
        days: [],
      });
    }
    ranges.get(key).days.push({ date: row.date, portion: row.portion || dayStatus.PORTIONS.full });
  }

  const done = [];
  for (const range of ranges.values()) {
    const made = await materialise(db, range, { now, settings }).catch((err) => {
      if (log) log(`[day-status] timesheet fill failed for range ${range.rangeId}: ${err.sqlMessage || err.message}`);
      return { created: [], skipped: [] };
    });
    if (made.created.length) {
      done.push({ rangeId: range.rangeId, userId: range.userId, source: range.source,
        created: made.created, skipped: made.skipped });
      if (log) {
        log(`[day-status] filled ${made.created.length} ${range.source} day(s) for `
          + `${range.userId} from range ${range.rangeId}.`);
      }
    }
  }
  return done;
}

async function sweep(db, { now = Date.now(), log = null, userId = null } = {}) {
  if (!isOnFor(SOURCES.vacation)) return [];
  const today = timesheetGate.istDate(now);
  let rows;
  try {
    /* THE COLUMNS ARE from_date AND to_date, and leave_requests holds only
       vacations — there is no `kind` to filter on. Taken from src/vacation.js's
       own queries rather than guessed; the guess cost a run, and silently,
       because an unknown column reads as "the table is not there" to the
       tolerance below and the sweep would have gone on returning nothing.
       
       THE WINDOW IS THE REQUEST'S OWN END, not a fixed look-back: a vacation
       that ended early is cut by `ended_on`, which is what src/vacation.js
       reads everywhere else. */
    ({ rows } = await db.query(
      `SELECT id, user_id AS userId,
              DATE_FORMAT(from_date, '%Y-%m-%d') AS \`from\`,
              DATE_FORMAT(COALESCE(ended_on, to_date), '%Y-%m-%d') AS \`to\`,
              from_portion AS fromPortion, to_portion AS toPortion, status, note
         FROM leave_requests
        WHERE status IN ($1) AND from_date <= $2
          ${userId ? 'AND user_id = $3' : ''}`,
      userId ? [vacation.LIVE, today, userId] : [vacation.LIVE, today]
    ));
  } catch (err) {
    if (unavailable(err)) return [];
    throw err;
  }

  const done = [];
  for (const row of rows) {
    const made = await fill(db, { ...row, id: row.id, userId: row.userId }, { now })
      .catch((err) => {
        if (log) log(`[vacation] timesheet fill failed for ${row.id}: ${err.sqlMessage || err.message}`);
        return { created: [], skipped: [] };
      });
    if (made.created.length) {
      done.push({ requestId: row.id, userId: row.userId, created: made.created, skipped: made.skipped });
      if (log) {
        log(`[vacation] filled ${made.created.length} leave day(s) for ${row.userId} `
          + `from request ${row.id}.`);
      }
    }
  }
  return done;
}

/* BOTH SWEEPS, which is what the minute tick calls.
 *
 * ONE ENTRY POINT so src/work-log.js has one thing to call and cannot come to
 * call one and not the other — which is exactly the kind of omission that
 * leaves a feature working for the source somebody tested and silently dead for
 * the other. Each half answers its own switch, so a studio with one on and one
 * off gets precisely that.
 *
 * NEITHER CAN STOP THE OTHER: the vacation sweep failing must not leave the
 * marked ranges unfilled, so each is caught on its own. */
async function sweepAll(db, options = {}) {
  const vacations = await sweep(db, options).catch(() => []);
  const marks = await sweepMarks(db, options).catch(() => []);
  return { vacations, marks };
}

module.exports = {
  NOTE, SUBMITTED_BY, CATEGORY, isoDate,
  SOURCES, RULES, ruleFor, sourceOf, isOnFor, halfOf,
  fullDayHours, isFullDay, dueDays,
  materialise, fill, clear, clearRange, sweep, sweepMarks, sweepAll,
  submitDay, isOn,
};
