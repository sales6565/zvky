const { asyncRouter } = require('../async-router');

// See src/async-router.js: keeps a failed query from killing the process.
const router = asyncRouter();
const { v4: uuid } = require('uuid');
const db = require('../db');
const { authenticate, requirePermission, can } = require('../middleware/auth');
const lifecycle = require('../lifecycle');
const { visibleProjects, canAccessProject, holds } = require('../permissions');
const permissions = require('../permissions');
/* WHO MAY CHANGE A PROJECT — the shared rule, also mirrored in the page.
   See src/project-authority.js; mayChange below is its only caller here. */
const authority = require('../project-authority');
const projectHold = require('../project-hold');
const { assignableRoles, supervisionRoles } = require('../roles');
const activity = require('../activity');
const serverSettings = require('../server-settings');
const serverLink = require('../server-link');
const serverFolders = require('../server-folders');
const referenceData = require('../reference-data');
const assetSchedule = require('../asset-schedule');
const projectMilestones = require('../project-milestones');

/* The three fields a project carries besides its name and its client, checked
 * once for both the create and the edit route.
 *
 * All three are DESCRIPTIVE. Nothing in the pipeline reads them: an End Date
 * that has passed does not warn, block, or move anything, and a project with no
 * category behaves exactly as one with one. That is the studio's decision, and
 * it is written here so a later reader does not take the absence of a rule for
 * an oversight. The asset-level Start Date is the one that gates anything, and
 * it is a different field on a different table.
 *
 * Returns { ok:false, error, field } or { ok:true, sets:[[column, value], …] }
 * holding only the fields this request actually sent — so an edit that names
 * one of them leaves the other two alone, and `null` clears rather than skips.
 */
function checkProjectFields(body) {
  const sets = [];
  const b = body || {};

  /* THE PROJECT'S SERVER FOLDER LINK.
   *
   * In here with category and the dates, rather than in a branch of its own,
   * because it is an ordinary project field: the same form, the same
   * permission, the same shared validator. What is NOT ordinary about it is the
   * two states it has to tell apart — "not sent" (the production form, and
   * every caller that predates this field) and "sent as empty" (somebody
   * clearing it) — so an undefined value is left alone and an empty one is a
   * deliberate NULL.
   *
   * IGNORED ENTIRELY WHILE THE SERVER TAB IS OFF. The field is not on the form
   * then, so a value arriving is either a stale page or a hand-made request,
   * and in both cases the right answer is to behave exactly as the application
   * did before this feature existed rather than to start validating a field
   * nobody can see. */
  if (b.serverLink !== undefined && serverSettings.serverEnabled()) {
    const prefix = serverSettings.linkPrefix();
    const raw = b.serverLink === null ? '' : String(b.serverLink).trim();
    if (!raw) {
      sets.push(['server_link', null]);
    } else if (!prefix) {
      return { ok: false, field: 'serverLink',
        error: 'No server link prefix has been set in Settings → Server, so a project link cannot be checked yet.' };
    } else {
      const checked = serverLink.validateLink(raw, prefix);
      if (!checked.ok) return { ok: false, field: 'serverLink', error: checked.error };
      sets.push(['server_link', checked.link]);
    }
  }

  if (b.category !== undefined) {
    const value = b.category === null || b.category === '' ? null : String(b.category);
    if (value !== null) {
      /* Against the PROJECT list, never the asset one. Reading the wrong
         collection here is the single mistake that would quietly merge two
         vocabularies that were deliberately kept apart. */
      const entry = referenceData.get('project_categories', value);
      if (!entry || !entry.isActive) {
        return { ok: false, field: 'category',
          error: 'That is not a project category. Add it in Settings first, or pick one from the list.' };
      }
    }
    sets.push(['category', value]);
  }

  // Dates are stored as they are typed. asISODate is the same reader the asset
  // schedule uses, so "2026-03-10" means the tenth here and there alike.
  const dates = {};
  for (const [key, column] of [['startDate', 'start_date'], ['endDate', 'end_date']]) {
    if (b[key] === undefined) continue;
    const raw = b[key];
    if (raw === null || raw === '') { sets.push([column, null]); dates[key] = null; continue; }
    const iso = assetSchedule.asISODate(raw);
    if (!iso) {
      return { ok: false, field: key, error: `That ${key === 'startDate' ? 'start' : 'end'} date is not a date.` };
    }
    sets.push([column, iso]);
    dates[key] = iso;
  }

  /* Only when BOTH are in this request. Checking a new start against an end
     date already stored would refuse an edit for a value the person cannot see
     in the form, which is the same reasoning the bulk asset scheduler uses. */
  if (dates.startDate && dates.endDate && dates.startDate > dates.endDate) {
    return { ok: false, field: 'startDate',
      error: `The start date (${dates.startDate}) is after the end date (${dates.endDate}). `
        + 'A project cannot end before it begins.' };
  }

  return { ok: true, sets };
}

/* The milestones this request is asking for, checked against the dates the
 * project will HAVE once it is saved.
 *
 * That last part is the subtle bit, and getting it wrong would produce a
 * warning nobody could act on. An edit that moves the project's own start date
 * AND sets a milestone has to be judged against the new start date, not the
 * stored one — otherwise moving a project forward and dragging its milestones
 * along with it warns about every milestone, against dates that are about to
 * stop being true. `extras` holds what this request is setting; the stored row
 * fills in whatever it is not touching.
 *
 * Returns { ok:false, status, error, field } or { ok:true, milestones, warnings }.
 * `milestones` is null when the request did not mention them at all, which is
 * how a form that does not carry the field avoids wiping the ones already there.
 */
