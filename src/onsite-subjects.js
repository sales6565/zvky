/* WHOSE ON SITE MAY THIS PERSON ARRANGE — decided once (Prompt 96).
 *
 * ===========================================================================
 * THE BUG THIS FILE EXISTS FOR.
 *
 * The On Site Employees tab offered an Employee dropdown filled from
 * `GET /users?status=active`, which is the studio ROSTER and carries no
 * visibility narrowing at all beyond the `user.view` key. The Add, Edit and
 * Delete routes then checked `followUp.inScope` — "is this person a project
 * member, or does somebody hold an asset of theirs, in a project you can see".
 * Two different questions, nothing reconciling them, so the form listed people
 * the server refused with "That is not somebody you can see."
 *
 * Reproduced: a team lead was offered all five people in the fixture and the
 * server accepted exactly one of them — the only one holding an asset. It
 * refused the lead's own name, it refused the project's other team lead, and
 * it refused the artist who reported to them but happened to hold no asset.
 *
 * ===========================================================================
 * WHICH SIDE WAS WRONG: BOTH, IN OPPOSITE DIRECTIONS.
 *
 * The dropdown was too wide — a lead has no business being offered the studio.
 * But the server's set was too NARROW to have been anybody's intention, and
 * that is the more important half:
 *
 *   - it excluded the actor themselves, although a studio-wide actor could
 *     always mark themselves, so the asymmetry was accidental;
 *   - it excluded a project's own team leads, who are in none of the three
 *     tables `inScope` reads;
 *   - it excluded every active employee not holding an asset at that moment —
 *     which is exactly the state somebody is in WHEN YOU SEND THEM ON SITE. A
 *     person going to a client's office for three days is very often between
 *     assets. The one case the feature is for was the one case it refused.
 *
 * ===========================================================================
 * THE RULE NOW IN FORCE.
 *
 *   studio-wide (projectScope 'all')   -> every ACTIVE employee
 *   anybody else with the manage key   -> the UNION of
 *                                           their reporting line
 *                                             (the Timesheet people list), and
 *                                           the people in the projects they can
 *                                             see (Acting Team Lead reach
 *                                             included, through visibleProjects),
 *                                         plus themselves
 *
 * A UNION rather than one or the other, deliberately. The reporting line is the
 * right shape for "whose trip am I arranging" — you arrange it for your own
 * people — and the project reach is what the server already allowed, so taking
 * both means nobody loses anybody they can pick today. The union is additive by
 * construction: every id the old server rule accepted is still accepted.
 *
 * SELF IS IN, and that is a correction rather than a widening: a Super Admin
 * could always arrange their own trip, because a studio-wide scope narrows
 * nothing. Everybody else was refused their own name by accident.
 *
 * INACTIVE ACCOUNTS ARE NEVER IN, at any scope. The roster endpoint already
 * left them out, the server already refused them with its own sentence, and
 * both are right: a deactivated account has no trips to arrange.
 */
const db = require('./db');
const permissions = require('./permissions');
const followUp = require('./follow-up');
const { roleDef } = require('./roles');

const unavailable = (err) => /doesn't exist|no such table|Unknown column/i.test(
  (err && (err.sqlMessage || err.message)) || ''
);

/* WHY A PARTICULAR PERSON IS NOT AVAILABLE, as one list rather than free text:
   the routes choose their sentence from this and the page explains the empty
   dropdown from it, so a typo would be a reason that matches nothing. */
const WHY = {
  ok: 'ok',
  inactive: 'inactive',
  out_of_reach: 'out_of_reach',
  no_projects: 'no_projects',
  unknown: 'unknown',
};

/* THE SENTENCES. Each says what the person can do about it and nothing about
   anybody outside their reach — "that id is not somebody you can see" was
   already careful about disclosure and these keep that, while replacing a
   sentence nobody could act on with one they can. */
