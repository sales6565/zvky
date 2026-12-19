const { asyncRouter } = require('../async-router');
const reporting = require('../reporting');
const userProject = require('../user-project');

// See src/async-router.js: keeps a failed query from killing the process.
const router = asyncRouter();
const bcrypt = require('bcryptjs');
const { v4: uuid } = require('uuid');
const db = require('../db');
const { authenticate, requireCapability, requirePermission, can } = require('../middleware/auth');
const departments = require('../departments');
const departmentSettings = require('../department-settings');
const { roleKeys, activeRoles, isRole, roleDef, capabilitiesFor, isContributor } = require('../roles');
const activity = require('../activity');
const passwordPolicy = require('../password-policy');
const fs = require('node:fs');
const importFile = require('../import-file');
const userImport = require('../user-import');
const { uploadImport } = require('../upload');
const { userFields } = require('../user-fields');
const multer = require('multer');
const avatar = require('../avatar');
const { visibleProjects, hasFullAccess, mayAdministerUser, holds } = require('../permissions');
const rolePermissions = require('../role-permissions');
const authSessions = require('../auth-sessions');
const roleGroups = require('../role-groups');
const notifications = require('../notifications');
const deactivation = require('../user-deactivation');

// The cost used everywhere passwords are hashed in this codebase.
const BCRYPT_ROUNDS = 10;

/* The photo itself.
 *
 * Deliberately ABOVE router.use(authenticate), so it is reachable without a
 * token — and that is a decision worth stating rather than leaving to be
 * discovered.
 *
 * This app authenticates with an Authorization header. An <img src> cannot
 * send one, and avatars appear on every screen, so the alternatives were to
 * inline every photo as a data: URI in the JSON (which would put tens of
 * kilobytes per person into an asset list of sixty people) or to put the token
 * in the query string (which writes it into every proxy and access log). The
 * studio logo route already takes this shape, for the same reason.
 *
 * What protects a photo is therefore the URL: a version 4 UUID, 122 bits of
 * randomness, handed out only inside authenticated responses. It is a
 * capability, not a secret — anyone who is given the link can load the image.
 * That is the accepted trade for a face in a pipeline tool; it would not be
 * acceptable for anything else, so nothing else goes through here.
 *
 * 404 when there is no photo: the page then draws initials, which is the
 * documented fallback rather than a broken image icon.
 */
router.get('/:id/photo', async (req, res) => {
  const photo = await avatar.read(db, req.params.id).catch(() => null);
  if (!photo) return res.status(404).json({ error: 'This account has no profile photo.' });
  res.setHeader('Content-Type', photo.mime);
  /* Revalidated rather than trusted for a week: the page appends the upload
     time to the URL, so a new photo is a new URL and appears at once, but a
     browser that kept the old URL must not show a deleted photo for days. */
  res.setHeader('Cache-Control', 'private, max-age=300, must-revalidate');
  res.send(photo.buffer);
});

router.use(authenticate);

/* In memory, not on disk: it is one small image on its way into a row, so a
   temp file would only be something to clean up. The cap is enforced here so
   multer stops the upload early, and again in src/avatar.js so a request that
   reaches the module another way is still refused. */
const uploadPhoto = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: avatar.MAX_PHOTO_BYTES, files: 1 },
});

/* multer aborts an oversized upload before the route body runs, so the generic
   handler in server.js would answer "larger than this endpoint accepts" — true,
   but it does not say what the limit IS, which is the one thing someone
   choosing another file needs to know. Catch it here and say the number. */
const acceptPhoto = (req, res, next) => uploadPhoto.single('photo')(req, res, (err) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({
      error: `That image is over the ${Math.round(avatar.MAX_PHOTO_BYTES / 1024 / 1024)}MB limit.`,
      field: 'photo',
    });
  }
  return next(err);
});

/* Who may change whose photo.
 *
 * Your own, always — that needs no permission, the same way changing your own
 * password does not.
 *
 * Somebody else's needs "User Edit" AND the studio's existing rule about who
 * may administer whom (mayAdministerUser: an account with full studio access
 * can only be administered by another one). That is deliberately the same gate
 * as editing their name, email and role, rather than a new permission: a
 * person trusted to change what an account IS is trusted to change its
 * picture, and inventing a second rule for the same record is how two rules
 * drift apart.
 */
async function mayChangePhotoOf(actor, targetId) {
  if (actor.id === targetId) return { ok: true, self: true };
  if (!holds(actor, 'user.edit')) {
    return { ok: false, status: 403, error: 'You can only change your own profile photo.' };
  }
  const { rows } = await db.query('SELECT id, `role` FROM users WHERE id = $1', [targetId]);
  const target = rows[0];
  if (!target) return { ok: false, status: 404, error: 'User not found' };
  if (!mayAdministerUser(actor, target)) {
    return { ok: false, status: 403, error: 'That account can only be administered by another full-access account.' };
  }
  return { ok: true, self: false };
}

// "me" is spelled out so the page never has to interpolate the caller's own id.
const targetIdFor = (req) => (req.params.id === 'me' ? req.user.id : req.params.id);

// POST /api/users/:id/photo — set a profile photo. :id may be "me".
router.post('/:id/photo', acceptPhoto, async (req, res) => {
  const targetId = targetIdFor(req);
  const allowed = await mayChangePhotoOf(req.user, targetId);
  if (!allowed.ok) return res.status(allowed.status).json({ error: allowed.error });
  if (!req.file) return res.status(400).json({ error: 'Choose an image to upload.', field: 'photo' });

  const saved = await avatar.save(db, targetId, { buffer: req.file.buffer, mime: req.file.mimetype });
  if (!saved.ok) return res.status(saved.status).json({ error: saved.error, field: 'photo' });

  console.log(`${req.user.email} set the profile photo for `
    + `${allowed.self ? 'their own account' : targetId} (${saved.mime}, ${req.file.size} bytes).`);
  res.json({ ok: true, hasPhoto: true, photoUpdatedAt: new Date().toISOString() });
});

// DELETE /api/users/:id/photo — back to the initials avatar.
router.delete('/:id/photo', async (req, res) => {
  const targetId = targetIdFor(req);
  const allowed = await mayChangePhotoOf(req.user, targetId);
  if (!allowed.ok) return res.status(allowed.status).json({ error: allowed.error });
  await avatar.clear(db, targetId);
  console.log(`${req.user.email} removed the profile photo for `
    + `${allowed.self ? 'their own account' : targetId}.`);
  res.json({ ok: true, hasPhoto: false, photoUpdatedAt: null });
});

/* THE DEFAULT PASSWORD IS NOT HERE ANY MORE. See src/default-password.js.
 *
 * This file used to declare it:
 *
 *     const DEFAULT_PASSWORD = process.env.DEFAULT_USER_PASSWORD || '<a literal>';
 *
 * and the note above it said, in its own words, what was wrong: "A fixed value
 * in the source is a value everybody with the repository knows", followed by
 * advice to set the environment variable "so the value is not the one printed
 * here". That is a correct description of a problem and not a fix for it — the
 * string was still in the file, still worked on any deployment that had not set
 * the variable, and no reader could tell which deployments those were.
 *
 * SO THE VALUE NOW COMES FROM ONE RESOLVER: the Super Admin's configured value,
 * sealed under EMAIL_ENCRYPTION_KEY; failing that DEFAULT_USER_PASSWORD from
 * the environment; failing that NOTHING, and the three flows that want one
 * refuse and say what to set. The old comment's honest accounting of what a
 * shared default costs is kept at the top of src/reset-password-settings.js,
 * together with the two things that now narrow the window it described: the
 * forced change, which was already here, and the expiry, which is new.
 *
 * ALSO GONE: all three responses that returned the value. Creating a user,
 * importing users and resetting a password each handed it back as
 * `temporaryPassword` for the page to print. A password in a JSON body is in
 * the browser's memory, in any proxy that logs bodies and in any screenshot of
 * the screen that showed it.
 */
