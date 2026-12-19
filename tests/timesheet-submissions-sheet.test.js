/* THE SUBMISSIONS SHEET (Prompt 91 Part A item 3).
 *
 * One line per person per day, with the four kinds of hours named and a total
 * that is all of them. Two things are being defended here:
 *
 *   1. that the four columns ADD UP to the total and to the first sheet, since
 *      a workbook whose two sheets disagree about one day is worse than a
 *      workbook with one sheet; and
 *   2. that the FIRST sheet did not move by a byte when the writer learned to
 *      produce two. That one is checked against the frozen package constants,
 *      which is the only check that cannot be fooled by a reader being lenient.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON } = require('./helpers');
const exporter = require('../src/timesheet-export');
const writer = require('../src/timesheet-export-xlsx');
const kit = require('../src/xlsx-sheet');
const validator = require('./xlsx-validator');

const cfg = config('subsheet');
const SKIP = cfg ? false : SKIP_REASON;
const PASSWORD = 'Submissions-Sheet-1!';

/* Cells out of a worksheet part, by reference, inline strings and numbers
   alike. Blank cells are omitted from the XML, so a missing key is an empty
   cell and the reader must not assume position. */
function cellsOf(xml) {
  const out = {};
  const re = /<c r="([A-Z]+\d+)"[^>]*>(?:<v>([^<]*)<\/v>|<is><t[^>]*>([^<]*)<\/t><\/is>)<\/c>/g;
  for (const m of xml.matchAll(re)) out[m[1]] = m[2] !== undefined ? m[2] : m[3];
  return out;
}
const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
const rowOf = (cells, n, width) => LETTERS.slice(0, width).map((L) => cells[`${L}${n}`] ?? '');

/* ---- the arithmetic, with no database in the way ----------------------- */

test('which column a line\'s hours land in', { skip: false }, () => {
  const { bucketFor, LEAVE_CATEGORY } = exporter;
  /* The four buckets have to be exhaustive and exclusive, because the total is
     their sum: a line that fell in none would make the total disagree with the
     first sheet, and one that fell in two would double count. */
  assert.equal(bucketFor({ category: null, tlAction: null, projectMeeting: 0 }), 'project');
  assert.equal(bucketFor({ category: null, tlAction: null, projectMeeting: 1 }), 'meeting');
  assert.equal(bucketFor({ category: null, tlAction: 'review', projectMeeting: 0 }), 'meeting');
  assert.equal(bucketFor({ category: LEAVE_CATEGORY }), 'leave');
  assert.equal(bucketFor({ category: 'idle' }), 'nonProject');
  assert.equal(bucketFor({ category: 'training' }), 'nonProject');
  /* A category this build has never heard of is non-project, not a dropped
     line: a studio adds categories in Settings, and a new one must land in a
     column rather than vanish out of the total. */
  assert.equal(bucketFor({ category: 'whatever_a_studio_adds' }), 'nonProject');
});

test('a day of hours adds up exactly', () => {
  const at = (hours, extra) => ({
    day: '2026-12-15', artist: 'Ana', userDepartment: 'Game Art',
    submittedAt: '2026-12-15T13:00:00Z', hours, ...extra,
  });
  const [line] = exporter.summarise([
    at('4.00', { category: null, tlAction: null, projectMeeting: 0 }),
    at('1.50', { category: null, tlAction: null, projectMeeting: 1 }),
    at('1.00', { category: 'idle' }),
    at('4.00', { category: exporter.LEAVE_CATEGORY }),
  ]);
  assert.deepEqual(line, {
    date: '2026-12-15', artist: 'Ana', department: 'Game Art',
    submittedAt: '2026-12-15T13:00:00Z',
    projectHours: 4, nonProjectHours: 1, meetingHours: 1.5, leaveHours: 4, totalHours: 10.5,
  });
});

