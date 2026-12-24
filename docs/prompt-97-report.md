# PROMPT 97 — VERIFICATION REPORT (read-only)

## THE ANSWER

> **"The Timesheet shows the time recorded on the selected day for that person" is TRUE.**

True in all 22 (person, asset, day) cases checked, and in all four browser
cases. **No defect found.** Nothing in the application was changed; the only
addition is a new read-only script, `scripts/timesheet-day-check.js`.

## STEP 1 — THE EXACT DEFINITION

| question | answer | where |
|---|---|---|
| **endpoint** | `GET /api/timesheets/suggest?assetId=&date=` | `src/routes/timesheets.js` |
| **function** | `dayFigure()` → `workLog.dayTotalFor(db, { assetId, userId, day })` | `src/work-log.js:1635` |
| **whose time** | `WHERE asset_id = $1 AND user_id = $2` — the sheet owner's own sessions. Not the asset's, not everybody's. | same |
| **which day** | IST, `[midnight, +24h)`, from `Date.parse(day+'T00:00:00Z') − IST_OFFSET` | same |
| **working or wall clock** | **always working time**, via `dayStatus.countedMsByDay` — breaks, out-of-hours, weekly offs, holidays and leave excluded | same |
| **the measure switch** | **deliberately ignored.** Prompt 85's "Time spent is measured as" does not reach this figure; the comment above `dayTotalFor` gives the reason — an hour of lunch inside a long stretch would otherwise count toward the required hours, and the studio would pay for it twice. | `src/work-log.js:1620-1634` |
| **rounding** | `Math.round(seconds / 3600 × 100) / 100` — two decimals (centihours), **rounded once** from exact seconds, so a session split across two days still sums to the session | `dayFigure`, `src/routes/timesheets.js:873` |
| **a running timer** | included, capped at `min(now, end of that day)`; `open: true` is reported and the sentence adds "so far" | `dayTotalFor` |
| **an open session on a day that has ended** | capped at that day's end, **not** run up to now; counted in `openCapped` and said on screen | same |
| **a handover** | irrelevant to the figure — the filter is on `user_id`, so the worker keeps their own day (Prompt 81) | same |

### How the hint reacts (Step 1 item 2)

- **The date changes** → `tlSuggest()` refetches. It never reuses a cached figure.
- **The asset changes** → refetch, same path.
- **Staleness** → three guards: a monotonic ticket, a comparison against the
  day and asset now on screen, and a check of the server's own echoed
  `date`/`assetId`. A slow reply for asset A cannot land under asset B's name.
  While a reply is in flight the field is **cleared** rather than left holding
  the previous asset's hours.
- **A failed lookup** → the field is cleared, unlocked, and the failure is
  stated. (The catch used to be empty; it is not now.)
- **Today vs a past day inside the window** → the same endpoint and the same
  arithmetic; only `now` differs, which matters solely for an open session.
- **The page works nothing out.** The midnight split, the IST boundary and the
  open-session cap are all the server's.

## STEP 2 — PROVED ON DATA

`scripts/timesheet-day-check.js` re-derives the figure **from the raw session
rows** — clip each session to the IST day, clip to the day's recording spans,
subtract the merged leave windows, sum — and compares that with
`dayTotalFor`, with My History, and (for contrast) with the same day summed
over everybody who touched the asset.

The expectation shares the schedule and the leave list with the application —
re-deriving a studio's recording windows from the settings tables would be a
second implementation of the thing most likely to be wrong — but the clipping
and the per-person filter, which is what is under test, are this script's own.

Studio: 09:30–19:00 IST, lunch 13:00–14:00, all seven days loggable.

