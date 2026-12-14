/* SETTINGS -> ON SITE EMPLOYEES TAB (Prompt 84): one switch.
 *
 * Its own key, settings.onsite_tab, for the reason every switch here has one:
 * deciding the studio HAS the tab is not the same act as using it, and
 * followup.mark_onsight — which governs using it — is held by people who
 * should not be able to take the screen away from everybody else.
 */
const { asyncRouter } = require('../async-router');

const router = asyncRouter();
const db = require('../db');
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const settings = require('../onsite-settings');
const activity = require('../activity');

const PERMISSION = 'settings.onsite_tab';

router.use(authenticate);
router.use(requireSuperAdmin(PERMISSION));

/* The switch, and how much is behind it: a Super Admin deciding whether to
   hide a screen should see how many entries are on it first. */
async function payload() {
  if (!settings.isLoaded()) await settings.load(db).catch(() => {});
  const { rows } = await db.query(
    'SELECT COUNT(*) AS n FROM onsite_ranges WHERE deleted_at IS NULL'
  ).catch(() => ({ rows: [{ n: 0 }] }));
  const { rows: live } = await db.query(
    'SELECT COUNT(*) AS n FROM onsite_ranges '
    + 'WHERE deleted_at IS NULL AND from_date <= CURDATE() AND until_date >= CURDATE()'
  ).catch(() => ({ rows: [{ n: 0 }] }));
  return {
    settings: settings.current(),
    entries: Number(rows[0].n || 0),
    activeToday: Number(live[0].n || 0),
  };
}

router.get('/', async (req, res) => { res.json(await payload()); });

router.put('/', async (req, res) => {
  const result = await settings.save(db, req.body || {}, req.user.id);
  if (!result.ok) {
    return res.status(result.status).json({ errors: result.errors, error: result.errors[0].message });
  }
  req.activity({
    module: 'settings',
    action: 'settings.onsite_tab',
    entityType: 'setting',
    entityLabel: 'On Site Employees Tab',
    summary: `The On Site Employees tab is now ${result.settings.tabEnabled ? 'on' : 'off'} `
      + `(was ${result.before.tabEnabled ? 'on' : 'off'}). Marking somebody On Site from the `
      + 'Admin Dashboard is unaffected either way.',
    changes: activity.diff(
      { onsiteTab: settings.summarise(result.before) },
      { onsiteTab: settings.summarise(result.settings) }
    ),
  });
  return res.json(await payload());
});

module.exports = router;
