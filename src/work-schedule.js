// What a full working day is.
//
// Nothing in this app knew this before. There is no shift model, no roster, no
// capacity field and no calendar — the timer records how long work took and
// nothing recorded how long a day is supposed to be. The Idle Report needs both
// halves, so this is the second half.
//
// One row, id 1, the same shape as branding: it is a studio-wide setting
// changed a handful of times in the life of a deployment and read on every
// report, so it is mirrored in memory rather than queried per request.

const DEFAULTS = {
  // The studio's answer: an eight-hour day, Monday to Friday.
  hoursPerDay: 8,
  // 1 = Monday … 7 = Sunday, matching ISO. Stored as a sorted CSV.
  workingDays: [1, 2, 3, 4, 5],
  /* And when in the day that happens. Minutes past midnight, which is the same
     unit timesheet_entries stores a line in, and for the same reason: these are
     wall clock times in the studio, not instants, so there is no timezone in
     them and nothing to convert. 570 is half past nine to every reader on every
     machine.

     lunchStart/lunchEnd are null when the studio has no fixed break. */
  dayStart: 9 * 60 + 30,   // 09:30
  dayEnd: 19 * 60,         // 19:00
  lunchStart: 13 * 60,           // 13:00
  lunchEnd: 14 * 60,             // 14:00
  /* THE STUDIO HAS NOW NAMED ALL THREE, so all three are here.
     
     These two were deliberately null: lunch arrived with 13:00-14:00 because
     that was the studio's actual break, nobody had said when the other two
     were, and inventing them would have quietly subtracted half an hour a day
     from every person's tracked time in a deployment that never asked for it.
     The studio has since asked, in as many words, so the reason for the null
     has gone.
     
     The arithmetic is exact and worth checking rather than trusting: 09:30 to
     19:00 is 570 minutes, less 60 for lunch and 15 for each of these, leaves
     480 — an eight-hour day, which is the hoursPerDay above and the most the
     Time Sheet will take in a day. The window Settings will refuse is the one
     that leaves less than that, so this schedule sits exactly on the line it
     has to sit on. Widening a break without widening the day is refused, and
     that is the right refusal. */
  morningStart: 11 * 60,         // 11:00
  morningEnd: 11 * 60 + 15,      // 11:15
  eveningStart: 16 * 60,         // 16:00
  eveningEnd: 16 * 60 + 15,      // 16:15
};

/* The three breaks, as one list.
 *
 * Lunch was the only one, hard-coded through parsing, validation, saving and
 * display. Adding two more by copying that four times would have been four
 * places to keep in step; naming them once means the fourth break — if a studio
 * ever asks — is one row here.
 *
 * `key` prefixes the in-memory fields (lunchStart/lunchEnd) and `column`
 * prefixes the database ones (lunch_start_min/lunch_end_min). They differ only
 * in case convention, and both are spelled out rather than derived so a grep
 * for either finds this table. */
const BREAKS = [
  { key: 'morning', column: 'morning', label: 'Morning break' },
  { key: 'lunch',   column: 'lunch',   label: 'Lunch' },
  { key: 'evening', column: 'evening', label: 'Evening break' },
];
const startField = (b) => `${b.key}Start`;
const endField = (b) => `${b.key}End`;

/* The break windows that are actually set, as {start, end} minute pairs.
 *
 * The single place anything asks "when is this studio not working?". The idle
 * maths, the timesheet window and the Settings screen all read this rather than
 * each knowing which three pairs exist. Sorted, so a caller can walk them in
 * order without sorting again. */
function breakWindows(from = cache) {
  return BREAKS
    .map((b) => ({ label: b.label, key: b.key, start: from[startField(b)], end: from[endField(b)] }))
    .filter((w) => w.start !== null && w.start !== undefined
      && w.end !== null && w.end !== undefined && w.end > w.start)
    .sort((a, b) => a.start - b.start);
}

/* How many minutes of a day the studio is on a break. */
function breakMinutes(from = cache) {
  return breakWindows(from).reduce((total, w) => total + (w.end - w.start), 0);
}

/* The Time Sheet's cap on one day, which is not this setting and is deliberately
   not merged into it. hoursPerDay is what a full day is EXPECTED to be, and the
   Idle Report divides by it; this is the point past which a day is worth a
   second look. They are both eight, and they are not the same statement — a
   studio could expect eight and only want flagging above ten. Kept here so the
   window can be checked against it in one place. */
