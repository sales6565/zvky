const { asyncRouter } = require('../async-router');
const assetHold = require('../asset-hold');
const tlFeedback = require('../tl-feedback');

// See src/async-router.js: keeps a failed query from killing the process.
const router = asyncRouter();
const { v4: uuid } = require('uuid');
const path = require('path');
const fs = require('fs');
const { parse } = require('csv-parse/sync');
const XLSX = require('xlsx');
const db = require('../db');
const oversight = require('../project-oversight');
const oversightOutsource = require('../outsource');
const { authenticate, requirePermission, can } = require('../middleware/auth');
const { upload, uploadImport } = require('../upload');
/* Read only to answer "is the office file server's submit upload switched on",
   and to attach the references it leaves. Neither does anything while it is
   off — see the note at the submit route. */
const serverSettings = require('../server-settings');
const serverSubmissions = require('../server-submissions');
const {
  canAccessProject,
  canViewAsset,
  seesWholeProject,
  canEditAsset,
  canDeleteAsset,
  canCreateAsset,
  isAssignedArtist,
  canActAtTlGate,
  canHoldAsset,
  holdFactsFor,
  dashboardProjects,
  tlGateAuthority,
  reviewTeamProjects,
  projectsWithReviewTeam,
  canReviewAsCD,
  canOverrideReview,
  canMarkDelivered,
  canDeliverOutsourced,
  canReopenOutsourced,
  canOverrideStage,
  mayAssign,
  canHandOverInReview,
  canManageTasks,
  hasFullAccess,
  isAwaitingRework,
  REWORK_STATUSES,
  holds,
} = require('../permissions');
const { assignableRoles, roleDef } = require('../roles');
const lifecycle = require('../lifecycle');
const workLog = require('../work-log');
const emailNotifications = require('../email-notifications');
const notifications = require('../notifications');
const assetSchedule = require('../asset-schedule');
const holidays = require('../holidays');
// Yesterday's timesheet as a condition of starting today's — see timesheetRefusal.
const timesheetGate = require('../timesheet-gate');
const assignments = require('../assignments');
const dayStatus = require('../day-status');
const leaveSettings = require('../leave-settings');
const vacation = require('../vacation');
const assetImport = require('../asset-import');
const assetName = require('../asset-name');
const assetSettings = require('../asset-settings');
const activity = require('../activity');
const workflow = require('../asset-workflow');
const holdLog = require('../hold-log');
// For the explain endpoint, which resolves ANOTHER user's permissions the way
// authenticate() resolves the caller's.
const rolePermissions = require('../role-permissions');
const submissionLink = require('../submission-link');
const referenceData = require('../reference-data');
const handoffDestination = require('../handoff-destination');
const { assetDiscipline } = require('../asset-discipline');
const integrationEvents = require('../integration-events');
const feedbackLifecycle = require('../feedback-lifecycle');
const assetTransition = require('../asset-transition');
const freelancerSettings = require('../freelancer-settings');
const freelancerStage = require('../freelancer-stage');

/* --- the asset's preview image --------------------------------------------

   GET sits ABOVE router.use(authenticate), for the reason the profile photo
   route gives at length: an <img src> cannot send an Authorization header, and
   these appear on every card of every board. The alternatives were inlining
   each image as a data: URI in the board JSON — tens of kilobytes per card —
   or putting the token in the query string, where it lands in every proxy log.

   So what protects a thumbnail is its URL: the asset's id is a version 4 UUID,
   handed out only inside authenticated responses. It is a capability rather
   than a secret, and anyone given the link can load the image.

   Worth stating plainly because this is a step further than a face: these are
   previews of client work. The same trade was already accepted for profile
   photos and the studio logo, and no other route in this application works
   this way. If client artwork should not be reachable by URL, the fix is not a
   tweak here — it is signed, expiring URLs for all three, and it is a
   different piece of work.

   404 when there is none: the page then draws the placeholder, which is the
   documented fallback rather than a broken image icon.
*/
const multer = require('multer');
const assetThumbnail = require('../asset-thumbnail');
const permissions = require('../permissions');

router.get('/:id/thumbnail', async (req, res) => {
  const image = await assetThumbnail.read(db, req.params.id).catch(() => null);
  if (!image) return res.status(404).json({ error: 'This asset has no preview image.' });
  res.setHeader('Content-Type', image.mime);
  /* Revalidated rather than trusted: the page appends the upload time to the
     URL so a replacement is a new URL and appears at once, but a browser
     holding the old URL must not go on showing a deleted image for days. */
  res.setHeader('Cache-Control', 'private, max-age=300, must-revalidate');
  res.send(image.buffer);
});

router.use(authenticate);

/* Every asset that leaves this router goes through here, which is why the
   Lead/Supervisor Notes redaction lives here and not at seven call sites.
   ASSET_SELECT is `SELECT a.*`, so a column added to the table is in the
   response the moment it exists — convenient until one of those columns is
   meant to be gated, and then it is a leak that no route ever wrote a line of
   code to cause. `viewer` is the request's user; without it, nothing is shown,
   which is the safe end of a mistake. */
async function attachTasksAndNotes(assets, viewer) {
  if (!assets.length) return assets;
  if (!holds(viewer, 'asset.lead_notes')) {
    // Deleted rather than blanked: an absent key and an empty note are
    // different things, and the panel below tells them apart.
    assets.forEach((a) => { delete a.lead_notes; });
  }
  const ids = assets.map((a) => a.id);

  // Everything below decorates an asset for the response. None of it is the
  // point of any request — the work is already done and committed by the time
  // this runs. So a missing enrichment table must never turn a successful write
  // into "the server could not complete that request because of a database
  // error", which is exactly what it did: reassigning an asset updated the row,
  // then threw here while re-reading it, and the page reported a failure over a
  // change that had already happened — and put the old value back on screen.
  //
  // tasks already degraded this way. notes, submissions and feedback did not,
  // and any one of them could turn a good write into a bad answer.
  const enrich = async (what, run) => {
    try {
      return await run();
    } catch (err) {
      console.warn(`[schema] ${what} unavailable (${err.code || err.message}) — see /api/health. Falling back.`);
      return [];
    }
  };

  // Who added each checklist item is an enrichment on top of an enrichment: if
  // only the authorship join fails, the items themselves are still readable.
  const tasks = await enrich('the checklist', async () => {
    try {
      const { rows } = await db.query(
        `SELECT t.*, u.\`name\` AS created_by_name, u.avatar_updated_at AS created_by_photo_at
           FROM tasks t
         LEFT JOIN users u ON u.id = t.created_by
         WHERE t.asset_id IN ($1) ORDER BY t.\`position\``,
        [ids]
      );
      return rows;
    } catch {
      const { rows } = await db.query(
        'SELECT * FROM tasks WHERE asset_id IN ($1) ORDER BY `position`', [ids]
      );
      return rows.map((t) => ({ ...t, created_by_name: null }));
    }
  });

  const notes = await enrich('asset notes', async () => (await db.query(
    `SELECT n.*, u.name AS author_name FROM notes n
     LEFT JOIN users u ON u.id = n.author_id
     WHERE n.asset_id IN ($1) ORDER BY n.created_at DESC`,
    [ids]
  )).rows);

  const versions = await enrich('submission history', async () => (await db.query(
    `SELECT v.*, u.name AS uploaded_by_name, u.avatar_updated_at AS uploaded_by_photo_at
       FROM asset_versions v
     LEFT JOIN users u ON u.id = v.uploaded_by
     WHERE v.asset_id IN ($1) ORDER BY v.version_number DESC`,
    [ids]
  )).rows);

  const feedback = await enrich('review feedback', async () => (await db.query(
    `SELECT f.*, u.name AS given_by_name FROM feedback f
     LEFT JOIN users u ON u.id = f.given_by
     WHERE f.asset_id IN ($1) ORDER BY f.created_at DESC`,
    [ids]
  )).rows);

  /* Whether this viewer may act at the first review gate, per asset.
   *
   * Sent so the browser can show the TL Review, TL Feedbacks and TL Approved
   * controls to the people the server would actually let use them. Without it
   * the page gates on the review.tl permission alone, which under the project
   * team rule is no longer the whole question: a lead who can SEE a project
   * because one of their reports has work in it, but who is not on that
   * project's team, would be offered three buttons that every one of them
   * answers 403.
   *
   * Two queries for the whole board rather than one per card, which is why it
   * is batched here instead of asked inside canActAtTlGate.
   *
   * It answers the project half of the gate and the self-review guard, not the
   * unstaffed-project fallback — on a project with nobody on its team this is
   * true and the server decides, exactly as it did before any of this. So the
   * flag can hide a control the server would refuse; it cannot hide one the
   * server would allow. */
  const projectIds = assets.map((a) => a.project_id);
  const [onTeam, staffed, visibleToViewer] = await Promise.all([
    enrich('project review team', () => reviewTeamProjects(viewer && viewer.id, projectIds))
      .then((v) => (v instanceof Set ? v : new Set())),
    enrich('project staffing', () => projectsWithReviewTeam(projectIds))
      .then((v) => (v instanceof Set ? v : new Set())),
    /* WHICH PROJECTS THIS VIEWER'S OWN DASHBOARD SHOWS, for the Hold button below.
     *
     * THIS USED TO BE leadOrSupervisorProjects — the two project MEMBERSHIP
     * tables — and that was the fourth report of the Hold button. A lead's
     * dashboard is scoped by visibleProjects(), which also matches being a
     * production coordinator, owning the project, and having a direct report with
     * work in it; so the Hold button was missing on most of what a lead could
     * see. It is the same function now, asked once for the whole page.
     *
     * NOT THROUGH enrich(), which answers a failure with an empty array — and an
     * empty array of visible projects is a perfectly ordinary answer, so it
     * cannot also mean "the query failed". This catches to `null`, which is the
     * only value that means the second thing. See CODES.UNKNOWN in
     * src/asset-hold.js. */
    dashboardProjects(viewer).catch((err) => {
      console.warn(`[hold] dashboard visibility unavailable (${err.code || err.message}) — see /api/health.`);
      return null;
    }),
  ]);

  const mayReviewTl = (a) => {
    if (!holds(viewer, 'review.tl')) return false;
    if (a.assignee_id && viewer && a.assignee_id === viewer.id) return false;
    if (hasFullAccess(viewer)) return true;
    if (!staffed.has(a.project_id)) return true;
    return onTeam.has(a.project_id);
  };

  const timeSpent = await workLog.totalsFor(db, ids);
  /* And the parts that total is made of. The Assets List shows the sum of every
     round in its Time Spent column, and a sum nobody can take apart is a sum
     people stop believing — most of all here, where a reassignment opens a new
     round and the natural suspicion is that the old one has been dropped. */
  const rounds = await enrich('the round breakdown', () => workLog.roundsFor(db, ids))
    .then((m) => (m instanceof Map ? m : new Map()));
  // Who has held each asset, in order, with the time and submissions from each
  // stretch. The Assets List draws one row per entry here; the dashboard
  // ignores it and keeps drawing one card per asset.
  const episodes = await enrich('assignment history', () => assignments.listFor(db, ids))
    .then((m) => (m instanceof Map ? m : new Map()));
  /* Whether each task is out with a freelancer, so the panel can show Section 2
     as committed and grey Section 1 out. What the SERVER decides is read again
     on the write — see internalAssignBlocked — so this can only ever hide a
     control the server would refuse, never offer one it would allow. */
  const outsourced = await enrich('outsourced work', () => oversightOutsource.activeByAsset(db, ids))
    .then((m) => (m instanceof Map ? m : new Map()));
  /* WHAT THE HOLD AND RESUME CONTROLS SHOULD DO, PER ASSET — the whole answer, with its
   * reason, not a flag the browser then reasons from.
   *
   * THIS USED TO BE THE SECOND COPY OF THE RULE. It re-stated the conditions by hand — the
   * designation list, the project, the missing assignee — beside canHoldAsset() on the
   * routes doing the same thing in its own words, and the pair happened to agree. Two
   * hand-written copies of one rule is what survived the two previous reports of this
   * button. src/asset-hold.js is now the only statement of it; this calls it with the facts
   * the board already has batched, once per asset and with no further queries.
   *
   * THE REASON TRAVELS WITH THE ANSWER, which is the other half of the fix. A refusal the
   * browser cannot explain becomes a button that is simply not there, and "the Hold button
   * has gone" is what was reported three times. */
  const holdStates = new Map(await Promise.all(assets.map(async (a) => {
    /* NO UNDECORATED ROW, EVER. The page used to fall back to working the rule
       out for itself when hold_state was missing, which was a fourth copy of it;
       so a failure here produces an answer that says "unknown" rather than no
       answer. See assetHold.unavailableState(). */
    try {
      return [a.id, assetHold.state(await holdFactsFor(viewer, a, {
        onDashboard: visibleToViewer === null
          ? undefined
          : visibleToViewer.some((p) => p.id === a.project_id),
        unavailable: visibleToViewer === null,
        outsourcedTo: outsourced.get(a.id) || null,
        openSession: Boolean(currentStamps(episodes, timeSpent, a.id).open),
        held: (timeSpent.get(a.id) || {}).held || null,
      }))];
    } catch (err) {
      console.warn(`[hold] per-asset decision unavailable (${err.code || err.message}).`);
      return [a.id, assetHold.unavailableState()];
    }
  })));

  /* WHETHER SUBMIT FEEDBACK SHOULD BE OFFERED, PER ASSET — the whole answer with
   * its reason, not a flag the browser then reasons from.
   *
   * THE HOLD BUTTON'S ARRANGEMENT, ADOPTED FROM THE START. src/tl-feedback.js is
   * the only statement of the rule; the route asks it with the facts it has one
   * asset at a time, and this asks it with the facts the board already has
   * batched. Neither re-states a condition, and the page draws what it is given.
   *
   * `onGate` is mayReviewTl(a) — the batched form of canActAtTlGate that
   * can_review_tl already carries — rather than a second reading of the project
   * tables. A per-asset query here would be forty queries and a second opinion.
   *
   * A failure answers "unknown" rather than nothing, for the reason spelled out
   * on hold_state above: an undecorated row is what sent the page back to
   * deciding the rule locally. */
  const feedbackStates = new Map(assets.map((a) => {
    try {
      return [a.id, tlFeedback.state({
        asset: a,
        holdsPermission: holds(viewer, 'review.tl_feedback'),
        onGate: mayReviewTl(a),
        outsourcedTo: outsourced.get(a.id) || outsourced.get(String(a.id)) || null,
      })];
    } catch (err) {
      console.warn(`[tl-feedback] per-asset decision unavailable (${err.code || err.message}).`);
      return [a.id, tlFeedback.unavailableState()];
    }
  }));

  return assets.map((a) => ({
    ...a,
    can_review_tl: mayReviewTl(a),
    /* The third control on TL Approved, decided and explained by
       src/tl-feedback.js. The browser draws this and nothing else. */
    feedback_state: feedbackStates.get(a.id),
    /* The two controls, decided and explained by src/asset-hold.js. The browser draws
       this and nothing else — see renderHoldControls on the page. */
    hold_state: holdStates.get(a.id),
    /* KEPT, and now derived from the same decision rather than computed again. It means
       what it has always meant — "a lead or supervisor on this project may hold this" —
       and is what tells a reader of the payload why a control is offered on somebody
       else's task. Reading hold_state is what the page does. */
    can_hold_others: Boolean(viewer && a.assignee_id && a.assignee_id !== viewer.id
      && holdStates.get(a.id)
      && !['HOLD_NOT_YOURS', 'HOLD_NO_PERMISSION', 'HOLD_NOT_VISIBLE', 'HOLD_UNKNOWN']
        .includes(holdStates.get(a.id).hold.code)),
    outsourced_to: outsourced.get(String(a.id)) || null,
    time_spent_seconds: (timeSpent.get(a.id) || {}).seconds || 0,
    // [{ round, seconds, open, who }], oldest round first.
    rounds_spent: rounds.get(a.id) || [],
    // What the person holding it now has put in, as distinct from the asset's
    // lifetime above. The panel shows this one; showing the lifetime to a new
    // assignee told them somebody else's hours were theirs, and made the panel
    // hide Accept and Start where it should have offered it.
    round_seconds: (episodes.get(a.id) || []).reduce(
      (n, ep) => (ep.active ? ep.seconds : n),
      (timeSpent.get(a.id) || {}).currentSeconds || 0
    ),
    /* The stamps for the stretch the current holder is on: when they started,
       and when they handed it in. Taken from the open episode where there is
       one, so a new assignee's panel shows their own start rather than the last
       person's. `work_open` is "started and not yet submitted" — a state, not a
       clock; nothing ticks it. */
    work_open: Boolean(currentStamps(episodes, timeSpent, a.id).open),
    started_at: currentStamps(episodes, timeSpent, a.id).startedAt,
    submitted_at: currentStamps(episodes, timeSpent, a.id).submittedAt,
    // How many rounds those two stamps span. Across more than one they are the
    // first start and the last submit, not the ends of a single stretch.
    work_rounds: currentStamps(episodes, timeSpent, a.id).rounds,
    /* Put down on purpose, and when — or null, which is every asset that is not
       held. Carried on the asset rather than fetched per card so the board, the
       Assets List and the panel all read one field, and so a lead scanning the
       board can see that In Progress work has stopped without opening it. */
    held: (timeSpent.get(a.id) || {}).held || null,
    assignments: episodes.get(a.id) || [],
    // MySQL stores the flag as TINYINT(1); hand the browser a real boolean.
    tasks: tasks.filter((t) => t.asset_id === a.id).map((t) => ({ ...t, done: Boolean(t.done) })),
    notes: notes.filter((n) => n.asset_id === a.id),
    versions: versions.filter((v) => v.asset_id === a.id),
    feedback: feedback.filter((f) => f.asset_id === a.id),
  }));
}

/* The start and submit stamps for whoever holds an asset now.
 *
 * Prefers the open assignment episode, because that is the stretch the panel is
 * about. Falls back to the whole-asset figures — which totalsFor already scopes
 * to the current assignee — on a deployment where asset_assignments could not
 * be created. Never falls back to the asset's lifetime: those are somebody
 * else's stamps. */
function currentStamps(episodes, totals, assetId) {
  const open = (episodes.get(assetId) || []).find((ep) => ep.active);
  if (open) {
    return {
      startedAt: open.startedAt, submittedAt: open.submittedAt,
      open: open.workOpen, rounds: open.rounds || 0,
    };
  }
  const t = totals.get(assetId) || {};
  return {
    startedAt: t.startedAt || null, submittedAt: t.submittedAt || null,
    open: Boolean(t.open), rounds: t.rounds || 0,
  };
}

// A user's name for an audit line, from whichever connection the caller is on.
async function nameOfUser(run, userId) {
  if (!userId) return 'nobody';
  const { rows } = await run.query('SELECT `name` FROM users WHERE id = $1', [userId]);
  return rows.length ? rows[0].name : 'somebody who no longer has an account';
}

// Seconds, for a human reading an audit line. "2h 15m", not "8100".
function fmtSeconds(total) {
  const n = Math.max(0, Math.round(Number(total) || 0));
  if (!n) return 'no time';
  const h = Math.floor(n / 3600);
  const m = Math.round((n % 3600) / 60);
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  if (m) return `${m}m`;
  return `${n}s`;
}

/* assignee_photo_at is the assignee's avatar_updated_at: the page turns it
   into a photo URL, and null means draw their initials instead. The image
   bytes are never selected here — this join runs for every asset on the
   board, and a MEDIUMBLOB per row would be paid for on every load. */
/* The board's read. `a.*` is deliberate and load-bearing to leave alone — which
   is why the thumbnail's BYTES live in their own table and only its timestamp
   is joined here. A MEDIUMBLOB on the assets row would arrive in every board
   response as a JSON array of byte values, per asset. The page builds the image
   URL from the id and this stamp, exactly as it does for a profile photo. */
const ASSET_SELECT = `SELECT a.*, u.name AS assignee_name, u.avatar_updated_at AS assignee_photo_at,
    t.updated_at AS thumbnail_at, t.source_url AS thumbnail_url
  FROM assets a
  LEFT JOIN users u ON u.id = a.assignee_id
  LEFT JOIN asset_thumbnails t ON t.asset_id = a.id`;

// Nothing is written to an asset in a closed or archived project.
//
// Reading stays open — the whole point of closing rather than deleting is that
// the work remains there to look at. This guards the writes, and every one of
// them goes through it rather than each remembering for itself.
//
// The default is deliberately strict: a closed project finishes nothing, not
// even a review already in flight. Reopening is one click for whoever holds
// project.close, so the way to finish that review is to say so out loud.
async function projectClosedResponse(res, projectId) {
  const { rows } = await db.query('SELECT id, `name`, is_active, closed_at FROM projects WHERE id = $1', [projectId]);
  const refusal = lifecycle.projectRefusal(rows[0]);
  if (!refusal) return false;
  res.status(409).json({ error: refusal, projectClosed: true });
  return true;
}

/* IS THE PROJECT ON HOLD — a SEPARATE gate from the one above, and the
 * separation is the whole of Prompt 82's "what a hold does not block".
 *
 * projectClosedResponse() is called on TEN routes in this file: creating an
 * asset, editing one, renaming, notes, tasks, thumbnails, submissions and the
 * two timer routes. Folding the hold check into it would have been two lines
 * and would have blocked every one of those — and the brief says a hold must
 * not stop reviews, comments, uploads, submissions already in flight,
 * assignment edits or project edits. Those are precisely what somebody needs
 * BECAUSE the work is paused: a reviewer finishing their notes on what was
 * done before the hold.
 *
 * So this one is called from exactly two places — POST /:id/start and
 * POST /:id/resume — which are the only two routes in this application that
 * call workLog.start(). lifecycle.HOLD_BLOCKS names those two actions (plus
 * 'timer-start', which is what they have in common), and
 * tests/project-hold.test.js walks that list against this file to assert both
 * are gated and nothing else is.
 */
async function projectHeldResponse(res, projectId) {
  const { rows } = await db.query(
    'SELECT id, `name`, on_hold FROM projects WHERE id = $1', [projectId]
  );
  const refusal = lifecycle.holdRefusal(rows[0]);
  if (!refusal) return false;
  res.status(409).json({ error: refusal, projectOnHold: true });
  return true;
}

// GET /api/assets/project/:projectId — role-scoped list for that project
router.get('/project/:projectId', async (req, res) => {
  const projectId = req.params.projectId;
  const allowed = await canAccessProject(req.user, projectId);
  if (!allowed) return res.status(403).json({ error: 'No access to this project' });

  let sql = `${ASSET_SELECT} WHERE a.project_id = $1`;
  const params = [projectId];

  /* Who sees what, and it must agree with canViewAsset — which is the app's
   * one definition of "may this person see this asset". This list is the
   * dashboard and the Assets List; a narrower rule here means an asset the
   * whole rest of the app agrees you may read, which you cannot find.
   *
   * The route has already refused anyone who cannot reach this project, so by
   * here canAccessProject is true. Reading canViewAsset against that:
   *
   *   projectScope 'all'  everything                        -> no filter
   *   assignable, and
   *   leads no team       asset.assignee_id === user.id     -> filter, below
   *   leadsTeam           their own assignments, a report's
   *                       work, OR anything in a project
   *                       they can access                   -> no filter
   *   anyone else         anything in a project they can
   *                       access                            -> no filter
   *
   * THE leadsTeam FILTER IS GONE, and it was the bug. It read
   * "assignee_id IN (their direct reports)", which was right when a lead's
   * reach was their reports and nothing else. That stopped being true when the
   * review gate was broadened — canActAtTlGate now covers work whose author
   * reports to nobody, work handed across teams, and any lead granted review.tl
   * — and canViewAsset was widened to match. This query was not, so it was the
   * last place still enforcing the old model.
   *
   * What it did: a lead NAMED AS THE TEAM LEAD OF A PROJECT, whose own reports
   * happened to be working elsewhere, opened that project and got a completely
   * empty board. The project was in their picker, the request returned 200, and
   * every asset in it answered 200 to a direct read. Only the board was empty,
   * and nothing on screen suggested where the work had gone. */
  /* THE NARROWING IS NOT DECIDED HERE ANY MORE — it is asked of the one function that
   * decides it everywhere, permissions.seesWholeProject().
   *
   * This used to read `if (isContributor(def))`, a ROLE TIER, and that was the empty-board
   * bug a second time. The comment above describes the first one, when a lead named as a
   * project's Team Lead got a blank board because the query filtered on their direct
   * reports. The same shape came back for Acting Team Leads: an ordinary artist named as
   * one is a contributor by tier whatever the project's team tables say, so this line
   * narrowed their board to their own assignments — nothing at all, for a stand-in with no
   * work of their own in the project.
   *
   * Asking the shared function instead means this list and canViewAsset cannot disagree,
   * which is what the paragraph above says they must not do and what
   * tests/hold-visibility.test.js holds them to by fetching this board and comparing. */
  if (!(await seesWholeProject(req.user, projectId))) {
    // Their own work only — which is what canViewAsset answers for the same person.
    sql += ' AND a.assignee_id = $2';
    params.push(req.user.id);
  }
  sql += ' ORDER BY a.created_at DESC';

  const { rows } = await db.query(sql, params);
  const withDetails = await attachTasksAndNotes(rows, req.user);
  /* What this person already has open, if anything. Sent with the board rather
     than asked per asset: the answer is the same for every row, and the page
     needs it to decide whether to offer Accept and Start at all. */
  res.json({ assets: withDetails, activeWork: await activeWorkFor(req.user) });
});

/* Category is managed in Settings like Scope of Work and Priority, so an
   incoming value is checked against the live list rather than a fixed one.
   Returns an error body, or null when the value is acceptable.

   Empty means "no category" and is always allowed: the list starts empty, and
   an asset without one is a normal asset, not an incomplete one. */
function validateCategory(value) {
  if (value === null || value === undefined || value === '') return null;
  const entry = referenceData.get('categories', value);
  if (!entry || !entry.isActive) {
    return { error: 'Invalid category', field: 'category', allowed: referenceData.keys('categories') };
  }
  return null;
}

