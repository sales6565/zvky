/* SETTINGS -> THE ON SITE EMPLOYEES TAB. One switch, studio-wide.
 *
 * WHY IT SHIPS ON. The tab shows what the Admin Dashboard already records —
 * it adds a list and an edit screen over entries a studio has been making
 * since Prompt 78. Shipping it off would hide information somebody already
 * owns rather than hold back anything new, and the data it reads is already
 * reachable from People to follow up one person at a time.
 *
 * WHAT OFF MEANS, and the asymmetry is the point:
 *
 *   no tab            the nav button is not drawn, for anybody.
 *   the routes refuse  every /api/onsite route answers 404, so a page left
 *                      open across the change cannot act through it.
 *   the Admin Dashboard is UNTOUCHED. Marking somebody On Site from People to
 *                      follow up goes on working exactly as it did, and the
 *                      entries it writes are still there when the tab comes
 *                      back. The brief asks for this in so many words, and it
 *                      is the same rule every other switch here follows: a
 *                      switch hides a screen, it does not unmake a record.
 *
 * MIRRORED IN MEMORY like every other settings row (work_schedule,
 * timesheet_settings, asset_settings, project_hold_settings): one row, read on
 * every /auth/me poll and on every route in the tab. load() runs at boot and
 * again on every save, so a change reaches an open browser inside the poll
 * with no redeploy and nobody signing out.
 */

const DEFAULTS = { tabEnabled: true };

let cache = { ...DEFAULTS, updatedBy: null, updatedByName: null, updatedAt: null };
let loaded = false;

async function load(db) {
  let rows = [];
  try {
    ({ rows } = await db.query(
      `SELECT s.tab_enabled AS tab_enabled, s.updated_by AS by_id,
              u.\`name\` AS by_name, s.updated_at AS at
         FROM onsite_settings s
         LEFT JOIN users u ON u.id = s.updated_by
        WHERE s.id = 1`
    ));
  } catch {
    /* NO TABLE IS NOT "OFF" — the same rule as asset-settings. A deployment
       whose migration has not reached this step must behave as the shipped
       default, or the feature silently does not exist on the one deployment
       most likely to have an unmigrated schema. */
    cache = { ...DEFAULTS, updatedBy: null, updatedByName: null, updatedAt: null };
    loaded = true;
    return cache;
  }
  const row = rows[0];
  cache = {
    tabEnabled: row ? Boolean(Number(row.tab_enabled)) : DEFAULTS.tabEnabled,
    updatedBy: row ? row.by_id || null : null,
    updatedByName: row ? row.by_name || null : null,
    updatedAt: row ? row.at || null : null,
  };
  loaded = true;
  return cache;
}

const isLoaded = () => loaded;

/* Never captured by a caller: the switch can move while the process runs. */
const tabEnabled = () => cache.tabEnabled;

const current = () => ({
  tabEnabled: cache.tabEnabled,
  updatedBy: cache.updatedBy,
  updatedByName: cache.updatedByName || null,
  updatedAt: cache.updatedAt,
  defaults: { ...DEFAULTS },
});

/* An absent field keeps what the studio chose rather than reading as false. */
function validate(input) {
  const raw = (input || {}).tabEnabled;
  if (raw === undefined || raw === null) {
    return { ok: false, status: 422, errors: [{ field: 'tabEnabled',
      message: 'Say whether the On Site Employees tab is on or off.' }] };
  }
  return { ok: true, value: raw === true || raw === 1 || raw === '1' || raw === 'true' };
}

async function save(db, input, userId) {
  const checked = validate(input || {});
  if (!checked.ok) return { ok: false, status: checked.status, errors: checked.errors };
  const before = current();
  await db.query(
    `INSERT INTO onsite_settings (id, tab_enabled, updated_by)
     VALUES (1, $1, $2)
     ON DUPLICATE KEY UPDATE tab_enabled = VALUES(tab_enabled),
                             updated_by = VALUES(updated_by)`,
    [checked.value ? 1 : 0, userId || null]
  );
  await load(db);
  return { ok: true, before, settings: current() };
}

const summarise = (s) => `the On Site Employees tab is ${s.tabEnabled ? 'on' : 'off'}`;

module.exports = { DEFAULTS, load, isLoaded, current, tabEnabled, validate, save, summarise };
