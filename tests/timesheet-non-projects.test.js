/* THE NON-PROJECTS HALF OF THE TIMESHEET, IN THE DOWNLOAD.
 *
 * ===========================================================================
 * THE BUG THIS SUITE IS THE RECORD OF. The download SELECTed non-project lines
 * from the day it shipped — the joins to projects, clients and assets are LEFT
 * and nothing in the WHERE requires a project — but it gave those lines nothing
 * to be recognised by. Project Name, Client Name, Asset Name and Department all
 * came out empty, so a day holding Training, On Site, Internal Meeting, Admin
 * and Holiday was five rows of a date, a name and a number of hours, all
 * identical. Leave was dropped from the file outright. The lines read as
 * missing because they were there and they were blank.
 *
 * So the assertions here are about IDENTITY and not about presence alone: a row
 * being in the file is not the claim, a reader being able to tell what it is is.
 * Every assertion below would have passed on the old code if it only counted
 * rows; each one names a cell.
 *
 * THREE PARTS, AND THE FIRST TWO NEED NOTHING RUNNING:
 *   the mapping      one database row to one spreadsheet row, for every
 *                    category the studio seeds and for the ones it does not;
 *   the query        the ONE builder the count and the download share, and the
 *                    Include choice that narrows both;
 *   end to end       a real server, a real database, a real .xlsx parsed back
 *                    into rows, with every category on a submitted day.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const validator = require('./xlsx-validator');
const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON } = require('./helpers');

const exporter = require('../src/timesheet-export');
const writer = require('../src/timesheet-export-xlsx');
const defaults = require('../src/reference-defaults');

/* ========================================================================= */
/* PART ONE — the mapping                                                    */
/* ========================================================================= */

/* The labels a studio that has renamed nothing has, taken from the seed rather
   than retyped: a category added to the seed list arrives in this suite with
   it, and the loop below then has a case for it that nobody had to write. */
const SEEDED = defaults.TIMESHEET_CATEGORIES;
const LABELS = new Map(SEEDED.map((c) => [c.key, c.label]));
const SUBS = new Map(defaults.TIMESHEET_SUB_OPTIONS.map((o) => [o.key, o.label]));

/* A row as the query hands it over. Only the fields the mapping reads. */
const dbRow = (over = {}) => ({
  day: '2026-03-02', artist: 'Ana Fox', clientName: null, projectName: null,
  assetName: null, assetType: null, assetCategory: null, bidHours: null,
  hours: '1.00', category: null, subKey: null, tlAction: null,
  projectMeeting: 0, notes: null, ...over,
});
const map = (over) => exporter.mapRow(dbRow(over), SUBS, new Map(), LABELS);

test('every non-project category produces a row that says what it is', () => {
  for (const cat of SEEDED) {
    const row = map({ category: cat.key, hours: '2.50' });
    assert.ok(row, `${cat.key} is a row at all`);

    /* THE THREE CELLS THAT WERE BLANK. Named one at a time, because "the row is
       there" is exactly what was true before and exactly what was not the
       problem. */
    assert.strictEqual(row.projectName, exporter.NON_PROJECT_LABEL,
      `${cat.key}: Project Name is the one word the column can be filtered on`);
    assert.strictEqual(row.assetName, cat.label,
      `${cat.key}: Asset Name carries the category's own label`);
    /* NO CLIENT — except On Site, which names one. An On Site line's
       sub-option IS a client (the Timesheet's own "On Site Client" dropdown),
       so Prompt 78 puts it in the Client Name column; every other non-project
       line leaves that column empty, because there is no client and a studio's
       own name in there would read as billable work. */
    if (cat.key === 'on_site') {
      assert.strictEqual(
        exporter.mapRow(dbRow({ category: 'on_site', subKey: 'on_site_csr2_on_site' }),
          SUBS, new Map(), LABELS).clientName,
        'CSR2 On Site', 'an On Site line fills the Client Name column');
      assert.strictEqual(row.clientName, null,
        'and an On Site line with no client chosen still leaves it empty');
    } else {
      assert.strictEqual(row.clientName, null, `${cat.key}: no client`);
    }

    /* AND THE TWO THAT DESCRIBE AN ASSET, which a non-project line has not. */
    assert.strictEqual(row.department, null, `${cat.key}: no department`);
    assert.strictEqual(row.bidHours, null, `${cat.key}: no bid hours`);

    assert.strictEqual(row.date, '2026-03-02');
    assert.strictEqual(row.artist, 'Ana Fox', `${cat.key}: and it names who filed it`);
  }
});

test('no two categories produce the same row, which is the whole complaint', () => {
  const seen = new Map();
  for (const cat of SEEDED) {
    const row = map({ category: cat.key, hours: '1.00' });
    const key = JSON.stringify(row);
    assert.ok(!seen.has(key),
      `${cat.key} is indistinguishable from ${seen.get(key)} in the file`);
    seen.set(key, cat.key);
  }
  assert.strictEqual(seen.size, SEEDED.length);
});

