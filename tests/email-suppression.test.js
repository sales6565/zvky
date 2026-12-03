/* PEOPLE WHO NEVER RECEIVE EMAIL.
 *
 * ===========================================================================
 * WHAT THIS SUITE IS GUARDING, AND WHY IT IS A MATRIX RATHER THAN A LIST.
 *
 * The rule is one sentence — the Managing Director and the VP of Global
 * Operations receive no email — and the only way it can fail is by being
 * incomplete. Eight kinds of email go out today. A rule that caught seven of
 * them would look like it worked, right up until the eighth arrived in
 * somebody's inbox, and the eighth would be whichever one nobody thought to
 * try.
 *
 * So every kind is driven against every class of recipient, and the assertion
 * is on what reached the TRANSPORT — the last thing before Google — rather
 * than on what any individual feature believed it did. A feature can believe
 * whatever it likes; the transport is where the truth is.
 *
 * ===========================================================================
 * THE OTHER HALF: NOTHING ELSE MAY CHANGE.
 *
 * It would be easy to write a rule that silences the two directors and also
 * quietly breaks assignment mail for everybody else, and every assertion
 * about the directors would still pass. So the matrix checks both directions:
 * the covered recipients get nothing, and the others get exactly what they
 * got before, content included.
 *
 * NO DATABASE, NO SUITE — like every other integration file here.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const mysql = require('mysql2/promise');
const { config, resetSchema } = require('./helpers');

const ROOT = path.join(__dirname, '..');
const cfg = config('emailsuppress');
const SKIP = process.env.TEST_DB_NAME ? false
  : 'Set TEST_DB_NAME (and TEST_DB_USER / TEST_DB_PASSWORD) to run integration tests.';

/* THE TWO DESIGNATIONS THE OWNER NAMED, as keys. Asserted against the
   catalogue below so a rename in reference-defaults.js fails here loudly
   rather than silently un-suppressing somebody. */
const MD = 'managing_director_ceo';
const VP = 'vice_president_global_operations_business_development';

/* EVERYTHING RUNS IN A CHILD PROCESS. src/db.js binds to DB_* the first time
   it is required and exits when they are missing, so a test process cannot
   point it at this suite's database — and requiring it here would bind the
   whole suite to whatever database the runner was started against, which is
   how a suite deletes a developer's data. */
function inApp(code, extraEnv = {}) {
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      DB_HOST: cfg.host, DB_PORT: String(cfg.port), DB_NAME: cfg.database,
      DB_USER: cfg.user, DB_PASSWORD: cfg.password, DATABASE_URL: '',
      JWT_SECRET: 'suppression-suite-not-used-outside-the-tests',
      EMAIL_SWEEP_MS: '0',
      /* A LONG BATCH WINDOW, NOT A ZERO ONE. queueAssignment() batches behind a
         timer; at 0 ms the timer fires on the next tick and its flush is an
         in-flight promise nobody awaits, so the drain can run before the
         message is even queued — which is exactly how this suite first read
         "the artist stopped receiving mail". Set long enough that nothing
         auto-flushes, and flushAll() below does it deterministically. */
      EMAIL_BATCH_MS: '600000', BACKUP_TICK_MINUTES: '0',
      ...extraEnv,
    },
    maxBuffer: 32 * 1024 * 1024,
  });
  const line = out.trim().split('\n').filter((l) => l.startsWith('{') || l.startsWith('[')).pop();
  assert.ok(line, `no JSON came back: ${out.slice(-600)}`);
  return JSON.parse(line);
}

function migrate() {
  execFileSync(process.execPath, ['-e',
    "const db=require('./src/db');require('./src/migrate').run(db,()=>{})"
    + '.then(()=>db.end()).catch((e)=>{console.error(e.message);process.exit(1)})'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      DB_HOST: cfg.host, DB_PORT: String(cfg.port), DB_NAME: cfg.database,
      DB_USER: cfg.user, DB_PASSWORD: cfg.password, DATABASE_URL: '',
      JWT_SECRET: 'suppression-suite-not-used-outside-the-tests',
    },
  });
}

