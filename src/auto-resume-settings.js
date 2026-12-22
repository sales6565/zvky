/* THE SWITCH BEHIND THE NEXT-WORKING-DAY RESUME (Prompt 95).
 *
 * ===========================================================================
 * ITS OWN ROW, like every other section here. Two sections sharing a settings
 * row is how one silently resets the other's values — see the note at the top
 * of src/history-settings.js, which this file follows rather than inventing a
 * shape of its own.
 *
 * ===========================================================================
 * ON BY DEFAULT, which is the brief's choice and the right one: a timer coming
 * back by itself in the morning is a convenience, not a restriction, and the
 * studio that does not want it turns it off. The restrictive half of this
 * feature — the daily stop that takes the evening away — lives behind its own
 * switch in src/daily-stop-settings.js and is OFF by default. Two features, two
 * switches, two defaults, each matching what it does to somebody's day.
 *
 * ===========================================================================
 * WHAT "OFF" MEANS. No session is resumed on anybody's behalf and no ledger row
 * is written. It does NOT stop a person pressing Resume themselves, and it does
 * not touch what is already paused: a studio turning this off has decided it
 * does not want automatic resumes in future, which says nothing about the round
 * somebody left running last night. A pending ledger row that the switch
 * overtakes lapses with the reason `switch_off` rather than lingering for ever.
 *
 * Note what is NOT a setting here: when the resume happens. It is the schedule's
 * own start, because a second clock would be a second answer to "when does the
 * studio open" — see the brief, and src/work-log.js's resumeOverdue(), which
 * asks the schedule and nothing else.
 */
const DEFAULTS = {
  enabled: true,
};

let cache = { ...DEFAULTS, updatedBy: null, updatedByName: null, updatedAt: null };
let loaded = false;

const unavailable = (err) => /doesn't exist|no such table|Unknown column/i.test(
  (err && (err.sqlMessage || err.message)) || ''
);

async function load(db) {
  try {
    const { rows } = await db.query(
      `SELECT s.enabled AS enabled,
              s.updated_by AS updated_by, u.\`name\` AS updated_by_name,
              s.updated_at AS updated_at
         FROM auto_resume_settings s
         LEFT JOIN users u ON u.id = s.updated_by
        WHERE s.id = 1`
    );
    const row = rows[0] || {};
    cache = {
      enabled: row.enabled === undefined || row.enabled === null
        ? DEFAULTS.enabled : Boolean(Number(row.enabled)),
      updatedBy: row.updated_by || null,
      updatedByName: row.updated_by_name || null,
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    };
    loaded = true;
  } catch (err) {
    /* AN UNMIGRATED DEPLOYMENT GETS THE DEFAULTS: a missing table is a
       migration that has not run, not a studio that has chosen something. */
    if (!unavailable(err)) throw err;
    cache = { ...DEFAULTS, updatedBy: null, updatedByName: null, updatedAt: null };
    loaded = true;
  }
  return cache;
}

const isLoaded = () => loaded;
const current = () => ({ ...cache });
const enabled = () => Boolean(cache.enabled);

function validate(input = {}, { existing = cache } = {}) {
  const has = (key) => Object.prototype.hasOwnProperty.call(input, key);
  const v = has('enabled') ? input.enabled : undefined;
  const on = v === undefined || v === null || v === ''
    ? Boolean(existing.enabled)
    : (v === true || v === 'true' || v === 1 || v === '1' || v === 'on');
  return { ok: true, value: { enabled: on } };
}

const clauses = (s) => [
  `timers resume automatically on the next working day: ${s.enabled ? 'on' : 'OFF'}`,
];
const summarise = (s) => clauses(s).join('; ');

function describeChange(before, after) {
  const was = clauses(before);
  const now = clauses(after);
  const moved = now.filter((line, i) => line !== was[i]);
  return moved.length ? moved.join('; ') : 'nothing changed';
}

async function save(db, input, userId) {
  const checked = validate(input || {});
  if (!checked.ok) return { ok: false, status: 422, errors: checked.errors };
  const before = current();
  const v = checked.value;
  await db.query(
    `INSERT INTO auto_resume_settings (id, enabled, updated_by)
     VALUES (1, $1, $2)
     ON DUPLICATE KEY UPDATE enabled = $1, updated_by = $2`,
    [v.enabled ? 1 : 0, userId || null]
  );
  await load(db);
  return { ok: true, before, settings: current() };
}

module.exports = {
  DEFAULTS,
  load, isLoaded, current, enabled,
  validate, save, summarise, clauses, describeChange,
};
