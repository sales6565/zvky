# PROMPT 96 — FINAL REPORT

## STEP 0, THE PROOF FIRST

### The cause, in plain sentences

**The dropdown and the server asked two different questions, and nothing
reconciled them.**

- The Employee dropdown filled itself from **`GET /users?status=active&limit=500`** —
  the studio roster. That endpoint carries **no visibility narrowing at all**
  beyond requiring the `user.view` key: `src/routes/users.js:200` builds
  `… FROM users WHERE 1=1` and adds filters for status, search and department,
  but never a scope clause. The page's own comment above the picker claimed
  "scoped by the server to the people this viewer may see". It was not.
- The Add, Edit, Delete and day-expansion routes asked **`followUp.inScope`**
  (`src/follow-up.js:399`) — "is this person a `project_members` row, an
  `asset_assignments` row, or an `assets.assignee_id`, in a project you can
  see", or everybody for a `projectScope === 'all'` role.

So the form offered the studio and the server accepted a fraction of it.

### Which side was wrong: both, in opposite directions

The dropdown was too wide — a team lead has no business being offered the whole
studio. But **the server's set was too narrow to have been anybody's intention**,
and that is the more important half. It excluded:

1. **the actor themselves** — although a studio-wide actor could always mark
   themselves, so the asymmetry was accidental rather than a rule;
2. **a project's own team leads** — who appear in none of the three membership
   tables `inScope` reads;
3. **every active employee not holding an asset at that moment** — which is
   exactly the state somebody is in *when you send them on site*. A person going
   to a client's office for three days is very often between assets. The one
   case the feature exists for was the one case it refused.

### The actor × employee table, before

Fixture: one project; the manager (coordinator, `assigned` scope) and the lead
(team_lead, `team` scope) are its team leads; Priya holds an asset in it;
**Tamoghna reports to both and is in no project and holds no asset**; one
inactive account; the Super Admin owns the project.

| actor | employee | dropdown | server | said |
|---|---|---|---|---|
| Super Admin | Tamoghna | listed | ✓ | — |
| Super Admin | Priya | listed | ✓ | — |
| Super Admin | inactive | not listed | 422 | That account is deactivated. |
| a manager | **Tamoghna** | **listed** | **403** | **That is not somebody you can see.** |
| a manager | Priya (holds an asset) | listed | ✓ | — |
| a manager | the lead | listed | 403 | That is not somebody you can see. |
| a manager | **themselves** | listed | 403 | That is not somebody you can see. |
| a team lead | **Tamoghna** | **listed** | **403** | **That is not somebody you can see.** |
| a team lead | Priya | listed | ✓ | — |
| a team lead | the lead (themselves) | listed | 403 | That is not somebody you can see. |

Ten rows, **six disagreements**. The owner's exact case is the fourth and eighth.

### And the table after

Every row now agrees: each person the picker offers is accepted, each it
withholds is refused. `tests/onsite-subjects.test.js` asserts that equality over
all 21 actor × employee pairs rather than only the owner's case — a test for the
reported case alone would pass on a fix that merely widened the server enough to
cover Tamoghna.

### `scripts/onsite-can-add.js` on the owner's case

```
ACTOR     Lead Person <lead@r96.test>
          designation team_lead   project scope team
EMPLOYEE  Tamoghna Das <tamoghna@r96.test>

RULE BY RULE
  onsite.view              yes
  followup.mark_onsight    yes
  studio-wide project scope no
  timesheet.all            no
  the employee is active   yes
  reports to the actor     yes — through a reporting column
  is the actor themselves  no
  projects the actor sees  1 (Quantum Fortune)
  in the actor's projects  no            <-- the old rule read only this line

VERDICTS
  the dropdown offers them  YES
  the server accepts them   YES   [ok]
  people in reach           4 (scope: reach)

  The form and the server agree, which is what they are built to do.
```

### Half-created rows: zero

The check precedes every write in all four routes (`mayActOn` at the top,
`onsite.addEntry` / `editEntry` after), so a refusal never reached a write.
Confirmed zero `onsite_ranges` rows in the reproduction database.

## THE RULE NOW IN FORCE

```
studio-wide project scope, or the timesheet.all key  ->  every ACTIVE employee
anybody else with followup.mark_onsight              ->  the UNION of
                                                           their reporting line,
                                                           the people in projects
                                                             they can see,
                                                           those projects' leads,
                                                           and themselves
inactive accounts                                    ->  never, at any scope
```

