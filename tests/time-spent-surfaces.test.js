/* PROMPT 83 — the same asset must show the same Time Spent everywhere.
 *
 * The owner reported CHR-028 as "6h 27m" in the Assets List and "30h 27m" in
 * the asset detail panel: the same minutes, 24 hours apart. The bug report's
 * hypothesis was a formatting one — hours % 24, or a "1d 6h 27m" string
 * clipped in a narrow cell — and the reproduction below DISPROVES it. The
 * formatter never wrapped; both surfaces always called the same one.
 *
 * What differed was the SOURCE. src/work-log.js close() caches the session's
 * COUNTED working seconds (the recording-hours schedule, breaks, closed days
 * and leave all removed). The Assets List read that cached column for closed
 * sessions but fell back to a raw TIMESTAMPDIFF for the OPEN one, so a single
 * running asset's figure was part counted time and part wall clock — while
 * the panel was wall clock throughout. The gap was one lunch hour per elapsed
 * day, which is why the minutes matched and only long-running assets showed it.
 *
 * THE FIXTURE THAT MATTERS. recording_hour_configs ships EMPTY, and an empty
 * table means recording 24 hours a day, 7 days a week, with no breaks — so
 * counted time EQUALS wall-clock elapsed and the two figures agree by
 * accident. Every pre-existing fixture in this repository is in that state,
 * which is why nothing caught this for as long as it has been shipping, and
 * why the first two attempts at reproducing it showed no bug at all. The
 * schedule also has to go in through the ROUTE: it is a boot-time mirror, so
 * seeding the table with SQL after the server has started changes nothing.
 *
 * A mutation that restores the old mixed expression in src/assignments.js
 * survives every other suite in this repository. It fails this one.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { config, resetSchema, startServer, stopServer, api, openStudio, sql,
  systemClientId } = require('./helpers');

const cfg = config('timespentsurfaces');
const PASSWORD = 'Time-Spent-1!';
const H = 3600, M = 60;

/* THE BOUNDARIES THE BRIEF NAMES, in seconds of wall-clock elapsed. The day
   boundary is where the reported bug was expected to appear, so 23h59m, 24h
   and 24h01m are all here rather than just "a day or so". */
const CASES = [
  ['1h', 1 * H],
  ['23h59m', 23 * H + 59 * M],
  ['24h', 24 * H],
  ['24h01m', 24 * H + 1 * M],
  ['30h27m', 30 * H + 27 * M],
  ['47h59m', 47 * H + 59 * M],
  ['48h', 48 * H],
  ['100h', 100 * H],
  ['1000h', 1000 * H],
];