function checkMilestones(req, stored = {}, extras = { sets: [] }) {
  const body = req.body || {};
  if (body.milestones === undefined) return { ok: true, milestones: null, warnings: [] };

  /* Its own permission, checked here rather than on the route: project.edit is
     what opens the form, and somebody may hold that without being trusted with
     the plan. Only a request that actually names milestones is refused, so a
     plain rename by somebody without this permission still goes through. */
  if (!can(req, 'project.milestones')) {
    return { ok: false, status: 403, field: 'milestones',
      error: 'You do not have permission to set milestones on a project.' };
  }

  const setting = new Map(extras.sets || []);
  const effective = (column, storedValue) => (setting.has(column) ? setting.get(column) : (storedValue || null));

  const verdict = projectMilestones.validate(body.milestones, {
    startDate: effective('start_date', stored.start_date),
    endDate: effective('end_date', stored.end_date),
  });
  if (!verdict.ok) return { ok: false, status: 400, error: verdict.error, field: verdict.field };
  return verdict;
}

router.use(authenticate);
// Dev & QA hear about every project change; see src/integration-events.js.
router.use(require('../integration-events').routeHook('project'));

// GET /api/projects — only the projects this user is allowed to see
//
// Each one also says how much unfinished work in it is this person's, which is
// what lets the app open on a project where they actually have something to do.
// Without it the page opened on the first client that had any work at all, by
// list order — so somebody handed an asset in a project they had not worked in
// before signed in, landed on a different client entirely, and saw an empty
// board. The asset was theirs, the API returned it, and the page was looking
// somewhere else.
router.get('/', async (req, res) => {
  const projects = await visibleProjects(req.user);
  const ids = projects.map((p) => p.id);
  let mine = new Map();
  if (ids.length) {
    const { rows } = await db.query(
      `SELECT project_id, COUNT(*) AS n FROM assets
        WHERE assignee_id = $1 AND project_id IN ($2)
          AND \`status\` NOT IN ('delivered', 'approved_for_client')
        GROUP BY project_id`,
      [req.user.id, ids]
    ).catch(() => ({ rows: [] }));
    mine = new Map(rows.map((r) => [r.project_id, Number(r.n) || 0]));
  }
  /* THE SCOPE HALF OF EVERY PROJECT-CHANGING CONTROL, ANSWERED HERE.
   *
   * `inReach` is reachesProject()'s own answer, stamped on each row. The page's
   * copy of the rule in src/project-authority.js reads this field rather than
   * re-deriving scope from the role's tier, which is what the bug did — so the
   * page and the five routes cannot disagree about which projects a role
   * reaches, because only one function ever decides it.
   *
   * TRUE FOR EVERYTHING IN THIS LIST, AND THAT IS NOT A SHORTCUT. These rows
   * came out of visibleProjects(), and reach is "scope-wide, or the owner, or
   * visible" — so every row here is reachable by construction. It is computed
   * rather than assumed anyway: this list is not the only payload the page
   * draws these controls from (the Projects tab has its own, including archived
   * projects), and a field whose value is asserted in one place and computed in
   * another is the next drift. */
  const visible = new Set(ids);
  const reach = await Promise.all(projects.map((p) => permissions.reachesProject(req.user, p, visible)));
  res.json({
    projects: projects.map((p, i) => ({
      ...p, my_open_assets: mine.get(p.id) || 0, inReach: reach[i],
    })),
  });
});

