/* WHICH ASSETS A PERSON MAY LOG TIME AGAINST, AND ON WHICH DAY (Prompt 81).
 *
 * ===========================================================================
 * THE BUG THIS MODULE EXISTS TO END.
 *
 * A user worked COL-002 Chicken_WILD_04 in Quantum Fortune, submitted it as
 * round 1, and the asset was handed to somebody else. His recorded time was
 * still there, the clock still knew about it — and he could no longer pick the
 * asset in Timesheet > Add a line, so the hours he had actually worked could
 * not be filed at all.
 *
 * Three separate mechanisms decided that, and all three keyed on WHO HOLDS IT
 * NOW rather than on who worked it:
 *
 *   the Asset dropdown      GET /api/assets/project/:id, the BOARD query,
 *                           narrowed to `assignee_id = you` for anybody who
 *                           does not see the whole project.
 *   the accepted-asset      permissions.canViewAsset(), which for a
 *   rule on POST / PATCH    contributor is also "assigned to you".
 *   the project dropdown    permissions.visibleProjects(), whose 'own_work'
 *                           scope is "assets you are assigned" OR
 *                           project_members — so when the asset went, the
 *                           project went with it.
 *
 * None of them asked the only question a timesheet cares about: DID THIS PERSON
 * RECORD TIME ON IT ON THIS DAY.
 *
 * ===========================================================================
 * ONE FUNCTION, AND WHY THE SERVER ASKS IT THE EXPENSIVE WAY.
 *
 * mayLogAgainst() does not re-implement the rule as a cheaper per-asset test.
 * It builds the offered list for that project and that day and asks whether the
 * asset is in it. That costs one extra query on save and buys something no pair
 * of parallel implementations can: the dropdown and the server cannot disagree,
 * because they are the same call. The previous rule and the previous dropdown
 * were two expressions of "assigned to you" that drifted — the board's query
 * had already been wrong twice for leads before this — and this change would
 * have made a third opportunity.
 *
 * ===========================================================================
 * IT WIDENS NOTHING OUTSIDE THE TIME SHEET, and that is structural rather than
 * careful: nothing here is wired into the board route, the asset list, the
 * asset detail routes or permissions.canViewAsset. The Time Sheet asks its own
 * endpoints — GET /api/timesheets/assets and /api/timesheets/projects — and
 * those are the only callers. An asset that is selectable in somebody's
 * timesheet is still refused by /assets/:id/tasks, by /assets/:id/worklog and
 * by the board, and tests/timesheet-worked-assets.test.js asserts exactly that
 * beside every test that proves the asset IS selectable.
 *
 * ===========================================================================
 * WHAT "RECORDED TIME" MEANS HERE is workLog.assetsWorkedOn(), which confirms
 * every candidate with dayTotalFor() — the same helper that computes the hours
 * the form then shows. So the list never offers an asset whose clock figure
 * would come back as nought and be refused on save.
 */
const db = require('./db');
const workLog = require('./work-log');
const permissions = require('./permissions');

/* The columns the Time Sheet's asset dropdown needs, and no others.
 *
 * DELIBERATELY NOT the board's ASSET_SELECT, which carries status, priority,
 * assignee, thumbnails, tasks and notes. The dropdown prints "CODE — Name"; a
 * wider row would be the widening this change is supposed to avoid, arriving
 * through the back door of a convenient SELECT. */
const COLUMNS = 'a.id, a.`code`, a.`name`, a.project_id';

/* THE ASSETS ON OFFER, for one person, one project and one day.
 *
 * The union the brief asks for:
 *   (a) what they are assigned to today — exactly what is offered today, by
 *       the same rule, so nobody loses anything they can already pick; and
 *   (b) everything their clock touched on that day, whoever holds it now and
 *       whatever its status, round or history.
 *
 * ARCHIVED PROJECTS ARE STILL OUT, and that is today's rule rather than a new
 * one: permissions.visibleProjects() excludes `is_active = 0` for everybody,
 * the project dropdown is built from it, and a project nobody can select is a
 * project whose assets nobody reaches. This function is asked about a project
 * the caller already chose, so the gate is in projectsFor() below.
 */
