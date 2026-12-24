# Prompt 98 — a Timesheet day worth more than the required eight hours

## The short of it

The figure was right. The studio's recordable day is **nine hours** — 09:30 to
20:00 less 1h30 of breaks — against a requirement of **eight**, and the rule that
would cut the ninth hour back, the daily stop of Prompt 92, **ships off**. So a
person who worked the whole day recorded nine hours and the form said nine
hours.

Nothing was recomputed and nothing stored was rewritten. One defect was latent
rather than reported, and is fixed. The rest of the work is making the reason
visible, because the owner had no way to see which part of the configuration let
the figure through.

---

## Step 0 — the proof

Built on a fixture of the owner's own shape: four recording windows (09:30–11:15,
11:30–13:00, 14:00–16:15, 16:30–20:00), weekdays, `maxDayHours: 8`.

### The "why" sheet for the reported case

| | |
|---|---|
| Daily stop switch | **off** — its shipped default |
| Effective from | unset (it lives in `presence_settings`, shared with the evening rule) |
| `timer.beyond_daily_hours` | not held by the artist; **held by every Super Admin** |
| Schedule that day | 09:30–20:00, 1h30 of breaks, a weekday |
| `requiredMinutesForDay` | 480 (8h) |
| Anchor / personal end | none — with the switch off the stop writes no windows |
| The session | 09:30 → 20:00, closed `off_hours` |
| The hint for the asset | **8h 59m** |
| The person's day, all assets | **8h 59m** |
| Typed hours | the field is locked and calculated whenever an asset is named |

Armed from before that day, the same fixture, the same session: the hint reads
**exactly 8.000h**, the anchor is 09:30 and the personal end 19:00.

### The classification

| | Cause | Verdict |
|---|---|---|
| **(a)** | the rule is not in force that day | **PROVEN — this is the owner's case.** A configuration matter |
| (b) | the person is exempt | **applies to key holders.** A Super Admin holds every key, so testing it on the owner's own account shows nothing working |
| (c) | a consumer bypasses the clipping | **absent.** `dayTotalFor` → `windowsForSpan` → `stoppedWindows` already clips; the stop's windows are appended beside leave's and presence's |
| (d) | overlapping sessions counted twice | **latent.** No route can create an overlap, but any per-asset sum double counts: measured at 9.000h + 2.750h = **11.749h naive** against a **9.000h** union |
| (e) | several concurrent timers | **absent.** `POST /:id/start` and `POST /:id/resume` both refuse a second timer with a 409 via `workLog.openForUser` |
| (f) | typed hours, not recorded time | **absent** — locked and calculated when an asset is named |
| (g) | wall-clock measure | **absent** — the hint is always working time, deliberately (lunch inside a long stretch would otherwise count toward the requirement and the studio would pay twice) |

### `scripts/over-hours-days.js`

Read-only, in the read-only guard. On the fixture:

```
2026-12-23  Ana Reyes <ana@v98.test>
   counted across 1 asset(s)  8h 59m   required 8h 00m   OVER BY 0h 59m
     09:30-20:00  off_hours             62205077
   the stop in force that day  NO (switch off)
   exempt from it              no
   sessions overlap            no
   CAUSE  not_in_force
```

It classifies against the configuration **of that day**, not today's, and exits
non-zero on `in_force` or `overlap` — the two that would be defects.

---

## What was configuration and what was a defect

| | |
|---|---|
| **Configuration** | the nine-hour day against an eight-hour requirement, and the stop being off. Reported, not "fixed": arming it is the owner's call, and it changes what the studio records |
| **Defect (latent)** | a day total built by adding per-asset figures double counts a minute two rows cover. No route can produce such a day, but the figure feeds what a person checks their day against, and an impossible number cannot be explained after the fact |

---

## What changed

**`workLog.dayUnionFor(db, {userId, day, now})`** — the union first, the counting
second. The raw intervals are merged, and only then intersected with the schedule
and the windows, so a moment belongs to the day once however many rows cover it.
It asks `windowsForSpan()` exactly as `dayTotalFor()` does, so the stop, the
evening rule and leave reach it by the same route and no consumer clips on its
own.

**`dailyStop.overRequiredReason` / `overRequiredMessage`** — mirrored to the page
character-for-character. The whole table:

| over | in force | exempt | reason | sentence |
|---|---|---|---|---|
| yes | no | — | `not_in_force` | Above the required 8 h: the daily stop was not active on this day. |
| yes | yes | yes | `exempt` | Above the required 8 h: your role is exempt from the daily stop. |
| yes | yes | no | `unexplained` | Above the required 8 h, and the daily stop was active — please report this day. |
| no | — | — | `null` | *(nothing)* |

`in force` is asked of **that day's** start instant, not of today.

**`GET /timesheets/suggest`** also returns `dayAllAssets`, `dayAllAssetsLabel`,
`dayAssets`, `requiredHours`, `requiredLabel`, `overReason`, `overMessage`,
`dailyStopInForce`, `dailyStopExempt`. A hint and nothing more: it does not
touch the locked field, the typed hours, or the exact-hours submit rules.

