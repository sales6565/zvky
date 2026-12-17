/* SETTINGS -> IS A DEPARTMENT REQUIRED WHEN ADDING A USER? (Prompt 91 Part C).
 *
 * OFF, because it is a restrictive rule and because of what ON must never mean:
 * the many people who already exist without a department are not blocked from
 * anything by it, ever. The switch is asked on CREATE and nowhere else — not on
 * edit, not on sign-in, not on filling a timesheet — which is exactly what
 * "required when ADDING a user" says and is the whole of its safety.
 *
 * Its own tiny module rather than a field on another settings row, for the
 * reason every switch here has one: the mirror, the route and the audit entry
 * are one subject, and a studio turning this on should not be editing a row
 * that also decides something else.
 */
const DEFAULTS = { requireOnAdd: false };

let cache = { ...DEFAULTS, updatedBy: null, updatedAt: null };
let loaded = false;

async function load(db) {
  try {
    const { rows } = await db.query(
      'SELECT require_on_add, updated_by, updated_at FROM department_settings WHERE id = 1'
    );
    const row = rows[0];
    cache = row ? {
      requireOnAdd: Boolean(Number(row.require_on_add)),
      updatedBy: row.updated_by || null,
      updatedAt: row.updated_at || null,
    } : { ...DEFAULTS, updatedBy: null, updatedAt: null };
  } catch {
    /* No table is not "on" — the same rule every settings module here follows:
       an unmigrated deployment behaves as the shipped default. */
    cache = { ...DEFAULTS, updatedBy: null, updatedAt: null };
  }
  loaded = true;
  return cache;
}

function isLoaded() { return loaded; }
function current() { return { ...cache }; }
function required() { return Boolean(cache.requireOnAdd); }

function validate(next) {
  if (next.requireOnAdd !== undefined && typeof next.requireOnAdd !== 'boolean') {
    return { ok: false, status: 400, errors: [{ field: 'requireOnAdd', message: 'On or off.' }] };
  }
  return { ok: true };
}

async function save(db, next, userId = null) {
  const verdict = validate(next);
  if (!verdict.ok) return verdict;
  const before = current();
  if (next.requireOnAdd === undefined) return { ok: true, before, settings: current() };
  await db.query(
    'UPDATE department_settings SET require_on_add = $1, updated_by = $2 WHERE id = 1',
    [next.requireOnAdd ? 1 : 0, userId]
  );
  await load(db);
  return { ok: true, before, settings: current() };
}

function summarise(s = cache) {
  return s.requireOnAdd
    ? 'A department is required when adding a user.'
    : 'A department is optional when adding a user.';
}

module.exports = { DEFAULTS, load, isLoaded, current, required, validate, save, summarise };
