/* WHAT A PAUSED CLOCK LOOKS LIKE (Prompt 95), in Chrome.
 *
 * The studio's report was about what they READ, so the proof has to be read the
 * same way: a real browser, a real session put down by the sweep, and the badge
 * and the panel as they are drawn. A server test can hold the words; only this
 * can hold that the words reach the screen.
 *
 * Two cases, because they are the two the report confused:
 *   - the studio's day ending, which has always read correctly;
 *   - a person's own hours being complete, which read "On hold" and told them
 *     to press a Resume that Prompt 92's rule refuses.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON,
  studioMinute, windowAgo, setRecordingWindows } = require('./helpers');

const cfg = config('pausebrowse');
const PASSWORD = 'Pause-Browser-95-1!';

let chromium = null;
try { ({ chromium } = require('playwright-core')); } catch { chromium = null; }
const SKIP = cfg ? (chromium ? false : 'playwright-core is not installed') : SKIP_REASON;

test('a paused clock on screen', { skip: SKIP }, async (t) => {
  let server; let token; let browser; let me; let artistId;
  const assets = {};

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'pb95', DEFAULT_USER_PASSWORD: PASSWORD,
      WORK_HOURS_SWEEP_MINUTES: '0' });
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'pb95', name: 'Owner', email: 'owner@pb95.test', password: PASSWORD } });
    token = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@pb95.test', password: PASSWORD } })).body.token;
    me = (await api(server.base, '/auth/me', { token })).body.user;
    await api(server.base, '/auth/tour-seen', { token, method: 'POST' });

    /* THE ARTIST, not the owner: a Super Admin holds timer.beyond_daily_hours
       and is never stopped at all — see the note in daily-stop-browser. */
    const artist = await api(server.base, '/users', { token, method: 'POST', body: {
      name: 'Artist', email: 'artist@pb95.test', password: PASSWORD, role: 'game_artist' } });
    assert.ok(artist.status < 400, JSON.stringify(artist.body));
    artistId = artist.body.user.id;
    const theirs = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'artist@pb95.test', password: PASSWORD } })).body.token;
    await api(server.base, '/auth/tour-seen', { token: theirs, method: 'POST' });

    const client = (await sql(cfg, 'SELECT id FROM clients LIMIT 1'))[0];
    await sql(cfg, 'INSERT INTO projects (id, `name`, client_id, owner_id) VALUES (?, ?, ?, ?)',
      ['p-pb95', 'Quantum Fortune', client.id, me.id]);
    for (const [key, name] of [['dayEnd', 'Day_End_01'], ['complete', 'Hours_Done_01']]) {
      const made = await api(server.base, '/assets/project/p-pb95', { token, method: 'POST',
        body: { name, type: 'prop', assigneeId: artistId } });
      assert.ok(made.status < 400, JSON.stringify(made.body));
      assets[key] = (made.body.asset || made.body.assets[0]).id;
      await sql(cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['in_progress', assets[key]]);
    }

    /* Two rounds the artist worked, each put down by one of the two day-end
       reasons. Written as the sweep writes them, with ended_at and the reason,
       so the page is reading exactly what a real evening leaves behind. */
    const anHourAgo = new Date(Date.now() - 3600000);
    const twoHoursAgo = new Date(Date.now() - 7200000);
    await sql(cfg,
      'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, ended_reason, seconds) '
      + "VALUES (?,?,?,1,?,?,'off_hours',3600)",
      ['ws-pb-1', assets.dayEnd, artistId, twoHoursAgo, anHourAgo]);
    await sql(cfg,
      'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, ended_reason, seconds) '
      + "VALUES (?,?,?,1,?,?,'daily_hours_reached',3600)",
      ['ws-pb-2', assets.complete, artistId, twoHoursAgo, anHourAgo]);

    /* THE STUDIO IS SHUT, and it has to be for this suite to mean anything.
       describePause asks whether recording picks up again on the same IST day:
       if it does, the pause is a BREAK and reads "Break", correctly. The day's
       end only reads as the day's end once there is no more of it to come. */
    await setRecordingWindows(server.base, token, [
      { ...windowAgo(studioMinute(), 240, 30), type: 'recording', label: 'Earlier today' },
    ]);

    browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium',
      args: ['--no-sandbox'] });
  });

  t.after(async () => {
    if (browser) await browser.close();
    if (server) await stopServer(server);
  });

  const signIn = async (who) => {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(server.base);
    await page.fill('#loginEmail', who);
    await page.fill('#loginPassword', PASSWORD);
    await page.click('#loginBtn');
    await page.waitForFunction(() => typeof state !== 'undefined' && state.token, { timeout: 30000 });
    return { page, errors };
  };

  /* The badge and the panel sentence, drawn by the page's own functions from
     the server's own held state — fetched through the page so nothing here
     re-implements either half. */
  const words = async (page, assetId) => page.evaluate(async (id) => {
    /* Through the page's own api() and the path the board itself loads, so the
       held state read here is the one the badge is drawn from — not a second
       endpoint that might answer differently. */
    const { assets } = await api('/assets/project/p-pb95');
    const held = (assets.find((a) => a.id === id) || {}).held;
    if (!held) return { none: true };
    const w = pauseWords(held);
    return { short: w.short, title: w.title, why: w.why, opens: w.opens,
      resumesItself: Boolean(w.resumesItself), reason: held.reason,
      pauseClass: held.pauseClass };
  }, assetId);

  await t.test('the studio\'s own day end says so, and not "On hold"', async () => {
    const { page, errors } = await signIn('artist@pb95.test');
    const w = await words(page, assets.dayEnd);
    assert.equal(w.none, undefined, 'the round reads as paused');
    assert.equal(w.reason, 'off_hours');
    assert.equal(w.pauseClass, 'studio');
    assert.equal(w.short, 'Outside working hours');
    assert.notEqual(w.short, 'On hold');
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('a completed day says so, and is explicitly not a hold', async () => {
    /* THE BUG THE STUDIO REPORTED, read the way they read it. */
    const { page, errors } = await signIn('artist@pb95.test');
    const w = await words(page, assets.complete);
    assert.equal(w.none, undefined, 'the round reads as paused');
    assert.equal(w.reason, 'daily_hours_reached');
    assert.equal(w.pauseClass, 'day_complete');
    assert.equal(w.short, 'Day complete');
    assert.notEqual(w.short, 'On hold');
    assert.match(w.why, /not a hold/i);
    assert.equal(w.resumesItself, true, 'and it does not ask for a Resume it would refuse');
    assert.match(w.opens, /next working day/);
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('the asset keeps its stage through both', async () => {
    const rows = await sql(cfg, 'SELECT id, status FROM assets WHERE project_id = ?', ['p-pb95']);
    for (const row of rows) {
      assert.equal(row.status, 'in_progress', `${row.id} was not moved by the end of the day`);
    }
    const holds = await sql(cfg,
      "SELECT 1 AS n FROM asset_events WHERE action = 'hold'");
    assert.equal(holds.length, 0, 'and nothing was written to any history as a hold');
  });

  await t.test('the Settings section draws the resume switch', async () => {
    const { page, errors } = await signIn('owner@pb95.test');
    /* The same open-and-read retry the other Settings suites use: the tab, the
       section and its two fetches all land separately, so the whole thing is
       asked again rather than slept through. */
    /* A GENEROUS BUDGET, because this runs alongside every other browser suite
       in a full run: the Settings tab, the section's accordion and its two
       fetches each land separately, and under load the first version's 18
       seconds was enough standalone and not enough in the suite. */
    let seen = null;
    for (let i = 0; i < 90 && !seen; i += 1) {
      await page.evaluate(() => setTab('settings'));
      await page.waitForTimeout(600);
      seen = await page.evaluate(() => {
        try { openSettingsSection('Daily Stop'); } catch { return null; }
        const el = document.getElementById('dailyStopSection');
        if (!el) return null;
        const box = el.querySelector('#ar_enabled');
        const save = el.querySelector('#ar_save');
        if (!box || !save || !save.offsetParent) return null;
        return { checked: box.checked,
          heading: /The next working day/.test(el.textContent),
          notAHold: /never put on Hold/.test(el.textContent),
          lastWeek: /The last seven days/.test(el.textContent) };
      });
    }
    assert.ok(seen, 'the resume switch is drawn (the section never settled)');
    assert.equal(seen.checked, true, 'and is on by default');
    assert.equal(seen.notAHold, true, 'it says plainly that the day end is not a Hold');
    assert.equal(seen.lastWeek, true, 'and shows what the switch has been doing');
    assert.equal(seen.heading, true);
    assert.deepEqual(errors, []);
    await page.close();
  });
});
