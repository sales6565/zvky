/* SETTINGS -> FREELANCER STAGE MOVES (Prompt 86 Part B): one switch.
 *
 * Its own key, settings.freelancer_stage, for the reason every switch here has
 * one: deciding the studio HAS the feature is not the same act as using it, and
 * freelancers.move_stage — which governs using it — is held by twenty-five
 * designations who should not be able to take the controls away from each
 * other.
 */
const { asyncRouter } = require('../async-router');

const router = asyncRouter();
const db = require('../db');
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const settings = require('../freelancer-settings');
const activity = require('../activity');

const PERMISSION = 'settings.freelancer_stage';

router.use(authenticate);
router.use(requireSuperAdmin(PERMISSION));

/* The switch, and how much is behind it: a Super Admin deciding whether to
   hide a screen should see how many entries are on it first. */
async function payload() {
  if (!settings.isLoaded()) await settings.load(db).catch(() => {});
  /* HOW MUCH IS BEHIND IT: how many assets a freelancer currently holds, and
     how many of those have been moved past Assigned by a proxy. A Super Admin
     deciding whether to switch this off should see whether the studio is
     relying on it. */
  const { rows: held } = await db.query(
    `SELECT COUNT(DISTINCT a.id) AS n
       FROM assets a
       JOIN outsource_assignments oa ON oa.asset_id = a.id AND oa.status <> 'cancelled'`
  ).catch(() => ({ rows: [{ n: 0 }] }));
  const { rows: moved } = await db.query(
    "SELECT COUNT(*) AS n FROM asset_events WHERE note LIKE 'Freelancer %'"
  ).catch(() => ({ rows: [{ n: 0 }] }));
  return {
    settings: settings.current(),
    freelancerAssets: Number(held[0].n || 0),
    proxyMoves: Number(moved[0].n || 0),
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
    action: 'settings.freelancer_stage',
    entityType: 'setting',
    entityLabel: 'Freelancer Stage Moves',
    summary: `Freelancer stage moves are now ${result.settings.stageMoves ? 'on' : 'off'} `
      + `(was ${result.before.stageMoves ? 'on' : 'off'}). `
      + (result.settings.stageMoves
        ? 'Staff can move a freelancer asset through the pipeline again.'
        : 'A freelancer asset cannot leave Assigned while this is off, because the person '
          + 'doing the work has no login to press anything with. Assigning work to a '
          + 'freelancer is unaffected.'),
    changes: activity.diff(
      { freelancerStage: settings.summarise(result.before) },
      { freelancerStage: settings.summarise(result.settings) }
    ),
  });
  return res.json(await payload());
});

module.exports = router;