test('the sub-option is named beside the category', () => {
  const cases = [
    ['idle', 'idle_left_early', 'Idle — Left Early'],
    ['training', 'training_training_2d_art', 'Training — Training 2D Art'],
    ['on_site', 'on_site_csr2_on_site', 'On Site — CSR2 On Site'],
  ];
  for (const [category, subKey, expected] of cases) {
    assert.strictEqual(map({ category, subKey }).assetName, expected);
  }
  /* A category with no second dropdown is the label alone — no dangling dash. */
  assert.strictEqual(map({ category: 'admin' }).assetName, 'Admin');
  assert.ok(!map({ category: 'admin' }).assetName.includes('—'));
});

test('idle keeps its own hours column and its own remarks', () => {
  const row = map({ category: 'idle', subKey: 'idle_system_issues',
    hours: '2.00', notes: 'the render farm was down' });
  assert.strictEqual(row.idleHours, 2, 'idle hours, not task hours');
  assert.strictEqual(row.taskHours, null);
  assert.strictEqual(row.remarks, 'System Issues: the render farm was down');
  assert.strictEqual(row.assetName, 'Idle — System Issues');

  /* The sub-option alone, and the note alone — Prompt 62's three cases, kept. */
  assert.strictEqual(map({ category: 'idle', subKey: 'idle_late_login' }).remarks, 'Late Login');
  assert.strictEqual(map({ category: 'idle', notes: '  typed  ' }).remarks, 'typed');
  assert.strictEqual(map({ category: 'idle' }).remarks, null);
});

test('every other category is Task Hours, and its note is not a remark', () => {
  for (const cat of SEEDED) {
    if (cat.key === 'idle' || exporter.HOURS_BLANK.has(cat.key)) continue;
    const row = map({ category: cat.key, hours: '3.25', notes: 'my own working note' });
    assert.strictEqual(row.taskHours, 3.25, `${cat.key} is task hours`);
    assert.strictEqual(row.idleHours, null, `${cat.key} is not idle`);
    assert.strictEqual(row.remarks, null,
      `${cat.key}: the remarks column is the template's question about idle time`);
  }
});

test('Leave is a row that carries its hours', () => {
  /* THREE RULES IN THREE PROMPTS, and this test has now held all of them.
     Prompt 62 produced no row at all. Prompt 77 produced a named row with both
     hour cells empty, so a hand-total of Task Hours stayed "worked hours".
     Prompt 91 reports that as the owner's bug — the hours were missing from the
     sheet — and puts them in Task Hours. What the hand-total loses, the
     Submissions sheet gives back as four separate columns. */
  const row = map({ category: 'leave', hours: '8.00', notes: 'Approved leave' });
  assert.ok(row, 'Prompt 62 returned nothing here');
  assert.strictEqual(row.assetName, 'Leave');
  assert.strictEqual(row.projectName, exporter.NON_PROJECT_LABEL);
  assert.strictEqual(row.taskHours, 8, 'the leave hours are in Task Hours');
  assert.strictEqual(row.idleHours, null, 'and never in Idle Hours');
  assert.strictEqual(row.artist, 'Ana Fox', 'and the person is still named');
});

test('a renamed or retired category re-labels every line ever filed', () => {
  /* THE LABELS COME FROM THE REFERENCE TABLES. A studio that renamed Idle to
     "Bench time" gets the new word on lines filed years ago, because the line
     stores the key. */
  const renamed = new Map([['idle', 'Bench time']]);
  assert.strictEqual(
    exporter.mapRow(dbRow({ category: 'idle' }), SUBS, new Map(), renamed).assetName,
    'Bench time');

  /* AND A CATEGORY WITH NO ROW AT ALL falls back to its key rather than to an
     empty cell: the hours were filed against something, and nothing else in
     the file records what. */
  assert.strictEqual(map({ category: 'recruitment' }).assetName, 'recruitment');
  assert.strictEqual(
    exporter.mapRow(dbRow({ category: 'idle' })).assetName, 'idle',
    'with no labels at all it is the key, never blank');

  /* A retired SUB-OPTION the same way. */
  assert.strictEqual(map({ category: 'idle', subKey: 'idle_gone' }).assetName,
    'Idle — idle_gone');
});

test('a non-project line reads no asset even if the row carries one', () => {
  /* The server refuses an asset on a non-project line and has since the daily
     model landed. A row that has one anyway comes from a database somebody
     edited; the category is still the true description of the hours. */
  const row = map({ category: 'training', assetName: 'Hero Idle', assetType: '2D Animation',
    assetCategory: 'Character', bidHours: 40 });
  assert.strictEqual(row.assetName, 'Training');
  assert.strictEqual(row.department, null);
  assert.strictEqual(row.bidHours, null);
});