test('hours are summed as integers, not floats', () => {
  /* The case that made this necessary. Added as floats these three come to
     8.399999999999999, which would print as 8.4 under the 0.00 format while the
     cell held something else — and anybody re-totalling the sheet would get a
     different answer from the sheet. */
  const at = (hours) => ({ day: '2026-12-15', artist: 'Ana', hours, category: null,
    tlAction: null, projectMeeting: 0 });
  const [line] = exporter.summarise([at('8.20'), at('0.10'), at('0.10')]);
  assert.equal(line.projectHours, 8.4);
  assert.equal(line.totalHours, 8.4);
  assert.equal(String(line.totalHours), '8.4', 'no floating-point tail');

  /* And the other one: three fives of a hundredth. */
  const [small] = exporter.summarise([at('0.05'), at('0.05'), at('0.05')]);
  assert.equal(small.totalHours, 0.15);
  assert.equal(String(small.totalHours), '0.15');
});

test('one line per person per day, in the first sheet\'s order', () => {
  const mk = (day, artist, hours) => ({ day, artist, hours, category: null,
    tlAction: null, projectMeeting: 0, submittedAt: null });
  const out = exporter.summarise([
    mk('2026-12-16', 'Bo', '1.00'),
    mk('2026-12-15', 'Bo', '1.00'),
    mk('2026-12-15', 'Ana', '2.00'),
    mk('2026-12-15', 'Ana', '3.00'),
  ]);
  assert.deepEqual(out.map((r) => `${r.date} ${r.artist}`),
    ['2026-12-15 Ana', '2026-12-15 Bo', '2026-12-16 Bo']);
  assert.equal(out[0].projectHours, 5, 'the two Ana lines are one row');
});

test('the earliest stamp on the day wins', () => {
  const mk = (submittedAt) => ({ day: '2026-12-15', artist: 'Ana', hours: '1.00',
    category: null, tlAction: null, projectMeeting: 0, submittedAt });
  const [line] = exporter.summarise([
    mk('2026-12-15T18:00:00Z'), mk('2026-12-15T13:00:00Z'), mk('2026-12-15T15:00:00Z'),
  ]);
  assert.equal(line.submittedAt, '2026-12-15T13:00:00Z');
});

test('the studio\'s clock, not the server\'s', () => {
  assert.equal(writer.istStamp('2026-12-15T13:00:00Z'), '2026-12-15 18:30');
  /* Across midnight UTC, which is the case a naive slice of the ISO string
     gets wrong: 20:00 UTC is half past one the NEXT morning in IST. */
  assert.equal(writer.istStamp('2026-12-15T20:00:00Z'), '2026-12-16 01:30');
  assert.equal(writer.istStamp(null), null);
  assert.equal(writer.istStamp('not a date'), null);
});

/* ---- the package ------------------------------------------------------- */

test('the one-sheet package is byte for byte what it always was', () => {
  /* THE CONSTANTS ARE THE CONTRACT. They are the strings this application
     shipped before the writer learned to produce two sheets, and a long row of
     strictness tests compares real files against them. The builders must
     reproduce them exactly at one sheet — not nearly. */
  assert.equal(kit.contentTypesFor(1), kit.CONTENT_TYPES);
  assert.equal(kit.workbookRelsFor(1), kit.WORKBOOK_RELS);
  /* Styles stays at rId2, where every file ever written has it. */
  assert.match(kit.workbookRelsFor(1), /Id="rId2" Type="[^"]*\/styles"/);
  /* And a second sheet is added AFTER, so sheet1 keeps rId1 and styles moves to
     rId3 rather than a sheet taking the slot styles used to be in. */
  assert.match(kit.workbookRelsFor(2), /Id="rId1" Type="[^"]*\/worksheet" Target="worksheets\/sheet1.xml"/);
  assert.match(kit.workbookRelsFor(2), /Id="rId2" Type="[^"]*\/worksheet" Target="worksheets\/sheet2.xml"/);
  assert.match(kit.workbookRelsFor(2), /Id="rId3" Type="[^"]*\/styles"/);
  assert.match(kit.contentTypesFor(2), /\/xl\/worksheets\/sheet1.xml/);
  assert.match(kit.contentTypesFor(2), /\/xl\/worksheets\/sheet2.xml/);
});