// POST /api/projects — anyone whose role can create projects. The creator becomes the owner.
router.post('/', requirePermission('project.add'), async (req, res) => {
  const { name, clientId, teamLeadIds = [], coordinatorIds = [], supervisionIds = [],
    actingTeamLeadIds = [] } = req.body || {};
  const verdict = checkName(name);
  if (!verdict.ok) return res.status(400).json({ error: verdict.error, field: verdict.field });
  const supervision = await checkSupervision(supervisionIds);
  if (!supervision.ok) return res.status(400).json({ error: supervision.error, field: 'supervisionIds' });
  const acting = await checkActingLeads(actingTeamLeadIds, { teamLeadIds });
  if (!acting.ok) {
    return res.status(acting.status || 400).json({ error: acting.error, field: 'actingTeamLeadIds' });
  }
  const extras = checkProjectFields(req.body);
  if (!extras.ok) return res.status(400).json({ error: extras.error, field: extras.field });
  /* Checked before anything is written, against the dates this same request is
     setting — there is no stored row to fall back on yet. */
  const plan = checkMilestones(req, {}, extras);
  if (!plan.ok) return res.status(plan.status).json({ error: plan.error, field: plan.field });

  // Every project belongs to a client, and the caller has to say which.
  //
  // This used to fall back to the "Unassigned" placeholder when no client was
  // named, which made the requirement true on paper while letting new work pile
  // up in a bucket nobody chose. The placeholder now holds only what predates
  // clients; nothing new lands there by accident.
  if (!clientId) {
    return res.status(400).json({ error: 'Choose a client for this project.', field: 'clientId' });
  }
  const clientRow = await resolveClient(clientId);
  if (!clientRow) return res.status(400).json({ error: 'That client does not exist.', field: 'clientId' });
  const refusal = lifecycle.clientRefusal(clientRow);
  if (refusal) return res.status(409).json({ error: refusal, field: 'clientId' });

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const id = uuid();
    /* The row first, then whichever of the three optional fields were sent.
       Written as a second statement rather than folded into the INSERT so the
       column list above stays the one every project has ever had — a create
       that names none of them writes exactly what it wrote before. */
    await client.query(
      'INSERT INTO projects (id, name, code, client_id, owner_id) VALUES ($1,$2,$3,$4,$5)',
      [id, verdict.value, codeFor(verdict.value), clientRow.id, req.user.id]
    );
    if (extras.sets.length) {
      const columns = extras.sets.map(([column], i) => `\`${column}\` = $${i + 1}`).join(', ');
      await client.query(`UPDATE projects SET ${columns} WHERE id = $${extras.sets.length + 1}`,
        [...extras.sets.map(([, value]) => value), id]);
    }
    for (const leadId of teamLeadIds) {
      await client.query(
        'INSERT IGNORE INTO project_team_leads (project_id, user_id) VALUES ($1,$2)',
        [id, leadId]
      );
    }
    for (const actingId of (acting.value || [])) {
      await client.query(
        'INSERT IGNORE INTO project_acting_team_leads (project_id, user_id) VALUES ($1,$2)',
        [id, actingId]
      );
    }
    for (const coordId of coordinatorIds) {
      await client.query(
        'INSERT IGNORE INTO project_coordinators (project_id, user_id) VALUES ($1,$2)',
        [id, coordId]
      );
    }
    for (const userId of supervision.value) {
      await client.query(
        'INSERT IGNORE INTO project_supervision (project_id, user_id) VALUES ($1,$2)',
        [id, userId]
      );
    }
    if (plan.milestones) await projectMilestones.replaceFor(client, id, plan.milestones);
    await client.query('COMMIT');
    const { rows } = await db.query('SELECT * FROM projects WHERE id = $1', [id]);
    req.activity({
      module: 'projects', action: 'project.create', entityType: 'project',
      entityId: rows[0].id, entityLabel: rows[0].name,
      summary: `Created the project "${rows[0].name}"`,
    });
    /* Warnings ride back with the saved project rather than refusing it — see
       the note at the top of src/project-milestones.js for why a milestone
       outside the project's own window is said and not blocked. */
    const madeWarnings = await linkWarnings(rows[0]);
    res.status(201).json({
      project: await withMembers(rows[0]),
      warnings: [...(plan.warnings || []), ...madeWarnings.map((w) => w.message)],
      serverLinkWarnings: madeWarnings,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Could not create the project' });
  } finally {
    client.release();
  }
});

// The named client, or null when it does not exist. The row, not just the id,
// because whether it is archived or its deal is closed decides whether a new
// project may go under it.
async function resolveClient(clientId) {
  const { rows } = await db.query('SELECT * FROM clients WHERE id = $1', [clientId]);
  return rows.length ? rows[0] : null;
}

// The name rule, in one place, so creating and editing cannot disagree about
// what a valid project name is.
function checkName(name) {
  if (typeof name !== 'string' || !name.trim()) {
    return { ok: false, error: 'Project name is required', field: 'name' };
  }
  if (name.trim().length > 255) {
    return { ok: false, error: 'Project name is too long (255 characters at most)', field: 'name' };
  }
  return { ok: true, value: name.trim() };
}

// How many people may be named under supervision and creative direction. Two,
// because the studio holds one supervisor and one director answerable for a
// project's look; naming a committee makes "who signs this off" unanswerable.
//
// Checked here and not only in the browser. The form disables the boxes past
// two, but a disabled checkbox is a courtesy, not a rule — anything reaching
// this endpoint directly would otherwise write as many rows as it liked.
const SUPERVISION_LIMIT = 2;

// Whether this list may be written. Returns the de-duplicated ids on success,
// so the caller writes what was checked rather than what was sent.
async function checkSupervision(ids) {
  if (ids === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(ids)) {
    return { ok: false, error: 'supervisionIds must be a list of user ids' };
  }
  const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id))];
  if (unique.length > SUPERVISION_LIMIT) {
    return {
      ok: false,
      error: `Supervision and Creative Direction takes ${SUPERVISION_LIMIT} people at most — ${unique.length} were named.`,
    };
  }
  if (!unique.length) return { ok: true, value: unique };

  // Every id has to be a real account in one of the designations the section
  // offers. Without this the field would accept any user id at all, and the
  // list the form shows would be the only thing keeping it honest.
  const { rows } = await db.query(
    'SELECT id, `name`, `role` FROM users WHERE id IN ($1)', [unique]
  );
  const found = new Map(rows.map((r) => [r.id, r]));
  const missing = unique.filter((id) => !found.has(id));
  if (missing.length) return { ok: false, error: 'One of those people no longer exists.' };
  const eligible = new Set(supervisionRoles());
  const wrong = rows.filter((r) => !eligible.has(r.role));
  if (wrong.length) {
    return {
      ok: false,
      error: `${wrong[0].name} is not in a supervision or creative direction designation.`,
    };
  }
  return { ok: true, value: unique };
}

