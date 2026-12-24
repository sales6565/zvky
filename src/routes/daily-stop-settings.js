/* SETTINGS -> THE PERSONAL DAILY STOP (Prompt 92).
 *
 * NO NEW KEY. settings.recording_hours already governs "change the studio's
 * recording hours", and when a person's timers stop is the same question: it is
 * decided entirely by the studio's own day and the hours it asks for. Minting a
 * second key would let a studio grant one and not the other and then hold two
 * answers to the question of who decides the clock. The route for the evening
 * rule beside this one says the same thing for the same reason.
 *
 * THE EFFECTIVE DATE IS WRITTEN THROUGH, not stored here. The daily stop and the
 * longer recording day arrive together and share one date, in
 * presence_settings.effective_from (see the note at the top of
 * src/daily-stop-settings.js for why there is not a second one). The Settings
 * screen shows that field under both sections, and a PUT here that carries
 * `effectiveFrom` saves it to presence_settings before saving the stop's own
 * fields \u2014 in that order, because the stop's validator refuses to arm without a
 * date and an owner setting both in one save should not be told to do it twice.
 *
 * WHAT A SUPER ADMIN IS SHOWN BEFORE THEY ARM IT. A preview, computed from the
 * studio's real schedule rather than from the examples in the brief: for a
 * handful of start times it prints when that person's timers would stop and how
 * many hours they would have been credited. A studio whose breaks or hours
 * differ from the owner's sees its own numbers, which is the only way the
 * screen can be trusted about a rule that ends somebody's day.
 */
const { asyncRouter } = require('../async-router');

const router = asyncRouter();
const db = require('../db');
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const settings = require('../daily-stop-settings');
const presenceSettings = require('../presence-settings');
const timesheetSettings = require('../timesheet-settings');
const workSchedule = require('../work-schedule');
const workingTime = require('../working-time');
const activity = require('../activity');

const PERMISSION = 'settings.recording_hours';

/* The start times the preview answers for. The first four are the owner's own
   examples and the fifth is the minute before the cliff, which is the one that
   shows a reader where the boundary actually is rather than leaving them to
   infer it from four round numbers. */
const PREVIEW_STARTS = [9 * 60 + 30, 10 * 60, 10 * 60 + 29, 10 * 60 + 30, 11 * 60];

router.use(authenticate);
router.use(requireSuperAdmin(PERMISSION));