test('project work is untouched by all of this', () => {
  const row = exporter.mapRow(dbRow({
    clientName: 'Acme', projectName: 'Orbit', assetName: 'Hero Idle',
    assetType: 'animation', assetCategory: null, bidHours: '40.00',
    hours: '7.50', notes: 'blocked out the run cycle',
  }), SUBS, new Map(), LABELS);
  assert.strictEqual(row.clientName, 'Acme');
  assert.strictEqual(row.projectName, 'Orbit');
  assert.strictEqual(row.assetName, 'Hero Idle');
  /* THE REAL RULE, STILL CONSULTED: `animation` is the one type name
     src/asset-discipline.js knows, and anything else is Art until a studio maps
     a category to Animation. Both answers are asserted so a mapping that
     stopped asking would fail here rather than quietly reading 'Art'. */
  assert.strictEqual(row.department, 'Animation');
  assert.strictEqual(exporter.mapRow(dbRow({
    projectName: 'Orbit', assetName: 'Reel Frame', assetType: 'background',
  }), SUBS, new Map(), LABELS).department, 'Art');
  assert.strictEqual(exporter.mapRow(dbRow({
    projectName: 'Orbit', assetName: 'Reel Frame', assetType: 'background',
    assetCategory: 'Motion',
  }), SUBS, new Map([['Motion', 'animation']]), LABELS).department, 'Art',
  'the discipline map is the third argument, not the sub-option one');
  assert.strictEqual(exporter.mapRow(dbRow({
    projectName: 'Orbit', assetName: 'Reel Frame', assetType: 'background',
    assetCategory: 'Motion',
  }), SUBS, new Map([['Motion', 'animation']]), LABELS).assetName, 'Reel Frame');
  assert.strictEqual(row.bidHours, 40);
  assert.strictEqual(row.taskHours, 7.5);
  assert.strictEqual(row.idleHours, null);
  assert.strictEqual(row.remarks, null, 'a project line has never had a remark');

  /* A TL Action line, which is project work with no asset — Prompt 57's row. */
  const tl = exporter.mapRow(dbRow({
    clientName: 'Acme', projectName: 'Orbit', tlAction: 'review', hours: '1.25',
  }), SUBS, new Map(), LABELS);
  assert.strictEqual(tl.projectName, 'Orbit', 'and NOT the non-project word');
  assert.ok(tl.assetName && tl.assetName.length, 'the TL label stands in for the asset');
  assert.strictEqual(tl.taskHours, 1.25);
});

test('the workbook still has the studio’s ten columns and no more', () => {
  /* PROMPT 77 ADDS NO COLUMN, no sheet and no totals row. The format suite
     compares the file with the committed template cell for cell; this is the
     one line that says the mapping did not grow a key the template has no
     column for. */
  assert.strictEqual(writer.COLUMNS.length, 10);
  const keys = new Set(writer.COLUMNS.map((c) => c.key));
  for (const row of [map({ category: 'idle', subKey: 'idle_late_login', notes: 'x' }),
    map({ category: 'leave' }), exporter.mapRow(dbRow({ projectName: 'Orbit' }), SUBS)]) {
    assert.deepStrictEqual(Object.keys(row).filter((k) => !keys.has(k)), [],
      'every field of a row has a column to go in');
    assert.strictEqual(Object.keys(row).length, 10);
  }
});

/* ========================================================================= */
/* PART TWO — the one query builder, and the Include choice                  */
/* ========================================================================= */

test('the Include choice, as the query string spells it', () => {
  /* ABSENT IS BOTH, which is what makes a Prompt 62 bookmark keep working. */
  assert.deepStrictEqual(exporter.parseInclude(undefined),
    { ok: true, include: ['projects', 'nonprojects'] });
  assert.deepStrictEqual(exporter.parseInclude(null).include, ['projects', 'nonprojects']);

  /* PRESENT AND EMPTY IS A PAGE THAT SENT NOTHING TICKED, and is refused. */
  const none = exporter.parseInclude('');
  assert.strictEqual(none.ok, false);
  assert.strictEqual(none.status, 400);
  assert.strictEqual(none.field, 'include');
  assert.match(none.error, /at least one/i);
  assert.strictEqual(exporter.parseInclude(' , ').ok, false, 'and so is a list of nothing');

  /* ONE OF EACH. */
  assert.deepStrictEqual(exporter.parseInclude('projects').include, ['projects']);
  assert.deepStrictEqual(exporter.parseInclude('nonprojects').include, ['nonprojects']);

  /* ORDER AND SPELLING DO NOT MATTER; the answer is in the module's own order,
     because that array is what the SQL and the audit record are built from. */
  for (const text of ['projects,nonprojects', 'nonprojects,projects',
    ' NonProjects , PROJECTS ', 'projects,projects,nonprojects']) {
    assert.deepStrictEqual(exporter.parseInclude(text).include,
      ['projects', 'nonprojects'], text);
  }

  /* AND A WORD THAT IS NOT A KIND OF TIME is refused by name. */
  const bad = exporter.parseInclude('assets');
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.field, 'include');
  assert.match(bad.error, /assets/);

  /* validate() carries it through, and still refuses the dates first. */
  const ok = exporter.validate({ from: '2026-03-01', to: '2026-03-31', include: 'nonprojects' });
  assert.deepStrictEqual(ok.include, ['nonprojects']);
  assert.deepStrictEqual(
    exporter.validate({ from: '2026-03-01', to: '2026-03-31' }).include,
    ['projects', 'nonprojects'], 'and defaults to both');
  assert.strictEqual(
    exporter.validate({ from: 'nonsense', to: '2026-03-31', include: '' }).field, 'from',
    'a broken date is the first answer, not the include');
});