/* ACTING TEAM LEADS: every id a real, ACTIVE account, de-duplicated, and nobody
 * who is already a Team Lead on the same project.
 *
 * ALL ACTIVE USERS ARE ELIGIBLE, and that is a deliberate departure from the
 * three sections beside it, each of which offers only the designations its name
 * implies. The point of an acting lead is to hand the job to whoever can do it
 * this fortnight — a senior artist, a coordinator, the producer — without
 * changing what anybody IS. A designation filter here would re-impose the exact
 * constraint the section exists to relieve. So the only filter is "is this a
 * real person who still works here", which is the one rule that cannot be
 * relieved.
 *
 * THE ONE OVERLAP RULE IN THE APPLICATION. There is none between the three
 * existing sections — somebody can be a lead and a coordinator and supervision
 * on one project, and the gate unions them, so it is harmless. This pair is
 * different because it is not two jobs, it is one job recorded twice: an Acting
 * Team Lead who is already the Team Lead is acting for nobody. Refused rather
 * than silently de-duplicated, so the form says so instead of quietly dropping
 * a tick somebody made.
 */
async function checkActingLeads(ids, { teamLeadIds = [], projectId = null } = {}) {
  if (ids === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(ids)) {
    return { ok: false, error: 'actingTeamLeadIds must be a list of user ids' };
  }
  const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id))];
  if (!unique.length) return { ok: true, value: unique };

  const { rows } = await db.query(
    'SELECT id, `name`, is_active AS isActive FROM users WHERE id IN ($1)', [unique]
  );
  const found = new Map(rows.map((r) => [r.id, r]));
  const missing = unique.filter((id) => !found.has(id));
  if (missing.length) return { ok: false, error: 'One of those people no longer exists.' };
  const inactive = rows.filter((r) => !Number(r.isActive));
  if (inactive.length) {
    return { ok: false, error: `${inactive[0].name} is not an active account.` };
  }

  /* WHICH TEAM LEADS TO COMPARE AGAINST. The ones this same request is setting
     when it names them — a create, or an edit that sends both lists — and the
     ones already stored when it does not. Reading the stored list for a request
     that is replacing it would refuse a swap: taking somebody out of Team Leads
     and putting them in Acting in one save is a legitimate edit. */
  let leads = teamLeadIds;
  if (leads === undefined) {
    if (!projectId) leads = [];
    else {
      const { rows: stored } = await db.query(
        'SELECT user_id FROM project_team_leads WHERE project_id = $1', [projectId]
      );
      leads = stored.map((r) => r.user_id);
    }
  }
  const clash = unique.filter((id) => (leads || []).includes(id));
  if (clash.length) {
    return {
      ok: false,
      status: 409,
      error: `${found.get(clash[0]).name} is already a Team Lead on this project, `
        + 'so they cannot also be an Acting Team Lead.',
    };
  }
  return { ok: true, value: unique };
}

// The code is derived from the name and referenced by nothing else — asset
// codes are built from the asset type's prefix, not from this. Rederiving it on
// rename keeps the column meaning one thing.
function codeFor(name) {
  return name.split(/\s+/).map((w) => w[0]).join('').toUpperCase();
}

/* WHETHER THIS CALLER MAY CHANGE THIS PARTICULAR PROJECT.
 *
 * This WAS the bug. It read:
 *
 *     roleDef(user.role).projectScope === 'all' || project.owner_id === user.id
 *
 * — a ROLE TIER, standing behind five routes that requirePermission() had
 * already decided the permission half of. Granting Project Edit to a role whose
 * scope is narrower than the studio and which cannot create projects (so is
 * never an owner_id) left every one of these routes answering 403 to a role
 * Settings said held the key. public/index.html had the same two lines, so the
 * control was not offered either, which is why it was reported as a missing
 * Edit option rather than as a refusal.
 *
 * The rule now lives in src/project-authority.js, is shared with the page
 * character for character, and combines the permission with "can this role see
 * this project" instead of "did this role create it". The long notes are there
 * and on reachesProject() in src/permissions.js.
 *
 * ONE AWAIT, THEN A SYNCHRONOUS DECISION. reach is resolved here and closed
 * over by accessFor, which is what lets the decision itself be the same
 * function the browser runs. */
async function mayChange(user, project, decide) {
  const reach = await permissions.reachesProject(user, project);
  return decide(authority.accessFor({ permissions: heldBy(user) }, reach), project);
}

/* THE EFFECTIVE SET, as authenticate() attached it. A Set, so accessFor's
   holds() is a lookup rather than a scan. req.user.permissions is the array
   form of the same set; this takes the user rather than the request so a caller
   that only has the user — the diagnostic script, a test — works too. */
const heldBy = (user) => new Set((user && user.permissions) || []);

/* The refusal, per control. The verb is the only thing that differs. */
const refuse = (res, verdict, verb) => res.status(403).json({
  error: authority.refusal(verdict, verb),
  reason: verdict.code,
});