/* THE SOFT DAY CAP IS A SETTING NOW, and this is the default rather than the
   value. It is read through src/timesheet-settings.js at the moment it is
   needed — by timesheetWindow() below, and by the validator that refuses a
   recording window too short to hold a full timesheet day. Required lazily
   inside those two, not at the top of the file: timesheet-settings requires
   THIS module for that same validation, and a require up there would be a
   cycle. */
const TIMESHEET_MAX_HOURS = 8;
const timesheetMaxHours = () => {
  try {
    return require('./timesheet-settings').current().maxDayHours;
  } catch (err) {
    // A deployment whose settings row could not be read keeps the number the
    // constant always held, which is the studio's real answer.
    return TIMESHEET_MAX_HOURS;
  }
};

/* The studio is in India and the stored times have no timezone in them, so this
   is display only — see the note on current().timezone. */
const TIMEZONE_LABEL = 'IST';

// "09:30" | "9:30" | 570 -> 570. Anything else -> null.
function parseClock(value) {
  if (typeof value === 'number' && Number.isInteger(value)) {
    return value >= 0 && value <= 24 * 60 ? value : null;
  }
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h > 23 || m > 59) return null;
  return h * 60 + m;
}

// 570 -> "09:30". The only place minutes become something a person reads.
function clockLabel(minutes) {
  if (minutes === null || minutes === undefined) return '';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

const number = (value, fallback) =>
  (value === null || value === undefined ? fallback : Number(value));

let cache = { ...DEFAULTS };
let loaded = false;

const DAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function parseDays(text) {
  if (text === null || text === undefined || text === '') return [...DEFAULTS.workingDays];
  const days = String(text).split(',')
    .map((d) => Number(String(d).trim()))
    .filter((d) => Number.isInteger(d) && d >= 1 && d <= 7);
  return [...new Set(days)].sort((a, b) => a - b);
}

async function load(db) {
  /* The window columns arrived after the table did, so this selects * and reads
     what is there. A deployment mid-upgrade — the table created, the columns
     not yet added — falls back to the defaults rather than throwing, which is
     the difference between a slow restart and a broken one. */
  const { rows } = await db.query('SELECT * FROM work_schedule WHERE id = 1')
    .catch(() => ({ rows: [] }));
  const row = rows[0] || {};
  const has = (key) => row[key] !== null && row[key] !== undefined;
  cache = {
    hoursPerDay: has('hours_per_day') ? Number(row.hours_per_day) : DEFAULTS.hoursPerDay,
    workingDays: rows.length ? parseDays(row.working_days) : [...DEFAULTS.workingDays],
    dayStart: has('day_start_min') ? Number(row.day_start_min) : DEFAULTS.dayStart,
    dayEnd: has('day_end_min') ? Number(row.day_end_min) : DEFAULTS.dayEnd,
    // Null is a real value here — it means no fixed lunch break — so it is only
    // replaced by the default when the column itself is missing.
    lunchStart: 'lunch_start_min' in row ? numberOrNull(row.lunch_start_min) : DEFAULTS.lunchStart,
    lunchEnd: 'lunch_end_min' in row ? numberOrNull(row.lunch_end_min) : DEFAULTS.lunchEnd,
    /* Same guard as the lunch pair above: these columns arrived after the table
       did, so a process running new code against a database that has not been
       migrated yet reads the default rather than throwing. */
    morningStart: 'morning_start_min' in row ? numberOrNull(row.morning_start_min) : DEFAULTS.morningStart,
    morningEnd: 'morning_end_min' in row ? numberOrNull(row.morning_end_min) : DEFAULTS.morningEnd,
    eveningStart: 'evening_start_min' in row ? numberOrNull(row.evening_start_min) : DEFAULTS.eveningStart,
    eveningEnd: 'evening_end_min' in row ? numberOrNull(row.evening_end_min) : DEFAULTS.eveningEnd,
  };
  loaded = true;
  return cache;
}

const numberOrNull = (v) => (v === null || v === undefined ? null : Number(v));

/* The named windows, if the studio has any.
 *
 * REQUIRED LAZILY, and that is not an accident. src/recording-hours.js is the
 * newer, wider form of this setting and reads nothing from here; requiring it
 * at the top of this file would make the pair circular the first time anything
 * in it wanted a clock parser. Asked for at call time, the dependency runs one
 * way.
 *
 * Null means no row has ever been written — a deployment that has not run the
 * seed — and the legacy dayStart/dayEnd/breaks below stay in force. Once there
 * are rows, they ARE the schedule: see the note on spansOn in
 * src/working-time.js. */
function namedEntries() {
  try {
    return extendedForEvening(require('./recording-hours').entriesForSchedule());
  } catch (err) {
    return null;
  }
}

/* THE EVENING RULE HAS TO REACH THE NAMED WINDOWS TOO (Prompt 90).
 *
 * This is the fix for a defect that made the whole rule inert, and the way it
 * hid is worth writing down. recordingEndFor() below extends `dayEnd` from the
 * studio's 19:00 to the rule's 20:00, and every screen duly reported 20:00 —
 * but src/working-time.js's spansOn() prefers `entries` over the four time
 * pairs WHENEVER it is an array, and `entries` still ended at 19:00. So the
 * clock went on stopping at seven while the setting said eight, and a timer
 * running 18:30 to 19:45 was credited 30 minutes with the rule armed and
 * presence recorded, exactly as it would have been with the rule off. Both
 * figures looked plausible; only comparing them against a hand-worked answer
 * showed it. Any migrated deployment has seeded windows, so this was not an
 * edge case — it was every studio.
 *
 * WHICH WINDOWS MOVE. Only the ones that END at the studio's day end, and only
 * recording windows. A lunch blackout is not a day end, and a Saturday that
 * stops at five o'clock keeps its own shape rather than gaining an evening the
 * studio never asked about — the rule lengthens the normal end of the day, not
 * every day's end. A window declared as crossing midnight is left alone, since
 * "later than its end" is not a statement with one meaning there.
 *
 * Applied in namedEntries(), which is the ONE place both current() and
 * trackingWindow() read, because two functions publishing the studio's hours
 * differently is exactly how a screen ends up disagreeing with the clock.
 */
const EVENING_WEEKDAYS = [1, 2, 3, 4, 5];
const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];

