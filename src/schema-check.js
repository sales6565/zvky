// What this build needs the database to have, and what is actually there.
//
// The startup migration adds all of this, but a step can fail — most often
// because the database user lacks ALTER or CREATE on shared hosting, sometimes
// because a lock or a constraint got in the way. When that happens the code
// runs against a schema it does not have, and the symptom is a 500 from
// whichever endpoint touches the missing piece: "the server could not complete
// that request because of a database error", with no clue which piece.
//
// This turns that into a named answer, reachable from /api/health without a
// shell or a log file.

// Every table and column added since this list started being kept, paired with
// the migration step that adds it — so the answer names the step to re-run
// rather than only the column that is missing.
const REQUIRED = [
  { table: 'clients',        column: null,             step: 'client hierarchy' },
  { table: 'projects',       column: 'client_id',      step: 'client hierarchy' },
  { table: 'projects',       column: 'is_active',      step: 'client and project lifecycle' },
  { table: 'projects',       column: 'archived_at',    step: 'client and project lifecycle' },
  { table: 'projects',       column: 'closed_at',      step: 'client and project lifecycle' },
  { table: 'clients',        column: 'is_active',      step: 'client and project lifecycle' },
  { table: 'clients',        column: 'archived_at',    step: 'client and project lifecycle' },
  { table: 'clients',        column: 'deal_closed_at', step: 'client and project lifecycle' },
  { table: 'assets',         column: 'created_by',     step: 'asset ownership' },
  { table: 'assets',         column: 'reference_link', step: 'asset brief and checklist' },
  { table: 'assets',         column: 'lead_notes',     step: 'asset brief and checklist' },
  { table: 'assets',         column: 'start_date',     step: 'asset brief and checklist' },
  { table: 'project_review_requests', column: 'acknowledged_at', step: 'project review requests' },
  { table: 'timesheet_days',    column: null, step: 'timesheets' },
  { table: 'timesheet_entries', column: null, step: 'timesheets' },
  { table: 'timesheet_events',  column: null, step: 'timesheets' },
  { table: 'timesheet_entries', column: 'flagged_at', step: 'timesheet entry flag' },
  { table: 'timesheet_entries', column: 'flag_note',  step: 'timesheet entry flag' },
  { table: 'tasks',          column: 'created_by',     step: 'asset brief and checklist' },
  { table: 'tasks',          column: 'created_at',     step: 'asset brief and checklist' },
  { table: 'work_sessions',  column: null,             step: 'assigned state and time tracking' },
  // The history. Absent from this list until a reassignment failed on it — and
  // failed *after* updating the asset, so the change happened and the request
  // still reported a database error. asset_events is created with CREATE TABLE
  // IF NOT EXISTS, so an older copy of it keeps whatever columns it had.
  { table: 'asset_events',   column: null,             step: 'review pipeline' },
  { table: 'asset_events',   column: 'routed_to_id',   step: 'review pipeline' },
  { table: 'asset_events',   column: 'version_id',     step: 'review pipeline' },
  { table: 'asset_events',   column: 'note',           step: 'review pipeline' },
  { table: 'asset_versions', column: null,             step: 'review pipeline' },
  { table: 'asset_versions', column: 'link',           step: 'review pipeline' },
  { table: 'feedback',       column: null,             step: 'review pipeline' },
  { table: 'notes',          column: 'author_id',      step: 'review pipeline' },
  { table: 'role_permissions',      column: null,      step: 'role permissions' },
  { table: 'role_permission_audit', column: null,      step: 'role permissions' },

  /* Everything below was added after this list was last kept up. It went
     unnoticed because the check reported "complete" the whole time: a schema
     the app needs but this list does not know about is a gap the one endpoint
     built to name gaps cannot see. Adding a column to the app now means adding
     it here, and a test checks the two agree. */
  { table: 'work_sessions',    column: 'round',         step: 'assigned state and time tracking' },
  { table: 'work_sessions',    column: 'assignment_id', step: 'assignment history' },
  { table: 'work_sessions',    column: 'ended_reason',  step: 'work session end reason' },
  { table: 'work_sessions',    column: 'hold_note',     step: 'hold reason' },
  { table: 'asset_assignments', column: null,           step: 'assignment history' },
  { table: 'asset_assignments', column: 'ended_status', step: 'assignment history' },
  { table: 'ip_allowlist',     column: null,            step: 'IP allowlist' },
  { table: 'ip_blocklist',     column: null,            step: 'IP blocklist' },
  { table: 'email_config',     column: null,            step: 'email configuration' },
  { table: 'users',            column: 'email_opt_out',  step: 'email configuration' },
  /* FOUR OF THESE WENT WHEN THE MANUAL P&L INPUTS DID. rate_cards,
     project_team_assignments, project_other_costs and pnl_snapshots backed the
     free-text price list, the typed team hours, the ad hoc cost lines and the
     margin trend, none of which the feature has any more. A deployment that
     still has those tables keeps them and its data; what changed is that
     /api/health no longer calls a deployment unhealthy for not having them. */
  { table: 'role_rates',       column: null,            step: 'profit and loss' },
  { table: 'project_billing',  column: null,            step: 'profit and loss' },
  { table: 'project_billing',  column: 'total_value',   step: 'profit and loss' },
  { table: 'users',            column: 'is_active',      step: 'user active flag' },
  { table: 'users',            column: 'deactivated_at', step: 'user active flag' },
  { table: 'work_schedule',    column: 'morning_start_min', step: 'break windows' },
  { table: 'work_schedule',    column: 'evening_start_min', step: 'break windows' },
  { table: 'categories',       column: null,            step: 'reference tables' },
  { table: 'project_categories', column: null,          step: 'reference tables' },
  { table: 'projects',         column: 'category',      step: 'project fields' },
  { table: 'projects',         column: 'start_date',    step: 'project fields' },
  { table: 'projects',         column: 'end_date',      step: 'project fields' },
  { table: 'milestone_types',  column: null,            step: 'reference tables' },
  { table: 'project_milestones', column: null,          step: 'project milestones' },
  { table: 'assets',           column: 'category',      step: 'asset category' },
  { table: 'users',            column: 'avatar',        step: 'profile photos' },
  { table: 'users',            column: 'avatar_mime',   step: 'profile photos' },
  { table: 'users',            column: 'tour_seen_at',  step: 'quick tour' },
  { table: 'activity_log',     column: null,            step: 'activity log' },
  { table: 'asset_thumbnails', column: null,            step: 'asset thumbnails' },
  { table: 'asset_thumbnails', column: 'source_url',   step: 'asset thumbnails' },
  { table: 'work_schedule',    column: null,            step: 'working hours' },
  { table: 'work_schedule',    column: 'day_start_min', step: 'working hours' },
  { table: 'notifications',    column: null,            step: 'notifications' },
  { table: 'branding',         column: null,            step: 'branding' },
  { table: 'branding',         column: 'logo',          step: 'branding' },
  // The studio's uploaded icon. Its own table, keyed; see src/favicon.js.
  { table: 'branding_assets',  column: null,            step: 'branding assets' },
  { table: 'chat_conversations', column: null,          step: 'chat' },
  { table: 'chat_members',       column: null,          step: 'chat' },
  { table: 'chat_messages',      column: null,          step: 'chat' },
  { table: 'chat_attachments',   column: null,          step: 'chat' },
  { table: 'chat_attachments',   column: 'expires_at',  step: 'chat' },
  /* The integration storage. Declared here at the same time the tables were
     added, rather than the next time somebody noticed — which is the lesson
     written at the top of this list: a schema the app needs but this list does
     not know about is a gap the one diagnostic built to name gaps cannot see,
     and /api/health reports "complete" the whole time.

     The columns named are the ones something will read by name and that an
     older copy of a table created by CREATE TABLE IF NOT EXISTS would not have.
     key_hash is the credential lookup; idempotency_key is the whole point of
     its table; seq is what makes the outbox ordered rather than merely a
     queue. */
  { table: 'integration_clients',  column: null,              step: 'integration tables' },
  { table: 'integration_clients',  column: 'key_hash',        step: 'integration tables' },
  { table: 'integration_clients',  column: 'allowed_actions', step: 'integration tables' },
  { table: 'integration_clients',  column: 'last_used_at',    step: 'integration tables' },
  { table: 'integration_requests', column: null,              step: 'integration tables' },
  { table: 'integration_requests', column: 'idempotency_key', step: 'integration tables' },
  { table: 'integration_requests', column: 'request_hash',    step: 'integration tables' },
  // Half of the primary key since 'integration idempotency scope'. Missing, the
  // key cannot be scoped per client and one caller replays another's response.
  { table: 'integration_requests', column: 'client_id',      step: 'integration tables' },
  // The reservation's own state. Missing, every claim reads as complete and the
  // exclusion the mechanism rests on is gone.
  { table: 'integration_requests', column: 'status',         step: 'integration idempotency reservation' },
  { table: 'integration_requests', column: 'updated_at',     step: 'integration idempotency reservation' },

  /* Game Feedback's storage. Declared here or /api/health reports "complete" on a
     database that has none of it — which is how four tables once went missing. */
  { table: 'handoffs',          column: null,             step: 'game feedback tables' },
  { table: 'handoffs',          column: 'status',         step: 'game feedback tables' },
  { table: 'handoff_assets',    column: null,             step: 'game feedback tables' },
  // The round a hand-off carries, and Dev & QA's verdict on it. Both read by name.
  { table: 'handoff_assets',    column: 'round',          step: 'game feedback tables' },
  { table: 'handoff_assets',    column: 'status',         step: 'game feedback tables' },
  { table: 'external_feedback', column: null,             step: 'game feedback tables' },
  { table: 'external_feedback', column: 'round',          step: 'game feedback tables' },
  /* The decline-restore pair. Missing, declining a game bug cannot put the asset
     back where it was, because neither value is recoverable afterwards. */
  { table: 'external_feedback', column: 'prev_status',    step: 'game feedback tables' },
  { table: 'external_feedback', column: 'prev_routed_to_id', step: 'game feedback tables' },
  { table: 'asset_ingame',      column: null,             step: 'game feedback tables' },
  /* The staleness guard. Missing, an out-of-order report about an older build
     overwrites a newer one and nothing says so. */
  { table: 'asset_ingame',      column: 'in_game_build_seq', step: 'game feedback tables' },
  { table: 'assets',            column: 'needs_tech_art', step: 'assets.needs_tech_art' },
  /* Which authority a gate action was taken on. Missing, the history cannot tell a
     round the project's team turned round from one an administrator pushed through. */
  /* The rotation overlap. Missing, a key cannot be rotated without an outage — the old
     one would stop working the instant the new one was issued. */
  { table: 'integration_clients', column: 'prev_key_hash',       step: 'integration key rotation' },
  { table: 'integration_clients', column: 'prev_key_expires_at', step: 'integration key rotation' },
  { table: 'asset_events',      column: 'acted_via',      step: 'asset_events.acted_via' },
  { table: 'integration_outbox',   column: null,              step: 'integration tables' },
  { table: 'integration_outbox',   column: 'seq',             step: 'integration tables' },
  { table: 'integration_outbox',   column: 'next_attempt_at', step: 'integration tables' },
  /* The integration's own address list. Declared in
     src/integration-ip-allowlist.js and installed by its own step, so a failure
     there is invisible to the columns-and-tables sweep above unless it is named
     here. Without these the gate cannot restrict anything and says so at
     startup, but /api/health should say it too. */
  { table: 'integration_ip_allowlist',       column: null, step: 'integration ip allowlist' },
  { table: 'integration_ip_allowlist_audit', column: null, step: 'integration ip allowlist' },

  /* LEAVE, IDLE, ONSIGHT AND VACATION MODE. None of these three tables is in
     sql/schema.sql — the 'leave and idle' step creates all of them, and adds
     each column of the later ones by its own ALTER. On shared hosting an ALTER
     is exactly what can be refused, and the failure mode is the one this list
     exists for: the app reads vacation_enabled by name, the column is not
     there, Settings → Leave answers 500, and /api/health says "complete".

     THE COLUMNS NAMED ONE BY ONE, not just the tables, because all three
     tables are created with CREATE TABLE IF NOT EXISTS: a studio that upgraded
     from Prompt 48 has leave_settings and user_day_status already, with none of
     what Prompt 55 and 56 added. The table being present is not the table
     being current — the same reason asset_events is in this list twice. */
  { table: 'leave_settings',   column: null,                        step: 'leave and idle' },
  { table: 'leave_settings',   column: 'enabled',                   step: 'leave and idle' },
  { table: 'leave_settings',   column: 'first_half_end_minutes',    step: 'leave and idle' },
  { table: 'leave_settings',   column: 'second_half_start_minutes', step: 'leave and idle' },
  { table: 'leave_settings',   column: 'vacation_enabled',          step: 'leave and idle' },
  { table: 'leave_settings',   column: 'vacation_require_approval', step: 'leave and idle' },
  { table: 'leave_settings',   column: 'vacation_min_notice_days',  step: 'leave and idle' },
  { table: 'leave_settings',   column: 'vacation_max_range_days',   step: 'leave and idle' },
  { table: 'leave_settings',   column: 'vacation_email_enabled',    step: 'leave and idle' },
  { table: 'leave_settings',   column: 'vacation_stop_timers',      step: 'leave and idle' },
  { table: 'timesheet_day_unlocks', column: 'closed_at',            step: 'timesheet day unlocks' },
  { table: 'history_settings',  column: 'submit_from_history',      step: 'history settings' },
  { table: 'user_day_status',  column: null,                        step: 'leave and idle' },
  { table: 'user_day_status',  column: 'client_id',                 step: 'leave and idle' },
  { table: 'user_day_status',  column: 'request_id',                step: 'leave and idle' },
  { table: 'leave_requests',   column: null,                        step: 'leave and idle' },
  { table: 'leave_requests',   column: 'ended_on',                  step: 'leave and idle' },

  /* TL ACTION. The sessions table is not in sql/schema.sql either — the 'tl
     action' step creates it and adds the two columns with an ALTER each. The
     failure this is here to name: the ALTER is refused, a lead ticks the box,
     the Add line form answers 500 and /api/health says "complete". */
  { table: 'tl_review_sessions', column: null,                step: 'tl action' },
  { table: 'tl_review_sessions', column: 'lead_user_id',      step: 'tl action' },
  { table: 'tl_review_sessions', column: 'started_at',        step: 'tl action' },
  { table: 'tl_review_sessions', column: 'ended_at',          step: 'tl action' },
  { table: 'tl_review_sessions', column: 'outcome',           step: 'tl action' },
  { table: 'timesheet_entries',  column: 'tl_action',         step: 'tl action' },
  { table: 'timesheet_settings', column: 'tl_action_enabled', step: 'tl action' },
  /* EDITING AN ASSET'S NAME. Neither table is in sql/schema.sql — the 'asset
     renaming' step creates both. The failure this is here to name: CREATE is
     refused on shared hosting, somebody presses Save in the rename modal, and
     the request answers 500 while /api/health says "complete". With the history
     table missing the rename is refused by the transaction rather than half
     done, which is the right failure; this is what says which step to re-run. */
  { table: 'asset_name_history', column: null,                step: 'asset renaming' },
  { table: 'asset_name_history', column: 'old_name',          step: 'asset renaming' },
  { table: 'asset_name_history', column: 'new_name',          step: 'asset renaming' },
  { table: 'asset_name_history', column: 'changed_by_user_id', step: 'asset renaming' },
  { table: 'asset_settings',     column: null,                step: 'asset renaming' },
  { table: 'asset_settings',     column: 'rename_enabled',    step: 'asset renaming' },
  /* THE EXACT-HOURS RULE. Both columns, because the feature needs both and a
     deployment with one is a deployment where the rule either applies to every
     day ever filed or to none. The failure this names: the ALTER is refused,
     the Super Admin turns the switch on, and nothing happens — the settings
     save falls back to the narrower statement and the rule stays off, silently.
     With this in the list /api/health says which step to re-run. */
  { table: 'timesheet_settings', column: 'hours_rule_enabled', step: 'timesheet settings' },
  { table: 'timesheet_settings', column: 'hours_rule_from',    step: 'timesheet settings' },
  /* WHICH DASHBOARD TAB A CATEGORY'S ASSETS APPEAR UNDER. Listed because a copy
     without it does not fail — src/reference-data.js reads a missing discipline
     as Art, which is the old type-only behaviour — so the Animation tab would
     quietly stay empty for a studio whose migration half-ran, with nothing on
     the screen or in the log to say why. /api/health names the step instead. */
  { table: 'categories',         column: 'discipline',        step: 'asset category disciplines' },
  /* WHERE A PERSON'S DAY STARTED, for the personal daily stop (Prompt 92).
     Listed because a copy without it DOES fail, and fails on the ordinary path:
     every timer start writes the day's anchor, so a half-run migration turns
     Accept and Start into a database error for everybody. The settings table
     beside it degrades quietly — daily-stop-settings reads a missing table as
     the shipped default, which is off — so it is listed for the other reason:
     a Super Admin would turn the stop on, see it saved, and watch nothing
     happen. */
  { table: 'user_day_anchors',    column: null, step: 'daily stop' },
  { table: 'daily_stop_settings', column: null, step: 'daily stop' },
];