// PATCH /api/projects/:id — rename a project and change who is attached to it.
//
// Deliberately narrow: it writes the projects row and the two membership
// tables, and nothing else. Assets keep their project_id, their assignees and
// their place in the pipeline; contributors in project_members are not touched,
// because taking a lead off a project is not a statement about the artists
// working on it.
router.patch('/:id', requirePermission('project.edit'), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM projects WHERE id = $1', [req.params.id]);
  const project = rows[0];
  if (!project) return res.status(404).json({ error: 'Project not found' });
  const mayEdit = await mayChange(req.user, project, authority.canEditProject);
  if (!mayEdit.ok) return refuse(res, mayEdit, 'edit');
  const shut = lifecycle.projectRefusal(project);
  if (shut) return res.status(409).json({ error: shut, projectClosed: true });

  const { name, clientId, teamLeadIds, coordinatorIds, supervisionIds,
    actingTeamLeadIds } = req.body || {};

  /* Validated against the Team Leads this same request is setting when it names
     them, and against the stored ones when it does not — see checkActingLeads.
     Above the transaction, like every other refusal in this handler, so a
     rejected save leaves nothing half-written. */
  const acting = await checkActingLeads(actingTeamLeadIds, { teamLeadIds, projectId: project.id });
  if (!acting.ok) {
    return res.status(acting.status || 400).json({ error: acting.error, field: 'actingTeamLeadIds' });
  }

  // Every field is optional; only what was sent is written. Sending nothing is
  // not an error, it just changes nothing.
  let newName = null;
  if (name !== undefined) {
    const verdict = checkName(name);
    if (!verdict.ok) return res.status(400).json({ error: verdict.error, field: verdict.field });
    newName = verdict.value;
  }
  for (const [value, label] of [[teamLeadIds, 'teamLeadIds'], [coordinatorIds, 'coordinatorIds']]) {
    if (value !== undefined && !Array.isArray(value)) {
      return res.status(400).json({ error: `${label} must be a list of user ids`, field: label });
    }
  }
  const supervision = await checkSupervision(supervisionIds);
  if (!supervision.ok) return res.status(400).json({ error: supervision.error, field: 'supervisionIds' });
  const extras = checkProjectFields(req.body);
  if (!extras.ok) return res.status(400).json({ error: extras.error, field: extras.field });
  /* Against the dates the project will have AFTER this save, not the ones it
     has now: an edit that moves the project and its milestones together must
     not warn about every one of them. */
  const plan = checkMilestones(req, project, extras);
  if (!plan.ok) return res.status(plan.status).json({ error: plan.error, field: plan.field });

  /* CHANGING A LINK THAT ALREADY POINTS SOMEWHERE IS ASKED ABOUT FIRST.
   *
   * Nothing is moved, copied or deleted by this — the gateway cannot move a
   * file and Forge cannot either — which is exactly why it needs saying out
   * loud: the work already uploaded stays in the old folder and stops appearing
   * under this project in the Server tab. Somebody who meant to correct a typo
   * and somebody who meant to repoint a project at a new share both type the
   * same thing, and only one of them wants that.
   *
   * 409 with requiresConfirmation, the shape this application already uses for
   * archiving a project with unfinished work — so the page's existing
   * confirm-and-retry path handles it. */
  const linkSet = extras.sets.find(([column]) => column === 'server_link');
  const linkChanging = Boolean(linkSet) && String(linkSet[1] || '') !== String(project.server_link || '');
  if (linkChanging && project.server_link && req.body.confirmLinkChange !== true) {
    return res.status(409).json({
      requiresConfirmation: true,
      field: 'serverLink',
      error: 'Existing files stay in the old folder and will no longer appear under this project in '
        + 'Server. New uploads go to the new folder. Nothing is moved or deleted.',
      from: project.server_link,
      to: linkSet[1] || null,
    });
  }

  // Moving a project to another client. How the "Unassigned" pile gets sorted
  // out, so it has to be possible from the edit form.
  let newClient = null;
  if (clientId !== undefined) {
    const target = await resolveClient(clientId);
    if (!target) return res.status(400).json({ error: 'That client does not exist.', field: 'clientId' });
    // Moving a project onto a client is the same act as creating one there.
    const blocked = lifecycle.clientRefusal(target);
    if (blocked) return res.status(409).json({ error: blocked, field: 'clientId' });
    newClient = target.id;
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    if (newName !== null) {
      await client.query('UPDATE projects SET `name` = $1, `code` = $2 WHERE id = $3',
        [newName, codeFor(newName), project.id]);
    }
    if (newClient) {
      await client.query('UPDATE projects SET client_id = $1 WHERE id = $2', [newClient, project.id]);
    }
    // Only the ones this request named. An edit form that does not carry these
    // fields therefore cannot blank them by omission.
    if (extras.sets.length) {
      const columns = extras.sets.map(([column], i) => `\`${column}\` = $${i + 1}`).join(', ');
      await client.query(`UPDATE projects SET ${columns} WHERE id = $${extras.sets.length + 1}`,
        [...extras.sets.map(([, value]) => value), project.id]);
    }
    // Replaced wholesale rather than diffed: the form sends the complete list
    // it is showing, so anything missing from it was unticked.
    for (const [ids, table] of [[teamLeadIds, 'project_team_leads'],
      [acting.value, 'project_acting_team_leads'],
      [coordinatorIds, 'project_coordinators'],
      [supervision.value, 'project_supervision']]) {
      if (ids === undefined) continue;
      await client.query(`DELETE FROM ${table} WHERE project_id = $1`, [project.id]);
      for (const userId of ids) {
        await client.query(`INSERT IGNORE INTO ${table} (project_id, user_id) VALUES ($1,$2)`,
          [project.id, userId]);
      }
    }
    // Same rule as the member lists above: the form sends the whole set, so
    // what is missing from it was removed. An edit that never mentions
    // milestones leaves the stored ones alone.
    if (plan.milestones) await projectMilestones.replaceFor(client, project.id, plan.milestones);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    return res.status(500).json({ error: 'Could not save the project' });
  } finally {
    client.release();
  }

  const { rows: saved } = await db.query('SELECT * FROM projects WHERE id = $1', [project.id]);
  console.log(`${req.user.email} updated project "${saved[0].name}".`);

  /* THE LINK CHANGE, IN THE STUDIO'S RECORD. Its own line rather than folded
     into the generic project edit, because "which folder is this project's
     work in, and since when" is a question somebody will ask months later —
     and the answer is not recoverable from the current value. */
  if (linkChanging) {
    activity.record(db, {
      req, module: 'projects', action: 'project.server_link.set', entityId: project.id,
      entityLabel: saved[0].name,
      summary: project.server_link
        ? `Repointed ${saved[0].name}'s server folder (nothing was moved)`
        : `Set ${saved[0].name}'s server folder link`,
      before: { serverLink: project.server_link || null },
      after: { serverLink: saved[0].server_link || null },
    }).catch(() => {});
  }

  const serverWarnings = await linkWarnings(saved[0]);
  return res.json({
    project: await withMembers(saved[0]),
    warnings: [...(plan.warnings || []), ...serverWarnings.map((w) => w.message)],
    serverLinkWarnings: serverWarnings,
  });
});

