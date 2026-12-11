/* SETTINGS -> LEAVE. The master switch and the half-day split.
 *
 * ===========================================================================
 * WHY THIS SWITCH SHIPS OFF WHEN THE NUDGES SWITCH SHIPS ON.
 *
 * src/reminder-settings.js argues that a feature shipping switched off is one
 * nobody finds, and that is right for a screen that draws a banner. It is the
 * wrong default here, and the difference is what the switch governs: marking
 * somebody on leave CHANGES WHAT THEIR HOURS ADD UP TO. A studio that upgrades
 * on a Tuesday and finds a Leave button beside every name has been handed a
 * control that can silently remove an afternoon from a person's recorded day,
 * before anybody has decided what the studio's half-day even is. So it arrives
 * inert, exactly as timesheet_settings.requirePreviousDay does, and an admin
 * turns it on having seen it.
 *
 * ===========================================================================
 * WHAT "OFF" DOES AND DOES NOT MEAN, because this is the part that is easy to
 * get wrong and expensive to get wrong.
 *
 * OFF STOPS NEW MARKS. No buttons, no POST (409 feature_disabled), no new idle
 * rows.
 *
 * OFF DOES NOT UNDO EXISTING ONES. A row that is already there keeps its full
 * effect: the time exclusion, the timesheet rule, the nudge rules, the block on
 * starting a timer. The alternative — "off means ignore the rows" — would mean
 * that flipping a switch changed a past month's totals, twice, in opposite
 * directions. A setting that rewrites history is not a setting. So the switch
 * is read at the point a row would be CREATED and nowhere else, and
 * src/day-status.js never asks it when reading.
 *
 * The one thing that still runs with the switch off is the idle AUTO-CLEAR,
 * because an idle row that cannot clear itself is a row that is stuck.
 *
 * ===========================================================================
 * THE SPLIT IS NULL UNTIL SOMEBODY SAVES IT, and that is a real state rather
 * than a missing value. NULL means "prefill from the studio's lunch break and
 * show the admin what they are about to agree to"; a number means an admin has
 * agreed to it. Without the distinction, "the lunch break moved" and "the admin
 * chose 12:30" are indistinguishable, and the Reset link has nothing to reset
 * to.
 *
 * MIRRORED IN MEMORY like every other settings row in this application
 * (work_schedule, timesheet_settings, chat_settings, reminder_settings): one
 * studio-wide row, changed a handful of times in the life of a deployment, read
 * on every draw of the follow-up section and every timer start. load() runs at
 * boot and again on every save, so a change takes effect with no redeploy.
 */

const workSchedule = require('./work-schedule');

const MINUTES_PER_DAY = 24 * 60;

/* The day's two ends, as the whole-calendar-date bounds a Full Day covers and
   the open ends of the two halves. A half-day window is deliberately WIDE —
   first half is midnight to the split, not "the studio's opening to the split"
   — because time outside working hours is already excluded by the working-time
   helper, and narrowing it here would be a second, weaker copy of that rule. */
const DAY_START = 0;
const DAY_END = MINUTES_PER_DAY;

/* THE FLOOR ON NOTICE IS ONE DAY AND IT IS NOT A SETTING.
 *
 * A person's own vacation starts tomorrow at the earliest, whatever the notice
 * setting says, because today is the one date somebody else records: marking
 * today changes a figure that is already being read, and the separation between
 * asking for leave and granting it is the whole reason followup.mark_leave is
 * a permission. A studio can ask for more notice; it cannot ask for less. */
/* ZERO IS NOW A LEGAL NOTICE PERIOD, and the default is still one.
 *
 * The floor used to be one day and src/vacation.js argued for it at length:
 * today is the one date somebody ELSE records, because marking today changes a
 * figure that is already being read. That argument is about who may mark a day,
 * and the studio has now answered it — a person booking their own holiday
 * starting this morning is not reaching into anybody else's figures, they are
 * leaving.
 *
 * SO THE FLOOR MOVES AND THE DEFAULT DOES NOT. A deployment that never visits
 * Settings keeps asking for a day's notice and behaves exactly as before; a
 * studio that wants same-day holidays sets this to 0 deliberately. At 0 a
 * booking that covers this moment stops the person's running timers in the same
 * request — see src/routes/leave.js — which is why the Settings screen says so
 * on the line beneath. */
const MIN_NOTICE_FLOOR = 0;
const MAX_NOTICE = 180;
const RANGE_FLOOR = 1;
const RANGE_CEILING = 366;

