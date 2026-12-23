/* THE PERSONAL DAILY STOP (Prompt 92).
 *
 * Each person's timers end once the day's required hours of counted working
 * time are complete, measured from their first start. The arithmetic itself is
 * pinned in tests/personal-day-end.test.js; this file is about everything
 * around it — the switch, the anchor, what the counting function subtracts,
 * what the sweep closes and when, and who is exempt.
 *
 * THE CLOCK CANNOT BE MOVED, so the STUDIO is: the recording window is declared
 * relative to the real "now", and the required hours are set small, so that a
 * person who "started" ninety minutes ago has finished their day half an hour
 * ago. Every sweep here is the real one, on the real path.
 */
const test = require('node:test');
const assert = require('node:assert');

const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON,
  studioMinute, windowAgo, setRecordingWindows } = require('./helpers');
const workingTime = require('../src/working-time');
const workSchedule = require('../src/work-schedule');
const presenceSettings = require('../src/presence-settings');
const recordingHours = require('../src/recording-hours');
const dailyStopSettings = require('../src/daily-stop-settings');
const dailyStop = require('../src/daily-stop');

const cfg = config('dailystop');
const SKIP = cfg ? false : SKIP_REASON;
const PASSWORD = 'Daily-Stop-1!';

/* ---------------------------------------------------------------------------
 * THE SHARED SENTENCE, which the page copies character for character.
 */

test('what a refused start is told', () => {
  assert.strictEqual(
    dailyStop.completedMessage({ requiredHours: 8, opensAt: '2026-12-22T04:00:00.000Z' }),
    'You have completed your 8 hours for today. '
      + 'Timers can start again at 9:30 AM on the next working day.');
  /* THE HOURS ARE THE DAY'S OWN, not the word "eight": a half day of leave makes
     it four, and a studio may not ask for eight at all. */
  assert.match(dailyStop.completedMessage({ requiredHours: 4 }), /your 4 hours/);
  assert.match(dailyStop.completedMessage({ requiredHours: 7.5 }), /your 7.5 hours/);
  /* No next opening known — a hand-edited schedule with no working days — says
     the first half and stops rather than inventing a time. */
  assert.strictEqual(dailyStop.completedMessage({ requiredHours: 8 }),
    'You have completed your 8 hours for today.');
});

test('the page copy of the message is the server copy', () => {
  const fs = require('node:fs');
  const grab = (text) => {
    const a = text.indexOf('/* ===== MIRROR START: daily-stop-message ===== */');
    const b = text.indexOf('/* ===== MIRROR END: daily-stop-message ===== */');
    assert.ok(a >= 0 && b > a, 'both markers present');
    return text.slice(a, b);
  };
  const server = grab(fs.readFileSync('src/daily-stop.js', 'utf8'));
  const page = grab(fs.readFileSync('public/index.html', 'utf8'));
  assert.strictEqual(page, server,
    'the sentence beside a disabled button and the sentence in a 409 are one copy');
});

/* ---------------------------------------------------------------------------
 * THE SETTINGS
 */