/* Which weekdays does this entry cover? An absent or empty day list means every
   day, which is what the table stores by default — the same reading
   working-time.js's appliesOn() uses, and it has to be the same or a window
   would be extended on a day the clock does not open it on. */
function daysOf(entry) {
  const days = entry.daysOfWeek;
  return Array.isArray(days) && days.length ? days : EVERY_DAY;
}

function extendedForEvening(entries) {
  if (!Array.isArray(entries) || !entries.length) return entries;
  let end = null;
  try {
    const presence = require('./presence-settings');
    /* The same gate as recordingEndFor() below, and it has to be the same one:
       a day whose `dayEnd` said 20:00 while its named windows still ended at
       19:00 is exactly the defect Prompt 90 shipped with. */
    if (!presence.dayEndEffectiveAt()) return entries;
    end = Number(presence.current().dayEndMin);
  } catch { return entries; }
  if (!Number.isInteger(end)) return entries;

  const movable = (e) => e.type === 'recording' && e.enabled !== false && !e.spansMidnight;

  /* The latest recording end on each weekday, asked day by day rather than once
     across the studio. A single global maximum was the earlier reading, and it
     left exactly the day the owner asked about standing: a Friday window ending
     at 19:00 beside a Monday-to-Thursday one ending at 20:00 is not the
     maximum, so it was skipped and Friday went on closing an hour early while
     every other weekday moved. */
  const lastEnd = new Map();
  for (const d of EVENING_WEEKDAYS) {
    const ends = entries.filter((e) => movable(e) && daysOf(e).includes(d))
      .map((e) => Number(e.end))
      .filter((v) => Number.isFinite(v));
    if (ends.length) lastEnd.set(d, Math.max(...ends));
  }

  const out = [];
  let moved = false;
  for (const e of entries) {
    /* The weekdays on which THIS window is the last one of the day and the day
       is short. Only those move: a studio recording 09:30-13:00 and 14:00-19:00
       gains its evening on the afternoon window, not on the morning one. */
    const targets = movable(e)
      ? daysOf(e).filter((d) => lastEnd.has(d) && lastEnd.get(d) === Number(e.end) && lastEnd.get(d) < end)
      : [];
    if (!targets.length) { out.push(e); continue; }
    moved = true;

    const rest = daysOf(e).filter((d) => !targets.includes(d));
    if (!rest.length) { out.push({ ...e, end }); continue; }
    /* SPLIT, rather than move the window wholesale. A window covering Monday to
       Saturday that is the last of the day on both gains an evening on the five
       weekdays the rule names and keeps its own shape on the Saturday, which is
       the promise the rule makes: it lengthens the normal end of the working
       week, not every day the studio happens to open. */
    out.push({ ...e, daysOfWeek: targets, end });
    out.push({ ...e, daysOfWeek: rest });
  }
  return moved ? out : entries;
}

