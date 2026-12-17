/* SETTINGS -> DEPARTMENTS (Prompt 91 Part C).
 *
 * The studio's own list of what it is made of. Two keys, because the two acts
 * are different sizes:
 *
 *   departments.manage        add, rename, reorder, deactivate, delete. Super
 *                             Admin only and danger-flagged: a rename reaches
 *                             every user and every future report at once.
 *   users.assign_department   put a person in one. Held by everybody who can
 *                             add or edit a user, because that is part of
 *                             filling in their record.
 *
 * READING THE LIST needs neither: the Add User and Edit User forms have to
 * offer it, the Users list shows a column of it, and a department name is part
 * of seeing a user. What it does NOT need is its own view key — a list of
 * department names is not a secret, and gating it would mean a form that
 * cannot draw its own dropdown.
 */
const { asyncRouter } = require('../async-router');

const router = asyncRouter();
const db = require('../db');
const { authenticate, requirePermission } = require('../middleware/auth');
const departments = require('../departments');
const activity = require('../activity');

router.use(authenticate);

/* The list, with how many people are in each and the suggestions a studio
   might want to start from. Readable by anybody signed in — see the note. */
router.get('/', async (req, res) => {
  res.json({
    departments: await departments.all(db),
    suggestions: await departments.suggestions(db),
  });
});

const manage = requirePermission('departments.manage');

router.post('/', manage, async (req, res) => {
  const made = await departments.create(db, {
    name: (req.body || {}).name, actorId: req.user.id });
  if (!made.ok) return res.status(made.status).json({ errors: made.errors, error: made.errors[0].message });
  req.activity({
    module: 'settings', action: 'departments.create', entityType: 'department',
    entityId: made.department.id, entityLabel: made.department.name,
    summary: `Department "${made.department.name}" added.`,
    changes: activity.diff({}, { name: made.department.name, active: true }),
  });
  res.status(201).json({ department: made.department });
});

router.put('/:id', manage, async (req, res) => {
  const body = req.body || {};
  /* RENAME AND ACTIVE ARE ONE ROUTE because they are one row, and a screen that
     toggles a switch and types a name should not have to know it made two
     different kinds of request. Each is applied only when it was sent. */
  let before = null;
  let after = null;
  if (body.name !== undefined) {
    const done = await departments.rename(db, req.params.id, { name: body.name });
    if (!done.ok) return res.status(done.status).json({ errors: done.errors, error: done.errors[0].message });
    before = done.before; after = done.department;
  }
  if (body.active !== undefined) {
    const done = await departments.setActive(db, req.params.id, Boolean(body.active));
    if (!done.ok) return res.status(done.status).json({ errors: done.errors, error: done.errors[0].message });
    before = before || done.before; after = done.department;
  }
  if (!after) return res.status(400).json({ error: 'Send a new name, or whether it is active.' });
  req.activity({
    module: 'settings', action: 'departments.update', entityType: 'department',
    entityId: after.id, entityLabel: after.name,
    summary: before.name === after.name
      ? `Department "${after.name}" is now ${after.active ? 'active' : 'inactive'}.`
      : `Department "${before.name}" renamed to "${after.name}".`,
    changes: activity.diff(
      { name: before.name, active: before.active },
      { name: after.name, active: after.active }
    ),
  });
  res.json({ department: after });
});

router.put('/', manage, async (req, res) => {
  const done = await departments.reorder(db, (req.body || {}).order);
  if (!done.ok) return res.status(done.status).json({ errors: done.errors, error: done.errors[0].message });
  req.activity({
    module: 'settings', action: 'departments.reorder', entityType: 'department',
    entityLabel: 'Departments', summary: 'Departments reordered.',
  });
  res.json({ departments: await departments.all(db) });
});

router.delete('/:id', manage, async (req, res) => {
  const done = await departments.remove(db, req.params.id);
  if (!done.ok) {
    return res.status(done.status).json({
      errors: done.errors, error: done.errors[0].message, people: done.people });
  }
  req.activity({
    module: 'settings', action: 'departments.delete', entityType: 'department',
    entityId: req.params.id, entityLabel: done.before.name,
    summary: `Department "${done.before.name}" deleted. Nobody belonged to it.`,
    changes: activity.diff({ name: done.before.name }, {}),
  });
  res.json({ ok: true });
});

/* THE BULK ACTION, for the many people who already exist. One audit entry per
 * person changed, not one for the batch: the Activity Log answers "when did
 * this person's department change", and a single row saying "47 people" cannot.
 */
router.post('/assign', requirePermission('users.assign_department'), async (req, res) => {
  const body = req.body || {};
  const ids = Array.isArray(body.userIds) ? body.userIds.filter(Boolean) : [];
  if (!ids.length) return res.status(400).json({ error: 'Choose the people to move.' });

  const target = body.departmentId ? await departments.byId(db, body.departmentId) : null;
  if (body.departmentId && !target) {
    return res.status(404).json({ error: 'That department does not exist.' });
  }
  /* A NEW ASSIGNMENT MUST BE TO AN ACTIVE ONE. Clearing it is always allowed,
     and somebody already in an inactive department keeps it — see the module. */
  if (target && !target.active) {
    return res.status(409).json({ error: `"${target.name}" is inactive, so nobody new can be put in it.` });
  }

  const { rows: people } = await db.query(
    `SELECT u.id, u.\`name\`, d.\`name\` AS was
       FROM users u LEFT JOIN departments d ON d.id = u.department_id
      WHERE u.id IN ($1)`, [ids]
  );
  let changed = 0;
  for (const person of people) {
    const wasName = person.was || null;
    const nowName = target ? target.name : null;
    if (wasName === nowName) continue;              // nothing to record
    await db.query('UPDATE users SET department_id = $1 WHERE id = $2',
      [target ? target.id : null, person.id]);
    changed += 1;
    req.activity({
      module: 'users', action: 'users.department', entityType: 'user',
      entityId: person.id, entityLabel: person.name,
      summary: nowName
        ? `${person.name} moved to ${nowName}.`
        : `${person.name} is no longer in a department.`,
      changes: activity.diff({ department: wasName }, { department: nowName }),
    });
  }
  res.json({ ok: true, changed, asked: ids.length });
});

module.exports = router;
