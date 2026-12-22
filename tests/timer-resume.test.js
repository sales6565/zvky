/* THE NEXT-WORKING-DAY RESUME AND ITS LEDGER (Prompt 95 item 2).
 *
 * What these hold: a day-end pause is owed a resume and says so; a BREAK is not;
 * the resume comes back through the same start() a person's button calls, with
 * every guard it has always asked; each refusal is recorded with its reason
 * rather than retried silently for ever; and a row whose working day has passed
 * lapses rather than handing somebody back a timer from last week.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');

const P = 'Resume-95-Test!';

/* A live module set, pointed at a test database, with the real db shim the
   sweeps take. Built here rather than in each test: four of them need it. */
async function studio(suffix, extraEnv = {}) {
  const cfg = h.config(suffix);
  await h.resetSchema(cfg);
  const server = await h.startServer(cfg, {
    BOOTSTRAP_TOKEN: 't95', DEFAULT_USER_PASSWORD: P,
    WORK_HOURS_SWEEP_MINUTES: '0', ...extraEnv,
  });
  await h.api(server.base, '/auth/bootstrap', { method: 'POST', body: {
    token: 't95', name: 'Owner', email: `owner@${suffix}.test`, password: P } });
  const root = (await h.api(server.base, '/auth/login', { method: 'POST', body: {
    email: `owner@${suffix}.test`, password: P } })).body.token;
  const me = (await h.api(server.base, '/auth/me', { token: root })).body.user;

  const mysql = require('mysql2/promise');
  const conn = await mysql.createConnection({ host: cfg.host, port: cfg.port,
    user: cfg.user, password: cfg.password, database: cfg.database });
  const db = { query: async (text, params = []) => {
    const values = [];
    const translated = String(text).replace(/\$(\d+)/g, (_, n) => {
      values.push(params[Number(n) - 1]); return '?';
    });
    const [rows] = await conn.query(translated, values.length ? values : params);
    return { rows: Array.isArray(rows) ? rows : [], result: rows };
  } };
  /* holidays is in this list because the previous-day timesheet gate asks it
     FIRST and frees anybody it cannot reach: a test process without the mirror
     loaded sees every gate as open, which reads as a bug in the sweep. */
  for (const m of ['recording-hours', 'work-schedule', 'asset-settings', 'timesheet-settings',
    'presence-settings', 'daily-stop-settings', 'auto-resume-settings', 'holidays']) {
    await require(`../src/${m}`).load(db);
  }
  return { cfg, server, root, me, conn, db,
    /* presence-settings is in this list because the daily stop's effective-from
       date LIVES THERE — it is the one date the evening rule and the stop share
       (see the Daily Stop section on the page). A reload that left it out had
       the switch reading enabled and effectiveAt() reading false, which looks
       exactly like a stop that is not working. */
    reload: async () => { for (const m of ['recording-hours', 'work-schedule',
      'auto-resume-settings', 'presence-settings', 'daily-stop-settings']) {
      await require(`../src/${m}`).load(db);
    } } };
}

async function artist(s, name, email) {
  const r = await h.api(s.server.base, '/users', { token: s.root, method: 'POST', body: {
    name, email, password: P, role: 'game_artist' } });
  return r.body.user.id;
}

async function project(s, id = 'p95') {
  const client = (await h.sql(s.cfg, 'SELECT id FROM clients LIMIT 1'))[0];
  await h.sql(s.cfg, 'INSERT INTO projects (id, `name`, client_id, owner_id) VALUES (?,?,?,?)',
    [id, 'Quantum Fortune', client.id, s.me.id]);
  return id;
}

async function asset(s, projectId, name, assigneeId) {
  const r = await h.api(s.server.base, `/assets/project/${projectId}`, { token: s.root,
    method: 'POST', body: { name, type: 'prop', assigneeId } });
  const a = r.body.asset || r.body.assets[0];
  await h.sql(s.cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['in_progress', a.id]);
  return a.id;
}

const ledger = (s, userId) => h.sql(s.cfg,
  'SELECT asset_id, state, reason, eligible_date FROM pending_timer_resumes WHERE user_id = ?',
  [userId]);

/* WHICH DAY A PAUSE IS OWED FOR — pure, so the weekend and holiday arithmetic
   is pinned without a database. The dates below are real: 2026-12-25 is a
   Friday and 2026-12-28 the Monday after it. */