test('no submissions means no second sheet at all', () => {
  /* Every caller written before this keeps producing the one-sheet file it was
     written against — and an empty sheet is not the same as no sheet: Excel
     shows a second tab for one, and a studio would ask what it was for. */
  const one = writer.build({ rows: [] });
  const problems = [];
  const zip = validator.readZip(one, problems);
  assert.deepEqual(problems, []);
  assert.ok(zip.byName.has('xl/worksheets/sheet1.xml'));
  assert.equal(zip.byName.has('xl/worksheets/sheet2.xml'), false);
  const wb = zip.byName.get('xl/workbook.xml').data.toString('utf8');
  assert.equal((wb.match(/<sheet /g) || []).length, 1);
});

test('the two-sheet package passes the strict validator', () => {
  const buf = writer.build({
    rows: [{ date: '2026-12-15', artist: 'Ana', clientName: 'Acme', projectName: 'P',
      assetName: 'A', department: 'Art', bidHours: 12, taskHours: 7.5, idleHours: null,
      remarks: null }],
    submissions: [{ date: '2026-12-15', artist: 'Ana', department: 'Game Art',
      submittedAt: '2026-12-15T13:00:00Z', projectHours: 7.5, nonProjectHours: 0,
      meetingHours: 0, leaveHours: 0, totalHours: 7.5 }],
  });
  /* The validator walks the whole relationship graph, which is what the Prompt
     54 bug needed: a part in the zip that nothing relates to opens as a repair
     dialog and then a blank sheet. */
  assert.deepEqual(validator.validate(buf), []);

  const zip = validator.readZip(buf, []);
  const wb = zip.byName.get('xl/workbook.xml').data.toString('utf8');
  assert.match(wb, /<sheet name="Sheet1" sheetId="1" r:id="rId1"\/>/);
  assert.match(wb, /<sheet name="Submissions" sheetId="2" r:id="rId2"\/>/);

  /* EXACTLY ONE SELECTED TAB. Two is a grouped selection, where typing into one
     sheet writes into both — which a studio discovers by ruining a file. */
  const s1 = zip.byName.get('xl/worksheets/sheet1.xml').data.toString('utf8');
  const s2 = zip.byName.get('xl/worksheets/sheet2.xml').data.toString('utf8');
  assert.match(s1, /tabSelected="1"/);
  assert.equal(/tabSelected/.test(s2), false);
});

test('a zero is written, not left blank', () => {
  /* On a sheet whose point is that four columns add up to the total, an empty
     cell reads as "nobody filled this in" where 0.00 says "none". */
  const buf = writer.build({
    rows: [],
    submissions: [{ date: '2026-12-15', artist: 'Ana', department: null,
      submittedAt: null, projectHours: 8, nonProjectHours: 0, meetingHours: 0,
      leaveHours: 0, totalHours: 8 }],
  });
  const zip = validator.readZip(buf, []);
  const cells = cellsOf(zip.byName.get('xl/worksheets/sheet2.xml').data.toString('utf8'));
  assert.equal(cells.E2, '8');
  assert.equal(cells.F2, '0', 'Non-Project hours of none is a zero');
  assert.equal(cells.G2, '0');
  assert.equal(cells.H2, '0');
  assert.equal(cells.I2, '8');
  /* A missing department is still blank, because that is an absence rather than
     a quantity. */
  assert.equal(cells.C2, undefined);
  assert.equal(cells.D2, undefined);
});

/* ---- the real download ------------------------------------------------- */

