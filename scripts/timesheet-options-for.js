#!/usr/bin/env node
/* WHY CAN THIS PERSON NOT SEE THE PROJECT MEETING BOX? — the diagnostic (Prompt 91).
 *
 * ===========================================================================
 * WHAT IT IS FOR. The owner's report was "for some users the Project Meeting
 * tick box does not appear", and answering it meant reading four things that
 * each have their own reason to say no: two permission keys, two switches, and
 * whether the person leads the project. This prints all of them for one person
 * and one project, with the answer and the reason for every rule.
 *
 *     node scripts/timesheet-options-for.js <user> <project>
 *
 *     node scripts/timesheet-options-for.js lee@studio.test "Quantum Fortune"
 *     node scripts/timesheet-options-for.js "Lee Lead" 7d94…c55c5
 *
 * <user> is an email, a name or an id; <project> is a name or an id —
 * whichever the person asking has to hand.
 *
 * ===========================================================================
 * READ ONLY, structurally: every statement is a SELECT and it calls only the
 * same functions the week endpoint calls. A test asserts that no writing
 * statement appears in the file.
 *
 * ===========================================================================
 * IT ASKS THE APPLICATION'S OWN DECISION. The verdict comes from
 * src/timesheet-meeting-controls.js — the one function the page draws from and
 * the server validates with — rather than from a second copy of the rule here.
 * A diagnostic with its own logic tells you what the diagnostic thinks.
 */
const db = require('../src/db');
const permissions = require('../src/permissions');
const rolePermissions = require('../src/role-permissions');
const meetingControls = require('../src/timesheet-meeting-controls');
const timesheetSettings = require('../src/timesheet-settings');

const [who, which] = process.argv.slice(2);

async function main() {
  if (!who || !which) {
    console.error('usage: node scripts/timesheet-options-for.js <user> <project>');
    process.exit(2);
  }

  const { rows: people } = await db.query(
    'SELECT id, `name`, email, role FROM users WHERE id = $1 OR email = $2 OR `name` = $3 LIMIT 2',
    [who, who, who]
  );
  if (!people.length) { console.error(`No user matches "${who}".`); process.exit(1); }
  if (people.length > 1) { console.error(`"${who}" matches more than one person. Use the id.`); process.exit(1); }
  const user = people[0];

  const { rows: projects } = await db.query(
    'SELECT id, `name` FROM projects WHERE id = $1 OR `name` = $2 LIMIT 2', [which, which]
  );
  if (!projects.length) { console.error(`No project matches "${which}".`); process.exit(1); }
  if (projects.length > 1) { console.error(`"${which}" matches more than one project. Use the id.`); process.exit(1); }
  const project = projects[0];

  const held = await rolePermissions.effectiveFor(db, user.role, user.id).catch(() => new Set());
  user.permissions = [...held];
  await timesheetSettings.load(db).catch(() => {});
  const policy = timesheetSettings.current();

  const reach = await permissions.visibleProjects(user).catch(() => []);
  const canSee = reach.some((p) => p.id === project.id);
  const led = canSee
    ? await permissions.reviewTeamProjects(user.id, [project.id]).catch(() => new Set())
    : new Set();

  const facts = {
    leadsProject: led.has(project.id),
    hasTlAction: held.has('timesheet.tl_action'),
    tlActionEnabled: Boolean(policy.tlAction),
    hasProjectMeeting: held.has('timesheet.project_meeting'),
    projectMeetingEnabled: Boolean(policy.projectMeeting),
  };
  const verdict = meetingControls.meetingControlFor(facts);

  const yn = (b) => (b ? 'yes' : 'NO ');
  console.log(`\n${user.name} <${user.email}>  (${user.role})`);
  console.log(`on project: ${project.name}`);
  console.log('='.repeat(68));
  console.log(`  can see this project at all      ${yn(canSee)}`);
  console.log(`  leads this project               ${yn(facts.leadsProject)}`
    + '   (shared lead rule, Acting Team Leads included)');
  console.log(`  holds timesheet.tl_action        ${yn(facts.hasTlAction)}`);
  console.log(`  TL Action switch is on           ${yn(facts.tlActionEnabled)}`);
  console.log(`  holds timesheet.project_meeting  ${yn(facts.hasProjectMeeting)}`);
  console.log(`  Project Meeting switch is on     ${yn(facts.projectMeetingEnabled)}`);
  console.log('-'.repeat(68));

  if (verdict === meetingControls.MEETING_CONTROL.tlAction) {
    console.log('  THEY GET: TL Action  (lead, with the key, with the switch on)');
  } else if (verdict === meetingControls.MEETING_CONTROL.projectMeeting) {
    console.log('  THEY GET: the plain Project Meeting tick box');
    if (facts.leadsProject) {
      console.log('    and they lead this project — before Prompt 91 that combination');
      console.log('    showed NOTHING, because leading it withdrew the plain box while');
      console.log('    the richer one was never offered without timesheet.tl_action.');
    }
  } else {
    console.log('  THEY GET: nothing, and here is the only way that happens —');
    if (!facts.hasProjectMeeting) {
      console.log('    they do not hold timesheet.project_meeting. It is granted to every');
      console.log('    role by default, so somebody has removed it for this one in Settings.');
    }
    if (!facts.projectMeetingEnabled) {
      console.log('    the Project Meeting switch is off for the whole studio.');
    }
    if (!canSee) {
      console.log('    they cannot see this project, so no control applies to it.');
    }
  }
  console.log('');
}

main()
  .then(() => process.exit(0))
  .catch((err) => { console.error(err.message || err); process.exit(1); });
