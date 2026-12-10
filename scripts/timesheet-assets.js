#!/usr/bin/env node
/* WHY IS THIS ASSET NOT IN MY TIME SHEET? — the diagnostic (Prompt 81).
 *
 * ===========================================================================
 * WHAT IT IS FOR. The owner's report was "he cannot pick COL-002
 * Chicken_WILD_04", and answering it meant reading three mechanisms that each
 * had their own reason to say no — the dropdown's query, the save's rule and
 * the project list. This prints all of them for one person and one day, and for
 * a named asset prints the reason in a sentence.
 *
 *     node scripts/timesheet-assets.js <user> <date> [asset-name-fragment]
 *
 *     node scripts/timesheet-assets.js ana@studio.test 2026-10-07
 *     node scripts/timesheet-assets.js "Artist A" 2026-10-07 Chicken
 *     node scripts/timesheet-assets.js 7d94…c55c5 2026-10-07 COL-002
 *
 * <user> is an email, a name, or an id — whichever the person asking has to
 * hand, because somebody reading a bug report has a name and somebody reading a
 * log has an id.
 *
 * ===========================================================================
 * READ ONLY. Nothing here writes, and that is structural rather than careful:
 * every statement it runs is a SELECT, it calls only the same read functions
 * the routes call, and it never asks for a connection it could write through.
 * A test asserts the file contains no INSERT, UPDATE or DELETE.
 *
 * ===========================================================================
 * IT ASKS THE APPLICATION'S OWN FUNCTIONS rather than reimplementing the rule.
 * A diagnostic with its own copy of the logic tells you what the diagnostic
 * thinks, which is the opposite of useful when the question is what the server
 * thinks. So the offered list comes from timesheetAssets.offeredFor(), the
 * verdict from mayLogAgainst(), the hours from workLog.dayTotalFor() and the
 * projects from projectsFor() — the same four the dropdown, the save and the
 * clock endpoint use.
 */
const db = require('../src/db');
const workLog = require('../src/work-log');
const permissions = require('../src/permissions');
const rolePermissions = require('../src/role-permissions');
const timesheetAssets = require('../src/timesheet-assets');
const sheets = require('../src/timesheets');
/* THE MIRRORS THE COUNTED-TIME RULE READS, required so they can be loaded
   below. Without them this script printed 1.75 h where the screen said 2.00 —
   it was applying a DEFAULT working day with a default lunch hour rather than
   the studio's own. A diagnostic that quietly disagrees with the thing it is
   diagnosing is worse than none, which is the first thing this script's own
   header claims and the first thing it got wrong. */
const referenceData = require('../src/reference-data');
const recordingHours = require('../src/recording-hours');
const holidays = require('../src/holidays');
const workSchedule = require('../src/work-schedule');
const timesheetSettings = require('../src/timesheet-settings');

const [, , WHO, DATE, FRAGMENT] = process.argv;

const usage = () => {
  console.log('Usage: node scripts/timesheet-assets.js <user> <date> [asset-name-fragment]');
  console.log('  <user>  an email, a name, or a user id');
  console.log('  <date>  YYYY-MM-DD, the day the Time Sheet is open on');
  console.log('\nPrints the assets offered to that person for that day, and for a named asset');
  console.log('why it is or is not offered. Reads only; writes nothing.');
  process.exit(1);
};

if (!WHO || !DATE) usage();

