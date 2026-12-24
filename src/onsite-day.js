/* HOW MANY HOURS AN ON SITE DAY FILLS, AND WHAT THE LINE SAYS (Prompt 100).
 *
 * ===========================================================================
 * THE BUG THIS ENDS, because the arithmetic was never the problem.
 *
 * An On Site day is a full working day. The Timesheet filled it with FOUR
 * hours and called it "On Site (second half)", so the day read "4h of 8h
 * logged, 4h to go" and the person was asked to account for half a day they
 * had spent at a client's office.
 *
 * Nothing had stored a half. onsite_ranges had no day-part column at all, and
 * day-status's mark() writes `portion` for LEAVE and NULL for everything else
 * (src/day-status.js: `kind === KINDS.leave ? portion : null`), deliberately —
 * a portion is a leave window. The fill then asked a leave-shaped question of
 * a non-leave row:
 *
 *     const whole = isFullDay(day.portion);        // undefined !== 'full'
 *     const hours = whole ? full : halfOf(full);   // so: half
 *     const half  = day.portion === first_half ? 'first half' : 'second half';
 *
 * Three defaults, each defensible alone, composing into a wrong answer: a
 * missing portion meant "not a full day", and "not first half" meant "second
 * half". The minute-tick sweep did not have the bug — sweepMarks() coalesces
 * `row.portion || PORTIONS.full` — so the two fill paths disagreed, and the
 * immediate one won because the sweep skips a day that already has a line.
 *
 * ===========================================================================
 * SO THE DEFAULT IS STATED ONCE, HERE, AND IT IS FULL.
 *
 * A range without an explicit half is a full day, in the fill, in the label,
 * on the page and through the API. A half is something somebody CHOSE, and
 * choosing it is now possible (onsite_ranges.day_part); it is never inferred
 * from an absence.
 *
 * MIRRORED TO THE PAGE between the markers below, compared character for
 * character by tests/onsite-day.test.js. There is no build step.
 */

/* ===== MIRROR START: onsite-day ===== */
const ONSITE_DAY_PARTS = { full: 'full', first_half: 'first_half', second_half: 'second_half' };

/* THE WHOLE OF THE DEFAULT. Null, undefined, '', an unknown string, a value
   from a row written before the column existed: all of them are a full day.
   Only the two halves are halves, and only because somebody picked one. */
function onsiteDayPart(value) {
  const v = String(value == null ? '' : value);
  return (v === ONSITE_DAY_PARTS.first_half || v === ONSITE_DAY_PARTS.second_half)
    ? v : ONSITE_DAY_PARTS.full;
}

function onsiteIsHalf(value) {
  return onsiteDayPart(value) !== ONSITE_DAY_PARTS.full;
}

/* THE LABEL. A full day is "On Site" and says nothing more — naming a half
   that nobody chose is what the screenshot showed. A half names which one, so
   a person reading the line alone can tell four hours at a client from a short
   full day. */
function onsiteDayLabel(value, base = 'On Site') {
  const part = onsiteDayPart(value);
  if (part === ONSITE_DAY_PARTS.first_half) return `${base} (first half)`;
  if (part === ONSITE_DAY_PARTS.second_half) return `${base} (second half)`;
  return base;
}

/* THE HOURS, AND THE ONE ANSWER EVERY CONSUMER TAKES.
 *
 * `requiredHours` is the day's OWN requirement, not a constant: the caller
 * hands in what the exact-hours rule asked of that date, so a day that asks
 * for less (a half-day leave mark, or any future per-day value) fills less and
 * the fill cannot drift from the rule it has to satisfy.
 *
 * Returns the hours, the label and the part, so no caller works out two of the
 * three for itself. */
function onsiteHoursFor(dayPart, requiredHours, { base = 'On Site' } = {}) {
  const required = Number(requiredHours);
  const full = Number.isFinite(required) && required > 0 ? required : 0;
  const part = onsiteDayPart(dayPart);
  const half = part !== ONSITE_DAY_PARTS.full;
  /* The same halving the hours rule does, and for the same reason: the nearest
     whole centihour is reachable by a line, a bare division may not be. */
  const hours = half ? Math.round((full / 2) * 100) / 100 : full;
  return { hours, half, part, label: onsiteDayLabel(part, base) };
}
/* ===== MIRROR END: onsite-day ===== */

module.exports = {
  ONSITE_DAY_PARTS, onsiteDayPart, onsiteIsHalf, onsiteDayLabel, onsiteHoursFor,
};