// POST /api/assets/project/:projectId — create a new asset
router.post('/project/:projectId', async (req, res) => {
  const projectId = req.params.projectId;
  if (!canCreateAsset(req.user)) return res.status(403).json({ error: 'Your role cannot create assets' });
  const allowed = await canAccessProject(req.user, projectId);
  if (!allowed) return res.status(403).json({ error: 'No access to this project' });
  if (await projectClosedResponse(res, projectId)) return undefined;

  const { name, type, category = null, priority = assetImport.defaultPriority(), assigneeId = null,
    due = null, startDate = null, description = '', manHours = null } = req.body || {};
  /* THE ONE RULE, from the one module. It used to be `!name.trim()` here and a
     255 ceiling only in the bulk import, so the sheet refused a long name with
     a sentence and this route turned the same name into a MySQL error. Both ask
     src/asset-name.js now, and so does the rename — see its header. */
  const checkedName = assetName.validate(name);
  if (!checkedName.ok) {
    return res.status(400).json({ error: checkedName.message, field: 'name' });
  }
  /* Category is optional — the list ships empty and a studio that has not set
     one up yet must still be able to add assets. A value that IS given has to
     be one of the managed ones, so the column cannot fill with typos. */
  const categoryError = validateCategory(category);
  if (categoryError) return res.status(400).json(categoryError);
  // Asset types are managed in Settings, so validate against the live list
  // rather than one fixed here.
  const assetType = referenceData.get('asset_types', type);
  if (!assetType || !assetType.isActive) {
    return res.status(400).json({
      error: 'Invalid asset type',
      allowed: referenceData.keys('asset_types'),
    });
  }

  const { rows: countRows } = await db.query(
    'SELECT COUNT(*) AS n FROM assets WHERE project_id = $1 AND `type` = $2',
    [projectId, type]
  );
  const code = `${assetType.codePrefix}-${String(Number(countRows[0].n) + 1).padStart(3, '0')}`;

  // One transaction for the whole creation.
  //
  // These three writes — the asset, the assignment that follows it, and the
  // default checklist — used to run as three unrelated statements. When the
  // middle one failed, the asset row had already been committed and the
  // checklist never ran, so a failed create left a real asset behind: assigned
  // to somebody, status not_started, no tasks, sitting in the Not Assigned
  // column. That is not a hypothetical; it is what a stale status CHECK
  // constraint produced, and it is why "the assigned asset is in the wrong
  // column" survived two fixes to the assignment logic. A create either
  // happens or it does not.
  const id = uuid();
  const conn = await db.connect();
  try {
    await conn.query('BEGIN');
    await conn.query(
      `INSERT INTO assets (id, \`code\`, \`name\`, \`type\`, category, \`status\`, priority, project_id, assignee_id, created_by, due_date, start_date, description, man_hours)
       VALUES ($1,$2,$3,$4,$5,'not_started',$6,$7,$8,$9,$10,$11,$12,$13)`,
      [id, code, checkedName.value, type, category || null, priority, projectId, assigneeId, req.user.id,
       due, assetSchedule.asISODate(startDate), description, manHours]
    );
  // Created Not Assigned, as the pipeline says. If it was created with somebody
  /* No exclusivity check here, and that is not an omission: the asset is being
     created in this request, so nothing can yet be outsourced against it. The
     collision only becomes possible once it exists. */
  // already on it, the same rule that applies to assigning later applies here:
  // assignment is what starts the work.
  if (assigneeId) {
    // The first stretch-with-one-person on this asset.
    await assignments.open(conn, {
      assetId: id, userId: assigneeId, assignedById: req.user.id, status: 'not_started',
    });
    const { rows: fresh } = await conn.query('SELECT * FROM assets WHERE id = $1', [id]);
    const ctx = await contextFor(req, fresh[0]);
    const verdict = workflow.evaluate('assign', ctx);
    if (verdict.ok) {
      await applyTransition(req, res, fresh[0], verdict, { note: verdict.describe, conn });
    } else {
      // This must not happen: the INSERT above has already written the
      // assignee, so skipping the transition leaves an asset that is assigned
      // to somebody and still reads Not Assigned. It did happen — the
      // transition asked for asset.edit while creating asked for asset.add —
      // and the silence is why it took three passes to find. Say so.
      console.error(
        `Asset ${code} was created with an assignee but the assign transition was refused: `
        + `${verdict.error} (actor ${req.user.email}, role ${req.user.role}). `
        + 'The asset is assigned and still reads Not Assigned.'
      );
    }
  }

  const defaultTasks = ['Rough pass', 'Clean line', 'Color / shade'];
    for (let i = 0; i < defaultTasks.length; i++) {
      await conn.query(
        'INSERT INTO tasks (id, asset_id, `name`, done, `position`) VALUES ($1,$2,$3,0,$4)',
        [uuid(), id, defaultTasks[i], i]
      );
    }
    await conn.query('COMMIT');
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }

  const { rows } = await db.query(`${ASSET_SELECT} WHERE a.id = $1`, [id]);
  const [withDetails] = await attachTasksAndNotes(rows, req.user);
  res.status(201).json({ asset: withDetails });
});

// PATCH /api/assets/:id — update status / priority / description / assignee
router.patch('/:id', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (await projectClosedResponse(res, asset.project_id)) return undefined;

  /* ONE VALUE FOR "NOBODY", SETTLED BEFORE ANYTHING READS IT.
   *
   * A <select> whose blank option is chosen sends '', not null. Both mean the
   * same thing here — the asset is on nobody's desk — and every line below
   * this one is written against null. Left as it arrived, '' was carried
   * straight into the UPDATE and MySQL refused it against the assignee foreign
   * key: a 500, on the ordinary act of clearing an assignee. The drawer
   * happened to send `|| null` and so never met it; the reassign form, the
   * desktop wrapper and anything else posting to this route were one blank
   * option away from it. Normalised once, at the door. */
  if (req.body && req.body.assigneeId === '') req.body.assigneeId = null;

  // Two permissions, two questions. Changing who an asset is assigned to is
  // asset.assign; changing the record itself — its priority, its brief, its
  // deadline — is asset.edit. This gate used to demand asset.edit for both, so
  // a role holding asset.assign and not asset.edit was refused the one thing
  // its permission was for, and the panel offered it a dropdown the API then
  // rejected. Ask for what the request actually changes.
  const EDIT_FIELDS = ['status', 'priority', 'description', 'due', 'manHours', 'referenceLink', 'category'];
  const wantsEdit = EDIT_FIELDS.some((k) => req.body && req.body[k] !== undefined);
  const wantsAssign = Boolean(req.body) && req.body.assigneeId !== undefined
    && req.body.assigneeId !== asset.assignee_id;
  const mayEdit = await canEditAsset(req.user, asset);
  if (wantsEdit && !mayEdit) {
    return res.status(403).json({ error: 'You cannot edit this asset' });
  }
  if (wantsAssign && !(await mayAssign(req.user, asset))) {
    return res.status(403).json({ error: 'You do not have permission to assign this asset.', field: 'assigneeId' });
  }
  /* WHO may receive it, not just who may hand it over.
   *
   * PRE-EXISTING, and found while making leads assignable rather than caused
   * by it: the dedicated reassign route below validates the recipient's
   * designation and this one never did. So the dropdown hid every
   * non-assignable designation and a direct PATCH put the work on them anyway
   * — a Producer, an Admin, anybody with an id. The two routes do the same
   * thing and now refuse the same way, with the same sentence.
   *
   * Unassigning (null) stays allowed: that is not giving the work to anybody. */
  if (wantsAssign && req.body.assigneeId) {
    const { rows: recipient } = await db.query(
      'SELECT id, `name`, `role` FROM users WHERE id = $1', [req.body.assigneeId]
    );
    if (!recipient.length) {
      return res.status(400).json({ error: 'That person no longer exists.', field: 'assigneeId' });
    }
    const recipientDef = roleDef(recipient[0].role);
    if (!recipientDef || !recipientDef.assignable) {
      return res.status(400).json({
        error: `${recipient[0].name} holds a designation that is not assigned work.`,
        field: 'assigneeId',
      });
    }
  }
  /* SECTION 1's HALF OF THE EXCLUSIVITY RULE. A task already out with a
     freelancer is not the studio's to hand to one of its own — refused with a
     sentence naming who holds it and how to get it back, rather than silently
     overwriting. The other half lives in src/routes/outsource.js. */
  if (wantsAssign && req.body.assigneeId) {
    const blocked = await oversightOutsource.internalAssignBlocked(db, asset.id);
    if (blocked) return res.status(409).json({ error: blocked, field: 'assigneeId' });
  }

  // A request that changes nothing either way still has to be somebody's to make.
  if (!wantsEdit && !wantsAssign && !mayEdit) {
    return res.status(403).json({ error: 'You cannot edit this asset' });
  }

  // --- work out what to write, and refuse before opening a transaction -------
  //
  // Every refusal has to happen up here. An early return from inside an open
  // transaction hands the pool back a connection with uncommitted work on it,
  // and the next request to borrow that connection inherits it.
  const fields = [];
  const values = [];
  let i = 1;
  let overrideEvent = null;

  if (req.body.status !== undefined) {
    const freeMove = workflow.FREE_STATUSES.includes(req.body.status)
      && workflow.FREE_STATUSES.includes(asset.status);
    // Anything else is a move the pipeline would not make. Allowed only for
    // somebody holding the override permission, and recorded as an event so a
    // status that skipped the review flow is not a mystery later.
    if (!freeMove && !canOverrideStage(req.user)) {
      return res.status(409).json({ error: 'Status moves through review are handled by the submit/review/deliver actions, not a direct edit' });
    }
    if (!freeMove && !workflow.STATE_IDS.includes(req.body.status)) {
      return res.status(400).json({ error: `"${req.body.status}" is not a status.`, field: 'status' });
    }
    if (!freeMove) {
      overrideEvent = [uuid(), asset.id, asset.status, req.body.status, req.user.id, req.user.email,
        'Status forced outside the review flow', asset.routed_to_id];
    }
  }

  // The brief's link. Optional, and validated by the same rules a submission
  // link is — so "that is not a valid link" means the same thing in both
  // places. Clearing it is sending an empty string.
  if (req.body.referenceLink !== undefined) {
    const verdict = submissionLink.validate(req.body.referenceLink, { optional: true });
    if (!verdict.ok) return res.status(400).json({ error: verdict.error, field: 'referenceLink' });
    fields.push(`reference_link = $${i++}`);
    values.push(verdict.link);
  }

  if (req.body.category !== undefined) {
    const categoryError = validateCategory(req.body.category);
    if (categoryError) return res.status(400).json(categoryError);
  }

  /* Lead / Supervisor Notes. Refused rather than ignored: quietly dropping a
     field somebody typed into is how they find out a week later that none of
     it saved. The read side hides the field from these roles anyway, so this
     is the second half of one gate rather than a second gate. */
  if (req.body.leadNotes !== undefined) {
    if (!holds(req.user, 'asset.lead_notes')) {
      return res.status(403).json({
        error: 'Your role does not hold Lead / Supervisor Notes.',
        field: 'leadNotes',
      });
    }
    const text = req.body.leadNotes === null ? null : String(req.body.leadNotes);
    if (text !== null && text.length > 20000) {
      return res.status(400).json({ error: 'Those notes are too long to store.', field: 'leadNotes' });
    }
    fields.push(`lead_notes = $${i++}`);
    values.push(text && text.trim() ? text.trim() : null);
  }

  for (const key of ['status', 'priority', 'description', 'assignee_id', 'due_date', 'start_date', 'man_hours', 'category']) {
    const bodyKey = key === 'assignee_id' ? 'assigneeId'
      : key === 'due_date' ? 'due'
        : key === 'start_date' ? 'startDate'
          : key === 'man_hours' ? 'manHours' : key;
    if (req.body[bodyKey] !== undefined) {
      fields.push(`\`${key}\` = $${i++}`);
      // Clearing a category comes through as '' from a <select>; store the
      // absence as NULL so "no category" is one value, not two.
      values.push(key === 'category' && req.body[bodyKey] === '' ? null : req.body[bodyKey]);
    }
  }
  if (!fields.length) return res.status(400).json({ error: 'Nothing to update' });
  values.push(req.params.id);

  // --- one transaction for every write this request makes --------------------
  //
  // Reassigning an asset is two writes: the row, and the history row saying who
  // moved it. They ran unrelated, so when the history INSERT failed — an
  // asset_events table from an older version, missing routed_to_id or note —
  // the assignment had already committed and the request still answered 500.
  // The user was told the change had failed, over a change that had happened,
  // and the page then put back the value it thought was still current. Wrong in
  // both directions from one unrelated failure. Both halves land, or neither.
  const conn = await db.connect();
  try {
    await conn.query('BEGIN');

    if (overrideEvent) {
      await conn.query(
        `INSERT INTO asset_events (id, asset_id, action, from_status, to_status, actor_id, actor_email, note, routed_to_id)
         VALUES ($1,$2,'override',$3,$4,$5,$6,$7,$8)`,
        overrideEvent
      );
    }

    await conn.query(`UPDATE assets SET ${fields.join(', ')} WHERE id = $${i}`, values);

    /* This route writes the status itself rather than through applyTransition,
       so it asks the same question separately. Moving a started asset back to
       Assigned is the everyday version — a correction any holder of asset.edit
       can make — and it used to leave the session open, which blocked that
       person on every other asset they held with no way to clear it. */
    if (req.body.status !== undefined && req.body.status !== asset.status) {
      await workLog.closeIfWorkStopped(conn, req.params.id, asset.status, req.body.status);
    }

    // Changing who an asset is assigned to means the same thing however it was
    // asked for. The Hand over button and this panel dropdown are two controls
    // for one operation, and they used to disagree: the button ran the proper
    // transition, while this path only swapped the name when the asset was Not
    // Assigned and otherwise left the status alone. So changing the assignee of
    // SUBMITTED work through the dropdown left it in TL Review with the new
    // person's name on it — assigned to them, and nowhere near the Assigned
    // column they were looking in. One operation, one rule.
    //
    //   from Not Assigned   'assign'          -> Assigned
    //   from a review queue 'reassign_review' -> Assigned, a fresh round
    //   assignee cleared    (see backToPool)  -> Not Assigned, from the free stages
    //   anything else       the status stays; only the routing and the trail move
    const assigneeChanged = req.body.assigneeId !== undefined && req.body.assigneeId !== asset.assignee_id;
    const unassigning = assigneeChanged && !req.body.assigneeId;
    const transitionFor = (status) => {
      if (status === 'not_started') return 'assign';
      if (['pending_tl_review', 'pending_cd_review'].includes(status)) return 'reassign_review';
      return null;
    };

    // A different person means a different stretch of work. Their clock reads
    // nothing because their episode is new, and the last person's hours stay on
    // theirs. Work coming back to the SAME person changes no assignee, so no
    // episode ends and their number keeps climbing — the two cases separate
    // themselves here, on the one question that actually distinguishes them.
    if (assigneeChanged) {
      await workLog.close(conn, req.params.id, req.body.assigneeId ? 'reassigned' : 'unassigned');
      await assignments.open(conn, {
        assetId: req.params.id, userId: req.body.assigneeId || null,
        assignedById: req.user.id, status: asset.status,
      });
    }
    const moveFor = assigneeChanged && req.body.assigneeId ? transitionFor(asset.status) : null;
    if (moveFor) {
      const { rows: fresh } = await conn.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
      const ctx = await contextFor(req, fresh[0]);
      const verdict = workflow.evaluate(moveFor, ctx);
      if (verdict.ok) {
        // Handing submitted work on says so in the trail, and says what the
        // outgoing round finished on — the same record the Hand over button
        // leaves, because it is the same event.
        let note = verdict.describe;
        if (moveFor === 'reassign_review') {
          const outgoing = await assignments.current(conn, req.params.id);
          let spent = 0;
          if (outgoing) {
            const { rows: sec } = await conn.query(
              /* The shared measure (Prompt 85), not a hand-written sum: this
                 figure is announced to people, and a handover note saying a
                 different number from the panel it came off is the drift this
                 setting exists to end. Every session is closed by now —
                 workLog.close() ran above — so there is no live part. */
              `SELECT ${workLog.MEASURE_SQL('')} AS s FROM work_sessions WHERE assignment_id = $1`,
              [outgoing.id]
            ).catch(() => ({ rows: [{ s: 0 }] }));
            spent = Number(sec[0].s) || 0;
          }
          const outgoingName = await nameOfUser(conn, asset.assignee_id);
          const incomingName = await nameOfUser(conn, req.body.assigneeId);
          note = `Reassigned from ${outgoingName} to ${incomingName} while in ${workflow.label(asset.status)}. `
            + `${outgoingName} recorded ${fmtSeconds(spent)} on their round; ${incomingName} starts a new one.`;
        }
        await applyTransition(req, res, fresh[0], verdict, { note, conn });
      } else {
        // The UPDATE above has already written the assignee, so skipping the
        // transition would leave an asset assigned to somebody and still
        // reading Not Assigned. It did happen once — the transition asked for
        // asset.edit while assigning asked for asset.assign — and the silence
        // is why it took three passes to find. Never pass it unrecorded.
        console.error(
          `Asset ${asset.code} was assigned but the assign transition was refused: `
          + `${verdict.error} (actor ${req.user.email}, role ${req.user.role}). `
          + 'The asset is assigned and still reads Not Assigned.'
        );
      }
    } else if (assigneeChanged) {
      /* TAKING THE WORK BACK OFF SOMEBODY.
       *
       * Clearing the name was the whole of what this did, and the card then
       * sat in Assigned with nobody on it. On a board that groups by status
       * that is indistinguishable from nothing having happened — which is
       * exactly how it was reported: "selecting Unassigned does nothing".
       *
       * Assignment moves an asset INTO Assigned (the 'assign' transition
       * above). Withdrawing it has to move it back out, or the two halves of
       * one dropdown do not undo each other.
       *
       * FROM WHERE. Only the stages where nothing has been handed in —
       * workflow.FREE_STATUSES, the same set the board lets a card be dragged
       * between, and the same set this route already treats as a free move
       * when a status is edited directly. An asset in a review queue has a
       * submission sitting in it: dropping that to Not Assigned to change who
       * holds it would throw away the reviewer's queue position and orphan the
       * round. There the status stays and only the name and the routing move,
       * which is the behaviour that was already correct.
       *
       * NOT WHEN THE REQUEST SETS A STATUS ITSELF. { assigneeId: null,
       * status: 'in_progress' } is somebody saying both things in one breath;
       * their status wins rather than being silently overwritten a line later.
       *
       * The open work session is already closed, with reason 'unassigned', by
       * the workLog.close above — so there is no separate clock to stop here. */
      const backToPool = unassigning
        && req.body.status === undefined
        && workflow.FREE_STATUSES.includes(asset.status)
        && asset.status !== 'not_started';
      const landedOn = backToPool ? 'not_started' : asset.status;
      if (backToPool) {
        await conn.query('UPDATE assets SET `status` = $1 WHERE id = $2', [landedOn, req.params.id]);
      }

      /* The routing, which is whose desk it is on rather than what stage it is
         at. Guarded on IS NOT NULL so an asset parked in a review QUEUE — no
         desk by definition — is not given one by a change of assignee. */
      await conn.query('UPDATE assets SET routed_to_id = $1 WHERE id = $2 AND routed_to_id IS NOT NULL',
        [req.body.assigneeId || null, req.params.id]);

      // And record it. This used to update the routing and say nothing, so an
      // asset could change hands mid-pipeline with no trace of who moved it or
      // when — the one question the history exists to answer.
      const from = await nameOfUser(conn, asset.assignee_id);
      const to = await nameOfUser(conn, req.body.assigneeId);
      /* Two actions, because they are two different events to somebody reading
         the trail. "Reassigned from Priya to nobody" is a sentence nobody
         writes; being taken off a task is its own thing and is named as one. */
      const note = unassigning
        ? (backToPool
          ? `Unassigned from ${from}; back to ${workflow.label('not_started')}.`
          : `Unassigned from ${from}. Left in ${workflow.label(asset.status)}.`)
        : `Reassigned from ${from} to ${to}`;
      await conn.query(
        `INSERT INTO asset_events (id, asset_id, action, from_status, to_status, actor_id, actor_email, note, routed_to_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [uuid(), asset.id, unassigning ? 'unassign' : 'reassign', asset.status, landedOn,
         req.user.id, req.user.email, note, req.body.assigneeId || null]
      );
    }

    await conn.query('COMMIT');
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }

  // Committed. Nothing past this point may fail the request:
  // attachTasksAndNotes degrades rather than throwing, so building the response
  // cannot report a failure over a change that has already happened.
  const { rows: updated } = await db.query(`${ASSET_SELECT} WHERE a.id = $1`, [req.params.id]);
  const [withDetails] = await attachTasksAndNotes(updated, req.user);
  res.json({ asset: withDetails });
});

/* ---- the name --------------------------------------------------------------
 *
 * RENAMING AN ASSET. Its own route, its own permission and its own trail, and
 * deliberately NOT a field on PATCH /:id beside status and priority.
 *
 * WHY NOT A FIELD ON THAT ROUTE. Everything PATCH /:id edits is a fact about
 * the work — what stage it is at, how urgent it is, when it is due. The name is
 * how the whole studio refers to the thing, so changing it has a different
 * permission (assets.rename), a studio-wide switch, a history table, an
 * optimistic-concurrency check and an audit line of its own. Folding it in
 * would have meant `wantsEdit` quietly covering it, which is exactly the
 * widening the catalogue entry for assets.rename argues against.
 *
 * WHAT IS GUARANTEED, and what the tests in tests/asset-rename.test.js hold:
 *
 *   THE VALIDATOR IS CREATION'S.          src/asset-name.js, the same function
 *     POST /project/:projectId calls two hundred lines above. Not a second copy
 *     of the rule; not a stricter one. A name the create form takes, this takes.
 *
 *   NOTHING ON DISK IS TOUCHED.           Not a file, not a folder, not a path.
 *     No asset name appears in any stored path — the office server's layout is
 *     project folder / discipline / person / subpath (src/server-link.js) — so
 *     there is nothing here to move even if it were wanted, and this route makes
 *     no gateway call of any kind.
 *
 *   IDENTITY DOES NOT MOVE.               The id is the identity and the CODE
 *     (FX-001) is the reference. Timers, assignments, timesheet lines, stage
 *     history, reviews, submissions and submission links all hang off the id and
 *     none of them is read or written here.
 *
 *   HISTORICAL TEXT KEEPS THE OLD NAME.   Nothing already written is rewritten:
 *     not an activity_log entity_label, not a chat message, not a queued or sent
 *     email, not an integration event payload. The only UPDATE this route issues
 *     is to assets.name.
 *
 *   LIVE DISPLAYS SHOW THE NEW NAME, with no work needed here, because every
 *     one of them reads the name by id at the moment it draws: the board and the
 *     asset list (ASSET_SELECT is SELECT a.*), the review queues, the timesheet
 *     lines list (src/routes/timesheets.js), the Artist Report
 *     (src/artist-report.js), the Timesheet download (src/timesheet-export.js),
 *     the outsource and delivery screens (src/outsource.js), the dashboards, and
 *     the header's search, which filters the board's own rows in the browser.
 *     There is no denormalised copy of an asset's name in this schema — no
 *     column is called asset_name anywhere — which is why this transaction has
 *     two writes in it and not twelve.
 *
 *     The in-app bell is the one thing in that list worth naming out loud: its
 *     sentences are REBUILT on every read from the row's links
 *     (notifications.describe), so a notification sent last week will read with
 *     the new name. That is not this route rewriting history — it writes nothing
 *     to notifications — it is what that table has always done, and changing it
 *     would mean storing a copy of every sentence, which is a change to
 *     notifications and not to renaming.
 */
router.patch('/:id/name', requirePermission('assets.rename'), async (req, res) => {
  /* THE STUDIO SWITCH, ASKED FIRST and asked of the module rather than of a
     value the browser sent. A page left open across a Super Admin switching
     this off cannot get past it. */
  if (!assetSettings.isLoaded()) await assetSettings.load(db).catch(() => {});
  if (!assetSettings.renameEnabled()) {
    return res.status(409).json({
      error: 'Asset name editing is switched off for this studio.',
      code: 'rename_disabled',
    });
  }

  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  /* PROJECT SCOPE, through the app's own visibility answer rather than a second
     reading of it. canViewAsset's first question IS canAccessProject — which is
     visibleProjects() — and it adds the one thing project scope alone cannot
     say: a contributor sees their own work. Renaming something you cannot see
     would be an absurd grant, so the question asked is "can you see it", and
     the answer is 403 with the sentence every other asset route uses. */
  if (!(await canViewAsset(req.user, asset))) {
    return res.status(403).json({ error: 'No access to this asset' });
  }
  // A closed or archived project finishes nothing, a correction included —
  // every write to an asset in this file goes through this and so does this one.
  if (await projectClosedResponse(res, asset.project_id)) return undefined;

  const body = req.body || {};
  const checked = assetName.validate(body.name);
  if (!checked.ok) return res.status(400).json({ error: checked.message, field: 'name' });

  /* ONE TRANSACTION, AND THE CURRENT NAME IS READ INSIDE IT, UNDER A ROW LOCK.
   *
   * THIS IS NOT BELT AND BRACES. It was written the obvious way first — compare
   * the name read at the top of the handler, then update — and the concurrency
   * test in tests/asset-rename.test.js failed on the first run: two renames
   * sent at the same moment both read "Race", both passed their expected_name
   * check, both wrote a history row saying "Race -> …", and the asset ended up
   * with a chain of history that did not join up. Nothing was lost and nothing
   * was corrupt, but the trail claimed something that had not happened.
   *
   * SELECT ... FOR UPDATE makes the two requests queue. The second one reads
   * the name the first one committed, finds its expected_name no longer matches
   * and is told so — which is exactly what it would have been told if the two
   * had been a minute apart. The three answers below are therefore decided
   * inside the transaction and acted on after it:
   *
   *   conflict   expected_name is not what the row says NOW. Nothing written.
   *   noop       the normalised name IS what the row says. Nothing written.
   *   changed    the name and its history row, together or not at all.
   *
   * A name that changed with no record of who changed it is the one outcome
   * this feature must never produce, and it is what two loose statements
   * produce the first time the second one fails.
   */
  const conn = await db.connect();
  let outcome;
  try {
    await conn.query('BEGIN');
    const { rows: locked } = await conn.query(
      'SELECT `name` FROM assets WHERE id = $1 FOR UPDATE', [asset.id]
    );
    // Deleted between the read at the top and this lock: nothing to rename.
    if (!locked.length) {
      await conn.query('ROLLBACK');
      outcome = { gone: true };
    } else {
      const currentName = locked[0].name;
      /* OPTIMISTIC CONCURRENCY, and it is the asset's CURRENT name that is
         compared — not a timestamp and not a version number. Two people with
         the panel open on the same asset is the ordinary case this exists for:
         the second one is told what it says now and by whom, rather than
         silently overwriting a correction made thirty seconds ago.

         OPTIONAL. A caller that sends no expected_name is not checked, which
         keeps the route usable from a script and keeps a form's first write
         from depending on a field it might not have. The page always sends it. */
      if (body.expected_name !== undefined && body.expected_name !== null
          && String(body.expected_name) !== String(currentName)) {
        await conn.query('ROLLBACK');
        outcome = { conflict: true, currentName };
      } else if (checked.value === currentName) {
        /* A NO-OP WRITES NOTHING. Not the name, not a history row, not an audit
           line. Normalisation is what makes this reachable by accident — "Hero "
           and "Hero" are the same name — and a studio whose history fills with
           rows saying "Hero -> Hero" has a history nobody will read. */
        await conn.query('ROLLBACK');
        outcome = { noop: true, currentName };
      } else {
        await conn.query('UPDATE assets SET `name` = $1 WHERE id = $2', [checked.value, asset.id]);
        await conn.query(
          `INSERT INTO asset_name_history
             (id, asset_id, old_name, new_name, changed_by_user_id, changed_by_email)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [uuid(), asset.id, currentName, checked.value, req.user.id, req.user.email || null]
        );
        await conn.query('COMMIT');
        outcome = { changed: true, from: currentName };
      }
    }
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }

  if (outcome.gone) return res.status(404).json({ error: 'Asset not found' });

  if (outcome.conflict) {
    const last = await lastRenameOf(asset.id);
    return res.status(409).json({
      error: 'Somebody else changed this name while you were editing it.',
      code: 'name_changed',
      currentName: outcome.currentName,
      changedByName: last ? last.changedByName : null,
      changedAt: last ? last.changedAt : null,
    });
  }

  if (outcome.noop) {
    /* req.activitySkip() is what keeps the middleware's own backstop entry out
       of the log as well; without it, "changed nothing" would still be recorded
       as an action by whoever sent it. */
    req.activitySkip();
    const { rows: same } = await db.query(`${ASSET_SELECT} WHERE a.id = $1`, [asset.id]);
    const [sameDetails] = await attachTasksAndNotes(same, req.user);
    return res.json({ asset: sameDetails, changed: false, name: outcome.currentName });
  }

  /* The audit line, in the studio's own Activity Log — on the same handle every
     other enriched route here uses, and carrying the CODE as well as both names
     so the entry still identifies the asset if it is renamed again later. */
  req.activity({
    module: 'assets',
    action: 'asset.rename',
    entityType: 'asset',
    entityId: asset.id,
    /* THE OLD NAME IN THE LABEL, deliberately: this entry is the record of a
       moment, and entity_label is a snapshot column — see src/activity.js. An
       entry that renamed itself every time the asset was renamed again would
       make the log unable to answer "what was it called then". */
    entityLabel: `${asset.code || ''} ${outcome.from || ''}`.trim(),
    summary: `Renamed ${asset.code} from "${outcome.from}" to "${checked.value}"`,
    changes: activity.diff({ name: outcome.from }, { name: checked.value }),
  });

  const { rows: updated } = await db.query(`${ASSET_SELECT} WHERE a.id = $1`, [asset.id]);
  const [withDetails] = await attachTasksAndNotes(updated, req.user);
  res.json({ asset: withDetails, changed: true, name: checked.value });
});

/* The most recent rename of an asset, for the 409 above and for the list below.
   Null when it has never been renamed, which is not the same as "nobody knows":
   an asset with no history row has always been called what it is called. */
async function lastRenameOf(assetId) {
  const { rows } = await db.query(
    `SELECT h.old_name, h.new_name, h.changed_at, h.changed_by_email,
            u.\`name\` AS changed_by_name
       FROM asset_name_history h
       LEFT JOIN users u ON u.id = h.changed_by_user_id
      WHERE h.asset_id = $1 ORDER BY h.seq DESC LIMIT 1`, [assetId]
  ).catch(() => ({ rows: [] }));
  const row = rows[0];
  if (!row) return null;
  return {
    oldName: row.old_name,
    newName: row.new_name,
    changedByName: row.changed_by_name || row.changed_by_email || null,
    changedAt: row.changed_at,
  };
}