(async () => {
  /* LOADED THE WAY THE SERVER LOADS THEM (src/server.js at boot), and in the
     same order. workSchedule.trackingWindow() is what decides which
     milliseconds of a stretch count, and it reads these mirrors; an unloaded
     mirror is a default, not an error, so getting this wrong is silent. */
  await referenceData.load(db).catch(() => {});
  await recordingHours.load(db).catch(() => {});
  await holidays.load(db).catch(() => {});
  await workSchedule.load(db).catch(() => {});
  await timesheetSettings.load(db).catch(() => {});

  const date = sheets.toISO(DATE);
  if (!date || !sheets.isRealDate(date)) {
    console.error(`"${DATE}" is not a date I can read. Use YYYY-MM-DD.`);
    process.exit(1);
  }

  /* THE PERSON, by whichever of the three handles was given. */
  const { rows: found } = await db.query(
    `SELECT * FROM users WHERE id = $1 OR LOWER(email) = LOWER($2) OR LOWER(name) = LOWER($3)
      ORDER BY (id = $1) DESC, (LOWER(email) = LOWER($2)) DESC LIMIT 2`,
    [WHO, WHO, WHO]
  );
  if (!found.length) {
    console.error(`No user matches "${WHO}" by id, email or name.`);
    process.exit(1);
  }
  if (found.length > 1) {
    console.error(`"${WHO}" matches more than one person. Use the email address or the id.`);
    process.exit(1);
  }
  const user = found[0];
  /* THE PERMISSION SET, loaded the way authenticate() loads it. Without it
     seesWholeProject() would answer for somebody holding nothing and the
     offered list would be narrower here than on the screen — a diagnostic that
     disagrees with the thing it is diagnosing. */
  const held = await rolePermissions.effectiveFor(db, user.role, user.id)
    .catch(() => new Set());
  user.permissions = [...held];

  console.log(`\n${user.name} <${user.email}>  —  ${user.role}`);
  console.log(`Time Sheet open on ${date}\n`);

  /* ------------------------------------------------------------- projects */
  const projects = await timesheetAssets.projectsFor(user, { date });
  const visible = await permissions.visibleProjects(user);
  const visibleIds = new Set(visible.map((p) => String(p.id)));
  console.log(`PROJECTS OFFERED: ${projects.length}`);
  for (const p of projects) {
    const extra = visibleIds.has(String(p.id))
      ? ''
      : '   <- only because work was recorded in it on this day';
    console.log(`  ${p.name}${extra}`);
  }
  if (!projects.length) {
    console.log('  (none — so the Time Sheet has no project to choose and no asset to reach)');
  }

  /* --------------------------------------------------------------- assets */
  const worked = await workLog.assetsWorkedOn(db, { userId: user.id, day: date });
  const workedSet = new Set(worked.map(String));
  console.log(`\nASSETS WORKED ON ${date} (by the clock): ${worked.length}`);

  let offeredTotal = 0;
  for (const project of projects) {
    const offered = await timesheetAssets.offeredFor(user, { projectId: project.id, date });
    if (!offered.length) continue;
    offeredTotal += offered.length;
    console.log(`\n  ${project.name} — ${offered.length} asset(s) offered`);
    for (const a of offered) {
      const figure = await workLog.dayTotalFor(db, { assetId: a.id, userId: user.id, day: date });
      const hours = Math.round(((figure && figure.seconds) || 0) / 36) / 100;
      const why = workedSet.has(String(a.id)) ? 'recorded time on this day' : 'assigned to them now';
      console.log(`    ${String(a.code || '').padEnd(12)} ${String(a.name || '').padEnd(28)
      } ${String(hours).padStart(6)} h   (${why})`);
    }
  }
  if (!offeredTotal) console.log('\n  (no assets offered in any project for this day)');

  /* ------------------------------------------------- the asset in question */
  if (!FRAGMENT) {
    console.log('\nPass part of an asset\'s name or code as a third argument to ask about one.');
    process.exit(0);
  }

  const { rows: matches } = await db.query(
    `SELECT a.id, a.\`code\`, a.\`name\`, a.status, a.assignee_id, a.project_id,
            p.name AS project_name, p.is_active AS project_active,
            u.name AS assignee_name
       FROM assets a
       JOIN projects p ON p.id = a.project_id
       LEFT JOIN users u ON u.id = a.assignee_id
      WHERE a.\`name\` LIKE $1 OR a.\`code\` LIKE $2
      ORDER BY a.created_at DESC LIMIT 10`,
    [`%${FRAGMENT}%`, `%${FRAGMENT}%`]
  );
  if (!matches.length) {
    console.log(`\nNo asset's name or code contains "${FRAGMENT}".`);
    process.exit(0);
  }

  for (const asset of matches) {
    console.log(`\n${'='.repeat(68)}`);
    console.log(`${asset.code} ${asset.name}`);
    console.log(`  project    ${asset.project_name}${
      Number(asset.project_active) === 1 ? '' : '   (ARCHIVED)'}`);
    console.log(`  status     ${asset.status}`);
    console.log(`  held by    ${asset.assignee_name || '(nobody)'}${
      String(asset.assignee_id) === String(user.id) ? '   <- them' : ''}`);

    const figure = await workLog.dayTotalFor(db, { assetId: asset.id, userId: user.id, day: date });
    const seconds = (figure && figure.seconds) || 0;
    console.log(`  their clock on ${date}: ${Math.round(seconds / 36) / 100} h`
      + `${figure && figure.sessions ? ` across ${figure.sessions} stretch(es)` : ''}`);
    /* THE THREE NEAR-MISSES, each told apart from "nothing recorded", because
       they are the cases where somebody swears they worked on it and the clock
       disagrees — and the answer is different for each. */
    if (figure && figure.outside) {
      console.log(`  NOTE: ${figure.outside} stretch(es) touched the day and counted for`
        + ' nothing — outside working hours, in the lunch break, on a closed day, or on leave.');
    }
    if (figure && figure.crossing) {
      console.log(`  NOTE: ${figure.crossing} stretch(es) ran across midnight; this day holds`
        + ' its own part only.');
    }
    if (figure && figure.openCapped) {
      console.log(`  NOTE: ${figure.openCapped} stretch(es) are still open on a day that has`
        + ' ended — the pause sweep never closed them, so the figure may be short.');
    }

    const mayLog = await timesheetAssets.mayLogAgainst(user, { asset, date });
    const projectOffered = projects.some((p) => String(p.id) === String(asset.project_id));

    console.log('');
    if (mayLog) {
      const reason = workedSet.has(String(asset.id))
        ? 'they recorded time on it on this day'
        : 'it is assigned to them now';
      console.log(`  OFFERED: yes — ${reason}.`);
      if (!projectOffered) {
        console.log('  BUT ITS PROJECT IS NOT OFFERED, so the form cannot reach it: the asset'
          + ' dropdown only opens once a project is chosen. This is the shape to look at if'
          + ' somebody says the asset is missing and the hours are definitely there.');
      }
      if (seconds <= 0) {
        console.log('  BUT THERE ARE NO HOURS TO FILE on this day, so the save will refuse it'
          + ' — the clock is asked before the asset rule. Start the timer, or file the time'
          + ' under a non-project category.');
      }
    } else {
      console.log('  OFFERED: no.');
      console.log(`  Not assigned to them${asset.assignee_name
        ? ` (${asset.assignee_name} holds it)` : ' (nobody holds it)'}`
        + ', and their clock recorded nothing on it on this day.');
      if (Number(asset.project_active) !== 1) {
        console.log('  Its project is archived, which takes it out of every picker for'
          + ' everybody — that is what archiving means, and it is not this bug.');
      }
      console.log('  An asset is offered when it is assigned to them TODAY, or when their own'
        + ' clock recorded time on it on THE DAY the Time Sheet is open on. Neither holds.');
    }
  }
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