const SENTENCE = {
  [WHY.inactive]: 'That account is deactivated, so there is no trip to arrange.',
  [WHY.out_of_reach]: 'You can only arrange On Site for people in your team or '
    + 'on your projects. Ask a Super Admin for anybody else.',
  [WHY.no_projects]: 'You have no team and no projects in view, so there is '
    + 'nobody to arrange On Site for yet.',
  [WHY.unknown]: 'You can only arrange On Site for people in your team or '
    + 'on your projects. Ask a Super Admin for anybody else.',
};

/* ===== MIRROR START: onsite-subject-reason ===== */
function onsiteSubjectReason(subjects, userId) {
  if (!userId) return 'unknown';
  if (!subjects) return 'ok';                       // null = no narrowing at all
  if (subjects.inactive && subjects.inactive.includes(userId)) return 'inactive';
  if (subjects.ids && subjects.ids.includes(userId)) return 'ok';
  if (subjects.ids && !subjects.ids.length) return 'no_projects';
  return 'out_of_reach';
}
/* ===== MIRROR END: onsite-subject-reason ===== */

const studioWide = (user) => {
  const def = roleDef(user && user.role);
  return Boolean(def && def.projectScope === 'all');
};

/* Every active employee, for a studio-wide actor. Returned as a list rather
   than as null so one shape serves both scopes and the page never has to carry
   a second branch for "everybody". */
async function activeEveryone() {
  const { rows } = await db.query(
    'SELECT id FROM users WHERE is_active = 1'
  ).catch((err) => { if (!unavailable(err)) throw err; return { rows: [] }; });
  return rows.map((r) => r.id).filter(Boolean);
}

/* THE REPORTING LINE — THE COLUMNS, NOT THE TIMESHEET KEY.
 *
 * The brief names the Timesheet people list as the reference for this, and the
 * shape it asks for — "their team and projects" — is exactly that list's. But
 * readableUserIds() gates the team half on `timesheet.team`, and gating ON SITE
 * on a TIMESHEET key is a coupling worth refusing: the key governs whose
 * timesheets you may read, and a lead whose studio has not given them that is
 * still the person responsible for their artist going to a client's office.
 *
 * Reproduced before this changed: a team lead with Tamoghna's team_lead_id
 * pointing at them was still refused, because the fixture had not also granted
 * timesheet.team. The owner's studio may or may not grant it — and the answer
 * to "may I arrange this person's trip" should not depend on that.
 *
 * So the three reporting columns are read directly. They are the same columns
 * readableUserIds reads, so where a studio HAS granted the timesheet key the
 * two lists agree; where it has not, this one is the wider and the correct one.
 *
 * timesheet.all is still honoured as a studio-wide key, which is what the brief
 * asks for in so many words: a role holding the manage key together with a
 * studio-wide visibility key the Timesheet people list already uses gets
 * everybody. That is read from holds() rather than from the scope table,
 * because it is a grant a studio can make to a role of any scope.
 */
async function reportingLine(user) {
  const { rows } = await db.query(
    `SELECT id FROM users
      WHERE is_active = 1
        AND (reports_to_id = $1 OR team_lead_id = $1 OR reports_to_l2_id = $1)`,
    [user.id]
  ).catch((err) => { if (!unavailable(err)) throw err; return { rows: [] }; });
  return rows.map((r) => r.id).filter(Boolean);
}

/* Does this person hold a studio-wide visibility key, rather than a studio-wide
   project SCOPE? The two are different grants and either one means everybody. */
function studioWideKey(user) {
  try { return require('./permissions').holds(user, 'timesheet.all'); } catch { return false; }
}

/* WHO IS AVAILABLE TO THIS ACTOR, and why each of the rest is not.
 *
 * Returns { ids, inactive, scope } — `scope` is 'all' or 'reach', for a screen
 * that wants to say which. ids is always a plain array of active user ids.
 */