test('the file a studio downloads carries both sheets, and they agree', { skip: SKIP }, async (t) => {
  let server; let token; let me; let day;

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, {
      BOOTSTRAP_TOKEN: 'sub',
      EMAIL_ENCRYPTION_KEY: 'sub-suite-key-0123456789abcdef',
      DEFAULT_USER_PASSWORD: PASSWORD,
    });
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'sub', name: 'Owner', email: 'owner@sub.test', password: PASSWORD } });
    token = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@sub.test', password: PASSWORD } })).body.token;
    me = (await api(server.base, '/auth/me', { token })).body.user;

    const dept = (await api(server.base, '/departments', { token, method: 'POST',
      body: { name: 'Game Art' } })).body.department;
    await api(server.base, '/departments/assign', { token, method: 'POST',
      body: { userIds: [me.id], departmentId: dept.id } });

    day = '2026-12-15';
    const q = (text, params) => sql(cfg, text, params);
    /* Written straight in, so the day holds one line of each kind exactly. The
       form rules that would normally produce them are each other suites'
       business; what is on trial here is the shape of the file. */
    const found = (await q('SELECT id FROM clients LIMIT 1'))[0];
    const clientId = found.id;
    const projectId = 'p0000000-0000-4000-8000-000000000001';
    await q('INSERT INTO projects (id, `name`, client_id, owner_id) VALUES (?, ?, ?, ?)',
      [projectId, 'Quantum Fortune', clientId, me.id]);
    const mk = (id, hours, extra) => q(
      `INSERT INTO timesheet_entries (id, user_id, entry_date, hours, project_id, client_id,
         non_project, non_project_sub, tl_action, project_meeting, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, me.id, day, hours,
        extra.project ? projectId : null, extra.project ? clientId : null,
        extra.nonProject || null, null, null, extra.meeting ? 1 : 0, extra.notes || null]);
    await mk('se1', 4.00, { project: true });
    await mk('se2', 1.50, { project: true, meeting: true });
    await mk('se3', 1.00, { nonProject: 'idle', notes: 'Waiting on brief' });
    await mk('se4', 4.00, { nonProject: 'leave' });
    await q(`INSERT INTO timesheet_days (id, user_id, work_date, status, submitted_at)
             VALUES ('sd1', ?, ?, 'submitted', '2026-12-15 13:00:00')`, [me.id, day]);
  });

  t.after(async () => { if (server) await stopServer(server); });

  await t.test('both sheets are in the download, and the totals match', async () => {
    /* The bytes, not the text: helpers.raw() reads a body as a string, which
       mangles a zip. */
    const res = await fetch(`${server.base}/timesheet/export?from=${day}&to=${day}`,
      { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.deepEqual(validator.validate(buf), []);

    const zip = validator.readZip(buf, []);
    const s2 = cellsOf(zip.byName.get('xl/worksheets/sheet2.xml').data.toString('utf8'));
    assert.deepEqual(rowOf(s2, 1, 9), writer.SUBMISSION_HEADERS);
    assert.deepEqual(rowOf(s2, 2, 9).slice(1), [
      'Owner', 'Game Art', '2026-12-15 18:30', '4', '1', '1.5', '4', '10.5',
    ]);

    /* AND THE TWO SHEETS AGREE. Every hour on the first sheet, Task and Idle
       together, is the second sheet's total — which is the whole promise. */
    const s1 = cellsOf(zip.byName.get('xl/worksheets/sheet1.xml').data.toString('utf8'));
    let hoursOnSheetOne = 0;
    for (let r = 3; r <= 12; r += 1) {
      hoursOnSheetOne += Number(s1[`H${r}`] || 0) + Number(s1[`I${r}`] || 0);
    }
    assert.equal(Math.round(hoursOnSheetOne * 100) / 100, 10.5);
    assert.equal(Number(s2.I2), 10.5);
  });

  await t.test('a day nobody submitted is in neither sheet', async () => {
    const res = await fetch(`${server.base}/timesheet/export?from=2026-12-20&to=2026-12-20`,
      { headers: { Authorization: `Bearer ${token}` } });
    const buf = Buffer.from(await res.arrayBuffer());
    const zip = validator.readZip(buf, []);
    /* No submissions, so no second sheet — the same rule as an empty report. */
    assert.equal(zip.byName.has('xl/worksheets/sheet2.xml'), false);
  });
});