**A union, deliberately**, so every id the old server rule accepted is still
accepted — the fix is additive by construction and nobody loses anybody.

**Self is in**, and that is a correction: a studio-wide actor could always
arrange their own trip, so refusing everybody else their own name was an
accident of the rule rather than a decision.

**The reporting half reads the three reporting columns directly**
(`reports_to_id`, `team_lead_id`, `reports_to_l2_id`) rather than
`readableUserIds`, which gates them on `timesheet.team`. Gating On Site on a
*timesheet* key is a coupling worth refusing: the key governs whose timesheets
you may read, and a lead whose studio has not granted it is still the person
responsible for their artist's trip. Proven, not assumed — the fixture's lead
had `team_lead_id` pointing at them and was still refused until this changed.
`timesheet.all` **is** still honoured, which is what the brief asks for in so
many words: a studio-wide visibility key the Timesheet people list already uses.

## EVERY PLACE THAT ASKS THIS QUESTION

| place | asked before | asks now |
|---|---|---|
| the Employee dropdown | `GET /users?status=active` — the whole roster | `GET /onsite/subjects` → `onsiteSubjectsFor` |
| Add On Site (POST) | `followUp.inScope` | `onsiteSubjectsFor` |
| Edit On Site (PATCH) | `followUp.inScope` | `onsiteSubjectsFor` |
| Delete On Site (DELETE) | `followUp.inScope` | `onsiteSubjectsFor` |
| the row expansion (`/:id/days`) | `followUp.inScope` | `onsiteSubjectsFor` |
| the tab's own list and summary | `followUp.inScope` | `readableSetFor` (the same reach, without the active filter) |

**Deliberately left alone, and why:**

- **People to follow up (Prompt 78)** keeps `followUp.inScope` through its own
  `reachable()`. It is a different screen answering a different question — "whom
  may I chase about today" is about people with work in your projects, which is
  what that set is for — and the brief says to unify only what was already meant
  to match. Its dropdown is the follow-up list itself, built from the same scope,
  so the two sides there already agreed and still do.
- **`/timesheets/people`** keeps `readableUserIds`. It answers "whose timesheet
  may I read", which the timesheet keys are for.
- **The Timesheet's own On Site option** is a person filling their own sheet and
  asks nobody's reach.

**One difference between the two On Site answers, stated rather than hidden:**
arranging a trip is active accounts only; *reading* the tab's Ended and Deleted
views is the same reach **without** that filter, so a trip somebody took before
they left the studio does not vanish from the history. Fixing only the dropdown
and the routes left a third disagreement behind them — the lead could create
Tamoghna's entry and then not see it — which the owner's-case test caught within
the hour.

## FILES CHANGED

| file | what |
|---|---|
| `src/onsite-subjects.js` | **new** — the one decision, the reasons, the sentences, the mirror block |
| `src/routes/onsite.js` | four checks and the list scope now go through it; `/onsite/subjects` added; the dead `follow-up` require removed |
| `public/index.html` | the picker asks `/onsite/subjects`, explains an empty list, and carries the mirrored reason function |
| `scripts/onsite-can-add.js` | **new** — read-only, prints each rule's own verdict for one pair |
| `tests/onsite-subjects.test.js` | **new** — 7 tests, the 21-pair equality among them |
| `tests/onsite-subjects-browser.test.js` | **new** — 5 Chrome cases |
| `tests/audit-scripts-read-only.test.js` | the new script added to the read-only guard |

No migration. No setting. No new permission key — the tab's existing
`onsite.view` and `followup.mark_onsight` are unchanged, and the fix needed
neither a new grant nor a wider one.

## THE MUTATION TABLE — 10 applied, 10 caught

Each applied to a clean worktree of a committed tree, never
`git checkout -- .` in the working tree.

| # | mutation | caught by |
|---|---|---|
| 1 | the dropdown asks for the roster again | the Chrome suite; the picker-endpoint guard |
| 2 | the server narrows below the dropdown | 6 tests, including the owner's case |
| 3 | ids compared as numbers rather than strings | 6 tests |
| 4 | inactive accounts offered | 3 tests **(after two real test defects were fixed — see below)** |
| 5 | Super Admin limited to the reach rule | 3 tests |
| 6 | projects no longer consulted (Acting TL reach lost) | *the reach really contains the people it is supposed to* **(added for this)** |
| 7 | the page copy drifts from the server copy | the mirror test |
| 8 | Edit and Delete skip the function | *Edit and Delete ask the same question as Add* |
| 9 | the refusal names the out-of-reach person | *refused with a reason they can act on* |
| 10 | the list goes back to the old narrow scope | the owner's case (create-but-cannot-see) |