async function onsiteSubjectsFor(user) {
  if (!user || !user.id) return { ids: [], all: [], inactive: [], scope: 'reach' };

  /* The deactivated accounts, carried alongside rather than simply left out, so
     a refusal can say "that account is deactivated" instead of the catch-all —
     the person asking has usually just been told by somebody that this is who
     is going, and the useful answer names the real obstacle. */
  const { rows: off } = await db.query(
    'SELECT id FROM users WHERE is_active = 0'
  ).catch((err) => { if (!unavailable(err)) throw err; return { rows: [] }; });
  const inactive = off.map((r) => r.id).filter(Boolean);

  if (studioWide(user) || studioWideKey(user)) {
    const everyone = await activeEveryone();
    return { ids: everyone, all: everyone, inactive, scope: 'all' };
  }

  const reach = new Set();
  /* THEMSELVES, FIRST — see the note at the top on why this is a correction. */
  reach.add(user.id);

  for (const id of await reportingLine(user)) reach.add(id);

  /* AND THE PEOPLE IN THE PROJECTS THEY CAN SEE, which is what the server
     already allowed. visibleProjects carries the Acting Team Lead union, so a
     stand-in named on one project reaches that project's people without this
     file knowing the word "acting" — see the note above projectLeadIds. */
  const projects = await permissions.visibleProjects(user).catch(() => []);
  const projectIds = projects.map((p) => p.id);
  if (projectIds.length) {
    const inProjects = await followUp.inScope(db, { projectIds, studioWide: false })
      .catch(() => new Set());
    if (inProjects) for (const id of inProjects) reach.add(id);
    /* A PROJECT'S OWN LEADS, whom inScope does not read: its three lead tables
       are not among the three membership tables it asks. A lead arranging a
       colleague lead's trip is ordinary, and refusing it was an oversight
       rather than a rule. */
    for (const projectId of projectIds) {
      for (const id of await permissions.projectLeadIds(projectId).catch(() => [])) {
        reach.add(id);
      }
    }
  }

  /* Active only for `ids`, at every scope. Done as a filter against the
     inactive list rather than a second query, so "who is deactivated" is read
     once — and `all` keeps the UNFILTERED reach beside it, because reading an
     entry is not the same question as arranging one. See readableSetFor. */
  const dead = new Set(inactive);
  return {
    ids: [...reach].filter((id) => id && !dead.has(id)),
    all: [...reach].filter(Boolean),
    inactive,
    scope: 'reach',
  };
}

/* WHOSE ENTRIES THIS PERSON MAY READ — the list's question, not the form's.
 *
 * Nearly the same answer, and the difference is deliberate: arranging a trip is
 * about who somebody is responsible for NOW, so it is active accounts only;
 * reading the tab's Ended and Deleted views is about what happened, and an
 * entry must not disappear from the history because the person has since left
 * the studio. So this is the reach WITHOUT the active filter.
 *
 * Null for a studio-wide actor, which is what the list's filter takes to mean
 * "no narrowing" — the same shape followUp.inScope returned, so the route's
 * `scope && !scope.has(...)` reads unchanged.
 *
 * This replaced a scopeFor() that asked followUp.inScope. Keeping the two
 * separate would have left the tab able to CREATE an entry it could not then
 * SEE, which a test caught within the hour: the lead arranged Tamoghna's trip
 * successfully and the list came back without it.
 */
async function readableSetFor(user) {
  const reach = await onsiteSubjectsFor(user);
  if (reach.scope === 'all') return null;
  return new Set(reach.all || reach.ids);
}

/* The one-question form the routes use. Returns the reason so the caller can
   pick its sentence, rather than a bare boolean plus a guess. */
async function mayArrangeFor(user, userId) {
  const subjects = await onsiteSubjectsFor(user);
  const why = onsiteSubjectReason(subjects, userId);
  return { ok: why === 'ok', why, message: SENTENCE[why] || SENTENCE[WHY.unknown], subjects };
}

module.exports = {
  WHY, SENTENCE, onsiteSubjectsFor, onsiteSubjectReason, mayArrangeFor, studioWide,
  readableSetFor,
  studioWideKey,
};
