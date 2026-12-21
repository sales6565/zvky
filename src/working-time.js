/* What part of a stretch of time the studio was actually open.
 *
 * WHY THIS EXISTS. A work session recorded the raw wall-clock span between
 * Accept and Start and Submit for Review. Start something at five to seven on a
 * Friday, submit it on Monday morning, and the asset had cost sixty-three
 * hours — most of them a weekend nobody worked. That number is not a rounding
 * error in one report: work_sessions.seconds is the single column behind Time
 * Spent, the Efficiency report, the Time Sheet's suggested hours and the Fixed
 * and Actual P&L, so one wrong span is wrong in five places at once and in the
 * same direction, always upwards.
 *
 * So this module answers one question — given two instants, how many seconds of
 * them fall inside the studio's working window — and everything that records or
 * reads elapsed time asks it rather than subtracting two timestamps.
 *
 * IT IS IST, AND IT IS IST EVERYWHERE. The window is a wall clock in one
 * office: half past nine to seven, Monday to Friday. Neither the server's
 * timezone nor the browser's has any bearing on whether the studio was open, so
 * neither appears here. Every function takes an instant — milliseconds since
 * the epoch, which is the same number on every machine on earth — and converts
 * it to the Indian wall clock itself, with a fixed offset. India has never
 * observed daylight saving, so that offset is a constant rather than a lookup;
 * src/asset-schedule.js and src/timesheets.js already rest on the same fact.
 *
 * NO DATABASE, NO CLOCK, NO STATE. Every function is pure and takes both the
 * instants and the schedule as arguments. That is what lets the whole of this —
 * every boundary, every weekend, every break — be tested against hand-worked
 * numbers without a server, and it is why the awkward cases below are cheap
 * enough to have tests at all.
 *
 * HOLIDAYS, WHICH THIS USED TO SAY IT DID NOT KNOW. It does now. The note here
 * read "a studio closed for Diwali still counts Diwali as a working day,
 * because nothing in the application records a holiday calendar" — and
 * src/holidays.js is that calendar. It arrives as `schedule.holidays`, a set of
 * 'YYYY-MM-DD' strings on the studio's own wall calendar, and it is read in
 * exactly one place: spansOn() below, which hands back no spans for a closed
 * day. A holiday is therefore the same kind of thing as a Sunday rather than a
 * second rule beside the schedule, which is why nothing else in this file
 * mentions one. See the note on spansOn for what that buys.
 */

/* India, once, as a number. Not a timezone database lookup: there is exactly
   one offset in the country's history and this is it. */
const IST_OFFSET_MINUTES = 5 * 60 + 30;

const MS_PER_MINUTE = 60 * 1000;
const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE;
const IST_OFFSET_MS = IST_OFFSET_MINUTES * MS_PER_MINUTE;

/* An instant, as the Indian wall clock reads it.
 *
 * `day` is a day number rather than a date: whole days since the epoch, counted
 * in IST. Nothing here ever needs to know that day 20718 is a Monday in
 * September — it needs to know which day two instants share and which day comes
 * next, and integers answer both without a Date object and without a calendar.
 *
 * `dow` is ISO: 1 = Monday … 7 = Sunday, matching work_schedule.workingDays.
 * Day 0 of the epoch — 1 January 1970 — was a Thursday, which is ISO 4, so the
 * +3 below is that anchor and not an arbitrary shift.
 */
function istPartsOf(ms) {
  const shifted = ms + IST_OFFSET_MS;
  const day = Math.floor(shifted / MS_PER_DAY);
  return {
    day,
    // Minutes past midnight IST, as a fraction — a session does not start on a
    // minute boundary and rounding here would leak seconds into or out of the
    // window at every edge.
    minute: (shifted - day * MS_PER_DAY) / MS_PER_MINUTE,
    dow: dowOf(day),
  };
}

