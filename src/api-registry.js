/* THE DATASET REGISTRY: the one place that says what the Reporting API serves.
 *
 * ===========================================================================
 * WHY A REGISTRY AND NOT TEN ROUTE HANDLERS.
 *
 * Five things have to agree about every dataset, for ever: the route that
 * serves it, the scope check that guards it, the JSON serialiser, the CSV
 * serialiser, the docs panel a studio reads and the OpenAPI document a tool
 * generates a client from. Written as ten handlers, those five agree on the day
 * they are written and drift the first time somebody adds a field in a hurry —
 * and the failure is silent in the worst direction: a docs panel that promises
 * a field the route does not serve wastes an afternoon, and a serialiser that
 * emits a field the allowlist never declared is a data leak.
 *
 * So everything is GENERATED from this file. tests/api-registry.test.js asserts
 * that the routes, the docs and the spec list identical datasets and identical
 * fields, which is the check that keeps the claim true rather than the
 * convention that hopes it.
 *
 * ===========================================================================
 * THE FIELD LIST IS AN ALLOWLIST, AND THAT IS THE WHOLE SECURITY MODEL HERE.
 *
 * Nothing in this file does SELECT *, and nothing spreads a database row into
 * a response. Every field a client can see is named here with its type and a
 * sentence, and the serialiser builds the output object field by field FROM
 * THIS LIST. The consequence is the one that matters: adding a column to a
 * table in some future prompt exposes nothing. A column reaches the API only
 * when somebody writes it down here, next to a description they have to mean.
 *
 * tests/api-fields.test.js pins the exact field set of every dataset and
 * recursively scans every response for sensitive names and value shapes, so a
 * field added here without thought fails a test rather than shipping.
 *
 * ===========================================================================
 * NUMBERS COME FROM THE SHARED FUNCTIONS, NEVER FROM SQL WRITTEN HERE.
 *
 * Efficiency, time spent, discipline, the non-project line mapping and the
 * submitted-day rule are all computed by the same modules the screens use. Each
 * dataset declares which in `shared`, and the docs panel prints it, because a
 * studio reconciling an external report against a screen deserves to know that
 * the two are the same arithmetic rather than two attempts at it.
 *
 *   src/efficiency-rows.js   the one query behind every efficiency figure
 *   src/reports.js           prepare / exclusionReason / build
 *   src/efficiency.js        aggregate / round1 / hoursFromSeconds
 *   src/asset-discipline.js  assetDiscipline / disciplineLabel
 *   src/timesheet-export.js  mapRow — the Non-Project and TL/meeting labels
 *   src/timesheets.js        STATUSES / the submitted-day rule
 *   src/day-status.js        KINDS / PORTIONS
 *
 * ===========================================================================
 * PROJECT RESTRICTION, AND THE DATASETS THAT CANNOT HAVE IT.
 *
 * A client may be restricted to specific projects. A dataset that has a project
 * column is narrowed to it. A dataset that has none is REFUSED to a restricted
 * client — 403, with a message naming the dataset — rather than served
 * unfiltered or served empty. Both of those are worse: unfiltered breaks the
 * restriction, and empty looks like a studio with no holidays.
 *
 *   restrictable      clients (via its projects), projects, assets,
 *                     asset_events, time_recorded, timesheet_entries,
 *                     efficiency
 *   NOT restrictable  timesheet_days, day_status, holidays, users
 *
 * The four that are not are all about PEOPLE or the STUDIO rather than about
 * work: a person's submitted days, their leave, the studio's holidays and the
 * staff list belong to no project, and inventing a project for them by looking
 * at what they happened to work on would be a different question answered
 * quietly. A restricted client that needs names can be given `users` by being
 * unrestricted, which is a decision somebody makes rather than one this file
 * makes for them.
 */
const sheets = require('./timesheets');
const dayStatus = require('./day-status');
const { assetDiscipline, disciplineLabel } = require('./asset-discipline');
const workLog = require('./work-log');

/* THE SCOPE THAT UNLOCKS EMAIL ADDRESSES, anywhere they appear.
 *
 * Its own scope, separate from every dataset, because an email address is the
 * one field in this API that identifies a person off-platform: a pull of
 * "projects and hours" is business data, and a pull of "projects, hours and
 * everybody's email address" is a staff list somebody can mail. A studio
 * granting a BI tool read access to its hours has not thereby decided to hand
 * out its address book.
 *
 * It gates EVERY email column, not only users.email — the survey for this
 * prompt found three more hiding in denormalised columns: clients.contact_email,
 * asset_events.actor_email and timesheet_days.decider_email. Each field below
 * that holds one declares `scope: CONTACT_SCOPE`, and the serialiser omits the
 * field entirely — not null, omitted — for a client without it.
 */
