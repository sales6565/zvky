#!/usr/bin/env node
/* MAY THIS PERSON ARRANGE THAT PERSON'S ON SITE? — the diagnostic (Prompt 96).
 *
 * ===========================================================================
 * WHAT IT IS FOR. The reported bug was the form offering somebody the server
 * then refused, and the only honest way to answer "why was Tamoghna refused" is
 * to print each rule's own verdict rather than the combined one. So this prints
 * the dropdown's answer, the server's answer, and the reason of every rule that
 * went into them — the key, the scope, the reporting line, the project reach
 * and the active flag.
 *
 *     node scripts/onsite-can-add.js <actor> <employee>
 *
 *     node scripts/onsite-can-add.js lead@studio.test "Tamoghna Das"
 *
 * Either argument is an email, a name, or an id — whichever the person asking
 * has to hand.
 *
 * ===========================================================================
 * READ ONLY, structurally: every statement is a SELECT and it calls only the
 * decision functions the routes call. A test asserts no writing statement
 * appears in the file.
 *
 * IT ASKS THE APPLICATION'S OWN FUNCTION. src/onsite-subjects.js is what both
 * the dropdown and the routes use; a diagnostic with its own copy of the rule
 * would tell you what the diagnostic thinks, which is the opposite of useful.
 */
const db = require('../src/db');
const subjects = require('../src/onsite-subjects');
const permissions = require('../src/permissions');
const { roleDef } = require('../src/roles');

const [who, whom] = process.argv.slice(2);

async function find(term, label) {
  if (!term) {
    console.error(`Which ${label}? Give an email, a name or an id.`);
    process.exit(1);
  }
  const { rows } = await db.query(
    `SELECT id, \`name\`, email, \`role\`, is_active, reports_to_id, team_lead_id, reports_to_l2_id
       FROM users WHERE id = $1 OR email = $1 OR \`name\` = $1 LIMIT 2`, [term]
  );
  if (!rows.length) { console.error(`No ${label} matches "${term}".`); process.exit(1); }
  if (rows.length > 1) { console.error(`"${term}" matches more than one ${label}.`); process.exit(1); }
  return rows[0];
}

async function main() {
  const actor = await find(who, 'actor');
  const subject = await find(whom, 'employee');
  const def = roleDef(actor.role) || {};

  console.log(`ACTOR     ${actor.name} <${actor.email}>`);
  console.log(`          designation ${actor.role}   project scope ${def.projectScope || '?'}`);
  console.log(`EMPLOYEE  ${subject.name} <${subject.email}>`);
  console.log('');

  /* ---- each rule on its own, which is the point of this script ---------- */
  const keys = await require('../src/role-permissions')
    .effectiveFor(db, actor.role, actor.id).catch(() => new Set());
  const manage = keys.has('followup.mark_onsight');
  const view = keys.has('onsite.view');
  console.log('RULE BY RULE');
  console.log(`  onsite.view              ${view ? 'yes' : 'NO  — the tab is hidden'}`);
  console.log(`  followup.mark_onsight    ${manage ? 'yes' : 'NO  — Add, Edit and Delete are refused'}`);
  console.log(`  studio-wide project scope ${subjects.studioWide(actor) ? 'yes — everybody is in reach' : 'no'}`);
  console.log(`  timesheet.all            ${subjects.studioWideKey(actor) ? 'yes — everybody is in reach' : 'no'}`);
  console.log(`  the employee is active   ${Number(subject.is_active) ? 'yes' : 'NO  — no trip to arrange'}`);
  console.log(`  reports to the actor     ${
    [subject.reports_to_id, subject.team_lead_id, subject.reports_to_l2_id].includes(actor.id)
      ? 'yes — through a reporting column' : 'no'}`);
  console.log(`  is the actor themselves  ${actor.id === subject.id ? 'yes — always in reach' : 'no'}`);

  const projects = await permissions.visibleProjects(actor).catch(() => []);
  console.log(`  projects the actor sees  ${projects.length}`
    + (projects.length ? ` (${projects.slice(0, 4).map((p) => p.name).join(', ')}${
      projects.length > 4 ? ', …' : ''})` : ''));
  const onProjects = [];
  for (const p of projects) {
    const leads = await permissions.projectLeadIds(p.id).catch(() => []);
    if (leads.includes(subject.id)) onProjects.push(`${p.name} (a lead there)`);
  }
  const reachSet = projects.length
    ? await require('../src/follow-up').inScope(db,
      { projectIds: projects.map((p) => p.id), studioWide: false }).catch(() => new Set())
    : new Set();
  if (reachSet && reachSet.has(subject.id)) onProjects.push('holds work on one of them');
  console.log(`  in the actor's projects  ${onProjects.length ? onProjects.join('; ') : 'no'}`);
  console.log('');

  /* ---- and the two verdicts, which must agree ---------------------------- */
  const reach = await subjects.onsiteSubjectsFor(actor);
  const inDropdown = reach.ids.includes(subject.id);
  const verdict = await subjects.mayArrangeFor(actor, subject.id);

  console.log('VERDICTS');
  console.log(`  the dropdown offers them  ${inDropdown ? 'YES' : 'no'}`);
  console.log(`  the server accepts them   ${verdict.ok ? 'YES' : 'no'}   [${verdict.why}]`);
  if (!verdict.ok) console.log(`  what the person is told   "${verdict.message}"`);
  console.log(`  people in reach           ${reach.ids.length} (scope: ${reach.scope})`);
  console.log('');
  if (inDropdown !== verdict.ok) {
    console.log('  *** THESE DISAGREE. That is the bug Prompt 96 fixed — if this');
    console.log('      prints, something has stopped using onsiteSubjectsFor. ***');
    process.exitCode = 1;
  } else {
    console.log('  The form and the server agree, which is what they are built to do.');
  }
  if (!manage && inDropdown) {
    console.log('  Note: they are in reach but hold no manage key, so Add is still refused.');
  }
}

main()
  .then(() => process.exit(process.exitCode || 0))
  .catch((err) => { console.error(err.message || err); process.exit(1); });
