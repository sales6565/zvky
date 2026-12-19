// EVERYBODY'S TIMESHEET LINES, FOR A PERIOD, AS ROWS FOR THE SPREADSHEET.
//
// ===========================================================================
// WHAT THIS DECIDES AND WHAT IT DOES NOT. This module chooses the rows: which
// lines, in which order, mapped into the ten columns the template has. It does
// not decide what the file looks like (src/timesheet-export-xlsx.js) and it
// does not decide who may ask (the route, with timesheet.export and the
// studio's switch) — except for the one part of authorisation that belongs with
// the data: the set of people whose lines may appear, which comes from
// src/timesheet-visibility.js, the same function the Timesheet tab uses.
//
// "SUBMITTED" MEANS timesheet_days.status IN ('submitted','approved').
//
// One row per person per day in timesheet_days, created on demand: a day
// nobody has touched has no row at all, which is why this is an INNER JOIN
// rather than a filter on a column. Reopening a day sets its status back to
// 'draft' AND clears submitted_at, so a reopened day drops out of the report
// until it is filed again — which is correct: it is a draft, and its lines are
// being changed. 'approved' is in the list because the status column has always
// allowed it; nothing in the daily flow sets it today.
//
// THE KINDS OF TIME, AND WHERE EACH LANDS. A line's kind is decided by
// timesheet_entries.non_project, exactly as src/timesheets.js decides it:
//
//   null          project work. Task Hours. This also covers a lead's TL
//                 Action line, which carries a project and a tl_action and no
//                 asset.
//   'idle'        Idle Hours, with its sub-option and note in the remarks
//                 column. The one category src/timesheets.js treats specially,
//                 and the one this report does too.
//   'leave'       A ROW WITH NO HOURS IN IT. Both hour cells stay empty — the
//                 template has no leave column and a leave line written into
//                 Task Hours would inflate everybody's worked hours — but the
//                 LINE is in the file, named, against the person who filed it.
//                 Prompt 62 produced no row at all; see HOURS_BLANK.
//   anything else Task Hours. Training, On Site, Internal Meeting, Admin and
//                 Holiday are ordinary categories in this application — see
//                 the note on IDLE_LIKE below, which is where that decision
//                 lives if the studio wants it changed.
//
// ===========================================================================
// HOW A NON-PROJECT LINE IS NAMED, and why Prompt 77 exists.
//
// Prompt 62 put non-project lines in the file and gave them nothing to be
// recognised by: no project, no client and no asset, so every one of them came
// out as a date, a name and a number of hours. Six lines of six different
// categories were six identical rows. A studio reading that file could not see
// its non-project time at all, which is why the owner reported the lines as
// missing — they were there and they were blank.
//
// So a non-project line now carries its own identity, in the columns the
// template already has (no column is added, no sheet, no totals row):
//
//   Project Name  the constant NON_PROJECT_LABEL. A fixed word rather than the
//                 category, because the Project Name column is what somebody
//                 filters on to separate project work from everything else,
//                 and a column holding seven different words does not do that.
//   Client Name   empty. There is no client; a studio's own name in there
//                 would read as billable work for that client.
//   Asset Name    the CATEGORY's label, and its sub-option's label after an em
//                 dash when the line carries one — "Idle — Left Early",
//                 "Training — Training 2D Art". Both labels come from the
//                 reference tables, so a category or an option renamed in
//                 Settings re-labels every line ever filed against it, and a
//                 RETIRED one still has a label.
//   Department    empty, and Bid Hours with it: both describe an asset.
//
// The sub-option is repeated in the remarks column on an idle line. That is
// deliberate: the remarks column is what the template asks for a reason in, and
// Prompt 62's rule for it is unchanged.
const db = require('./db');
const { readableUserIds } = require('./timesheet-visibility');
const { assetDiscipline, disciplineLabel } = require('./asset-discipline');
/* The category -> discipline mapping the Art / Animation rule reads beside the
   type. Read once per export and passed into mapRow(), which stays pure — see
   the note there, and src/asset-discipline.js for the rule. */
const referenceData = require('./reference-data');
const tlReview = require('./tl-review');
const writer = require('./timesheet-export-xlsx');
const lines = require('./timesheet-lines');

const MAX_SPAN_DAYS = 366;
/* THE ROW CAP, and what it means in practice. A hundred thousand lines is
   about four months for a studio of two hundred people filing ten lines a day,
   so a year-wide download for a studio that size is refused and has to be
   asked for in halves. That is the brief's number and it is the right
   direction to be wrong in: the alternative to refusing is a request that
   builds a sixty-megabyte file and times out, which looks like a broken
   feature rather than a limit. */
const MAX_ROWS = 100000;

const SUBMITTED_STATUSES = ['submitted', 'approved'];

/* THE CATEGORIES THAT COUNT AS IDLE, in one place.
 *
 * ONLY 'idle', and this is a decision the brief and the data disagreed about.
 * Prompt 62 describes "Idle Hours … including its Training / On Site
 * sub-categories" — but in this application Training and On Site are not
 * sub-categories of Idle: they are sibling categories in timesheet_categories,
 * each with sub-options of their own (see src/reference-defaults.js). Only
 * 'idle' is is_system, and only 'idle' is what src/timesheets.js splits out of
 * a week's totals.
 *
 * So Training and On Site hours go to Task Hours, with the brief's other
 * sentence — "any other non-idle kind you find in Step 0" — and this set is
 * where a studio that wants them counted as idle changes its mind: add the key
 * here and both the column and the remarks follow. */
