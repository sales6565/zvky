/* SETTINGS -> FREELANCER STAGE MOVES. One switch, studio-wide.
 *
 * WHY IT SHIPS ON. Accept and Start and Submit are the assignee's own acts —
 * deliberately, because the clock starts with them and a clock should not be
 * started by somebody else's click. A freelancer has no login, so on their
 * work those two buttons can never be pressed by the person doing it. With
 * this off, a freelancer's asset cannot leave Assigned at all: shipping it off
 * would ship the feature broken.
 *
 * WHAT OFF MEANS:
 *
 *   no controls        the stage buttons are not drawn on a freelancer asset,
 *                      for anybody.
 *   the route refuses  POST /api/assets/:id/freelancer-stage answers 404, so a
 *                      page left open across the change cannot act through it.
 *   PART A IS UNTOUCHED. Assigning work to a freelancer, and the asset moving
 *                      to Assigned when you do, carry on working. The brief
 *                      asks for this in so many words, and it is the rule every
 *                      switch here follows: a switch hides a control, it does
 *                      not unmake a record or undo a fix.
 *   nothing is undone  an asset a freelancer's proxy already moved stays where
 *                      it was moved to, with its history intact.
 *
 * MIRRORED IN MEMORY like every other settings row (work_schedule,
 * timesheet_settings, asset_settings, project_hold_settings): one row, read on
 * every /auth/me poll and on every proxy move. load() runs at boot and again on
 * every save, so a change reaches an open browser inside the poll with no
 * redeploy and nobody signing out.
 */

const DEFAULTS = { stageMoves: true };

let cache = { ...DEFAULTS, updatedBy: null, updatedByName: null, updatedAt: null };
let loaded = false;

async function load(db) {
  let rows = [];
  try {
    ({ rows } = await db.query(
      `SELECT s.stage_moves AS stage_moves, s.updated_by AS by_id,
              u.\`name\` AS by_name, s.updated_at AS at
         FROM freelancer_settings s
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
    stageMoves: row ? Boolean(Number(row.stage_moves)) : DEFAULTS.stageMoves,
    updatedBy: row ? row.by_id || null : null,
    updatedByName: row ? row.by_name || null : null,
    updatedAt: row ? row.at || null : null,
  };
  loaded = true;
  return cache;
}

const isLoaded = () => loaded;

/* Never captured by a caller: the switch can move while the process runs. */
const stageMoves = () => cache.stageMoves;

const current = () => ({
  stageMoves: cache.stageMoves,
  updatedBy: cache.updatedBy,
  updatedByName: cache.updatedByName || null,
  updatedAt: cache.updatedAt,
  defaults: { ...DEFAULTS },
});

/* An absent field keeps what the studio chose rather than reading as false. */
function validate(input) {
  const raw = (input || {}).stageMoves;
  if (raw === undefined || raw === null) {
    return { ok: false, status: 422, errors: [{ field: 'stageMoves',
      message: 'Say whether freelancer stage moves are on or off.' }] };
  }
  return { ok: true, value: raw === true || raw === 1 || raw === '1' || raw === 'true' };
}

async function save(db, input, userId) {
  const checked = validate(input || {});
  if (!checked.ok) return { ok: false, status: checked.status, errors: checked.errors };
  const before = current();
  await db.query(
    `INSERT INTO freelancer_settings (id, stage_moves, updated_by)
     VALUES (1, $1, $2)
     ON DUPLICATE KEY UPDATE stage_moves = VALUES(stage_moves),
                             updated_by = VALUES(updated_by)`,
    [checked.value ? 1 : 0, userId || null]
  );
  await load(db);
  return { ok: true, before, settings: current() };
}

const summarise = (s) => `freelancer stage moves are ${s.stageMoves ? 'on' : 'off'}`;

module.exports = { DEFAULTS, load, isLoaded, current, stageMoves, validate, save, summarise };
