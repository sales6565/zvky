#!/usr/bin/env node
/* WHAT THE TIMESHEET SHOWS versus WHAT THE REPORT WOULD PRODUCE (Prompt 91).
 *
 *   node scripts/timesheet-export-audit.js <user|all> <from> <to>
 *
 * For each person-day in the period it puts the two side by side and names
 * every line that is missing, extra or disagrees, with the reason. It is the
 * answer to "the download is missing somebody's leave" in one command, instead
 * of a reading of two queries.
 *
 * READ ONLY. It opens the database, runs SELECTs and prints. It never inserts,
 * never updates and never removes anything — a scan test asserts that, so this
 * file must not grow a write even for a tempting one-off repair.
 *
 * It deliberately asks the SAME functions the two surfaces ask:
 *   - the report's rows through src/timesheet-export.js's own builder, so a
 *     change there shows up here rather than being mirrored;
 *   - the day's marks through src/day-status.js;
 *   - and the classification of every line through src/timesheet-lines.js,
 *     which is the one place that decides what kind of line something is.
 * A diagnostic that re-implements the thing it is auditing can only ever agree
 * with itself.
 */
/* Required by relative path, as scripts/time-audit.js beside it does: src/db
   reads the application's own environment when it loads. */
const db = require('../src/db');
const exporter = require('../src/timesheet-export');
const dayStatus = require('../src/day-status');
const lineKinds = require('../src/timesheet-lines');
const timesheetSettings = require('../src/timesheet-settings');

const ISO = /^\d{4}-\d{2}-\d{2}$/;

function usage(message) {
  if (message) process.stderr.write(`${message}\n\n`);
  process.stderr.write(
    'Usage: node scripts/timesheet-export-audit.js <user|all> <from> <to>\n'
    + '\n'
    + '  user   a username, an email address or a user id; "all" for everybody\n'
    + '  from   the first date, YYYY-MM-DD\n'
    + '  to     the last date, inclusive\n'
    + '\n'
    + 'Prints, per person-day, the lines the Timesheet holds and the rows the\n'
    + 'report would produce, and names every difference. Writes nothing.\n');
  process.exit(message ? 2 : 0);
}

/* The people to audit. A name or an email is matched case-insensitively,
   because that is how somebody will type it off a screen. */
async function resolvePeople(who) {
  if (who === 'all') {
    const { rows } = await db.query(
      'SELECT id, `name`, email FROM users WHERE is_active = 1 ORDER BY `name`');
    return rows;
  }
  const { rows } = await db.query(
    'SELECT id, `name`, email FROM users WHERE id = $1 OR lower(email) = $2 OR lower(`name`) = $3',
    [who, String(who).toLowerCase(), String(who).toLowerCase()]);
  return rows;
}

/* THE LINES THE TIMESHEET SCREEN HOLDS for a person-day: the stored entries,
   plus the day's mark, which the screen draws beside the day. */
async function screenLines(userId, from, to) {
  const { rows } = await db.query(
    `SELECT e.id, DATE_FORMAT(e.entry_date, '%Y-%m-%d') AS \`date\`, e.hours,
            e.non_project AS nonProject, e.non_project_sub AS nonProjectSub,
            e.tl_action AS tlAction, e.project_meeting AS projectMeeting,
            e.system_source AS systemSource, e.leave_request_id AS leaveRequestId,
            p.\`name\` AS projectName, a.\`name\` AS assetName
       FROM timesheet_entries e
       LEFT JOIN projects p ON p.id = e.project_id
       LEFT JOIN assets a ON a.id = e.asset_id
      WHERE e.user_id = $1 AND e.entry_date BETWEEN $2 AND $3
      ORDER BY e.entry_date, e.created_at`,
    [userId, from, to]);
  return rows;
}

/* The submission state of each day, which decides whether the report may hold
   it at all. */
async function dayStates(userId, from, to) {
  const { rows } = await db.query(
    `SELECT DATE_FORMAT(work_date, '%Y-%m-%d') AS \`date\`, status
       FROM timesheet_days WHERE user_id = $1 AND work_date BETWEEN $2 AND $3`,
    [userId, from, to]);
  return new Map(rows.map((r) => [r.date, r.status]));
}

const hours = (n) => (n === null || n === undefined ? '—' : Number(n).toFixed(2));

/* A line in one short phrase, by the kind src/timesheet-lines.js calls it. */
function describe(line) {
  const kind = lineKinds.typeOf(line);
  const system = lineKinds.isSystem(line) ? ' [system]' : '';
  if (kind === lineKinds.LINE_TYPES.leave) return `leave${system}`;
  if (kind === lineKinds.LINE_TYPES.nonProject) {
    return `non-project/${line.nonProject || line.category}${system}`;
  }
  if (kind === lineKinds.LINE_TYPES.meeting) return `meeting${system}`;
  return `project/${line.assetName || line.projectName || '?'}${system}`;
}