const IDLE_LIKE = new Set(['idle']);

/* THE CATEGORIES WHOSE HOURS GO IN NEITHER HOUR COLUMN.
 *
 * Only 'leave', and it is the same judgement Prompt 62 made about leave for a
 * different consequence. Leave is not worked time: putting its hours in Task
 * Hours would add somebody's fortnight off to the studio's worked total, and
 * the template has no third column to put them in. Prompt 62 concluded from
 * that that a leave line should not be in the file; the owner's answer to
 * Prompt 77 is that it should — a day of leave is part of the timesheet and
 * belongs in the report of it — so the row is written and the two hour cells
 * are left empty.
 *
 * NOTHING SUMS A COLUMN IN THIS FILE, so an empty cell costs nothing: there is
 * no totals row (the writer has none, and Prompt 77 does not add one), and a
 * reader adding up Task Hours by hand gets worked hours, exactly as before. */
/* EMPTY NOW, AND THE REVERSAL IS DELIBERATE (Prompt 91).
 *
 * Prompt 77 put 'leave' in here so that a reader totalling the Task Hours
 * column by hand got WORKED hours: the leave line was in the file, named,
 * against the person who filed it, and carried no number. The owner reports
 * the opposite requirement — "Leave hours do not appear in the downloaded
 * sheet" — and Prompt 91 asks for the leave hours in Task Hours.
 *
 * SO THE COST IS REAL AND IS PAID SOMEWHERE ELSE. Totalling Task Hours by hand
 * now includes leave, which is what the earlier decision existed to prevent.
 * The Submissions sheet is the better answer to that need: it carries Project,
 * Non-Project, Meeting and Leave hours as separate columns, so the split is
 * available without making one column mean two things.
 *
 * Kept as a set rather than deleted, because it is the one place this decision
 * lives and a studio that wants the old behaviour back changes one line. */
const HOURS_BLANK = new Set([]);

/* The Project Name a non-project line carries. One word, in one place, so the
   column can be filtered on — see the header. */
const NON_PROJECT_LABEL = 'Non-Project';

/* THE ON SITE CATEGORY'S KEY, from the one place that holds the mapping from a
   day-status mark to a timesheet category — so the admin form that validates
   the On Site Client, the materialiser that files the line and this column
   cannot come to disagree about the word. */
const ONSITE_CATEGORY = require('./day-status').TIMESHEET_CATEGORY.onsight;
/* Beside it, and from the same place for the same reason: the Submissions
   sheet has to know which category is leave to put its hours in the right
   column, and a second copy of the word here could drift from the admin
   form that writes it. */
const LEAVE_CATEGORY = require('./day-status').TIMESHEET_CATEGORY.leave;

/* ---- validation --------------------------------------------------------- */

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/* A real calendar date, and the same date back. `new Date('2026-02-31')` is
   2026-03-03, which would silently widen a February range by three days, so the
   parse is checked by re-rendering it. */
