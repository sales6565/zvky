/* A DAY WORTH MORE THAN THE STUDIO ASKED FOR (Prompt 98).
 *
 * The owner reported a Timesheet figure above the required eight hours. Step 0
 * proved the cause is CONFIGURATION, not arithmetic: the studio's recordable
 * day — 09:30 to 20:00 less 1h30 of breaks — is nine hours against a
 * requirement of eight, and the daily stop that would cut it back ships OFF.
 *
 * So these hold two things. First the guard: when the rule DOES apply to
 * somebody, their counted time for a day can never exceed the requirement.
 * Second the explanation: when it does not apply, the figure is the true one
 * and the screen says which part of the configuration let it through.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');

const P = 'Over-98-Suite!';
const IST = 5.5 * 3600000;
const at = (d, hh, mm = 0) => new Date(Date.parse(`${d}T00:00:00Z`) - IST + (hh * 60 + mm) * 60000);

/* The owner's studio: nine recordable hours against a requirement of eight. */
async function studio(suffix) {
  const cfg = h.config(suffix);
  await h.resetSchema(cfg);
  const server = await h.startServer(cfg, { BOOTSTRAP_TOKEN: 'o98',
    DEFAULT_USER_PASSWORD: P, WORK_HOURS_SWEEP_MINUTES: '0' });
  await h.api(server.base, '/auth/bootstrap', { method: 'POST', body: {
    token: 'o98', name: 'Owner', email: `owner@${suffix}.test`, password: P } });
  const root = (await h.api(server.base, '/auth/login', { method: 'POST', body: {
    email: `owner@${suffix}.test`, password: P } })).body.token;
  const me = (await h.api(server.base, '/auth/me', { token: root })).body.user;

  const mk = async (name, email, role = 'game_artist') => {
    const r = await h.api(server.base, '/users', { token: root, method: 'POST',
      body: { name, email, password: P, role } });
    assert.ok(r.status < 400, `${name}: ${JSON.stringify(r.body)}`);
    return r.body.user.id;
  };
  const ana = await mk('Ana Reyes', `ana@${suffix}.test`);
  const anaTok = (await h.api(server.base, '/auth/login', { method: 'POST', body: {
    email: `ana@${suffix}.test`, password: P } })).body.token;

  await h.setRecordingWindows(server.base, root, [
    { startTime: '09:30', endTime: '11:15', spansMidnight: false, type: 'recording', label: 'Early' },
    { startTime: '11:30', endTime: '13:00', spansMidnight: false, type: 'recording', label: 'Late morning' },
    { startTime: '14:00', endTime: '16:15', spansMidnight: false, type: 'recording', label: 'Afternoon' },
    { startTime: '16:30', endTime: '20:00', spansMidnight: false, type: 'recording', label: 'Evening' },
  ]);
  await h.api(server.base, '/admin/settings/timesheet', { token: root, method: 'PUT', body: {
    maxDayHours: 8, minLineHours: 0.25, maxLineHours: 24, loggableDays: [1, 2, 3, 4, 5] } });

  const client = (await h.sql(cfg, 'SELECT id FROM clients LIMIT 1'))[0];
  await h.sql(cfg, 'INSERT INTO projects (id, `name`, client_id, owner_id) VALUES (?,?,?,?)',
    ['p-o98', 'Quantum Fortune', client.id, me.id]);

  /* A weekday in the past, so the day is a working one whatever day this runs. */
  const istToday = new Date(Date.now() + IST).toISOString().slice(0, 10);
  let d = Date.parse(`${istToday}T00:00:00Z`) - 86400000;
  while ([0, 6].includes(new Date(d).getUTCDay())) d -= 86400000;
  const DAY = new Date(d).toISOString().slice(0, 10);

  const db = await liveDb(cfg);
  for (const m of ['recording-hours', 'timesheet-settings', 'daily-stop-settings',
    'presence-settings', 'holidays']) await require(`../src/${m}`).load(db);

  return { cfg, server, root, me, ana, anaTok, DAY, db,
    asset: async (name, assignee = ana) => {
      const r = await h.api(server.base, '/assets/project/p-o98', { token: root, method: 'POST',
        body: { name, type: 'prop', assigneeId: assignee } });
      assert.ok(r.status < 400, JSON.stringify(r.body));
      const id = (r.body.asset || r.body.assets[0]).id;
      await h.sql(cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['in_progress', id]);
      return id;
    },
    session: async (id, assetId, userId, from, to, reason, round = 1) => {
      await h.sql(cfg,
        'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, ended_reason) '
        + 'VALUES (?,?,?,?,?,?,?)', [id, assetId, userId, round, from, to || null, reason || null]);
    },
    /* The stop armed from before the day, with the anchor the first start would
       have written. The effective date lives in the PRESENCE settings — it is
       the one date the evening rule and the stop share. */
    arm: async (anchorMinute = 570) => {
      /* THROUGH THE ROUTE, not with SQL. The server keeps its own copy of these
         settings in a mirror it fills at boot and on save; a raw UPDATE changes
         the row and leaves the running server believing the stop is still off.
         Two tests failed on exactly that, and the symptom was the endpoint
         answering `not_in_force` for a day the test process had just clipped. */
      const effective = new Date(Date.parse(`${DAY}T00:00:00Z`) - 7 * 86400000)
        .toISOString().slice(0, 19).replace('T', ' ');
      const armed = await h.api(server.base, '/admin/settings/daily-stop', { token: root,
        method: 'PUT', body: { enabled: true, warnMinutes: 10, effectiveFrom: effective } });
      assert.strictEqual(armed.status, 200, `arming: ${JSON.stringify(armed.body)}`);
      const wt = require('../src/working-time');
      const day = wt.istPartsOf(Date.parse(`${DAY}T00:00:00Z`) - IST).day;
      await h.sql(cfg, 'DELETE FROM user_day_anchors WHERE user_id = ?', [ana]);
      await h.sql(cfg, 'INSERT INTO user_day_anchors (`day`, user_id, anchor_at) VALUES (?,?,?)',
        [day, ana, new Date(wt.instantAt(day, anchorMinute))]);
      for (const m of ['daily-stop-settings', 'presence-settings']) await require(`../src/${m}`).load(db);
    },
    stop: async () => { await db.close(); await h.stopServer(server); } };
}

