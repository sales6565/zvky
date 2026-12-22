# PROMPT 95 — FINAL REPORT

## STEP 0, WITH THE PROOF FIRST

### 1. The exact code path that sets Hold

**There is none.** Reproduced with a controlled clock
(`scratchpad/repro95.js`), three cases, reading back `assets.status`,
`asset_events`, the session reason, `heldFor()` and the badge the page
draws from it:

| case | asset status after | asset_events written | session reason | badge BEFORE | badge AFTER |
|---|---|---|---|---|---|
| A. recording day ended (`pauseOverdue`) | `in_progress` | `assign` only | `off_hours` | Outside working hours | Outside working hours |
| B. their hours complete (Prompt 92) | `in_progress` | `assign` only | `daily_hours_reached` | **On hold** | Day complete |
| C. a person pressed Hold | `in_progress` | `assign`, `hold` *(actor named)* | `held` | On hold | On hold |

No automatic path writes a status, and none writes an `asset_events`
status row. `grep` for a status write finds exactly one place —
`src/asset-transition.js:80` — plus the migration's repair.

**And the state is not merely unwritten, it is unrepresentable.** `hold`
is absent from `STATUS_VALUES` in `src/migrate.js:2597` and the CHECK
constraint `chk_assets_status` rejects the write. An asset in this
application cannot carry the status at all. Pinned in
`tests/day-end-hold-repair.test.js`.

**What the studio was reading was the label.** `describePause`
(`src/work-log.js`) answered one boolean, `byStudio`, true only for
`off_hours`; `pauseWords` on the page fell through to
`{ short: 'On hold', why: 'Time from then until it is resumed is left
out of Time Spent.' }` for everything else, with `resumesItself` falsy —
so the panel also said *press Resume*. That was correct while the only
other reason was somebody pressing Hold. Prompt 92 added
`daily_hours_reached` to `PAUSE_REASONS`, and from that moment a timer
stopped because the person's hours were complete announced itself as a
hold **and told them to press a Resume that Prompt 92's own rule then
refuses for the rest of the day**. `on_leave` and `project_hold` had the
same fall-through.

**Which close paths were affected:** `daily_hours_reached` (the daily
stop, Prompt 92) and `on_leave` (`sweepLeave`) read as holds;
`project_hold` read as a hold, which is defensible but unspecific;
`off_hours` — the schedule end, the late sweep and the lunch pause — was
always correct. **Notifications fired:** none wrongly. `work_paused` and
`work_paused_day_complete` already existed and were already distinct; no
email was ever sent on any of these paths.

### 2. Lunch, `resumeOverdue`, and the start validators

Lunch and the day's end are **the same mechanism**: `pauseOverdue` closes
with `off_hours` whenever `isRecording(now)` is false — a break counts —
and `resumeOverdue` reopens it when recording resumes, **already across
days**, through the same `start()` a person's button calls, with the
assignee check, the workable-stage check, the project-lifecycle check,
the one-active-task rule, the previous-day timesheet gate and Prompt 92's
own refusal. `close()`'s `REASONS` are listed at `src/work-log.js:46`;
`PAUSE_REASONS` (what reads as paused) at `:82`. A person can have one
running timer at a time (`openForUser`).

So **most of item 2 already existed.** Three things did not: the
`daily_hours_reached` reason was never resumed (the `WHERE` asked for
`off_hours` alone); a refusal was a `continue` and a server log, so "my
timer did not come back" was unanswerable; and nothing lapsed, so a sweep
down for a week handed timers back on the wrong day.

### 3. Assets held by an automatic action, in production-like data

**Zero, and unrepresentable** — see above. The read-only query is in
`scripts/fix-day-end-holds.js` (`SUSPECT`), and on the reproduction
database it reports:

```
HOW SESSIONS WERE CLOSED, ACROSS THE WHOLE DATABASE
  held                   1
  off_hours              1
  daily_hours_reached    1

ASSETS HELD BY SOMETHING OTHER THAN A PERSON
  none. Every hold in this database names the person who made it.
```

### 4. How the dashboard, counters and the Hold list treat them