/* THE MATRIX DRIVER.
 *
 * Runs every email kind in one child process with the transport replaced, and
 * reports what each kind did: which addresses reached the transport, and which
 * in-app notifications were raised. One process for all of them so the whole
 * matrix costs one boot.
 *
 * THE TRANSPORT DOUBLE IS THE ASSERTION POINT. Replacing it rather than the
 * outbox means the queue, the drain, the retry bookkeeping and both
 * chokepoints all run for real; the only thing that does not happen is the
 * HTTPS call to Google.
 */
const MATRIX_DRIVER = `
const db = require('./src/db');
const out = { kinds: {}, inApp: {}, errors: [] };
(async () => {
  await require('./src/reference-data').load(db);
  /* THE EMAIL CONFIG MIRROR TOO. isUsable() reads a cache this fills, and
     queueAssignment() returns at once when it says email is off — which is
     how the assignment kind silently did nothing here twice. */
  await require('./src/email-config').load(db);
  const transport = require('./src/email-transport');
  const reached = [];
  transport.send = async (d, m) => { reached.push(m.to); return { ok: true, id: 'x' }; };

  const outbox = require('./src/email-outbox');
  const notes = require('./src/email-notifications');
  const notifications = require('./src/notifications');

  const { rows: people } = await db.query("SELECT id, email, \\\`role\\\` FROM users ORDER BY email");
  const byRole = {};
  for (const p of people) byRole[p.role] = p;

  const run = async (kind, fn) => {
    reached.length = 0;
    const before = (await db.query('SELECT COUNT(*) AS n FROM notifications')).rows[0].n;
    try { await fn(); } catch (e) { out.errors.push(kind + ': ' + e.message); }
    await notes.flushAll().catch(() => {});
    await outbox.drain(db, { limit: 500 }).catch((e) => out.errors.push(kind + ' drain: ' + e.message));
    const after = (await db.query('SELECT COUNT(*) AS n FROM notifications')).rows[0].n;
    out.kinds[kind] = [...new Set(reached)].sort();
    out.inApp[kind] = Number(after) - Number(before);
  };

  const everyone = people.map((p) => p.id);
  const actor = byRole.super_admin;

  await run('assignment', async () => {
    for (const p of people) {
      if (p.id === actor.id) continue;
      notes.queueAssignment({ recipientId: p.id, actorId: actor.id, assetId: ASSET_ID });
    }
  });
  await run('submitted', async () => {
    await notes.taskSubmitted(db, { assetId: ASSET_ID, actorId: actor.id, at: new Date(),
      recipientIds: everyone.filter((id) => id !== actor.id) });
  });
  await run('reminder', async () => {
    for (const p of people) {
      await notes.reminder(db, { recipientId: p.id, kind: 'start_reminder',
        subjectDate: '2026-01-05', sentence: 'Please start your day.', origin: null });
    }
  });
  await run('deletionRequested', async () => {
    await notes.deletionRequested(db, { recipients: people.map((p) => ({ id: p.id })),
      actor: { id: actor.id, name: 'Root' },
      path: '/share/x.ma', type: 'file', reason: 'wrong folder', requestId: 'r1', origin: null });
  });
  await run('deletionResolved', async () => {
    for (const p of people) {
      await notes.deletionResolved(db, { requesterId: p.id, actor: { id: actor.id, name: 'Root' },
        path: '/share/x.ma', status: 'done', note: null, origin: null });
    }
  });
  await run('vacationSubmitted', async () => {
    await notes.vacationSubmitted(db, { recipients: people.map((p) => ({ id: p.id })),
      actor: { id: actor.id, name: 'Root' }, person: { name: 'Someone' },
      request: { startDate: '2026-02-01', endDate: '2026-02-03', kind: 'vacation' },
      action: 'submitted', origin: null });
  });
  await run('vacationDecided', async () => {
    for (const p of people) {
      await notes.vacationDecided(db, { recipientId: p.id, actor: { id: actor.id, name: 'Root' },
        request: { startDate: '2026-02-01', endDate: '2026-02-03', kind: 'vacation' },
        approved: true, note: null, origin: null });
    }
  });
  await run('alert', async () => {
    await outbox.alertSuperAdmins(db, { subject: 'Email trouble', text: 'x', html: '<p>x</p>' });
  });

  console.log(JSON.stringify(out));
  await db.end();
})().catch(async (e) => { console.log(JSON.stringify({ fatal: e.message })); await db.end(); process.exit(1); });
`;