/* A db shim on its own connection, so the suite can call the shared functions
   directly against the fixture's own database rather than the base one. */
async function liveDb(cfg) {
  const mysql = require('mysql2/promise');
  const conn = await mysql.createConnection({ host: cfg.host, port: cfg.port,
    user: cfg.user, password: cfg.password, database: cfg.database });
  return {
    query: async (text, params = []) => {
      const values = [];
      const translated = String(text).replace(/\$(\d+)/g, (_, n) => {
        values.push(params[Number(n) - 1]); return '?';
      });
      const [rows] = await conn.query(translated, values.length ? values : params);
      return { rows: Array.isArray(rows) ? rows : [], result: rows };
    },
    close: () => conn.end(),
  };
}

const hours = (ms) => Math.round((ms / 3600000) * 1000) / 1000;

test('the owner\'s case: nine recordable hours, eight required, the stop off', async (t) => {
  const s = await studio('over_owner');
  t.after(() => s.stop());
  const asset = await s.asset('CHR-200 All day');
  await s.session('w-all', asset, s.ana, at(s.DAY, 9, 30), at(s.DAY, 20, 0), 'off_hours');

  const workLog = require('../src/work-log');
  const perAsset = await workLog.dayTotalFor(s.db, { assetId: asset, userId: s.ana, day: s.DAY });
  /* THE REPORTED FIGURE, and it is the true one: the studio recorded nine hours
     because the studio's day holds nine. */
  assert.ok(hours(perAsset.ms) > 8,
    `the day really is over eight hours: ${hours(perAsset.ms)}h`);
  assert.strictEqual(Math.round(hours(perAsset.ms)), 9, 'nine, which is the recordable day');

  /* AND THE SCREEN SAYS WHY. The reason is read from the configuration of that
     day, not from today's. */
  const got = await h.api(s.server.base,
    `/timesheets/suggest?assetId=${asset}&date=${s.DAY}`, { token: s.anaTok });
  assert.strictEqual(got.status, 200, JSON.stringify(got.body));
  assert.strictEqual(got.body.overReason, 'not_in_force');
  assert.match(got.body.overMessage, /the daily stop was not active on this day/);
  assert.strictEqual(got.body.dailyStopInForce, false);
  assert.ok(got.body.dayAllAssets > 8, 'and the day total is shown beside the asset');
  assert.strictEqual(got.body.requiredHours, 8);
});

