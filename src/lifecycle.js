// Archiving, closing, and what each of those stops.
//
// Four states across two records, and they are deliberately independent axes:
//
//   archived  — out of the way. Nothing is destroyed: the projects, their
//               assets, every submission and every review decision are all
//               still in the database, and unarchiving brings them back
//               exactly as they were. This is what "delete" does to anything
//               with records under it, following the convention the value
//               lists already set (see src/reference-data.js): something in use
//               is deactivated, never deleted, and what depends on it keeps
//               working.
//   closed    — a project whose work is finished. It takes no new assets and
//               its existing ones are read-only.
//   client closed — a client whose engagement is finished. No new projects go
//               under it. Its existing projects are NOT touched: closing a
//               deal is a commercial fact, and work in flight on it is a
//               separate decision somebody makes per project.
//
// Hard delete survives for the one case where it destroys nothing: a client
// with no projects, or a project with no assets. That is the same rule
// reference-data applies to a value nothing uses.

const ASSET_DONE = 'delivered';

// --- what stops what -----------------------------------------------------------

// A project accepts new work and edits to existing work.
function projectIsOpen(project) {
  return Boolean(project) && Boolean(project.is_active) && !project.closed_at;
}

// Why a project is refusing, in the words somebody needs to fix it.
function projectRefusal(project) {
  if (!project) return 'That project does not exist.';
  if (!project.is_active) return `${project.name} is archived. Restore it to work on it again.`;
  if (project.closed_at) return `${project.name} is closed. Reopen it to make changes.`;
  return null;
}

/* ON HOLD — THE THIRD AXIS (Prompt 82 Part A).
 *
 * ===========================================================================
 * WHAT IT IS, said against the two above it, because the whole risk in this
 * feature is being mistaken for one of them.
 *
 *   archived   out of the way. Gone from visibleProjects() for everybody.
 *   closed      the work is finished. No new assets; existing ones read-only.
 *   ON HOLD     the work is PAUSED. The project stays visible to exactly the
 *               same people, stays in every filter, report and counter, and
 *               stays editable. Reviews, comments, uploads, submissions
 *               already in flight, assignment changes and project edits all
 *               continue. What stops is the CLOCK.
 *
 * A HELD PROJECT IS NOT ARCHIVED AND NOT CLOSED. projectIsOpen() above is
 * deliberately NOT changed: it answers "does this project accept new work and
 * edits", and a held project does. Nothing that reads is_active or closed_at
 * learns about holds, which is what keeps a hold from quietly hiding a
 * project's work from the people who own it.
 *
 * ===========================================================================
 * ONE LINE, AND THE PAGE HOLDS A COPY OF IT.
 *
 * public/index.html has no build step, so it cannot require this module. The
 * copy there is compared with this source CHARACTER FOR CHARACTER by
 * tests/project-hold.test.js, which is the only way two copies of a rule stay
 * one rule in a project with no bundler. That is also why this is written as
 * plainly as it is: a clever expression is a harder thing to keep identical in
 * two places than `Boolean(Number(project.on_hold))`.
 *
 * Number() BEFORE Boolean(), and that is not decoration. MySQL's TINYINT(1)
 * arrives as the NUMBER 0 or 1 through mysql2, but the same value reaches the
 * page as JSON — where a route that serialised it as the STRING "0" would make
 * Boolean("0") true and put every project on hold at once. */
const isProjectOnHold = (project) => Boolean(project) && Boolean(Number(project.on_hold));

/* THE BLOCKED ACTIONS, AS ONE NAMED CONSTANT — which is the brief's own ask and
 * also the honest way to state a negative. The temptation with a feature like
 * this is to hook it into the gate the closed-project refusal already uses
 * (projectClosedResponse in src/routes/assets.js), which is called on TEN
 * routes. That would have blocked submissions, uploads, notes, tasks, edits and
 * review decisions — every one of which the brief says must keep working, and
 * every one of which somebody needs precisely BECAUSE the work is paused: a
 * reviewer finishing their notes on what was done before the hold.
 *
 * So the hold has its own narrow gate, and this list is what it covers. Three
 * actions, and all three are the same act under three names: putting the clock
 * on. tests/project-hold.test.js walks this list and asserts each is refused,
 * and walks a NOT_BLOCKED list beside it and asserts each still works. */
const HOLD_BLOCKS = [
  'accept-and-start',   // POST /api/assets/:id/start
  'resume',             // POST /api/assets/:id/resume
  'timer-start',        // workLog.start() — the same two routes, named for what it is
];

/* AND WHAT IS DELIBERATELY NOT BLOCKED, named for the same reason: a reader who
   wonders whether a hold stops reviews should find the answer written down
   rather than inferred from the absence of a check. */
const HOLD_ALLOWS = [
  'view', 'comment', 'note', 'task',
  'submit', 'upload',
  'review', 'feedback', 'approve', 'request-changes',
  'assign', 'reassign',
  'edit-project', 'edit-asset',
  'timesheet',
];

/* Why the clock is refusing, in the words somebody needs. Not projectRefusal():
   that one tells you to reopen or restore the project, which is the wrong
   advice for a hold and would be read as "this work is finished". */
function holdRefusal(project) {
  if (!isProjectOnHold(project)) return null;
  return `${project.name || 'That project'} is on Hold, so no time can be recorded against it. `
    + 'Take it off Hold to start work again.';
}

function clientTakesNewProjects(client) {
  return Boolean(client) && Boolean(client.is_active) && !client.deal_closed_at;
}

function clientRefusal(client) {
  if (!client) return 'That client does not exist.';
  if (!client.is_active) return `${client.name} is archived. Restore it before adding projects.`;
  if (client.deal_closed_at) return `${client.name} is closed, so it takes no new projects. Reopen it first.`;
  return null;
}

// --- what has to be dealt with first -------------------------------------------

// Archiving a client with live projects under it is the case worth stopping:
// somebody almost always means "this engagement is over", which is the deal
// status, not "hide all of this work". So it is refused, with the count and an
// explicit way to go ahead anyway.
async function activeProjectsUnder(db, clientId) {
  const { rows } = await db.query(
    'SELECT id, `name` FROM projects WHERE client_id = $1 AND is_active = 1 AND closed_at IS NULL',
    [clientId]
  );
  return rows;
}

// An asset is "in flight" until it has been delivered. Archiving or closing a
// project holding some is refused unless the caller says to go ahead.
async function unfinishedAssets(db, projectId) {
  const { rows } = await db.query(
    'SELECT COUNT(*) AS n FROM assets WHERE project_id = $1 AND `status` <> $2',
    [projectId, ASSET_DONE]
  );
  return Number(rows[0].n);
}

// The shape both routes answer with when they want a second look before acting.
function needsConfirmation(message, detail) {
  return { ok: false, status: 409, requiresConfirmation: true, error: message, ...detail };
}

module.exports = {
  ASSET_DONE,
  projectIsOpen,
  projectRefusal,
  /* Prompt 82: the third axis. isProjectOnHold is duplicated in
     public/index.html and pinned character-for-character by a test. */
  isProjectOnHold,
  holdRefusal,
  HOLD_BLOCKS,
  HOLD_ALLOWS,
  clientTakesNewProjects,
  clientRefusal,
  activeProjectsUnder,
  unfinishedAssets,
  needsConfirmation,
};
