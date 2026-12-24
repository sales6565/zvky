# Prompt 100 — an On Site day fills the whole day

## The short of it

**(b): the range was a full day and the Timesheet fill halved it.** Nothing had
stored a half — `onsite_ranges` had no day-part column at all — and the fill
read that absence as one, filing four hours labelled "On Site (second half)"
while the exact-hours rule went on asking for eight.

Reproduced on the screenshot's own dates before a line was changed, fixed, and
held by 16 server cases and 4 in Chrome.

---

## STEP 0 — where the half came from

### 1. The label and the 4h

| | |
|---|---|
| `src/vacation-timesheet.js:381` | `const whole = isFullDay(day.portion)` |
| `:186` | `isFullDay = (portion) => portion === PORTIONS.full` |
| `:395` | `const hours = whole ? full : halfOf(full)` |
| `:401` | `const half = day.portion === PORTIONS.first_half ? 'first half' : 'second half'` |

The stored field is **`user_day_status.portion`**, which `day-status.mark()` wrote
as `kind === KINDS.leave ? portion : null` — leave-only, deliberately, because a
portion names a leave *window*. So an On Site row's portion was **always NULL**.

The default was **nothing at all**: `src/onsite-ranges.js:237` (add) and `:413`
(edit) passed `days.map((date) => ({ date }))`, with no portion. Three defaults,
each defensible alone, composing into a wrong answer — a missing portion meant
"not a full day", and "not first half" meant "second half".

### 2. The owner's case: **(b)**

A fixture of the same shape, on the same dates:

```
user_day_status:
  Mon Dec 21  kind=onsight  portion=NULL  sub=on_site_csr2_on_site
  Tue Dec 22  kind=onsight  portion=NULL
  Wed Dec 23  kind=onsight  portion=NULL

timesheet_entries:
  Mon Dec 21  on_site  4.00h  "On Site (second half)"  (onsight)
  Tue Dec 22  on_site  4.00h  "On Site (second half)"
  Wed Dec 23  on_site  4.00h  "On Site (second half)"

week view:  dayMark {kind: onsight, portion: null, label: "On Site", required: true}
            status draft
```

The mark says "On Site" and the day says it is **required**; only the fill
disagreed.

**And the two fill paths disagreed with each other.** `sweepMarks`
(`src/vacation-timesheet.js:650`) has always coalesced `row.portion ||
PORTIONS.full` — the minute tick would have filled a whole day. The immediate
fill won because the sweep skips a day that already has a line.

### 3. Every consumer, and which honoured what

| Consumer | What it asks | Before |
|---|---|---|
| **Timesheet fill** (`vacation-timesheet.materialise`) | the hours | ✗ halved on anything but `'full'` |
| **The exact-hours rule** (`timesheet-hours-rule.requiredCentiFor` → `isHalfDayLeave`) | what the day owes | ✓ halves only for `kind === 'leave'` — **this asymmetry is what produced "4h of 8h"** |
| **People to follow up** (`follow-up.js:100`) | a label | ✓ On Site takes its own branch before the portion line |
| **My History** (`history.js:375`) | a label | ✓ same |
| **The download** (`timesheet-export.js`) | the stored line | inherits ✗ |
| **The reporting API** (`api-registry.js`) | the stored line | inherits ✗ |
| **day_status** (`mark()`) | stores the portion | ✓ (and was the root: it stored none) |
| **Work Efficiency** | — | **no available-hours denominator exists.** It is man hours ÷ time spent on the same assets, so an On Site day never enters it. The brief's item 5 assumes otherwise |

### 4. The counts

`onsite_ranges` had **no day-part column**, so **no row could be stored as a
half**: every affected line came from the fill, not from a choice. On the test
data: 1 range, 3 lines, all draft, all labelled "(second half)", 12h filed where
24h was owed.

The read-only production query is `scripts/onsite-halfday-check.js`, which
reports both populations separately — ranges somebody chose a half for, and
lines a full day was filed as a half — split by whether the day can still move.

---

## What changed

**`src/onsite-day.js`** (new) states the default once and is mirrored to the page
character for character: `onsiteDayPart`, `onsiteIsHalf`, `onsiteDayLabel`,
`onsiteHoursFor(dayPart, requiredHours)`. Null, `''`, an unknown string and a
row written before the column existed are **all a full day**. A half is
something somebody picks.

The hours come from **the day's own requirement**, asked of the exact-hours rule
rather than taken as a constant, so the fill and the rule it must satisfy cannot
drift.