```
day         person       asset                rows    hint history all ppl  n  verdict
--------------------------------------------------------------------------------------
2026-12-19  Ana Reyes    Half day leave     3h 00m  3h 00m  3h 00m  3h 00m  1  ok
2026-12-21  Ana Reyes    Plain              2h 00m  2h 00m  2h 00m  2h 00m  2  ok
2026-12-21  Ana Reyes    Many               3h 45m  3h 45m  3h 45m  3h 45m  2  ok
2026-12-21  Ana Reyes    Across lunch       2h 00m  2h 00m  2h 00m  2h 00m  2  ok
2026-12-21  Ana Reyes    Across midnight    0h 00m  0h 00m  0h 00m  0h 00m  2  ok · crossing
2026-12-21  Ana Reyes    All outside        0h 00m  0h 00m  0h 00m  0h 00m  1  ok
2026-12-22  Bo Oyelaran  Plain              1h 30m  1h 30m  1h 30m  1h 30m  2  ok
2026-12-22  Ana Reyes    Past the end       1h 00m  0h 59m  1h 00m  0h 59m  1  ok
2026-12-22  Bo Oyelaran  Across midnight    1h 00m  0h 59m  1h 00m  0h 59m  2  ok · crossing
2026-12-22  Ana Reyes    Resumed            2h 00m  1h 59m  2h 00m  1h 59m  1  ok
2026-12-22  Bo Oyelaran  Shared             3h 00m  3h 00m  3h 00m  4h 30m  2  ok
2026-12-22  Ana Reyes    Shared             1h 30m  1h 30m  1h 30m  4h 30m  2  ok
2026-12-22  Ana Reyes    Handed on          3h 00m  2h 59m  3h 00m  2h 59m  1  ok
2026-12-22  Ana Reyes    Held midday        2h 00m  2h 00m  2h 00m  2h 00m  2  ok
2026-12-22  Bo Oyelaran  Hours complete     0h 15m  0h 15m  0h 15m  0h 15m  2  ok
2026-12-23  Bo Oyelaran  Many               2h 30m  2h 30m  2h 30m  2h 30m  2  ok
2026-12-23  Bo Oyelaran  Across lunch       1h 00m  1h 00m  1h 00m  1h 00m  2  ok
2026-12-23  Ana Reyes    Past the end       0h 30m  0h 29m  0h 30m  0h 29m  1  ok
2026-12-23  Ana Reyes    Resumed            1h 30m  1h 30m  1h 30m  1h 30m  1  ok
2026-12-23  Bo Oyelaran  Held midday        2h 45m  2h 45m  2h 45m  2h 45m  2  ok
2026-12-23  Ana Reyes    Hours complete     4h 00m  4h 00m  4h 00m  4h 00m  2  ok
2026-12-24  Ana Reyes    Running            1h 36m  1h 36m  1h 36m  1h 36m  1  ok · running```

### The cases that answer the question

- **Shared, 22 Dec** — Ana 1h30, Bo 3h00, the asset's day across both **4h30**.
  The hint is each person's own, and demonstrably not the asset's.
- **Handed on, 22 Dec** — Ana reads **3h00** although Bo holds the asset now.
  Prompt 81's requirement holds.
- **Across midnight** — Ana's 23:00→01:00 counts **0h** (outside hours either
  side) and reports `crossing: 1`; Bo's Tue 18:00→Wed 10:00 counts only the
  Tuesday hour on Tuesday.
- **Resumed** — the Prompt 95 shape (stopped at the day end, picked up next
  morning) splits 2h/1h30 across the two days rather than landing whole on one.
- **Half-day leave** — a 10:00–17:00 session on a first-half-leave day reads
  **3h00**: the afternoon only.
- **Running** — 1h36 and rising, with "so far" on screen.
- **A freelancer asset** — no session exists to count, so nothing is shown. The
  check could not be stronger than that: Prompt 86 forbids the timer entirely.

## STEP 3 — IN CHROME

Ana, one asset with **2h yesterday and 1h today**:

| step | the locked Hours field | the sentence |
|---|---|---|
| open for **yesterday** | `2` (locked) | *Recorded on this asset on Dec 23: 2 h. 2h to log.* |
| switch to **today**, no reload | `1` (locked) | *Recorded on this asset on Dec 24: 1 h. 1h to log.* |
| **handed-on** asset, yesterday | `3` | *Recorded on this asset on Dec 23: 3 h. 3h to log.* |
| a timer **running** 20 minutes, today | `1.33` | *Recorded on this asset on Dec 24: 1 h 20 m **so far**. 1.33h to log.* |

No page errors. The figure changed with the date **without a reload**, and the
asset dropdown narrowed with it: yesterday offered both assets, today offered
only the one Ana still works on — Prompt 81's day-aware list.

## OBSERVATIONS (no defect, nothing proposed)

1. **A sub-second difference between the hint and My History.** Four rows read
   `0h 59m` where My History reads `1h 00m`. `dayTotalFor` reconstructs instants
   from `AGE()`, an **integer-second** age, so a span can land up to 999 ms
   short; My History works from exact `UNIX_TIMESTAMP` stamps. The **hours**
   figure both produce is identical (1.0h), because of the two-decimal
   rounding — so nothing a person reads, types or files differs. Cosmetic, and
   only visible to a script printing minutes.