const defaultPassword = require('../default-password');
const resetSettings = require('../reset-password-settings');

// Which designations a given manager is allowed to hand out. Super admins can
// assign anything; an admin can staff up their own projects but cannot mint
// another account that manages users or sees the whole studio.
function assignableRolesFor(user) {
  const def = roleDef(user.role);
  // Keyed off the permission rather than the raw capability, so a grant of
  // user.add or user.change_role actually produces a list of roles to pick
  // from. Reading the capability here meant the route let somebody through and
  // then handed them an empty catalogue.
  if (!holds(user, 'user.add') && !holds(user, 'user.change_role')) return [];
  if (!def) return [];
  // Only roles that are still active can be handed out; a deactivated one
  // stays valid for whoever already holds it.
  const available = activeRoles().map((r) => r.key);
  if (def.projectScope === 'all') return available;
  return available.filter((key) => {
    const r = roleDef(key);
    return !r.manageUsers && r.projectScope !== 'all';
  });
}

// GET /api/users?search=&limit=&offset=&role=
// A studio-wide manager sees everyone; an admin sees only users they added.
router.get('/', requirePermission('user.view'), async (req, res) => {
  const {
    search = '', limit = 60, offset = 0, role, status, department,
  } = req.query;
  const params = [];
  let sql = 'SELECT id, name, email, role, manager_id, team_lead_id, reports_to_id, reports_to_l2_id, created_at, '
    + 'is_active, deactivated_at, deactivated_by, department_id, '
    + 'avatar_updated_at AS `photoUpdatedAt` FROM users WHERE 1=1';

  /* Active by DEFAULT, and that default is a decision rather than a
     convenience. The Users list is the studio's roster — who works here — and
     somebody who has left should not sit in it looking like a colleague. They
     are one filter away, never deleted, and the filter says how many there are
     so nobody has to guess whether the list is hiding anything.

     'all' and 'inactive' are the other two; anything else falls through to
     active rather than being refused, because a stale bookmark should show the
     roster rather than an error. */
  if (status === 'inactive') sql += ' AND is_active = 0';
  else if (status !== 'all') sql += ' AND is_active = 1';

  // No row filter. "User View" means the studio's people, for whoever a Super
  // Admin has trusted with it — this used to narrow to `manager_id = you`,
  // which meant accounts you personally clicked Add User for, so a role granted
  // the permission got an empty list. Full-access accounts stay in the roster
  // (leaving them out would make it wrong); what they are protected from is
  // being edited, in mayAdministerUser.
  /* WHAT "SEARCH USERS" SEARCHES, and it used to be less than the list shows.
   *
   * Reproduced before it was changed: a term typed as it appears on screen found nothing
   * in three ordinary cases, and the roster it was searching was right there behind it.
   *
   *   " Priya"        a leading space, which is what pasting a name gives you. The term
   *                   went into %…% raw, so the pattern asked for a space BEFORE the name
   *                   and "Priya Raman" does not have one. Zero results.
   *   "Priya  Raman"  a doubled inner space, the other half of the same paste. Zero.
   *   "Team Lead"     the DESIGNATION, which the list displays in its own column — and
   *                   which nothing in the query looked at. Zero.
   *
   * So the term is normalised — trimmed, and runs of whitespace collapsed to one — and the
   * designation is searchable by the words a person reads on the screen ("Team Lead") as
   * well as by its key ("team_lead"). Normalising the TERM rather than the column keeps
   * this one comparison per row; a REPLACE() over `name` would have to be evaluated for
   * every row in the table and buys only the case where a stored name itself holds a
   * double space, which the roster has other problems if it does.
   *
   * STILL NOT SEARCHABLE, and deliberately: the manager and the project, which the list
   * also displays. Both arrive by a later join — see the two lookups below — so putting
   * them in this WHERE means restructuring the query rather than widening a condition, and
   * the designation filter beside this box already answers "everyone who is a Team Lead"
   * without free text. Worth doing if the studio asks; not worth doing quietly. */
  if (search) {
    const term = String(search).trim().replace(/\s+/g, ' ').toLowerCase();
    if (term) {
      params.push(`%${term}%`);
      const like = `$${params.length}`;
      /* Designations whose LABEL or key contains the term — resolved here rather than in
         SQL, because the labels live in the roles reference table and a studio renames them
         in Settings. An unknown term matches no designation and the clause is left out
         entirely, so the common case stays two comparisons. */
      const byDesignation = roleKeys({ includeInactive: true })
        .filter((key) => {
          const def = roleDef(key) || {};
          return String(key).toLowerCase().includes(term)
            || String(def.label || '').toLowerCase().includes(term);
        });
      if (byDesignation.length) {
        params.push(byDesignation);
        sql += ` AND (lower(name) LIKE ${like} OR lower(email) LIKE ${like}`
          + ` OR role IN ($${params.length}))`;
      } else {
        sql += ` AND (lower(name) LIKE ${like} OR lower(email) LIKE ${like})`;
      }
    }
  }
  // `role` may be a single key or a comma-separated list, so the frontend can
  // ask for "anyone who can be assigned work" in one call.
  /* FILTER BY DEPARTMENT (Prompt 91). `none` is a first-class choice rather
     than an absence: "who has not been put in one yet" is the question this
     list gets asked while a studio is filling the field in, and a filter that
     could only name a department could not answer it. An id that is not a
     number is ignored rather than refused — a stale bookmark should show the
     roster, the same decision the status filter above makes. */
  if (department === 'none') sql += ' AND department_id IS NULL';
  else if (department) {
    /* The id is a CHAR(36) uuid like every other id in this schema, NOT a
       number — an earlier draft guarded this with Number.isFinite and the
       filter silently did nothing, showing the whole roster under every
       department. Parameterised, so an id that matches nothing returns an
       empty list rather than an error: saying "nobody" about a department
       that has been removed is the truthful answer. */
    params.push(String(department));
    sql += ` AND department_id = $${params.length}`;
  }

  if (role) {
    const wanted = String(role).split(',').map((r) => r.trim()).filter(isRole);
    if (!wanted.length) return res.json({ users: [], total: 0 });
    params.push(wanted);
    sql += ` AND role IN ($${params.length})`;
  }

  const { rows: countRows } = await db.query(`SELECT COUNT(*) AS n FROM (${sql}) x`, params);
  sql += ' ORDER BY name';
  params.push(Number(limit));
  sql += ` LIMIT $${params.length}`;
  params.push(Number(offset));
  sql += ` OFFSET $${params.length}`;

  const { rows } = await db.query(sql, params);

  // Resolve each row's manager name and project for the list, in two queries
  // rather than per row.
  const ids = rows.map((r) => r.id);
  /* BOTH lines resolved in the one query. Two queries would be two round trips
     for the same lookup, and the second line's manager is very often already in
     the first line's set. */
  const managerIds = [...new Set([
    ...rows.map((r) => r.reports_to_id),
    ...rows.map((r) => r.reports_to_l2_id),
  ].filter(Boolean))];
  const projects = await userProject.projectsForUsers(db, ids);
  /* Department NAMES in one lookup, the same shape as the manager names above:
     the rows carry only the id, so one query answers the whole page rather than
     one per row. A rename therefore reaches this list the moment it is saved,
     because nothing here stores the word. */
  const departmentNames = new Map();
  const departmentIds = [...new Set(rows.map((r) => r.department_id).filter(Boolean))];
  if (departmentIds.length) {
    const { rows: found } = await db.query('SELECT id, `name` FROM departments WHERE id IN (?)', [departmentIds]);
    for (const d of found) departmentNames.set(d.id, d.name);
  }
  const managers = new Map();
  if (managerIds.length) {
    const { rows: found } = await db.query('SELECT id, `name` FROM users WHERE id IN (?)', [managerIds]);
    for (const m of found) managers.set(m.id, m.name);
  }

  res.json({
    users: rows.map((row) => {
      const top = reporting.isTopOfHierarchy(row.role);
      const project = projects.get(row.id) || null;
      return {
        ...row,
        topOfHierarchy: top,
        /* Boolean, not the raw 0/1 MySQL hands back: `0` is falsy in JavaScript
           but truthy once it has been through JSON into a template, and a badge
           driven by the raw column would have read "Active" for everybody. */
        isActive: row.is_active !== 0,
        deactivatedAt: row.deactivated_at || null,
        deactivatedBy: row.deactivated_by || null,
        // Leadership has no reporting line at all, rather than an empty one.
        /* LEVEL 1. The same column, the same rule: leadership has no reporting
           line at all, rather than an empty one. */
        reportsToId: top ? null : row.reports_to_id || null,
        reportsToName: top ? null : (row.reports_to_id ? managers.get(row.reports_to_id) || null : null),
        /* LEVEL 2, and NOT suppressed for leadership. The first line is the
           real chain, which a Managing Director sits at the top of; the second
           is an independent note, and somebody at the top can perfectly well
           have a dotted line recorded beside them. */
        reportsToL2Id: row.reports_to_l2_id || null,
        reportsToL2Name: row.reports_to_l2_id ? managers.get(row.reports_to_l2_id) || null : null,
        projectId: project ? project.id : null,
        projectName: project ? project.name : null,
        departmentId: row.department_id || null,
        departmentName: row.department_id ? departmentNames.get(row.department_id) || null : null,
      };
    }),
    total: Number(countRows[0].n),
    /* Both totals, always, whichever filter is on. A list that can hide people
       has to say how many it is hiding, or "we have 12 staff" quietly becomes
       wrong the first time somebody leaves. */
    counts: await (async () => {
      const { rows: c } = await db.query(
        'SELECT SUM(is_active = 1) AS active, SUM(is_active = 0) AS inactive FROM users');
      return { active: Number(c[0].active) || 0, inactive: Number(c[0].inactive) || 0 };
    })(),
    status: status === 'inactive' ? 'inactive' : (status === 'all' ? 'all' : 'active'),
  });
});

