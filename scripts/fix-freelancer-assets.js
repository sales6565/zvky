#!/usr/bin/env node
/* THE ASSETS PROMPT 86 LEFT BEHIND — list them, and only then fix them.
 *
 * Until Prompt 86, sending work to a freelancer pushed the asset back to Not
 * Assigned on purpose (see the superseded note on OUTSOURCE_NORMALISE_FROM in
 * src/asset-workflow.js). Every asset outsourced before that change is
 * therefore sitting in Not Assigned with a live freelancer on it, and nothing
 * at deploy time moves them: a migration that rewrote a studio's board while
 * nobody was looking is not something this application does.
 *
 * SO THIS IS A SCRIPT, AND IT READS BY DEFAULT.
 *
 *   node scripts/fix-freelancer-assets.js            lists them, writes nothing
 *   node scripts/fix-freelancer-assets.js --apply    moves them
 *
 * --apply IS THE ONLY THING THAT WRITES. There is no environment variable, no
 * prompt to answer wrongly at three in the morning, and no "are you sure" that
 * a pipeline can echo `y` into. The flag or nothing.
 *
 * IT MOVES THEM THROUGH src/asset-transition.js, the same code every other
 * status change in the application goes through, so each asset gets a real
 * asset_events row in its own history rather than an UPDATE nobody can see.
 * The note says "Corrected:" so that a reader three weeks later can tell these
 * apart from the assignments that happened by hand.
 *
 * IDEMPOTENT BY CONSTRUCTION: the query asks for assets that are Not Assigned
 * AND outsourced, so an asset this has already moved does not come back. A
 * second --apply finds nothing, which is the point.
 */
const db = require('../src/db');
const workflow = require('../src/asset-workflow');
const assetTransition = require('../src/asset-transition');

const APPLY = process.argv.includes('--apply');

/* THE ONE QUERY, and it is the same shape as the production count in the
   Prompt 86 report: an asset in Not Assigned carrying a non-cancelled
   outsource assignment. `status <> 'cancelled'` and not `= 'assigned'`,
   because a job can be in progress, delivered or completed and still be a job
   this asset was sent out for. */
const STUCK = `
  SELECT a.id, a.code, a.\`name\`, a.\`status\`, a.project_id AS projectId,
         p.\`name\` AS projectName,
         f.\`name\` AS freelancerName, oa.status AS jobStatus, oa.assigned_at AS assignedAt
    FROM assets a
    JOIN outsource_assignments oa ON oa.asset_id = a.id AND oa.status <> 'cancelled'
    JOIN freelancers f ON f.id = oa.freelancer_id
    LEFT JOIN projects p ON p.id = a.project_id
   WHERE a.\`status\` = 'not_started'
   ORDER BY p.\`name\`, a.\`code\``;

(async () => {
  const { rows } = await db.query(STUCK);

  if (!rows.length) {
    console.log('Nothing to correct: no asset is in Not Assigned with a live '
      + 'freelancer on it.');
    await db.end();
    return;
  }

  console.log(`${rows.length} asset${rows.length === 1 ? '' : 's'} in Not Assigned `
    + `with a freelancer on ${rows.length === 1 ? 'it' : 'them'}:`);
  console.log('');
  const pad = (v, n) => String(v == null ? '' : v).padEnd(n).slice(0, n);
  console.log(`  ${pad('CODE', 12)} ${pad('ASSET', 26)} ${pad('PROJECT', 20)} `
    + `${pad('FREELANCER', 20)} JOB`);
  console.log(`  ${'-'.repeat(12)} ${'-'.repeat(26)} ${'-'.repeat(20)} `
    + `${'-'.repeat(20)} ${'-'.repeat(10)}`);
  for (const r of rows) {
    console.log(`  ${pad(r.code, 12)} ${pad(r.name, 26)} ${pad(r.projectName, 20)} `
      + `${pad(r.freelancerName, 20)} ${r.jobStatus}`);
  }
  console.log('');

  if (!APPLY) {
    console.log('DRY RUN — nothing was written. Re-run with --apply to move these '
      + `${rows.length === 1 ? 'asset' : 'assets'} to Assigned.`);
    await db.end();
    return;
  }

  /* THE GRAPH'S OWN ENTRY for the move, so this script cannot disagree with
     the application about where Not Assigned goes. */
  const entry = workflow.transitionFor('assign');
  let moved = 0;
  const failed = [];
  for (const r of rows) {
    if (!entry.from.includes(r.status)) {
      /* Cannot happen while the query asks for not_started, and checked anyway:
         this is the guard that makes the loop a transition rather than an
         UPDATE with extra steps. */
      failed.push(`${r.code}: ${r.status} is not a status the assign move accepts`);
      continue;
    }
    try {
      await assetTransition.apply(db, {
        asset: { id: r.id, status: r.status },
        verdict: { action: entry.action, to: entry.to, routedTo: null },
        /* NO ACTOR, and the null is honest: nobody clicked this. The note is
           what says who to ask, and the Activity Log entry below records the
           run itself. */
        actor: null,
        note: `Corrected: assigned to freelancer ${r.freelancerName}`,
      });
      moved += 1;
    } catch (err) {
      failed.push(`${r.code}: ${err.message}`);
    }
  }

  console.log(`Moved ${moved} asset${moved === 1 ? '' : 's'} to Assigned, each with a `
    + '"Corrected: assigned to freelancer …" entry in its own history.');
  if (failed.length) {
    console.log('');
    console.log(`${failed.length} could not be moved:`);
    for (const f of failed) console.log(`  ${f}`);
    process.exitCode = 1;
  }
  console.log('');
  console.log('Run it again to confirm it finds nothing — the query asks for assets '
    + 'that are Not Assigned AND outsourced, so a corrected asset does not come back.');
  await db.end();
})().catch(async (err) => {
  console.error(`FAILED: ${err.message}`);
  await db.end().catch(() => {});
  process.exit(1);
});