/* The days the studio has declared shut, for working-time.js.
 *
 * Required lazily and swallowed on failure for the same reason namedEntries
 * above is: a deployment whose studio_holidays table could not be created must
 * still keep a clock, and the honest answer for it is "no holidays" rather than
 * a request that throws. An empty set is also exactly what a studio that has
 * entered none has, so the degraded case and the ordinary one are the same
 * code path rather than two.
 *
 * ALWAYS PRESENT, never left off the way `entries` is. `entries` absent means
 * "use the legacy four time pairs", which is a real second meaning; a holiday
 * list absent would mean nothing but "none", and an optional field that is
 * usually there is how a reader ends up forgetting to pass it.
 *
 * AND ALWAYS A SORTED ARRAY, not the Set src/holidays.js keeps. current() is
 * returned to the browser by GET /api/branding/schedule and sits inside the
 * Idle Report's payload, and a Set serialises to `{}` — so a Set here would
 * reach every screen as an empty object that read as "no holidays" while the
 * clock knew better. One shape for both readers rather than a Set for the
 * timer and an array for the page: the few string comparisons that costs are
 * bounded by a handful of rows a year, and two shapes of one field is how the
 * hot one ends up being the one nobody tested. */
function closedDates() {
  try {
    return [...require('./holidays').dates()].sort();
  } catch (err) {
    return [];
  }
}

/* The named windows, expressed in the old form's vocabulary.
 *
 * WHY BOTHER, when working-time.js reads `entries` directly and gets the exact
 * answer. Because a dozen readers do not: the Idle Report divides by a day
 * length, the Time Sheet draws a form between two clock times, team capacity
 * counts working days, and the Settings screen prints "09:30–19:00, Mon–Fri".
 * Each of those wants one number, and rewriting all of them to reason about an
 * arbitrary set of windows would be a much larger change than the setting
 * deserves — and a worse one, because most of those screens genuinely do want
 * the summary rather than the detail.
 *
 * So the windows are reduced to the shape those readers already speak: the
 * earliest start, the latest end, the days anything records at all, and the
 * gaps in the longest day as "breaks". It is a SUMMARY and is allowed to lose
 * detail — a Saturday half day shows up in workingDays but not in dayStart —
 * and nothing that decides whether a second counts reads it, because
 * trackingWindow() hands working-time.js the entries themselves alongside.
 */
function derivedFromEntries(entries) {
  const workingTime = require('./working-time');
  const byDow = new Map();
  for (let d = 0; d < 7; d += 1) {
    byDow.set(workingTime.dowOf(d), workingTime.spansFromEntries(d, entries));
  }
  const workingDays = [...byDow.entries()]
    .filter(([, spans]) => spans.length)
    .map(([dow]) => dow)
    .sort((a, b) => a - b);
  if (!workingDays.length) {
    return { workingDays: [], dayStart: 0, dayEnd: 0, breaks: [] };
  }
  const all = [...byDow.values()].flat();
  const dayStart = Math.min(...all.map(([from]) => from));
  const dayEnd = Math.max(...all.map(([, to]) => to));

  /* The gaps of the LONGEST day, which is the day the old form described. A
     studio whose Saturday is shorter does not thereby gain a break on it. */
  let longest = [];
  let most = -1;
  for (const spans of byDow.values()) {
    const total = spans.reduce((sum, [a, b]) => sum + (b - a), 0);
    if (total > most) { most = total; longest = spans; }
  }
  /* Each gap takes the name of the blackout that made it, so "Lunch" is still
     called Lunch on every screen that lists the studio's breaks. A gap no
     single window accounts for — two overlapping blackouts, say — keeps the
     generic name rather than claiming to be one of them. */
  const breaks = [];
  for (let i = 1; i < longest.length; i += 1) {
    const start = longest[i - 1][1];
    const end = longest[i][0];
    const named = entries.filter((e) => e.type === 'non_recording' && e.enabled !== false
      && !e.spansMidnight && Number(e.start) <= start && Number(e.end) >= end && e.label);
    breaks.push({
      label: named.length === 1 ? named[0].label : 'Non-recording',
      key: `gap${i}`, start, end,
    });
  }
  return { workingDays, dayStart, dayEnd, breaks };
}

/* Named, so the summary above is computed once per call rather than once per
   field that wants a piece of it. */
