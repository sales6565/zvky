/* SETTINGS -> IS A DEPARTMENT REQUIRED WHEN ADDING A USER? (Prompt 91).
 *
 * Behind departments.manage, the same key that decides what the departments
 * ARE: making one compulsory is a decision about the list, not about any one
 * person. Assigning somebody to one is the lighter act and has its own key.
 */
const { asyncRouter } = require('../async-router');

const router = asyncRouter();
const db = require('../db');
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const settings = require('../department-settings');
const departments = require('../departments');
const activity = require('../activity');

router.use(authenticate);
router.use(requireSuperAdmin('departments.manage'));

async function payload() {
  if (!settings.isLoaded()) await settings.load(db).catch(() => {});
  const list = await departments.all(db);
  return {
    settings: settings.current(),
    /* SO THE SWITCH IS NOT TURNED ON INTO AN EMPTY LIST, which would refuse
       every new user with no way to satisfy it. The screen says how many
       active departments there are to choose from. */
    active: list.filter((d) => d.active).length,
    withoutDepartment: await (async () => {
      const { rows } = await db.query('SELECT COUNT(*) AS n FROM users WHERE department_id IS NULL')
        .catch(() => ({ rows: [{ n: 0 }] }));
      return Number(rows[0].n) || 0;
    })(),
  };
}

router.get('/', async (req, res) => { res.json(await payload()); });

router.put('/', async (req, res) => {
  const body = req.body || {};
  if (body.requireOnAdd === true) {
    const list = await departments.all(db);
    if (!list.some((d) => d.active)) {
      return res.status(409).json({ error:
        'Make at least one active department first, or every new user is refused with no way to fix it.' });
    }
  }
  const done = await settings.save(db, body, req.user.id);
  if (!done.ok) return res.status(done.status).json({ errors: done.errors, error: done.errors[0].message });
  req.activity({
    module: 'settings', action: 'settings.departments', entityType: 'setting',
    entityLabel: 'Departments', summary: settings.summarise(done.settings),
    changes: activity.diff(
      { requireDepartment: settings.summarise(done.before) },
      { requireDepartment: settings.summarise(done.settings) }
    ),
  });
  res.json(await payload());
});

module.exports = router;