test('armed, the same day is clipped to the required hours exactly', async (t) => {
  const s = await studio('over_armed');
  t.after(() => s.stop());
  const asset = await s.asset('CHR-200 All day');
  await s.session('w-all', asset, s.ana, at(s.DAY, 9, 30), at(s.DAY, 20, 0), 'off_hours');
  await s.arm();

  const workLog = require('../src/work-log');
  const perAsset = await workLog.dayTotalFor(s.db, { assetId: asset, userId: s.ana, day: s.DAY });
  assert.strictEqual(hours(perAsset.ms), 8, 'exactly the requirement, not a minute more');

  const whole = await workLog.dayUnionFor(s.db, { userId: s.ana, day: s.DAY });
  assert.strictEqual(hours(whole.ms), 8, 'and the day across every asset likewise');

  const got = await h.api(s.server.base,
    `/timesheets/suggest?assetId=${asset}&date=${s.DAY}`, { token: s.anaTok });
  assert.strictEqual(got.body.overReason, null, 'nothing to explain');
  assert.strictEqual(got.body.overMessage, '');
  assert.strictEqual(got.body.dailyStopInForce, true);
});

test('THE GUARD: with the rule in force, no day exceeds its requirement', async (t) => {
  /* The property the brief asks for, over a generated set rather than one
     shape: whatever the sessions look like, a person the rule covers cannot
     have more counted time in a day than the day asked for. */
  const s = await studio('over_guard');
  t.after(() => s.stop());
  const workLog = require('../src/work-log');

  const shapes = [
    ['one long stretch', [[9, 30, 20, 0]]],
    ['two stretches', [[9, 30, 13, 0], [14, 0, 20, 0]]],
    ['many short ones', [[9, 30, 10, 30], [11, 0, 12, 0], [14, 30, 16, 0], [17, 0, 20, 0]]],
    ['starting late', [[14, 0, 20, 0]]],
    ['straight across lunch', [[12, 0, 17, 0]]],
    ['past the day end', [[18, 0, 23, 0]]],
  ];
  for (const [label, spans] of shapes) {
    await h.sql(s.cfg, 'DELETE FROM work_sessions WHERE user_id = ?', [s.ana]);
    const asset = await s.asset(`CHR-3${shapes.indexOf(shapes.find((x) => x[0] === label))} ${label}`);
    let n = 0;
    for (const [fh, fm, th, tm] of spans) {
      n += 1;
      await s.session(`g-${label.replace(/\W/g, '')}-${n}`, asset, s.ana,
        at(s.DAY, fh, fm), at(s.DAY, th, tm), 'held', n);
    }
    await s.arm(spans[0][0] * 60 + spans[0][1]);
    const whole = await workLog.dayUnionFor(s.db, { userId: s.ana, day: s.DAY });
    assert.ok(hours(whole.ms) <= 8 + 0.001,
      `${label}: the day came to ${hours(whole.ms)}h, above the required 8h`);
  }
});

test('a minute covered twice is counted once', async (t) => {
  /* No route can produce an overlap — POST /:id/start and POST /:id/resume both
     refuse a second timer with a 409 — so this is a guard, not a repair. It is
     worth having because the figure feeds what a person checks their day
     against, and an impossible number cannot be explained after the fact. */
  const s = await studio('over_overlap');
  t.after(() => s.stop());
  const one = await s.asset('CHR-210 First');
  const two = await s.asset('CHR-211 Second');
  await s.session('o-1', one, s.ana, at(s.DAY, 9, 30), at(s.DAY, 20, 0), 'off_hours');
  await s.session('o-2', two, s.ana, at(s.DAY, 10, 0), at(s.DAY, 13, 0), 'submitted');

  const workLog = require('../src/work-log');
  const a = await workLog.dayTotalFor(s.db, { assetId: one, userId: s.ana, day: s.DAY });
  const b = await workLog.dayTotalFor(s.db, { assetId: two, userId: s.ana, day: s.DAY });
  const naive = hours(a.ms + b.ms);
  const whole = await workLog.dayUnionFor(s.db, { userId: s.ana, day: s.DAY });

  assert.ok(naive > 11, `adding the per-asset figures double counts: ${naive}h`);
  assert.strictEqual(hours(whole.ms), 9, 'the union is the day\'s real content');
  assert.strictEqual(whole.overlapped, true, 'and it says the rows overlapped');
  assert.strictEqual(whole.assets, 2);
});