function shapeOf(entries) {
  return entries ? derivedFromEntries(entries) : null;
}

function current() {
  const entries = namedEntries();
  const shaped = shapeOf(entries);
  return {
    ...cache,
    /* The one line that makes the named windows the studio's real schedule.
       Everything that decides whether a second counts — the pause sweep, the
       automatic resume, Time Spent, the Idle Report, the Time Sheet's window
       and both P&L tabs — reads this object and hands it to
       src/working-time.js, which prefers `entries` over the four time pairs
       whenever it is an array. Left off entirely when there are none, so the
       old shape is what an unmigrated deployment still gets. */
    ...(entries ? { entries } : {}),
    /* The derived summary wins over the stored pairs whenever windows are in
       force, so no screen can show hours the clock is not keeping. */
    ...(shaped ? {
      workingDays: shaped.workingDays, dayStart: shaped.dayStart, dayEnd: shaped.dayEnd,
    } : {}),
    workingDayNames: (shaped ? shaped.workingDays : cache.workingDays).map((d) => DAY_NAMES[d]),
    // The same numbers as labels, so no screen and no export formats a clock
    // for itself.
    dayStartLabel: clockLabel(shaped ? shaped.dayStart : cache.dayStart),
    dayEndLabel: clockLabel(shaped ? shaped.dayEnd : cache.dayEnd),
    lunchStartLabel: clockLabel(cache.lunchStart),
    lunchEndLabel: clockLabel(cache.lunchEnd),
    hasLunch: cache.lunchStart !== null && cache.lunchEnd !== null,
    morningStartLabel: clockLabel(cache.morningStart),
    morningEndLabel: clockLabel(cache.morningEnd),
    eveningStartLabel: clockLabel(cache.eveningStart),
    eveningEndLabel: clockLabel(cache.eveningEnd),
    /* The set that is actually configured, already labelled and sorted, so the
       Settings screen and the Idle Report read the same list rather than each
       working out which of the three pairs are in use. */
    breaks: (shaped ? shaped.breaks : breakWindows()).map((w) => ({
      ...w, startLabel: clockLabel(w.start), endLabel: clockLabel(w.end),
      minutes: w.end - w.start,
    })),
    breakMinutes: (shaped ? shaped.breaks : breakWindows())
      .reduce((total, w) => total + (w.end - w.start), 0),
    maxHours: timesheetMaxHours(),
    /* The days the studio is shut, which are part of the schedule and not a
       footnote to it. Here as well as on trackingWindow() below because the
       readers split between the two: the timer reads trackingWindow, while the
       Idle Report and the Admin Dashboard's capacity panel read this one and
       have to measure available time against the same closed days the clock
       keeps. A figure that expected eight hours on a day no timer could run is
       the half-migrated shape this is placed here to avoid. */
    holidays: closedDates(),
    /* A label, not a conversion. The times above are minutes past midnight with
       no timezone in them, so this says which clock a reader should picture and
       changes nothing if it is edited. Kept here so the Settings screen and the
       Time Sheet say the same word. */
    timezone: TIMEZONE_LABEL,
    defaults: { ...DEFAULTS },
  };
}

/* The shape src/timesheets.js checks a line against.
 *
 * A plain object rather than the module itself, so the timesheet arithmetic
 * stays a pure function of its inputs and can be unit-tested without a
 * database, and so there is exactly one translation between "the setting" and
 * "the rule". */
function timesheetWindow() {
  const shaped = shapeOf(namedEntries());
  return {
    dayStart: shaped ? shaped.dayStart : cache.dayStart,
    dayEnd: shaped ? shaped.dayEnd : cache.dayEnd,
    lunchStart: cache.lunchStart,
    lunchEnd: cache.lunchEnd,
    /* All three, for anything computing how much of a day is workable. Lunch
       stays named separately above because src/timesheets.js already reads it
       by name and this is not the change to rewrite that. */
    breaks: shaped ? shaped.breaks : breakWindows(),
    breakMinutes: (shaped ? shaped.breaks : breakWindows())
      .reduce((total, w) => total + (w.end - w.start), 0),
    maxHours: timesheetMaxHours(),
    timezone: TIMEZONE_LABEL,
  };
}

/* The shape src/working-time.js intersects a work session against.
 *
 * The same translation timesheetWindow() does, for the other reader — and it
 * exists for the same reason: one place where "the setting" becomes "the rule",
 * so the Time Sheet and the timer cannot end up disagreeing about when the
 * studio is open.
 *
 * WORKING DAYS ARE IN THIS ONE AND NOT THE OTHER, and that is not an oversight.
 * A timesheet line is filed against a day somebody names, so which days the
 * studio works is the filer's business; a timer runs through the night and the
 * weekend whether anybody meant it to, so the tracker has to know which of the
 * days it crossed count. Same setting, read by both, asked differently.
 */
