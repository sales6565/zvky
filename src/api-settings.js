/* THE READING API'S ONE SWITCH.
 *
 * ===========================================================================
 * OFF BY DEFAULT, AND THIS ONE IS NOT A CLOSE CALL.
 *
 * The rule this codebase has settled on — stated at length in
 * src/history-settings.js — is that a feature which STOPS somebody doing what
 * they could do yesterday ships OFF, and one that only SHOWS somebody
 * something ships ON. This switch is neither. It opens a NEW DOOR onto the
 * studio's business data from outside the browser, reachable by anything on the
 * internet that holds a token. A door ships shut, and the studio opens it
 * deliberately.
 *
 * ===========================================================================
 * WHAT "OFF" MEANS, EXACTLY, because a half-off switch is worse than none.
 *
 *   EVERY /api/v1 ROUTE ANSWERS 404. Not 403 and not 503: off means the
 *     surface is not there. A 503 would confirm to anybody scanning that this
 *     deployment has a reporting API and is merely resting, which is a fact
 *     worth not publishing.
 *   NO TOKEN VALIDATES. The gate is ahead of authentication, so a valid token
 *     presented while the switch is off is never even looked up — which also
 *     means turning the switch off is an instant, total revocation of every
 *     client, with no per-client work and nothing to get wrong.
 *   THE MANAGEMENT SCREEN STILL WORKS. A Super Admin can create, rotate and
 *     revoke clients while the API is off, because setting one up before
 *     opening the door is the sane order to do it in.
 *
 * ===========================================================================
 * ITS OWN TABLE, like every other Settings section. Folding `enabled` into
 * another section's row would mean that section's PUT could silently reset
 * this one — see src/history-settings.js, which makes the same choice for the
 * same reason.
 */
const DEFAULTS = {
  enabled: false,
};

let cache = { ...DEFAULTS, updatedBy: null, updatedByName: null, updatedAt: null };
let loaded = false;

const unavailable = (err) => /doesn't exist|no such table|Unknown column/i.test(
  (err && (err.sqlMessage || err.message)) || ''
);

async function load(db) {
  try {
    const { rows } = await db.query(
      `SELECT a.*, u.\`name\` AS updated_by_name
         FROM api_settings a
         LEFT JOIN users u ON u.id = a.updated_by
        WHERE a.id = 1`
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
    /* AN UNMIGRATED DEPLOYMENT GETS THE DEFAULTS, which for this module means
       the API is off — the safe end of the rule, and the same thing every other
       settings module does with a missing table. */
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
  const pick = (key) => (Object.prototype.hasOwnProperty.call(input, key) ? input[key] : undefined);
  const raw = pick('enabled');
  const value = raw === undefined || raw === null || raw === ''
    ? Boolean(existing.enabled)
    : (raw === true || raw === 'true' || raw === 1 || raw === '1' || raw === 'on');
  return { ok: true, value: { enabled: value } };
}

/* THE AUDIT SENTENCE. One clause, so there is nothing for a later clause to be
   pushed past src/activity.js's 200-character clip — the trap Prompt 79's
   switch had to be designed around. The route records the switch in a short
   field of its own as well. */
const clauses = (s) => [`Reporting API ${s.enabled ? 'ON' : 'off'}`];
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
  await db.query(
    `INSERT INTO api_settings (id, enabled, updated_by) VALUES (1, $1, $2)
     ON DUPLICATE KEY UPDATE enabled = $1, updated_by = $2`,
    [checked.value.enabled ? 1 : 0, userId || null]
  );
  await load(db);
  return { ok: true, before, settings: current() };
}

module.exports = {
  DEFAULTS, load, isLoaded, current, enabled, validate, save,
  summarise, clauses, describeChange,
};
