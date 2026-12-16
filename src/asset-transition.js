/* THE ONE PLACE A STATUS CHANGES (extracted, Prompt 86).
 *
 * applyTransition() in src/routes/assets.js has been the single path every
 * workflow move goes through, and its own comment says why that matters: it is
 * what makes the Activity Log's coverage of the workflow complete rather than
 * a list of the transitions somebody remembered.
 *
 * It was not the ONLY path, though. src/outsource.js normalise() wrote a
 * status and an asset_events row itself, because it was reaching for a
 * different effect — pushing a drifted task back to Not Assigned — and it is
 * the function Prompt 86 is about. Rather than give the freelancer flow a
 * second hand-rolled write beside it, the core of applyTransition moved here
 * and both callers ask for it:
 *
 *   the status write        with routed_to_id, together
 *   the session close       closeIfWorkStopped, for a move that ends work
 *   the asset_events row    with its three-step column fallback for a schema
 *                           that has not had batch_id or acted_via added yet
 *   the game-bug follow-on  feedbackLifecycle.onTransition
 *
 * WHAT STAYED IN THE ROUTE, because it is genuinely about a request and not
 * about an asset: the Activity Log entry (which counts moves per request so a
 * bulk action reads as one act), the TL-gate authority lookup, the
 * notifications, and re-reading the asset with its tasks and notes for the
 * reply. A caller that is not a route — a script, a service — has none of
 * those and should not have to invent them to move a status.
 *
 * SO THERE IS STILL ONE TRANSITION PATH. This is it; applyTransition is a
 * request-shaped wrapper over it.
 */
const { v4: uuid } = require('uuid');
const workLog = require('./work-log');
const feedbackLifecycle = require('./feedback-lifecycle');

const COLUMNS = 'id, asset_id, action, from_status, to_status, actor_id, '
  + 'actor_email, note, version_id, routed_to_id';

/* THE EVENT ROW, AND THE SCHEMA IT MIGHT BE WRITTEN INTO.
 *
 * Three attempts, narrowing: with batch_id and acted_via, with batch_id alone,
 * with neither. A deployment whose migration has not reached those columns
 * still records the move — losing the batch link or the capacity label, which
 * are both worth less than the history entry itself. Only ER_BAD_FIELD_ERROR
 * falls through; any other failure is a real one and is raised. */
async function writeEvent(run, values, { batchId = null, actedVia = null } = {}) {
  try {
    await run.query(
      `INSERT INTO asset_events (${COLUMNS}, batch_id, acted_via) `
      + 'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
      [...values, batchId, actedVia]
    );
    return;
  } catch (err) {
    if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
  }
  try {
    await run.query(
      `INSERT INTO asset_events (${COLUMNS}, batch_id) `
      + 'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
      [...values, batchId]
    );
    return;
  } catch (err) {
    if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
  }
  await run.query(
    `INSERT INTO asset_events (${COLUMNS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    values
  );
}

/* MOVE AN ASSET, writing everything that belongs to the move itself.
 *
 * `asset` is the row as it was BEFORE the move — from_status is read off it,
 * so a caller must not have updated it first. `verdict` is what
 * asset-workflow produced: { action, to, routedTo }. */
async function apply(run, { asset, verdict, actor, note = null, versionId = null,
  batchId = null, actedVia = null }) {
  await run.query(
    'UPDATE assets SET `status` = $1, routed_to_id = $2 WHERE id = $3',
    [verdict.to, verdict.routedTo, asset.id]
  );
  /* An asset that has left the states somebody works in has no open stretch of
     work on it. Here rather than in each caller because this is where every
     workflow transition writes a status. Submitting closes its own session
     earlier with the reason that belongs to it, so this finds nothing to do on
     that path; it is the transitions nobody thought to close that it is for. */
  await workLog.closeIfWorkStopped(run, asset.id, asset.status, verdict.to);
  await writeEvent(run, [
    uuid(), asset.id, verdict.action, asset.status, verdict.to,
    (actor && actor.id) || null, (actor && actor.email) || null,
    String(note || '').trim() || null, versionId || null, verdict.routedTo,
  ], { batchId, actedVia });
  /* A game bug from Dev & QA moves with the asset: a fix submitted, sent back
     or approved. Written on the same connection as the move, and a no-op for
     an asset carrying no open bug. See src/feedback-lifecycle.js. */
  await feedbackLifecycle.onTransition(run, asset, verdict.action, verdict.to);
  return { from: asset.status, to: verdict.to, action: verdict.action };
}

module.exports = { apply, writeEvent, COLUMNS };