// GET /api/projects/:id — one project with who is attached to it, for the edit
// form. Readable by anyone who can reach the project; editing is gated above.
router.get('/:id', async (req, res) => {
  const allowed = await canAccessProject(req.user, req.params.id);
  if (!allowed) return res.status(403).json({ error: 'No access to this project' });
  const { rows } = await db.query('SELECT * FROM projects WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Project not found' });
  res.json({ project: await withMembers(rows[0]) });
});

// A project plus the ids attached to it, which is what the edit form needs to
// tick the right boxes.
async function withMembers(project) {
  const [leads, acting, coords, supervision, milestones] = await Promise.all([
    db.query('SELECT user_id FROM project_team_leads WHERE project_id = $1', [project.id]),
    db.query('SELECT user_id FROM project_acting_team_leads WHERE project_id = $1', [project.id])
      /* Tolerated, unlike its three siblings: an install part-way through its
         migration has the other tables and not this one, and a project form
         that refused to open because the newest section could not be read
         would take the whole screen down with it. */
      .catch(() => ({ rows: [] })),
    db.query('SELECT user_id FROM project_coordinators WHERE project_id = $1', [project.id]),
    db.query('SELECT user_id FROM project_supervision WHERE project_id = $1', [project.id]),
    projectMilestones.forProjects(db, [project.id]),
  ]);
  /* The link as stored, plus what it resolves to. The relative path is computed
     by the one shared function rather than by the page, so a form showing
     "Hero Quest/Art" and a gateway serving something else cannot happen. */
  const prefix = serverSettings.linkPrefix();
  const resolved = project.server_link ? serverLink.validateLink(project.server_link, prefix) : null;
  return {
    ...project,
    serverLink: project.server_link || null,
    serverFolderRelative: resolved && resolved.ok ? resolved.relative : null,
    serverLinkProblem: project.server_link && resolved && !resolved.ok ? (resolved.error || resolved.reason) : null,
    serverSubmitEnabled: Boolean(Number(project.server_submit_enabled)),
    teamLeadIds: leads.rows.map((r) => r.user_id),
    actingTeamLeadIds: acting.rows.map((r) => r.user_id),
    coordinatorIds: coords.rows.map((r) => r.user_id),
    supervisionIds: supervision.rows.map((r) => r.user_id),
    milestones: milestones.get(project.id) || [],
  };
}

// DELETE /api/projects/:id — a studio-wide role may delete any project,
// everyone else only the ones they own.
router.delete('/:id', requirePermission('project.delete'), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM projects WHERE id = $1', [req.params.id]);
  const project = rows[0];
  if (!project) return res.status(404).json({ error: 'Project not found' });
  const mayDelete = await mayChange(req.user, project, authority.canDeleteProject);
  if (!mayDelete.ok) return refuse(res, mayDelete, 'delete');
  // Soft by default, following the convention the value lists set: something
  // with records under it is deactivated, never deleted, and everything that
  // depends on it keeps working. A project holds assets, their submissions and
  // their whole review history — none of that is worth destroying to tidy a
  // list. Hard delete survives for the one case where it costs nothing: a
  // project with no assets at all, and only when asked for explicitly.
  const { rows: held } = await db.query('SELECT COUNT(*) AS n FROM assets WHERE project_id = $1', [req.params.id]);
  const assetCount = Number(held[0].n);
  const wantsHardDelete = req.query.purge === '1' || req.query.purge === 'true';

  if (wantsHardDelete) {
    if (assetCount) {
      return res.status(409).json({
        error: `${project.name} holds ${assetCount} asset${assetCount === 1 ? '' : 's'}. Archive it instead — nothing is lost and it can be restored.`,
        assetCount,
      });
    }
    await db.query('DELETE FROM projects WHERE id = $1', [req.params.id]);
    console.log(`${req.user.email} deleted the empty project "${project.name}".`);
    return res.json({ ok: true, deleted: true });
  }

  if (!project.is_active) return res.json({ ok: true, archived: true, alreadyArchived: true });

  // Work still in flight is worth a second look before it disappears from
  // everybody's dashboard.
  const unfinished = await lifecycle.unfinishedAssets(db, req.params.id);
  if (unfinished && req.query.confirm !== '1' && req.query.confirm !== 'true') {
    return res.status(409).json({
      requiresConfirmation: true,
      error: `${project.name} has ${unfinished} asset${unfinished === 1 ? '' : 's'} that ${unfinished === 1 ? 'has' : 'have'} not been delivered. Archiving hides the project and its work from every dashboard until it is restored.`,
      unfinished,
    });
  }

  await db.query('UPDATE projects SET is_active = 0, archived_at = NOW() WHERE id = $1', [req.params.id]);
  console.log(`${req.user.email} archived project "${project.name}" (${assetCount} asset(s) kept).`);
  return res.json({ ok: true, archived: true, assetCount });
});