There is no Hold list fed by pauses. The Admin Dashboard reads
`found.row.held` only to word a nudge (`src/routes/admin-dashboard.js:372`,
`:1253`). The badge appears on the Assets List (`public/index.html:11285`)
and the board card (`:12032`); the panel sentence at `:14981`. Counters do
not read the pause state at all.

## WHAT CHANGED

**Item 1 — the labels and two assertions.** `pauseClass(reason)` classifies
every reason once, on the server, mirrored to the page character for
character. `day_complete`, `leave` and `project` each got their own
sentence, each saying plainly that it is **not a hold**, with the
day-taking ones told when they come back. `nextWorkingOpening()` was
needed because `nextOpening()` answers "later today" when asked from
inside the studio's window — so a personal end at 19:30 was promising a
resume "on the next working day" at 7:30 PM. Two assertions now keep the
finding true: `close()` refuses `REASONS.held` without `byPerson` (only
`hold()` opens it), and a hold event must name an actor.

**Item 2 — the resume.** `resumeOverdue` widened to both day-end reasons.
`pending_timer_resumes` is a **ledger, not a queue**: the paused session
still says what could come back, the ledger says whether it is still owed,
and every guard settles a row with its reason. `eligible_date` carries the
working day the resume is for — a row past it lapses as `stale`, which is
the whole staleness rule. A cross-day resume is clamped to today's
stretch: the back-dating is right and stays, but it leans on the window
being shut overnight, and a hand-edited schedule that is not would have
the intersection credit a night nobody worked.

**Items 3–6.** Switch *Resume timers automatically on the next working
day*, **default on**, Super Admin, audit-logged, in the Daily Stop section
behind `settings.recording_hours` — **no new settings key**: it is the
third switch about one thing. Permission `timer.auto_resume`, **every
role by default** (every role can already press Start), grantable through
role groups, pinned in the defaults test and the snapshot. `work_paused_day_complete`'s
second sentence corrected; new `work_resume_lapsed`. `scripts/time-audit.js`
prints the close reason, the resumes owed, and any actorless status write.
`scripts/fix-day-end-holds.js` reports and repairs.

## THE MUTATION TABLE — 21 applied, 21 caught

Each was applied to a clean worktree of a committed tree
(`git worktree add --detach`), never `git checkout -- .` in the working tree.

| # | mutation | caught by |
|---|---|---|
| 1 | the day-end close writes a hold | the resume suite, end to end |
| 2 | the daily stop writes a hold | *the daily stop records its own reason* **(added for this)** |
| 3 | the `byPerson` gate accepts a system hold | *a hold cannot be written without a person* |
| 4 | resume a person's own hold too (`PAUSED_SQL`) | *only a day-end pause is eligible* |
| 5 | never lapse a stale row | *a row whose working day has passed lapses* |
| 6 | resume with a changed stage | *only a day-end pause is eligible* |
| 7 | resume for a different assignee | *only a day-end pause is eligible* |
| 8 | bypass the previous-day timesheet gate | *an owed timesheet stops the resume* **(added for this)** |
| 9 | drop the one-active-task guard | the resume suite, end to end |
| 10 | drop the cross-day clamp (backfill the night) | *a timer paused yesterday comes back this morning* |
| 11 | queue a resume for outsourced work | *outsourced work is never owed a resume* **(added for this)** |
| 12 | ignore the switch | *the switch off owes nothing and resumes nothing* |
| 13 | ignore `timer.auto_resume` | *without the key the round stays down* |
| 14 | the ledger stops vetoing a settled row | *a row whose working day has passed lapses* |
| 15 | the repair script touches a person's hold | *a hold a person made is never touched* |
| 16 | the dry run writes | *a clean database reports none* |
| 17 | the restore ignores "acted on since" | the browser suite |
| 18 | the page copy drifts from the server copy | *the page and the server classify with the same code* |
| 19 | drop the lapse notice kind | *a round that did not come back is told to its owner* **(added for this)** |
| 20 | a break needs a ledger row (lunch changes) | *a break is not owed anything* |
| 21 | the gate accepts a hold with no actor | *a hold cannot be written without a person* |

**Four mutations survived the first pass and the suite was extended for each**
— the daily stop's reason, the timesheet gate, outsourced work, and the lapse
notice. Each gap was the same shape: the machinery was asserted and the
outcome was not.

