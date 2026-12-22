/* SETTINGS -> DAILY STOP -> the next working day's resume (Prompt 95 item 3).
 *
 * The same shape as every other settings section: a GET that hands back the row
 * with the figures that make the switch decidable, and a PUT that saves and
 * writes one audit line.
 *
 * THE KEY IS settings.recording_hours, REUSED AND NOT ADDED TO. It is the key
 * the recording window and the daily stop already sit behind, and this is the
 * third switch about the same thing: when the studio's clock runs and what
 * happens at its edges. A key of its own would be a fourth name for one
 * decision, and the brief asks for no new key where an existing one fits.
 */
const { asyncRouter } = require('../async-router');

const router = asyncRouter();
const db = require('../db');
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const settings = require('../auto-resume-settings');
const activity = require('../activity');

const PERMISSION = 'settings.recording_hours';

router.use(authenticate);
router.use(requireSuperAdmin(PERMISSION));

/* THE SWITCH, AND WHAT IT HAS BEEN DOING. How many rounds came back and how many
   lapsed over the last week, with the lapse reasons: a Super Admin deciding
   whether to leave this on is better served by "eleven came back, two were
   waiting on a timesheet" than by the switch alone. */
async function payload() {
  if (!settings.isLoaded()) await settings.load(db).catch(() => {});
  const { rows } = await db.query(
    `SELECT state, reason, COUNT(*) AS n
       FROM pending_timer_resumes
      WHERE created_at >= NOW() - INTERVAL 7 DAY
      GROUP BY state, reason`
  ).catch(() => ({ rows: [] }));
  const counts = { pending: 0, done: 0, lapsed: 0 };
  const lapses = {};
  for (const row of rows) {
    const n = Number(row.n) || 0;
    if (counts[row.state] !== undefined) counts[row.state] += n;
    if (row.state === 'lapsed' && row.reason) lapses[row.reason] = (lapses[row.reason] || 0) + n;
  }
  return { settings: settings.current(), lastWeek: counts, lapseReasons: lapses };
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
    action: 'settings.auto_resume',
    entityType: 'setting',
    entityLabel: 'Automatic resume',
    summary: `Automatic resume: ${settings.describeChange(result.before, result.settings)}`,
    changes: activity.diff({ autoResume: was }, { autoResume: now }),
  });
  return res.json(await payload());
});

module.exports = router;