// POST /api/projects/:id/restore — bring an archived project back.
router.post('/:id/restore', requirePermission('project.delete'), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM projects WHERE id = $1', [req.params.id]);
  const project = rows[0];
  if (!project) return res.status(404).json({ error: 'Project not found' });
  const mayRestore = await mayChange(req.user, project, authority.canDeleteProject);
  if (!mayRestore.ok) return refuse(res, mayRestore, 'restore');
  // Restoring into an archived client would put it somewhere still hidden.
  const { rows: owner } = await db.query('SELECT * FROM clients WHERE id = $1', [project.client_id]);
  if (owner.length && !owner[0].is_active) {
    return res.status(409).json({ error: `${owner[0].name} is archived. Restore the client first.` });
  }
  await db.query('UPDATE projects SET is_active = 1, archived_at = NULL WHERE id = $1', [req.params.id]);
  console.log(`${req.user.email} restored project "${project.name}".`);
  res.json({ ok: true, restored: true });
});

// POST /api/projects/:id/close  and  /reopen
//
// Separate from archiving, and from the client's deal status. A closed project
// is finished work that stays visible: it takes no new assets, and its existing
// ones are read-only until somebody reopens it.
router.post('/:id/close', requirePermission('project.close'), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM projects WHERE id = $1', [req.params.id]);
  const project = rows[0];
  if (!project) return res.status(404).json({ error: 'Project not found' });
  const mayClose = await mayChange(req.user, project, authority.canCloseProject);
  if (!mayClose.ok) return refuse(res, mayClose, 'close');
  if (project.closed_at) return res.json({ ok: true, closed: true, alreadyClosed: true });

  const unfinished = await lifecycle.unfinishedAssets(db, req.params.id);
  if (unfinished && req.body && req.body.confirm !== true) {
    return res.status(409).json({
      requiresConfirmation: true,
      error: `${project.name} has ${unfinished} asset${unfinished === 1 ? '' : 's'} that ${unfinished === 1 ? 'has' : 'have'} not been delivered. Closing makes ${unfinished === 1 ? 'it' : 'them'} read-only — no submissions, reviews or edits — until the project is reopened.`,
      unfinished,
    });
  }

  await db.query('UPDATE projects SET closed_at = NOW() WHERE id = $1', [req.params.id]);
  console.log(`${req.user.email} closed project "${project.name}".`);
  return res.json({ ok: true, closed: true, unfinished });
});

/* PROJECT HOLD (Prompt 82 Part A).
 *
 * THE SAME TWO GATES AS CLOSE AND REOPEN BESIDE IT — requirePermission for the
 * key, then mayChange() against authority.canHoldProject for the scope — so the
 * question "may this person hold this project" is answered by the Prompt 68
 * decision module and nowhere else. src/project-authority.js's CONTROLS table
 * names these two routes against KEYS.hold, and its own test walks that table
 * and fails if a route listed there is not guarded by the key named, which is
 * what stops this pair drifting from the pencil beside them.
 *
 * THE WORK IS NOT HERE. src/project-hold.js owns what a hold means — the flag,
 * the stopped clocks, the log row, the notices, and the idempotence — because a
 * route that did any of it would be a second definition the moment anything
 * else needed to hold a project.
 */
router.post('/:id/hold', requirePermission('projects.hold'), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM projects WHERE id = $1', [req.params.id]);
  const project = rows[0];
  if (!project) return res.status(404).json({ error: 'Project not found' });
  const may = await mayChange(req.user, project, authority.canHoldProject);
  if (!may.ok) return refuse(res, may, 'hold');

  const done = await projectHold.hold(req.params.id, req.user.id,
    { reason: (req.body || {}).reason });
  if (!done.ok) {
    return res.status(done.status).json({
      error: done.error, code: done.code, field: done.field,
    });
  }
  console.log(`${req.user.email} put project "${project.name}" on hold.`);
  return res.json({
    ok: true,
    onHold: true,
    alreadyOnHold: Boolean(done.already),
    /* HOW MANY CLOCKS THIS STOPPED, so the screen can say so. A hold that
       stopped three running timers is a bigger thing than one that stopped
       none, and the person who pressed it should be told which it was. */
    stopped: (done.stopped || []).length,
    project: done.project,
  });
});

router.post('/:id/unhold', requirePermission('projects.hold'), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM projects WHERE id = $1', [req.params.id]);
  const project = rows[0];
  if (!project) return res.status(404).json({ error: 'Project not found' });
  const may = await mayChange(req.user, project, authority.canHoldProject);
  if (!may.ok) return refuse(res, may, 'unhold');

  const done = await projectHold.unhold(req.params.id, req.user.id,
    { reason: (req.body || {}).reason });
  if (!done.ok) {
    return res.status(done.status).json({ error: done.error, code: done.code });
  }
  console.log(`${req.user.email} took project "${project.name}" off hold.`);
  return res.json({
    ok: true,
    onHold: false,
    alreadyOffHold: Boolean(done.already),
    project: done.project,
  });
});

/* GET /api/projects/:id/hold-log — the held-since and the log, for anybody who
   can SEE the project. Deliberately not behind projects.hold: the brief asks
   that the history be visible to anyone who can see the project, and being
   told why your work is paused is not an administrative privilege. */
