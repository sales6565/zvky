/* SETTINGS -> THE EVENING RULE (Prompt 90).
 *
 * NO NEW KEY. settings.recording_hours already governs "change the studio's
 * recording hours", and that is exactly what this is: where the recording day
 * ends and which part of it is counted unconditionally. Minting a second key
 * would let a studio grant one and not the other and then hold two answers to
 * the question of who decides the studio's clock.
 *
 * WHAT A SUPER ADMIN IS SHOWN BEFORE THEY ARM IT. A rule that can only subtract
 * time from days people have already worked should not be armed blind, so the
 * GET carries how many people have any presence recorded at all and how many
 * have some in the last week. Arming it with nobody pinging yet means every
 * evening after the cutoff counts as nothing, and that is worth seeing on the
 * screen rather than in next month's Profit & Loss.
 */
const { asyncRouter } = require('../async-router');

const router = asyncRouter();
const db = require('../db');
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const settings = require('../presence-settings');
const workSchedule = require('../work-schedule');
const activity = require('../activity');

const PERMISSION = 'settings.recording_hours';

router.use(authenticate);
router.use(requireSuperAdmin(PERMISSION));

async function payload() {
  if (!settings.isLoaded()) await settings.load(db).catch(() => {});
  const count = async (sql) => {
    const { rows } = await db.query(sql).catch(() => ({ rows: [{ n: 0 }] }));
    return Number((rows[0] || {}).n || 0);
  };
  return {
    settings: settings.current(),
    effective: settings.effectiveAt(),
    /* So the screen can say what the rule WOULD do, in the studio's own hours,
       rather than making a reader convert minutes past midnight. */
    scheduleDayEnd: workSchedule.trackingWindow().dayEnd,
    /* COUNTS ONLY. Never who, never when — reading an individual's presence is
       Part E's screen, behind its own key. */
    peopleWithPresence: await count('SELECT COUNT(DISTINCT user_id) AS n FROM user_presence'),
    peopleThisWeek: await count(
      'SELECT COUNT(DISTINCT user_id) AS n FROM user_presence WHERE end_at >= (NOW() - INTERVAL 7 DAY)'
    ),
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
    action: 'settings.presence_rule',
    entityType: 'setting',
    entityLabel: 'Evening recording rule',
    summary: settings.summarise(result.settings),
    changes: activity.diff(
      { eveningRule: settings.summarise(result.before) },
      { eveningRule: settings.summarise(result.settings) }
    ),
  });
  return res.json(await payload());
});

module.exports = router;