test('concurrent timers are refused, so the overlap cannot arise through a route', async (t) => {
  const s = await studio('over_concurrent');
  t.after(() => s.stop());
  const one = await s.asset('CHR-220 First');
  const two = await s.asset('CHR-221 Second');

  const first = await h.api(s.server.base, `/assets/${one}/start`, { token: s.anaTok, method: 'POST' });
  if (first.status >= 400) {
    /* Outside the studio's hours the start is accepted and put straight down;
       either way what matters is the second one. */
    assert.ok([409, 422].includes(first.status), JSON.stringify(first.body));
  }
  const second = await h.api(s.server.base, `/assets/${two}/start`, { token: s.anaTok, method: 'POST' });
  const open = await h.sql(s.cfg,
    'SELECT asset_id FROM work_sessions WHERE user_id = ? AND ended_at IS NULL', [s.ana]);
  assert.ok(open.length <= 1, `at most one timer runs at a time, found ${open.length}`);
  if (open.length === 1 && second.status < 400) {
    assert.fail('two starts both succeeded with one session open');
  }
});

test('an exempt role is not clipped, and the screen says so', async (t) => {
  const s = await studio('over_exempt');
  t.after(() => s.stop());
  /* The Super Admin holds every key in the catalogue, timer.beyond_daily_hours
     among them — which is the likeliest first reading of "the rule does not
     work", because the owner tests it on their own account. */
  const asset = await s.asset('CHR-230 Owner\'s own', s.me.id);
  await s.session('e-1', asset, s.me.id, at(s.DAY, 9, 30), at(s.DAY, 20, 0), 'off_hours');
  await s.arm();
  await h.sql(s.cfg, 'INSERT INTO user_day_anchors (`day`, user_id, anchor_at) VALUES (?,?,?)',
    [require('../src/working-time').istPartsOf(Date.parse(`${s.DAY}T00:00:00Z`) - IST).day,
      s.me.id, at(s.DAY, 9, 30)]).catch(() => {});

  const dailyStop = require('../src/daily-stop');
  assert.strictEqual(await dailyStop.isExempt(s.db, s.me.id), true, 'a Super Admin is exempt');

  const workLog = require('../src/work-log');
  const perAsset = await workLog.dayTotalFor(s.db, { assetId: asset, userId: s.me.id, day: s.DAY });
  assert.ok(hours(perAsset.ms) > 8, `an exempt person keeps the lot: ${hours(perAsset.ms)}h`);

  const got = await h.api(s.server.base,
    `/timesheets/suggest?assetId=${asset}&date=${s.DAY}`, { token: s.root });
  assert.strictEqual(got.body.overReason, 'exempt');
  assert.match(got.body.overMessage, /your role is exempt from the daily stop/);
  assert.strictEqual(got.body.dailyStopExempt, true);
});

test('a day before the effective date gets the OLD eight-hour day back', async (t) => {
  /* WHAT I EXPECTED, AND WHY IT WAS WRONG.
   *
   * The test first asserted that a day before the effective date keeps a figure
   * above the requirement with the reason `not_in_force`. It cannot: before
   * that date the recording day is the one it always was, and
   * presence.unattendedWindows takes the 19:00-20:00 hour back precisely so a
   * historical evening is not credited with an hour the studio never recorded.
   * The day is therefore eight hours exactly and nothing is over — which is
   * right, and is the opposite of a complaint.
   *
   * So the only way to exceed the requirement is a day the LONGER window covers
   * while the stop does not: no effective date at all, or one in the past with
   * the switch off. That is the owner's shape, and the first test in this file.
   */
  const s = await studio('over_before');
  t.after(() => s.stop());
  const asset = await s.asset('CHR-240 Before the date');
  await s.session('b-1', asset, s.ana, at(s.DAY, 9, 30), at(s.DAY, 20, 0), 'off_hours');

  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 19).replace('T', ' ');
  const armed = await h.api(s.server.base, '/admin/settings/daily-stop', { token: s.root,
    method: 'PUT', body: { enabled: true, warnMinutes: 10, effectiveFrom: tomorrow } });
  assert.strictEqual(armed.status, 200, JSON.stringify(armed.body));

  const got = await h.api(s.server.base,
    `/timesheets/suggest?assetId=${asset}&date=${s.DAY}`, { token: s.anaTok });
  assert.strictEqual(got.body.dailyStopInForce, false, 'on, but not for this day');
  assert.strictEqual(got.body.dayAllAssets, 8,
    'the evening hour is taken back, so the day is the old eight-hour one');
  assert.strictEqual(got.body.overReason, null, 'and so there is nothing to explain');

  /* THE TEST PROCESS HAS ITS OWN MIRRORS, loaded when the studio was built —
     before the PUT above. Without this reload the in-process check below sees a
     presence setting with no effective date and reports no windows, while the
     route (which has reloaded its own) is correct. The assertions through the
     route above already passed; this one is about the same answer read
     directly. */
  for (const m of ['daily-stop-settings', 'presence-settings']) {
    await require(`../src/${m}`).load(s.db);
  }
  const workLog = require('../src/work-log');
  const dsm = require('../src/day-status');
  const wt = require('../src/working-time');
  const day = wt.istPartsOf(Date.parse(`${s.DAY}T00:00:00Z`) - IST).day;
  const windows = await dsm.windowsForSpan(s.db, s.ana,
    wt.instantAt(day, 0), wt.instantAt(day, 0) + 86400000);
  const clock = (ms) => new Date(ms + IST).toISOString().slice(11, 16);
  assert.deepStrictEqual(windows.map((w) => `${clock(w.from)}-${clock(w.to)}`), ['19:00-20:00'],
    'and it is the evening hour, named, rather than the stop');
  assert.strictEqual(Math.round((await workLog.dayUnionFor(s.db,
    { userId: s.ana, day: s.DAY })).ms / 3600000), 8);
});