test('the count and the download are built from the same FROM and WHERE', () => {
  for (const include of [['projects'], ['nonprojects'], ['projects', 'nonprojects']]) {
    const rows = exporter.rowSql(include);
    const count = exporter.countSql(include);
    const where = exporter.whereSql(include);

    /* THE SHARED HALVES, ASSERTED AS SUBSTRINGS OF BOTH. Prompt 62 had two
       statements and a comment promising they matched; this is the promise. */
    assert.ok(rows.includes(where), 'the rows query carries the shared WHERE');
    assert.ok(count.includes(where), 'and so does the count');
    const from = 'FROM timesheet_entries e';
    const fromBlock = rows.slice(rows.indexOf(from), rows.indexOf('WHERE'));
    assert.ok(count.includes(fromBlock), 'both carry the same joins, character for character');

    /* AND NOTHING IN EITHER REQUIRES A PROJECT, A CLIENT OR AN ASSET. */
    for (const [sqlText, what] of [[rows, 'rows'], [count, 'count']]) {
      for (const table of ['projects p', 'clients  c', 'assets   a']) {
        assert.ok(sqlText.includes(`LEFT JOIN ${table}`), `${what}: ${table} is LEFT joined`);
      }
      assert.ok(!/\bJOIN projects\b(?! p ON)/.test(sqlText.replace(/LEFT JOIN/g, 'LEFT_JOIN')),
        `${what}: no inner join to projects`);
      assert.ok(!/(p|c|a)\.id IS NOT NULL/.test(sqlText),
        `${what}: no condition requires one of the three`);
      assert.ok(!/e\.(project_id|client_id|asset_id) IS NOT NULL/.test(sqlText),
        `${what}: and none requires the line to carry one`);
    }
  }
});

test('the Include choice is the only thing that changes the WHERE', () => {
  const both = exporter.whereSql(['projects', 'nonprojects']);
  assert.ok(!both.includes('non_project'),
    'both kinds adds no clause at all, rather than a tautology');
  assert.ok(exporter.whereSql(['projects']).endsWith('e.non_project IS NULL'));
  assert.ok(exporter.whereSql(['nonprojects']).endsWith('e.non_project IS NOT NULL'));
  /* The three the day's status and the person's id are always there. */
  for (const include of [['projects'], ['nonprojects'], ['projects', 'nonprojects']]) {
    const where = exporter.whereSql(include);
    assert.ok(where.includes('d.status IN ($4)'), 'only submitted days');
    assert.ok(where.includes('e.user_id IN ($3)'), 'only visible people');
    assert.ok(where.includes('e.entry_date BETWEEN $1 AND $2'), 'only the period');
  }
});

test('the placeholders are in order, which is what src/db.js needs', () => {
  /* translate() in src/db.js pushes params by the order it MEETS a $n, so a
     repeated or out-of-order placeholder binds the wrong value. Both statements
     must read $1..$4 once each, ascending. */
  for (const include of [['projects'], ['nonprojects'], ['projects', 'nonprojects']]) {
    for (const sqlText of [exporter.rowSql(include), exporter.countSql(include)]) {
      const found = (sqlText.match(/\$\d+/g) || []).map((p) => Number(p.slice(1)));
      assert.deepStrictEqual(found, [1, 2, 3, 4], JSON.stringify(include));
    }
  }
});

/* ========================================================================= */
/* PART THREE — end to end                                                   */
/* ========================================================================= */

const cfg = config('tsnonprojects');
const SKIP = cfg ? false : SKIP_REASON;
const PASSWORD = 'Non-Projects-1!';
const DAY = '2026-03-02';          // a submitted Monday
const DRAFT_DAY = '2026-03-03';    // filed but never submitted

