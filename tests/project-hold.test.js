/* PUTTING A WHOLE PROJECT ON HOLD (Prompt 82 Part A).
 *
 * ===========================================================================
 * WHAT A HOLD IS, AND THE THREE THINGS IT IS NOT.
 *
 * src/lifecycle.js documents two independent axes on a project before this one:
 * archived (out of the way, gone from visibleProjects for everybody) and closed
 * (the work is finished, its assets read-only). A hold is neither. The project
 * stays visible to exactly the same people, stays in every filter, report and
 * counter, and stays editable; the only thing that stops is the clock.
 *
 * So the risk in this feature is not that it fails to work — it is that it
 * works like one of the other two. Most of this file is about that: the status
 * filters, the counters, the visibility, and the long list of actions that must
 * KEEP working while a project is paused.
 *
 * ===========================================================================
 * THE BLOCKED LIST AND THE ALLOWED LIST ARE BOTH WALKED.
 *
 * lifecycle.HOLD_BLOCKS names three actions and HOLD_ALLOWS names fifteen. A
 * test that only checked the refusals would pass on an implementation that
 * blocked everything — which is exactly what hooking the hold into
 * projectClosedResponse() would have done, and that was the tempting
 * two-line version of this feature.
 */
const test = require('node:test');
const assert = require('node:assert');

const { config, resetSchema, startServer, stopServer, api, openStudio, sql,
  systemClientId, SKIP_REASON } = require('./helpers');

const cfg = config('projecthold');
const PASSWORD = 'Project-Hold-1!';

