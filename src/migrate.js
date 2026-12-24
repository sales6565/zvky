const { v4: uuid } = require('uuid');
const { roleKeys, roleDef } = require('./roles');
const { capabilitiesForTier } = require('./role-tiers');
const referenceData = require('./reference-data');
const ipAllowlist = require('./ip-allowlist');
const ipBlocklist = require('./ip-blocklist');
const emailConfig = require('./email-config');
const pnl = require('./pnl');
const { applyTableOptions } = require('./db-collation');
const reporting = require('./reporting');
const catalog = require('./permission-catalog');
const rolePermissions = require('./role-permissions');
const roleGroups = require('./role-groups');
const emailOutbox = require('./email-outbox');
const defaults = require('./reference-defaults');
const branding = require('./branding');
const workSchedule = require('./work-schedule');
const recordingHours = require('./recording-hours');
const chatSettings = require('./chat-settings');
const timesheetSettings = require('./timesheet-settings');
const reminderSettings = require('./reminder-settings');
const holidays = require('./holidays');
const integrationIpAllowlist = require('./integration-ip-allowlist');
const workLog = require('./work-log');
const { normalizeCheckClause } = require('./schema-check');

// Small, idempotent schema repairs applied at startup.
//
// A database created from an earlier version of this app constrains users.role
// to the six roles that existed then. Those constraints are invisible until
// someone adds an Art Director, at which point the insert fails with
// ER_CHECK_CONSTRAINT_VIOLATED and the studio cannot staff itself. The database
// may well be on a managed host with no console to fix it by hand, so fix it
// here instead of documenting a manual step nobody can perform.
//
// Everything below checks the current state first and does nothing when the
// schema is already right, so it is safe on every boot.

// Constraints on `users` whose expression mentions the role column.
// MariaDB exposes TABLE_NAME on CHECK_CONSTRAINTS; MySQL 8 does not, so join
// through TABLE_CONSTRAINTS, which both provide.
async function roleCheckConstraints(db) {
  const { rows } = await db.query(
    `SELECT cc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS clause
       FROM information_schema.CHECK_CONSTRAINTS cc
       JOIN information_schema.TABLE_CONSTRAINTS tc
         ON tc.CONSTRAINT_NAME   = cc.CONSTRAINT_NAME
        AND tc.CONSTRAINT_SCHEMA = cc.CONSTRAINT_SCHEMA
      WHERE tc.TABLE_NAME = 'users'
        AND tc.CONSTRAINT_TYPE = 'CHECK'
        AND tc.CONSTRAINT_SCHEMA = DATABASE()`
  );
  return rows.filter((r) => /\brole\b/i.test(r.clause || ''))
    .map((r) => ({ ...r, clause: normalizeCheckClause(r.clause) }));
}

// A constraint is stale when it does not name every designation the app can
// currently assign — enumerating them is the only thing these constraints do.
function isStale(clause) {
  return roleKeys().some((key) => !clause.includes(`'${key}'`));
}

async function dropConstraint(db, name) {
  try {
    await db.query(`ALTER TABLE users DROP CHECK \`${name}\``); // MySQL 8
  } catch (err) {
    await db.query(`ALTER TABLE users DROP CONSTRAINT \`${name}\``); // MariaDB
  }
}

// The old column was TEXT; the designation keys are longer than some early
// VARCHAR sizings. Widen rather than assume.
async function widenRoleColumn(db, log) {
  const { rows } = await db.query(
    `SELECT DATA_TYPE AS type, CHARACTER_MAXIMUM_LENGTH AS len
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'role'`
  );
  if (!rows.length) return;
  const { type, len } = rows[0];
  const longest = Math.max(...roleKeys().map((k) => k.length));
  if (String(type).toLowerCase() === 'varchar' && Number(len) >= longest) return;
  await db.query('ALTER TABLE users MODIFY `role` VARCHAR(64) NOT NULL');
  log(`Schema: widened users.role to VARCHAR(64) (was ${type}${len ? `(${len})` : ''}).`);
}

// Databases created before password changes were possible have no column to
// record them in. Without it every token stays valid after a password change.
async function ensurePasswordChangedAt(db, log) {
  const { rows } = await db.query(
    `SELECT 1 AS present FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
        AND COLUMN_NAME = 'password_changed_at'`
  );
  if (rows.length) return;
  await db.query('ALTER TABLE users ADD COLUMN password_changed_at BIGINT UNSIGNED NULL');
  log('Schema: added users.password_changed_at, so a password change can sign out other devices.');
}


// Asset types and priorities are managed in Settings now, so the CHECK
// constraints enumerating the old fixed values would reject anything added.
// Same reasoning as the role constraint above, and the same treatment.
async function dropValueConstraints(db, log) {
  for (const column of ['type', 'priority']) {
    const { rows } = await db.query(
      `SELECT cc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS clause
         FROM information_schema.CHECK_CONSTRAINTS cc
         JOIN information_schema.TABLE_CONSTRAINTS tc
           ON tc.CONSTRAINT_NAME   = cc.CONSTRAINT_NAME
          AND tc.CONSTRAINT_SCHEMA = cc.CONSTRAINT_SCHEMA
        WHERE tc.TABLE_NAME = 'assets'
          AND tc.CONSTRAINT_TYPE = 'CHECK'
          AND tc.CONSTRAINT_SCHEMA = DATABASE()`
    );
    for (const constraint of rows) {
      // Only the one enumerating this column's values; `status` keeps its own.
      const clause = normalizeCheckClause(constraint.clause);
      if (!new RegExp(`\\b${column}\\b`, 'i').test(clause)) continue;
      if (/status/i.test(clause)) continue;
      try {
        await db.query(`ALTER TABLE assets DROP CHECK \`${constraint.name}\``);
      } catch {
        await db.query(`ALTER TABLE assets DROP CONSTRAINT \`${constraint.name}\``);
      }
      log(
        `Schema: dropped CHECK constraint "${constraint.name}" on assets.${column} — ` +
        `those values are managed in Settings now and validated against the reference tables.`
      );
    }
  }
}

// The reference tables, for databases created before they existed.
const REFERENCE_TABLES = {
  asset_types: `CREATE TABLE IF NOT EXISTS asset_types (
      id CHAR(36) NOT NULL PRIMARY KEY,
      \`key\` VARCHAR(64) NOT NULL,
      label VARCHAR(100) NOT NULL,
      code_prefix VARCHAR(8) NOT NULL,
      color VARCHAR(16) NULL,
      position INT NOT NULL DEFAULT 0,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      is_system TINYINT(1) NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_asset_types_key (\`key\`),
      UNIQUE KEY uq_asset_types_prefix (code_prefix)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  priorities: `CREATE TABLE IF NOT EXISTS priorities (
      id CHAR(36) NOT NULL PRIMARY KEY,
      \`key\` VARCHAR(64) NOT NULL,
      label VARCHAR(100) NOT NULL,
      color VARCHAR(16) NULL,
      position INT NOT NULL DEFAULT 0,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      is_system TINYINT(1) NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_priorities_key (\`key\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  categories: `CREATE TABLE IF NOT EXISTS categories (
      id CHAR(36) NOT NULL PRIMARY KEY,
      \`key\` VARCHAR(64) NOT NULL,
      label VARCHAR(100) NOT NULL,
      color VARCHAR(16) NULL,
      position INT NOT NULL DEFAULT 0,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      is_system TINYINT(1) NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_categories_key (\`key\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  /* The projects' own category list, deliberately a SEPARATE table from
     `categories` above rather than a second use of it.
     
     A project's category answers "what kind of work is this" — a slot game, a
     pitch, a co-development — and an asset's answers "what kind of thing is
     this" — a character, an environment. Sharing one list would put both
     vocabularies in both dropdowns and make each of them wrong, and there is no
     way back from that once a studio has filled it in. Two tables, two
     permissions, no crossover. */
  project_categories: `CREATE TABLE IF NOT EXISTS project_categories (
      id CHAR(36) NOT NULL PRIMARY KEY,
      \`key\` VARCHAR(64) NOT NULL,
      label VARCHAR(100) NOT NULL,
      color VARCHAR(16) NULL,
      position INT NOT NULL DEFAULT 0,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      is_system TINYINT(1) NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_project_categories_key (\`key\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  milestone_types: `CREATE TABLE IF NOT EXISTS milestone_types (
      id CHAR(36) NOT NULL PRIMARY KEY,
      \`key\` VARCHAR(64) NOT NULL,
      label VARCHAR(100) NOT NULL,
      color VARCHAR(16) NULL,
      position INT NOT NULL DEFAULT 0,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      is_system TINYINT(1) NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_milestone_types_key (\`key\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  /* The Time Sheet's non-project category list.
     
     Same shape as the three plain lists above it, and created by the same loop,
     so a deployment that has never seen this table gets it on the next start.
     The KEY column is what timesheet_entries.non_project already holds — those
     lines were written against a hardcoded array using the same five keys, so
     this table adopts them rather than migrating anything. */
  timesheet_categories: `CREATE TABLE IF NOT EXISTS timesheet_categories (
      id CHAR(36) NOT NULL PRIMARY KEY,
      \`key\` VARCHAR(64) NOT NULL,
      label VARCHAR(100) NOT NULL,
      color VARCHAR(16) NULL,
      position INT NOT NULL DEFAULT 0,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      is_system TINYINT(1) NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_timesheet_categories_key (\`key\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  /* THE SECOND DROPDOWN'S OPTIONS, per non-project category.
     
     One generic table, not three: a category with rows here gets a second
     dropdown on the Add line form, and a category without them does not.
     Seeded with the studio's three lists; attaching options to Leave later is
     three rows in Settings and no code.
     
     TWO UNIQUE KEYS, both scoped to the parent. The key one is what makes
     "idle" and "training" able to hold an option with the same name; the LABEL
     one is the case-insensitive duplicate check the brief asks for, and it is
     case-insensitive for free — utf8mb4_general_ci is this schema's collation,
     so "Left Early" and "left early" are one value to the index. The
     application refuses the duplicate first, with a sentence; this is the
     second line of defence if two admins save at once.
     
     created_by is nullable because the seeded rows were created by the
     migration and not by a person. */
  timesheet_sub_options: `CREATE TABLE IF NOT EXISTS timesheet_sub_options (
      id CHAR(36) NOT NULL PRIMARY KEY,
      parent_key VARCHAR(64) NOT NULL,
      \`key\` VARCHAR(96) NOT NULL,
      label VARCHAR(100) NOT NULL,
      position INT NOT NULL DEFAULT 0,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      is_system TINYINT(1) NOT NULL DEFAULT 0,
      created_by CHAR(36) NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_tso_parent_key (parent_key, \`key\`),
      UNIQUE KEY uq_tso_parent_label (parent_key, label),
      KEY idx_tso_parent (parent_key, position)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  roles: `CREATE TABLE IF NOT EXISTS roles (
      id CHAR(36) NOT NULL PRIMARY KEY,
      \`key\` VARCHAR(64) NOT NULL,
      label VARCHAR(150) NOT NULL,
      group_name VARCHAR(100) NOT NULL,
      tier VARCHAR(32) NOT NULL,
      color VARCHAR(16) NULL,
      position INT NOT NULL DEFAULT 0,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      is_system TINYINT(1) NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_roles_key (\`key\`),
      KEY idx_roles_tier (tier)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
};

// Fill a reference table from the values the app used to hold in code. Only
// ever inserts what is missing, so it is safe on every start and never
// overwrites something edited in Settings.
async function seedReferenceTable(db, table, rows, toValues, log) {
  const { rows: existing } = await db.query(`SELECT \`key\` FROM ${table}`);
  const present = new Set(existing.map((r) => r.key));
  const missing = rows.filter((r) => !present.has(r.key));
  if (!missing.length) return;

  for (const row of missing) {
    const { columns, values } = toValues(row);
    const placeholders = columns.map((_, i) => `$${i + 1}`).join(',');
    await db.query(
      `INSERT INTO ${table} (${columns.join(',')}) VALUES (${placeholders})`,
      values
    );
  }
  log(`Schema: seeded ${missing.length} ${table.replace('_', ' ')} into the new reference table.`);
}

// The org-chart column and the contributor project link, for databases created
// before they existed.
async function ensureReportingAndMembership(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'reports_to_id'`
  );
  if (!rows.length) {
    await db.query('ALTER TABLE users ADD COLUMN reports_to_id CHAR(36) NULL AFTER team_lead_id');
    await db.query('ALTER TABLE users ADD KEY idx_users_reports_to (reports_to_id)');
    try {
      await db.query(
        'ALTER TABLE users ADD CONSTRAINT fk_users_reports_to FOREIGN KEY (reports_to_id) REFERENCES users(id) ON DELETE SET NULL'
      );
    } catch (err) {
      // The column is what matters; a database that refuses the constraint
      // still works, and saying so beats failing the whole migration.
      log(`Schema: reports_to_id added, but its foreign key was refused — ${err.sqlMessage || err.message}`);
    }
    log('Schema: added users.reports_to_id for the reporting hierarchy.');
  }

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS project_members (
      project_id CHAR(36) NOT NULL,
      user_id    CHAR(36) NOT NULL,
      PRIMARY KEY (project_id, user_id),
      KEY idx_pm_user (user_id),
      CONSTRAINT fk_pm_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      CONSTRAINT fk_pm_user    FOREIGN KEY (user_id)    REFERENCES users(id)    ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  // Nobody at the top of the hierarchy reports to anyone. Clear anything a
  // database already holds for them, so the rule is true of the data and not
  // only of the form.
  const { rows: cleared } = await db.query(
    'SELECT id, `role` FROM users WHERE reports_to_id IS NOT NULL'
  );
  const top = cleared.filter((u) => reporting.isTopOfHierarchy(u.role));
  for (const user of top) {
    await db.query('UPDATE users SET reports_to_id = NULL WHERE id = $1', [user.id]);
  }
  if (top.length) log(`Schema: cleared the reporting line on ${top.length} account(s) at the top of the hierarchy.`);
}

// A whole project put in front of the Creative Director. Its own table, not a
// status on assets — see sql/schema.sql for why. The notifications table also
// gains a project_id, so a request can point at something that is not an asset.
async function ensureProjectReviews(db, log) {
  const { rows: table } = await db.query(
    `SELECT TABLE_NAME AS n FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'project_review_requests'`
  );
  if (!table.length) {
    await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS project_review_requests (
        id           CHAR(36)      NOT NULL PRIMARY KEY,
        client_id    CHAR(36)      NOT NULL,
        project_id   CHAR(36)      NOT NULL,
        link         VARCHAR(2048) NOT NULL,
        description  TEXT          NULL,
        submitted_by CHAR(36)      NULL,
        submitter_email VARCHAR(191) NULL,
        status       VARCHAR(32)   NOT NULL DEFAULT 'pending',
        feedback     TEXT          NULL,
        reviewed_by  CHAR(36)      NULL,
        reviewer_email VARCHAR(191) NULL,
        reviewed_at  DATETIME      NULL,
        created_at   DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_prr_status (status, created_at),
        KEY idx_prr_project (project_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
    /* Tolerantly, like the notifications keys: a deployment whose user cannot
       create constraints must still get a working table. */
    const fk = async (sql) => { await db.query(sql).catch(() => {}); };
    await fk('ALTER TABLE project_review_requests ADD CONSTRAINT fk_prr_client '
      + 'FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE');
    await fk('ALTER TABLE project_review_requests ADD CONSTRAINT fk_prr_project '
      + 'FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE');
    await fk('ALTER TABLE project_review_requests ADD CONSTRAINT fk_prr_submitter '
      + 'FOREIGN KEY (submitted_by) REFERENCES users(id) ON DELETE SET NULL');
    await fk('ALTER TABLE project_review_requests ADD CONSTRAINT fk_prr_reviewer '
      + 'FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL');
    log('Schema: added project_review_requests.');
  }
  /* Everything below runs whether or not the table was just created, so a
     deployment that got the first version of it picks up the rest. */

  /* The Creative Director's written answer, added after the table shipped with
     only a pending/reviewed flag on it. The status column is widened at the
     same time: 'approved_for_client' does not fit VARCHAR(16). */
  const { rows: fb } = await db.query(
    `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'project_review_requests'
        AND COLUMN_NAME = 'feedback'`
  );
  if (!fb.length) {
    await db.query('ALTER TABLE project_review_requests ADD COLUMN feedback TEXT NULL AFTER status')
      .catch(() => {});
    log('Schema: added project_review_requests.feedback.');
  }
  await db.query("ALTER TABLE project_review_requests MODIFY `status` VARCHAR(32) NOT NULL DEFAULT 'pending'")
    .catch(() => {});

  /* Production's "I have dealt with this". Added after the two decisions
     shipped, so a database that has them picks these up without intervention. */
  const { rows: closed } = await db.query(
    `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'project_review_requests'
        AND COLUMN_NAME = 'closed_at'`
  );
  if (!closed.length) {
    for (const sql of [
      'ALTER TABLE project_review_requests ADD COLUMN closed_by CHAR(36) NULL AFTER reviewed_at',
      'ALTER TABLE project_review_requests ADD COLUMN closer_email VARCHAR(191) NULL AFTER closed_by',
      'ALTER TABLE project_review_requests ADD COLUMN closed_at DATETIME NULL AFTER closer_email',
    ]) await db.query(sql).catch(() => {});
    log('Schema: added project_review_requests.closed_at and who closed it.');
  }

  /* The submitter's own acknowledgement, added after the close step shipped.
     Checked on its own probe, so a deployment that has one and not the other
     picks up whichever it is missing. */
  const { rows: acked } = await db.query(
    `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'project_review_requests'
        AND COLUMN_NAME = 'acknowledged_at'`
  );
  if (!acked.length) {
    for (const sql of [
      'ALTER TABLE project_review_requests ADD COLUMN acknowledged_by CHAR(36) NULL AFTER closed_at',
      'ALTER TABLE project_review_requests ADD COLUMN acknowledger_email VARCHAR(191) NULL AFTER acknowledged_by',
      'ALTER TABLE project_review_requests ADD COLUMN acknowledged_at DATETIME NULL AFTER acknowledger_email',
    ]) await db.query(sql).catch(() => {});
    log('Schema: added project_review_requests.acknowledged_at and who acknowledged it.');
  }

  const { rows: column } = await db.query(
    `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'notifications' AND COLUMN_NAME = 'project_id'`
  );
  if (!column.length) {
    await db.query('ALTER TABLE notifications ADD COLUMN project_id CHAR(36) NULL AFTER asset_id');
    await db.query('ALTER TABLE notifications ADD KEY idx_notifications_project (project_id)')
      .catch(() => {});
    log('Schema: added notifications.project_id.');
  }

  /* Which conversation a mention happened in.
   *
   * A third "what is this about" column beside asset_id and project_id, and for
   * the same reason both of those exist: the sentence in the bell is BUILT ON
   * READ from ids, never stored, so a group renamed after somebody was tagged
   * in it says the new name. Nothing else would.
   *
   * No foreign key. The other two have one; this deliberately does not, because
   * chat lives behind a table that a deployment may not have — the chat feature
   * arrived later than notifications and ensureChat() runs after this. A
   * constraint would turn "no chat tables yet" into a failed migration. The
   * join that reads it is a LEFT JOIN and copes with a dangling id by saying
   * "a conversation", which is the same thing the asset join does. */
  const { rows: convo } = await db.query(
    `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'notifications' AND COLUMN_NAME = 'conversation_id'`
  );
  if (!convo.length) {
    await db.query('ALTER TABLE notifications ADD COLUMN conversation_id CHAR(36) NULL AFTER project_id');
    await db.query('ALTER TABLE notifications ADD KEY idx_notifications_conversation (conversation_id)')
      .catch(() => {});
    log('Schema: added notifications.conversation_id.');
  }
}

// Bulk actions, added after the event log already existed: the batch record
// itself, and the column on each event pointing back at it.
async function ensureEventBatches(db, log) {
  const { rows: table } = await db.query(
    `SELECT TABLE_NAME AS n FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'asset_event_batches'`
  );
  if (!table.length) {
    await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS asset_event_batches (
        id          CHAR(36)     NOT NULL PRIMARY KEY,
        action      VARCHAR(32)  NOT NULL,
        actor_id    CHAR(36)     NULL,
        actor_email VARCHAR(191) NULL,
        requested   INT          NOT NULL DEFAULT 0,
        succeeded   INT          NOT NULL DEFAULT 0,
        created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_batches_actor (actor_id, created_at),
        CONSTRAINT fk_batches_actor FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
    log('Schema: added asset_event_batches for bulk actions.');
  }

  const { rows: column } = await db.query(
    `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'asset_events' AND COLUMN_NAME = 'batch_id'`
  );
  if (!column.length) {
    await db.query('ALTER TABLE asset_events ADD COLUMN batch_id CHAR(36) NULL AFTER routed_to_id');
    await db.query('ALTER TABLE asset_events ADD KEY idx_events_batch (batch_id)');
    log('Schema: added asset_events.batch_id.');
  }
}

// The people answerable for a project's look, added after the project form
// already had its two membership lists. Its own table, following the shape the
// other two set, rather than a column on projects: the field holds up to two
// user ids and a join table is what the rest of the app already reads.
async function ensureProjectSupervision(db, log) {
  const { rows } = await db.query(
    `SELECT TABLE_NAME AS n FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'project_supervision'`
  );
  if (rows.length) return;
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS project_supervision (
      project_id CHAR(36) NOT NULL,
      user_id    CHAR(36) NOT NULL,
      PRIMARY KEY (project_id, user_id),
      KEY idx_ps_user (user_id),
      CONSTRAINT fk_ps_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      CONSTRAINT fk_ps_user    FOREIGN KEY (user_id)    REFERENCES users(id)    ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
  log('Schema: added project_supervision for supervision and creative direction.');
}

// The review pipeline's columns, for databases created before it was a state
// machine: where an asset is routed, what a submission links to, and the event
// log behind the asset detail view.
async function ensureReviewWorkflow(db, log) {
  const column = async (table, name) => {
    const { rows } = await db.query(
      `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = $1 AND COLUMN_NAME = $2`,
      [table, name]
    );
    return rows.length > 0;
  };

  if (!(await column('assets', 'routed_to_id'))) {
    await db.query('ALTER TABLE assets ADD COLUMN routed_to_id CHAR(36) NULL AFTER assignee_id');
    await db.query('ALTER TABLE assets ADD KEY idx_assets_routed (routed_to_id)');
    try {
      await db.query('ALTER TABLE assets ADD CONSTRAINT fk_assets_routed FOREIGN KEY (routed_to_id) REFERENCES users(id) ON DELETE SET NULL');
    } catch (err) {
      log(`Schema: assets.routed_to_id added, but its foreign key was refused — ${err.sqlMessage || err.message}`);
    }
    // Everything mid-flight sits where the pipeline says it should.
    await db.query(
      `UPDATE assets SET routed_to_id = assignee_id
        WHERE routed_to_id IS NULL
          AND status IN ('in_progress','tl_changes_requested')`
    );
    log('Schema: added assets.routed_to_id so the pipeline can say whose desk an asset is on.');
  }

  // Checked separately for the same reason as tasks.created_by above: two
  // columns behind one probe cannot recover from a half-applied run.
  if (!(await column('asset_versions', 'description'))) {
    await db.query('ALTER TABLE asset_versions ADD COLUMN description TEXT NULL');
  }
  if (!(await column('asset_versions', 'link'))) {
    await db.query('ALTER TABLE asset_versions ADD COLUMN link VARCHAR(2048) NULL AFTER stage');
    log('Schema: submissions now carry a link and a description.');
  }
  // A submission is a link now, so the file columns have to allow their absence.
  // Rows already holding a file keep it.
  for (const col of [['file_name', 'VARCHAR(255)'], ['file_path', 'VARCHAR(255)']]) {
    const { rows } = await db.query(
      `SELECT IS_NULLABLE AS nullable FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'asset_versions' AND COLUMN_NAME = $1`,
      [col[0]]
    );
    if (rows.length && rows[0].nullable === 'NO') {
      await db.query(`ALTER TABLE asset_versions MODIFY \`${col[0]}\` ${col[1]} NULL`);
    }
  }

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS asset_events (
      id           CHAR(36)     NOT NULL PRIMARY KEY,
      seq          BIGINT       NOT NULL AUTO_INCREMENT UNIQUE,
      asset_id     CHAR(36)     NOT NULL,
      action       VARCHAR(32)  NOT NULL,
      from_status  VARCHAR(32)  NULL,
      to_status    VARCHAR(32)  NOT NULL,
      actor_id     CHAR(36)     NULL,
      actor_email  VARCHAR(191) NULL,
      note         TEXT         NULL,
      version_id   CHAR(36)     NULL,
      routed_to_id CHAR(36)     NULL,
      created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_events_asset (asset_id, seq)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  // CREATE TABLE IF NOT EXISTS does nothing to a table that is already there —
  // including one from a version of this app that had fewer columns. So a
  // database carrying an older asset_events kept it, and every write to the
  // history failed on the missing column. That failure landed *after* the asset
  // itself had been updated, so reassigning an asset changed the row and then
  // answered 500: the studio was told the change had failed, over a change that
  // had happened. Patch the columns individually, each behind its own probe.
  for (const [name, definition] of [
    ['from_status',  'VARCHAR(32) NULL'],
    ['to_status',    "VARCHAR(32) NOT NULL DEFAULT ''"],
    ['actor_id',     'CHAR(36) NULL'],
    ['actor_email',  'VARCHAR(191) NULL'],
    ['note',         'TEXT NULL'],
    ['version_id',   'CHAR(36) NULL'],
    ['routed_to_id', 'CHAR(36) NULL'],
    ['created_at',   'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP'],
  ]) {
    if (await column('asset_events', name)) continue;
    await db.query(`ALTER TABLE asset_events ADD COLUMN \`${name}\` ${definition}`);
    log(`Schema: added asset_events.${name} — without it, recording a reassignment failed`);
    log('         after the asset had already been updated.');
  }
}

// Roles whose access level changed after they were already seeded.
//
// seedReferenceTable only inserts what is missing, so a role that already
// exists keeps whatever tier it was created with — which is right for anything
// a Super Admin has edited, and wrong for a deliberate change like this one.
// Applied only where the tier is still the value it was seeded with, so a
// studio that has since moved a role somewhere else is left alone.
const RETIERED_ROLES = [
  { key: 'account_manager_marketing', from: 'staff', to: 'full_access' },
];

async function ensureRoleTiers(db, log) {
  for (const { key, from, to } of RETIERED_ROLES) {
    const { rows } = await db.query('SELECT tier FROM roles WHERE `key` = $1', [key]);
    if (!rows.length || rows[0].tier !== from) continue;
    await db.query('UPDATE roles SET tier = $1 WHERE `key` = $2 AND tier = $3', [to, key, from]);
    log(`Schema: "${key}" moved from the ${from} tier to ${to}.`);
  }
}

/* ROLE GROUPS: the additive layer, and the three tables it needs.
 *
 * IDEMPOTENT, like every step in this file: CREATE TABLE IF NOT EXISTS, and a
 * sweep that only ever deletes rows pointing at things that no longer exist. It
 * seeds NOTHING — no default groups, no memberships — because the hard
 * constraint on the feature is that no role's permissions change until somebody
 * deliberately makes a group. A studio that upgrades and never opens the screen
 * has three empty tables and identical access.
 *
 * THE FOREIGN KEYS ARE THE CLEAN-UP. Members and grants both cascade from
 * role_groups, so deleting a group cannot leave an orphan — that is a property
 * of the schema rather than of a function remembering to tidy up.
 *
 * ROLES HAVE NO FOREIGN KEY, and that is not an oversight: a designation lives
 * in reference data that is loaded into memory, and role_permissions has never
 * had one either. src/role-groups.js forgetRole() is called when a designation
 * is deleted; the sweep below is for installs that deleted one before this
 * existed, and it is guarded — with no roles loaded it does nothing rather than
 * reading an empty list as "every membership is an orphan".
 */
async function ensureRoleGroupTables(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS role_groups (
      id               CHAR(36)     NOT NULL PRIMARY KEY,
      name             VARCHAR(80)  NOT NULL,
      kind             VARCHAR(16)  NOT NULL DEFAULT 'custom',
      description      VARCHAR(300) NULL,
      created_by_email VARCHAR(191) NULL,
      created_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_role_groups_name (name),
      KEY idx_role_groups_kind (kind)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS role_group_members (
      group_id       CHAR(36)     NOT NULL,
      role_key       VARCHAR(64)  NOT NULL,
      added_by_email VARCHAR(191) NULL,
      added_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (group_id, role_key),
      KEY idx_role_group_members_role (role_key),
      CONSTRAINT fk_rgm_group FOREIGN KEY (group_id) REFERENCES role_groups(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  /* THE USERS IN A GROUP, beside the roles — Prompt 73.
   *
   * ADDITIVE IN EVERY SENSE. A new table, seeded with nothing, so an install
   * that upgrades and never opens the screen has one more empty table and
   * identical access for everybody. A group with no direct members resolves
   * exactly as it did before this existed.
   *
   * TWO FOREIGN KEYS, AND THEY ARE THE CLEAN-UP — the same property the three
   * tables around this one rely on. Deleting a group takes its direct members
   * with it; deleting a USER takes their memberships with it, which is what
   * makes "a deleted user leaves no rows" true of the schema rather than of
   * some route remembering to tidy up. DELETE FROM users is how an account is
   * removed in src/routes/users.js and it names no other table.
   *
   * THERE IS A FOREIGN KEY HERE AND NOT ON role_key, and the asymmetry is the
   * point rather than an inconsistency: a designation lives in reference data
   * loaded into memory and has no table to point at, which is why forgetRole()
   * exists. A user is a row. A row can be pointed at.
   *
   * DEACTIVATION IS NOT DELETION, so nothing here reacts to it: the row stays
   * and the resolution query is what declines to apply a group to an inactive
   * account — see grantsForUser() in src/role-groups.js. Reactivating gives it
   * back, with no membership to restore by hand.
   *
   * added_by_email, not added_by: it is the brief's "who added them" under the
   * name both sibling tables already use for that fact, and an email outlives
   * the adder's account where a foreign-keyed id would cascade away with it.
   */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS role_group_users (
      group_id       CHAR(36)     NOT NULL,
      user_id        CHAR(36)     NOT NULL,
      added_by_email VARCHAR(191) NULL,
      added_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      /* THE UNIQUE PAIR IS THE PRIMARY KEY, as it is on both sibling tables. A
         separate UNIQUE KEY over the same two columns would be a second index
         on the same thing — so "one row per (group, user)" is enforced here,
         and INSERT IGNORE against it is what makes adding somebody twice a
         no-op rather than an error. */
      PRIMARY KEY (group_id, user_id),
      /* The other direction: "which groups is this person in", which the user
         detail panel and the resolution query both ask. */
      KEY idx_role_group_users_user (user_id),
      CONSTRAINT fk_rgu_group FOREIGN KEY (group_id) REFERENCES role_groups(id) ON DELETE CASCADE,
      CONSTRAINT fk_rgu_user  FOREIGN KEY (user_id)  REFERENCES users(id)       ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS role_group_permissions (
      group_id       CHAR(36)     NOT NULL,
      permission_key VARCHAR(64)  NOT NULL,
      added_by_email VARCHAR(191) NULL,
      added_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (group_id, permission_key),
      CONSTRAINT fk_rgp_group FOREIGN KEY (group_id) REFERENCES role_groups(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS role_group_audit (
      id          CHAR(36)     NOT NULL PRIMARY KEY,
      seq         BIGINT       NOT NULL AUTO_INCREMENT UNIQUE,
      group_id    CHAR(36)     NULL,
      group_name  VARCHAR(80)  NULL,
      action      VARCHAR(16)  NOT NULL,
      detail      VARCHAR(500) NULL,
      actor_id    CHAR(36)     NULL,
      actor_email VARCHAR(191) NULL,
      created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_role_group_audit (seq)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  /* A grant the catalogue no longer has is dead weight — the same sweep
     ensurePermissionTables does for role_permissions, for the same reason. */
  const { rows: granted } = await db.query('SELECT DISTINCT permission_key FROM role_group_permissions');
  for (const key of granted.map((r) => r.permission_key).filter((k) => !catalog.isPermission(k))) {
    await db.query('DELETE FROM role_group_permissions WHERE permission_key = $1', [key]);
    log(`Schema: dropped group grants of "${key}", which is not a permission any more.`);
  }

  /* And the two keys a group may never grant, in case one was granted before
     that rule existed or the catalogue's own marking changed. */
  for (const key of roleGroups.NEVER_GRANTABLE) {
    const { result } = await db.query(
      'DELETE FROM role_group_permissions WHERE permission_key = $1', [key]);
    if (result && result.affectedRows) {
      log(`Schema: revoked group grants of "${key}" — no group may grant it.`);
    }
  }

  /* Memberships pointing at a designation that no longer exists. GUARDED: an
     empty roles list means reference data has not loaded, not that every
     membership is an orphan. */
  const known = referenceData.list('roles', { includeInactive: true }).map((r) => r.key);
  if (known.length) {
    const holes = known.map((_, i) => `$${i + 1}`).join(',');
    const { rows: orphans } = await db.query(
      `SELECT DISTINCT role_key FROM role_group_members WHERE role_key NOT IN (${holes})`, known);
    if (orphans.length) {
      await db.query(
        `DELETE FROM role_group_members WHERE role_key NOT IN (${holes})`, known);
      log(`Schema: dropped group membership for ${orphans.length} deleted designation(s): `
        + `${orphans.map((r) => r.role_key).join(', ')}.`);
    }
  }
}

/* BACKUPS: the record of every package, and the schedule — Prompt 74.
 *
 * ===========================================================================
 * TWO TABLES, AND NEITHER HOLDS A SECRET IN CLEAR.
 *
 * `backups` is the list the Settings screen shows and the only authority on
 * which files in the backup folder this application created. That second job is
 * what makes retention safe: pruning deletes files NAMED IN THIS TABLE and
 * nothing else, so a folder the owner also keeps their own copies in cannot be
 * swept by us.
 *
 * `backup_settings` is one row, id = 1, holding the schedule and the scheduler's
 * passphrase ENCRYPTED with the strict secret mechanism (src/email-secret.js
 * with strict: true — EMAIL_ENCRYPTION_KEY and no JWT_SECRET fallback, for the
 * reasons that file gives). It is write-only through the API: the screen shows
 * "set" or "not set" and nothing can read it back out.
 *
 * SEEDS NOTHING AND SCHEDULES NOTHING. The schedule arrives switched off, so an
 * install that upgrades and never opens the screen takes no backups, writes no
 * files and behaves exactly as it did before — the same promise every additive
 * step in this file makes.
 *
 * THE STATUS VOCABULARY is running | ok | verified | failed, and it is a
 * VARCHAR with a CHECK rather than an ENUM so that adding a state later is an
 * additive migration rather than an ALTER that rewrites the table. `running` is
 * also the lock: see claim() in src/backup.js for why a row is a better lock
 * than a file on shared hosting, where Passenger can be restarted mid-write.
 */
async function ensureBackupTables(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS backups (
      id           CHAR(36)     NOT NULL PRIMARY KEY,
      filename     VARCHAR(255) NULL,
      size_bytes   BIGINT       NULL,
      sha256       CHAR(64)     NULL,
      encrypted    TINYINT(1)   NOT NULL DEFAULT 1,
      status       VARCHAR(16)  NOT NULL DEFAULT 'running',
      error        VARCHAR(500) NULL,
      trigger_kind VARCHAR(16)  NOT NULL DEFAULT 'manual',
      created_by   CHAR(36)     NULL,
      created_by_label VARCHAR(191) NULL,
      app_version  VARCHAR(80)  NULL,
      commit_ref   VARCHAR(80)  NULL,
      node_version VARCHAR(40)  NULL,
      db_version   VARCHAR(80)  NULL,
      manifest     LONGTEXT     NULL,
      stage        VARCHAR(32)  NULL,
      percent      TINYINT      NULL,
      heartbeat_at DATETIME     NULL,
      created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at  DATETIME     NULL,
      KEY idx_backups_created (created_at),
      KEY idx_backups_status (status),
      /* The one lookup retention makes: the newest N that are worth keeping. */
      KEY idx_backups_keep (status, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  /* created_by has NO foreign key to users, and that is deliberate rather than
     an oversight: the record of who took a backup must outlive the account.
     Somebody leaves, their account is deleted, and the history of what was
     taken and by whom is exactly the thing an audit needs to keep. The label
     beside it is why the screen can still name them. */

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS backup_settings (
      id                INT          NOT NULL PRIMARY KEY,
      schedule_enabled  TINYINT(1)   NOT NULL DEFAULT 0,
      frequency         VARCHAR(16)  NOT NULL DEFAULT 'daily',
      hour              TINYINT      NOT NULL DEFAULT 2,
      minute            TINYINT      NOT NULL DEFAULT 0,
      weekday           TINYINT      NOT NULL DEFAULT 0,
      keep_last         SMALLINT     NOT NULL DEFAULT 7,
      include_secrets   TINYINT(1)   NOT NULL DEFAULT 0,
      /* The scheduler's passphrase, encrypted. Never returned by any API; the
         secret-filter test asserts that, and the column name is in that test's
         list of things that must not appear in a response. */
      passphrase_enc    TEXT         NULL,
      /* The fingerprint of the KEY it was encrypted under, not of the
         passphrase. src/email-secret.js compares it on read so that a rotated
         EMAIL_ENCRYPTION_KEY produces "set it again" rather than a decrypt
         failure nobody can interpret. */
      passphrase_fp     VARCHAR(64)  NULL,
      passphrase_set_at DATETIME     NULL,
      passphrase_set_by VARCHAR(191) NULL,
      last_run_slot     VARCHAR(32)  NULL,
      last_run_at       DATETIME     NULL,
      /* The "nothing has been backed up for a week" notice is once a day, and
         this is what makes it once a day across however many processes
         Passenger is running — the same conditional-UPDATE claim the schedule
         itself uses, under a different name so the two cannot consume each
         other's slot. */
      last_reminder_slot VARCHAR(32) NULL,
      updated_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      updated_by        VARCHAR(191) NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  /* ONE ROW, INSERT IGNORE: the defaults above ARE the shipped configuration,
     and "schedule_enabled = 0" is the whole of the no-surprises promise. */
  const { result } = await db.query(
    'INSERT IGNORE INTO backup_settings (id, schedule_enabled) VALUES (1, 0)'
  );
  if (result && result.affectedRows) log('Schema: backup_settings created (schedule off, keep 7).');

  /* A ROW LEFT `running` BY A PROCESS THAT IS NO LONGER HERE.
   *
   * Passenger stops an idle application whenever it likes, and it may do so in
   * the middle of a backup. The row would then say "running" for ever, the lock
   * would never clear and the screen would show a backup in progress that
   * nothing is progressing. So every start sweeps the ones whose heartbeat has
   * gone cold: they are marked failed, with the reason, which is both the truth
   * and what releases the lock.
   *
   * TEN MINUTES rather than one: a dump of a large database legitimately goes
   * minutes between heartbeats on a loaded shared host, and marking a live
   * backup failed would be worse than waiting. */
  /* A ROW WITH A FILE IS NOT THE SAME AS A ROW WITHOUT ONE, and calling both
     "failed" threw away a usable package. The row stays `running` right through
     verification now, so a restart can catch one whose file is written, hashed
     and recorded — and never read back. That is exactly what `ok` means:
     written, not verified. The owner can press Verify on it, or take a fresh
     one; what they must not be told is that it does not exist. */
  const { result: unverified } = await db.query(
    `UPDATE backups
        SET status = 'ok',
            error = 'The application restarted before this backup could be read back. '
                    || 'The file is there and its hash was recorded; press Verify to check it.',
            finished_at = NOW()
      WHERE status = 'running' AND filename IS NOT NULL
        AND (heartbeat_at IS NULL OR heartbeat_at < (NOW() - INTERVAL 10 MINUTE))`
  );
  if (unverified && unverified.affectedRows) {
    log(`Schema: ${unverified.affectedRows} backup(s) written but never verified before a restart.`);
  }

  const { result: stale } = await db.query(
    `UPDATE backups
        SET status = 'failed',
            error = 'The application restarted while this backup was running.',
            finished_at = NOW()
      WHERE status = 'running' AND filename IS NULL
        AND (heartbeat_at IS NULL OR heartbeat_at < (NOW() - INTERVAL 10 MINUTE))`
  );
  if (stale && stale.affectedRows) {
    log(`Schema: ${stale.affectedRows} backup(s) left running by a restart marked failed.`);
  }
}

/* The email queue and the transport's health flag.
 *
 * IDEMPOTENT and seeding nothing: CREATE TABLE IF NOT EXISTS, plus one
 * INSERT IGNORE for the single state row. No message is invented, no transport
 * is switched on — EMAIL_TRANSPORT defaults to smtp, which is what this
 * application did before, so an upgrade changes nobody's mail.
 *
 * The tables are created even on a deployment that never configures Gmail,
 * because the queue serves whichever transport is chosen — including smtp,
 * which gains durable retries by being behind it.
 */
/* PEOPLE WHO NEVER RECEIVE EMAIL — two tables and a seed.
 *
 * ADDITIVE AND IDEMPOTENT, like every step here: a studio that has never
 * opened the new Settings block runs with the shipped default, and the seed
 * only ever inserts what is missing.
 *
 * THE LIST STORES ROLE IDS, NOT NAMES, and that is the decision worth
 * recording. A designation can be renamed in Settings — "Managing Director &
 * CEO" becoming "Group CEO" is an afternoon's work for the owner — and a list
 * matched by name would silently re-admit that person to the mailing list the
 * moment somebody tidied the wording. An id survives every rename, and the
 * foreign key means deleting the designation removes the row rather than
 * leaving an orphan that silences nothing.
 */
async function ensureEmailSuppression(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS email_suppression (
      id               TINYINT      NOT NULL PRIMARY KEY,
      /* ON by default, which is what the owner asked for. The switch covers
         the Leadership tier — see src/reporting.js, which owns that
         definition — and the table beside it covers anybody else by name. */
      top_of_hierarchy TINYINT(1)   NOT NULL DEFAULT 1,
      updated_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      updated_by       VARCHAR(191) NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS email_suppression_roles (
      role_id    CHAR(36)     NOT NULL PRIMARY KEY,
      added_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      added_by   VARCHAR(191) NULL,
      CONSTRAINT fk_email_suppression_role FOREIGN KEY (role_id)
        REFERENCES roles (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  const { result } = await db.query(
    'INSERT IGNORE INTO email_suppression (id, top_of_hierarchy) VALUES (1, 1)');
  const fresh = Boolean(result && result.affectedRows);
  if (fresh) log('Schema: email suppression created (top-of-hierarchy rule ON).');

  /* THE SEED RUNS ONLY ON A FRESH ROW. Re-seeding on every start would undo
     the owner unticking a designation — a settings screen whose changes come
     back after a restart is worse than no settings screen. */
  if (!fresh) return;

  const wanted = require('./email-suppression').SEED_ROLE_KEYS;
  for (const key of wanted) {
    /* A MISSING ROLE IS NOT A FAILED MIGRATION. A studio that renamed or
       removed a designation before upgrading still has a working install; the
       owner picks whoever they meant in Settings. */
    const { rows } = await db.query('SELECT id, label FROM roles WHERE `key` = $1', [key]);
    if (!rows.length) {
      log(`Schema: email suppression could not seed "${key}" — no such designation. Pick it in Settings.`);
      continue;
    }
    await db.query(
      'INSERT IGNORE INTO email_suppression_roles (role_id, added_by) VALUES ($1, $2)',
      [rows[0].id, 'the shipped default']
    );
    log(`Schema: email suppression covers ${rows[0].label}.`);
  }
}

async function ensureEmailOutboxTables(db, log) {
  await emailOutbox.ensureTables(db);
  /* Rows from a previous life of this table whose kind the code no longer
     knows. Left alone deliberately rather than deleted: an unrecognised kind
     still sends, and deleting somebody's queued mail to tidy a column is not a
     migration's business. Counted, so it is visible. */
  const { rows } = await db.query(
    `SELECT COUNT(*) AS n FROM email_outbox WHERE kind NOT IN ('notification','alert','test')`);
  if (Number(rows[0].n) > 0) {
    log(`Schema: the email outbox holds ${rows[0].n} message(s) of an unknown kind — left queued.`);
  }
}

// Role permissions, and the removal of the per-user grants they replace.
async function ensurePermissionTables(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS role_permissions (
      role_key         VARCHAR(64)  NOT NULL,
      permission_key   VARCHAR(64)  NOT NULL,
      enabled          TINYINT(1)   NOT NULL DEFAULT 0,
      updated_by_id    CHAR(36)     NULL,
      updated_by_email VARCHAR(191) NULL,
      updated_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (role_key, permission_key),
      KEY idx_role_permissions_role (role_key, enabled)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS role_permission_audit (
      id             CHAR(36)     NOT NULL PRIMARY KEY,
      seq            BIGINT       NOT NULL AUTO_INCREMENT UNIQUE,
      role_key       VARCHAR(64)  NOT NULL,
      permission_key VARCHAR(64)  NOT NULL,
      action         VARCHAR(16)  NOT NULL,
      actor_id       CHAR(36)     NULL,
      actor_email    VARCHAR(191) NULL,
      created_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_role_perm_audit (role_key, seq)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  // Seed from what each role's tier already implies, so switching to this table
  // changes nobody's access on the day it goes live. Only roles with no rows
  // are touched: a studio that has since configured a role keeps its settings.
  const { rows: configured } = await db.query('SELECT DISTINCT role_key FROM role_permissions');
  const known = new Set(configured.map((r) => r.role_key));
  let seeded = 0;
  for (const role of referenceData.list('roles', { includeInactive: true })) {
    if (known.has(role.key)) continue;
    await rolePermissions.seedRole(db, role.key);
    seeded++;
  }
  if (seeded) log(`Schema: seeded permissions for ${seeded} role(s) from their tiers.`);

  // A permission the catalogue no longer has is dead weight on the screen.
  const { rows } = await db.query('SELECT DISTINCT permission_key FROM role_permissions');
  for (const key of rows.map((r) => r.permission_key).filter((k) => !catalog.isPermission(k))) {
    await db.query('DELETE FROM role_permissions WHERE permission_key = $1', [key]);
    log(`Schema: dropped role permissions for "${key}", which is not a permission any more.`);
  }

  // The per-user grants this replaces. Dropped rather than left behind, so
  // nothing reads a table the app no longer honours.
  for (const table of ['user_permissions', 'permission_audit']) {
    const { rows: present } = await db.query(
      `SELECT COUNT(*) AS n FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = $1`, [table]
    );
    if (Number(present[0].n) > 0) {
      await db.query(`DROP TABLE ${table}`);
      log(`Schema: dropped ${table} — per-user permission grants were replaced by role permissions.`);
    }
  }
}

async function ensureReferenceData(db, log) {
  // Created with the collation the rest of the schema already uses, so a later
  // query can compare these columns against the older tables.
  for (const sql of Object.values(REFERENCE_TABLES)) await db.query(await applyTableOptions(db, sql));

  await seedReferenceTable(db, 'asset_types', defaults.ASSET_TYPES, (r) => ({
    columns: ['id', '`key`', 'label', 'code_prefix', 'color', 'position', 'is_active', 'is_system'],
    values: [uuid(), r.key, r.label, r.codePrefix, r.color, r.position, 1, r.isSystem ? 1 : 0],
  }), log);

  await seedReferenceTable(db, 'priorities', defaults.PRIORITIES, (r) => ({
    columns: ['id', '`key`', 'label', 'color', 'position', 'is_active', 'is_system'],
    values: [uuid(), r.key, r.label, r.color, r.position, 1, r.isSystem ? 1 : 0],
  }), log);

  /* Art and Animation, the two the studio named. Unlike the category lists,
     which start empty on purpose, this one starts with the two stages every
     project here is planned in — an empty list would mean the Milestones
     column could not be used at all until somebody visited Settings. Anything
     further is added there. */
  await seedReferenceTable(db, 'milestone_types', defaults.MILESTONE_TYPES, (r) => ({
    columns: ['id', '`key`', 'label', 'color', 'position', 'is_active', 'is_system'],
    values: [uuid(), r.key, r.label, r.color, r.position, 1, r.isSystem ? 1 : 0],
  }), log);

  /* The five that were hardcoded, plus Idle.
   *
   * IDEMPOTENT BY KEY, which is the whole mechanism: seedReferenceTable reads
   * the keys already present and inserts only what is missing. So this runs on
   * every start and does nothing after the first; and on a database deployed
   * before Idle existed it adds that one row and leaves the other five, and
   * every timesheet line already referencing them, exactly as they were. The
   * UNIQUE key on `key` is the second line of defence if two workers start at
   * once.
   *
   * SEEDED EVEN THOUGH A STUDIO CAN EDIT THE LIST, unlike the two category
   * lists which start empty: a timesheet nobody can fill in until an admin has
   * visited Settings is a timesheet nobody fills in. */
  await seedReferenceTable(db, 'timesheet_categories', defaults.TIMESHEET_CATEGORIES, (r) => ({
    columns: ['id', '`key`', 'label', 'color', 'position', 'is_active', 'is_system'],
    values: [uuid(), r.key, r.label, r.color, r.position, 1, r.isSystem ? 1 : 0],
  }), log);

  /* THE SUB-OPTIONS, seeded by KEY through the same function.
     
     That is what makes the brief's requirement hold without any new mechanism:
     seedReferenceTable reads the keys already present and inserts only what is
     missing. So running the migration twice creates one copy of each; an option
     an admin RENAMED keeps its new label, because its key is present; and one
     an admin DEACTIVATED stays deactivated, because nothing here touches a row
     that exists. A seeded option an admin DELETED does come back — deletion is
     only possible while nothing uses it, and "the studio's list, restored" is
     the better reading of an empty seat than "silently gone for ever". The
     report says so, and deactivating is the documented way to retire one. */
  await seedReferenceTable(db, 'timesheet_sub_options', defaults.TIMESHEET_SUB_OPTIONS, (r) => ({
    columns: ['id', 'parent_key', '`key`', 'label', 'position', 'is_active', 'is_system'],
    values: [uuid(), r.parentKey, r.key, r.label, r.position, 1, 0],
  }), log);

  await seedReferenceTable(db, 'roles', defaults.ROLES, (r) => ({
    columns: ['id', '`key`', 'label', 'group_name', 'tier', 'color', 'position', 'is_active', 'is_system'],
    values: [uuid(), r.key, r.label, r.group, r.tier, r.color, r.position, 1, r.isSystem ? 1 : 0],
  }), log);

  // Any role a person already holds that the table does not know about — from
  // a database that predates this, or a role deleted by hand. Carry it across
  // rather than leaving those accounts unable to sign in.
  //
  // Deliberately two queries and a comparison here rather than a LEFT JOIN.
  // Joining users.role to roles.key compares two string columns, and if those
  // tables carry different collations — which happens when one was created by
  // an older server than the other — MySQL refuses the whole statement with
  // "Illegal mix of collations" and takes this migration down with it. That is
  // how a production deploy lost its reference tables. A set difference in
  // JavaScript cannot have that problem, and both lists are small.
  const { rows: held } = await db.query('SELECT DISTINCT `role` AS role FROM users');
  const { rows: known } = await db.query('SELECT `key` AS `key` FROM roles');
  const knownKeys = new Set(known.map((r) => r.key));
  const orphans = held.filter((r) => r.role && !knownKeys.has(r.role));
  for (const orphan of orphans) {
    if (!orphan.role) continue;
    const label = String(orphan.role).replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    await db.query(
      'INSERT INTO roles (id, `key`, label, group_name, tier, color, position, is_active, is_system) VALUES ($1,$2,$3,$4,$5,$6,$7,1,0)',
      [uuid(), orphan.role, label, 'Unsorted', 'staff', null, 0]
    );
    log(
      `Schema: "${orphan.role}" is held by an account but was not in the catalogue. ` +
      `Added it under Unsorted with no pipeline access — set its group and tier in Settings.`
    );
  }
}


// The address the studio starts with. Seeded only into an empty table, so a
// Super Admin who removes it does not find it back after the next restart.
// Override for a different first address with IP_ALLOWLIST_SEED.
// Set IP_ALLOWLIST_SEED to an empty string to seed nothing at all — checked
// against undefined rather than truthiness so that "" means "none" instead of
// quietly falling back to the default.
const SEED_ADDRESSES = String(
  process.env.IP_ALLOWLIST_SEED === undefined ? '106.51.81.61' : process.env.IP_ALLOWLIST_SEED
)
  .split(',').map((s) => s.trim()).filter(Boolean)
  .map((address) => ({ address, label: 'Seeded on first run' }));

// Create the allowlist tables, seed a first address into an empty list, and
// load the mirror the gate reads. Reports loudly on failure: this is
// access-control storage, and a studio that believes it is restricted when it
// is not is worse off than one that knows it is open.
async function ensureIpAllowlist(db, log) {
  const result = await ipAllowlist.install(db, SEED_ADDRESSES);
  if (result.seeded) log(`Schema: seeded ${result.seeded} address(es) into the IP allowlist.`);
  if (!result.ok) {
    log('');
    log('*** IP ALLOWLIST STORAGE IS UNAVAILABLE ***');
    log(`    ${result.state === 'missing-tables'
      ? 'The ip_allowlist tables do not exist and could not be created.'
      : 'The ip_allowlist tables could not be read.'}`);
    log(`    ${result.code || 'error'}: ${result.detail}`);
    log('    Access is NOT being restricted by IP address. Every address can reach this app.');
    log('    Fix: give the database user CREATE privileges and restart, or apply the two');
    log('    CREATE TABLE statements in sql/schema.sql by hand, then use the Repair button');
    log('    on Settings -> Allowed IP Addresses.');
    log('');
  }
  return result;
}

/* The blocklist's table, created alongside the allowlist's rather than folded
 * into it: two lists, two permissions, two meanings.
 *
 * A failure here is reported the same way and for the same reason — a studio
 * that believes an address is barred when it is not is worse off than one that
 * knows the feature is broken. */
async function ensureIpBlocklist(db, log) {
  const result = await ipBlocklist.install(db);
  if (!result.ok) {
    log('');
    log('*** IP BLOCKLIST STORAGE IS UNAVAILABLE ***');
    log(`    ${result.state === 'missing-tables'
      ? 'The ip_blocklist table does not exist and could not be created.'
      : 'The ip_blocklist table could not be read.'}`);
    log(`    ${result.code || 'error'}: ${result.detail}`);
    log('    Blocked addresses are NOT being refused. The allowlist is unaffected.');
    log('    Fix: give the database user CREATE privileges and restart, or apply the');
    log('    CREATE TABLE statement in sql/schema.sql by hand.');
    log('');
  }
  return result;
}

async function dropStaleRoleConstraints(db, log) {
  const stale = (await roleCheckConstraints(db)).filter((c) => isStale(c.clause));
  for (const c of stale) {
    await dropConstraint(db, c.name);
    log(
      `Schema: dropped CHECK constraint "${c.name}" on users.role — it predates the ` +
      'current designations and was rejecting them. Roles are validated by src/roles.js.'
    );
  }
}

// Each repair is independent, and is applied independently.
//
// These used to share one try/catch, which meant the first failure skipped
// every step after it and said so in a single line nobody reads. That is how
// the IP allowlist tables came to be missing on a running deployment: an
// unrelated step above them failed, they were never created, and the only
// symptom was a generic database error on one screen. A step that cannot be
// applied is now reported on its own and the rest still run.
//
// Order still matters where one step feeds another, which is why this is a list
// rather than a set of parallel calls.
// assets.created_by — who added an asset, which is what "Asset Edit" is scoped
// to for a role that holds the permission without full access.
//
// The backfill is deliberately conservative. Nothing recorded a creation event,
// so the only signal in the data is the FIRST row in asset_events: when that is
// an `assign`, it was written at creation (or at the first assignment) by the
// person doing the assigning, which is the closest thing to a creator this
// database has. Any other first event — or none at all — leaves created_by
// NULL rather than guessing, because guessing wrong here hands editing rights
// to the wrong person. An asset created with no assignee and never assigned has
// no trace of its creator at all.
//
// NULL is a real answer, not a gap: an unowned asset can be edited by a
// full-access role, or by whoever it is assigned to, and by nobody else.
async function ensureAssetOwnership(db, log) {
  const { rows: present } = await db.query(
    `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'assets' AND COLUMN_NAME = 'created_by'`
  );
  if (present.length) return;

  await db.query('ALTER TABLE assets ADD COLUMN created_by CHAR(36) NULL AFTER routed_to_id');
  await db.query('ALTER TABLE assets ADD KEY idx_assets_creator (created_by)');
  try {
    await db.query(
      'ALTER TABLE assets ADD CONSTRAINT fk_assets_creator FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL'
    );
  } catch (err) {
    log(`Schema: assets.created_by added, but its foreign key was refused — ${err.sqlMessage || err.message}`);
  }

  await db.query(
    `UPDATE assets a
        SET a.created_by = (
          SELECT e.actor_id FROM asset_events e
           WHERE e.asset_id = a.id AND e.action = 'assign'
           ORDER BY e.seq ASC LIMIT 1
        )
      WHERE a.created_by IS NULL`
  );

  const { rows: counted } = await db.query(
    `SELECT COUNT(*) AS total, SUM(created_by IS NULL) AS unowned FROM assets`
  );
  const total = Number(counted[0].total);
  const unowned = Number(counted[0].unowned);
  log(`Schema: added assets.created_by — ${total - unowned} of ${total} asset(s) attributed from the history.`);
  if (unowned) {
    log(`         ${unowned} asset(s) could not be attributed and are unowned: editable by a`);
    log('         full-access role, or by whoever they are assigned to, and by nobody else.');
    log('         Reassign or re-add them if somebody below that tier needs to edit them.');
  }
}

// clients, and projects.client_id.
//
// Projects predate clients, so every existing one needs somewhere to belong
// before the column can be NOT NULL. They go to a seeded system client called
// "Unassigned" — flagged for review because it is a real editorial decision
// rather than a technical one: the alternative was a nullable client_id, which
// would have meant every screen and query carrying an "or no client" branch
// forever. A placeholder keeps the model honest — everything has a client — and
// leaves one obvious list of projects for somebody to sort into real clients.
// The row can be renamed but not deleted.
async function ensureClients(db, log) {
  const { rows: table } = await db.query(
    `SELECT TABLE_NAME AS t FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'clients'`
  );
  if (!table.length) {
    await db.query(await applyTableOptions(db, `CREATE TABLE clients (
      id            CHAR(36)     NOT NULL PRIMARY KEY,
      \`name\`        VARCHAR(255) NOT NULL,
      contact_name  VARCHAR(255) NULL,
      contact_email VARCHAR(191) NULL,
      notes         TEXT         NULL,
      is_system     TINYINT(1)   NOT NULL DEFAULT 0,
      created_by    CHAR(36)     NULL,
      created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_clients_name (\`name\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
    log('Schema: added the clients table.');
  }

  /* The key above is added once, when the column is. A boot that could not
     create it — most often because clients and projects disagreed on collation,
     which a key will not span — never tried again, so the constraint stayed
     missing for the life of the database. Now the collations are aligned first,
     this puts back what that boot could not. */
  const { rows: hasFk } = await db.query(
    `SELECT CONSTRAINT_NAME AS n FROM information_schema.REFERENTIAL_CONSTRAINTS
      WHERE CONSTRAINT_SCHEMA = DATABASE() AND CONSTRAINT_NAME = 'fk_projects_client'`
  );
  if (!hasFk.length) {
    try {
      await db.query('ALTER TABLE projects ADD CONSTRAINT fk_projects_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE RESTRICT');
      log('Schema: restored the projects -> clients foreign key, which an earlier boot could not create.');
    } catch (err) {
      log(`Schema: the projects -> clients foreign key is still missing — ${err.sqlMessage || err.message}`);
    }
  }

  // The placeholder, created before the column that needs it.
  const placeholder = await ensurePlaceholderClient(db);

  const { rows: column } = await db.query(
    `SELECT COLUMN_NAME AS n, IS_NULLABLE AS nullable FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'projects' AND COLUMN_NAME = 'client_id'`
  );
  if (!column.length) {
    // Added nullable, filled, then tightened — a NOT NULL column cannot be
    // added to a table that already has rows.
    await db.query('ALTER TABLE projects ADD COLUMN client_id CHAR(36) NULL AFTER `code`');
    await db.query('ALTER TABLE projects ADD KEY idx_projects_client (client_id)');
  }
  const { rows: moved } = await db.query(
    'UPDATE projects SET client_id = $1 WHERE client_id IS NULL', [placeholder]
  );
  const orphans = moved && moved.affectedRows !== undefined ? moved.affectedRows : 0;

  if (!column.length || column[0].nullable === 'YES') {
    await db.query('ALTER TABLE projects MODIFY client_id CHAR(36) NOT NULL');
    try {
      await db.query('ALTER TABLE projects ADD CONSTRAINT fk_projects_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE RESTRICT');
    } catch (err) {
      log(`Schema: projects.client_id added, but its foreign key was refused — ${err.sqlMessage || err.message}`);
    }
    const { rows: counted } = await db.query('SELECT COUNT(*) AS n FROM projects');
    log(`Schema: every project now belongs to a client. ${Number(counted[0].n)} project(s) moved to "Unassigned".`);
    log('         Rename it or move those projects to real clients from the Projects tab.');
  } else if (orphans) {
    log(`Schema: ${orphans} project(s) had no client and were moved to "Unassigned".`);
  }
}

// The one client that always exists. Created by id lookup on name so running
// the migration twice cannot make a second one.
async function ensurePlaceholderClient(db) {
  const { v4: uuid } = require('uuid');
  const { rows } = await db.query('SELECT id FROM clients WHERE is_system = 1 LIMIT 1');
  if (rows.length) return rows[0].id;
  const { rows: named } = await db.query('SELECT id FROM clients WHERE `name` = $1', ['Unassigned']);
  if (named.length) {
    await db.query('UPDATE clients SET is_system = 1 WHERE id = $1', [named[0].id]);
    return named[0].id;
  }
  const id = uuid();
  await db.query(
    'INSERT INTO clients (id, `name`, notes, is_system) VALUES ($1,$2,$3,1)',
    [id, 'Unassigned', 'Projects that existed before clients did. Move them to a real client and this can be left empty.']
  );
  return id;
}

// Every role holds a row for every permission in the catalogue.
//
// Roles were seeded once, when they were first read, and never revisited. A
// permission added to the catalogue afterwards got no row for any existing
// role, and a missing row reads as "not allowed" — so every role quietly failed
// to hold every permission introduced after it was seeded. That is what took
// the Projects tab away from Super Admin: `client.view` arrived after
// super_admin had been seeded, so the row simply was not there.
//
// The checks now top a role up on read as well, so this is belt and braces —
// but doing it at startup means the table matches what the app enforces, and
// the Role Permissions screen shows the truth rather than a gap.
async function ensurePermissionCatalogueComplete(db, log) {
  const catalog = require('./permission-catalog');
  const rolePermissions = require('./role-permissions');
  const { catalogue } = require('./roles');

  const { rows: written } = await db.query('SELECT role_key, permission_key FROM role_permissions');
  if (!written.length) return; // nothing seeded yet; first read will do it properly

  const byRole = new Map();
  for (const row of written) {
    if (!byRole.has(row.role_key)) byRole.set(row.role_key, new Set());
    byRole.get(row.role_key).add(row.permission_key);
  }

  let added = 0;
  const touched = [];
  for (const [roleKey, keys] of byRole) {
    const missing = catalog.KEYS.filter((k) => !keys.has(k));
    if (!missing.length) continue;
    const defaults = rolePermissions.defaultsFor(roleKey);
    for (const key of missing) {
      await db.query(
        `INSERT IGNORE INTO role_permissions (role_key, permission_key, enabled, updated_by_email)
         VALUES ($1,$2,$3,'system')`,
        [roleKey, key, defaults.has(key) ? 1 : 0]
      );
      added += 1;
    }
    touched.push(`${roleKey} (+${missing.length})`);
  }

  // And the Super Admin role holds everything, whatever the table says.
  const superAdmin = catalogue().find((r) => r.tier === 'super_admin');
  if (superAdmin) {
    const { rows: off } = await db.query(
      'SELECT permission_key FROM role_permissions WHERE role_key = $1 AND enabled = 0',
      [superAdmin.key]
    );
    if (off.length) {
      await db.query('UPDATE role_permissions SET enabled = 1 WHERE role_key = $1', [superAdmin.key]);
      log(`Schema: switched ${off.length} permission(s) back on for the ${superAdmin.label} role — it holds the whole catalogue by definition.`);
    }
  }

  if (added) {
    log(`Schema: ${added} permission row(s) added for roles that predate them — ${touched.join(', ')}.`);
  }
}

// Archive and status columns on clients and projects.
//
// Named is_active/archived_at rather than is_deleted, because that is what this
// codebase already calls the idea: asset types, priorities, roles and allowlist
// entries all deactivate rather than delete when something depends on them.
// A second vocabulary for the same concept would be the harder thing to read.
async function ensureLifecycleColumns(db, log) {
  const has = async (table, column) => {
    const { rows } = await db.query(
      `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = $1 AND COLUMN_NAME = $2`,
      [table, column]
    );
    return rows.length > 0;
  };

  const added = [];
  const columns = [
    ['clients', 'is_active', 'TINYINT(1) NOT NULL DEFAULT 1'],
    ['clients', 'archived_at', 'DATETIME NULL'],
    ['clients', 'deal_closed_at', 'DATETIME NULL'],
    ['projects', 'is_active', 'TINYINT(1) NOT NULL DEFAULT 1'],
    ['projects', 'archived_at', 'DATETIME NULL'],
    ['projects', 'closed_at', 'DATETIME NULL'],
  ];
  for (const [table, column, type] of columns) {
    if (await has(table, column)) continue;
    await db.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    added.push(`${table}.${column}`);
  }
  if (added.includes('projects.is_active')) {
    await db.query('ALTER TABLE projects ADD KEY idx_projects_active (is_active)');
  }
  if (added.length) {
    // Everything that exists today is live and open — the defaults say so, and
    // this is stated rather than assumed.
    log(`Schema: added ${added.join(', ')}. Every existing client and project is active and open.`);
  }
}


/* PROJECT HOLD (Prompt 82 Part A): four columns and a log.
 *
 * ===========================================================================
 * A THIRD AXIS, NOT A FOURTH STATE. src/lifecycle.js already documents two
 * independent axes on a project — archived (out of the way) and closed (work
 * finished, assets read-only) — and Hold is neither:
 *
 *   archived   is_active = 0. Out of visibleProjects() for everybody.
 *   closed     closed_at. No new assets; existing ones read-only.
 *   ON HOLD    on_hold = 1. FULLY VISIBLE and FULLY EDITABLE. Reviews,
 *              comments, uploads, assignment and project edits all continue.
 *              The only thing that stops is the clock: no timer starts, no
 *              timer resumes, and a running one is closed at the moment of the
 *              hold.
 *
 * So it is its own column rather than a value in a status enum, and nothing
 * that filters on is_active or closed_at is touched. A held project is not
 * archived and not closed, and tests/project-hold.test.js asserts that by
 * reading the status filters themselves.
 *
 * THE REASON COLUMN IS 500 CHARACTERS, like the day-status note beside it: long
 * enough for "client has paused the engagement pending the Q1 budget" and short
 * enough that it cannot become a document.
 *
 * THE LOG IS APPEND-ONLY and keeps its rows when a project is deleted? No — it
 * CASCADES, like every other per-project table here. A hold log for a project
 * nobody can name is not history, it is litter; the audit log keeps the record
 * that matters at studio level.
 */
/* ON SITE RANGES (Prompt 84) — the header record On Site entries never had.
 *
 * WHAT PROMPT 78 LEFT. An On Site range is per-day user_day_status rows and
 * nothing else: kind 'onsight', the date, onsight_sub (the On Site Client),
 * note, set_by/set_at, and request_id, which Prompt 78 reused as the range id
 * rather than adding a second link column. That is enough to materialise a
 * timesheet and to end a range early, and it is NOT enough to list entries,
 * because "the entry" exists only as a shape you have to GROUP BY to see: no
 * from/until, no record of who last changed it, nowhere for a soft delete to
 * live, and no row to take an optimistic-concurrency version from.
 *
 * SO THE HEADER IS ADDITIVE AND THE DAYS STAY AUTHORITATIVE. Every reader that
 * works today — statusesFor, the follow-up lists, the materialiser, the chip,
 * countedSeconds — goes on reading user_day_status and knows nothing about
 * this table. It carries what a LIST needs and what an EDIT needs, and the day
 * rows remain the truth about whether somebody is on site on a given date.
 * Nothing here deletes or rewrites an existing row.
 *
 * THE BACKFILL HAS TWO CASES, and the second is the one that is easy to miss:
 *
 *   with a request_id     Prompt 78's ranges. One header per (user, range id),
 *                         from MIN(date) to MAX(date), carrying the client,
 *                         the note and the set_by/set_at of the earliest day.
 *   without one           a single-day mark from BEFORE Prompt 78, when the On
 *                         Site Client did not exist and a mark was one day by
 *                         construction. One header per row, from = until, and
 *                         a NULL client the tab shows as "—". Dropping these
 *                         would make the new tab quietly disagree with the
 *                         Admin Dashboard about who has ever been on site.
 *
 * CLEARED DAYS ARE NOT BACKFILLED. A row whose cleared_at is set is a mark
 * that was taken back; it is history on the day row and would read as a live
 * entry here.
 */
async function ensureFreelancerSettings(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS freelancer_settings (
      id            TINYINT    NOT NULL PRIMARY KEY,
      -- ON by default. Without it a freelancer's asset cannot leave Assigned at
      -- all, because the person doing the work has no login to press anything
      -- with -- so shipping it off would ship the feature broken.
      stage_moves   TINYINT(1) NOT NULL DEFAULT 1,
      updated_by    CHAR(36)   NULL,
      updated_at    DATETIME   NOT NULL DEFAULT CURRENT_TIMESTAMP
                               ON UPDATE CURRENT_TIMESTAMP
    )`));
  const { rows } = await db.query('SELECT id FROM freelancer_settings WHERE id = 1');
  if (rows.length) return;
  await db.query('INSERT INTO freelancer_settings (id, stage_moves) VALUES (1, 1)');
  log('Schema: freelancer_settings created — freelancer stage moves are on.');
}

/* ===========================================================================
 * STAYING SIGNED IN, AND GETTING BACK IN (Prompt 88).
 *
 * TWO TABLES AND NO PASSWORD IN EITHER. auth_sessions records a "Remember me"
 * session so it can be REVOKED — a token that nothing on the server knows about
 * cannot be taken away before it expires, which is the whole of what this adds.
 * password_resets records a reset link the same way. Both store a SHA-256 of a
 * high-entropy token and never the token, so a reader of either table (a
 * backup, a dump, a support query) holds nothing that can be presented.
 */
async function ensureAuthSessions(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS auth_sessions (
      id            CHAR(36)     NOT NULL PRIMARY KEY,
      user_id       CHAR(36)     NOT NULL,
      -- SHA-256 of the token, hex. The token itself is handed to the browser
      -- once and is never recoverable from here; 32 random bytes is beyond
      -- guessing, so a plain digest is the right tool and bcrypt would only
      -- make every authenticated request expensive.
      token_hash    CHAR(64)     NOT NULL,
      -- What a person sees in "Signed-in devices" — derived from the user
      -- agent, which is a hint and not evidence, so it is never read as one.
      device_label  VARCHAR(120) NULL,
      ip            VARCHAR(45)  NULL,
      created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_seen_at  DATETIME     NULL,
      expires_at    DATETIME     NOT NULL,
      revoked_at    DATETIME     NULL,
      revoked_by    CHAR(36)     NULL,
      KEY idx_as_user (user_id, revoked_at, expires_at),
      KEY idx_as_hash (token_hash)
    )`));
  log('Schema: auth_sessions is present.');
}

async function ensurePasswordResets(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS password_resets (
      id           CHAR(36)     NOT NULL PRIMARY KEY,
      user_id      CHAR(36)     NOT NULL,
      token_hash   CHAR(64)     NOT NULL,
      expires_at   DATETIME     NOT NULL,
      used_at      DATETIME     NULL,
      requested_ip VARCHAR(45)  NULL,
      user_agent   VARCHAR(255) NULL,
      created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_pr_user (user_id, used_at, expires_at),
      KEY idx_pr_hash (token_hash),
      -- The housekeeping job reads this and nothing else.
      KEY idx_pr_created (created_at)
    )`));
  log('Schema: password_resets is present.');
}

async function ensureAuthSettings(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS auth_settings (
      id                  TINYINT    NOT NULL PRIMARY KEY,
      -- NON-RESTRICTIVE, SO ON. Remember me and Forgot password both remove
      -- friction rather than add reach, and the brief's rule is that those
      -- ship on.
      remember_enabled    TINYINT(1) NOT NULL DEFAULT 1,
      remember_days       SMALLINT   NOT NULL DEFAULT 30,
      forgot_enabled      TINYINT(1) NOT NULL DEFAULT 1,
      reset_minutes       SMALLINT   NOT NULL DEFAULT 30,
      -- RESTRICTIVE IN THE OTHER DIRECTION, SO OFF. This is the ONLY thing
      -- that sends email to a role the studio has said takes none (Prompt 76),
      -- and it does so for password-reset mail alone.
      top_role_reset_mail TINYINT(1) NOT NULL DEFAULT 0,
      updated_by          CHAR(36)   NULL,
      updated_at          DATETIME   NOT NULL DEFAULT CURRENT_TIMESTAMP
                                     ON UPDATE CURRENT_TIMESTAMP
    )`));
  const { rows } = await db.query('SELECT id FROM auth_settings WHERE id = 1');
  if (rows.length) return;
  await db.query(`INSERT INTO auth_settings
    (id, remember_enabled, remember_days, forgot_enabled, reset_minutes, top_role_reset_mail)
    VALUES (1, 1, 30, 1, 30, 0)`);
  log('Schema: auth_settings created — Remember me and Forgot password are on.');
}

/* THE EVENING RULE'S SETTINGS AND ITS PRESENCE LOG (Prompt 90).
 *
 * Two tables, and they are deliberately not one: the settings are a single
 * mirrored row like every other switch in this file, and the presence log is
 * per-user interval data that housekeeping prunes.
 *
 * WHY THE DAY END LIVES HERE AND NOT IN work_schedule. The studio's recording
 * day ends at 19:00 today (work_schedule.day_end_min, 1140) and the new rule
 * wants it at 20:00 — but ONLY while the rule is in force. Writing 1200 into
 * work_schedule would move the boundary for every reader the moment it was
 * saved, including with the switch off, which would quietly count an extra
 * unconditional hour for everybody. So the new end is stored beside the switch
 * that governs it and applied by work-schedule.trackingWindow(), which is
 * already the one object the clock reads. One read path, one documented
 * override, and nothing moves until the rule is effective.
 */
/* DEPARTMENTS, AND THE COLUMN ON users THAT POINTS AT ONE (Prompt 91 Part C).
 *
 * WHAT THIS IS NOT. The export's Department column has always been the ASSET's
 * discipline — Art or Animation, through the same function the Artist Report
 * uses — and its note says in as many words that "users carry no discipline in
 * this schema". This adds exactly that, and the two stay different things: a
 * department is who somebody belongs to, a discipline is what an asset is. The
 * export prefers the person's department and falls back to the asset's
 * discipline, so no row loses the value it had.
 *
 * NOTHING IS SEEDED AND NO USER IS CHANGED. A studio names its own departments;
 * inventing "Art" and "Animation" because they appear in a different column
 * would be deciding its organisation chart for it. The Settings screen offers
 * the values already in use as suggestions instead.
 *
 * CASE-INSENSITIVE UNIQUENESS comes from the column's collation, which
 * applyTableOptions() sets for every table here, so "Art" and "art" collide in
 * the index rather than only in the validator. The validator still trims and
 * checks, because a clear sentence beats a duplicate-key error.
 */
async function ensureDepartments(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS departments (
      id          CHAR(36)     NOT NULL PRIMARY KEY,
      \`name\`      VARCHAR(60)  NOT NULL,
      -- An inactive department cannot be newly assigned but stays on the people
      -- who have it, and still prints in the export: a studio reorganising must
      -- not lose last quarter's reports.
      active      TINYINT(1)   NOT NULL DEFAULT 1,
      sort_order  INT          NOT NULL DEFAULT 0,
      created_by  CHAR(36)     NULL,
      created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_department_name (\`name\`),
      KEY idx_department_order (sort_order, \`name\`)
    )`));
  log('Schema: departments ready.');
}

async function ensureDepartmentSettings(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS department_settings (
      id             TINYINT    NOT NULL PRIMARY KEY,
      -- OFF. A restrictive rule, and one that must never reach the people who
      -- already exist without a department: it is asked on CREATE and nowhere
      -- else.
      require_on_add TINYINT(1) NOT NULL DEFAULT 0,
      updated_by     CHAR(36)   NULL,
      updated_at     DATETIME   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`));
  const { rows } = await db.query('SELECT id FROM department_settings WHERE id = 1');
  if (!rows.length) {
    await db.query('INSERT INTO department_settings (id) VALUES (1)');
    log('Schema: department_settings seeded — a department is optional when adding a user.');
  }
}

async function ensureUserDepartment(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'department_id'`
  );
  if (rows.length) return;
  await db.query('ALTER TABLE users ADD COLUMN department_id CHAR(36) NULL');
  await db.query('ALTER TABLE users ADD KEY idx_users_department (department_id)');
  try {
    /* RESTRICT, NOT SET NULL. Deleting a department that people belong to would
       silently empty their record; the route refuses the delete with the count
       and suggests deactivating instead, and this is the database saying the
       same thing if anything ever goes round the route. */
    await db.query(
      'ALTER TABLE users ADD CONSTRAINT fk_users_department FOREIGN KEY (department_id) '
      + 'REFERENCES departments(id) ON DELETE RESTRICT'
    );
  } catch (err) {
    // The column is what matters; a database that refuses the constraint still
    // works, and the route checks before deleting either way.
    log(`Schema: users.department_id added without its constraint (${err.sqlMessage || err.message}).`);
  }
  log('Schema: users.department_id added — nobody is assigned to anything yet.');
}

async function ensurePresenceSettings(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS presence_settings (
      id                TINYINT      NOT NULL PRIMARY KEY,
      -- "After the cutoff, count time only while Forge is open." OFF, because a
      -- rule that can only ever subtract time from somebody's day is the kind
      -- that must be switched on deliberately.
      enabled           TINYINT(1)   NOT NULL DEFAULT 0,
      -- Minutes past midnight IST, the unit work_schedule and timesheet_entries
      -- already use: wall clock in one office, nothing to convert.
      cutoff_min        SMALLINT     NOT NULL DEFAULT 1140,   -- 19:00
      day_end_min       SMALLINT     NOT NULL DEFAULT 1200,   -- 20:00
      -- Nothing before this instant is judged by the new rule, and nothing
      -- already stored is recomputed. NULL means the rule has never been armed.
      effective_from    DATETIME     NULL,
      -- A page that goes quiet for less than this is still "open": background
      -- throttling in a hidden tab stretches a 60-second ping.
      gap_minutes       TINYINT      NOT NULL DEFAULT 3,
      -- Optional and off: presence alone means the app is open, which is what
      -- the owner asked for. This adds "and somebody was at the keyboard".
      require_activity  TINYINT(1)   NOT NULL DEFAULT 0,
      activity_minutes  SMALLINT     NOT NULL DEFAULT 15,
      retention_days    SMALLINT     NOT NULL DEFAULT 90,
      updated_by        CHAR(36)     NULL,
      updated_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`));
  const { rows } = await db.query('SELECT id FROM presence_settings WHERE id = 1');
  if (!rows.length) {
    await db.query('INSERT INTO presence_settings (id) VALUES (1)');
    log('Schema: presence_settings seeded — the evening rule is off until a Super Admin arms it.');
  }
}

/* SETTINGS AND THE DAY ANCHOR FOR THE PERSONAL DAILY STOP (Prompt 92).
 *
 * TWO TABLES, and the second is the one that needs explaining.
 *
 * A person's stop is measured from their FIRST timer start of the day, so the
 * obvious implementation reads MIN(started_at) from work_sessions for that
 * person and that IST date, and stores nothing. It was not taken, for one
 * reason: work_sessions rows are deleted by CASCADE when an asset is deleted.
 * Delete the asset somebody started their morning on, and their anchor silently
 * moves to whatever they touched next — which moves their stop LATER, and a
 * rule that gives somebody extra hours because an asset was tidied up is not a
 * rule anybody can explain.
 *
 * So the first start writes an anchor row and nothing ever moves it:
 * first-writer-wins through the primary key, which is also what makes two tabs
 * and two devices starting together safe without a lock.
 *
 * DERIVED WHERE NO ROW EXISTS. Days that closed before this table existed have
 * no anchor and never will; for those the earliest surviving session is the
 * honest answer and the only one available. That is a documented fallback, not a
 * second opinion: where a row exists it is the record, and the fallback is
 * reached only when there is nothing to read.
 */
async function ensureDailyStop(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS daily_stop_settings (
      id            TINYINT      NOT NULL PRIMARY KEY,
      -- "Stop each person's timer after the required hours." OFF, because it
      -- takes a running timer away from somebody who did not ask it to stop.
      enabled       TINYINT(1)   NOT NULL DEFAULT 0,
      -- Minutes of notice before the stop. 0 means no warning.
      warn_minutes  SMALLINT     NOT NULL DEFAULT 10,
      updated_by    CHAR(36)     NULL,
      updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`));
  const { rows } = await db.query('SELECT id FROM daily_stop_settings WHERE id = 1');
  if (!rows.length) {
    await db.query('INSERT INTO daily_stop_settings (id) VALUES (1)');
    log('Schema: daily_stop_settings seeded — the daily stop is off until a Super Admin arms it.');
  }

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS user_day_anchors (
      -- The IST date as this application counts days everywhere else: whole
      -- days since the epoch in Asia/Kolkata, which is what working-time.js
      -- hands around and what makes "the same day" one integer comparison.
      day         INT       NOT NULL,
      user_id     CHAR(36)  NOT NULL,
      -- The person's first timer start that day, clamped to the studio's
      -- opening if they somehow started before it.
      anchor_at   DATETIME(3) NOT NULL,
      created_at  DATETIME  NOT NULL DEFAULT CURRENT_TIMESTAMP,
      -- FIRST WRITER WINS, and the composite key is the whole of the
      -- concurrency story: two tabs starting at once race to INSERT IGNORE and
      -- the loser changes nothing.
      PRIMARY KEY (day, user_id),
      CONSTRAINT fk_uda_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`));
}

/* WHO HAD FORGE OPEN, AS MERGED INTERVALS RATHER THAN A ROW PER PING.
 *
 * A ping every sixty seconds per person would be some thousands of rows a day
 * on shared hosting for a figure that only ever asks "was this minute
 * covered". An interval that the next ping EXTENDS answers the same question
 * in one row per unbroken stretch, and the gap setting is what decides whether
 * a ping extends the last one or starts a new one.
 *
 * NOTHING IS STORED OUTSIDE THE EVENING WINDOW. A ping at 11am is answered and
 * dropped: the only question presence exists to settle is what happened between
 * the cutoff and the end of the day, and keeping the rest would be collecting
 * attendance data the rule has no use for.
 */
async function ensureUserPresence(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS user_presence (
      id           CHAR(36)  NOT NULL PRIMARY KEY,
      user_id      CHAR(36)  NOT NULL,
      -- Server clock only. A client-supplied time is never read: a page that
      -- could name its own minutes could name minutes it was not open for.
      start_at     DATETIME  NOT NULL,
      end_at       DATETIME  NOT NULL,
      last_ping_at DATETIME  NOT NULL,
      -- Only meaningful while require_activity is on; recorded either way so
      -- turning the switch on does not need a backfill it cannot do.
      active       TINYINT(1) NOT NULL DEFAULT 1,
      created_at   DATETIME  NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_presence_user_span (user_id, start_at, end_at),
      INDEX idx_presence_prune (end_at)
    )`));
  log('Schema: user_presence ready.');
}

async function ensureOnsiteSettings(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS onsite_settings (
      id          TINYINT    NOT NULL PRIMARY KEY,
      -- ON by default. The tab only READS what the Admin Dashboard already
      -- records, so shipping it off would hide a list of entries a studio
      -- already has rather than protect it from anything new.
      tab_enabled TINYINT(1) NOT NULL DEFAULT 1,
      updated_by  CHAR(36)   NULL,
      updated_at  DATETIME   NOT NULL DEFAULT CURRENT_TIMESTAMP
                             ON UPDATE CURRENT_TIMESTAMP
    )`));
  const { rows } = await db.query('SELECT id FROM onsite_settings WHERE id = 1');
  if (rows.length) return;
  await db.query('INSERT INTO onsite_settings (id, tab_enabled) VALUES (1, 1)');
  log('Schema: onsite_settings created — the On Site Employees tab is on.');
}

async function ensureOnsiteRanges(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS onsite_ranges (
      id           CHAR(36)     NOT NULL PRIMARY KEY,
      -- The range id the day rows carry in user_day_status.request_id. NULL is
      -- impossible here: a backfilled single day is given one, so that every
      -- header can find its days by the same join as every other.
      range_id     CHAR(36)     NOT NULL,
      user_id      CHAR(36)     NOT NULL,
      -- The On Site Client, as the sub-option KEY the timesheet files against
      -- (src/timesheets.js subOptionsFor). NULL only for a pre-Prompt-78 mark,
      -- which the tab shows as an em dash rather than inventing a client.
      onsight_sub  VARCHAR(96)  NULL,
      -- The studio client, optional and separate: an admin may record both.
      client_id    CHAR(36)     NULL,
      from_date    DATE         NOT NULL,
      until_date   DATE         NOT NULL,
      note         VARCHAR(500) NULL,
      created_by   CHAR(36)     NULL,
      created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      -- THE OPTIMISTIC-CONCURRENCY VERSION, a counter and NOT updated_at.
      --
      -- The first version of this used the timestamp, and the probe caught it
      -- returning 200 where it should have returned 409: DATETIME keeps
      -- seconds, so two edits inside the same second carry the same version
      -- and the second one silently overwrites the first. Two admins saving
      -- the same entry within a second of each other is not a far-fetched
      -- case -- it is precisely the race this field exists to catch, and a
      -- timestamp cannot see it. A counter can, whatever the clock does.
      version      INT          NOT NULL DEFAULT 1,
      updated_by   CHAR(36)     NULL,
      updated_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP
                                ON UPDATE CURRENT_TIMESTAMP,
      -- SOFT DELETE ONLY. The brief asks for it and the reason is the same one
      -- clearRange() makes about past days: the timesheet is a record of what
      -- was done, and an entry somebody acted on should still be findable.
      deleted_at   DATETIME     NULL,
      deleted_by   CHAR(36)     NULL,
      UNIQUE KEY uq_onsite_range (range_id),
      KEY idx_onsite_user (user_id, from_date),
      KEY idx_onsite_until (until_date)
    )`));

  await db.query('ALTER TABLE onsite_ranges ADD CONSTRAINT fk_osr_user '
    + 'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE')
    .catch(() => {});

  /* WHICH PART OF THE DAY (Prompt 100), added rather than assumed.
   *
   * There was no such column, and the fill read a missing one as a HALF: every
   * On Site day was filed as four hours labelled "(second half)" while the
   * exact-hours rule went on asking for eight. The default here is 'full'
   * because that is what every existing row IS -- nobody could have chosen a
   * half, there was nothing to choose it with -- so the backfill is the
   * default and no row needs rewriting. */
  const { rows: part } = await db.query(
    `SELECT 1 AS present FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'onsite_ranges'
        AND COLUMN_NAME = 'day_part'`
  ).catch(() => ({ rows: [{ present: 1 }] }));
  if (!part.length) {
    await db.query(
      "ALTER TABLE onsite_ranges ADD COLUMN day_part VARCHAR(16) NOT NULL "
      + "DEFAULT 'full' AFTER until_date"
    );
    log('Schema: added onsite_ranges.day_part, so an On Site day fills the whole day '
      + 'unless somebody chose a half.');
  }

  /* ALREADY BACKFILLED? The table being non-empty is not the test — a studio
     could have made an entry through the new tab before this step ran on a
     replica. The test is whether any LIVE on-site day row has no header. */
  const { rows: orphans } = await db.query(
    `SELECT s.user_id AS userId, s.request_id AS rangeId, s.id AS rowId,
            MIN(s.\`date\`) AS fromDate, MAX(s.\`date\`) AS untilDate
       FROM user_day_status s
       LEFT JOIN onsite_ranges r
              ON r.range_id = COALESCE(s.request_id, s.id)
      WHERE s.kind = 'onsight' AND s.cleared_at IS NULL AND r.id IS NULL
      GROUP BY s.user_id, s.request_id, s.id`
  ).catch(() => ({ rows: [] }));
  if (!orphans.length) return;

  /* ONE HEADER PER GROUP. COALESCE(request_id, id) is the whole of the second
     case: a pre-Prompt-78 row becomes its own range, keyed by the row's own
     id, so it is a one-day entry that joins back to exactly itself. */
  let made = 0;
  let singles = 0;
  for (const o of orphans) {
    const rangeId = o.rangeId || o.rowId;
    if (!o.rangeId) singles += 1;
    /* The earliest day's details, which is what the press recorded. */
    const { rows: first } = await db.query(
      `SELECT onsight_sub, client_id, note, set_by, set_at
         FROM user_day_status
        WHERE kind = 'onsight' AND cleared_at IS NULL
          AND user_id = $1 AND COALESCE(request_id, id) = $2
        ORDER BY \`date\` LIMIT 1`,
      [o.userId, rangeId]
    ).catch(() => ({ rows: [] }));
    const d = first[0] || {};
    await db.query(
      `INSERT IGNORE INTO onsite_ranges
         (id, range_id, user_id, onsight_sub, client_id, from_date, until_date,
          note, created_by, created_at, updated_by, updated_at)
       VALUES (UUID(), $1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9, NOW()), $8,
               COALESCE($9, NOW()))`,
      [rangeId, o.userId, d.onsight_sub || null, d.client_id || null,
        o.fromDate, o.untilDate, d.note || null, d.set_by || null, d.set_at || null]
    ).catch(() => {});
    made += 1;
  }
  log(`Schema: onsite_ranges backfilled — ${made} entr${made === 1 ? 'y' : 'ies'}`
    + `${singles ? `, ${singles} of them single days from before the range existed` : ''}.`);
}

async function ensureProjectHold(db, log) {
  const has = async (table, column) => {
    const { rows } = await db.query(
      `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = $1 AND COLUMN_NAME = $2`,
      [table, column]
    );
    return rows.length > 0;
  };

  const added = [];
  for (const [column, type] of [
    ['on_hold', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['held_at', 'DATETIME NULL'],
    ['held_by', 'CHAR(36) NULL'],
    ['hold_reason', 'VARCHAR(500) NULL'],
  ]) {
    if (await has('projects', column)) continue;
    await db.query(`ALTER TABLE projects ADD COLUMN ${column} ${type}`);
    added.push(`projects.${column}`);
  }
  if (added.includes('projects.on_hold')) {
    await db.query('ALTER TABLE projects ADD KEY idx_projects_on_hold (on_hold)')
      .catch(() => { /* an index this deployment's user may not add */ });
  }

  /* THROUGH applyTableOptions, like every other table in this file. A guard
     test asserts each one is created with the schema's own collation — a table
     made with the server's default instead collates its CHAR(36) keys
     differently from the tables it joins to, which on some deployments makes a
     join silently match nothing. Mine skipped it; the guard caught it. */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS project_hold_log (
    id         CHAR(36)    NOT NULL PRIMARY KEY,
    seq        BIGINT      NOT NULL AUTO_INCREMENT UNIQUE,
    project_id CHAR(36)    NOT NULL,
    action     VARCHAR(16) NOT NULL,
    user_id    CHAR(36)    NULL,
    reason     VARCHAR(500) NULL,
    at         DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_phl_project (project_id, seq)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  /* THE FOREIGN KEYS TOLERANTLY, the bargain every table in this file makes
     with shared hosting: a deployment whose user cannot create constraints
     still gets a working feature. */
  await db.query('ALTER TABLE project_hold_log ADD CONSTRAINT fk_phl_project '
    + 'FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE')
    .catch(() => {});
  await db.query('ALTER TABLE project_hold_log ADD CONSTRAINT fk_phl_user '
    + 'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL')
    .catch(() => {});

  /* AND THE TWO SWITCHES' OWN ROW. Its own table rather than a column on an
     existing settings row, for the reason src/history-settings.js gives: two
     sections sharing a row is how one silently resets the other's values. */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS project_hold_settings (
    id             TINYINT(1)  NOT NULL PRIMARY KEY,
    enabled        TINYINT(1)  NOT NULL DEFAULT 1,
    require_reason TINYINT(1)  NOT NULL DEFAULT 0,
    updated_by     CHAR(36)    NULL,
    updated_at     DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP
                               ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
  await db.query('ALTER TABLE project_hold_settings ADD CONSTRAINT fk_phs_user '
    + 'FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL')
    .catch(() => {});

  if (added.length) {
    log(`Schema: added ${added.join(', ')} and project_hold_log. `
      + 'Every existing project is off Hold — the default says so.');
  }
}



/* THE NEXT-WORKING-DAY RESUME (Prompt 95): its switch, and its ledger.
 *
 * ===========================================================================
 * WHY A LEDGER AND NOT A QUEUE.
 *
 * The resume itself is driven by the PAUSED SESSION ROW, as it has been since
 * the lunch resume was built: src/work-log.js's resumeOverdue() reads the open
 * sessions that were put down with a day-end reason and starts them again
 * through the same start() a person's button calls. Building a second queue to
 * drive the same resume would be a second answer to "should this come back",
 * and the two would disagree the first time a session was closed by something
 * that forgot to dequeue it.
 *
 * So this table does not DRIVE anything. It RECORDS: one row per day-end pause,
 * saying what was queued and what became of it — resumed, or lapsed and why.
 * That is what makes a timer that did not come back answerable on screen and in
 * scripts/time-audit.js rather than only in a server log, and it is what the
 * one-working-day staleness rule is read from.
 *
 * eligible_date is the IST date the resume is FOR. A row still pending after
 * that date has missed its day and lapses, which is the whole of the staleness
 * rule: the brief asks for exactly one working day of patience, and a date is a
 * clearer way to say that than an age in hours.
 */
async function ensureAutoResume(db, log = console.log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS auto_resume_settings (
    id         TINYINT(1)  NOT NULL PRIMARY KEY,
    enabled    TINYINT(1)  NOT NULL DEFAULT 1,
    updated_by CHAR(36)    NULL,
    updated_at DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP
                           ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
  await db.query('ALTER TABLE auto_resume_settings ADD CONSTRAINT fk_ars_user '
    + 'FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL')
    .catch(() => {});

  const fresh = await db.query('SELECT 1 FROM pending_timer_resumes LIMIT 1')
    .then(() => false).catch(() => true);

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS pending_timer_resumes (
    id                CHAR(36)     NOT NULL PRIMARY KEY,
    user_id           CHAR(36)     NOT NULL,
    asset_id          CHAR(36)     NOT NULL,
    source_session_id CHAR(36)     NULL,
    created_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- The IST date the resume is for: the person's next working day.
    eligible_date     DATE         NOT NULL,
    -- pending | done | lapsed
    state             VARCHAR(16)  NOT NULL DEFAULT 'pending',
    -- Why it lapsed, or which reason closed the session it came from.
    reason            VARCHAR(64)  NULL,
    resolved_at       DATETIME     NULL,
    resumed_session_id CHAR(36)    NULL,
    -- ONE PENDING ROW PER SESSION, enforced rather than checked: the sweep runs
    -- every minute and a second row for the same pause would resume it twice.
    UNIQUE KEY uq_ptr_source (source_session_id),
    KEY idx_ptr_due (state, eligible_date),
    KEY idx_ptr_user (user_id, eligible_date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
  await db.query('ALTER TABLE pending_timer_resumes ADD CONSTRAINT fk_ptr_user '
    + 'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE')
    .catch(() => {});
  await db.query('ALTER TABLE pending_timer_resumes ADD CONSTRAINT fk_ptr_asset '
    + 'FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE')
    .catch(() => {});

  /* NOTHING IS BACKFILLED. A session paused before this deployment has no
     ledger row and so no resume is owed for it: inventing rows for last week's
     pauses would hand people timers they stopped expecting days ago. The ledger
     starts empty and fills from the next day-end pause onwards. */
  if (fresh) log('Schema: added auto_resume_settings and pending_timer_resumes. '
    + 'The ledger starts empty — no past pause is owed a resume.');
}


/* The manual timesheet.
 *
 * Three tables that arrive together — a week has no meaning without its lines,
 * and neither is auditable without the trail — so they are one step. Created
 * with IF NOT EXISTS and the foreign keys added tolerantly, the same bargain
 * every table here makes with shared hosting: a deployment whose user cannot
 * create constraints still gets a working timesheet. */
async function ensureTimesheets(db, log) {
  const table = async (name) => {
    const { rows } = await db.query(
      `SELECT TABLE_NAME AS n FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = $1`, [name]
    );
    return rows.length > 0;
  };
  const columns = async (name) => {
    const { rows } = await db.query(
      `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = $1`, [name]
    );
    return rows.map((r) => r.n);
  };
  const fk = async (sql) => { await db.query(sql).catch(() => {}); };

  if (!(await table('timesheet_days'))) {
    await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS timesheet_days (
        id           CHAR(36)     NOT NULL PRIMARY KEY,
        user_id      CHAR(36)     NOT NULL,
        work_date    DATE         NOT NULL,
        status       VARCHAR(16)  NOT NULL DEFAULT 'draft',
        submitted_at DATETIME     NULL,
        decided_by   CHAR(36)     NULL,
        decider_email VARCHAR(191) NULL,
        decided_at   DATETIME     NULL,
        rejection_reason TEXT     NULL,
        created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_tsd_user_day (user_id, work_date),
        KEY idx_tsd_status (status, work_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
    await fk('ALTER TABLE timesheet_days ADD CONSTRAINT fk_tsd_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE');
    await fk('ALTER TABLE timesheet_days ADD CONSTRAINT fk_tsd_decider FOREIGN KEY (decided_by) REFERENCES users(id) ON DELETE SET NULL');
    log('Schema: added timesheet_days.');
  }

  if (!(await table('timesheet_entries'))) {
    await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS timesheet_entries (
        id          CHAR(36)     NOT NULL PRIMARY KEY,
        user_id     CHAR(36)     NOT NULL,
        entry_date  DATE         NOT NULL,
        /* Nullable: a line is a number of hours now. These two hold the clock
           span for lines filed while the form asked for one, and stay empty on
           everything filed since. */
        start_min   SMALLINT     NULL,
        end_min     SMALLINT     NULL,
        client_id   CHAR(36)     NULL,
        project_id  CHAR(36)     NULL,
        asset_id    CHAR(36)     NULL,
        non_project VARCHAR(32)  NULL,
        hours       DECIMAL(5,2) NOT NULL,
        notes       TEXT         NULL,
        created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        KEY idx_tse_user_day (user_id, entry_date),
        KEY idx_tse_date (entry_date),
        KEY idx_tse_project (project_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
    await fk('ALTER TABLE timesheet_entries ADD CONSTRAINT fk_tse_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE');
    await fk('ALTER TABLE timesheet_entries ADD CONSTRAINT fk_tse_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE SET NULL');
    await fk('ALTER TABLE timesheet_entries ADD CONSTRAINT fk_tse_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL');
    await fk('ALTER TABLE timesheet_entries ADD CONSTRAINT fk_tse_asset FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE SET NULL');
    log('Schema: added timesheet_entries.');
  }

  if (!(await table('timesheet_events'))) {
    await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS timesheet_events (
        id          CHAR(36)     NOT NULL PRIMARY KEY,
        seq         BIGINT       NOT NULL AUTO_INCREMENT UNIQUE,
        user_id     CHAR(36)     NULL,
        work_date   DATE         NOT NULL,
        action      VARCHAR(32)  NOT NULL,
        actor_id    CHAR(36)     NULL,
        actor_email VARCHAR(191) NULL,
        detail      TEXT         NULL,
        created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_tsev_sheet (user_id, work_date, seq)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
    await fk('ALTER TABLE timesheet_events ADD CONSTRAINT fk_tsev_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL');
    await fk('ALTER TABLE timesheet_events ADD CONSTRAINT fk_tsev_actor FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL');
    log('Schema: added timesheet_events.');
  }

  /* --- from the weekly shape to the daily one ------------------------------

     The timesheet shipped submitting a week at a time, with a typed number of
     hours. The studio then asked for a working window, a lunch break and a
     daily cycle, and none of those can be expressed as "3.5 hours, some week".
     So this carries a deployment that already ran the first version across,
     rather than leaving it holding tables the code no longer reads.

     Two judgement calls, stated because neither is derivable from the data:

       the clock   an old line has no start or end. It is laid out from 09:30
                   forwards, in order, stepping over the lunch hour, so the
                   HOURS are preserved exactly and the times are plausible
                   rather than precisely invented. Anybody who cares can
                   correct them; the alternative was discarding hours somebody
                   actually worked.

       the status  a week's status is copied onto every day in that week that
                   has lines. An approved week was approved as a whole, so each
                   of its days was approved along with it.
  */
  const entryColumns = await columns('timesheet_entries');
  if (entryColumns.includes('week_start') && !entryColumns.includes('start_min')) {
    for (const sql of [
      'ALTER TABLE timesheet_entries ADD COLUMN start_min SMALLINT NOT NULL DEFAULT 570 AFTER entry_date',
      'ALTER TABLE timesheet_entries ADD COLUMN end_min SMALLINT NOT NULL DEFAULT 1050 AFTER start_min',
    ]) await db.query(sql).catch(() => {});

    /* Laid end to end per person per day. Done here rather than in SQL because
       it is a running total, which SQL can express and nobody can read. */
    const { rows: lines } = await db.query(
      'SELECT id, user_id, entry_date, hours FROM timesheet_entries ORDER BY user_id, entry_date, created_at'
    );
    const cursor = new Map();
    for (const line of lines) {
      const key = String(line.user_id) + '|' + String(line.entry_date).slice(0, 10);
      let at = cursor.has(key) ? cursor.get(key) : 570;   // 09:30
      const minutes = Math.round(Number(line.hours) * 60);
      if (at < 780 && at + minutes > 780) at = 840;        // never sit across lunch
      const end = Math.min(at + minutes, 1140);             // and never past 19:00
      await db.query('UPDATE timesheet_entries SET start_min = $1, end_min = $2 WHERE id = $3',
        [at, end, line.id]).catch(() => {});
      cursor.set(key, end === 780 ? 840 : end);
    }
    await db.query('ALTER TABLE timesheet_entries DROP COLUMN week_start').catch(() => {});
    log('Schema: gave ' + lines.length + ' timesheet line(s) a start and end time, and dropped week_start.');
  }

  if (await table('timesheet_weeks')) {
    const { rows: weeks } = await db.query('SELECT * FROM timesheet_weeks');
    let carried = 0;
    for (const week of weeks) {
      const { rows: days } = await db.query(
        `SELECT DISTINCT entry_date FROM timesheet_entries
          WHERE user_id = $1 AND entry_date BETWEEN $2 AND DATE_ADD($2, INTERVAL 6 DAY)`,
        [week.user_id, week.week_start]
      );
      for (const day of days) {
        await db.query(
          `INSERT IGNORE INTO timesheet_days
             (id, user_id, work_date, status, submitted_at, decided_by, decider_email, decided_at, rejection_reason)
           VALUES (UUID(),$1,$2,$3,$4,$5,$6,$7,$8)`,
          [week.user_id, day.entry_date, week.status, week.submitted_at, week.decided_by,
           week.decider_email, week.decided_at, week.rejection_reason]
        ).catch(() => {});
        carried += 1;
      }
    }
    await db.query('DROP TABLE timesheet_weeks').catch(() => {});
    log('Schema: carried ' + carried + ' timesheet day(s) over from the weekly cycle, and dropped timesheet_weeks.');
  }

  const eventColumns = await columns('timesheet_events');
  if (eventColumns.includes('week_start') && !eventColumns.includes('work_date')) {
    await db.query('ALTER TABLE timesheet_events CHANGE week_start work_date DATE NOT NULL').catch(() => {});
    log('Schema: the timesheet audit trail now keys on the day.');
  }
}

// assets.reference_link, and authorship on the checklist.
//
// The checklist extends the tasks table that is already there rather than
// arriving as a second one. Existing rows keep working: created_by is NULL on
// the three tasks every asset has been seeded with since the beginning, which
// is exactly right — nobody typed those.
async function ensureAssetPanelColumns(db, log) {
  const has = async (table, column) => {
    const { rows } = await db.query(
      `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = $1 AND COLUMN_NAME = $2`,
      [table, column]
    );
    return rows.length > 0;
  };

  const added = [];
  if (!(await has('assets', 'reference_link'))) {
    await db.query('ALTER TABLE assets ADD COLUMN reference_link VARCHAR(2048) NULL AFTER description');
    added.push('assets.reference_link');
  }
  /* The lead's own notes, which arrived with the nine-column asset import.
     Checked on its own, like everything else here — see the note below about a
     step that can never complete. */
  if (!(await has('assets', 'lead_notes'))) {
    await db.query('ALTER TABLE assets ADD COLUMN lead_notes TEXT NULL AFTER reference_link');
    added.push('assets.lead_notes');
  }
  /* When the work is scheduled to begin, beside the date it is due. Nullable,
     and null means what it always did: nothing scheduled, so nothing to wait
     for. Next to due_date because the two are read together everywhere. */
  if (!(await has('assets', 'start_date'))) {
    await db.query('ALTER TABLE assets ADD COLUMN start_date DATE NULL AFTER due_date');
    added.push('assets.start_date');
  }
  // Each column checked on its own.
  //
  // These two were gated on one probe: if created_by was absent but created_at
  // present — a half-applied run, or one column dropped by hand — the second
  // ALTER threw "duplicate column", the whole step failed, and it failed the
  // same way on every subsequent boot. A step that can never complete is how a
  // deployment ends up permanently serving code against a schema it lacks,
  // which is the outage this whole change exists to prevent.
  const hadCreatedBy = await has('tasks', 'created_by');
  if (!hadCreatedBy) {
    await db.query('ALTER TABLE tasks ADD COLUMN created_by CHAR(36) NULL');
    added.push('tasks.created_by');
  }
  if (!(await has('tasks', 'created_at'))) {
    await db.query('ALTER TABLE tasks ADD COLUMN created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP');
    added.push('tasks.created_at');
  }
  if (!hadCreatedBy) {
    try {
      await db.query('ALTER TABLE tasks ADD CONSTRAINT fk_tasks_author FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL');
    } catch (err) {
      log(`Schema: tasks.created_by added, but its foreign key was refused — ${err.sqlMessage || err.message}`);
    }
  }
  if (added.length) log(`Schema: added ${added.join(', ')}.`);
}

// The 'assigned' state, and the work_sessions table behind time recording.
//
// The status CHECK constraint has to be rebuilt to admit the new value —
// MySQL/MariaDB cannot widen one in place. Existing rows are untouched: an
// asset that was in_progress under the old rule stays in_progress, because its
// work genuinely had started; only assignments made from now on land in
// 'assigned' and wait for the assignee to accept.
// The work_sessions table: when work started and when it was handed in.
//
// Its own step, separate from the status constraint below it. They used to be
// one, with the table first — so on a database where creating the table failed,
// the step threw and the constraint repair underneath it never ran at all. That
// is not a hypothetical: a deployment reported both
// "work_sessions unavailable (ER_NO_SUCH_TABLE)" and a status constraint still
// rejecting 'assigned', from this single cause. Two jobs, two steps, each
// isolated by the runner.
async function ensureWorkSessions(db, log) {
  const { rows: table } = await db.query(
    `SELECT TABLE_NAME AS t FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'work_sessions'`
  );
  if (table.length) return;

  // Without the foreign keys, then with them. A referential constraint can be
  // refused for reasons that have nothing to do with this table — a collation
  // that does not match assets.id, an engine mismatch, a user without
  // REFERENCES — and losing the whole table to that would turn time recording off
  // for a reason nobody could see. The cascade is a nicety; the table is not.
  await db.query(await applyTableOptions(db, `CREATE TABLE work_sessions (
    id         CHAR(36)  NOT NULL PRIMARY KEY,
    asset_id   CHAR(36)  NOT NULL,
    user_id    CHAR(36)  NULL,
    round      INT       NOT NULL DEFAULT 1,
    started_at DATETIME  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ended_at   DATETIME  NULL,
    seconds    INT       NULL,
    ended_reason VARCHAR(24) NULL,
    KEY idx_ws_asset (asset_id),
    KEY idx_ws_open (asset_id, ended_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
  log('Schema: added work_sessions — the auditable log of when work started and was handed in.');

  for (const [name, sql] of [
    ['fk_ws_asset', 'ALTER TABLE work_sessions ADD CONSTRAINT fk_ws_asset FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE'],
    ['fk_ws_user', 'ALTER TABLE work_sessions ADD CONSTRAINT fk_ws_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL'],
  ]) {
    try {
      await db.query(sql);
    } catch (err) {
      log(`Schema: work_sessions was created, but ${name} was refused — ${err.sqlMessage || err.message}`);
      log('         Time recording works; deleting an asset will not clear its sessions automatically.');
    }
  }
}

// Assignment episodes: who has held an asset, in order.
//
// Its own step for the same reason work_sessions is: a table that cannot be
// created must not take the repair below it down with it.
async function ensureAssignmentEpisodes(db, log) {
  const { rows: table } = await db.query(
    `SELECT TABLE_NAME AS t FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'asset_assignments'`
  );
  if (!table.length) {
    await db.query(await applyTableOptions(db, `CREATE TABLE asset_assignments (
      id            CHAR(36)     NOT NULL PRIMARY KEY,
      seq           BIGINT       NOT NULL AUTO_INCREMENT UNIQUE,
      asset_id      CHAR(36)     NOT NULL,
      user_id       CHAR(36)     NULL,
      assigned_by_id CHAR(36)    NULL,
      assigned_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      status_at_assignment VARCHAR(32) NOT NULL,
      ended_at      DATETIME     NULL,
      ended_status  VARCHAR(32)  NULL,
      ended_reason  VARCHAR(32)  NULL,
      KEY idx_aa_asset (asset_id, seq),
      KEY idx_aa_open (asset_id, ended_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
    log('Schema: added asset_assignments — who has held each asset, in order.');

    for (const [name, statement] of [
      ['fk_aa_asset', 'ALTER TABLE asset_assignments ADD CONSTRAINT fk_aa_asset FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE'],
      ['fk_aa_user', 'ALTER TABLE asset_assignments ADD CONSTRAINT fk_aa_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL'],
    ]) {
      try {
        await db.query(statement);
      } catch (err) {
        log(`Schema: asset_assignments was created, but ${name} was refused — ${err.sqlMessage || err.message}`);
      }
    }
  }

  // Added after the table shipped, so an existing one needs it patched in.
  const { rows: endedStatus } = await db.query(
    `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'asset_assignments' AND COLUMN_NAME = 'ended_status'`
  );
  if (!endedStatus.length) {
    await db.query('ALTER TABLE asset_assignments ADD COLUMN ended_status VARCHAR(32) NULL AFTER ended_at');
  }

  // Which episode a stretch of work belongs to. Behind its own probe, so a
  // half-applied run repairs itself rather than failing here forever.
  const { rows: column } = await db.query(
    `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'work_sessions' AND COLUMN_NAME = 'assignment_id'`
  );
  if (!column.length) {
    const { rows: ws } = await db.query(
      `SELECT TABLE_NAME AS t FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'work_sessions'`
    );
    if (ws.length) {
      await db.query('ALTER TABLE work_sessions ADD COLUMN assignment_id CHAR(36) NULL');
      await db.query('ALTER TABLE work_sessions ADD KEY idx_ws_assignment (assignment_id)');
      log('Schema: work_sessions rows now say which assignment they belong to.');
    }
  }

  // Every asset that already has somebody on it gets an open episode, so the
  // Assets List and the work log have something to attribute to from the first
  // page load rather than only for work assigned after this deployment.
  const { rows: gap } = await db.query(
    `SELECT COUNT(*) AS n FROM assets a
      WHERE a.assignee_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM asset_assignments x WHERE x.asset_id = a.id AND x.ended_at IS NULL)`
  );
  if (Number(gap[0].n)) {
    await db.query(
      `INSERT INTO asset_assignments (id, asset_id, user_id, assigned_by_id, assigned_at, status_at_assignment)
       SELECT UUID(), a.id, a.assignee_id, a.created_by, a.created_at, a.\`status\`
         FROM assets a
        WHERE a.assignee_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM asset_assignments x WHERE x.asset_id = a.id AND x.ended_at IS NULL)`
    );
    log(`Schema: opened an assignment record for ${Number(gap[0].n)} asset(s) that already had somebody on them.`);

    // Their existing sessions belong to that episode. Without this the first
    // page load would show every historical hour as unattributed and the
    // current assignee's counter as nothing, which is the opposite of true.
    try {
      await db.query(
        `UPDATE work_sessions w
           JOIN asset_assignments ass ON ass.asset_id = w.asset_id AND ass.ended_at IS NULL
            SET w.assignment_id = ass.id
          WHERE w.assignment_id IS NULL`
      );
    } catch (err) {
      log(`Schema: existing work sessions could not be attributed to an assignment — ${err.sqlMessage || err.message}`);
    }
  }
}

// Widen the assets status constraint so it admits every state the app writes.
async function ensureStatusConstraint(db, log) {
  // Widen the status constraint so it admits every state the app can write.
  //
  // Three mistakes have lived in this one step.
  //
  // The first: it decided whether to act by reading the constraint's text from
  // information_schema.CHECK_CONSTRAINTS, and when that read returned nothing
  // (the view does not exist on MySQL 5.7, and is not always readable) it
  // concluded there was nothing to do. So on a database where the constraint
  // was real but unreadable, the rebuild never ran, and every write that lands
  // an asset in 'assigned' failed with a CHECK violation.
  //
  // The second, and worse because it reported success: it dropped and read
  // back BY NAME. A database whose status constraint is under a different name
  // — an older schema, or a table recreated by a hosting panel's import — kept
  // that constraint untouched, gained a second, wider one called
  // chk_assets_status, and then read the new one back and logged "the status
  // constraint now admits 'assigned'". MySQL and MariaDB enforce every CHECK on
  // a table, so the old narrow one still rejected the write. Creating an asset
  // with an assignee then failed *after* the asset row was already inserted,
  // leaving exactly the thing this was supposed to prevent: an asset with an
  // assignee, a status of not_started, and no checklist.
  //
  // The third, which is why the second fix did not take on MySQL 8: it searched
  // the clause for "'not_started'", and MySQL 8 renders string literals in
  // CHECK_CLAUSE with a charset introducer and escaped quotes —
  // _utf8mb4\'not_started\' — so the search matched nothing and an auto-named
  // constraint, assets_chk_2, kept rejecting every write of 'assigned'. Clauses
  // are normalized before they are read now; see normalizeCheckClause.
  //
  // So: find them by what they constrain, not by what they are called — the
  // same way the type and priority constraints are already handled — and act
  // unless every one of them is positively confirmed current.
  const stale = await staleStatusConstraints(db);
  if (stale === null || stale.length) {
    for (const name of (stale || []).map((c) => c.name)) {
      try {
        await db.query(`ALTER TABLE assets DROP CONSTRAINT \`${name}\``);
      } catch {
        try {
          await db.query(`ALTER TABLE assets DROP CHECK \`${name}\``);
        } catch {
          log(`Schema: could not drop the stale status constraint "${name}". Assigning an asset will`);
          log('         keep failing until it is dropped by hand or this user is granted ALTER.');
        }
      }
    }
    // When the constraints could not be read at all, the named one is still the
    // best guess at what is there — drop it blind before adding it back.
    if (stale === null) {
      try {
        await db.query('ALTER TABLE assets DROP CONSTRAINT chk_assets_status');
      } catch {
        try { await db.query('ALTER TABLE assets DROP CHECK chk_assets_status'); } catch { /* absent */ }
      }
    }
    try {
      await db.query(`ALTER TABLE assets ADD CONSTRAINT chk_assets_status CHECK (\`status\` IN (
        ${STATUS_VALUES.map((v) => `'${v}'`).join(',')}
      ))`);
    } catch (err) {
      // Adding it back is not the important half — nothing rejects a valid
      // status without it. Dropping the stale one was.
      if (!/duplicate|exists/i.test(err.sqlMessage || err.message || '')) throw err;
    }

    // Verify rather than assume, and verify ALL of them.
    const after = await staleStatusConstraints(db);
    if (after === null) {
      log("Schema: the status constraint was rebuilt to admit 'assigned', but this database will not");
      log('         report its constraints, so that cannot be confirmed from here. If assigning an');
      log('         asset fails with a constraint error, apply the CHECK from sql/schema.sql by hand.');
    } else if (after.length) {
      log(`Schema: *** ${after.length} status constraint(s) still reject a valid status: `
        + `${after.map((c) => c.name).join(', ')}. Assigning an asset and creating one with an`);
      log('         assignee will both fail until they are dropped. Apply the CHECK from');
      log('         sql/schema.sql by hand, or grant this database user ALTER on assets.');
    } else {
      log("Schema: the status constraint now admits every current status. Existing assets are untouched.");
    }
  }
}

// Every status the app can write. One list, used to build the constraint and to
// judge whether an existing one is current.
const STATUS_VALUES = [
  'not_started', 'assigned', 'in_progress', 'pending_tl_review', 'tl_changes_requested',
  /* TL Approved: past the first gate, waiting on the lead to choose the route
     onward. Added to this list means the startup repair notices the existing
     CHECK constraint no longer admits every status the app can write, drops it
     and writes a current one — which is the whole reason this list exists. */
  'tl_approved',
  'pending_cd_review', 'cd_changes_requested', 'approved_for_client',
  'awaiting_client_feedback', 'delivered',
  /* Game Feedback: a bug raised from the build, sending the asset back. Added here
     means the startup repair notices the existing CHECK no longer admits every
     status the app can write, drops it and writes a current one — which is the whole
     reason this list exists. Three other places carry this vocabulary and all of
     them have to agree: the CHECK in sql/schema.sql, STATES in
     src/asset-workflow.js, and STATUSES in public/index.html. */
  'game_feedback',
];

// Every CHECK constraint on `assets` that constrains `status` and does not admit
// all of STATUS_VALUES — whatever it is called. Null means this database will
// not report its constraints, which is "unknown", never "none".
async function staleStatusConstraints(db) {
  const { rows } = await db.query(
    `SELECT cc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS clause
       FROM information_schema.CHECK_CONSTRAINTS cc
       JOIN information_schema.TABLE_CONSTRAINTS tc
         ON tc.CONSTRAINT_NAME   = cc.CONSTRAINT_NAME
        AND tc.CONSTRAINT_SCHEMA = cc.CONSTRAINT_SCHEMA
      WHERE tc.TABLE_NAME = 'assets'
        AND tc.CONSTRAINT_TYPE = 'CHECK'
        AND tc.CONSTRAINT_SCHEMA = DATABASE()`
  ).catch(() => ({ rows: null }));
  if (rows === null) return null;
  return rows.filter((r) => {
    const clause = normalizeCheckClause(r.clause);
    // Only the ones enumerating statuses. `not_started` appears in every
    // version of this constraint there has ever been, which is what identifies
    // it without relying on its name.
    if (!/\bstatus\b/i.test(clause) || !clause.includes("'not_started'")) return false;
    return STATUS_VALUES.some((v) => !clause.includes(`'${v}'`));
  });
}

// Assets that already had somebody on them when the 'assigned' state arrived.
//
// Under the old rule, assigning an asset moved it straight to in_progress, so
// "has an assignee" and "is Not Assigned" could not both be true. Under the new
// rule they can, and on any database that predates it they were: a projectful
// of assets showing an assignee's avatar in the Not Assigned column, because
// nothing re-ran the assign transition over rows that were already there.
//
// Rows that are further down the pipeline are left exactly as they are — only
// the contradiction is repaired, and only in the one direction that is not a
// judgement call. No asset_events row is written, because no one performed this
// assignment now; the original event, where there was one, is still the record.
async function backfillAssignedStatus(db, log) {
  const { rows: stuck } = await db.query(
    "SELECT COUNT(*) AS n FROM assets WHERE assignee_id IS NOT NULL AND `status` = 'not_started'"
  );
  const count = Number(stuck[0].n);
  if (!count) return;
  await db.query(
    "UPDATE assets SET `status` = 'assigned', routed_to_id = COALESCE(routed_to_id, assignee_id) "
    + "WHERE assignee_id IS NOT NULL AND `status` = 'not_started'"
  );
  log(`Schema: ${count} asset(s) had an assignee but still read as Not Assigned. Moved to Assigned.`);
}

// Roles that should run the first review gate but were never given it.
//
// review.tl used to come only from a role's TIER, so nine roles across
// Supervision, Creative Direction and Production never had it — Project Manager
// and Producer among them — and the review controls were missing for everyone
// holding them. The default is fixed in role-permissions.js; this brings
// databases that were seeded under the old one into line.
//
// Only rows still marked as seeded by the system are touched. If an
// administrator has turned this permission off for a role, that is a decision,
// and a migration must not quietly reverse it — updated_by_email is what tells
// the two apart.
async function ensureReviewGateDefaults(db, log) {
  const keys = roleKeys().filter((k) => {
    const def = roleDef(k);
    return def && rolePermissions.TL_REVIEW_GROUPS.includes(def.group);
  });
  if (!keys.length) return;

  const holes = keys.map((_, i) => `$${i + 1}`).join(',');
  const { rows } = await db.query(
    `SELECT role_key FROM role_permissions
      WHERE permission_key = 'review.tl' AND enabled = 0
        AND (updated_by_email IS NULL OR updated_by_email = 'system')
        AND role_key IN (${holes})`,
    keys
  );
  if (!rows.length) return;

  await db.query(
    `UPDATE role_permissions SET enabled = 1, updated_by_email = 'system'
      WHERE permission_key = 'review.tl' AND enabled = 0
        AND (updated_by_email IS NULL OR updated_by_email = 'system')
        AND role_key IN (${holes})`,
    keys
  );
  log(`Schema: TL Review Actions granted to ${rows.length} role(s) that run the first review gate:`);
  log(`         ${rows.map((r) => r.role_key).join(', ')}.`);
}


/* THE LEAD-LEVEL HOLD KEY, ON EXISTING INSTALLS.
 *
 * asset.hold_any arrived with the FOURTH report of the Hold button. Its default
 * is `impliedBy: has('leadsTeam')` in the catalogue, which is what a NEW studio
 * gets; a studio that already has role_permissions rows has a row per key per
 * designation, written when that designation was first seeded, and a key added
 * to the catalogue afterwards is filled in at its default by topUpRole — as
 * ENABLED where the default says so. So on most installs this step finds nothing
 * to do, which is correct and is why it is quiet.
 *
 * WHAT IT IS ACTUALLY FOR: the install where a row already exists and is off.
 * That happens when a designation was seeded, the key was added, topUpRole wrote
 * it, and then it was turned off — or where a studio's roles table carries a
 * lead-tier designation added in Settings after the catalogue grew. Either way
 * the question is the same one ensureReviewGateDefaults next door answers for
 * review.tl, and the answer is the same:
 *
 * ONLY ROWS STILL MARKED AS SEEDED BY THE SYSTEM ARE TOUCHED. If an
 * administrator has turned this off for a designation, that is a decision, and a
 * migration must not quietly reverse it on the next deploy — updated_by_email is
 * what tells the two apart, and tests/hold-migration.test.js pins it by
 * revoking as a named admin and running the migration twice.
 *
 * AND ONLY DESIGNATIONS THE CATALOGUE ITSELF WOULD GIVE IT TO. Not "lead-like",
 * not a name match: baselineFor(capabilitiesForTier(tier)) — the same function
 * the seed uses. A studio's own designation that nobody marked as leading a team
 * is not granted, because nothing has decided that it should be.
 */
async function ensureHoldAnyDefaults(db, log) {
  const KEY = 'asset.hold_any';
  const keys = roleKeys().filter((k) => {
    const def = roleDef(k);
    if (!def) return false;
    const caps = capabilitiesForTier(def.tier);
    return Boolean(caps) && catalog.baselineFor(caps).has(KEY);
  });
  if (!keys.length) return;

  const holes = keys.map((_, i) => `$${i + 2}`).join(',');
  const { rows } = await db.query(
    `SELECT role_key FROM role_permissions
      WHERE permission_key = $1 AND enabled = 0
        AND (updated_by_email IS NULL OR updated_by_email = 'system')
        AND role_key IN (${holes})`,
    [KEY, ...keys]
  );
  if (!rows.length) return;

  await db.query(
    `UPDATE role_permissions SET enabled = 1, updated_by_email = 'system'
      WHERE permission_key = $1 AND enabled = 0
        AND (updated_by_email IS NULL OR updated_by_email = 'system')
        AND role_key IN (${holes})`,
    [KEY, ...keys]
  );
  log(`Schema: Hold / Resume Any Visible Task granted to ${rows.length} designation(s) that run a team:`);
  log(`         ${rows.map((r) => r.role_key).join(', ')}.`);
}

// The category each asset belongs to. Deliberately no seed: the list starts
// empty and a Super Admin fills it in Settings, so nobody inherits a taxonomy
// guessed for them. Nullable, so every asset that already exists stays valid.
/* Profile photos, stored on the user's own row.
 *
 * MEDIUMBLOB rather than BLOB: BLOB tops out at 64KB, and while the browser
 * downscales before uploading, the server's cap is 3MB and the column has to
 * be able to hold what the server is willing to accept. Otherwise the limit
 * would really be enforced by a truncation error, which is not a limit — it is
 * a corrupted image and a 500.
 *
 * Added one at a time and each guarded, so a half-applied migration from an
 * interrupted deploy completes on the next start instead of failing on the
 * column it already added. */
/* What a standard working day is.
 *
 * One row, id 1, like branding — a studio-wide policy, not per anything. The
 * Idle Report needs it and nothing in this app recorded it before: there is no
 * shift model, no roster and no calendar, so the expected half of "expected
 * minus actual" had nowhere to come from.
 *
 * Seeded with the studio's answer, eight hours Monday to Friday, so the report
 * works on a database that has never visited the setting. */
/* Who has been told what.
 *
 * One row per person per event. Stored rather than pushed, because a
 * notification that only ever existed as a live pop-up is one that anybody away
 * from their desk never received.
 *
 * The message is NOT stored. The row keeps ids — who, what asset, which other
 * person — and the sentence is built when it is read, so a wording change
 * applies to the whole history and an asset renamed afterwards still reads
 * correctly.
 *
 * ON DELETE CASCADE on the recipient: a removed account's notifications go with
 * it. SET NULL on the asset, so deleting an asset leaves the history readable
 * rather than taking somebody's notification list with it. */
async function ensureNotifications(db, log) {
  /* `seq` is monotonic, and that is the point of it. created_at is a DATETIME
     with second precision and a reassignment raises two rows in the same
     second, which made "newest first" arbitrary between them and — worse —
     made a timestamp cursor unsafe: comparing created_at against the last one
     seen silently drops anything raised in the same second the browser last
     looked, permanently. A sequence cannot tie and cannot skip. Same column,
     same reason, as asset_assignments.seq. */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS notifications (
      id            CHAR(36)    NOT NULL PRIMARY KEY,
      seq           BIGINT      NOT NULL AUTO_INCREMENT UNIQUE,
      recipient_id  CHAR(36)    NOT NULL,
      actor_id      CHAR(36)    NULL,
      kind          VARCHAR(32) NOT NULL,
      asset_id      CHAR(36)    NULL,
      other_user_id CHAR(36)    NULL,
      conversation_id CHAR(36)  NULL,
      read_at       DATETIME    NULL,
      created_at    DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_notifications_inbox (recipient_id, created_at),
      KEY idx_notifications_unread (recipient_id, read_at)
    )`));

  /* The keys are added separately and tolerantly: on a database where an older
     copy of the table already exists they may be there, and a deployment whose
     user cannot create constraints must still get a working table. */
  const fk = async (sql) => { await db.query(sql).catch(() => {}); };
  await fk('ALTER TABLE notifications ADD CONSTRAINT fk_notifications_recipient '
    + 'FOREIGN KEY (recipient_id) REFERENCES users(id) ON DELETE CASCADE');
  await fk('ALTER TABLE notifications ADD CONSTRAINT fk_notifications_asset '
    + 'FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE SET NULL');
  log('Schema: notifications table ready.');
}

async function ensureWorkSchedule(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS work_schedule (
      id            TINYINT      NOT NULL PRIMARY KEY,
      hours_per_day DECIMAL(4,2) NOT NULL DEFAULT 8.00,
      working_days  VARCHAR(32)  NOT NULL DEFAULT '1,2,3,4,5',
      -- When in the day that happens. Minutes past midnight, matching
      -- timesheet_entries: wall clock times in the studio, with no timezone in
      -- them to convert and none to get wrong. The lunch pair is nullable,
      -- which is the "no fixed break" studio.
      day_start_min   SMALLINT   NOT NULL DEFAULT 570,
      day_end_min     SMALLINT   NOT NULL DEFAULT 1140,
      lunch_start_min SMALLINT   NULL DEFAULT 780,
      lunch_end_min   SMALLINT   NULL DEFAULT 840,
      updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`));
  const { rows } = await db.query('SELECT id FROM work_schedule WHERE id = 1');
  if (!rows.length) {
    await db.query("INSERT INTO work_schedule (id, hours_per_day, working_days) VALUES (1, 8.00, '1,2,3,4,5')");
    log('Schema: work_schedule created (8 hours a day, Monday to Friday).');
  }

  /* The clock the Time Sheet runs on, moved out of the source and into the
     setting it always was.
     
     Minutes past midnight, matching timesheet_entries: a studio's 09:30 is a
     wall clock time, and storing it as anything with a timezone in it is how
     it becomes 04:00 on a UTC server. The lunch columns are nullable, which is
     the "no fixed lunch break" case — a zero-length lunch and no lunch are the
     same thing to the arithmetic, but only one of them is a sentence a person
     can read on the screen.

     Seeded with exactly the constants that were compiled in before, so an
     existing deployment upgrades to the behaviour it already had. */
  const { rows: cols } = await db.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'work_schedule'`
  );
  const have = cols.map((r) => r.c);
  if (have.includes('day_start_min')) return;

  for (const sql of [
    'ALTER TABLE work_schedule ADD COLUMN day_start_min   SMALLINT NOT NULL DEFAULT 570',
    'ALTER TABLE work_schedule ADD COLUMN day_end_min     SMALLINT NOT NULL DEFAULT 1140',
    'ALTER TABLE work_schedule ADD COLUMN lunch_start_min SMALLINT NULL DEFAULT 780',
    'ALTER TABLE work_schedule ADD COLUMN lunch_end_min   SMALLINT NULL DEFAULT 840',
  ]) await db.query(sql).catch(() => {});
  await db.query(
    `UPDATE work_schedule SET day_start_min = 570, day_end_min = 1140,
            lunch_start_min = 780, lunch_end_min = 840 WHERE id = 1`
  ).catch(() => {});
  log('Schema: the working day (09:30-19:00, lunch 13:00-14:00) is now a setting.');
}

/* asset_thumbnails — the preview image on an asset's card.
 *
 * Its own table so the bytes are never reachable from the board query, which
 * is SELECT a.*. See the note in sql/schema.sql. */
async function ensureAssetThumbnails(db, log) {
  const { rows } = await db.query(
    `SELECT TABLE_NAME AS n FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'asset_thumbnails'`
  );
  if (rows.length) {
    /* An install from before the link option: the two file columns become
       nullable and source_url arrives beside them. Existing rows are untouched
       and go on being uploaded files. */
    const { rows: cols } = await db.query(
      `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'asset_thumbnails'`
    );
    if (cols.some((r) => r.c === 'source_url')) return;
    for (const sql of [
      'ALTER TABLE asset_thumbnails MODIFY COLUMN image MEDIUMBLOB NULL',
      'ALTER TABLE asset_thumbnails MODIFY COLUMN mime VARCHAR(64) NULL',
      'ALTER TABLE asset_thumbnails ADD COLUMN source_url VARCHAR(2048) NULL AFTER mime',
    ]) await db.query(sql).catch(() => {});
    log('Schema: an asset preview can now be a link as well as an uploaded file.');
    return;
  }
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS asset_thumbnails (
      asset_id   CHAR(36)     NOT NULL PRIMARY KEY,
      image      MEDIUMBLOB   NULL,
      mime       VARCHAR(64)  NULL,
      source_url VARCHAR(2048) NULL,
      updated_by CHAR(36)     NULL,
      updater_email VARCHAR(191) NULL,
      updated_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`));
  // Tolerant, like the other foreign keys added after the fact: a deployment
  // whose engine or collation refuses it still gets the table.
  await db.query('ALTER TABLE asset_thumbnails ADD CONSTRAINT fk_thumb_asset '
    + 'FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE').catch(() => {});
  log('Schema: asset_thumbnails created — assets can carry a preview image.');
}

/* activity_log — what everybody did, in one table.
 *
 * Additive in the strictest sense: the four audit trails that already exist are
 * not read, not written and not touched by this step. They remain the authority
 * for their own features. This answers the question none of them can — "what
 * did this person do, across everything" — and it starts empty, because there
 * is no honest way to back-fill who did what before anybody was recording it.
 */
async function ensureActivityLog(db, log) {
  const { rows } = await db.query(
    `SELECT TABLE_NAME AS n FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'activity_log'`
  );
  if (rows.length) return;
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS activity_log (
      id           CHAR(36)     NOT NULL PRIMARY KEY,
      seq          BIGINT       NOT NULL AUTO_INCREMENT UNIQUE,
      actor_id     CHAR(36)     NULL,
      actor_name   VARCHAR(255) NULL,
      actor_email  VARCHAR(191) NULL,
      actor_role   VARCHAR(64)  NULL,
      module       VARCHAR(32)  NOT NULL,
      action       VARCHAR(64)  NOT NULL,
      entity_type  VARCHAR(32)  NULL,
      entity_id    CHAR(36)     NULL,
      entity_label VARCHAR(255) NULL,
      summary      VARCHAR(500) NOT NULL,
      changes      TEXT         NULL,
      method       VARCHAR(8)   NULL,
      path         VARCHAR(255) NULL,
      created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_activity_seq (seq),
      KEY idx_activity_actor (actor_id, seq),
      KEY idx_activity_module (module, seq),
      KEY idx_activity_when (created_at)
    )`));
  /* No foreign key to users on purpose. The actor is copied in by name and
     email precisely so the record outlives the account, and a cascade or a
     SET NULL would be the one thing that could quietly rewrite history. */
  log('Schema: activity_log created — every action is now on the record.');
}

/* users.tour_seen_at — when somebody finished or skipped the Quick Tour.
 *
 * Nullable with no default, so every account that already exists reads as
 * "never seen it" and gets the tour once on their next sign-in, which is the
 * behaviour a studio upgrading into this feature wants. */
async function ensureTourSeen(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
        AND COLUMN_NAME = 'tour_seen_at'`
  );
  if (rows.length) return;
  await db.query('ALTER TABLE users ADD COLUMN tour_seen_at DATETIME NULL');
  log('Schema: added users.tour_seen_at — everyone gets the Quick Tour once.');
}

/* Where the studio's email goes out from, and who does not want any.
 *
 * Two changes rather than one, kept together because they are one feature: a
 * table for the SMTP settings, and a column on users for the personal opt-out.
 *
 * DEFAULT 0 on the opt-out — everybody is opted IN when the feature arrives.
 * That is the deliberate choice of the two: an opt-out column defaulting to 1
 * would quietly deliver nothing at all until every person in the studio went
 * and found the switch, which looks exactly like email being broken. Somebody
 * who does not want the mail turns it off in Profile in one click.
 *
 * Neither step can fail the startup. Email is an additive channel beside the
 * bell and Pending Actions; a deployment whose database user cannot add a
 * column should lose the email, not the application. */
async function ensureEmailConfig(db, log) {
  try {
    await emailConfig.ensureTables(db);
    await emailConfig.load(db);
  } catch (err) {
    log(`Schema: email_config could not be created (${err.code || 'error'}: ${err.message}).`);
    log('        Email notifications are switched off until it exists; nothing else is affected.');
    return;
  }
  const { rows } = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
        AND COLUMN_NAME = 'email_opt_out'`
  );
  if (rows.length) return;
  try {
    await db.query(
      'ALTER TABLE users ADD COLUMN email_opt_out TINYINT(1) NOT NULL DEFAULT 0');
    log('Schema: added users.email_opt_out — everyone receives email until they turn it off.');
  } catch (err) {
    log(`Schema: users.email_opt_out could not be added (${err.code || 'error'}). `
      + 'Email notifications stay off rather than ignoring somebody\'s opt-out.');
  }
}

/* THE TEAM-ASSIGNMENT HOUR COLUMNS ARE GONE, and so is the table they were on.
 *
 * This step added assigned_hours and billed_hours to project_team_assignments —
 * the manual team list the P&L feature no longer has. The table is no longer
 * created on a new deployment, so the ALTER had nothing to alter and reported
 * itself as a failed schema repair on every fresh install: /api/health said the
 * server was unhealthy because a migration for a removed feature could not
 * find a removed table.
 *
 * Removed rather than made conditional. A deployment that already has the table
 * keeps it and its columns; there is simply nothing left that wants them. */

/* The Actual tab's manually entered Total Cost, and the per-role hourly rates.
 *
 * NULLABLE, and nothing back-filled. A project that predates this column has no
 * entered cost, and the read side says "not entered yet" rather than reporting
 * a cost of zero and a margin of 100% on every historical project — which is
 * what a DEFAULT 0 would have produced on the morning this shipped.
 *
 * role_rates is created rather than migrated: no per-role rate existed before.
 * It is created EMPTY. A role with no row is unpriced, not free, and seeding
 * every designation at zero would have made "unpriced" and "costs nothing"
 * indistinguishable at exactly the moment the difference matters.
 *
 * Cannot fail the startup, for the same reason ensurePnl cannot: a deployment
 * whose database user cannot do this loses the P&L screens, not the app. */
async function ensurePnlCostColumns(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'project_billing'
        AND COLUMN_NAME = 'total_cost'`
  ).catch(() => ({ rows: null }));
  if (rows && !rows.length) {
    await db.query('ALTER TABLE project_billing ADD COLUMN total_cost DECIMAL(14,2) NULL');
    log('Schema: added project_billing.total_cost — NULL until somebody enters one.');
  }

  /* The Actual tab's Total Value. It replaces the entered total_cost above as
     that tab's one manual figure — the cost is now the recorded hours priced at
     each designation's rate — and total_cost is deliberately LEFT IN PLACE
     rather than dropped. Those were figures somebody entered and stood behind;
     deleting them to tidy a screen is a migration that cannot be undone, and
     the column costs nothing to keep. */
  const { rows: valueCol } = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'project_billing'
        AND COLUMN_NAME = 'total_value'`
  ).catch(() => ({ rows: null }));
  if (valueCol && !valueCol.length) {
    await db.query('ALTER TABLE project_billing ADD COLUMN total_value DECIMAL(14,2) NULL');
    log('Schema: added project_billing.total_value — the Actual P&L tab\'s one manual figure.');
  }

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS role_rates (
    role_key      VARCHAR(80)   NOT NULL PRIMARY KEY,
    rate_per_hour DECIMAL(10,2) NOT NULL DEFAULT 0,
    updated_by    VARCHAR(191)  NULL,
    updated_at    DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`)).catch((err) => {
    console.warn(`[migrate] role_rates unavailable (${err.code}) — Fixed P&L cost will report as unpriced.`);
  });
}

/* The SECOND reporting line.
 *
 * Reporting To was split into two independent fields — Level 1 Reporting and
 * Level 2 Reporting — and this adds the column the second one lives in.
 *
 * NOTHING IS MIGRATED, AND THAT IS THE POINT. Level 1 Reporting IS
 * reports_to_id: the same column, relabelled on screen. So every value a studio
 * has already recorded is already exactly where Level 1 expects to find it,
 * there is no copy that could half-fail, and the four places that read
 * reports_to_id — the review-gate fallback in permissions.js, the deactivation
 * impact list, the chain walk in reporting.js and the bulk user import — go on
 * reading the same column with the same meaning. A rename-and-copy would have
 * risked all four to achieve nothing.
 *
 * Level 2 starts NULL on every account, which is what "blank until somebody
 * sets it" means.
 *
 * Nullable with ON DELETE SET NULL, mirroring the first line: deleting an
 * account should clear the pointers to it rather than refuse. */
async function ensureSecondReportingLine(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
        AND COLUMN_NAME = 'reports_to_l2_id'`
  ).catch(() => ({ rows: null }));
  if (!rows || rows.length) return;

  await db.query('ALTER TABLE users ADD COLUMN reports_to_l2_id CHAR(36) NULL AFTER reports_to_id');
  await db.query('ALTER TABLE users ADD KEY idx_users_reports_to_l2 (reports_to_l2_id)');
  try {
    await db.query(
      'ALTER TABLE users ADD CONSTRAINT fk_users_reports_to_l2 FOREIGN KEY (reports_to_l2_id) REFERENCES users(id) ON DELETE SET NULL'
    );
  } catch (err) {
    log(`Schema: reports_to_l2_id added, but its foreign key was refused — ${err.sqlMessage || err.message}`);
  }
  log('Schema: added users.reports_to_l2_id — Level 2 Reporting, blank on every existing account.');
}

/* Push devices, and the opt-out that governs them.
 *
 * push_opt_out mirrors email_opt_out and DEFAULTS TO 0 — opted IN. That is the
 * right default here and would be the wrong one for email: a push only reaches
 * a phone somebody deliberately installed the app on and granted permission to,
 * so two consents already stand in front of it. The toggle is in Profile beside
 * the email one for anybody who wants a third.
 *
 * Cannot fail the startup: a deployment that cannot create this loses mobile
 * push, not the application. */
async function ensurePushDevices(db, log) {
  const push = require('./push-notifications');
  await push.ensureTables(db).catch((err) => {
    console.warn(`[migrate] ${push.TABLE} unavailable (${err.code}) — mobile push is off.`);
  });

  const { rows } = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'push_opt_out'`
  ).catch(() => ({ rows: null }));
  if (rows && !rows.length) {
    await db.query('ALTER TABLE users ADD COLUMN push_opt_out TINYINT(1) NOT NULL DEFAULT 0')
      .catch((err) => log(`Schema: push_opt_out could not be added — ${err.sqlMessage || err.message}`));
    log('Schema: added users.push_opt_out — everybody opted in, as installing the app already implies.');
  }
}

async function ensureUserActive(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
        AND COLUMN_NAME IN ('is_active', 'deactivated_at', 'deactivated_by')`
  );
  const have = new Set(rows.map((r) => r.COLUMN_NAME));
  /* DEFAULT 1, and that default is the whole safety of this migration. Every
     account that already exists is active, so adding the column cannot lock
     anybody out of a running deployment — which is the failure mode a column
     like this has if it defaults the other way. */
  const add = [
    ['is_active', 'TINYINT(1) NOT NULL DEFAULT 1'],
    ['deactivated_at', 'DATETIME NULL'],
    // Who turned the account off, by email, so the Users list can say. Not a
    // foreign key: the person who deactivated somebody may themselves be
    // deactivated or removed later, and losing the record of who did it would
    // be worse than holding a string.
    ['deactivated_by', 'VARCHAR(191) NULL'],
  ].filter(([name]) => !have.has(name));
  if (!add.length) return;
  for (const [name, type] of add) {
    await db.query(`ALTER TABLE users ADD COLUMN \`${name}\` ${type}`);
  }
  if (!have.has('is_active')) {
    await db.query('ALTER TABLE users ADD KEY idx_users_active (is_active)');
  }
  log(`Schema: added users.${add.map(([n]) => n).join(', users.')} — every existing account stays active.`);
}

/* The Super Admin's named recording windows, and the seed that makes switching
 * to them a no-op on the day it happens.
 *
 * THE SEED IS THE WHOLE CARE HERE. These rows replace work_schedule's single
 * window and three breaks as the thing every timer reads, so an upgrade that
 * created the table empty would stop the clock in the entire studio at the
 * moment it ran — src/working-time.js honours an empty enabled set as "records
 * nothing", which is right for an admin who switched the windows off and very
 * wrong for a deployment that has not been asked anything yet.
 *
 * So the table is born holding exactly what the studio already had: one
 * recording window for the configured day on the configured working days, and
 * one non-recording window per configured break. Nothing about what is recorded
 * changes until somebody edits a row. src/recording-hours.js reads an empty
 * table as "not migrated yet" and leaves the old schedule in force, so even a
 * failure here is a schedule that still works.
 *
 * Seeded ONCE, marked on the work_schedule row, for the same reason the breaks
 * are: re-seeding on every boot would put back a window an admin deleted.
 */
/* How big a chat group may be, as a row rather than a constant.
 *
 * Born holding the thirty the constant held, so the upgrade changes nothing
 * until a Super Admin edits it. NULL in the column means Unlimited, which is
 * why the seed writes the number explicitly rather than leaving the default to
 * decide: a NULL here on the day of the upgrade would silently take the cap off
 * every group in the studio.
 */
/* Who put this person on this project, and when.
 *
 * project_members held a pair and nothing else, which was enough while the only
 * way into it was the Project field on somebody's own profile — the Activity
 * Log records that edit against the user. Attaching staff to projects for
 * view-only access is a second way in, made from a different screen, and "who
 * gave Finance sight of this project" is a question somebody will ask of the
 * PROJECT rather than of the person.
 *
 * Nullable, and added rather than backfilled: rows already there were made
 * before anybody was recording this, and inventing an author for them would put
 * a name against a decision that person may not have made. The Activity Log
 * remains the audit trail proper; these two columns are so the screen can show
 * provenance beside each row without a join through it.
 */
async function ensureProjectMemberProvenance(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'project_members'
        AND COLUMN_NAME IN ('assigned_by','assigned_at')`
  );
  if (rows.length === 2) return;
  const have = new Set(rows.map((r) => r.COLUMN_NAME));
  if (!have.has('assigned_by')) {
    await db.query('ALTER TABLE project_members ADD COLUMN assigned_by CHAR(36) NULL');
  }
  if (!have.has('assigned_at')) {
    await db.query('ALTER TABLE project_members ADD COLUMN assigned_at DATETIME NULL');
  }
  log('Schema: project_members records who attached somebody and when.');
}

/* Freelancers, and the work given to them.
 *
 * TWO TABLES AND NO USER ACCOUNTS. A freelancer is a record the studio keeps,
 * not somebody who signs in: every row in `users` carries a password and a
 * designation from the catalogue, and giving a non-employee one of those would
 * mean inventing this application's first external user class — a sixth
 * projectScope for "only what is addressed to me", and a pass over every
 * permission asking what it means for somebody outside the studio. The studio
 * asked for records, and records are what these are.
 *
 * NO TIMER, NO SESSION, NO MEASURED TIME. decided_man_hours is an agreed
 * figure somebody types, and it is the only hours column here. None of the
 * recording-schedule machinery — work_sessions, the pause sweep, the automatic
 * resume — touches any of this, and nothing in these tables is derived from a
 * clock.
 */
async function ensureOutsource(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS freelancers (
      id            CHAR(36)     NOT NULL PRIMARY KEY,
      \`name\`        VARCHAR(191) NOT NULL,
      email         VARCHAR(191) NULL,
      phone         VARCHAR(64)  NULL,
      -- Art, animation, rigging and so on. Free text rather than a reference
      -- list: the studio hires outside its own designations by definition, and
      -- a dropdown of internal roles would be the wrong list.
      discipline    VARCHAR(120) NULL,
      -- What an hour of their time costs. NULL is "not recorded", which is a
      -- different thing from zero and is why this is nullable: a freelancer
      -- whose rate nobody has entered must not silently cost the project
      -- nothing in the P&L.
      rate_per_hour DECIMAL(10,2) NULL,
      -- 'active' | 'inactive'. Deactivated rather than deleted, so the
      -- assignments that name them keep their meaning.
      status        VARCHAR(16)  NOT NULL DEFAULT 'active',
      notes         TEXT         NULL,
      added_by      CHAR(36)     NULL,
      created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_fl_status (status)
    )`));

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS outsource_assignments (
      id              CHAR(36)      NOT NULL PRIMARY KEY,
      freelancer_id   CHAR(36)      NOT NULL,
      project_id      CHAR(36)      NOT NULL,
      /* OPTIONAL, and that is the design. Outsourced work is sometimes a
         tracked asset and sometimes a job that never enters the pipeline;
         forcing a link would mean inventing placeholder assets for the second
         kind. Where it IS set, note that the asset carries its own man_hours
         estimate — the two numbers are shown side by side on the screen rather
         than one quietly standing for the other. */
      asset_id        CHAR(36)      NULL,
      description     VARCHAR(500)  NULL,
      /* THE ONLY HOURS FIGURE IN THIS FEATURE. Agreed, typed, and revisable by
         hand; never measured. Every change to it is written to the Activity
         Log with its old value, because this number is what somebody is paid
         against. */
      decided_man_hours DECIMAL(8,2) NOT NULL DEFAULT 0,
      -- assigned | in_progress | delivered | revision_requested
      status          VARCHAR(32)   NOT NULL DEFAULT 'assigned',
      due_date        DATE          NULL,
      notes           TEXT          NULL,
      assigned_by     CHAR(36)      NULL,
      assigned_at     DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
      /* Who took the work back, and when. A cancelled assignment is kept rather
         than deleted — the agreed hours may already have been quoted to the
         freelancer — so who ended it is part of the record. */
      cancelled_by    CHAR(36)      NULL,
      cancelled_at    DATETIME      NULL,
      updated_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_oa_freelancer (freelancer_id),
      KEY idx_oa_project (project_id),
      KEY idx_oa_asset (asset_id),
      CONSTRAINT fk_oa_freelancer FOREIGN KEY (freelancer_id) REFERENCES freelancers(id) ON DELETE CASCADE,
      CONSTRAINT fk_oa_project    FOREIGN KEY (project_id)    REFERENCES projects(id)    ON DELETE CASCADE,
      /* SET NULL rather than CASCADE: deleting an asset must not delete the
         record that somebody was paid for work on it. */
      CONSTRAINT fk_oa_asset      FOREIGN KEY (asset_id)      REFERENCES assets(id)      ON DELETE SET NULL
    )`));
  /* Added on demand for a deployment that got the tables before unassigning
     existed, the same way every other late column here arrives. */
  const { rows: cols } = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'outsource_assignments'
        AND COLUMN_NAME IN ('cancelled_by','cancelled_at','delivered_by','delivered_at',
                            'completed_by','completed_at')`
  );
  const have = new Set(cols.map((c) => c.COLUMN_NAME));
  if (!have.has('cancelled_by')) {
    await db.query('ALTER TABLE outsource_assignments ADD COLUMN cancelled_by CHAR(36) NULL');
  }
  if (!have.has('cancelled_at')) {
    await db.query('ALTER TABLE outsource_assignments ADD COLUMN cancelled_at DATETIME NULL');
  }
  /* WHO HANDED THE WORK BACK, AND WHEN — the mirror of the cancelled pair above,
     arriving the same way for the same reason.
     
     Stored on the assignment as well as in the asset's own history, and that is
     deliberate rather than redundant. The asset_events row the transition writes
     is the authority for what happened to the TASK, and a reader of the Outsource
     tab has no asset to read it from: an assignment need not name one at all.
     So the tab answers "when did Ravi hand this back" from its own row, and the
     two are written in the same act so they cannot disagree. */
  if (!have.has('delivered_by')) {
    await db.query('ALTER TABLE outsource_assignments ADD COLUMN delivered_by CHAR(36) NULL');
  }
  if (!have.has('delivered_at')) {
    await db.query('ALTER TABLE outsource_assignments ADD COLUMN delivered_at DATETIME NULL');
  }
  /* WHO RECORDED THAT THE FREELANCER HAD FINISHED, AND WHEN — the mirror of the
     delivered pair, and a second pair rather than a reuse of it because the two
     say different things: Completed is "they tell us it is done", Delivered is
     "we have it". A single pair could not hold both, and a studio that marks
     Completed on Tuesday and Delivered on Friday wants the gap on the record.
     
     Both are a member of OUR staff. A freelancer has no login, so there is no
     stamp on this row that is not somebody here acting on their behalf. */
  if (!have.has('completed_by')) {
    await db.query('ALTER TABLE outsource_assignments ADD COLUMN completed_by CHAR(36) NULL');
  }
  if (!have.has('completed_at')) {
    await db.query('ALTER TABLE outsource_assignments ADD COLUMN completed_at DATETIME NULL');
  }
  log('Schema: freelancers and outsource_assignments ready.');
}

/* The three tables behind the Dev & QA integration.
 *
 * WHAT EACH IS FOR, because the names alone do not say:
 *
 *   integration_clients   one row per external tool, holding its credential.
 *                         The key itself is NEVER stored — only a hash of it,
 *                         and a short prefix so a person can tell two
 *                         credentials apart in a list without either being
 *                         readable.
 *   integration_requests  the idempotency store. An external caller retrying a
 *                         request that already succeeded gets the first
 *                         response back rather than a second side effect.
 *   integration_outbox    work this application owes the outside world, written
 *                         in the same transaction as the change that caused it,
 *                         and delivered afterwards.
 *
 * NOTHING READS THESE YET. They are the storage, added on their own so that the
 * schema change and the behaviour that uses it are separate deployments —
 * which is also why every one of them is safe on a database that has them
 * already.
 */
/* The idempotency key, scoped to the credential that chose it.
 *
 * integration_requests was created with idempotency_key alone as its primary
 * key, and that DDL says in as many words that scoping it per client is a
 * decision about the API rather than about storage. The API now exists and the
 * decision is made: two credentials that happen to pick the same key are two
 * different requests, and handing the second caller the first one's response
 * would be a cross-tenant data leak wearing a cache's clothes.
 *
 * So the primary key becomes (client_id, idempotency_key). It is the PRIMARY KEY
 * that enforces this and not the lookup in front of it — two concurrent requests
 * with the same key both miss that lookup, and what stops the second from
 * running twice is the unique violation on insert. Widening the key is therefore
 * the whole mechanism, not a tidy-up.
 *
 * IDENTIFIED BY WHAT IT COVERS, not by its name: a PRIMARY KEY is always called
 * PRIMARY, so the only way to know whether this has run is to read the columns
 * in it. Two columns means done.
 */
async function ensureIdempotencyScope(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME AS name, SEQ_IN_INDEX AS seq
       FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'integration_requests'
        AND INDEX_NAME = 'PRIMARY'
      ORDER BY SEQ_IN_INDEX`
  ).catch(() => ({ rows: [] }));

  // No table, or no primary key to read: nothing to do here. The table's own
  // step creates it, and a database where that failed is already reported.
  if (!rows.length) return;
  const columns = rows.map((r) => String(r.name));
  if (columns.length > 1) return;                       // already scoped
  if (columns[0] !== 'idempotency_key') return;         // not the key this is about

  /* A row whose client_id is NULL cannot be part of the new key, and MySQL would
     silently rewrite it to the empty string rather than refuse. Nothing wrote to
     this table before this step existed, so in practice there are none — but
     "in practice" is not a guarantee, and quietly altering somebody's stored
     response is worse than leaving the key as it was. Report and stop. */
  const orphans = await db.query(
    'SELECT COUNT(*) AS n FROM integration_requests WHERE client_id IS NULL'
  ).catch(() => ({ rows: [{ n: 0 }] }));
  if (Number(orphans.rows[0] && orphans.rows[0].n) > 0) {
    log(`Schema: integration_requests still holds ${orphans.rows[0].n} row(s) with no client_id, `
      + 'so the idempotency key cannot be scoped per client yet. Those rows predate the '
      + 'integration API and can be deleted; the key stays global until they are.');
    return;
  }

  await db.query('ALTER TABLE integration_requests MODIFY client_id CHAR(36) NOT NULL');
  await db.query('ALTER TABLE integration_requests DROP PRIMARY KEY, '
    + 'ADD PRIMARY KEY (client_id, idempotency_key)');
  /* idx_integration_requests_client is now a leftmost prefix of the primary key
     and therefore redundant. Left in place deliberately: dropping it buys a
     fraction of an insert on a table that takes one write per integration call,
     and every DDL statement here is another thing that can fail on a host with
     its own opinions about ALTER. Noted so the next reader knows it is known. */
  log('Schema: integration_requests is now keyed on (client_id, idempotency_key).');
}

/* Game Feedback: hand-offs to Dev & QA, what comes back, and where an asset sits
 * in the build.
 *
 * ROUNDS ARE NOT REINVENTED HERE, and that is the most important thing about these
 * tables. A revision round in this application is a SUBMISSION: work_log's
 * currentRound() is COUNT(*) FROM asset_versions + 1, the Efficiency report's
 * `rounds` column is COUNT(*) FROM asset_versions (src/routes/reports.js), and
 * work_sessions.round stores which submission a stretch of work belongs to. No
 * table records rounds, and TL and CD feedback do not create them — feedback sends
 * the asset back, the artist submits again, and THAT submission is the new round.
 *
 * So nothing below counts rounds. handoff_assets.round and external_feedback.round
 * RECORD which round they concern, derived the same way everything else derives it,
 * so the Efficiency report and these tables cannot disagree. A fix for a game bug
 * becomes its own round by being submitted like any other piece of work, which means
 * the report already counts it with no change to the report at all. A second rounds
 * mechanism here would have made that report wrong for exactly the work this feature
 * exists to track.
 *
 * Every status column is VARCHAR with a default, matching the eight other status
 * columns in this schema — not `state`, and not an ENUM, so a fifth value later is a
 * row's value rather than a migration.
 */
async function ensureGameFeedbackTables(db, log) {
  /* A hand-off: one partial drop or Tech Art pass, carrying some number of asset
     rounds to Dev & QA. */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS handoffs (
      id            CHAR(36)     NOT NULL PRIMARY KEY,
      project_id    CHAR(36)     NOT NULL,
      -- partial_drop | tech_art. The two things a hand-off can be, and a third
      -- later is a value rather than a schema change.
      kind          VARCHAR(24)  NOT NULL DEFAULT 'partial_drop',
      label         VARCHAR(191) NULL,
      /* The drop's own progress, as distinct from what Dev & QA say about each asset
         in it — see handoff_assets.status. A drop can be sent while one asset in it
         is still being argued about. */
      \`status\`     VARCHAR(24)  NOT NULL DEFAULT 'queued',
      build         VARCHAR(64)  NULL,
      cp_stage      VARCHAR(32)  NULL,
      note          TEXT         NULL,
      sent_at       DATETIME     NULL,
      created_by_id    CHAR(36)     NULL,
      created_by_email VARCHAR(191) NULL,
      created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_handoffs_project (project_id, created_at),
      KEY idx_handoffs_status (\`status\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  /* What is IN a hand-off: an asset at a particular round, the bugs the fix claims
     to resolve, and Dev & QA's verdict on it. ASSETS, not tasks — pipeline work is
     an asset everywhere in this codebase. */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS handoff_assets (
      id          CHAR(36)     NOT NULL PRIMARY KEY,
      handoff_id  CHAR(36)     NOT NULL,
      asset_id    CHAR(36)     NOT NULL,
      /* WHICH ROUND of the asset this carries — recorded, never invented. Derived
         from the asset's submission count, the same way work_sessions.round and the
         Efficiency report's "rounds" column are, so all three agree about what round 3 is. */
      round       INT          NOT NULL DEFAULT 1,
      /* The bug references this fix resolves. A column rather than a table: they are
         identifiers in somebody else's tracker, not entities this application owns,
         and a join table would imply we could validate them. */
      bug_refs    VARCHAR(500) NOT NULL DEFAULT '',
      -- queued | received | integrated | returned. Dev & QA's word on this asset.
      \`status\`   VARCHAR(24)  NOT NULL DEFAULT 'queued',
      note        VARCHAR(500) NULL,
      created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      /* One row per asset round per drop. Sending the same round of the same asset
         twice in one hand-off is a mistake, not two things to integrate. */
      UNIQUE KEY uq_handoff_asset_round (handoff_id, asset_id, round),
      KEY idx_handoff_assets_asset (asset_id),
      KEY idx_handoff_assets_status (\`status\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  /* What comes back: a bug raised against an asset from outside the studio.
   *
   * prev_status and prev_routed_to_id are for declining one. Accepting a game bug
   * moves the asset and re-routes it; declining has to put both back, and neither
   * can be recomputed afterwards — the status it came from is gone the moment it
   * changes, and who it was with is not derivable from anything else. So they are
   * recorded when the feedback is raised, before anything moves. */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS external_feedback (
      id            CHAR(36)     NOT NULL PRIMARY KEY,
      asset_id      CHAR(36)     NOT NULL,
      -- The round this was raised AGAINST. Recorded, not counted here — see the
      -- note at the top of this step.
      round         INT          NOT NULL DEFAULT 1,
      -- qa | dev | tech_art | client.
      source        VARCHAR(24)  NOT NULL,
      /* NOT NULL with an empty default, and that is load-bearing rather than tidy:
         it is part of the unique key below, and MySQL permits any number of rows
         whose unique-key columns are NULL. A nullable column in a unique key is not
         a guard at all. */
      bug_ref       VARCHAR(120) NOT NULL DEFAULT '',
      severity      VARCHAR(24)  NULL,
      note          TEXT         NULL,
      -- Who raised it, as they gave it. Free text because they are not users of this
      -- application and there is no row here to point at.
      sender_name   VARCHAR(191) NULL,
      sender_role   VARCHAR(64)  NULL,
      build         VARCHAR(64)  NULL,
      cp_stage      VARCHAR(32)  NULL,
      link          VARCHAR(2048) NULL,
      -- Where the asset was, and with whom, before this was accepted.
      prev_status   VARCHAR(32)  NULL,
      prev_routed_to_id CHAR(36) NULL,
      created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      /* THE GUARD: the same bug, on the same asset round, from the same source, is
         one piece of feedback however many times it is sent. Without this a retried
         call — which is the normal behaviour of every integration that ever times out
         — would raise the same bug twice and send the asset round twice for one
         defect. The database refuses it rather than the route remembering to. */
      UNIQUE KEY uq_external_feedback_once (asset_id, round, source, bug_ref),
      KEY idx_external_feedback_asset (asset_id, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  /* Where an asset currently sits in the build. ONE ROW PER ASSET — the primary key
     is the asset, not a surrogate, because "the asset's state in the game" is a
     single fact that is replaced rather than a history that accumulates. */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS asset_ingame (
      asset_id      CHAR(36)     NOT NULL PRIMARY KEY,
      build         VARCHAR(64)  NULL,
      cp_stage      VARCHAR(32)  NULL,
      -- Not in | in | broken | removed, or whatever the engine reports. VARCHAR, so
      -- the engine's vocabulary can grow without a migration here.
      engine_status VARCHAR(24)  NULL,
      open_bugs     INT          NOT NULL DEFAULT 0,
      link          VARCHAR(2048) NULL,
      /* THE STALENESS GUARD, and the reason this column exists at all.
       *
       * Reports about a build arrive over a network from a system that retries, so
       * they arrive out of order: a write describing build 41 can land after one
       * describing build 42 and would otherwise overwrite it with older truth. Every
       * write carries its build's sequence and is applied only when it is NEWER than
       * what is stored — the same protection integration_outbox.seq gives ordered
       * replay, where DATETIME cannot, because two writes in one second have no order
       * between them.
       *
       * 0 means nothing has been reported yet, so the first write of any sequence
       * wins. */
      in_game_build_seq BIGINT   NOT NULL DEFAULT 0,
      created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_asset_ingame_build (build),
      KEY idx_asset_ingame_bugs (open_bugs)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  log('Schema: handoffs, handoff_assets, external_feedback and asset_ingame ready.');

  /* The foreign keys last, and each one survivable. A referential constraint can be
     refused for reasons that have nothing to do with these tables — a collation that
     does not match assets.id, an engine mismatch, a user without REFERENCES — and
     losing the tables to that would turn the feature off for a reason nobody could
     see. Exactly how ensureWorkSessions handles the same risk. */
  for (const [name, statement] of [
    ['fk_handoff_assets_handoff', 'ALTER TABLE handoff_assets ADD CONSTRAINT fk_handoff_assets_handoff '
      + 'FOREIGN KEY (handoff_id) REFERENCES handoffs(id) ON DELETE CASCADE'],
    ['fk_handoff_assets_asset', 'ALTER TABLE handoff_assets ADD CONSTRAINT fk_handoff_assets_asset '
      + 'FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE'],
    ['fk_external_feedback_asset', 'ALTER TABLE external_feedback ADD CONSTRAINT fk_external_feedback_asset '
      + 'FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE'],
    ['fk_asset_ingame_asset', 'ALTER TABLE asset_ingame ADD CONSTRAINT fk_asset_ingame_asset '
      + 'FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE'],
  ]) {
    try {
      await db.query(statement);
    } catch (err) {
      // Already there is the ordinary case on every run after the first.
      if (/duplicate|exists|errno: 121/i.test(err.sqlMessage || err.message || '')) continue;
      log(`Schema: ${name} was refused — ${err.sqlMessage || err.message}`);
      log('         The tables work; deleting an asset will not clear these rows automatically.');
    }
  }
}

/* integration_clients: the 24-hour rotation overlap.
 *
 * A credential with one hash cannot be rotated without an outage. The caller has to be
 * handed a new key and start using it in the same instant the old one stops working, and
 * nothing coordinates that — so every rotation would break whatever was mid-flight. The
 * agreed answer is an overlap: both keys valid for 24 hours.
 *
 * TWO COLUMNS, NOT A TABLE, and the choice is about the auth path. Only one previous key
 * is ever valid, so a related table would hold at most one row per client and cost a join
 * on EVERY integration request — the one query in this application that runs before
 * anything else and must stay a single indexed read. email_config keeps its secret and its
 * key id as columns on one row for the same reason, and this schema has no precedent for a
 * one-to-at-most-one table.
 *
 * prev_key_expires_at is when the old key STOPS working, so the check is strictly
 * "expires in the future" — at the instant it expires it is already dead. The alternative
 * leaves a key alive for one extra second on a boundary nobody can observe, which is the
 * wrong direction to be generous in.
 */
async function ensureKeyRotation(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'integration_clients'`
  ).catch(() => ({ rows: [] }));
  if (!rows.length) return;                      // no table; its own step reports that
  const have = new Set(rows.map((r) => String(r.name)));

  if (!have.has('prev_key_hash')) {
    await db.query('ALTER TABLE integration_clients '
      + 'ADD COLUMN prev_key_hash CHAR(64) NULL AFTER key_hash');
    /* Indexed, because it is half of the lookup on every request during an overlap. Not
       UNIQUE: the same hash can legitimately be a client's current key and its own
       previous one for the moment between two rotations, and a unique index would refuse
       the second rotation rather than the mistake. */
    await db.query('ALTER TABLE integration_clients '
      + 'ADD KEY idx_integration_clients_prev (prev_key_hash)').catch((err) => {
      if (!/duplicate|exists/i.test(err.sqlMessage || err.message || '')) throw err;
    });
    log('Schema: added integration_clients.prev_key_hash.');
  }

  if (!have.has('prev_key_expires_at')) {
    await db.query('ALTER TABLE integration_clients '
      + 'ADD COLUMN prev_key_expires_at DATETIME NULL AFTER prev_key_hash');
    log('Schema: added integration_clients.prev_key_expires_at.');
  }

  // When the current key was issued, so the screen can say how old it is without
  // guessing from created_at, which is when the CLIENT was made.
  if (!have.has('key_issued_at')) {
    await db.query('ALTER TABLE integration_clients '
      + 'ADD COLUMN key_issued_at DATETIME NULL AFTER prev_key_expires_at');
    await db.query('UPDATE integration_clients SET key_issued_at = created_at WHERE key_issued_at IS NULL');
    log('Schema: added integration_clients.key_issued_at.');
  }
}

/* asset_events.acted_via — WHICH authority somebody acted on, not just that they could.
 *
 * canActAtTlGate admits two different people at the first gate: somebody on the
 * project's review team, and anybody with full access, who reaches every gate in the
 * studio whether they are staffed on the project or not. Both are legitimate; they are
 * not the same fact. "A Super Admin unblocked this" and "the project's lead reviewed
 * this" read identically in the history without this column, and the Efficiency report
 * cannot tell a round the team turned round from one an administrator pushed through.
 *
 * NULL on every row written before this existed, and on every transition where the
 * question does not arise. A value is not invented for history nobody recorded.
 */
async function ensureActedVia(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'asset_events' AND COLUMN_NAME = 'acted_via'`
  ).catch(() => ({ rows: [] }));
  if (rows.length) return;

  await db.query('ALTER TABLE asset_events ADD COLUMN acted_via VARCHAR(32) NULL');
  log('Schema: added asset_events.acted_via.');
}

/* assets.needs_tech_art — whether this asset is waiting on a Tech Art pass.
 *
 * A column on assets rather than a row somewhere, because it is a property of the
 * asset that every list needs to filter on, and a join for a boolean is a join every
 * board would pay for. Guarded by an information_schema read, as every column add in
 * this file is. */
async function ensureNeedsTechArt(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'assets' AND COLUMN_NAME = 'needs_tech_art'`
  ).catch(() => ({ rows: [] }));
  if (rows.length) return;

  await db.query('ALTER TABLE assets ADD COLUMN needs_tech_art TINYINT(1) NOT NULL DEFAULT 0');
  log('Schema: added assets.needs_tech_art.');
}

/* The reservation, which is what makes the idempotency key actually exclusive.
 *
 * The first cut of this checked for an existing row, ran the handler, then wrote
 * the record. Two duplicate requests arriving together both passed that check and
 * both entered the handler; only their COMMITS were deduplicated, by the primary
 * key. Anything the handler did that was not on its transaction — an email, a
 * file, somebody else's API — therefore happened twice.
 *
 * So the row is now written BEFORE the handler runs, as a reservation, and the
 * primary-key violation that a duplicate hits stops it before it enters the
 * handler at all rather than after. That turns the row into a small state
 * machine, and it needs somewhere to keep the state:
 *
 *   status       pending | complete | failed. VARCHAR and not an ENUM, and named
 *                `status` rather than `state`, because that is what every other
 *                status column in this schema is — a fourth state is then a row's
 *                value rather than a schema change. Sitting beside
 *                response_status, which is an HTTP code: the row's own status is
 *                `status`, the response's is `response_status`, which is why that
 *                one carries a prefix.
 *   updated_at   when the state last moved, maintained by MySQL. This is what
 *                makes a reservation abandoned by a crashed process reclaimable:
 *                a row still pending long after it was touched is not in flight,
 *                it is wreckage. created_at cannot answer that, because it is
 *                when the key was FIRST seen and never moves again.
 *
 * response_status also has to become nullable. A reservation has no response yet,
 * and a placeholder number in a column that means "what the caller was told"
 * would be a lie that reads as data.
 */
async function ensureIdempotencyReservation(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'integration_requests'`
  ).catch(() => ({ rows: [] }));
  if (!rows.length) return;                       // no table; its own step reports that
  const have = new Set(rows.map((r) => String(r.name)));

  if (!have.has('status')) {
    await db.query("ALTER TABLE integration_requests "
      + "ADD COLUMN `status` VARCHAR(24) NOT NULL DEFAULT 'pending' AFTER request_hash");
    /* EVERY EXISTING ROW IS ALREADY FINISHED. They were written by the old
       check-run-record order, which only ever wrote a row for work that had
       succeeded — so they are complete, and the column's default would otherwise
       describe them as in flight. A row wrongly marked pending would be read as
       an abandoned reservation and handed to the next caller to overwrite, which
       is the one outcome this whole mechanism exists to prevent. */
    const fixed = await db.query(
      "UPDATE integration_requests SET `status` = 'complete' WHERE response_status IS NOT NULL"
    );
    const n = (fixed.result && fixed.result.affectedRows) || 0;
    log(`Schema: integration_requests.status added${n ? `, ${n} existing row(s) marked complete` : ''}.`);
  }

  if (!have.has('updated_at')) {
    await db.query('ALTER TABLE integration_requests ADD COLUMN updated_at DATETIME NOT NULL '
      + 'DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP AFTER created_at');
    log('Schema: integration_requests.updated_at added.');
  }

  /* Nullable, and read from information_schema rather than simply run: an ALTER
     that changes nothing is still an ALTER, and on a large table on a host with
     its own opinions about locking that is not free. */
  const resp = await db.query(
    `SELECT IS_NULLABLE AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'integration_requests'
        AND COLUMN_NAME = 'response_status'`
  ).catch(() => ({ rows: [] }));
  if (resp.rows.length && String(resp.rows[0].n).toUpperCase() === 'NO') {
    await db.query('ALTER TABLE integration_requests MODIFY response_status SMALLINT NULL');
    log('Schema: integration_requests.response_status is nullable, for a reservation with no answer yet.');
  }
}

/* The integration's own address list.
 *
 * Its tables are declared in src/integration-ip-allowlist.js rather than here,
 * and this step only calls install() — the same arrangement ensureIpAllowlist
 * uses for the studio's list, and for the same reason: whoever needs the tables
 * can then create them, which is startup today and a management screen that
 * finds them missing later.
 *
 * A failure here is reported and not thrown, like every step. The consequence
 * is stated rather than left to be discovered: without the tables the gate
 * cannot restrict anything, and the integration API is then protected by its
 * signature and credential alone — which is the lock that matters, but the
 * studio should know which locks are actually on.
 */
async function ensureIntegrationIpAllowlist(db, log) {
  const result = await integrationIpAllowlist.install(db);
  if (!result.ok) {
    log('Schema: the integration IP allowlist storage is unavailable '
      + `(${result.code || 'error'}: ${result.detail}).`);
    log('        Integration traffic is NOT being restricted by address. Its signature and');
    log('        credential checks are unaffected.');
  }
}

async function ensureIntegrationTables(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS integration_clients (
      id            CHAR(36)     NOT NULL PRIMARY KEY,
      -- What a person calls it on screen. Every other record in this schema has
      -- one, and a credential nobody can name is one nobody dares revoke.
      \`name\`        VARCHAR(191) NOT NULL,
      /* THE KEY IS NOT HERE, AND MUST NEVER BE.
       *
       * A SHA-256 of it, as 64 hex characters. SHA-256 rather than the bcrypt
       * the password column uses, and the difference is the threat: a password
       * is short and human-chosen, so it needs a slow hash to survive being
       * guessed. An API key is long and random, so there is nothing to guess —
       * what matters instead is that verifying one costs a single indexed read
       * on every request, which bcrypt could not do.
       *
       * UNIQUE, so presenting a key is one lookup rather than a scan of every
       * credential the studio has issued. */
      key_hash      CHAR(64)     NOT NULL,
      /* The first few characters of the key, in clear.
       *
       * Not required by anything, and worth the column: without it the
       * management screen lists credentials that are all indistinguishable, and
       * revoking the right one becomes guesswork. A prefix identifies a key to
       * somebody who already has it and reveals nothing to anybody who does
       * not. */
      key_prefix    VARCHAR(16)  NULL,
      /* WHAT THIS CREDENTIAL MAY DO, as a sorted CSV of action keys.
       *
       * The same shape work_schedule.working_days and
       * recording_hour_configs.days_of_week already use for "the list of things
       * that apply here": read back whole on every request, never queried by
       * element, and legible in a database client without a parser.
       *
       * NOT a normalized table like role_permissions. That one earns its rows
       * because a permission is granted per designation by a person whose
       * identity is recorded per row (updated_by_email is what tells a seeded
       * default from a decision somebody made). Nothing here needs that: the
       * list belongs to one credential, changes only when the credential does,
       * and the Activity Log already records who changed it.
       *
       * NOT JSON either. This schema has no native JSON column anywhere —
       * activity_log.changes is TEXT with JSON inside, for a free-shaped blob
       * rather than a list — so JSON here would be a third pattern rather than
       * a match for an existing one.
       *
       * The one constraint CSV carries: an action key may not contain a comma.
       * Action keys are identifiers, so this costs nothing, and whatever writes
       * this column should refuse one that does rather than corrupt the row. */
      allowed_actions VARCHAR(500) NOT NULL DEFAULT '',
      -- is_active, not "active": eight tables in this schema already spell it
      -- this way and none spells it the other.
      is_active     TINYINT(1)   NOT NULL DEFAULT 1,
      -- Null until the credential is first presented, which is how a key that
      -- was issued and never used is told from one in daily service.
      last_used_at  DATETIME     NULL,
      -- The pair ip_allowlist keeps, and for the same reason: this is a
      -- security record, and who created it outlives their account.
      created_by_id    CHAR(36)     NULL,
      created_by_email VARCHAR(191) NULL,
      created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_integration_clients_hash (key_hash),
      KEY idx_integration_clients_active (is_active)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS integration_requests (
      /* The caller's own key for this request, and the primary key here.
       *
       * 191 because that is this schema's length for anything indexed and
       * text — utf8mb4 costs four bytes a character, and 191 is what fits an
       * index on the older row formats some hosts still default to. Every other
       * indexed VARCHAR in this file is the same width for the same reason.
       *
       * ONE NAMESPACE FOR EVERY CLIENT, which is worth knowing rather than
       * discovering: two credentials that choose the same key collide, and the
       * second caller is handed the first one's response. Scoping it per client
       * means a composite primary key (client_id, idempotency_key); that is a
       * decision about the API rather than about storage, so it is written down
       * here rather than made here. */
      idempotency_key VARCHAR(191) NOT NULL PRIMARY KEY,
      -- Which credential made it. Not part of the key (see above) — kept so a
      -- replay can be traced to a caller, and so the store can be pruned per
      -- client when one is revoked.
      client_id       CHAR(36)     NULL,
      endpoint        VARCHAR(255) NOT NULL,
      /* SHA-256 of the request body, as 64 hex characters.
       *
       * What makes a replay safe to answer. The same idempotency key arriving
       * with a DIFFERENT body is not a retry, it is a mistake or an attack, and
       * the caller has to be told so rather than handed a response to a request
       * they did not make. Storing the hash rather than the body means that
       * check costs nothing and the store holds no payloads. */
      request_hash    CHAR(64)     NOT NULL,
      response_status SMALLINT     NOT NULL,
      /* MEDIUMTEXT, not TEXT. TEXT stops at 64KB, and a response truncated at
         that boundary is a replay that silently differs from the original. */
      response_body   MEDIUMTEXT   NULL,
      created_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      -- For pruning: this table grows forever otherwise, and old keys are the
      -- ones nobody will retry.
      KEY idx_integration_requests_created (created_at),
      KEY idx_integration_requests_client (client_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS integration_outbox (
      id              CHAR(36)     NOT NULL PRIMARY KEY,
      /* THE ORDER THINGS HAPPENED IN, which created_at cannot give.
       *
       * DATETIME on MySQL and MariaDB is second-resolution here, so two rows
       * written in the same second have no order between them — and an outbox
       * whose whole purpose is ordered replay cannot have ties. This is the
       * same id + seq pair activity_log uses, for the same reason. */
      seq             BIGINT       NOT NULL AUTO_INCREMENT UNIQUE,
      -- What is being sent, serialized. MEDIUMTEXT for the reason above.
      payload         MEDIUMTEXT   NOT NULL,
      -- pending | sent | failed. A string rather than an ENUM, matching every
      -- other status column in this schema: a fourth state is then a row's
      -- value and not a schema change.
      \`status\`       VARCHAR(24)  NOT NULL DEFAULT 'pending',
      attempts        INT          NOT NULL DEFAULT 0,
      -- When it may next be tried. Null means "now" for a row never attempted.
      next_attempt_at DATETIME     NULL,
      -- What went wrong last time, in words. Bounded rather than TEXT: a
      -- delivery error is a line, and an unbounded column here fills with
      -- somebody else's stack traces.
      last_error      VARCHAR(500) NULL,
      created_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      -- The delivery sweep's query: everything pending, in order, that is due.
      KEY idx_integration_outbox_due (\`status\`, next_attempt_at, seq)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  log('Schema: integration_clients, integration_requests and integration_outbox ready.');
}

/* The Dev & QA contract, version 1: what the event envelope, the feedback lifecycle
 * and the paged client and project reads need. Additive only, and every piece is
 * checked before it is added, so this runs on every start like the steps above.
 *
 *   integration_outbox      event_type, entity_type, entity_id, entity_version and
 *                           project_id beside the payload, so a reconciliation can ask
 *                           "the last event about this entity" without parsing JSON
 *   integration_entity_versions
 *                           one counter per entity, bumped with every event about it;
 *                           the version a receiver compares to ignore stale events
 *   clients / projects      updated_at, the cursor for the paged list reads
 *   external_feedback       the fields a Dev & QA bug carries, and the lifecycle state
 *                           that says where the bug is now
 */
async function columnsOf(db, table) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = $1`, [table]
  ).catch(() => ({ rows: [] }));
  return new Set(rows.map((r) => String(r.name)));
}

async function addIndex(db, sql) {
  await db.query(sql).catch((err) => {
    if (!/duplicate|exists/i.test(err.sqlMessage || err.message || '')) throw err;
  });
}

async function ensureIntegrationContract(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS integration_entity_versions (
      entity_type VARCHAR(32)  NOT NULL,
      entity_id   VARCHAR(64)  NOT NULL,
      version     BIGINT       NOT NULL DEFAULT 0,
      state_hash  VARCHAR(64)  NOT NULL DEFAULT '',
      updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (entity_type, entity_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  const outbox = await columnsOf(db, 'integration_outbox');
  if (outbox.size && !outbox.has('event_type')) {
    await db.query(`ALTER TABLE integration_outbox
      ADD COLUMN event_type VARCHAR(64) NULL,
      ADD COLUMN entity_type VARCHAR(32) NULL,
      ADD COLUMN entity_id VARCHAR(64) NULL,
      ADD COLUMN entity_version BIGINT NULL,
      ADD COLUMN project_id CHAR(36) NULL`);
    await addIndex(db, 'ALTER TABLE integration_outbox ADD KEY idx_integration_outbox_entity (entity_type, entity_id, seq)');
    await addIndex(db, 'ALTER TABLE integration_outbox ADD KEY idx_integration_outbox_project (project_id, seq)');
    log('Schema: integration_outbox carries the event envelope columns.');
  }

  for (const table of ['clients', 'projects']) {
    const cols = await columnsOf(db, table);
    if (cols.size && !cols.has('updated_at')) {
      await db.query(`ALTER TABLE ${table} ADD COLUMN updated_at DATETIME NOT NULL
        DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`);
      await db.query(`UPDATE ${table} SET updated_at = created_at`);
      await addIndex(db, `ALTER TABLE ${table} ADD KEY idx_${table}_updated (updated_at, id)`);
      log(`Schema: added ${table}.updated_at.`);
    }
  }

  const fb = await columnsOf(db, 'external_feedback');
  if (fb.size && !fb.has('state')) {
    await db.query(`ALTER TABLE external_feedback
      ADD COLUMN \`state\` VARCHAR(24) NOT NULL DEFAULT 'with_lead',
      ADD COLUMN title VARCHAR(255) NULL,
      ADD COLUMN checkpoint VARCHAR(32) NULL,
      ADD COLUMN test_ref VARCHAR(191) NULL,
      ADD COLUMN sender_team VARCHAR(64) NULL,
      ADD COLUMN source_app VARCHAR(32) NULL,
      ADD COLUMN client_bug_id VARCHAR(64) NULL,
      ADD COLUMN attachments TEXT NULL,
      ADD COLUMN reported_at DATETIME NULL,
      ADD COLUMN handoff_id CHAR(36) NULL,
      ADD COLUMN resolved_at DATETIME NULL,
      ADD COLUMN resolution_note VARCHAR(500) NULL`);
    /* Rows from before the lifecycle: a note never moved anything, and a round that
       moved the asset is left as it stands (legacy), so no old row is mistaken for an
       open bug that a later approval should close. updated_at is kept as it was:
       labelling a row is not a change to the feedback it records. */
    await db.query(`UPDATE external_feedback
                       SET \`state\` = CASE WHEN prev_status IS NULL THEN 'noted_legacy' ELSE 'legacy' END,
                           updated_at = updated_at`);
    await addIndex(db, 'ALTER TABLE external_feedback ADD KEY idx_external_feedback_state (asset_id, `state`)');
    await addIndex(db, 'ALTER TABLE external_feedback ADD KEY idx_external_feedback_client_bug (source_app, client_bug_id)');
    log('Schema: external_feedback carries the Dev & QA bug fields and a lifecycle state.');
  }
}

/* external_feedback.destination — the department Dev & QA asked for, when it said.
 *
 * `art` or `animation`, from the optional `destination` field of POST
 * /assets/:id/feedback; NULL for every row before it and for every caller that does
 * not send it, which is exactly the old behaviour (the asset's own discipline decides,
 * as it always has — src/asset-discipline.js). Stored on the row so it survives every
 * step of the lifecycle and travels in every feedback event; nothing reads it back out
 * of the free text. Additive: no existing row is touched. */
async function ensureFeedbackDestination(db, log) {
  const fb = await columnsOf(db, 'external_feedback');
  if (!fb.size || fb.has('destination')) return;
  await db.query('ALTER TABLE external_feedback ADD COLUMN destination VARCHAR(16) NULL');
  log('Schema: external_feedback.destination (the department Dev & QA asked for).');
}

/* The days the studio is shut.
 *
 * NOT SEEDED, and that is a decision rather than an omission. A studio's
 * holidays are its own — national, regional and the ones it simply takes — and
 * a list guessed here would be wrong for most deployments while looking
 * authoritative on every screen. An empty table is the honest starting state
 * and the Settings section says so in as many words.
 *
 * NO RECURRENCE COLUMN either. Each year is entered explicitly: a holiday that
 * repeated annually would have to decide what the 29th of February does, what
 * happens when a fixed-date holiday lands on a Sunday, and whether last year's
 * entry may be edited once this year's has been derived from it — three
 * questions with studio-specific answers, in exchange for saving a few rows a
 * year. When a studio asks for it, it is a column and a migration beside this
 * one rather than a shape that has to be unpicked.
 */
async function ensureHolidays(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS studio_holidays (
      id           CHAR(36)     NOT NULL PRIMARY KEY,
      -- A DATE, not a DATETIME. A holiday is a day on one wall calendar in one
      -- office: it begins at 00:00 IST and ends at 24:00 IST, and storing an
      -- instant would make a server in UTC read it five and a half hours out.
      -- Compared as 'YYYY-MM-DD' against src/working-time.js istDateOf(), so
      -- no timezone is applied at either end and none can be applied twice.
      holiday_date DATE         NOT NULL,
      -- Required, because it is what the refusal says: "the studio is closed
      -- for Diwali" rather than "the studio is closed".
      \`name\`       VARCHAR(120) NOT NULL,
      note         VARCHAR(500) NULL,
      created_by   CHAR(36)     NULL,
      created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      -- One row per date, enforced here as well as in src/holidays.js. Two
      -- names for one closed day is a disagreement rather than extra
      -- information, and the second row would be a row that does nothing: the
      -- schedule reads the day as shut once either way. The application check
      -- turns the ordinary case into a sentence; this is what settles a race
      -- between two admins saving at once.
      UNIQUE KEY uniq_holiday_date (holiday_date)
    )`));
  const { rows } = await db.query('SELECT COUNT(*) AS n FROM studio_holidays');
  if (Number(rows[0].n) === 0) log('Schema: studio_holidays created (empty — the studio enters its own).');
}

/* The Time Sheet's policy row.
 *
 * ONE ROW, id = 1, exactly as chat_settings is, and absent on a database that
 * has not migrated — which src/timesheet-settings.js reads as "use the
 * constants the code always had" rather than as nulls. That distinction is the
 * reason the row is INSERTed here with the defaults rather than left to appear
 * on the first save: a reader can then tell "the studio chose no limit" (NULL in
 * the column) from "nobody has chosen anything" (no row).
 *
 * The two window columns are NULL on purpose and that is not a missing default:
 * there was no back-dating rule and no future-date rule in this application
 * before, so NULL — meaning no limit — IS the previous behaviour, and a
 * deployment that upgrades without visiting Settings behaves identically.
 */
async function ensureTimesheetSettings(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS timesheet_settings (
      id              TINYINT      NOT NULL PRIMARY KEY,
      -- The soft cap the form quotes and the week flags against. Was
      -- TIMESHEET_MAX_HOURS in src/work-schedule.js, which the Working Hours
      -- validator still reads through this module.
      max_day_hours   DECIMAL(5,2) NOT NULL DEFAULT 8,
      min_line_hours  DECIMAL(5,2) NOT NULL DEFAULT 0.25,
      max_line_hours  DECIMAL(5,2) NOT NULL DEFAULT 24,
      -- NULL is "no limit", which is what the application did before these
      -- existed. A sentinel would have put a magic number into every comparison.
      backdate_days   INT          NULL,
      future_days     INT          NULL,
      -- ISO weekdays as a sorted CSV, like work_schedule.working_days and
      -- recording_hour_configs.days_of_week. Monday to Friday is what
      -- isWeekend() hardcoded, so this default changes nothing.
      loggable_days   VARCHAR(32)  NOT NULL DEFAULT '1,2,3,4,5',
      -- Must somebody have filled the previous working day before they can
      -- start a task? DEFAULT 0, so an existing install is unaffected until a
      -- Super Admin turns it on — switching it on blocks everybody who has not
      -- filled yesterday, which the morning after a deployment is most of a
      -- studio.
      require_previous_day TINYINT(1) NOT NULL DEFAULT 0,
      -- The TL Action check box on the Add line form. DEFAULT 1, which is the
      -- opposite of the line above and deliberately so: switching that one on
      -- blocks people, where this one only offers a lead one more box and
      -- changes nothing for anybody else. See src/timesheet-settings.js.
      tl_action_enabled TINYINT(1) NOT NULL DEFAULT 1,
      updated_by      CHAR(36)     NULL,
      updated_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`));
  /* The column, for a database whose table predates it. Idempotent by asking
     information_schema, the same way ensurePasswordChangedAt does. */
  const { rows: col } = await db.query(
    `SELECT 1 AS present FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_settings'
        AND COLUMN_NAME = 'require_previous_day'`
  );
  if (!col.length) {
    await db.query(
      'ALTER TABLE timesheet_settings ADD COLUMN require_previous_day TINYINT(1) NOT NULL DEFAULT 0'
    );
    log('Schema: added timesheet_settings.require_previous_day, off, so nothing changes until it is switched on.');
  }

  /* AND THE SAME, ASKED SEPARATELY, for TL Action. Its own information_schema
     question rather than a second branch off the one above: a database that has
     require_previous_day and not this one is exactly the database an upgrade
     produces, and a shared check would skip this ALTER on every one of them. */
  const { rows: tlCol } = await db.query(
    `SELECT 1 AS present FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_settings'
        AND COLUMN_NAME = 'tl_action_enabled'`
  );
  if (!tlCol.length) {
    await db.query(
      'ALTER TABLE timesheet_settings ADD COLUMN tl_action_enabled TINYINT(1) NOT NULL DEFAULT 1'
    );
    log('Schema: added timesheet_settings.tl_action_enabled, on — the TL Action check box is available.');
  }

  /* PROJECT MEETING'S SWITCH, on, and its own check for the same reason every
     one of these has its own: a database that has the columns above and not
     this one is exactly what an upgrade produces. */
  const { rows: pmCol } = await db.query(
    `SELECT 1 AS present FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_settings'
        AND COLUMN_NAME = 'project_meeting_enabled'`
  );
  if (!pmCol.length) {
    await db.query(
      'ALTER TABLE timesheet_settings ADD COLUMN project_meeting_enabled TINYINT(1) NOT NULL DEFAULT 1'
    );
    log('Schema: added timesheet_settings.project_meeting_enabled, on \u2014 the Project Meeting '
      + 'check box is available to whoever is not a lead of the project.');
  }

  /* THE TIMESHEET DOWNLOAD'S SWITCH, on. Its own check for the same reason the
     one above has its own: a database that has require_previous_day and
     tl_action_enabled but not this one is exactly what an upgrade produces, and
     a shared check would skip this ALTER on every one of them. */
  const { rows: exportCol } = await db.query(
    `SELECT 1 AS present FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_settings'
        AND COLUMN_NAME = 'export_enabled'`
  );
  if (!exportCol.length) {
    await db.query(
      'ALTER TABLE timesheet_settings ADD COLUMN export_enabled TINYINT(1) NOT NULL DEFAULT 1'
    );
    log('Schema: added timesheet_settings.export_enabled, on — the timesheet download is available '
      + 'to whoever holds timesheet.export.');
  }

  /* THE EXACT-HOURS RULE'S TWO COLUMNS, asked for together because they are one
     setting in two fields and neither is any use without the other: a switch
     with no start date would rule every day ever filed, and a date with no
     switch rules nothing.
     
     OFF, AND NO DATE. Nothing changes on any deployment until a Super Admin
     turns it on, and the moment they do, src/timesheet-settings.js stamps the
     date with today in the studio's timezone — which is what keeps a month of
     half-filled days behind it submittable. See the header of
     src/timesheet-hours-rule.js.
     
     Its own information_schema question, like the three above and for the same
     reason: a database that has those three and not these is exactly what an
     upgrade produces, and a shared check would skip this ALTER on every one. */
  for (const [column, ddl, note] of [
    ['hours_rule_enabled', 'TINYINT(1) NOT NULL DEFAULT 0',
      'off — nothing changes until a Super Admin switches it on'],
    ['hours_rule_from', 'DATE NULL',
      'the day the rule starts; null until the switch is first turned on'],
    /* PROMPT 79. ON by default, and that is the opposite choice from
       hours_rule_enabled above — worth saying why, because the two look alike.
       
       The hours rule changes what an ALREADY FILED day means: turn it on and a
       month of half-filled days behind you become unsubmittable, so it ships
       off and stamps a start date when somebody switches it on. This one
       changes only what a NEW line may be, and the owner asked for it as the
       studio's rule rather than as an option to find: an asset on project work
       is mandatory for every user. Nothing already filed is touched by it, so
       there is no past for it to condemn and no date to stamp.
       
       OFF RESTORES TODAY'S BEHAVIOUR EXACTLY, which is the whole of what off
       means: the field is optional again and a line may carry no asset. */
    ['require_asset_on_project_work', 'TINYINT(1) NOT NULL DEFAULT 1',
      'on — an asset is mandatory on project-work lines'],
  ]) {
    const { rows: have } = await db.query(
      `SELECT 1 AS present FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_settings'
          AND COLUMN_NAME = $1`, [column]
    );
    if (have.length) continue;
    await db.query(`ALTER TABLE timesheet_settings ADD COLUMN ${column} ${ddl}`);
    log(`Schema: added timesheet_settings.${column} — ${note}.`);
  }

  const { rows } = await db.query('SELECT id FROM timesheet_settings WHERE id = 1');
  if (rows.length) return;
  await db.query(
    `INSERT INTO timesheet_settings
       (id, max_day_hours, min_line_hours, max_line_hours, backdate_days, future_days, loggable_days)
     VALUES (1, $1, $2, $3, NULL, NULL, $4)`,
    [timesheetSettings.DEFAULTS.maxDayHours, timesheetSettings.DEFAULTS.minLineHours,
      timesheetSettings.DEFAULTS.maxLineHours, timesheetSettings.DEFAULTS.loggableDays.join(',')]
  );
  log('Schema: timesheet_settings created with the numbers the code already used.');
}

/* RENAMING AN ASSET: the trail it leaves, and the switch that allows it.
 *
 * TWO TABLES, BOTH ADDITIVE, NEITHER TOUCHING A ROW THAT EXISTS.
 *
 * asset_name_history is the record. One row per rename, holding the old name,
 * the new one, who did it and when — and nothing else, because the asset it
 * concerns is already identified by asset_id and everything else about it is
 * live on the asset. NO BACKFILL: an asset that has never been renamed has no
 * rows, which is the honest answer. Inventing a "created as" row for every
 * asset in the studio would claim a changed_by and a changed_at this
 * application does not know.
 *
 * ON DELETE CASCADE, because the history of a name is part of the asset. An
 * asset that is deleted takes its own renames with it; keeping them would leave
 * rows pointing at nothing, which no screen could render and nobody could use.
 *
 * asset_settings is the switch, ON. One studio-wide row, like every other
 * settings table here. ON is not a reversal of the usual caution: the feature
 * is a text field behind a permission that only the designations which may
 * already edit an asset hold, and OFF would mean a studio finding a typo in a
 * name on its second day and having to go looking in Settings for permission to
 * fix it. OFF still means what it means everywhere else — no control, and the
 * server refuses — and it never undoes a rename already made.
 */
/* ONE PERSON, ONE DAY, OPENED ON PURPOSE.
 *
 * WHY A TABLE AND NOT A COLUMN ON timesheet_days: because an unlock exists for
 * days that have no timesheet_days row at all. The commonest case is exactly
 * that — somebody was away, filed nothing, and the day is now outside the
 * window — so a column on a row that does not exist could not hold it. It is
 * also a record of a decision somebody made, with their name on it, which is a
 * different kind of thing from the day's own state.
 *
 * closed_at IS NULL IS THE WHOLE OF "LIVE". Submitting the day closes every
 * live row for it, so there is no expiry to compute and no sweep to run. See
 * src/timesheet-day-window.js for why submission is the right thing to close on
 * and a clock is not.
 *
 * NO UNIQUE KEY ON (user_id, date), deliberately: two admins may each open the
 * same day, and both decisions are real and worth keeping. The reader asks
 * whether ANY live row exists, and the closer closes all of them.
 */
/* THE HISTORY TAB'S THREE SETTINGS, in their own row like every other section.
 *
 * ON BY DEFAULT: History shows and refuses nothing, and the rule this codebase
 * has settled on is that restrictive features ship off while informative ones
 * ship on. See src/history-settings.js for the argument.
 */
async function ensureHistorySettings(db, log) {
  const existed = (await columnsOf(db, 'history_settings')).size > 0;
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS history_settings (
      id                  TINYINT     NOT NULL PRIMARY KEY,
      enabled             TINYINT(1)  NOT NULL DEFAULT 1,
      -- How many days of cards the tab opens with. 7..366, see the module.
      default_days        SMALLINT    NOT NULL DEFAULT 30,
      -- Whether a day's timesheet may be submitted from its card. It goes
      -- through the same route with the same rules; this is a second door and
      -- never a second rule.
      submit_from_history TINYINT(1)  NOT NULL DEFAULT 1,
      updated_by          CHAR(36)    NULL,
      updated_at          DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`));
  await db.query('INSERT IGNORE INTO history_settings (id) VALUES (1)');
  if (!existed) log('Schema: added history_settings — the My History tab.');
}

/* ===========================================================================
 * THE READ-ONLY REPORTING API (Prompt 80).
 *
 * Three tables, and one additive column on six existing ones. Everything here
 * is new; nothing existing changes shape.
 *
 * ===========================================================================
 * WHY A SECOND SET OF CLIENT TABLES AND NOT integration_clients.
 *
 * This studio already has an external API — the Dev & QA integration — with
 * its own clients, its own credentials and its own management screen. Reusing
 * that table was the first thing considered and it is the wrong answer, for
 * reasons that are about the model rather than about tidiness:
 *
 *   A DIFFERENT CREDENTIAL. The integration authenticates with a key AND an
 *     HMAC signature over the request body, because it WRITES: a signature is
 *     what proves the body arrived as sent. This API only reads, has no body,
 *     and is meant to be called from Power Query and curl — which cannot sign.
 *     A bearer token is the right credential for a read, and putting two
 *     credential schemes in one table means every verify has to ask which kind
 *     a row is before it can check it.
 *   A DIFFERENT REACH. An integration credential holds `allowed_actions`, the
 *     resource families it may touch. A reporting client holds DATASETS plus an
 *     optional restriction to specific projects plus a separate scope for
 *     contact details. Those are not the same list and must not drift into
 *     each other: widening a dataset scope must never widen what can be
 *     written.
 *   A DIFFERENT LIFETIME. A reporting token expires — 90 days by default — and
 *     rotates with a grace window. The integration's key does neither.
 *
 * So: separate tables, separate middleware, separate permission. What IS shared
 * is everything that should be: the SHA-256-of-a-high-entropy-token storage
 * (see integration_clients for the argument against bcrypt here), the prefix
 * column for identifying a credential on screen, src/ip-match.js for CIDRs, and
 * src/step-up.js for re-typing a password before issuing one.
 */
async function ensureReportingApi(db, log) {
  const existed = (await columnsOf(db, 'api_clients')).size > 0;

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS api_settings (
      id            TINYINT     NOT NULL PRIMARY KEY,
      /* OFF, and this one is not a close call. Every switch in this
         application ships off if it STOPS somebody doing something and on if
         it only SHOWS something — and this one neither stops nor shows: it
         OPENS A NEW DOOR onto the studio's business data from outside the
         browser. A door ships shut. */
      enabled       TINYINT(1)  NOT NULL DEFAULT 0,
      updated_by    CHAR(36)    NULL,
      updated_at    DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`));
  await db.query('INSERT IGNORE INTO api_settings (id) VALUES (1)');

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS api_clients (
      id            CHAR(36)     NOT NULL PRIMARY KEY,
      -- What a person calls it on screen. A credential nobody can name is one
      -- nobody dares revoke.
      \`name\`        VARCHAR(191) NOT NULL,
      /* THE TOKEN IS NOT HERE AND MUST NEVER BE. A SHA-256 of it as 64 hex
         characters, for the reason integration_clients states at length: the
         token is long and random so there is nothing to guess, and what matters
         instead is that verifying one costs a single indexed read. UNIQUE, so
         presenting a token is one lookup rather than a scan. */
      token_hash    CHAR(64)     NOT NULL,
      /* The first few characters, in clear, so the list can tell two
         credentials apart. Identifies a token to somebody who already has it
         and reveals nothing to anybody who does not. */
      token_prefix  VARCHAR(16)  NULL,
      /* THE PREVIOUS TOKEN, DURING A ROTATION, and the moment it stops
         working. Rotation exists so a running report is not broken by the
         studio issuing a new token: both answer until the grace window ends.
         NULL in both means no rotation is in flight. */
      prev_token_hash CHAR(64)   NULL,
      prev_expires_at DATETIME   NULL,
      /* WHICH DATASETS, as a sorted CSV of dataset names, plus the separate
         scope users.contact for email addresses. Same shape
         integration_clients.allowed_actions uses and for the same reasons:
         read back whole on every request, never queried by element, legible in
         a database client without a parser. */
      scopes        VARCHAR(1000) NOT NULL DEFAULT '',
      /* OPTIONALLY RESTRICTED TO PROJECTS, as a CSV of project ids. Empty
         means the whole studio. A restricted client is REFUSED the datasets
         that cannot be narrowed to a project rather than served a filtered
         version of them — see src/api-registry.js. */
      project_ids   TEXT         NULL,
      /* WHEN IT STOPS WORKING. Not nullable: a reporting token that never
         expires is one nobody ever revisits. 90 days by default, 365 at most,
         both enforced in src/api-clients.js rather than here, because a CHECK
         could not express "90 days from when it was issued". */
      expires_at    DATETIME     NOT NULL,
      /* ADDRESSES THIS TOKEN MAY BE PRESENTED FROM, as a CSV of CIDRs or plain
         addresses, matched by src/ip-match.js. Empty means anywhere, which is
         what a cloud report tool needs. */
      ip_allowlist  VARCHAR(1000) NULL,
      -- Requests per minute for this client alone. The studio-wide limiter in
      -- server.js still applies on top.
      rate_per_min  SMALLINT     NOT NULL DEFAULT 60,
      -- Revoked is immediate and permanent; a revoked row is kept so the log
      -- still names what called.
      is_active     TINYINT(1)   NOT NULL DEFAULT 1,
      revoked_at    DATETIME     NULL,
      last_used_at  DATETIME     NULL,
      -- A running count, so the list can show use without aggregating the log.
      call_count    BIGINT       NOT NULL DEFAULT 0,
      created_by    CHAR(36)     NULL,
      created_by_email VARCHAR(191) NULL,
      created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_api_clients_hash (token_hash),
      KEY idx_api_clients_prev (prev_token_hash),
      KEY idx_api_clients_active (is_active, expires_at)
    )`));

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS api_call_log (
      id            BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
      at            DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      /* NULL for a call that never got past authentication, which is exactly
         the call worth having a row for. The name is denormalised so a revoked
         and deleted client still reads. */
      client_id     CHAR(36)     NULL,
      client_name   VARCHAR(191) NULL,
      dataset       VARCHAR(64)  NULL,
      /* THE QUERY STRING, SANITISED, never the raw one: src/api-log.js keeps
         the declared filter names and drops everything else, so a token
         somebody wrongly put in the URL cannot land here. */
      query         VARCHAR(500) NULL,
      status        SMALLINT     NOT NULL,
      -- How many rows went out. Never WHICH rows: this log says that a pull
      -- happened, never what it contained.
      rows_returned INT          NULL,
      duration_ms   INT          NULL,
      ip            VARCHAR(45)  NULL,
      KEY idx_api_call_log_at (at),
      KEY idx_api_call_log_client (client_id, at)
    )`));

  /* ===========================================================================
   * updated_at WHERE THERE WAS NONE, and this is the one part of this migration
   * that touches existing tables.
   *
   * WHY IT IS NEEDED. Incremental pulls are the whole point of a reporting API:
   * a report asks for what changed since its last run rather than re-reading
   * the studio every hour. That needs a column that moves when a row is
   * EDITED, and the survey for this prompt found that most of the tables worth
   * exposing have only created_at:
   *
   *   had updated_at already   clients, projects, timesheet_entries,
   *                            studio_holidays
   *   had created_at only      assets, asset_events, timesheet_days, users
   *   had neither              work_sessions, user_day_status
   *
   * Serving created_at AS updated_since would have been the quiet option and it
   * is the dangerous one: every edit — a status change, a reassignment, a
   * man-hours correction, a day being reopened — would be invisible to an
   * incremental pull, so a report would silently drift from the studio and
   * nobody would see it happen. A column that moves is the only honest answer.
   *
   * WHY IT IS SAFE. DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP is
   * maintained by the database, so no existing code changes and no write path
   * has to remember anything. Existing rows get the moment the ALTER runs,
   * which means the first incremental pull after this deploy returns
   * everything — correct, and stated in the docs panel.
   *
   * APPEND-ONLY TABLES ARE LEFT ALONE. asset_events never changes after it is
   * written, so its created_at IS its updated time and the registry declares
   * that; adding a second column that would always equal the first is waste.
   * Each dataset names its own column in src/api-registry.js, and a test
   * asserts every dataset has one and that it is indexed.
   */
  for (const [table, after] of [
    ['assets', 'created_at'],
    ['work_sessions', null],
    ['timesheet_days', 'created_at'],
    ['user_day_status', null],
    ['users', 'created_at'],
  ]) {
    const cols = await columnsOf(db, table);
    if (!cols.size || cols.has('updated_at')) continue;
    await db.query(`ALTER TABLE \`${table}\` ADD COLUMN updated_at DATETIME NOT NULL `
      + `DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`
      + (after ? ` AFTER \`${after}\`` : ''));
    log(`Schema: added ${table}.updated_at — incremental pulls for the Reporting API.`);
  }

  /* AND AN INDEX ON EVERY COLUMN THE API FILTERS OR SORTS BY, because this runs
     on shared hosting where a full scan of the largest table is the difference
     between a report and a timeout. One index per (dataset, updated column) and
     one per date column a dataset ranges over. IF NOT EXISTS is not available
     for ADD INDEX on this MariaDB, so each is checked first. */
  const indexes = [
    ['assets', 'idx_assets_updated', '(updated_at)'],
    ['assets', 'idx_assets_project_id', '(project_id, id)'],
    ['work_sessions', 'idx_ws_updated', '(updated_at)'],
    ['work_sessions', 'idx_ws_user_started', '(user_id, started_at)'],
    ['timesheet_days', 'idx_tsd_updated', '(updated_at)'],
    ['timesheet_days', 'idx_tsd_date', '(work_date)'],
    ['user_day_status', 'idx_uds_updated', '(updated_at)'],
    ['timesheet_entries', 'idx_tse_updated', '(updated_at)'],
    ['clients', 'idx_clients_updated', '(updated_at)'],
    ['projects', 'idx_projects_updated', '(updated_at)'],
    ['users', 'idx_users_updated', '(updated_at)'],
    ['asset_events', 'idx_ae_created', '(created_at)'],
    ['studio_holidays', 'idx_holidays_updated', '(updated_at)'],
  ];
  for (const [table, name, cols] of indexes) {
    if (!(await columnsOf(db, table)).size) continue;
    const { rows } = await db.query(
      `SELECT 1 FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = $1 AND INDEX_NAME = $2 LIMIT 1`,
      [table, name]
    );
    if (rows.length) continue;
    await db.query(`ALTER TABLE \`${table}\` ADD INDEX \`${name}\` ${cols}`)
      .catch((err) => log(`Schema: index ${name} on ${table} not added — ${err.sqlMessage || err.message}`));
  }

  if (!existed) log('Schema: added api_settings, api_clients and api_call_log — the Reporting API.');
}

async function ensureTimesheetDayUnlocks(db, log) {
  /* columnsOf() is the helper this file already has; an empty set means the
     table is not there yet, which is the only thing this needs to know. */
  const existed = (await columnsOf(db, 'timesheet_day_unlocks')).size > 0;
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS timesheet_day_unlocks (
      id          CHAR(36)  NOT NULL PRIMARY KEY,
      seq         BIGINT    NOT NULL AUTO_INCREMENT UNIQUE,
      user_id     CHAR(36)  NOT NULL,
      -- The day being opened, in the studio's calendar like every other
      -- timesheet date.
      \`date\`      DATE      NOT NULL,
      -- Who opened it. NULL once that account is deleted: the day was still
      -- opened, and a record that vanishes with its author is a hole in it.
      unlocked_by CHAR(36)  NULL,
      unlocked_at DATETIME  NOT NULL DEFAULT CURRENT_TIMESTAMP,
      -- Set when the day is submitted. NULL means live.
      closed_at   DATETIME  NULL,
      KEY idx_tdu_live (user_id, \`date\`, closed_at),
      CONSTRAINT fk_tdu_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`));
  await db.query(
    'ALTER TABLE timesheet_day_unlocks ADD CONSTRAINT fk_tdu_by '
    + 'FOREIGN KEY (unlocked_by) REFERENCES users(id) ON DELETE SET NULL'
  ).catch(() => {});
  if (!existed) log('Schema: added timesheet_day_unlocks — a day opened for one person.');
}

async function ensureAssetRename(db, log) {
  const before = await columnsOf(db, 'asset_name_history');
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS asset_name_history (
      id                CHAR(36)     NOT NULL PRIMARY KEY,
      /* The order renames happened in. created_at is accurate to the second and
         two corrections in one minute are an ordinary thing, so the sequence the
         list is read in is this, exactly as asset_events.seq is. */
      seq               BIGINT       NOT NULL AUTO_INCREMENT UNIQUE,
      asset_id          CHAR(36)     NOT NULL,
      -- As it was, and as it became. Both VARCHAR(255), the width of the column
      -- they came from and go to; a history row cannot hold a name the asset
      -- could not.
      old_name          VARCHAR(255) NOT NULL,
      new_name          VARCHAR(255) NOT NULL,
      -- Who. NULL once that account is deleted: the rename still happened, and
      -- a row that disappears with its author is a hole in the record.
      changed_by_user_id CHAR(36)    NULL,
      -- Kept beside the id for the same reason asset_events.actor_email is: the
      -- trail has to read as something after the account has gone.
      changed_by_email  VARCHAR(191) NULL,
      changed_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_asset_name_history_asset (asset_id, seq)
    )`));
  const fk = async (sql) => { await db.query(sql).catch(() => {}); };
  await fk('ALTER TABLE asset_name_history ADD CONSTRAINT fk_anh_asset '
    + 'FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE');
  await fk('ALTER TABLE asset_name_history ADD CONSTRAINT fk_anh_user '
    + 'FOREIGN KEY (changed_by_user_id) REFERENCES users(id) ON DELETE SET NULL');
  if (!before.size) log('Schema: asset_name_history created (empty — no rename has happened yet).');

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS asset_settings (
      id              TINYINT     NOT NULL PRIMARY KEY,
      -- THE SWITCH, ON. See the header above for why this one ships on.
      rename_enabled  TINYINT(1)  NOT NULL DEFAULT 1,
      updated_by      CHAR(36)    NULL,
      updated_at      DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`));
  /* HOW TIME SPENT IS MEASURED (Prompt 85), as a string and not a boolean: a
     third answer is a row and not a schema change, and 'working'/'elapsed'
     reads in a database dump without anybody having to remember which way the
     flag pointed.
     
     THE DEFAULT IS 'working'. The studio's own definition of time spent is the
     part of the span that falls inside its working hours — lunch, weekly offs,
     holidays and leave all removed — and that is what Profit & Loss has always
     costed. 'elapsed' is the wall clock, and choosing it changes what the
     studio bills. */
  const [column] = (await db.query(
    "SHOW COLUMNS FROM asset_settings LIKE 'time_measure'"
  )).rows;
  if (!column) {
    await db.query("ALTER TABLE asset_settings ADD COLUMN time_measure "
      + "VARCHAR(16) NOT NULL DEFAULT 'working'");
    log('Schema: asset_settings.time_measure added — time spent is working time.');
  }

  const { rows } = await db.query('SELECT id FROM asset_settings WHERE id = 1');
  if (rows.length) return;
  await db.query("INSERT INTO asset_settings (id, rename_enabled, time_measure) "
    + "VALUES (1, 1, 'working')");
  log('Schema: asset_settings created — asset name editing is on.');
}

async function ensureChatSettings(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS chat_settings (
      id                TINYINT   NOT NULL PRIMARY KEY,
      -- NULL is Unlimited, and is a real answer rather than a missing one. The
      -- absence of the ROW is what "not migrated yet" looks like.
      max_group_members INT       NULL,
      -- HOW LONG A CHAT ATTACHMENT LIVES, in whole hours. Twelve is what the
      -- code always meant and what the help text always said; NOT NULL because
      -- "never delete" is not on offer and a NULL here would have to mean
      -- something. See src/chat-settings.js.
      attachment_hours  INT       NOT NULL DEFAULT 12,
      -- The two Prompt 58 switches, both on: neither blocks anybody, and with
      -- replies off the quotes already filed still render.
      replies_enabled      TINYINT(1) NOT NULL DEFAULT 1,
      emoji_picker_enabled TINYINT(1) NOT NULL DEFAULT 1,
      group_admins_enabled TINYINT(1) NOT NULL DEFAULT 1,
      updated_by        CHAR(36)  NULL,
      updated_at        DATETIME  NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`));

  /* THE THREE COLUMNS, EACH ASKED FOR ON ITS OWN, for a database whose table
     predates them. Separately rather than as one check, because a deployment
     part-way through — one ALTER applied, the next refused for want of
     permission on shared hosting — gains whichever it is missing on the next
     boot instead of skipping all three because the first was there. */
  for (const [column, ddl, note] of [
    ['attachment_hours', 'INT NOT NULL DEFAULT 12',
      'how long a chat attachment is kept, in hours'],
    ['replies_enabled', 'TINYINT(1) NOT NULL DEFAULT 1', 'chat replies, on'],
    ['emoji_picker_enabled', 'TINYINT(1) NOT NULL DEFAULT 1', 'the chat emoji picker, on'],
    /* GROUP ADMINS, ON. Off means an admin acts as an ordinary member while
       their stored role is kept, so the switch is reversible without anybody
       having to remember who was an admin. */
    ['group_admins_enabled', 'TINYINT(1) NOT NULL DEFAULT 1', 'chat group admins, on'],
  ]) {
    const { rows: have } = await db.query(
      `SELECT 1 AS present FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'chat_settings'
          AND COLUMN_NAME = $1`, [column]
    ).catch(() => ({ rows: [{ present: 1 }] }));
    if (have.length) continue;
    await db.query(`ALTER TABLE chat_settings ADD COLUMN ${column} ${ddl}`);
    log(`Schema: added chat_settings.${column} — ${note}.`);
  }

  const { rows } = await db.query('SELECT id FROM chat_settings WHERE id = 1');
  if (rows.length) return;
  await db.query('INSERT INTO chat_settings (id, max_group_members) VALUES (1, $1)',
    [chatSettings.DEFAULT_MAX_GROUP_MEMBERS]);
  log(`Schema: chat_settings created (groups hold ${chatSettings.DEFAULT_MAX_GROUP_MEMBERS}, as before).`);
}

async function ensureRecordingHours(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS recording_hour_configs (
      id             CHAR(36)     NOT NULL PRIMARY KEY,
      -- 'recording' | 'non_recording'. A string rather than an ENUM so a third
      -- list, if the studio ever names one, is a row and not a schema change.
      type           VARCHAR(16)  NOT NULL,
      label          VARCHAR(120) NULL,
      -- Minutes past midnight IST, matching work_schedule and
      -- timesheet_entries: wall clock times in one office, with no timezone in
      -- them to convert and none to get wrong.
      start_min      SMALLINT     NOT NULL,
      -- On the NEXT day when spans_midnight is set, which is what makes
      -- 22:00-06:00 storable as one row rather than two.
      end_min        SMALLINT     NOT NULL,
      spans_midnight TINYINT(1)   NOT NULL DEFAULT 0,
      -- ISO weekdays as a sorted CSV, like work_schedule.working_days. Read as
      -- the days the window STARTS on.
      days_of_week   VARCHAR(32)  NOT NULL DEFAULT '1,2,3,4,5,6,7',
      -- So a window can be taken out of force without losing what it said.
      enabled        TINYINT(1)   NOT NULL DEFAULT 1,
      sort_order     INT          NOT NULL DEFAULT 0,
      created_by     CHAR(36)     NULL,
      created_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_rhc_type (type, sort_order)
    )`));

  const { rows: existing } = await db.query('SELECT COUNT(*) AS n FROM recording_hour_configs');
  if (Number(existing[0].n) > 0) return;

  /* Seeded once. The marker lives on work_schedule beside breaks_seeded_at and
     is added on demand the same way, so an older database does not need a
     separate migration step to carry it. */
  const { rows: marker } = await db.query(
    'SELECT recording_hours_seeded_at AS seeded FROM work_schedule WHERE id = 1'
  ).catch(async (err) => {
    if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
    await db.query('ALTER TABLE work_schedule ADD COLUMN recording_hours_seeded_at DATETIME NULL');
    return db.query('SELECT recording_hours_seeded_at AS seeded FROM work_schedule WHERE id = 1');
  });
  if (!marker.length || marker[0].seeded) return;

  const { rows: sched } = await db.query(
    `SELECT working_days, day_start_min, day_end_min,
            morning_start_min, morning_end_min, lunch_start_min, lunch_end_min,
            evening_start_min, evening_end_min
       FROM work_schedule WHERE id = 1`
  );
  const row = sched[0] || {};
  const days = String(row.working_days || '1,2,3,4,5');
  const seed = [];
  const dayStart = row.day_start_min === null || row.day_start_min === undefined ? 570 : Number(row.day_start_min);
  const dayEnd = row.day_end_min === null || row.day_end_min === undefined ? 1140 : Number(row.day_end_min);
  if (dayEnd > dayStart) {
    seed.push(['recording', 'Core hours', dayStart, dayEnd, days]);
  }
  /* The breaks keep their names, because the name is what an admin will look
     for when they come to change one. Every day of the week, not just the
     working ones: a break only bites inside a recording window anyway, so
     limiting it would be a second thing to remember when Saturday is added. */
  const breaks = [
    ['Morning break', row.morning_start_min, row.morning_end_min],
    ['Lunch', row.lunch_start_min, row.lunch_end_min],
    ['Evening break', row.evening_start_min, row.evening_end_min],
  ];
  for (const [label, from, to] of breaks) {
    if (from === null || from === undefined || to === null || to === undefined) continue;
    if (Number(to) <= Number(from)) continue;
    seed.push(['non_recording', label, Number(from), Number(to), '1,2,3,4,5,6,7']);
  }

  let order = 0;
  for (const [type, label, start, end, dow] of seed) {
    await db.query(
      `INSERT INTO recording_hour_configs
         (id, type, label, start_min, end_min, spans_midnight, days_of_week, enabled, sort_order)
       VALUES ($1, $2, $3, $4, $5, 0, $6, 1, $7)`,
      [uuid(), type, label, start, end, dow, order += 1]
    );
  }
  await db.query('UPDATE work_schedule SET recording_hours_seeded_at = NOW() WHERE id = 1');
  log(`Schema: recording_hour_configs seeded from the existing working hours (${seed.length} windows).`);
}

async function ensureBreakWindows(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'work_schedule'
        AND COLUMN_NAME IN ('morning_start_min','morning_end_min','evening_start_min','evening_end_min')`
  );
  const have = new Set(rows.map((r) => r.COLUMN_NAME));
  const add = [
    ['morning_start_min', 'SMALLINT NULL'],
    ['morning_end_min', 'SMALLINT NULL'],
    ['evening_start_min', 'SMALLINT NULL'],
    ['evening_end_min', 'SMALLINT NULL'],
  ].filter(([name]) => !have.has(name));
  for (const [name, type] of add) {
    await db.query(`ALTER TABLE work_schedule ADD COLUMN \`${name}\` ${type}`);
  }
  if (add.length) log('Schema: work_schedule can hold a morning and an evening break.');

  /* AND THEY ARE NOW SET, ONCE, because the studio has named them: 11:00-11:15
     and 16:00-16:15, alongside the lunch that was already there.
     
     These columns arrived NULL on purpose — inventing two breaks is how a
     deployment ends up quietly subtracting half an hour a day nobody asked for
     — and that reason has gone: the studio's final recording schedule names all
     three. Changing the defaults alone would not do it, because a deployment
     that already has this row never reads them.
     
     ONCE IS THE WHOLE DIFFICULTY. "Fill it in where it is null" looks right and
     is not: this runs on every boot, so a studio that CLEARED its morning break
     — which is null, and is the only way to say "we do not take one" — would
     find it back the next time the process restarted, with no way to make the
     change stick.
     
     So the fact that this has been done is recorded, on the row it is about
     rather than in a migrations table this schema does not have. Stamped
     whether or not anything needed filling, because "already had times" and
     "has been offered them" are the same answer to the only question asked
     here. A studio that clears a break afterwards keeps it cleared. */
  const { rows: current } = await db.query(
    `SELECT morning_start_min AS ms, morning_end_min AS me,
            evening_start_min AS es, evening_end_min AS ee,
            breaks_seeded_at AS seeded
       FROM work_schedule WHERE id = 1`
  ).catch(async (err) => {
    if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
    await db.query('ALTER TABLE work_schedule ADD COLUMN breaks_seeded_at DATETIME NULL');
    return db.query(
      `SELECT morning_start_min AS ms, morning_end_min AS me,
              evening_start_min AS es, evening_end_min AS ee,
              breaks_seeded_at AS seeded
         FROM work_schedule WHERE id = 1`
    );
  });
  if (!current.length || current[0].seeded) return;
  const row = current[0];
  const sets = ['breaks_seeded_at = NOW()'];
  if (row.ms === null && row.me === null) sets.push('morning_start_min = 660, morning_end_min = 675');
  if (row.es === null && row.ee === null) sets.push('evening_start_min = 960, evening_end_min = 975');
  await db.query(`UPDATE work_schedule SET ${sets.join(', ')} WHERE id = 1`);
  if (sets.length > 1) {
    log('Schema: the studio\'s breaks are 11:00-11:15, 13:00-14:00 and 16:00-16:15. '
      + 'Recording stops and starts at each of them.');
  }
}

async function ensurePnl(db, log) {
  try {
    await pnl.ensureTables(db);
  } catch (err) {
    log(`Schema: the P&L tables could not be created (${err.code || 'error'}: ${err.message}).`);
    log('        Profit & Loss is unavailable until they exist; nothing else is affected.');
    return;
  }
  /* NOTHING IS SEEDED. The rate card is keyed on the designation catalogue and
     starts empty on purpose: a designation with no row is UNPRICED, and seeding
     every one of them at zero would make "unpriced" and "costs nothing"
     indistinguishable at exactly the moment the difference matters. The screens
     list every designation with a blank rate, so the list is fillable without
     being pre-filled.

     The eight free-text rate_cards rows that used to be seeded here are gone
     with the table's last reader — see src/pnl.js. */
}

async function ensureProfilePhotos(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
        AND COLUMN_NAME IN ('avatar', 'avatar_mime', 'avatar_updated_at')`
  );
  const have = new Set(rows.map((r) => r.COLUMN_NAME));
  const add = [
    ['avatar', 'MEDIUMBLOB NULL'],
    ['avatar_mime', 'VARCHAR(64) NULL'],
    ['avatar_updated_at', 'DATETIME NULL'],
  ].filter(([name]) => !have.has(name));
  if (!add.length) return;
  for (const [name, type] of add) {
    await db.query(`ALTER TABLE users ADD COLUMN \`${name}\` ${type}`);
  }
  log(`Schema: added users.${add.map(([n]) => n).join(', users.')}.`);
}

async function ensureAssetCategory(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'assets' AND COLUMN_NAME = 'category'`
  );
  if (rows.length) return;
  await db.query('ALTER TABLE assets ADD COLUMN category VARCHAR(64) NULL AFTER `type`');
  await db.query('ALTER TABLE assets ADD KEY idx_assets_category (category)');
  log('Schema: added assets.category.');
}


/* Make every table's collation agree.
 *
 * `DEFAULT CHARSET=utf8mb4` with no COLLATE takes the SERVER's default, which
 * is utf8mb4_0900_ai_ci on MySQL 8 and utf8mb4_general_ci on MariaDB and MySQL
 * 5.7. src/db-collation.js exists to stop that, by anchoring new tables to
 * whatever `users` has — but the clients table was created without it. On a
 * MySQL 8 host that gave clients one collation and the rest of the schema
 * another, and any query comparing a string column across the two died:
 *
 *   Illegal mix of collations (utf8mb4_0900_ai_ci,IMPLICIT)
 *   and (utf8mb4_unicode_ci,IMPLICIT) for operation '='
 *
 * which is what the Reports tab hit on `clients.id = projects.client_id`.
 * Creating it correctly fixes new databases; this fixes the ones already out
 * there, which is the half that matters to a studio running today.
 *
 * A table cannot be converted while a foreign key touches its columns — from
 * either side — so the keys come off, the table is converted, and they go back
 * exactly as they were.
 */
async function ensureCollationConsistency(db, log) {
  const { rows: target } = await db.query(
    `SELECT TABLE_COLLATION AS c FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'`
  );
  const want = target.length ? target[0].c : null;
  // Nothing to anchor to, or an anchor not worth following: leave it alone
  // rather than convert the schema to a guess.
  if (!want || !/^utf8mb4_/i.test(want)) return;

  const { rows: wrong } = await db.query(
    `SELECT TABLE_NAME AS t, TABLE_COLLATION AS c FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'
        AND TABLE_COLLATION IS NOT NULL AND TABLE_COLLATION <> $1
      ORDER BY TABLE_NAME`,
    [want]
  );
  if (!wrong.length) return;

  for (const { t, c } of wrong) {
    // Every foreign key that would block the conversion: the ones this table
    // owns, and the ones pointing at it.
    const { rows: keys } = await db.query(
      `SELECT rc.CONSTRAINT_NAME AS name, k.TABLE_NAME AS child, k.COLUMN_NAME AS col,
              k.REFERENCED_TABLE_NAME AS parent, k.REFERENCED_COLUMN_NAME AS parentCol,
              rc.DELETE_RULE AS onDelete, rc.UPDATE_RULE AS onUpdate, k.ORDINAL_POSITION AS pos
         FROM information_schema.REFERENTIAL_CONSTRAINTS rc
         JOIN information_schema.KEY_COLUMN_USAGE k
           ON k.CONSTRAINT_NAME = rc.CONSTRAINT_NAME
          AND k.CONSTRAINT_SCHEMA = rc.CONSTRAINT_SCHEMA
        WHERE rc.CONSTRAINT_SCHEMA = DATABASE()
          AND (k.TABLE_NAME = $1 OR k.REFERENCED_TABLE_NAME = $1)
        ORDER BY rc.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      [t]
    );

    // Composite keys arrive as one row per column; rebuild them whole.
    const byName = new Map();
    for (const k of keys) {
      if (!byName.has(k.name)) {
        byName.set(k.name, { name: k.name, child: k.child, parent: k.parent,
          cols: [], parentCols: [], onDelete: k.onDelete, onUpdate: k.onUpdate });
      }
      const entry = byName.get(k.name);
      entry.cols.push(k.col);
      entry.parentCols.push(k.parentCol);
    }
    const constraints = [...byName.values()];

    try {
      for (const fk of constraints) {
        await db.query(`ALTER TABLE \`${fk.child}\` DROP FOREIGN KEY \`${fk.name}\``);
      }
      await db.query(`ALTER TABLE \`${t}\` CONVERT TO CHARACTER SET utf8mb4 COLLATE ${want}`);
      log(`Schema: ${t} was ${c}; converted to ${want} so it can be joined to the rest.`);
    } catch (err) {
      log(`Schema: ${t} is ${c} rather than ${want} and could not be converted — ${err.sqlMessage || err.message}. `
        + 'Queries joining it to another table will fail with "Illegal mix of collations".');
    } finally {
      // Back exactly as they were, whether or not the conversion worked.
      for (const fk of constraints) {
        const cols = fk.cols.map((x) => `\`${x}\``).join(', ');
        const parentCols = fk.parentCols.map((x) => `\`${x}\``).join(', ');
        await db.query(
          `ALTER TABLE \`${fk.child}\` ADD CONSTRAINT \`${fk.name}\` FOREIGN KEY (${cols}) `
          + `REFERENCES \`${fk.parent}\` (${parentCols}) ON DELETE ${fk.onDelete} ON UPDATE ${fk.onUpdate}`
        ).catch((err) => {
          log(`Schema: could not put ${fk.name} back on ${fk.child} — ${err.sqlMessage || err.message}`);
        });
      }
    }
  }
}


/* The studio's own name, tagline and logo.
 *
 * One row, id 1, so there is nothing to pick between. The logo lives in the
 * table rather than on disk because an uploads directory does not survive a
 * redeploy on the kind of shared hosting this runs on, and a logo that
 * disappears when the app is updated is worse than a MEDIUMBLOB.
 */
async function ensureBranding(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS branding (
      id              TINYINT      NOT NULL PRIMARY KEY,
      app_name        VARCHAR(60)  NOT NULL,
      tagline         VARCHAR(120) NULL,
      logo            MEDIUMBLOB   NULL,
      logo_mime       VARCHAR(64)  NULL,
      logo_updated_at DATETIME     NULL,
      updated_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));

  const { rows } = await db.query('SELECT COUNT(*) AS n FROM branding WHERE id = 1');
  if (Number(rows[0].n) === 0) {
    await db.query('INSERT INTO branding (id, app_name, tagline) VALUES (1, $1, $2)',
      [branding.DEFAULTS.appName, branding.DEFAULTS.tagline]);
    log(`Schema: branding seeded as "${branding.DEFAULTS.appName}".`);
  }
}

/* THE STUDIO'S UPLOADED IMAGES THAT ARE NOT THE LOGO — at present, the icon in
 * the browser tab.
 *
 * A KEYED TABLE RATHER THAN MORE COLUMNS ON `branding`. The logo lives on that
 * one row as logo/logo_mime/logo_updated_at, and the icon could have joined it
 * as three more. It is a table instead for two reasons.
 *
 * The icon needs more than the logo ever did: a digest, so the URL can carry a
 * version and a browser can be told to cache the file for a year; the
 * dimensions, so the rules about size are checked once on upload rather than on
 * every page load; the size in bytes and who changed it, for the Settings
 * screen and the audit entry. That is six columns, and `branding` is a row
 * about the studio's identity, not a cupboard.
 *
 * And REMOVING the icon has to mean "there is no icon" with no ambiguity. On a
 * single row, removal is three columns set to NULL, and a half-cleared row — a
 * mime with no bytes, bytes with no digest — is a state the serving route would
 * have to defend against. Here, removal deletes the row, and the empty state is
 * the absence of one, which is also the state a studio that never uploaded
 * anything is in. One empty state, not two.
 *
 * ADDITIVE AND IDEMPOTENT. Nothing existing is read, written or altered: a
 * deployment that runs this twice, or that already has the table, is unchanged,
 * and the branding row keeps its name, tagline and logo either way.
 *
 * `asset_key`, not `key`, because `key` is reserved in MySQL and a query
 * against it needs back-ticks forever after.
 *
 * MEDIUMBLOB, matching the logo column. The cap on an icon is 512KB, which fits
 * in a BLOB's 64KB — it does not, and that is the point: BLOB would silently
 * truncate anything over 64KB on a non-strict server, so the column is sized
 * well past the limit the application enforces and the limit stays where it can
 * give a person a message. */
async function ensureBrandingAssets(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS branding_assets (
      asset_key   VARCHAR(32)  NOT NULL PRIMARY KEY,
      mime        VARCHAR(64)  NOT NULL,
      bytes       MEDIUMBLOB   NOT NULL,
      sha256      CHAR(64)     NOT NULL,
      width       INT          NOT NULL,
      height      INT          NOT NULL,
      byte_size   INT          NOT NULL,
      updated_by  CHAR(36)     NULL,
      updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
  /* NO FOREIGN KEY ON updated_by, and the same choice as password_reset_settings
     made for the same reason: it records who last changed a studio-wide setting,
     and that fact should outlive the account. A key with ON DELETE SET NULL
     would quietly rewrite the history when somebody leaves; a key without it
     would stop them being deleted at all. */
  if (log) log('Schema: branding_assets is present.');
}

/* Why a work session ended.
 *
 * Added with the change from a running timer to plain start/submit timestamps.
 * Its second job is to mark where the meaning of work_sessions.seconds changes:
 * rows written under the old rule hold ACTIVE worked time, summed across
 * however many pause/resume stretches a round had, and every row written under
 * the new rule holds ELAPSED time between one start and one submit. Only the
 * new ones carry a reason, so the earliest row that has one is the cutover —
 * see cutover() in src/work-log.js. Backfilling the existing rows with a guess
 * would destroy exactly the distinction the column exists to make, so they are
 * deliberately left NULL.
 */
async function ensureSessionEndReason(db, log) {
  const { rows: table } = await db.query(
    `SELECT TABLE_NAME AS t FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'work_sessions'`
  );
  if (!table.length) return;
  const { rows: col } = await db.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'work_sessions' AND COLUMN_NAME = 'ended_reason'`
  );
  if (col.length) return;
  await db.query('ALTER TABLE work_sessions ADD COLUMN ended_reason VARCHAR(24) NULL');
  log('Schema: work_sessions rows now record why they ended, and where Time Spent changed meaning.');
}

/* A timesheet line is a number of hours, not a stretch of the clock.
 *
 * start_min and end_min are made NULLABLE rather than dropped. Every line filed
 * before this change was filed as a span, and those two columns are the record
 * of what somebody actually claimed — hours are paid from this table, so
 * deleting the detail behind a figure that has already been submitted is not a
 * schema tidy-up, it is destroying a record. New lines leave them null; old
 * lines keep them and the exports still print them.
 */
async function ensureTimesheetHoursOnly(db, log) {
  const { rows: table } = await db.query(
    `SELECT TABLE_NAME AS t FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_entries'`
  );
  if (!table.length) return;
  const { rows: columns } = await db.query(
    `SELECT COLUMN_NAME AS n, IS_NULLABLE AS nullable FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_entries'
        AND COLUMN_NAME IN ('start_min', 'end_min')`
  );
  const changed = [];
  for (const column of columns) {
    if (column.nullable === 'YES') continue;
    await db.query(`ALTER TABLE timesheet_entries MODIFY \`${column.n}\` SMALLINT NULL`);
    changed.push(column.n);
  }
  if (changed.length) {
    log(`Schema: timesheet_entries.${changed.join(' and ')} no longer required — a line is now a number of hours. `
      + 'Lines filed before this keep their times.');
  }
}

/* A project's own category, and the dates it runs between.
 *
 * All three are plain data, and nothing in the pipeline reads them: an End Date
 * that has passed does not warn, block or move anything. That is the studio's
 * decision, recorded here so a later reader does not mistake the absence of a
 * rule for a rule somebody forgot to write. The asset-level Start Date, which
 * DOES gate Accept and Start, is a different field on a different table.
 *
 * `category` holds a key from project_categories, not a label — the same
 * arrangement assets.category has with categories, so renaming a category in
 * Settings cannot orphan the projects using it.
 */
async function ensureProjectFields(db, log) {
  const has = async (column) => {
    const { rows } = await db.query(
      `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'projects' AND COLUMN_NAME = $1`,
      [column]
    );
    return rows.length > 0;
  };
  const added = [];
  // Each checked on its own, so a half-applied run can complete on the next
  // boot rather than failing on a duplicate column for ever.
  if (!(await has('category'))) {
    await db.query('ALTER TABLE projects ADD COLUMN category VARCHAR(64) NULL');
    added.push('projects.category');
  }
  if (!(await has('start_date'))) {
    await db.query('ALTER TABLE projects ADD COLUMN start_date DATE NULL');
    added.push('projects.start_date');
  }
  if (!(await has('end_date'))) {
    await db.query('ALTER TABLE projects ADD COLUMN end_date DATE NULL');
    added.push('projects.end_date');
  }
  if (added.length) log(`Schema: added ${added.join(', ')}.`);
}

/* The dated stages inside a project: Art from here to here, Animation from
 * there to there.
 *
 * A TABLE RATHER THAN COLUMNS, because the whole point of the feature is that
 * the studio adds its own types later. Two columns named art_start and
 * art_end would have meant a schema change for every new type, which is the
 * thing the reference lists exist to avoid.
 *
 * `milestone_type` holds a KEY from milestone_types, never a label — the same
 * arrangement projects.category has with project_categories, so renaming
 * "Art" to "Art Pass" in Settings cannot orphan the milestones using it.
 *
 * UNIQUE on (project_id, milestone_type) is a decision, not bookkeeping: one
 * Art milestone per project. Two rows both called Art would render as two
 * lines in the same cell saying different things about the same stage, with no
 * way for a reader to know which is current. A project needing two stretches of
 * art wants two types.
 *
 * Deleted with the project — ON DELETE CASCADE — because a milestone has no
 * meaning without one, and permanent project deletion is already offered for
 * empty projects.
 */
async function ensureProjectMilestones(db, log) {
  const { rows: present } = await db.query(
    `SELECT TABLE_NAME AS t FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'project_milestones'`
  );
  if (present.length) return;
  await db.query(await applyTableOptions(db,
    `CREATE TABLE IF NOT EXISTS project_milestones (
       id CHAR(36) NOT NULL PRIMARY KEY,
       project_id CHAR(36) NOT NULL,
       milestone_type VARCHAR(64) NOT NULL,
       start_date DATE NULL,
       end_date DATE NULL,
       position INT NOT NULL DEFAULT 0,
       created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
       UNIQUE KEY uq_project_milestone (project_id, milestone_type),
       KEY idx_project_milestones_project (project_id),
       CONSTRAINT fk_project_milestones_project
         FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
  log('Schema: projects can now carry dated milestones.');
}

/* What somebody said when they put a task on hold.
 *
 * On the session row rather than in a table of its own, because a note belongs
 * to the stretch of work it ended: one hold, one note, and the derivation that
 * asks "is this asset held" already has that row in its hand. The alternative
 * — a second query per asset on every board draw — buys nothing.
 *
 * Nullable, and stays null on every row closed any other way. The reason is
 * optional by design: a required one turns a two-second action into a form,
 * and a studio that has to type something types a full stop.
 */
async function ensureHoldNote(db, log) {
  const { rows: table } = await db.query(
    `SELECT TABLE_NAME AS t FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'work_sessions'`
  );
  if (!table.length) return;
  const { rows: col } = await db.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'work_sessions' AND COLUMN_NAME = 'hold_note'`
  );
  if (col.length) return;
  await db.query('ALTER TABLE work_sessions ADD COLUMN hold_note VARCHAR(255) NULL');
  log('Schema: work_sessions rows can now carry the reason a task was put on hold.');
}

/* Close work sessions stranded on assets nobody is working on.
 *
 * Only submitting, a handover and an unassignment ever closed a session. Every
 * other way an asset's status could change left one open — most reachably, a
 * lead moving a started asset back to Assigned, which any holder of asset.edit
 * can do. The open session is what "one active task at a time" reads, so the
 * person it belonged to was blocked on every other asset they held, and could
 * neither submit that asset (it is not started) nor start it again (it already
 * is). Nothing on screen explained it and nothing they could click cleared it.
 *
 * The routes no longer create these. This closes the ones already out there,
 * because somebody deadlocked by the old behaviour cannot free themselves.
 * `ended_at` is set from the row's own started_at rather than NOW(), so a
 * session stranded three weeks ago does not book three weeks of Time Spent.
 */
/* Chat.
 *
 * Four tables, and the shapes of two of them are decisions rather than
 * bookkeeping.
 *
 * `pair_key` on a conversation is the two user ids sorted and joined, UNIQUE.
 * A one-to-one conversation has to be the SAME conversation whichever end
 * opens it, and two people who message each other at the same moment would
 * otherwise each create one and then talk past each other in separate rooms
 * with no error anywhere. Sorting removes the direction; UNIQUE makes the race
 * impossible rather than unlikely. It is NULL for groups, and MySQL allows any
 * number of NULLs in a unique index, which is exactly the behaviour wanted.
 *
 * `seq` is monotonic, for the same reason notifications has one: created_at
 * has second precision, a burst of messages ties within it, and a cursor built
 * on a timestamp silently drops whatever landed in the same second the browser
 * last polled. With polling as the transport that is not an edge case, it is
 * the normal case — a poll every few seconds against a column that ticks once
 * a second. A sequence cannot tie and cannot skip.
 *
 * sender_id is ON DELETE SET NULL rather than CASCADE. Deleting an account
 * must not punch holes in a group's history; the message stays and is shown
 * against a removed member.
 *
 * An attachment row OUTLIVES its file, deliberately. `expires_at` is written
 * at upload and is what decides whether the file is offered; `stored_name` is
 * cleared and `deleted_at` set when the sweep actually removes the bytes. The
 * row remains so the message can say a file was here and has expired, which is
 * a different thing from the message never having had one. */
async function ensureChat(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS chat_conversations (
      id         CHAR(36)     NOT NULL PRIMARY KEY,
      kind       VARCHAR(16)  NOT NULL DEFAULT 'direct',
      title      VARCHAR(120) NULL,
      pair_key   VARCHAR(80)  NULL,
      created_by CHAR(36)     NULL,
      created_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_chat_pair (pair_key),
      KEY idx_chat_conv_kind (kind)
    )`));

  /* `seq` here is join ORDER, and it is not decoration.
   *
   * When the owner leaves, the group is handed to whoever has been in it
   * longest — and joined_at is a DATETIME, so every member added in the insert
   * that created the group shares one second and "longest" has no answer. That
   * is not a rare tie: for a group created in one request it is every time.
   * A sequence makes the order total. Same column, same reason, as
   * notifications.seq and chat_messages.seq. */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS chat_members (
      conversation_id CHAR(36)   NOT NULL,
      user_id         CHAR(36)   NOT NULL,
      seq             BIGINT     NOT NULL AUTO_INCREMENT UNIQUE,
      is_owner        TINYINT(1) NOT NULL DEFAULT 0,
      /* THE GROUP ROLE: 'owner' | 'admin' | 'member'.
       *
       * ADDED BESIDE is_owner RATHER THAN REPLACING IT, and that is a decision
       * worth recording. is_owner is read by a dozen queries and is what the
       * member list is ORDERED BY; dropping it would be a rewrite of working
       * code in a production table for tidiness. So ownership is stored twice,
       * in lockstep, and ONE function writes both (see setGroupRole in
       * src/chat.js) — nothing else may set either. A test asserts the two
       * never disagree, because a pair of columns that can drift is a bug
       * waiting for its first week in production.
       *
       * DIRECT CONVERSATIONS HAVE NO ROLES. Their rows carry the default and
       * nothing ever reads it: one-to-one chats have no owner, no admins, and
       * the endpoint refuses them outright. */
      group_role      VARCHAR(16) NOT NULL DEFAULT 'member',
      joined_at       DATETIME   NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_read_seq   BIGINT     NOT NULL DEFAULT 0,
      /* How far this person's CLIENT has been handed, which is not how far
         they have looked at. The pair is what the two grey ticks and the two
         blue ones are counted from, and what bounds the per-message rows in
         chat_message_status to the gap since last time. */
      last_delivered_seq BIGINT  NOT NULL DEFAULT 0,
      PRIMARY KEY (conversation_id, user_id),
      KEY idx_chat_members_user (user_id)
    )`));

  /* AND ON A DATABASE THAT ALREADY HAS THE TABLE, the column is added and
     backfilled from is_owner — the only place ownership has lived until now.
     
     IDEMPOTENT IN BOTH HALVES: the ALTER is attempted only when
     information_schema says the column is absent, and the backfill only
     touches rows that disagree with is_owner, so a second boot writes nothing.
     Nobody's membership, read position or message is touched. */
  const { rows: roleCol } = await db.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'chat_members'
        AND COLUMN_NAME = 'group_role'`
  ).catch(() => ({ rows: [] }));
  if (!roleCol.length) {
    await db.query(
      "ALTER TABLE chat_members ADD COLUMN group_role VARCHAR(16) NOT NULL DEFAULT 'member' AFTER is_owner"
    ).catch((err) => log(`Schema: chat_members.group_role could not be added (${err.code}).`));
    log('Schema: added chat_members.group_role — owner, admin or member within a group.');
  }
  const { result: backfilled } = await db.query(
    `UPDATE chat_members SET group_role = CASE WHEN is_owner = 1 THEN 'owner' ELSE 'member' END
      WHERE group_role <> CASE WHEN is_owner = 1 THEN 'owner' ELSE 'member' END
        AND group_role <> 'admin'`
  ).catch(() => ({ result: null }));
  const moved = Number((backfilled && backfilled.affectedRows) || 0);
  if (moved) log(`Schema: set group_role on ${moved} chat member row(s) from is_owner.`);

  /* WHEN A CHAT FILE WENT MISSING, OR A SWEEP REFUSED TO RUN.
   *
   * ===========================================================================
   * EVIDENCE FOR THE NEXT BUG REPORT. Two reports of vanishing attachments
   * arrived with nothing to go on but a sentence on screen that turned out to
   * mean three different things. This table is so the third one arrives with
   * the attachment id, the time, and what the server was looking for.
   *
   * attachment_id is NULLABLE and carries NO FOREIGN KEY: a sweep that refused
   * to run is about no single attachment, and an incident about an attachment
   * that is later deleted is exactly the incident worth keeping. A cascade here
   * would delete the record of the problem along with its subject.
   *
   * It is written by the application, never read by it for any decision — only
   * counted for the health panel. Nothing in chat behaves differently because
   * of a row in here. */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS chat_file_incidents (
      id            CHAR(36)     NOT NULL PRIMARY KEY,
      attachment_id CHAR(36)     NULL,
      kind          VARCHAR(32)  NOT NULL,
      detail        VARCHAR(500) NULL,
      created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_chat_incidents_when (kind, created_at)
    )`));

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS chat_messages (
      id              CHAR(36)    NOT NULL PRIMARY KEY,
      seq             BIGINT      NOT NULL AUTO_INCREMENT UNIQUE,
      conversation_id CHAR(36)    NOT NULL,
      sender_id       CHAR(36)    NULL,
      kind            VARCHAR(24) NOT NULL DEFAULT 'text',
      body            TEXT        NULL,
      -- WHICH MESSAGE THIS ONE ANSWERS, or NULL for almost all of them. The
      -- quote is rendered LIVE from the target rather than copied, so a
      -- deleted original shows "This message was deleted" and nothing about it
      -- leaks through the quote. SET NULL rather than CASCADE: deleting the
      -- original must not take the reply with it.
      reply_to_message_id CHAR(36) NULL,
      created_at      DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_chat_messages_conv (conversation_id, seq)
    )`));

  /* Who has been handed which message, and who has looked at it.
   *
   * ONE ROW PER PERSON PER MESSAGE. A group's ticks are an AND across its
   * members — grey once everybody's client has it, blue once everybody has
   * looked — and the message-info list is these rows read out one at a time.
   * A single status column on the message could answer neither.
   *
   * Rows are only ever added to: a stamp, once set, is never cleared, because
   * neither "it reached them" nor "they read it" can stop being true. Nothing
   * records SENT — a message that exists was sent, and one that does not has
   * no tick to draw.
   *
   * CASCADE from the message, so deleting a conversation takes its statuses
   * with it, and from the user, so a deleted account leaves none behind. The
   * aggregate is counted through a join to chat_members anyway, which is what
   * stops somebody who LEFT a group holding its ticks grey for ever. */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS chat_message_status (
      message_id   CHAR(36) NOT NULL,
      user_id      CHAR(36) NOT NULL,
      delivered_at DATETIME NULL,
      read_at      DATETIME NULL,
      PRIMARY KEY (message_id, user_id),
      KEY idx_chat_status_user (user_id)
    )`));
  for (const sql of [
    'ALTER TABLE chat_message_status ADD CONSTRAINT fk_chat_status_message '
      + 'FOREIGN KEY (message_id) REFERENCES chat_messages(id) ON DELETE CASCADE',
    'ALTER TABLE chat_message_status ADD CONSTRAINT fk_chat_status_user '
      + 'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE',
  ]) await db.query(sql).catch(() => {});

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS chat_attachments (
      id          CHAR(36)     NOT NULL PRIMARY KEY,
      message_id  CHAR(36)     NOT NULL,
      file_name   VARCHAR(255) NOT NULL,
      mime        VARCHAR(120) NULL,
      byte_size   BIGINT       NOT NULL DEFAULT 0,
      stored_name VARCHAR(160) NULL,
      -- NULLABLE, and NULL reads as expired. A row whose upload time cannot be
      -- established has no honest expiry to write, and NOT NULL would force one
      -- to be invented. Every live row gets one at insert from NOW() + the
      -- studio's retention; see src/chat-files.js.
      expires_at  DATETIME     NULL,
      deleted_at  DATETIME     NULL,
      created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_chat_attach_message (message_id),
      KEY idx_chat_attach_sweep (deleted_at, expires_at)
    )`));

  /* Tolerantly, like the notifications keys: a deployment whose database user
     cannot create constraints still gets working tables. */
  const fk = async (sql) => { await db.query(sql).catch(() => {}); };
  await fk('ALTER TABLE chat_members ADD CONSTRAINT fk_chat_members_conv '
    + 'FOREIGN KEY (conversation_id) REFERENCES chat_conversations(id) ON DELETE CASCADE');
  await fk('ALTER TABLE chat_members ADD CONSTRAINT fk_chat_members_user '
    + 'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE');
  await fk('ALTER TABLE chat_messages ADD CONSTRAINT fk_chat_messages_conv '
    + 'FOREIGN KEY (conversation_id) REFERENCES chat_conversations(id) ON DELETE CASCADE');
  await fk('ALTER TABLE chat_messages ADD CONSTRAINT fk_chat_messages_sender '
    + 'FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE SET NULL');
  await fk('ALTER TABLE chat_attachments ADD CONSTRAINT fk_chat_attach_message '
    + 'FOREIGN KEY (message_id) REFERENCES chat_messages(id) ON DELETE CASCADE');

  /* REPLIES, for a deployment whose chat_messages predates them. Its own
     check, like every other column added after a table shipped. */
  const { rows: replyCol } = await db.query(
    `SELECT 1 AS present FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'chat_messages'
        AND COLUMN_NAME = 'reply_to_message_id'`
  ).catch(() => ({ rows: [{ present: 1 }] }));
  if (!replyCol.length) {
    await db.query('ALTER TABLE chat_messages ADD COLUMN reply_to_message_id CHAR(36) NULL AFTER body');
    log('Schema: added chat_messages.reply_to_message_id — a reply points at what it answers.');
  }
  /* INDEXED, because every thread read asks "what do these messages quote" for
     a page of them at once. Added separately and tolerantly: an index refused
     costs speed, not correctness. */
  await db.query('ALTER TABLE chat_messages ADD KEY idx_chat_reply (reply_to_message_id)')
    .catch(() => { /* already there, or not permitted — neither is fatal */ });

  /* NO FOREIGN KEY ON THIS COLUMN, and that is a decision rather than an
     oversight — it was written with ON DELETE SET NULL first, and a test
     caught what that does.
     
     SET NULL erases the fact that a message WAS a reply. The brief asks for a
     deleted original to show "This message was deleted" in the quote, and a
     reply whose pointer has been nulled has no quote to show it in: it renders
     as an ordinary message, and the answer is left dangling with nothing
     saying what it answered.
     
     A dangling id is exactly what makes the right behaviour possible.
     withQuotes() in src/chat.js looks the target up and finds nothing, which
     is already the "available: false" branch — the id is never shown, and the
     same wording covers deleted, moved and never-there. CASCADE would be worse
     still: deleting one message would silently take every answer to it.
     
     Dropped if an earlier boot added it, so a database that ran this migration
     while the constraint was in it is corrected rather than left behaving
     differently from a fresh one. */
  await db.query('ALTER TABLE chat_messages DROP FOREIGN KEY fk_chat_reply')
    .catch(() => { /* not there, which is the ordinary case */ });

  /* The delivery watermark, for a deployment whose chat_members already exists
   * — CREATE TABLE IF NOT EXISTS leaves an existing table exactly as it found
   * it, so the column in the definition above only reaches a fresh database.
   *
   * Nothing is backfilled. Starting every member at 0 means the first poll
   * after this deploy records a delivery for everything they had not been
   * caught up to, which is the truth as far as anybody can now establish it:
   * there is no record of what reached whose browser before this table
   * existed. The alternative — assuming everything already read was also
   * delivered — would invent stamps, and a "delivered 14:32" that nothing ever
   * observed is worse than a tick that catches up a moment late. */
  const { rows: mark } = await db.query(
    `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'chat_members'
        AND COLUMN_NAME = 'last_delivered_seq'`
  );
  if (!mark.length) {
    await db.query('ALTER TABLE chat_members ADD COLUMN last_delivered_seq BIGINT NOT NULL DEFAULT 0 '
      + 'AFTER last_read_seq');
    log('Schema: added chat_members.last_delivered_seq.');
  }

  log('Schema: chat tables ready.');
}

/* THE STEP THAT DELETED PEOPLE'S FILES IN FOUR HOURS, and what replaces it.
 *
 * It was written to move an old eight-hour window to twelve, and it did that by
 * restamping every live attachment:
 *
 *     UPDATE chat_attachments
 *        SET expires_at = created_at + INTERVAL 12 HOUR
 *      WHERE expires_at <> created_at + INTERVAL 12 HOUR
 *
 * which looks like arithmetic and is actually a change of timezone. `created_at`
 * is written by MariaDB's CURRENT_TIMESTAMP — a wall clock in the DATABASE
 * SESSION's zone. `expires_at` was written from Node as a JS Date, which the
 * driver renders as a wall clock in the NODE PROCESS's zone. Two columns in one
 * row, in two zones, neither saying which. This statement replaced Node's
 * rendering with the database's, and the sweep went on comparing the result
 * against a Node-rendered now — so every file's life became
 * 12h + (dbOffset − nodeOffset). On a database session at -08:00 with a Node
 * process on UTC: four hours. Measured, in tests/chat-attachment-expiry.
 *
 * AND BECAUSE THE WHERE CLAUSE COULD NEVER BE SATISFIED under mixed zones, it
 * ran on every boot, restamping every live attachment every time.
 *
 * WHAT REPLACES IT. src/chat-files.js now writes and compares expiry entirely
 * on the database's clock — `NOW() + INTERVAL n HOUR` in, `expires_at <= NOW()`
 * out — so the two columns are finally in the same zone and the statement above
 * would now be correct. It is not kept anyway: a migration that rewrites live
 * deadlines on every boot is the wrong shape whether or not its arithmetic
 * holds, and the studio's retention is a setting now, so "the window changed"
 * is no longer a thing a deploy does.
 *
 * WHAT THIS DOES INSTEAD, once, idempotently:
 *
 *   1. Rows with NO expiry at all get one, from created_at plus the studio's
 *      retention — the backfill the brief asks for. There are none today; the
 *      column is NOT NULL. It is here because the column is about to become
 *      nullable for exactly this case and because a row that cannot be dated
 *      must not be left to live for ever.
 *
 *   2. Rows whose expiry was mangled by the old step are repaired, ONCE, to
 *      created_at + the retention they were uploaded under. "Mangled" is
 *      recognisable: the gap between created_at and expires_at is not a whole
 *      number of hours that any retention could have produced, because a
 *      timezone offset is in it. Repaired to the DEFAULT twelve rather than to
 *      the current setting — twelve is the policy those files were uploaded
 *      under, and a studio that later chose 48 did not thereby ask for last
 *      week's files to live longer.
 *
 * NOTHING IS SHORTENED. A repair that could bring a deadline closer would be
 * this bug again from the other side, so the statement only ever moves a
 * deadline later, and a row already further out than the repair would give it
 * is left exactly as it is.
 *
 * WHAT CANNOT BE PUT RIGHT: files the bug already deleted. The bytes are gone
 * and there is no copy of them anywhere in this application. The messages
 * remain and read "Attachment expired", which is all that is left to say.
 */
async function ensureChatExpiryRepair(db, log) {
  const hours = Number(require('./chat-settings').DEFAULT_ATTACHMENT_HOURS) || 12;

  /* 0. THE COLUMN BECOMES NULLABLE, which is a widening and so is safe on a
        table with rows in it. The brief asks for it and the reason is the case
        below: a row whose upload time cannot be established has no honest
        expiry to write, and NOT NULL would force one to be invented. A NULL is
        read as created_at + the retention everywhere (see expirySelect in
        src/chat-files.js) — Prompt 59 changed that from "expired", because a
        column nobody filled should not make every file in the studio read as
        gone.
        
        Asked of information_schema rather than run blind, so a second boot
        does not re-ALTER a table that is already right — on a large
        chat_attachments that is a table rebuild for nothing. */
  const { rows: col } = await db.query(
    `SELECT IS_NULLABLE AS nullable FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'chat_attachments'
        AND COLUMN_NAME = 'expires_at'`
  ).catch(() => ({ rows: [] }));
  if (col.length && String(col[0].nullable).toUpperCase() === 'NO') {
    await db.query('ALTER TABLE chat_attachments MODIFY COLUMN expires_at DATETIME NULL')
      .catch((err) => log(`Schema: chat_attachments.expires_at could not be made nullable (${err.code}).`));
  }

  /* 1. No expiry at all — give it one from created_at. */
  const nulls = await db.query(
    `UPDATE chat_attachments
        SET expires_at = created_at + INTERVAL ${hours} HOUR
      WHERE deleted_at IS NULL AND expires_at IS NULL`
  ).catch(() => null);
  const dated = Number((nulls && nulls.result && nulls.result.affectedRows) || 0);
  if (dated) {
    log(`Schema: ${dated} chat attachment(s) had no expiry and were dated from their upload `
      + `time plus ${hours} hours.`);
  }

  /* 2. The mangled ones, moved LATER only. TIMESTAMPDIFF in minutes rather
        than hours so a half-hour zone (+05:30, +05:45) is recognised too —
        those are exactly the offsets a whole-hour test would call correct. */
  const fixed = await db.query(
    `UPDATE chat_attachments
        SET expires_at = created_at + INTERVAL ${hours} HOUR
      WHERE deleted_at IS NULL
        AND expires_at IS NOT NULL
        AND MOD(TIMESTAMPDIFF(MINUTE, created_at, expires_at), 60) <> 0
        AND expires_at < created_at + INTERVAL ${hours} HOUR`
  ).catch(() => null);
  const moved = Number((fixed && fixed.result && fixed.result.affectedRows) || 0);
  if (moved) {
    log(`Schema: ${moved} chat attachment(s) carried an expiry shifted by a timezone offset and `
      + `were repaired to ${hours} hours from upload. Files the old rule already deleted cannot `
      + 'be recovered.');
  }
}

/* The way to disagree with a number you cannot change.
 *
 * Hours on an asset line are calculated and locked, so the person filling the
 * sheet in has no way to correct one that is wrong. A locked figure with no
 * dispute path is a figure people work around — they file the time as Admin, or
 * stop filling the sheet in — so the entry carries a flag and a short reason
 * instead. It changes nothing about the number; it marks it for whoever reads
 * the team's hours.
 *
 * Nullable and added tolerantly, like every other column here: a deployment
 * whose database user cannot ALTER still runs, with the flag unavailable rather
 * than the timesheet down. */
async function ensureTimesheetFlag(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_entries'
        AND COLUMN_NAME IN ('flagged_at','flag_note')`
  ).catch(() => ({ rows: [] }));
  const have = new Set(rows.map((r) => r.COLUMN_NAME));
  if (!have.has('flagged_at')) {
    await db.query('ALTER TABLE timesheet_entries ADD COLUMN flagged_at DATETIME NULL');
    log('Schema: added timesheet_entries.flagged_at.');
  }
  if (!have.has('flag_note')) {
    await db.query('ALTER TABLE timesheet_entries ADD COLUMN flag_note VARCHAR(500) NULL');
    log('Schema: added timesheet_entries.flag_note.');
  }
}

/* The heading a category's second dropdown carries.
 *
 * SPLIT FROM THE COLUMN ON A LINE, below, and the split is about ORDER. This
 * half writes to timesheet_categories, which the reference tables step has just
 * created, and it has to land BEFORE the reference-data mirror loads — or the
 * mirror holds rows read before the column existed and every screen reads the
 * heading as absent until the next restart. The step above it, 'role access
 * tiers', is placed there for exactly the same reason and says so.
 *
 * THE HEADING IS DATA so "Idle Remarks" can be renamed in Settings without a
 * deploy, and the seeded value is written ONLY where the column is still NULL:
 * an admin who renamed a heading keeps it on the next boot, which is the same
 * promise seeding by key makes for the options themselves.
 */
async function ensureSubOptionHeadings(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_categories'
        AND COLUMN_NAME = 'sub_label'`
  ).catch(() => ({ rows: [] }));
  if (!rows.length) {
    await db.query('ALTER TABLE timesheet_categories ADD COLUMN sub_label VARCHAR(100) NULL AFTER label');
    log('Schema: added timesheet_categories.sub_label — the heading its second dropdown carries.');
  }
  /* One UPDATE per heading with an IS NULL guard rather than a blanket write,
     so this is idempotent and cannot revert a rename. */
  for (const [key, label] of Object.entries(defaults.TIMESHEET_SUB_LABELS)) {
    await db.query(
      'UPDATE timesheet_categories SET sub_label = $1 WHERE `key` = $2 AND sub_label IS NULL',
      [label, key]
    );
  }
}

/* WHICH DISCIPLINE A CATEGORY'S ASSETS BELONG TO — the Art / Animation split's
 * second input.
 *
 * ===========================================================================
 * THE BUG THIS CLOSES. The Dashboard's Art and Animation sub-tabs were decided
 * by `assets.type` alone, so an asset whose CATEGORY was Animation appeared
 * under Art. The studio had filled the category list in with the word
 * Animation, filed work against it, and could not see that work where it
 * expected to. See src/asset-discipline.js for the rule and why the category
 * had been left out of it.
 *
 * ADDITIVE AND DEFAULTED TO ART, which is what makes the deploy quiet: every
 * category that is not about animation keeps classifying its assets exactly as
 * it did, because Art is what the type-only rule gave them.
 *
 * SEEDED BY NAME, ONCE. A category whose label or key contains "animation",
 * case-insensitively, starts as Animation — because a studio that typed the
 * word meant it, and the alternative is an owner hunting through Settings after
 * the upgrade to re-state something they already said. The guess lives in
 * src/asset-discipline.js (disciplineFromName) so the migration, the create
 * path and the audit script cannot disagree about it.
 *
 * IDEMPOTENT, AND IT NEVER OVERRULES A CHOICE. The ALTER is guarded on the
 * column's absence and the seed is guarded on `discipline IS NULL`, so running
 * it twice changes nothing the second time, and a category somebody moved to
 * Art on the Settings screen stays Art on the next boot. That is the same
 * promise ensureSubOptionHeadings() above makes for a renamed heading, and it
 * is kept the same way.
 *
 * THE COLUMN IS NULLABLE FOR EXACTLY THAT REASON, with the default applied by
 * the read rather than by the column: a NULL discipline is "never set", which
 * is the only state the seed may write to, and src/asset-discipline.js reads
 * anything that is not `animation` as Art. A NOT NULL DEFAULT 'art' column
 * would have made "seeded as Art" and "chosen as Art" the same value, and the
 * seed could then never be told apart from a decision.
 *
 * HERE, BESIDE THE HEADINGS STEP, for the reason that one gives: it writes to a
 * table the 'reference tables' step has just created and it has to land BEFORE
 * the reference-data mirror loads, or the mirror holds rows read before the
 * column existed and every screen classifies by type alone until the next
 * restart — which is the bug, back again, on the day it was fixed.
 */
async function ensureCategoryDisciplines(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'categories'
        AND COLUMN_NAME = 'discipline'`
  ).catch(() => ({ rows: [] }));
  if (!rows.length) {
    await db.query('ALTER TABLE categories ADD COLUMN discipline VARCHAR(16) NULL AFTER label');
    log('Schema: added categories.discipline — which Dashboard tab a category\'s assets appear under.');
  }

  /* ONE UPDATE, over the categories that have never been classified, deciding
     each by its own name. Written as a single statement rather than a row per
     category so a studio with a long list costs one round trip; the LIKE is the
     SQL form of disciplineFromName() and tests/category-discipline.test.js
     holds the two in agreement, by reading this expression out of this file. */
  const seeded = await db.query(
    `UPDATE categories SET discipline = CASE
        WHEN LOWER(label) LIKE '%animation%' OR LOWER(\`key\`) LIKE '%animation%' THEN 'animation'
        ELSE 'art' END
      WHERE discipline IS NULL`
  );
  /* `.result`, not `.rows`. src/db.js returns { rows, result } and normalises
     rows to [] for anything that is not a result set, so an UPDATE's row count
     is only on `result` — which is how the other steps here read it. */
  const n = Number((seeded && seeded.result && seeded.result.affectedRows) || 0);
  if (n) log(`Schema: classified ${n} asset ${n === 1 ? 'category' : 'categories'} as Art or Animation.`);
}

/* Which second-dropdown option a line carries.
 *
 * THE KEY AND NEVER THE LABEL, so a rename changes how every old line reads and
 * breaks no report. NULL on every line filed before this, which is what makes
 * those lines stay valid and editable — see the note on `was` in
 * src/timesheets.js for how the validator honours that.
 *
 * Here rather than beside the heading above because it writes to
 * timesheet_entries, which a later step creates.
 */
async function ensureSubOptionColumn(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_entries'
        AND COLUMN_NAME = 'non_project_sub'`
  ).catch(() => ({ rows: [] }));
  if (rows.length) return;
  try {
    await db.query(
      'ALTER TABLE timesheet_entries ADD COLUMN non_project_sub VARCHAR(96) NULL AFTER non_project'
    );
  } catch (err) {
    /* A deployment whose timesheet tables could not be created at all still
       boots, and the route reads and writes the column defensively for the same
       reason — see ENTRY_EXTRAS in src/routes/timesheets.js. */
    if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
    log(`Schema: timesheet_entries is not there, so non_project_sub was skipped (${err.code}).`);
    return;
  }
  await db.query('ALTER TABLE timesheet_entries ADD KEY idx_tse_sub (non_project_sub)')
    .catch(() => { /* the column is what matters; an index refused is not fatal */ });
  log('Schema: added timesheet_entries.non_project_sub — which second-dropdown option a line carries.');
}

/* ---------------------------------------------------------------------------
 * TL ACTION: the lead's own review time on a timesheet.
 *
 * TWO ADDITIONS AND NOTHING TOUCHED. A table nobody had before, and one
 * nullable column on timesheet_entries. Every existing row reads as it always
 * did — tl_action NULL is "an ordinary line", which is what all of them are.
 *
 * NOTHING IS BACKFILLED, and that is the decision rather than an omission. A
 * session is measured from a click that nobody made before this shipped, so
 * inventing spans for past reviews would be inventing the figure the feature
 * exists to measure. Leads start getting hours from the first review they open
 * after the deploy.
 *
 * EACH PIECE CHECKED FOR ON ITS OWN, so a database part-way through — the table
 * created, the ALTER refused for want of permission on shared hosting — gains
 * whichever half it is missing on the next boot rather than skipping both
 * because the first was there. Same shape as every other step in this file, and
 * tests/tl-review-migration.test.js boots twice to hold it.
 */
async function ensureTlReview(db, log) {
  /* Local, like every other step's — `table` and `fk` are declared inside
     ensureTimesheets and are not this file's to share. */
  const table = async (name) => {
    const { rows } = await db.query(
      `SELECT TABLE_NAME AS n FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = $1`, [name]
    );
    return rows.length > 0;
  };
  const fk = async (sql) => { await db.query(sql).catch(() => {}); };

  /* THE SESSIONS TABLE IS CREATED AND NEVER WRITTEN TO, and that is deliberate.
   *
   * The first build of TL Action measured a review automatically — a session
   * opened when the lead copied the submission path and closed when the asset
   * left TL Review. The studio asked for the hours to be typed instead, so
   * nothing writes to this table any more and nothing reads it.
   *
   * IT IS NOT DROPPED. A deployment that ran the earlier migration may hold
   * rows, and a migration that destroys data to tidy up is a migration nobody
   * can undo. An empty unused table costs a few kilobytes; dropping somebody's
   * only record of who read what and when cannot be taken back. Whether to drop
   * it is the owner's call, made once, with the table in front of them.
   *
   * STILL CREATED ON A FRESH INSTALL, so that call is the same call everywhere:
   * every deployment has the same schema, and "drop it" means one statement
   * rather than "drop it if you ever ran that version".
   */
  if (!(await table('tl_review_sessions'))) {
    await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS tl_review_sessions (
        id               CHAR(36)    NOT NULL PRIMARY KEY,
        asset_id         CHAR(36)    NOT NULL,
        -- Snapshotted beside the asset rather than joined for. The picker asks
        -- "this lead's sessions on this project on this day", and an asset that
        -- moved project later should not move its review time with it.
        project_id       CHAR(36)    NULL,
        -- WHOSE REVIEW IT IS: the lead who clicked Copy, not whoever decided.
        lead_user_id     CHAR(36)    NOT NULL,
        started_at       DATETIME    NOT NULL,
        ended_at         DATETIME    NULL,
        ended_by_user_id CHAR(36)    NULL,
        -- 'approved' | 'changes_requested' | 'other'. NULL while open. Not an
        -- ENUM: a transition added later lands in 'other', and widening an ENUM
        -- is an ALTER on shared hosting where widening a VARCHAR is not.
        outcome          VARCHAR(24) NULL,
        -- The open-session lookup, which runs on every Copy click.
        KEY idx_tlr_open (lead_user_id, asset_id, ended_at),
        KEY idx_tlr_lead_asset (lead_user_id, asset_id),
        KEY idx_tlr_asset (asset_id, ended_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
    await fk('ALTER TABLE tl_review_sessions ADD CONSTRAINT fk_tlr_asset FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE');
    await fk('ALTER TABLE tl_review_sessions ADD CONSTRAINT fk_tlr_lead FOREIGN KEY (lead_user_id) REFERENCES users(id) ON DELETE CASCADE');
    log('Schema: added tl_review_sessions — a lead\'s review time, from Copy to decision.');
  }

  const { rows } = await db.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_entries'
        AND COLUMN_NAME = 'tl_action'`
  ).catch(() => ({ rows: [] }));
  if (rows.length) return;
  try {
    /* VARCHAR WITH NO CHECK CONSTRAINT, deliberately. MariaDB 10.11 enforces
       CHECK, MySQL 5.7 parses and ignores it, and the two values are enforced
       on the way in by src/tl-review.js's isAction() — in one place, with a
       message, rather than as a database error nobody can read. The column is
       the storage; the rule is the code's, and a test holds it. */
    await db.query(
      'ALTER TABLE timesheet_entries ADD COLUMN tl_action VARCHAR(24) NULL AFTER non_project_sub'
    );
  } catch (err) {
    if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
    log(`Schema: timesheet_entries is not there, so tl_action was skipped (${err.code}).`);
    return;
  }
  await db.query('ALTER TABLE timesheet_entries ADD KEY idx_tse_tl_action (tl_action)')
    .catch(() => { /* the column is what matters; an index refused is not fatal */ });
  log('Schema: added timesheet_entries.tl_action — Project Meeting or Review on a lead\'s line.');
}

/* WHICH VACATION WROTE THIS LINE, AND WHICH DAY THE SYSTEM SUBMITTED.
 *
 * ===========================================================================
 * TWO COLUMNS, ONE FEATURE (Prompt 67 Part C): an approved vacation fills the
 * person's timesheet in as Leave, one line per working day, and submits the
 * day for them.
 *
 * timesheet_entries.leave_request_id IS THE WHOLE OF "THIS LINE IS OURS". Only
 * src/vacation-timesheet.js ever sets it, and every statement that module makes
 * is keyed on it — so a line somebody typed can never be read, moved or deleted
 * by any of it. It also keeps the line linked to the request, which is what
 * lets a cancellation find exactly its own rows.
 *
 * PROMPT 78 WIDENED WHAT IT POINTS AT, AND DID NOT ADD A SECOND COLUMN BESIDE
 * IT. The same module now materialises three kinds of covered day — an approved
 * vacation, an admin-marked Leave range and an admin-marked On Site range — so
 * the value here is THE SYSTEM RANGE this line belongs to: a leave_requests id
 * for a vacation, and a user_day_status range id for either admin mark. The
 * name is narrower than the meaning, and it is kept because this column IS the
 * read-only check: src/routes/timesheets.js refuses an edit or a delete when it
 * is set, and a second link column would mean two definitions of "a system
 * line" and a route that had to remember both. There is no foreign key, which
 * is what makes pointing it at either table possible and was already a
 * deliberate choice (a day that has excluded somebody's hours must outlive the
 * record that caused it).
 *
 * WHICH of the three wrote it is timesheet_entries.system_source, below. It is
 * what lets the exact-hours rule tell a system Leave line (which must never
 * help somebody reach the requirement) from a system On Site line (which must,
 * because they were at work).
 *
 * timesheet_days.auto_submitted IS THE SAME CLAIM ABOUT A SUBMISSION. A day the
 * system submitted can be reopened by the system when the vacation is
 * cancelled; a day the PERSON submitted must not be, even if it falls inside
 * the range. Without this column the two are indistinguishable and a
 * cancellation would silently reopen somebody's own submitted day.
 *
 * BOTH NULLABLE, so every row filed before this reads as "not ours" with no
 * backfill, and both guarded on the column's absence like every ALTER here.
 */
async function ensureVacationTimesheetColumns(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_entries'
        AND COLUMN_NAME = 'leave_request_id'`
  ).catch(() => ({ rows: [] }));
  if (!rows.length) {
    try {
      await db.query(
        'ALTER TABLE timesheet_entries ADD COLUMN leave_request_id CHAR(36) NULL AFTER project_meeting'
      );
      await db.query(
        'ALTER TABLE timesheet_entries ADD KEY idx_tse_leave_request (leave_request_id)'
      ).catch(() => { /* the column is what matters */ });
      log('Schema: added timesheet_entries.leave_request_id \u2014 the vacation that wrote this line.');
    } catch (err) {
      if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
      log(`Schema: timesheet_entries is not there, so leave_request_id was skipped (${err.code}).`);
    }
  }

  /* WHICH SOURCE MATERIALISED THIS LINE: vacation | leave | onsight.
   *
   * NULL FOR EVERY LINE A PERSON TYPED, and for every vacation line written
   * before Prompt 78 — which is read as 'vacation', because that was the only
   * source that existed when leave_request_id was the only marker. The
   * materialiser states that fallback in one function so no reader guesses. */
  const { rows: srcCol } = await db.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_entries'
        AND COLUMN_NAME = 'system_source'`
  ).catch(() => ({ rows: [] }));
  if (!srcCol.length) {
    try {
      await db.query(
        'ALTER TABLE timesheet_entries ADD COLUMN system_source VARCHAR(16) NULL AFTER leave_request_id'
      );
      log('Schema: added timesheet_entries.system_source — which source materialised this line.');
    } catch (err) {
      if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
      log(`Schema: timesheet_entries is not there, so system_source was skipped (${err.code}).`);
    }
  }

  /* ONE SYSTEM LINE PER PERSON PER DAY PER RANGE, as a fact about the schema.
   *
   * The materialiser reads "is our line already here" and then inserts, and two
   * sweeps running at once — two processes, or the minute tick overlapping a
   * press — both read "nothing there" and both write. That gap cannot be closed
   * by reading more carefully; this key closes it, and the duplicate error is
   * caught and treated as the other process having done the work.
   *
   * IT CAN EXIST ON A TABLE WHOSE WHOLE POINT IS SEVERAL LINES A DAY because
   * MariaDB's unique keys ignore NULLs, and leave_request_id is NULL on every
   * line a person ever typed. Only system lines are constrained.
   *
   * TOLERATED FAILURE, like every ALTER here: a database that already has it
   * says so, and one holding duplicates from before the key cannot take it —
   * which is worth knowing but is not worth refusing to start over. */
  try {
    await db.query('ALTER TABLE timesheet_entries '
      + 'ADD UNIQUE KEY uq_tse_system_line (user_id, entry_date, leave_request_id)');
    log('Schema: added uq_tse_system_line — one system timesheet line per day per range.');
  } catch (err) { /* already there, or duplicates predate it */ }

  const { rows: dayCol } = await db.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_days'
        AND COLUMN_NAME = 'auto_submitted'`
  ).catch(() => ({ rows: [] }));
  if (!dayCol.length) {
    try {
      await db.query(
        'ALTER TABLE timesheet_days ADD COLUMN auto_submitted TINYINT(1) NULL AFTER submitted_at'
      );
      log('Schema: added timesheet_days.auto_submitted \u2014 the day was submitted by the system.');
    } catch (err) {
      if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
      log(`Schema: timesheet_days is not there, so auto_submitted was skipped (${err.code}).`);
    }
  }
}

/* WAS THIS LINE SOMEBODY'S TIME IN A PROJECT MEETING?
 *
 * ===========================================================================
 * A FLAG, NOT A SECOND tl_action VALUE, and that is the decision worth
 * recording. tl_action already holds 'project_meeting' — for a LEAD. This is
 * the same hour of the same meeting logged by somebody who is not the lead,
 * and the two have to stay apart: TL Action is gated on timesheet.tl_action
 * and on leading the project, this one on timesheet.project_meeting and on NOT
 * leading it, and every existing reader of tl_action — the label, the export,
 * the exclusion from asset figures, the migration that renamed 'asset_review'
 * — would have had to learn the difference between two rows holding the same
 * string. A column of its own makes "which of the two is this" a question with
 * one answer, and a line carrying both is refused on the way in.
 *
 * NULLABLE TINYINT, so every line filed before this reads as not-a-meeting
 * without a backfill, and idempotent on the column's absence like every ALTER
 * here.
 */
async function ensureProjectMeetingColumn(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_entries'
        AND COLUMN_NAME = 'project_meeting'`
  ).catch(() => ({ rows: [] }));
  if (rows.length) return;
  try {
    await db.query(
      'ALTER TABLE timesheet_entries ADD COLUMN project_meeting TINYINT(1) NULL AFTER tl_action'
    );
  } catch (err) {
    if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
    log(`Schema: timesheet_entries is not there, so project_meeting was skipped (${err.code}).`);
    return;
  }
  await db.query('ALTER TABLE timesheet_entries ADD KEY idx_tse_project_meeting (project_meeting)')
    .catch(() => { /* the column is what matters; an index refused is not fatal */ });
  log('Schema: added timesheet_entries.project_meeting \u2014 a non-lead\'s time in a project meeting.');
}

/* ---------------------------------------------------------------------------
 * 'asset_review' BECOMES 'review'.
 *
 * The first build of TL Action called the second kind of line an Asset Review,
 * because it was about one asset and was measured from the review of it. It is
 * typed now and names no asset, so it is a Review — and the stored value
 * follows the name rather than being left as a word nothing says any more.
 *
 * WHAT IT DOES TO EXISTING DATA: one UPDATE, on rows holding the old value.
 * NOTHING IS DELETED. A converted row keeps whatever asset_id it had — the
 * figures it must stay out of are keyed on tl_action and never on asset_id,
 * precisely so an old row with one is still excluded, and the timesheet still
 * shows the asset beside it so nothing is hidden from the person whose line it
 * is.
 *
 * NO CHECK CONSTRAINT IS INVOLVED, and that is worth saying because it is the
 * obvious place to look for one. The column shipped as a plain VARCHAR with the
 * two values enforced by src/tl-review.js's isAction() — one place, with a
 * message, rather than a database error nobody can read. So there is nothing to
 * drop and recreate here; the rule changed where the rule lives, and this step
 * only moves the data to match it.
 *
 * IDEMPOTENT BY ITS OWN WHERE CLAUSE. The second run matches nothing, which is
 * the only kind of idempotence that cannot go stale — there is no marker to
 * write and none to forget.
 */
async function ensureTlActionRenamed(db, log) {
  const { result } = await db.query(
    "UPDATE timesheet_entries SET tl_action = 'review' WHERE tl_action = 'asset_review'"
  ).catch((err) => {
    /* A deployment whose timesheet tables or whose tl_action column never
       arrived has no rows to convert, and the step that adds them runs before
       this one. Either way there is nothing to do and nothing to report. */
    if (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR') {
      return { result: { affectedRows: 0 } };
    }
    throw err;
  });
  const moved = Number((result && result.affectedRows) || 0);
  if (moved) {
    log(`Schema: ${moved} timesheet line${moved === 1 ? '' : 's'} filed as "Asset Review" `
      + 'now read as "Review". The hours and any asset on them are unchanged.');
  }
}

/* THE DEFAULT PASSWORD A RESET SETS, AND WHEN IT STOPS WORKING.
 *
 * Two additive pieces, neither of which touches an existing row:
 *
 *   users.password_reset_at        when an administrator last reset this
 *                                  account's password, as epoch milliseconds —
 *                                  the same unit password_changed_at already
 *                                  uses, so the two can be compared without a
 *                                  conversion. NULL for every existing user and
 *                                  for anybody who changed their own password,
 *                                  and NULL means "no reset behind this
 *                                  password", which cannot expire.
 *
 *   password_reset_settings        the single-row settings table: the two
 *                                  switches, the expiry in hours, and the
 *                                  SEALED default password. Nothing readable.
 *
 * NO ROW IS SEEDED, and that is the "falls back to today's behaviour" case the
 * brief asks for: an empty table reads as the shipped defaults
 * (src/reset-password-settings.js DEFAULTS) with no default password set, which
 * means a reset uses DEFAULT_USER_PASSWORD from the environment if the studio
 * has it and refuses if it does not.
 *
 * THE SEALED COLUMN IS CIPHERTEXT. VARCHAR(512) is ample for AES-256-GCM over a
 * password: src/email-secret.js stores iv:tag:ciphertext hex, and the policy's
 * 200-character maximum puts the worst case well under half of that. The key
 * fingerprint beside it is what lets a value sealed under a rotated
 * EMAIL_ENCRYPTION_KEY be recognised as unreadable rather than decrypted into
 * rubbish — the same pairing src/server-settings.js uses.
 *
 * IDEMPOTENT: every piece is probed before it is added, so this runs on every
 * boot and does nothing on all but the first.
 */
async function ensurePasswordResetDefaults(db, log) {
  const { rows: cols } = await db.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
        AND COLUMN_NAME = 'password_reset_at'`
  ).catch(() => ({ rows: [] }));
  if (!cols.length) {
    try {
      await db.query('ALTER TABLE users ADD COLUMN password_reset_at BIGINT NULL');
      log('Schema: added users.password_reset_at \u2014 when an admin last reset this password.');
    } catch (err) {
      if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
      log('Schema: users is not there yet, so password_reset_at was skipped.');
      return;
    }
  }

  /* THROUGH applyTableOptions, LIKE EVERY OTHER TABLE IN THIS FILE.
   *
   * My first version wrote a bare CREATE TABLE with `DEFAULT CHARSET=utf8mb4`,
   * and tests/reports.test.js caught it: every CREATE in this file must go
   * through that helper, which stamps the table with the SCHEMA'S OWN
   * collation rather than the server's default.
   *
   * It matters here more than the charset does. A column whose collation
   * differs from the one it is joined against makes MySQL refuse the join
   * outright — "Illegal mix of collations" — and this table's updated_by is
   * joined to users.id on every read. There is already a migration step in this
   * file whose whole job is repairing tables whose collations disagree, which is
   * how that failure was found the first time. */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS password_reset_settings (
    id              TINYINT       NOT NULL PRIMARY KEY,
    use_default     TINYINT(1)    NOT NULL DEFAULT 1,
    force_change    TINYINT(1)    NOT NULL DEFAULT 1,
    valid_hours     INT           NOT NULL DEFAULT 72,
    default_sealed  VARCHAR(512)  NULL,
    default_key_fp  VARCHAR(64)   NULL,
    default_set_at  DATETIME      NULL,
    updated_by      CHAR(36)      NULL,
    updated_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP
                                  ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
  log('Schema: password_reset_settings ready (empty \u2014 the shipped defaults apply).');
}

/* A password an administrator reset, and the change it forces.
 *
 * Two pieces, both here because both have to survive a deployment that has
 * already run:
 *
 *   users.must_change_password  set when somebody else resets your password,
 *                               cleared when you choose a new one. While it is
 *                               set the API answers nothing but the change, so
 *                               the temporary password cannot be used to work.
 *
 *   the permission's default     'user.reset_password' has been in the catalogue
 *                               for a while, implied by manageUsers and marked
 *                               as not yet built. Every role with manageUsers
 *                               therefore already has an enabled row for it. The
 *                               studio asked for the action to arrive switched
 *                               on for the Super Admin and nobody else, so those
 *                               seeded rows are switched off — and ONLY the
 *                               seeded ones. A row somebody has actually saved
 *                               in Settings carries their email in
 *                               updated_by_email, and is left exactly as they
 *                               set it. That is also what makes this safe to run
 *                               on every boot: once a person has granted it,
 *                               this can never take it back.
 */
async function ensurePasswordReset(db, log) {
  const { rows } = await db.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
        AND COLUMN_NAME = 'must_change_password'`
  ).catch(() => ({ rows: [] }));
  if (!rows.length) {
    await db.query(
      'ALTER TABLE users ADD COLUMN must_change_password TINYINT(1) NOT NULL DEFAULT 0');
    log('Schema: added users.must_change_password.');
  }

  const { rows: tables } = await db.query(
    `SELECT TABLE_NAME AS t FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('role_permissions','roles')`
  ).catch(() => ({ rows: [] }));
  if (tables.length < 2) return;

  // db.query hands an UPDATE's OkPacket back as `result` — see src/db.js.
  const { result } = await db.query(
    `UPDATE role_permissions SET enabled = 0
      WHERE permission_key = 'user.reset_password'
        AND enabled = 1
        AND updated_by_email = 'system'
        AND role_key NOT IN (SELECT \`key\` FROM roles WHERE tier = 'super_admin')`
  ).catch(() => ({ result: null }));
  const n = (result && result.affectedRows) || 0;
  if (n) log(`Permissions: "Reset User Password" switched off for ${n} designation(s) that had never been given it deliberately.`);
}

async function closeStrandedSessions(db, log) {
  const { rows: table } = await db.query(
    `SELECT TABLE_NAME AS t FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'work_sessions'`
  );
  if (!table.length) return;
  const working = workLog.WORK_CONTINUES.map((s) => `'${s}'`).join(', ');
  const { rows: stranded } = await db.query(
    `SELECT s.id FROM work_sessions s JOIN assets a ON a.id = s.asset_id
      WHERE s.ended_at IS NULL AND a.status NOT IN (${working})`
  );
  if (!stranded.length) return;
  await db.query(
    `UPDATE work_sessions s JOIN assets a ON a.id = s.asset_id
        SET s.ended_at = s.started_at, s.seconds = 0, s.ended_reason = 'moved'
      WHERE s.ended_at IS NULL AND a.status NOT IN (${working})`
  ).catch(async (err) => {
    // A deployment without ended_reason still gets unblocked.
    if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
    await db.query(
      `UPDATE work_sessions s JOIN assets a ON a.id = s.asset_id
          SET s.ended_at = s.started_at, s.seconds = 0
        WHERE s.ended_at IS NULL AND a.status NOT IN (${working})`
    );
  });
  log(`Repair: closed ${stranded.length} work session(s) stranded on assets nobody is working on — `
    + 'whoever held them was blocked from starting anything else.');
}

/* INDEXES FOR THE ADMIN DASHBOARD'S FOLLOW-UP LISTS.
 *
 * "Who started work on this day" is the one question this schema had no index
 * for. work_sessions was created with idx_ws_asset and idx_ws_open — both keyed
 * on asset_id, because every reader until now came at it from an asset. The
 * follow-up section comes at it from a PERSON and a DATE RANGE, which on a
 * studio's worth of sessions is a full scan of the table once a day for every
 * reader who leaves the dashboard open.
 *
 * (user_id, started_at) in that order: user_id is the equality and started_at
 * the range, which is the order a composite index has to be in to serve both.
 *
 * NOTHING NEEDED FOR THE TIMESHEET HALF. timesheet_entries already carries
 * idx_tse_user_day (user_id, entry_date) from its own DDL, which is exactly the
 * shape timesheets.filledDays() asks for. Said here rather than left as an
 * absence, so a reader of this step does not go looking for the other half.
 *
 * IDEMPOTENT through addIndex(), like every other index this file adds after the
 * fact: a second run finds the key already there and swallows the duplicate.
 */
/* THE SAVED THEME: one row, its version, the last twenty saves, and the presets.
 *
 * A TABLE RATHER THAN A SETTINGS COLUMN, for the same reason branding has one:
 * the sign-in screen needs it before anybody has authenticated, so it has to be
 * readable without a session and cheap enough to read on every page load. The
 * values are JSON because the catalogue they key into changes with a deploy and
 * a column per colour would be a migration per token.
 *
 * `version` is the whole cache story. It increases on every save, rides on
 * /auth/me so an open screen repaints itself, and keys the ETag on the public
 * stylesheet so a browser revalidates exactly once per change.
 */
const themeTableExists = async (db, name) => (await db.query(
  `SELECT TABLE_NAME AS n FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${name}'`
).catch(() => ({ rows: [] }))).rows.length > 0;

async function ensureTheme(db, log) {
  if (!(await themeTableExists(db, 'studio_theme'))) {
    await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS studio_theme (
        id          TINYINT      NOT NULL PRIMARY KEY,
        /* Nought means "nothing saved", which is a real state and the one every
           deployment starts in: the page falls back to the generated defaults. */
        version     INT          NOT NULL DEFAULT 0,
        values_json TEXT         NULL,
        updated_at  DATETIME     NULL,
        updated_by  CHAR(36)     NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
    await db.query('INSERT IGNORE INTO studio_theme (id, version) VALUES (1, 0)');
    log('Schema: added studio_theme.');
  }
  if (!(await themeTableExists(db, 'studio_theme_history'))) {
    await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS studio_theme_history (
        id             CHAR(36)  NOT NULL PRIMARY KEY,
        seq            BIGINT    NOT NULL AUTO_INCREMENT UNIQUE,
        version        INT       NOT NULL,
        values_json    TEXT      NULL,
        saved_at       DATETIME  NOT NULL DEFAULT CURRENT_TIMESTAMP,
        saved_by       CHAR(36)  NULL,
        /* The email as well as the id, because the point of this table is to be
           readable after the account that made the change has gone. */
        saved_by_email VARCHAR(191) NULL,
        KEY idx_theme_history_version (version)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
    log('Schema: added studio_theme_history.');
  }
  if (!(await themeTableExists(db, 'studio_theme_presets'))) {
    await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS studio_theme_presets (
        id          CHAR(36)     NOT NULL PRIMARY KEY,
        \`name\`      VARCHAR(60)  NOT NULL,
        values_json TEXT         NULL,
        created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
        created_by  CHAR(36)     NULL,
        UNIQUE KEY uq_theme_preset_name (\`name\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`));
    log('Schema: added studio_theme_presets.');
  }
}

async function ensureFollowUpIndexes(db, log) {
  const columns = await columnsOf(db, 'work_sessions');
  if (!columns.size) return;                 // no table yet; its own step makes it
  await addIndex(db, 'ALTER TABLE work_sessions ADD KEY idx_ws_user_started (user_id, started_at)');
  log('Schema: work_sessions is indexed on (user_id, started_at) for the follow-up lists.');

  /* AND ONE FOR THE LAST-SEEN MARKER, because the plan asked for it.
   *
   * MEASURED, NOT ASSUMED, which is the only reason it is here. The marker's
   * query is MAX(created_at) per actor, bounded above by the day in view. On a
   * table of 30,000 rows across 50 actors, asked about three of them:
   *
   *   without it   key idx_activity_actor (actor_id, seq), rows 1,765 — every
   *                row those three people ever wrote, read and filtered
   *   with it      key idx_activity_actor_when, rows 6, "Using index for
   *                group-by" — the maximum read off the end of each range
   *
   * activity_log is, by its own comment, "the table that grows without limit
   * and the only one whose queries will get slower every month", so a marker
   * that read a person's whole history on every draw of the dashboard would get
   * slower with it. Nothing else in this change needed an index: the timer half
   * already has idx_ws_user_started above, and reminder_log's own key covers
   * the one read the screen makes of it.
   */
  const log1 = await columnsOf(db, 'activity_log');
  if (!log1.size) return;
  await addIndex(db, 'ALTER TABLE activity_log ADD KEY idx_activity_actor_when (actor_id, created_at)');
  log('Schema: activity_log is indexed on (actor_id, created_at) for the last-seen marker.');
}

/* THE SENTENCE A REMINDER WAS SENT WITH, on the notifications table.
 *
 * The first column this table has ever had for words. Every other kind's
 * wording is rebuilt by notifications.describe() from the row's links, because
 * for every other kind the wording is a function of them; the two reminder
 * kinds carry facts that are not links and cannot be recomputed later — how
 * many tasks were waiting at the moment of the nudge, and which day's timesheet
 * was missing. Recomputing those when the bell is opened next week would
 * quietly rewrite the message somebody was sent.
 *
 * NULLABLE, and written by nothing else. Every existing row and every existing
 * kind is untouched. */
async function ensureNotificationDetail(db, log) {
  const columns = await columnsOf(db, 'notifications');
  if (!columns.size) return;                 // its own step makes the table
  if (columns.has('detail')) return;
  await db.query('ALTER TABLE notifications ADD COLUMN detail VARCHAR(500) NULL');
  log('Schema: notifications.detail added, for the two reminder kinds that store their sentence.');
}

/* START-OF-DAY NUDGES: the settings row, and the log that makes the daily cap
 * a rule rather than a check.
 *
 * ---------------------------------------------------------------------------
 * WHY THE UNIQUE KEY SPANS A SLOT NUMBER. The rule is "at most N manual
 * reminders per person per kind per day", and N is a Settings value. A unique
 * key enforces "exactly one", so the row carries the count of reminders already
 * sent: the first click takes slot 0, the second slot 1, and two clicks landing
 * in the same instant both aim at the same slot and exactly one of them lands.
 * The cap is then the database's answer and not a read-then-write race. See the
 * header of src/reminders.js.
 *
 * ---------------------------------------------------------------------------
 * `source` EXISTS BEFORE ITS SECOND VALUE DOES. There are no automatic
 * reminders in this application — see src/reminders.js on what the brief for
 * this change assumed — and this column is how the one that is eventually built
 * shares this table, this key and this once-a-day rule rather than growing a
 * second set. The screen reads 'auto' rows to show "Auto reminder sent 10:30";
 * until something writes them, that line is simply absent.
 *
 * It is INSIDE the unique key, so an automatic reminder and a manual one do not
 * cancel each other: the studio's own nudge at half past nine must not stop a
 * lead adding a word at eleven, and the lead can see the first one went out.
 */
/* LEAVE AND IDLE.
 *
 * ONE TABLE FOR BOTH, and it is `user_day_status` rather than `leave` because
 * the thing being recorded is "what was this person's day", of which leave is
 * one answer and idle another. Prompt 49 adds planned leave with a different
 * `source`, so the shape is generic on purpose: a kind, an optional portion, a
 * snapshot of the window, who set it and who cleared it.
 *
 * AT MOST ONE ACTIVE ROW PER (user, date), enforced by a unique key rather than
 * by a check — the same reasoning as reminder_log's cap. Two leads marking one
 * person in the same second both read "nothing recorded" and both insert, and
 * no amount of checking first closes the gap between the check and the insert.
 * MySQL treats NULLs as distinct in a unique index, so the key is on a
 * generated column that is the date while the row is active and NULL once it is
 * cleared: cleared rows fall out of the index and stay in the table as history.
 *
 * THE WINDOW IS A SNAPSHOT. window_start_time/window_end_time are copied from
 * the half-day split in force when the row was made, so moving the split later
 * cannot change what a past half-day meant — which is the whole reason a
 * studio's hours can be edited at all without rewriting history.
 */
/* ACTING TEAM LEADS. A fourth project membership list, the same shape as the
 * three that already exist — two columns, a composite primary key and cascades
 * both ways. No added_by/added_at, because none of its siblings has them and a
 * fourth list that recorded more than the others would make "who put this
 * person here" answerable for one section and not the rest.
 *
 * NEW INSTALLS GET IT FROM sql/schema.sql; this is the repair for everything
 * already deployed, and it leaves existing projects with no Acting TLs — which
 * is the only correct starting point, since nobody has been asked yet.
 */
async function ensureActingTeamLeads(db, log) {
  const before = await columnsOf(db, 'project_acting_team_leads');
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS project_acting_team_leads (
      project_id CHAR(36) NOT NULL,
      user_id    CHAR(36) NOT NULL,
      PRIMARY KEY (project_id, user_id),
      KEY idx_patl_user (user_id),
      CONSTRAINT fk_patl_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      CONSTRAINT fk_patl_user    FOREIGN KEY (user_id)    REFERENCES users(id)    ON DELETE CASCADE
    )`));
  if (!before.size) log('Schema: project_acting_team_leads created (empty — existing projects have none).');
}

async function ensureDayStatus(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS leave_settings (
      id                      TINYINT     NOT NULL PRIMARY KEY,
      -- THE MASTER SWITCH, ON for a fresh install since Prompt 56 — the studio
      -- asked for these features to be available by default. It is still a
      -- switch and OFF still means what it meant: no new marks, and every
      -- existing row keeping its full effect. See src/leave-settings.js.
      enabled                 TINYINT(1)  NOT NULL DEFAULT 1,
      -- The half-day split, as minutes past midnight IST — the frame
      -- work_schedule already stores its day and its breaks in. NULL until an
      -- admin saves, which is what makes "prefill from the lunch break" a
      -- first-run behaviour rather than a value nobody chose.
      first_half_end_minutes  SMALLINT    NULL,
      second_half_start_minutes SMALLINT  NULL,
      -- VACATION MODE, ON for a fresh install, and still a second switch
      -- rather than a widening of the first: a studio may want attendance
      -- marking without self-service booking. It REQUIRES the first — see
      -- src/leave-settings.js.
      vacation_enabled        TINYINT(1)  NOT NULL DEFAULT 1,
      -- OFF means a vacation takes effect the moment it is submitted. ON means
      -- it waits for somebody holding leave.approve, and only an approved one
      -- ever touches time.
      vacation_require_approval TINYINT(1) NOT NULL DEFAULT 0,
      -- How many days ahead a person may start their own vacation. 1 = from
      -- tomorrow, which is the DEFAULT and was once the floor. 0 is now legal
      -- and means a person may start a vacation today; the floor moved, the
      -- default did not, so an existing deployment is unchanged.
      vacation_min_notice_days  SMALLINT  NOT NULL DEFAULT 1,
      -- The longest self-service range, in days inclusive.
      vacation_max_range_days   SMALLINT  NOT NULL DEFAULT 60,
      -- Whether the in-app notifications are also emailed. In-app is always
      -- raised; this is the half an admin can silence.
      vacation_email_enabled  TINYINT(1)  NOT NULL DEFAULT 1,
      -- Whether a vacation that covers now puts the person's running timers
      -- down. ON by default: the hours are excluded either way (the leave
      -- window is subtracted from every figure), so all this governs is whether
      -- a timer is left sitting on a screen as though somebody were at work.
      vacation_stop_timers    TINYINT(1)  NOT NULL DEFAULT 1,
      -- PROMPT 78: the admin-marked Leave / On Site fill, and how far a range
      -- may reach. See the ALTER list below for the whole of both decisions.
      auto_timesheet_marks    TINYINT(1)  NOT NULL DEFAULT 1,
      mark_max_range_days     INT         NOT NULL DEFAULT 60,
      updated_by              CHAR(36)    NULL,
      updated_at              DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`));

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS user_day_status (
      id            CHAR(36)     NOT NULL PRIMARY KEY,
      seq           BIGINT       NOT NULL AUTO_INCREMENT UNIQUE,
      user_id       CHAR(36)     NOT NULL,
      -- An IST calendar date, like every other date in this schema.
      \`date\`        DATE         NOT NULL,
      -- leave | idle | onsight
      kind          VARCHAR(16)  NOT NULL,
      -- WHOSE SITE, for an onsight day, and NULL for everything else — it is
      -- optional even on onsight, because "at a client's office" is worth
      -- recording whether or not somebody stops to pick which client.
      -- ON DELETE SET NULL rather than CASCADE: deleting a client must not
      -- delete the record that somebody was out of the studio that day.
      client_id     CHAR(36)     NULL,
      -- full | first_half | second_half. Required for leave, NULL for idle.
      -- BACK-TICKED BECAUSE THE COLUMN NAME IS RESERVED in MariaDB 10.4 and later —
      -- it is a keyword in FOR PORTION OF, for application-time period tables.
      -- Unquoted it fails the whole CREATE with a syntax error pointing at the
      -- line, which is how this was found.
      \`portion\`     VARCHAR(16)  NULL,
      -- THE SNAPSHOT of the half-day window, in minutes past midnight IST.
      -- NULL for a full day and for idle, both of which are the whole date.
      window_start_time SMALLINT NULL,
      window_end_time   SMALLINT NULL,
      note          VARCHAR(500) NULL,
      set_by        CHAR(36)     NULL,
      set_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      cleared_by    CHAR(36)     NULL,
      cleared_at    DATETIME     NULL,
      clear_reason  VARCHAR(255) NULL,
      -- manual: somebody pressed a button on People to follow up.
      -- planned: materialised from a vacation request. The row is otherwise
      -- identical, which is the point — one engine, one reader.
      source        VARCHAR(16)  NOT NULL DEFAULT 'manual',
      -- The vacation this day belongs to, for a planned row, and NULL for a
      -- marked one. It is what "End vacation early" uses to find the days it
      -- may still clear. Deliberately NOT a foreign key: a day that has
      -- already excluded somebody's hours must survive the request record
      -- being tidied away, and the request is never the authority on time —
      -- these rows are.
      request_id    CHAR(36)     NULL,
      -- WHICH ON SITE CLIENT, for an onsight day, and NULL for everything else.
      --
      -- NOT client_id ABOVE, AND THAT IS THE POINT. The Timesheet's own
      -- Non-Project > On Site form does not offer the studio's clients: its
      -- "On Site Client" dropdown is a SUB-OPTION of the on_site category
      -- (timesheet_sub_options.parent_key = 'on_site', labelled by
      -- timesheet_categories.sub_label) and a line stores it in
      -- timesheet_entries.non_project_sub. Prompt 78 asks the admin form to use
      -- the same dropdown and the same source, so the value it collects is a
      -- sub-option KEY and has no business in a column that is a clients
      -- reference. client_id stays exactly as it was, for the rows that already
      -- carry one and for an admin who records a client rather than a site.
      --
      -- A KEY AND NOT A FOREIGN KEY, like every other sub-option reference in
      -- this schema: an option a Super Admin retires must not take the record
      -- that somebody was on site with it, and the label is resolved for
      -- display from the live list with a fallback to the key.
      onsight_sub   VARCHAR(96)  NULL,
      -- The date while the row is live, NULL once it is cleared. A unique key
      -- over it is what makes "one active row per person per day" a fact about
      -- the schema instead of a race between two requests.
      active_date   DATE AS (CASE WHEN cleared_at IS NULL THEN \`date\` END) STORED,
      UNIQUE KEY uq_day_status_active (user_id, active_date),
      KEY idx_day_status_date (\`date\`, kind),
      KEY idx_day_status_user (user_id, \`date\`),
      KEY idx_day_status_request (request_id),
      KEY idx_day_status_onsight_sub (onsight_sub)
    )`));

  /* An install made before the generated column existed keeps its rows and
     gains the key. Both are tolerated failures: a schema that already has them
     says so, and one that cannot have them is still readable. */
  const cols = await columnsOf(db, 'user_day_status');
  /* ONSIGHT'S COLUMN, for an install that predates it. The kind column is a
     VARCHAR and needs nothing; only the client reference is new, and it is
     added separately from its foreign key so a schema that cannot take the
     constraint still gains the column. */
  if (cols.size && !cols.has('client_id')) {
    try {
      await db.query('ALTER TABLE user_day_status ADD COLUMN client_id CHAR(36) NULL');
      log('  + user_day_status.client_id (the On Site client)');
    } catch (err) { /* already there */ }
  }
  if (cols.size && !cols.has('request_id')) {
    try {
      await db.query('ALTER TABLE user_day_status ADD COLUMN request_id CHAR(36) NULL, '
        + 'ADD KEY idx_day_status_request (request_id)');
      log('  + user_day_status.request_id (vacation)');
    } catch (err) { /* already there */ }
  }
  /* THE ON SITE CLIENT SUB-OPTION, for an install that predates Prompt 78. See
     the column's own note in the CREATE above for why it is not client_id. */
  if (cols.size && !cols.has('onsight_sub')) {
    try {
      await db.query('ALTER TABLE user_day_status ADD COLUMN onsight_sub VARCHAR(96) NULL, '
        + 'ADD KEY idx_day_status_onsight_sub (onsight_sub)');
      log('  + user_day_status.onsight_sub (the Timesheet\'s On Site Client)');
    } catch (err) { /* already there */ }
  }
  if (cols.size && !cols.has('active_date')) {
    try {
      await db.query('ALTER TABLE user_day_status '
        + 'ADD COLUMN active_date DATE AS (CASE WHEN cleared_at IS NULL THEN `date` END) STORED, '
        + 'ADD UNIQUE KEY uq_day_status_active (user_id, active_date)');
      log('  + user_day_status.active_date and its unique key');
    } catch (err) { /* already there, or a server without generated columns */ }
  }

  /* The five vacation columns, for an install that predates them. Each is
     added on its own so one refusal does not cost the other four, and each
     carries the same default the CREATE above gives it — so an upgraded
     deployment and a fresh one start in the same place: Vacation mode off. */
  const ls = await columnsOf(db, 'leave_settings');
  const added = [];
  for (const [col, ddl] of [
    /* DEFAULT 1 ON THE ALTER TOO, and that is not the same decision as the
       flip below. This column has never existed on a deployed database, so no
       admin can have expressed a preference about it — there is nothing to
       override. `enabled` is different: an admin may well have turned it on or
       left it off deliberately, so it is only touched where the audit trail
       says nobody ever has. */
    ['vacation_enabled', 'TINYINT(1) NOT NULL DEFAULT 1'],
    ['vacation_require_approval', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['vacation_min_notice_days', 'SMALLINT NOT NULL DEFAULT 1'],
    ['vacation_max_range_days', 'SMALLINT NOT NULL DEFAULT 60'],
    ['vacation_email_enabled', 'TINYINT(1) NOT NULL DEFAULT 1'],
    /* DEFAULT 1 for the same reason the others carry theirs: the column has
       never existed on a deployed database, so no admin can have expressed a
       preference about it and there is nothing to override. */
    ['vacation_stop_timers', 'TINYINT(1) NOT NULL DEFAULT 1'],
    /* DEFAULT 1 for the same reason again: an approved vacation filling the
       timesheet in as Leave is what the owner asked for, the column has never
       existed on a deployed database, and nobody can have expressed a
       preference about it. */
    ['vacation_auto_timesheet', 'TINYINT(1) NOT NULL DEFAULT 1'],
    /* PROMPT 78. The same promise the column above makes, for the two marks an
       admin makes by hand: an admin-marked Leave or On Site range fills the
       person's timesheet in as each day arrives. DEFAULT 1 for the same reason
       as its neighbour — the column has never existed on a deployed database,
       so nobody can have expressed a preference about it — and OFF stops new
       creation and nothing else: lines already written stay, and stay
       submitted, because they record days the person really was away or on
       site. */
    ['auto_timesheet_marks', 'TINYINT(1) NOT NULL DEFAULT 1'],
    /* HOW FAR AHEAD "Leave until" AND "On Site until" MAY REACH, in days
       INCLUSIVE of the first. 60 is the brief's default and the same figure
       vacation_max_range_days already carries, which is not a coincidence: a
       studio that thinks sixty days is the right ceiling for a booked vacation
       thinks the same about a marked one, and two different ceilings for the
       same question would be two things to keep in step.
       
       SEPARATE ALL THE SAME, because the two are granted differently: a
       vacation is asked for and approved, a mark is imposed by an admin, and a
       studio may well want the imposed one shorter. */
    ['mark_max_range_days', 'INT NOT NULL DEFAULT 60'],
  ]) {
    if (!ls.size || ls.has(col)) continue;
    try {
      await db.query(`ALTER TABLE leave_settings ADD COLUMN ${col} ${ddl}`);
      added.push(col);
    } catch (err) { /* already there */ }
  }
  if (added.length) log(`  + leave_settings.${added.join(', ')}`);

  /* ---------------------------------------------------------------------------
   * VACATIONS: the REQUEST, which is a different thing from the days.
   *
   * THE DAYS ARE user_day_status ROWS AND NOTHING ELSE READS THIS TABLE TO
   * DECIDE TIME. That is the whole design. A request is an intention with a
   * status on it — submitted, approved, rejected, cancelled — and the moment it
   * is approved it MATERIALISES one ordinary leave row per working day through
   * src/day-status.js's mark(). So countedMs(), isTimesheetRequired(),
   * isExpectedToWorkAt(), the timer block, the nudges, the follow-up lists and
   * the half-day snapshot windows all apply to a vacation without one line of
   * them knowing vacations exist.
   *
   * The alternative — a second table the time arithmetic also consults — is the
   * mistake this codebase has found and fixed four times under four different
   * names, so it is refused here by construction.
   */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS leave_requests (
      id            CHAR(36)     NOT NULL PRIMARY KEY,
      seq           BIGINT       NOT NULL AUTO_INCREMENT UNIQUE,
      user_id       CHAR(36)     NOT NULL,
      -- IST calendar dates, inclusive, like every other date here.
      from_date     DATE         NOT NULL,
      to_date       DATE         NOT NULL,
      -- The portion on the FIRST and the LAST day, so a vacation can begin
      -- after lunch and end at it. 'full' on both is the ordinary case and the
      -- one the From/To control produces on its own.
      from_portion  VARCHAR(16)  NOT NULL DEFAULT 'full',
      to_portion    VARCHAR(16)  NOT NULL DEFAULT 'full',
      note          VARCHAR(500) NULL,
      -- submitted | approved | rejected | cancelled | ended_early
      status        VARCHAR(16)  NOT NULL DEFAULT 'approved',
      requested_by  CHAR(36)     NULL,
      requested_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      decided_by    CHAR(36)     NULL,
      decided_at    DATETIME     NULL,
      decision_note VARCHAR(500) NULL,
      -- Where it stopped, when somebody ended it early. The row keeps its
      -- original to_date so the trail says what was asked for as well as what
      -- happened.
      ended_on      DATE         NULL,
      KEY idx_leave_req_user (user_id, from_date),
      KEY idx_leave_req_window (status, from_date, to_date),
      CONSTRAINT fk_leave_req_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )`));

  await db.query('INSERT IGNORE INTO leave_settings (id) VALUES (1)');

  await enableLeaveByDefault(db, log);
}

/* ---------------------------------------------------------------------------
 * THE ONE-TIME FLIP, FOR A ROW THAT WAS DEPLOYED BEFORE THE DEFAULT CHANGED.
 *
 * Prompt 56 asks for both switches to be ON by default. A fresh install gets
 * that from the CREATE above. An already-deployed studio has a row that was
 * created when the default was 0, and flipping it blind would override a choice
 * an admin may have made on purpose — switching a feature ON for a studio that
 * decided against it is the same class of mistake as switching one off.
 *
 * SO THE AUDIT TRAIL DECIDES. Every save of these settings writes an
 * activity_log line with action 'leave_updated' (src/routes/leave-settings.js),
 * and that is the only record of whether a human has ever had an opinion here.
 * No line means nobody has, and the row is still at the old default by
 * accident rather than by decision — so it is brought to the new one.
 *
 * AND THAT CHECK IS ALSO WHAT MAKES THIS IDEMPOTENT, with no marker column to
 * add. Run it twice and the second run finds both already 1 and does nothing.
 * Run it, let an admin switch Vacation mode off — which writes a line — and run
 * it again: the line is there, so their choice stands. The marker is the thing
 * it is a marker FOR, which is the only kind that cannot go stale.
 *
 * IF THE TRAIL CANNOT BE READ AT ALL, nothing is touched and the log says so.
 * The brief asked for exactly that, and the reason is sound: a migration that
 * guesses about a studio's settings when it cannot see their history is a
 * migration that will one day guess wrong.
 */
async function enableLeaveByDefault(db, log) {
  let everChanged = null;
  try {
    const { rows } = await db.query(
      "SELECT COUNT(*) AS n FROM activity_log WHERE action = 'leave_updated'"
    );
    everChanged = Number(rows[0] && rows[0].n) > 0;
  } catch (err) {
    everChanged = null;
  }

  if (everChanged === null) {
    log('Leave: could not read the settings history, so the stored switches were left alone. '
      + 'Turn Leave, Idle & On Site and Vacation mode on in Settings → Leave if you want them.');
    return;
  }
  if (everChanged) {
    log('Leave: an admin has changed these settings before, so the stored switches were left '
      + 'exactly as they are.');
    return;
  }

  const { result } = await db.query(
    'UPDATE leave_settings SET enabled = 1, vacation_enabled = 1 '
    + 'WHERE id = 1 AND (enabled = 0 OR vacation_enabled = 0)'
  ).catch(() => ({ result: { affectedRows: 0 } }));
  if (Number((result && result.affectedRows) || 0)) {
    log('Leave: nobody had ever changed these settings, so Leave, Idle & On Site and Vacation '
      + 'mode are now ON — the defaults as of Prompt 56. Switch either off in Settings → Leave.');
  }
}

/* The Server tab: settings, the audit trail, deletion requests, and the one
 * column on projects that maps a project to a folder.
 *
 * WHAT IS DELIBERATELY NOT HERE. There is no table of files. No name, no size,
 * no tree, no content, no thumbnail, no checksum index — nothing that would
 * make this database a second, stale copy of the share. The tab lists what the
 * office server actually has, every time, because the alternative is a page
 * that confidently shows a file somebody deleted on the server last Tuesday.
 *
 * server_events is an audit trail, which is a different thing: it records that
 * somebody downloaded a path at a time, the way activity_log records that
 * somebody approved an asset. It is never read to answer "what is in this
 * folder" — a test pins that.
 */
async function ensureServerTab(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS server_settings (
      id                TINYINT      NOT NULL PRIMARY KEY,
      -- THE MASTER SWITCH, OFF. The tab is hidden and every Server endpoint
      -- answers 409 until a Super Admin turns it on, because a half-configured
      -- gateway should look absent rather than broken.
      enabled           TINYINT(1)   NOT NULL DEFAULT 0,
      -- https://files.office.example — the browser goes here, not this server.
      gateway_url       VARCHAR(500) NULL,
      -- The audience every token is minted for. A token for one gateway is
      -- refused by another, which is what stops a second office's gateway
      -- accepting tokens minted for the first.
      gateway_id        VARCHAR(64)  NULL,

      /* THE TOKEN SIGNING KEY. The private half is ciphertext from
         src/email-secret.js and is never selected into any response; the public
         half is public by definition and is shown in Settings so IT can see
         which key a gateway is verifying with. key_fp records WHICH encryption
         key encrypted the private half, so a rotated EMAIL_ENCRYPTION_KEY
         produces "generate a new key pair" instead of silence. */
      signing_private   TEXT         NULL,
      signing_public    TEXT         NULL,
      signing_kid       VARCHAR(32)  NULL,
      signing_key_fp    VARCHAR(16)  NULL,
      signing_made_at   DATETIME     NULL,
      /* The key being rotated out. Both are published to the gateway until
         prev_until passes, so a token minted a second before the rotation is
         still verifiable a second after it. */
      prev_public       TEXT         NULL,
      prev_kid          VARCHAR(32)  NULL,
      prev_until        DATETIME     NULL,

      /* THE GATEWAY SECRET, which signs the gateway's own calls to Forge.
         Shown once when generated and never again — only its fingerprint is
         readable afterwards, which is enough to tell "the same secret" from
         "a different one" when a heartbeat stops arriving. */
      gateway_secret        TEXT        NULL,
      gateway_secret_fp     VARCHAR(16) NULL,
      gateway_secret_at     DATETIME    NULL,
      gateway_secret_prev   TEXT        NULL,
      gateway_secret_prev_until DATETIME NULL,
      rotation_overlap_minutes INT      NOT NULL DEFAULT 60,

      -- Limits and rules, pulled by the gateway. The defaults are the ones in
      -- the brief: 50 GB, 32 MB chunks, three at a time.
      max_file_bytes    BIGINT       NOT NULL DEFAULT 53687091200,
      chunk_bytes       INT          NOT NULL DEFAULT 33554432,
      parallel_chunks   TINYINT      NOT NULL DEFAULT 3,
      denied_extensions TEXT         NULL,
      allowed_extensions TEXT        NULL,
      shared_folders    TEXT         NULL,
      incoming_max_age_minutes INT   NOT NULL DEFAULT 1440,

      -- Who hears about a deletion request, and whether by email as well as
      -- in-app. In-app is always on; this is the email half.
      email_on_delete_requests TINYINT(1) NOT NULL DEFAULT 1,

      /* THE SECOND SWITCH, ALSO OFF, and it cannot be on while the first is
         off — the server refuses that combination and the screen says why.
         Two switches rather than one because they are two different risks: the
         first opens a new tab for people who browse a file server, the second
         changes the form every artist in the studio submits work through. A
         studio will want the first on for a week before it touches the second. */
      submit_upload_enabled TINYINT(1) NOT NULL DEFAULT 0,
      -- all | selected. Selected with an empty list, so turning the switch on
      -- changes nothing until a project is named.
      submit_scope      VARCHAR(16)  NOT NULL DEFAULT 'selected',

      /* THE SERVER LINK PREFIX: the text every project's server link must start
         with, and the thing that ties what people paste to what the gateway can
         see. "\\\\SERVER\\Projects" in the studio's words; FILE_ROOT on the
         gateway machine is the same place in that machine's words. Required
         before a project can be given a link or anything can be uploaded,
         because without it there is nothing to validate a link against. */
      link_prefix       VARCHAR(500) NULL,

      /* The folder a discipline's work goes in, keyed by DISCIPLINE id ('art',
         'animation') — the same classification the Dashboard's sub-tabs use;
         see src/asset-discipline.js. Stored as JSON because it is a small map
         rather than two columns, and a discipline whose name is left empty
         falls back to the name below.
         
         It was keyed by asset CATEGORY first, which was the Prompt 52 bug: that
         list ships empty, so nothing ever matched and every upload went to the
         fallback. Names stored under the old keys are dropped on load. */
      discipline_folders TEXT        NULL,
      discipline_fallback VARCHAR(120) NOT NULL DEFAULT 'Work',

      -- Bumped on every save. The gateway reports the version it has applied,
      -- so Settings can say "the gateway is running an older configuration"
      -- instead of leaving somebody to wonder whether a change took.
      config_version    INT          NOT NULL DEFAULT 0,
      updated_by        CHAR(36)     NULL,
      updated_at        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`));
  /* An install made earlier on this branch has the table without the columns
     added above. Each is checked on its own, so a half-applied run finishes on
     the next boot rather than failing on a duplicate column for ever. */
  const settingsCols = await columnsOf(db, 'server_settings');
  const addSetting = async (name, ddl) => {
    if (settingsCols.size && !settingsCols.has(name)) {
      await db.query(`ALTER TABLE server_settings ADD COLUMN ${ddl}`);
      log(`  + server_settings.${name}`);
    }
  };
  await addSetting('submit_upload_enabled', 'submit_upload_enabled TINYINT(1) NOT NULL DEFAULT 0');
  await addSetting('submit_scope', "submit_scope VARCHAR(16) NOT NULL DEFAULT 'selected'");
  await addSetting('link_prefix', 'link_prefix VARCHAR(500) NULL');
  await addSetting('discipline_folders', 'discipline_folders TEXT NULL');
  await addSetting('discipline_fallback', "discipline_fallback VARCHAR(120) NOT NULL DEFAULT 'Work'");

  await db.query('INSERT IGNORE INTO server_settings (id) VALUES (1)');

  /* What the gateway last said about itself. One row, overwritten — this is a
     liveness fact, not a history, and a table of thirty-second heartbeats would
     be the largest table in the database inside a month. */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS gateway_state (
      id             TINYINT     NOT NULL PRIMARY KEY,
      last_seen      DATETIME    NULL,
      version        VARCHAR(32) NULL,
      free_bytes     BIGINT      NULL,
      config_version INT         NULL,
      queued         INT         NULL,
      remote_ip      VARCHAR(64) NULL,
      -- How far this machine's clock is from Forge's, as the gateway measured
      -- it from the previous heartbeat's answer. Positive means ahead.
      clock_skew_seconds INT      NULL,
      file_root      VARCHAR(500) NULL
    )`));
  const stateCols = await columnsOf(db, 'gateway_state');
  if (stateCols.size && !stateCols.has('file_root')) {
    /* THE SHARE THE GATEWAY IS SERVING, reported by the heartbeat so Settings
       can show it beside the link prefix. Nobody can check the two against each
       other without seeing both. */
    await db.query('ALTER TABLE gateway_state ADD COLUMN file_root VARCHAR(500) NULL');
    log('  + gateway_state.file_root');
  }
  if (stateCols.size && !stateCols.has('clock_skew_seconds')) {
    await db.query('ALTER TABLE gateway_state ADD COLUMN clock_skew_seconds INT NULL');
    log('  + gateway_state.clock_skew_seconds');
  }
  await db.query('INSERT IGNORE INTO gateway_state (id) VALUES (1)');

  /* The audit trail. Not a file index: see the header. */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS server_events (
      id          CHAR(36)      NOT NULL PRIMARY KEY,
      user_id     CHAR(36)      NULL,
      -- Kept beside the id so the record survives the account going, the same
      -- bargain asset_events and ip_allowlist_audit make.
      user_email  VARCHAR(191)  NULL,
      -- list | download_issued | upload_started | upload_completed |
      -- folder_created | selftest | checksum
      action      VARCHAR(24)   NOT NULL,
      path        VARCHAR(1000) NULL,
      size        BIGINT        NULL,
      sha256      CHAR(64)      NULL,
      ip          VARCHAR(64)   NULL,
      -- The gateway's own id for a callback, so the same callback arriving
      -- twice — which it will, because the queue is at-least-once — is one row.
      external_id VARCHAR(64)   NULL,
      at          DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_server_events_external (external_id),
      KEY idx_server_events_at (at),
      KEY idx_server_events_user (user_id, at),
      KEY idx_server_events_action (action, at)
    )`));

  /* THE REFERENCES AN UPLOAD LEAVES BEHIND — and nothing else.
   *
   * A relative path, a name, a size and a time, for a file the artist put on
   * the office server from the Submit Work form. No content, no thumbnail, no
   * checksum of bytes this server never saw. It exists so the submission and
   * its history can show what was uploaded beside the link, and so "Open in
   * Server tab" has somewhere to go.
   *
   * NOT A FILE INDEX EITHER, and the difference is which question it answers:
   * this says "these files were uploaded for this submission", which is a fact
   * about the submission. It is never read to answer "what is in this folder" —
   * the share answers that, every time.
   *
   * version_id is NULL until the artist actually submits, because the upload
   * comes first: they upload, the link is filled in, and they may still edit
   * the link or walk away. The rows are claimed by the submission when it
   * happens, and an upload that was never submitted stays unclaimed rather
   * than being attached to the wrong round.
   */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS server_submission_files (
      id            CHAR(36)      NOT NULL PRIMARY KEY,
      asset_id      CHAR(36)      NOT NULL,
      version_id    CHAR(36)      NULL,
      user_id       CHAR(36)      NULL,
      relative_path VARCHAR(1000) NOT NULL,
      \`name\`       VARCHAR(255)  NOT NULL,
      size          BIGINT        NULL,
      at            DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_ssf_asset (asset_id, at),
      KEY idx_ssf_version (version_id),
      CONSTRAINT fk_ssf_asset FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE,
      CONSTRAINT fk_ssf_user  FOREIGN KEY (user_id)  REFERENCES users(id)  ON DELETE SET NULL
    )`));

  /* Deletion requests. Forge never deletes anything: this is a message to IT
     with a status on it, and "done" means somebody removed the file on the
     server itself. A test proves resolving one leaves every file in place. */
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS deletion_requests (
      id            CHAR(36)      NOT NULL PRIMARY KEY,
      path          VARCHAR(1000) NOT NULL,
      -- file | folder
      \`type\`        VARCHAR(8)    NOT NULL,
      requested_by  CHAR(36)      NULL,
      requester_email VARCHAR(191) NULL,
      reason        VARCHAR(1000) NOT NULL,
      -- open | done | declined
      status        VARCHAR(16)   NOT NULL DEFAULT 'open',
      resolved_by   CHAR(36)      NULL,
      resolver_email VARCHAR(191) NULL,
      resolved_at   DATETIME      NULL,
      admin_note    VARCHAR(1000) NULL,
      created_at    DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
      /* "One open request per path" as a fact about the schema rather than a
         check two simultaneous requests can both pass. Hashed because the path
         is a thousand characters and an index key is limited; SHA2 of the
         lower-cased path, so Alpha/a.psd and alpha/A.PSD are one request on a
         share that does not distinguish them either. */
      open_path_hash CHAR(64) AS (CASE WHEN status = 'open' THEN SHA2(LOWER(path), 256) END) STORED,
      UNIQUE KEY uq_deletion_open (open_path_hash),
      KEY idx_deletion_status (status, created_at),
      KEY idx_deletion_requester (requested_by, created_at)
    )`));

  const dr = await columnsOf(db, 'deletion_requests');
  if (dr.size && !dr.has('open_path_hash')) {
    try {
      await db.query('ALTER TABLE deletion_requests '
        + 'ADD COLUMN open_path_hash CHAR(64) AS (CASE WHEN status = \'open\' THEN SHA2(LOWER(path), 256) END) STORED, '
        + 'ADD UNIQUE KEY uq_deletion_open (open_path_hash)');
      log('  + deletion_requests.open_path_hash and its unique key');
    } catch { /* already there, or a server without generated columns */ }
  }

  /* THE PROJECT'S SERVER LINK — typed by a person, not derived.
   *
   * This replaced a name-derived folder, and the reason is worth keeping: a
   * derived name is a guess about a share that already exists. Studios have
   * folders called "ALPHA 2024 (final)" with four months of work in them, and
   * no derivation rule reaches that. So the project manager pastes the link
   * they already use — the same shape as the link an artist pastes on submit —
   * and everything else is computed from it.
   *
   * NULLABLE AND MEANINGFUL WHEN NULL: every project in production has no link,
   * which is exactly the state in which nothing about this feature is available
   * for it. Not unique at the database level, because an overlap is a WARNING a
   * project manager may legitimately accept (two projects sharing a parent
   * folder is a real arrangement), not something to refuse.
   */
  const projects = await columnsOf(db, 'projects');
  if (projects.size && !projects.has('server_link')) {
    await db.query('ALTER TABLE projects ADD COLUMN server_link VARCHAR(2048) NULL');
    log('  + projects.server_link');
  }
  if (projects.size && !projects.has('server_submit_enabled')) {
    /* The per-project allowlist for the Submit Work upload, as a flag on the
       project rather than a join table: it is one boolean per project, it is
       read on every submit, and a table would be a join for a column. */
    await db.query('ALTER TABLE projects ADD COLUMN server_submit_enabled TINYINT(1) NOT NULL DEFAULT 0');
    log('  + projects.server_submit_enabled');
  }
  /* The column this replaced, removed where it exists — it was added on this
     branch and never deployed, and leaving it would mean two columns answering
     one question. Tolerated, because an install that never had it is the normal
     case and must not fail the step. */
  if (projects.has('server_folder')) {
    try {
      await db.query('ALTER TABLE projects DROP INDEX uq_projects_server_folder');
    } catch { /* the key may not be there */ }
    try {
      await db.query('ALTER TABLE projects DROP COLUMN server_folder');
      log('  - projects.server_folder (replaced by server_link)');
    } catch { /* a server that will not drop it keeps it; nothing reads it */ }
  }

  /* THE PERSON'S OWN FOLDER, assigned once and then fixed.
   *
   * An artist's uploads go to <project>/<discipline>/<their folder>, and that
   * last part has to survive them being renamed — somebody marrying, or a typo
   * being corrected in Settings, must not scatter their work across two
   * folders. So it is written on the first upload and never recomputed, and it
   * is the SAME folder name on every project, which is what makes a person's
   * work findable by whoever is looking for it.
   *
   * Unique, because two people sharing a folder name would mean one person
   * uploading into another's folder — the one thing the own-folder rule exists
   * to prevent. The collision is resolved when it is assigned, by appending a
   * short piece of the account id. */
  const users = await columnsOf(db, 'users');
  if (users.size && !users.has('server_folder')) {
    await db.query('ALTER TABLE users ADD COLUMN server_folder VARCHAR(255) NULL');
    try { await db.query('ALTER TABLE users ADD UNIQUE KEY uq_users_server_folder (server_folder)'); }
    catch { /* an install that somehow already has it */ }
    log('  + users.server_folder');
  }
}

async function ensureReminderTables(db, log) {
  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS reminder_settings (
      id              TINYINT      NOT NULL PRIMARY KEY,
      -- May a lead send a reminder at all. ON, because a feature that ships
      -- switched off is one nobody finds.
      manual_enabled  TINYINT(1)   NOT NULL DEFAULT 1,
      -- Does a reminder also go out by email. OFF: an email leaves the building
      -- through a shared mailbox and cannot be recalled, and no studio has yet
      -- decided it wants its staff mailed about attendance. See
      -- src/reminder-settings.js.
      email_enabled   TINYINT(1)   NOT NULL DEFAULT 0,
      -- How many manual reminders one person may get, per kind, per day.
      daily_cap       TINYINT      NOT NULL DEFAULT 1,
      -- How many working days in a row without a start before the row carries
      -- the stronger marker.
      streak_threshold TINYINT     NOT NULL DEFAULT 3,
      -- THE MASTER SWITCH over the whole start-of-day feature: the banner, the
      -- top-bar indicator and both automatic reminders. On.
      enabled         TINYINT(1)   NOT NULL DEFAULT 1,
      banner_enabled  TINYINT(1)   NOT NULL DEFAULT 1,
      indicator_enabled TINYINT(1) NOT NULL DEFAULT 1,
      -- The automatic reminders' two channels. In-app on, email off, for the
      -- reason email_enabled above is off.
      in_app_enabled  TINYINT(1)   NOT NULL DEFAULT 1,
      -- How long after the studio opens before somebody counts as not started.
      -- src/follow-up.js's GRACE_MINUTES is the default and that module reads
      -- this value, so there is one number in one place.
      grace_minutes   SMALLINT     NOT NULL DEFAULT 60,
      -- The second reminder, as minutes past midnight IST — the frame
      -- work_schedule.day_start_min and the recording windows already use.
      -- 690 is 11:30.
      second_reminder_minutes SMALLINT NOT NULL DEFAULT 690,
      -- How long a dismissed banner stays dismissed, in the browser.
      snooze_minutes  SMALLINT     NOT NULL DEFAULT 30,
      updated_by      CHAR(36)     NULL,
      updated_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`));

  await db.query(await applyTableOptions(db, `CREATE TABLE IF NOT EXISTS reminder_log (
      id            CHAR(36)     NOT NULL PRIMARY KEY,
      seq           BIGINT       NOT NULL AUTO_INCREMENT UNIQUE,
      recipient_id  CHAR(36)     NOT NULL,
      -- NULL for the automatic sender, which is nobody. sender_name is copied
      -- rather than joined, for the same reason activity_log copies the actor's:
      -- the row has to read as something after the account is gone.
      sender_id     CHAR(36)     NULL,
      sender_name   VARCHAR(255) NULL,
      -- start | timesheet
      kind          VARCHAR(16)  NOT NULL,
      -- manual | auto
      source        VARCHAR(16)  NOT NULL DEFAULT 'manual',
      -- The day the reminder is ABOUT: today for a start reminder, the missing
      -- day for a timesheet one.
      subject_date  DATE         NOT NULL,
      -- The IST day it was SENT on, which is what the cap counts. Separate from
      -- the above because a timesheet reminder about Tuesday sent on Thursday is
      -- one reminder on Thursday.
      sent_on       DATE         NOT NULL,
      -- 0-based: how many had already gone out when this one was claimed.
      slot          TINYINT      NOT NULL DEFAULT 0,
      -- Which channels carried it: in_app, email, or both. Empty means nothing
      -- went out, which is a row somebody can see and act on.
      channels      VARCHAR(32)  NOT NULL DEFAULT '',
      -- claimed -> sent | nothing_sent. Claimed is what a row looks like if the
      -- process died between taking the slot and delivering.
      \`result\`      VARCHAR(16)  NOT NULL DEFAULT 'claimed',
      created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_reminder_slot (recipient_id, kind, source, sent_on, slot),
      -- The one read the screen makes: everything sent to these people today.
      KEY idx_reminder_day (sent_on, recipient_id),
      KEY idx_reminder_recipient (recipient_id, created_at)
    )`));

  const fk = async (sql) => { await db.query(sql).catch(() => {}); };
  await fk('ALTER TABLE reminder_log ADD CONSTRAINT fk_reminder_recipient '
    + 'FOREIGN KEY (recipient_id) REFERENCES users(id) ON DELETE CASCADE');
  /* SET NULL, not CASCADE: deleting the lead who sent a reminder must not erase
     the fact that the reminder was sent. sender_name keeps it readable. */
  await fk('ALTER TABLE reminder_log ADD CONSTRAINT fk_reminder_sender '
    + 'FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE SET NULL');
  await fk('ALTER TABLE reminder_settings ADD CONSTRAINT fk_reminder_settings_user '
    + 'FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL');

  /* THE COLUMNS THE START-OF-DAY HALF ADDED, for a database whose table
   * predates them. Idempotent by asking information_schema, the same way
   * ensureTimesheetSettings does for require_previous_day — and each DEFAULT is
   * the shipped default, so a row that existed before the column keeps the
   * behaviour the code has without anybody visiting Settings.
   *
   * THE DEFAULTS ARE THE DECISION, AND THEY DIFFER. The banner, the indicator
   * and the in-app reminders arrive ON: they are screen furniture on a screen
   * the person is already looking at, and a studio that dislikes them switches
   * them off having seen them. email_enabled already existed, OFF. */
  const columns = await columnsOf(db, 'reminder_settings');
  const add = async (name, ddl, note) => {
    if (columns.has(name)) return;
    await db.query(`ALTER TABLE reminder_settings ADD COLUMN ${ddl}`);
    log(`Schema: reminder_settings.${name} added — ${note}`);
  };
  await add('enabled', 'enabled TINYINT(1) NOT NULL DEFAULT 1',
    'the master switch, on.');
  await add('banner_enabled', 'banner_enabled TINYINT(1) NOT NULL DEFAULT 1',
    'the start-of-day banner, on.');
  await add('indicator_enabled', 'indicator_enabled TINYINT(1) NOT NULL DEFAULT 1',
    'the top-bar timer indicator, on.');
  await add('in_app_enabled', 'in_app_enabled TINYINT(1) NOT NULL DEFAULT 1',
    'in-app start reminders, on. Email stays off.');
  await add('grace_minutes', 'grace_minutes SMALLINT NOT NULL DEFAULT 60',
    'the grace period after the studio opens, which src/follow-up.js now reads.');
  await add('second_reminder_minutes', 'second_reminder_minutes SMALLINT NOT NULL DEFAULT 690',
    'the second reminder at 11:30 IST, as minutes past midnight.');
  await add('snooze_minutes', 'snooze_minutes SMALLINT NOT NULL DEFAULT 30',
    'how long a dismissed banner stays dismissed.');

  const { rows } = await db.query('SELECT id FROM reminder_settings WHERE id = 1');
  if (rows.length) return;
  await db.query(
    `INSERT INTO reminder_settings (id, manual_enabled, email_enabled, daily_cap, streak_threshold)
     VALUES (1, $1, $2, $3, $4)`,
    [reminderSettings.DEFAULTS.manualEnabled ? 1 : 0,
      reminderSettings.DEFAULTS.emailEnabled ? 1 : 0,
      reminderSettings.DEFAULTS.dailyCap,
      reminderSettings.DEFAULTS.streakThreshold]
  );
  log('Schema: reminder_settings created — manual reminders on, email off, one a day, marker at three.');
}

/* GRANTING PROJECT EDIT MUST ALSO GRANT THE READ IT NEEDS.
 *
 * ===========================================================================
 * THE HALF THE CATALOGUE CANNOT REACH.
 *
 * project.view is impliedBy: () => true — every designation gets it by
 * DEFAULT, so for an untouched install this step finds nothing to do and that
 * is the normal case. But a default is only what a role starts with. A Super
 * Admin can switch project.view off for a role in Settings, and from then on
 * the role has a stored row saying 0; granting it project.edit afterwards
 * produces exactly the bug this whole change is about from the other end — the
 * role may change a project it cannot read the name of.
 *
 * The same is true of a ROLE GROUP: a group that grants project.edit to its
 * member roles grants nothing about reading the list, and a member whose own
 * stored row says 0 stays unable to.
 *
 * So the view key is written explicitly, once, for every role and every group
 * that holds any of the three project write keys. After this, switching the
 * read off again is a decision somebody makes on purpose rather than a gap
 * somebody finds.
 *
 * ===========================================================================
 * IDEMPOTENT, AND NARROW.
 *
 * Both statements are UPDATE/INSERT ... ON DUPLICATE KEY on rows that already
 * exist in the shape this install uses, keyed on the write keys actually
 * stored. Running it twice changes nothing the second time; running it on an
 * install where nobody has touched project.view changes nothing at all, which
 * is asserted rather than assumed (tests/project-authority.test.js runs it
 * twice and compares every role's effective set).
 *
 * IT ONLY EVER TURNS THE READ ON. There is no branch here that takes anything
 * away: a role that holds project.view keeps it whether or not it holds a write
 * key, and a role that holds no write key is not touched.
 *
 * TOLERANT OF A MISSING GROUP TABLE, because role groups arrived after roles
 * did and an install part-way through its migrations must not fail here.
 */
async function ensureProjectViewForEditors(db, log) {
  const WRITES = ['project.edit', 'project.delete', 'project.close'];

  /* Roles: the view row exists for every role (topUpRole writes one per
     catalogue key), so this is an UPDATE of the ones holding a write key. The
     INSERT covers a role whose rows predate the key, which cannot normally
     happen but costs one statement to rule out. */
  const { result } = await db.query(
    `UPDATE role_permissions v
        SET v.enabled = 1, v.updated_by_email = 'system'
      WHERE v.permission_key = 'project.view'
        AND v.enabled = 0
        AND EXISTS (SELECT 1 FROM (SELECT * FROM role_permissions) w
                     WHERE w.role_key = v.role_key
                       AND w.permission_key IN ($1, $2, $3)
                       AND w.enabled = 1)`,
    WRITES
  );
  const roles = (result && result.affectedRows) || 0;

  /* Groups: a group granting a write key also grants the read. INSERT IGNORE
     rather than an UPDATE, because a group's grants are rows that exist only
     when granted — there is no enabled flag to flip. */
  let groups = 0;
  try {
    const { result: g } = await db.query(
      `INSERT IGNORE INTO role_group_permissions (group_id, permission_key)
       SELECT DISTINCT gp.group_id, 'project.view'
         FROM role_group_permissions gp
        WHERE gp.permission_key IN ($1, $2, $3)`,
      WRITES
    );
    groups = (g && g.affectedRows) || 0;
  } catch (err) {
    if (!/doesn't exist|ER_NO_SUCH_TABLE/i.test(err.message || '')) throw err;
  }

  if (roles || groups) {
    log(`Schema: project.view switched on for ${roles} role(s) and ${groups} role group(s) `
      + 'that hold a project write key \u2014 a role that may change a project must be able to read it.');
  }
}


/* HOW MANY COVERED DAYS ARE WAITING TO BE MATERIALISED AT DEPLOY TIME.
 *
 * REPORTS AND WRITES NOTHING, and that is the decision rather than a half-built
 * step. Prompt 78's brief asks for the count of vacation days materialised at
 * deploy; it also asks — in the mutation list, in so many words — that there be
 * no second materialiser. A migration that inserted timesheet lines would be
 * exactly that second writer, with its own copy of the skip rules and its own
 * chance to disagree with the real one. So the first sweepAll() tick does the
 * work, which is the one writer, and this says how much there is to do so that
 * whoever ran the deploy can check the tick did it.
 *
 * TODAY ONWARD ONLY, which is the brief's rule for days that already exist. The
 * sweep's own floor is "at or before today" and its skip rules protect anything
 * a person filed, so a past day of an old vacation that was never filled stays
 * unfilled unless somebody asks for it. Counted the same way here.
 *
 * MARKS MADE BEFORE PROMPT 78 ARE NOT COUNTED AND WILL NOT BE FILLED. They
 * carry no range id — the column that links a day to the press that made it is
 * new — and the sweep requires one. That is correct rather than a gap: nothing
 * promised to fill those days in, and writing a submitted leave line onto
 * somebody's marked day from three months ago would be a surprise, not a fix.
 * Reported in the log so the number is not a mystery.
 */
async function reportDayFillBacklog(db, log) {
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  const count = async (sql, params) => {
    const { rows } = await db.query(sql, params).catch(() => ({ rows: [{ n: null }] }));
    return rows[0] && rows[0].n === null ? null : Number(rows[0].n);
  };

  /* Approved vacations still running, whose days from today on have no system
     line yet. Counted per DAY ROW, because that is what the sweep fills. */
  const pending = await count(
    `SELECT COUNT(*) AS n
       FROM user_day_status s
      WHERE s.cleared_at IS NULL AND s.source = 'planned' AND s.request_id IS NOT NULL
        AND s.\`date\` >= $1
        AND NOT EXISTS (
          SELECT 1 FROM timesheet_entries e
           WHERE e.user_id = s.user_id AND e.entry_date = s.\`date\`
             AND e.leave_request_id = s.request_id)`,
    [today]
  );
  const orphanMarks = await count(
    `SELECT COUNT(*) AS n FROM user_day_status
      WHERE cleared_at IS NULL AND source = 'manual' AND request_id IS NULL
        AND kind IN ('leave', 'onsight') AND \`date\` >= $1`,
    [today]
  );

  if (pending === null) return;
  log(`Timesheet auto-fill: ${pending} vacation day(s) from ${today} on are waiting for the `
    + 'first sweep; it fills them on its next tick.');
  if (orphanMarks) {
    log(`Timesheet auto-fill: ${orphanMarks} marked day(s) from before this release carry no `
      + 'range id and are deliberately left as they are.');
  }
}

const STEPS = [
  ['stale role constraints', dropStaleRoleConstraints],
  ['users.role column width', widenRoleColumn],
  ['users.password_changed_at', ensurePasswordChangedAt],
  ['type and priority constraints', dropValueConstraints],
  ['reference tables', ensureReferenceData],
  // Reads the tables the step above creates and fills.
  // Before the mirror loads, so the change is in what everything else reads.
  ['role access tiers', ensureRoleTiers],
  /* Also before the mirror, and for the same reason: a heading added after it
     loads is a heading every screen reads as absent until the next restart. */
  ['time sheet sub-option headings', ensureSubOptionHeadings],
  /* Also before the mirror, and for the third time the same reason: a category
     classified after it loads is a category every screen reads as Art until the
     next restart — which would be the Animation-tab bug back on the day it was
     fixed. See the note on the step. */
  ['asset category disciplines', ensureCategoryDisciplines],
  ['reference data mirror', (db) => referenceData.load(db)],
  // After the mirror: isTopOfHierarchy reads a role's tier from it.
  ['reporting hierarchy', ensureReportingAndMembership],
  ['review pipeline', ensureReviewWorkflow],
  ['role permissions', ensurePermissionTables],
  ['role groups', ensureRoleGroupTables],
  /* Backups: two tables, no seeds, schedule off. Its stale-row sweep runs on
     every start, which is what releases a lock a restart left behind. */
  ['backups', ensureBackupTables],
  ['email outbox', ensureEmailOutboxTables],
  /* AFTER the roles reference table, because the seed looks designations up by
     key and the foreign key needs them to exist. */
  ['email suppression', ensureEmailSuppression],
  ['timesheet auto-fill backlog', reportDayFillBacklog],
  ['asset ownership', ensureAssetOwnership],
  /* Before the client hierarchy, and before anything else adds a foreign key.
     A key cannot be created between two columns whose collations disagree, so
     a mismatch left here does not only break queries — it silently stops the
     schema getting the constraints it asks for. */
  ['collation alignment', ensureCollationConsistency],
  ['branding', ensureBranding],
  // Its mirror, after the table exists and is seeded.
  ['branding mirror', (db) => branding.load(db)],
  ['branding assets', ensureBrandingAssets],
  /* The icon's metadata, mirrored after its table exists. The bytes are not
     mirrored — see src/favicon.js. */
  ['branding asset mirror', (db) => require('./favicon').load(db)],
  ['client hierarchy', ensureClients],
  // After the client step, so client.* exists in the catalogue by the time
  // roles are topped up against it.
  ['client and project lifecycle', ensureLifecycleColumns],
  /* Prompt 82: the third axis, right after the two it is not. */
  ['project hold', ensureProjectHold],
  ['freelancer settings', ensureFreelancerSettings],
  ['freelancer mirror', (db) => require('./freelancer-settings').load(db)],
  ['auth sessions', ensureAuthSessions],
  ['password resets', ensurePasswordResets],
  ['auth settings', ensureAuthSettings],
  ['auth settings mirror', (db) => require('./auth-settings').load(db)],
  ['departments', ensureDepartments],
  ['user department', ensureUserDepartment],
  ['department settings', ensureDepartmentSettings],
  ['department mirror', (db) => require('./department-settings').load(db)],
  ['presence settings', ensurePresenceSettings],
  ['user presence', ensureUserPresence],
  ['presence mirror', (db) => require('./presence-settings').load(db)],
  ['daily stop', ensureDailyStop],
  ['daily stop mirror', (db) => require('./daily-stop-settings').load(db)],
  ['on site settings', ensureOnsiteSettings],
  ['on site ranges', ensureOnsiteRanges],
  ['on site mirror', (db) => require('./onsite-settings').load(db)],
  ['project hold mirror', (db) => require('./project-hold-settings').load(db)],
  ['auto resume', ensureAutoResume],
  ['auto resume mirror', (db) => require('./auto-resume-settings').load(db)],
  ['asset brief and checklist', ensureAssetPanelColumns],
  ['work sessions table', ensureWorkSessions],
  // Deliberately after, and deliberately separate: this is the repair that
  // decides whether an asset can be assigned at all, and it must not be
  // skipped because the step above it could not create a table.
  ['assigned state and time tracking', ensureStatusConstraint],
  // After work_sessions, whose column it adds, and after the constraint, so a
  // backfill that writes statuses cannot be refused by a stale one.
  ['assignment history', ensureAssignmentEpisodes],
  // After the constraint above admits 'assigned', or the update below cannot
  // land. Separate from that step so a rerun repairs the data even when the
  // constraint was already current and the step above did nothing.
  ['assigned backfill', backfillAssignedStatus],
  ['permission catalogue top-up', ensurePermissionCatalogueComplete],
  // After the catalogue top-up, so every role has a row to correct.
  ['review gate departments', ensureReviewGateDefaults],
  /* AFTER the review-gate step and after role_permissions exists, for the same
     reason that one is where it is: it reads and writes rows the permission
     seeding has already created. */
  ['lead hold key', ensureHoldAnyDefaults],
  ['IP allowlist', ensureIpAllowlist],
  // After it, and independent of it: the blocklist is checked by the same gate
  // but neither list's storage depends on the other's.
  ['IP blocklist', ensureIpBlocklist],
  ['email configuration', ensureEmailConfig],
  ['profit and loss', ensurePnl],
  // Straight after the tables it alters.
  ['profit and loss cost basis', ensurePnlCostColumns],
  // After users exists; before anything that reads an account's active flag.
  ['user active flag', ensureUserActive],
  ['second reporting line', ensureSecondReportingLine],
  ['mobile push devices', ensurePushDevices],
  ['asset category', ensureAssetCategory],
  ['profile photos', ensureProfilePhotos],
  ['quick tour', ensureTourSeen],
  ['activity log', ensureActivityLog],
  ['asset thumbnails', ensureAssetThumbnails],
  ['working hours', ensureWorkSchedule],
  /* After the table exists, and BEFORE the mirror below reads it — the mirror
     caches the row in memory, so a column added after it had loaded would be
     invisible until the next restart. */
  ['break windows', ensureBreakWindows],
  /* The named windows, seeded from the row the two steps above have just
     finished settling — so the seed copies the studio's real schedule and not a
     half-migrated version of it. */
  ['recording hours', ensureRecordingHours],
  /* Both mirrors, once the tables exist. The named windows load FIRST: the
     working-hours mirror publishes them as schedule.entries, so loading it
     first would cache a schedule with no windows in it until the next
     restart. */
  ['recording hours mirror', (db) => recordingHours.load(db)],
  /* After users, whose key created_by points at, and BEFORE the working-hours
     mirror below: work-schedule publishes the closed days as schedule.holidays,
     so a mirror loaded first would cache a schedule with no holidays in it
     until the next restart — the same ordering trap the recording-hours mirror
     above carries a note about. */
  ['holidays', ensureHolidays],
  ['holidays mirror', (db) => holidays.load(db)],
  ['working hours mirror', (db) => workSchedule.load(db)],
  // After users and assets, whose keys it points at.
  ['notifications', ensureNotifications],
  // After work_sessions, whose column it adds.
  ['work session end reason', ensureSessionEndReason],

  // After the reason column, whose values it extends with 'held'.
  ['hold reason', ensureHoldNote],

  // After the reference tables, whose project_categories list `category` points into.
  ['project fields', ensureProjectFields],
  // After the projects table it points at, and after the reference tables
  // whose milestone_types list its milestone_type column holds a key from.
  ['project milestones', ensureProjectMilestones],
  // After projects and users, whose keys it points at.
  ['project supervision', ensureProjectSupervision],
  // After the event log, whose column it adds.
  ['bulk action batches', ensureEventBatches],
  // After notifications, whose column it adds, and after clients and projects.
  ['project review requests', ensureProjectReviews],
  ['timesheets', ensureTimesheets],

  // AFTER the step that creates the table, or a fresh database would have it
  // created NOT NULL and this would find nothing to relax.
  ['timesheet hours only', ensureTimesheetHoursOnly],
  // After the table exists, whose columns it adds.
  ['timesheet entry flag', ensureTimesheetFlag],
  // After the timesheet tables, whose column it adds.
  ['timesheet sub-option column', ensureSubOptionColumn],
  /* After the timesheet tables (whose column it adds) and after assets and
     users (which the sessions table points at with a cascade each). */
  ['tl action', ensureTlReview],
  /* After it, because it adds a column AFTER tl_action and reads as the other
     half of the same feature — a lead's meeting and everybody else's. */
  ['timesheet project meeting', ensureProjectMeetingColumn],
  /* After it, because leave_request_id is added AFTER project_meeting and the
     two are the same table. */
  ['vacation timesheet fill', ensureVacationTimesheetColumns],
  /* After the role-permission tables exist and after role groups, whose
     stored rows it reads. Only ever switches the project read ON. */
  ['project view for editors', ensureProjectViewForEditors],
  // After the step that adds the column, whose values it converts.
  ['tl action rename', ensureTlActionRenamed],
  // After users, whose key every chat table points at.
  ['chat', ensureChat],
  /* Beside the chat tables, though it depends on none of them — one row, no
     foreign keys. The mirror loads here rather than lazily because src/chat.js
     reads it on every group create and every member add, and a lazy first read
     would be one on the first of those. */
  // After the table itself, which ensureProjects creates.
  ['project member provenance', ensureProjectMemberProvenance],
  // After projects and assets, whose keys its assignments point at.
  ['outsource', ensureOutsource],
  /* After users, whose key integration_clients.created_by_id records. Nothing
     else depends on these three and nothing depends on them yet — they are
     storage for a feature deployed separately. */
  ['integration tables', ensureIntegrationTables],
  // After the table exists, and before anything writes to it.
  ['integration idempotency scope', ensureIdempotencyScope],
  // And after the key is scoped, the state the reservation needs.
  ['integration idempotency reservation', ensureIdempotencyReservation],
  /* Straight after the tables above, and owning its own: the module declares
     them and this only calls install(), exactly as ensureIpAllowlist does. */
  ['integration ip allowlist', ensureIntegrationIpAllowlist],
  /* Game Feedback's storage. After assets and projects, whose keys these reference,
     and after users. Nothing reads these yet — they are storage for a feature
     deployed separately, like the integration tables above. */
  ['game feedback tables', ensureGameFeedbackTables],
  // A column on assets, so after anything that rebuilds that table.
  ['assets.needs_tech_art', ensureNeedsTechArt],
  // A column on asset_events, so after anything that repairs that table.
  // On integration_clients, so after the step that creates it.
  ['integration key rotation', ensureKeyRotation],
  ['asset_events.acted_via', ensureActedVia],
  ['integration contract v1', ensureIntegrationContract],
  // On external_feedback, so after the contract step that shapes that table.
  ['feedback destination', ensureFeedbackDestination],
  /* After assets and users, whose keys the history points at, and before the
     mirror below reads the switch. */
  ['asset renaming', ensureAssetRename],
  /* STRAIGHT AFTER ITS TABLE AND NOTHING BETWEEN THEM. The pairing is the
     pattern every settings row in this file follows, and
     tests/asset-rename-migration.test.js asserts this exact adjacency so the
     first request already knows whether the switch is on rather than
     discovering it on the first rename. Prompt 65 put two steps in this gap and
     that test caught it in the frozen run; they belong below. */
  ['asset settings mirror', (db) => require('./asset-settings').load(db)],
  /* After users (whose keys the rows point at) and after timesheet_entries,
     whose window these unlocks are an exception to. */
  ['timesheet day unlocks', ensureTimesheetDayUnlocks],
  /* After users exist (updated_by points at one) and beside the other
     settings sections. The mirror loads straight after, like every other. */
  ['history settings', ensureHistorySettings],
  ['history settings mirror', (db) => require('./history-settings').load(db)],
  ['chat settings', ensureChatSettings],
  ['chat settings mirror', (db) => chatSettings.load(db)],
  /* After timesheet_entries exists (the lines its policy governs) and after the
     reference tables, whose timesheet_categories list the form reads beside
     these numbers. The mirror loads straight after, like every other. */
  ['timesheet settings', ensureTimesheetSettings],
  ['timesheet settings mirror', (db) => timesheetSettings.load(db)],
  // After the tables exist, and reading the window from the module that owns it.
  ['chat attachment expiry repair', ensureChatExpiryRepair],
  // After users and after role_permissions: it touches a column on one and a
  // default on the other.
  ['admin password reset', ensurePasswordReset],
  /* After the step above, which adds users.must_change_password: this adds the
     expiry stamp beside it and the settings table the default lives in. */
  ['password reset defaults', ensurePasswordResetDefaults],
  /* The mirror loads straight after, like every other settings mirror, so the
     first request already reads the row rather than the shipped defaults. */
  ['password reset settings mirror', (db) => require('./reset-password-settings').load(db)],
  // Last: it reads assets.status, which every step above may have changed.
  ['stranded work sessions', closeStrandedSessions],
  ['follow-up indexes', ensureFollowUpIndexes],
  /* After the notifications table, whose column it adds, and after users, which
     reminder_log points at twice. The mirror loads straight after, like every
     other settings mirror, so the first request already reads the row. */
  ['notifications.detail', ensureNotificationDetail],
  ['start-of-day nudges', ensureReminderTables],
  ['nudge settings mirror', (db) => reminderSettings.load(db)],
  /* After users, which user_day_status points at three times, and after the
     work schedule, whose break windows the settings mirror prefills the
     half-day split from on a first run. */
  /* After projects and users, which it points at with a cascade each. */
  ['acting team leads', ensureActingTeamLeads],
  ['leave and idle', ensureDayStatus],
  ['leave settings mirror', (db) => require('./leave-settings').load(db)],
  /* After projects (whose server_folder column it adds) and users (which
     server_events and deletion_requests point at). The mirror loads straight
     after, like every other settings mirror, so the first request already
     knows whether the tab is switched on. */
  ['office file server', ensureServerTab],
  ['server settings mirror', (db) => require('./server-settings').load(db)],
  /* AFTER everything it adds a column or an index to — assets, work_sessions,
     timesheet_days, user_day_status, users — and after projects and clients,
     whose updated_at columns earlier steps add. Its mirror loads straight
     after, like every other settings mirror, so the first request already
     knows whether the API is switched on. */
  ['reporting API', ensureReportingApi],
  ['reporting API mirror', (db) => require('./api-settings').load(db)],
  ['studio theme', ensureTheme],
  ['studio theme mirror', (db) => require('./theme').load(db)],
];

async function run(db, log = console.log) {
  const failed = [];
  for (const [name, step] of STEPS) {
    try {
      await step(db, log);
    } catch (err) {
      // Never block startup on a schema repair: an unmigrated schema still
      // serves most of the app, and the request-level error handler reports
      // what breaks rather than taking the process down.
      failed.push(name);
      log(`Schema: "${name}" could not be applied — ${err.sqlMessage || err.message}`);
    }
  }
  if (failed.length) {
    log(
      `Schema: ${failed.length} of ${STEPS.length} startup repairs did not apply ` +
      `(${failed.join(', ')}). The app is running; parts of it may not work until these are fixed.`
    );
  }
  return { failed };
}

/* STEPS alongside run(), so a test can exercise ONE repair rather than all of
 * them. Not a second way to migrate — startup still calls run() and nothing else
 * should — but a migration test that only cares about one step had to run the
 * whole list to reach it, and the whole list is dozens of DDL statements taking
 * metadata locks on a server shared with every other suite. That turned one test
 * into a measurable source of contention for unrelated ones. */
module.exports = { run, STEPS };