test('time spent reads the same on every surface', async (t) => {
  let server;
  const token = {}, who = {}, id = {};
  const call = (p, o = {}) => api(server.base, p, o);
  const as = (k, p, o = {}) => api(server.base, p, { ...o, token: token[k] });
  const q = (text, params) => sql(cfg, text, params);

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, {
      BOOTSTRAP_TOKEN: 'time-spent-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
    });
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'time-spent-token', name: 'Root', email: 'root@ts.test', password: PASSWORD } });
    const login = async (email) => (await call('/auth/login', {
      method: 'POST', body: { email, password: PASSWORD } })).body.token;
    token.root = await login('root@ts.test');
    await openStudio(server.base, token.root);
    id.client = await systemClientId(server.base, token.root);

    /* A REAL WORKING DAY — 09:30 to 19:00, Monday to Friday, with a 13:00
       lunch. This is the application's own DEFAULT_WINDOW, and it is the whole
       fixture: without it counted time equals elapsed and no surface can
       disagree with any other. Through the route, because the schedule is a
       boot-time mirror. */
    const win = await as('root', '/admin/settings/recording-hours', { method: 'POST', body: {
      type: 'recording', label: 'Working day', startTime: '09:30', endTime: '19:00',
      days: [1, 2, 3, 4, 5] } });
    assert.ok(win.status < 400, `recording window: ${JSON.stringify(win.body)}`);
    const lunch = await as('root', '/admin/settings/recording-hours', { method: 'POST', body: {
      type: 'non_recording', label: 'Lunch', startTime: '13:00', endTime: '14:00',
      days: [1, 2, 3, 4, 5] } });
    assert.ok(lunch.status < 400, `lunch window: ${JSON.stringify(lunch.body)}`);

    const p = await as('root', '/projects', { method: 'POST',
      body: { name: 'Time Spent', clientId: id.client } });
    assert.strictEqual(p.status, 201, JSON.stringify(p.body));
    id.project = p.body.project.id;

    /* ONE ARTIST PER CASE. The studio allows one open task per person, so a
       single artist could only ever hold the first of these nine — which is
       what the second attempt at this fixture tripped over, silently, with
       eight of the nine rows reading 0. */
    id.assets = {};
    for (const [label, secs] of CASES) {
      const email = `a${label.replace(/[^a-z0-9]/gi, '')}@ts.test`;
      const made = await as('root', '/users', { method: 'POST', body: {
        name: `Ana ${label}`, email, role: 'game_artist', password: PASSWORD } });
      assert.strictEqual(made.status, 201, JSON.stringify(made.body));
      who[label] = made.body.user.id;

      const a = await as('root', `/assets/project/${id.project}`, { method: 'POST',
        body: { name: `A_${label}`, type: 'prop', assigneeId: made.body.user.id } });
      assert.strictEqual(a.status, 201, JSON.stringify(a.body));
      id.assets[label] = a.body.asset.id;

      /* STARTED THROUGH THE REAL ROUTE, so the assignment episode exists — it
         is what the panel's figure is measured against — and then both the
         session and the episode are backdated, which is what an asset running
         since the 11th actually looks like. */
      const anaTok = await login(email);
      const st = await api(server.base, `/assets/${a.body.asset.id}/start`, {
        method: 'POST', token: anaTok });
      assert.ok(st.status === 200 || st.status === 201,
        `${label}: start refused ${st.status} ${JSON.stringify(st.body)}`);
      await q('UPDATE work_sessions SET started_at = NOW() - INTERVAL ? SECOND WHERE asset_id = ?',
        [secs, a.body.asset.id]);
      await q('UPDATE asset_assignments SET assigned_at = NOW() - INTERVAL ? SECOND WHERE asset_id = ?',
        [secs, a.body.asset.id]);
    }
  });
  t.after(async () => { if (server) await stopServer(server); });

  // -------------------------------------------------------------------------
  // 1. The formatter.
  // -------------------------------------------------------------------------

  await t.test('the format table, including what it refuses to print', () => {
    const { formatDuration, durationTitle } = require('../src/duration');
    const ms = (h, m = 0, s = 0) => ((h * 60 + m) * 60 + s) * 1000;
    const table = [
      [0, '0m'], [ms(0, 0, 1), '0m'], [ms(0, 0, 59), '0m'],
      [ms(0, 59), '59m'], [ms(1), '1h 00m'], [ms(1, 1), '1h 01m'],
      [ms(23, 59), '23h 59m'],
      /* NO WRAP AT THE DAY BOUNDARY — the whole of the owner's report. */
      [ms(24), '24h 00m'], [ms(24, 1), '24h 01m'], [ms(30, 27), '30h 27m'],
      [ms(47, 59), '47h 59m'], [ms(48), '48h 00m'],
      [ms(100), '100h 00m'], [ms(1234), '1234h 00m'],
      /* FLOORED, NEVER ROUNDED UP: 59.9 seconds is not a minute. */
      [ms(30, 27) + 999.9, '30h 27m'], [ms(0, 1) - 1, '0m'],
      /* AND AN EM DASH FOR WHAT IS NOT A DURATION. Number(null) is 0, so null
         printed "0s" before — a confident figure for a measurement nobody
         has. */
      [null, '—'], [undefined, '—'], [NaN, '—'],
      [-1, '—'], [ms(-1), '—'],
    ];
    for (const [input, want] of table) {
      assert.strictEqual(formatDuration(input), want,
        `formatDuration(${String(input)})`);
    }

    /* THE DAYS FORM IS A TOOLTIP, AND ONLY A TOOLTIP. */
    assert.strictEqual(durationTitle(ms(30, 27)), '1 day 6 h 27 m');
    assert.strictEqual(durationTitle(ms(6, 27)), '6 h 27 m');
    assert.strictEqual(durationTitle(ms(48)), '2 days 0 h 0 m');
    assert.strictEqual(durationTitle(null), '', 'and nothing to show has no tooltip');
  });

  await t.test('the page runs the same formatter, character for character', () => {
    const root = path.join(__dirname, '..');
    const mod = fs.readFileSync(path.join(root, 'src/duration.js'), 'utf8');
    const page = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
    const START = '/* ===== MIRROR START ===== */';
    const END = '/* ===== MIRROR END ===== */';
    const block = mod.slice(mod.indexOf(START), mod.indexOf(END) + END.length);
    assert.ok(block.includes('function formatDuration'), 'the module has a mirror block');
    assert.ok(page.includes(block),
      'public/index.html no longer holds a character-for-character copy of '
      + 'src/duration.js\'s mirror block. There is no build step: edit the '
      + 'module and copy the block across.');
  });

  await t.test('no surface wraps a duration at 24 hours of its own accord', () => {
    const root = path.join(__dirname, '..');
    const files = ['public/index.html'];
    for (const dir of ['src', 'src/routes']) {
      for (const f of fs.readdirSync(path.join(root, dir))) {
        if (f.endsWith('.js')) files.push(path.posix.join(dir, f));
      }
    }
    /* THE SHAPES THAT WOULD REINTRODUCE THE REPORTED BUG: a duration divided
       into days, or taken modulo a day, anywhere a figure is being prepared
       for a person to read. src/duration.js is where the days form is allowed
       to exist, as the tooltip. */
    const WRAPS = [
      /(?:hours?|hrs?|h)\s*%\s*24\b/i,
      /%\s*24\b/,
      /\/\s*24\s*\)/,
      /Math\.floor\s*\([^)]*\/\s*86400/,
      /\/\s*86400000\b/,
    ];
    const problems = [];
    for (const rel of files) {
      if (rel === 'src/duration.js') continue;
      const text = fs.readFileSync(path.join(root, rel), 'utf8');
      text.split('\n').forEach((line, i) => {
        const bare = line.replace(/\/\*.*?\*\//g, '').replace(/\/\/.*$/, '');
        if (!/durat|elapsed|seconds|spent|ms\b/i.test(bare)) return;
        for (const re of WRAPS) {
          if (re.test(bare)) problems.push(`${rel}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    assert.deepStrictEqual(problems, [],
      'a duration is being split into days outside src/duration.js:\n  '
      + problems.join('\n  '));
  });

  // -------------------------------------------------------------------------
  // 2. The reproduction: the same asset, at the same instant, on both surfaces.
  // -------------------------------------------------------------------------

  await t.test('the Assets List and the asset panel agree at every boundary',
    async () => {
      const { formatDuration } = require('../src/duration');
      const board = await as('root', `/assets/project/${id.project}`);
      assert.strictEqual(board.status, 200, JSON.stringify(board.body));

      const disagree = [];
      for (const [label, secs] of CASES) {
        const row = (board.body.assets || []).find((x) => x.id === id.assets[label]);
        assert.ok(row, `${label}: the asset is on the board`);

        const panel = await as('root', `/assets/${id.assets[label]}/worklog`);
        assert.strictEqual(panel.status, 200, `${label}: ${JSON.stringify(panel.body)}`);
        const work = panel.body.work || {};

        const listStr = formatDuration(Number(row.time_spent_seconds) * 1000);
        const panelSec = typeof row.round_seconds === 'number'
          ? row.round_seconds : work.roundSeconds;
        const panelStr = formatDuration(Number(panelSec) * 1000);

        if (listStr !== panelStr) {
          disagree.push(`${label}: list ${listStr} (${row.time_spent_seconds}s) `
            + `vs panel ${panelStr} (${panelSec}s)`);
        }

        /* AND BOTH ARE THE WALL CLOCK, which is what the panel's own label
           ("elapsed so far, from the start above") and the Efficiency legend
           ("Time Spent is elapsed, not worked") have always said it is. Within
           a couple of seconds, because the backdating and the read are two
           round trips apart. */
        assert.ok(Math.abs(Number(row.time_spent_seconds) - secs) <= 5,
          `${label}: the list is elapsed, not counted working time `
          + `(${row.time_spent_seconds}s, expected about ${secs}s). A gap of `
          + 'one lunch hour per elapsed day is the original bug.');
      }
      assert.deepStrictEqual(disagree, [],
        'the two surfaces show different figures for the same asset at the '
        + 'same instant:\n  ' + disagree.join('\n  '));
    });

  await t.test('the schedule really is in force, so the fixture can see the bug',
    async () => {
      /* THE GUARD ON THE FIXTURE ITSELF. If the recording-hours windows did
         not take, counted time would equal elapsed, every assertion above
         would pass for the wrong reason, and the suite would be worthless.
         A full day inside the window less its lunch hour is the check. */
      const workLog = require('../src/work-log');
      assert.ok(typeof workLog.ELAPSED_SECONDS_SQL === 'function',
         'the elapsed expression is shared, not written out per query');

      /* PROVED THROUGH close() ITSELF, not by counting configuration rows. A
         row in recording_hour_configs only shows that the route accepted it;
         what matters is whether the schedule reaches the code that caches a
         session's COUNTED seconds, because that cached figure is the one the
         original bug mixed with the wall clock. The schedule is a boot-time
         mirror, so a row written after boot proves nothing on its own.

         So: run an asset for 48 hours, hand it to somebody else (which closes
         the session through the real route), and read what was cached. With
         this fixture's schedule it comes back as 165600s — exactly 7200s, two
         lunch hours, less than the 172800s that elapsed. That is ONE LUNCH
         HOUR PER ELAPSED DAY, which is precisely the gap the owner reported
         between his two surfaces, so this fixture reproduces the real
         signature and not merely some difference.

         (Only the breaks are removed, not the nights or the weekend: a
         'recording' row does not narrow the day the way a 'non_recording' row
         subtracts from it. That is the application's existing behaviour, it is
         not what this prompt is about, and the suite does not depend on it —
         it needs counted and elapsed to DIFFER, which they now do.)

         If this comes back as the full 48 hours, the database is recording 24
         hours a day, counted time equals elapsed, and every assertion in this
         suite would pass for the wrong reason. */
      const mk = await as('root', '/users', { method: 'POST', body: {
        name: 'Guard', email: 'guard@ts.test', role: 'game_artist', password: PASSWORD } });
      assert.strictEqual(mk.status, 201, JSON.stringify(mk.body));
      const other = await as('root', '/users', { method: 'POST', body: {
        name: 'Other', email: 'other@ts.test', role: 'game_artist', password: PASSWORD } });
      assert.strictEqual(other.status, 201, JSON.stringify(other.body));
      const ga = await as('root', `/assets/project/${id.project}`, { method: 'POST',
        body: { name: 'A_guard', type: 'prop', assigneeId: mk.body.user.id } });
      assert.strictEqual(ga.status, 201, JSON.stringify(ga.body));
      const gTok = (await call('/auth/login', { method: 'POST', body: {
        email: 'guard@ts.test', password: PASSWORD } })).body.token;
      const gStart = await api(server.base, `/assets/${ga.body.asset.id}/start`, {
        method: 'POST', token: gTok });
      assert.ok(gStart.status === 200 || gStart.status === 201, JSON.stringify(gStart.body));
      await q('UPDATE work_sessions SET started_at = NOW() - INTERVAL 48 HOUR WHERE asset_id = ?',
        [ga.body.asset.id]);
      const handover = await as('root', `/assets/${ga.body.asset.id}`, { method: 'PATCH',
        body: { assigneeId: other.body.user.id } });
      assert.strictEqual(handover.status, 200, JSON.stringify(handover.body));

      const closed = await q(
        'SELECT seconds FROM work_sessions WHERE asset_id = ? AND ended_at IS NOT NULL',
        [ga.body.asset.id]);
      assert.ok(closed.length, 'the handover closed the session');
      const counted = Number(closed[0].seconds);
      assert.ok(counted > 0 && counted <= 48 * 3600 - 2 * 3600,
        `close() cached ${counted}s for a 48-hour run, where 172800s elapsed. `
        + 'At least the two lunch hours must be gone; a figure at or near '
        + '172800 means this database is recording 24 hours a day, so counted '
        + 'time equals elapsed and this suite cannot see the bug it was '
        + 'written for.')
    });
});