/* The ISO weekday of a day number, on its own — the walks below hold a day
   number and need its weekday without building an instant to ask. */
function dowOf(day) {
  return ((day % 7) + 7 + 3) % 7 + 1;
}

/* The studio's wall-calendar date of a day number, as 'YYYY-MM-DD'.
 *
 * The only bridge between this file's day numbers and the holiday calendar,
 * and the reason there is exactly one: a date that crosses the boundary twice
 * is a date that can be off by one in two places. `day` already counts whole
 * days in IST — day 0 is 1 January 1970 in IST — so multiplying it back out and
 * reading the UTC fields of the result gives the IST calendar date with no
 * second offset applied and none to get wrong.
 */
function istDateOf(day) {
  const d = new Date(day * MS_PER_DAY);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

/* Is this day one the studio has declared shut?
 *
 * Accepts a Set (what src/holidays.js publishes) or an array (what a test or a
 * hand-built schedule is likely to pass), because this is the one place the
 * shape of that field is interpreted and a caller getting it wrong would fail
 * silently as "no holidays" — which looks exactly like a working day.
 */
function isClosedDay(day, schedule) {
  const closed = schedule && schedule.holidays;
  if (!closed) return false;
  const date = istDateOf(day);
  if (typeof closed.has === 'function') return closed.has(date);
  return Array.isArray(closed) && closed.includes(date);
}

// The instant at which a given IST day reaches a given minute past midnight.
// The inverse of istPartsOf, and the only other place the offset appears.
const instantAt = (day, minute) => day * MS_PER_DAY + minute * MS_PER_MINUTE - IST_OFFSET_MS;

const isWorkingDay = (dow, schedule) => (schedule.workingDays || []).includes(dow);

/* The minutes of a working day that actually count, as [from, to) pairs.
 *
 * The configured day with the configured breaks cut out of it. Breaks are
 * already validated in src/work-schedule.js as sitting inside the day and not
 * overlapping each other, so this walks them in order and takes what is left
 * rather than re-checking any of that — one definition of a valid break, in the
 * module that owns the setting.
 *
 * A studio with no breaks configured gets the single span, which is what the
 * setting's nulls have always meant.
 */
function openSpans(schedule) {
  const dayStart = Number(schedule.dayStart);
  const dayEnd = Number(schedule.dayEnd);
  if (!Number.isFinite(dayStart) || !Number.isFinite(dayEnd) || dayEnd <= dayStart) return [];

  const spans = [];
  let from = dayStart;
  for (const b of (schedule.breaks || []).slice().sort((x, y) => x.start - y.start)) {
    const start = Math.max(dayStart, Math.min(dayEnd, Number(b.start)));
    const end = Math.max(dayStart, Math.min(dayEnd, Number(b.end)));
    if (!(end > start)) continue;
    if (start > from) spans.push([from, start]);
    from = Math.max(from, end);
  }
  if (dayEnd > from) spans.push([from, dayEnd]);
  return spans;
}

/* ---------------------------------------------------------------------------
 * NAMED WINDOWS, THE SUPER ADMIN'S VERSION OF ALL OF THE ABOVE.
 *
 * openSpans answers one shape of question: ONE recording window with a handful
 * of breaks cut out of it, the same on every working day. That is the studio's
 * schedule and it was enough while the schedule was a fixed form with four time
 * pairs on it.
 *
 * It is no longer the only shape. A Super Admin can now name any number of
 * windows in either list — Recording Hours and Non-Recording Hours — each with
 * its own days of the week, so Saturday can be a half day, a night shift can
 * run 22:00 to 06:00, and "Lunch block" can apply on weekdays and not at the
 * weekend. None of that fits a single [dayStart, dayEnd] with a break list.
 *
 * So when a schedule carries `entries`, THOSE are the schedule and the four
 * time pairs are ignored. The arithmetic is the same either way and deliberately
 * so: a day is a union of recording intervals with the union of non-recording
 * intervals taken out of it. The old form is exactly the special case of one
 * recording interval and three cuts, which is why nothing downstream of
 * spansOn() had to change — isRecording, stopsAt, startsAt, resumesAt and
 * lastStoppedAt all ask spansOn and none of them knows which form produced the
 * answer.
 * ------------------------------------------------------------------------- */

const MINUTES_PER_DAY = 24 * 60;

/* Does this entry apply on this weekday? An empty or absent day list means
   every day, which is the default the table stores and the API's documented
   meaning of leaving days_of_week off. */
function appliesOn(entry, dow) {
  const days = entry.daysOfWeek;
  if (!Array.isArray(days) || !days.length) return true;
  return days.includes(dow);
}

/* Overlapping intervals flattened into a sorted, disjoint list.
 *
 * Two recording windows that overlap are ONE stretch of recording, not two —
 * which matters because every caller above walks the result expecting the spans
 * not to touch: two overlapping spans would otherwise let lastStoppedAt hand
 * back a boundary in the middle of a stretch that is still running. */
function merge(intervals) {
  const sorted = intervals
    .filter(([from, to]) => to > from)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const [from, to] of sorted) {
    const last = out[out.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/* `spans` with `cuts` taken out of them. Both are expected disjoint and sorted,
   which merge() above guarantees for each list separately. */
function subtract(spans, cuts) {
  let out = spans;
  for (const [cutFrom, cutTo] of cuts) {
    const next = [];
    for (const [from, to] of out) {
      if (cutTo <= from || cutFrom >= to) { next.push([from, to]); continue; }
      if (cutFrom > from) next.push([from, cutFrom]);
      if (cutTo < to) next.push([cutTo, to]);
    }
    out = next;
  }
  return out;
}

/* Every interval of one named list that lands on this day, in minutes past
 * midnight of THIS day.
 *
 * A window that spans midnight contributes to two days: the tail of the day it
 * starts on, and the head of the day after. Its days_of_week is read as the day
 * it STARTS on — "Monday 22:00–06:00" is Monday night, running into Tuesday
 * morning — because that is how a person naming a night shift means it, and the
 * alternative (the day it ends on) would make a Monday-only night shift record
 * nothing on Monday.
 */
function intervalsFor(entries, day, type) {
  const dow = dowOf(day);
  const dowBefore = dowOf(day - 1);
  const out = [];
  for (const entry of entries) {
    if (!entry || entry.type !== type || entry.enabled === false) continue;
    const start = Number(entry.start);
    const end = Number(entry.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (entry.spansMidnight) {
      // The evening half, on its own day; and the morning half, on the next.
      if (start < MINUTES_PER_DAY && appliesOn(entry, dow)) out.push([start, MINUTES_PER_DAY]);
      if (end > 0 && appliesOn(entry, dowBefore)) out.push([0, end]);
    } else if (appliesOn(entry, dow)) {
      out.push([start, end]);
    }
  }
  return merge(out);
}

/* One day's recordable spans, from the named windows. */
function spansFromEntries(day, entries) {
  return subtract(
    intervalsFor(entries, day, 'recording'),
    intervalsFor(entries, day, 'non_recording')
  );
}

/* How many minutes of a full working day are workable.
 *
 * With named windows a day is not one length any more — a studio can record
 * eight hours on a weekday and four on a Saturday — so this answers for the
 * LONGEST day the week contains, which is the reading "a full working day" has
 * always had here. Callers wanting a particular day pass its day number. */
function workableMinutesPerDay(schedule, day = null) {
  const total = (spans) => spans.reduce((sum, [a, b]) => sum + (b - a), 0);
  /* A NAMED DAY GOES THROUGH THE FUNNEL, whichever form the schedule is in.
     These two lines were the other way round, so with the legacy four time
     pairs the `day` argument was accepted and then ignored: a Sunday, and now a
     holiday, came back as a full working day. No caller in src/ passes a day
     today, which is why it had not bitten — but a consumer added later would
     have found a function that answers a question other than the one it was
     asked, and holidays make that answer wrong rather than merely coarse.
     Asking spansOn is the whole fix, because spansOn is where the closed day,
     the weekend and the two schedule forms are already told apart. */
  if (day !== null) return total(spansOn(day, schedule));
  if (!Array.isArray(schedule.entries)) return total(openSpans(schedule));
  let most = 0;
  // Any seven consecutive days are one of each weekday; 0 to 6 will do.
  for (let d = 0; d < 7; d += 1) most = Math.max(most, total(spansFromEntries(d, schedule.entries)));
  return most;
}

/* A sanity bound on the walk below.
 *
 * Under the auto-pause rule no live session survives past the end of its own
 * day, so the loop runs once or twice in practice. It is bounded anyway because
 * this also runs over historical rows, and one corrupt started_at — a stamp
 * from 1970, which is what a zeroed DATETIME parses as — would otherwise spin
 * through nineteen thousand iterations on a page load. Ten years of days is far
 * past any real session and far short of anything a person would notice. */
const MAX_DAYS_WALKED = 3660;

/* THE FUNCTION EVERYTHING ELSE IS FOR: seconds of [startMs, endMs) that fall
 * inside the studio's open hours.
 *
 * Walks the IST days the span touches and adds up the overlap with each day's
 * open spans. Days the studio is shut contribute nothing, which is how a
 * weekend, an overnight and a lunch hour all come out right without any of them
 * being a special case in here.
 *
 * Returns whole seconds, rounded, because that is what work_sessions.seconds
 * holds and a fraction of a second stored there would only ever be noise.
 */
function workingSecondsBetween(startMs, endMs, schedule) {
  const from = Number(startMs);
  const to = Number(endMs);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return 0;

  /* Asked per day rather than once, because with named windows a Saturday and a
     Tuesday do not have the same spans. For the legacy shape spansOn returns the
     same list every working day, so this is the same walk it always was. */
  const first = istPartsOf(from).day;
  const last = istPartsOf(to).day;
  let ms = 0;
  for (let day = first; day <= last && day - first <= MAX_DAYS_WALKED; day += 1) {
    for (const [a, b] of spansOn(day, schedule)) {
      const openFrom = Math.max(from, instantAt(day, a));
      const openTo = Math.min(to, instantAt(day, b));
      if (openTo > openFrom) ms += openTo - openFrom;
    }
  }
  return Math.round(ms / 1000);
}

/* THE SAME WALK, KEPT PER DAY — what the Time Sheet needs to split a stretch
 * that ran past midnight.
 *
 * workingSecondsBetween above answers "how much of this span was the studio
 * open"; this answers "and on which days", which is the question a timesheet
 * line asks. A session from 22:30 to 01:30 IST is one row in work_sessions and
 * two days on a timesheet, and the only honest way to divide it is the way the
 * clock was divided — by the studio's open spans, not by halving the wall time.
 *
 * MILLISECONDS, NOT SECONDS, and a total beside the map. Rounding each day and
 * then adding them up is how a split loses a second: the caller apportions from
 * these raw figures and rounds once, at the end, so the parts cannot fail to
 * sum to the whole. The total is returned rather than left to be re-added for
 * the same reason.
 *
 * KEYED BY THE IST CALENDAR DATE, through istDateOf — the one bridge between
 * this file's day numbers and a date anybody else writes down. A caller holding
 * '2026-10-09' can look its own day up without converting anything.
 *
 * Written beside workingSecondsBetween rather than replacing its loop: that
 * function is read on every session close and every report, and a refactor of
 * it to serve this would be a change to the figure every one of them prints.
 * tests/timesheet-day-hours.test.js pins that the two agree.
 */
function workingMsByDay(startMs, endMs, schedule) {
  const byDay = new Map();
  const from = Number(startMs);
  const to = Number(endMs);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return { total: 0, byDay };

  const first = istPartsOf(from).day;
  const last = istPartsOf(to).day;
  let total = 0;
  for (let day = first; day <= last && day - first <= MAX_DAYS_WALKED; day += 1) {
    let ms = 0;
    for (const [a, b] of spansOn(day, schedule)) {
      const openFrom = Math.max(from, instantAt(day, a));
      const openTo = Math.min(to, instantAt(day, b));
      if (openTo > openFrom) ms += openTo - openFrom;
    }
    if (ms > 0) { byDay.set(istDateOf(day), ms); total += ms; }
  }
  return { total, byDay };
}

/* The same map with the schedule ignored: wall-clock milliseconds per IST day.
 *
 * NOTHING IN PRODUCTION READS THIS ANY MORE, and that is worth saying rather
 * than leaving somebody to assume the apportionment it served is still live.
 *
 * It was the fallback for one case: a row whose stored `seconds` is above zero
 * although the studio was shut for its whole span — a row written before
 * `seconds` became the open-hours intersection. dayTotalFor() used to apportion
 * the stored column across days and needed a weighting for those rows;
 * weighting them by elapsed time put their hours on the days they happened
 * rather than nowhere.
 *
 * dayTotalFor() no longer reads the stored column at all: it intersects the two
 * stamps with the day's working windows, which is the definition rather than a
 * proxy for it. So a pre-cutover row for work done outside the hours is now
 * worth nought on a timesheet — stated in that function's header, because it is
 * a decision and not an accident. Kept here, and exported, because
 * tests/timesheet-day-hours.test.js pins its arithmetic and because it is the
 * honest answer to "wall-clock milliseconds per day" if anything ever needs
 * one. */
function elapsedMsByDay(startMs, endMs) {
  const byDay = new Map();
  const from = Number(startMs);
  const to = Number(endMs);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return { total: 0, byDay };
  const first = istPartsOf(from).day;
  const last = istPartsOf(to).day;
  let total = 0;
  for (let day = first; day <= last && day - first <= MAX_DAYS_WALKED; day += 1) {
    const openFrom = Math.max(from, instantAt(day, 0));
    const openTo = Math.min(to, instantAt(day, MINUTES_PER_DAY));
    if (openTo > openFrom) { byDay.set(istDateOf(day), openTo - openFrom); total += openTo - openFrom; }
  }
  return { total, byDay };
}

/* Divide a whole number of seconds across days in proportion to a weight map,
 * losing nothing.
 *
 * LARGEST REMAINDER, because the obvious way is wrong in a way nobody notices
 * until the figures are added up: rounding each day independently can leave the
 * parts one second short of or over the whole, and a timesheet whose days do not
 * add up to the session they came from is exactly the drift this feature exists
 * to remove. Every leftover second is handed out, biggest fraction first, and
 * ties go to the earlier date so the answer does not depend on map order.
 *
 * Deterministic per day: a caller asking only about Thursday gets the same
 * figure it would have got by asking about every day and reading Thursday's.
 */
function allocateSeconds(whole, byDay) {
  const out = new Map();
  const entries = [...byDay.entries()].filter(([, ms]) => ms > 0)
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const total = entries.reduce((n, [, ms]) => n + ms, 0);
  const amount = Math.max(0, Math.round(Number(whole) || 0));
  if (!total || !amount) {
    for (const [day] of entries) out.set(day, 0);
    return out;
  }
  const remainders = [];
  let used = 0;
  for (const [day, ms] of entries) {
    const exact = (amount * ms) / total;
    const base = Math.floor(exact);
    out.set(day, base);
    used += base;
    remainders.push([day, exact - base]);
  }
  remainders.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  let left = amount - used;
  for (let i = 0; i < remainders.length && left > 0; i += 1, left -= 1) {
    const day = remainders[i][0];
    out.set(day, out.get(day) + 1);
  }
  return out;
}

/* The recordable spans of ONE DAY, by day number. Empty on a day the studio
   does not work, which is what makes every walk below skip weekends without
   any of them knowing what a weekend is.
 *
 * THE ONE FUNNEL. isRecording, stopsAt, startsAt, resumesAt, lastStoppedAt and
 * workingSecondsBetween all ask this and nothing else, which is what let named
 * windows arrive without any of them changing: the two forms of schedule are
 * told apart here, once.
 *
 * An `entries` array — even an empty one — means the Super Admin's named
 * windows are in force and the four legacy time pairs are not consulted. Empty
 * therefore records nothing, which is the honest reading of a studio that has
 * switched every window off, and the Settings screen says so in as many words
 * rather than quietly falling back to hours nobody chose. */
function spansOn(day, schedule) {
  /* A HOLIDAY IS A DAY WITH NO SPANS, and this one line is the whole feature.
   *
   * Put here rather than in each of the six callers deliberately. Every
   * decision the application makes about the studio's clock funnels through
   * this function, so a closed day answered once is answered everywhere and in
   * the same breath: isRecording says no, so /start is refused and the resume
   * sweep does nothing; stopsAt returns null, so a timer running into a holiday
   * has nothing to run until; lastStoppedAt walks back past it to the previous
   * evening, which is where the pause sweep puts the session down; resumesAt
   * walks forward past it, which is what stops the overnight resume opening a
   * session on a day the studio is shut; and workingSecondsBetween adds nothing
   * for it, so a session left open across a holiday is not credited with one.
   *
   * None of those six knows the word holiday, exactly as none of them knows the
   * word weekend. The alternative — a holiday check at each decision point —
   * is six places to forget it, and the one that would have been forgotten is
   * the back-dating inside resumeOverdue, which is the only one that writes a
   * stamp rather than reading one.
   *
   * ABOVE the entries/legacy branch, because a studio is shut on a holiday
   * whichever form its schedule is stored in.
   *
   * AND NOT IN spansFromEntries, which is the recurring WEEKLY shape: the
   * Recording Hours screen draws a week from it and work-schedule derives
   * `workingDays` from it, and neither should lose a Tuesday because one
   * Tuesday next March is Holi. */
  if (isClosedDay(day, schedule)) return [];
  if (Array.isArray(schedule.entries)) return spansFromEntries(day, schedule.entries);
  return isWorkingDay(dowOf(day), schedule) ? openSpans(schedule) : [];
}

/* Is time being recorded at this instant?
 *
 * A working day, inside the day, AND NOT INSIDE A BREAK. That last clause is
 * the studio's final rule and it reverses what this function used to say: a
 * break was once "open but not working" — subtracted from the total without
 * stopping the clock, so nobody had to press anything at two o'clock. The
 * studio now wants the clock itself to stop at eleven, at one and at four, and
 * start again at quarter past, at two and at quarter past.
 *
 * So there is no longer a difference between "open" and "recording", and this
 * file no longer draws one. Everything asks the same question, which is the
 * only question the application actually has: is this instant being counted?
 */
function isRecording(ms, schedule) {
  const { day, minute } = istPartsOf(ms);
  return spansOn(day, schedule).some(([from, to]) => minute >= from && minute < to);
}

/* When the recordable span this instant sits in ENDS — or null if it is not in
 * one.
 *
 * The auto-pause boundary, and the whole of it. It is now the next stop of any
 * kind: the start of a break as much as the end of the day, so a timer running
 * at eleven is put down at eleven and one running at seven is put down at
 * seven, by one rule rather than two.
 *
 * Null is the answer for an instant at nine in the evening, on a Saturday, or
 * in the middle of lunch, and callers read that null as "there is nothing for
 * this to have run until" — which is what makes a timer started inside a break
 * and a timer that ran into one end up in the same state by the same route.
 */
function stopsAt(ms, schedule) {
  const { day, minute } = istPartsOf(ms);
  for (const [from, to] of spansOn(day, schedule)) {
    if (minute >= from && minute < to) return instantAt(day, to);
  }
  return null;
}

/* And when it STARTED — the other end of the same span.
 *
 * What the automatic resume back-dates to. Half past nine on an ordinary
 * morning, quarter past eleven after the morning break, two o'clock after
 * lunch: the beginning of the stretch being counted now, whichever stretch
 * that is. Null when nothing is being recorded.
 */
function startsAt(ms, schedule) {
  const { day, minute } = istPartsOf(ms);
  for (const [from, to] of spansOn(day, schedule)) {
    if (minute >= from && minute < to) return instantAt(day, from);
  }
  return null;
}

/* When recording last STOPPED, at or before this instant.
 *
 * The mirror of resumesAt, and the boundary an overdue session should be put
 * down at. stopsAt answers "when does the stretch this instant is in end",
 * which is the right question for an instant inside a stretch and the wrong one
 * for a session that has been open across several of them: it hands back the
 * FIRST boundary after the session began, and everything the session was open
 * for after that is thrown away.
 *
 * That is not a theoretical difference. A sweep that stops running at eleven
 * and comes back at twenty past four — a restart, a deploy, a process that
 * died — put the session down at eleven and then opened a new one at quarter
 * past four, losing the two stretches in between: three hours and forty-five
 * minutes, gone, with nothing on screen to say so.
 *
 * Scans backwards a bounded number of days for the same reason resumesAt scans
 * forwards: a schedule with no working days cannot be saved but could be edited
 * into the database by hand, and a hang is a worse answer than a null.
 */
function lastStoppedAt(ms, schedule) {
  const { day, minute } = istPartsOf(ms);
  for (let i = 0; i <= 14; i += 1) {
    const d = day - i;
    const spans = spansOn(d, schedule);
    for (let k = spans.length - 1; k >= 0; k -= 1) {
      const [, to] = spans[k];
      // Today, only a stretch that has already ended; on an earlier day, its last.
      if (i > 0 || to <= minute) return instantAt(d, to);
    }
  }
  return null;
}

/* When recording next becomes possible, at or after this instant.
 *
 * Returns the instant itself when it is already inside a recordable span, so a
 * caller can use it as "from when does this count" without asking isRecording
 * first.
 *
 * It now lands on the end of a break as readily as on the start of a day —
 * paused at one o'clock, this says two — and it still skips every day the
 * studio does not work, because spansOn hands back nothing for those. A Friday
 * evening pause therefore answers Monday morning without this function
 * containing the word weekend.
 *
 * Scans a bounded number of days rather than looping: a schedule with no
 * working days cannot be saved, but a database edited by hand could hold one,
 * and an unbounded scan would hang the request rather than report the problem.
 */
function resumesAt(ms, schedule) {
  const { day, minute } = istPartsOf(ms);
  for (let i = 0; i <= 14; i += 1) {
    const d = day + i;
    for (const [from, to] of spansOn(d, schedule)) {
      if (i > 0) return instantAt(d, from);        // the first span of a later day
      if (minute >= from && minute < to) return ms;  // already inside one
      if (minute < from) return instantAt(d, from);  // later today
    }
  }
  return null;
}

/* ---- WHEN ONE PERSON'S DAY IS DONE (Prompt 92) ----------------------------
 *
 * THE RULE IN ONE SENTENCE: a person's timer stops at the earliest instant at
 * which the COUNTED SCHEDULE TIME since their first start of the day equals the
 * hours that day requires of them.
 *
 * "Counted schedule time" is the studio's own measure and not a second one:
 * wall-clock time inside the recording window, with the breaks, weekly offs,
 * holidays and per-day overrides taken out, exactly as spansOn() already
 * computes them. Breaks are therefore excluded — and untouched. Somebody who
 * starts at ten o'clock on a day with an hour and a half of breaks inside the
 * span stops nine and a half hours later, because an hour and a half of that
 * was not work.
 *
 * THE ANCHOR IS THEIR FIRST START, never the studio's opening. Clamped forward
 * to the first open minute when somebody starts before the studio does, because
 * minutes outside the window were never counted and must not buy a later stop.
 * Pauses, stops and restarts do not move it: the day is a fixed span of
 * schedule time from the anchor, so a person who takes an hour off finishes at
 * the same clock time and is simply credited an hour less.
 *
 * IT NEVER REACHES PAST THE DAY'S END. Somebody who starts late cannot earn
 * their hours and the day ends when the studio's does, with fewer counted hours
 * — nothing is extended into the evening, a night or a weekend. `capped` says
 * which of the two happened, because a screen that says "stops at 8:00 PM"
 * should be able to say whether that is eight hours or the end of the day.
 *
 * PURE: no database, no settings, no clock. It takes the schedule it is to
 * reason about and the two numbers, which is what lets the server, the page's
 * copy of it and the audit script all get the same answer.
 *
 *   schedule    the tracking window, as trackingWindow() gives it
 *   anchorAt    the instant of their first start; the DAY IS DERIVED FROM IT,
 *               so there is no way to pass a day and an anchor that disagree
 *   requiredMs  what the day asks of them — 0 means nothing is owed
 *
 * Returns null when the studio is shut that day or nothing is owed, and
 * otherwise { at, anchorAt, countedMs, requiredMs, capped, day }.
 */
function personalDayEnd(schedule, anchorAt, requiredMs) {
  const need = Number(requiredMs);
  if (!Number.isFinite(need) || need <= 0) return null;
  const anchorMs = Number(anchorAt);
  if (!Number.isFinite(anchorMs)) return null;
  const day = istPartsOf(anchorMs).day;
  const spans = spansOn(day, schedule);
  if (!spans.length) return null;                       // shut: no rule to apply

  const opensAt = instantAt(day, spans[0][0]);
  const closesAt = instantAt(day, spans[spans.length - 1][1]);
  const anchor = Math.max(opensAt, Math.min(closesAt, Number(anchorMs) || opensAt));

  let left = need;
  for (const [from, to] of spans) {
    const spanFrom = Math.max(instantAt(day, from), anchor);
    const spanTo = instantAt(day, to);
    if (spanTo <= spanFrom) continue;                   // the anchor is past it
    const have = spanTo - spanFrom;
    if (have >= left) {
      /* INSIDE THIS STRETCH. The hours complete partway through an open span,
         so the stop is that many milliseconds into it — which is the exact
         instant, not the end of the span it falls in. */
      const at = spanFrom + left;
      return { at, anchorAt: anchor, countedMs: need, requiredMs: need, capped: false, day };
    }
    left -= have;
  }

  /* THE HOURS NEVER COMPLETE. The studio shuts first, so that is the end, and
     the day is short by what is left. */
  return {
    at: closesAt,
    anchorAt: anchor,
    countedMs: need - left,
    requiredMs: need,
    capped: true,
    day,
  };
}

module.exports = {
  IST_OFFSET_MINUTES,
  istPartsOf, dowOf, istDateOf, isClosedDay,
  instantAt, openSpans, spansOn, spansFromEntries, workableMinutesPerDay,
  merge, subtract,
  workingSecondsBetween, isRecording, stopsAt, startsAt, resumesAt, lastStoppedAt,
  // The per-day split behind the Time Sheet's daily figure.
  workingMsByDay, elapsedMsByDay, allocateSeconds,
  /* Prompt 92: when one person's own day is done. Pure, and mirrored into the
     page so the widget and the server cannot disagree about a stop time. */
  personalDayEnd,
};
