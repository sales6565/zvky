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

    /* A BREAK THAT IS NEVER *NOW*, on every day of the week.
     *
     * The fixture needs counted working time to DIFFER from wall-clock
     * elapsed, because where they are equal every surface agrees by accident
     * and this suite cannot see the bug it was written for. An empty
     * recording_hour_configs means recording 24 hours a day with no breaks,
     * which is the state every other fixture in this repository is in.
     *
     * THE FIRST VERSION OF THIS WAS 09:30-19:00 Monday to Friday with a
     * 13:00 lunch, and it made this suite depend on the hour it ran at — the
     * very fault I have twice reported in other people's suites. The frozen
     * run reached it at 13:17 IST, inside that lunch, and the application
     * correctly refused to work: the asset came back already held with
     * reason "off_hours", pausedFor "break", opensAt 14:00. Nothing was wrong
     * with the application. The fixture had configured a break and then tried
     * to work during it.
     *
     * So: no recording window at all (24/7, the default), and ONE one-hour
     * break placed three hours ahead of the current hour, every day. Now is
     * therefore never inside it and never about to enter it, whatever time the
     * suite runs at — while any span of a day or more still contains the break
     * and so still has time removed. Deterministic at 03:00 and at 15:00. */
    /* The config stores wall-clock times in the studio's one office, so the
       hour to avoid is the IST hour, not this machine's. Candidates are 1..22
       so the block never wraps midnight (which would need spans_midnight), and
       the first one at least two hours from now in either direction is taken —
       with twenty-two candidates and about five excluded, there is always one. */
    const istHour = Number(new Intl.DateTimeFormat('en-GB',
      { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false }).format(new Date()));
    const farFromNow = (h) => {
      const d = Math.abs(h - istHour);
      return Math.min(d, 24 - d) >= 2;
    };
    const breakHour = Array.from({ length: 22 }, (_, i) => i + 1).find(farFromNow);
    assert.ok(breakHour, `no break hour is safely away from ${istHour}:00 IST`);
    const two = (n) => String(n).padStart(2, '0');
    const lunch = await as('root', '/admin/settings/recording-hours', { method: 'POST', body: {
      type: 'non_recording', label: 'Break', days: [1, 2, 3, 4, 5, 6, 7],
      startTime: `${two(breakHour)}:00`, endTime: `${two(breakHour + 1)}:00` } });
    assert.ok(lunch.status < 400, `break window: ${JSON.stringify(lunch.body)}`);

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
      /* AND THE ARTIST, who has to have existed when they sat down to it.
         My History never draws a day before somebody joined — deliberately, and
         there is a case for it in tests/history.test.js — so an artist created
         just now with a session backdated six weeks has no history at all for
         it. Backdating the session and not the person made the fixture describe
         something that cannot have happened, which read as My History
         disagreeing with the list rather than as the fixture being wrong. */
      await q('UPDATE users SET created_at = NOW() - INTERVAL ? SECOND WHERE id = ?',
        [secs + 86400, made.body.user.id]);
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

  /* EVERY SURFACE, AT THE SAME INSTANT, UNDER BOTH SETTINGS (Prompt 85).
   *
   * The owner's rule: the studio's definition of time spent is WORKING time,
   * the switch is the only thing that changes it, and at NO setting may two
   * surfaces differ for the same asset. So this reads every surface that shows
   * an asset's time and asserts they are equal — then flips the switch and
   * asserts they are equal again, at the other value.
   *
   * Equality is asserted on the SECONDS, not on the formatted string, because
   * two figures a minute apart format identically and that is exactly the kind
   * of near-agreement this is meant to refuse. The one-second tolerance is for
   * the round trips between reads, not for the measure.
   *
   * THE SURFACES, and the reader behind each:
   *   Assets List        /assets/project/:id -> time_spent_seconds (totalsFor)
   *   Board cards        the same payload, same field
   *   Asset panel        /assets/:id/worklog -> work.roundSeconds (assignments)
   *   Rounds breakdown   the same payload -> work.rounds (roundsFor)
   *   Profit & Loss      costs those rounds
   *   My History         its own grouped query
   *   Artist Report      its own grouped query
   */
  const surfacesFor = async (assetId, userId = null) => {
    const board = await as('root', `/assets/project/${id.project}`);
    assert.strictEqual(board.status, 200, JSON.stringify(board.body));
    const row = (board.body.assets || []).find((x) => x.id === assetId);
    assert.ok(row, 'the asset is on the board');

    const panel = await as('root', `/assets/${assetId}/worklog`);
    assert.strictEqual(panel.status, 200, JSON.stringify(panel.body));
    const work = panel.body.work || {};
    const rounds = Array.isArray(work.rounds) ? work.rounds : [];

    /* MY HISTORY, WHICH THIS COMMENT CLAIMED AND THIS FUNCTION DID NOT FETCH.
     * The header above has listed it as a surface since the suite was written,
     * and nothing here ever asked it anything — a mutation that pointed
     * src/history.js at the other expression survived the whole suite, which is
     * how the gap was found. It reads one user over a date range and groups by
     * day and asset, so the asset's figure is the sum of its days. */
    /* THE STUDIO'S OWN CALENDAR DAY, from the module that decides it, not from
     * this process's clock: a session started at 23:50 UTC belongs to
     * tomorrow in IST, and a test that computed the date itself would be a
     * second definition of which day a session falls on. */
    /* READ AS THE PERSON WHOSE WORK IT IS, OVER A RANGE WIDE ENOUGH TO HOLD IT.
     *
     * Two things the first version of this got wrong, both of which read as a
     * disagreement between surfaces when they were facts about the fixture:
     * one artist per case, so ROOT'S own history is empty by construction
     * (userId needs history.view_others, which root holds); and My History
     * attributes a session to the day it STARTED, so a one-day range misses the
     * 1000-hour case entirely. The ceiling is 366 days, which holds all nine.
     */
    const gate = require('../src/timesheet-gate');
    const today = gate.istDate();
    const hist = userId
      ? await as('root', `/history?userId=${userId}&from=${gate.shiftDays(today, -200)}&to=${today}`)
      : null;
    assert.ok(!hist || hist.status === 200, JSON.stringify(hist && hist.body));
    const historySeconds = !hist ? null : (hist.body.days || [])
      .flatMap((d) => d.workedOn || [])
      .filter((w) => w.assetId === assetId)
      .reduce((n, w) => n + (Number(w.seconds) || 0), 0);

    return {
      /* The whole-asset figure, which is what the list column shows. */
      list: Number(row.time_spent_seconds) || 0,
      /* And the same asset as My History reports it, for the same day. Null
         when the caller did not say whose work it is, so a case that cannot
         ask is skipped rather than compared against nothing. */
      history: historySeconds,
      /* The current episode, which is what the panel shows under the stamps. */
      panel: Number(typeof row.round_seconds === 'number'
        ? row.round_seconds : work.roundSeconds) || 0,
      /* And the breakdown that explains the list figure. */
      roundsSum: rounds.reduce((n, r) => n + (Number(r.seconds) || 0), 0),
      roundCount: rounds.length,
    };
  };

  const setMeasure = async (measure) => {
    const put = await as('root', '/admin/settings/asset-names', { method: 'PUT',
      body: { renameEnabled: true, timeMeasure: measure } });
    assert.strictEqual(put.status, 200, `set ${measure}: ${JSON.stringify(put.body)}`);
    assert.strictEqual(put.body.settings.timeMeasure, measure,
      'the setting took');
  };

  await t.test('working time is the default, and nothing had to ask for it',
    async () => {
      const me = await as('root', '/admin/settings/asset-names');
      assert.strictEqual(me.status, 200, JSON.stringify(me.body));
      assert.strictEqual(me.body.settings.timeMeasure, 'working',
        'a studio that has never opened Settings measures working time');
      const assetSettings = require('../src/asset-settings');
      assert.strictEqual(assetSettings.DEFAULTS.timeMeasure, 'working');
    });

  await t.test('every surface agrees at every boundary, under both settings',
    async () => {
      for (const measure of ['working', 'elapsed']) {
        await setMeasure(measure);
        for (const [label, secs] of CASES) {
          const f = await surfacesFor(id.assets[label], who[label]);

          /* THE BREAKDOWN EXPLAINS THE FIGURE ABOVE IT. If the rounds do not
             sum to the list total, one of them is on a different measure —
             which is the whole failure this suite exists for, and it is how a
             double count in roundsFor() was caught. */
          assert.ok(Math.abs(f.roundsSum - f.list) <= 2,
            `${measure}/${label}: the rounds sum to ${f.roundsSum}s but the `
            + `list says ${f.list}s. The breakdown and the figure it explains `
            + 'are being measured differently.');

          /* AND THE PANEL'S EPISODE IS THE SAME MEASURE. These assets have one
             episode each, so it is the whole figure. */
          /* MY HISTORY AGAINST THE LIST, under whichever measure is set. The
             fixture's work is all on one day, so the asset's history total is
             the asset's total. Compared on SECONDS, not on the formatted
             string: two figures a minute apart format identically, which is
             exactly the near-agreement this has to refuse. */
          if (f.history !== null) {
            assert.ok(Math.abs(f.history - f.list) <= 2,
              `${measure}/${label}: My History says ${f.history}s and the list says `
              + `${f.list}s — two surfaces, two measures`);
          }
          assert.ok(Math.abs(f.panel - f.list) <= 2,
            `${measure}/${label}: the panel says ${f.panel}s and the list says `
            + `${f.list}s for the same asset at the same instant.`);

          if (measure === 'elapsed') {
            /* Elapsed is the wall clock, so it is the span the fixture built. */
            assert.ok(Math.abs(f.list - secs) <= 10,
              `${label}: elapsed should be about ${secs}s, got ${f.list}s`);
          } else {
            /* Working time removes the daily break, so it is STRICTLY LESS for
               any span long enough to contain one — which is every case here
               but the shortest. A measure that removed nothing would mean the
               fixture's schedule is not in force. */
            /* THE SAME TOLERANCE THE ELAPSED BRANCH ABOVE USES, and for the
               same reason: these sessions are STILL OPEN, so both figures grow
               with the suite's own runtime while `secs` stays the nominal
               backdate. ±2 held only while the two reads happened close
               together, and broke the moment a third surface was added to each
               read — a fact about how long the test takes, not about the
               measure. What this assertion is really for, that the schedule
               removes something from a long span, is unaffected: the cases
               longer than a day are far outside any tolerance. */
            assert.ok(f.list <= secs + 10,
              `${label}: working time (${f.list}s) cannot exceed the `
              + `${secs}s that elapsed`);
            if (secs >= 24 * H) {
              assert.ok(f.list < secs - 1800,
                `${label}: working time (${f.list}s) should have the daily `
                + `break removed from ${secs}s; if it has not, the schedule is `
                + 'not in force and this suite proves nothing');
            }
          }
        }
      }
      await setMeasure('working');
    });

  await t.test('the per-day surfaces follow the switch too', async () => {
    /* MY HISTORY AND THE ARTIST REPORT are per-person-per-day rather than
       per-asset, so they are a different SCOPE of the same measure — they
       cannot be compared to the list figure directly, but they must move when
       the switch moves, or the studio has two meanings of "time spent" again. */
    const fs2 = require('node:fs');
    const path2 = require('node:path');
    const text2 = (rel) => fs2.readFileSync(path2.join(__dirname, '..', rel), 'utf8');

    assert.match(text2('src/artist-report.js'), /workLog\.MEASURE_SQL/,
      'the Artist Report asks the shared measure');

    /* MY HISTORY ASKS IT A DIFFERENT WAY NOW, and the change is the point
       (Prompt 93). It used to GROUP BY the IST date of started_at and sum the
       measure in SQL, which put a WHOLE session on the day it began: an evening
       that ran into the next morning showed entirely on the first day, and
       under the wall clock a Friday was credited with a shut weekend. It now
       hands each session's span to workLog.msByDay(), which splits it across
       the days it covered — the same split the Timesheet has always done, now
       written once. So what is pinned is that it still asks the shared module
       which measure is in force, and that it does not go back to grouping. */
    const hist = text2('src/history.js');
    assert.match(hist, /workLog\.msByDay/,
      'My History splits a session across the days it covered');
    assert.match(hist, /workLog\.measureAddsLive\(\)/,
      'and asks the shared module which measure is in force');
    assert.ok(!/GROUP BY day, w\.asset_id/.test(hist),
      'and does not attribute a session to the day it started');
    /* AND THE TIMESHEET DOES NOT, which is the one deliberate exception: its
       figure is what the exact-hours rule requires a day to add up to, and
       elapsed hours would let a day of lunch breaks satisfy it. */
    const wl = fs2.readFileSync(path2.join(__dirname, '..', 'src/work-log.js'), 'utf8');
    const day = wl.slice(wl.indexOf('async function dayTotalFor'));
    assert.ok(!/MEASURE_SQL/.test(day.slice(0, day.indexOf('\n}\n'))),
      'dayTotalFor is always working time — the timesheet is a record of '
      + 'working hours by definition');
  });

  /* AN ASSET WITH BOTH A CLOSED SESSION AND AN OPEN ONE — the shape the bug
   * actually needs, and the one the nine cases above do NOT have.
   *
   * Every asset above is running on a single OPEN session, and for an open
   * session the old mixed expression
   *
   *     SUM(COALESCE(seconds, TIMESTAMPDIFF(SECOND, started_at, NOW())))
   *
   * has a NULL `seconds` to coalesce away, so it falls through to the raw
   * TIMESTAMPDIFF and gives exactly what the fixed expression gives. The nine
   * boundary cases therefore cannot tell the two apart: a mutation restoring
   * the mixed form passed all of them, which is how this gap was found.
   *
   * The mix only appears once one session on the asset has been CLOSED, because
   * close() caches that session's COUNTED seconds into the column the COALESCE
   * prefers. Then one figure is part cached-counted and part wall-clock while
   * the other is wall-clock throughout — which is the owner's CHR-028 exactly:
   * an asset in progress that had been put down and picked up again.
   *
   * So: run it for 48 hours, put it down (closing the session), pick it up
   * again, and backdate the second session by 12. Elapsed is 60 hours. The
   * mixed form reads 58 — two lunch hours short, on the closed session only. */
  await t.test('an asset put down and picked up again still agrees with itself',
    async () => {
      const { formatDuration } = require('../src/duration');
      const mk = await as('root', '/users', { method: 'POST', body: {
        name: 'Mix', email: 'mix@ts.test', role: 'game_artist', password: PASSWORD } });
      assert.strictEqual(mk.status, 201, JSON.stringify(mk.body));
      const a = await as('root', `/assets/project/${id.project}`, { method: 'POST',
        body: { name: 'A_mix', type: 'prop', assigneeId: mk.body.user.id } });
      assert.strictEqual(a.status, 201, JSON.stringify(a.body));
      const aid = a.body.asset.id;

      const mTok = (await call('/auth/login', { method: 'POST', body: {
        email: 'mix@ts.test', password: PASSWORD } })).body.token;
      const st = await api(server.base, `/assets/${aid}/start`, { method: 'POST', token: mTok });
      assert.ok(st.status === 200 || st.status === 201, JSON.stringify(st.body));
      await q('UPDATE work_sessions SET started_at = NOW() - INTERVAL 48 HOUR WHERE asset_id = ?',
        [aid]);
      await q('UPDATE asset_assignments SET assigned_at = NOW() - INTERVAL 48 HOUR WHERE asset_id = ?',
        [aid]);

      /* PUT DOWN THROUGH THE REAL ROUTE, so close() caches counted seconds. */
      const down = await as('root', `/assets/${aid}/hold`, { method: 'POST', body: {} });
      assert.strictEqual(down.status, 200, `hold: ${JSON.stringify(down.body)}`);
      const cached = await q(
        'SELECT seconds FROM work_sessions WHERE asset_id = ? AND ended_at IS NOT NULL', [aid]);
      assert.ok(cached.length === 1, 'exactly one session was closed');
      assert.ok(Number(cached[0].seconds) < 48 * 3600,
        `the closed session cached counted seconds (${cached[0].seconds}s of 172800s), `
        + 'which is what the mixed expression would prefer over the wall clock');

      /* AND PICKED UP AGAIN. */
      const up = await as('root', `/assets/${aid}/resume`, { method: 'POST', body: {} });
      assert.strictEqual(up.status, 200, `resume: ${JSON.stringify(up.body)}`);
      await q('UPDATE work_sessions SET started_at = NOW() - INTERVAL 12 HOUR '
        + 'WHERE asset_id = ? AND ended_at IS NULL', [aid]);

      const board = await as('root', `/assets/project/${id.project}`);
      const row = (board.body.assets || []).find((x) => x.id === aid);
      assert.ok(row, 'the asset is on the board');
      const panel = await as('root', `/assets/${aid}/worklog`);
      assert.strictEqual(panel.status, 200, JSON.stringify(panel.body));
      const work = panel.body.work || {};

      const listSec = Number(row.time_spent_seconds);
      const panelSec = Number(typeof row.round_seconds === 'number'
        ? row.round_seconds : work.roundSeconds);
      assert.strictEqual(formatDuration(listSec * 1000), formatDuration(panelSec * 1000),
        `the list says ${formatDuration(listSec * 1000)} (${listSec}s) and the panel says `
        + `${formatDuration(panelSec * 1000)} (${panelSec}s) for the same asset at the same `
        + 'instant. One of them is mixing this asset\'s cached COUNTED seconds for its '
        + 'closed session with the wall clock for its open one.');

      /* AND BOTH ARE WORKING TIME, which is the default and the studio's own
         definition: 60 hours elapsed less the daily break, which a 48-hour
         stretch and a 12-hour one contain two or three times between them. The
         Prompt 83 version of this asserted the wall clock here, which was the
         decision the owner reversed. What matters is that the two surfaces say
         the SAME thing — asserted above, on the seconds — and that the figure
         is below the elapsed span rather than equal to it. */
      for (const [label, secs] of [['list', listSec], ['panel', panelSec]]) {
        assert.ok(secs > 0 && secs < 60 * 3600 - 1800,
          `the ${label} reads ${secs}s. Working time should be below the `
          + '216000s that elapsed, by the breaks inside it; a figure at 216000 '
          + 'means the schedule is not in force and this case proves nothing.');
      }

      /* AND UNDER THE OTHER SETTING THEY AGREE TOO, at the wall clock. */
      await setMeasure('elapsed');
      const byClock = await surfacesFor(aid);
      assert.ok(Math.abs(byClock.list - byClock.panel) <= 2,
        `elapsed: the list says ${byClock.list}s and the panel says `
        + `${byClock.panel}s for the same asset`);
      assert.ok(Math.abs(byClock.list - 60 * 3600) <= 60,
        `elapsed: ${byClock.list}s where 216000s elapsed`);
      await setMeasure('working');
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
      assert.ok(counted > 0 && counted <= 48 * 3600 - 3600,
        `close() cached ${counted}s for a 48-hour run, where 172800s elapsed. `
        + 'A 48-hour span contains the daily break once or twice, so at least '
        + 'an hour must be gone; a figure at or near 172800 means this database '
        + 'is recording 24 hours a day, so counted time equals elapsed and this '
        + 'suite cannot see the bug it was written for.')
    });
});