// POST /api/users — create an account with one of the studio's designations.
/* THE DEPARTMENT ON A USER RECORD (Prompt 91 Part C).
 *
 * One resolver for Add and Edit, because the three rules are the same in both
 * and the only difference is what "absent" means:
 *
 *   setting one at all needs users.assign_department. The key is as wide as
 *     user.add and user.edit, so this almost never refuses anybody who got
 *     this far — but a studio CAN take it away without also taking away user
 *     editing, and then this is what holds.
 *   a NEW assignment must be to an ACTIVE department. Somebody already in an
 *     inactive one keeps it: deactivating reorganises the future, not the past.
 *   null clears it, and clearing is always allowed, inactive or not.
 *
 * ABSENT IS NOT null. A PATCH that does not mention the department must leave
 * it alone — otherwise every edit of somebody's name would quietly empty it.
 */
async function resolveDepartment(req, { present, value, currentId = null }) {
  if (!present) return { ok: true, change: false };
  if (!can(req, 'users.assign_department')) {
    return { ok: false, status: 403,
      error: 'You cannot set which department somebody is in.' };
  }
  if (value === null || value === '' || value === undefined) {
    return { ok: true, change: true, departmentId: null };
  }
  const dept = await departments.byId(db, value);
  if (!dept) return { ok: false, status: 404, error: 'That department does not exist.' };
  if (!dept.active && dept.id !== currentId) {
    return { ok: false, status: 409,
      error: `"${dept.name}" is inactive, so nobody new can be put in it.` };
  }
  return { ok: true, change: true, departmentId: dept.id, department: dept };
}