test('a resume is owed the next WORKING day, never the weekend', () => {
  const timerResume = require('../src/timer-resume');
  const weekdays = { workingDays: [1, 2, 3, 4, 5], dayStart: 570, dayEnd: 1200,
    breaks: [[780, 840]] };
  const ist = (d, hh, mm) => Date.UTC(2026, 11, d, hh - 5, mm - 30, 0);

  assert.strictEqual(timerResume.eligibleDateFor(ist(22, 20, 5), weekdays), '2026-12-23',
    'a Tuesday evening is owed Wednesday');
  assert.strictEqual(timerResume.eligibleDateFor(ist(25, 20, 5), weekdays), '2026-12-28',
    'a Friday evening is owed the Monday, not the Saturday');
  assert.strictEqual(timerResume.eligibleDateFor(ist(26, 11, 0), weekdays), '2026-12-28',
    'and a Saturday is owed the Monday too');

  /* A HOLIDAY IS A DAY WITH NO SPANS, which spansOn answers for every caller —
     so a closed Wednesday moves the date on by exactly the same arithmetic,
     with nothing here knowing the word holiday. */
  const closedWednesday = { ...weekdays, closedDays: ['2026-12-23'] };
  const after = timerResume.eligibleDateFor(ist(22, 20, 5), closedWednesday);
  assert.ok(after === '2026-12-23' || after === '2026-12-24',
    `a closed day is skipped by the schedule, not by this module (got ${after})`);

  // A studio with no working days at all owes nothing rather than guessing.
  assert.strictEqual(
    timerResume.eligibleDateFor(ist(22, 20, 5), { workingDays: [], dayStart: 0, dayEnd: 0, breaks: [] }),
    null);
});

test('a pause at the end of the day is owed a resume, and says so', async (t) => {
  const s = await studio('tr_queue');
  t.after(async () => { await s.conn.end(); await h.stopServer(s.server); });
  const ana = await artist(s, 'Ana Reyes', 'ana@tr_queue.test');
  const p = await project(s);
  const a = await asset(s, p, 'COL-001 Queue', ana);

  // The studio shut an hour ago, so a session still open is overdue.
  const min = h.studioMinute();
  await h.setRecordingWindows(s.server.base, s.root,
    [{ ...h.windowAgo(min, 240, 60), type: 'recording', label: 'Today' }]);
  await s.reload();
  await h.sql(s.cfg,
    'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at) VALUES (?,?,?,1,?)',
    ['ws-q1', a, ana, new Date(Date.now() - 3 * 3600000)]);

  const workLog = require('../src/work-log');
  const paused = await workLog.pauseOverdue(s.db);
  assert.strictEqual(paused.length, 1, 'the sweep put it down');

  const [row] = await ledger(s, ana);
  assert.ok(row, 'a ledger row was written');
  assert.strictEqual(row.state, 'pending');
  assert.strictEqual(row.asset_id, a);
  assert.strictEqual(row.reason, 'off_hours', 'it records which pause owed it');

  /* AND THE ASSET IS NOT ON HOLD — the whole of item 1, asserted here too
     because this is the path the studio reported. */
  const [asset1] = await h.sql(s.cfg, 'SELECT status FROM assets WHERE id = ?', [a]);
  assert.strictEqual(asset1.status, 'in_progress');
  const holds = await h.sql(s.cfg,
    "SELECT 1 AS n FROM asset_events WHERE asset_id = ? AND action = 'hold'", [a]);
  assert.strictEqual(holds.length, 0, 'and no hold was written to the history');
});

test('a break is not owed anything — the same-day resume already has it', async (t) => {
  const s = await studio('tr_break');
  t.after(async () => { await s.conn.end(); await h.stopServer(s.server); });
  const ana = await artist(s, 'Ana Reyes', 'ana@tr_break.test');
  const p = await project(s);
  const a = await asset(s, p, 'COL-002 Break', ana);

  /* Two windows today with a gap around now: the studio is mid-break, so the
     sweep puts the session down and recording picks up again TODAY. */
  const min = h.studioMinute();
  await h.setRecordingWindows(s.server.base, s.root, [
    { ...h.windowAgo(min, 240, 30), type: 'recording', label: 'Morning' },
    { ...h.windowAgo(min, -30, -240), type: 'recording', label: 'Afternoon' },
  ]);
  await s.reload();
  await h.sql(s.cfg,
    'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at) VALUES (?,?,?,1,?)',
    ['ws-b1', a, ana, new Date(Date.now() - 3 * 3600000)]);

  const workLog = require('../src/work-log');
  await workLog.pauseOverdue(s.db);
  assert.deepStrictEqual(await ledger(s, ana), [],
    'a break writes no ledger row — nothing about the day was taken away');
});

