const { asyncRouter } = require('../async-router');

// See src/async-router.js: keeps a failed query from killing the process.
const router = asyncRouter();
const db = require('../db');
const { authenticate, requirePermission } = require('../middleware/auth');
const { visibleProjects, reachesProject } = require('../permissions');
const projectMilestones = require('../project-milestones');
const clients = require('../clients');
const workLog = require('../work-log');
const lifecycle = require('../lifecycle');

router.use(authenticate);
// Dev & QA hear about every client change; see src/integration-events.js.
router.use(require('../integration-events').routeHook('client'));

// One shape for every refusal: the first message as `error` so a caller that
// only shows one thing shows something sensible, `field` so a form can mark the
// input, and the whole list as `errors` so a repeatable form can mark every row
// at once instead of making somebody submit five times.
function problem(errors) {
  const first = errors[0] || {};
  return { error: first.error, field: first.field, errors };
}

// Clients are read through the projects the caller can already see.
//
// Reach stays with the role, exactly as it does everywhere else: a contributor
// looking at the client list sees the clients whose projects they have work in,
// not the studio's customer list. A client with no visible projects is only
// shown to somebody who can see the whole studio — otherwise an empty client
// would leak the fact that it exists.
//
// ...with one exception, and it belongs here rather than anywhere else:
// WHOEVER CREATED A CLIENT SEES IT.
//
// A client is empty for exactly as long as it takes to put the first project
// under it, and "reached through its projects" cannot reach a client that has
// none. So somebody whose role is not studio-wide created a client and watched
// it vanish — and worse, the Add Project form then offered no option for it, so
// the project that was the entire reason for creating it could not be made.
//
// Nine of sixty designations have studio-wide scope, which is why this held
// for the accounts that built the feature and not for the ones that use it.
//
// Not a leak: they typed the name in. There is nothing revealed here that they
// did not already know.
async function clientsFor(user, { includeArchived = false } = {}) {
  const projects = await visibleProjects(user);
  const byClient = new Map();
  for (const project of projects) {
    if (!byClient.has(project.client_id)) byClient.set(project.client_id, []);
    byClient.get(project.client_id).push(project);
  }

  const { roleDef } = require('../roles');
  const seesEverything = roleDef(user.role) && roleDef(user.role).projectScope === 'all';
  const { rows } = await db.query('SELECT * FROM clients ORDER BY is_system, `name`');

  // Archived projects are already out of visibleProjects, so an archived
  // client's live projects are asked for separately when one is being looked
  // at on purpose.
  const archivedProjects = includeArchived ? await archivedProjectsByClient(db) : new Map();

  /* How many assets each project holds, so the page can offer permanent
     deletion only where it costs nothing. One grouped query rather than one per
     project: a studio with sixty projects would otherwise make sixty round
     trips to draw one screen. A project with no assets at all is absent from
     this map, which reads as nought. */
  const assetsPerProject = new Map();
  const { rows: counts } = await db.query(
    `SELECT a.project_id,
            COUNT(*) AS n,
            /* TOTAL BID HOURS: every asset's Man Hours estimate, added up
               without condition — no filter on status, on which Assets List tab
               the asset happens to sit in, or on whether it was ever started.
               The bid is what the project was estimated at, and an asset does
               not stop having been estimated because it was delivered. */
            COALESCE(SUM(a.man_hours), 0) AS bid_hours,
            /* SPENT TIME: every session row on every asset, which means every
               round, every person who has held it, and the finished rounds now
               showing in History. Summing rows rather than subtracting stamps
               is what makes held stretches fall out of it automatically — the
               gap is between two rows, so no row covers it — and it is the same
               figure, computed the same way, that the Efficiency report calls
               totalSeconds. One number, one definition, two screens. */
            COALESCE((SELECT ${workLog.MEASURE_SQL('w.')}
                        FROM work_sessions w
                        JOIN assets x ON x.id = w.asset_id
                       WHERE x.project_id = a.project_id), 0) AS spent_seconds
       FROM assets a GROUP BY a.project_id`
  ).catch(async (err) => {
    /* A deployment whose work_sessions table could not be created still gets
       its asset counts and its bid hours: the count is what decides whether a
       project may be permanently deleted, and losing that to a missing time
       table would take a button away for an unrelated reason. */
    if (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR') return { rows: [] };
    console.warn(`[clients] time totals unavailable (${err.code}) — showing counts and bid hours only. See /api/health.`);
    return db.query(
      'SELECT project_id, COUNT(*) AS n, COALESCE(SUM(man_hours), 0) AS bid_hours, 0 AS spent_seconds'
      + ' FROM assets GROUP BY project_id'
    ).catch(() => ({ rows: [] }));
  });
  for (const row of counts) {
    assetsPerProject.set(row.project_id, {
      count: Number(row.n) || 0,
      bidHours: Number(row.bid_hours) || 0,
      spentSeconds: Number(row.spent_seconds) || 0,
    });
  }
  /* A project with no assets is absent from the map, which reads as nought on
     all three figures rather than as an empty cell. */
  const NONE = { count: 0, bidHours: 0, spentSeconds: 0 };
  const totalsIn = (projectId) => assetsPerProject.get(projectId) || NONE;

  /* The dated stages under each project, for the Milestones column. Fetched
     here, for every project on the screen at once, rather than per row — the
     same reasoning as the asset counts above. A project with none is absent
     from the map and reads as an empty list, which is what the column draws a
     dash for. */
  const allProjectIds = [
    ...projects.map((p) => p.id),
    ...[...archivedProjects.values()].flat().map((p) => p.id),
  ];
  const milestonesBy = await projectMilestones.forProjects(db, allProjectIds);
  const milestonesIn = (projectId) => milestonesBy.get(projectId) || [];

  /* WHICH OF THESE PROJECTS THIS ROLE MAY ACT ON — the scope half of Close,
   * Archive, Restore and Delete permanently, answered by the one function that
   * decides it and stamped on each row as `inReach`.
   *
   * THESE FOUR BUTTONS HAD NO SCOPE TEST AT ALL. The page drew them from
   * can('project.close') / can('project.delete') alone, while the routes
   * additionally applied the old ownership check — so a role granted those keys
   * was shown four buttons and refused by all four. The rows carry no owner_id
   * (see projectFields below), so the page could not have applied the old rule
   * here even if somebody had thought to; this field is what makes the page
   * able to ask the same question the route asks.
   *
   * COMPUTED, NOT ASSUMED, and the archived list is why. Live rows came out of
   * visibleProjects() and are reachable by construction; archived ones are read
   * by a separate query that visibleProjects deliberately has no part in, so
   * their reach is a real question with a real answer — the owner of an
   * archived project reaches it, and a scoped role that merely used to see it
   * does not. The visible set is handed in so the live rows cost no queries. */
  const visibleIds = new Set(projects.map((p) => p.id));
  const reachOf = new Map();
  for (const project of [...projects, ...[...archivedProjects.values()].flat()]) {
    reachOf.set(project.id, await reachesProject(user, project, visibleIds));
  }
  const inReach = (projectId) => reachOf.get(projectId) === true;

  return rows
    .filter((c) => includeArchived || c.is_active)
    .filter((c) => seesEverything || c.created_by === user.id || byClient.has(c.id)
      || (includeArchived && archivedProjects.has(c.id)))
    .map((c) => {
      const live = byClient.get(c.id) || [];
      const archived = archivedProjects.get(c.id) || [];
      return {
        id: c.id,
        name: c.name,
        contactName: c.contact_name,
        contactEmail: c.contact_email,
        notes: c.notes,
        isSystem: Boolean(c.is_system),
        isActive: Boolean(c.is_active),
        archivedAt: c.archived_at,
        dealClosedAt: c.deal_closed_at,
        // One word for what a badge should say, decided here rather than in
        // three places in the browser.
        status: !c.is_active ? 'archived' : (c.deal_closed_at ? 'deal_closed' : 'active'),
        takesNewProjects: lifecycle.clientTakesNewProjects(c),
        createdAt: c.created_at,
        projects: live.map((p) => ({
          ...projectFields(p),
          isActive: true, closedAt: p.closed_at || null,
          status: p.closed_at ? 'closed' : 'active',
          inReach: inReach(p.id),
          ...projectTotals(totalsIn(p.id)),
          milestones: milestonesIn(p.id),
        })),
        archivedProjects: archived.map((p) => ({
          ...projectFields(p), isActive: false,
          closedAt: p.closed_at || null, status: 'archived',
          inReach: inReach(p.id),
          ...projectTotals(totalsIn(p.id)),
          milestones: milestonesIn(p.id),
        })),
        projectCount: live.length,
      };
    });
}

/* The stored half of a project row, as the browser reads it.
 *
 * One shape for the live list and the archived one, so a field added to a
 * project turns up in both rather than in whichever of the two somebody
 * remembered. Category is the KEY, not the label: the browser already holds the
 * project-category list for its dropdowns and labels it from there, the same
 * arrangement an asset's category has. */
function projectFields(p) {
  return {
    id: p.id,
    name: p.name,
    code: p.code,
    category: p.category || null,
    startDate: p.start_date || null,
    endDate: p.end_date || null,
    /* ON HOLD (Prompt 82), as its own three fields rather than folded into
       `status` beside it.
       
       `status` is the archived/closed axis and a held project is NEITHER — see
       the note at the top of src/lifecycle.js. Putting 'on_hold' in there would
       have made every reader that asks `status === 'active'` answer no for a
       held project, which is exactly the "treated as archived" mistake this
       feature must not make. A held project's status stays 'active'. */
    onHold: Boolean(Number(p.on_hold)),
    heldAt: p.held_at ? new Date(p.held_at).toISOString() : null,
    holdReason: p.hold_reason || null,
  };
}

/* The two computed figures, never stored.
 *
 * Read on every request rather than kept on the project row, because they are
 * answers about the assets underneath it: adding an asset, editing an estimate
 * or finishing a round changes them, and a stored copy would be wrong from the
 * moment any of those happened without something remembering to recalculate.
 * There is nothing to recalculate here, so there is nothing to forget.
 *
 * Hours come back as hours because Man Hours is entered in hours; time comes
 * back as seconds because that is what work_sessions stores, and the browser
 * formats it with the same helper the asset panel uses. */
function projectTotals(totals) {
  return {
    assetCount: totals.count,
    bidHours: totals.bidHours,
    spentSeconds: totals.spentSeconds,
  };
}

// Archived projects, which visibleProjects deliberately leaves out. Only read
// when somebody asks to see archived things, and only for a caller who can see
// the whole studio — a scoped role has no path to a project that is out of
// every scope.
async function archivedProjectsByClient(db) {
  const { rows } = await db.query('SELECT * FROM projects WHERE is_active = 0');
  const byClient = new Map();
  for (const project of rows) {
    if (!byClient.has(project.client_id)) byClient.set(project.client_id, []);
    byClient.get(project.client_id).push(project);
  }
  return byClient;
}

// GET /api/clients — the client list, each with the projects under it.
router.get('/', requirePermission('client.view'), async (req, res) => {
  // Archived clients and projects are only listed when asked for, so the
  // ordinary list stays the live studio.
  const includeArchived = req.query.includeArchived === '1' || req.query.includeArchived === 'true';
  const clients = await clientsFor(req.user, { includeArchived });

  /* How much is hidden, even when it is hidden.
   *
   * Archiving a client takes it out of this list, so the thing somebody has
   * just archived — and the Delete permanently button that only appears once
   * it is archived — disappears from the screen together. Reported as the
   * delete option having gone missing, which is a fair reading of what it
   * looks like. The toggle now says how many are behind it, so a list that is
   * hiding something says so.
   *
   * Computed by asking the same question with archived included and taking the
   * difference, so it counts exactly what ticking the box would show this
   * person and cannot drift from it. */
  const archivedCount = includeArchived
    ? clients.filter((c) => !c.isActive).length
    : (await clientsFor(req.user, { includeArchived: true })).filter((c) => !c.isActive).length;

  res.json({ clients, includeArchived, archivedCount });
});

// GET /api/clients/:id — one client and its projects, for the breadcrumb view.
router.get('/:id', requirePermission('client.view'), async (req, res) => {
  const all = await clientsFor(req.user, { includeArchived: true });
  const found = all.find((c) => c.id === req.params.id);
  if (!found) return res.status(404).json({ error: 'Client not found' });
  res.json({ client: found });
});

// POST /api/clients — a client, and any projects named on the same form.
//
// Creating projects here needs the project permission as well: "add a client"
// and "add a project" are different things to be trusted with, and a form that
// does both should not be a way around the second.
router.post('/', requirePermission('client.add'), async (req, res) => {
  const wantsProjects = Array.isArray(req.body && req.body.projects) && req.body.projects.length > 0;
  if (wantsProjects && !req.permissions.has('project.add')) {
    return res.status(403).json({
      error: 'You can add a client, but not projects under it.', field: 'projects',
    });
  }

  const result = await clients.createClientWithProjects(db, req.body || {}, req.user);
  if (!result.ok) return res.status(result.status).json(problem(result.errors));
  console.log(`${req.user.email} added client "${(req.body || {}).name}" with ${result.projects.length} project(s).`);
  const { rows } = await db.query('SELECT * FROM clients WHERE id = $1', [result.clientId]);
  req.activity({
    module: 'clients', action: 'client.create', entityType: 'client',
    entityId: rows[0].id, entityLabel: rows[0].name,
    summary: `Added the client "${rows[0].name}"`
      + (result.projects.length ? ` with ${result.projects.length} project(s)` : ''),
  });
  res.status(201).json({
    client: { id: rows[0].id, name: rows[0].name, isSystem: Boolean(rows[0].is_system) },
    projects: result.projects,
  });
});

// PATCH /api/clients/:id — edit the client, and/or add more projects under it.
//
// The same two operations the create form does, in the same transaction rules,
// through the same module. Adding projects later is not a different feature.
router.patch('/:id', requirePermission('client.edit'), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM clients WHERE id = $1', [req.params.id]);
  const client = rows[0];
  if (!client) return res.status(404).json({ error: 'Client not found' });

  const body = req.body || {};
  const wantsProjects = Array.isArray(body.projects) && body.projects.length > 0;
  if (wantsProjects && !req.permissions.has('project.add')) {
    return res.status(403).json({
      error: 'You can edit this client, but not add projects under it.', field: 'projects',
    });
  }
  // A closed deal or an archived client takes no new projects, whichever form
  // the request arrives through.
  if (wantsProjects) {
    const refusal = lifecycle.clientRefusal(client);
    if (refusal) return res.status(409).json({ error: refusal, field: 'projects' });
  }

  // Validate everything before writing anything, so a bad project row cannot
  // leave the client renamed and the projects missing.
  const details = clients.validateClient(body, { partial: true });
  const { rows: siblings } = await db.query('SELECT `name` FROM projects WHERE client_id = $1', [req.params.id]);
  const rowCheck = clients.validateProjectRows(body.projects, {
    existingNames: siblings.map((p) => p.name),
  });
  if (!details.ok || !rowCheck.ok) {
    return res.status(400).json(problem([...details.errors, ...rowCheck.errors]));
  }

  const fields = [];
  const values = [];
  for (const [key, column] of [['name', 'name'], ['contactName', 'contact_name'],
    ['contactEmail', 'contact_email'], ['notes', 'notes']]) {
    if (details.values[key] !== undefined) {
      fields.push(`\`${column}\` = $${fields.length + 1}`);
      values.push(details.values[key]);
    }
  }
  if (fields.length) {
    values.push(req.params.id);
    try {
      await db.query(`UPDATE clients SET ${fields.join(', ')} WHERE id = $${values.length}`, values);
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ error: 'A client with that name already exists', field: 'name' });
      }
      throw err;
    }
  }

  const added = await clients.addProjectsToClient(db, req.params.id, body.projects, req.user, {
    existingNames: siblings.map((p) => p.name),
  });
  if (!added.ok) return res.status(added.status).json(problem(added.errors));

  console.log(`${req.user.email} updated client "${client.name}"${added.projects.length ? ` and added ${added.projects.length} project(s)` : ''}.`);
  const all = await clientsFor(req.user);
  res.json({ client: all.find((c) => c.id === req.params.id), added: added.projects });
});