router.post('/', requirePermission('user.add'), async (req, res) => {
  const { name, email, role, teamLeadId, projectId, password, departmentId } = req.body || {};
  if (!name || !email || !role) return res.status(400).json({ error: 'Name, email, and role are required' });

  /* THE SWITCH IS ASKED ONLY ON CREATE, which is what "required when ADDING a
     user" means and is the whole of its safety: the many people who already
     exist without a department are never blocked from anything by it. */
  const wantDept = await resolveDepartment(req, {
    present: departmentId !== undefined, value: departmentId });
  if (!wantDept.ok) return res.status(wantDept.status).json({ error: wantDept.error });
  if (departmentSettings.required() && !wantDept.departmentId) {
    return res.status(400).json({ field: 'departmentId',
      error: 'Choose a department for this person.' });
  }
  if (!isRole(role)) return res.status(400).json({ error: 'Invalid role' });
  if (!assignableRolesFor(req.user).includes(role)) {
    return res.status(403).json({ error: `You cannot create accounts with the ${roleDef(role).label} role` });
  }

  // Only when an administrator types one. The generated default below is a
  // temporary credential the new user is expected to replace on first sign-in.
  if (password !== undefined && password !== '') {
    const verdict = passwordPolicy.check(password);
    if (!verdict.valid) return res.status(400).json({ error: verdict.message, failed: verdict.failed });
  }

  const { rows: existing } = await db.query('SELECT 1 AS ok FROM users WHERE lower(email) = lower($1)', [email]);
  if (existing.length) return res.status(409).json({ error: 'That email is already in use' });

  const def = roleDef(role);
  /* THE SAME RESOLVER THE RESET USES, so a studio has one default and not two.
     Refused rather than falling back to a value from the source — see the note
     at the top of this file. A caller that supplied a password is unaffected. */
  let initial = password;
  if (!initial) {
    const resolved = defaultPassword.resolve();
    if (!resolved.value) {
      return res.status(409).json({ code: 'no_default_password', error: defaultPassword.refusal() });
    }
    initial = resolved.value;
  }
  const hash = await bcrypt.hash(initial, 10);
  const id = uuid();

  /* Only contributors report to a lead; a lead or coordinator does not.
     isContributor, not `assignable` — a lead is assigned work now, and must
     not pick up a reporting line as a side effect of that. */
  const leadId = isContributor(def) ? teamLeadId || null : null;

  await db.query(
    `INSERT INTO users (id, name, email, password_hash, role, manager_id, team_lead_id,
                        department_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, name.trim(), email.trim(), hash, role, req.user.id, leadId,
      wantDept.departmentId || null]
  );

  // Attach them to the project they were created for, on whichever side of the
  // project their role sits.
  //
  // Through the same helper Edit User uses, so all three tables are covered.
  // This branch used to name only the coordinator and lead tables, so creating
  // a contributor "on" a project attached them to nothing — the account looked
  // staffed and the permission checks disagreed.
  if (projectId) {
    await userProject.setProject(db, id, projectId, role);
  }

  const { rows } = await db.query(
    'SELECT id, name, email, role, manager_id, team_lead_id, '
    /* THE DEPARTMENT IN THE REPLY, so the form that just set it can show it
       back rather than having to re-read the user to find out whether it
       took. A hand-written column list, so it is added here as well as to
       userFields(); the two are different projections on purpose — this one
       is the smallest a create needs. */
    + 'department_id AS `departmentId` FROM users WHERE id = $1',
    [id]
  );
  req.activity({
    module: 'users', action: 'user.create', entityType: 'user',
    entityId: rows[0].id, entityLabel: rows[0].name,
    summary: `Added ${rows[0].name} <${rows[0].email}> as ${activity.labelForRole(role)}`,
  });
  res.status(201).json({
    user: { ...rows[0], capabilities: capabilitiesFor(role) },
    /* NO PASSWORD IN THIS BODY either. It carried `temporaryPassword` so the
       page could print it; the admin is told the account got the default. */
    usedDefault: !password,
  });
});

// One shape for a user everywhere: the row plus the two things this screen
// edits, resolved to names rather than ids so the caller does not have to look
// them up again.
/* Aliased to u., for the queries that join. Deliberately never u.* — see
   src/user-fields.js: `users` carries the profile photo as a MEDIUMBLOB now,
   and this row is sent to the browser. */
const USER_COLUMNS =
  'u.id, u.`name`, u.email, u.`role`, u.manager_id, u.team_lead_id, u.reports_to_id, u.reports_to_l2_id, u.created_at, '
  /* THE DEPARTMENT (Prompt 91), so an edit that sets it can show it back
     instead of leaving the form to re-read the user to find out whether it
     took. It belongs HERE and not only in src/user-fields.js, which this
     constant SHADOWS: that one is the full profile list and this one is the
     deliberately short, photo-free projection the comment above describes. I
     added the column to the other one first and the field simply never
     appeared, which is exactly how a shadowed name fails — quietly, with both
     edits looking correct. */
  + 'u.department_id AS `departmentId`, '
  + 'u.avatar_updated_at AS `photoUpdatedAt`';

async function describeUser(row) {
  const project = await userProject.currentProject(db, row.id);
  const top = reporting.isTopOfHierarchy(row.role);
  const person = async (id) => {
    if (!id) return null;
    const { rows } = await db.query('SELECT id, `name`, email, `role` FROM users WHERE id = $1', [id]);
    return rows.length
      ? { id: rows[0].id, name: rows[0].name, email: rows[0].email, role: rows[0].role }
      : null;
  };
  const manager = top ? null : await person(row.reports_to_id);
  /* Level 2 is resolved whatever the designation — see the note on the list
     payload: the top of the chain can still have a second line recorded. */
  const managerL2 = await person(row.reports_to_l2_id);
  return {
    ...row,
    capabilities: capabilitiesFor(row.role),
    // Leadership reports to no one, so the field is absent rather than empty —
    // an empty dropdown reads as "not filled in yet", which is a different
    // thing and the one that invites somebody to fill it in.
    topOfHierarchy: top,
    reportsTo: manager,
    reportsToId: top ? null : row.reports_to_id || null,
    reportsToL2: managerL2,
    reportsToL2Id: row.reports_to_l2_id || null,
    project: project ? { id: project.id, name: project.name, code: project.code } : null,
    projectId: project ? project.id : null,
  };
}

// PATCH /api/users/:id — change someone's designation (or their reporting line).
router.patch('/:id', requirePermission('user.edit'), async (req, res) => {
  const { rows } = await db.query(`SELECT ${userFields()} FROM users WHERE id = $1`, [req.params.id]);
  const target = rows[0];
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (!mayAdministerUser(req.user, target)) {
    return res.status(403).json({ error: 'Accounts with full studio access cannot be changed here' });
  }

  const { name, email, role, teamLeadId, reportsToId, reportsToL2Id, projectId,
    departmentId } = req.body || {};

  const wantDept = await resolveDepartment(req, {
    present: departmentId !== undefined, value: departmentId,
    currentId: target.department_id || null });
  if (!wantDept.ok) return res.status(wantDept.status).json({ error: wantDept.error });

  // Editing a user and changing their role, project or reporting line are
  // separate permissions: somebody may be trusted to correct a name without
  // being trusted to promote people.
  for (const [field, key, present] of [
    ['role', 'user.change_role', role !== undefined],
    ['projectId', 'user.change_project', projectId !== undefined],
    ['reportsToId', 'user.change_reporting', reportsToId !== undefined],
    /* The same permission as the first line. They are two halves of one fact
       about the org chart, and a studio that trusts somebody to record one
       trusts them to record the other. */
    ['reportsToL2Id', 'user.change_reporting', reportsToL2Id !== undefined],
  ]) {
    if (present && !can(req, key)) {
      return res.status(403).json({ error: `You do not have permission to change ${field}.`, field });
    }
  }
  /* PLACEHOLDERS ARE NUMBERED FROM `values`, NOT FROM `fields`.
   *
   * Two of the pushes below add a field with NO value — `team_lead_id = NULL`
   * when a designation stops being assignable, and `reports_to_id = NULL` when
   * somebody is promoted to the top. Numbering from fields.length assumed the
   * two arrays stayed the same length, so one valueless field shifted every
   * later placeholder by one and each following column was written with the
   * NEXT column's value.
   *
   * This was reachable before the second reporting line existed — saving a
   * non-assignable designation and a reporting line in one edit wrote the wrong
   * manager id — and adding a second column after the NULL pushes made it
   * happen on an ordinary save. values.length is the only correct basis: $n
   * addresses values[n-1] and nothing else. */
  const fields = [];
  const values = [];

  // --- name and email -------------------------------------------------------
  //
  // What user.edit means on its own. Without these it meant nothing: the three
  // fields this endpoint could write were each behind their own permission, so
  // a role granted only user.edit could reach the handler and then change
  // nothing about the account.
  //
  // Validated the same way POST does, because it is the same record.
  if (name !== undefined) {
    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Name cannot be blank', field: 'name' });
    }
    if (name.trim().length > 255) {
      return res.status(400).json({ error: 'Name is too long (255 characters at most)', field: 'name' });
    }
    fields.push(`name = $${values.length + 1}`);
    values.push(name.trim());
  }
  if (email !== undefined) {
    if (typeof email !== 'string' || !email.trim()) {
      return res.status(400).json({ error: 'Email cannot be blank', field: 'email' });
    }
    const { rows: clash } = await db.query(
      'SELECT 1 AS ok FROM users WHERE lower(email) = lower($1) AND id <> $2',
      [email.trim(), req.params.id]
    );
    if (clash.length) return res.status(409).json({ error: 'That email is already in use', field: 'email' });
    fields.push(`email = $${values.length + 1}`);
    values.push(email.trim());
  }

  // The role after this edit, which is what every rule below is judged against
  // — not the one the account holds now.
  const nextRole = role === undefined ? target.role : role;

  if (role !== undefined) {
    if (!isRole(role)) return res.status(400).json({ error: 'Invalid role' });
    if (!assignableRolesFor(req.user).includes(role)) {
      return res.status(403).json({ error: `You cannot assign the ${roleDef(role).label} role` });
    }
    fields.push(`role = $${values.length + 1}`);
    values.push(role);
    // A designation that does not report to a lead has no reporting lead.
    if (!isContributor(roleDef(role))) {
      fields.push('team_lead_id = NULL');
    }
  }
  if (teamLeadId !== undefined && (role === undefined || isContributor(roleDef(role)))) {
    fields.push(`team_lead_id = $${values.length + 1}`);
    values.push(teamLeadId || null);
  }

  // --- the reporting line ---------------------------------------------------
  const movingToTop = reporting.isTopOfHierarchy(nextRole);

  if (movingToTop) {
    // Promoted to the top of the hierarchy: whatever reporting line they had is
    // cleared here rather than left for the form to remember to send. Sending
    // one anyway is refused below, so the two cannot disagree.
    if (reportsToId) {
      return res.status(400).json({
        error: `${roleDef(nextRole).label} sits at the top of the hierarchy and does not report to anyone.`,
        field: 'reportsToId',
      });
    }
    if (target.reports_to_id) fields.push('reports_to_id = NULL');
  } else if (reportsToId !== undefined) {
    const verdict = await reporting.validateManager(db, { ...target, role: nextRole }, reportsToId || null);
    if (!verdict.ok) {
      return res.status(verdict.status).json({ error: verdict.error, field: verdict.field, chain: verdict.chain });
    }
    fields.push(`reports_to_id = $${values.length + 1}`);
    values.push(verdict.managerId);
  }

  /* LEVEL 2, INDEPENDENT OF LEVEL 1 IN BOTH DIRECTIONS.
   *
   * Outside the movingToTop branch above on purpose: promoting somebody to the
   * top of the hierarchy clears their real reporting line, and that is a fact
   * about the chain. The second line is a note beside it — a dotted line to a
   * function head — and clearing it as a side effect of a promotion would
   * delete something nobody asked to delete. It is only ever changed by being
   * sent. */
  if (reportsToL2Id !== undefined) {
    const verdict = await reporting.validateSecondLevel(db, target, reportsToL2Id || null);
    if (!verdict.ok) {
      return res.status(verdict.status).json({ error: verdict.error, field: verdict.field });
    }
    fields.push(`reports_to_l2_id = $${values.length + 1}`);
    values.push(verdict.managerId);
  }

  // --- the project ----------------------------------------------------------
  if (projectId !== undefined && projectId !== null && projectId !== '') {
    if (!(await userProject.exists(db, projectId))) {
      return res.status(400).json({ error: 'That project does not exist.', field: 'projectId' });
    }
  }

  /* THE DEPARTMENT JOINS THE SAME UPDATE, so one edit is one statement and one
     row version. Added here rather than beside the other fields because the
     permission and the active check happened above, before anything else was
     decided — a refusal must not land after half the edit has been built. */
  if (wantDept.change) {
    fields.push(`department_id = $${values.length + 1}`);
    values.push(wantDept.departmentId);
  }

  if (!fields.length && projectId === undefined) {
    return res.status(400).json({ error: 'Nothing to update' });
  }

  if (fields.length) {
    values.push(req.params.id);
    await db.query(`UPDATE users SET ${fields.join(', ')} WHERE id = $${values.length}`, values);
  }

  if (projectId !== undefined) {
    await userProject.setProject(db, req.params.id, projectId || null, nextRole);
  } else if (role !== undefined) {
    // The designation changed but the project did not. Move the membership to
    // the side of the project the new designation belongs on, so a coordinator
    // promoted to lead does not keep a coordinator row the permission checks
    // would still honour.
    await userProject.moveForRole(db, req.params.id, nextRole);
  }

  const { rows: updated } = await db.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1`, [req.params.id]);

  /* Before and after on the fields an administrator actually changes here.
     Only what differs is kept, so moving one person's reporting line reads as
     one change rather than as five fields that mostly stayed the same. */
  const after = updated[0] || {};
  const changes = activity.diff(
    { role: target.role, reportsToId: target.reports_to_id, teamLeadId: target.team_lead_id,
      managerId: target.manager_id, name: target.name, email: target.email },
    { role: after.role, reportsToId: after.reports_to_id, teamLeadId: after.team_lead_id,
      managerId: after.manager_id, name: after.name, email: after.email }
  );
  if (changes) {
    req.activity({
      module: 'users', action: 'user.update', entityType: 'user',
      entityId: target.id, entityLabel: after.name || target.name,
      summary: `Updated ${after.name || target.name}`
        + (changes.role ? ` — designation ${activity.labelForRole(changes.role.from)} → ${activity.labelForRole(changes.role.to)}` : ''),
      changes,
    });
  } else {
    req.activitySkip();
  }

  res.json({ user: await describeUser(updated[0]) });
});