/* THE EVENING RULE'S END OF DAY, APPLIED HERE AND NOWHERE ELSE (Prompt 90).
 *
 * The studio's recording day ends at 19:00 (day_end_min, 1140). The longer day
 * moves that to 20:00 so a timer can run into the last hour — from the
 * effective-from DATE, and from the date alone (Prompt 92). Which is a change
 * worth stating against what this comment used to say: it said the move lasted
 * only while the evening rule was in force, and warned that a plain 1200 in
 * work_schedule would "quietly credit an extra unconditional hour to
 * everybody". That warning is now the documented consequence rather than a
 * danger averted. With the date set and the presence switch off, 19:00 to 20:00
 * counts for everyone with a timer running.
 *
 * It is written down here, in the Settings screen and in the README because it
 * is the one way this can surprise an owner. The reason it is nevertheless
 * right: the studio works until eight whether or not anybody is checking who is
 * at their desk, and Prompt 92's personal daily stop needs the longer day to
 * have anything to stop inside. The two settings belong on from the same date,
 * and the screen says so.
 *
 * So it is an override on the one object the clock already reads, rather than a
 * second place to ask when the day ends. isRecording(), stopsAt(), resumesAt(),
 * the pause sweep and the overnight resume all take their answer from
 * trackingWindow(), so they move together or not at all.
 *
 * NOT ON timesheetWindow(), WHICH RETURNS THE SAME FIELD TWENTY LINES UP. The
 * Time Sheet is hand-entered hours measured against a required figure, and
 * stretching its window to 20:00 would let somebody file an hour nobody
 * recorded. Prompt 85's measure switch is deliberately kept off the Time Sheet
 * for the same reason; this is the same line in the same place.
 *
 * NAMED RECORDING WINDOWS ARE MOVED TOO, by extendedForEvening() above, and
 * this paragraph used to say the opposite. It claimed a studio with named
 * windows had to extend its last window by hand, because spansOn() builds the
 * day from `entries` and never reads dayEnd — all true, and the conclusion
 * drawn from it was that an override here would do nothing for such a studio,
 * so it should not try. What the reasoning missed is that the migration seeds
 * named windows for EVERY studio, so "such a studio" was all of them, and the
 * setting moved a number the clock did not read. The two functions now move the
 * same day end from the same gate; see the note on extendedForEvening().
 *
 * REQUIRED LAZILY because src/presence-settings.js is a settings mirror like
 * this one and the two load in an order this module does not choose. */
function recordingEndFor(dayEnd) {
  try {
    const presence = require('./presence-settings');
    /* THE DATE, NOT THE SWITCH (Prompt 92). The longer recording day is a
       schedule fact that both the evening rule and the personal daily stop are
       built on; `enabled` governs only whether the evening is presence-gated.
       See dayEndEffectiveAt() for why the two are separate. */
    if (!presence.dayEndEffectiveAt()) return dayEnd;
    const end = Number(presence.current().dayEndMin);
    /* NEVER SHORTENS THE DAY. The rule exists to let the evening be recorded
       conditionally, not to stop recording earlier than the studio asked for. */
    return Number.isInteger(end) && end > dayEnd ? end : dayEnd;
  } catch { return dayEnd; }
}

function trackingWindow() {
  const entries = namedEntries();
  const shaped = shapeOf(entries);
  return {
    workingDays: [...(shaped ? shaped.workingDays : cache.workingDays)],
    dayStart: shaped ? shaped.dayStart : cache.dayStart,
    dayEnd: recordingEndFor(shaped ? shaped.dayEnd : cache.dayEnd),
    breaks: shaped ? shaped.breaks : breakWindows(),
    /* THE OTHER LINE THE TIMER ITSELF READS, beside `entries` below and for the
       same reason. src/working-time.js hands back no spans at all for a day in
       this set, so this is what stops the clock on a holiday, refuses Accept
       and Start, and keeps the overnight resume from opening a session on a day
       the studio is shut. Omitting it here while current() carried it would be
       a screen that knew about a holiday and a clock that did not. */
    holidays: closedDates(),
    timezone: TIMEZONE_LABEL,
    /* THE LINE THE TIMER ITSELF READS. src/work-log.js takes its whole picture
       of the studio's clock from this object — the pause sweep, the automatic
       resume and the seconds every session is credited with — so the named
       windows have to arrive here and not only on current(). Kept in step with
       it deliberately: two functions publishing the same setting differently is
       exactly how a screen ends up disagreeing with the clock. */
    ...(entries ? { entries } : {}),
  };
}