/* ---------------------------------------------------------------------------
 * THE DEFAULTS SHIP ON NOW, AND THAT IS A REVERSAL WORTH RECORDING.
 *
 * This file used to argue at length that the switch must ship OFF: marking
 * somebody on leave changes what their hours add up to, and a studio that
 * upgrades on a Tuesday and finds a Leave button beside every name has been
 * handed a control that can silently remove an afternoon from a person's day
 * before anybody has decided what the studio's half-day even is.
 *
 * That argument was right about the risk and wrong about the owner. The studio
 * asked for these features, has now asked for them to be available by default
 * (Prompt 56), and the half-day question answers itself: the split prefills
 * from the studio's own lunch break, which is a value somebody already chose.
 * A feature shipping switched off is one nobody finds — src/reminder-settings.js
 * has always said so — and this one was found, twice, by somebody who then
 * could not turn it on.
 *
 * WHAT HAS NOT CHANGED. The switches are still switches, and OFF still means
 * exactly what it meant: no new marks, 409 feature_disabled, and every existing
 * row keeping its full effect. The reversal is which way they point on day one,
 * not what they do.
 *
 * AND AN ALREADY-DEPLOYED ROW IS NOT OVERWRITTEN on a hunch — see
 * enableLeaveByDefault() in src/migrate.js, which flips it only where the audit
 * trail shows no admin has ever touched these settings.
 */
const DEFAULTS = {
  enabled: true,
  firstHalfEndMinutes: null,
  secondHalfStartMinutes: null,
  vacationEnabled: true,
  vacationRequireApproval: false,
  vacationMinNoticeDays: 1,
  /* STOP A RUNNING TIMER WHEN A VACATION COVERS NOW. On by default, because a
     timer left running through somebody's holiday records nothing anyway (the
     leave window is subtracted from every figure either way) and the only thing
     it can still do is sit on a screen looking as though they are at work.
     Switching it off keeps the hours exclusion and leaves the timer alone,
     which is a studio's choice to make and not a correctness question. */
  vacationStopTimers: true,
  vacationMaxRangeDays: 60,
  vacationEmailEnabled: true,
  /* ON, and it is the only one of these that WRITES anything.
     
     With it on, an approved vacation fills the person's timesheet in as Leave,
     one line per working day, as each day arrives — which is the thing the
     owner asked for and which saves somebody coming back from a fortnight away
     to fourteen empty days and a gate that will not let them start work.
     
     OFF STOPS NEW CREATION AND NOTHING ELSE. Lines already written stay, and
     stay submitted: they are a record of days the person really was away, and
     withdrawing them because a switch moved would be rewriting that record. */
  vacationAutoTimesheet: true,
  /* PROMPT 78. The same promise the switch above makes, for the two marks an
     admin makes by hand on People to follow up: an admin-marked Leave range or
     On Site range fills the person's timesheet in as each day arrives, through
     the SAME mechanism the vacation uses (src/vacation-timesheet.js) and not a
     second one.
     
     ON, for the same reason as its neighbour: the owner asked for it and the
     column has never existed on a deployed database, so nobody can have
     expressed a preference. OFF stops new creation and nothing else — lines
     already written stay, and stay submitted, because they record days the
     person really was away or on site. */
  autoTimesheetMarks: true,
  /* HOW FAR "Leave until" AND "On Site until" MAY REACH, inclusive of the first
     day. The brief's default, and the same figure vacationMaxRangeDays carries,
     deliberately: a studio that thinks sixty days is right for a booked
     vacation thinks the same about a marked one. Kept separate all the same,
     because the two are granted differently — a vacation is asked for and
     approved, a mark is imposed — and a studio may want the imposed one
     shorter. */
  markMaxRangeDays: 60,
};

let cache = { ...DEFAULTS, updatedBy: null, updatedByName: null, updatedAt: null };
let loaded = false;