// DELETE /api/users/:id

/* ---------- deactivation ----------------------------------------------------
 *
 * Its own permission, and its own guards. Deactivating somebody is neither
 * editing them nor removing them: it ends their access while keeping every
 * record of what they did, which is the thing a studio actually needs when
 * somebody leaves. See src/user-deactivation.js for what moves and what stays.
 */

/* Look before you leap. Returns what deactivating this person WOULD do,
 * changing nothing, so the confirmation can name the work about to move and the
 * people about to be left reporting to a switched-off account. */
router.get('/:id/deactivation-impact', requirePermission('user.deactivate'), async (req, res) => {
  const { rows } = await db.query(`SELECT ${userFields()} FROM users WHERE id = $1`, [req.params.id]);
  const target = rows[0];
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (!mayAdministerUser(req.user, target)) {
    return res.status(403).json({ error: 'You do not have permission to do that' });
  }
  const impact = await deactivation.impact(db, target.id);
  return res.json({
    user: { id: target.id, name: target.name, email: target.email, role: target.role,
      isActive: target.is_active !== 0 },
    ...impact,
  });
});

router.post('/:id/deactivate', requirePermission('user.deactivate'), async (req, res) => {
  const { rows } = await db.query(`SELECT ${userFields()} FROM users WHERE id = $1`, [req.params.id]);
  const target = rows[0];
  if (!target) return res.status(404).json({ error: 'User not found' });

  /* THE LOCKOUT GUARD. Deactivating yourself ends your own session on the next
     request, and if you were the last person who could turn accounts back on,
     nobody can undo it from inside the application. Refused outright rather
     than confirmed: there is no legitimate reason to suspend your own account
     from the screen you administer other people from. */
  if (target.id === req.user.id) {
    return res.status(403).json({
      error: 'You cannot deactivate your own account — you would be signed out with no way back in.',
    });
  }
  /* The same rule as removal: an account with full studio access can undo
     anything done here, so switching one off is a deliberate act that goes
     through a demotion first. Without this, one full-access account could lock
     out another and the studio would have no way back. */
  if (hasFullAccess(target)) {
    return res.status(403).json({
      error: 'Accounts with full studio access cannot be deactivated here. Change the designation first.',
    });
  }
  if (!mayAdministerUser(req.user, target)) {
    return res.status(403).json({ error: 'You do not have permission to do that' });
  }
  if (target.is_active === 0) {
    return res.status(409).json({ error: `${target.name} is already deactivated.` });
  }

  const done = await deactivation.deactivate(db, target.id, req.user.email);

  /* What ACTUALLY happened, not what was predicted — the two can differ if
     somebody picked work up between the confirmation and the button. */
  req.activity({
    module: 'users', action: 'user.deactivate', entityType: 'user',
    entityId: target.id, entityLabel: target.name,
    summary: `Deactivated ${target.name} <${target.email}>`
      + (done.openAssets.length
        ? `; ${done.openAssets.length} unfinished task${done.openAssets.length === 1 ? '' : 's'} returned to Not Assigned`
        : '; no unfinished tasks to reassign')
      + (done.directReports.length
        ? `; ${done.directReports.length} ${done.directReports.length === 1 ? 'person' : 'people'} still report to them`
        : ''),
    changes: { account: { from: 'Active', to: 'Inactive' } },
  });

  return res.json({ ok: true, ...done });
});

router.post('/:id/reactivate', requirePermission('user.deactivate'), async (req, res) => {
  const { rows } = await db.query(`SELECT ${userFields()} FROM users WHERE id = $1`, [req.params.id]);
  const target = rows[0];
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (!mayAdministerUser(req.user, target)) {
    return res.status(403).json({ error: 'You do not have permission to do that' });
  }
  if (target.is_active !== 0) {
    return res.status(409).json({ error: `${target.name} is already active.` });
  }

  await deactivation.reactivate(db, target.id);
  req.activity({
    module: 'users', action: 'user.reactivate', entityType: 'user',
    entityId: target.id, entityLabel: target.name,
    summary: `Reactivated ${target.name} <${target.email}>. Work unassigned at the time was not given back.`,
    changes: { account: { from: 'Inactive', to: 'Active' } },
  });
  return res.json({ ok: true });
});

