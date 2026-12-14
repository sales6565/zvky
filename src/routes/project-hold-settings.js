/* SETTINGS -> PROJECT HOLD: the two switches (Prompt 82 Part A).
 *
 * The same shape as every other settings section: Super Admin behind a key of
 * its own, a GET that hands back the row with the figures that make the switch
 * decidable, and a PUT that saves and writes one audit line.
 *
 * THE KEY IS settings.project_hold AND NOT projects.hold, and the distinction
 * matters: projects.hold is "may I pause a project", which a production manager
 * holds; this one is "may I decide whether this studio pauses projects at all",
 * which is a Super Admin's. The same split every other feature here makes
 * between using something and deciding the studio has it.
 */
const { asyncRouter } = require('../async-router');

const router = asyncRouter();
const db = require('../db');
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const settings = require('../project-hold-settings');
const activity = require('../activity');

const PERMISSION = 'settings.project_hold';

router.use(authenticate);
router.use(requireSuperAdmin(PERMISSION));

/* THE SWITCHES, AND WHAT THEY GOVERN RIGHT NOW. How many projects are held and
   when the last hold was: switching a feature off is easier to decide with the
   answer to "is anybody using it" in front of you, and counting is cheaper than
   asking a Super Admin to guess. */
async function payload() {
  if (!settings.isLoaded()) await settings.load(db).catch(() => {});
  const { rows } = await db.query(
    'SELECT COUNT(*) AS n FROM projects WHERE on_hold = 1'
  ).catch(() => ({ rows: [{ n: 0 }] }));
  const { rows: last } = await db.query(
    'SELECT MAX(at) AS last FROM project_hold_log'
  ).catch(() => ({ rows: [{ last: null }] }));
  return {
    settings: settings.current(),
    held: Number(rows[0].n || 0),
    lastHoldAt: last[0] && last[0].last ? new Date(last[0].last).toISOString() : null,
  };
}

router.get('/', async (req, res) => {
  res.json(await payload());
});

router.put('/', async (req, res) => {
  const result = await settings.save(db, req.body || {}, req.user.id);
  if (!result.ok) {
    return res.status(result.status).json({ errors: result.errors, error: result.errors[0].message });
  }
  const was = settings.summarise(result.before);
  const now = settings.summarise(result.settings);
  req.activity({
    module: 'settings',
    action: 'settings.project_hold',
    entityType: 'setting',
    entityLabel: 'Project Hold',
    /* THE CHANGED CLAUSES ONLY, which is what describeChange gives — a summary
       that listed both switches every time would bury the one that moved. */
    summary: `Project Hold: ${settings.describeChange(result.before, result.settings)}`,
    changes: activity.diff({ projectHold: was }, { projectHold: now }),
  });
  return res.json(await payload());
});

module.exports = router;
