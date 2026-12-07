/* A DOWNLOAD IS AN ACTION, AND GOES ON THE RECORD.
 *
 * ===========================================================================
 * WHAT WAS WRONG. src/middleware/activity.js dropped every GET, and every
 * export in this application is a GET. So the timesheet download — which
 * builds a full req.activity() record under a comment reading "AUDIT-LOGGED ON
 * THE WAY OUT, and only on the way out" — has never written a row, on any
 * deployment, since the day it shipped. Nor had the Artist Report, the
 * Efficiency report, the Idle Report or the Activity Log's own export; two of
 * those gave up and wrote `console.log(`${req.user.email} downloaded ...`)` to
 * stdout instead, which is the shape of the problem stated in the source.
 *
 * Nobody could answer "who took the whole studio's hours away, and for which
 * month?" — which is the question an audit trail is for.
 *
 * THE RULE IS THE RESPONSE, NOT A FLAG ON THE ROUTE, and that is what most of
 * this suite is about. A GET is recorded when it handed over a file, which the
 * middleware reads off `Content-Disposition: attachment`. An opt-in would have
 * been smaller and would have rotted: coverage that depends on each route
 * remembering to ask is complete on the day it ships and quietly wrong from
 * the first export added afterwards. So the tests below are not only "the
 * timesheet download is logged" but "a download nobody enriched is logged,
 * and a screen's own fetch is not".
 *
 * THE WRITE IS NOT AWAITED — deliberately, see the middleware's own comment:
 * the response has already gone out. So every assertion about a row POLLS for
 * it rather than reading once, and every assertion about the ABSENCE of a row
 * waits for a row that does arrive first, so that "not there" means "not
 * written" and not "not written yet".
 */
const test = require('node:test');
const assert = require('node:assert');

const { config, resetSchema, startServer, stopServer, api, SKIP_REASON } = require('./helpers');
const activity = require('../src/activity');

/* ========================================================================= */
/* The string rule, with no server and no database                           */
/* ========================================================================= */

test('what counts as a file handed over', () => {
  /* THE HEADER THE BROWSER ACTS ON, in every spelling a route might use. */
  for (const value of ['attachment', 'attachment; filename="Timesheet_2026-03.xlsx"',
    'ATTACHMENT; filename="x.pdf"', '  attachment; filename*=UTF-8\'\'a%20b.csv']) {
    assert.strictEqual(activity.isAttachment(value), true, JSON.stringify(value));
  }

  /* `inline` IS NOT A DOWNLOAD. The chat attachment routes serve an image
     inline so the conversation can show it, and a preview is a page view. */
  for (const value of ['inline', 'inline; filename="shot.png"']) {
    assert.strictEqual(activity.isAttachment(value), false, JSON.stringify(value));
  }

  /* NO HEADER AT ALL is every ordinary screen fetch in the application. */
  for (const value of ['', null, undefined, 0, false]) {
    assert.strictEqual(activity.isAttachment(value), false, JSON.stringify(value));
  }

  /* AN ARRAY, because setHeader() accepts one and Node hands back what it was
     given. The first value is the one that counts. */
  assert.strictEqual(activity.isAttachment(['attachment; filename="a.xlsx"']), true);
  assert.strictEqual(activity.isAttachment(['inline', 'attachment']), false);

  /* AND IT IS A WORD, not a substring: a header that merely starts with those
     letters is not a disposition of `attachment`. */
  assert.strictEqual(activity.isAttachment('attachments-policy'), false);
  assert.strictEqual(activity.isAttachment('x-attachment'), false);
});

test('a download reads as a download in the log', () => {
  /* Without this the generic summary said "Changed: reports/artist.xlsx",
     which is the opposite of what happened. */
  assert.strictEqual(activity.describe('GET', '/api/reports/artist.xlsx'),
    'Downloaded: reports/artist.xlsx');
  assert.strictEqual(activity.describe('POST', '/api/assets'), 'Created: assets');
});