/* Every <c> of the sheet, by reference, as a string or a number. */
function parseWorkbook(buffer) {
  const got = validator.parts(buffer);
  const sheet = validator.parseXml(got.parts.get('xl/worksheets/sheet1.xml').toString('utf8'));
  const kid = (node, name) => node.children.find((c) => c.name === name);
  const kids = (node, name) => node.children.filter((c) => c.name === name);
  const EPOCH = Date.UTC(1899, 11, 30);
  const out = [];
  for (const row of kids(kid(sheet, 'sheetData'), 'row')) {
    const r = Number(row.attrs.r);
    if (r < 3) continue;                       // row 1 the title, row 2 the headers
    const cells = new Map();
    for (const c of kids(row, 'c')) {
      const column = c.attrs.r.replace(/\d+/g, '');
      const is = kid(c, 'is');
      const v = kid(c, 'v');
      cells.set(column, is ? (kid(is, 't') || {}).text : (v ? v.text : null));
    }
    const letters = 'ABCDEFGHIJ'.split('');
    const values = letters.map((L) => (cells.has(L) ? cells.get(L) : null));
    /* COLUMN A IS A SERIAL with a date format; turned back into the calendar
       day so a row can be compared with what was seeded. */
    const serial = values[0] === null ? null : Number(values[0]);
    out.push({
      date: serial === null ? null
        : new Date(EPOCH + serial * 86400000).toISOString().slice(0, 10),
      artist: values[1], clientName: values[2], projectName: values[3],
      assetName: values[4], department: values[5],
      bidHours: values[6] === null ? null : Number(values[6]),
      taskHours: values[7] === null ? null : Number(values[7]),
      idleHours: values[8] === null ? null : Number(values[8]),
      remarks: values[9],
    });
  }
  return out;
}