2. **The measure switch is honoured by My History and ignored by the Timesheet.**
   Under the default (Working time) they agree, as all 22 rows show. If a studio
   set it to Elapsed, My History would show wall-clock and the Timesheet would
   keep showing working time. That is deliberate and documented, and it is the
   right way round — but it is a real cross-surface difference under a
   non-default setting, and worth knowing before anybody flips that switch.

## WHAT I GOT WRONG BUILDING THE CHECK

Worth stating, because each one would have produced a confident wrong answer:

1. **The checker did not load the schedule mirror.** `work-schedule` reads a
   mirror that `recording-hours` fills from the database; in the server that
   happens at boot, in a script it does not. So both the expected figure *and*
   `dayTotalFor` were computed against the **seeded default** schedule, agreed
   with each other, and were quietly a quarter-hour off every morning session.
   Fixed, and the script now prints the schedule its numbers are against.
2. **The leave case shared a day with the plain case**, which zeroed the plain
   case — correct arithmetic, testing the leave rule twice and the plain rule
   not at all. The leave now has a day of its own.
3. **Two cases landed on a Sunday**, where the right answer is nought for a
   reason that has nothing to do with the question.
4. **The browser step read the asset dropdown before choosing a project**, which
   looked exactly like "the asset is not offered".

## ADDENDUM — the daily stop, which the 22 cases did not cover

Asked afterwards, and worth stating plainly: **none of the 22 was a day the
daily stop clipped.** Case 11 was named *"PRP-011 Hours complete"*, but all it
held was a session **closed with the reason** `daily_hours_reached`
(`ended_reason`), on a fixture where the switch was never turned on, no effective
date was set and no anchor row existed. A close reason is a label on a row; it is
not the rule running. So the clip itself went unexercised.

### Does `dayTotalFor` clip at the personal end?

**Yes**, when the switch is on and the date has passed, and it does it by the one
route rather than a clip of its own:

| | |
|---|---|
| `src/work-log.js:1670` | `dayTotalFor` fetches `windowsForSpan(db, userId, dayStart, dayEnd)` |
| `src/work-log.js:1693` | and hands those windows to `countedMsByDay(from, to, { schedule, windows })` |
| `src/day-status.js:453` | `windowsForSpan` appends `daily-stop.stoppedWindows(db, userId, startMs, endMs, { marks })` beside leave's and the evening rule's |
| `src/daily-stop.js:196-197` | `stoppedWindows` returns `[]` unless the switch is on **and** the date has passed |
| `src/daily-stop.js:216-222` | otherwise, per day, `endFor()` gives the personal end and `{ from: end.at, to: closesAt }` becomes a removed window |
| `src/working-time.js:642` | `endFor` is `personalDayEnd(schedule, anchorAt, requiredMs)` |
| `src/daily-stop.js:237` | and a holder of `timer.beyond_daily_hours` gets `[]` back |

So the stop is **a window removed from the day, exactly as leave is**. No
consumer clips for itself, and `recount()` is stop-aware for free.

`msByDay` (`src/work-log.js:1590`) is a **pure** function: it clips whatever
`windows` its caller hands it, delegating to the same `countedMsByDay` at
`:1598`. Its one caller, My History, fetches them from the same
`windowsForSpan` (`src/history.js:176`, used at `:188`). Under the **elapsed**
measure it removes nothing — that is what elapsed means.

### The two cases, run

A 10:00 start, the person not exempt, the session running to the close of the
studio's day:

| studio | recordable | session | switch **OFF** | switch **ON** |
|---|---|---|---|---|
| 09:30–19:00, 1h lunch (this fixture's) | 9.5h — the 19:00 close is **superseded to 20:00** by Prompt 92 | 10:00 → 19:00 | **8h** | **8h** |
| 09:30–20:00, 1h30 of breaks (the owner's) | 9h | 10:00 → 20:00 | **8.5h** | **8h** |

**At most 8h with the switch on, in both.** The two agree in the first studio not
because the rule did nothing but because the session ended **exactly at** the
personal end: the Settings preview for that studio puts a 10:00 start's stop at
**7:00 PM**, and the session stopped there. In the second it stops at **7:30 PM**,
so the last half hour is removed and the figures differ.

With the switch off the second studio also carries the sentence
*"Above the required 8 h: the daily stop was not active on this day."* — the
Prompt 98 reason line, on the day the 22 cases would have shown bare.