test('the owner\'s shape needs the longer day WITHOUT the stop', async (t) => {
  /* The configuration that produces the complaint, stated as its own case: the
     20:00 window in force for that day — here through an effective date in the
     PAST — with the stop switched off. Nine recordable hours, eight required,
     nothing to clip them. */
  const s = await studio('over_shape');
  t.after(() => s.stop());
  const asset = await s.asset('CHR-250 Long day');
  await s.session('p-1', asset, s.ana, at(s.DAY, 9, 30), at(s.DAY, 20, 0), 'off_hours');

  /* The date set, the switch then turned off — which is exactly what a studio
     does when it tries the rule and steps back from it. */
  const past = new Date(Date.parse(`${s.DAY}T00:00:00Z`) - 7 * 86400000)
    .toISOString().slice(0, 19).replace('T', ' ');
  let put = await h.api(s.server.base, '/admin/settings/daily-stop', { token: s.root,
    method: 'PUT', body: { enabled: true, warnMinutes: 10, effectiveFrom: past } });
  assert.strictEqual(put.status, 200, JSON.stringify(put.body));
  put = await h.api(s.server.base, '/admin/settings/daily-stop', { token: s.root,
    method: 'PUT', body: { enabled: false, warnMinutes: 10, effectiveFrom: past } });
  assert.strictEqual(put.status, 200, JSON.stringify(put.body));

  const got = await h.api(s.server.base,
    `/timesheets/suggest?assetId=${asset}&date=${s.DAY}`, { token: s.anaTok });
  assert.strictEqual(got.body.dailyStopInForce, false, 'the switch is off');
  assert.strictEqual(got.body.dayAllAssets, 9, 'and the day is the full nine hours');
  assert.strictEqual(got.body.requiredHours, 8);
  assert.strictEqual(got.body.overReason, 'not_in_force');
  assert.match(got.body.overMessage, /the daily stop was not active on this day/);
});

test('the page copy of the reason equals the server copy', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const cut = (text) => {
    const a = text.indexOf('/* ===== MIRROR START: over-required-reason ===== */');
    const b = text.indexOf('/* ===== MIRROR END: over-required-reason ===== */');
    assert.ok(a > 0 && b > a, 'the mirror block is present');
    return text.slice(a, b);
  };
  assert.strictEqual(
    cut(fs.readFileSync(path.join(__dirname, '..', 'src', 'daily-stop.js'), 'utf8')),
    cut(fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8')),
    'character for character');

  /* AND THE REASONS THEMSELVES, so a renamed code fails here rather than
     printing an empty sentence on screen. */
  const dailyStop = require('../src/daily-stop');
  assert.strictEqual(dailyStop.overRequiredReason({ overBy: 0, inForce: false }), null);
  assert.strictEqual(dailyStop.overRequiredReason({ overBy: 1, inForce: false }), 'not_in_force');
  assert.strictEqual(dailyStop.overRequiredReason({ overBy: 1, inForce: true, exempt: true }), 'exempt');
  assert.strictEqual(dailyStop.overRequiredReason({ overBy: 1, inForce: true, exempt: false }),
    'unexplained');
  for (const reason of ['not_in_force', 'exempt', 'unexplained']) {
    assert.ok(dailyStop.overRequiredMessage(reason, { requiredLabel: '8h' }).includes('8h'),
      `${reason} names the requirement`);
  }
  assert.strictEqual(dailyStop.overRequiredMessage(null), '');
});