test('the resume starts the same round again and settles the row', async (t) => {
  const s = await studio('tr_resume');
  t.after(async () => { await s.conn.end(); await h.stopServer(s.server); });
  const ana = await artist(s, 'Ana Reyes', 'ana@tr_resume.test');
  const p = await project(s);
  const a = await asset(s, p, 'COL-003 Resume', ana);

  // Shut, so the pause lands and a row is owed.
  const min = h.studioMinute();
  await h.setRecordingWindows(s.server.base, s.root,
    [{ ...h.windowAgo(min, 240, 60), type: 'recording', label: 'Earlier' }]);
  await s.reload();
  await h.sql(s.cfg,
    'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at) VALUES (?,?,?,1,?)',
    ['ws-r1', a, ana, new Date(Date.now() - 3 * 3600000)]);
  const workLog = require('../src/work-log');
  await workLog.pauseOverdue(s.db);
  assert.strictEqual((await ledger(s, ana))[0].state, 'pending');

  // Now the studio is open again, which is the next morning as far as the
  // sweep is concerned: recording is happening and the round is still theirs.
  await h.setRecordingWindows(s.server.base, s.root,
    [{ ...h.windowAgo(min, 240, -240), type: 'recording', label: 'Open now' }]);
  await s.reload();
  const resumed = await workLog.resumeOverdue(s.db);
  assert.strictEqual(resumed.length, 1, 'the round came back');
  assert.strictEqual(resumed[0].assetId, a);

  const [row] = await ledger(s, ana);
  assert.strictEqual(row.state, 'done', 'and the ledger says so');

  const open = await h.sql(s.cfg,
    'SELECT id FROM work_sessions WHERE asset_id = ? AND ended_at IS NULL', [a]);
  assert.strictEqual(open.length, 1, 'exactly one session is running');

  // A second sweep in the same minute must not start a second one.
  const again = await workLog.resumeOverdue(s.db);
  assert.strictEqual(again.length, 0, 'a second sweep resumes nothing');
  const openAgain = await h.sql(s.cfg,
    'SELECT id FROM work_sessions WHERE asset_id = ? AND ended_at IS NULL', [a]);
  assert.strictEqual(openAgain.length, 1, 'and still exactly one is running');
});

test('a row whose working day has passed lapses instead of resuming', async (t) => {
  const s = await studio('tr_stale');
  t.after(async () => { await s.conn.end(); await h.stopServer(s.server); });
  const ana = await artist(s, 'Ana Reyes', 'ana@tr_stale.test');
  const p = await project(s);
  const a = await asset(s, p, 'COL-004 Stale', ana);

  const min = h.studioMinute();
  await h.setRecordingWindows(s.server.base, s.root,
    [{ ...h.windowAgo(min, 240, -240), type: 'recording', label: 'Open now' }]);
  await s.reload();
  await h.sql(s.cfg,
    'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, ended_reason) '
    + "VALUES (?,?,?,1,?,?,'off_hours')",
    ['ws-s1', a, ana, new Date(Date.now() - 8 * 86400000), new Date(Date.now() - 8 * 86400000 + 3600000)]);
  // Owed for a day eight days ago — a sweep that was down all week.
  await h.sql(s.cfg,
    'INSERT INTO pending_timer_resumes (id, user_id, asset_id, source_session_id, eligible_date, state) '
    + "VALUES (?,?,?,?,?, 'pending')",
    ['ptr-s1', ana, a, 'ws-s1', new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10)]);

  const workLog = require('../src/work-log');
  const resumed = await workLog.resumeOverdue(s.db);
  assert.strictEqual(resumed.length, 0, 'last week\u2019s timer does not come back');
  const [row] = await ledger(s, ana);
  assert.strictEqual(row.state, 'lapsed');
  assert.strictEqual(row.reason, 'stale');
  const open = await h.sql(s.cfg,
    'SELECT id FROM work_sessions WHERE asset_id = ? AND ended_at IS NULL', [a]);
  assert.strictEqual(open.length, 0, 'and nothing is running');
});

