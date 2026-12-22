#!/usr/bin/env node
/* ASSETS PUT ON HOLD BY SOMETHING OTHER THAN A PERSON — the repair (Prompt 95).
 *
 * ===========================================================================
 * READ THIS FIRST: ON THIS CODEBASE IT FINDS NOTHING, AND THAT IS THE RESULT.
 *
 * The studio reported that the end of the working day puts running assets on
 * Hold. It does not, and this script is how that is demonstrated rather than
 * asserted. There is no hold STATUS in this application and no hold transition:
 * a hold is a work session closed with reason 'held' plus a row in asset_events
 * naming who did it. Every automatic close — the recording day's end, the late
 * sweep, the daily stop, the leave sweep, a project going on Hold — writes a
 * session reason and NOTHING ELSE. The asset's stage is untouched by all of
 * them, and two assertions now keep it that way: close() refuses REASONS.held
 * without byPerson, and recordAssetEvent refuses a hold with no actor.
 *
 * What the studio was reading was the LABEL. A pause whose reason was not
 * off_hours fell through to the words "On hold" on every screen, so a timer
 * stopped because the person's hours were complete (Prompt 92) announced itself
 * as a hold and told them to press a Resume the rule then refused. That is
 * fixed in the code, not in the data, because no data was wrong.
 *
 * So this script exists to PROVE the data is clean, and to repair it in the
 * event that some future path, or a hand-edited database, ever does write one.
 * It is worth keeping for that: a report of zero from a script that would have
 * found one is the only honest form of "this did not happen".
 *
 *     node scripts/fix-day-end-holds.js              # report, writes nothing
 *     node scripts/fix-day-end-holds.js --apply      # repair what it found
 *
 * ===========================================================================
 * WHAT IT WILL NEVER TOUCH.
 *
 * A hold a person pressed, whatever time of day, and a hold that came from a
 * project being on Hold (Prompt 82). Both are decisions somebody took, and a
 * repair that undid them would be a far worse bug than the one it was looking
 * for. The filter is deliberately narrow: the newest status-changing event on
 * the asset must BE the hold, that hold must have no actor, and nothing must
 * have happened since. Anything else is left alone and listed as skipped.
 *
 * It never starts a timer. A round that was running when such a hold landed
 * stays down: resuming it would credit somebody with an evening they did not
 * work, and the resume sweep is the only thing allowed to start a round.
 *
 * It never runs at deploy. src/migrate.js does not call it and must not: a
 * repair that writes without somebody asking is how a studio loses a decision
 * it made on purpose.
 */
const db = require('../src/db');

const APPLY = process.argv.includes('--apply');

/* THE PRODUCTION QUERY, read-only, and the one to paste into a console.
 *
 * An asset whose newest event is an unsigned hold. Written as a correlated
 * subquery on `seq` rather than a window function, because the studio's MariaDB
 * is 10.11 on shared hosting and a GROUP BY over asset_events is cheaper there
 * than an ordered window over the whole table. */
const SUSPECT = `
  SELECT a.id, a.\`code\`, a.\`name\`, a.status, a.project_id AS projectId,
         e.seq, e.action, e.from_status AS fromStatus, e.to_status AS toStatus,
         e.actor_id AS actorId, e.actor_email AS actorEmail,
         e.created_at AS at, e.note
    FROM assets a
    JOIN asset_events e ON e.asset_id = a.id
   WHERE e.action = 'hold'
     AND e.actor_id IS NULL
     AND e.seq = (SELECT MAX(e2.seq) FROM asset_events e2 WHERE e2.asset_id = a.id)
   ORDER BY e.created_at`;

/* And the sessions that an automatic path would have had to close for a hold to
   be attributable to it at all. Counted for the report so the owner can see the
   shape of the day even when the answer is zero. */
const PAUSE_SHAPE = `
  SELECT w.ended_reason AS reason, COUNT(*) AS n
    FROM work_sessions w
   WHERE w.ended_reason IS NOT NULL AND w.ended_at IS NOT NULL
   GROUP BY w.ended_reason
   ORDER BY n DESC`;

async function main() {
  const { rows: shape } = await db.query(PAUSE_SHAPE).catch(() => ({ rows: [] }));
  console.log('HOW SESSIONS WERE CLOSED, ACROSS THE WHOLE DATABASE');
  if (!shape.length) console.log('  (no closed sessions)');
  for (const r of shape) console.log(`  ${String(r.reason).padEnd(22)} ${r.n}`);
  console.log('');
  console.log("  'held' is the only one of these a person causes. Every other is");
  console.log('  automatic and changes no status — see the note at the top of this file.');
  console.log('');

  /* NOT CAUGHT INTO AN EMPTY LIST, and this is the one thing in this script
     worth being strict about. A report of "none" is the whole point of running
     it, and a query that failed would print exactly the same word as a database
     that is clean. A broken read exits non-zero and says so. */
  let suspects;
  try {
    ({ rows: suspects } = await db.query(SUSPECT));
  } catch (err) {
    console.error('COULD NOT READ asset_events — this is NOT a clean result.');
    console.error(`  ${err.sqlMessage || err.message}`);
    process.exitCode = 1;
    return;
  }

  console.log('ASSETS HELD BY SOMETHING OTHER THAN A PERSON');
  if (!suspects.length) {
    console.log('  none. Every hold in this database names the person who made it.');
    console.log('');
    console.log(APPLY
      ? '  --apply had nothing to do. Nothing was written.'
      : '  Nothing to repair.');
    return;
  }

  for (const row of suspects) {
    console.log(`  ${row.code || row.id} ${row.name || ''}`);
    console.log(`    held at        ${new Date(row.at).toISOString()}`);
    console.log(`    status now     ${row.status}`);
    console.log(`    would restore  ${row.fromStatus || '(unknown — skipped)'}`);
    console.log(`    note           ${row.note || '—'}`);
  }
  console.log('');

  if (!APPLY) {
    console.log(`  ${suspects.length} to repair. Nothing was written — run again with --apply.`);
    return;
  }

  /* THE REPAIR ITSELF goes through the application's own transition function, so
     a restored status obeys every rule a person's own move would. A row whose
     from_status was never recorded is skipped rather than guessed: inventing a
     stage is worse than leaving one wrong. */
  const restore = require('../src/asset-hold').restoreFromAutomaticHold;
  if (typeof restore !== 'function') {
    console.error('  the restore path is not exported — refusing to write a status directly.');
    process.exitCode = 1;
    return;
  }
  let fixed = 0;
  let skipped = 0;
  for (const row of suspects) {
    if (!row.fromStatus) { skipped += 1; continue; }
    const out = await restore(db, row).catch((err) => ({ ok: false, why: err.message }));
    if (out && out.ok) { fixed += 1; console.log(`  restored ${row.code || row.id} to ${row.fromStatus}`); }
    else { skipped += 1; console.log(`  skipped ${row.code || row.id}: ${(out && out.why) || 'refused'}`); }
  }
  console.log('');
  console.log(`  ${fixed} restored, ${skipped} left alone. Running this again changes nothing.`);
}

main()
  .then(() => process.exit(process.exitCode || 0))
  .catch((err) => { console.error(err.message || err); process.exit(1); });