/* GET /api/assets/:id/name-history — who called it what, and when.
 *
 * BEHIND THE SAME KEY AS THE RENAME, not behind plain asset visibility. The
 * list names people and times; it is a small audit trail, and the studio's other
 * audit trails are all behind a permission. Whoever may change a name may see
 * what it has been called — and a Super Admin, who holds every key.
 *
 * NOT BEHIND THE SWITCH. Switching the feature off stops new renames; it does
 * not hide the ones already made, for the reason src/asset-settings.js gives:
 * a switch that rewrote the past would not be a switch. */
router.get('/:id/name-history', requirePermission('assets.rename'), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (!(await canViewAsset(req.user, asset))) {
    return res.status(403).json({ error: 'No access to this asset' });
  }
  const { rows: history } = await db.query(
    `SELECT h.id, h.old_name, h.new_name, h.changed_at, h.changed_by_email,
            u.\`name\` AS changed_by_name, u.avatar_updated_at AS changed_by_photo_at
       FROM asset_name_history h
       LEFT JOIN users u ON u.id = h.changed_by_user_id
      WHERE h.asset_id = $1 ORDER BY h.seq DESC LIMIT 500`, [req.params.id]
  ).catch(() => ({ rows: [] }));
  res.json({
    name: asset.name,
    code: asset.code,
    history: history.map((h) => ({
      id: h.id,
      oldName: h.old_name,
      newName: h.new_name,
      // The account's name while it exists, its email after it is deleted, and
      // null when neither is on the row. Never a blank that reads as nobody.
      changedBy: h.changed_by_name || h.changed_by_email || null,
      changedByPhotoAt: h.changed_by_photo_at || null,
      changedAt: h.changed_at,
    })),
  });
});

// DELETE /api/assets/:id
router.delete('/:id', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (await projectClosedResponse(res, asset.project_id)) return undefined;
  if (!(await canDeleteAsset(req.user, asset))) {
    return res.status(403).json({ error: 'You cannot delete this asset' });
  }
  await db.query('DELETE FROM assets WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

// The checklist.
//
// Its own permission question — see canManageTasks in src/permissions.js. The
// asset's record belongs to whoever wrote the brief; the checklist belongs to
// the people doing and checking the work.
async function taskGuard(req, res, assetId) {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [assetId]);
  const asset = rows[0];
  if (!asset) { res.status(404).json({ error: 'Asset not found' }); return null; }
  if (await projectClosedResponse(res, asset.project_id)) return null;
  if (!(await canManageTasks(req.user, asset))) {
    res.status(403).json({
      error: 'The checklist is set by whoever added this asset and by its reviewers. '
        + 'Being assigned the work does not carry the right to change what the work is.',
    });
    return null;
  }
  return asset;
}

function checkTaskName(name) {
  if (typeof name !== 'string' || !name.trim()) return { error: 'Task name is required', field: 'name' };
  if (name.trim().length > 255) return { error: 'That task is too long (255 characters at most)', field: 'name' };
  return null;
}

// GET /api/assets/:id/tasks — the checklist, with who added each item.
router.get('/:id/tasks', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (!(await canViewAsset(req.user, asset))) return res.status(403).json({ error: 'No access to this asset' });
  const { rows: tasks } = await db.query(
    `SELECT t.*, u.\`name\` AS created_by_name, u.avatar_updated_at AS created_by_photo_at
       FROM tasks t
     LEFT JOIN users u ON u.id = t.created_by
     WHERE t.asset_id = $1 ORDER BY t.\`position\``,
    [req.params.id]
  );
  res.json({
    tasks: tasks.map((t) => ({ ...t, done: Boolean(t.done) })),
    done: tasks.filter((t) => t.done).length,
    total: tasks.length,
    canManage: await canManageTasks(req.user, asset),
  });
});

// PATCH /api/assets/tasks/:id — rename a checklist item.
router.patch('/tasks/:id/text', async (req, res) => {
  const { rows } = await db.query('SELECT asset_id FROM tasks WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Task not found' });
  if (!(await taskGuard(req, res, rows[0].asset_id))) return undefined;

  const bad = checkTaskName(req.body && req.body.name);
  if (bad) return res.status(400).json({ error: bad.error, field: bad.field });

  await db.query('UPDATE tasks SET `name` = $1 WHERE id = $2', [req.body.name.trim(), req.params.id]);
  return res.json({ ok: true, name: req.body.name.trim() });
});

// DELETE /api/assets/tasks/:id — remove a checklist item.
router.delete('/tasks/:id', async (req, res) => {
  const { rows } = await db.query('SELECT asset_id, `name` FROM tasks WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Task not found' });
  if (!(await taskGuard(req, res, rows[0].asset_id))) return undefined;
  await db.query('DELETE FROM tasks WHERE id = $1', [req.params.id]);
  return res.json({ ok: true });
});

// POST /api/assets/:id/tasks — add a checklist item
router.post('/:id/tasks', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (!(await taskGuard(req, res, req.params.id))) return undefined;
  const { name } = req.body || {};
  const bad = checkTaskName(name);
  if (bad) return res.status(400).json({ error: bad.error, field: bad.field });

  const { rows: posRows } = await db.query('SELECT COUNT(*) AS n FROM tasks WHERE asset_id = $1', [req.params.id]);
  const id = uuid();
  await db.query(
    'INSERT INTO tasks (id, asset_id, `name`, done, `position`, created_by) VALUES ($1,$2,$3,0,$4,$5)',
    [id, req.params.id, name.trim(), Number(posRows[0].n), req.user.id]
  );
  return res.status(201).json({
    task: {
      id, asset_id: req.params.id, name: name.trim(), done: false,
      created_by: req.user.id, created_by_name: req.user.name,
      created_by_photo_at: req.user.photoUpdatedAt || null,
    },
  });
});

// PATCH /api/tasks/:id — toggle done
router.patch('/tasks/:id', async (req, res) => {
  const { rows } = await db.query(
    `SELECT t.*, a.project_id, a.assignee_id AS asset_assignee_id, a.created_by AS asset_created_by, a.id AS parent_asset_id
     FROM tasks t JOIN assets a ON a.id = t.asset_id WHERE t.id = $1`,
    [req.params.id]
  );
  const row = rows[0];
  if (!row) return res.status(404).json({ error: 'Task not found' });
  if (!(await taskGuard(req, res, row.parent_asset_id))) return undefined;
  const { done } = req.body || {};
  await db.query('UPDATE tasks SET done = $1 WHERE id = $2', [done ? 1 : 0, req.params.id]);
  res.json({ ok: true });
});

// POST /api/assets/:id/notes — leave a review note
router.post('/:id/notes', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (await projectClosedResponse(res, asset.project_id)) return undefined;
  if (!(await canViewAsset(req.user, asset))) return res.status(403).json({ error: 'No access to this asset' });
  /* SEEING AN ASSET IS NOT WRITING ON IT.
   *
   * This was the one write in the pipeline gated on visibility alone, which was
   * true enough while everybody who could see an asset was working on it. It
   * stopped being true when the studio's staff side — MIS, Finance, HR — could
   * be attached to a project to look at it: they could not create, edit,
   * delete, assign, start, submit, review or reassign anything, and could leave
   * a note on somebody else's asset.
   *
   * The rule is the one the Staff tier already claimed and nothing enforced: a
   * designation whose asset pipeline is closed does not write to the pipeline.
   * Asked of the designation's properties rather than its name, so a role added
   * on that tier in Settings is covered without anybody remembering to come
   * back here. */
  if (!oversight.writesToPipeline(req.user.role)) {
    return res.status(403).json({
      error: 'Your designation has view-only access to this project, so you cannot leave notes on its work.',
    });
  }
  const { text } = req.body || {};
  if (!text || !text.trim()) return res.status(400).json({ error: 'Note text is required' });
  const id = uuid();
  await db.query(
    'INSERT INTO notes (id, asset_id, author_id, `text`) VALUES ($1,$2,$3,$4)',
    [id, req.params.id, req.user.id, text.trim()]
  );
  res.status(201).json({ note: { id, asset_id: req.params.id, author_id: req.user.id, author_name: req.user.name, text: text.trim() } });
});

// POST /api/assets/:id/submit — artist uploads a file for review.
// Where it routes depends on what stage the asset is coming from:
//  - fresh work or a team-lead rework request goes to the team lead
//  - a creative-director rework request goes straight back to the CD (already passed TL)
// Everything the state machine needs to judge a move. Gathered once so the
// permission questions are asked the same way for every action.
async function contextFor(req, asset) {
  return {
    user: req.user,
    asset,
    isTeamLead: await canActAtTlGate(req.user, asset),
    canOverride: canOverrideReview(req.user),
    canEdit: await canEditAsset(req.user, asset),
    // Separate from canEdit on purpose: assigning is its own permission, and
    // the assign transition asks for this one.
    canAssign: await mayAssign(req.user, asset),
    // Wider still, and only for handing submitted work on — see
    // canHandOverInReview. The reviewer holding it counts, not just the creator.
    canHandOver: await canHandOverInReview(req.user, asset),
    canDeliver: await canMarkDelivered(req.user, asset),
    /* The freelancer's hand-back, which is NOT the delivery above. Its own
       permission paired with project reach, the same way canMarkDelivered is —
       see the outsource_delivered transition for why the two are separate. */
    canDeliverOutsourced: await canDeliverOutsourced(req.user, asset),
    // Undoing one of those, which is a narrower permission — see the catalogue.
    canReopenOutsourced: await canReopenOutsourced(req.user, asset),
    /* The assignment, so the three outsource transitions can name the freelancer
       in their history sentence. Looked up once here rather than in each
       describe: a freelancer has no login, so the name is not on req.user and
       has nowhere else to come from. Null for an ordinary asset, which is what
       makes onBehalfOf degrade to the bare action rather than inventing a name. */
    outsourcedTo: await oversightOutsource.activeForAsset(db, asset.id).catch(() => null),
    /* HAS ANYBODY INSIDE THE STUDIO HANDED THIS IN? Read by the reopener actor,
       and the reason it exists:
       
       Mark delivered now lands a freelancer's task in 'delivered' — the terminal
       state — so the reversal has to be able to reach that state or a mistaken
       delivery could never be undone. But the CLIENT route reaches the same
       state, from approved_for_client, after submissions and approvals. Without
       this, a stale assignment row on a task that had gone the whole way through
       review could be used to yank client-delivered work back to Not Assigned.
       
       A SUBMITTED VERSION IS THE DISCRIMINATOR, and it is a fact rather than an
       inference: an outsourced delivery writes no asset_versions row, and the
       studio's own pipeline cannot reach approved_for_client without one. So
       "no versions" means "this got to Delivered by the outsourced route", which
       is exactly the delivery this reversal owns. Counted rather than assumed. */
    submittedVersions: await db.query(
      'SELECT COUNT(*) AS n FROM asset_versions WHERE asset_id = $1', [asset.id]
    ).then(({ rows }) => Number(rows[0].n) || 0).catch(() => 0),
    // The two halves of the Creative Director's gate, from the role's
    // permissions rather than from its tier.
    canReviewCd: canReviewAsCD(req.user),
    canApproveForClient: holds(req.user, 'review.approve_client'),
    // The authority to take the Creative Director out of the loop. Separate
    // from review.tl, which is the standing to act at the TL gate at all — a
    // lead needs both to send work straight to the client.
    canSendToClient: holds(req.user, 'review.tl_send_client'),
    /* Sending APPROVED work back with changes. Its own key beside the one
       above, and paired with isTeamLead by the actor — see tlFeedbackSubmitter
       in src/asset-workflow.js. */
    canSubmitTlFeedback: holds(req.user, 'review.tl_feedback'),
    /* The client's round. Three separate permissions, because they are three
       separate decisions — see the catalogue. Scope still comes from the role,
       the same way canMarkDelivered pairs review.deliver with project reach. */
    canSendForClientFeedback: holds(req.user, 'review.client_send') && await canAccessProject(req.user, asset.project_id),
    canDeliverFromClient: holds(req.user, 'review.client_deliver') && await canAccessProject(req.user, asset.project_id),
    canReturnFromClient: holds(req.user, 'review.client_return') && await canAccessProject(req.user, asset.project_id),
  };
}

// Apply a transition the state machine has approved: move the asset, record the
// event, and hand back the asset as the API describes it everywhere else.
//
// The event row is the point. Status alone cannot answer "who sent this back
// and what did they say", and that is the question the asset detail view exists
// to answer.
// `conn` runs the writes on a caller's open transaction rather than the pool,
// so a transition that fails takes the rest of that transaction down with it.
async function applyTransition(req, res, asset, verdict, { note, versionId, conn, batchId } = {}) {
  const run = conn || db;
  /* IN WHAT CAPACITY, for the transitions where the answer is not obvious.
   *
   * acted_via has been written since Prompt 36 on exactly one path — the
   * game-feedback decision — and left null on every other, including the
   * ordinary review. That was harmless while the only two answers were "the
   * team" and "a Super Admin override", because the history showed neither.
   * It stops being harmless with Acting Team Leads: "approved by Ravi" means
   * something different when Ravi was standing in for the lead that fortnight,
   * and the column is where that is recorded.
   *
   * ASKED ONLY FOR THE GATES IT IS ABOUT. tlGateAuthority answers "what got
   * this person through the FIRST review gate", so asking it of a transition
   * nobody reviews — an assignment, a delivery — would attach an answer to a
   * question that was not put.
   *
   * NEVER FAILS THE MOVE. A label is worth less than the transition it
   * describes, so a failure here leaves the column null and the work
   * proceeds. */
  let actedVia = null;
  if (TL_GATED.has(verdict.action)) {
    actedVia = await tlGateAuthority(req.user, asset).catch(() => null);
  }

  /* THE MOVE ITSELF, in src/asset-transition.js — the status, the session
     close, the asset_events row and the game-bug follow-on. Extracted in
     Prompt 86 so that the freelancer flow could move a status through the SAME
     code rather than hand-rolling a second write beside it. What is left in
     this function is the request-shaped part: the capacity above, the Activity
     Log entry below, the notifications and the reply. */
  await assetTransition.apply(run, {
    asset, verdict, actor: req.user, note, versionId, batchId, actedVia,
  });
  /* The Activity Log's copy of the same transition.
   *
   * Here rather than in each route because every status change in the
   * application goes through this function — that is what makes the log's
   * coverage of the workflow complete rather than a list of the transitions
   * somebody remembered. asset_events is written above and is untouched; it
   * stays the authority for an asset's own history panel.
   *
   * A bulk action calls this once per asset inside one request, and the
   * middleware writes one entry per request, so the transitions are counted
   * and the last one describes the batch. One line saying "delivered 40
   * assets" is what a person reading a timeline wants; forty identical lines
   * is what would bury everything else that happened that day. */
  if (typeof req.activity === 'function') {
    req._assetMoves = (req._assetMoves || 0) + 1;
    const many = req._assetMoves > 1;
    req.activity({
      module: 'assets',
      action: `asset.${verdict.action}`,
      entityType: 'asset',
      entityId: many ? null : asset.id,
      entityLabel: many ? `${req._assetMoves} assets` : `${asset.code || ''} ${asset.name || ''}`.trim(),
      summary: many
        ? `${verdict.action.replace(/_/g, ' ')} — ${req._assetMoves} assets`
        : `${asset.code || 'Asset'}: ${asset.status} → ${verdict.to}`,
      changes: many ? null : { status: { from: asset.status, to: verdict.to } },
    });
  }

  const { rows: updated } = await run.query(`${ASSET_SELECT} WHERE a.id = $1`, [asset.id]);
  const [withDetails] = await attachTasksAndNotes(updated, req.user);
  return withDetails;
}

/* Declared before every '/:id/...' route below, and it has to stay there.
 * Express matches in definition order: '/:id/deliver' matches '/bulk/deliver'
 * perfectly well, with id = "bulk", and answers "Asset not found". Moving this
 * further down the file breaks it in a way that reads as a missing asset
 * rather than as a routing mistake — tests/bulk-deliver.test.js pins it.
 */
/* POST /api/assets/bulk/deliver — mark several assets delivered at once.
 *
 * body: { assetIds: [...], note? }
 *
 * The whole design of this is "do exactly what the single-asset route does, N
 * times, and say what happened to each". Every asset goes through the same
 * three steps that route uses — contextFor, workflow.evaluate('deliver'),
 * applyTransition — so the permission check, the state-machine guard, the
 * status write and the event row are not reimplemented here and cannot drift
 * from the single case. That is also what makes the workflow safe: `deliver` is
 * defined `from: ['approved_for_client']`, so an asset that has not finished
 * review is refused by the same table that refuses it one at a time. There is
 * no way to bulk-deliver past the review process, and none is added here.
 *
 * Each asset succeeds or fails ON ITS OWN. One refusal does not roll back the
 * rest — a producer delivering twenty assets should not lose nineteen good
 * deliveries because the twentieth was still in review — so the reply is a
 * per-asset result rather than a status code, and the caller is told which is
 * which. The batch row records the act itself: who, when, how many asked for
 * and how many landed.
 */
const BULK_DELIVER_MAX = 200;

router.post('/bulk/deliver', async (req, res) => {
  const { assetIds, note } = req.body || {};
  if (!Array.isArray(assetIds) || !assetIds.length) {
    return res.status(400).json({ error: 'Choose at least one asset to deliver.', field: 'assetIds' });
  }
  // De-duplicated, because a list sent twice should deliver once and report once.
  const ids = [...new Set(assetIds.filter((id) => typeof id === 'string' && id))];
  if (ids.length > BULK_DELIVER_MAX) {
    return res.status(400).json({
      error: `That is ${ids.length} assets. ${BULK_DELIVER_MAX} at a time is the most this will do in one go.`,
      field: 'assetIds',
    });
  }

  const { rows: found } = await db.query(`${ASSET_SELECT} WHERE a.id IN ($1)`, [ids]);
  const byId = new Map(found.map((row) => [row.id, row]));

  const batchId = uuid();
  const results = [];
  for (const id of ids) {
    const asset = byId.get(id);
    if (!asset) {
      results.push({ id, ok: false, error: 'That asset no longer exists.' });
      continue;
    }
    const label = { id, code: asset.code, name: asset.name };
    try {
      // A closed project refuses every write, in bulk as singly. Asked through
      // the same lifecycle module rather than by re-reading the rule.
      const { rows: project } = await db.query('SELECT * FROM projects WHERE id = $1', [asset.project_id]);
      const shut = project.length ? lifecycle.projectRefusal(project[0]) : null;
      if (shut) { results.push({ ...label, ok: false, error: shut }); continue; }

      const ctx = await contextFor(req, asset);
      const verdict = workflow.evaluate('deliver', ctx, { note });
      if (!verdict.ok) { results.push({ ...label, ok: false, error: verdict.error }); continue; }

      await applyTransition(req, res, asset, verdict, { note, batchId });
      results.push({ ...label, ok: true, status: verdict.to });
    } catch (err) {
      // One asset failing on something unforeseen must not take the batch with
      // it. Logged in full server-side; the caller is told which one and that
      // it did not land.
      console.error(`[bulk deliver] ${asset.code} failed: ${err.stack || err.message}`);
      results.push({ ...label, ok: false, error: 'Something went wrong delivering this one.' });
    }
  }

  const delivered = results.filter((r) => r.ok).length;
  /* Written after the fact, holding what actually happened rather than what was
     asked for. Swallowed on failure: a batch whose summary row could not be
     written is still a batch that delivered the work, and the per-asset events
     are the record that matters. */
  try {
    await db.query(
      `INSERT INTO asset_event_batches (id, action, actor_id, actor_email, requested, succeeded)
       VALUES ($1,'deliver',$2,$3,$4,$5)`,
      [batchId, req.user.id, req.user.email, ids.length, delivered]
    );
  } catch (err) {
    console.warn(`[bulk deliver] could not record the batch ${batchId}: ${err.message}`);
  }

  console.log(
    `${req.user.email} delivered ${delivered} of ${ids.length} asset(s) in one action `
    + `(batch ${batchId}${delivered < ids.length ? `; refused: ${results.filter((r) => !r.ok).map((r) => r.code || r.id).join(', ')}` : ''}).`
  );

  res.json({ batchId, requested: ids.length, delivered, failed: ids.length - delivered, results });
});

/* POST /api/assets/bulk/outsource-deliver — a freelancer has handed work back.
 *
 * body: { assignmentIds: [...], note? }
 *
 * HERE, BESIDE THE OTHER TWO BULK ROUTES, and above every '/:id/...' route, for
 * the reason the note on bulk/deliver gives: Express matches in definition
 * order, so a '/bulk/...' path below them answers "Asset not found" with
 * id = "bulk". It is also where contextFor, workflow.evaluate and
 * applyTransition live, and reimplementing those in the outsource route to keep
 * the file tidy is exactly how a second definition of "move an asset" would get
 * written — the thing this codebase keeps paying for.
 *
 * IT TAKES ASSIGNMENT IDS, not asset ids, because the Outsource tab's rows are
 * assignments and some of them have no asset at all. The asset link is optional
 * by design — "outsourced work is sometimes a tracked asset and sometimes a job
 * that never enters the pipeline" — so an ad hoc assignment delivers its own
 * status and moves no task, and says so with movedAsset: false rather than
 * implying a transition that did not happen.
 *
 * SHAPED LIKE bulk/deliver DELIBERATELY: one request, one result per row,
 * successes kept when a sibling is refused, and a batch row recording who, when,
 * how many were asked for and how many landed. A producer handing back twenty
 * assignments should not lose nineteen because the twentieth was already
 * delivered.
 *
 * TWO GATES, AND BOTH EARN THEIR PLACE. requirePermission('outsource.deliver')
 * on the route answers 403 once for somebody who does not hold the key at all,
 * rather than 200 with every row refused for the same reason — and it is the
 * gate the page mirrors with can(). The per-row check below it is the REACH:
 * projectScope is per project and a middleware cannot ask it, so
 * canDeliverOutsourced is asked again for each assignment's own project.
 *
 * THE ORDER OF THE TWO WRITES IS LOAD-BEARING. Everything that can REFUSE —
 * reach, the assignment's own state, the project's, and the state machine — is
 * asked before anything is written, so a refusal leaves both halves untouched.
 * The asset moves first and the assignment second; a process that died between
 * them would leave a task in TL Review whose assignment still reads In
 * Progress, which is visible on both screens and recoverable by pressing the
 * button again, rather than the reverse (an assignment that claims delivery of
 * work nobody can find).
 */
const BULK_OUTSOURCE_DELIVER_MAX = 200;

/* THE THREE STAGES, THROUGH ONE ROUTE. 'completed' | 'delivered' | 'reopened'.
 *
 * ONE PATH, because per-row and in-bulk are the same act on a different number
 * of rows — the page's per-row buttons send one id and the bulk bar sends
 * twenty, and a separate single-row endpoint would be a second place for the
 * permission, the reach check, the state machine and the audit row to drift.
 *
 * THE PERMISSION IS PER STAGE, which is why there is no route-level
 * requirePermission here and the check is the first thing inside: reopening takes
 * outsource.reopen and the other two take outsource.deliver. One middleware could
 * only have asked for one of them, and asking for the wider one would have let
 * anybody who can record a stage undo a delivery.
 */
const STAGE_PERMISSION = {
  completed: 'outsource.deliver', delivered: 'outsource.deliver', reopened: 'outsource.reopen',
};
const STAGE_ACTION = {
  completed: 'outsource_completed', delivered: 'outsource_delivered', reopened: 'outsource_reopen',
};

