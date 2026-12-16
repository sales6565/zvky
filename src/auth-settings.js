/* SIGNING IN: WHAT THE STUDIO CAN TURN ON AND OFF (Prompt 88).
 *
 * The usual shape of a settings module here: an in-memory mirror loaded at
 * boot, a validate() the route calls before writing, and a summarise() the
 * audit entry uses. A field absent from a save keeps its stored value, and an
 * ABSENT TABLE IS NOT "OFF" — a deployment that has not migrated yet reads the
 * shipped defaults, because answering "off" would silently take a feature away
 * from a studio mid-upgrade.
 *
 * WHICH WAY EACH DEFAULT POINTS, and why, since the brief sets the rule and the
 * reasons differ:
 *
 *   remember_enabled    ON. It removes friction and adds no reach: a remembered
 *                       session is the same session, revocable, and bound by
 *                       every rule an ordinary one is.
 *   forgot_enabled      ON. Without it the only way back into an account is to
 *                       ask an administrator, which is the thing this replaces.
 *   top_role_reset_mail OFF. It is the single exception to Prompt 76's rule
 *                       that the top of the hierarchy takes no email, so it is
 *                       the studio's decision to make and not a default.
 */
const DEFAULTS = {
  rememberEnabled: true,
  rememberDays: 30,
  forgotEnabled: true,
  resetMinutes: 30,
  topRoleResetMail: false,
};

const LIMITS = {
  rememberDays: { min: 1, max: 90 },
  resetMinutes: { min: 10, max: 1440 },
};

let cache = { ...DEFAULTS };
let loaded = false;

const unavailable = (err) => /doesn't exist|no such table|Unknown column/i
  .test((err && (err.sqlMessage || err.message)) || '');

async function load(db) {
  try {
    const { rows } = await db.query('SELECT * FROM auth_settings WHERE id = 1');
    const row = rows[0];
    if (row) {
      cache = {
        rememberEnabled: Number(row.remember_enabled) === 1,
        rememberDays: Number(row.remember_days) || DEFAULTS.rememberDays,
        forgotEnabled: Number(row.forgot_enabled) === 1,
        resetMinutes: Number(row.reset_minutes) || DEFAULTS.resetMinutes,
        topRoleResetMail: Number(row.top_role_reset_mail) === 1,
      };
    }
    loaded = true;
  } catch (err) {
    if (!unavailable(err)) throw err;
    /* NOT LOADED, AND NOT OFF. current() keeps answering the shipped defaults. */
  }
  return cache;
}

const isLoaded = () => loaded;
const current = () => ({ ...cache });
const rememberEnabled = () => cache.rememberEnabled;
const rememberDays = () => cache.rememberDays;
const forgotEnabled = () => cache.forgotEnabled;
const resetMinutes = () => cache.resetMinutes;
const topRoleResetMail = () => cache.topRoleResetMail;

/* WHAT A SAVE MAY SAY. An absent field keeps what is stored, so a form that
   posts one switch cannot silently reset the rest. */
function validate(body = {}) {
  const out = {};
  const problems = [];

  for (const [field, column] of [['rememberEnabled', 'remember_enabled'],
    ['forgotEnabled', 'forgot_enabled'], ['topRoleResetMail', 'top_role_reset_mail']]) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== 'boolean') {
      problems.push({ field, error: 'This is a switch: it is either on or off.' });
      continue;
    }
    out[column] = body[field] ? 1 : 0;
  }

  for (const [field, column] of [['rememberDays', 'remember_days'],
    ['resetMinutes', 'reset_minutes']]) {
    if (body[field] === undefined) continue;
    const n = Number(body[field]);
    const { min, max } = LIMITS[field];
    if (!Number.isInteger(n) || n < min || n > max) {
      problems.push({ field, error: `A whole number between ${min} and ${max}.` });
      continue;
    }
    out[column] = n;
  }

  if (problems.length) return { ok: false, problems };
  return { ok: true, columns: out };
}

async function save(db, columns, actorId) {
  const keys = Object.keys(columns);
  if (!keys.length) return current();
  const sets = keys.map((k, i) => `\`${k}\` = $${i + 1}`);
  const params = keys.map((k) => columns[k]);
  params.push(actorId || null);
  await db.query(
    `UPDATE auth_settings SET ${sets.join(', ')}, updated_by = $${params.length} WHERE id = 1`,
    params
  );
  return load(db);
}

/* ONE SENTENCE FOR THE AUDIT ENTRY, naming every switch rather than only the
   one that moved: a line reading "changed the sign-in settings" tells whoever
   reads it later nothing about what the settings then were. */
const summarise = (s) => [
  `Remember me ${s.rememberEnabled ? 'on' : 'OFF'}`,
  `stay signed in for ${s.rememberDays} day(s)`,
  `Forgot password ${s.forgotEnabled ? 'on' : 'OFF'}`,
  `reset link valid ${s.resetMinutes} minute(s)`,
  `reset email for top-of-hierarchy roles ${s.topRoleResetMail ? 'ALLOWED' : 'off'}`,
].join(', ');

module.exports = {
  DEFAULTS, LIMITS, load, isLoaded, current, validate, save, summarise,
  rememberEnabled, rememberDays, forgotEnabled, resetMinutes, topRoleResetMail,
};