// DELETE /api/clients/:id — only when it is empty, and never the system one.
router.delete('/:id', requirePermission('client.delete'), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM clients WHERE id = $1', [req.params.id]);
  const client = rows[0];
  if (!client) return res.status(404).json({ error: 'Client not found' });
  if (client.is_system) {
    return res.status(409).json({
      error: 'Unassigned is where projects go when they have no client yet, so it cannot be deleted. Rename it if you like.',
    });
  }
  const { rows: held } = await db.query('SELECT COUNT(*) AS n FROM projects WHERE client_id = $1', [req.params.id]);
  const count = Number(held[0].n);
  const wantsHardDelete = req.query.purge === '1' || req.query.purge === 'true';

  // Hard delete only for a client holding nothing — the same rule a value list
  // applies to a value nothing uses. Anything else is archived, so the projects
  // under it, their assets and every review decision stay exactly where they
  // are and come back intact when the client is restored.
  if (wantsHardDelete) {
    if (count) {
      return res.status(409).json({
        error: `${client.name} still has ${count} project${count === 1 ? '' : 's'}. Archive it instead — nothing is lost and it can be restored.`,
        projectCount: count,
      });
    }
    await db.query('DELETE FROM clients WHERE id = $1', [req.params.id]);
    console.log(`${req.user.email} deleted the empty client "${client.name}".`);
    return res.json({ ok: true, deleted: true });
  }

  if (!client.is_active) return res.json({ ok: true, archived: true, alreadyArchived: true });

  // Live projects underneath are the case worth stopping. Somebody archiving a
  // client with work still running almost always means "the engagement is
  // over", which is the deal status rather than this — so say so, and let them
  // go ahead deliberately if they really do mean to hide the lot.
  const live = await lifecycle.activeProjectsUnder(db, req.params.id);
  const confirmed = req.query.confirm === '1' || req.query.confirm === 'true';
  if (live.length && !confirmed) {
    return res.status(409).json({
      requiresConfirmation: true,
      error: `${client.name} has ${live.length} project${live.length === 1 ? '' : 's'} still open. Close or move ${live.length === 1 ? 'it' : 'them'} first, mark the client closed instead, or confirm to archive the client and everything under it.`,
      activeProjects: live.map((p) => ({ id: p.id, name: p.name })),
    });
  }

  // Archiving the client archives its projects too — a project whose client is
  // hidden has nowhere to be reached from, so leaving them behind would put
  // them in a picker under a client that is no longer listed.
  const conn = await db.connect();
  try {
    await conn.query('BEGIN');
    await conn.query('UPDATE clients SET is_active = 0, archived_at = NOW() WHERE id = $1', [req.params.id]);
    // Stamped from the client's own row, so "archived with the client" is an
    // exact match rather than two NOW() calls that may land either side of a
    // second boundary.
    await conn.query(
      `UPDATE projects p JOIN clients c ON c.id = p.client_id
          SET p.is_active = 0, p.archived_at = c.archived_at
        WHERE p.client_id = $1 AND p.is_active = 1`,
      [req.params.id]
    );
    await conn.query('COMMIT');
  } catch (err) {
    await conn.query('ROLLBACK');
    throw err;
  } finally {
    conn.release();
  }
  console.log(`${req.user.email} archived client "${client.name}" and ${count} project(s) under it.`);
  return res.json({ ok: true, archived: true, projectCount: count });
});