router.delete('/:id', requirePermission('user.delete'), async (req, res) => {
  const { rows } = await db.query(`SELECT ${userFields()} FROM users WHERE id = $1`, [req.params.id]);
  const target = rows[0];
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target.id === req.user.id) return res.status(403).json({ error: 'You cannot remove your own account' });
  // Anyone at the full-access tier, not only the Super Admin role: these
  // accounts can undo any change made here, so removing one is a deliberate
  // act rather than a row in a list. This holds for EVERY caller, including
  // another full-access account — demote first, then remove. Editing is the
  // looser rule below it, which is what makes the demotion possible.
  if (hasFullAccess(target)) {
    return res.status(403).json({ error: 'Accounts with full studio access cannot be removed here' });
  }
  if (!mayAdministerUser(req.user, target)) {
    return res.status(403).json({ error: 'You do not have permission to do that' });
  }
  req.activity({
    module: 'users', action: 'user.delete', entityType: 'user',
    entityId: target.id, entityLabel: target.name,
    summary: `Removed the account for ${target.name} <${target.email}>`,
    changes: { account: { from: `${target.name} (${activity.labelForRole(target.role)})`, to: null } },
  });
  await db.query('DELETE FROM users WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

/* POST /api/users/:id/reset-password — give somebody a temporary password.
 *
 * The shape of this is a security decision, not a convenience one.
 *
 * WHY A GENERATED PASSWORD RATHER THAN ONE THE ADMINISTRATOR TYPES. If the
 * person doing the reset chooses the value, they know a password the account
 * holder may keep — and every later action on that account is deniable. A
 * generated one that must be replaced before the account can do anything is a
 * credential with a single use and a short life. Nobody, at any permission
 * level, ever learns the password somebody actually chooses.
 *
 * WHERE IT GOES. Back in this response, once, for the person doing the reset to
 * hand over. This deployment has no mail transport — there is no SMTP
 * configuration and no mail dependency in package.json — so an email cannot be
 * the delivery route, and pretending otherwise would mean an account locked out
 * with its password in a message nobody sent. The account holder is told in the
 * app that their password was reset and that they must change it; the value
 * itself travels by whatever channel the two people already use.
 *
 * WHO MAY DO IT TO WHOM. Resetting a password is taking over an account, so
 * this cannot be a ladder: somebody granted this permission must not be able to
 * reset the password of an account that could take the permission away again.
 * The test is by PERMISSION, not by role name — you may not reset an account
 * that holds settings.permissions unless you hold it yourself.
 *
 * AND NOT YOUR OWN. Your own password is changed from Profile, with the current
 * one, which is a different act with a different check. Resetting your own here
 * would sign you out of your own session to no purpose.
 */
/* ===========================================================================
 * SOMEBODY ELSE'S REMEMBERED SESSIONS (Prompt 88 Part A item 5).
 *
 * HERE RATHER THAN ON /auth/sessions, which reads its user id from the token and
 * never from the request — so there is no shape of call to that route that
 * reaches another account. Acting upon another person's account belongs in this
 * file, where every such act already lives behind a permission and an audit
 * entry, and this is deliberately gated by the same key as resetting their
 * password: ending somebody's sessions and changing their password are the same
 * act of taking an account back, and a studio that trusts a designation with
 * one trusts it with the other.
 *
 * A COUNT AND NO DETAIL. The device labels and addresses are shown to the person
 * whose sessions they are — "signed in from somewhere I do not recognise" is
 * their question to ask. An administrator needs to know HOW MANY there are so
 * they can decide whether to end them; which cafe somebody's laptop was in is
 * not an administrator's business and is not sent here.
 */
router.get('/:id/sessions', requirePermission('user.reset_password'), async (req, res) => {
  const { rows } = await db.query(`SELECT ${userFields()} FROM users WHERE id = $1`, [req.params.id]);
  const target = rows[0];
  if (!target) return res.status(404).json({ error: 'That account no longer exists.' });
  if (!mayAdministerUser(req.user, target)) {
    return res.status(403).json({ error: 'You do not have permission to do that' });
  }
  res.json({ count: await authSessions.countFor(db, target.id) });
});

router.post('/:id/sessions/revoke-all', requirePermission('user.reset_password'), async (req, res) => {
  const { rows } = await db.query(`SELECT ${userFields()} FROM users WHERE id = $1`, [req.params.id]);
  const target = rows[0];
  if (!target) return res.status(404).json({ error: 'That account no longer exists.' });
  if (!mayAdministerUser(req.user, target)) {
    return res.status(403).json({ error: 'You do not have permission to do that' });
  }

  const n = await authSessions.revokeAllFor(db, target.id, req.user.id);
  req.activity({
    module: 'users', action: 'user.sessions_revoked', entityType: 'user',
    entityId: target.id, entityLabel: target.name,
    summary: `Signed ${target.name} out of ${n} remembered device${n === 1 ? '' : 's'}`,
    /* NO PASSWORD CHANGED, which is the difference from a reset and is worth
       stating in the entry: this ends the sessions and leaves the credential
       alone, so the person can sign straight back in. */
    changes: { passwordChanged: { from: 'no', to: 'no' } },
  });
  res.json({ ok: true, revoked: n });
});

router.post('/:id/reset-password', requirePermission('user.reset_password'), async (req, res) => {
  const { rows } = await db.query(`SELECT ${userFields()} FROM users WHERE id = $1`, [req.params.id]);
  const target = rows[0];
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target.id === req.user.id) {
    return res.status(400).json({
      error: 'Change your own password from Profile, where it asks for your current one.',
    });
  }
  if (!mayAdministerUser(req.user, target)) {
    return res.status(403).json({ error: 'You do not have permission to do that' });
  }

  /* The escalation guard, asked of everything the TARGET holds: their role,
     their role's groups, and any group they were added to individually.

     The last of those cannot currently carry this key — settings.permissions is
     in role-groups' NEVER_GRANTABLE list, so no group may grant it — but asking
     the complete question costs one read and means this guard does not quietly
     become wrong if that list ever changes. */
  const theirs = await rolePermissions.effectiveFor(db, target.role, target.id)
    .catch(() => new Set());
  if (theirs.has('settings.permissions') && !can(req, 'settings.permissions')) {
    return res.status(403).json({
      error: `${target.name} can change who may do what, so only somebody who can do the same may `
        + 'reset their password.',
    });
  }

  /* THE CONFIGURED DEFAULT, UNSEALED HERE AND NOWHERE ELSE.
   *
   * resolve() is the Super Admin's value first, DEFAULT_USER_PASSWORD second,
   * nothing third — see src/default-password.js. The value lives in this
   * function for exactly as long as it takes bcrypt to hash it: it is not
   * logged, not audited, not notified, not returned, and not held in any
   * module's cache in readable form.
   *
   * NOTHING IS WRITTEN WHEN THERE IS NONE. The refusal comes before the UPDATE,
   * so a studio with no default and no environment variable gets a sentence
   * naming what to set and an account that is exactly as it was. */
  const resolved = defaultPassword.resolve();
  if (!resolved.value) {
    return res.status(409).json({ code: 'no_default_password', error: defaultPassword.refusal() });
  }
  const hash = await bcrypt.hash(resolved.value, BCRYPT_ROUNDS);

  /* WHETHER THEY MUST CHOOSE A NEW ONE. The switch, which ships ON. Off is a
     studio that would rather hand out a working password than make somebody
     change it at the door; it is their call and the expiry still applies. */
  const force = resetSettings.forceChange() ? 1 : 0;

  /* Moving password_changed_at is what signs the account's other devices out —
     see the `pwd` claim in src/routes/auth.js. An account whose password has
     just been taken over by somebody else is exactly the case that has to end
     its existing sessions.
     
     password_reset_at is when the clock on the default starts. Separate from
     password_changed_at because the two answer different questions: one is "are
     your old tokens still good", the other is "has this default run out" —
     and a person who then changes their password moves the first and clears the
     second, which is what stops the expiry firing on a password they chose. */
  const changedAt = Date.now();
  await db.query(
    `UPDATE users SET password_hash = $1, password_changed_at = $2,
       must_change_password = $3, password_reset_at = $2 WHERE id = $4`,
    [hash, changedAt, force, target.id]
  );

  /* NEVER THE VALUE IN THE LOG, and now not even which of the two sources it
     came from in a way that narrows it — `source` is the word "configured" or
     "environment", which tells an investigator where to look without telling
     them what to type. */
  /* AND EVERY REMEMBERED SESSION OF THEIRS (Prompt 88 Part A). A reset exists
     to take an account back from whoever has it; leaving a 30-day session alive
     on a device somebody else holds would leave them signed in with the
     password changed under them, which is the opposite of the point. */
  await authSessions.revokeAllFor(db, target.id, req.user.id).catch(() => {});

  console.log(`${req.user.email} reset the password for ${target.email} (${resolved.source} default).`);
  req.activity({
    module: 'users', action: 'user.reset_password', entityType: 'user',
    entityId: target.id, entityLabel: target.name,
    summary: `Reset the password for ${target.name} <${target.email}> to the default password`,
  });
  /* Failing to tell them must not fail the reset — the same rule the rest of
     this module follows. A password already changed and a notification that
     did not land is recoverable; a reset that refused halfway is not.
     
     THE NOTICE CARRIES NO PASSWORD, and could not: notifications.passwordReset
     takes the two user ids and a kind, and the sentence is rendered from the
     kind. There is no password-reset EMAIL path in this deployment — no kind
     for it in src/email-notifications.js — so the in-app notice is the whole of
     what is sent. */
  await notifications.passwordReset(db, { userId: target.id, byId: req.user.id }).catch(() => {});

  res.json({
    ok: true,
    user: { id: target.id, name: target.name, email: target.email },
    /* NO PASSWORD IN THIS BODY. It used to carry `temporaryPassword` for the
       page to print on screen; the admin is now told that the reset used the
       default, which they already know, and nothing that could be screenshotted
       or logged by a proxy. */
    usedDefault: true,
    mustChange: Boolean(force),
    message: 'Password reset to the default password. Tell the user to sign in and change it.',
  });
});

// GET /api/users/import-template.csv — the sample file for the user import.
// Generated from the same column definitions the import validates against, so
// it cannot describe a format that would then be rejected.
router.get('/import-template.csv', requirePermission('user.bulk_upload'), (req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="zvky-user-import-template.csv"');
  res.send(userImport.buildTemplateCsv());
});

// GET /api/users/import-format — what the user importer expects, for the UI.
router.get('/import-format', requirePermission('user.bulk_upload'), (req, res) => {
  res.json(userImport.describeFormat());
});

// A file whose headers are the *other* importer's template. Saying so by name
// is more use than listing missing columns and leaving someone to work out
// that they picked the wrong button.
function looksLikeAssetFile(present) {
  const assetOnly = ['assets_name', 'assets', 'scope_of_work', 'type', 'category', 'man_hours', 'no.'];
  return assetOnly.filter((c) => present.includes(c)).length >= 2;
}

// POST /api/users/bulk — create many accounts from a CSV or Excel file.
//
// Its own endpoint with its own validation, sharing only the CSV reader with
// the asset importer. Errors follow the same shape the asset import returns —
// {row, column, value, message} — so the browser renders both in one table.
router.post('/bulk', requirePermission('user.bulk_upload'), uploadImport.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'A CSV or Excel file is required' });

  let headers;
  let records;
  try {
    ({ headers, records } = importFile.readImportFile(req.file.path, req.file.originalname));
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  } finally {
    fs.unlink(req.file.path, () => {}); // staging file, nothing to keep
  }

  // --- file-level checks, before any row is touched -------------------------
  const headerCheck = userImport.validateHeaders(headers);
  if (!headerCheck.ok) {
    const wrongFile = looksLikeAssetFile(headerCheck.present);
    return res.status(400).json({
      error: wrongFile
        ? 'That looks like the asset import file, not the user one. Upload it under Bulk Upload Assets, or download the user sample format here.'
        : `That file is missing required column${headerCheck.missing.length > 1 ? 's' : ''}: ${headerCheck.missing.join(', ')}.`,
      wrongTemplate: wrongFile ? 'assets' : undefined,
      missingColumns: headerCheck.missing,
      foundColumns: headerCheck.present,
      expectedColumns: userImport.COLUMN_NAMES,
      hint: 'Download the sample file for the exact format.',
    });
  }
  if (!records.length) {
    return res.status(400).json({
      error: 'That file has a header row but no data rows.',
      expectedColumns: userImport.COLUMN_NAMES,
    });
  }
  if (records.length > importFile.MAX_ROWS) {
    return res.status(400).json({
      error: `That file has ${records.length} rows; the limit is ${importFile.MAX_ROWS} per import. Split it and upload again.`,
      rowCount: records.length,
      maxRows: importFile.MAX_ROWS,
    });
  }

  // --- validate every row up front -----------------------------------------
  // Nothing is written until the whole file has been checked, so an error on
  // the last row is reported the same way as one on the first.
  const errors = [];
  const valid = [];
  const seenEmails = new Map();

  const allowedRoles = assignableRolesFor(req.user);

  for (let i = 0; i < records.length; i++) {
    const rowNumber = i + 2; // the header is row 1
    const result = userImport.validateRow(records[i], rowNumber);
    if (!result.ok) {
      errors.push(...result.errors);
      continue;
    }
    const { values } = result;

    // The same rule the Add User form enforces: an admin cannot create an
    // account more powerful than their own.
    if (!allowedRoles.includes(values.role)) {
      errors.push({
        row: rowNumber, column: 'role', value: values.role,
        message: `you cannot create accounts with the ${roleDef(values.role).label} role`,
      });
      continue;
    }
    if (seenEmails.has(values.email)) {
      errors.push({
        row: rowNumber, column: 'email', value: values.email,
        message: `duplicates row ${seenEmails.get(values.email)} in this file`,
      });
      continue;
    }
    seenEmails.set(values.email, rowNumber);
    valid.push({ rowNumber, values });

    if (i % 500 === 499) await importFile.yieldToLoop(); // stay responsive on a big file
  }

  // --- resolve against what already exists ----------------------------------
  const ready = [];
  if (valid.length) {
    const emails = valid.map((v) => v.values.email);

    // Accounts that already exist. Checked in one query rather than per row.
    const { rows: taken } = await db.query(
      'SELECT lower(email) AS email FROM users WHERE lower(email) IN ($1)',
      [emails]
    );
    const existing = new Set(taken.map((r) => r.email));

    /* Every department, once, by lower-cased name — the same shape as the
       project lookup below it, and for the same reason: a file of four hundred
       rows must not be four hundred lookups. */
    const departmentsByName = new Map(
      (await departments.all(db).catch(() => []))
        .map((d) => [String(d.name).toLowerCase(), d]));
    const mayAssignDepartment = can(req, 'users.assign_department');

    // Leads named in reports_to_email. Only a role that runs a team can be one.
    const leadEmails = [...new Set(valid.map((v) => v.values.reports_to_email).filter(Boolean))];
    const leadsByEmail = new Map();
    if (leadEmails.length) {
      const { rows } = await db.query(
        'SELECT id, lower(email) AS email, `role` FROM users WHERE lower(email) IN ($1)',
        [leadEmails]
      );
      rows.forEach((r) => leadsByEmail.set(r.email, r));
    }

    // Projects named in `project`, restricted to the ones this user can see.
    const wantedProjects = valid.map((v) => v.values.project).filter(Boolean);
    const projectsByName = new Map();
    if (wantedProjects.length) {
      for (const project of await visibleProjects(req.user)) {
        projectsByName.set(String(project.name).trim().toLowerCase(), project);
      }
    }

    for (const entry of valid) {
      const { values, rowNumber } = entry;
      const rowErrors = [];

      if (existing.has(values.email)) {
        rowErrors.push({
          row: rowNumber, column: 'email', value: values.email,
          message: 'an account with this email already exists',
        });
      }

      const def = roleDef(values.role);

      if (values.reports_to_email) {
        const lead = leadsByEmail.get(values.reports_to_email);
        if (!lead) {
          rowErrors.push({
            row: rowNumber, column: 'reports_to_email', value: values.reports_to_email,
            message: 'no account has this email address',
          });
        } else if (!roleDef(lead.role) || !roleDef(lead.role).leadsTeam) {
          rowErrors.push({
            row: rowNumber, column: 'reports_to_email', value: values.reports_to_email,
            message: `${lead.email} does not run a team, so nobody can report to them`,
          });
        } else if (!isContributor(def)) {
          rowErrors.push({
            row: rowNumber, column: 'reports_to_email', value: values.reports_to_email,
            message: `a ${def.label} is not assigned work, so it has no reporting line — leave this blank`,
          });
        } else {
          entry.teamLeadId = lead.id;
        }
      }

      /* THE DEPARTMENT, by name (Prompt 91 Part C item 4). An unknown name is
         never a new department: it is reported against that row, and the PERSON
         is still imported, without one. That is the same thing the `project`
         column above already does, and it is the better half of the trade —
         rejecting three people out of four hundred over a typo in an optional
         field means running the whole file again, where importing them and
         naming the typo means fixing three records with the bulk action. The
         key that governs it is the same one the Add User form needs. */
      if (values.department) {
        if (!mayAssignDepartment) {
          errors.push({
            row: rowNumber, column: 'department', value: values.department,
            message: 'you are not allowed to put people in departments — leave this blank',
          });
        } else {
          const found = departmentsByName.get(values.department.toLowerCase());
          if (!found) {
            errors.push({
              row: rowNumber, column: 'department', value: values.department,
              message: 'no department has that name — add it in Settings first',
            });
          } else if (!found.active) {
            errors.push({
              row: rowNumber, column: 'department', value: values.department,
              message: 'that department is inactive, so nobody new can be put in it',
            });
          } else {
            entry.departmentId = found.id;
          }
        }
      }

      if (values.project) {
        const project = projectsByName.get(values.project.toLowerCase());
        if (!project) {
          rowErrors.push({
            row: rowNumber, column: 'project', value: values.project,
            message: 'no project you can see has that name',
          });
        } else if (def.projectScope !== 'assigned' && !def.leadsTeam) {
          rowErrors.push({
            row: rowNumber, column: 'project', value: values.project,
            message: `a ${def.label} is not attached to projects — leave this blank`,
          });
        } else {
          entry.projectId = project.id;
          entry.attachAs = def.projectScope === 'assigned' ? 'coordinator' : 'lead';
        }
      }

      if (rowErrors.length) errors.push(...rowErrors);
      else ready.push(entry);
    }
  }

  // --- hashing --------------------------------------------------------------
  // bcrypt is intentionally slow. Rows without a password all get the same
  // temporary one, so hash it once rather than once per row — the difference
  // between a second and several minutes on a large file.
  /* THE SAME RESOLVER AGAIN. A file with password-less rows needs a default;
     without one the import is refused as a whole rather than half-applied with
     a value from the source. */
  const needsDefault = ready.some((e) => !e.values.password);
  const resolvedBulk = needsDefault ? defaultPassword.resolve() : { value: null };
  if (needsDefault && !resolvedBulk.value) {
    return res.status(409).json({ code: 'no_default_password', error: defaultPassword.refusal() });
  }
  const sharedHash = needsDefault
    ? await bcrypt.hash(resolvedBulk.value, BCRYPT_ROUNDS)
    : null;
  for (const entry of ready) {
    entry.hash = entry.values.password ? await bcrypt.hash(entry.values.password, BCRYPT_ROUNDS) : sharedHash;
    entry.id = uuid();
  }

  // --- insert in batches ----------------------------------------------------
  const USER_INSERT =
    'INSERT INTO users (id, `name`, email, password_hash, `role`, manager_id, team_lead_id,'
    + ' department_id) VALUES ?';
  const userRow = (e) => [
    e.id, e.values.name, e.values.email, e.hash, e.values.role, req.user.id, e.teamLeadId || null,
    e.departmentId || null,
  ];

  const created = [];
  for (let i = 0; i < ready.length; i += importFile.BATCH_SIZE) {
    const batch = ready.slice(i, i + importFile.BATCH_SIZE);
    try {
      await db.query(USER_INSERT, [batch.map(userRow)]);
      batch.forEach((e) => created.push(e));
    } catch (batchErr) {
      // The batch failed as a unit, so retry row by row to find which rows are
      // actually at fault and let the rest through.
      console.error(`Bulk user import batch failed (${batchErr.code || batchErr.message}); retrying row by row.`);
      for (const entry of batch) {
        try {
          await db.query(USER_INSERT, [[userRow(entry)]]);
          created.push(entry);
        } catch (rowErr) {
          errors.push({
            row: entry.rowNumber, column: null, value: entry.values.email,
            message: `could not be saved (${rowErr.code || 'database error'})`,
          });
        }
      }
    }
    await importFile.yieldToLoop();
  }

  // Project memberships, for the rows that named one.
  for (const entry of created.filter((e) => e.projectId)) {
    const table = entry.attachAs === 'coordinator' ? 'project_coordinators' : 'project_team_leads';
    try {
      await db.query(`INSERT IGNORE INTO ${table} (project_id, user_id) VALUES ($1,$2)`, [entry.projectId, entry.id]);
    } catch (err) {
      errors.push({
        row: entry.rowNumber, column: 'project', value: entry.values.project,
        message: `the account was created but could not be attached to the project (${err.code || 'database error'})`,
      });
    }
  }

  errors.sort((a, b) => a.row - b.row || String(a.column).localeCompare(String(b.column)));

  const usedDefault = created.some((e) => !e.values.password);
  res.status(errors.length ? 207 : 201).json({
    created: created.length,
    skipped: errors.length,
    totalRows: records.length,
    createdUsers: created.map((e) => ({ id: e.id, name: e.values.name, email: e.values.email, role: e.values.role })),
    errors,
    /* NO PASSWORD IN THIS BODY either; `usedDefault` says that some rows got
       the default without saying what it is. */
    usedDefault,
  });
});

