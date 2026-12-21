/* THE DAILY STOP ON SCREEN (Prompt 92), in Chrome.
 *
 * Three things a server test cannot establish: that the timer pill actually
 * draws the stop, that the Settings section draws its preview against the
 * studio's own hours, and — the one this file was extended for — that a reload
 * keeps the person signed in.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON,
  studioMinute, windowAgo, setRecordingWindows } = require('./helpers');

const cfg = config('dsbrowse');
const PASSWORD = 'Daily-Stop-Browser-1!';

let chromium = null;
try { ({ chromium } = require('playwright-core')); } catch { chromium = null; }
const SKIP = cfg ? (chromium ? false : 'playwright-core is not installed') : SKIP_REASON;

test('the daily stop on screen', { skip: SKIP }, async (t) => {
  let server; let token; let browser; let me; let artistId; let asset;
  const REQUIRED_HOURS = 2;
  const STARTED_AGO = 60;

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'dsb', DEFAULT_USER_PASSWORD: PASSWORD,
      WORK_HOURS_SWEEP_MINUTES: '0' });
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'dsb', name: 'Owner', email: 'owner@dsb.test', password: PASSWORD } });
    token = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@dsb.test', password: PASSWORD } })).body.token;
    me = (await api(server.base, '/auth/me', { token })).body.user;
    await api(server.base, '/auth/tour-seen', { token, method: 'POST' });

    /* Open from three hours ago to three hours ahead, so this suite runs at any
       hour, and two hours required — so a start an hour ago has an hour left
       and the pill has a stop still in front of it to announce. */
    await setRecordingWindows(server.base, token, [
      { ...windowAgo(studioMinute(), 180, -180), type: 'recording', label: 'Open now' },
    ]);
    await api(server.base, '/admin/settings/timesheet', { token, method: 'PUT', body: {
      maxDayHours: REQUIRED_HOURS, minLineHours: 0.25, maxLineHours: 24,
      loggableDays: [1, 2, 3, 4, 5, 6, 7] } });

    const client = (await sql(cfg, 'SELECT id FROM clients LIMIT 1'))[0];
    await sql(cfg, 'INSERT INTO projects (id, `name`, client_id, owner_id) VALUES (?, ?, ?, ?)',
      ['p-dsb', 'Stop Project', client.id, me.id]);
    /* THE ASSET IS THE ARTIST'S, not the owner's, and that is the whole reason
       this suite has two accounts.
       
       A Super Admin holds every key in the catalogue, timer.beyond_daily_hours
       among them — so the rule never stops them and /auth/me correctly sends
       them `exempt: true` with no stop time at all. The first version of this
       file signed in as the owner and waited half a minute for a note the
       server was right not to send. */
    const artist = await api(server.base, '/users', { token, method: 'POST', body: {
      name: 'Artist', email: 'artist@dsb.test', password: PASSWORD, role: 'game_artist' } });
    assert.ok(artist.status < 400, JSON.stringify(artist.body));
    artistId = artist.body.user.id;

    const made = await api(server.base, '/assets/project/p-dsb', { token, method: 'POST',
      body: { name: 'Stop_Pill_01', type: 'prop', assigneeId: artistId } });
    assert.ok(made.status < 400, JSON.stringify(made.body));
    asset = (made.body.asset || made.body.assets[0]).id;
    const theirs = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'artist@dsb.test', password: PASSWORD } })).body.token;
    await api(server.base, '/auth/tour-seen', { token: theirs, method: 'POST' });

    browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium',
      args: ['--no-sandbox'] });
  });

  t.after(async () => {
    if (browser) await browser.close();
    if (server) await stopServer(server);
  });

  const signIn = async (who = 'owner@dsb.test') => {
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

  /* ---------------------------------------------------------------------- */

  await t.test('a reload keeps the person signed in', async () => {
    /* THE REGRESSION THIS FILE EXISTS FOR AS MUCH AS THE PILL.
     *
     * boot's token-restore block read `presence` and `departmentsRequired`
     * without destructuring them from /auth/me. An undeclared identifier read
     * is a ReferenceError, not undefined, and it landed in that block's own
     * catch — whose job is to discard a token that no longer works. So every
     * reload signed the person out and cleared their stored token, silently,
     * with no failing request to look at. Found while adding `dailyStop` to the
     * same block; this is what keeps the next name from doing it again. */
    const { page, errors } = await signIn();
    await page.reload();
    await page.waitForFunction(() => typeof state !== 'undefined' && state.token, { timeout: 30000 });
    const after = await page.evaluate(() => ({
      token: Boolean(state.token),
      stored: Boolean(localStorage.getItem('zvky_token')),
      app: Boolean(document.querySelector('#projectSelect')),
    }));
    assert.equal(after.token, true, 'still signed in');
    assert.equal(after.stored, true, 'and the token was not thrown away');
    assert.equal(after.app, true, 'and the app is drawn, not the login form');
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('the timer pill says when the day stops', async () => {
    /* A running session an hour old, and an anchor to match. */
    await sql(cfg, 'DELETE FROM work_sessions');
    await sql(cfg, 'DELETE FROM user_day_anchors');
    await sql(cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['in_progress', asset]);
    const startedAt = new Date(Date.now() - STARTED_AGO * 60000);
    await sql(cfg,
      'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at) VALUES (?, ?, ?, 1, ?)',
      ['ws-dsb-1', asset, artistId, startedAt]);
    const day = require('../src/working-time').istPartsOf(Date.now()).day;
    await sql(cfg, 'INSERT INTO user_day_anchors (`day`, user_id, anchor_at) VALUES (?, ?, ?)',
      [day, artistId, startedAt]);

    const armed = await api(server.base, '/admin/settings/daily-stop', { token, method: 'PUT',
      body: { enabled: true, warnMinutes: 10,
        effectiveFrom: new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 19).replace('T', ' ') } });
    assert.equal(armed.status, 200, JSON.stringify(armed.body));

    const { page, errors } = await signIn('artist@dsb.test');
    await page.waitForSelector('#timerStopNote', { timeout: 30000 });
    const note = await page.evaluate(() =>
      (document.getElementById('timerStopNote') || {}).textContent || '');
    assert.match(note, /^Stops at \d{1,2}:\d{2} (AM|PM)/, note);
    assert.match(note, /\(2h completed\)/, note);
    /* An hour still to run, so the ten-minute warning is not in it yet. */
    assert.ok(!/minutes?$/.test(note), `no countdown an hour out: ${note}`);
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('with the switch off the note is gone', async () => {
    const off = await api(server.base, '/admin/settings/daily-stop', { token, method: 'PUT',
      body: { enabled: false } });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    const { page, errors } = await signIn('artist@dsb.test');
    await page.waitForSelector('#timerPill', { timeout: 30000 });
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() =>
      document.getElementById('timerStopNote')), null);
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('Settings previews the rule against the studio\'s own hours', async () => {
    const { page, errors } = await signIn();
    /* RE-ENTERED EACH ATTEMPT, rather than waited on. The Settings view renders
       its sections asynchronously and repaints as each one's fetch lands, so
       the section can be dropped and re-added under a test that is holding
       still: three earlier shapes of this case each caught a different moment
       of that — a button found attached and then gone, a section null a second
       after it opened, and a preview table that was there and then was not.
       Opening the tab, opening the section and reading it in one attempt, and
       trying again if any part of it is mid-flight, asks the question the way a
       person asks it. */
    let seen = null;
    for (let i = 0; i < 30 && !seen; i += 1) {
      await page.evaluate(() => setTab('settings'));
      await page.waitForTimeout(600);
      seen = await page.evaluate(() => {
        try { openSettingsSection('Daily Stop'); } catch { return null; }
        const el = document.getElementById('dailyStopSection');
        if (!el) return null;
        const rows = [...el.querySelectorAll('#ds_preview tr')].map((tr) =>
          [...tr.children].map((td) => td.textContent.trim()));
        const save = el.querySelector('#ds_save');
        if (!rows.length || !save || !save.offsetParent) return null;
        return {
          heading: (el.querySelector('h3') || {}).textContent,
          rows,
          shared: /shared with the evening rule/.test(el.textContent),
          warn: (el.querySelector('#ds_warn') || {}).value,
        };
      });
    }
    assert.ok(seen, 'the Daily Stop section settled and opened');
    assert.equal(seen.heading, 'Daily Stop');
    assert.equal(seen.rows.length, 5, 'a row per pinned start time');
    assert.ok(seen.rows.every((r) => /\d:\d{2} (AM|PM)/.test(r[1])), JSON.stringify(seen.rows));
    assert.equal(seen.shared, true, 'and it says the date is shared');
    assert.equal(seen.warn, '10');
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('a role without the key sees no Daily Stop section', async () => {
    const { page } = await signIn('artist@dsb.test');
    assert.equal(await page.evaluate(() => document.getElementById('dailyStopSection')), null);
    await page.close();
  });
});