router.post('/bulk/outsource-stage', async (req, res) => {
  const { assignmentIds, note } = req.body || {};
  const stage = String((req.body || {}).stage || '');
  if (!STAGE_PERMISSION[stage]) {
    return res.status(400).json({
      error: 'That is not a stage. Choose completed, delivered or reopened.',
      field: 'stage', allowed: Object.keys(STAGE_PERMISSION),
    });
  }
  /* 403 ONCE for somebody who does not hold the key at all, rather than 200 with
     every row refused for the same reason — and it is the gate the page mirrors
     with can(). The per-row check below it is the REACH, which middleware cannot
     ask because projectScope is per project. */
  if (!can(req, STAGE_PERMISSION[stage])) {
    return res.status(403).json({ error: 'You do not have permission to do that' });
  }
  if (!Array.isArray(assignmentIds) || !assignmentIds.length) {
    return res.status(400).json({
      error: `Choose at least one assignment to mark ${stage === 'reopened' ? 'reopened' : stage}.`,
      field: 'assignmentIds' });
  }
  // De-duplicated: a list sent twice delivers once and reports once.
  const ids = [...new Set(assignmentIds.filter((id) => typeof id === 'string' && id))];
  if (ids.length > BULK_OUTSOURCE_DELIVER_MAX) {
    return res.status(400).json({
      error: `That is ${ids.length} assignments. ${BULK_OUTSOURCE_DELIVER_MAX} at a time is the most `
        + 'this will do in one go.',
      field: 'assignmentIds',
    });
  }

  const batchId = uuid();
  const results = [];
  for (const id of ids) {
    const assignment = await oversightOutsource.getAssignment(db, id);
    if (!assignment) {
      results.push({ id, ok: false, error: 'That assignment no longer exists.' });
      continue;
    }
    const label = {
      id,
      code: assignment.assetCode || null,
      name: assignment.assetName || assignment.description || null,
      freelancerName: assignment.freelancerName,
    };
    try {
      /* THE REACH, per row. The key opened the action at the top; projectScope
         decides the range — so a lead reaches the outsourced work on their own
         projects and no further. Asked with the assignment's project because an
         ad hoc row has no asset to read one from, and asked with the key that
         matches the STAGE, because reopening is a different permission. */
      const reaches = stage === 'reopened'
        ? await canReopenOutsourced(req.user, { project_id: assignment.projectId })
        : await canDeliverOutsourced(req.user, { project_id: assignment.projectId });
      if (!reaches) {
        results.push({ ...label, ok: false,
          error: `You do not have permission to ${stage === 'reopened' ? 'reopen' : 'record a stage on'}`
            + ' outsourced work on that project.' });
        continue;
      }
      /* Already in that stage, cancelled, or nothing to undo. Refused BY NAME
         rather than skipped, and the sentence comes from the same place a
         single-row refusal comes from — recordStage() would say the same thing,
         and asking it here is how the two cannot word it differently. It refuses
         before it writes anything, which is what makes calling it safe. */
      const reachable = stage === 'completed' ? oversightOutsource.isCompletable(assignment)
        : stage === 'delivered' ? oversightOutsource.isDeliverable(assignment)
          : oversightOutsource.isReopenable(assignment);
      if (!reachable) {
        const refused = await oversightOutsource.recordStage(db, id, stage, req.user.id);
        results.push({ ...label, ok: false,
          error: refused.error || 'That stage cannot be recorded on this assignment.' });
        continue;
      }
      // A closed project refuses every write, in bulk as singly.
      const { rows: project } = await db.query('SELECT * FROM projects WHERE id = $1', [assignment.projectId]);
      const shut = project.length ? lifecycle.projectRefusal(project[0]) : null;
      if (shut) { results.push({ ...label, ok: false, error: shut }); continue; }

      /* THE TASK'S HALF, through the table rather than by writing a status.
         Evaluated before either write, so a refusal — a task somebody in the
         studio has taken on since, or one already in review — leaves the
         assignment alone too. */
      let verdict = null;
      let asset = null;
      if (assignment.assetId) {
        const { rows: found } = await db.query(`${ASSET_SELECT} WHERE a.id = $1`, [assignment.assetId]);
        asset = found[0] || null;
        if (!asset) {
          results.push({ ...label, ok: false, error: 'The task this assignment names no longer exists.' });
          continue;
        }
        const ctx = await contextFor(req, asset);
        verdict = workflow.evaluate(STAGE_ACTION[stage], ctx, { note });
        if (!verdict.ok) { results.push({ ...label, ok: false, error: verdict.error }); continue; }
      }

      /* THE HISTORY SENTENCE, written as the event's note.
       *
       * verdict.describe is what names both people — "Marked delivered by Priya
       * on behalf of Ravi K." — and it has to be passed, because applyTransition
       * writes whatever `note` it is handed and nothing else. Leaving it out is
       * how this shipped with three transitions and an empty history panel: the
       * status moved, the Activity Log had a line, and the one record that said
       * WHO acted for WHOM was never written. A note typed by the person wins
       * and the sentence follows it, so neither is lost. */
      const trail = [verdict && verdict.describe, String(note || '').trim()]
        .filter(Boolean).join(' — ');
      if (verdict) await applyTransition(req, res, asset, verdict, { note: trail, batchId });
      const done = await oversightOutsource.recordStage(db, id, stage, req.user.id);
      if (!done.ok) { results.push({ ...label, ok: false, error: done.error }); continue; }

      results.push({
        ...label, ok: true,
        stage: done.assignment.stage,
        stageLabel: done.assignment.stageLabel,
        /* Whether the TASK moved, not whether anything happened. Completed moves
           no asset status — its transition's `to` is its own `from` — and ad hoc
           work has no asset at all, so this is false for two different and
           equally legitimate reasons, and the caller is told rather than left to
           infer a transition from a success. */
        movedAsset: Boolean(verdict) && verdict.to !== asset.status,
        status: verdict ? verdict.to : null,
        completedAt: done.assignment.completedAt,
        deliveredAt: done.assignment.deliveredAt,
      });
    } catch (err) {
      // One row failing on something unforeseen must not take the batch with it.
      console.error(`[outsource ${stage}] ${id} failed: ${err.stack || err.message}`);
      results.push({ ...label, ok: false,
        error: `Something went wrong recording ${stage === 'reopened' ? 'the reopening of' : stage + ' on'} this one.` });
    }
  }

  const delivered = results.filter((r) => r.ok).length;
  /* The batch row, written after the fact and holding what actually happened.
     'outsource_deliver' rather than 'deliver': the two are different acts and a
     log that called them the same thing could not answer either question. */
  try {
    await db.query(
      `INSERT INTO asset_event_batches (id, action, actor_id, actor_email, requested, succeeded)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      /* The batch's own action id, PER STAGE rather than one word for all three:
         "how often is a delivery reopened" is a question the log can only answer
         if a reversal is not recorded as a delivery. */
      [batchId, STAGE_ACTION[stage], req.user.id, req.user.email, ids.length, delivered]
    );
  } catch (err) {
    console.warn(`[outsource ${stage}] could not record the batch ${batchId}: ${err.message}`);
  }

  console.log(
    `${req.user.email} recorded ${stage} on ${delivered} of ${ids.length} outsourced assignment(s) `
    + `(batch ${batchId}${delivered < ids.length
      ? `; refused: ${results.filter((r) => !r.ok).map((r) => r.code || r.id).join(', ')}` : ''}).`
  );

  /* `succeeded` and `delivered` carry the same number. `delivered` is kept
     because the older /bulk/outsource-deliver reply named it that and the page
     read it; `succeeded` is what a caller recording Completed or a reversal
     should read, since calling a reopened row "delivered" is the sort of wording
     that ends up in a toast in front of somebody. */
  res.json({ batchId, stage, requested: ids.length, delivered, succeeded: delivered,
    failed: ids.length - delivered, results });
});

/* The earlier name for the same act, kept because it is two weeks old and may
   already be bookmarked or scripted against. It forces the one stage it ever
   recorded and hands straight over, so there is no second implementation and no
   second place for any of the checks above to live. */
router.post('/bulk/outsource-deliver', (req, res, next) => {
  req.body = { ...(req.body || {}), stage: 'delivered' };
  req.url = '/bulk/outsource-stage';
  return router.handle(req, res, next);
});

/* POST /api/assets/bulk/assign — give several assets one assignee and/or one
 * pair of dates in a single action.
 *
 * body: { assetIds: [...], assigneeId?, startDate?, due? }
 *
 * Declared up here with bulk/deliver, and for the same reason: Express matches
 * in definition order, so a '/bulk/...' path below the '/:id/...' routes is
 * swallowed by them and answers "Asset not found". One place for both keeps
 * that hazard in one place.
 *
 * ONE VALUE, APPLIED TO ALL OF THEM. Not a per-asset mapping. Every field is
 * optional and only the ones sent are written, so this is equally a way to set
 * dates on a batch without touching who holds it, or to hand a batch to
 * somebody without inventing a schedule for it.
 *
 * NOT ASSIGNED ONLY, and this is the restriction worth explaining because it
 * is not the one it looks like. It is NOT that assigning an active asset in
 * bulk would bypass the handover record — it would not: PATCH /assets/:id and
 * the Hand over button are already one operation, and this route calls the same
 * primitives in the same order. It is that a handover is a decision about a
 * person's half-finished work: it ends their round, starts somebody else's, and
 * resets the Time Spent they can see. Doing that to forty assets from a tick
 * list, in one click, is a different act from doing it once with a name in
 * front of you. So initial assignment is offered in bulk and handover is not.
 *
 * Relaxing it later is one list: BULK_ASSIGNABLE below. Everything else here —
 * the per-row authorisation, the episode, the event, the notification — already
 * handles any status, because it is the same code the single route uses.
 *
 * Each asset succeeds or fails ON ITS OWN, as in bulk/deliver: a coordinator
 * scheduling thirty assets should not lose twenty-nine because the thirtieth
 * was picked up a minute ago.
 */
const BULK_ASSIGN_MAX = 200;

/* The statuses this action will touch. One asset, one stage: work nobody has
   accepted yet. Mirrored in public/index.html as bulkAssignable(); the two are
   a line each and the server is the one that decides. */
const BULK_ASSIGNABLE = ['not_started'];

router.post('/bulk/assign', requirePermission('asset.bulk_assign'), async (req, res) => {
  const { assetIds, startDate, due } = req.body || {};
  /* '' from a blank <select> option means nobody, exactly as it does on PATCH,
     and is normalised here for the same reason: so that one value stands for
     "unassigned" everywhere below. Without it '' fell through to the existence
     check and was refused as "that person is not in this studio", which is a
     confusing thing to be told about a blank. */
  const assigneeId = (req.body && req.body.assigneeId) === '' ? null : (req.body || {}).assigneeId;
  if (!Array.isArray(assetIds) || !assetIds.length) {
    return res.status(400).json({ error: 'Choose at least one asset first.', field: 'assetIds' });
  }
  const ids = [...new Set(assetIds.filter((id) => typeof id === 'string' && id))];
  if (ids.length > BULK_ASSIGN_MAX) {
    return res.status(400).json({
      error: `That is ${ids.length} assets. ${BULK_ASSIGN_MAX} at a time is the most this will do in one go.`,
      field: 'assetIds',
    });
  }

  /* Which of the three fields this request is actually about.
   *
   * `undefined` means "leave it alone" and null means "clear it", which is the
   * same convention PATCH uses — so sending assigneeId: null through here
   * unassigns, exactly as it does one at a time. */
  const setsAssignee = assigneeId !== undefined;
  const setsStart = startDate !== undefined;
  const setsDue = due !== undefined;
  if (!setsAssignee && !setsStart && !setsDue) {
    return res.status(400).json({ error: 'Fill in at least one of assignee, start date or end date.' });
  }

  /* --- everything that is wrong with the REQUEST, before touching any asset --
   *
   * A bad date or a person who does not exist is wrong for all of them at once,
   * so it is refused as a request rather than reported forty times in a results
   * list. Only per-ASSET facts — its stage, whether it is yours — belong in the
   * per-row results below. */
  const wantedStart = setsStart && startDate !== null ? assetSchedule.asISODate(startDate) : null;
  const wantedDue = setsDue && due !== null ? assetSchedule.asISODate(due) : null;
  if (setsStart && startDate !== null && !wantedStart) {
    return res.status(400).json({ error: 'That start date is not a date.', field: 'startDate' });
  }
  if (setsDue && due !== null && !wantedDue) {
    return res.status(400).json({ error: 'That end date is not a date.', field: 'due' });
  }
  /* Only when BOTH are being set in this request. Checking a new start against
     a deadline already on the asset would be a different rule — a per-asset one
     — and it would refuse rows for a value the person cannot see in front of
     them. The single-asset form does not check that either. */
  if (wantedStart && wantedDue && wantedStart > wantedDue) {
    return res.status(400).json({
      error: `The start date (${wantedStart}) is after the end date (${wantedDue}). Work cannot be due before it begins.`,
      field: 'startDate',
    });
  }

  /* A real person. The single-asset route trusts its dropdown for this; a batch
   * is worth asking properly, because one stale id here is wrong on every asset
   * in the list rather than on one.
   *
   * Existence is the whole check, and deliberately so. There is no active/
   * inactive flag on people in this application — an account either exists or
   * has been deleted — so there is no dormant state to screen out. Nor is
   * membership of the asset's project required: that restriction was removed
   * from handover on purpose, so that work can be given to somebody brought in
   * from another team, and reinstating it here would make the bulk route
   * stricter than the single one for no reason anybody asked for. */
  if (setsAssignee && assigneeId !== null) {
    const { rows: people } = await db.query(
      'SELECT id, `name`, `role` FROM users WHERE id = $1', [assigneeId]
    );
    if (!people.length) {
      return res.status(400).json({ error: 'That person is not in this studio.', field: 'assigneeId' });
    }
    /* And that their designation is one that is assigned work — the same
       question the single route and the reassign route both ask, and for the
       same reason: the dropdown never offers a designation that is not, so a
       request naming one did not come from the form. A request-level refusal
       rather than a per-row one, because it is wrong for every asset in the
       list at once. */
    const recipientDef = roleDef(people[0].role);
    if (!recipientDef || !recipientDef.assignable) {
      return res.status(400).json({
        error: `${people[0].name} holds a designation that is not assigned work.`,
        field: 'assigneeId',
      });
    }
  }

  const { rows: found } = await db.query(`${ASSET_SELECT} WHERE a.id IN ($1)`, [ids]);
  const byId = new Map(found.map((row) => [row.id, row]));

  const batchId = uuid();
  const results = [];
  for (const id of ids) {
    const asset = byId.get(id);
    if (!asset) {
      results.push({ id, ok: false, error: 'That asset no longer exists.' });
      continue;
    }
    const label = { id, code: asset.code, name: asset.name };
    try {
      const { rows: project } = await db.query('SELECT * FROM projects WHERE id = $1', [asset.project_id]);
      const shut = project.length ? lifecycle.projectRefusal(project[0]) : null;
      if (shut) { results.push({ ...label, ok: false, error: shut }); continue; }

      /* The scope rule, reported rather than hidden. Somebody who ticked a
         mixed list gets told which ones were left alone and why, instead of
         finding out by noticing the board did not change. */
      /* THE FREELANCER QUESTION FIRST, BEFORE THE STATUS ONE. Since Prompt 86
         Part A outsourced work sits in Assigned, which is not bulk-assignable —
         so the generic "Already Assigned" answered first and told somebody to
         hand it over one asset at a time, which is advice they cannot take: the
         task is not in the studio to hand over. Asked here, the refusal names
         the freelancer and says how to get the task back, wherever it sits. */
      if (setsAssignee && assigneeId) {
        const blocked = await oversightOutsource.internalAssignBlocked(db, asset.id);
        if (blocked) { results.push({ ...label, ok: false, error: blocked }); continue; }
      }

      if (!BULK_ASSIGNABLE.includes(asset.status)) {
        results.push({
          ...label,
          ok: false,
          skipped: true,
          error: `Already ${workflow.label(asset.status)}. Work that is under way is handed over one asset at a time, `
            + 'so the round and the time spent on it are not lost.',
        });
        continue;
      }

      /* The same two questions the single-asset route asks, asked per asset.
         This permission opens the bulk action; it does not widen whose assets
         anybody may touch. */
      if (setsAssignee && !(await mayAssign(req.user, asset))) {
        results.push({ ...label, ok: false, error: 'You cannot assign this asset.' });
        continue;
      }
      /* Per asset, because a bulk run over twenty tasks may contain one that is
         out with a freelancer — and that one is refused by name while the other
         nineteen go through, which is what this route's per-row results are
         for. Assigning in bulk must not be the way round the rule. */
      if ((setsStart || setsDue) && !(await canEditAsset(req.user, asset))) {
        results.push({ ...label, ok: false, error: 'You cannot edit this asset.' });
        continue;
      }

      const changed = await applyBulkAssign(req, res, asset, {
        setsAssignee, assigneeId: setsAssignee ? (assigneeId || null) : undefined,
        setsStart, startDate: wantedStart, setsDue, due: wantedDue, batchId,
      });
      results.push({
        ...label, ok: true, status: changed.status,
        assigneeName: changed.assignee_name || null,
        startDate: assetSchedule.asISODate(changed.start_date),
        dueDate: assetSchedule.asISODate(changed.due_date),
      });
    } catch (err) {
      console.error(`[bulk assign] ${asset.code} failed: ${err.stack || err.message}`);
      results.push({ ...label, ok: false, error: 'Something went wrong updating this one.' });
    }
  }

  const applied = results.filter((r) => r.ok).length;
  try {
    await db.query(
      `INSERT INTO asset_event_batches (id, action, actor_id, actor_email, requested, succeeded)
       VALUES ($1,'assign_schedule',$2,$3,$4,$5)`,
      [batchId, req.user.id, req.user.email, ids.length, applied]
    );
  } catch (err) {
    console.warn(`[bulk assign] could not record the batch ${batchId}: ${err.message}`);
  }

  console.log(
    `${req.user.email} updated ${applied} of ${ids.length} asset(s) in one action `
    + `(batch ${batchId}${applied < ids.length ? `; left alone: ${results.filter((r) => !r.ok).map((r) => r.code || r.id).join(', ')}` : ''}).`
  );

  res.json({ batchId, requested: ids.length, applied, failed: ids.length - applied, results });
});

/* One asset's share of the batch, in one transaction.
 *
 * Deliberately the same primitives in the same order as PATCH /assets/:id, and
 * deliberately NOT a refactor of that route into a shared function — it carries
 * cases this one cannot reach (handing on work in a review queue, forcing a
 * stage) and rewriting it to serve both would put every one of those at risk
 * for a feature that never uses them. What keeps the two honest instead is
 * tests/bulk-assign.test.js, which asserts a bulk assignment leaves the same
 * episode, the same event and the same notification as a single one.
 *
 * The order matters and is the order PATCH uses:
 *   the row first, so the transition below reads the values it is about;
 *   then the work session, closed if one was somehow open;
 *   then the episode, which is also what notifies the incoming person;
 *   then the transition, which writes the status and the history row.
 */
async function applyBulkAssign(req, res, asset, opts) {
  const conn = await db.connect();
  try {
    await conn.query('BEGIN');

    const fields = [];
    const values = [];
    let i = 1;
    if (opts.setsAssignee) { fields.push(`assignee_id = $${i++}`); values.push(opts.assigneeId); }
    if (opts.setsStart) { fields.push(`start_date = $${i++}`); values.push(opts.startDate); }
    if (opts.setsDue) { fields.push(`due_date = $${i++}`); values.push(opts.due); }
    values.push(asset.id);
    await conn.query(`UPDATE assets SET ${fields.join(', ')} WHERE id = $${i}`, values);

    const assigneeChanged = opts.setsAssignee && opts.assigneeId !== asset.assignee_id;
    if (assigneeChanged) {
      /* Nothing is open on a Not Assigned asset, so this is a no-op today. It
         is here because it is part of what assigning means, and because the day
         BULK_ASSIGNABLE grows a status where work can be open, leaving it out
         would strand a session on somebody who no longer holds the asset. */
      await workLog.close(conn, asset.id, opts.assigneeId ? 'reassigned' : 'unassigned');
      await assignments.open(conn, {
        assetId: asset.id, userId: opts.assigneeId || null,
        assignedById: req.user.id, status: asset.status,
      });
    }

    /* Not Assigned to Assigned, through the state machine rather than by
       writing the status. A bulk action that set the column directly would be
       the one place in this app where a stage moved without the workflow's
       consent — and it is the same 'assign' transition the panel dropdown runs,
       so the history row is the one a single assignment leaves. */
    if (assigneeChanged && opts.assigneeId) {
      const { rows: fresh } = await conn.query('SELECT * FROM assets WHERE id = $1', [asset.id]);
      const ctx = await contextFor(req, fresh[0]);
      const verdict = workflow.evaluate('assign', ctx);
      if (verdict.ok) {
        await applyTransition(req, res, fresh[0], verdict, {
          note: verdict.describe, conn, batchId: opts.batchId,
        });
      } else {
        /* The row is already written, so a refused transition would leave an
           asset assigned to somebody and still reading Not Assigned. Never
           silently: this is the shape of a bug that took three passes to find
           on the single-asset route. */
        console.error(
          `Asset ${asset.code} was bulk-assigned but the assign transition was refused: `
          + `${verdict.error} (actor ${req.user.email}, role ${req.user.role}). `
          + 'The asset is assigned and still reads Not Assigned.'
        );
      }
    }

    await conn.query('COMMIT');
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }

  const { rows: updated } = await db.query(`${ASSET_SELECT} WHERE a.id = $1`, [asset.id]);
  return updated[0];
}

// POST /api/assets/:id/submit — the assignee sends work for review.
// body: { link (required), description (optional) }; a file may still be
// attached alongside, for studios that were uploading them.
//
// UNCHANGED BY THE OFFICE FILE SERVER, deliberately. This is the flow every
// artist in the studio uses today: paste a link, submit. The Server tab's
// upload is an ADDITION above it, switched off by default and, when on, only
// filling in the same link field — see src/routes/server.js. Nothing about
// this endpoint, its validation, or the optional file alongside it moved.
router.post('/:id/submit', upload.single('file'), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (await projectClosedResponse(res, asset.project_id)) return undefined;
  const ctx = await contextFor(req, asset);
  const verdict = workflow.evaluate('submit', ctx);
  if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.error });

  const link = submissionLink.validate(req.body ? req.body.link : '');
  if (!link.ok) return res.status(400).json({ error: link.error, field: 'link' });
  const description = String((req.body && req.body.description) || '').trim() || null;

  // Which gate this submission is aimed at, so the reviewer sees the round that
  // was meant for them.
  const stage = verdict.to === 'pending_cd_review' ? 'cd' : 'tl';

  // Submitting stamps the end. Before the version row is written, so the round
  // is closed against the round number it belongs to rather than the next one.
  await workLog.close(db, req.params.id, 'submitted');

  const { rows: vCount } = await db.query('SELECT COUNT(*) AS n FROM asset_versions WHERE asset_id = $1', [req.params.id]);
  const versionNumber = Number(vCount[0].n) + 1;
  const versionId = uuid();
  await db.query(
    `INSERT INTO asset_versions (id, asset_id, version_number, stage, link, description, file_name, file_path, file_size, uploaded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [versionId, req.params.id, versionNumber, stage, link.link, description,
     req.file ? req.file.originalname : null, req.file ? req.file.filename : null,
     req.file ? req.file.size : null, req.user.id]
  );

  /* THE ONE LINE THIS FEATURE ADDS TO THIS ROUTE, and it does nothing while the
     feature is off: it attaches any references left by an upload from the
     Submit Work form to the round just created. With the switches off no such
     row can exist, so this is a no-op — a test asserts the whole endpoint
     behaves exactly as it did before in that state. */
  if (serverSettings.submitUploadEnabled()) {
    await serverSubmissions.claim(db, { assetId: req.params.id, userId: req.user.id, versionId });
  }

  // Every round is kept: the submission table is append-only, so a re-submission
  // after changes adds a version rather than replacing the one that was rejected.
  const withDetails = await applyTransition(req, res, asset, verdict, { note: description, versionId });

  /* Tell whoever is now waiting on it. Two channels, one audience.
   *
   * WHO. assignments.submissionAudience() answers it once for both: whoever
   * assigned the work, and the submitter's team lead — the reviewer of the
   * round that has just landed. Asked here, and handed to both, so the bell
   * and the mail cannot disagree about who was told.
   *
   * THE BELL WAS ONCE DELIBERATELY LEFT OUT of this. That was right for the
   * brief it was written under — "an additive email channel, and the screens
   * are not to change" — and the comment that used to sit here said so. The
   * studio has since asked for the desktop notification as well, because an
   * email nobody has open is not how somebody learns there is work waiting for
   * them in the next ten minutes. So it is raised now, in the same shape as
   * every other notification: a row, which the bell reads, which the poll
   * turns into a desktop pop-up, and which push sends to a phone.
   *
   * ONLY HERE. This is the only place the 'submit' transition is evaluated, so
   * this is the only place the event exists. Accepting and starting a task
   * raises nothing — it is the same person picking up work they already had.
   *
   * AWAITED, unlike the email, and the difference is the failure each can
   * have. The notification is one local INSERT, and awaiting it is what makes
   * it there when the artist's screen — or the reviewer's, one poll later —
   * asks. The email is a conversation with somebody else's mail server and
   * must not be on this request's critical path. Neither can fail the
   * submission: the transition is already written and committed above, so both
   * are wrapped, and the worst either can do is go unsent. */
  const audience = await assignments.submissionAudience(db, {
    assetId: req.params.id, actorId: req.user.id,
  }).catch(() => []);

  try {
    await notifications.taskSubmitted(db, {
      assetId: req.params.id, actorId: req.user.id, recipientIds: audience,
    });
  } catch (err) {
    console.warn(`[notifications] could not tell anybody about the submission on ${asset.code}: ${err.message}`);
  }

  emailNotifications.taskSubmitted(db, {
    assetId: req.params.id, actorId: req.user.id, at: new Date(), recipientIds: audience,
  }).catch(() => {});

  res.status(201).json({ asset: withDetails });
});

// --- the work log -------------------------------------------------------------
//
// Who may stamp the start on an asset: the person it is assigned to, or a
// full-access role for oversight. Not the creator — the log records the
// assignee's own stretch of work, and nobody else should be able to open one
// under their name.
function mayStartWork(req, asset) {
  if (hasFullAccess(req.user)) return true;
  return Boolean(asset.assignee_id) && asset.assignee_id === req.user.id;
}

// The statuses in which starting work makes sense. The two changes-requested
// states are here because a rework round is the same cycle again — accept the
// rework, submit — with the next round number, exactly as the first round was.
/* The one task this person has under way, in the shape the page reads.
 *
 * null when they are free. Used by the board, by a single asset's drawer and by
 * the refusal in /start, so "what is holding me up" has one answer everywhere
 * rather than three that can drift. */
async function activeWorkFor(user) {
  const open = await workLog.openForUser(db, user.id).catch(() => null);
  if (!open) return null;
  return {
    assetId: open.assetId,
    code: open.code,
    name: open.name,
    status: open.status,
    since: open.since,
  };
}

/* Setting and removing the preview image.
 *
 * In memory rather than on disk: one small image on its way into a row, so a
 * temp file would only be something to clean up. The cap is set here so multer
 * refuses an oversized upload before it is all read, and again inside
 * src/asset-thumbnail.js for a request that arrives another way.
 */
const uploadThumbnail = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: assetThumbnail.MAX_THUMBNAIL_BYTES, files: 1 },
});

/* multer aborts an oversized upload before the handler runs, and its own error
   is a 500 with a code nobody can act on. Turned into the same sentence the
   module would have given, with the limit in it. */
const acceptThumbnail = (req, res, next) => uploadThumbnail.single('image')(req, res, (err) => {
  if (!err) return next();
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({
      error: `That image is larger than the ${Math.round(assetThumbnail.MAX_THUMBNAIL_BYTES / (1024 * 1024))}MB limit.`,
      field: 'image',
    });
  }
  return res.status(400).json({ error: 'That upload could not be read.', field: 'image' });
});

// One answer to "may this person change this asset's preview", used by both
// routes below so they cannot come to different conclusions.
async function thumbnailGuard(req, res) {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) { res.status(404).json({ error: 'Asset not found' }); return null; }
  if (await projectClosedResponse(res, asset.project_id)) return null;
  if (!(await assetThumbnail.mayChange(permissions, req.user, asset))) {
    res.status(403).json({
      error: 'Only the person this asset is assigned to, or somebody who can edit it, '
        + 'can change its preview image.',
    });
    return null;
  }
  return asset;
}

/* One endpoint for both ways of setting a preview, because they set the same
   thing. A multipart request carries a file; a JSON one carries a link. Which
   arrived decides which branch runs, and either writes the one row — so
   providing one replaces the other with nothing left to remember. */
/* POST /api/assets/:id/freelancer-stage — moving a freelancer's asset for them.
 *
 * ONE ROUTE FOR THE WHOLE OF PART B, because the moves differ only in which
 * row of src/freelancer-stage.js they are. A route per move would be five
 * copies of the same five checks.
 *
 * THE FIVE CHECKS, in the order a refusal is cheapest:
 *
 *   1  the switch        404, so a page left open cannot act through it
 *   2  the permission    freelancers.move_stage
 *   3  the asset         it must actually be with a freelancer
 *   4  scope             a project the actor can see (Prompt 72)
 *   5  the table         the move must be one freelancer-stage knows, FROM the
 *                        status the asset is in RIGHT NOW — 409 with that
 *                        status when it is not, so a stale page says why
 *
 * AND THEN THE SAME TRANSITION EVERYTHING ELSE USES. The freelancer's work is
 * not a second pipeline: a proxy submit writes the same asset_versions row and
 * the same round the artist's own submit writes, validated by the same
 * submissionLink rule, so the review queue cannot tell them apart and does not
 * need to.
 *
 * NO TIMER, EVER. A freelancer is not a Forge user and has no work session —
 * accept() normally opens one and this deliberately does not call it. The
 * asset's Time Spent is nothing and the Efficiency report already excludes it
 * as "outsourced — no tracked time", which is the honest answer rather than an
 * invented figure.
 */
