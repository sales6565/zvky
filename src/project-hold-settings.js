/* THE TWO SWITCHES BEHIND PROJECT HOLD (Prompt 82 Part A).
 *
 * ===========================================================================
 * ITS OWN ROW, like every other section in this application. Two sections
 * sharing a settings row is how one of them silently resets the other's values
 * — see the note at the top of src/history-settings.js, which this file follows
 * deliberately rather than inventing a shape of its own.
 *
 * ===========================================================================
 * WHAT "OFF" MEANS, AND WHY IT IS NOT "RELEASE EVERYTHING".
 *
 * `enabled: false` hides the control and refuses NEW holds. It does NOT lift
 * the holds already in effect, and it does not stop them being released. That
 * asymmetry is the brief's and it is the right way round: a studio turning the
 * feature off has decided it does not want to hold projects in future, which
 * says nothing about the project its production manager paused this morning —
 * and a switch that silently restarted the clock on live work would be the
 * worst possible reading of "off". Releasing stays available because the
 * alternative is a project nobody can take off Hold.
 *
 * ===========================================================================
 * THE REASON SWITCH IS OFF BY DEFAULT, which is the brief's choice and worth a
 * sentence because the opposite is tempting. A required reason is a good
 * practice and a bad default: the studios that want an audit trail will turn it
 * on, and making it mandatory out of the box means the first person to need a
 * hold in a hurry types "asdf" into it, which is worse than an empty field.
 */
const DEFAULTS = {
  /* THE FEATURE ITSELF. On, because the owner asked for it; off is for a studio
     that decides holds are not how it works. */
  enabled: true,
  /* WHETHER THE REASON FIELD IS MANDATORY. Off — see above. */
  requireReason: false,
};

const MAX_REASON = 500;   // matches projects.hold_reason VARCHAR(500)

let cache = { ...DEFAULTS, updatedBy: null, updatedByName: null, updatedAt: null };
let loaded = false;

const unavailable = (err) => /doesn't exist|no such table|Unknown column/i.test(
  (err && (err.sqlMessage || err.message)) || ''
);

async function load(db) {
  try {
    const { rows } = await db.query(
      `SELECT s.enabled AS enabled, s.require_reason AS require_reason,
              s.updated_by AS updated_by, u.\`name\` AS updated_by_name,
              s.updated_at AS updated_at
         FROM project_hold_settings s
         LEFT JOIN users u ON u.id = s.updated_by
        WHERE s.id = 1`
    );
    const row = rows[0] || {};
    cache = {
      enabled: row.enabled === undefined || row.enabled === null
        ? DEFAULTS.enabled : Boolean(Number(row.enabled)),
      requireReason: row.require_reason === undefined || row.require_reason === null
        ? DEFAULTS.requireReason : Boolean(Number(row.require_reason)),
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
const current = () => ({ ...cache, MAX_REASON });
const enabled = () => Boolean(cache.enabled);
const requireReason = () => Boolean(cache.requireReason);

function validate(input = {}, { existing = cache } = {}) {
  const pick = (key) => (Object.prototype.hasOwnProperty.call(input, key) ? input[key] : undefined);
  const bool = (key) => {
    const v = pick(key);
    if (v === undefined || v === null || v === '') return Boolean(existing[key]);
    return v === true || v === 'true' || v === 1 || v === '1' || v === 'on';
  };
  return { ok: true, value: { enabled: bool('enabled'), requireReason: bool('requireReason') } };
}

const clauses = (s) => [
  `Project Hold ${s.enabled ? 'on' : 'OFF'}`,
  `a reason ${s.requireReason ? 'required' : 'optional'} when putting a project on Hold`,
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
    `INSERT INTO project_hold_settings (id, enabled, require_reason, updated_by)
     VALUES (1, $1, $2, $3)
     ON DUPLICATE KEY UPDATE enabled = $1, require_reason = $2, updated_by = $3`,
    [v.enabled ? 1 : 0, v.requireReason ? 1 : 0, userId || null]
  );
  await load(db);
  return { ok: true, before, settings: current() };
}

module.exports = {
  DEFAULTS, MAX_REASON,
  load, isLoaded, current, enabled, requireReason,
  validate, save, summarise, clauses, describeChange,
};