const CONTACT_SCOPE = 'users.contact';

/* A plain date, formatted in the studio's timezone by the database rather than
   by this process. The studio runs on IST (+05:30) and the server may not; a
   date computed with new Date() here would be yesterday's for half the evening.
   src/timesheets.js owns that offset for the rest of the application. */
const IST_DATE = (col) => `DATE_FORMAT(DATE_ADD(${col}, INTERVAL 330 MINUTE), '%Y-%m-%d')`;
/* A date column that is already a DATE needs no shifting — it IS a studio
   calendar date, stored as one. */
const PLAIN_DATE = (col) => `DATE_FORMAT(${col}, '%Y-%m-%d')`;
/* A moment, as UTC ISO-8601 with a Z, which is what every timestamp in a
   response is. DATETIME columns in this schema hold UTC. */
const UTC_TIME = (col) => `DATE_FORMAT(${col}, '%Y-%m-%dT%H:%i:%sZ')`;

const f = (name, type, sql, describe, extra = {}) => ({ name, type, sql, describe, ...extra });

/* ===========================================================================
 * THE DATASETS.
 */
const DATASETS = [
  {
    name: 'clients',
    scope: 'clients',
    describe: 'The studios and publishers work is done for.',
    from: 'FROM clients c',
    key: 'c.id',
    updatedColumn: 'c.updated_at',
    /* A CLIENT IS RESTRICTED THROUGH ITS PROJECTS, which is the honest reading
       of "only rows belonging to its projects": a restricted client sees the
       clients it has projects under and no others. */
    projectRestriction: 'c.id IN (SELECT p.client_id FROM projects p WHERE p.id IN (:projects))',
    fields: [
      f('id', 'string', 'c.id', 'Stable identifier.'),
      f('name', 'string', 'c.`name`', 'The client\'s name, as the studio writes it.'),
      f('contact_name', 'string', 'c.contact_name', 'Named contact, if one is recorded.'),
      f('contact_email', 'string', 'c.contact_email',
        'The contact\'s email address.', { scope: CONTACT_SCOPE }),
      f('is_active', 'boolean', 'c.is_active', 'False once the client is archived.'),
      f('is_system', 'boolean', 'c.is_system',
        'True for the built-in "Unassigned" client, which cannot be deleted.'),
      f('deal_closed_at', 'timestamp', UTC_TIME('c.deal_closed_at'),
        'When the engagement was closed. Null means it is live.'),
      f('archived_at', 'timestamp', UTC_TIME('c.archived_at'), 'When it was archived.'),
      f('created_at', 'timestamp', UTC_TIME('c.created_at'), 'When the record was created.'),
      f('updated_at', 'timestamp', UTC_TIME('c.updated_at'), 'When the record last changed.'),
    ],
    filters: [
      { name: 'is_active', type: 'boolean', sql: 'c.is_active = ?',
        describe: 'Only active (1) or only archived (0) clients.' },
    ],
    shared: [],
  },

  {
    name: 'projects',
    scope: 'projects',
    describe: 'Projects, with their client, owner and lifecycle dates.',
    from: `FROM projects p
      LEFT JOIN clients c ON c.id = p.client_id
      LEFT JOIN users o ON o.id = p.owner_id`,
    key: 'p.id',
    updatedColumn: 'p.updated_at',
    projectRestriction: 'p.id IN (:projects)',
    fields: [
      f('id', 'string', 'p.id', 'Stable identifier.'),
      f('name', 'string', 'p.`name`', 'The project\'s name.'),
      f('code', 'string', 'p.`code`', 'The studio\'s own short code, if it uses one.'),
      f('client_id', 'string', 'p.client_id', 'The client this project is for.'),
      f('client_name', 'string', 'c.`name`', 'That client\'s name, for convenience.'),
      f('category', 'string', 'p.category', 'The project\'s category, from Settings.'),
      f('owner_id', 'string', 'p.owner_id', 'The account that owns the project record.'),
      f('owner_name', 'string', 'o.`name`', 'That account\'s display name.'),
      f('start_date', 'date', PLAIN_DATE('p.start_date'), 'Planned start (studio calendar date).'),
      f('end_date', 'date', PLAIN_DATE('p.end_date'), 'Planned end (studio calendar date).'),
      f('is_active', 'boolean', 'p.is_active', 'False once the project is archived.'),
      f('closed_at', 'timestamp', UTC_TIME('p.closed_at'),
        'When it was closed. A closed project takes no new assets.'),
      f('archived_at', 'timestamp', UTC_TIME('p.archived_at'), 'When it was archived.'),
      f('created_at', 'timestamp', UTC_TIME('p.created_at'), 'When the record was created.'),
      f('updated_at', 'timestamp', UTC_TIME('p.updated_at'), 'When the record last changed.'),
    ],
    filters: [
      { name: 'client_id', type: 'string', sql: 'p.client_id = ?', describe: 'One client\'s projects.' },
      { name: 'is_active', type: 'boolean', sql: 'p.is_active = ?',
        describe: 'Only active (1) or only archived (0) projects.' },
    ],
    shared: [],
  },

  {
    name: 'assets',
    scope: 'assets',
    describe: 'The work itself: one row per asset, with its estimate, status and dates.',
    from: `FROM assets a
      JOIN projects p ON p.id = a.project_id
      LEFT JOIN users u ON u.id = a.assignee_id`,
    key: 'a.id',
    updatedColumn: 'a.updated_at',
    projectRestriction: 'a.project_id IN (:projects)',
    fields: [
      f('id', 'string', 'a.id', 'Stable identifier.'),
      f('code', 'string', 'a.`code`', 'The asset\'s code, unique within its project.'),
      f('name', 'string', 'a.`name`', 'The asset\'s name.'),
      f('type', 'string', 'a.`type`', 'Its scope — the asset type, from Settings.'),
      f('category', 'string', 'a.category', 'Its category, from Settings.'),
      /* THE DISCIPLINE IS NOT A COLUMN, and must not be computed here: the
         Art / Animation rule reads the type AND the category against the
         studio's own classification, and src/asset-discipline.js is the one
         function that decides it for the board, the Artist Report and the
         Timesheet download. Filled in by the dataset's transform below. */
      f('discipline', 'string', null,
        'Art or Animation, from the studio\'s own classification of the category and type.'),
      f('status', 'string', 'a.`status`', 'Where it is in the pipeline.'),
      f('priority', 'string', 'a.priority', 'Its priority.'),
      f('project_id', 'string', 'a.project_id', 'The project it belongs to.'),
      f('project_name', 'string', 'p.`name`', 'That project\'s name.'),
      f('client_id', 'string', 'p.client_id', 'The client the project is for.'),
      f('assignee_id', 'string', 'a.assignee_id', 'Who it is assigned to. Null if nobody.'),
      f('assignee_name', 'string', 'u.`name`', 'Their display name.'),
      f('man_hours', 'number', 'a.man_hours',
        'The estimate, in hours. Null means no estimate was given, which excludes the '
        + 'asset from every efficiency figure.'),
      f('start_date', 'date', PLAIN_DATE('a.start_date'), 'Planned start (studio calendar date).'),
      f('due_date', 'date', PLAIN_DATE('a.due_date'), 'Due date (studio calendar date).'),
      f('created_at', 'timestamp', UTC_TIME('a.created_at'), 'When the asset was created.'),
      f('updated_at', 'timestamp', UTC_TIME('a.updated_at'), 'When the row last changed.'),
    ],
    filters: [
      { name: 'project_id', type: 'string', sql: 'a.project_id = ?', describe: 'One project\'s assets.' },
      { name: 'assignee_id', type: 'string', sql: 'a.assignee_id = ?', describe: 'One person\'s assets.' },
      { name: 'status', type: 'string', sql: 'a.`status` = ?', describe: 'One pipeline status.' },
      { name: 'type', type: 'string', sql: 'a.`type` = ?', describe: 'One asset type.' },
      { name: 'category', type: 'string', sql: 'a.category = ?', describe: 'One category.' },
    ],
    dateColumn: 'a.due_date',
    shared: ['src/asset-discipline.js assetDiscipline'],
    transform: (rows, { disciplines }) => {
      for (const row of rows) {
        if (!Object.prototype.hasOwnProperty.call(row, 'discipline')) continue;
        row.discipline = disciplineLabel(assetDiscipline(
          { type: row.type, category: row.category }, disciplines
        )) || null;
      }
      return rows;
    },
  },

  {
    name: 'asset_events',
    scope: 'asset_events',
    describe: 'The status history: who moved an asset where, and when.',
    from: `FROM asset_events e
      JOIN assets a ON a.id = e.asset_id`,
    key: 'e.seq',
    /* APPEND-ONLY, SO created_at IS THE UPDATED TIME. The migration
       deliberately did not add an updated_at here: a column that would always
       equal another one is a second answer to the same question. The docs panel
       prints which column a dataset's updated_since reads. */
    updatedColumn: 'e.created_at',
    projectRestriction: 'a.project_id IN (:projects)',
    fields: [
      f('seq', 'number', 'e.seq',
        'A number that only ever increases. Also the pagination key, so a pull '
        + 'ordered by it never repeats or skips a row.'),
      f('id', 'string', 'e.id', 'Stable identifier.'),
      f('asset_id', 'string', 'e.asset_id', 'The asset this happened to.'),
      f('project_id', 'string', 'a.project_id', 'That asset\'s project.'),
      f('action', 'string', 'e.action', 'What was done — assign, submit, approve, deliver, and so on.'),
      f('from_status', 'string', 'e.from_status', 'The status it moved from.'),
      f('to_status', 'string', 'e.to_status', 'The status it moved to.'),
      f('actor_id', 'string', 'e.actor_id', 'Who did it. Null for an action the system took.'),
      f('actor_email', 'string', 'e.actor_email',
        'That person\'s email address, as recorded at the time.', { scope: CONTACT_SCOPE }),
      f('created_at', 'timestamp', UTC_TIME('e.created_at'), 'When it happened.'),
    ],
    filters: [
      { name: 'asset_id', type: 'string', sql: 'e.asset_id = ?', describe: 'One asset\'s history.' },
      { name: 'project_id', type: 'string', sql: 'a.project_id = ?', describe: 'One project\'s events.' },
      { name: 'action', type: 'string', sql: 'e.action = ?', describe: 'One kind of action.' },
    ],
    dateColumn: 'e.created_at',
    dateIsTimestamp: true,
    shared: [],
  },

  {
    name: 'time_recorded',
    scope: 'time_recorded',
    describe: 'Measured time: one row per asset, per person, per studio day, from the timer.',
    /* ONE ROW PER (asset, user, day) rather than per session, because that is
       the grain every screen reports in and the grain a report wants. The sum
       is SQL's, over the SAME seconds column src/work-log.js sums for the
       screens — not a re-derivation from timestamps.

       OPEN SESSIONS ARE EXCLUDED, and that is a decision rather than an
       oversight: a running clock has no duration yet, and src/work-log.js adds
       its live seconds only for screens that redraw. A report pulled twice a
       minute apart must not show a figure that grew for no recorded reason, so
       this dataset reports CLOSED time and says so here and in the docs. */
    from: `FROM work_sessions w
      JOIN assets a ON a.id = w.asset_id
      LEFT JOIN users u ON u.id = w.user_id`,
    where: ['w.ended_at IS NOT NULL', 'w.seconds IS NOT NULL'],
    groupBy: `w.asset_id, w.user_id, ${IST_DATE('w.started_at')}`,
    /* THE KEY IS THE GROUP, as one string, because a grouped row has no single
       id column. Deterministic and unique per row, which is all a keyset cursor
       needs. */
    key: `CONCAT(w.asset_id, ':', COALESCE(w.user_id, ''), ':', ${IST_DATE('w.started_at')})`,
    keyIsExpression: true,
    updatedColumn: 'MAX(w.updated_at)',
    updatedIsAggregate: true,
    projectRestriction: 'a.project_id IN (:projects)',
    fields: [
      f('key', 'string', null, 'The row\'s own identifier: asset, person and day. Also the pagination key.'),
      f('date', 'date', IST_DATE('w.started_at'),
        'The studio day the work was recorded on (studio calendar date, IST).'),
      f('asset_id', 'string', 'w.asset_id', 'The asset worked on.'),
      f('asset_code', 'string', 'a.`code`', 'Its code.'),
      f('asset_name', 'string', 'a.`name`', 'Its name.'),
      f('project_id', 'string', 'a.project_id', 'The project it belongs to.'),
      f('user_id', 'string', 'w.user_id', 'Who recorded the time.'),
      f('user_name', 'string', 'u.`name`', 'Their display name.'),
      /* DEFERRED, so this API answers with the studio's CURRENT definition of
         time spent rather than the one in force when the process booted —
         Prompt 80's promise is that these numbers are the screens' numbers,
         and Prompt 85 made the measure a setting. */
      f('seconds', 'number', () => workLog.MEASURE_SQL('w.'),
        'Measured seconds, summed over that person\'s sessions on that asset '
        + 'that day, using the studio\'s "Time spent is measured as" setting.'),
      f('hours', 'number', null, 'The same figure in hours, rounded as the screens round it.'),
      f('sessions', 'number', 'COUNT(*)', 'How many separate stretches of work that was.'),
      f('rounds', 'string', 'GROUP_CONCAT(DISTINCT w.round ORDER BY w.round)',
        'Which rounds the work belonged to. Round 1 is everything before the first submission.'),
    ],
    filters: [
      { name: 'asset_id', type: 'string', sql: 'w.asset_id = ?', describe: 'One asset.' },
      { name: 'user_id', type: 'string', sql: 'w.user_id = ?', describe: 'One person.' },
      { name: 'project_id', type: 'string', sql: 'a.project_id = ?', describe: 'One project.' },
    ],
    dateColumn: IST_DATE('w.started_at'),
    dateIsExpression: true,
    shared: ['src/efficiency.js hoursFromSeconds'],
    transform: (rows) => {
      const { hoursFromSeconds, round1 } = require('./efficiency');
      for (const row of rows) {
        if (Object.prototype.hasOwnProperty.call(row, 'hours')) {
          row.hours = round1(hoursFromSeconds(Number(row.seconds) || 0));
        }
        if (Object.prototype.hasOwnProperty.call(row, 'key')) {
          row.key = row.__key;
        }
      }
      return rows;
    },
  },

  {
    name: 'timesheet_entries',
    scope: 'timesheet_entries',
    describe: 'Timesheet lines from SUBMITTED days only, mapped exactly as the Timesheet download maps them.',
    /* THE MAPPING IS THE DOWNLOAD'S OWN. src/timesheet-export.js mapRow() turns
     * a row into a reported line, and it is what decides that a Non-Project
     * line reads "Non-Project" in the project column, that its category and
     * sub-option become the asset name, that a Leave line's hour cells are
     * blank, that an Idle line's hours go in the idle column, and that a TL
     * Action or a Project Meeting is labelled by src/tl-review.js. Prompt 77
     * built that mapping and Prompt 79 added the On Site client; this dataset
     * calls it rather than restating any of it.
     *
     * WHAT IS NOT SHARED IS THE WHERE, and it cannot be: the download scopes to
     * the PEOPLE a reader may see (readableUserIds), and an API client is not a
     * person — it has datasets and projects. So the row SELECT and the mapping
     * come from the exporter and the narrowing is this registry's. The parity
     * test compares the two outputs over the same entries, which is the thing
     * that would catch a divergence.
     *
     * SUBMITTED DAYS ONLY, from the exporter's own SUBMITTED_STATUSES, so "what
     * counts as filed" is one list and not two. */
    custom: 'timesheetEntries',
    key: 'id',
    updatedColumn: 'e.updated_at',
    projectRestriction: true,
    fields: [
      f('id', 'string', null, 'Stable identifier. Also the pagination key.'),
      f('date', 'date', null, 'The day the line is for (studio calendar date).'),
      f('user_id', 'string', null, 'Whose timesheet it is.'),
      f('artist', 'string', null, 'Their display name.'),
      f('client_name', 'string', null,
        'The client. For an On Site line this is the On Site client, as the download fills it.'),
      f('project_name', 'string', null, 'The project, or "Non-Project" for a non-project line.'),
      f('asset_name', 'string', null,
        'The asset, or the category and sub-option for a non-project line, or the TL Action / '
        + 'Project Meeting label.'),
      f('department', 'string', null, 'The asset\'s discipline, from the shared classification.'),
      f('bid_hours', 'number', null, 'The asset\'s estimate, where the line names an asset.'),
      f('task_hours', 'number', null, 'Hours on the line, where they are task hours.'),
      f('idle_hours', 'number', null, 'Hours on the line, where the category is Idle.'),
      f('remarks', 'string', null, 'What the person wrote, where the download carries it.'),
      f('non_project', 'string', null, 'The non-project category key, or null for project work.'),
      f('project_id', 'string', null, 'The project the line belongs to, where it names one.'),
      f('updated_at', 'timestamp', null, 'When the line last changed.'),
    ],
    filters: [
      { name: 'project_id', type: 'string', sql: 'e.project_id = ?', describe: 'One project\'s lines.' },
      { name: 'user_id', type: 'string', sql: 'e.user_id = ?', describe: 'One person\'s lines.' },
      { name: 'include', type: 'string', sql: null,
        describe: 'projects, nonprojects, or both (the default) — the download\'s own choice.' },
    ],
    dateColumn: 'e.entry_date',
    shared: [
      'src/timesheet-export.js mapRow — the Non-Project and TL/meeting/On Site/Leave mapping',
      'src/timesheet-export.js SUBMITTED_STATUSES — what counts as filed',
      'src/asset-discipline.js assetDiscipline — the Department column',
    ],
  },

  {
    name: 'timesheet_days',
    scope: 'timesheet_days',
    describe: 'One row per person per day: whether the timesheet was submitted, and the required and logged hours.',
    from: `FROM timesheet_days d
      JOIN users u ON u.id = d.user_id`,
    key: 'd.id',
    updatedColumn: 'd.updated_at',
    /* NOT RESTRICTABLE. A person's submitted days belong to the person, not to
       a project: they may hold lines from four projects or none at all. */
    projectRestriction: null,
    fields: [
      f('id', 'string', 'd.id', 'Stable identifier.'),
      f('date', 'date', PLAIN_DATE('d.work_date'), 'The day (studio calendar date).'),
      f('user_id', 'string', 'd.user_id', 'Whose day it is.'),
      f('user_name', 'string', 'u.`name`', 'Their display name.'),
      f('status', 'string', 'd.status', 'draft, submitted, approved or rejected.'),
      f('is_submitted', 'boolean', null,
        'Whether the day counts as filed, by the same rule the screens and the download use.'),
      f('auto_submitted', 'boolean', 'd.auto_submitted',
        'True where the system submitted the day — approved vacation, or an admin-marked '
        + 'full day of leave or On Site.'),
      f('submitted_at', 'timestamp', UTC_TIME('d.submitted_at'), 'When it was submitted.'),
      f('required_hours', 'number', null,
        'What the day required of this person, from the shared rule: the studio\'s figure, '
        + 'nothing on a full day of leave or vacation, half on a half day.'),
      f('logged_hours', 'number', null,
        'What was logged against it, by the shared rule — which does not count a '
        + 'system-generated Leave line.'),
      f('decider_email', 'string', 'd.decider_email',
        'The email address of whoever decided the day, where one is recorded.',
        { scope: CONTACT_SCOPE }),
      f('updated_at', 'timestamp', UTC_TIME('d.updated_at'), 'When the row last changed.'),
    ],
    filters: [
      { name: 'user_id', type: 'string', sql: 'd.user_id = ?', describe: 'One person\'s days.' },
      { name: 'status', type: 'string', sql: 'd.status = ?', describe: 'One status.' },
    ],
    dateColumn: 'd.work_date',
    shared: [
      'src/timesheets.js STATUSES / isLocked — what counts as submitted',
      'src/timesheet-hours-rule.js requiredCentiFor and loggedCenti — the two hour figures',
    ],
    custom: 'timesheetDays',
  },

  {
    name: 'day_status',
    scope: 'day_status',
    describe: 'Leave, vacation, idle and On Site marks, one row per person per day.',
    from: `FROM user_day_status s
      JOIN users u ON u.id = s.user_id`,
    /* LIVE MARKS ONLY. A cleared mark is history of an administrative action,
       not a fact about the day any more, and a report that counted both would
       double-count somebody whose leave was cancelled and re-marked. */
    where: ['s.cleared_at IS NULL'],
    key: 's.seq',
    updatedColumn: 's.updated_at',
    projectRestriction: null,
    fields: [
      f('seq', 'number', 's.seq', 'A number that only ever increases. Also the pagination key.'),
      f('id', 'string', 's.id', 'Stable identifier.'),
      f('date', 'date', PLAIN_DATE('s.date'), 'The day marked (studio calendar date).'),
      f('user_id', 'string', 's.user_id', 'Who was marked.'),
      f('user_name', 'string', 'u.`name`', 'Their display name.'),
      f('kind', 'string', 's.kind', 'leave, vacation, idle or on_site.'),
      f('portion', 'string', 's.portion', 'full, first_half or second_half.'),
      f('onsite_sub', 'string', 's.onsight_sub',
        'For an On Site mark, the On Site client it was against.'),
      f('source', 'string', 's.source', 'What produced the mark — an admin, a request, or the system.'),
      f('request_id', 'string', 's.request_id',
        'The leave request or admin-marked range this day belongs to, so a range reads as one thing.'),
      f('set_at', 'timestamp', UTC_TIME('s.set_at'), 'When it was marked.'),
      f('updated_at', 'timestamp', UTC_TIME('s.updated_at'), 'When the row last changed.'),
    ],
    filters: [
      { name: 'user_id', type: 'string', sql: 's.user_id = ?', describe: 'One person\'s marks.' },
      { name: 'kind', type: 'string', sql: 's.kind = ?', describe: 'One kind of mark.' },
    ],
    dateColumn: 's.date',
    shared: ['src/day-status.js KINDS and PORTIONS — the vocabulary'],
  },

  {
    name: 'efficiency',
    scope: 'efficiency',
    describe: 'Per-asset efficiency: the estimate against measured time, with first-pass time and '
      + 'the reason an asset is excluded.',
    /* EVERY FIGURE HERE IS THE REPORTS TAB'S OWN. The rows come from
     * src/efficiency-rows.js — the query the screen, the spreadsheet and the
     * PDF all use, moved there by this prompt precisely so this dataset could
     * not have a copy of it — and the arithmetic is src/reports.js over
     * src/efficiency.js. Nothing in this file divides anything. */
    custom: 'efficiency',
    key: 'id',
    /* NO updated_at, AND THAT IS DECLARED RATHER THAN HIDDEN. An efficiency row
       is derived from an asset plus every session and submission against it, so
       "when did this row change" has no column: it changes when any of those
       do. updated_since is therefore refused on this dataset with a message
       saying to use from/to on the finish date instead. */
    updatedColumn: null,
    projectRestriction: true,
    fields: [
      f('id', 'string', null, 'The asset\'s identifier. Also the pagination key.'),
      f('code', 'string', null, 'Its code.'),
      f('name', 'string', null, 'Its name.'),
      f('project_id', 'string', null, 'Its project.'),
      f('project_name', 'string', null, 'That project\'s name.'),
      f('client_name', 'string', null, 'The client.'),
      f('assignee_name', 'string', null, 'Who it is assigned to.'),
      f('category', 'string', null, 'Its category, labelled as the report labels it.'),
      f('scope', 'string', null, 'Its asset type, labelled as the report labels it.'),
      f('man_hours', 'number', null, 'The estimate, in hours, rounded as the report rounds it.'),
      f('first_pass_hours', 'number', null, 'Measured hours before the first submission.'),
      f('total_hours', 'number', null, 'Measured hours in total.'),
      f('first_pass_percent', 'number', null,
        'Estimate over first-pass hours, as a percentage. Null where there is nothing to divide.'),
      f('total_percent', 'number', null, 'Estimate over total hours, as a percentage.'),
      f('rounds', 'number', null, 'How many times it was submitted.'),
      f('contributors', 'number', null, 'How many people have held it.'),
      f('delivered', 'boolean', null, 'Whether it has been delivered.'),
      f('finished_at', 'timestamp', null, 'When the work landed — delivery, else the last submission.'),
      f('excluded_reason', 'string', null,
        'Why this asset is absent from every average: no estimate, no measured time, '
        + 'outsourced, or never submitted. Null for an included asset.'),
    ],
    filters: [
      { name: 'project_id', type: 'string', sql: null, describe: 'One project.' },
      { name: 'client_id', type: 'string', sql: null, describe: 'One client.' },
      { name: 'assignee_id', type: 'string', sql: null, describe: 'One person\'s assets.' },
      { name: 'category', type: 'string', sql: null, describe: 'One category.' },
      { name: 'scope', type: 'string', sql: null, describe: 'One asset type.' },
    ],
    dateColumn: 'finished_at',
    shared: [
      'src/efficiency-rows.js rowsFor — the one query behind every efficiency figure',
      'src/reports.js prepare / exclusionReason / build',
      'src/efficiency.js aggregate / round1 / hoursFromSeconds',
    ],
  },

  {
    name: 'holidays',
    scope: 'holidays',
    describe: 'The studio\'s holiday calendar.',
    from: 'FROM studio_holidays h',
    key: 'h.id',
    updatedColumn: 'h.updated_at',
    projectRestriction: null,
    fields: [
      f('id', 'string', 'h.id', 'Stable identifier.'),
      f('date', 'date', PLAIN_DATE('h.holiday_date'), 'The holiday (studio calendar date).'),
      f('name', 'string', 'h.`name`', 'What it is called.'),
      f('note', 'string', 'h.note', 'Any note the studio added.'),
      f('created_at', 'timestamp', UTC_TIME('h.created_at'), 'When it was added.'),
      f('updated_at', 'timestamp', UTC_TIME('h.updated_at'), 'When it last changed.'),
    ],
    filters: [],
    dateColumn: 'h.holiday_date',
    shared: ['src/holidays.js — the same calendar every working-day rule reads'],
  },

  {
    name: 'users',
    scope: 'users',
    describe: 'The staff list: who exists, their designation and whether they are active.',
    from: `FROM users u
      LEFT JOIN roles r ON r.key = u.\`role\`
      LEFT JOIN departments ud ON ud.id = u.department_id`,
    key: 'u.id',
    updatedColumn: 'u.updated_at',
    projectRestriction: null,
    fields: [
      f('id', 'string', 'u.id', 'Stable identifier.'),
      f('name', 'string', 'u.`name`', 'Display name.'),
      f('email', 'string', 'u.email', 'Their email address.', { scope: CONTACT_SCOPE }),
      f('role', 'string', 'u.`role`', 'Their designation key.'),
      f('role_label', 'string', 'r.label', 'That designation\'s name, as Settings spells it.'),
      /* THE NAME AND NOTHING ELSE (Prompt 91). Not the id, not whether it is
         active, not when it was created: a report grouping people by
         department needs the word, and every further field would be another
         thing leaving the building for no stated reason. Not scoped behind
         users.contact either — a department is how a studio describes a role in
         the company, which is what the `users` scope is already for; an email
         address is personal, which is why that one is gated. */
      f('department', 'string', 'ud.`name`', 'The department they belong to, if any.'),
      f('is_active', 'boolean', 'u.is_active', 'False once the account is deactivated.'),
      f('deactivated_at', 'timestamp', UTC_TIME('u.deactivated_at'), 'When it was deactivated.'),
      f('created_at', 'timestamp', UTC_TIME('u.created_at'), 'When the account was created.'),
      f('updated_at', 'timestamp', UTC_TIME('u.updated_at'), 'When the row last changed.'),
    ],
    filters: [
      { name: 'is_active', type: 'boolean', sql: 'u.is_active = ?',
        describe: 'Only active (1) or only deactivated (0) accounts.' },
      { name: 'role', type: 'string', sql: 'u.`role` = ?', describe: 'One designation.' },
    ],
    shared: ['src/roles.js — the designation labels'],
  },
];