// POST /api/clients/:id/restore — bring an archived client back.
//
// Its projects come back with it, because they went with it. A project that was
// already archived on its own before the client was stays archived: it was a
// separate decision and this is not the place to undo it.
router.post('/:id/restore', requirePermission('client.delete'), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM clients WHERE id = $1', [req.params.id]);
  const client = rows[0];
  if (!client) return res.status(404).json({ error: 'Client not found' });
  if (client.is_active) return res.json({ ok: true, restored: true, alreadyActive: true });

  const conn = await db.connect();
  try {
    await conn.query('BEGIN');
    // The projects first, and matched against the client's own archived_at
    // inside the database rather than by sending the timestamp out to JavaScript
    // and back. A DATETIME that round-trips through a Date can come back a
    // fraction different, and "the same moment" then quietly matches nothing.
    await conn.query(
      `UPDATE projects p JOIN clients c ON c.id = p.client_id
          SET p.is_active = 1, p.archived_at = NULL
        WHERE p.client_id = $1 AND p.is_active = 0 AND p.archived_at = c.archived_at`,
      [req.params.id]
    );
    await conn.query('UPDATE clients SET is_active = 1, archived_at = NULL WHERE id = $1', [req.params.id]);
    await conn.query('COMMIT');
  } catch (err) {
    await conn.query('ROLLBACK');
    throw err;
  } finally {
    conn.release();
  }
  console.log(`${req.user.email} restored client "${client.name}".`);
  res.json({ ok: true, restored: true });
});