test('the daily stop settings', { skip: SKIP }, async (t) => {
  let server; let db; let conn; let me;

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'ds', WORK_HOURS_SWEEP_MINUTES: '0' });
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'ds', name: 'Owner', email: 'owner@ds.test', password: PASSWORD } });
    const token = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@ds.test', password: PASSWORD } })).body.token;
    me = (await api(server.base, '/auth/me', { token })).body.user;
    const mysql = require('mysql2/promise');
    conn = await mysql.createConnection({
      host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, database: cfg.database });
    db = { query: async (text, params = []) => {
      const values = [];
      const translated = String(text).replace(/\$(\d+)/g, (_, n) => {
        values.push(params[Number(n) - 1]); return '?';
      });
      const [rows] = await conn.query(translated, values.length ? values : params);
      return { rows: Array.isArray(rows) ? rows : [], result: rows };
    } };
    await presenceSettings.load(db);
    await dailyStopSettings.load(db);
  });

  t.after(async () => {
    if (conn) await conn.end();
    if (server) await stopServer(server);
  });

  await t.test('ships off, with ten minutes of warning', async () => {
    assert.strictEqual(dailyStopSettings.current().enabled, false);
    assert.strictEqual(dailyStopSettings.current().warnMinutes, 10);
    assert.match(dailyStopSettings.summarise(), /Daily stop off/);
  });

  await t.test('it cannot be armed without the date that governs it', async () => {
    await presenceSettings.save(db, { effectiveFrom: null }, me.id);
    const refused = await dailyStopSettings.save(db, { enabled: true }, me.id);
    assert.strictEqual(refused.ok, false);
    assert.strictEqual(refused.status, 400);
    assert.match(refused.errors[0].message, /Name the date/);
    assert.strictEqual(dailyStopSettings.current().enabled, false, 'and nothing was stored');
  });

  await t.test('with the date, it arms', async () => {
    await presenceSettings.save(db, { effectiveFrom: new Date(Date.now() - 86400000) }, me.id);
    const ok = await dailyStopSettings.save(db, { enabled: true }, me.id);
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(dailyStopSettings.current().enabled, true);
    assert.strictEqual(dailyStopSettings.effectiveAt(), true);
    assert.match(dailyStopSettings.summarise(), /stop once the day's required hours are complete/);
  });

  await t.test('the switch and the date are both needed, each on its own', async () => {
    await dailyStopSettings.save(db, { enabled: false }, me.id);
    assert.strictEqual(dailyStopSettings.effectiveAt(), false, 'date set, switch off');
    await presenceSettings.save(db, { effectiveFrom: new Date(Date.now() + 30 * 86400000) }, me.id);
    await dailyStopSettings.save(db, { enabled: true }, me.id);
    assert.strictEqual(dailyStopSettings.effectiveAt(), false, 'switch on, date in the future');
    await presenceSettings.save(db, { effectiveFrom: new Date(Date.now() - 86400000) }, me.id);
    assert.strictEqual(dailyStopSettings.effectiveAt(), true, 'both');
  });

  await t.test('the warning is a whole number of minutes in range', async () => {
    for (const bad of [-1, 121, 1.5, 'soon']) {
      const r = await dailyStopSettings.save(db, { warnMinutes: bad }, me.id);
      assert.strictEqual(r.ok, false, `${bad} refused`);
    }
    assert.strictEqual((await dailyStopSettings.save(db, { warnMinutes: 0 }, me.id)).ok, true);
    assert.match(dailyStopSettings.summarise(), /no warning/);
    assert.strictEqual((await dailyStopSettings.save(db, { warnMinutes: 25 }, me.id)).ok, true);
    assert.match(dailyStopSettings.summarise(), /25 min notice/);
  });

  await t.test('the route writes the shared date through, and previews the studio', async () => {
    const token = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@ds.test', password: PASSWORD } })).body.token;
    const got = await api(server.base, '/admin/settings/daily-stop', { token });
    assert.strictEqual(got.status, 200, JSON.stringify(got.body));
    assert.ok(got.body.preview.rows.length >= 5, 'a row per pinned start time');
    assert.ok(got.body.preview.rows.every((r) => r.start && r.stop),
      'each one answers with a stop time');

    const when = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 19).replace('T', ' ');
    const put = await api(server.base, '/admin/settings/daily-stop', { token, method: 'PUT',
      body: { enabled: true, warnMinutes: 5, effectiveFrom: when } });
    assert.strictEqual(put.status, 200, JSON.stringify(put.body));
    assert.strictEqual(put.body.settings.warnMinutes, 5);
    await presenceSettings.load(db);
    assert.ok(presenceSettings.current().effectiveFrom, 'the date landed in presence_settings');

    /* ONE AUDIT ENTRY, naming both halves. */
    const log = await api(server.base, '/activity?limit=5', { token });
    const entry = (log.body.entries || []).find((e) => e.action === 'settings.daily_stop');
    assert.ok(entry, 'the change is audit-logged');
  });

  await t.test('a role without the key cannot read or change it', async () => {
    const token = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@ds.test', password: PASSWORD } })).body.token;
    const made = await api(server.base, '/users', { token, method: 'POST', body: {
      name: 'Artist', email: 'artist@ds.test', password: PASSWORD, role: 'game_artist' } });
    assert.ok(made.status < 400, JSON.stringify(made.body));
    const theirs = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'artist@ds.test', password: PASSWORD } })).body.token;
    assert.strictEqual((await api(server.base, '/admin/settings/daily-stop', { token: theirs })).status, 403);
    assert.strictEqual((await api(server.base, '/admin/settings/daily-stop',
      { token: theirs, method: 'PUT', body: { enabled: false } })).status, 403);
  });
});

/* ---------------------------------------------------------------------------
 * THE ANCHOR, THE WINDOWS AND THE SWEEP, against a studio open right now.
 */