test('the Non-Projects lines, end to end, in a real workbook', { skip: SKIP }, async (t) => {
  await resetSchema(cfg);
  const server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'np77' });
  const base = server.base;
  t.after(() => stopServer(server));

  await api(base, '/auth/bootstrap', { method: 'POST', body: {
    token: 'np77', name: 'Zoe Boss', email: 'boss@np.test', password: PASSWORD } });
  const login = async (email) => (await api(base, '/auth/login',
    { method: 'POST', body: { email, password: PASSWORD } })).body.token;
  const boss = await login('boss@np.test');

  const make = async (name, email, role) => {
    const res = await api(base, '/users', { method: 'POST', token: boss,
      body: { name, email, role, password: PASSWORD } });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.user.id;
  };
  const ana = await make('Ana Fox', 'ana@np.test', 'game_artist');
  const bo = await make('Bo Li', 'bo@np.test', 'game_artist');

  /* A client, a project and an asset, so there is real project work to sit
     beside the non-project lines and be compared with. */
  const clients = await api(base, '/clients', { method: 'POST', token: boss,
    body: { name: 'Acme Games' } });
  assert.strictEqual(clients.status, 201, JSON.stringify(clients.body));
  const clientId = clients.body.client.id;
  const projects = await api(base, '/projects', { method: 'POST', token: boss,
    body: { name: 'Orbit', clientId } });
  assert.strictEqual(projects.status, 201, JSON.stringify(projects.body));
  const projectId = projects.body.project.id;
  /* `animation` IS THE ONE TYPE NAME THE ART / ANIMATION RULE KNOWS (see
     src/asset-discipline.js), and the asset categories list ships empty, so the
     asset carries a type and no category. That makes the Department column on
     the project line below a real answer from the real rule rather than a
     blank. */
  const assets = await api(base, `/assets/project/${projectId}`, { method: 'POST', token: boss,
    body: { name: 'Hero Idle', type: 'animation', manHours: 40 } });
  assert.strictEqual(assets.status, 201, JSON.stringify(assets.body));
  const assetId = assets.body.asset.id;

  /* THE LINES, SEEDED IN SQL. The write path has its own suites and its own
     working-day window; what is under test here is the read path, and a fixed
     March Monday is what makes the assertions below readable. */
  const day = async (userId, date, status) => sql(cfg,
    `INSERT INTO timesheet_days (id, user_id, work_date, status, submitted_at)
     VALUES (UUID(), ?, ?, ?, ${status === 'draft' ? 'NULL' : 'NOW()'})`,
    [userId, date, status]);
  const line = async (userId, date, over = {}) => sql(cfg,
    `INSERT INTO timesheet_entries
       (id, user_id, entry_date, client_id, project_id, asset_id,
        non_project, non_project_sub, hours, notes)
     VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [userId, date, over.clientId || null, over.projectId || null, over.assetId || null,
      over.nonProject || null, over.sub || null, over.hours, over.notes || null]);

  await day(ana, DAY, 'submitted');
  await day(bo, DAY, 'submitted');
  await day(ana, DRAFT_DAY, 'draft');

  /* ANA: one line of project work, then one line of EVERY category. */
  await line(ana, DAY, { clientId, projectId, assetId, hours: 3 });
  const SUB_FOR = { idle: 'idle_left_early', training: 'training_training_2d_art',
    on_site: 'on_site_csr2_on_site' };
  for (const cat of SEEDED) {
    await line(ana, DAY, { nonProject: cat.key, sub: SUB_FOR[cat.key] || null,
      hours: 1, notes: `a note on ${cat.key}` });
  }
  /* BO: non-project time only, and one of them is Leave. */
  await line(bo, DAY, { nonProject: 'training', sub: 'training_training_2d_animation', hours: 4 });
  await line(bo, DAY, { nonProject: 'idle', sub: 'idle_system_issues', hours: 2,
    notes: 'the render farm was down' });
  await line(bo, DAY, { nonProject: 'leave', hours: 8 });
  /* AND A DRAFT DAY nobody submitted, which must not reach the file. */
  await line(ana, DRAFT_DAY, { nonProject: 'admin', hours: 5, notes: 'not submitted' });
  await line(ana, DRAFT_DAY, { clientId, projectId, assetId, hours: 2 });

  const download = async (query, token = boss) => {
    const res = await fetch(`${base}/timesheet/export?${query}`,
      { headers: { Authorization: `Bearer ${token}` } });
    if (res.status !== 200) return { status: res.status, body: await res.json() };
    return { status: 200, rows: parseWorkbook(Buffer.from(await res.arrayBuffer())) };
  };
  const counted = async (query, token = boss) =>
    api(base, `/timesheet/export/count?${query}`, { token });

  const PERIOD = `from=${DAY}&to=${DAY}`;

  await t.test('every category is in the file, and each one says what it is', async () => {
    const got = await download(PERIOD);
    assert.strictEqual(got.status, 200);

    /* ANA'S NON-PROJECT LINES, one per seeded category, each named. */
    const anaRows = got.rows.filter((r) => r.artist === 'Ana Fox');
    const nonProject = anaRows.filter((r) => r.projectName === exporter.NON_PROJECT_LABEL);
    assert.strictEqual(nonProject.length, SEEDED.length,
      `one row per category: ${JSON.stringify(nonProject.map((r) => r.assetName))}`);

    const byName = new Map(nonProject.map((r) => [r.assetName, r]));
    for (const cat of SEEDED) {
      const want = SUB_FOR[cat.key]
        ? `${cat.label} — ${SUBS.get(SUB_FOR[cat.key])}` : cat.label;
      const row = byName.get(want);
      assert.ok(row, `"${want}" is in the file — found ${[...byName.keys()].join(' | ')}`);
      /* THE ON SITE CLIENT IN THE CLIENT NAME COLUMN — Prompt 78's single
         change to this mapping. See the pure test above. */
      if (cat.key === 'on_site') {
        assert.strictEqual(row.clientName, SUBS.get(SUB_FOR.on_site),
          'on_site: the On Site Client, by its label');
      } else {
        assert.strictEqual(row.clientName, null, `${cat.key}: no client`);
      }
      assert.strictEqual(row.department, null, `${cat.key}: no department`);
      assert.strictEqual(row.bidHours, null, `${cat.key}: no bid hours`);
      assert.strictEqual(row.date, DAY);
    }

    /* THE HOURS, IN THE RIGHT COLUMN, for the three kinds that differ. */
    assert.strictEqual(byName.get('Idle — Left Early').idleHours, 1);
    assert.strictEqual(byName.get('Idle — Left Early').taskHours, null);
    assert.strictEqual(byName.get('Idle — Left Early').remarks,
      'Left Early: a note on idle');
    assert.strictEqual(byName.get('Admin').taskHours, 1);
    assert.strictEqual(byName.get('Admin').idleHours, null);
    assert.strictEqual(byName.get('Admin').remarks, null);
    /* LEAVE CARRIES ITS HOURS NOW (Prompt 91). This asserted null in both
       columns under Prompt 77's rule, which kept Task Hours meaning "worked"
       so a hand-total was honest. The owner reported the consequence as a bug —
       "Leave hours do not appear in the downloaded sheet" — and Prompt 91 puts
       them in Task Hours. The hand-total now includes leave; the Submissions
       sheet carries the four kinds of hours separately, which is where that
       need is met instead. */
    assert.strictEqual(byName.get('Leave').taskHours, 1, 'leave hours are in Task Hours');
    assert.strictEqual(byName.get('Leave').idleHours, null, 'and never in Idle Hours');

    /* AND THE PROJECT LINE BESIDE THEM is what it always was. */
    const work = anaRows.find((r) => r.projectName === 'Orbit');
    assert.ok(work, 'the project line is still in the file');
    assert.strictEqual(work.clientName, 'Acme Games');
    assert.strictEqual(work.assetName, 'Hero Idle');
    assert.strictEqual(work.department, 'Animation');
    assert.strictEqual(work.bidHours, 40);
    assert.strictEqual(work.taskHours, 3);
  });

  await t.test('somebody who filed nothing but non-project time is in it', async () => {
    const got = await download(PERIOD);
    const rows = got.rows.filter((r) => r.artist === 'Bo Li');
    assert.strictEqual(rows.length, 3, JSON.stringify(rows));
    const names = rows.map((r) => r.assetName).sort();
    assert.deepStrictEqual(names,
      ['Idle — System Issues', 'Leave', 'Training — Training 2D Animation']);
    for (const row of rows) {
      assert.strictEqual(row.projectName, exporter.NON_PROJECT_LABEL);
      assert.strictEqual(row.artist, 'Bo Li', 'the submitter is named on every one');
    }
    /* Prompt 91: leave carries its hours now. Somebody whose whole day was
       leave is in the file WITH a number, which is what the owner reported as
       missing. */
    assert.strictEqual(rows.find((r) => r.assetName === 'Leave').taskHours, 8);
    assert.strictEqual(
      rows.find((r) => r.assetName.startsWith('Idle')).idleHours, 2);
    assert.strictEqual(
      rows.find((r) => r.assetName.startsWith('Training')).taskHours, 4);
  });

  await t.test('a day nobody submitted is still not in the file', async () => {
    const got = await download(`from=${DAY}&to=${DRAFT_DAY}`);
    assert.strictEqual(got.status, 200);
    assert.deepStrictEqual(got.rows.filter((r) => r.date === DRAFT_DAY), [],
      'the draft day contributes nothing, project or not');
    assert.ok(got.rows.length > 0, 'and the submitted day still does');
  });

  await t.test('the count and the file agree, for each Include choice', async () => {
    const expected = {
      'projects,nonprojects': 1 + SEEDED.length + 3,
      projects: 1,
      nonprojects: SEEDED.length + 3,
    };
    for (const [include, lines] of Object.entries(expected)) {
      const count = await counted(`${PERIOD}&include=${include}`);
      assert.strictEqual(count.status, 200, JSON.stringify(count.body));
      assert.strictEqual(count.body.lines, lines, `include=${include}: the count`);
      const file = await download(`${PERIOD}&include=${include}`);
      assert.strictEqual(file.rows.length, lines, `include=${include}: the file`);
      assert.strictEqual(count.body.lines, file.rows.length,
        `include=${include}: the number read before Download is the number downloaded`);
    }

    /* AND WHAT EACH ONE HOLDS, not only how many. */
    const onlyWork = await download(`${PERIOD}&include=projects`);
    assert.deepStrictEqual([...new Set(onlyWork.rows.map((r) => r.projectName))], ['Orbit']);
    const onlyOther = await download(`${PERIOD}&include=nonprojects`);
    assert.deepStrictEqual([...new Set(onlyOther.rows.map((r) => r.projectName))],
      [exporter.NON_PROJECT_LABEL]);

    /* PEOPLE, TOO: Bo filed no project work, so a project-only download is one
       person and a non-project one is two. */
    assert.strictEqual((await counted(`${PERIOD}&include=projects`)).body.people, 1);
    assert.strictEqual((await counted(`${PERIOD}&include=nonprojects`)).body.people, 2);
  });

  await t.test('no Include is both, and no kind at all is refused', async () => {
    const both = await download(PERIOD);
    const spelled = await download(`${PERIOD}&include=projects,nonprojects`);
    assert.deepStrictEqual(both.rows, spelled.rows,
      'a Prompt 62 URL downloads exactly what it always did');

    for (const query of [`${PERIOD}&include=`, `${PERIOD}&include=,`]) {
      const refused = await download(query);
      assert.strictEqual(refused.status, 400, query);
      assert.strictEqual(refused.body.field, 'include');
      assert.match(refused.body.error, /at least one/i);
    }
    const nonsense = await download(`${PERIOD}&include=assets`);
    assert.strictEqual(nonsense.status, 400);
    assert.match(nonsense.body.error, /assets/);
    /* The count endpoint refuses the same way — one validator, two routes. */
    const count = await counted(`${PERIOD}&include=`);
    assert.strictEqual(count.status, 400);
    assert.strictEqual(count.body.field, 'include');
  });

  await t.test('whose lines these are has not changed', async () => {
    /* A role with timesheet.export and nothing wider downloads its own lines,
       non-project ones included — the same visibility the tab uses, and the one
       thing this report must never widen. */
    const role = await api(base, '/permissions/roles/game_artist', { token: boss });
    assert.strictEqual(role.status, 200, JSON.stringify(role.body));
    const held = role.body.role.permissions.filter((p) => p.enabled).map((p) => p.key);
    assert.ok(!held.includes('timesheet.export'), 'an artist does not hold it by default');
    const granted = await api(base, '/permissions/roles/game_artist',
      { method: 'PUT', token: boss, body: { permissions: [...held, 'timesheet.export'] } });
    assert.strictEqual(granted.status, 200, JSON.stringify(granted.body));

    const bosToken = await login('bo@np.test');
    const mine = await download(PERIOD, bosToken);
    assert.strictEqual(mine.status, 200);
    assert.deepStrictEqual([...new Set(mine.rows.map((r) => r.artist))], ['Bo Li'],
      'their own lines and nobody else’s');
    assert.strictEqual(mine.rows.length, 3);
    /* AND ASKING FOR SOMEBODY ELSE BY ID GETS THEM NOTHING EXTRA. */
    const probing = await download(`${PERIOD}&users=${ana}`, bosToken);
    assert.strictEqual(probing.status, 200);
    assert.deepStrictEqual(probing.rows, [], 'the intersection is empty, and silent about it');
  });

  await t.test('a retired category still labels the lines filed against it', async () => {
    /* THE MUTATION RUN CAUGHT THIS GAP. Every seeded category is active, so a
       categoryLabels() that asked for active rows only read the same list and
       nothing failed. The failure it would cause is silent and permanent: the
       Asset Name cell would fall back to the KEY — "on_site" rather than
       "On Site" — on every line ever filed against a category the studio has
       since taken out of the dropdown, which is exactly the kind of line a
       year-end report is full of.
       
       Retired through the real Settings route, so this cannot pass against a
       state the studio cannot reach. */
    const off = await api(base, '/reference/timesheet-categories/on_site',
      { method: 'PATCH', token: boss, body: { isActive: false } });
    assert.strictEqual(off.status, 200, JSON.stringify(off.body));
    const live = await api(base, '/reference/timesheet-categories', { token: boss });
    assert.ok(!(live.body.entries || []).some((e) => e.key === 'on_site'),
      'gone from the dropdown');

    const got = await download(PERIOD);
    assert.strictEqual(got.status, 200);
    const row = got.rows.find((r) => r.assetName && r.assetName.startsWith('On Site'));
    assert.ok(row, 'the retired category’s line is still in the file, by its LABEL — '
      + `found ${got.rows.map((r) => r.assetName).join(' | ')}`);
    assert.strictEqual(row.assetName, 'On Site — CSR2 On Site');
    assert.strictEqual(row.taskHours, 1);

    /* PUT BACK, because the subtests after this one read the same fixture. */
    const on = await api(base, '/reference/timesheet-categories/on_site',
      { method: 'PATCH', token: boss, body: { isActive: true } });
    assert.strictEqual(on.status, 200, JSON.stringify(on.body));
  });

  /* THE ACTIVITY LOG HAS ITS OWN SUITE, tests/activity-downloads.test.js, and
     it is worth saying why it is not here. This suite was written against a
     download that wrote no audit row at all: src/middleware/activity.js
     recorded only POST, PUT, PATCH and DELETE, so the req.activity() call in
     src/routes/timesheet-export.js — under a comment reading "AUDIT-LOGGED ON
     THE WAY OUT" — had never written one, on any download, since Prompt 62.
     That was reported rather than fixed here, because the fix is in middleware
     every route shares. It has since been fixed, and the record it writes
     — including the `include` kinds this prompt added to that enrichment — is
     asserted over there, beside the rule that decides which GETs are actions
     at all. */

  await t.test('a real sample workbook, written out and parsed back', async () => {
    const got = await download(PERIOD);
    const res = await fetch(`${base}/timesheet/export?${PERIOD}`,
      { headers: { Authorization: `Bearer ${boss}` } });
    const bytes = Buffer.from(await res.arrayBuffer());

    /* STRICTLY VALID OOXML, by the checker that caught Prompt 54's two bugs:
       a file Excel offers to repair is not a delivered report. */
    assert.deepStrictEqual(validator.validate(bytes), [],
      'the file Excel would open without offering to repair it');

    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ts-np-')),
      'Timesheet_sample.xlsx');
    fs.writeFileSync(out, bytes);
    const reparsed = parseWorkbook(fs.readFileSync(out));
    assert.deepStrictEqual(reparsed, got.rows, 'the file on disk is the file served');
    t.diagnostic(`sample workbook: ${out} (${bytes.length} bytes, ${reparsed.length} rows)`);
    for (const row of reparsed) {
      t.diagnostic(`  ${row.date} | ${row.artist} | ${row.clientName || ''} | `
        + `${row.projectName || ''} | ${row.assetName || ''} | ${row.department || ''} | `
        + `${row.bidHours ?? ''} | ${row.taskHours ?? ''} | ${row.idleHours ?? ''} | `
        + `${row.remarks || ''}`);
    }
  });
});