/* ===========================================================================
 * DERIVED LOOKUPS, so no caller indexes this array itself.
 */
const BY_NAME = new Map(DATASETS.map((d) => [d.name, d]));
const NAMES = DATASETS.map((d) => d.name);

/* EVERY SCOPE A CLIENT MAY HOLD: one per dataset, plus the contact scope.
   Generated, so a dataset added above is grantable the moment it exists and a
   scope cannot be offered for a dataset that is not served. */
const SCOPES = [...new Set([...DATASETS.map((d) => d.scope), CONTACT_SCOPE])].sort();

const SCOPE_DESCRIPTIONS = Object.fromEntries([
  ...DATASETS.map((d) => [d.scope, d.describe]),
  [CONTACT_SCOPE, 'Email addresses, wherever they appear. Without it every email field is '
    + 'left out of the response entirely.'],
]);

const get = (name) => BY_NAME.get(String(name || '')) || null;

/* WHICH FIELDS A CLIENT HOLDING THESE SCOPES MAY SEE. The field is OMITTED, not
   nulled: a null would say "this person has no email address", which is a
   different and false claim. */
const fieldsFor = (dataset, scopes) => dataset.fields.filter(
  (field) => !field.scope || (scopes || []).includes(field.scope)
);

const restrictable = (dataset) => Boolean(dataset.projectRestriction);

module.exports = {
  DATASETS, NAMES, SCOPES, SCOPE_DESCRIPTIONS, CONTACT_SCOPE,
  get, fieldsFor, restrictable,
  IST_DATE, PLAIN_DATE, UTC_TIME,
  /* Re-exported so the docs panel can name the vocabularies a reader will meet
     without requiring three more modules. */
  TIMESHEET_STATUSES: sheets.STATUSES,
  DAY_STATUS_KINDS: dayStatus.KINDS,
  DAY_STATUS_PORTIONS: dayStatus.PORTIONS,
};