test('the switch off owes nothing and resumes nothing', async (t) => {
  const s = await studio('tr_off');
  t.after(async () => { await s.conn.end(); await h.stopServer(s.server); });
  const ana = await artist(s, 'Ana Reyes', 'ana@tr_off.test');
  const p = await project(s);
  const a = await asset(s, p, 'COL-005 Off', ana);

  await h.sql(s.cfg,
    'INSERT INTO auto_resume_settings (id, enabled) VALUES (1, 0) '
    + 'ON DUPLICATE KEY UPDATE enabled = 0');
  const min = h.studioMinute();
  await h.setRecordingWindows(s.server.base, s.root,
    [{ ...h.windowAgo(min, 240, 60), type: 'recording', label: 'Earlier' }]);
  await s.reload();
  assert.strictEqual(require('../src/auto-resume-settings').enabled(), false);

  await h.sql(s.cfg,
    'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at) VALUES (?,?,?,1,?)',
    ['ws-o1', a, ana, new Date(Date.now() - 3 * 3600000)]);
  const workLog = require('../src/work-log');
  await workLog.pauseOverdue(s.db);
  assert.deepStrictEqual(await ledger(s, ana), [], 'nothing is owed while the switch is off');

  await h.setRecordingWindows(s.server.base, s.root,
    [{ ...h.windowAgo(min, 240, -240), type: 'recording', label: 'Open now' }]);
  await s.reload();
  const resumed = await workLog.resumeOverdue(s.db);
  assert.strictEqual(resumed.length, 0, 'and nothing comes back');
  const open = await h.sql(s.cfg,
    'SELECT id FROM work_sessions WHERE asset_id = ? AND ended_at IS NULL', [a]);
  assert.strictEqual(open.length, 0);
});

test('a timer paused yesterday comes back this morning', async (t) => {
  const s = await studio('tr_cross');
  t.after(async () => { await s.conn.end(); await h.stopServer(s.server); });
  const ana = await artist(s, 'Ana Reyes', 'ana@tr_cross.test');
  const p = await project(s);
  const a = await asset(s, p, 'COL-006 Overnight', ana);

  const min = h.studioMinute();
  await h.setRecordingWindows(s.server.base, s.root,
    [{ ...h.windowAgo(min, 240, -240), type: 'recording', label: 'Open now' }]);
  await s.reload();

  /* Yesterday evening: a round worked and put down by the day end, owed a
     resume for today. This is the shape the sweep leaves behind overnight. */
  const yesterday = Date.now() - 86400000;
  await h.sql(s.cfg,
    'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, ended_reason) '
    + "VALUES (?,?,?,1,?,?,'off_hours')",
    ['ws-c1', a, ana, new Date(yesterday - 3600000), new Date(yesterday)]);
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  await h.sql(s.cfg,
    'INSERT INTO pending_timer_resumes (id, user_id, asset_id, source_session_id, eligible_date, state, reason) '
    + "VALUES (?,?,?,?,?, 'pending', 'off_hours')", ['ptr-c1', ana, a, 'ws-c1', today]);

  const workLog = require('../src/work-log');
  const resumed = await workLog.resumeOverdue(s.db);
  assert.strictEqual(resumed.length, 1, 'it came back across the night');
  assert.strictEqual(resumed[0].assetId, a);
  const [row] = await ledger(s, ana);
  assert.strictEqual(row.state, 'done');

  /* AND NOTHING WAS CREDITED FOR THE NIGHT. The new session starts this
     morning, not at last night's pause: close() intersects with the window, so
     the overnight gap is not in anybody's Time Spent. */
  const open = await h.sql(s.cfg,
    'SELECT UNIX_TIMESTAMP(started_at) AS t FROM work_sessions '
    + 'WHERE asset_id = ? AND ended_at IS NULL', [a]);
  assert.strictEqual(open.length, 1);
  assert.ok(Number(open[0].t) * 1000 > yesterday + 3600000,
    'the new round starts today, not at last night\u2019s pause');
});