**Settings → Daily Stop** gained a "Who it covers" note: in force from the date,
or switched on but not in force, or switched off; the active headcount the rule
covers; the exempt designations with their counts; and the sentence that matters
most — *a Super Admin holds every permission and is always exempt, so testing it
on your own account will not show it working.*

### Files

| File | |
|---|---|
| `src/work-log.js` | `dayUnionFor` |
| `src/daily-stop.js` | the mirrored reason block |
| `src/routes/timesheets.js` | the day beside the asset, and the reason |
| `src/routes/daily-stop-settings.js` | `coverage()` |
| `public/index.html` | the mirror, the hint's extra line, the coverage note |
| `scripts/over-hours-days.js` | new, read-only |
| `tests/over-required-hours.test.js` | new, 12 cases |
| `tests/over-required-browser.test.js` | new, 4 cases in Chrome |
| `tests/audit-scripts-read-only.test.js` | the new script added to the guard |

No migration. No new permission. No new settings key — the coverage summary sits
behind the existing `settings.recording_hours`.

---

## Verification

`--test-concurrency=1`, 256 test files, 54 minutes.

**4178 tests: 4175 pass, 1 fail, 2 skipped.**

The one failure is `tests/project-edit-browser.test.js:244` — *"public/index.html
has 6 intervals; a new polling loop has been added"*, a cap of five that has read
six since before this prompt. This work adds no interval.

**On the tree hashes, honestly.** The suite ran against tree `9a7c736a…`, and
the tree is now `4ee3189e…`. The difference is this report file, committed while
the suite was still running. No test reads it — `docs/permission-snapshot.txt` is
the only file under `docs/` any test opens — so nothing in the run was affected,
but the hashes are not identical and saying they were would be false.

### Mutations

| # | Mutation | Caught by |
|---|---|---|
| 1 | the hint skips the personal-end clipping | *armed, the same day is clipped exactly*; *every surface agrees* |
| 2 | the per-day union splitter skips it | those two, plus **THE GUARD** |
| 3 | overlapping sessions counted twice | *a minute covered twice is counted once* |
| 4 | the day total sums per asset instead of the union | four cases, **after the test was extended** |
| 5 | the reason line shows the wrong reason | four cases, including the mirror |
| 6 | the Settings summary ignores the effective date | *in force only when the date has passed* |
| 7 | exempt roles clipped | *an exempt role is not clipped*; *a person's day ending* |
| 8 | nobody is clipped | four cases, including **THE GUARD** |

**Mutation 4 survived the first pass**, and the gap was mine: the overlap case
proved `dayUnionFor` in-process and stopped there, which is not where the owner
reads it. A handler that added the per-asset figures up instead of asking for the
union passed every assertion in that test. The case now asks the route too, and
the mutation fails four tests.

### Three fixture facts that each looked like a missing clip

Worth recording, because each produced a confident wrong reading before it was
understood:

1. **`work_sessions.seconds` is a cache**, written by `close()` from
   `countedSeconds()`. The Assets List, the panel, the P&L and the reporting API
   **sum that column** rather than recomputing. A fixture that inserts rows by
   hand and leaves it NULL makes all four read zero — the agreement case first
   failed with 8h on the hint and 0h on everything else.
2. **My History draws no day before the account existed** (`src/history.js`).
   Every fixture here makes its people today and works a day in the past, so the
   honest fix is to backdate the account, not to widen the range.
3. **The P&L counts delivered work only** (`src/pnl-hours.js`: "Work sessions on
   assets that have reached DELIVERED"). An in-progress asset reads zero there
   and that is correct.

With all three met, every surface reads the same figure under the armed rule —
the hint, the day across all assets, My History, the Assets List, the P&L and the
reporting API, **8h each**, and none above the requirement.

### One pre-existing race, recorded not fixed

The Settings browser case is driven the way `tests/daily-stop-browser.test.js`
drives the same section — signed in and nothing else waited on. Waiting for the
board's project dropdown first, as this file's other cases must, puts the
Settings render alongside the board's own async work; `renderSettings` then
throws out of whichever section is between its `innerHTML` write and its lookups
(`renderSchedule`, `renderChatSettings`, `renderLeaveSettings` and nine more at
once), the tab shows *"This tab could not load"*, and the section asked for never
appears. That predates this work and is not touched by it.

---

## What the owner should decide

Arming the daily stop is the only thing that makes a nine-hour day read as eight.
Two notes before doing it:

- **A Super Admin is always exempt**, so checking it on the owner's own account
  will show it doing nothing.
- The evening rule of Prompt 90 and the stop **share one effective date**. Until
  the evening rule is on, the hour between 19:00 and 20:00 counts for everyone
  with a timer running, whether or not they have Forge open.

Leaving it off is a defensible choice — the figure is then the true one, and the
form now says so in words.