function validDate(text) {
  const m = DATE.exec(String(text || ''));
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = new Date(Date.UTC(y, mo - 1, d));
  if (at.getUTCFullYear() !== y || at.getUTCMonth() !== mo - 1 || at.getUTCDate() !== d) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

const daysBetween = (from, to) => Math.round(
  (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000
) + 1;

/* ---- which kinds of time ------------------------------------------------- */

/* THE INCLUDE CHOICE, as the query string spells it: include=projects,nonprojects.
 *
 * TWO VALUES AND BOTH ARE THE DEFAULT. A download with neither is a download of
 * nothing, so it is refused with a sentence rather than producing an empty file
 * somebody has to work out the reason for.
 *
 * ABSENT IS NOT EMPTY. `include` missing from the query string means both — so
 * a bookmarked Prompt 62 URL, and anything else that never heard of this
 * choice, downloads everything exactly as it did before. `include=` present and
 * empty is a page that sent nothing ticked, and that is the refusal. */
const INCLUDE_PROJECTS = 'projects';
const INCLUDE_NON_PROJECTS = 'nonprojects';
const INCLUDE_ALL = [INCLUDE_PROJECTS, INCLUDE_NON_PROJECTS];

function parseInclude(raw) {
  if (raw === undefined || raw === null) return { ok: true, include: [...INCLUDE_ALL] };
  const asked = String(raw).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const unknown = asked.filter((k) => !INCLUDE_ALL.includes(k));
  if (unknown.length) {
    return { ok: false, status: 400, field: 'include',
      error: `"${unknown[0]}" is not a kind of time. Ask for ${INCLUDE_ALL.join(', ')}, or both.` };
  }
  /* ORDERED BY INCLUDE_ALL, NOT BY WHAT WAS TYPED, so include=nonprojects,projects
     and include=projects,nonprojects are the same request — which matters because
     this array is what the SQL and the audit record are built from. */
  const include = INCLUDE_ALL.filter((k) => asked.includes(k));
  if (!include.length) {
    return { ok: false, status: 400, field: 'include',
      error: 'Choose at least one kind of time to include — project work, Non-Projects, or both.' };
  }
  return { ok: true, include };
}

/* What the route may ask for. Returns { ok: false, status, error, field } in the
   shape every other route in this application refuses with. */
function validate({ from, to, users, include }) {
  const start = validDate(from);
  const end = validDate(to);
  if (!start) {
    return { ok: false, status: 400, field: 'from',
      error: 'Give a start date as YYYY-MM-DD.' };
  }
  if (!end) {
    return { ok: false, status: 400, field: 'to',
      error: 'Give an end date as YYYY-MM-DD.' };
  }
  if (start > end) {
    return { ok: false, status: 400, field: 'to',
      error: 'The start date must be on or before the end date.' };
  }
  const span = daysBetween(start, end);
  if (span > MAX_SPAN_DAYS) {
    return { ok: false, status: 400, field: 'to',
      error: `That period is ${span} days. A download covers at most ${MAX_SPAN_DAYS} days — `
        + 'ask for a year or less at a time.' };
  }
  const kinds = parseInclude(include);
  if (!kinds.ok) return kinds;
  const wanted = String(users || '').split(',').map((s) => s.trim()).filter(Boolean);
  return { ok: true, from: start, to: end, users: [...new Set(wanted)], span,
    include: kinds.include };
}

/* ---- the rows ----------------------------------------------------------- */

/* THE ONE QUERY BUILDER, and it is one because the count and the download must
 * agree. Prompt 62 had two statements that shared a comment saying they had the
 * same filters; Prompt 77 asks for them to share the code instead, so that
 * "412 lines from 9 people" and a file with 412 rows cannot come apart.
 *
 * NO JOIN AND NO CONDITION REQUIRES A PROJECT, A CLIENT OR AN ASSET. The three
 * joins are LEFT, the include clause reads e.non_project and nothing else, and
 * there is no condition on p.id, c.id or a.id anywhere. A non-project line has
 * none of the three and must still be in the file.
 *
 * The inner joins are the two that are not optional: timesheet_days, so an
 * unsubmitted day cannot appear (one row per person per day, created on demand,
 * which is why this is a join rather than a filter on a column), and users, so
 * every row can name who filed it. Both queries carry both, so the count counts
 * what the file will hold.
 *
 * "SUBMITTED" MEANS timesheet_days.status IN ('submitted','approved'), per DAY
 * and never per line — so a non-project line is submitted on exactly the same
 * evidence as the project line beside it. Reopening a day sets its status back
 * to 'draft' AND clears submitted_at, so a reopened day drops out of the report
 * until it is filed again, which is correct: it is a draft, and its lines are
 * being changed. 'approved' is in the list because the status column has always
 * allowed it; nothing in the daily flow sets it today.
 */
const FROM_SQL = `
    FROM timesheet_entries e
    JOIN timesheet_days d ON d.user_id = e.user_id AND d.work_date = e.entry_date
    JOIN users u ON u.id = e.user_id
    LEFT JOIN projects p ON p.id = e.project_id
    LEFT JOIN clients  c ON c.id = COALESCE(e.client_id, p.client_id)
    LEFT JOIN assets   a ON a.id = e.asset_id
    /* LEFT, like the three above it and for the same reason: somebody with no
       department must still have every one of their lines in the file. */
    LEFT JOIN departments ud ON ud.id = u.department_id`;

/* The WHERE, with the include choice in it. $1..$4 appear once each and in
   order, which is what src/db.js's placeholder translation needs: it pushes
   params by the order it meets them, so a repeated or out-of-order $n would
   bind the wrong value.
   
   BOTH KINDS ADD NO CLAUSE AT ALL, rather than
   `(non_project IS NULL OR non_project IS NOT NULL)` — which is the same rows
   and one more thing for the optimiser to read. */
function whereSql(include) {
  const parts = [
    'e.entry_date BETWEEN $1 AND $2',
    'e.user_id IN ($3)',
    'd.status IN ($4)',
  ];
  if (include.length === 1) {
    parts.push(include[0] === INCLUDE_PROJECTS
      ? 'e.non_project IS NULL'
      : 'e.non_project IS NOT NULL');
  }
  return parts.join('\n     AND ');
}

const queryParams = (from, to, ids) => [from, to, ids, SUBMITTED_STATUSES];

/* The rows, in the order the brief asks for and the order somebody reads a
 * printed sheet in: date, then the artist's name, then client, project and
 * asset. Collated by the column's own collation, so "ana" and "Ana" sort
 * together as they do everywhere else in this schema. A non-project line sorts
 * where its empty client and project put it — first within the person's day,
 * because NULL sorts before any name in MariaDB's ascending order.
 */
function rowSql(include) {
  return `
  SELECT DATE_FORMAT(e.entry_date, '%Y-%m-%d') AS day,
         u.\`name\`            AS artist,
         c.\`name\`            AS clientName,
         p.\`name\`            AS projectName,
         a.\`name\`            AS assetName,
         a.type               AS assetType,
         /* Beside the type because the Department column is the Art /
            Animation rule, and that rule reads both fields. */
         a.category           AS assetCategory,
         a.man_hours          AS bidHours,
         e.hours              AS hours,
         e.non_project        AS category,
         e.non_project_sub    AS subKey,
         e.tl_action          AS tlAction,
         /* Beside tl_action because they are the two halves of one question —
            was this line somebody's time in a meeting rather than work on an
            asset — and the label function reads both. */
         e.project_meeting    AS projectMeeting,
         e.notes              AS notes,
         ud.\`name\`           AS userDepartment,
         /* FOR THE SUBMISSIONS SHEET ONLY. The first sheet has never
            shown it and still does not: adding a column to this SELECT
            changes no row the mapper produces, because the mapper reads
            fields by name and ignores the rest. */
         d.submitted_at       AS submittedAt${FROM_SQL}
   WHERE ${whereSql(include)}
   ORDER BY e.entry_date ASC, u.\`name\` ASC, c.\`name\` ASC, p.\`name\` ASC, a.\`name\` ASC, e.id ASC`;
}

/* The count, off the same FROM and the same WHERE.
   
   `lines` IS A RESERVED WORD IN MARIADB (it is the LINES clause of LOAD DATA /
   SELECT INTO), so the alias has to be quoted or the whole statement is a parse
   error — which is what this endpoint did until it was first pressed: a 500
   with ER_PARSE_ERROR on every count. Quoted rather than renamed, because the
   field name is part of the response the page reads. */
function countSql(include) {
  return `
  SELECT COUNT(*) AS \`lines\`, COUNT(DISTINCT e.user_id) AS people${FROM_SQL}
   WHERE ${whereSql(include)}`;
}

/* The sub-option labels, resolved in one query rather than one per line. A key
   with no row — an option a Super Admin retired — falls back to the key itself
   rather than to nothing: the hours were filed against something, and an empty
   remark would lose the only record of what. */
async function subLabels(keys) {
  const wanted = [...new Set(keys.filter(Boolean))];
  if (!wanted.length) return new Map();
  const { rows } = await db.query(
    'SELECT `key`, label FROM timesheet_sub_options WHERE `key` IN ($1)', [wanted]
  ).catch(() => ({ rows: [] }));
  return new Map(rows.map((r) => [r.key, r.label]));
}

/* The non-project CATEGORY labels, in one query rather than one per line, and
   from the reference tables rather than from a list in here — a studio that
   renamed "Idle" to "Bench time" gets the new word on every line ever filed
   against it. INCLUDING RETIRED CATEGORIES, for the same reason the sub-option
   lookup includes retired options: a report covers lines already filed, and a
   category taken out of the dropdown last month still has hours against it.
   A key with no row at all falls back to the key itself — the hours were filed
   against something, and an empty cell would lose the only record of what. */
function categoryLabels() {
  const held = referenceData.list('timesheet_categories', { includeInactive: true });
  return new Map(held.map((c) => [c.key, c.label]));
}

/* One database row as one spreadsheet row. Pure, so the mapping can be tested
   without a database — which is what tests/timesheet-non-projects.test.js does
   for every kind of line.
   
   THE TWO LOOKUPS ARE PASSED IN RATHER THAN LOOKED UP, and that is what keeps
   this function pure now that it reads two reference lists: the Art / Animation
   rule's category -> discipline mapping, and the non-project category labels.
   Asking src/reference-data.js for either in here would make every call read
   module state, and would rebuild a Map once per spreadsheet row. Both empty by
   default: no classified categories means the discipline rule reads the asset's
   type alone, exactly as it did before, and no category labels means a
   non-project line is named by its key. */
function mapRow(row, labels = new Map(), disciplines = new Map(), categories = new Map()) {
  const category = row.category || null;
  const hours = writer.round2(row.hours);
  /* A synthesised day carries its own description — see synthesiseLeaveDays.
     Everything else looks its sub-option up. */
  const subLabel = row.subLabelOverride
    || (row.subKey ? (labels.get(row.subKey) || row.subKey) : null);
  const note = row.notes === null || row.notes === undefined ? '' : String(row.notes).trim();

  if (category) return nonProjectRow(row, { category, hours, subLabel, note, categories });
  return projectRow(row, { hours, disciplines });
}

/* A LINE OF PROJECT WORK. Unchanged from Prompt 62, down to the empty remarks:
   idle is a non-project category, so an idle line cannot reach here and a
   project line has never had a remark. */
function projectRow(row, { hours, disciplines }) {
  /* THE TL ACTION'S LABEL, FROM THE MODULE THAT OWNS THE SPELLING.
     This file used to carry its own copy of the two strings, which
     tests/tl-review.test.js exists to prevent and duly caught — that scan
     reads comments too, so the words themselves are not repeated here either.
     It is not only tidiness: labelFor() also reads the retired review value as
     a review, so a row the migration could not reach gets a description here
     instead of an empty Asset Name cell. */
  const tl = tlReview.labelFor(row.tlAction, Boolean(Number(row.projectMeeting)));
  return {
    date: row.day,
    artist: row.artist || null,
    clientName: row.clientName || null,
    projectName: row.projectName || null,
    /* THE ASSET'S NAME, or the TL Action label in its place. A TL line has no
       asset by design (Prompt 57 cleared the field for both options), so the
       column would otherwise be empty on the one kind of line whose purpose is
       not obvious from the rest of the row. */
    assetName: tl || row.assetName || null,
    /* THE ASSET'S DISCIPLINE, through the same function the Artist Report uses,
       so the two reports cannot disagree about the same asset. A line with no
       asset has no department: users carry no discipline in this schema — only
       freelancers do, and a freelancer is not a user. */
    /* THE PERSON'S DEPARTMENT FIRST, THE ASSET'S DISCIPLINE AS THE FALLBACK
       (Prompt 91 Part C). Preferred rather than replacing, so that no row
       loses the value it had: a studio that never names a department reads
       exactly the file it read before, and one that does gets the column it
       actually asked for — including on the Non-Project, Meeting and Leave
       rows, which have no asset and so were always blank here. */
    department: row.userDepartment
      || (row.assetName ? disciplineLabel(assetDiscipline(
        { type: row.assetType, category: row.assetCategory }, disciplines)) : null),
    /* BID HOURS REPEAT ON EVERY ROW OF THE SAME ASSET, which is safe precisely
       because this file has no totals row: nothing adds the column up, so
       nothing double counts. */
    bidHours: row.assetName ? writer.round2(row.bidHours) : null,
    taskHours: hours,
    idleHours: null,
    remarks: null,
  };
}

/* A LINE FROM THE NON-PROJECTS HALF OF THE FORM — Prompt 77's row.
 *
 * NO PROJECT, NO CLIENT AND NO ASSET IS READ HERE, not even where the row
 * happens to carry one. The server refuses an asset on a non-project line and
 * has since the daily model landed; a row that has one anyway comes from a
 * database somebody edited, and naming the category is still the true
 * description of what the hours were filed against. Department and Bid Hours
 * describe an asset and stay empty with it.
 */
function nonProjectRow(row, { category, hours, subLabel, note, categories }) {
  const idle = IDLE_LIKE.has(category);
  const blank = HOURS_BLANK.has(category);
  const label = categories.get(category) || category;

  /* THE REMARKS COLUMN IS FOR IDLE AND NOTHING ELSE, which is what its header
     says: "If idle,Please mention the remarks." A note on any other line is the
     person's own working note and belongs in the Timesheet tab, not in a column
     a manager reads as a reason for slack. Prompt 62's rule, unchanged. */
  let remarks = null;
  if (idle) {
    if (subLabel && note) remarks = `${subLabel}: ${note}`;
    else if (subLabel) remarks = subLabel;
    else if (note) remarks = note;
  }

  return {
    date: row.day,
    artist: row.artist || null,
    /* THE ON SITE CLIENT GOES IN THE CLIENT NAME COLUMN, and only for On Site.
     *
     * PROMPT 78 ASKED FOR THIS and it is the one change to Prompt 77's mapping.
     * Every other non-project line leaves the column empty, because there is no
     * client and a studio's own name in there would read as billable work. An
     * On Site line DOES name a client — that is what its sub-option IS, the
     * Timesheet's "On Site Client" dropdown — so the column a reader looks in
     * for a client should hold it rather than leaving it to be read out of the
     * Asset Name cell.
     *
     * THE SUB-OPTION'S LABEL, not the category's: "CSR2 On Site" and not
     * "On Site". It is the same resolved label the Asset Name cell uses, from
     * the same map, so the two cells cannot name different clients. */
    clientName: category === ONSITE_CATEGORY ? (subLabel || null) : null,
    projectName: NON_PROJECT_LABEL,
    /* THE CATEGORY, AND ITS SUB-OPTION AFTER AN EM DASH. Joined here rather
       than in two columns because the template has ten columns and Prompt 77
       adds none: this is the one cell a reader looks at to see what the hours
       were. */
    assetName: subLabel ? `${label} — ${subLabel}` : label,
    /* The same rule as the project mapping above: a non-project line has no
       asset, so this column was always empty — the person's department is the
       first thing that has ever been able to fill it. */
    department: row.userDepartment || null,
    bidHours: null,
    /* LEAVE GOES IN NEITHER COLUMN — see HOURS_BLANK. Idle goes in Idle Hours.
       Everything else is Task Hours, which is the IDLE_LIKE decision and not a
       second one made here. */
    taskHours: idle || blank ? null : hours,
    idleHours: idle && !blank ? hours : null,
    remarks,
  };
}

/* Everything the route needs: the rows, and the people they came from. */
/* ---- LEAVE DAYS WITH NO LINE OF THEIR OWN (Prompt 91 Part A item 1) -------
 *
 * A leave or vacation day marked before Prompt 67C's materialiser existed has a
 * user_day_status row and no timesheet line at all, so this report has always
 * shown it blank — which reads as "filed nothing" rather than "was on leave".
 * The screen has never been wrong about such a day, because it draws the MARK
 * beside the day rather than a line; only the download lost it.
 *
 * READ-ONLY AND NEVER DOUBLE COUNTED. Nothing is written. A day that already
 * carries any line — the materialiser's, or the person's own hours — yields
 * nothing here, which is src/timesheet-lines.js's rule and not a second one.
 *
 * SUBMITTED DAYS ONLY, like every other row in this file: the join to
 * timesheet_days is what makes a day eligible, so a leave day nobody ever filed
 * stays out exactly as an unfilled working day does.
 *
 * One query for everybody over the whole period. The alternative — asking per
 * person per day — is twelve hundred round trips for forty people over a month.
 */
/* WHICH MARKS ARE ELIGIBLE, as one clause both the rows and the count use.
 *
 * The first draft decided it twice — the rows from the fetched entries, the
 * count not at all — so the file held two rows while /export/count said one.
 * A preview number that disagrees with the file is the exact failure the count
 * endpoint exists to prevent, so the rule is written once, here. */
const SYNTH_FROM_SQL = `
     FROM user_day_status s
     JOIN timesheet_days d ON d.user_id = s.user_id AND d.work_date = s.\`date\`
     JOIN users u ON u.id = s.user_id
     LEFT JOIN departments ud ON ud.id = u.department_id`;

const SYNTH_WHERE_SQL = `s.kind = $1 AND s.\`date\` BETWEEN $2 AND $3
      AND s.user_id IN ($4) AND d.status IN ($5)
      /* A DAY THAT ALREADY HOLDS A LINE IS ALREADY DESCRIBED — the
         materialiser's, or the person's own hours. src/timesheet-lines.js makes
         the same decision for a day it is handed; this is that decision asked
         of the whole period at once. */
      AND NOT EXISTS (
        SELECT 1 FROM timesheet_entries e2
         WHERE e2.user_id = s.user_id AND e2.entry_date = s.\`date\`)`;

const synthParams = (ids, from, to) =>
  [require('./day-status').KINDS.leave, from, to, ids, SUBMITTED_STATUSES];

/* Whether this download includes the half of the form these days belong to. */
const wantsSynth = (include) => include.includes(INCLUDE_NON_PROJECTS);

async function synthesiseLeaveDays(ids, from, to) {
  const dayStatus = require('./day-status');
  /* The studio's full-day figure, from the settings mirror every other reader
     of it uses (src/history.js asks the same way). Eight is the fallback the
     brief names, for a deployment whose mirror has not loaded. */
  const settings = require('./timesheet-settings').current() || {};
  const fullDayHours = Number(settings.maxDayHours) || 8;

  const { rows } = await db.query(
    `SELECT DATE_FORMAT(s.\`date\`, '%Y-%m-%d') AS \`date\`, s.user_id AS userId,
            s.kind, s.\`portion\` AS \`portion\`, s.note, s.source,
            u.\`name\` AS artist, ud.\`name\` AS userDepartment,
            d.submitted_at AS submittedAt${SYNTH_FROM_SQL}
      WHERE ${SYNTH_WHERE_SQL}
      ORDER BY s.\`date\`, u.\`name\``,
    synthParams(ids, from, to)
  ).catch((err) => {
    /* A deployment without the day-status table has no marks to synthesise
       from, and the report must still download. */
    if (/doesn't exist|Unknown column/i.test(String(err && err.message))) return { rows: [] };
    throw err;
  });

  const out = [];
  for (const mark of rows) {
    const line = lines.synthesiseFor(mark, [], { fullDayHours });
    if (!line) continue;
    /* Shaped as a row of the SAME form the query returns, so mapRow() maps it
       by the ordinary rules rather than by a second set written here. */
    out.push({
      day: mark.date,
      artist: mark.artist || null,
      clientName: null, projectName: null,
      assetName: null, assetType: null, assetCategory: null, bidHours: null,
      hours: line.hours,
      category: line.nonProject,
      /* THE DESCRIPTION GOES IN THE SUB-LABEL, which is where the mapper
         already puts "Leave — 1st half" for a materialised line. */
      subKey: null,
      subLabelOverride: line.label,
      tlAction: null, projectMeeting: 0,
      notes: line.note,
      userDepartment: mark.userDepartment || null,
      submittedAt: mark.submittedAt || null,
      synthesised: true,
    });
  }
  return out;
}

/* ---- WHO FILED WHAT, PER PERSON PER DAY (Prompt 91 Part A item 3) --------
 *
 * The second sheet. Prompt 77 blanked leave hours on the first one so that a
 * reader adding up Task Hours by hand got worked hours; Prompt 91 asks for the
 * leave hours to be in that column, which is now the case. That trade is real —
 * totalling Task Hours by hand no longer gives worked time — and THIS is the
 * better answer to the need behind it: the four kinds of hours, named, with a
 * total that is all of them.
 *
 * COMPUTED FROM THE SAME QUERY ROWS AS THE FIRST SHEET. Not a second query and
 * not a second set of rules: a workbook whose two sheets disagree about the
 * same day is worse than a workbook with one sheet.
 *
 * SUMMED IN WHOLE CENTIHOURS. timesheet_entries.hours is DECIMAL(5,2), and a
 * day's lines added as floats do not always come back to the figure the
 * database holds: 8.20 + 0.10 + 0.10 is 8.399999999999999, and three lines of
 * 0.05 are 0.15000000000000002. (2.67 three times IS exact — which is the trap:
 * the drift shows up on some values and not others, so a column that looks
 * right in testing can be wrong in a studio's file.) Summing the hundredths as
 * integers and dividing once at the end is exact for every value this column
 * can hold.
 */
const HOUR_BUCKETS = ['project', 'nonProject', 'meeting', 'leave'];

/* WHICH BUCKET A LINE'S HOURS BELONG IN. One function, because the four columns
   have to add up to the total and nothing else decides this.
     - a non-project line is leave if its category is the leave one, and
       otherwise non-project (idle, training, On Site, whatever a studio adds);
     - a project-side line is a meeting if it carries either half of that one
       question — the TL Action or the plain Project Meeting tick — and
       otherwise it is work on an asset. */
const TYPE_TO_BUCKET = {
  [lines.LINE_TYPES.project]: 'project',
  [lines.LINE_TYPES.meeting]: 'meeting',
  [lines.LINE_TYPES.nonProject]: 'nonProject',
  [lines.LINE_TYPES.leave]: 'leave',
};

/* ASKED OF src/timesheet-lines.js (Prompt 91 Part A), which is the one place
   that decides what kind of line a row is. The four columns of the Submissions
   sheet have to add up to its total AND to the first sheet's hours, and they
   can only do that while one function answers the question for both. The map
   above is the only thing this file still says on the subject: a type to the
   column it belongs in. */
function bucketFor(row) {
  return TYPE_TO_BUCKET[lines.typeOf(row)] || 'nonProject';
}

/* Hundredths of an hour, as an integer, from whatever the driver handed back. */
function centihours(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function summarise(rows) {
  const byDay = new Map();
  for (const row of rows) {
    /* The person's id would be the stable key, but this query selects the name
       for the file and the first sheet groups by it too. Two colleagues with
       the same name would share a line here; the day and the department are
       beside it, and the first sheet has always had the same property. */
    const key = `${row.day}\u0000${row.artist || ''}`;
    let entry = byDay.get(key);
    if (!entry) {
      entry = {
        date: row.day,
        artist: row.artist || null,
        department: row.userDepartment || null,
        submittedAt: row.submittedAt || null,
        project: 0, nonProject: 0, meeting: 0, leave: 0,
      };
      byDay.set(key, entry);
    }
    entry[bucketFor(row)] += centihours(row.hours);
    /* THE EARLIEST stamp on the day, not the latest line's. Every line of one
       day shares one timesheet_days row, so these are all the same value; the
       minimum is taken anyway so that a database somebody has edited produces
       the first filing rather than whichever line sorted last. */
    if (row.submittedAt && (!entry.submittedAt || row.submittedAt < entry.submittedAt)) {
      entry.submittedAt = row.submittedAt;
    }
  }

  return [...byDay.values()]
    .map((e) => {
      const total = HOUR_BUCKETS.reduce((sum, b) => sum + e[b], 0);
      return {
        date: e.date,
        artist: e.artist,
        department: e.department,
        submittedAt: e.submittedAt,
        projectHours: e.project / 100,
        nonProjectHours: e.nonProject / 100,
        meetingHours: e.meeting / 100,
        leaveHours: e.leave / 100,
        totalHours: total / 100,
      };
    })
    /* Date then artist, the same order the first sheet is in, so a reader can
       follow one person down both. */
    .sort((a, b) => (a.date === b.date
      ? String(a.artist).localeCompare(String(b.artist))
      : String(a.date).localeCompare(String(b.date))));
}

async function rowsFor(viewer, { from, to, users = [], include = INCLUDE_ALL }) {
  const allowed = await readableUserIds(viewer);
  const allowedSet = new Set(allowed.map(String));
  /* THE INTERSECTION, AND IT IS SILENT ABOUT WHAT IT DROPPED. Asking for
     somebody the requester cannot see is ignored rather than refused: the page
     only ever offers people from the same list, so a stranger's id in the
     query is either a stale tab or somebody probing — and a 403 that names the
     id confirms the id exists. The report simply contains who it should. */
  const ids = users.length ? users.filter((id) => allowedSet.has(String(id))) : allowed;
  if (!ids.length) return { rows: [], people: 0, asked: users.length, allowed: allowed.length };

  const { rows } = await db.query(rowSql(include), queryParams(from, to, ids));
  /* DAYS A STUDIO RECORDED BEFORE ANYTHING MATERIALISED THEM (Prompt 91 Part A
     item 1). Fetched for the same people over the same period, in ONE query
     rather than one per person-day. */
  const synthetic = wantsSynth(include)
    ? await synthesiseLeaveDays(ids, from, to).catch(() => [])
    : [];
  const labels = await subLabels(rows.map((r) => r.subKey));
  /* Both built once for the whole export, not once per row. */
  const disciplines = referenceData.categoryDisciplines();
  const categories = categoryLabels();
  const mapped = [];
  const people = new Set();
  for (const row of rows) {
    /* NO ROW IS DROPPED HERE ANY MORE. Prompt 62 skipped a null from mapRow,
       which was leave; every line that the query returns is now a row in the
       file, so the count above and this length cannot disagree. */
    mapped.push(mapRow(row, labels, disciplines, categories));
    people.add(row.artist);
  }
  for (const row of synthetic) {
    mapped.push(mapRow(row, labels, disciplines, categories));
    people.add(row.artist);
  }
  /* Date then artist, which is the order the query already returns and the
     order both sheets are read in — a synthesised day has to land among the
     real ones rather than in a block at the end. */
  mapped.sort((a, b) => (a.date === b.date
    ? String(a.artist || '').localeCompare(String(b.artist || ''))
    : String(a.date).localeCompare(String(b.date))));
  return {
    rows: mapped,
    /* WHICH PERSON-DAYS WERE RECONSTRUCTED from a mark rather than filed — for
       the audit script, which must be able to tell the two apart without
       guessing from a label.
     *
     * BESIDE the rows, not ON them. A mapped row is the SPREADSHEET row: its
     * keys are its columns, and tests/timesheet-non-projects.test.js asserts
     * exactly that ("every field of a row has a column to go in"). An earlier
     * draft hung the metadata on the row and that test caught it, which is the
     * invariant working. */
    synthesisedDays: synthetic.map((r) => `${r.day}\u0000${r.artist || ''}`),
    /* The second sheet, off the SAME query rows — see summarise(). */
    submissions: summarise(rows.concat(synthetic)),
    people: people.size,
    asked: users.length,
    allowed: allowed.length,
  };
}

/* The count line under the modal's controls. The same builder as the download,
   so a period that says "412 lines from 9 people" produces a file with 412
   rows. Counted in SQL rather than by building the rows and measuring them: the
   point of this endpoint is that it is cheap. */
async function countFor(viewer, { from, to, users = [], include = INCLUDE_ALL }) {
  const allowed = await readableUserIds(viewer);
  const allowedSet = new Set(allowed.map(String));
  const ids = users.length ? users.filter((id) => allowedSet.has(String(id))) : allowed;
  if (!ids.length) return { lines: 0, people: 0 };
  const { rows } = await db.query(countSql(include), queryParams(from, to, ids));
  /* AND THE DAYS WITH NO LINE OF THEIR OWN, by the same clause that puts them in
     the file — otherwise the preview under the controls promises a different
     number from the one the download delivers. Still in SQL, so this endpoint
     stays what its own comment says it is: cheap. */
  const extra = wantsSynth(include)
    ? await db.query(
      /* `lines` IS RESERVED in MariaDB (LOAD DATA ... LINES TERMINATED BY), so
         it is back-ticked. Unquoted it is a syntax error — and the first draft
         of this swallowed that error into a zero, which is how the preview went
         on promising one row while the file held two. */
      `SELECT COUNT(*) AS \`lines\`, COUNT(DISTINCT s.user_id) AS people${SYNTH_FROM_SQL}
        WHERE ${SYNTH_WHERE_SQL}`,
      synthParams(ids, from, to)
    ).catch((err) => {
      /* ONLY a schema that predates the table, which is the same tolerance the
         rows path has. Any other error is a real one and must not become a
         quietly wrong number on screen. */
      if (/doesn't exist|Unknown column/i.test(String(err && err.message))) {
        return { rows: [{ lines: 0, people: 0 }] };
      }
      throw err;
    })
    : { rows: [{ lines: 0, people: 0 }] };
  /* PEOPLE ARE NOT ADDED UP. Somebody with both a filed line and a bare leave
     day is one person, and the two queries would each count them; the larger of
     the two is the honest floor, and the row count is what the preview is
     actually about. */
  return {
    lines: (Number(rows[0].lines) || 0) + (Number(extra.rows[0].lines) || 0),
    people: Math.max(Number(rows[0].people) || 0, Number(extra.rows[0].people) || 0),
  };
}

/* ---- the file name ------------------------------------------------------ */

const firstOfMonth = (d) => /^\d{4}-\d{2}-01$/.test(d);
const lastOfMonth = (d) => {
  const [y, m] = d.split('-').map(Number);
  return Number(d.slice(8)) === new Date(Date.UTC(y, m, 0)).getUTCDate();
};

/* Timesheet_<from>_to_<to>.xlsx, with three shorter forms for the three periods
   somebody actually asks for. Sanitised to the characters a filename may carry
   on every platform this application is opened on — the parts are dates, so
   nothing should ever be stripped, and the strip is there because a filename is
   built from input and that is how a header injection starts. */
function fileNameFor(from, to) {
  const clean = (s) => String(s).replace(/[^A-Za-z0-9_.-]/g, '');
  if (from === to) return `Timesheet_${clean(from)}.xlsx`;
  if (from.slice(0, 4) === to.slice(0, 4)) {
    if (from.slice(5, 7) === to.slice(5, 7) && firstOfMonth(from) && lastOfMonth(to)) {
      return `Timesheet_${clean(from.slice(0, 7))}.xlsx`;
    }
    if (from.endsWith('-01-01') && to.endsWith('-12-31')) {
      return `Timesheet_${clean(from.slice(0, 4))}.xlsx`;
    }
  }
  return `Timesheet_${clean(from)}_to_${clean(to)}.xlsx`;
}

module.exports = {
  validate, rowsFor, countFor, mapRow, fileNameFor, subLabels, categoryLabels,
  summarise, bucketFor, HOUR_BUCKETS, LEAVE_CATEGORY,
  synthesiseLeaveDays,
  parseInclude, rowSql, countSql, whereSql,
  MAX_SPAN_DAYS, MAX_ROWS, SUBMITTED_STATUSES, IDLE_LIKE, HOURS_BLANK,
  NON_PROJECT_LABEL, INCLUDE_PROJECTS, INCLUDE_NON_PROJECTS, INCLUDE_ALL,
  validDate, daysBetween,
};