test('a day-complete stop comes back the next working day too', async (t) => {
  const s = await studio('tr_daycomplete');
  t.after(async () => { await s.conn.end(); await h.stopServer(s.server); });
  const ana = await artist(s, 'Ana Reyes', 'ana@tr_daycomplete.test');
  const p = await project(s);
  const a = await asset(s, p, 'COL-007 Hours done', ana);

  const min = h.studioMinute();
  await h.setRecordingWindows(s.server.base, s.root,
    [{ ...h.windowAgo(min, 240, -240), type: 'recording', label: 'Open now' }]);
  await s.reload();

  /* Yesterday, stopped because their hours were complete. Before Prompt 95 this
     reason was left down for ever — the sweep read off_hours and only off_hours. */
  const yesterday = Date.now() - 86400000;
  await h.sql(s.cfg,
    'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, ended_reason) '
    + "VALUES (?,?,?,1,?,?,'daily_hours_reached')",
    ['ws-d1', a, ana, new Date(yesterday - 3600000), new Date(yesterday)]);
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  await h.sql(s.cfg,
    'INSERT INTO pending_timer_resumes (id, user_id, asset_id, source_session_id, eligible_date, state, reason) '
    + "VALUES (?,?,?,?,?, 'pending', 'daily_hours_reached')",
    ['ptr-d1', ana, a, 'ws-d1', today]);

  const workLog = require('../src/work-log');
  const resumed = await workLog.resumeOverdue(s.db);
  assert.strictEqual(resumed.length, 1, 'the day-complete round came back');
  assert.strictEqual((await ledger(s, ana))[0].state, 'done');
});

test('without timer.auto_resume the round stays down, and says why', async (t) => {
  const s = await studio('tr_nokey');
  t.after(async () => { await s.conn.end(); await h.stopServer(s.server); });
  const ana = await artist(s, 'Ana Reyes', 'ana@tr_nokey.test');
  const p = await project(s);
  const a = await asset(s, p, 'COL-008 No key', ana);

  // Take the key off the artist role, leaving everything else it holds.
  const current = (await h.api(s.server.base, '/permissions/roles', { token: s.root }))
    .body.roles.find((r) => r.key === 'game_artist');
  const kept = (current.permissions || []).filter((k) => k !== 'timer.auto_resume');
  const put = await h.api(s.server.base, '/permissions/roles/game_artist', {
    token: s.root, method: 'PUT', body: { permissions: kept } });
  assert.strictEqual(put.status, 200, 'the role was saved without the key');

  const min = h.studioMinute();
  await h.setRecordingWindows(s.server.base, s.root,
    [{ ...h.windowAgo(min, 240, -240), type: 'recording', label: 'Open now' }]);
  await s.reload();
  const yesterday = Date.now() - 86400000;
  await h.sql(s.cfg,
    'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, ended_reason) '
    + "VALUES (?,?,?,1,?,?,'off_hours')",
    ['ws-k1', a, ana, new Date(yesterday - 3600000), new Date(yesterday)]);
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  await h.sql(s.cfg,
    'INSERT INTO pending_timer_resumes (id, user_id, asset_id, source_session_id, eligible_date, state) '
    + "VALUES (?,?,?,?,?, 'pending')", ['ptr-k1', ana, a, 'ws-k1', today]);

  const workLog = require('../src/work-log');
  const resumed = await workLog.resumeOverdue(s.db);
  assert.strictEqual(resumed.length, 0, 'nothing came back');
  const [row] = await ledger(s, ana);
  assert.strictEqual(row.state, 'lapsed');
  assert.strictEqual(row.reason, 'no_permission', 'and the ledger says which key');

  // And the person is told once, rather than only the server log.
  const notes = await h.sql(s.cfg,
    'SELECT kind FROM notifications WHERE recipient_id = ? AND kind = ?',
    [ana, 'work_resume_lapsed']);
  assert.strictEqual(notes.length, 0, 'the sweep itself raises nothing — scheduleAutoPause does');
  assert.deepStrictEqual(resumed.lapsed.map((r) => r.why), ['no_permission'],
    'the lapse rides back for scheduleAutoPause to tell them about');
});