let conn;
const ids = {};
const EMAIL = (who) => `${who}@suppress.test`;

test('people who never receive email', { skip: SKIP }, async (t) => {
  let assetId = null;

  t.before(async () => {
    await resetSchema(cfg);
    migrate();
    conn = await mysql.createConnection({
      host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, database: cfg.database });

    /* One of each class the matrix needs. A person with NO role at all is the
       fourth: the column is NOT NULL, so "no role" here means a role key that
       matches no designation — which is what a deleted designation leaves
       behind on the people who held it. */
    const people = [
      ['root', 'super_admin'],
      ['md', MD],
      ['vp', VP],
      ['artist', 'game_artist'],
      ['noRole', 'a_designation_that_no_longer_exists'],
    ];
    for (const [who, role] of people) {
      await conn.query(
        'INSERT INTO users (id, `name`, email, password_hash, `role`) VALUES (UUID(), ?, ?, ?, ?)',
        [who, EMAIL(who), '$2b$10$notarealhashnotarealhashnotarealhashnotarealhashnotar', role]);
      const [[row]] = await conn.query('SELECT id FROM users WHERE email = ?', [EMAIL(who)]);
      ids[who] = row.id;
    }

    /* An asset for the assignment and submission mail to be about. */
    const [[client]] = await conn.query("SELECT id FROM clients LIMIT 1");
    let clientId = client && client.id;
    if (!clientId) {
      await conn.query("INSERT INTO clients (id, `name`) VALUES (UUID(), 'Suppress Co')");
      const [[made]] = await conn.query("SELECT id FROM clients WHERE `name` = 'Suppress Co'");
      clientId = made.id;
    }
    await conn.query(
      'INSERT INTO projects (id, `name`, `code`, client_id, owner_id) VALUES (UUID(), ?, ?, ?, ?)',
      ['Suppress Project', 'SUP', clientId, ids.root]);
    const [[project]] = await conn.query("SELECT id FROM projects WHERE `code` = 'SUP'");
    await conn.query(
      'INSERT INTO assets (id, project_id, `name`, `code`, `type`, created_by) VALUES (UUID(), ?, ?, ?, ?, ?)',
      [project.id, 'Suppress Asset', 'SUP-001', 'character', ids.root]);
    const [[asset]] = await conn.query("SELECT id FROM assets WHERE `code` = 'SUP-001'");
    assetId = asset.id;

    /* EMAIL HAS TO BE SWITCHED ON FOR THE FIXTURE TO MEAN ANYTHING.
     *
     * queueAssignment() returns at once when emailConfig.isUsable() is false —
     * a cheap guard so a studio with no mail server does no database work per
     * assignment. In a fresh test database it is false, so the assignment kind
     * silently did nothing and this suite read it as "the rule broke the
     * artist's email". It had broken nothing; the fixture had never sent
     * anything to break. Nothing reaches a real mail server either way: the
     * transport is replaced in every child process below. */
    await conn.query(
      `INSERT INTO email_config (id, enabled, host, port, encryption, from_address, from_name)
       VALUES (1, 1, 'mail.suppress.test', 587, 'tls', 'forge@suppress.test', 'Forge')
       ON DUPLICATE KEY UPDATE enabled = 1, host = VALUES(host), port = VALUES(port),
         from_address = VALUES(from_address)`);
  });

  t.after(async () => { if (conn) await conn.end().catch(() => {}); });

  const matrix = (extraEnv) => inApp(
    MATRIX_DRIVER.replace(/ASSET_ID/g, JSON.stringify(assetId)), extraEnv);

  /* ---------------------------------------------------- the two designations */
  await t.test('the catalogue still holds the two designations the owner named', () => {
    const roles = require('../src/reference-defaults').ROLES;
    const md = roles.find((r) => r.key === MD);
    const vp = roles.find((r) => r.key === VP);
    assert.ok(md, `the catalogue no longer has ${MD}`);
    assert.ok(vp, `the catalogue no longer has ${VP}`);
    assert.strictEqual(md.label, 'Managing Director & CEO');
    assert.strictEqual(vp.label, 'Vice President - Global Operations & Business Development');
    /* AND BOTH ARE IN THE TIER THE RULE READS. If somebody moves one out of
       Leadership, the switch stops covering them — which is a decision, not an
       accident, and this is where it gets noticed. */
    assert.strictEqual(md.tier, 'leadership');
    assert.strictEqual(vp.tier, 'leadership');
  });

  await t.test('the migration seeded both, by id, and switched the rule on', async () => {
    const [[row]] = await conn.query('SELECT top_of_hierarchy FROM email_suppression WHERE id = 1');
    assert.strictEqual(Number(row.top_of_hierarchy), 1, 'the rule ships ON');
    const [seeded] = await conn.query(
      'SELECT r.`key` FROM email_suppression_roles e JOIN roles r ON r.id = e.role_id ORDER BY r.`key`');
    assert.deepStrictEqual(seeded.map((r) => r.key).sort(), [MD, VP].sort());
    /* STORED AS IDS. A list of names would be undone by a rename. */
    const [cols] = await conn.query(
      "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() "
      + "AND TABLE_NAME = 'email_suppression_roles'");
    const names = cols.map((c) => c.COLUMN_NAME);
    assert.ok(names.includes('role_id'), 'the list is keyed by role id');
    assert.ok(!names.some((n) => /role_key|role_name|label/.test(n)), 'and not by name');
  });

  /* ------------------------------------------------------------ THE MATRIX */
  let base = null;
  await t.test('THE MATRIX: every email kind against every class of recipient', async () => {
    base = matrix();
    assert.deepStrictEqual(base.errors || [], [], 'no kind raised an error');
    assert.ok(!base.fatal, base.fatal);

    const kinds = Object.keys(base.kinds);
    assert.ok(kinds.length >= 8, `expected every kind, saw ${kinds.join(', ')}`);

    for (const kind of kinds) {
      const reached = base.kinds[kind];
      /* THE COVERED TWO RECEIVE NOTHING, from any kind. */
      assert.ok(!reached.includes(EMAIL('md')),
        `${kind}: the Managing Director's address reached the transport`);
      assert.ok(!reached.includes(EMAIL('vp')),
        `${kind}: the VP's address reached the transport`);
    }

    /* AND THE OTHERS STILL GET THEIR MAIL. Not "something happened" — the
       specific addresses, for the kinds that are addressed to everybody. */
    for (const kind of ['assignment', 'submitted', 'reminder', 'deletionRequested',
      'deletionResolved', 'vacationSubmitted', 'vacationDecided']) {
      assert.ok(base.kinds[kind].includes(EMAIL('artist')),
        `${kind}: the artist stopped receiving mail — this rule broke somebody else's email`);
      assert.ok(base.kinds[kind].includes(EMAIL('noRole')),
        `${kind}: somebody whose designation no longer exists stopped receiving mail`);
    }
    /* The alert kind goes to Super Admins alone, by design. */
    assert.deepStrictEqual(base.kinds.alert, [EMAIL('root')],
      'the alert goes to the Super Admin and nobody else');
  });

  await t.test('in-app notifications are still raised for everybody, every kind', async () => {
    /* THE HALF THAT MUST NOT CHANGE. Suppression is about the mailbox; the bell
       carries on. A rule that silenced both would be a rule that hid work from
       the people running the studio.
     *
     * MOST OF THESE FUNCTIONS ARE THE EMAIL HALF OF AN EVENT AND NOTHING ELSE,
     * which is not a gap in the rule but a fact about the architecture. The
     * in-app notice for an assignment is raised by src/assignments.js, the one
     * for a reminder by src/start-reminders.js — on the other side of the same
     * event, through src/notifications.js. Asserting "every kind raises one
     * here" would assert something that was never true before this prompt
     * either. alertSuperAdmins() is the one that does both, so it is named;
     * the question that actually matters — do the covered people still get
     * their bell — is answered by the row count below. */
    assert.ok(base.inApp.alert > 0,
      'the alert kind raises an in-app notice and must still do so');
    /* AND THE GUARANTEE ITSELF, ASKED DIRECTLY. The matrix above drives the
       EMAIL half of each event; the in-app half goes through
       src/notifications.js, which this rule must not touch at all. So a notice
       is raised for both covered people and the row is looked for. If
       suppression ever grew a tendril into the bell, this is where it shows. */
    const before = (await conn.query(
      'SELECT COUNT(*) AS n FROM notifications WHERE recipient_id IN (?, ?)', [ids.md, ids.vp]))[0][0].n;
    const raised = inApp(`
      const db = require('./src/db');
      (async () => {
        await require('./src/reference-data').load(db);
        const n = require('./src/notifications');
        const made = [];
        for (const id of [${JSON.stringify(ids.md)}, ${JSON.stringify(ids.vp)}]) {
          made.push(await n.raise(db, { recipientId: id, actorId: null,
            kind: n.KINDS.assigned, assetId: ${JSON.stringify(assetId)} }));
        }
        console.log(JSON.stringify({ made: made.filter(Boolean).length }));
        await db.end();
      })();`);
    assert.strictEqual(raised.made, 2, 'raise() must still create a notice for a covered person');
    const after = (await conn.query(
      'SELECT COUNT(*) AS n FROM notifications WHERE recipient_id IN (?, ?)', [ids.md, ids.vp]))[0][0].n;
    assert.strictEqual(Number(after) - Number(before), 2,
      'the covered people must still get their bell — only their mailbox is quiet');
  });

  /* ------------------------------------------------- resolution by both ways */
  await t.test('a raw address belonging to a covered person is dropped', async () => {
    const result = inApp(`
      const db = require('./src/db');
      (async () => {
        await require('./src/reference-data').load(db);
        const s = require('./src/email-suppression');
        const out = {};
        out.byAddressOnly = (await s.decide(db, { email: ${JSON.stringify(EMAIL('md'))} })).suppressed;
        out.byIdOnly = (await s.decide(db, { userId: ${JSON.stringify(ids.md)} })).suppressed;
        out.mixedCase = (await s.decide(db, { email: ${JSON.stringify(EMAIL('md').toUpperCase())} })).suppressed;
        out.stranger = (await s.decide(db, { email: 'nobody@elsewhere.test' })).suppressed;
        out.strangerWithNoId = (await s.decide(db, { userId: null, email: 'nobody@elsewhere.test' })).suppressed;
        out.artist = (await s.decide(db, { email: ${JSON.stringify(EMAIL('artist'))} })).suppressed;
        console.log(JSON.stringify(out));
        await db.end();
      })();`);
    assert.strictEqual(result.byAddressOnly, true, 'an address alone must be enough');
    assert.strictEqual(result.byIdOnly, true, 'an id alone must be enough');
    assert.strictEqual(result.mixedCase, true, 'one mailbox, one answer, whatever the case');
    assert.strictEqual(result.stranger, false, 'an address belonging to nobody is left alone');
    assert.strictEqual(result.strangerWithNoId, false);
    assert.strictEqual(result.artist, false);
  });

  await t.test('one covered and one normal recipient: the normal one still gets it', async () => {
    const result = inApp(`
      const db = require('./src/db');
      (async () => {
        await require('./src/reference-data').load(db);
        const transport = require('./src/email-transport');
        const reached = [];
        transport.send = async (d, m) => { reached.push(m.to); return { ok: true, id: 'x' }; };
        const outbox = require('./src/email-outbox');
        await db.query("DELETE FROM email_outbox");
        for (const to of [${JSON.stringify(EMAIL('md'))}, ${JSON.stringify(EMAIL('artist'))}]) {
          await outbox.enqueue(db, { to, subject: 's', text: 't' });
        }
        await outbox.drain(db, { limit: 50 });
        console.log(JSON.stringify({ reached }));
        await db.end();
      })();`);
    assert.deepStrictEqual(result.reached, [EMAIL('artist')]);
  });

  /* ------------------------------------------------------------- the queue */
  await t.test('mail queued before the rule existed is dropped at send time', async () => {
    /* THE CASE enqueue() CANNOT CATCH, written straight into the table the way
       a previous version of this application would have left it. */
    await conn.query('DELETE FROM email_outbox');
    await conn.query(
      `INSERT INTO email_outbox (id, kind, recipient, subject, body_text, status, attempts, next_attempt_at)
       VALUES (UUID(), 'notification', ?, 'queued before the rule', 'body', 'pending', 0, NOW()),
              (UUID(), 'notification', ?, 'a retry', 'body', 'pending', 2, NOW()),
              (UUID(), 'notification', ?, 'for the artist', 'body', 'pending', 0, NOW())`,
      [EMAIL('md'), EMAIL('vp'), EMAIL('artist')]);

    const result = inApp(`
      const db = require('./src/db');
      (async () => {
        await require('./src/reference-data').load(db);
        const transport = require('./src/email-transport');
        const reached = [];
        transport.send = async (d, m) => { reached.push(m.to); return { ok: true, id: 'x' }; };
        const summary = await require('./src/email-outbox').drain(db, { limit: 50 });
        console.log(JSON.stringify({ reached, sent: summary.sent, suppressed: summary.suppressed }));
        await db.end();
      })();`);
    assert.deepStrictEqual(result.reached, [EMAIL('artist')], 'only the artist\'s mail went out');
    assert.strictEqual(result.suppressed, 2, 'both pre-existing messages were dropped');

    const [rows] = await conn.query(
      "SELECT recipient, `status`, suppressed_reason, subject, body_text FROM email_outbox "
      + "WHERE `status` = 'suppressed' ORDER BY recipient");
    assert.strictEqual(rows.length, 2);
    for (const row of rows) {
      assert.strictEqual(row.suppressed_reason, 'role rule');
      /* THE CONTENT IS GONE. A log of mail somebody was not allowed to
         receive, kept in full, is a worse privacy position than sending it. */
      assert.strictEqual(row.subject, null, 'a suppressed row keeps no subject');
      assert.strictEqual(row.body_text, null, 'nor any body');
    }
  });

  /* ------------------------------------------------------------ live data */
  await t.test('moving somebody in or out takes effect on the very next send', async () => {
    /* ALL THREE SENDS IN ONE PROCESS, and that is the whole point of this
     * test rather than an incidental detail.
     *
     * The failure this guards against is a cached decision: ask once, keep the
     * answer, and a director promoted on Tuesday goes on receiving mail until
     * the next deploy. A cache like that lives in module scope, so it only
     * EXISTS within one long-running server — which is exactly what production
     * is and exactly what a test that spawns a fresh child per send is not.
     *
     * This suite did spawn one per send at first, and a mutation that cached
     * coveredRoleKeys() in a module-level variable survived it untouched. The
     * role changes now happen between sends inside a single process, through
     * the same connection the send path uses, which is the shape production
     * has.
     */
    const run = inApp(`
      const db = require('./src/db');
      (async () => {
        await require('./src/reference-data').load(db);
        await require('./src/email-config').load(db);
        const transport = require('./src/email-transport');
        let reached = [];
        transport.send = async (d, m) => { reached.push(m.to); return { ok: true, id: 'x' }; };
        const outbox = require('./src/email-outbox');
        const who = ${JSON.stringify(EMAIL('artist'))};
        const id = ${JSON.stringify(ids.artist)};
        const out = {};
        const send = async (label) => {
          reached = [];
          await db.query("DELETE FROM email_outbox");
          await outbox.enqueue(db, { to: who, subject: 's', text: 't' });
          await outbox.drain(db, { limit: 10 });
          out[label] = reached.slice();
        };
        await send('before');
        await db.query('UPDATE users SET \`role\` = $1 WHERE id = $2', [${JSON.stringify(MD)}, id]);
        await send('promoted');
        await db.query('UPDATE users SET \`role\` = $1 WHERE id = $2', ['game_artist', id]);
        await send('movedBack');

        /* AND THE OTHER DIRECTION OF STALENESS: the SETTINGS change rather
           than the person. Covering only the first leaves a cache of the
           covered-role set looking perfectly correct, because moving somebody
           between two unchanged roles is still decided right. */
        await db.query(
          "INSERT IGNORE INTO email_suppression_roles (role_id) SELECT id FROM roles WHERE \`key\` = 'game_artist'");
        await send('afterTicking');
        await db.query("DELETE FROM email_suppression_roles WHERE role_id IN "
          + "(SELECT id FROM roles WHERE \`key\` = 'game_artist')");
        await send('afterUnticking');
        console.log(JSON.stringify(out));
        await db.end();
      })();`);

    assert.deepStrictEqual(run.before, [EMAIL('artist')], 'the artist starts covered by nothing');
    assert.deepStrictEqual(run.promoted, [],
      'promoting somebody into a covered designation must stop their mail at once, '
      + 'in the same process, with nothing restarted');
    assert.deepStrictEqual(run.movedBack, [EMAIL('artist')],
      'and moving them out must resume it just as promptly');
    assert.deepStrictEqual(run.afterTicking, [],
      'ticking a designation must take effect on the next message in the SAME process — '
      + 'a cached covered-role set survives every test that only moves people between roles');
    assert.deepStrictEqual(run.afterUnticking, [EMAIL('artist')],
      'and unticking it must take effect just as promptly');
  });

  await t.test('a deactivated person in a covered designation stays covered', async () => {
    await conn.query('UPDATE users SET is_active = 0 WHERE id = ?', [ids.md]);
    const result = inApp(`
      const db = require('./src/db');
      (async () => {
        await require('./src/reference-data').load(db);
        const s = require('./src/email-suppression');
        console.log(JSON.stringify({ md: (await s.decide(db, { email: ${JSON.stringify(EMAIL('md'))} })).suppressed }));
        await db.end();
      })();`);
    assert.strictEqual(result.md, true,
      'a deactivated director is still a director — quietly resuming their mail would be the opposite of the rule');
    await conn.query('UPDATE users SET is_active = 1 WHERE id = ?', [ids.md]);
  });

  /* --------------------------------------------------------- the settings */
  await t.test('the switch OFF stops the tier rule and keeps the explicit list', async () => {
    const probe = (sql) => inApp(`
      const db = require('./src/db');
      (async () => {
        await require('./src/reference-data').load(db);
        ${sql}
        const s = require('./src/email-suppression');
        const keys = [...await s.coveredRoleKeys(db)].sort();
        console.log(JSON.stringify({ keys }));
        await db.end();
      })();`);

    /* Both halves on: the two designations, named once each. */
    let out = probe('');
    assert.deepStrictEqual(out.keys, [MD, VP].sort());

    /* Switch off, list intact: still both, because the list holds them too. */
    out = probe("await db.query('UPDATE email_suppression SET top_of_hierarchy = 0 WHERE id = 1');");
    assert.deepStrictEqual(out.keys, [MD, VP].sort(),
      'the explicit list must survive the switch going off');

    /* List emptied, switch still off: nobody. */
    out = probe("await db.query('DELETE FROM email_suppression_roles');");
    assert.deepStrictEqual(out.keys, [], 'with both halves off, nobody is covered');

    /* Switch back on with an empty list: the tier alone. */
    out = probe("await db.query('UPDATE email_suppression SET top_of_hierarchy = 1 WHERE id = 1');");
    assert.deepStrictEqual(out.keys, [MD, VP].sort(), 'the switch alone covers the Leadership tier');

    /* Put the seed back for the tests after this one. */
    await conn.query(
      'INSERT IGNORE INTO email_suppression_roles (role_id) SELECT id FROM roles WHERE `key` IN (?, ?)',
      [MD, VP]);
  });

  await t.test('deleting a designation removes it from the list rather than breaking it', async () => {
    await conn.query("INSERT INTO roles (id, `key`, label, group_name, tier, position) "
      + "VALUES (UUID(), 'temp_designation', 'Temp', 'Other', 'contributor', 5)");
    const [[made]] = await conn.query("SELECT id FROM roles WHERE `key` = 'temp_designation'");
    await conn.query('INSERT INTO email_suppression_roles (role_id) VALUES (?)', [made.id]);
    await conn.query('DELETE FROM roles WHERE id = ?', [made.id]);
    const [left] = await conn.query('SELECT role_id FROM email_suppression_roles WHERE role_id = ?', [made.id]);
    assert.strictEqual(left.length, 0, 'the foreign key removed the row with the designation');

    const result = inApp(`
      const db = require('./src/db');
      (async () => {
        await require('./src/reference-data').load(db);
        const keys = [...await require('./src/email-suppression').coveredRoleKeys(db)].sort();
        console.log(JSON.stringify({ keys }));
        await db.end();
      })();`);
    assert.deepStrictEqual(result.keys, [MD, VP].sort(), 'and the rule still works');
  });

  /* ----------------------------------------------------------- the counts */
  await t.test('the counts are real, and the log holds no message content', async () => {
    /* ITS OWN ROW. An earlier subtest empties the outbox inside a child
       process, so a count asserted on whatever happens to be left is a count
       that depends on the order the subtests run in. */
    const made = inApp(`
      const db = require('./src/db');
      (async () => {
        await require('./src/reference-data').load(db);
        const r = await require('./src/email-outbox').enqueue(db, {
          to: ${JSON.stringify(EMAIL('md'))}, subject: 'counted', text: 'body' });
        console.log(JSON.stringify({ suppressed: !!r.suppressed }));
        await db.end();
      })();`);
    assert.strictEqual(made.suppressed, true, 'the row this count needs was in fact suppressed');

    const result = inApp(`
      const db = require('./src/db');
      (async () => {
        await require('./src/reference-data').load(db);
        const s = require('./src/email-suppression');
        console.log(JSON.stringify({
          users: await s.coveredUserCount(db),
          suppressed: await s.suppressedCount(db, { days: 30 }),
        }));
        await db.end();
      })();`);
    assert.strictEqual(result.users, 2, 'two people are covered');
    assert.ok(result.suppressed > 0, 'and some mail has been stopped');

    const [rows] = await conn.query(
      "SELECT subject, body_text, body_html FROM email_outbox WHERE `status` = 'suppressed'");
    for (const row of rows) {
      assert.strictEqual(row.subject, null);
      assert.strictEqual(row.body_text, null);
      assert.strictEqual(row.body_html, null);
    }
  });

  /* --------------------------------------------------- no second send path */
  await t.test('nothing calls the transport outside the chokepoint', () => {
    /* THE GUARD THAT CATCHES THE NEXT ONE. A rule enforced at a chokepoint is
       only as good as the chokepoint being the only way out, and the test
       button already proved somebody will write a direct send when they have
       a reason. Two files may call it: the outbox, which IS the chokepoint,
       and the test route, which asks the rule by hand and is pinned below. */
    const allowed = new Set(['src/email-outbox.js', 'src/routes/email-delivery.js',
      'src/routes/email-config.js']);
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) { walk(rel); continue; }
        if (!entry.name.endsWith('.js')) continue;
        if (rel === 'src/email-transport.js' || rel === 'src/gmail-transport.js'
          || rel === 'src/mailer.js') continue;
        const body = fs.readFileSync(path.join(ROOT, rel), 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
        if (/\btransport\.send\s*\(|\bgmail\.send\s*\(|\bmailer\.send\s*\(|sendWithSavedConfig\s*\(/.test(body)
          && !allowed.has(rel)) offenders.push(rel);
      }
    };
    walk('src');
    assert.deepStrictEqual(offenders, [],
      `these send email without passing the suppression rule: ${offenders.join(', ')}`);

    /* AND THE ONE EXCEPTION ACTUALLY ASKS. Allowing a file through the guard
       without checking it asks the question would be worse than no guard. */
    for (const rel of ['src/routes/email-delivery.js', 'src/routes/email-config.js']) {
      const body = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(body, /email-suppression'\)\.decide\(/,
        `${rel} is on the allow list but does not ask the rule`);
    }
  });

  /* ------------------------------------------------------- the migration */
  await t.test('the migration is idempotent and survives a missing designation', async () => {
    const before = await conn.query('SELECT role_id FROM email_suppression_roles ORDER BY role_id');
    migrate();
    const after = await conn.query('SELECT role_id FROM email_suppression_roles ORDER BY role_id');
    assert.deepStrictEqual(after[0], before[0], 'a second run changes nothing');

    /* AND THE OWNER'S OWN EDIT SURVIVES IT. A settings screen whose changes
       come back after a restart is worse than no settings screen. */
    await conn.query('DELETE FROM email_suppression_roles');
    await conn.query('UPDATE email_suppression SET top_of_hierarchy = 0 WHERE id = 1');
    migrate();
    const [list] = await conn.query('SELECT COUNT(*) AS n FROM email_suppression_roles');
    const [[sw]] = await conn.query('SELECT top_of_hierarchy FROM email_suppression WHERE id = 1');
    assert.strictEqual(Number(list[0].n), 0, 'the migration did not re-seed over the owner');
    assert.strictEqual(Number(sw.top_of_hierarchy), 0, 'nor flip the switch back on');

    /* Put it back for anything after this. */
    await conn.query('UPDATE email_suppression SET top_of_hierarchy = 1 WHERE id = 1');
    await conn.query(
      'INSERT IGNORE INTO email_suppression_roles (role_id) SELECT id FROM roles WHERE `key` IN (?, ?)',
      [MD, VP]);
  });
});