router.post('/:id/freelancer-stage', async (req, res) => {
  if (!freelancerSettings.stageMoves()) {
    return res.status(404).json({ error: 'Not found' });
  }
  if (!can(req, 'freelancers.move_stage')) {
    return res.status(403).json({
      error: 'Moving a freelancer\'s asset needs the "Move Stages Of Freelancer Assets" permission.',
    });
  }

  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });

  /* IS IT ACTUALLY A FREELANCER'S? Asked of the assignment table, which is the
     only place the link lives — there is no column on assets. A non-cancelled
     row is the test, because a job can be in progress, delivered or completed
     and still be the job this asset went out for. */
  const { rows: job } = await db.query(
    `SELECT f.\`name\` AS freelancerName
       FROM outsource_assignments oa
       JOIN freelancers f ON f.id = oa.freelancer_id
      WHERE oa.asset_id = $1 AND oa.status <> 'cancelled'
      ORDER BY oa.assigned_at DESC LIMIT 1`,
    [req.params.id]
  ).catch(() => ({ rows: [] }));
  if (!job.length) {
    return res.status(409).json({
      error: 'That asset is not with a freelancer. Use the normal stage actions.',
      code: 'NOT_OUTSOURCED',
    });
  }
  const freelancerName = job[0].freelancerName;

  if (!await canViewAsset(req.user, asset)) {
    return res.status(403).json({ error: 'No access to that asset.' });
  }

  const body = req.body || {};
  const to = String(body.to || '');
  const note = String(body.note || '').trim();
  const back = Boolean(body.back);

  if (back) {
    /* MOVING BACK, which is the widening this key carries — see the catalogue
       entry. Only along this table's own edges, only one step, and the reason
       is required rather than optional: an asset that went backwards without
       one is a mystery three weeks later, which is the same argument the
       forced-status edit makes for recording an override event. */
    if (!note) {
      return res.status(422).json({
        error: 'Say why you are moving it back. A stage move against the flow needs a reason.',
        field: 'note',
        code: 'REASON_REQUIRED',
      });
    }
    const targets = freelancerStage.backFrom(asset.status);
    if (!targets.includes(to)) {
      return res.status(409).json({
        error: targets.length
          ? `From ${workflow.label(asset.status)} you can only move back to `
            + `${targets.map((t) => workflow.label(t)).join(' or ')}.`
          : `There is nothing to move back to from ${workflow.label(asset.status)}.`,
        code: 'NOT_IN_TABLE',
        status: asset.status,
        options: targets,
      });
    }
    /* A BACKWARD MOVE IS NOT A GRAPH TRANSITION, so it is recorded as the
       override it is — the same action name the forced-status edit uses, so
       the history reads consistently however an asset got moved against the
       flow. */
    await assetTransition.apply(db, {
      asset,
      verdict: { action: 'override', to, routedTo: null },
      actor: req.user,
      note: `Moved back to ${workflow.label(to)} on behalf of freelancer `
        + `${freelancerName}: ${note}`,
    });
    req.activity({
      module: 'assets', action: 'freelancer.move_back', entityType: 'asset',
      entityId: asset.id, entityLabel: `${asset.code || ''} ${asset.name || ''}`.trim(),
      summary: `Moved ${asset.code} back from ${workflow.label(asset.status)} to `
        + `${workflow.label(to)} on behalf of freelancer ${freelancerName}: ${note}`,
      changes: { status: { from: asset.status, to } },
    });
    const [shaped] = await attachTasksAndNotes(
      (await db.query('SELECT * FROM assets WHERE id = $1', [asset.id])).rows, req.user
    );
    return res.json({ asset: shaped, movedBack: true });
  }

  /* FORWARD. The table decides, from the status the asset is in right now. */
  const move = freelancerStage.findMove(asset.status, to)
    || freelancerStage.forwardFrom(asset.status).find((m) => typeof m.to !== 'string');
  if (!move) {
    const options = freelancerStage.forwardFrom(asset.status);
    return res.status(409).json({
      /* THE CURRENT STATUS IS IN THE BODY, which is what makes a stale page
         recoverable: somebody opened the panel when it said Assigned and
         pressed Submit after a colleague had already moved it. */
      error: options.length
        ? `${workflow.label(asset.status)} does not allow that move. From here you can `
          + `${options.map((m) => m.label).join(' or ')}.`
        : `There is nothing a freelancer can do from ${workflow.label(asset.status)}.`,
      code: 'NOT_IN_TABLE',
      status: asset.status,
      options: options.map((m) => ({ to: typeof m.to === 'string' ? m.to : null, label: m.label })),
    });
  }

  /* THE GRAPH'S OWN VERDICT, so the destination of a context-dependent move —
     submit out of CD Feedbacks goes to the CD or the TL depending on a setting
     — is the graph's answer and not this route's guess. evaluate() is asked
     with a context whose actor gate is satisfied by the freelancer key: the
     move is the ASSIGNEE's act, and the assignee has no login, which is the
     whole reason this route exists. */
  const ctx = await contextFor(req, asset);
  const verdict = workflow.evaluate(move.action, { ...ctx, proxyAssignee: true });
  if (!verdict.ok) {
    return res.status(verdict.status || 409).json({ error: verdict.error, status: asset.status });
  }

  let versionId = null;
  if (move.needsLink) {
    /* THE SAME RULE THE ARTIST'S SUBMIT USES, not a second one: "that is not a
       valid link" has to mean the same thing on both paths. */
    const link = submissionLink.validate(body.link);
    if (!link.ok) return res.status(400).json({ error: link.error, field: 'link' });

    /* AND THE SAME VERSION ROW. A review queue cannot tell a freelancer's
       submission from an artist's, and should not have to: same table, same
       numbering, same stage. uploaded_by is the staff member who pressed it,
       because a freelancer has no user row to point at — the note on the event
       is what says whose work it is. */
    const stage = verdict.to === 'pending_cd_review' ? 'cd' : 'tl';
    const { rows: vCount } = await db.query(
      'SELECT COUNT(*) AS n FROM asset_versions WHERE asset_id = $1', [req.params.id]
    );
    versionId = uuid();
    await db.query(
      `INSERT INTO asset_versions (id, asset_id, version_number, stage, link, description, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [versionId, req.params.id, Number(vCount[0].n) + 1, stage, link.link,
        `Submitted on behalf of freelancer ${freelancerName}`
        + (note ? ` — ${note}` : ''), req.user.id]
    );
  }

  const describe = `${move.label} — ${freelancerName}`;
  /* applyTransition RETURNS the shaped asset and does NOT send a response —
     every other caller in this file does the res.json itself. The first draft
     of this route called it and returned, so the request hung for ever with no
     error anywhere; the probe found it by stopping dead after one line. */
  const withDetails = await applyTransition(req, res, asset, verdict, {
    note: note ? `${describe}: ${note}` : describe,
    versionId,
  });
  return res.json({ asset: withDetails, moved: move.label });
});

router.post('/:id/thumbnail', acceptThumbnail, async (req, res) => {
  const asset = await thumbnailGuard(req, res);
  if (!asset) return undefined;

  const rawUrl = (req.body || {}).sourceUrl;
  const wantsLink = !req.file && rawUrl !== undefined && rawUrl !== null;
  if (!req.file && !wantsLink) {
    return res.status(400).json({ error: 'Choose an image, or paste a link to one.', field: 'image' });
  }

  // What was there before, so the entry can say replaced rather than added,
  // and say what it was replaced FROM.
  const before = await assetThumbnail.describe(db, req.params.id).catch(() => null);

  const saved = wantsLink
    ? await assetThumbnail.saveUrl(db, req.params.id, rawUrl, req.user)
    : await assetThumbnail.save(db, req.params.id,
      { buffer: req.file.buffer, mime: req.file.mimetype }, req.user);
  if (!saved.ok) {
    return res.status(saved.status).json({ error: saved.error, field: wantsLink ? 'sourceUrl' : 'image' });
  }

  const was = before ? (before.source === 'link' ? `a link (${before.url})` : 'an uploaded image') : null;
  const now = saved.source === 'link' ? `a link (${saved.url})` : `an uploaded ${saved.mime}`;
  req.activity({
    module: 'assets', action: 'asset.thumbnail', entityType: 'asset',
    entityId: asset.id, entityLabel: `${asset.code || ''} ${asset.name || ''}`.trim(),
    summary: `${before ? 'Replaced' : 'Added'} the preview image on ${asset.code || 'an asset'}`
      + ` — ${saved.source === 'link' ? 'a pasted link' : 'an uploaded file'}`,
    changes: { thumbnail: { from: was, to: now } },
  });

  const { rows } = await db.query(`${ASSET_SELECT} WHERE a.id = $1`, [req.params.id]);
  const [withDetails] = await attachTasksAndNotes(rows, req.user);
  return res.json({ asset: withDetails });
});

router.delete('/:id/thumbnail', async (req, res) => {
  const asset = await thumbnailGuard(req, res);
  if (!asset) return undefined;
  const had = await assetThumbnail.describe(db, req.params.id).catch(() => null);
  await assetThumbnail.clear(db, req.params.id);
  if (had) {
    req.activity({
      module: 'assets', action: 'asset.thumbnail_removed', entityType: 'asset',
      entityId: asset.id, entityLabel: `${asset.code || ''} ${asset.name || ''}`.trim(),
      summary: `Removed the preview image from ${asset.code || 'an asset'}`,
      changes: {
        thumbnail: { from: had.source === 'link' ? `a link (${had.url})` : 'an uploaded image', to: null },
      },
    });
  } else {
    // Removing what was not there is not an action.
    req.activitySkip();
  }
  const { rows } = await db.query(`${ASSET_SELECT} WHERE a.id = $1`, [req.params.id]);
  const [withDetails] = await attachTasksAndNotes(rows, req.user);
  return res.json({ asset: withDetails });
});

/* The statuses a work session may be opened in.
 *
 * game_feedback joined these WITH the submit transition and not after it, because the two
 * are one change: a round in this application is a submission, so allowing the fix to be
 * handed in while refusing the clock would have produced a round the Efficiency report
 * counts with no hours in it — under-reporting exactly the work Game Feedback exists to
 * track. The guard below is what keeps it honest: like CD Feedbacks, a game bug is only
 * startable once it has been passed to the person holding it. */
/* The statuses work can be STARTED from — which is the same list as the statuses
   it can be HELD in, so it is read from the one place rather than typed twice.
   See WORKING_STATUSES in src/asset-workflow.js for why each status is in or out,
   and tests/hold-visibility.test.js for the assertion that keeps the three
   readers equal. */
const STARTABLE = workflow.WORKING_STATUSES;

/* The authorities tlGateAuthority can record, as the words a reader sees.
 * 'team_lead' has no label on purpose: it is the ordinary case and the history
 * has never annotated it, so saying "(Team Lead)" on every approval the studio
 * has ever made would be new noise on old rows. Only the two capacities that
 * are NOT the ordinary case are named. */
/* The transitions whose actor predicate IS the first review gate — see the
   `teamLead` and `gameFeedbackLead` entries in src/asset-workflow.js. Only
   these record what got somebody through it. */
const TL_GATED = new Set(['tl_approve', 'tl_request_changes', 'tl_to_cd', 'relay',
  'game_feedback_pass', 'game_feedback_decline']);

const ACTED_VIA_LABELS = {
  acting_team_lead: 'Acting TL',
  full_access_override: 'Super Admin override',
};

/* The two stages that sit with somebody else until they are handed over, and the sentence
   each needs. CD Feedbacks waits on the lead relaying the director's notes; a game bug
   waits on the lead answering it, because passing it to the artist IS the decision. */
const AWAITING_HANDOVER = {
  cd_changes_requested: 'The team lead has not passed the Creative Director\'s notes on yet.',
  game_feedback: 'The team lead has not passed this game bug on yet — until they do, it is '
    + 'theirs to answer.',
};

/* THE STUDIO IS SHUT FOR THE DAY, and not for the usual reason.
 *
 * Holidays live in the recording schedule — src/working-time.js hands back no
 * spans at all for a closed day — so the pause sweep, the overnight resume and
 * every seconds calculation already treat one correctly without being told.
 * What those cannot do is EXPLAIN it, and the generic off-hours sentence is the
 * wrong explanation: "the working day ended" read at eleven in the morning on
 * Diwali sends somebody looking for what else has gone wrong, which is exactly
 * the complaint that split pausedFor into 'break' and 'day' in the first place.
 * So the two endpoints that a person presses say which holiday it is.
 *
 * WHY /start IS REFUSED, where off-hours is not. Starting at nine in the
 * evening is accepted and immediately paused, on the stated grounds that
 * blocking it would only teach somebody to start the work the next morning and
 * mis-state when they began. A holiday is not that case: it is known in
 * advance, it is a whole day rather than the edge of one, and there is no
 * "later today" to be honest about. Refusing is also what the brief asked for.
 *
 * The cost is named rather than hidden: /start is also what ACCEPTS an asset
 * out of Assigned, so on a holiday an artist cannot take work on either. That
 * is the right answer for a day the studio is closed, and it is a real
 * difference from the off-hours path, which accepts the work and only refuses
 * the clock.
 *
 * 409, matching every other "not now" refusal on these two endpoints — the
 * one-active-task rule, the handover gates. 403 would say the person may not do
 * this, and they may; it is the day that is wrong.
 */
function holidayRefusal(verb) {
  const closed = holidays.at();
  if (!closed) return null;
  return {
    error: `The studio is closed for ${closed.name} today, so work cannot be ${verb}. `
      + `The clock starts again when the studio next opens.${closed.note ? ` (${closed.note})` : ''}`,
    holiday: { date: closed.date, name: closed.name, note: closed.note || null },
    opensAt: workLog.nextOpening(),
  };
}

/* AND NOT UNTIL YESTERDAY'S TIMESHEET IS IN, when the studio asks for that.
 *
 * Shaped exactly like holidayRefusal above and used in the same places, so
 * every route that begins timed work is covered by one call rather than by a
 * rule each of them remembers. src/timesheet-gate.js decides; this only turns
 * the answer into a response body.
 *
 * FAILS OPEN by construction: check() returns not-blocked on every error path,
 * so a missing timesheet table or an unloaded holiday cache lets the clock run.
 * A rule about paperwork must never be the reason the floor stops. */
async function timesheetRefusal(req) {
  const gate = await timesheetGate.check(db, req.user);
  if (!gate.blocked) return null;
  return {
    error: gate.error,
    code: gate.code,
    /* The named field beside the sentence, like `holiday` and `startsOn` — the
       page reads this to build the link to the right day rather than parsing
       the message. */
    timesheetGate: { date: gate.date, dateLabel: gate.dateLabel },
  };
}

// POST /api/assets/:id/start — Accept and Start.
//
// The only way a session opens. It stamps started_at and, from 'assigned', also
// moves the asset to In Progress through the state machine's own accept
// transition rather than a side door. There is no Resume: a round is one span
// from this click to the submission, and that span is its Time Spent.
router.post('/:id/start', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (await projectClosedResponse(res, asset.project_id)) return undefined;
  /* THE PROJECT'S HOLD (Prompt 82), asked beside the closed check and not
     inside it — see projectHeldResponse. Early, because "the project is paused"
     is the true reason and every refusal below it would be a confusing one to
     be given instead. */
  if (await projectHeldResponse(res, asset.project_id)) return undefined;
  /* NO CLOCK RUNS ON WORK THE STUDIO DOES NOT DO — asked FIRST, and asked of
   * everybody.
   *
   * This hole was real and this is the probe that found it: an outsourced task
   * that had drifted to In Progress could be started by anybody with full
   * access, because mayStartWork() lets full access past the assignee check and
   * in_progress IS in STARTABLE. The 409 that protected a tidy outsourced task
   * came only from not_started being absent from STARTABLE — an accident of the
   * status, not a decision about outsourcing — so it vanished the moment the
   * status drifted, and the studio's clock began ticking against a freelancer.
   *
   * Above mayStartWork so the reason given is the true one, and with NO full
   * access exemption: there is no member of staff for whom starting a
   * freelancer's task is meaningful. Ordinary work is untouched — an asset with
   * no live assignment gets null here and falls through to exactly the gates it
   * met before. */
  const outsourcedTo = await oversightOutsource.activeForAsset(db, asset.id);
  if (outsourcedTo) {
    return res.status(409).json({
      error: `${asset.code || 'This task'} is out with ${outsourcedTo.freelancerName}, so there is no `
        + 'time to record on it here. Record the stage on the Outsource tab, or take the work back from '
        + 'them first.',
    });
  }
  if (!mayStartWork(req, asset)) {
    return res.status(403).json({ error: 'Only the person this asset is assigned to can start work on it.' });
  }
  if (!STARTABLE.includes(asset.status)) {
    return res.status(409).json({
      error: `Work can only be started while it is on somebody's desk — this asset is in ${workflow.label(asset.status)}.`,
    });
  }
  // Two stages sit with somebody else until relayed or answered; the assignee cannot
  // start work they have not been handed.
  if (AWAITING_HANDOVER[asset.status] && asset.routed_to_id !== req.user.id
      && !hasFullAccess(req.user)) {
    return res.status(409).json({ error: AWAITING_HANDOVER[asset.status] });
  }

  /* THE ASSET'S START DATE IS NOT CONSULTED HERE, AND MUST NOT BE.
   *
   * This is where the gate was:
   *
   *     if (assetSchedule.startsInFuture(asset)) {
   *       return res.status(409).json({ error: assetSchedule.notYetMessage(asset), ... });
   *     }
   *
   * An asset with a start date of next Tuesday answered 409 "This task cannot
   * be started until 2026-11-18 — its start date has not arrived yet", and the
   * board disabled Accept and Start to match. The owner's position is that the
   * start date and the end date are information only: they say what the studio
   * intends, and they do not decide whether somebody may begin work that has
   * been assigned to them.
   *
   * So the dates are stored, edited, shown, sorted, filtered, counted and put
   * in reminders exactly as before, and no route reads them to allow or refuse
   * anything. src/asset-schedule.js no longer even exports the comparison —
   * see the note there — and tests/asset-start-date.test.js fails if a date
   * check appears on this route again.
   *
   * THE OTHER GATES ON THIS ROUTE ARE UNTOUCHED. The outsource check,
   * mayStartWork, STARTABLE, the awaiting-handover stages, the holiday, the
   * previous day's timesheet, leave and the one-active-task rule all still
   * apply and are all unrelated to these two columns. Removing one reason a
   * button is refused is not removing the others. */

  /* Not on a day the studio is shut. See holidayRefusal. */
  const shutForStart = holidayRefusal('started');
  if (shutForStart) return res.status(409).json(shutForStart);

  /* And not while yesterday's sheet is missing. Another of the independent
     reasons this one button is refused — the holiday, this, and the
     one-active-task rule below — and any one alone is enough. Above the accept
     transition for the same reason that rule is: nothing has happened yet, so a
     refusal here leaves no half-done state. */
  const owingForStart = await timesheetRefusal(req);
  if (owingForStart) return res.status(409).json(owingForStart);

  /* And not while they are on leave for this part of the day.
   *
   * FIFTH IN THE SAME ROW of independent reasons this one button is refused,
   * and placed beside the other four rather than merged with any of them —
   * which is the point the file already makes twice above. It is ALSO why
   * nothing about leave touches mayStartWork, STARTABLE, the schedule or the
   * timesheet rule: those gates are unchanged, and this is one more of them.
   *
   * Asked of the row rather than of the setting, so the refusal still holds for
   * an existing mark after an admin switches the feature off — see the header
   * of src/leave-settings.js for why that is deliberate. */
  const leaveRow = await dayStatus.userDayStatus(db, req.user.id, timesheetGate.istDate()).catch(() => null);
  const leaveUntil = dayStatus.leaveEndsAt(leaveRow, Date.now());
  if (leaveUntil !== null) {
    return res.status(409).json({
      error: `You are on leave until ${leaveSettings.clock(
        Math.round((leaveUntil - dayStatus.startOfDay(timesheetGate.istDate())) / 60000))}. `
        + 'Work cannot be started inside a leave window.',
      code: 'on_leave',
    });
  }

  /* One active task at a time.
   *
   * Deliberately ABOVE the accept transition rather than beside the session
   * start below it. Accepting moves the asset to In Progress and is the part
   * that cannot be undone; refusing after that would leave somebody holding an
   * asset they were then told they may not start, which is a worse state than
   * either answer. So the rule is applied while nothing has happened yet.
   *
   * Checked against an open work session rather than the in_progress status,
   * because rework after TL or CD Feedbacks is started with this same button
   * and never becomes in_progress — see workLog.openForUser.
   *
   * Scoped to this endpoint and no other: it stops somebody starting a SECOND
   * piece of their own work, and has nothing to say about reviewing, approving,
   * relaying feedback or filling in a timesheet. A lead with their own asset
   * under way still runs their queue.
   */
  const elsewhere = await workLog.openForUser(db, req.user.id, req.params.id);
  if (elsewhere) {
    return res.status(409).json({
      error: `Finish your current task before starting another — `
        + `${elsewhere.code || 'an asset'}${elsewhere.name ? ` (${elsewhere.name})` : ''} `
        + 'is still open. Submit it for review and this one will unlock.',
      activeWork: {
        assetId: elsewhere.assetId,
        code: elsewhere.code,
        name: elsewhere.name,
        since: elsewhere.since,
      },
    });
  }

  // Accepting the work comes first, and happens whether or not the start can
  // be recorded.
  //
  // These were the other way round, with a 503 above the transition — so on a
  // deployment whose work_sessions table could not be created, an artist could
  // not accept an asset, and it could never leave Assigned. Recording the time
  // is the part that degrades; taking the work is not optional. This matters
  // more now that submitting requires the work to have been started.
  let moved = null;
  if (asset.status === 'assigned') {
    const ctx = await contextFor(req, asset);
    const verdict = workflow.evaluate('accept', ctx);
    if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.error });
    moved = await applyTransition(req, res, asset, verdict, { note: verdict.describe });
  }

  // Nowhere to write the stamp says so plainly, rather than answering with a
  // database error — but only after the work has been accepted.
  if (!(await workLog.available(db))) {
    return res.status(moved ? 200 : 503).json({
      asset: moved || undefined,
      accepted: Boolean(moved),
      workLogUnavailable: true,
      error: 'Time recording is not available on this deployment yet — its table has not been created. See /api/health.',
    });
  }

  const episode = await assignments.current(db, req.params.id);
  const started = await workLog.start(db, req.params.id, req.user.id, episode && episode.id);
  if (!started.ok && started.dayComplete) {
    /* THE DAY IS DONE (Prompt 92), and it is a 409 rather than a 403 because
       nothing about this person or their permissions is wrong: the state of the
       day is what refuses, and tomorrow the same request succeeds. The message
       is the shared one, so the sentence beside a disabled button and the
       sentence in this body cannot drift apart. */
    return res.status(409).json({
      error: require('../daily-stop').completedMessage(started),
      code: 'DAY_COMPLETE',
      dayComplete: true,
      completedAt: started.completedAt,
      requiredHours: started.requiredHours,
      opensAt: started.opensAt,
    });
  }
  if (!started.ok) {
    // The double-click, the second tab, or a colleague a moment faster. The
    // start is already stamped, so say when.
    return res.status(409).json({ error: 'Work has already been started on this asset.', open: true, since: started.since });
  }

  const work = await workLog.summary(db, req.params.id, episode && episode.id, asset.assignee_id);
  if (moved) return res.status(200).json({ asset: moved, work, accepted: true });
  const { rows: fresh } = await db.query(`${ASSET_SELECT} WHERE a.id = $1`, [req.params.id]);
  const [withDetails] = await attachTasksAndNotes(fresh, req.user);
  return res.json({ asset: withDetails, work });
});

/* Hold and Resume.
 *
 * These reinstate, on purpose and with a narrower scope, the one thing the
 * running timer had that the plain start/submit model lost: the ability to say
 * "I stopped, and this gap is not work". Everything else about the old timer
 * stays gone — nothing ticks, nothing is polled, and Time Spent is still read
 * from stamps rather than counted up.
 *
 * The mechanism is deliberately thin. Hold is a close with reason 'held';
 * Resume is an ordinary start. work_sessions has always allowed several rows
 * per round and every reader already SUMS them, so the held gap drops out of
 * Time Spent without a line of arithmetic changing anywhere. See the note at
 * the top of src/work-log.js for what that costs the Efficiency report, which
 * the studio accepted knowingly.
 *
 * Held is NOT a workflow status. An asset on hold stays in In Progress (or in
 * whichever changes-requested state its rework belongs to) and the state
 * machine never learns the word. A status would have needed an edge from and
 * to every working state, a column in every export, a colour, and a place in
 * the tab rules — all to express something already derivable from the session
 * rows. What the studio sees instead is a badge, which is a display concern and
 * lives with the display.
 */

/* A line in the asset's history for something that changed no status.
 *
 * Every other write to asset_events happens inside applyTransition, which has a
 * from and a to. Hold and Resume have neither — the asset stays exactly where
 * it was — so they write their own row, with from and to equal to the status
 * they left alone. That keeps the history readable as a sequence rather than
 * introducing a second kind of row with null stamps in it.
 *
 * Failure here is logged and swallowed. On a deployment whose asset_events
 * table predates the note or routed_to_id columns, losing the history line is
 * regrettable; refusing to let somebody put their work down because their
 * studio has an old audit table is worse, and the session row — which is what
 * Time Spent and the one-active-task rule actually read — has already landed.
 */