/* The stored row, with nothing derived from the named windows.
 *
 * Every other reader wants the schedule as it is IN FORCE, which is the named
 * windows whenever there are any. This one caller wants the opposite: the
 * legacy endpoint writes the four time pairs and then mirrors them into the
 * windows, and mirroring the derived shape back would copy the windows onto
 * themselves and drop the change that was just saved. */
function rawWindow() {
  return {
    workingDays: [...cache.workingDays],
    dayStart: cache.dayStart,
    dayEnd: cache.dayEnd,
    breaks: breakWindows(),
  };
}

function isLoaded() { return loaded; }

/* What a day may be.
 *
 * A zero-hour day would make every idle percentage a division by zero, and a
 * day longer than 24 hours is a typo rather than a policy. Both are refused
 * with the number in the message, because "invalid" on its own leaves somebody
 * guessing which end they got wrong. */
function cleanHours(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return { error: 'Enter the number of hours in a standard working day.' };
  if (n <= 0) return { error: 'A working day has to be longer than zero hours.' };
  if (n > 24) return { error: `${n} hours is longer than a day.` };
  // Quarter-hours: enough for a 7.5-hour day, not enough to invite nonsense.
  return { value: Math.round(n * 4) / 4 };
}

function cleanDays(value) {
  const days = Array.isArray(value) ? value : parseDays(value);
  const clean = [...new Set(days.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))]
    .sort((a, b) => a - b);
  if (!clean.length) {
    return { error: 'Choose at least one working day, or every period would expect zero hours.' };
  }
  return { value: clean };
}

/* When the day runs, and when lunch is.
 *
 * Every check here exists because the setting feeds a form somebody has to be
 * able to fill in. A window that is backwards, or a lunch break outside the
 * day, or a day too short to hold the hours the Time Sheet allows, all produce
 * the same symptom at the other end — a Time Sheet that refuses everything —
 * and by then nobody remembers this screen was touched. Each is refused here,
 * with the numbers in the message, rather than discovered there.
 */
function cleanWindow(input) {
  const { dayStart, dayEnd } = input;
  const errors = [];
  const start = parseClock(dayStart);
  const end = parseClock(dayEnd);
  if (start === null) {
    errors.push({ field: 'dayStart', message: 'Give the time the working day starts, as 09:30.' });
  }
  if (end === null) {
    errors.push({ field: 'dayEnd', message: 'Give the time the working day ends, as 19:00.' });
  }
  if (errors.length) return { errors };

  if (end <= start) {
    return { errors: [{ field: 'dayEnd', message: 'The working day has to end after it starts.' }] };
  }

  /* Both blank is the studio with no such break, and it is a real answer rather
     than an omission — so it is accepted, and only half of one is refused. The
     same three rules apply to each of the three breaks, which is why they are
     one loop and not three copies. */
  const blank = (v) => v === null || v === undefined || String(v).trim() === '';
  const value = { dayStart: start, dayEnd: end };
  const set = [];

  for (const b of BREAKS) {
    const rawStart = input[startField(b)];
    const rawEnd = input[endField(b)];
    value[startField(b)] = null;
    value[endField(b)] = null;
    if (blank(rawStart) && blank(rawEnd)) continue;

    const bStart = parseClock(rawStart);
    const bEnd = parseClock(rawEnd);
    if (bStart === null || bEnd === null) {
      return {
        errors: [{
          field: bStart === null ? startField(b) : endField(b),
          message: `Give both ends of ${b.label.toLowerCase()}, or leave both empty for no such break.`,
        }],
      };
    }
    if (bEnd <= bStart) {
      return { errors: [{ field: endField(b), message: `${b.label} has to end after it starts.` }] };
    }
    if (bStart < start || bEnd > end) {
      return {
        errors: [{
          field: startField(b),
          message: `${b.label} has to sit inside the working day (${clockLabel(start)}–${clockLabel(end)}).`,
        }],
      };
    }
    /* Overlapping breaks would be double-subtracted from everybody's tracked
       hours — an hour counted twice as not-working — so they are refused rather
       than silently merged. Merging would also mean the screen showed something
       different from what was saved. */
    const clash = set.find((o) => bStart < o.end && bEnd > o.start);
    if (clash) {
      return {
        errors: [{
          field: startField(b),
          message: `${b.label} overlaps ${clash.label.toLowerCase()} `
            + `(${clockLabel(clash.start)}–${clockLabel(clash.end)}). Breaks cannot overlap.`,
        }],
      };
    }
    set.push({ label: b.label, start: bStart, end: bEnd });
    value[startField(b)] = bStart;
    value[endField(b)] = bEnd;
  }

  /* The check that catches the setting nobody would notice was wrong: a window
     that cannot hold a full day's work. Eight hours between 09:30 and 15:00 is
     not a stricter policy, it is a Time Sheet that can never be completed.
     Every break comes off, not just lunch. */
  const breakTotal = set.reduce((t, w) => t + (w.end - w.start), 0);
  const loggable = (end - start) - breakTotal;
  const cap = timesheetMaxHours();
  if (loggable < cap * 60) {
    const hours = Math.round((loggable / 60) * 100) / 100;
    return {
      errors: [{
        field: 'dayEnd',
        message: `That leaves ${hours} loggable hours a day, and the Time Sheet allows up to `
          + `${cap}. Widen the day, or shorten the breaks.`,
      }],
    };
  }

  return { value };
}