## THE BEHAVIOUR TABLE

| when the clock stops | reason written | badge | panel says | comes back |
|---|---|---|---|---|
| the studio's recording day ends | `off_hours` | Outside working hours | the day ended; starts again on its own | next working day's opening |
| a break | `off_hours` | Break | starts again on its own at *(time)* | the same morning, as always |
| a studio holiday | `off_hours` | *(the holiday's name)* | closed for *(name)*; not recorded | the next open day |
| their hours are complete | `daily_hours_reached` | **Day complete** | **not a hold**; starts again on its own | next working day's opening |
| on leave for part of the day | `on_leave` | **On leave** | **not a hold**; recording opens again *(time)* | never on their behalf |
| the project goes on Hold | `project_hold` | **Project on hold** | the project was paused; the task is still yours | never on their behalf |
| a person presses Hold | `held` | On hold | left out of Time Spent | on their Resume |

Only the last is called a hold, and it is the one somebody pressed. The asset's
stage is unchanged in every row.

## VERIFICATION

Full suite on a frozen tree, `--test-concurrency=1`:

```
TREE BEFORE  1eb9149dc4606112710800ca0d5cef56d6d36fc0
TREE AFTER   1eb9149dc4606112710800ca0d5cef56d6d36fc0   (identical, worktree clean)

# tests 4148   # pass 4145   # fail 1   # skipped 2   # duration 1,914s
```

**One reported failure, pre-existing and untouched:**
`project-edit-browser.test.js:244` — *the permission poll rides the interval
that was already there*. It caps `public/index.html` at five `setInterval`
calls and the page has six; it was six before this prompt, and this work adds
none (`git diff 755d0f9..HEAD -- public/index.html | grep -c '^+.*setInterval'`
→ 0).

Two earlier runs were taints rather than results — I edited the tree while they
were in flight — and are reported only as failure-finders. Between them they
found five real problems, all fixed and all in the final run: the missing
notification heading, two snapshot/accounting entries for the new key, a
browser retry too short under load, and **the `isOwed` regression**, which was
the serious one.

## WHAT I GOT WRONG ALONG THE WAY, AND WHAT IT COST

- **`isOwed` read a missing ledger row as "not owed".** That silently broke the
  overnight resume for every session paused before the table existed —
  including the one somebody left running the evening before the deploy. Found
  by a holiday test that had always resumed its stretch and stopped. Now the
  veto is only ever exercised by a row that exists and has been settled.
- **The repair script's first version swallowed a failed read into "none".**
  It printed the same word for a clean database and a broken query, which is
  the one thing a script like this must never do. A failed read now exits
  non-zero.
- **Four mutations survived the first pass**, each because the suite asserted
  the machinery and not the outcome. Listed in the table above.

## DECISIONS NOT WRITTEN IN THE BRIEF

1. **`pending_timer_resumes` is a ledger with a veto, not a queue.** The brief
   describes a table that is "processed" at the next working day's start. The
   paused session row has driven the resume since lunch breaks were built, and
   a second structure deciding *whether to resume* would be a second answer to
   that question. So the session says what could come back and the ledger says
   whether it is still owed. One mechanism, two facts.
2. **No new settings key.** The switch sits behind `settings.recording_hours`,
   which the recording window and the daily stop already use.
3. **`timer.auto_resume` defaults to every role**, because starting a timer is
   not gated by a key at all — so the brief's "every role that can start timers
   today" is everybody. It exists so a studio *can* withhold it.
4. **Nothing is backfilled at deploy.** The ledger starts empty. Combined with
   decision 1 as corrected, a pause older than the migration keeps exactly the
   behaviour it has today.
5. **A break is excluded from the ledger entirely**, so the same-day lunch
   resume is untouched. The discriminator at pause time is the schedule
   ("recording picks up again later today"); at resume time it is the pause's
   IST day against today's — asking the schedule there would have let every
   stale row through as a break, which it did until a test caught it.
6. **The repair script is kept although it finds nothing.** A report of zero
   from a script shown finding a planted one is the only honest form of "this
   did not happen".
7. **A cross-day resume is clamped to today's stretch** — a hardening the brief
   does not ask for, added because a fixture exposed that the back-dating leans
   on the window being shut overnight.