// Two queries for the whole check, rather than one per column.
async function missing(db) {
  const { rows: tables } = await db.query(
    'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()'
  );
  const have = new Set(tables.map((r) => String(r.t).toLowerCase()));

  const { rows: columns } = await db.query(
    'SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()'
  );
  const haveColumn = new Set(columns.map((r) => `${String(r.t).toLowerCase()}.${String(r.c).toLowerCase()}`));

  const gaps = [];
  for (const need of REQUIRED) {
    if (!have.has(need.table)) {
      // Report the table once, not once per column it is missing.
      if (!gaps.some((g) => g.name === need.table)) {
        gaps.push({ name: need.table, kind: 'table', step: need.step });
      }
      continue;
    }
    if (need.column && !haveColumn.has(`${need.table}.${need.column}`)) {
      gaps.push({ name: `${need.table}.${need.column}`, kind: 'column', step: need.step });
    }
  }
  return gaps;
}

// A CHECK constraint's text, in a form the same string test works on
// everywhere.
//
// MySQL 8 renders string literals in CHECK_CLAUSE with a charset introducer and
// backslash-escaped quotes:
//
//   (`status` in (_utf8mb4\'not_started\',_utf8mb4\'assigned\'))
//
// MariaDB renders the identical constraint as:
//
//   `status` in ('not_started','assigned')
//
// So a test for "'not_started'" matches on MariaDB and finds nothing on
// MySQL 8 — the closing quote is preceded by a backslash. That is how an
// auto-named constraint, assets_chk_2, survived a repair that searched by
// clause precisely so that its name would not matter, and went on rejecting
// every write that set a status of 'assigned'. Verified against MariaDB here
// and against the MySQL 8 rendering in the tests.
function normalizeCheckClause(clause) {
  return String(clause || '')
    .replace(/\\(['"])/g, '$1')
    .replace(/_(?:utf8mb4|utf8mb3|utf8|latin1|binary|ascii)(?=')/gi, '');
}

// Constraints, which columns and tables do not cover.
//
// The gap that let a broken deployment report itself healthy: every table and
// column was present, so this said "complete", while the status CHECK
// constraint still refused 'assigned' and both of the studio's commonest
// writes — create an asset with an assignee, assign an existing one — failed.
// A constraint is part of the schema this build needs, so it is checked here.
const CONSTRAINTS = [
  {
    // Matched by what it constrains, not by what it is called. A database whose
    // status CHECK lives under a different name — an older schema, a table
    // recreated by a hosting panel's import — kept a narrow constraint that
    // still rejected 'assigned' while a second, correct chk_assets_status sat
    // beside it. Both are enforced. Keying this check on the name meant health
    // read the good one and reported ok, on a deployment where creating an
    // asset with an assignee failed every time.
    identifies: (clause) => /\bstatus\b/i.test(clause) && clause.includes("'not_started'"),
    describe: 'the assets status constraint',
    mustAllow: 'assigned',
    step: 'assigned state and time tracking',
    breaks: 'assigning an asset, and creating one with an assignee',
  },
];

async function staleConstraints(db) {
  // Destructured after the catch, not in it: `const { rows } = null` throws
  // before any guard can run.
  const result = await db.query(
    `SELECT CONSTRAINT_NAME AS n, CHECK_CLAUSE AS c FROM information_schema.CHECK_CONSTRAINTS
      WHERE CONSTRAINT_SCHEMA = DATABASE()`
  ).catch(() => null);
  // Unreadable is not the same as wrong: report nothing rather than a false
  // alarm on a database that does not expose its constraints.
  if (!result || !result.rows) return [];
  const { rows } = result;

  const found = [];
  for (const need of CONSTRAINTS) {
    for (const row of rows) {
      const clause = normalizeCheckClause(row.c);
      if (!need.identifies(clause)) continue;
      if (clause.includes(`'${need.mustAllow}'`)) continue;
      found.push({
        name: String(row.n),
        kind: 'constraint',
        step: need.step,
        detail: `${need.describe} does not allow "${need.mustAllow}" — breaks ${need.breaks}`,
      });
    }
  }
  return found;
}

// Everything this build needs and does not have: tables, columns, constraints.
/* Tables whose collation disagrees with the rest of the schema.
 *
 * Not a missing piece, but it fails the same way and for the same reason — a
 * deployment whose schema is not what this build assumes. Any query comparing
 * a string column across two such tables dies with
 *
 *   Illegal mix of collations (utf8mb4_0900_ai_ci,IMPLICIT)
 *   and (utf8mb4_unicode_ci,IMPLICIT) for operation '='
 *
 * and, less visibly, a foreign key cannot be created across the boundary at
 * all — so the schema quietly does not get constraints it asked for. The
 * startup migration converts these; this is what says so when it could not.
 */
async function mixedCollations(db) {
  const { rows: anchor } = await db.query(
    `SELECT TABLE_COLLATION AS c FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'`
  );
  const want = anchor.length ? anchor[0].c : null;
  if (!want || !/^utf8mb4_/i.test(want)) return [];

  const { rows } = await db.query(
    `SELECT TABLE_NAME AS t, TABLE_COLLATION AS c FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'
        AND TABLE_COLLATION IS NOT NULL AND TABLE_COLLATION <> $1
      ORDER BY TABLE_NAME`,
    [want]
  );
  return rows.map((r) => ({
    name: r.t,
    kind: 'collation',
    step: 'collation alignment',
    detail: `is ${r.c}, the rest of the schema is ${want}; joins against it fail`,
  }));
}

async function gaps(db) {
  const [columns, constraints, collations] = await Promise.all([
    missing(db), staleConstraints(db), mixedCollations(db).catch(() => []),
  ]);
  return [...columns, ...constraints, ...collations];
}

module.exports = { REQUIRED, CONSTRAINTS, missing, staleConstraints, mixedCollations, gaps, normalizeCheckClause };