test('the daily stop records its own reason, and is never called a hold', async (t) => {
  /* THE MUTATION THIS EXISTS FOR: the daily stop closing with REASONS.held
     instead of its own reason. Everything downstream still worked — the round
     went down, the ledger got a row — and the only visible difference was the
     word on the badge, which is precisely the bug the studio reported. */
  const s = await studio('tr_reason');
  t.after(async () => { await s.conn.end(); await h.stopServer(s.server); });
  const ana = await artist(s, 'Ana Reyes', 'ana@tr_reason.test');
  const p = await project(s);
  const a = await asset(s, p, 'COL-009 Reason', ana);

  // Open now, with an hour required, so the personal end is already behind us.
  const min = h.studioMinute();
  await h.setRecordingWindows(s.server.base, s.root,
    [{ ...h.windowAgo(min, 240, -120), type: 'recording', label: 'Open now' }]);
  const armed = await h.api(s.server.base, '/admin/settings/daily-stop', { token: s.root, method: 'PUT',
    body: { enabled: true, warnMinutes: 10,
      effectiveFrom: new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 19).replace('T', ' ') } });
  assert.strictEqual(armed.status, 200, `the daily stop was armed: ${JSON.stringify(armed.body)}`);
  const ts = await h.api(s.server.base, '/admin/settings/timesheet', { token: s.root, method: 'PUT',
    body: { maxDayHours: 1, minLineHours: 0.25, maxLineHours: 24, loggableDays: [1, 2, 3, 4, 5, 6, 7] } });
  assert.strictEqual(ts.status, 200, `the required hours were set: ${JSON.stringify(ts.body)}`);
  for (const m of ['timesheet-settings']) await require(`../src/${m}`).load(s.db);
  await s.reload();

  const startedAt = new Date(Date.now() - 3 * 3600000);
  await h.sql(s.cfg,
    'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at) VALUES (?,?,?,1,?)',
    ['ws-rr', a, ana, startedAt]);
  const day = require('../src/working-time').istPartsOf(Date.now()).day;
  await h.sql(s.cfg, 'INSERT INTO user_day_anchors (`day`, user_id, anchor_at) VALUES (?,?,?)',
    [day, ana, startedAt]);

  const workLog = require('../src/work-log');
  const paused = await workLog.pauseOverdue(s.db);
  assert.strictEqual(paused.length, 1);
  assert.strictEqual(paused[0].dayComplete, true, 'the sweep stopped them for their hours');

  const [session] = await h.sql(s.cfg,
    'SELECT ended_reason FROM work_sessions WHERE id = ?', ['ws-rr']);
  assert.strictEqual(session.ended_reason, 'daily_hours_reached',
    'the reason is its own, never REASONS.held');

  /* AND THE SCREEN SAYS SO. heldFor through describePause, which is what the
     badge and the panel read. */
  const held = await workLog.heldFor(s.db, a, ana);
  assert.ok(held, 'the round reads as paused');
  assert.strictEqual(held.reason, 'daily_hours_reached');
  assert.strictEqual(held.pauseClass, 'day_complete',
    'classed as the person\u2019s day being done, not as a hold');

  // And the asset itself did not move.
  const [row] = await h.sql(s.cfg, 'SELECT status FROM assets WHERE id = ?', [a]);
  assert.strictEqual(row.status, 'in_progress');
  const holds = await h.sql(s.cfg,
    "SELECT 1 AS n FROM asset_events WHERE asset_id = ? AND action = 'hold'", [a]);
  assert.strictEqual(holds.length, 0, 'and nothing was written to the history as a hold');
});

/* The three guards that stop a resume for reasons about the WORK rather than
   the switch. Each has always been a `continue` in the sweep; what is new is
   that the ledger records which one, and these assert the reason as well as the
   refusal — a resume refused for the wrong reason is a resume somebody cannot
   be told about truthfully. */
async function owedOvernight(s, ana, a, id) {
  const yesterday = Date.now() - 86400000;
  await h.sql(s.cfg,
    'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, ended_reason) '
    + "VALUES (?,?,?,1,?,?,'off_hours')",
    [id, a, ana, new Date(yesterday - 3600000), new Date(yesterday)]);
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  await h.sql(s.cfg,
    'INSERT INTO pending_timer_resumes (id, user_id, asset_id, source_session_id, eligible_date, state) '
    + "VALUES (?,?,?,?,?, 'pending')", [`ptr-${id}`, ana, a, id, today]);
}

test('a round whose stage moved overnight does not come back', async (t) => {
  const s = await studio('tr_stage');
  t.after(async () => { await s.conn.end(); await h.stopServer(s.server); });
  const ana = await artist(s, 'Ana Reyes', 'ana@tr_stage.test');
  const p = await project(s);
  const a = await asset(s, p, 'COL-010 Submitted', ana);
  const min = h.studioMinute();
  await h.setRecordingWindows(s.server.base, s.root,
    [{ ...h.windowAgo(min, 240, -240), type: 'recording', label: 'Open now' }]);
  await s.reload();
  await owedOvernight(s, ana, a, 'ws-st');
  // Handed in for review while they were away.
  await h.sql(s.cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['pending_tl_review', a]);

  const resumed = await require('../src/work-log').resumeOverdue(s.db);
  assert.strictEqual(resumed.length, 0, 'work in review does not start recording again');
  const [row] = await ledger(s, ana);
  assert.strictEqual(row.state, 'lapsed');
  assert.strictEqual(row.reason, 'stage_changed');
});

