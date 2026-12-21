/* SETTINGS -> THE EVENING RULE (Prompt 90).
 *
 * The studio records 09:30 to the end of its day. This adds a CUTOFF inside
 * that window: up to the cutoff a running timer counts in any circumstance —
 * browser shut, signed out, machine off — and between the cutoff and the end of
 * the day it counts only for the minutes somebody actually had Forge open.
 *
 * WHY IT SHIPS OFF. It is the first rule in this application that can only ever
 * SUBTRACT time from a day somebody has already worked, and it does so on
 * evidence (a ping) that a flat battery or a dropped connection can destroy. A
 * studio has to arm that deliberately, name the moment it starts applying, and
 * see what it would do before it does it.
 *
 * WHAT OFF MEANS, precisely: countedSeconds() behaves exactly as it did before
 * this prompt, the ping route stores nothing at all, and the end of the day
 * stays wherever work_schedule says. Not "stores pings but ignores them" —
 * collecting who was online for a rule that is not running would be gathering
 * attendance data for no stated purpose.
 *
 * THE END OF THE DAY LIVES HERE, which deserves its reason. work_schedule
 * already answers "when does recording stop" (19:00 today) and every reader
 * takes that from work-schedule.trackingWindow(). The new rule wants 20:00 —
 * but only while it is in force, because moving work_schedule to 1200 would
 * extend the day for everybody the moment it was saved, switch off, and
 * silently count an extra unconditional hour. So the new end is stored beside
 * the switch that governs it and applied inside trackingWindow(), which stays
 * the one object the clock reads. One read path, one documented override.
 *
 * EFFECTIVE FROM is not decoration. Sessions that closed before it keep the
 * number they were credited with; nothing stored is recomputed. A session
 * spanning the moment is split at it. Without this, arming the switch would
 * silently restate every evening the studio has already paid for.
 *
 * MIRRORED IN MEMORY like work_schedule, timesheet_settings, asset_settings,
 * onsite_settings and project_hold_settings: one row, read on every /auth/me
 * poll, by the ping route and by the counting function. load() runs at boot and
 * again on every save, so a change reaches an open browser inside the poll with
 * no redeploy and nobody signing out.
 */

const DEFAULTS = {
  enabled: false,
  cutoffMin: 19 * 60,      // 19:00 — "always counted until"
  dayEndMin: 20 * 60,      // 20:00 — the end of recording while the rule is on
  effectiveFrom: null,
  gapMinutes: 3,
  requireActivity: false,
  activityMinutes: 15,
  retentionDays: 90,
};

/* The ranges the Settings screen and the route both validate against, in one
   place so the form and the server cannot disagree about what is allowed. */
const LIMITS = {
  gapMinutes: { min: 2, max: 10 },
  activityMinutes: { min: 1, max: 240 },
  retentionDays: { min: 7, max: 730 },
};

let cache = { ...DEFAULTS, updatedBy: null, updatedByName: null, updatedAt: null };
let loaded = false;

async function load(db) {
  let rows = [];
  try {
    ({ rows } = await db.query(
      `SELECT s.enabled, s.cutoff_min, s.day_end_min, s.effective_from,
              s.gap_minutes, s.require_activity, s.activity_minutes,
              s.retention_days, s.updated_by AS by_id,
              u.\`name\` AS by_name, s.updated_at AS at
         FROM presence_settings s
         LEFT JOIN users u ON u.id = s.updated_by
        WHERE s.id = 1`
    ));
  } catch {
    /* NO TABLE IS NOT "ON", and here that happens to be the safe direction
       anyway — but the rule is the same one asset-settings and onsite-settings
       follow deliberately: an unmigrated deployment behaves as the shipped
       default rather than as whatever a missing table happens to imply. */
    cache = { ...DEFAULTS, updatedBy: null, updatedByName: null, updatedAt: null };
    loaded = true;
    return cache;
  }
  const row = rows[0];
  cache = row ? {
    enabled: Boolean(Number(row.enabled)),
    cutoffMin: Number(row.cutoff_min),
    dayEndMin: Number(row.day_end_min),
    effectiveFrom: row.effective_from || null,
    gapMinutes: Number(row.gap_minutes),
    requireActivity: Boolean(Number(row.require_activity)),
    activityMinutes: Number(row.activity_minutes),
    retentionDays: Number(row.retention_days),
    updatedBy: row.by_id || null,
    updatedByName: row.by_name || null,
    updatedAt: row.at || null,
  } : { ...DEFAULTS, updatedBy: null, updatedByName: null, updatedAt: null };
  loaded = true;
  return cache;
}

function isLoaded() { return loaded; }
function current() { return { ...cache }; }

/* IS THE RULE ACTUALLY RUNNING AT THIS INSTANT? Three things have to be true,
 * and every caller asks this one function rather than re-deciding:
 *
 *   the switch is on;
 *   an effective-from moment has been named;
 *   and that moment has passed.
 *
 * `at` is the instant being judged — NOT always "now". The counting function
 * asks about the session it is crediting, which is what makes a session that
 * closed before the studio armed the rule keep the number it was given. */
function effectiveAt(at = Date.now()) {
  if (!cache.enabled) return false;
  if (!cache.effectiveFrom) return false;
  return Number(at) >= new Date(cache.effectiveFrom).getTime();
}