// POST /api/clients/:id/close-deal  and  /reopen-deal
//
// The engagement, not the work. A closed deal takes no new projects and shows a
// badge wherever the client appears; the projects already under it are left
// running. Closing a deal is a commercial fact, and whether the work on it
// should stop is a separate call, made per project by whoever is running it.
router.post('/:id/close-deal', requirePermission('client.close'), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM clients WHERE id = $1', [req.params.id]);
  const client = rows[0];
  if (!client) return res.status(404).json({ error: 'Client not found' });
  if (client.is_system) {
    return res.status(409).json({ error: `${client.name} is where projects go when they have no client yet — it is not a client that can be closed.` });
  }
  if (client.deal_closed_at) return res.json({ ok: true, dealClosed: true, alreadyClosed: true });

  await db.query('UPDATE clients SET deal_closed_at = NOW() WHERE id = $1', [req.params.id]);
  const live = await lifecycle.activeProjectsUnder(db, req.params.id);
  console.log(`${req.user.email} closed the client "${client.name}" (${live.length} project(s) left running).`);
  res.json({
    ok: true,
    dealClosed: true,
    // Named so the browser can say "3 projects are still running" rather than
    // leaving somebody to wonder whether closing the deal stopped the work.
    stillRunning: live.map((p) => ({ id: p.id, name: p.name })),
  });
});

router.post('/:id/reopen-deal', requirePermission('client.close'), async (req, res) => {
  const { rows } = await db.query('SELECT * FROM clients WHERE id = $1', [req.params.id]);
  const client = rows[0];
  if (!client) return res.status(404).json({ error: 'Client not found' });
  await db.query('UPDATE clients SET deal_closed_at = NULL WHERE id = $1', [req.params.id]);
  console.log(`${req.user.email} reopened the client "${client.name}".`);
  res.json({ ok: true, dealClosed: false });
});

module.exports = router;