### Two mutations that survived, and what each exposed

Both survivals were **defects in my own tests**, not in the fix:

- **n6** showed that an equality test cannot catch a rule that narrows *both*
  sides. The picker and the routes read one function by design, so a change
  that stops consulting projects leaves them agreeing — about the wrong answer.
  A second test now names who must be in each actor's reach.
- **n4** showed two things at once. The active rule existed in **three** places
  (the filter, the route's SQL, and the reason function's ordering), so deleting
  the real one changed nothing observable; the route now reads the answer rather
  than recomputing it. And the test meant to cover it **asserted nothing**: it
  called `onsiteSubjectsFor` in the test process, where `src/db` points at the
  base `zvkytest` while the fixture's server runs against `zvkytest_<suffix>`,
  so the call queried a different database. That same test also left a
  connection pool open, which **hung** the suite after every test had printed
  `ok` — it cost two mutation batches, one of which was killed at its
  thirty-minute limit, before the timeout pattern gave it away.

## TEST COUNTS AND VERIFICATION

New: **8** server tests (`tests/onsite-subjects.test.js`) and **5** Chrome cases
(`tests/onsite-subjects-browser.test.js`). The equality one alone covers 21
actor × employee pairs.

Full suite on a frozen tree, `--test-concurrency=1`:

```
TREE BEFORE  7e6a0163a9759c7c002cd606bb367515177d5dd7
TREE AFTER   7e6a0163a9759c7c002cd606bb367515177d5dd7   (identical, worktree clean)

# tests 4162   # pass 4159   # fail 1   # skipped 2   # duration 2,133s
```

**One reported failure, pre-existing and untouched:**
`project-edit-browser.test.js:244` — *the permission poll rides the interval
that was already there*. It caps `public/index.html` at five `setInterval`
calls and the page has six; it had six before this prompt and before Prompt 95,
and this work adds none.

### Three other failures the first run found, all fixed, none mine

A first full run surfaced three failures that had nothing to do with this
change, and none was a flake to shrug at:

1. **`api-pulling.test.js` — the tampered cursor.** It built
   `mac.slice(0, -1) + 'X'`, so whenever the signature's last base64url
   character was already an `X` the "tampered" cursor was the real one and
   `decode` correctly accepted it. One run in sixty-four; the signing key
   derives from `JWT_SECRET` and varies per run. It passes standalone and fails
   in place, which reads like a suite interaction and was arithmetic.
2. **`daily-stop.test.js` — the anchor clamp at 21:58 IST.** The suite's "three
   hours either side of now" window is stored as a day with a non-recording gap
   once it crosses midnight, so `spansOn` returns `[[0,60],[1140,1440]]` and
   "forty-five minutes before the first span" lands at 23:15 the previous
   night — inside that night's own span, so real recording time the clamp is
   right to leave alone. The assertion was testing a premise false at those
   hours. That one case now uses a fixed 10:00–18:00 window and asserts the
   premise before relying on it.
3. **The permission snapshot**, which the new `/onsite/subjects` route changed.
   Regenerated.

## ANYTHING DECIDED THAT IS NOT WRITTEN ABOVE

1. **No new permission key and no new setting.** The tab's existing
   `onsite.view` and `followup.mark_onsight` govern it exactly as before; the
   fix needed neither a new grant nor a wider one.
2. **The reporting line reads the columns, not `readableUserIds`** — see the
   rule above. This is the one place I departed from the brief's letter, and
   the reason is in the module's own notes: it asks for the Timesheet list's
   *shape*, and taking its *gating* would have made On Site depend on a
   timesheet key.
3. **Reading is wider than arranging**, so the Ended view keeps the history of
   people who have since left.
4. **The list route was changed too**, which the brief did not ask for by name.
   It had to be: leaving it on the old scope let a lead create an entry they
   could not then see.
5. **`followUp.inScope` is untouched** and still serves People to follow up.
   Only the On Site tab moved off it.
6. **Two fixes outside this prompt's scope** — the flaky cursor assertion and
   the midnight-wrap fixture — because a frozen run that carries known-broken
   assertions is not a verification.