async function save(db, input = {}) {
  const { hoursPerDay, workingDays, dayStart, dayEnd } = input;
  const errors = [];
  /* Omitted means unchanged, matching workingDays below and the window further
     down. Without this, a caller changing only the break times — which the
     endpoint's own comment says is supported — was refused for not having sent
     a number it was not trying to change. */
  const hours = cleanHours(hoursPerDay === undefined ? cache.hoursPerDay : hoursPerDay);
  if (hours.error) errors.push({ field: 'hoursPerDay', message: hours.error });
  const days = cleanDays(workingDays === undefined ? cache.workingDays : workingDays);
  if (days.error) errors.push({ field: 'workingDays', message: days.error });

  /* Omitting the window leaves it as it is, so a caller that only wants to
     change the hours per day — the shape this endpoint had before the window
     existed — still works and does not silently reset the clock. */
  const windowInput = {
    dayStart: dayStart === undefined ? cache.dayStart : dayStart,
    dayEnd: dayEnd === undefined ? cache.dayEnd : dayEnd,
  };
  /* Field by field, so a caller that sends only the morning break does not
     silently wipe lunch — the shape this endpoint had before the two extra
     breaks existed still works and still means the same thing. */
  for (const b of BREAKS) {
    windowInput[startField(b)] = input[startField(b)] === undefined
      ? cache[startField(b)] : input[startField(b)];
    windowInput[endField(b)] = input[endField(b)] === undefined
      ? cache[endField(b)] : input[endField(b)];
  }
  const window = cleanWindow(windowInput);
  if (window.errors) errors.push(...window.errors);

  if (errors.length) return { ok: false, status: 400, errors };

  await db.query(
    `INSERT INTO work_schedule
       (id, hours_per_day, working_days, day_start_min, day_end_min,
        lunch_start_min, lunch_end_min, morning_start_min, morning_end_min,
        evening_start_min, evening_end_min)
     VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON DUPLICATE KEY UPDATE hours_per_day = VALUES(hours_per_day),
       working_days = VALUES(working_days), day_start_min = VALUES(day_start_min),
       day_end_min = VALUES(day_end_min), lunch_start_min = VALUES(lunch_start_min),
       lunch_end_min = VALUES(lunch_end_min),
       morning_start_min = VALUES(morning_start_min), morning_end_min = VALUES(morning_end_min),
       evening_start_min = VALUES(evening_start_min), evening_end_min = VALUES(evening_end_min)`,
    [hours.value, days.value.join(','), window.value.dayStart, window.value.dayEnd,
     window.value.lunchStart, window.value.lunchEnd,
     window.value.morningStart, window.value.morningEnd,
     window.value.eveningStart, window.value.eveningEnd]
  );
  await load(db);
  return { ok: true, schedule: current() };
}

module.exports = {
  DEFAULTS, DAY_NAMES, TIMESHEET_MAX_HOURS, timesheetMaxHours, TIMEZONE_LABEL, BREAKS,
  breakWindows, breakMinutes,
  load, current, isLoaded, save, trackingWindow, rawWindow,
  cleanHours, cleanDays, cleanWindow, parseDays, parseClock, clockLabel,
  timesheetWindow,
};