async function recordAssetEvent(req, asset, action, note) {
  /* A HOLD IN THE HISTORY ALWAYS HAS A NAME ON IT (Prompt 95).
   *
   * The companion to close()'s byPerson gate in src/work-log.js: that one stops
   * an automatic path writing the session reason, this one stops it writing the
   * history row. Both exist because "the studio put my work on hold" is a thing
   * a person reports, and an unsigned hold row is how it would look if a sweep
   * ever grew the ability to write one. Thrown rather than skipped, for the
   * reason given there. */
  if (action === 'hold' && !(req.user && req.user.id)) {
    throw new Error('assets: a hold event must name the person who held it.');
  }
  try {
    await db.query(
      `INSERT INTO asset_events (id, asset_id, action, from_status, to_status, actor_id, actor_email, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [uuid(), asset.id, action, asset.status, asset.status, req.user.id, req.user.email, note || null]
    );
  } catch (err) {
    console.warn(`[assets] ${action} on ${asset.id} was not written to the history — ${err.sqlMessage || err.message}`);
  }
}

/* BOTH ENDPOINTS ASK ONE QUESTION, and src/asset-hold.js answers it.
 *
 * IT USED TO BE YOUR OWN TASK AND NOBODY ELSE'S, and the note here said why: a hold on
 * somebody else's work looks to them exactly like the app losing their session, and a lead
 * who wanted work stopped could reassign it or move its stage, both of which name who did
 * it in the history. The studio has since asked for the narrower version of that authority
 * — the Supervision group, inside the projects they lead or supervise — so the reasoning
 * above now applies to everybody except them, and the act still lands in asset_events with
 * their name on it.
 *
 * WHAT CHANGED WITH THE THIRD REPORT. This used to decide the authority here and compose
 * its own refusal from two branches, while the board's per-asset flag decided the same
 * thing again in its own words. Both now call assetHold.decide(), so the button and the
 * endpoint cannot answer differently, and the SENTENCE the person reads comes from the
 * same place as the decision — which is what stops a refusal turning into a button that
 * silently is not there.
 *
 * `action` is 'hold' or 'resume': they differ only in what counts as something to do, and
 * the shared rule holds that difference rather than this function.
 */
async function holdableAsset(req, res, action) {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) { res.status(404).json({ error: 'Asset not found' }); return null; }
  if (await projectClosedResponse(res, asset.project_id)) return null;

  if (!(await workLog.available(db))) {
    res.status(503).json({
      error: 'Time recording is not available on this deployment yet — its table has not been created. See /api/health.',
      workLogUnavailable: true,
    });
    return null;
  }

  /* Every fact the rule needs, gathered once. The session and the pause are read here
     rather than later so that "nothing to put down" is answered by the same function as
     "none of your business", in the order that decides which reason wins. */
  const facts = await holdFactsFor(req.user, asset, {
    outsourcedTo: await oversightOutsource.activeForAsset(db, asset.id),
    openSession: Boolean(await workLog.openSession(db, req.params.id)),
    held: await workLog.heldFor(db, req.params.id, asset.assignee_id),
  });
  const verdict = assetHold.decide(action, facts);
  if (!verdict.ok) {
    /* WRITTEN DOWN BEFORE IT IS ANSWERED. Three reports of this button were
       diagnosed by building a fixture and guessing which gate had fired, because
       nothing in the log said. See src/hold-log.js. */
    holdLog.refusal({ action, verdict, facts, user: req.user, asset });
    /* 403 FOR AUTHORITY, 409 FOR STATE, which is the distinction the two previous
       reports blurred: "this is not yours" and "there is nothing running" are different
       answers and a page that cannot tell them apart cannot decide whether to draw a
       disabled control or none at all. The code travels so it does not have to guess. */
    const authority = [assetHold.CODES.NO_PERMISSION, assetHold.CODES.NOT_YOURS,
      assetHold.CODES.NOT_VISIBLE, assetHold.CODES.UNASSIGNED].includes(verdict.code);
    /* AND 503 FOR "WE COULD NOT FIND OUT", which is neither. A refusal because the
       visibility query failed is not the caller's fault and is not a state of the task —
       answering 403 would tell somebody they lack an authority they may well have, and
       4xx would have them stop asking. See CODES.UNKNOWN in src/asset-hold.js. */
    if (verdict.code === assetHold.CODES.UNKNOWN) {
      return res.status(503).json({ error: verdict.message, code: verdict.code, gate: verdict.gate });
    }
    res.status(authority ? 403 : 409).json({
      error: verdict.message,
      code: verdict.code,
      /* The pause itself travels with the two refusals that are about it, so the panel can
         say since when. `scheduled: true` is kept beside the code on the schedule's own
         pause: it predates the codes, nothing asked for it to go, and removing a field a
         consumer might read is not a tidy-up this change needed to make. */
      ...(facts.held && [assetHold.CODES.ALREADY_HELD, assetHold.CODES.STUDIO_PAUSED]
        .includes(verdict.code) ? { held: facts.held } : {}),
      ...(verdict.code === assetHold.CODES.STUDIO_PAUSED ? { scheduled: true } : {}),
      /* THE GATE TRAVELS TOO, so a refusal can be diagnosed from what the user
         can see — a screenshot of the response — and not only from our log. It
         names the CHECK rather than the reason: "visibility" and "authority"
         both end in "not your task" and are two different investigations. */
      gate: verdict.gate,
    });
    return null;
  }
  return asset;
}

// The stamps and the held state, in the one shape both endpoints answer with.
async function workStateFor(assetId, asset) {
  const episode = await assignments.current(db, assetId);
  return workLog.summary(db, assetId, episode && episode.id, asset.assignee_id);
}

// POST /api/assets/:id/hold — put the open stretch down, keeping the round.
/* GET /api/assets/:id/hold-explain — WHY, FOR AN ASSET AND A PERSON.
 *
 * READ-ONLY, and the fourth report of the Hold button asked for it in as many
 * words: a way to see the decision and its reason without reproducing it. The
 * refusals already carry a code and a gate, and src/hold-log.js writes every one
 * to the log; this is the third way in, for the case neither covers — "why can
 * Priya not hold this?", asked by somebody who is not Priya and does not want to
 * press her buttons to find out.
 *
 * WHO MAY ASK. Yourself, always. Anybody else only with settings.permissions,
 * which is the key that decides who holds what in the first place — so the
 * person who can change the answer is the person who can read it. Not
 * asset.hold_any: holding a task is not a reason to be told about other people's
 * authority over it.
 *
 * IT DECIDES NOTHING. It calls the same decide() the routes call with the same
 * facts and returns what it said. A separate explanation that could disagree
 * with the decision would be worse than none — the whole subject of these four
 * reports is two statements of one rule drifting apart.
 */
router.get('/:id/hold-explain', requirePermission('asset.hold'), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });

  const askedFor = String(req.query.userId || '') || req.user.id;
  const self = askedFor === req.user.id;
  if (!self && !holds(req.user, 'settings.permissions')) {
    return res.status(403).json({
      error: 'You can ask why YOU may or may not hold a task. Asking about somebody else '
        + 'needs the permission that manages permissions.',
    });
  }

  /* THE SUBJECT'S OWN PERMISSIONS, resolved the way authenticate() resolves
     them for a request — not the asker's. Asking about somebody else and being
     told the answer for yourself would be worse than a 403. */
  let subject = req.user;
  if (!self) {
    const { rows: users } = await db.query(
      'SELECT id, name, email, `role` FROM users WHERE id = $1', [askedFor]
    );
    if (!users[0]) return res.status(404).json({ error: 'No such user' });
    subject = {
      ...users[0],
      /* Everything that account holds, including any group it is in directly —
         the same three sources authenticate() resolves, so this diagnostic
         answers for the real person rather than for an average holder of their
         designation. */
      permissions: [...await rolePermissions.effectiveFor(db, users[0].role, users[0].id)],
    };
  }

  const facts = await holdFactsFor(subject, asset, {
    outsourcedTo: await oversightOutsource.activeForAsset(db, asset.id),
    openSession: Boolean(await workLog.openSession(db, asset.id)),
    held: await workLog.heldFor(db, asset.id, asset.assignee_id),
  });
  const hold = assetHold.decide('hold', facts);
  const resume = assetHold.decide('resume', facts);

  return res.json({
    asset: { id: asset.id, code: asset.code, status: asset.status, project_id: asset.project_id,
      assignee_id: asset.assignee_id },
    user: { id: subject.id, role: subject.role },
    /* The facts the decision was made from, so an answer that looks wrong can be
       argued with. These are what the four reports were each missing. */
    facts: {
      mine: asset.assignee_id === subject.id,
      holdsPermission: facts.holdsPermission,
      holdsAny: facts.holdsAny,
      onDashboard: facts.onDashboard,
      outsourced: Boolean(facts.outsourcedTo),
      workingStatus: assetHold.isWorkingStatus(asset.status),
      session: holdLog.sessionWord(facts),
    },
    hold: { allowed: hold.ok, code: hold.code, gate: hold.gate, reason: hold.message },
    resume: { allowed: resume.ok, code: resume.code, gate: resume.gate, reason: resume.message },
  });
});

router.post('/:id/hold', requirePermission('asset.hold'), async (req, res) => {
  /* The whole gate, including "there is nothing running to put down" and "this is out
     with a freelancer" — both of which this route used to answer itself, one of them
     correctly and the other not at all. See holdableAsset above.
     
     HOLD IS SUBJECT TO NO CLOCK RULE, and that is deliberate and now tested: not the
     holiday check, not the previous-day timesheet gate, not the one-active-task rule.
     Putting work down must always be available to somebody entitled to do it — a studio
     shut for Diwali with a timer still running is exactly when somebody needs this. */
  const asset = await holdableAsset(req, res, 'hold');
  if (!asset) return undefined;

  // Optional, and one line. A required reason turns a two-second action into a
  // form, and a studio made to type something types a full stop.
  const note = String((req.body && req.body.note) || '').trim().slice(0, 255) || null;
  await workLog.hold(db, req.params.id, note);
  await recordAssetEvent(req, asset, 'hold', note);

  return res.json({ work: await workStateFor(req.params.id, asset), held: true });
});

// POST /api/assets/:id/resume — pick it up again, in the same round.
router.post('/:id/resume', requirePermission('asset.hold'), async (req, res) => {
  /* THE STUDIO IS SHUT, which is asked before anything else and is not part of the
     shared rule: it is about the clock, not about authority. Resume has three possible
     answers about the pause — nothing is on hold, the schedule paused this and resumes it
     itself, or somebody held it — and on a holiday all three are the wrong thing to read.
     "Use Accept and Start" is advice that cannot be taken; "it starts again on its own" is
     true but says nothing about which day. One refusal, naming the holiday. */
  const shutForResume = holidayRefusal('resumed');
  if (shutForResume) return res.status(409).json(shutForResume);

  /* The authority, the freelancer, and whether there is a pause to pick up —
     src/asset-hold.js, the same call the hold route makes and the same call the board's
     per-asset flag makes. The outsourced guard moved in there: a task that drifted and
     still holds a paused round would otherwise set the studio's clock running against a
     freelancer by the back door, and the refusal somebody read for it used to name an
     assignee who does not exist. */
  const asset = await holdableAsset(req, res, 'resume');
  if (!asset) return undefined;

  /* AND THE PROJECT'S HOLD (Prompt 82). After the asset-level authority check
     above, because "you cannot resume somebody else's task" is a better answer
     to the wrong person than "the project is on Hold" — and before the
     timesheet gate below, because being told to fill in Friday's timesheet to
     start work that cannot be started either way is advice nobody can act on.
     
     ASSET-LEVEL HOLD IS UNTOUCHED by this. A task put down by its artist and a
     project paused by the studio are two different pauses that happen to share
     a word, and both can be true at once: this refusal is about the project,
     holdableAsset() above is about the task. */
  if (await projectHeldResponse(res, asset.project_id)) return undefined;

  /* THE PREVIOUS-DAY TIMESHEET GATE, AND ONLY FOR THE PERSON WHOSE CLOCK IS ABOUT TO RUN.
   *
   * Resume is starting work too, so the person starting it owes yesterday's timesheet
   * first — but the clock that starts belongs to the ASSIGNEE, not to whoever pressed the
   * button. Measured before this changed: a Team Lead resuming an artist's held task was
   * refused with "Fill your timesheet for Friday 9 Oct to start work", naming the LEAD's
   * own paperwork and stopping the artist's work over it. The gate is about the person
   * whose hours are being recorded, so it asks only when those are the same person.
   *
   * NOT widened to check the assignee's timesheet instead: that would be a new rule
   * nobody asked for, and it would let one person's paperwork block another's. */
  if (asset.assignee_id === req.user.id) {
    const owingForResume = await timesheetRefusal(req);
    if (owingForResume) return res.status(409).json(owingForResume);
  }

  /* A PAUSE THE RECORDING SCHEDULE MADE IS NOT RESUMED BY HAND, and src/asset-hold.js
     has already refused it by the time this line runs — HOLD_STUDIO_PAUSED, with the
     reasoning written out beside it there. The check used to be here, in its own words,
     while the page decided the same thing a third time from `held.byStudio`; all three
     now read one answer. `held` below is therefore a deliberate pause, and not null. */

  /* Resuming is starting, so it obeys the rule starting obeys.
   *
   * Without this, Hold would be a way around the one-active-task rule rather
   * than a use of it: hold A, start B, resume A, and two tasks are open at
   * once. The refusal names what to finish first, exactly as /start's does, so
   * the two reasons a person can be blocked read the same wherever they meet
   * them.
   *
   * ASKED OF THE ASSIGNEE, NOT OF WHOEVER PRESSED IT — and this was wrong in both
   * directions until the third report. It read req.user, which is correct only while
   * the two are the same person, and Prompt 20 made them different:
   *
   *   FALSE REFUSAL  a Team Lead with their own task open could not resume an
   *                  artist's held work, over work that was not going to run
   *                  under the lead at all.
   *   FALSE ALLOW    and the hole that matters more — measured: a lead resumed a
   *                  second task for an artist who already had one open, and the
   *                  artist ended with two. The rule the studio runs on was
   *                  simply absent for every resume a lead performed.
   *
   * The clock about to run belongs to the assignee, so the slot that has to be free
   * is theirs. The sentence changes with who is reading it. */
  const forSelf = asset.assignee_id === req.user.id;
  const elsewhere = await workLog.openForUser(db, asset.assignee_id, req.params.id);
  if (elsewhere) {
    const what = `${elsewhere.code || 'an asset'}${elsewhere.name ? ` (${elsewhere.name})` : ''}`;
    /* Named, on the refusal path only. "Somebody already has a task open" is not something
       a lead can act on; a name is. One row, and only when the answer is no. */
    const whose = forSelf ? null : (await db.query(
      'SELECT `name` FROM users WHERE id = $1', [asset.assignee_id]
    ).catch(() => ({ rows: [] }))).rows[0];
    return res.status(409).json({
      error: forSelf
        ? `Finish your current task before resuming this one — ${what} is still open. `
          + 'Submit it for review and this one will unlock.'
        : `${(whose && whose.name) || 'Whoever this is assigned to'} already has ${what} open, `
          + 'so resuming this one would put two tasks on them at once. Their current task has to '
          + 'be submitted or held first.',
      activeWork: {
        assetId: elsewhere.assetId,
        code: elsewhere.code,
        name: elsewhere.name,
        since: elsewhere.since,
      },
    });
  }

  /* THE START DATE IS NOT CONSULTED HERE EITHER, and now it is not consulted
   * at Accept and Start: the dates are information only. This note used to
   * explain why Resume alone was exempt from a gate the start route applied —
   * re-applying it mid-round would strand a task its holder had already put
   * hours into — and the answer turned out to be that the gate was wrong on
   * both. Kept because Resume is one of the actions a reader checks when asking
   * whether a date can still stop work: it cannot, here or anywhere. */
  const episode = await assignments.current(db, req.params.id);
  /* THE REOPENED STRETCH BELONGS TO THE ASSIGNEE, not to whoever pressed Resume.
   *
   * This read req.user.id, which was right for every resume before Prompt 20 because only
   * the assignee could press it. Measured on the shipped code after that widening: a Team
   * Lead resuming an artist's held task opened the new session under the LEAD, and the
   * round then read "who: ana, tlA" — the artist's hours accruing against their lead, the
   * lead's own one-active-task slot consumed by work they were not doing, and the Idle
   * Report crediting the lead with coverage for somebody else's afternoon.
   *
   * Hold never had this problem: it closes the row that is already there, whoever's it is.
   * Only the reopen names a person, and the person it has to name is the one the work is
   * assigned to. WHO PRESSED IT is still recorded, in asset_events below, which is where
   * the studio reads who did what. */
  const started = await workLog.start(db, req.params.id, asset.assignee_id, episode && episode.id);
  if (!started.ok && started.dayComplete) {
    /* THE DAY IS DONE (Prompt 92), and it is a 409 rather than a 403 because
       nothing about this person or their permissions is wrong: the state of the
       day is what refuses, and tomorrow the same request succeeds. The message
       is the shared one, so the sentence beside a disabled button and the
       sentence in this body cannot drift apart. */
    return res.status(409).json({
      error: require('../daily-stop').completedMessage(started),
      code: 'DAY_COMPLETE',
      dayComplete: true,
      completedAt: started.completedAt,
      requiredHours: started.requiredHours,
      opensAt: started.opensAt,
    });
  }
  if (!started.ok) {
    return res.status(409).json({ error: 'Work has already been started on this asset.', open: true, since: started.since });
  }
  await recordAssetEvent(req, asset, 'resume', null);

  return res.json({ work: await workStateFor(req.params.id, asset), held: false });
});

// GET /api/assets/:id/worklog — the stamps, the elapsed total and the per-round
// breakdown. Readable by anyone who can see the asset.
router.get('/:id/worklog', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (!(await canViewAsset(req.user, asset))) return res.status(403).json({ error: 'No access to this asset' });
  const held = await assignments.current(db, req.params.id);
  res.json({
    work: await workLog.summary(db, req.params.id, held && held.id, asset.assignee_id),
    canStart: mayStartWork(req, asset),
  });
});

// GET /api/assets/versions/:versionId/download — stream the uploaded file
router.get('/versions/:versionId/download', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM asset_versions WHERE id = $1', [req.params.versionId]);
  const version = rows[0];
  if (!version) return res.status(404).json({ error: 'File not found' });
  const { rows: assetRows } = await db.query('SELECT * FROM assets WHERE id = $1', [version.asset_id]);
  const asset = assetRows[0];
  if (!asset || !(await canViewAsset(req.user, asset))) {
    return res.status(403).json({ error: 'No access to this file' });
  }
  const filePath = path.join(__dirname, '..', '..', 'uploads', version.file_path);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File missing from storage' });
  res.download(filePath, version.file_name);
});

/* POST /api/assets/bulk/send-to-dev and /bulk/send-to-tech-art — sending work out of
 * the studio, to Development or to Tech Art.
 *
 * Two routes, one body of work. POST /bulk/send-to-dev and POST /bulk/send-to-tech-art
 * both end up here, because everything that makes a hand-off a hand-off — one project, the
 * round, the four writes in one transaction — is the same wherever it is going. What
 * differs is the destination and the permission, and those are the two things the entry
 * points below settle before this runs.
 *
 * WHY TWO ROUTES RATHER THAN ONE WITH A FIELD. The field exists and still works: a body
 * naming `destination` or the older `kind` is honoured on either path, which is what keeps
 * every existing caller going. But a route per destination is what lets each one carry its
 * own requirePermission, declared where scripts/route-guards.js can read it, instead of a
 * permission decided inside a handler from the body — which is the shape that makes an
 * audit of "what guards this?" answerable.
 *
 * Under /bulk/ because that is where this application's bulk actions live — /bulk/deliver
 * and /bulk/assign are the two beside it — and a third one somewhere else would be a third
 * place to look.
 *
 * body: { assetIds: [], destination?: 'development' | 'tech_art',
 *         kind?: 'partial_drop' | 'tech_art', label?, note?, bugRefs?, build?, cpStage? }
 *
 * ONE TRANSACTION, four kinds of write, and each one exists for a reader that would
 * otherwise be blind:
 *
 *   handoffs + handoff_assets   what was sent, at which round, and what it claims to fix
 *   asset_events               so Prompt 10's incremental sync sees it. Dev & QA poll
 *                              MAX(asset_events.seq); a hand-off that wrote no event would
 *                              be a drop they were never told about
 *   integration_outbox         the handoff.created message, written HERE rather than
 *                              delivered here, so the fact and the intention to tell
 *                              somebody commit together or neither does
 *
 * THE ROUND IS RECORDED, NEVER INVENTED — currentRound() is the submission count, the same
 * definition the Efficiency report uses. Nothing here creates a round.
 */
async function sendHandoff(req, res, forced) {
  const body = req.body || {};
  const ids = [...new Set((Array.isArray(body.assetIds) ? body.assetIds : [])
    .map((x) => String(x || '').trim()).filter(Boolean))];
  if (!ids.length) return res.status(400).json({ error: 'Choose at least one asset.', field: 'assetIds' });

  /* WHERE THIS IS GOING, from one module and not from this route's own reading of the
     body. src/handoff-destination.js takes `destination` or the older `kind`, prefers the
     first, defaults to Development when neither is given — which is what every request
     written before this change was — and returns null for a value that is neither. */
  const wanted = forced
    ? handoffDestination.definitionOf(forced)
    : handoffDestination.resolve(body);
  if (!wanted) {
    return res.status(400).json({
      error: `Send it to ${handoffDestination.IDS.join(' or ')}.`,
      field: body.destination ? 'destination' : 'kind',
    });
  }
  const destination = wanted.id;
  const kind = wanted.kind;

  /* THE SECOND KEY, CHECKED HERE AND NOT ONLY AT THE DOOR.
   *
   * /bulk/send-to-dev still accepts a body asking for Tech Art, because it always did and
   * a caller that sends `kind: 'tech_art'` must keep working. What it must not do is let
   * that caller round the new permission: the key belongs to the destination, not to the
   * path it arrived on. So whichever route this came in by, the key for where it is
   * actually going is required. Asked with can() rather than a middleware because the
   * answer depends on the body, which no middleware has read yet. */
  const needed = handoffDestination.permissionFor(destination);
  if (needed && !can(req, needed)) {
    return res.status(403).json({
      error: `You do not have permission to ${wanted.action.toLowerCase()}.`,
      permission: needed,
    });
  }

  /* Bug references as given, normalised and de-duplicated. Identifiers in somebody else's
     tracker: this cannot validate them and does not pretend to. */
  const bugRefs = [...new Set((Array.isArray(body.bugRefs)
    ? body.bugRefs
    : String(body.bugRefs || '').split(','))
    .map((x) => String(x || '').trim()).filter(Boolean))];

  /* `type` AND `category` ARE SELECTED FOR ONE REASON: assetDiscipline() reads them.
     The hand-off payload has to say whether each asset is art or animation, and the only
     module allowed to answer that is src/asset-discipline.js — which needs the type and
     the category key, not a guess from the name. */
  const { rows: assets } = await db.query(
    'SELECT id, project_id, `code`, `name`, `status`, `type`, category FROM assets WHERE id IN ($1)', [ids]
  );
  if (!assets.length) return res.status(404).json({ error: 'None of those assets exist.' });

  /* ONE PROJECT PER HAND-OFF. A drop is a thing the receiving end integrates into one
     build of one game; a mixed-project drop would be a row whose project_id is a guess.
     Refused rather than split into several, because splitting would mean answering with
     several hand-off ids for one request and nothing asked for that. */
  const projects = [...new Set(assets.map((a) => a.project_id))];
  if (projects.length > 1) {
    return res.status(400).json({
      error: 'Those assets are on different projects. Send one project at a time.',
      field: 'assetIds',
      projects: projects.length,
    });
  }
  if (await projectClosedResponse(res, projects[0])) return undefined;

  const found = new Set(assets.map((a) => a.id));
  const missing = ids.filter((id) => !found.has(id));

  /* THE MAP ONCE, NOT PER ASSET. assetDiscipline() takes either the category list or the
     Map built from it; built here so a drop of forty assets builds it once, which is the
     shape that module's own comment asks for. */
  const categoryDisciplines = referenceData.categoryDisciplines();
  const disciplineOf = (asset) => assetDiscipline(asset, categoryDisciplines);

  const handoffId = uuid();
  const results = [];
  const conn = await db.connect();
  try {
    await conn.query('BEGIN');
    await conn.query(
      `INSERT INTO handoffs (id, project_id, kind, label, \`status\`, build, cp_stage, note,
                             sent_at, created_by_id, created_by_email)
       VALUES ($1,$2,$3,$4,'queued',$5,$6,$7,NOW(),$8,$9)`,
      [handoffId, projects[0], kind,
        String(body.label || '').trim() || null,
        String(body.build || '').trim() || null,
        String(body.cpStage || '').trim() || null,
        String(body.note || '').trim() || null,
        req.user.id, req.user.email]
    );

    for (const asset of assets) {
      // The round this carries, from the submission count. Recorded, not invented.
      const round = await workLog.currentRound(conn, asset.id);
      try {
        await conn.query(
          `INSERT INTO handoff_assets (id, handoff_id, asset_id, round, bug_refs, \`status\`)
           VALUES ($1,$2,$3,$4,$5,'queued')`,
          [uuid(), handoffId, asset.id, round, bugRefs.join(',')]
        );
      } catch (err) {
        /* The unique key on (handoff_id, asset_id, round) — one asset round per drop. Two
           of the same id in one request is a mistake, not two things to integrate, and the
           de-duplication above means this only fires on a genuine collision. */
        if (err.code !== 'ER_DUP_ENTRY') throw err;
        results.push({ id: asset.id, code: asset.code, name: asset.name,
          outcome: 'skipped', ok: false, skipped: true,
          reason: 'already in this hand-off at the same round',
          error: 'already in this hand-off at the same round' });
        continue;
      }

      /* THE EVENT THE SYNC CURSOR READS. Without it a drop is invisible to the very system
         it was sent to, because Dev & QA poll asset_events.seq and nothing else. */
      await conn.query(
        `INSERT INTO asset_events (id, asset_id, action, from_status, to_status, actor_id,
                                   actor_email, note)
         VALUES ($1,$2,'sent_to_dev',$3,$3,$4,$5,$6)`,
        /* THE NOTE SAYS WHERE IT WENT, FIRST.
         *
         * "Sent to Tech Art — Tech Art hand-off" rather than only the second half. The
         * history is where somebody goes to find out which button was pressed, and the
         * old wording described the kind of parcel without naming the recipient. The
         * original phrase is kept after it, because it is what the studio has read on
         * every hand-off since the feature shipped and because the asset's own History
         * panel shows these notes verbatim. */
        [uuid(), asset.id, asset.status, req.user.id, req.user.email,
          `${wanted.sent} — ${kind === 'tech_art' ? 'Tech Art hand-off' : 'Partial drop'}`
          + `${bugRefs.length ? ` — fixes ${bugRefs.join(', ')}` : ''}`
          + `${String(body.note || '').trim() ? `: ${String(body.note).trim()}` : ''}`]
      );
      /* `ok: true` AS WELL AS `outcome: 'sent'`, AND THIS IS THE BUG THIS CARRIES.
       *
       * public/index.html's bulkResultsHTML() is shared by all three bulk actions and
       * reads r.ok, r.skipped and r.error — the shape /bulk/deliver and /bulk/assign have
       * always returned. This route returned `outcome` and `reason` instead, so for every
       * successfully sent asset r.ok was undefined, the renderer's ternary fell through to
       * its last branch, and the modal printed
       *
       *     REFUSED  COLORE-030
       *
       * in the danger colour with an empty reason underneath — on a hand-off that had been
       * created, evented, outboxed and written into the asset's history. Nothing was
       * refused and nothing was wrong with the asset's stage; the two halves of one feature
       * disagreed about the name of a field.
       *
       * BOTH SHAPES ARE SENT, which is deliberate rather than untidy. `ok`/`skipped`/
       * `error` is what the page's shared renderer understands and is now the shape of
       * record; `outcome`/`reason` is what this route has answered since it was written and
       * what tests/send-to-dev.test.js and tests/send-to-tech-art.test.js read, so removing
       * it would be a breaking change to the response for no gain. They are written here,
       * together, from one push — so they cannot disagree. */
      results.push({ id: asset.id, code: asset.code, name: asset.name,
        outcome: 'sent', ok: true, round,
        discipline: disciplineOf(asset) });
    }

    /* AND THE MESSAGE, in this same transaction. This was in the agreed message list and
       had never been wired — a hand-off the studio believed it had sent and Dev & QA had
       never heard of. Delivery is the worker's job afterwards and nothing about it can
       reach this request. */
    const sent = results.filter((r) => r.outcome === 'sent');
    if (sent.length) {
      await integrationEvents.emit(conn, {
        type: 'handoff.created',
        projectId: projects[0],
        entityType: 'handoff',
        entityId: handoffId,
        payload: {
          handoffId,
          projectId: projects[0],
          /* BOTH, AND THEY CANNOT DISAGREE: `destination` is what this contract publishes
             now ('development' or 'tech_art'), `kind` is the field it has always carried
             and is what the column holds. Both come from one resolved definition, so a
             receiver reading either gets the same answer, and a receiver written against
             the old payload is not broken by the new field. */
          destination,
          kind,
          label: String(body.label || '').trim() || null,
          build: String(body.build || '').trim() || null,
          cpStage: String(body.cpStage || '').trim() || null,
          note: String(body.note || '').trim() || null,
          bugRefs,
          /* DISCIPLINE PER ASSET, from src/asset-discipline.js — and deliberately not
             inferred from the destination. One drop can carry an animation and a prop;
             the destination is one choice about the parcel, the discipline is a fact
             about each thing in it. */
          assets: sent.map((r) => ({
            id: r.id,
            code: r.code,
            name: (assets.find((a) => a.id === r.id) || {}).name || null,
            round: r.round,
            discipline: r.discipline,
          })),
          sentBy: req.user.email,
          sentAt: new Date().toISOString(),
        },
      });
    }
    await conn.query('COMMIT');
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }

  /* A genuinely invalid id: refused, and it SHOULD read as refused. Same two shapes as
     above, so the renderer colours this one red for a real reason. */
  for (const id of missing) {
    results.push({ id, outcome: 'failed', ok: false,
      reason: 'No such asset', error: 'No such asset' });
  }

  /* NOT RECORDED HERE. The activityLogger mounted on /api in src/server.js already records
     every POST, PUT, PATCH and DELETE that answers under 400 — that is the coverage
     guarantee, asserted by a test, and this file records nothing by hand precisely because
     of it. An explicit call would be a second entry for one action, and a second place for
     the wording to drift from every other route's. */
  return res.status(201).json({ handoffId, destination, kind, bugRefs, results });
}

/* THE TWO DOORS.
 *
 * Each carries its own key, declared here where scripts/route-guards.js reads it, and both
 * run exactly the same send. The destination is settled before the handler: the Tech Art
 * route forces it, and the Dev route leaves it to the body so that a caller sending the
 * older `kind` field still reaches either one.
 *
 * TWO KEYS AND NOT ONE, which is the decision the brief asked for. Dropping work into the
 * build and booking Tech Art's time are different asks of different teams, and a studio
 * that wants a lead to do the first without the second can now say so. Nobody loses what
 * they have today: integration.send_to_tech_art ships implied by the same predicate as
 * integration.send_to_dev, so every designation that could send a Tech Art hand-off
 * through the old dropdown can still press the new button — asserted in
 * tests/send-to-tech-art.test.js rather than left as a claim. */
router.post('/bulk/send-to-dev', requirePermission('integration.send_to_dev'),
  (req, res) => sendHandoff(req, res, null));
router.post('/bulk/send-to-tech-art', requirePermission('integration.send_to_tech_art'),
  (req, res) => sendHandoff(req, res, 'tech_art'));

/* POST /api/assets/handoffs/:id/cancel — withdraw a hand-off sent by mistake.
 *
 * Only before Dev & QA have acknowledged it in a build: once a drop has landed in a
 * build, cancelling it here would make the two applications disagree about what is in
 * that build. Same permission as sending it. Dev & QA hear about it as handoff.cancelled,
 * written in the same transaction.
 */
router.post('/handoffs/:id/cancel', requirePermission('integration.send_to_dev'), async (req, res) => {
  const { rows } = await db.query('SELECT id, project_id, `status`, build FROM handoffs WHERE id = $1', [req.params.id]);
  const handoff = rows[0];
  if (!handoff) return res.status(404).json({ error: 'No such hand-off.' });
  if (handoff.status === 'cancelled') return res.json({ ok: true, cancelled: true, alreadyCancelled: true });
  // Acknowledged means Dev & QA moved it off 'queued' (POST /handoffs/:id/ack).
  if (handoff.status !== 'queued') {
    return res.status(409).json({
      error: `Dev & QA already acknowledged this hand-off${handoff.build ? ` in build "${handoff.build}"` : ''}, so it cannot be cancelled.`,
      code: 'handoff_already_acked',
    });
  }
  const reason = String((req.body && req.body.reason) || '').trim().slice(0, 500) || null;
  const conn = await db.connect();
  try {
    await conn.query('BEGIN');
    await conn.query("UPDATE handoffs SET `status` = 'cancelled', updated_at = NOW() WHERE id = $1", [handoff.id]);
    await conn.query("UPDATE handoff_assets SET `status` = 'cancelled' WHERE handoff_id = $1", [handoff.id]);
    await integrationEvents.emit(conn, {
      type: 'handoff.cancelled', projectId: handoff.project_id, entityType: 'handoff', entityId: handoff.id,
      payload: { handoffId: handoff.id, projectId: handoff.project_id, status: 'cancelled', reason, cancelledBy: req.user.email },
    });
    await conn.query('COMMIT');
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
  res.json({ ok: true, cancelled: true });
});

/* THERE WAS A PATCH /api/assets/:id/tech-art HERE, AND IT IS DELIBERATELY GONE.
 *
 * It set assets.needs_tech_art, behind integration.flag_tech_art, for the "Needs a Tech
 * Art pass" tick box in the asset drawer. Its own comment described what it was: "A FLAG
 * AND A FILTER, NOT A SEND. Ticking this marks the asset and tells nobody: nothing reaches
 * Dev & QA until somebody uses Send to Dev, which they may well do after filtering on this
 * flag."
 *
 * That sentence is the reason it went. Routing work to Tech Art depended on one person
 * ticking a box and a different person noticing — a hand-off with no recipient, no time
 * and nobody accountable for the gap between the two. POST /bulk/send-to-tech-art is the
 * same intention stated as an act: it goes to a team, at a moment, from a named sender,
 * and Dev & QA are told.
 *
 * THE ROUTE IS REMOVED AND NOT LEFT IN PLACE, because leaving it would leave a second way
 * to edit the thing whose edit control has just been taken off the screen — an API path
 * the page no longer calls and nothing documents, still writing a column nothing reads for
 * routing. The brief asks for one path, and this is what having one path means on the
 * server rather than only in the interface.
 *
 * WHAT SURVIVES, AND WHY. The column assets.needs_tech_art is untouched: historical rows
 * keep their value, and src/routes/integration.js still publishes it to Dev & QA as
 * `needsTechArt`, which is part of a contract this change has no business breaking.
 * Nothing writes it any more, nothing routes on it, and nothing upgraded a historical
 * `true` into a hand-off — see tests/send-to-tech-art.test.js, which asserts that
 * explicitly, because silently creating hand-offs on upgrade is the expensive version of
 * this change.
 */

/* GET /api/assets/:id/game-feedback — what the build says about this asset, and what
 * this viewer may do about it.
 *
 * Three answers in one read, because the panel draws them together and a second round
 * trip for the buttons would let the two disagree on screen:
 *
 *   inGame    the one asset_ingame row: where the asset sits in the build, written by
 *             PUT /api/integration/v1/assets/:id/in-game and nowhere else.
 *   rounds    every external_feedback row, newest first. The whole record, not only the
 *             open one — a bug declined in March is why the asset looks the way it does
 *             in April, and the panel is where somebody goes to find that out.
 *   actions   WHAT THE SERVER WOULD ALLOW, and this is the important one.
 *
 * ON `actions`, and why it is not a flag the page could have worked out for itself.
 *
 * The standing to pass or decline is canActAtTlGate — this asset's resolved lead, or
 * full access reaching a gate nobody staffed. The page cannot ask that question: it is
 * four database reads about project teams, reporting lines and who submitted the current
 * version. What the page HAS is `can_review_tl`, which the assets list decorates each
 * row with, and that flag is deliberately a conservative approximation — its own comment
 * says it "can hide a control the server would refuse; it cannot hide one the server
 * would allow", because it skips the self-submission guard and answers true on an
 * unstaffed project.
 *
 * Good enough to decide whether to draw a button. NOT good enough to be the only thing
 * deciding, on a pair of buttons whose whole subject is who has standing to answer a bug
 * report. So this asks the state machine the same way the POST does — availableActions
 * over contextFor, whose isTeamLead IS canActAtTlGate — and the page renders what comes
 * back. Two things that must agree now cannot drift, because there is only one of them.
 *
 * availableActions has been in src/asset-workflow.js since the machine was written, with
 * "The UI renders from this rather than keeping its own copy of the rules" above it, and
 * nothing had ever called it. This is the first caller.
 */
router.get('/:id/game-feedback', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  // The same gate /history uses: reading this is reading the asset.
  if (!(await canViewAsset(req.user, asset))) {
    return res.status(403).json({ error: 'No access to this asset' });
  }

  /* Both tables read with a catch, like the integration side reads them. They arrive in
     a migration step, and a deployment part-way through one must show an asset panel
     rather than a 500 — the rest of this panel has nothing to do with game feedback. */
  const ingame = await db.query(
    `SELECT build, cp_stage, engine_status, open_bugs, link, in_game_build_seq, updated_at
       FROM asset_ingame WHERE asset_id = $1`,
    [req.params.id]
  ).catch(() => ({ rows: [] }));

  const feedback = await db.query(
    `SELECT id, round, source, bug_ref, severity, note, sender_name, sender_role,
            build, cp_stage, link, prev_status, created_at
       FROM external_feedback WHERE asset_id = $1
      ORDER BY created_at DESC, round DESC`,
    [req.params.id]
  ).catch(() => ({ rows: [] }));

  /* The department Dev & QA asked for on each round ('art' | 'animation', or null when it
     did not say), read beside the query above rather than by changing it. */
  const destinationOf = await feedbackLifecycle.destinationsFor(db, req.params.id);

  /* THE OPEN ROUND is the newest one that MOVED the asset, which is the one carrying the
     restore pair — exactly the row the POST answers. Everything else was taken as a note
     against work already in flight and has nothing open about it. */
  const open = feedback.rows.find((r) => r.prev_status !== null) || null;

  const ctx = await contextFor(req, asset);
  /* Handed in for the same reason the POST hands it in: decline's target status is
     `(ctx) => ctx.restoreStatus`, stored per round, and the workflow has no business
     reading external_feedback. Without it the action would come back describing a move
     to nowhere. */
  ctx.restoreStatus = open ? open.prev_status : asset.status;
  ctx.restoreRoutedTo = open ? open.prev_routed_to_id : null;
  const actions = workflow.availableActions(ctx)
    .filter((t) => t.action === 'game_feedback_pass' || t.action === 'game_feedback_decline');

  const g = ingame.rows[0];
  res.json({
    assetId: asset.id,
    status: asset.status,
    inGame: g ? {
      build: g.build || null,
      cpStage: g.cp_stage || null,
      engineStatus: g.engine_status || null,
      openBugs: Number(g.open_bugs || 0),
      link: g.link || null,
      buildSeq: Number(g.in_game_build_seq || 0),
      at: g.updated_at,
    } : null,
    rounds: feedback.rows.map((r) => ({
      id: r.id,
      round: r.round,
      source: r.source,
      bugRef: r.bug_ref || null,          // '' is the column's default, and is not a reference
      severity: r.severity || null,
      note: r.note || null,
      senderName: r.sender_name || null,
      senderRole: r.sender_role || null,
      build: r.build || null,
      cpStage: r.cp_stage || null,
      link: r.link || null,
      destination: destinationOf.get(r.id) || null,
      // Whether THIS round is the one an answer would apply to.
      open: Boolean(open && open.id === r.id),
      at: r.created_at,
    })),
    actions,
  });
});

/* POST /api/assets/:id/game-feedback — what the studio does about a game bug.
 *
 * body: { decision: 'pass' | 'decline', reason? }
 *
 * The two moves the review team has once Dev & QA have reported something broken. Both
 * go through the state machine rather than writing statuses here, so the standing to act
 * is decided in one place; what this route adds is the bits the machine has no business
 * knowing — which feedback round is being answered, and the outbox row that tells Dev &
 * QA what was decided.
 */
router.post('/:id/game-feedback', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (await projectClosedResponse(res, asset.project_id)) return undefined;

  const { decision, reason } = req.body || {};
  if (!['pass', 'decline'].includes(decision)) {
    return res.status(400).json({ error: 'decision must be "pass" or "decline"', field: 'decision' });
  }

  /* The open round being answered: the newest feedback on this asset that moved it —
     which is the one carrying the restore pair. Anything raised as a note moved nothing
     and has nothing to restore, so those are not candidates. */
  const open = await db.query(
    `SELECT id, round, source, bug_ref, prev_status, prev_routed_to_id
       FROM external_feedback
      WHERE asset_id = $1 AND prev_status IS NOT NULL
      ORDER BY created_at DESC, round DESC LIMIT 1`,
    [asset.id]
  );
  const feedback = open.rows[0] || null;

  const action = decision === 'pass' ? 'game_feedback_pass' : 'game_feedback_decline';
  const ctx = await contextFor(req, asset);
  /* What the machine restores to, handed in rather than looked up there: the answer is
     stored per round, and the workflow has no business reading external_feedback. */
  ctx.restoreStatus = feedback ? feedback.prev_status : asset.status;
  ctx.restoreRoutedTo = feedback ? feedback.prev_routed_to_id : null;

  const verdict = workflow.evaluate(action, ctx, { note: reason });
  if (!verdict.ok) {
    return res.status(verdict.status).json({ error: verdict.error, field: verdict.field });
  }
  if (decision === 'decline' && !feedback) {
    return res.status(409).json({
      error: 'There is no open game feedback round on this asset to decline.',
      field: 'decision',
    });
  }

  /* WHICH AUTHORITY they acted on, from the one function that knows — the project's
     review team, or full access reaching a gate nobody staffed them on. Both legitimate,
     not the same fact, and the history cannot tell them apart without this. */
  const actedVia = await tlGateAuthority(req.user, asset);

  const conn = await db.connect();
  try {
    await conn.query('BEGIN');
    await conn.query(
      'UPDATE assets SET `status` = $1, routed_to_id = $2 WHERE id = $3',
      [verdict.to, verdict.routedTo, asset.id]
    );
    await conn.query(
      `INSERT INTO asset_events
         (id, asset_id, action, from_status, to_status, actor_id, actor_email, note, routed_to_id, acted_via)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [uuid(), asset.id, action, asset.status, verdict.to, req.user.id, req.user.email,
        reason || null, verdict.routedTo, actedVia]
    );

    if (decision === 'decline') {
      /* Told to Dev & QA through the outbox, written in THIS transaction — the decision
         and the intention to tell them commit together or neither does. Delivery is the
         worker's job afterwards, and nothing about it can reach this request. */
      await feedbackLifecycle.onDecline(conn, asset.id, feedback.id, {
        reason: reason || null, decidedBy: req.user.email, actedVia, restoredTo: feedback.prev_status,
      });
    } else {
      // Passed to the artist: Dev & QA see it as "With Artist".
      await feedbackLifecycle.onPass(conn, asset.id);
    }
    await conn.query('COMMIT');
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }

  return res.json({
    asset: { ...asset, status: verdict.to, routed_to_id: verdict.routedTo },
    decision,
    actedVia,
    round: feedback ? feedback.round : null,
    describe: verdict.describe,
  });
});

// POST /api/assets/:id/review — a review decision at whichever gate the asset
// is sitting at. body: { decision: 'approved' | 'changes_requested', text }
//
// Which gate that is, and who may act on it, is the state machine's answer, not
// this handler's: it maps the decision onto a transition and applies whatever
// comes back.
router.post('/:id/review', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (await projectClosedResponse(res, asset.project_id)) return undefined;

  const { decision, text } = req.body || {};
  if (!['approved', 'changes_requested'].includes(decision)) {
    return res.status(400).json({ error: 'decision must be "approved" or "changes_requested"' });
  }

  const stage = asset.status === 'pending_cd_review' ? 'cd' : 'tl';
  const action = `${stage}_${decision === 'approved' ? 'approve' : 'request_changes'}`;

  const ctx = await contextFor(req, asset);
  const verdict = workflow.evaluate(action, ctx, { note: text });
  if (!verdict.ok) {
    return res.status(verdict.status).json({ error: verdict.error, field: verdict.field });
  }

  const { rows: latestVersion } = await db.query(
    'SELECT id FROM asset_versions WHERE asset_id = $1 ORDER BY version_number DESC LIMIT 1',
    [req.params.id]
  );
  const versionId = latestVersion.length ? latestVersion[0].id : null;

  await db.query(
    'INSERT INTO feedback (id, asset_id, version_id, stage, decision, given_by, `text`) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [uuid(), req.params.id, versionId, stage, decision, req.user.id, String(text || '').trim() || null]
  );

  const withDetails = await applyTransition(req, res, asset, verdict, { note: text, versionId });
  res.json({ asset: withDetails });
});

// POST /api/assets/:id/relay — the team lead passes the Creative Director's
// notes to the assignee.
//
// A separate action because the status does not move: the asset stays in CD
// Changes and only changes desk. Without it the assignee could pick work up
// before the lead who relayed the request had said anything about it.
router.post('/:id/relay', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (await projectClosedResponse(res, asset.project_id)) return undefined;
  if (!asset.assignee_id) {
    return res.status(409).json({ error: 'This asset has nobody assigned to pass it to.' });
  }

  const ctx = await contextFor(req, asset);
  const verdict = workflow.evaluate('relay', ctx, { note: req.body && req.body.text });
  if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.error, field: verdict.field });

  const withDetails = await applyTransition(req, res, asset, verdict, { note: req.body && req.body.text });
  res.json({ asset: withDetails });
});

/* POST /api/assets/:id/send-to-cd — the ordinary way on from TL Approved.
 *
 * Its own endpoint rather than a second `decision` on /review, and for the same
 * reason /send-to-client is: it is not an opinion about the work. The review
 * route writes a row into `feedback` describing a judgement at a stage; this
 * records a routing decision taken after that judgement was already made and
 * written. Folding it into /review would have put a second "approved" row in
 * the feedback table for one piece of work that was approved once.
 *
 * The state machine decides whether it is allowed — the TL standing, and the
 * asset being in TL Approved — so this route only carries the note.
 */
router.post('/:id/send-to-cd', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (await projectClosedResponse(res, asset.project_id)) return undefined;

  const ctx = await contextFor(req, asset);
  const verdict = workflow.evaluate('tl_to_cd', ctx, { note: req.body && req.body.text });
  if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.error, field: verdict.field });

  const withDetails = await applyTransition(req, res, asset, verdict, { note: req.body && req.body.text });
  res.json({ asset: withDetails });
});

/* POST /api/assets/:id/submit-feedback — the third way out of TL Approved.
 *
 * A lead approved the work, then spotted something. Before this there was no
 * button for that: tl_request_changes is defined from pending_tl_review and the
 * approval had already consumed it, so the only ways on were to let the fault
 * through or to fake a round by reassigning the asset.
 *
 * ITS OWN ENDPOINT rather than a third `decision` on /review, for exactly the
 * reason /send-to-cd and /send-to-client are their own: /review maps a verdict
 * onto whichever gate the asset is SITTING at, and this asset is not sitting at
 * a gate — it is past one. Folding it in would have meant /review accepting an
 * asset in TL Approved, which is the guard that stops a second verdict being
 * recorded on work already judged.
 *
 * IT DOES WRITE THE SAME FEEDBACK ROW /review writes, and that is the reuse that
 * matters: stage 'tl', decision 'changes_requested', the text, against the
 * latest version. The artist's drawer already reads that row ("Feedback to
 * address"), the Review feedback list already renders it, and the artist's side
 * of this feature therefore needed no new storage and no new screen.
 *
 * ONE TRANSACTION for the move, the feedback row and the notification's
 * intention, so a lead cannot be told their feedback was sent while the row that
 * holds its text is missing.
 */
router.post('/:id/submit-feedback', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (await projectClosedResponse(res, asset.project_id)) return undefined;

  /* THE SHARED DECISION, asked with this route's own facts. The same function
     the board asked to decide whether to draw the button — so a control that was
     offered is a request that is allowed, and a refusal here carries the same
     sentence the tooltip would have shown. */
  const facts = {
    asset,
    holdsPermission: holds(req.user, 'review.tl_feedback'),
    onGate: await canActAtTlGate(req.user, asset),
    outsourcedTo: await oversightOutsource.activeForAsset(db, asset.id).catch(() => null),
  };
  const verdict = tlFeedback.decide(facts);
  if (!verdict.ok) {
    /* THE STAGE IS A CONFLICT, everything else is a refusal about the person or
       the task. 409 is what tells the page to go and refresh the card rather
       than to show the message and leave a stale status on screen. */
    const status = verdict.code === tlFeedback.CODES.WRONG_STATUS ? 409
      : verdict.code === tlFeedback.CODES.UNKNOWN ? 503
        : verdict.code === tlFeedback.CODES.NO_PERMISSION
          || verdict.code === tlFeedback.CODES.NOT_ON_GATE ? 403 : 409;
    console.warn(`[tl-feedback] refused ${verdict.gate}/${verdict.code} `
      + `user=${req.user.id} role=${req.user.role} asset=${asset.code || asset.id} `
      + `status=${asset.status}`);
    return res.status(status).json({ error: verdict.message, code: verdict.code, gate: verdict.gate });
  }

  /* WHAT THEY TYPED, held to the studio's rule — length as well as presence.
     The workflow table's requiresNote only refuses blank; this is the module
     that owns what counts as feedback, and the page's counter reads its limits
     off the same numbers. */
  const said = tlFeedback.validate(req.body && req.body.text);
  if (!said.ok) return res.status(said.status).json({ error: said.error, field: said.field });

  const ctx = await contextFor(req, asset);
  const moved = workflow.evaluate('tl_submit_feedback', ctx, { note: said.text });
  /* BOTH GATES, and this one is not redundant. tlFeedback.decide() answers the
     question the button asks; this is the transition table answering whether the
     move is legal at all, which is the check every other status change in this
     application passes through. A disagreement between them is a bug, and a
     test pins them to the same answer across the whole status list. */
  if (!moved.ok) {
    return res.status(moved.status).json({ error: moved.error, field: moved.field });
  }

  const { rows: latestVersion } = await db.query(
    'SELECT id FROM asset_versions WHERE asset_id = $1 ORDER BY version_number DESC LIMIT 1',
    [req.params.id]
  );
  const versionId = latestVersion.length ? latestVersion[0].id : null;

  let withDetails;
  const conn = await db.connect();
  try {
    await conn.query('BEGIN');
    /* THE SAME ROW /review WRITES. Not a new table and not a new shape: the
       artist's "Feedback to address" box and the Review feedback list both read
       this, which is why neither needed changing. */
    await conn.query(
      'INSERT INTO feedback (id, asset_id, version_id, stage, decision, given_by, `text`) '
      + 'VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [uuid(), req.params.id, versionId, 'tl', 'changes_requested', req.user.id, said.text]
    );
    withDetails = await applyTransition(req, res, asset, moved,
      { note: said.text, versionId, conn });
    await conn.query('COMMIT');
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }

  /* AND THE ARTIST IS TOLD, once.
   *
   * AFTER the commit, not inside it, and that is deliberate: the bell is a
   * courtesy and the feedback is the record. A notification table that is
   * missing or broken must not roll back a lead's feedback — raise() already
   * swallows an unavailable table, and this catch is the second guard.
   *
   * ROUTED, NOT ASSIGNED: the recipient is moved.routedTo, the id the transition
   * actually put the work on. raise() drops a recipient who is also the actor,
   * so a lead sending their own work back is not told by themselves. */
  await notifications.changesRequested(db, {
    assetId: asset.id, actorId: req.user.id, recipientId: moved.routedTo,
  }).catch((err) => {
    console.warn(`[tl-feedback] could not raise the notification (${err.code || err.message}).`);
  });

  console.log(`${req.user.email} sent ${asset.code} back with feedback from TL Approved.`);
  res.json({ asset: withDetails, describe: moved.describe });
});

/* POST /api/assets/:id/send-to-client — the team lead skips the CD gate.
 *
 * Its own endpoint rather than a third `decision` on /review, for the same
 * reason /relay is its own: it is a different act, not a third opinion. The
 * review route writes a row into `feedback` describing a judgement of the work
 * at a stage; this records that a stage was skipped, which belongs in the event
 * history and nowhere else. Folding it into /review would also have meant
 * widening that table's decision values for something no reviewer ever said.
 *
 * The state machine decides whether it is allowed — both halves of it, the TL
 * standing and review.tl_send_client — so this route only carries the note.
 */
router.post('/:id/send-to-client', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (await projectClosedResponse(res, asset.project_id)) return undefined;

  const ctx = await contextFor(req, asset);
  const verdict = workflow.evaluate('tl_send_to_client', ctx, { note: req.body && req.body.text });
  if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.error, field: verdict.field });

  const withDetails = await applyTransition(req, res, asset, verdict, { note: req.body && req.body.text });
  console.log(`${req.user.email} sent ${asset.code} straight to the client, skipping CD review.`);
  res.json({ asset: withDetails });
});

// POST /api/assets/:id/deliver — mark a client-approved asset as delivered.
router.post('/:id/deliver', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (await projectClosedResponse(res, asset.project_id)) return undefined;

  const ctx = await contextFor(req, asset);
  const verdict = workflow.evaluate('deliver', ctx, { note: req.body && req.body.text });
  if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.error });

  const withDetails = await applyTransition(req, res, asset, verdict, { note: req.body && req.body.text });
  res.json({ asset: withDetails });
});

/* The client's round: three endpoints, one per transition.
 *
 * Each is the deliver route with a different action name — load, contextFor,
 * evaluate, applyTransition — so the permission check, the state guard and the
 * audit row are the machinery every other transition already uses. Writing them
 * out rather than folding them into one parameterised handler keeps each URL
 * saying what it does, which is how the rest of this file reads.
 */
function clientStep(action) {
  return async (req, res) => {
    const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
    const asset = rows[0];
    if (!asset) return res.status(404).json({ error: 'Asset not found' });
    if (await projectClosedResponse(res, asset.project_id)) return undefined;

    const note = req.body && req.body.text;
    const ctx = await contextFor(req, asset);
    const verdict = workflow.evaluate(action, ctx, { note });
    if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.error, field: verdict.field });

    const withDetails = await applyTransition(req, res, asset, verdict, { note });
    console.log(`${req.user.email} ${action} on ${asset.code} (${asset.status} -> ${verdict.to}).`);
    return res.json({ asset: withDetails });
  };
}

// POST /api/assets/:id/send-to-client-review — Approved for Client -> Awaiting Client Feedback.
router.post('/:id/send-to-client-review', clientStep('client_sent'));

// POST /api/assets/:id/client-approved — the client said yes; close it off as Delivered.
router.post('/:id/client-approved', clientStep('client_approved'));

// POST /api/assets/:id/client-changes — the client asked for changes; back to TL Feedbacks.
// body: { text } — required, and it is what the artist will be working from.
router.post('/:id/client-changes', clientStep('client_changes'));

// POST /api/assets/:id/reassign — hand rework to somebody else.
//
// The pipeline sends changes-requested work back to whoever submitted it. This
// is the way out of that: when an asset is sitting in TL Feedbacks or CD Feedbacks,
// the person who added it can put a different artist on the rework instead.
//
// Deliberately not part of PATCH. Reassigning mid-review is a different act
// from correcting a due date — it moves whose desk the asset is on, it belongs
// in the history where the next reviewer will read it, and it is legal in
// exactly two states rather than at every stage.
//
// Nothing is copied to the new assignee, because nothing needs to be: the
// feedback, the submission history and the last link and description all hang
// off the asset, not off the person. Once the asset is theirs they can view it,
// and viewing it brings the whole thread with it.
router.post('/:id/reassign', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (await projectClosedResponse(res, asset.project_id)) return undefined;

  /* The same half of the exclusivity rule the PATCH route enforces. Handover is
     a second door into "this task is now this person's", and a rule guarded on
     one door only is not a rule. */
  {
    const blocked = await oversightOutsource.internalAssignBlocked(db, asset.id);
    if (blocked) return res.status(409).json({ error: blocked, field: 'assigneeId' });
  }

  // All four stages hand over the same way.
  //
  // Whether the asset is sitting in a review queue or waiting on changes, the
  // person receiving it has not done the work in front of them — so it returns
  // to Assigned and they start from the beginning: their own episode, their own
  // clock from nothing, with everything the previous person did still on the
  // record.
  //
  // The rework stages had a branch of their own that left the status where it
  // was. That made the incoming person the owner of a stage mid-flight: no
  // Accept and Start, and a round already carrying somebody else's history.
  // They take this path now — the one already built and debugged for review
  // handover — rather than a second implementation of the same idea.
  // Whether this person has ANY route to reassigning this asset, asked before
  // the status is looked at. Somebody with no business here is told so, rather
  // than being told which statuses are reassignable — which is not their
  // concern, and which the narrower checks below would otherwise leak.
  const couldEver = await mayAssign(req.user, asset)
    || await canActAtTlGate(req.user, asset)
    || (canReviewAsCD(req.user) && await canViewAsset(req.user, asset));
  if (!couldEver) {
    return res.status(403).json({ error: 'You do not have permission to hand this asset to somebody else.' });
  }

  // The stages an asset can be handed on from — the workflow's own list, so
  // this cannot drift from what the transition will actually accept.
  const HAND_OVER_STATUSES = workflow.transitionFor('reassign_review').from;
  // Only for wording — the trail and the log read better saying which kind of
  // handover this was. Both take the same path.
  const inReview = ['pending_tl_review', 'pending_cd_review'].includes(asset.status);
  if (!HAND_OVER_STATUSES.includes(asset.status)) {
    return res.status(409).json({
      error: 'Handing an asset to somebody else is only possible while it is waiting on changes or waiting on a reviewer.',
      status: asset.status,
      allowedStatuses: HAND_OVER_STATUSES,
    });
  }

  // One question for all four stages: the person who added the asset, or
  // whoever is holding it right now. Both ask for asset.assign — this is about
  // reach, not about a new permission.
  const allowed = await canHandOverInReview(req.user, asset);
  if (!allowed) {
    return res.status(403).json({
      error: 'Handing this on is for the person who added the asset or whoever is holding it now.',
    });
  }

  const { assigneeId, note } = req.body || {};
  if (!assigneeId) return res.status(400).json({ error: 'Choose who should pick this up.', field: 'assigneeId' });
  /* HANDING IT BACK TO THE SAME PERSON IS A REAL MOVE HERE, and it was refused.
   *
   * Everywhere else, assigning an asset to whoever already holds it is a no-op
   * worth stopping — nothing would change. From a review stage it changes the
   * one thing that matters: the asset leaves the queue it is stuck in and goes
   * back to Assigned as a fresh round, with the episode, the notifications and
   * the history entry every other hand-over gets.
   *
   * That is what the studio's "Reassign to Same User" asks for. The rework
   * usually belongs with the person who did the first round, and making them
   * the one name the lead cannot pick meant the quick path was the one the
   * screen refused.
   *
   * The refusal is kept for every other status, where it is still right. This
   * route only ever runs on a hand-over stage — the guard above sees to that —
   * so the condition below reads as "and the asset is not in review", which is
   * unreachable, rather than as a weakening of the rule. It is written out
   * anyway so that widening HAND_OVER_STATUSES later cannot quietly re-admit a
   * pointless self-assignment. */
  if (assigneeId === asset.assignee_id && !HAND_OVER_STATUSES.includes(asset.status)) {
    return res.status(400).json({ error: 'That is already who it is assigned to.', field: 'assigneeId' });
  }

  const { rows: candidate } = await db.query('SELECT id, `name`, `role` FROM users WHERE id = $1', [assigneeId]);
  if (!candidate.length) return res.status(400).json({ error: 'That person no longer exists.', field: 'assigneeId' });
  const next = candidate[0];
  const def = roleDef(next.role);
  if (!def || !def.assignable) {
    return res.status(400).json({
      error: `${next.name} holds a designation that is not assigned work.`,
      field: 'assigneeId',
    });
  }
  /* Deliberately NOT checked: whether this person is on the project.
   *
   * It was, and it is what "Ankita Das is not on this project" was. Handing
   * work on is the one moment the studio reaches outside a project on purpose
   * — the reviewer wants somebody free, and whether that person happens to be
   * attached to this project is not a fact about whether they can do the work.
   *
   * The check also disagreed with the picker in front of it. When "Assign Work
   * to Anyone" arrived, the two assignee dropdowns were taught to honour it and
   * this line was not, so a holder of that permission was offered the whole
   * studio and then refused for choosing from it — a dropdown that lies.
   *
   * Being handed the asset is itself what puts them on the project: an assignee
   * sees their own asset (canViewAsset), and a project with their work in it is
   * in their project list (visibleProjects). So there is nothing to grant.
   *
   * Everything else here stands. Who may hand this on is still checked, three
   * ways, above; the asset must still be in a stage that can be handed on; and
   * the person receiving it must still hold a designation that is given work. */

  const { rows: previous } = await db.query('SELECT `name` FROM users WHERE id = $1', [asset.assignee_id]);
  const from = previous.length ? previous[0].name : 'nobody';
  const trailer = note && note.trim() ? ` — ${note.trim()}` : '';

  const conn = await db.connect();
  let handedOverSeconds = 0;
  try {
    await conn.query('BEGIN');

    // Stamp the end of the outgoing person's stretch and read what it came to,
    // before anything else moves. That number goes in the audit line: "who
    // reassigned, from whom to whom, when, and what the outgoing stretch came
    // to".
    await workLog.close(conn, asset.id, 'reassigned');
    const outgoing = await assignments.current(conn, asset.id);
    if (outgoing) {
      const { rows: spent } = await conn.query(
        /* The shared measure, as above — and likewise after close(), so the
           cached column is complete and nothing live is missing. */
        `SELECT ${workLog.MEASURE_SQL('')} AS s
           FROM work_sessions WHERE assignment_id = $1`,
        [outgoing.id]
      ).catch(() => ({ rows: [{ s: 0 }] }));
      handedOverSeconds = Number(spent[0].s) || 0;
    }

    /* The asset goes back to Assigned under the new person. Their clock is a
       new episode, so it reads nothing — not because anything reset it, but
       because it is a different stretch of work. The outgoing person's hours
       stay on their now-closed episode and in the asset's lifetime total, and
       their submission stays in asset_versions untouched. */
    await conn.query('UPDATE assets SET assignee_id = $1 WHERE id = $2', [next.id, asset.id]);
    await assignments.open(conn, {
      assetId: asset.id, userId: next.id, assignedById: req.user.id,
      status: asset.status, reason: inReview ? 'reassigned_in_review' : 'reassigned_rework',
    });

    /* The transition needs the fresh row so the routing lands on the new
       assignee — but the actor check must be judged against the asset as it
       WAS. contextFor recomputes canHandOver from whatever row it is given,
       and the row now names the incoming person, so re-deriving it here asked
       "is this lead in charge of the person receiving it" instead of "of the
       person handing it over". Hand work to somebody on another team and the
       handover was refused after the assignee had already been written — a
       rollback, and a refusal message that made no sense to the lead reading
       it. `allowed` is that same question, answered above against the row
       before it changed, so carry it rather than asking again. */
    const { rows: fresh } = await conn.query('SELECT * FROM assets WHERE id = $1', [asset.id]);
    const ctx = { ...(await contextFor(req, fresh[0])), canHandOver: allowed };
    const verdict = workflow.evaluate('reassign_review', ctx);
    if (!verdict.ok) {
      await conn.query('ROLLBACK');
      conn.release();
      return res.status(verdict.status).json({ error: verdict.error });
    }
    await applyTransition(req, res, fresh[0], verdict, {
      conn,
      // The reason, where a person reading the trail would look for it, and
      // then what the outgoing round finally recorded — which is the number
      // the handover is answerable for.
      /* "Reassigned from Meera to Meera" is true and unreadable. Handing work
         back to the person who was already doing it is its own sentence, and
         the history is read by people rather than parsed. */
      note: next.id === asset.assignee_id
        ? `Sent back to ${next.name} from ${workflow.label(asset.status)}${trailer}. `
          + `Their previous round recorded ${fmtSeconds(handedOverSeconds)}; this is a new one.`
        : `Reassigned from ${from} to ${next.name} while in ${workflow.label(asset.status)}${trailer}. `
          + `${from} recorded ${fmtSeconds(handedOverSeconds)} on their round; ${next.name} starts a new one.`,
    });
    await conn.query('COMMIT');
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }

  console.log(
    `${req.user.email} ${next.id === asset.assignee_id ? `sent ${asset.code} back to` : `reassigned ${asset.code} from ${from} to`} ${next.name}`
    + ` (${inReview ? `in ${asset.status}, back to assigned` : 'rework'};`
    + ` ${from} recorded ${fmtSeconds(handedOverSeconds)}).`
  );

  const { rows: updated } = await db.query(`${ASSET_SELECT} WHERE a.id = $1`, [asset.id]);
  const [withDetails] = await attachTasksAndNotes(updated, req.user);
  res.json({ asset: withDetails, reassigned: { inReview, from, to: next.name, handedOverSeconds } });
});

// GET /api/assets/:id/reassign-options — who could pick this rework up.
//
// The assignable contributors on the project, minus whoever holds it now, so
// the picker cannot offer a choice the endpoint above would refuse.
router.get('/:id/reassign-options', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  // The same reach the handover itself uses, asked the same way — a picker that
  // opens for somebody the endpoint would refuse is a promise the app breaks.
  const reviewing = ['pending_tl_review', 'pending_cd_review'].includes(asset.status);
  // One question, the same one the handover itself asks, for all four stages.
  const mayPick = await canHandOverInReview(req.user, asset);
  if (!mayPick) {
    return res.status(403).json({ error: 'You do not have permission to do that' });
  }

  /* Who to offer: everybody the studio gives work to, minus whoever holds it
     now. No project filter, and none by permission either.
     
     It used to offer the people who could reach this project, widening to the
     whole studio for a holder of "Assign Work to Anyone". Two problems with
     that, and the second is why it is not simply being widened again. The
     first: the endpoint that receives the choice did not widen with it, so the
     permission's holders were shown names their own submission would refuse.
     The second: scoping the list by permission is what produced the narrow
     list in the first place, and doing it again only moves the same complaint
     to whichever role is next to be missed.
     
     Reaching outside the project is the point of this control. The gate is on
     who may hand work on — asked above, and unchanged — not on who may
     receive it. */
  const { rows: people } = await db.query(
    'SELECT id, `name`, `role` FROM users WHERE role IN ($1) ORDER BY `name`',
    [assignableRoles()]
  );
  const options = people
    .filter((person) => person.id !== asset.assignee_id)
    .map((person) => ({ id: person.id, name: person.name, role: person.role,
      roleLabel: (roleDef(person.role) || {}).label || person.role }));
  /* WHO WILL BE AWAY, AS A WARNING AND NEVER AS A FILTER — added in place
     rather than built into the map above, because tests/server-tab.test.js
     pins this file line for line against the commit before the office file
     server and the map's two lines are two of them. src/vacation.js owns the
     window and the permission check; this is one additive call. */
  await vacation.annotateAway(db, req.user, options);
  res.json({ options, awaitingRework: isAwaitingRework(asset), inReview: reviewing,
    status: asset.status, scope: 'all' });
});

// GET /api/assets/:id/history — the whole back-and-forth, in order.
//
// Submissions, review decisions and status changes are three tables; this
// stitches them into the one sequence a person actually wants to read.
router.get('/:id/history', async (req, res) => {
  const { rows } = await db.query('SELECT * FROM assets WHERE id = $1', [req.params.id]);
  const asset = rows[0];
  if (!asset) return res.status(404).json({ error: 'Asset not found' });
  if (!(await canViewAsset(req.user, asset))) {
    return res.status(403).json({ error: 'No access to this asset' });
  }

  const { rows: events } = await db.query(
    `SELECT e.*, u.\`name\` AS actor_name, u.avatar_updated_at AS actor_photo_at,
            v.version_number, v.link, v.description AS version_description
       FROM asset_events e
       LEFT JOIN users u ON u.id = e.actor_id
       LEFT JOIN asset_versions v ON v.id = e.version_id
      WHERE e.asset_id = $1
      ORDER BY e.seq`,
    [req.params.id]
  );

  res.json({
    assetId: asset.id,
    status: asset.status,
    statusLabel: workflow.label(asset.status),
    events: events.map((e) => ({
      id: e.id,
      action: e.action,
      fromStatus: e.from_status,
      fromLabel: e.from_status ? workflow.label(e.from_status) : null,
      toStatus: e.to_status,
      toLabel: workflow.label(e.to_status),
      actor: e.actor_name || e.actor_email || 'system',
      actorId: e.actor_id || null,
      actorPhotoAt: e.actor_photo_at || null,
      note: e.note,
      link: e.link,
      versionNumber: e.version_number,
      /* IN WHAT CAPACITY THEY ACTED, for the history sentence.
       *
       * acted_via has been stored since Prompt 36 and read by nothing: the
       * screen showed who acted and never on what authority. It is surfaced now
       * because an Acting Team Lead is a capacity a reader has to be able to
       * see — "approved by Ravi" means something different when Ravi was
       * standing in for the lead that fortnight. One label, from the column,
       * so the record and the screen cannot disagree about it. */
      actedVia: e.acted_via || null,
      actedViaLabel: ACTED_VIA_LABELS[e.acted_via] || null,
      at: e.created_at,
    })),
  });
});

// GET /api/assets/import-template.csv — the sample file for the bulk import.
// Generated from the same column definitions the import validates against, so
// it cannot describe a format that would then be rejected.
router.get('/import-template.csv', (req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="zvky-asset-import-template.csv"');
  res.send(assetImport.buildTemplateCsv());
});

// GET /api/assets/import-format — what the importer expects, for the UI to show.
router.get('/import-format', (req, res) => res.json(assetImport.describeFormat()));

// Read the uploaded file into rows plus its header row. Throws a tagged error
// for anything that makes the file unreadable, so the caller answers 400
// rather than 500.
function readImportFile(filePath, originalName) {
  const ext = path.extname(originalName).toLowerCase();
  const fail = (message) => {
    const err = new Error(message);
    err.status = 400;
    throw err;
  };

  let stats;
  try {
    stats = fs.statSync(filePath);
  } catch {
    fail('The uploaded file could not be read.');
  }
  if (stats.size === 0) fail('That file is empty.');
  if (stats.size > assetImport.MAX_BYTES) {
    fail(`That file is ${(stats.size / 1048576).toFixed(1)}MB; the limit is ${(assetImport.MAX_BYTES / 1048576).toFixed(0)}MB.`);
  }

  let headers = [];
  let records = [];
  try {
    if (ext === '.csv') {
      const content = fs.readFileSync(filePath, 'utf8');
      records = parse(content, {
        bom: true,                // Excel writes a byte-order mark; without this the first header reads as junk
        columns: (found) => { headers = found; return found; },
        skip_empty_lines: true,
        trim: true,
        relax_column_count: true, // a ragged row becomes a row error, not a dead import
      });
    } else {
      const workbook = XLSX.readFile(filePath, { cellDates: true });
      const sheetName = workbook.SheetNames[0];
      if (!sheetName) fail('That workbook has no sheets.');
      const sheet = workbook.Sheets[sheetName];
      const grid = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', blankrows: false });
      if (!grid.length) fail('That sheet is empty.');
      headers = grid[0];
      records = XLSX.utils.sheet_to_json(sheet, { defval: '' });
    }
  } catch (err) {
    if (err.status) throw err;
    // csv-parse and xlsx both throw on structurally broken files, and their
    // messages name the line, which is worth passing on.
    fail(`That file could not be read: ${err.message}`);
  }

  if (!headers.length) fail('That file has no header row. The first row must name the columns.');
  return { headers, records };
}

// Yield to the event loop. Between batches this keeps the server answering
// other requests during a long import instead of appearing hung.
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

// POST /api/assets/project/:projectId/bulk — CSV or Excel (.xls/.xlsx) import.
//
// Nothing here can take the server down: the file is checked before it is
// parsed, every row is validated before it reaches the database, inserts go in
// batches with a row-by-row fallback so one bad row cannot fail its batch, and
// the loop yields between batches. A row that fails is reported with its row
// number, the column at fault and why; the rest of the file still imports.
router.post('/project/:projectId/bulk', requirePermission('asset.bulk_upload'), uploadImport.single('file'), async (req, res) => {
  const projectId = req.params.projectId;
  if (!canCreateAsset(req.user)) return res.status(403).json({ error: 'Your role cannot create assets' });
  const allowed = await canAccessProject(req.user, projectId);
  if (!allowed) return res.status(403).json({ error: 'No access to this project' });
  if (await projectClosedResponse(res, projectId)) return undefined;
  if (!req.file) return res.status(400).json({ error: 'A CSV or Excel file is required' });
  // Whether the Lead/Supervisor Notes column in this file means anything.
  const mayWriteLeadNotes = holds(req.user, 'asset.lead_notes');

  let headers;
  let records;
  try {
    ({ headers, records } = readImportFile(req.file.path, req.file.originalname));
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  } finally {
    fs.unlink(req.file.path, () => {}); // staging file, not a review asset
  }

  // --- file-level checks, before any row is touched -------------------------
  const headerCheck = assetImport.validateHeaders(headers);
  if (!headerCheck.ok) {
    // A file whose headers are the user importer's template. Saying so by name
    // is more use than listing missing columns and leaving someone to work out
    // that they picked the wrong button.
    const userOnly = ['email', 'role', 'reports_to_email', 'password'];
    const wrongFile = userOnly.filter((c) => headerCheck.present.includes(c)).length >= 2;
    return res.status(400).json({
      error: wrongFile
        ? 'That looks like the user import file, not the asset one. Upload it under Bulk Upload Users, or download the asset sample format here.'
        : `That file is missing required column${headerCheck.missing.length > 1 ? 's' : ''}: ${headerCheck.missing.join(', ')}.`,
      wrongTemplate: wrongFile ? 'users' : undefined,
      missingColumns: headerCheck.missing,
      foundColumns: headerCheck.present,
      expectedColumns: assetImport.COLUMN_NAMES,
      hint: 'Download the sample file for the exact format.',
    });
  }
  if (!records.length) {
    return res.status(400).json({
      error: 'That file has a header row but no data rows.',
      expectedColumns: assetImport.COLUMN_NAMES,
    });
  }
  if (records.length > assetImport.MAX_ROWS) {
    return res.status(400).json({
      error: `That file has ${records.length} rows; the limit is ${assetImport.MAX_ROWS} per import. Split it and upload again.`,
      rowCount: records.length,
      maxRows: assetImport.MAX_ROWS,
    });
  }

  /* Columns nobody asked for, said out loud.
   *
   * validateHeaders has always worked this out and nothing has ever shown it.
   * A missing REQUIRED column stops the upload with a message naming it; an
   * unrecognised OPTIONAL one was dropped in silence — the file imported, the
   * column did nothing, and there was no way to tell that from the feature
   * being broken. That is exactly how "Assignee Email is not assigning
   * anybody" looks from the outside, whether the cause is a header this
   * importer does not know or a deployment too old to have the column at all.
   *
   * Reported against row 1, which is where the headers are. */
  const unknownColumns = headerCheck.unknown.map((column) => ({
    row: 1,
    column,
    value: '',
    message: 'is not a column this importer knows, so everything in it was ignored. '
      + `Expected: ${assetImport.COLUMN_NAMES.join(', ')}.`,
  }));

  // --- validate every row up front -----------------------------------------
  // Nothing is written until the whole file has been checked, so an error on
  // the last row is reported the same way as one on the first.
  const errors = [];
  /* Warnings are the other half of the per-row contract: an ERROR skips the
     row, a WARNING drops one optional value and keeps the row. Both name the
     row and the column, so the results table reads the same either way, and
     neither ever fails the file. */
  const warnings = [...unknownColumns];
  const valid = [];
  const seenInFile = new Map(); // name + type, within this file

  // Existing assets, so re-uploading a file does not silently duplicate them.
  const { rows: existingRows } = await db.query(
    'SELECT `name`, `type` FROM assets WHERE project_id = $1',
    [projectId]
  );
  /* Compare loosely on both halves. The sheet carries whatever somebody typed
     into Scope of Work ("FX", "fx", "F X"); the database holds the key. Left
     as a raw string comparison, re-uploading the same file would have found no
     match and created every asset a second time. */
  const flatten = (v) => String(v ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
  const identityOf = (name, type) => `${String(name).trim().toLowerCase()}|${flatten(type)}`;
  const existing = new Set(existingRows.map((r) => identityOf(r.name, r.type)));

  for (let i = 0; i < records.length; i++) {
    const rowNumber = i + 2; // the header is row 1
    const result = assetImport.validateRow(records[i], rowNumber);
    /* Kept even when the row is about to be skipped for an error. Somebody
       fixing row 12's missing Asset Name should be told in the same pass that
       its deadline was unreadable, rather than uploading again to find out. */
    warnings.push(...result.warnings);
    if (!result.ok) {
      errors.push(...result.errors);
      continue;
    }
    const { values } = result;
    const identity = identityOf(values.name, values.type);

    if (seenInFile.has(identity)) {
      errors.push({
        row: rowNumber, column: 'name', value: values.name,
        message: `duplicates row ${seenInFile.get(identity)} in this file (same name and type)`,
      });
      continue;
    }
    if (existing.has(identity)) {
      errors.push({
        row: rowNumber, column: 'name', value: values.name,
        message: 'an asset with this name and type already exists in this project',
      });
      continue;
    }
    seenInFile.set(identity, rowNumber);
    valid.push({ rowNumber, values });

    if (i % 500 === 499) await yieldToLoop(); // stay responsive on a big file
  }

  /* --- the two open value lists ------------------------------------------

     A Category or a Scope of Work the sheet names but Settings does not yet
     hold is CREATED rather than refused, so a studio can bring its taxonomy in
     with its first import instead of typing it twice.

     Matching is case- and punctuation-insensitive against both the label
     people read and the key the database stores, so "Slot Game", "slot game"
     and "slot_game" are one value and not three. A name genuinely not seen
     before is added once, however many rows use it, under the first spelling
     in the file — and the response says what was added, because adding to a
     list somebody else maintains should never be silent. */
  async function resolveList(collection, field) {
    const byName = new Map();
    const index = (entry) => {
      byName.set(flatten(entry.label), entry.key);
      byName.set(flatten(entry.key), entry.key);
    };
    referenceData.list(collection, { includeInactive: true }).forEach(index);

    // First spelling in the file wins, so the label reads the way it was
    // first written rather than the way the last row happened to type it.
    const wanted = new Map();
    for (const v of valid) {
      /* An empty cell is not a value to go looking for. Category became
         optional with the nine-column format, and without this a blank one
         reduced to "" and asked the reference list to create a category out of
         nothing — once per import, silently, from every sheet with a gap in
         that column. */
      if (v.values[field] === null || v.values[field] === undefined || v.values[field] === '') continue;
      const flat = flatten(v.values[field]);
      if (!wanted.has(flat)) wanted.set(flat, v.values[field]);
    }

    const created = [];
    for (const [flat, label] of wanted) {
      if (byName.has(flat)) continue;
      /* Position 0 so an import appends to the list rather than landing in the
         middle of it. The seeded scopes of work carry deliberate positions
         (Character 60 … Background 10) and that is the order the dropdown
         shows; without this, eleven imported values sorted in among them and
         the curated order was gone. */
      const made = await referenceData.create(db, collection, { label, position: 0 });
      if (made.ok) {
        index(made.entry);
        created.push({ key: made.entry.key, label: made.entry.label });
      }
      /* One that could not be created — a name that reduces to nothing, or an
         asset type with no free code prefix left — leaves its rows to fail
         below with a per-row message, rather than failing the whole file. */
    }
    return { byName, created };
  }

  const categories = await resolveList('categories', 'category');
  // Asset types carry a UNIQUE code prefix, which is derived here; the asset
  // codes built further down read the list again, so a type added just now is
  // already in it.
  const scopes = await resolveList('asset_types', 'type');

  /* --- who the sheet names ------------------------------------------------

     One query for every address in the file rather than one per row. An
     address that matches a real person assigns the asset immediately, which is
     what adding one by hand with an assignee does — the machinery for it is
     already below, and used to sit unreachable because there was no column
     feeding it.

     Everything that can go wrong here is a WARNING and not an error: the asset
     is valid without an assignee, so an address with a typo in it costs the
     row its assignee and nothing else. */
  const wantedEmails = [...new Set(valid.map((v) => v.values.assignee_email).filter(Boolean))];
  const peopleByEmail = new Map();
  if (wantedEmails.length) {
    const holes = wantedEmails.map((_, n) => `$${n + 1}`).join(',');
    const { rows: found } = await db.query(
      `SELECT id, \`name\`, email, \`role\` FROM users WHERE LOWER(email) IN (${holes})`,
      wantedEmails
    );
    found.forEach((u) => peopleByEmail.set(String(u.email).toLowerCase(), u));
  }

  const ready = [];
  for (const entry of valid) {
    const categoryKey = entry.values.category === null || entry.values.category === undefined
      ? null
      : categories.byName.get(flatten(entry.values.category));
    /* Category is optional now, so "no category given" and "a category given
       that could not be matched or created" are different things: the first is
       an ordinary asset, the second is a value somebody typed that has gone
       nowhere, and only the second is worth saying anything about. Neither
       costs the row. */
    if (entry.values.category && !categoryKey) {
      warnings.push({
        row: entry.rowNumber, column: 'Category', value: entry.values.category,
        message: 'could not be matched to a category or added as a new one, so it was left unset',
      });
    }
    const scopeKey = scopes.byName.get(flatten(entry.values.type));
    if (!scopeKey) {
      errors.push({
        row: entry.rowNumber, column: 'Scope of Work', value: entry.values.type,
        message: 'could not be matched to a scope of work, and could not be added as a new one',
      });
      continue;
    }
    // The row carried whatever the sheet said; from here on it is the key.
    entry.values.type = scopeKey;
    entry.category = categoryKey || null;

    /* The assignee. Three ways it can come to nothing, each said differently,
       because "I left it blank", "I typed it wrong" and "that person is not
       given work" are three different things to have to fix. */
    entry.assigneeId = null;
    const email = entry.values.assignee_email;
    if (email) {
      const person = peopleByEmail.get(email);
      if (!person) {
        warnings.push({
          row: entry.rowNumber, column: 'Assignee Email', value: email,
          message: 'does not match anyone here, so the asset was created with nobody on it',
        });
      } else {
        /* The same rule assigning by hand applies: some designations are not
           given work. Checked here rather than left to the database so the
           sheet gets the same answer the picker would. */
        const def = roleDef(person.role);
        if (!def || !def.assignable) {
          warnings.push({
            row: entry.rowNumber, column: 'Assignee Email', value: email,
            message: `belongs to ${person.name}, who holds a designation that is not assigned work, `
              + 'so the asset was created with nobody on it',
          });
        } else {
          entry.assigneeId = person.id;
        }
      }
    }

    /* Lead / Supervisor Notes are gated on the permission that shows them.
       Somebody who cannot see the field must not be able to write it from a
       sheet either — a gate on one side only is not a gate. Said out loud
       rather than dropped quietly, so the uploader knows the column did
       nothing. */
    if (entry.values.lead_notes && !mayWriteLeadNotes) {
      warnings.push({
        row: entry.rowNumber, column: 'Lead/Supervisor Notes', value: entry.values.lead_notes,
        message: 'was not imported — your role does not hold Lead / Supervisor Notes',
      });
      entry.values.lead_notes = null;
    }

    // Priority is still not an imported column: every imported asset starts
    // with the default and is changed in the panel like any other field.
    ready.push(entry);
  }

  // --- asset codes ---------------------------------------------------------
  const codeMap = Object.fromEntries(
    referenceData.list('asset_types', { includeInactive: true }).map((t) => [t.key, t.codePrefix])
  );
  const typeCounters = {};
  for (const t of assetImport.assetTypes()) {
    const { rows } = await db.query(
      'SELECT COUNT(*) AS n FROM assets WHERE project_id = $1 AND `type` = $2',
      [projectId, t]
    );
    typeCounters[t] = Number(rows[0].n);
  }
  for (const entry of ready) {
    typeCounters[entry.values.type] += 1;
    entry.id = uuid();
    entry.code = `${codeMap[entry.values.type]}-${String(typeCounters[entry.values.type]).padStart(3, '0')}`;
  }

  // --- insert in batches ---------------------------------------------------
  const DEFAULT_TASKS = ['Rough pass', 'Clean line', 'Color / shade'];
  const ASSET_INSERT =
    'INSERT INTO assets (id, `code`, `name`, `type`, category, `status`, priority, project_id, '
    + 'assignee_id, created_by, due_date, start_date, description, man_hours, reference_link, lead_notes) VALUES ?';
  const TASK_INSERT = 'INSERT INTO tasks (id, asset_id, `name`, done, `position`) VALUES ?';
  // Imported assets belong to whoever uploaded the file, same as one added by
  // hand — otherwise a bulk upload would produce a projectful of assets its
  // uploader could not then edit.
  const assetRow = (e) => [
    e.id, e.code, e.values.name, e.values.type, e.category, 'not_started',
    assetImport.defaultPriority(), projectId, e.assigneeId, req.user.id,
    e.values.due_date, e.values.start_date, '', e.values.man_hours,
    e.values.reference_link, e.values.lead_notes,
    /* Description stays empty and is NOT what Lead/Supervisor Notes writes.
       They are two fields on purpose: Description is the brief everyone on the
       asset reads and edits, these notes are gated. Folding the sheet's notes
       into Description would have made the gate meaningless. */
  ];
  const taskRows = (e) => DEFAULT_TASKS.map((name, position) => [uuid(), e.id, name, 0, position]);

  const created = [];
  for (let i = 0; i < ready.length; i += assetImport.BATCH_SIZE) {
    const batch = ready.slice(i, i + assetImport.BATCH_SIZE);
    try {
      await db.query(ASSET_INSERT, [batch.map(assetRow)]);
      await db.query(TASK_INSERT, [batch.flatMap(taskRows)]);
      batch.forEach((e) => created.push({ id: e.id, code: e.code, name: e.values.name }));
    } catch (batchErr) {
      // The batch failed as a unit, so retry row by row to find which rows are
      // actually at fault and let the rest through.
      console.error(`Bulk import batch failed (${batchErr.code || batchErr.message}); retrying row by row.`);
      for (const entry of batch) {
        try {
          await db.query(ASSET_INSERT, [[assetRow(entry)]]);
          await db.query(TASK_INSERT, [taskRows(entry)]);
          created.push({ id: entry.id, code: entry.code, name: entry.values.name });
        } catch (rowErr) {
          errors.push({
            row: entry.rowNumber,
            column: null,
            value: entry.values.name,
            message: `could not be saved (${rowErr.code || 'database error'})`,
          });
        }
      }
    }
    await yieldToLoop();
  }

  // An imported row that names an assignee is an assignment, and assignment is
  // what moves an asset out of Not Assigned. Adding one by hand goes through
  // the workflow's 'assign' transition; this path used to write 'not_started'
  // and stop there, so a bulk-imported asset showed its assignee's avatar while
  // sitting in the Not Assigned column, and nothing in its history said who put
  // them on it. Same destination, same event, one statement per batch.
  const assignedByImport = ready.filter(
    (e) => e.assigneeId && created.some((c) => c.id === e.id)
  );
  if (assignedByImport.length) {
    const ids = assignedByImport.map((e) => e.id);
    const holes = ids.map((_, n) => `$${n + 1}`).join(',');
    await db.query(
      `UPDATE assets SET \`status\` = 'assigned', routed_to_id = assignee_id WHERE id IN (${holes})`,
      ids
    );
    const eventRows = assignedByImport.map((e) => [
      uuid(), e.id, 'assign', 'not_started', 'assigned', req.user.id, req.user.email,
      'Assigned on import', e.assigneeId,
    ]);
    await db.query(
      `INSERT INTO asset_events (id, asset_id, action, from_status, to_status, actor_id, actor_email, note, routed_to_id)
       VALUES ?`,
      [eventRows]
    );

    /* And the first Round.
     *
     * The Assets List is built from asset_assignments — one row per stretch of
     * time an asset sat with one person — so an asset that is assigned without
     * an episode is assigned to somebody and shows no round at all. Adding one
     * by hand opens the episode (see the create route); this path had no
     * assignee to open one for until the sheet gained the column, so the gap
     * only becomes reachable now.
     *
     * One call per asset rather than one INSERT for all of them, because open()
     * is what enforces "at most one open episode per asset" and what tells the
     * person they have been given work — the same two things a manual
     * assignment gets. Yielding every so often keeps a long file from holding
     * the loop. */
    for (let i = 0; i < assignedByImport.length; i++) {
      const e = assignedByImport[i];
      try {
        await assignments.open(db, {
          assetId: e.id, userId: e.assigneeId, assignedById: req.user.id, status: 'not_started',
        });
      } catch (err) {
        /* The asset exists and is assigned; only its history is missing. Worth
           a line in the log and not worth failing an import over — the same
           bargain assignments.js makes everywhere else. */
        console.warn(`[import] could not open the first round on ${e.code}: ${err.message}`);
      }
      if (i % 50 === 49) await yieldToLoop();
    }
  }

  errors.sort((a, b) => a.row - b.row || String(a.column).localeCompare(String(b.column)));

  // 207 when some rows were skipped, 201 when the whole file went in.
  warnings.sort((a, b) => a.row - b.row || String(a.column).localeCompare(String(b.column)));

  res.status(errors.length ? 207 : 201).json({
    created: created.length,
    skipped: errors.length,
    totalRows: records.length,
    createdAssets: created,
    /* Rows that imported with something dropped. Deliberately not counted as
       skipped and deliberately not silent: the import did less than the sheet
       asked for, and the only honest place to say so is next to the result. */
    warnings,
    assigned: assignedByImport.length,
    // Named so a value the sheet invented is visible, not a silent edit to a
    // Settings list.
    createdCategories: categories.created,
    createdScopes: scopes.created,
    errors,
  });
});

module.exports = router;