// The routes below take a user id in the path, so they are registered last:
// Express matches in registration order, and a '/:id' declared above would read
// '/import-format' as somebody's id and answer "User not found".
// GET /api/users/:id — one user, with their manager and project resolved.
// The detail view reads this; the edit form reads it to fill its fields.
router.get('/:id', requirePermission('user.view'), async (req, res) => {
  const { rows } = await db.query(`SELECT ${USER_COLUMNS} FROM users u WHERE u.id = $1`, [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'User not found' });
  /* ALSO IN GROUPS — Prompt 73, and read-only in every sense.
   *
   * Names of the groups this account was added to as an individual, so the
   * detail panel can say where permissions beyond their designation's are
   * coming from. Not the groups their ROLE is in: those belong to the
   * designation and are shown on the role screen, and mixing the two here
   * would read as "this person was singled out" when they were not.
   *
   * NO PERMISSION KEYS, deliberately. This panel is behind user.view, which is
   * the staff directory's key and not settings.role_groups — so it may say
   * that a membership exists without listing what it grants. Somebody who
   * needs that opens the group screen, with the key for it.
   *
   * FAILS QUIET: an install whose migration has not run has no table, and a
   * missing extra line is worth more than a 500 on the user panel. */
  let groups = [];
  try {
    groups = await roleGroups.groupsForUser(db, rows[0].id);
  } catch (err) {
    console.warn(`[users] group membership unavailable for ${rows[0].id}: ${err.message}`);
  }
  res.json({ user: { ...await describeUser(rows[0]), groups } });
});