test('every module a download lands in is one the filter offers', () => {
  /* THE DROPDOWN IS BUILT FROM THE MODULE TABLE, so a module something writes
     to and the filter does not list is a set of rows nobody can reach. These
     three only started being written to when a download became an action. */
  for (const path of ['/api/timesheet/export', '/api/timesheets/export.xlsx',
    '/api/reports/artist.xlsx', '/api/reports/efficiency.pdf', '/api/idle/report.xlsx',
    '/api/activity/export.xlsx']) {
    const module = activity.moduleOf(path);
    assert.ok(activity.MODULES.includes(module),
      `${path} records under "${module}", which the filter does not offer`);
  }
  /* THE IDLE REPORT HAS TWO DOORS and one filter must find both. */
  assert.strictEqual(activity.moduleOf('/api/idle/report.pdf'), 'reports');
  assert.strictEqual(activity.moduleOf('/api/reports/efficiency.pdf'), 'reports');
  /* AND THE TIMESHEET DOWNLOAD BELONGS WITH THE TAB IT DOWNLOADS, though it is
     mounted at the singular path and matched nothing before. */
  assert.strictEqual(activity.moduleOf('/api/timesheet/export'), 'timesheet');
  assert.strictEqual(activity.moduleOf('/api/timesheets/week'), 'timesheet');
});

/* ========================================================================= */
/* End to end                                                                */
/* ========================================================================= */

const cfg = config('activitydownloads');
const SKIP = cfg ? false : SKIP_REASON;
const PASSWORD = 'Download-Log-1!';
const DAY = '2026-03-02';