test('a project on hold', { skip: cfg ? false : SKIP_REASON }, async (t) => {
  let server;
  const token = {};
  const who = {};
  const id = {};
  const call = (p, opts = {}) => api(server.base, p, opts);
  const as = (name, p, opts = {}) => api(server.base, p, { ...opts, token: token[name] });
  const q = (text, params) => sql(cfg, text, params);

  const hold = (name, projectId, body = {}) =>
    as(name, `/projects/${projectId}/hold`, { method: 'POST', body });
  const unhold = (name, projectId, body = {}) =>
    as(name, `/projects/${projectId}/unhold`, { method: 'POST', body });
  const setSwitches = (body) =>
    as('root', '/admin/settings/project-hold', { method: 'PUT', body });

  /* AN ASSET WITH A RUNNING CLOCK, through the route a person really uses, so
     the assignment episode exists and the hold has a real session to stop. */
  const startWork = async (name, assetId) => {
    const res = await as(name, `/assets/${assetId}/start`, { method: 'POST' });
    return res;
  };
  const openSessions = async (projectId) => Number((await q(
    `SELECT COUNT(*) AS n FROM work_sessions w JOIN assets a ON a.id = w.asset_id
      WHERE a.project_id = ? AND w.ended_at IS NULL`, [projectId]))[0].n);

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, {
      BOOTSTRAP_TOKEN: 'project-hold-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
    });
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'project-hold-token', name: 'Root', email: 'root@ph.test', password: PASSWORD } });
    const login = async (email) => (await call('/auth/login', {
      method: 'POST', body: { email, password: PASSWORD } })).body.token;
    token.root = await login('root@ph.test');
    who.root = (await as('root', '/auth/me')).body.user.id;
    await openStudio(server.base, token.root);
    id.client = await systemClientId(server.base, token.root);

    /* CAL NEVER STARTS ANYTHING, and holds work only in the paused project.
       The follow-up test needs somebody who is genuinely on the not-started
       list: Ana starts a timer in an earlier test and is therefore excused from
       it for the honest reason, which is what the first draft tripped over. */
    for (const [name, role] of [['ana', 'game_artist'], ['bo', 'game_artist'],
      ['cal', 'game_artist'], ['lee', 'team_lead']]) {
      const made = await as('root', '/users', { method: 'POST', body: {
        name, email: `${name}@ph.test`, role, password: PASSWORD } });
      assert.strictEqual(made.status, 201, JSON.stringify(made.body));
      who[name] = made.body.user.id;
      token[name] = await login(`${name}@ph.test`);
    }

    const mkProject = async (key, name) => {
      const r = await as('root', '/projects', { method: 'POST',
        body: { name, clientId: id.client, teamLeadIds: [who.lee] } });
      assert.strictEqual(r.status, 201, JSON.stringify(r.body));
      id[key] = r.body.project.id;
    };
    await mkProject('paused', 'Paused Project');
    await mkProject('live', 'Live Project');
    for (const project of [id.paused, id.live]) {
      for (const user of [who.ana, who.bo]) {
        await q('INSERT IGNORE INTO project_members (project_id, user_id) VALUES (?,?)',
          [project, user]);
      }
    }

    const mkAsset = async (key, project, name, assignee) => {
      const r = await as('root', `/assets/project/${project}`, { method: 'POST',
        body: { name, type: 'prop', assigneeId: assignee } });
      assert.strictEqual(r.status, 201, JSON.stringify(r.body));
      id[key] = r.body.asset.id;
    };
    await mkAsset('anaAsset', id.paused, 'Ana Thing', who.ana);
    await mkAsset('boAsset', id.live, 'Bo Thing', who.bo);
    await mkAsset('calAsset', id.paused, 'Cal Thing', who.cal);
  });
  t.after(async () => { if (server) await stopServer(server); });

  // -------------------------------------------------------------------------
  // 1. The migration.
  // -------------------------------------------------------------------------

  await t.test('the migration added the columns, the log and the settings row', async () => {
    const cols = await q(
      `SELECT COLUMN_NAME AS c, COLUMN_DEFAULT AS d FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'projects'
          AND COLUMN_NAME IN ('on_hold','held_at','held_by','hold_reason')`);
    assert.strictEqual(cols.length, 4, `all four columns: ${JSON.stringify(cols)}`);
    const onHold = cols.find((c) => c.c === 'on_hold');
    assert.strictEqual(String(onHold.d), '0', 'and every existing project is off hold');

    for (const table of ['project_hold_log', 'project_hold_settings']) {
      const rows = await q(
        `SELECT COUNT(*) AS n FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [table]);
      assert.strictEqual(Number(rows[0].n), 1, `${table} exists`);
    }

    /* THE COLLATION, which a guard in tests/work-log.test.js caught me on: a
       table created with the server's default instead of the schema's collates
       its CHAR(36) keys differently from the tables it joins to, and on some
       deployments the join then silently matches nothing. Asserted here too,
       beside the tables themselves, because this is where somebody adding a
       third one will look. */
    const schemaCollation = (await q(
      `SELECT DEFAULT_COLLATION_NAME AS c FROM information_schema.SCHEMATA
        WHERE SCHEMA_NAME = DATABASE()`))[0].c;
    for (const table of ['project_hold_log', 'project_hold_settings']) {
      const got = (await q(
        `SELECT TABLE_COLLATION AS c FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [table]))[0].c;
      assert.strictEqual(got, schemaCollation, `${table} uses the schema's collation`);
    }
  });

  // -------------------------------------------------------------------------
  // 2. A held project is NOT archived and NOT closed.
  // -------------------------------------------------------------------------

  await t.test('a held project stays visible, active, and in every count', async () => {
    const countsBefore = (await as('root', '/admin-dashboard')).body.counts;
    const visibleBefore = (await as('ana', '/projects')).body.projects.map((p) => p.id).sort();

    const res = await hold('root', id.paused, { reason: 'the client paused it' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));

    /* THE COUNTS DO NOT MOVE. This is the brief's rule and the one most likely
       to break: a hold that quietly took a project out of "Active" would read
       to a studio head as work that had vanished. */
    const countsAfter = (await as('root', '/admin-dashboard')).body.counts;
    assert.deepStrictEqual(countsAfter, countsBefore,
      'no number on the dashboard moved');

    // AND THE SAME PEOPLE SEE IT, which is what "not archived" means.
    const visibleAfter = (await as('ana', '/projects')).body.projects.map((p) => p.id).sort();
    assert.deepStrictEqual(visibleAfter, visibleBefore, 'the project list is unchanged');

    /* AND THE ROW ITSELF still reads active and open. Read from the database
       rather than a payload, because this is about the columns the status
       filters key on. */
    const row = (await q('SELECT is_active, closed_at, on_hold FROM projects WHERE id = ?',
      [id.paused]))[0];
    assert.strictEqual(Number(row.is_active), 1, 'not archived');
    assert.strictEqual(row.closed_at, null, 'not closed');
    assert.strictEqual(Number(row.on_hold), 1, 'and on hold');
  });

  await t.test('no status filter in src/ treats on_hold as archived or closed', () => {
    /* A GREP-STYLE GUARD, which the brief asks for by name. The danger is not a
       wrong answer today — the test above proves today — it is somebody later
       adding `AND on_hold = 0` to a visibility query because it reads like the
       other two flags. visibleProjects() and lifecycle.projectIsOpen() are the
       two gates that decide who sees a project and whether it takes work, and
       neither may learn about holds. */
    const fs = require('node:fs');
    const path = require('node:path');
    const permissions = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'permissions.js'), 'utf8');
    assert.ok(!/on_hold/.test(permissions),
      'permissions.js — and so visibleProjects — knows nothing about holds');

    const lifecycle = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'lifecycle.js'), 'utf8');
    const open = lifecycle.slice(lifecycle.indexOf('function projectIsOpen'));
    const body = open.slice(0, open.indexOf('\n}'));
    assert.ok(!/on_hold/.test(body),
      'projectIsOpen answers "does this take new work", and a held project does');
  });

  // -------------------------------------------------------------------------
  // 3. What a hold stops, and what it must not.
  // -------------------------------------------------------------------------

  await t.test('the hold stops running timers, with the new reason', async () => {
    await unhold('root', id.paused);
    const started = await startWork('ana', id.anaAsset);
    assert.strictEqual(started.status, 200, JSON.stringify(started.body));
    assert.strictEqual(await openSessions(id.paused), 1, 'a clock is running');

    const res = await hold('root', id.paused, { reason: 'stop the clocks' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.stopped, 1, 'and the caller is told how many it stopped');
    assert.strictEqual(await openSessions(id.paused), 0, 'nothing is still running');

    const reason = (await q(
      `SELECT ended_reason AS r FROM work_sessions w JOIN assets a ON a.id = w.asset_id
        WHERE a.project_id = ? ORDER BY w.started_at DESC LIMIT 1`, [id.paused]))[0].r;
    assert.strictEqual(reason, 'project_hold', 'closed with the project-hold reason');

    /* AND IT IS A PAUSE, not a submission — so the round stays open and Resume
       is what picks it up. Asserted through the shared list rather than the
       string, so a fourth pause reason joins it by being added there. */
    const workLog = require('../src/work-log');
    assert.ok(workLog.PAUSE_REASONS.includes(workLog.REASONS.project_hold),
      'project_hold is a pause reason');
  });

  await t.test('taking it off hold restarts nothing', async () => {
    assert.strictEqual(await openSessions(id.paused), 0, 'nothing running while held');
    const res = await unhold('root', id.paused);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.onHold, false);
    /* THE ABSENCE IS THE FEATURE. Reopening sessions would start the studio's
       clock for everybody on the project at the moment somebody pressed a
       button, possibly overnight. A leave pause behaves the same way. */
    assert.strictEqual(await openSessions(id.paused), 0,
      'and no session was reopened on anybody\'s behalf');
  });

  await t.test('HOLD_BLOCKS: start and resume are refused, by name', async () => {
    await hold('root', id.paused, {});
    const lifecycle = require('../src/lifecycle');
    assert.deepStrictEqual(lifecycle.HOLD_BLOCKS,
      ['accept-and-start', 'resume', 'timer-start'],
      'the named list is what this test walks');

    const start = await startWork('ana', id.anaAsset);
    assert.strictEqual(start.status, 409, JSON.stringify(start.body));
    assert.match(start.body.error, /is on Hold/);
    assert.strictEqual(start.body.projectOnHold, true,
      'and the page is told which refusal this is');

    const resume = await as('ana', `/assets/${id.anaAsset}/resume`, { method: 'POST' });
    assert.strictEqual(resume.status, 409, JSON.stringify(resume.body));
    assert.match(resume.body.error, /is on Hold/);

    /* AND THE REFUSAL NAMES THE PROJECT, because "this project is on Hold" with
       no name is useless to somebody holding work in four of them. */
    assert.match(start.body.error, /Paused Project/);
  });

  await t.test('HOLD_ALLOWS: everything else still works while held', async () => {
    /* THE HALF THAT WOULD HAVE BEEN MISSED. Hooking the hold into
       projectClosedResponse() — the tempting two-line version — would have
       blocked every one of these, and a test that only checked the refusals
       above would have passed on it. */
    const note = await as('ana', `/assets/${id.anaAsset}/notes`, { method: 'POST',
      body: { text: 'a comment while the project is paused' } });
    assert.strictEqual(note.status, 201, `a comment: ${JSON.stringify(note.body)}`);

    /* THE CHECKLIST AS THE ROOT, not as the artist: "the checklist is set by
       whoever added this asset and by its reviewers" is a rule that predates
       this feature, and asking it of Ana tested that rule rather than the
       hold. The first draft of this test did exactly that and failed. */
    const task = await as('root', `/assets/${id.anaAsset}/tasks`, { method: 'POST',
      body: { name: 'something to do when it resumes' } });
    assert.ok(task.status === 201 || task.status === 200,
      `a task: ${task.status} ${JSON.stringify(task.body)}`);

    const edit = await as('root', `/assets/${id.anaAsset}`, { method: 'PATCH',
      body: { priority: 'high' } });
    assert.strictEqual(edit.status, 200, `an asset edit: ${JSON.stringify(edit.body)}`);

    const reassign = await as('root', `/assets/${id.anaAsset}`, { method: 'PATCH',
      body: { assigneeId: who.bo } });
    assert.strictEqual(reassign.status, 200, `a reassignment: ${JSON.stringify(reassign.body)}`);
    await as('root', `/assets/${id.anaAsset}`, { method: 'PATCH',
      body: { assigneeId: who.ana } });

    const editProject = await as('root', `/projects/${id.paused}`, { method: 'PATCH',
      body: { name: 'Paused Project' } });
    assert.strictEqual(editProject.status, 200,
      `a project edit: ${JSON.stringify(editProject.body)}`);

    /* AND THE BOARD STILL ANSWERS, which is "viewing" — the first entry in
       HOLD_ALLOWS and the one whose absence somebody would notice first. */
    const board = await as('ana', `/assets/project/${id.paused}`);
    assert.strictEqual(board.status, 200, 'the board opens');
    assert.ok(board.body.assets.some((a) => a.id === id.anaAsset), 'and lists the work');
  });

  // -------------------------------------------------------------------------
  // 4. Idempotence and concurrency.
  // -------------------------------------------------------------------------

  await t.test('holding twice is one hold, and two at once leave one state', async () => {
    await unhold('root', id.paused);
    const logBefore = Number((await q(
      'SELECT COUNT(*) AS n FROM project_hold_log WHERE project_id = ?', [id.paused]))[0].n);

    const first = await hold('root', id.paused, { reason: 'once' });
    assert.strictEqual(first.status, 200);
    assert.strictEqual(first.body.alreadyOnHold, false);
    const second = await hold('root', id.paused, { reason: 'twice' });
    assert.strictEqual(second.status, 200, 'idempotent, not an error');
    assert.strictEqual(second.body.alreadyOnHold, true);

    const logAfter = Number((await q(
      'SELECT COUNT(*) AS n FROM project_hold_log WHERE project_id = ?', [id.paused]))[0].n);
    assert.strictEqual(logAfter, logBefore + 1,
      'one log row for two presses — the second moved nothing');
    const reason = (await q('SELECT hold_reason AS r FROM projects WHERE id = ?',
      [id.paused]))[0].r;
    assert.strictEqual(reason, 'once', 'and the second press did not overwrite the reason');

    /* TWO AT ONCE. The update puts the row's state in its own WHERE clause, so
       the second of two simultaneous presses updates nothing — which is what
       makes this safe without a lock. Fired together rather than in sequence so
       the test is about the race and not about the order. */
    await unhold('root', id.paused);
    /* THE BASELINE IS TAKEN HERE, immediately before the race, and counts the
       same thing the assertion does. The first draft compared a hold-only count
       against an all-rows baseline taken at the top of the test, which is my
       arithmetic being wrong rather than the code. */
    const holdsBefore = Number((await q(
      "SELECT COUNT(*) AS n FROM project_hold_log WHERE project_id = ? AND action = 'hold'",
      [id.paused]))[0].n);
    const both = await Promise.all([
      hold('root', id.paused, { reason: 'race A' }),
      hold('root', id.paused, { reason: 'race B' }),
    ]);
    assert.ok(both.every((r) => r.status === 200), JSON.stringify(both.map((r) => r.body)));
    assert.strictEqual(both.filter((r) => r.body.alreadyOnHold === false).length, 1,
      'exactly one press moved the flag');
    const holdsAfter = Number((await q(
      "SELECT COUNT(*) AS n FROM project_hold_log WHERE project_id = ? AND action = 'hold'",
      [id.paused]))[0].n);
    assert.strictEqual(holdsAfter, holdsBefore + 1,
      'and the race wrote one log row, not two');
  });

  // -------------------------------------------------------------------------
  // 5. The permission and the scope.
  // -------------------------------------------------------------------------

  await t.test('the key and the scope both govern it', async () => {
    const artist = await hold('ana', id.live, {});
    assert.strictEqual(artist.status, 403,
      `an artist holds no key: ${JSON.stringify(artist.body)}`);

    const root = await hold('root', id.live, {});
    assert.strictEqual(root.status, 200, 'the Super Admin may');
    await unhold('root', id.live);

    /* THE DEFAULT IS AS WIDE AS PROJECT EDIT, which is the brief's rule and is
       pinned against the catalogue rather than against a list of role names. */
    const catalog = require('../src/permission-catalog');
    const roles = require('../src/roles');
    const holders = (key) => roles.roleKeys()
      .filter((k) => { const d = roles.roleDef(k); return d && catalog.BY_KEY.get(key).impliedBy(d); })
      .sort();
    assert.deepStrictEqual(holders('projects.hold'), holders('project.edit'),
      'whoever can edit a project can hold one');
  });

  // -------------------------------------------------------------------------
  // 6. The switches.
  // -------------------------------------------------------------------------

  await t.test('off refuses new holds but still allows release', async () => {
    await unhold('root', id.paused);
    const off = await setSwitches({ enabled: false, requireReason: false });
    assert.strictEqual(off.status, 200, JSON.stringify(off.body));

    const refused = await hold('root', id.paused, {});
    assert.strictEqual(refused.status, 409, JSON.stringify(refused.body));
    assert.strictEqual(refused.body.code, 'hold_disabled');

    /* AND A PROJECT ALREADY HELD CAN STILL BE RELEASED — the asymmetry the
       settings module argues. A switch that could strand work on Hold would be
       worse than no switch at all. */
    await setSwitches({ enabled: true, requireReason: false });
    await hold('root', id.paused, {});
    await setSwitches({ enabled: false, requireReason: false });
    const released = await unhold('root', id.paused);
    assert.strictEqual(released.status, 200,
      `release is never refused: ${JSON.stringify(released.body)}`);
    assert.strictEqual(released.body.onHold, false);
    await setSwitches({ enabled: true, requireReason: false });
  });

  await t.test('a reason is required when the switch says so', async () => {
    await setSwitches({ enabled: true, requireReason: true });
    const bare = await hold('root', id.paused, {});
    assert.strictEqual(bare.status, 422, JSON.stringify(bare.body));
    assert.strictEqual(bare.body.code, 'reason_required');
    assert.strictEqual(bare.body.field, 'reason');

    const blank = await hold('root', id.paused, { reason: '   ' });
    assert.strictEqual(blank.status, 422, 'and whitespace is not a reason');

    const given = await hold('root', id.paused, { reason: 'the client asked us to stop' });
    assert.strictEqual(given.status, 200, JSON.stringify(given.body));
    await unhold('root', id.paused);
    await setSwitches({ enabled: true, requireReason: false });
  });

  // -------------------------------------------------------------------------
  // 7. Nobody is chased for work they cannot start.
  // -------------------------------------------------------------------------

  await t.test('follow-up skips people whose work is all in held projects', async () => {
    /* THROUGH THE REAL ENDPOINT, not through the rule's own function.
     *
     * The first draft called projectHold.stalledByHold() with a hand-rolled db
     * shim and failed for a reason that had nothing to do with the feature: the
     * application's db.query translates $1 placeholders into the driver's ?,
     * and my shim passed them through raw, so the query errored, the catch
     * returned an empty set, and the assertion read as "the rule does not
     * work". Asking GET /admin-dashboard/follow-up instead tests what a studio
     * head actually sees, through the translation layer the application has.
     *
     * CAL HOLDS WORK IN THE PAUSED PROJECT ONLY and Bo holds work in the live
     * one, so a hold on the first must excuse Cal and leave Bo alone — which is
     * the "EVERY asset they hold" half of the rule. */
    await unhold('root', id.paused);
    /* CAL'S ASSET BACK TO CAL, so this test does not depend on another one
       finishing: an earlier test reassigns Ana's asset and puts it back, and if
       it ever fails part-way this one would inherit the wrong owner. */
    await as('root', `/assets/${id.calAsset}`, { method: 'PATCH',
      body: { assigneeId: who.cal } });

    const notStartedIds = async () => {
      const res = await as('root', '/admin-dashboard/follow-up');
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return ((res.body.notStarted || {}).rows || []).map((r) => r.id);
    };

    const before = await notStartedIds();
    assert.ok(before.includes(who.cal),
      `Cal is chased while the project runs: ${JSON.stringify(before)}`);

    await hold('root', id.paused, { reason: 'nobody is chased for this' });
    const after = await notStartedIds();
    assert.ok(!after.includes(who.cal),
      `and not once it is held: ${JSON.stringify(after)}`);
    assert.ok(after.includes(who.bo),
      'while Bo, whose own project is running, is unaffected');

    /* AND SHE COMES BACK when the hold is released, which is the half that
       proves the excusal is not a one-way door. */
    await unhold('root', id.paused);
    const released = await notStartedIds();
    assert.ok(released.includes(who.cal), 'and is chased again once it resumes');
  });

  // -------------------------------------------------------------------------
  // 8. The log, the notices and the dashboard panel.
  // -------------------------------------------------------------------------

  await t.test('the log reads back, and anybody who can see the project may read it',
    async () => {
      /* FROM A KNOWN STATE. An earlier test may have left the project held, and
         a hold that moves nothing writes no row — so the reason this test looks
         for would not be there. Released first, deliberately. */
      await unhold('root', id.paused);
      await hold('root', id.paused, { reason: 'for the log' });
      await unhold('root', id.paused);

      const mine = await as('ana', `/projects/${id.paused}/hold-log`);
      assert.strictEqual(mine.status, 200,
        `an artist on the project may read it: ${JSON.stringify(mine.body)}`);
      assert.ok(mine.body.log.length >= 2, 'both actions are there');
      const actions = mine.body.log.map((l) => l.action);
      assert.ok(actions.includes('hold') && actions.includes('unhold'));
      const held = mine.body.log.find((l) => l.reason === 'for the log');
      assert.ok(held, 'with the reason');
      assert.strictEqual(held.userName, 'Root', 'and who did it');
    });

  await t.test('the team is told, in both directions', async () => {
    await q('DELETE FROM notifications WHERE recipient_id = ?', [who.ana]);
    await hold('root', id.paused, { reason: 'tell them' });
    await unhold('root', id.paused);

    const notices = await q(
      "SELECT kind, detail FROM notifications WHERE recipient_id = ? AND kind = 'project_hold'",
      [who.ana]);
    assert.strictEqual(notices.length, 2, 'one for the hold and one for the release');
    assert.ok(notices.some((n) => /put on Hold/.test(n.detail || '')), 'the hold says so');
    assert.ok(notices.some((n) => /tell them/.test(n.detail || '')), 'with the reason');
    assert.ok(notices.some((n) => /nothing was restarted/i.test(n.detail || '')),
      'and the release says nothing was restarted');
  });

  /* ONE VIEWER WHO HOLDS THE KEY AND STILL CANNOT REACH THE PROJECT.
   *
   * This fixture exists because two mutations survived without it, and both
   * were aimed at the second half of the rule rather than the first:
   *
   *   - removing the mayChange(... canHoldProject) scope check from the hold
   *     route entirely, and
   *   - replacing heldFor()'s visibleProjects() filter with an unscoped query,
   *     so the panel lists the whole studio's held projects.
   *
   * Neither was caught, because every actor in this suite either holds no key
   * at all (an artist, refused by requirePermission before scope is ever
   * consulted) or has projectScope 'all' (Root, who reaches everything). A
   * suite made only of those two can never tell "holds the key AND reaches the
   * project" apart from "holds the key".
   *
   * A coordinator is projectScope 'assigned': they reach a project only
   * through project_coordinators, project_team_leads, project_supervision, or
   * by owning it. So Dee is made a coordinator, granted BOTH keys through a
   * role group (which is also the brief's "grantable to any role via role
   * groups", exercised here rather than asserted in the abstract), and
   * assigned to the live project and not to the paused one. Everything about
   * her is the same for both projects except reach. */
  /* BOTH PROJECT PAYLOADS CARRY THE HOLD, in whichever spelling each uses.
   *
   * THE BUG THIS PINS. src/routes/clients.js builds rows through
   * projectFields(), which renames every column, so a held project arrives
   * there as `onHold`. GET /api/projects answers `{ ...p, ... }` — the raw
   * database row — so the same project arrives there as `on_hold`. The page's
   * adapter knew only the camelCase one, and state.projects is filled from the
   * OTHER route and is what the per-project board reads: so the badge appeared
   * correctly on a project row and the On Hold banner never appeared on a board
   * at all, for any project, ever.
   *
   * A browser test for the artist's board is what caught it, forty-five seconds
   * at a time. This is the two-second version: if a route ever stops carrying
   * the hold, or starts carrying it under a third spelling, it fails here. */
  await t.test('every project payload says whether it is held', async () => {
    await hold('root', id.paused, { reason: 'for the payloads' });

    const list = await as('root', '/projects');
    assert.strictEqual(list.status, 200, JSON.stringify(list.body));
    const listed = (list.body.projects || []).find((p) => p.id === id.paused);
    assert.ok(listed, 'the held project is in GET /projects');
    /* This route spreads the row, so the column's own name is what arrives. */
    assert.ok('on_hold' in listed || 'onHold' in listed,
      `GET /projects carries the hold state: ${Object.keys(listed).join(', ')}`);
    assert.ok(Number(listed.on_hold ?? listed.onHold) === 1,
      `and says it is held: ${JSON.stringify({ on_hold: listed.on_hold, onHold: listed.onHold })}`);

    /* AND THE CLIENT DETAIL, which renames everything. */
    const detail = await as('root', `/clients/${id.client}`);
    assert.strictEqual(detail.status, 200, JSON.stringify(detail.body));
    const inClient = [...(detail.body.client.projects || []),
      ...(detail.body.client.archivedProjects || [])].find((p) => p.id === id.paused);
    assert.ok(inClient, 'the held project is under its client');
    assert.strictEqual(inClient.onHold, true, 'as onHold');
    assert.strictEqual(inClient.holdReason, 'for the payloads', 'with the reason');
    assert.ok(inClient.heldAt, 'and the stamp');

    /* THE PAGE READS WHICHEVER IT IS GIVEN. Both rows through the page's own
       adapter, so a third spelling or a one-sided adapter fails here too. */
    const fs = require('node:fs');
    const path = require('node:path');
    const page = fs.readFileSync(
      path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const from = page.indexOf('/* ===== HOLD MIRROR START');
    const to = page.indexOf('function projectBadge');
    assert.ok(from > 0 && to > from, 'the hold mirror and its adapter are on the page');
    // eslint-disable-next-line no-new-func
    const projectOnHold = new Function(`${page.slice(from, to)}; return projectOnHold;`)();
    assert.strictEqual(projectOnHold(listed), true,
      'the page can read GET /projects\' spelling — this is the bug that shipped');
    assert.strictEqual(projectOnHold(inClient), true,
      'and the client detail\'s spelling');
    assert.strictEqual(projectOnHold({ id: 'x' }), false, 'and neither means no');
    assert.strictEqual(projectOnHold(null), false, 'and nothing means no');

    await unhold('root', id.paused);
  });

  await t.test('holding the key is not reaching the project', async () => {
    const made = await as('root', '/users', { method: 'POST', body: {
      name: 'Dee', email: 'dee@ph.test', role: 'coordinator', password: PASSWORD } });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    who.dee = made.body.user.id;
    token.dee = (await call('/auth/login', { method: 'POST', body: {
      email: 'dee@ph.test', password: PASSWORD } })).body.token;

    const g = await as('root', '/role-groups', { method: 'POST',
      body: { name: 'Hold Coordinators', kind: 'custom' } });
    assert.strictEqual(g.status, 201, JSON.stringify(g.body));
    const perms = await as('root', `/role-groups/${g.body.group.id}/permissions`, {
      method: 'PUT', body: { permissions: ['projects.hold', 'report.admin_dashboard'] } });
    assert.strictEqual(perms.status, 200, JSON.stringify(perms.body));
    const roles = await as('root', `/role-groups/${g.body.group.id}/roles`, {
      method: 'PUT', body: { roles: ['coordinator'] } });
    assert.strictEqual(roles.status, 200, JSON.stringify(roles.body));

    /* ASSIGNED TO THE LIVE PROJECT ONLY. */
    await q('INSERT IGNORE INTO project_coordinators (project_id, user_id) VALUES (?,?)',
      [id.live, who.dee]);

    const me = (await as('dee', '/auth/me')).body.user;
    assert.ok(me.permissions.includes('projects.hold'),
      'the key arrives through the role group');

    /* THE PROJECT SHE REACHES: allowed. Without this half, a mutation that
       refused every coordinator would pass the next assertion for the wrong
       reason. */
    const hers = await hold('dee', id.live, { reason: 'mine to pause' });
    assert.strictEqual(hers.status, 200, JSON.stringify(hers.body));
    await unhold('dee', id.live);

    /* THE PROJECT SHE DOES NOT: refused, and refused for SCOPE, not for the
       key — the message is the out-of-scope one, so a mutation that swapped
       the scope check for a second key check would still fail here. */
    const theirs = await hold('dee', id.paused, { reason: 'not mine' });
    assert.strictEqual(theirs.status, 403, JSON.stringify(theirs.body));
    assert.strictEqual(theirs.body.reason, 'out_of_scope',
      `refused for scope, not for the key: ${JSON.stringify(theirs.body)}`);
    const row = await q('SELECT on_hold FROM projects WHERE id = ?', [id.paused]);
    assert.strictEqual(Number(row[0].on_hold), 0, 'and nothing was held');

    /* AND THE PANEL IS SCOPED THE SAME WAY. She can open the dashboard — that
       is the point of granting report.admin_dashboard — so an empty panel here
       means scope, not a 403. */
    await hold('root', id.paused, { reason: 'held by somebody else' });
    const dash = await as('dee', '/admin-dashboard');
    assert.strictEqual(dash.status, 200, `she can open it: ${JSON.stringify(dash.body)}`);
    const listed = (dash.body.onHold || []).map((r) => r.id);
    assert.ok(!listed.includes(id.paused),
      `a held project she cannot reach is not in her panel: ${JSON.stringify(dash.body.onHold)}`);
    await unhold('root', id.paused);
  });

  await t.test('the On Hold panel lists what the viewer can see, with its counts',
    async () => {
      await hold('root', id.paused, { reason: 'for the panel' });
      const d = await as('root', '/admin-dashboard');
      const rows = d.body.onHold || [];
      const row = rows.find((r) => r.id === id.paused);
      assert.ok(row, `the held project is listed: ${JSON.stringify(rows)}`);
      assert.strictEqual(row.name, 'Paused Project');
      assert.strictEqual(row.reason, 'for the panel');
      assert.strictEqual(row.heldByName, 'Root');
      assert.ok(row.heldAt, 'with the stamp');
      assert.ok(Array.isArray(row.statuses) && row.statuses.length,
        `and the assets by status: ${JSON.stringify(row.statuses)}`);
      assert.ok(row.statuses.every((s) => s.label && typeof s.count === 'number'),
        'each with the studio\'s own label');

      /* AND NOT TO SOMEBODY WHO CANNOT SEE THE PROJECT. Bo is a member of both,
         so a fourth person is made here with nothing — the panel must be empty
         for them rather than merely button-less. */
      const outsider = await as('root', '/users', { method: 'POST', body: {
        name: 'Outsider', email: 'out@ph.test', role: 'game_artist', password: PASSWORD } });
      assert.strictEqual(outsider.status, 201, JSON.stringify(outsider.body));
      const outTok = (await call('/auth/login', { method: 'POST', body: {
        email: 'out@ph.test', password: PASSWORD } })).body.token;
      const theirs = await api(server.base, '/admin-dashboard', { token: outTok });
      if (theirs.status === 200) {
        assert.ok(!(theirs.body.onHold || []).some((r) => r.id === id.paused),
          'a project they cannot see is not in their panel');
      } else {
        assert.strictEqual(theirs.status, 403, 'or they cannot open the dashboard at all');
      }
      await unhold('root', id.paused);
    });
});
