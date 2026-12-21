/* SETTINGS -> THE PERSONAL DAILY STOP (Prompt 92).
 *
 * The studio owes each person exactly eight hours of counted working time a day
 * (Prompt 64's "Exact hours required per day"). This stops their timers once
 * they have recorded them, measured from their FIRST start of the day rather
 * than from the studio's opening: start at ten and the timers stop at half past
 * seven; start at half past ten and they stop at eight, because nothing is ever
 * extended past the end of the recording day.
 *
 * WHY IT SHIPS OFF. It takes a running timer away from somebody who has not
 * asked it to stop, which is the same class of change as the evening rule and
 * deserves the same caution: armed deliberately, from a named date, with a
 * preview of what it would do before it does it.
 *
 * WHAT OFF MEANS, precisely: nothing clips, nothing closes early, and starting a
 * timer is refused for exactly the reasons it was refused before. Not "computes
 * the stop and does not apply it" — the whole point of the switch is that no
 * part of this reaches a person's day until the studio says so.
 *
 * THERE IS NO "EFFECTIVE FROM" IN THIS TABLE, and that is the one surprising
 * thing here, so it is written down rather than discovered.
 *
 * The daily stop and the longer recording day are the same change to the
 * studio's day, arriving together: the stop needs the 20:00 day to have
 * anything to stop inside (with the day closing at 19:00 the 8h requirement is
 * only reachable by starting dead on 09:30, so the stop would never fire for
 * anybody else), and the longer day without the stop is an extra hour nobody
 * asked for. So they share ONE date, presence_settings.effective_from, which
 * Prompt 90 already stores and which work-schedule already reads. A second date
 * beside it could disagree with the first, and the two disagreeing is exactly
 * the state in which an owner gets a stop computed against a day end that has
 * not arrived.
 *
 * The Settings screen shows that one field under both sections and says so; the
 * route writes it through to presence_settings. Here it is only ever READ, via
 * effectiveAt() below.
 *
 * MIRRORED IN MEMORY like work_schedule, presence_settings, timesheet_settings,
 * asset_settings, onsite_settings and project_hold_settings: one row, read on
 * every /auth/me poll and by the pause sweep. load() runs at boot and again on
 * every save, so a change reaches an open browser inside the poll with no
 * redeploy and nobody signing out.
 */

const DEFAULTS = {
  enabled: false,
  /* Minutes of notice before a person's timer stops. 0 disables the warning;
     the stop itself is not optional once the rule is armed. */
  warnMinutes: 10,
};

const LIMITS = {
  warnMinutes: { min: 0, max: 120 },
};

let cache = { ...DEFAULTS, updatedBy: null, updatedByName: null, updatedAt: null };
let loaded = false;

async function load(db) {
  let rows = [];
  try {
    ({ rows } = await db.query(
      `SELECT s.enabled, s.warn_minutes, s.updated_by AS by_id,
              u.\`name\` AS by_name, s.updated_at AS at
         FROM daily_stop_settings s
         LEFT JOIN users u ON u.id = s.updated_by
        WHERE s.id = 1`
    ));
  } catch {
    /* NO TABLE IS NOT "ON". An unmigrated deployment behaves as the shipped
       default rather than as whatever a missing table happens to imply — the
       same rule presence-settings, asset-settings and onsite-settings follow. */
    cache = { ...DEFAULTS, updatedBy: null, updatedByName: null, updatedAt: null };
    loaded = true;
    return cache;
  }
  const row = rows[0];
  cache = row ? {
    enabled: Boolean(Number(row.enabled)),
    warnMinutes: Number(row.warn_minutes),
    updatedBy: row.by_id || null,
    updatedByName: row.by_name || null,
    updatedAt: row.at || null,
  } : { ...DEFAULTS, updatedBy: null, updatedByName: null, updatedAt: null };
  loaded = true;
  return cache;
}

function isLoaded() { return loaded; }
function current() { return { ...cache }; }

/* IS THE STOP RUNNING FOR THIS INSTANT? The switch, plus the shared date having
 * passed. `at` is the instant being judged, NOT always "now": a day that closed
 * before the studio armed the rule keeps the hours it was credited with, and
 * asking about the session rather than about the clock is what makes that true
 * without recomputing anything stored.
 *
 * REQUIRED LAZILY because presence-settings is a settings mirror like this one
 * and the two load in an order this module does not choose. */
function effectiveAt(at = Date.now()) {
  if (!cache.enabled) return false;
  try {
    return require('./presence-settings').dayEndEffectiveAt(at);
  } catch { return false; }
}

function validate(next) {
  const bad = (message) => ({ ok: false, status: 400, errors: [{ message }] });
  for (const [field, { min, max }] of Object.entries(LIMITS)) {
    if (next[field] === undefined) continue;
    const n = Number(next[field]);
    if (!Number.isInteger(n) || n < min || n > max) {
      return bad(`The warning must be a whole number of minutes between ${min} and ${max}.`);
    }
  }
  /* ARMING THE SWITCH NEEDS THE DATE THAT GOVERNS IT. Without one the stop
     would apply to every day ever recorded or to none, and a studio should not
     have to find out which by reading its own reports. The date is the shared
     one; the route offers the same field in this section, so this message names
     the field rather than the table. */
  const willBeEnabled = next.enabled === undefined ? cache.enabled : Boolean(next.enabled);
  if (willBeEnabled) {
    let armed = false;
    try { armed = Boolean(require('./presence-settings').current().effectiveFrom); } catch { armed = false; }
    if (!armed) {
      return bad('Name the date the new day rules start applying from before turning the stop on.');
    }
  }
  return { ok: true };
}

const COLUMNS = {
  enabled: 'enabled',
  warnMinutes: 'warn_minutes',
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
    params.push(field === 'enabled' ? (next[field] ? 1 : 0) : Number(next[field]));
  }
  if (!sets.length) return { ok: true, before, settings: current() };
  sets.push(`updated_by = $${params.length + 1}`);
  params.push(userId);
  await db.query(`UPDATE daily_stop_settings SET ${sets.join(', ')} WHERE id = 1`, params);
  await load(db);
  return { ok: true, before, settings: current() };
}

/* For the audit entry and the Settings screen's own summary line. */
function summarise(s = cache) {
  if (!s.enabled) return 'Daily stop off — timers run to the end of the recording day as before.';
  return 'Timers stop once the day\'s required hours are complete'
    + (s.warnMinutes > 0 ? `, with ${s.warnMinutes} min notice` : ', with no warning');
}

module.exports = {
  DEFAULTS, LIMITS,
  load, isLoaded, current, effectiveAt, validate, save, summarise,
};