test('downloads on the record, screen fetches not', { skip: SKIP }, async (t) => {
  await resetSchema(cfg);
  const server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'dl78' });
  const base = server.base;
  t.after(() => stopServer(server));

  await api(base, '/auth/bootstrap', { method: 'POST', body: {
    token: 'dl78', name: 'Zoe Boss', email: 'boss@dl.test', password: PASSWORD } });
  const boss = (await api(base, '/auth/login', { method: 'POST',
    body: { email: 'boss@dl.test', password: PASSWORD } })).body.token;

  const made = await api(base, '/users', { method: 'POST', token: boss,
    body: { name: 'Ana Fox', email: 'ana@dl.test', role: 'game_artist', password: PASSWORD } });
  assert.strictEqual(made.status, 201, JSON.stringify(made.body));
  const ana = made.body.user.id;

  /* ONE SUBMITTED LINE, so the timesheet download has something in it and the
     modal's own count is not nought — the route refuses nothing for an empty
     period, but a file with no rows makes a poor assertion. */
  const mysql = require('mysql2/promise');
  const conn = await mysql.createConnection({ host: cfg.host, port: cfg.port,
    user: cfg.user, password: cfg.password, database: cfg.database });
  t.after(() => conn.end());
  await conn.query("INSERT INTO timesheet_days (id, user_id, work_date, status, submitted_at) "
    + "VALUES (UUID(), ?, ?, 'submitted', NOW())", [ana, DAY]);
  await conn.query("INSERT INTO timesheet_entries (id, user_id, entry_date, non_project, hours, notes) "
    + "VALUES (UUID(), ?, ?, 'admin', 4, 'paperwork')", [ana, DAY]);

  /* ---- reading the log ------------------------------------------------- */

  const entries = async (query = '') =>
    (await api(base, `/activity?limit=200${query}`, { token: boss })).body.entries || [];

  /* POLLED, because the middleware does not await the write — see this file's
     header. Twenty tries at 100ms is two seconds, which is a very long time
     for one INSERT on a local database and still bounded. */
  const waitFor = async (predicate, what) => {
    for (let i = 0; i < 20; i += 1) {
      const found = (await entries()).find(predicate);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 100));
    }
    const seen = (await entries()).map((e) => `${e.action} ${e.path || ''}`);
    throw new Error(`${what} was never recorded. The log holds:\n  ${seen.join('\n  ')}`);
  };
  const byAction = (action) => (e) => e.action === action;
  const download = async (path) => {
    const res = await fetch(base + path, { headers: { Authorization: `Bearer ${boss}` } });
    const buffer = Buffer.from(await res.arrayBuffer());
    return { status: res.status, bytes: buffer.length,
      disposition: res.headers.get('content-disposition') || '' };
  };

  await t.test('the timesheet download writes the record it always claimed to', async () => {
    const got = await download(`/timesheet/export?from=${DAY}&to=${DAY}&include=projects,nonprojects`);
    assert.strictEqual(got.status, 200);
    assert.match(got.disposition, /^attachment;/);

    const entry = await waitFor(byAction('timesheet.export'), 'the timesheet download');
    assert.strictEqual(entry.module, 'timesheet');
    assert.strictEqual((entry.entity || {}).type, 'report');
    assert.match((entry.entity || {}).label || '', /^Timesheet_.*\.xlsx$/);
    assert.match(entry.summary || '', new RegExp(DAY));
    assert.strictEqual(entry.method, 'GET', 'recorded as the read it is');
    assert.strictEqual(entry.path, '/api/timesheet/export',
      'and the query string is not in the record \u2014 the period is, in `changes`');
    assert.match(entry.summary || '', /1 line\(s\) from 1 person\(s\)/);

    /* THE ENRICHMENT THE ROUTE BUILT, which nothing has ever been able to read:
       the period, the row count, the people count, whose lines were asked for,
       and which kinds of time were in the file. */
    const changes = entry.changes || {};
    assert.deepStrictEqual(Object.keys(changes).sort(),
      ['include', 'lines', 'people', 'period', 'users']);
    assert.strictEqual(changes.period.to, `${DAY} .. ${DAY}`);
    assert.strictEqual(String(changes.lines.to), '1');
    assert.strictEqual(String(changes.people.to), '1');
    assert.strictEqual(changes.users.to, 'everyone visible');
    assert.strictEqual(changes.include.to, 'projects, nonprojects');

    /* AND WHO DID IT. */
    assert.strictEqual((entry.actor || {}).email, 'boss@dl.test');
  });

  await t.test('a narrowed download says which kinds were in the file', async () => {
    const before = (await entries('&module=timesheet')).length;
    const got = await download(`/timesheet/export?from=${DAY}&to=${DAY}&include=nonprojects`);
    assert.strictEqual(got.status, 200);
    await waitFor((e) => e.action === 'timesheet.export'
      && (e.changes || {}).include && e.changes.include.to === 'nonprojects',
    'the narrowed download');
    assert.ok((await entries('&module=timesheet')).length > before,
      'a second download is a second line, not an update of the first');
  });

  await t.test('a refused download records nothing', async () => {
    /* WHY THIS PASSES, STATED, because a mutation run showed it was not for
       the reason the first draft of this comment claimed. A refusal answers
       with JSON and sets no Content-Disposition at all, so it is excluded by
       the DOWNLOAD rule — it never looked like a file handed over — and the
       `statusCode >= 400` guard beside it is not what stops it. That guard is
       what keeps a failed POST out, and tests/activity-log.test.js has pinned
       it since the log was built ("a refused request is not an action").
       
       Both statements are worth keeping: this one says a refused download is
       not a download, which is the rule this change added.
       
       Asserted by counting, and by making a download that DOES get recorded
       afterwards — so "no new line" cannot be "no line yet". */
    const before = (await entries('&module=timesheet')).length;
    assert.strictEqual((await download('/timesheet/export?from=nonsense&to=2026-03-31')).status, 400);
    assert.strictEqual((await download('/timesheet/export?from=2020-01-01&to=2026-12-31')).status, 400);
    const empty = await download(`/timesheet/export?from=${DAY}&to=${DAY}&include=`);
    assert.strictEqual(empty.status, 400);
    /* AND NONE OF THE THREE LOOKED LIKE A FILE. */
    assert.strictEqual(empty.disposition, '',
      'a refusal sets no Content-Disposition, which is why the download rule passes it over');

    const marker = await download(`/timesheet/export?from=${DAY}&to=${DAY}`);
    assert.strictEqual(marker.status, 200);
    await waitFor((e) => e.action === 'timesheet.export'
      && (e.changes || {}).include && e.changes.include.to === 'projects, nonprojects'
      && (e.changes.period || {}).to === `${DAY} .. ${DAY}`, 'the marker download');

    assert.strictEqual((await entries('&module=timesheet')).length, before + 1,
      'the one that worked, and none of the three that were refused');
  });

  await t.test('a download nobody enriched is recorded anyway', async () => {
    /* THE POINT OF MAKING THE RULE THE RESPONSE. The Artist Report calls no
       req.activity() at all — it writes the person's email to stdout — and it
       is on the record because it handed over a file.
       
       AND IT SETS ITS HEADERS WITH writeHead(status, {...}), not setHeader():
       a different path through Node, and the one this rule most depends on
       still holding. If that ever stops being readable at `finish`, this is
       the test that says so. */
    const got = await download('/reports/artist.xlsx');
    assert.strictEqual(got.status, 200, 'the Artist Report downloads');
    assert.match(got.disposition, /^attachment;/);

    const entry = await waitFor(byAction('reports.download'), 'the Artist Report');
    assert.strictEqual(entry.module, 'reports');
    assert.match(entry.summary || '', /^Downloaded: reports\/artist\.xlsx/);
  });

  await t.test('downloading the log is one line, not a log that fills itself', async () => {
    /* READING /api/activity IS A SCREEN FETCH and stays out, which is what
       keeps this table legible; downloading it as a file is a different act
       and is recorded. One line per export — which this asserts by counting
       before and after, because "the log records being read" would show up
       here as a count that grows on every read. */
    const before = (await entries()).length;
    const quiet = await entries();
    assert.strictEqual(quiet.length, before, 'reading it twice added nothing');

    const got = await download('/activity/export.xlsx');
    assert.strictEqual(got.status, 200);
    const entry = await waitFor(byAction('settings.download'), 'the activity export');
    assert.strictEqual(entry.module, 'settings');
    assert.match(entry.summary || '', /^Downloaded: activity\/export\.xlsx/);
    assert.strictEqual((await entries()).filter(byAction('settings.download')).length, 1,
      'exactly one line for one export');
  });

  await t.test('a screen’s own data is still not an action', async () => {
    /* COUNTED WITH THE MARKER EXCLUDED ON BOTH SIDES. Earlier subtests have
       already recorded Artist Report downloads, so counting everything before
       and everything-but-the-marker after subtracts those too and reads as
       lines having vanished — which is what the first draft of this did. */
    const others = (list) => list.filter((e) => e.action !== 'reports.download').length;
    const before = others(await entries());
    for (const path of ['/timesheets/week?date=2026-03-02', '/users', '/projects',
      '/notifications', '/timesheet/export/count?from=2026-03-02&to=2026-03-02',
      '/activity?limit=5']) {
      const res = await api(base, path, { token: boss });
      assert.ok(res.status < 400, `${path} -> ${res.status}`);
    }
    /* A DOWNLOAD AFTERWARDS, so the absence above is "nothing was written" and
       not "nothing has been written yet". */
    assert.strictEqual((await download('/reports/artist.xlsx')).status, 200);
    await waitFor((e) => e.action === 'reports.download', 'the trailing download');

    assert.strictEqual(others(await entries()), before,
      'six screen fetches, including the count endpoint beside the download, added no lines');
  });

  await t.test('a chat attachment is not an action, and is not recorded twice', async () => {
    /* THE MUTATION RUN CAUGHT THIS GAP: nothing here downloaded a chat file, so
       removing both chat patterns from the middleware's IGNORE list broke
       nothing. The hole is narrow and real — see below — and the second half of
       this test is the half that matters.
       
       A CHAT FILE IS SERVED `inline` UNLESS IT IS SCRIPTABLE. An SVG gets
       `attachment` plus a sandbox CSP, so a file carrying a script never
       becomes a page on this origin (see src/chat-files.js). So an SVG is the
       one chat attachment that looks like a download, and it is the one this
       test sends. */
    const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>', 'utf8');
    const direct = await api(base, '/chat/direct', { method: 'POST', token: boss,
      body: { userId: ana } });
    assert.strictEqual(direct.status, 200, JSON.stringify(direct.body));
    const form = new FormData();
    form.set('body', 'the logo');
    form.set('files', new Blob([SVG], { type: 'image/svg+xml' }), 'logo.svg');
    const sent = await fetch(`${base}/chat/${direct.body.conversationId}/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${boss}` }, body: form });
    const message = await sent.json().catch(() => ({}));
    assert.strictEqual(sent.status, 201, JSON.stringify(message));
    const attachmentId = ((message.message || {}).attachments || [])[0].id;
    assert.ok(attachmentId, 'the SVG went up');

    const others = (list) => list.filter((e) => e.action !== 'reports.download').length;

    /* THE CONVERSATION'S OWN DOOR records nothing: opening a file somebody sent
       you is reading your own messages, and a line per attachment would record
       who is talking to whom — which is what the four chat patterns beside
       these two exist to keep out of this table. */
    const before = others(await entries());
    const mine = await download(`/chat/attachments/${attachmentId}`);
    assert.strictEqual(mine.status, 200);
    assert.match(mine.disposition, /^attachment;/,
      'the SVG really is served as a download, so the exclusion is doing the work');
    assert.strictEqual((await download('/reports/artist.xlsx')).status, 200);
    await waitFor(byAction('reports.download'), 'the trailing download');
    assert.strictEqual(others(await entries()), before,
      'the conversation\u2019s own door added no line');

    /* THE OVERSIGHT DOOR records EXACTLY ONE, and that is the assertion the
       exclusion exists for. src/routes/chat-activity.js calls activity.record()
       itself — "Opened a chat file from Chat Activity" — because a lead reading
       somebody else's chat files is oversight and is meant to be on the record.
       Without the IGNORE pattern the middleware would add a SECOND line for the
       same click, and the log would read as two people having opened it. */
    const oversight = await download(`/chat-activity/attachments/${attachmentId}`);
    assert.strictEqual(oversight.status, 200);
    assert.match(oversight.disposition, /^attachment;/);
    await waitFor(byAction('chat.activity_file_opened'), 'the oversight record');
    const opened = (await entries()).filter(byAction('chat.activity_file_opened'));
    assert.strictEqual(opened.length, 1, 'one click, one line');
    assert.strictEqual(opened[0].summary, 'Opened a chat file from Chat Activity \u2014 logo.svg');
    /* AND NO SECOND LINE OF ANY OTHER SHAPE for the same request. */
    assert.strictEqual((await entries()).filter((e) =>
      (e.path || '').startsWith('/api/chat-activity/attachments')).length, 1,
    'and not one from the route and one from the middleware');
  });

  await t.test('the blank import templates are downloads and are not actions', async () => {
    /* THEY CARRY NO DATA AT ALL — a header row and nothing under it — so a
       line saying somebody fetched one is a line about their browser. Both are
       in the middleware's IGNORE list, which is the latch that does not depend
       on either route remembering anything. */
    const others = (list) => list.filter((e) => e.action !== 'reports.download').length;
    const before = others(await entries());
    for (const path of ['/assets/import-template.csv', '/users/import-template.csv']) {
      const got = await download(path);
      assert.strictEqual(got.status, 200, path);
      assert.match(got.disposition, /^attachment;/,
        `${path} really is a download, so the exclusion is doing the work`);
    }
    assert.strictEqual((await download('/reports/artist.xlsx')).status, 200);
    await waitFor((e) => e.action === 'reports.download', 'the trailing download');
    assert.strictEqual(others(await entries()), before, 'neither template added a line');
  });
});
