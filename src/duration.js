/* HOW LONG SOMETHING TOOK, IN WORDS — one formatter, for every surface.
 *
 * Prompt 83's bug report guessed that the Assets List and the asset panel
 * disagreed because one of them wrapped at 24 hours (hours % 24, or a "1d 6h
 * 27m" string clipped in a narrow cell). That guess was wrong, and the
 * reproduction disproved it: the figure 30h27m prints as "30h 27m" on both
 * surfaces and always did, because both already called the same page function
 * and that function has never wrapped. The real disagreement was in the
 * SOURCE — see the long note on ELAPSED_SECONDS_SQL in src/work-log.js.
 *
 * This module exists anyway, for the half of the report that was right: there
 * was no single definition of the format, only a page function nothing on the
 * server could reach or test, whose answer for an absent, broken or negative
 * duration was "0s" — a real figure, for a duration nobody has measured.
 *
 * THE FORMAT.
 *
 *     0            "0m"        nothing measured yet is still a measurement
 *     59s          "0m"        minutes are FLOORED, never rounded up: a cell
 *                              that says 1m when 59 seconds have passed is
 *                              the beginning of a timesheet that does not add
 *     59m          "59m"
 *     60m          "1h 00m"    padded, so a column of these aligns
 *     23h 59m      "23h 59m"
 *     24h          "24h 00m"   NO WRAP. Ever. The days form is a tooltip, and
 *     30h 27m      "30h 27m"   only a tooltip, because a studio reading "1d
 *     1234h        "1234h 00m" 6h" in a narrow cell cannot tell it from "6h"
 *                              once the cell clips, which is exactly the
 *                              failure the owner thought he was looking at
 *     null/NaN/-1  "—"         an em dash is not a quantity, and cannot be
 *                              mistaken for one
 *
 * Milliseconds in, because that is what a difference of two Dates is. The page
 * holds a character-for-character copy of the block below, which
 * tests/time-spent-surfaces.test.js compares against this file — there is no
 * build step, so the copy is the only way the browser can run the same code,
 * and the test is the only thing that keeps the two honest.
 */

/* ===== MIRROR START ===== */
function formatDuration(ms) {
  /* `ms == null` catches BOTH null and undefined, and it is needed on its own
     line because Number(null) is 0 — a finite, non-negative number, so the
     guard below lets it through and prints "0m" for a duration nobody has. */
  const n = ms == null ? NaN : Number(ms);
  if (!Number.isFinite(n) || n < 0) return '—';
  const minutes = Math.floor(n / 60000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? h + 'h ' + String(m).padStart(2, '0') + 'm' : m + 'm';
}

function durationTitle(ms) {
  /* `ms == null` catches BOTH null and undefined, and it is needed on its own
     line because Number(null) is 0 — a finite, non-negative number, so the
     guard below lets it through and prints "0m" for a duration nobody has. */
  const n = ms == null ? NaN : Number(ms);
  if (!Number.isFinite(n) || n < 0) return '';
  const minutes = Math.floor(n / 60000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const days = Math.floor(h / 24);
  if (!days) return h + ' h ' + m + ' m';
  return days + (days === 1 ? ' day ' : ' days ') + (h % 24) + ' h ' + m + ' m';
}
/* ===== MIRROR END ===== */

module.exports = { formatDuration, durationTitle };