| File | |
|---|---|
| `src/onsite-day.js` | the shared function |
| `src/migrate.js` | `onsite_ranges.day_part`, default `'full'` — which is what every existing row *is* |
| `src/day-status.js` | `mark()` keeps the portion for On Site as well as leave |
| `src/onsite-ranges.js` | add and edit carry the part; omitted on an edit means **keep** |
| `src/routes/onsite.js` | `dayPart` in and out, named in words in the audit entry |
| `src/routes/timesheets.js` | `onsiteHalfRecorded`, and the auto-submission label names its own source |
| `src/vacation-timesheet.js` | a missing portion is full; `clearRange` leaves a day somebody else closed alone |
| `public/index.html` | the mirror, the Day choice, the badge, the correction, the day note |
| `scripts/onsite-halfday-check.js` | the read-only report, with no `--apply` at all |

### Two things that follow

A full On Site day now **satisfies the rule on its own**, so it auto-submits as a
leave day does — a half-filled day never reached the requirement and so was never
submitted. And the auto-submission label, which was the **vacation's** words for
every auto-submitted day whatever filed it, now names its own source: an On Site
day reads "Auto (On Site)", a leave day "Auto (Leave)".

---

## One defect found while testing, and it was mine

The repair reaching into the past took the lines off a day an approver had
already **decided** and left it empty: `clearRange` deleted its own lines with no
status check, while the reopen beside it had always been scoped to
`auto_submitted = 1`. The same rule governs both halves now — a submission the
system made is ours to undo, one a person made is not.

---

## Verification

`--test-concurrency=1`, 258 test files, 46 minutes, on frozen tree
`23a2aa3d…` (hash taken before and after; the tree was clean throughout).

**4195 tests: 4192 pass, 1 fail, 2 skipped.**

The one failure is `tests/project-edit-browser.test.js:244` — *"public/index.html
has 6 intervals; a new polling loop has been added"*, a cap of five that has read
six since before this prompt. This work adds no interval.

Prompt 100's own cases: **16 on the server, 4 in Chrome**, all passing.

### Two assertions that were about the old shape, not the rule

The first run of the full suite failed three further cases, and each was a test
reading something that had legitimately changed:

- The hours-rule suite reads the fill expression **off the source** to prove a
  half day is filled at half the hours. The expression changed; the scan reads
  it as it now stands and additionally asserts the On Site branch asks the
  shared function.
- A vacation case compared `resumeOverdue()`'s return to a bare `[]`. That array
  carries `lapsed` hung off it (Prompt 95) **except** on the early return it
  takes outside the working window, which hands back a plain `[]` — so the
  assertion passed or failed **by the time of day the suite ran**: green
  overnight, red in studio hours. It now asserts what it means.

### Mutations

| # | Mutation | Caught by |
|---|---|---|
| 1 | the default flipped back to second half | 7 cases, server and browser |
| 2 | a full day halved in the fill | 11 cases |
| 3 | a consumer ignores the day part (`mark()` drops it) | 3 cases, including the consumer-agreement one |
| 4 | the label shown for a full day | 6 cases |
| 5 | a submitted day rewritten | *"Change to full day" refiles the days that can still move* |
| 6 | the repair allowed without `onsite.manage` | *the repair needs the manage key* |

**Mutation 6 survived twice**, and both times the gap was mine. The first version
used an artist, who holds no On Site key at all and was refused by
`requirePermission('onsite.view')` before `mayManage` was ever consulted. The
second gave a coordinator the view key but no reach, so `mayActOn` refused —
also a 403, indistinguishable. Only when Tam reports to the reader, and the case
asserts the refusal *names the marking key*, does deleting the gate fail.

### Four of my own assertions were wrong before the code was

The hours rule ships **off**, so the first fixture proved nothing about "4h of
8h". A soft delete leaves a past day marked, so re-adding on one date collided.
The On Site list shows ranges that have **not ended**, so a past range was
absent. And `String(aDate).slice(0, 10)` is `"Mon Dec 21"`, not an ISO day —
which read as "the approved day lost its line" when the line was there, and as
"0h" on a browser card that had 8h on it.

---

## What the owner should know

- **Existing lines are not rewritten.** A day still in draft is refreshed when
  somebody presses "Change to full day"; a submitted or decided day keeps what
  it was recorded with and says so on the card: *"On Site day was recorded as a
  half day."*
- **The correction is a decision, not a migration.** It is one click per range,
  behind the existing "Mark On Site" permission, audit-logged with the before and
  after. The script only reports.
- **Half days are now possible** and were not before. Use one only when somebody
  is on site for half the day; the other half is theirs to file as normal.