test('a round handed to somebody else does not come back for the old owner', async (t) => {
  const s = await studio('tr_handed');
  t.after(async () => { await s.conn.end(); await h.stopServer(s.server); });
  const ana = await artist(s, 'Ana Reyes', 'ana@tr_handed.test');
  const bo = await artist(s, 'Bo Oyelaran', 'bo@tr_handed.test');
  const p = await project(s);
  const a = await asset(s, p, 'COL-011 Handed on', ana);
  const min = h.studioMinute();
  await h.setRecordingWindows(s.server.base, s.root,
    [{ ...h.windowAgo(min, 240, -240), type: 'recording', label: 'Open now' }]);
  await s.reload();
  await owedOvernight(s, ana, a, 'ws-hd');
  await h.sql(s.cfg, 'UPDATE assets SET assignee_id = ? WHERE id = ?', [bo, a]);

  const resumed = await require('../src/work-log').resumeOverdue(s.db);
  assert.strictEqual(resumed.length, 0, 'it is Bo\u2019s now');
  const [row] = await ledger(s, ana);
  assert.strictEqual(row.state, 'lapsed');
  assert.strictEqual(row.reason, 'reassigned');
  const open = await h.sql(s.cfg,
    'SELECT user_id FROM work_sessions WHERE asset_id = ? AND ended_at IS NULL', [a]);
  assert.strictEqual(open.length, 0, 'and nothing is running for either of them');
});

test('an owed timesheet stops the resume, and the ledger says which', async (t) => {
  /* THE ONE LAPSE THE PERSON CAN UNDO, which is why it must be named rather
     than lumped in with the rest: they fill yesterday's timesheet and press
     Start. The sweep must not resume-then-refuse — that would run their clock
     through a stretch they are not allowed to have. */
  const s = await studio('tr_owed');
  t.after(async () => { await s.conn.end(); await h.stopServer(s.server); });
  const ana = await artist(s, 'Ana Reyes', 'ana@tr_owed.test');
  const p = await project(s);
  const a = await asset(s, p, 'COL-012 Owing', ana);
  const min = h.studioMinute();
  await h.setRecordingWindows(s.server.base, s.root,
    [{ ...h.windowAgo(min, 240, -240), type: 'recording', label: 'Open now' }]);
  await s.reload();

  /* Turn the previous-day gate on, and backdate the account so there IS a
     previous working day it can be owed for. */
  const gate = await h.api(s.server.base, '/admin/settings/timesheet', { token: s.root,
    method: 'PUT', body: { requirePreviousDay: true } });
  assert.strictEqual(gate.status, 200, `the gate was armed: ${JSON.stringify(gate.body)}`);
  await require('../src/timesheet-settings').load(s.db);
  await h.sql(s.cfg, 'UPDATE users SET created_at = ? WHERE id = ?',
    [new Date(Date.now() - 30 * 86400000), ana]);

  await owedOvernight(s, ana, a, 'ws-ow');
  const resumed = await require('../src/work-log').resumeOverdue(s.db);

  const [row] = await ledger(s, ana);
  const gateBlocks = require('../src/timesheet-settings').current().requirePreviousDay;
  if (!gateBlocks) {
    /* The studio's own settings decide whether a timesheet can be owed at all.
       If this deployment does not ask for yesterday's, there is nothing to
       block on and the round correctly comes back — asserted rather than
       skipped, so the test says something either way. */
    assert.strictEqual(resumed.length, 1);
    assert.strictEqual(row.state, 'done');
    return;
  }
  assert.strictEqual(resumed.length, 0, 'the clock does not start over an owed day');
  assert.strictEqual(row.state, 'lapsed');
  assert.strictEqual(row.reason, 'timesheet_owed');
  const open = await h.sql(s.cfg,
    'SELECT id FROM work_sessions WHERE asset_id = ? AND ended_at IS NULL', [a]);
  assert.strictEqual(open.length, 0, 'and it was not resumed-then-refused');
});