async function offeredFor(user, { projectId, date }) {
  if (!user || !projectId || !date) return [];

  /* (a) THEIR OWN ASSIGNMENTS, OR THE WHOLE PROJECT IF THEY SEE IT.
   *
   * This is the board's own narrowing, asked of the same shared function the
   * board asks — permissions.seesWholeProject() — so "what is offered today"
   * keeps meaning what it means everywhere else. Reading canViewAsset per row
   * would answer the same and cost a query each. */
  const whole = await permissions.seesWholeProject(user, projectId);
  const assigned = whole
    ? await db.query(`SELECT ${COLUMNS} FROM assets a WHERE a.project_id = $1`, [projectId])
    : await db.query(
      `SELECT ${COLUMNS} FROM assets a WHERE a.project_id = $1 AND a.assignee_id = $2`,
      [projectId, user.id]
    );

  // (b) AND WHATEVER THE CLOCK SAYS THEY WORKED ON THAT DAY.
  const workedIds = await workLog.assetsWorkedOn(db, { userId: user.id, day: date });
  const seen = new Set(assigned.rows.map((r) => String(r.id)));
  const extra = workedIds.filter((assetId) => !seen.has(String(assetId)));

  let worked = { rows: [] };
  if (extra.length) {
    /* NARROWED TO THE CHOSEN PROJECT. A person's day may touch assets in
       several projects; the dropdown is about the one they picked, and the
       project dropdown is what offers the others. */
    const places = extra.map((_, i) => `$${i + 2}`).join(', ');
    worked = await db.query(
      `SELECT ${COLUMNS} FROM assets a WHERE a.project_id = $1 AND a.id IN (${places})`,
      [projectId, ...extra]
    );
  }

  const all = assigned.rows.concat(worked.rows);
  /* ORDERED BY WHAT SOMEBODY READS, which is the code. The board orders by
     created_at because a board is a queue; a dropdown of forty assets is
     something you scan for a name. */
  all.sort((x, y) => String(x.code || '').localeCompare(String(y.code || '')));
  return all;
}

/* MAY THIS PERSON FILE AGAINST THIS ASSET, ON THIS DAY.
 *
 * Asked by POST /entries, PATCH /entries/:id and GET /suggest. Implemented as
 * membership of the offered list on purpose — see the note at the top of this
 * file: it is what makes "the dropdown and the server are the same rule" a
 * property of the code rather than a promise in a comment.
 */
async function mayLogAgainst(user, { asset, date }) {
  if (!user || !asset || !date) return false;
  const offered = await offeredFor(user, { projectId: asset.project_id, date });
  return offered.some((row) => String(row.id) === String(asset.id));
}

/* THE PROJECTS THE TIME SHEET OFFERS, for one person and one day.
 *
 * visibleProjects() plus the projects they worked in that day. The addition is
 * the other half of the owner's bug: his only link to Quantum Fortune was the
 * asset he held, so when it was reassigned the project left his list too and no
 * amount of fixing the asset dropdown would have helped — there was no project
 * to choose first.
 *
 * STILL ONLY ACTIVE PROJECTS. visibleProjects() excludes archived ones for
 * everybody and this keeps that rule: the join below reads `p.is_active = 1`.
 * An archived project's timesheet lines are untouched and still show their
 * names; what you cannot do is file a NEW line against one, which is what
 * archiving means and is not this bug.
 */
async function projectsFor(user, { date }) {
  const visible = await permissions.visibleProjects(user);
  if (!user || !date) return visible;

  const workedIds = await workLog.assetsWorkedOn(db, { userId: user.id, day: date });
  if (!workedIds.length) return visible;

  const seen = new Set(visible.map((p) => String(p.id)));
  const places = workedIds.map((_, i) => `$${i + 1}`).join(', ');
  const { rows } = await db.query(
    `SELECT DISTINCT p.* FROM projects p
       JOIN assets a ON a.project_id = p.id
      WHERE a.id IN (${places}) AND p.is_active = 1`,
    workedIds
  ).catch(() => ({ rows: [] }));

  return visible.concat(rows.filter((p) => !seen.has(String(p.id))));
}

module.exports = { offeredFor, mayLogAgainst, projectsFor, COLUMNS };