// GET /api/users/:id/manager-options — who this person could report to.
//
// EVERY OTHER ACCOUNT, marked rather than filtered. Reporting To is an
// informational field, so the list is not narrowed by role, designation or who
// leads whom; the only account left out is the person themselves. Deactivated
// accounts and choices that would close a reporting loop come back flagged so
// the form can say so. The API still checks on save: this is a convenience,
// not the rule.
router.get('/:id/manager-options', requirePermission('user.view'), async (req, res) => {
  const { rows } = await db.query('SELECT id, `name`, `role` FROM users WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'User not found' });
  const user = rows[0];

  if (reporting.isTopOfHierarchy(user.role)) {
    return res.json({
      topOfHierarchy: true,
      reason: `${roleDef(user.role).label} sits at the top of the hierarchy and does not report to anyone.`,
      options: [],
    });
  }

  const options = await reporting.eligibleManagers(db, user);
  res.json({
    topOfHierarchy: false,
    options: options.map((o) => ({
      id: o.id,
      name: o.name,
      email: o.email,
      role: o.role,
      roleLabel: (roleDef(o.role) || {}).label || o.role,
      /* Carried so the form can MARK these rather than hide them — see the note
         on eligibleManagers in src/reporting.js for why hiding a deactivated
         manager would silently clear a reporting line nobody touched. */
      isActive: o.isActive !== false,
      wouldLoop: Boolean(o.wouldLoop),
    })),
  });
});

module.exports = router;