function clock(min) {
  const m = ((Math.round(Number(min)) % 1440) + 1440) % 1440;
  const h24 = Math.floor(m / 60);
  const h = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h}:${String(m % 60).padStart(2, '0')} ${h24 < 12 ? 'AM' : 'PM'}`;
}

/* THE PREVIEW, on the next open day the studio has \u2014 not on today, which may be
   a Sunday and would answer nothing. */
function preview() {
  const schedule = workSchedule.trackingWindow();
  const requiredHours = Number(timesheetSettings.current().maxDayHours);
  const requiredMs = requiredHours * 3600000;
  let day = null;
  for (let i = 0; i < 14; i += 1) {
    const d = workingTime.istPartsOf(Date.now()).day + i;
    if (workingTime.spansOn(d, schedule).length) { day = d; break; }
  }
  if (day === null) return { requiredHours, day: null, rows: [] };
  const spans = workingTime.spansOn(day, schedule);
  const opensAt = spans[0][0];
  const closesAt = spans[spans.length - 1][1];
  const rows = PREVIEW_STARTS.map((startMin) => {
    const end = workingTime.personalDayEnd(
      schedule, workingTime.instantAt(day, startMin), requiredMs);
    if (!end) return { start: clock(startMin), stop: null, hours: null, capped: false };
    return {
      start: clock(startMin),
      stop: clock(workingTime.istPartsOf(end.at).minute),
      hours: Math.round((end.countedMs / 3600000) * 100) / 100,
      capped: Boolean(end.capped),
    };
  });
  return {
    requiredHours,
    day: workingTime.istDateOf(day),
    dayOpens: clock(opensAt),
    dayCloses: clock(closesAt),
    /* So a reader can see WHY a later start cannot reach the requirement, in the
       studio's own arithmetic rather than by subtracting two clock times. */
    recordableHours: Math.round(
      (spans.reduce((n, [a, b]) => n + (b - a), 0) / 60) * 100) / 100,
    rows,
  };
}

/* HOW MANY PEOPLE THE DAILY STOP COVERS, AND WHO IS EXEMPT (Prompt 98).
 *
 * Counted from the designations rather than per person: the exemption is
 * timer.beyond_daily_hours, which is granted to a role, so the answer is the
 * active headcount of the roles that do NOT hold it. A Super Admin holds every
 * key in the catalogue and is therefore always exempt — worth naming, because
 * the owner testing the rule on their own account is the likeliest first
 * reading of "it does not work".
 */
async function coverage() {
  const roles = require('../roles');
  const rolePermissions = require('../role-permissions');
  const { rows } = await db.query(
    'SELECT `role`, COUNT(*) AS n FROM users WHERE is_active = 1 GROUP BY `role`'
  ).catch(() => ({ rows: [] }));
  let applies = 0;
  const exempt = [];
  for (const row of rows) {
    const keys = await rolePermissions.effectiveFor(db, row.role, null).catch(() => new Set());
    const def = roles.roleDef(row.role) || {};
    if (keys.has('timer.beyond_daily_hours')) {
      exempt.push({ role: row.role, label: def.label || row.role, people: Number(row.n) || 0 });
    } else {
      applies += Number(row.n) || 0;
    }
  }
  return { applies, exempt };
}

async function payload() {
  if (!settings.isLoaded()) await settings.load(db).catch(() => {});
  if (!presenceSettings.isLoaded()) await presenceSettings.load(db).catch(() => {});
  return {
    settings: settings.current(),
    /* THE SHARED DATE, carried here so the section can show and edit it without
       the screen having to read a second endpoint to draw one field. */
    effectiveFrom: presenceSettings.current().effectiveFrom,
    effective: settings.effectiveAt(),
    preview: preview(),
    /* WHO THE RULE ACTUALLY COVERS (Prompt 98).
     *
     * The owner could see the switch and the date but not the consequence, and
     * the consequence is the question: a day above the required hours is almost
     * always a day the rule did not cover. So the section says how many active
     * people it applies to and which designations are exempt, which together
     * answer "would this have been clipped" without anybody reading a log. */
    coverage: await coverage(),
  };
}

router.get('/', async (req, res) => { res.json(await payload()); });

router.put('/', async (req, res) => {
  const body = req.body || {};
  const before = settings.current();
  const dateBefore = presenceSettings.current().effectiveFrom;

  /* THE DATE FIRST. The stop's validator refuses to arm without one, so an
     owner who sets the date and the switch in a single save would otherwise be
     refused on the strength of a value they had just supplied. */
  if (body.effectiveFrom !== undefined) {
    const dated = await presenceSettings.save(db, { effectiveFrom: body.effectiveFrom }, req.user.id);
    if (!dated.ok) {
      return res.status(dated.status).json({ errors: dated.errors, error: dated.errors[0].message });
    }
  }

  const result = await settings.save(db, body, req.user.id);
  if (!result.ok) {
    return res.status(result.status).json({ errors: result.errors, error: result.errors[0].message });
  }

  const dateAfter = presenceSettings.current().effectiveFrom;
  const stamp = (v) => (v ? new Date(v).toISOString() : 'not set');
  req.activity({
    module: 'settings',
    action: 'settings.daily_stop',
    entityType: 'setting',
    entityLabel: 'Personal daily stop',
    summary: settings.summarise(result.settings)
      + (dateAfter ? ` (from ${stamp(dateAfter)})` : ''),
    changes: activity.diff(
      { dailyStop: settings.summarise(before), newDayRulesFrom: stamp(dateBefore) },
      { dailyStop: settings.summarise(result.settings), newDayRulesFrom: stamp(dateAfter) }
    ),
  });
  return res.json(await payload());
});

module.exports = router;