async function load(db) {
  const { rows } = await db.query(
    `SELECT l.*, u.\`name\` AS updated_by_name
       FROM leave_settings l
       LEFT JOIN users u ON u.id = l.updated_by
      WHERE l.id = 1`
  ).catch(() => ({ rows: [] }));
  const row = rows[0];
  const num = (value) => {
    if (value === null || value === undefined) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  cache = row ? {
    /* A column added after the table shipped reads as its default rather than
       as false — the same reading reminder-settings gives. Here the default IS
       false, so the distinction only matters if this switch ever defaults on. */
    enabled: row.enabled === undefined || row.enabled === null
      ? DEFAULTS.enabled : Boolean(Number(row.enabled)),
    firstHalfEndMinutes: num(row.first_half_end_minutes),
    secondHalfStartMinutes: num(row.second_half_start_minutes),
    /* EACH READS AS ITS DEFAULT WHERE THE COLUMN IS ABSENT, which is what makes
       this safe to deploy before the migration has run: a server that boots
       against an older table sees Vacation mode off rather than undefined, and
       vacationEmailEnabled — the only one whose default is true — reads true
       rather than false, so a studio does not silently lose its mail. */
    vacationEnabled: row.vacation_enabled === undefined || row.vacation_enabled === null
      ? DEFAULTS.vacationEnabled : Boolean(Number(row.vacation_enabled)),
    vacationRequireApproval: row.vacation_require_approval === undefined || row.vacation_require_approval === null
      ? DEFAULTS.vacationRequireApproval : Boolean(Number(row.vacation_require_approval)),
    vacationMinNoticeDays: num(row.vacation_min_notice_days) === null
      ? DEFAULTS.vacationMinNoticeDays : Math.max(MIN_NOTICE_FLOOR, num(row.vacation_min_notice_days)),
    vacationStopTimers: row.vacation_stop_timers === undefined || row.vacation_stop_timers === null
      ? DEFAULTS.vacationStopTimers : Boolean(Number(row.vacation_stop_timers)),
    vacationMaxRangeDays: num(row.vacation_max_range_days) === null
      ? DEFAULTS.vacationMaxRangeDays : num(row.vacation_max_range_days),
    /* The same tolerance every column added after this table shipped gets: a
       database whose ALTER has not run reads undefined and gets the default,
       which for this one is ON. */
    vacationAutoTimesheet: row.vacation_auto_timesheet === undefined
      || row.vacation_auto_timesheet === null
      ? DEFAULTS.vacationAutoTimesheet : Boolean(Number(row.vacation_auto_timesheet)),
    autoTimesheetMarks: row.auto_timesheet_marks === undefined
      || row.auto_timesheet_marks === null
      ? DEFAULTS.autoTimesheetMarks : Boolean(Number(row.auto_timesheet_marks)),
    markMaxRangeDays: row.mark_max_range_days === undefined || row.mark_max_range_days === null
      ? DEFAULTS.markMaxRangeDays : num(row.mark_max_range_days),
    vacationEmailEnabled: row.vacation_email_enabled === undefined || row.vacation_email_enabled === null
      ? DEFAULTS.vacationEmailEnabled : Boolean(Number(row.vacation_email_enabled)),
    updatedBy: row.updated_by || null,
    updatedByName: row.updated_by_name || null,
    updatedAt: row.updated_at || null,
  } : { ...DEFAULTS, updatedBy: null, updatedByName: null, updatedAt: null };
  loaded = true;
  return cache;
}

const isLoaded = () => loaded;
const current = () => ({ ...cache });

/* THE ONE QUESTION EVERY CALLER ASKS, and it is a function rather than a
   property so that nothing can capture it at require time and go on answering
   the value it had at boot. */
const leaveIdleEnabled = () => Boolean(cache.enabled);

/* VACATION MODE NEEDS BOTH SWITCHES, and this function is the only place that
 * says so. Two switches with one of them meaningless on its own would be a trap
 * — a studio turning Vacation mode on and finding nothing happens, because the
 * days it creates are leave rows and Leave is off — so the dependency is a
 * conjunction here rather than a rule written twice in two routes.
 *
 * A FUNCTION, NOT A PROPERTY, for the same reason leaveIdleEnabled is: nothing
 * may capture it at require time and go on answering the value it had at boot.
 * That is what "takes effect without a restart" means in practice. */
const vacationEnabled = () => Boolean(cache.enabled && cache.vacationEnabled);

/* The self-service rules, each read through a function so the floor is applied
   once and cannot be skipped by a caller reading the column. */
const minNoticeDays = () => Math.max(MIN_NOTICE_FLOOR, Number(cache.vacationMinNoticeDays) || MIN_NOTICE_FLOOR);
const maxRangeDays = () => Math.max(RANGE_FLOOR, Number(cache.vacationMaxRangeDays) || DEFAULTS.vacationMaxRangeDays);
const vacationApprovalRequired = () => Boolean(cache.vacationRequireApproval);
const vacationEmailEnabled = () => Boolean(cache.vacationEmailEnabled);
const vacationStopTimers = () => Boolean(cache.vacationStopTimers);

/* PROMPT 78's TWO, read the same way and for the same reason: a function, so
   nothing captures the value at require time and goes on answering it after a
   Super Admin has moved it. */
const autoTimesheetMarks = () => Boolean(cache.autoTimesheetMarks);
const markMaxRangeDays = () => Math.max(RANGE_FLOOR,
  Number(cache.markMaxRangeDays) || DEFAULTS.markMaxRangeDays);

/* ---------------------------------------------------------------------------
 * THE PREFILL.
 *
 * FIRST CHOICE: the studio's lunch break. src/work-schedule.js's breakWindows()
 * is the single place this application knows when the studio is not working,
 * and the break named `lunch` is the one a half-day splits around — the
 * fifteen-minute tea breaks are not a split point and the morning one is not
 * the middle of anything. Seeded at 13:00-14:00, which is what the brief
 * expected to see.
 *
 * SECOND CHOICE: the midpoint of the working day, used for both ends, so a
 * studio with no lunch break at all still gets a sensible, legal pair rather
 * than an empty form.
 *
 * Returns the two numbers AND where they came from, because the Settings screen
 * says so and the Reset link needs to know what it would restore.
 */
function prefill({ schedule = workSchedule.current(), breaks = null } = {}) {
  const windows = breaks || workSchedule.breakWindows(schedule);
  const lunch = windows.find((w) => w.key === 'lunch');
  if (lunch && Number.isFinite(lunch.start) && Number.isFinite(lunch.end)) {
    return { firstHalfEndMinutes: lunch.start, secondHalfStartMinutes: lunch.end, from: 'lunch' };
  }
  const open = Number(schedule.dayStart);
  const close = Number(schedule.dayEnd);
  if (Number.isFinite(open) && Number.isFinite(close) && close > open) {
    const mid = Math.round((open + close) / 2);
    return { firstHalfEndMinutes: mid, secondHalfStartMinutes: mid, from: 'midpoint' };
  }
  /* A schedule with no working day at all. Noon, so the form is still legal and
     the admin is not shown an error about a field they have not touched. */
  return { firstHalfEndMinutes: 12 * 60, secondHalfStartMinutes: 12 * 60, from: 'noon' };
}

/* THE SPLIT IN FORCE: the saved values, or the prefill while nothing is saved.
   Every reader of "where does the day divide" comes through here, so the screen
   that shows the times and the row that snapshots them cannot differ. */
function split({ settings = cache, schedule = workSchedule.current() } = {}) {
  const saved = Number.isFinite(settings.firstHalfEndMinutes)
    && Number.isFinite(settings.secondHalfStartMinutes);
  if (saved) {
    return {
      firstHalfEndMinutes: settings.firstHalfEndMinutes,
      secondHalfStartMinutes: settings.secondHalfStartMinutes,
      from: 'saved',
    };
  }
  return prefill({ schedule });
}

/* THE WINDOW A PORTION COVERS, in minutes past midnight, from a given split.
 * The single definition — the snapshot written on a row and the times shown in
 * the Leave menu are both this function, so a menu that says "until 13:00"
 * cannot produce a row that means something else. */
function windowFor(portion, { firstHalfEndMinutes, secondHalfStartMinutes }) {
  if (portion === 'first_half') return { start: DAY_START, end: Number(firstHalfEndMinutes) };
  if (portion === 'second_half') return { start: Number(secondHalfStartMinutes), end: DAY_END };
  /* Full day, and idle, are the whole calendar date — stored as NULL rather
     than as 0..1440 so that "no window" is one value and not two. */
  return null;
}

/* Minutes past midnight as a wall clock. One formatter for the validator's
   sentences, the audit line, the API's labels and the Leave menu. */
function clock(minutes) {
  const m = Math.max(0, Math.round(Number(minutes) || 0));
  return `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/* Accepts HH:MM (what <input type="time"> sends) or minutes past midnight (what
   the column holds). Both, for the same reason reminder-settings does it: the
   control a person should get for a time of day is a time input, and the column
   has one meaning. */
function readClock(raw) {
  const text = String(raw === null || raw === undefined ? '' : raw).trim();
  const hhmm = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (hhmm) {
    const h = Number(hhmm[1]);
    const m = Number(hhmm[2]);
    if (h > 23 || m > 59) return null;
    return h * 60 + m;
  }
  const n = Number(text);
  if (!Number.isInteger(n) || n < 0 || n >= MINUTES_PER_DAY) return null;
  return n;
}

/* ---------------------------------------------------------------------------
 * VALIDATION, and it returns every error rather than the first: the group saves
 * three fields at once and a form that corrects one mistake per round trip is a
 * form people give up on.
 *
 * THE GAP WARNING IS NOT AN ERROR. "First half ends at 12:00, second half
 * starts at 15:00" leaves three hours that belong to neither half and therefore
 * count as ordinary working time on BOTH half-days. That is a legitimate thing
 * for a studio to want and a surprising thing to do by accident, so it is said
 * out loud and the save proceeds. Blocking it would be this code deciding a
 * studio's hours for it.
 */
function validate(input = {}, { existing = cache, schedule = workSchedule.current() } = {}) {
  const errors = [];
  const warnings = [];
  const pick = (key) => (input[key] === undefined ? existing[key] : input[key]);

  const raw = pick('enabled');
  const enabled = raw === true || raw === 'true' || raw === 1 || raw === '1';

  const base = split({ settings: existing, schedule });
  const readOne = (key, label, fallback) => {
    const value = pick(key);
    if (value === undefined || value === null || value === '') return fallback;
    const n = readClock(value);
    if (n === null) {
      errors.push({ field: key, message: `${label} is a time of day, as HH:MM.` });
      return fallback;
    }
    return n;
  };
  const firstHalfEndMinutes = readOne('firstHalfEndMinutes', 'First Half ends at', base.firstHalfEndMinutes);
  const secondHalfStartMinutes = readOne('secondHalfStartMinutes', 'Second Half starts at', base.secondHalfStartMinutes);

  /* ---- Vacation mode ----
   *
   * THE DEPENDENCY IS REFUSED HERE, which is what makes it a rule. Enabling
   * Vacation mode while Leave & Idle is off would create a feature whose days
   * cannot be created: a vacation materialises leave rows, and the marking path
   * answers 409 feature_disabled while the first switch is off. So the save is
   * rejected with the reason rather than accepted into an unusable state. */
  const bool = (key) => {
    const v = pick(key);
    return v === true || v === 'true' || v === 1 || v === '1';
  };
  const vacationEnabledNext = bool('vacationEnabled');
  if (vacationEnabledNext && !enabled) {
    errors.push({
      field: 'vacationEnabled',
      message: 'Vacation mode needs Leave, Idle & On Site switched on — a vacation is made of leave days.',
    });
  }
  const vacationRequireApproval = bool('vacationRequireApproval');
  const vacationEmailEnabled = bool('vacationEmailEnabled');
  const vacationAutoTimesheet = bool('vacationAutoTimesheet');
  const autoTimesheetMarks = bool('autoTimesheetMarks');
  const vacationStopTimers = bool('vacationStopTimers');

  const readCount = (key, label, fallback, floor, ceiling) => {
    const v = pick(key);
    if (v === undefined || v === null || v === '') return fallback;
    const n = Number(v);
    if (!Number.isInteger(n)) {
      errors.push({ field: key, message: `${label} is a whole number of days.` });
      return fallback;
    }
    if (n < floor || n > ceiling) {
      errors.push({ field: key, message: `${label} is between ${floor} and ${ceiling} days.` });
      return fallback;
    }
    return n;
  };
  const vacationMinNoticeDays = readCount('vacationMinNoticeDays', 'Minimum notice',
    existing.vacationMinNoticeDays, MIN_NOTICE_FLOOR, MAX_NOTICE);
  const vacationMaxRangeDays = readCount('vacationMaxRangeDays', 'Maximum range',
    existing.vacationMaxRangeDays, RANGE_FLOOR, RANGE_CEILING);
  /* PROMPT 78's CEILING, THROUGH THE SAME READER AND THE SAME BOUNDS as the
     vacation one above — 1 to 366 — so the two cannot come to disagree about
     what a legal number of days is, and so the refusal reads in the studio's
     own words rather than in a second validator's. */
  const markMaxRangeDays = readCount('markMaxRangeDays', 'Maximum days for Leave until / On Site until',
    existing.markMaxRangeDays, RANGE_FLOOR, RANGE_CEILING);
  if (vacationMaxRangeDays < vacationMinNoticeDays) {
    warnings.push('The maximum range is shorter than the notice period. That is allowed — '
      + 'they measure different things — but check it is what you meant.');
  }

  const open = Number(schedule.dayStart);
  const close = Number(schedule.dayEnd);
  const haveDay = Number.isFinite(open) && Number.isFinite(close) && close > open;

  /* BOTH INSIDE WORKING HOURS. A split outside them would divide a day at a
     moment the studio is shut, which makes one half the whole day and the other
     nothing — a Full Day wearing a half-day's name. */
  if (haveDay) {
    const inside = (n, key, label) => {
      if (errors.some((e) => e.field === key)) return;
      if (n < open || n > close) {
        errors.push({ field: key,
          message: `${label} must be inside working hours, ${clock(open)} to ${clock(close)}.` });
      }
    };
    inside(firstHalfEndMinutes, 'firstHalfEndMinutes', 'First Half ends at');
    inside(secondHalfStartMinutes, 'secondHalfStartMinutes', 'Second Half starts at');
  }

  /* THE ORDER. Second half may start exactly where the first ended — that is a
     studio with no break at the split — but never before it, which would make
     the two halves overlap and count an hour as absent twice. */
  if (!errors.length && secondHalfStartMinutes < firstHalfEndMinutes) {
    errors.push({ field: 'secondHalfStartMinutes',
      message: `Second Half starts at ${clock(secondHalfStartMinutes)}, which is before First Half `
        + `ends at ${clock(firstHalfEndMinutes)}. The second half cannot begin before the first ends.` });
  }

  /* THE GAP, measured against the studio's own breaks rather than against the
     clock: an hour of lunch between the two halves is the normal case and is
     not worth a warning; an hour of WORKING time between them is. */
  if (!errors.length && secondHalfStartMinutes > firstHalfEndMinutes) {
    const breaks = workSchedule.breakWindows(schedule);
    let covered = 0;
    for (const w of breaks) {
      const from = Math.max(firstHalfEndMinutes, Number(w.start));
      const to = Math.min(secondHalfStartMinutes, Number(w.end));
      if (to > from) covered += to - from;
    }
    const gap = secondHalfStartMinutes - firstHalfEndMinutes;
    if (gap - covered > 0) {
      warnings.push({ field: 'secondHalfStartMinutes',
        message: `Time between ${clock(firstHalfEndMinutes)} and ${clock(secondHalfStartMinutes)} `
          + 'counts as normal working time on half-day leave.' });
    }
  }

  if (errors.length) return { ok: false, errors, warnings };
  return {
    ok: true,
    errors: [],
    warnings,
    value: {
      enabled, firstHalfEndMinutes, secondHalfStartMinutes,
      vacationEnabled: vacationEnabledNext,
      vacationRequireApproval, vacationMinNoticeDays, vacationMaxRangeDays, vacationEmailEnabled,
      vacationAutoTimesheet,
      autoTimesheetMarks, markMaxRangeDays,
      vacationStopTimers,
    },
  };
}

/* THE CLAUSES, AS A LIST, AND WHY THIS IS A LIST AND NOT A STRING.
 *
 * describeChange() below diffs these position by position, so every toggle has
 * to be a clause here or it moves silently — that is what makes "every toggle
 * writes an audit line" true rather than aspirational.
 *
 * IT USED TO JOIN THEM AND SPLIT THEM BACK ON ', ' AND THAT WAS A TRAP. The
 * moment a clause contained a comma of its own — "Leave, Idle & Onsight on",
 * which is the switch's own label — one clause became two, every later clause
 * shifted by one position, and the diff reported changes to settings nobody had
 * touched. Measured: the audit line read "Idle & Onsight OFF → Idle & Onsight
 * on" with the word "Leave" silently dropped. So the list is the
 * representation and the joined string is only ever for display.
 */
const clauses = (s, { schedule = workSchedule.current() } = {}) => {
  const sp = split({ settings: s, schedule });
  return [
    `Leave, Idle & On Site ${s.enabled ? 'on' : 'OFF'}`,
    `first half ends ${clock(sp.firstHalfEndMinutes)}`,
    `second half starts ${clock(sp.secondHalfStartMinutes)}`,
    `Vacation mode ${s.vacationEnabled ? 'on' : 'OFF'}`,
    `vacation approval ${s.vacationRequireApproval ? 'required' : 'not required'}`,
    `notice ${Number(s.vacationMinNoticeDays) || DEFAULTS.vacationMinNoticeDays} day(s)`,
    `longest range ${Number(s.vacationMaxRangeDays) || DEFAULTS.vacationMaxRangeDays} day(s)`,
    `vacation email ${s.vacationEmailEnabled ? 'on' : 'off'}`,
    `vacation timesheet fill ${s.vacationAutoTimesheet ? 'on' : 'off'}`,
    `marked leave/On Site timesheet fill ${s.autoTimesheetMarks ? 'on' : 'off'}`,
    `longest marked range ${Number(s.markMaxRangeDays) || DEFAULTS.markMaxRangeDays} day(s)`,
    `vacation stops timers ${s.vacationStopTimers ? 'on' : 'OFF'}`,
  ];
};

const summarise = (s, options = {}) => clauses(s, options).join('; ');

/* Only the clauses that moved — the same rule, and the same reason, as
   reminder-settings.describeChange: activity_log.summary is VARCHAR(500) and a
   line that stops mid-word is worse than one that says what changed. */
function describeChange(before, after, { schedule = workSchedule.current() } = {}) {
  const was = clauses(before, { schedule });
  const now = clauses(after, { schedule });
  const moved = [];
  for (let i = 0; i < Math.max(was.length, now.length); i += 1) {
    if (was[i] !== now[i]) moved.push(`${was[i]} → ${now[i]}`);
  }
  if (!moved.length) return 'Saved the Leave settings with no change';
  const line = `Changed the Leave settings: ${moved.join('; ')}`;
  return line.length <= 480 ? line : `${line.slice(0, 460)}… (${moved.length} settings changed)`;
}

/* ---------------------------------------------------------------------------
 * SAVING, AND THE RE-SNAPSHOT THAT GOES WITH IT.
 *
 * Moving the split must not move a half-day that has already happened, and must
 * not move today's either — somebody marked on first-half leave this morning
 * worked their afternoon against the window they were told about. So the
 * re-snapshot touches ACTIVE half-day rows dated STRICTLY AFTER today and
 * nothing else. Prompt 49's planned leaves are exactly those rows, which is why
 * this is written now rather than when they arrive.
 *
 * The UPDATE is the whole re-snapshot: one statement over a handful of rows,
 * inside the same call that changed the setting, so there is no window in which
 * the setting and the future rows disagree.
 */
async function save(db, input, userId, { schedule = workSchedule.current(), today = null } = {}) {
  const checked = validate(input || {}, { schedule });
  if (!checked.ok) return { ok: false, status: 422, errors: checked.errors, warnings: checked.warnings };
  const before = current();
  const v = checked.value;
  await db.query(
    `INSERT INTO leave_settings
       (id, enabled, first_half_end_minutes, second_half_start_minutes, updated_by,
        vacation_enabled, vacation_require_approval, vacation_min_notice_days,
        vacation_max_range_days, vacation_email_enabled, vacation_stop_timers,
        vacation_auto_timesheet, auto_timesheet_marks, mark_max_range_days)
     VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON DUPLICATE KEY UPDATE
       enabled = $1, first_half_end_minutes = $2, second_half_start_minutes = $3, updated_by = $4,
       vacation_enabled = $5, vacation_require_approval = $6, vacation_min_notice_days = $7,
       vacation_max_range_days = $8, vacation_email_enabled = $9, vacation_stop_timers = $10,
       vacation_auto_timesheet = $11, auto_timesheet_marks = $12, mark_max_range_days = $13`,
    [v.enabled ? 1 : 0, v.firstHalfEndMinutes, v.secondHalfStartMinutes, userId || null,
      v.vacationEnabled ? 1 : 0, v.vacationRequireApproval ? 1 : 0,
      v.vacationMinNoticeDays, v.vacationMaxRangeDays, v.vacationEmailEnabled ? 1 : 0,
      v.vacationStopTimers ? 1 : 0, v.vacationAutoTimesheet ? 1 : 0,
      v.autoTimesheetMarks ? 1 : 0, v.markMaxRangeDays]
  ).catch(async (err) => {
    /* AN UNMIGRATED TABLE STILL SAVES THE COLUMNS IT HAS. A deployment
       part-way through its migration must not lose the ability to change the
       half-day split, and the vacation columns it has not got yet cannot be
       set from a screen that cannot show them either.

       THREE WIDTHS, NOT TWO, AND THE MIDDLE ONE IS WHY. Before the timer switch
       existed this fell straight from "all the vacation columns" to "the three
       original ones" — which was right when there was one vacation migration,
       and became wrong the moment there were two: a deployment missing only
       vacation_stop_timers would have dropped the approval setting, the notice
       period and the range on the floor on its way past. Each step gives up
       exactly the columns the error says are missing, and no more. */
    if (!/Unknown column/i.test((err && (err.sqlMessage || err.message)) || '')) throw err;
    await db.query(
      `INSERT INTO leave_settings
         (id, enabled, first_half_end_minutes, second_half_start_minutes, updated_by,
          vacation_enabled, vacation_require_approval, vacation_min_notice_days,
          vacation_max_range_days, vacation_email_enabled)
       VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON DUPLICATE KEY UPDATE
         enabled = $1, first_half_end_minutes = $2, second_half_start_minutes = $3, updated_by = $4,
         vacation_enabled = $5, vacation_require_approval = $6, vacation_min_notice_days = $7,
         vacation_max_range_days = $8, vacation_email_enabled = $9`,
      [v.enabled ? 1 : 0, v.firstHalfEndMinutes, v.secondHalfStartMinutes, userId || null,
        v.vacationEnabled ? 1 : 0, v.vacationRequireApproval ? 1 : 0,
        v.vacationMinNoticeDays, v.vacationMaxRangeDays, v.vacationEmailEnabled ? 1 : 0]
    ).catch(async (err2) => {
      if (!/Unknown column/i.test((err2 && (err2.sqlMessage || err2.message)) || '')) throw err2;
      await db.query(
      `INSERT INTO leave_settings
         (id, enabled, first_half_end_minutes, second_half_start_minutes, updated_by)
       VALUES (1, $1, $2, $3, $4)
       ON DUPLICATE KEY UPDATE
           enabled = $1, first_half_end_minutes = $2, second_half_start_minutes = $3, updated_by = $4`,
        [v.enabled ? 1 : 0, v.firstHalfEndMinutes, v.secondHalfStartMinutes, userId || null]
      );
    });
  });

  const day = today || require('./timesheet-gate').istDate();
  let resnapshotted = 0;
  if (before.firstHalfEndMinutes !== v.firstHalfEndMinutes
      || before.secondHalfStartMinutes !== v.secondHalfStartMinutes) {
    const { result } = await db.query(
      `UPDATE user_day_status
          SET window_start_time = CASE \`portion\` WHEN 'first_half' THEN 0 ELSE $1 END,
              window_end_time   = CASE \`portion\` WHEN 'first_half' THEN $2 ELSE ${DAY_END} END
        WHERE cleared_at IS NULL AND kind = 'leave'
          AND \`portion\` IN ('first_half', 'second_half')
          AND \`date\` > $3`,
      [v.secondHalfStartMinutes, v.firstHalfEndMinutes, day]
    ).catch(() => ({ result: { affectedRows: 0 } }));
    resnapshotted = Number((result && result.affectedRows) || 0);
  }

  await load(db);

  /* TURNING APPROVAL OFF ACTIVATES WHAT WAS WAITING FOR IT.
   *
   * AFTER load(), deliberately: materialise() asks this module whether vacation
   * mode is on, and it must get the saved answer rather than the one being
   * replaced.
   *
   * REQUIRED LAZILY because src/vacation.js requires this file — it asks for the
   * notice period and the approval option — so a top-level require here would
   * be a cycle. The same lazy-require this file already uses for
   * timesheet-gate, for the same reason.
   *
   * ONE DIRECTION ONLY. Turning approval ON leaves live vacations live: it
   * governs what happens to new bookings, and un-approving somebody's holiday
   * because an admin changed a policy would clear the days under a person who
   * may already be away. */
  let activated = { activated: [], skippedPast: [] };
  if (before.vacationRequireApproval && !v.vacationRequireApproval) {
    activated = await require('./vacation')
      .activatePending(db, { actor: userId ? { id: userId } : null, today: day })
      .catch(() => ({ activated: [], skippedPast: [] }));
  }

  return {
    ok: true,
    before,
    settings: current(),
    warnings: checked.warnings,
    resnapshotted,
    activated: activated.activated,
    activationSkippedPast: activated.skippedPast,
  };
}

module.exports = {
  DEFAULTS, MINUTES_PER_DAY, DAY_START, DAY_END,
  clauses,
  MIN_NOTICE_FLOOR, MAX_NOTICE, RANGE_FLOOR, RANGE_CEILING,
  load, isLoaded, current, leaveIdleEnabled,
  vacationEnabled, vacationApprovalRequired, vacationEmailEnabled, vacationStopTimers,
  minNoticeDays, maxRangeDays,
  autoTimesheetMarks, markMaxRangeDays,
  prefill, split, windowFor, clock, readClock,
  validate, save, summarise, describeChange,
};