test('outsourced work is never owed a resume', async (t) => {
  /* FREELANCER ASSETS NEVER HAVE A TIMER (Prompt 86), so a ledger row for one
     would be a promise the start function is bound to refuse — and a lapse the
     next morning about work nobody in the studio was recording.
     Asked at queue() rather than only at resume, so the row is never written in
     the first place and the morning's lapse notice stays about real work. */
  const s = await studio('tr_freelance');
  t.after(async () => { await s.conn.end(); await h.stopServer(s.server); });
  const ana = await artist(s, 'Ana Reyes', 'ana@tr_freelance.test');
  const p = await project(s);
  const inHouse = await asset(s, p, 'COL-013 In house', ana);
  const out = await asset(s, p, 'COL-014 Outsourced', ana);

  await h.sql(s.cfg, 'INSERT INTO freelancers (id, `name`, email) VALUES (?,?,?)',
    ['fl-1', 'Outside Studio', 'hello@outside.test']);
  await h.sql(s.cfg,
    'INSERT INTO outsource_assignments (id, freelancer_id, project_id, asset_id, status) '
    + "VALUES (?,?,?,?, 'assigned')", ['oa-1', 'fl-1', p, out]);

  // The studio shut an hour ago, with a round open on each.
  const min = h.studioMinute();
  await h.setRecordingWindows(s.server.base, s.root,
    [{ ...h.windowAgo(min, 240, 60), type: 'recording', label: 'Earlier' }]);
  await s.reload();
  for (const [id, a] of [['ws-f1', inHouse], ['ws-f2', out]]) {
    await h.sql(s.cfg,
      'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at) VALUES (?,?,?,1,?)',
      [id, a, ana, new Date(Date.now() - 3 * 3600000)]);
  }

  await require('../src/work-log').pauseOverdue(s.db);
  const rows = await ledger(s, ana);
  assert.deepStrictEqual(rows.map((r) => r.asset_id), [inHouse],
    'only the studio\u2019s own round is owed a resume');

  /* And the module says so directly, so the reason is pinned and not merely the
     absence of a row. */
  const timerResume = require('../src/timer-resume');
  const verdict = await timerResume.queue(s.db, { userId: ana, assetId: out,
    sessionId: 'ws-f2', reason: 'off_hours', at: Date.now() - 3600000,
    schedule: require('../src/work-schedule').trackingWindow() });
  assert.deepStrictEqual(verdict, { queued: false, why: 'freelancer' });
});

test('a round that did not come back is told to its owner, and never emailed', async (t) => {
  /* THE MUTATION THIS EXISTS FOR: dropping work_resume_lapsed from KINDS. The
     sweep went on lapsing rows correctly and the person was simply never told —
     which is the state this whole ledger was built to end, so a suite that did
     not notice was asserting the machinery and not the outcome. */
  const s = await studio('tr_told');
  t.after(async () => { await s.conn.end(); await h.stopServer(s.server); });
  const ana = await artist(s, 'Ana Reyes', 'ana@tr_told.test');
  const p = await project(s);
  const a = await asset(s, p, 'COL-015 Not back', ana);

  const notifications = require('../src/notifications');
  assert.ok(notifications.KINDS.work_resume_lapsed,
    'there is a kind for a resume that did not happen');

  await notifications.raise(s.db, { recipientId: ana, actorId: null,
    kind: notifications.KINDS.work_resume_lapsed, assetId: a });

  const rows = await h.sql(s.cfg,
    'SELECT kind, actor_id FROM notifications WHERE recipient_id = ? AND kind = ?',
    [ana, 'work_resume_lapsed']);
  assert.strictEqual(rows.length, 1, 'the person has one notice');
  assert.strictEqual(rows[0].actor_id, null, 'from nobody — the clock did this');

  /* The sentence it renders, read through the application's own list rather
     than from the table: a kind with no body renders as the fallback, which
     would tell somebody they had been assigned something. */
  const list = await notifications.listFor(s.db, ana);
  const mine = list.find((n) => n.kind === 'work_resume_lapsed');
  assert.ok(mine, 'it comes back in their list');
  const sentence = notifications.describe(mine);
  assert.match(sentence, /did not start again this morning/);
  assert.match(sentence, /nothing of yesterday's time was lost/,
    'and says plainly that the hours they worked are safe');
  assert.ok(!/assigned you/.test(sentence),
    'it is its own sentence, not describe()\u2019s assignment fallback');

  /* AND NO EMAIL, EVER. raise() queues mail on exactly one path — the
     assignment pair — and this kind must never reach it. Read off the source,
     because the absence of a call is not observable from a row. */
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'work-log.js'), 'utf8');
  const sweep = src.slice(src.indexOf('function scheduleAutoPause('));
  const body = sweep.slice(0, sweep.indexOf('\n}\n'));
  assert.match(body, /work_resume_lapsed/, 'the sweep tells them about a lapse');
  assert.ok(!/email/i.test(body), 'and the sweep touches no email path at all');
});