router.get('/:id/hold-log', async (req, res) => {
  const { rows } = await db.query(
    `SELECT ${projectHold.COLUMNS} FROM projects WHERE id = $1`, [req.params.id]
  );
  const project = rows[0];
  if (!project) return res.status(404).json({ error: 'Project not found' });
  if (!await permissions.canAccessProject(req.user, req.params.id)) {
    return res.status(403).json({ error: 'No access to this project' });
  }
  res.json({
    onHold: lifecycle.isProjectOnHold(project),
    heldAt: project.held_at ? new Date(project.held_at).toISOString() : null,
    heldBy: project.held_by || null,
    reason: project.hold_reason || null,
    log: await projectHold.logFor(req.params.id),
  });
});

router.post('/:id/reopen', requirePermission('project.close'), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM projects WHERE id = $1', [req.params.id]);
  const project = rows[0];
  if (!project) return res.status(404).json({ error: 'Project not found' });
  const mayReopen = await mayChange(req.user, project, authority.canCloseProject);
  if (!mayReopen.ok) return refuse(res, mayReopen, 'reopen');
  await db.query('UPDATE projects SET closed_at = NULL WHERE id = $1', [req.params.id]);
  console.log(`${req.user.email} reopened project "${project.name}".`);
  res.json({ ok: true, closed: false });
});

/* NON-BLOCKING WARNINGS about a project's link: another project on the same
 * folder, or one whose folder contains or sits inside it.
 *
 * WARNINGS AND NOT REFUSALS, deliberately. Two projects sharing a parent folder
 * is a real arrangement — a series and its episodes, a project and its
 * reference library — and a studio that has organised its share that way should
 * not be told its own filing is invalid. What it should be told is that people
 * on one project will see the other's work, which is what these say.
 */
async function linkWarnings(project) {
  if (!project || !project.server_link || !serverSettings.serverEnabled()) return [];
  const prefix = serverSettings.linkPrefix();
  const mine = serverLink.validateLink(project.server_link, prefix);
  if (!mine.ok) return [];
  const { rows } = await db.query(
    'SELECT id, `name`, server_link FROM projects WHERE server_link IS NOT NULL AND id <> $1', [project.id]
  );
  const overlaps = serverLink.overlapWarnings(mine.relative, rows.map((r) => {
    const theirs = serverLink.validateLink(r.server_link, prefix);
    return { name: r.name, relative: theirs.ok ? theirs.relative : null };
  }));
  return overlaps.map((o) => ({
    ...o,
    message: o.kind === 'duplicate'
      ? `${o.project} uses the same server folder. People on either project will see both.`
      : (o.kind === 'inside'
        ? `This folder is inside ${o.project}'s folder, so people on ${o.project} can see this project's work.`
        : `${o.project}'s folder is inside this one, so people on this project can see ${o.project}'s work.`),
  }));
}

/* GET /api/projects/:id/artists — who the New Asset form offers as assignee.
 *
 * Two answers, because two permissions ask different questions.
 *
 * NARROW (the default, unchanged): any contributor designation REPORTING TO one
 * of this project's leads. Note what that filter actually is — a reporting
 * line, not project membership. Somebody on the project who reports to a
 * different lead, or to nobody, was never in this list. That is the whole of
 * the "partial list" this endpoint was reported for. It is kept because it is
 * what the narrow permission is for: a lead staffing their own team's work.
 * When the project has no leads attached there is no line to follow, so it
 * falls back to every contributor rather than offering nobody.
 *
 * WIDE (asset.assign_any): every contributor in the studio. No project, no
 * reporting line — that is what the permission says. It is a list of PEOPLE and
 * says nothing about which assets the holder may touch; the assignment itself
 * is still checked when it is made.
 */
router.get('/:id/artists', async (req, res) => {
  const allowed = await canAccessProject(req.user, req.params.id);
  if (!allowed) return res.status(403).json({ error: 'No access to this project' });

  if (holds(req.user, 'asset.assign_any')) {
    const { rows } = await db.query(
      'SELECT u.id, u.name, u.role FROM users u WHERE u.role IN ($1) ORDER BY u.name',
      [assignableRoles()]
    );
    return res.json({ artists: rows, scope: 'all' });
  }

  const { rows: leads } = await db.query(
    'SELECT user_id FROM project_team_leads WHERE project_id = $1',
    [req.params.id]
  );

  /* `OR u.id IN ($2)` — the project's own leads, not only the people under
     them.
     
     Without it this half of the fix does nothing. The narrow list is keyed on
     team_lead_id, and a lead's own team_lead_id is almost always NULL: until
     leads became assignable the users routes forced it to NULL for any
     designation that was not assigned work. So a lead would have passed the
     role filter and still matched no row. Anyone staffing a project without
     asset.assign_any — which includes a lead staffing their own — would have
     seen the same list as before and reported the bug unfixed.
     
     $2 twice rather than a $3: src/db.js repeats a parameter referenced more
     than once, so both placeholders get the same id list. */
  const sql = leads.length
    ? `SELECT u.id, u.name, u.role FROM users u
       WHERE u.role IN ($1) AND (u.team_lead_id IN ($2) OR u.id IN ($2))
       ORDER BY u.name`
    : `SELECT u.id, u.name, u.role FROM users u
       WHERE u.role IN ($1) ORDER BY u.name`;
  const params = leads.length
    ? [assignableRoles(), leads.map((l) => l.user_id)]
    : [assignableRoles()];

  const { rows } = await db.query(sql, params);
  res.json({ artists: rows, scope: leads.length ? 'reports-to-project-leads' : 'all-contributors' });
});

module.exports = router;