async function main() {
  const [who, from, to] = process.argv.slice(2);
  if (!who || !from || !to) usage('Three arguments are needed.');
  if (!ISO.test(from) || !ISO.test(to)) usage('Dates are YYYY-MM-DD.');
  if (from > to) usage('The first date is after the last one.');

  await timesheetSettings.load(db).catch(() => {});
  const fullDayHours = Number((timesheetSettings.current() || {}).maxDayHours) || 8;

  const people = await resolvePeople(who);
  if (!people.length) {
    process.stderr.write(`No such person: ${who}\n`);
    process.exit(1);
  }

  process.stdout.write(`TIMESHEET versus THE DOWNLOADED REPORT\n`);
  process.stdout.write(`  period        ${from} to ${to}\n`);
  process.stdout.write(`  people        ${people.length}\n`);
  process.stdout.write(`  full day      ${hours(fullDayHours)} h\n\n`);

  let mismatches = 0;
  /* THE FOUR TOTALS COME FROM THE REPORT'S OWN SUBMISSIONS DATA, which is the
     shared classification already applied — not from a second reading of the
     rows here. A diagnostic that re-derives the thing it audits can only agree
     with itself, which is the mistake the first draft of this made. */
  const totals = { project: 0, meeting: 0, nonProject: 0, leave: 0 };

  for (const person of people) {
    const stored = await screenLines(person.id, from, to);
    const states = await dayStates(person.id, from, to);
    const marks = await dayStatus.statusesFor(db, [person.id], from, to).catch(() => new Map());

    /* THE REPORT'S OWN ROWS, through its own builder — not a copy of its query.
       Asked as the person themselves, so visibility cannot silently narrow the
       comparison; this is an operator's diagnostic run on the server. */
    const report = await exporter.rowsFor(
      { id: person.id, role: person.role }, { from, to, users: [person.id] })
      .catch((err) => ({ rows: [], error: err.message }));

    for (const day of report.submissions || []) {
      totals.project += Number(day.projectHours || 0);
      totals.meeting += Number(day.meetingHours || 0);
      totals.nonProject += Number(day.nonProjectHours || 0);
      totals.leave += Number(day.leaveHours || 0);
    }

    const dates = [...new Set([
      ...stored.map((r) => r.date),
      ...report.rows.map((r) => r.date),
      ...[...marks.values()].map((m) => m.date),
    ])].sort();
    if (!dates.length) continue;

    process.stdout.write(`${person.name} <${person.email}>\n`);
    if (report.error) process.stdout.write(`  !! the report builder failed: ${report.error}\n`);

    for (const date of dates) {
      const mine = stored.filter((r) => r.date === date);
      const theirs = report.rows.filter((r) => r.date === date);
      const mark = [...marks.values()].find((m) => m.date === date) || null;
      const state = states.get(date) || 'no day row';

      const head = `  ${date}  ${String(state).padEnd(10)}`;
      const markText = mark ? `${mark.kind}${mark.portion ? `/${mark.portion}` : ''}` : '—';
      process.stdout.write(`${head} mark ${markText.padEnd(18)}`
        + ` screen ${String(mine.length).padStart(2)} line(s)`
        + `   report ${String(theirs.length).padStart(2)} row(s)\n`);

      for (const line of mine) {
        process.stdout.write(`      screen: ${describe(line).padEnd(34)} ${hours(line.hours)} h\n`);
      }
      for (const row of theirs) {
        const label = [row.projectName, row.assetName].filter(Boolean).join(' / ') || '(blank)';
        process.stdout.write(`      report: ${label.padEnd(34)}`
          + ` task ${hours(row.taskHours)}  idle ${hours(row.idleHours)}\n`);
      }

      /* THE DIFFERENCES, each with the reason a reader needs. */
      const submitted = ['submitted', 'approved'].includes(String(state));
      if (!submitted && theirs.length) {
        mismatches += 1;
        process.stdout.write('      !! in the report although the day is not submitted\n');
      }
      if (submitted && mine.length && !theirs.length) {
        mismatches += 1;
        process.stdout.write('      !! the screen has lines the report does not\n');
      }
      if (submitted && !mine.length && theirs.length) {
        /* ASKED OF THE REPORT, not inferred from a label. The first draft
           string-matched "Leave" in the Asset Name, which is the category's
           display label — and in a script process that mirror is not loaded, so
           it read the raw key and reported an intended reconstruction as a
           fault. The list comes back beside the rows rather than on them,
           because a row's keys are the spreadsheet's columns. */
        const synthesised = (report.synthesisedDays || [])
          .includes(`${date}\u0000${person.name || ''}`);
        if (synthesised) {
          process.stdout.write('      -- reconstructed from the day-status mark, which is intended\n');
        } else {
          mismatches += 1;
          process.stdout.write('      !! the report has rows the screen does not\n');
        }
      }
      if (submitted && mark && mark.kind === 'leave' && !mine.length && !theirs.length) {
        mismatches += 1;
        process.stdout.write('      !! a leave mark that reaches neither surface\n');
      }
      const screenHours = mine.reduce((n, r) => n + Number(r.hours || 0), 0);
      const reportHours = theirs.reduce(
        (n, r) => n + Number(r.taskHours || 0) + Number(r.idleHours || 0), 0);
      if (mine.length && theirs.length
          && Math.abs(screenHours - reportHours) > 0.001) {
        mismatches += 1;
        process.stdout.write(`      !! hours disagree: screen ${hours(screenHours)}`
          + `, report ${hours(reportHours)}\n`);
      }
    }
    process.stdout.write('\n');
  }

  process.stdout.write('HOURS IN THE REPORT, BY TYPE\n');
  for (const [name, total] of Object.entries(totals)) {
    process.stdout.write(`  ${name.padEnd(12)} ${hours(total)} h\n`);
  }
  process.stdout.write(`\n${mismatches === 0
    ? 'No differences the report cannot explain.'
    : `${mismatches} difference(s) above need a look.`}\n`);

  await db.end?.().catch?.(() => {});
  process.exit(mismatches === 0 ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