/* IS THE LONGER RECORDING DAY IN FORCE (Prompt 92)?
 *
 * THE DATE ALONE, not the switch. `dayEndMin` and `effectiveFrom` are this
 * module's two fields for the studio's longer day — Prompt 92 reuses them
 * rather than adding a second pair that could disagree — and they now carry two
 * jobs that are deliberately separate:
 *
 *   effectiveFrom   from this date the recording day ends at dayEndMin (20:00)
 *                   on every working day. This is a SCHEDULE fact, and both the
 *                   evening rule and the personal daily stop are built on it.
 *   enabled         whether 19:00-20:00 counts only while Forge is open. A
 *                   gating rule ON TOP of the longer day, and nothing else.
 *
 * WHY THEY ARE SPLIT, stated because it reads as a loosening and is not: the
 * day end used to be gated on `enabled` too, which meant the only way to have a
 * 20:00 day was to have the presence rule as well. The owner's studio works
 * until 20:00 whether or not anybody is checking who is at their desk, and the
 * personal daily stop needs the longer day to have anything to stop inside. So
 * the date says how long the day is; the switch says what the evening is worth.
 *
 * THE CONSEQUENCE, WHICH THE OWNER MUST KNOW: with the date set and the switch
 * off, 19:00 to 20:00 counts for everybody with a timer running. That is the
 * old unconditional behaviour applied to a longer day, not a new rule — but it
 * is an hour a day of counted time, so the two belong on from the same date.
 * The Settings screen says so, and so does the README.
 */
function dayEndEffectiveAt(at = Date.now()) {
  if (!cache.effectiveFrom) return false;
  return Number(at) >= new Date(cache.effectiveFrom).getTime();
}

/* THE SAME SHAPE EVERY OTHER SETTINGS MODULE HERE ANSWERS IN — { ok, status,
   errors } — so the routes stay interchangeable and a reader of one knows the
   others. A second convention for one module is how a route ends up reading a
   field that is not there. */
function validate(next) {
  const bad = (message) => ({ ok: false, status: 400, errors: [{ message }] });
  if (next.cutoffMin !== undefined || next.dayEndMin !== undefined) {
    const cutoff = next.cutoffMin === undefined ? cache.cutoffMin : Number(next.cutoffMin);
    const dayEnd = next.dayEndMin === undefined ? cache.dayEndMin : Number(next.dayEndMin);
    if (!Number.isInteger(cutoff) || cutoff < 0 || cutoff > 1440) {
      return bad('The "always counted until" time must be a time of day.');
    }
    if (!Number.isInteger(dayEnd) || dayEnd < 0 || dayEnd > 1440) {
      return bad('The recording end must be a time of day.');
    }
    if (cutoff > dayEnd) {
      return bad('Time cannot be always counted past the end of recording.');
    }
  }
  for (const [field, { min, max }] of Object.entries(LIMITS)) {
    if (next[field] === undefined) continue;
    const n = Number(next[field]);
    if (!Number.isInteger(n) || n < min || n > max) {
      return bad(`${field} must be a whole number between ${min} and ${max}.`);
    }
  }
  if (next.effectiveFrom !== undefined && next.effectiveFrom !== null) {
    if (Number.isNaN(new Date(next.effectiveFrom).getTime())) {
      return bad('The "effective from" moment is not a date and time.');
    }
  }
  /* ARMING THE SWITCH NEEDS A MOMENT TO ARM IT FROM. Without one the rule
     would either apply to everything ever recorded or to nothing, and both are
     a studio discovering which by looking at its own reports. */
  const willBeEnabled = next.enabled === undefined ? cache.enabled : Boolean(next.enabled);
  const willHaveFrom = next.effectiveFrom === undefined
    ? cache.effectiveFrom : next.effectiveFrom;
  if (willBeEnabled && !willHaveFrom) {
    return bad('Name the date and time the rule starts applying from before turning it on.');
  }
  return { ok: true };
}

const COLUMNS = {
  enabled: 'enabled',
  cutoffMin: 'cutoff_min',
  dayEndMin: 'day_end_min',
  effectiveFrom: 'effective_from',
  gapMinutes: 'gap_minutes',
  requireActivity: 'require_activity',
  activityMinutes: 'activity_minutes',
  retentionDays: 'retention_days',
};

async function save(db, next, userId = null) {
  const verdict = validate(next);
  if (!verdict.ok) return verdict;
  const before = current();
  const sets = [];
  const params = [];
  for (const [field, column] of Object.entries(COLUMNS)) {
    if (next[field] === undefined) continue;   // absent keeps the stored value
    sets.push(`${column} = $${params.length + 1}`);
    const v = next[field];
    params.push(
      field === 'enabled' || field === 'requireActivity' ? (v ? 1 : 0)
        : field === 'effectiveFrom' ? (v === null ? null : new Date(v))
          : Number(v)
    );
  }
  if (!sets.length) return { ok: true, before, settings: current() };
  sets.push(`updated_by = $${params.length + 1}`);
  params.push(userId);
  await db.query(`UPDATE presence_settings SET ${sets.join(', ')} WHERE id = 1`, params);
  await load(db);
  return { ok: true, before, settings: current() };
}

/* For the audit entry and the Settings screen's own summary line. */
function summarise(s = cache) {
  const clock = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
  if (!s.enabled) return 'Evening rule off — time counts to the end of the day as before.';
  return `Always counted to ${clock(s.cutoffMin)}, then only while Forge is open, `
    + `until ${clock(s.dayEndMin)}`
    + (s.requireActivity ? `, with activity within ${s.activityMinutes} min` : '')
    + `; gaps up to ${s.gapMinutes} min count as open`
    + (s.effectiveFrom ? `; from ${new Date(s.effectiveFrom).toISOString()}` : '');
}

module.exports = {
  DEFAULTS, LIMITS,
  load, isLoaded, current, effectiveAt, dayEndEffectiveAt, validate, save, summarise,
};