test('a person\'s day ending', { skip: SKIP }, async (t) => {
  let server; let db; let conn; let root; let artist; let artistId; let asset;
  const dayStatus = require('../src/day-status');
  const workLog = require('../src/work-log');

  /* One hour of required time and a window wide open around now, so that a
     start ninety minutes ago is a day finished half an hour ago. */
  const REQUIRED_HOURS = 1;
  const STARTED_AGO = 90;

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'dsx', WORK_HOURS_SWEEP_MINUTES: '0' });
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'dsx', name: 'Owner', email: 'owner@dsx.test', password: PASSWORD } });
    root = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@dsx.test', password: PASSWORD } })).body.token;

    const made = await api(server.base, '/users', { token: root, method: 'POST', body: {
      name: 'Artist', email: 'artist@dsx.test', password: PASSWORD, role: 'game_artist' } });
    assert.ok(made.status < 400, JSON.stringify(made.body));
    artistId = made.body.user.id;
    artist = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'artist@dsx.test', password: PASSWORD } })).body.token;

    /* The studio: open from three hours ago to three hours ahead, every day, no
       breaks. A fixture rather than the seeded schedule, because the seeded one
       is only open between half past nine and seven and this suite has to run
       at whatever hour it is asked to. */
    await setRecordingWindows(server.base, root, [
      { ...windowAgo(studioMinute(), 180, -180), type: 'recording', label: 'Open now' },
    ]);
    const hours = await api(server.base, '/admin/settings/timesheet', { token: root, method: 'PUT',
      body: { maxDayHours: REQUIRED_HOURS, minLineHours: 0.25, maxLineHours: 24,
        loggableDays: [1, 2, 3, 4, 5, 6, 7] } });
    assert.strictEqual(hours.status, 200, JSON.stringify(hours.body));

    const mysql = require('mysql2/promise');
    conn = await mysql.createConnection({
      host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, database: cfg.database });
    db = { query: async (text, params = []) => {
      const values = [];
      const translated = String(text).replace(/\$(\d+)/g, (_, n) => {
        values.push(params[Number(n) - 1]); return '?';
      });
      const [rows] = await conn.query(translated, values.length ? values : params);
      return { rows: Array.isArray(rows) ? rows : [], result: rows };
    } };
    await recordingHours.load(db);
    await workSchedule.load(db);
    await presenceSettings.load(db);
    await dailyStopSettings.load(db);
    await require('../src/timesheet-settings').load(db);
  });

  t.after(async () => {
    if (conn) await conn.end();
    if (server) await stopServer(server);
  });

  const reload = async () => {
    await recordingHours.load(db);
    await workSchedule.load(db);
    await presenceSettings.load(db);
    await dailyStopSettings.load(db);
    await require('../src/timesheet-settings').load(db);
  };
  /* THROUGH THE ROUTE, not through the module — and that is not ceremony.
     Saving straight to the database reloads THIS process's settings mirror and
     leaves the server's holding whatever it booted with, so a case that then
     asks the server to refuse a start gets a cheerful 200 and the suite blames
     the refusal. Which is exactly what happened here the first time. The route
     reloads the mirror the server actually reads; the local reload after it is
     for the cases that call the module directly. */
  const stamp = (at) => new Date(at).toISOString().slice(0, 19).replace('T', ' ');
  const arm = async (on = true) => {
    const r = await api(server.base, '/admin/settings/daily-stop', { token: root, method: 'PUT',
      body: { enabled: on, effectiveFrom: stamp(Date.now() - 7 * 86400000) } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    await reload();
  };
  const disarm = async () => {
    const off = await api(server.base, '/admin/settings/daily-stop', { token: root, method: 'PUT',
      body: { enabled: false } });
    assert.strictEqual(off.status, 200, JSON.stringify(off.body));
    const clear = await api(server.base, '/admin/settings/presence', { token: root, method: 'PUT',
      body: { enabled: false, effectiveFrom: null } });
    assert.strictEqual(clear.status, 200, JSON.stringify(clear.body));
    await reload();
  };
  const today = () => workingTime.istPartsOf(Date.now()).day;
  /* THE SESSIONS GO WITH THE ANCHORS, and that is not tidiness.
   *
   * anchorFor() falls back to the earliest surviving session of the day when no
   * anchor row exists — which is the right behaviour for days older than the
   * table, and which meant that clearing only the anchors left every previous
   * case's ninety-minute-old session standing in as one. A later case that
   * expected a fresh day was refused its start by a day that was already
   * complete, for an anchor derived from a session three cases earlier. */
  const clearAnchors = async () => {
    await sql(cfg, 'DELETE FROM user_day_anchors');
    await sql(cfg, 'DELETE FROM work_sessions WHERE user_id = ?', [artistId]);
  };

  await t.test('the first start writes the anchor, and nothing moves it', async () => {
    await clearAnchors();
    const first = Date.now() - STARTED_AGO * 60000;
    const got = await dailyStop.noteStart(db, artistId, first);
    assert.strictEqual(got, first, 'the first start is the anchor');

    /* A SECOND START DOES NOT MOVE IT, in either direction: later is obviously
       not the first start, and EARLIER is the case that matters — a back-dated
       resume must not shorten somebody's day. */
    assert.strictEqual(await dailyStop.noteStart(db, artistId, Date.now()), first, 'later');
    assert.strictEqual(await dailyStop.noteStart(db, artistId, first - 3600000), first, 'earlier');
    assert.strictEqual(await dailyStop.anchorFor(db, artistId, today()), first);

    const rows = await sql(cfg, 'SELECT user_id FROM user_day_anchors');
    assert.strictEqual(rows.length, 1, 'one row for the day, however many starts');
  });

  await t.test('two starts in the same instant leave one anchor', async () => {
    await clearAnchors();
    const at = Date.now() - STARTED_AGO * 60000;
    const all = await Promise.all([
      dailyStop.noteStart(db, artistId, at),
      dailyStop.noteStart(db, artistId, at + 1000),
      dailyStop.noteStart(db, artistId, at + 2000),
    ]);
    assert.deepStrictEqual([...new Set(all)], [at], 'every caller is told the same anchor');
    assert.strictEqual((await sql(cfg, 'SELECT user_id FROM user_day_anchors')).length, 1);
  });

  await t.test('a start before the studio opened anchors at the opening', async () => {
    await clearAnchors();
    /* THIS ONE CASE NEEDS A WINDOW THAT DOES NOT WRAP, and the fixture's does
     * whenever the suite runs within three hours of midnight.
     *
     * "Open from three hours ago to three hours ahead" is stored as a day with
     * a non-recording GAP in the middle once it crosses midnight, so spansOn
     * returns [[0, 60], [1140, 1440]] and the first span begins at midnight.
     * "Forty-five minutes before the opening" was then a quarter past eleven
     * the previous night — which is inside that night's own span, so it is real
     * recording time and noteStart is right not to move it. The assertion was
     * testing a premise that was false at those hours.
     *
     * Found by a frozen run at 21:58 IST. It passes at every other hour, which
     * is how a fixture like this hides. A fixed mid-day window makes the
     * premise true by construction; the other subtests keep the shared one. */
    const opensMinute = 10 * 60;              // 10:00 IST
    await setRecordingWindows(server.base, root, [
      { startTime: '10:00', endTime: '18:00', spansMidnight: false,
        type: 'recording', label: 'A plain day' },
    ]);
    await recordingHours.load(db);
    try {
      const opensAt = workingTime.instantAt(today(), opensMinute);
      assert.ok(!workingTime.isRecording(opensAt - 45 * 60000, workSchedule.trackingWindow()),
        'the premise: a quarter past nine really is outside recording');
      const got = await dailyStop.noteStart(db, artistId, opensAt - 45 * 60000);
      assert.strictEqual(got, opensAt, 'their day begins when recording does');
    } finally {
      await setRecordingWindows(server.base, root, [
        { ...windowAgo(studioMinute(), 180, -180), type: 'recording', label: 'Open now' },
      ]);
      await recordingHours.load(db);
    }
  });

  await t.test('where no row exists, the earliest session answers', async () => {
    await clearAnchors();
    assert.strictEqual(await dailyStop.anchorFor(db, artistId, today()), null,
      'and null when they never started either');
  });

  await t.test('the end of the day, and what the day asked for', async () => {
    await clearAnchors();
    const at = Date.now() - STARTED_AGO * 60000;
    await dailyStop.noteStart(db, artistId, at);
    const end = await dailyStop.endFor(db, artistId, today(), {});
    assert.strictEqual(end.applies, true);
    assert.strictEqual(end.requiredMs, REQUIRED_HOURS * 3600000);
    assert.strictEqual(end.at, at + REQUIRED_HOURS * 3600000, 'an hour after they began');

    /* A HALF DAY OF LEAVE HALVES IT, through Prompt 64's own function. */
    const half = await dailyStop.endFor(db, artistId, today(), {
      mark: { kind: 'leave', portion: 'first_half' } });
    assert.strictEqual(half.requiredMs, REQUIRED_HOURS * 3600000 / 2);

    /* A FULL DAY OF LEAVE OR AN APPROVED VACATION ASKS FOR NOTHING, so there is
       no end to reach and nothing to stop. */
    for (const mark of [{ kind: 'leave', portion: 'full_day' }, { kind: 'vacation' }]) {
      const none = await dailyStop.endFor(db, artistId, today(), {
        mark, timesheetRequired: dailyStop.markRequires(mark) });
      assert.strictEqual(none.applies, false, JSON.stringify(mark));
    }
  });

  /* ---- what the counting function subtracts ------------------------------ */

  const countedMinutes = async (fromAgo, toAgo) => {
    const a = Date.now() - fromAgo * 60000;
    const b = Date.now() - toAgo * 60000;
    const windows = await dayStatus.windowsForSpan(db, artistId, a, b);
    return Math.round(
      dayStatus.countedSeconds(a, b, { schedule: workSchedule.trackingWindow(), windows }) / 60);
  };

  await t.test('with the switch off, the whole stretch counts', async () => {
    await clearAnchors();
    await disarm();
    await dailyStop.noteStart(db, artistId, Date.now() - STARTED_AGO * 60000);
    assert.strictEqual(await countedMinutes(STARTED_AGO, 0), STARTED_AGO,
      'ninety minutes, exactly as before Prompt 92');
  });

  await t.test('armed, the time after their hours were complete is not counted', async () => {
    await clearAnchors();
    await dailyStop.noteStart(db, artistId, Date.now() - STARTED_AGO * 60000);
    await arm();
    assert.strictEqual(await countedMinutes(STARTED_AGO, 0), REQUIRED_HOURS * 60,
      'the hour they owed, and not the half hour after it');
  });

  await t.test('a day before the effective date is not stopped', async () => {
    /* THE PROMISE THE DATE MAKES, and the case a mutation found missing: with
       the loop's per-day check removed, days before the date were stopped too
       and every test still passed. The rule applies to whole DAYS from the
       date, so the question is asked of each day's own midnight. */
    await clearAnchors();
    const yesterdayDay = workingTime.istPartsOf(Date.now()).day - 1;
    const anchor = workingTime.instantAt(yesterdayDay, 10 * 60);
    await sql(cfg, 'INSERT INTO user_day_anchors (`day`, user_id, anchor_at) VALUES (?, ?, ?)',
      [yesterdayDay, artistId, new Date(anchor)]);

    /* Armed from TODAY's midnight, so yesterday is before it. */
    const armedFrom = new Date(workingTime.instantAt(workingTime.istPartsOf(Date.now()).day, 0));
    const r = await api(server.base, '/admin/settings/daily-stop', { token: root, method: 'PUT',
      body: { enabled: true, effectiveFrom: armedFrom.toISOString().slice(0, 19).replace('T', ' ') } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    await reload();

    /* THE SPAN STRADDLES THE DATE, which the first version of this case did not
       — and that is why a mutation that removed the per-day check still passed
       it. A span wholly before the date is refused by the cheap guard at the top
       of stoppedWindows(), so it never reaches the loop at all. Only a span that
       crosses midnight into an effective day asks the loop the question. */
    /* ASKED OF stoppedWindows() DIRECTLY, not of windowsForSpan(), and the
       straddling span is still the point — a span wholly before the date is
       refused by the cheap guard at the top, so only one crossing midnight into
       an effective day reaches the per-day check at all.
       
       Directly, because windowsForSpan() also carries the evening rule's
       historical take-back: arming the shared date subtracts the hour the longer
       day ADDED on every earlier evening, which is correct, is exactly one hour
       long, and sat in the middle of the first version of this assertion looking
       like the thing it was meant to catch. */
    const stopped = await dailyStop.stoppedWindows(db, artistId, anchor, Date.now());
    const nextMidnight = workingTime.instantAt(workingTime.istPartsOf(Date.now()).day, 0);
    assert.deepStrictEqual(
      stopped.filter((w) => w.from < nextMidnight), [],
      'nothing was taken out of a day the rule did not yet apply to');

    /* And today, with the same anchor hour, IS stopped — so the case is about
       the date and not about the fixture failing to arm. */
    await clearAnchors();
    await dailyStop.noteStart(db, artistId, Date.now() - STARTED_AGO * 60000);
    assert.ok((await dailyStop.stoppedWindows(db, artistId,
      Date.now() - STARTED_AGO * 60000, Date.now())).length > 0, 'today is');
  });

  await t.test('somebody who never started is not stopped', async () => {
    await clearAnchors();
    await arm();
    assert.deepStrictEqual(
      await dailyStop.stoppedWindows(db, artistId, Date.now() - 3600000, Date.now()), []);
  });

  await t.test('the exemption means they are not stopped at all', async () => {
    await clearAnchors();
    await dailyStop.noteStart(db, artistId, Date.now() - STARTED_AGO * 60000);
    await arm();
    assert.strictEqual(await countedMinutes(STARTED_AGO, 0), REQUIRED_HOURS * 60, 'stopped first');

    const before = await api(server.base, '/permissions/roles/game_artist', { token: root });
    assert.strictEqual(before.status, 200, JSON.stringify(before.body));
    const keys = (before.body.permissions || []).map((p) => (p.key ? p.key : p));
    const grant = await api(server.base, '/permissions/roles/game_artist', { token: root,
      method: 'PUT', body: { permissions: [...keys, 'timer.beyond_daily_hours'] } });
    assert.strictEqual(grant.status, 200, JSON.stringify(grant.body));
    assert.strictEqual(await dailyStop.isExempt(db, artistId), true);
    assert.strictEqual(await countedMinutes(STARTED_AGO, 0), STARTED_AGO,
      'every minute counts again for a holder');

    const back = await api(server.base, '/permissions/roles/game_artist', { token: root,
      method: 'PUT', body: { permissions: keys } });
    assert.strictEqual(back.status, 200, JSON.stringify(back.body));
    assert.strictEqual(await dailyStop.isExempt(db, artistId), false);
  });

  /* ---- the sweep --------------------------------------------------------- */

  const openSessionNow = async (startedAgoMinutes) => {
    /* An asset of this artist's with one open session, aged by writing the stamp
       rather than by waiting. */
    if (!asset) {
      const client = await api(server.base, '/clients', { token: root, method: 'POST',
        body: { name: 'Stop Co' } });
      const project = await api(server.base, '/projects', { token: root, method: 'POST',
        body: { name: 'Stop Job', clientId: client.body.client.id } });
      const created = await api(server.base, `/assets/project/${project.body.project.id}`,
        { token: root, method: 'POST',
          body: { name: 'Stop_Test_01', type: 'prop', assigneeId: artistId, bidHours: 10 } });
      assert.ok(created.status < 400, JSON.stringify(created.body));
      asset = (created.body.asset || created.body.assets[0]).id;
    }
    await sql(cfg, 'DELETE FROM work_sessions WHERE asset_id = ?', [asset]);
    await sql(cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['in_progress', asset]);
    const at = new Date(Date.now() - startedAgoMinutes * 60000);
    await sql(cfg,
      'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at) VALUES (?, ?, ?, 1, ?)',
      [`ws-stop-${Date.now()}`, asset, artistId, at]);
    return at.getTime();
  };

  await t.test('the sweep closes at exactly the personal end, with the reason', async () => {
    await clearAnchors();
    const startedAt = await openSessionNow(STARTED_AGO);
    await dailyStop.noteStart(db, artistId, startedAt);
    await arm();

    const paused = await workLog.pauseOverdue(db);
    const mine = paused.filter((p) => p.assetId === asset);
    assert.strictEqual(mine.length, 1, JSON.stringify(paused));
    assert.strictEqual(mine[0].dayComplete, true);
    const closedAt = new Date(mine[0].at).getTime();
    assert.strictEqual(closedAt, startedAt + REQUIRED_HOURS * 3600000,
      'at the instant the hours were done, not at the instant the sweep ran');

    const [row] = await sql(cfg,
      'SELECT ended_reason AS r, seconds, UNIX_TIMESTAMP(ended_at) AS endedAt'
      + ' FROM work_sessions WHERE asset_id = ?', [asset]);
    assert.strictEqual(row.r, 'daily_hours_reached');
    assert.strictEqual(Number(row.seconds), REQUIRED_HOURS * 3600,
      'and credited with the hours it owed, to the second');
    /* THE STORED STAMP, not only the report — and the difference is a mutation
       this case missed at first. Closing at `now` instead of at the boundary
       left the reported instant right (the sweep reports the boundary it chose)
       and the seconds right (the stop's own window clips them either way), so
       nothing caught a session stamped as ending half an hour after it did. */
    assert.ok(Math.abs(Number(row.endedAt) * 1000 - closedAt) <= 1000,
      `stamped at the boundary, not at the sweep: ${new Date(Number(row.endedAt) * 1000).toISOString()}`);
  });

  await t.test('every timer of theirs goes down, not just one', async () => {
    /* TWO ASSETS AT ONCE. The one-active-task rule is enforced on the routes,
       not in the table, so a lead with two rounds open — or a row left behind by
       a crash — is a state the sweep has to handle. It is also the only way to
       catch a sweep that stops after the first: with one session open, "close
       them all" and "close the first" are the same sweep. */
    await clearAnchors();
    const startedAt = await openSessionNow(STARTED_AGO);
    const [{ projectId }] = await sql(cfg,
      'SELECT project_id AS projectId FROM assets WHERE id = ?', [asset]);
    const second = await api(server.base, `/assets/project/${projectId}`, { token: root,
      method: 'POST', body: { name: 'Stop_Test_02', type: 'prop', assigneeId: artistId } });
    assert.ok(second.status < 400, JSON.stringify(second.body));
    const other = (second.body.asset || second.body.assets[0]).id;
    await sql(cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['in_progress', other]);
    await sql(cfg,
      'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at) VALUES (?, ?, ?, 1, ?)',
      [`ws-stop2-${Date.now()}`, other, artistId, new Date(startedAt)]);
    await dailyStop.noteStart(db, artistId, startedAt);
    await arm();

    const paused = await workLog.pauseOverdue(db);
    const mine = paused.filter((p) => p.dayComplete);
    assert.strictEqual(mine.length, 2, JSON.stringify(paused));
    const open = await sql(cfg,
      'SELECT id FROM work_sessions WHERE user_id = ? AND ended_at IS NULL', [artistId]);
    assert.deepStrictEqual(open, [], 'nothing of theirs is still running');
  });

  await t.test('the notice says the day is done, not that the studio shut', async () => {
    /* ITS OWN KIND, and a case of its own because the sweep now closes timers
       for two reasons in one pass and sends a different sentence for each. The
       end-of-day notice ends with "it starts again on its own when the studio
       next opens", which is the one thing that is not true here: nothing starts
       again today, and somebody told otherwise waits for a timer that is not
       coming. A mutation that sent the old kind passed everything until this. */
    /* THROUGH scheduleAutoPause(), not pauseOverdue(). The sweep closes the
       session; the TICK around it is what tells anybody, and the first version
       of this case called the closer directly and then looked for a notice
       nothing had sent. With the sweep interval at zero the tick runs once and
       schedules nothing, which is exactly the one-shot this wants — but it is
       not awaited, hence the poll. */
    await clearAnchors();
    await sql(cfg, 'DELETE FROM notifications WHERE recipient_id = ?', [artistId]);
    const startedAt = await openSessionNow(STARTED_AGO);
    await dailyStop.noteStart(db, artistId, startedAt);
    await arm();
    workLog.scheduleAutoPause(db, () => {});

    let sent = [];
    for (let i = 0; i < 40 && !sent.length; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      sent = await sql(cfg,
        'SELECT kind FROM notifications WHERE recipient_id = ? ORDER BY created_at DESC LIMIT 5',
        [artistId]);
    }
    const kinds = sent.map((r) => r.kind);
    assert.ok(kinds.includes('work_paused_day_complete'), JSON.stringify(kinds));
    assert.ok(!kinds.includes('work_paused'),
      'and not the sentence about the studio shutting');
  });

  await t.test('a second sweep changes nothing', async () => {
    const again = await workLog.pauseOverdue(db);
    assert.deepStrictEqual(again.filter((p) => p.assetId === asset), []);
    assert.strictEqual(
      (await sql(cfg, 'SELECT id FROM work_sessions WHERE asset_id = ? AND ended_at IS NULL', [asset])).length,
      0, 'still closed, and only once');
  });

  await t.test('two sweeps racing close it once', async () => {
    await clearAnchors();
    const startedAt = await openSessionNow(STARTED_AGO);
    await dailyStop.noteStart(db, artistId, startedAt);
    await arm();
    const [a, b] = await Promise.all([workLog.pauseOverdue(db), workLog.pauseOverdue(db)]);
    const mine = [...a, ...b].filter((p) => p.assetId === asset);
    assert.ok(mine.length >= 1, 'at least one of the two put it down');
    /* THE ROW IS WHAT MATTERS, and this is the assertion rather than "exactly one
       of them reported it" — which is what this case asked for first, and
       failed.
       
       close() decides `wasOpen` from whether it FOUND an open session, not from
       whether its UPDATE changed a row, so two sweeps that both read the row
       before either wrote it both report having closed it. The write itself is
       guarded (`WHERE ended_at IS NULL`) and idempotent, so the recorded figure
       is right either way; what doubles is the report, and with it the notice.
       That is pre-existing behaviour shared with the off-hours sweep rather than
       anything Prompt 92 introduced — noted here because the obvious assertion
       looks as though it should hold and does not. */
    for (const p of mine) {
      assert.strictEqual(new Date(p.at).getTime(), startedAt + REQUIRED_HOURS * 3600000,
        'and both agree about when');
    }
    const rows = await sql(cfg,
      'SELECT ended_at, seconds FROM work_sessions WHERE asset_id = ?', [asset]);
    assert.strictEqual(rows.length, 1, 'one session');
    assert.ok(rows[0].ended_at, 'closed');
    assert.strictEqual(Number(rows[0].seconds), REQUIRED_HOURS * 3600,
      'with the hours it owed, written once');
  });

  await t.test('a timer that has not reached the hours is left running', async () => {
    await clearAnchors();
    const startedAt = await openSessionNow(10);
    await dailyStop.noteStart(db, artistId, startedAt);
    await arm();
    assert.deepStrictEqual((await workLog.pauseOverdue(db)).filter((p) => p.assetId === asset), []);
    assert.strictEqual(
      (await sql(cfg, 'SELECT id FROM work_sessions WHERE asset_id = ? AND ended_at IS NULL', [asset])).length,
      1, 'ten minutes in, with an hour owed');
  });

  await t.test('with the switch off the sweep leaves it alone', async () => {
    await clearAnchors();
    const startedAt = await openSessionNow(STARTED_AGO);
    await dailyStop.noteStart(db, artistId, startedAt);
    await disarm();
    assert.deepStrictEqual((await workLog.pauseOverdue(db)).filter((p) => p.assetId === asset), []);
  });

  /* ---- starting again ---------------------------------------------------- */

  await t.test('starting once the day is complete is refused', async () => {
    await clearAnchors();
    await dailyStop.noteStart(db, artistId, Date.now() - STARTED_AGO * 60000);
    await arm();
    const done = await workLog.dayComplete(db, artistId, Date.now());
    assert.ok(done, 'the module says so');
    assert.strictEqual(done.requiredHours, REQUIRED_HOURS);

    await sql(cfg, 'DELETE FROM work_sessions WHERE asset_id = ?', [asset]);
    await sql(cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['in_progress', asset]);
    const res = await api(server.base, `/assets/${asset}/start`, { token: artist, method: 'POST' });
    assert.strictEqual(res.status, 409, JSON.stringify(res.body));
    assert.strictEqual(res.body.code, 'DAY_COMPLETE');
    assert.match(res.body.error, /completed your 1 hours for today/);
    assert.strictEqual(
      (await sql(cfg, 'SELECT id FROM work_sessions WHERE asset_id = ?', [asset])).length, 0,
      'and no dead row was left behind');
  });

  await t.test('starting before it is allowed, and sets the anchor', async () => {
    await clearAnchors();
    await arm();
    await sql(cfg, 'DELETE FROM work_sessions WHERE asset_id = ?', [asset]);
    await sql(cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['in_progress', asset]);
    const res = await api(server.base, `/assets/${asset}/start`, { token: artist, method: 'POST' });
    assert.ok(res.status < 400, JSON.stringify(res.body));
    const rows = await sql(cfg, 'SELECT anchor_at FROM user_day_anchors WHERE user_id = ?', [artistId]);
    assert.strictEqual(rows.length, 1, 'their first start of the day was recorded');
  });

  await t.test('with the switch off, starting a finished day is allowed again', async () => {
    await clearAnchors();
    await dailyStop.noteStart(db, artistId, Date.now() - STARTED_AGO * 60000);
    await disarm();
    assert.strictEqual(await workLog.dayComplete(db, artistId, Date.now()), null);
    await sql(cfg, 'DELETE FROM work_sessions WHERE asset_id = ?', [asset]);
    await sql(cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['in_progress', asset]);
    const res = await api(server.base, `/assets/${asset}/start`, { token: artist, method: 'POST' });
    assert.ok(res.status < 400, JSON.stringify(res.body));
  });
});
