/* ONE OPINION ABOUT WHAT A TIMESHEET LINE IS (Prompt 91 Part A), the leave days
 * the report used to lose, the audit script, and the CSV's department column.
 *
 * The classifier is pure, so most of this needs no database. What does need one
 * is the part that matters most: that a day reconstructed from a mark reaches
 * the file, reaches the Submissions sheet, is counted by /export/count, and is
 * never counted twice.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON } = require('./helpers');
const lines = require('../src/timesheet-lines');
const exporter = require('../src/timesheet-export');
const validator = require('./xlsx-validator');

const cfg = config('tslines');
const SKIP = cfg ? false : SKIP_REASON;
const PASSWORD = 'Timesheet-Lines-1!';

const cellsOf = (xml) => {
  const out = {};
  const re = /<c r="([A-Z]+\d+)"[^>]*>(?:<v>([^<]*)<\/v>|<is><t[^>]*>([^<]*)<\/t><\/is>)<\/c>/g;
  for (const m of xml.matchAll(re)) out[m[1]] = m[2] !== undefined ? m[2] : m[3];
  return out;
};
const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
const rowOf = (c, n, w) => LETTERS.slice(0, w).map((x) => c[`${x}${n}`] ?? '');

/* ---- the classifier ---------------------------------------------------- */

test('one function answers for both surfaces\' field names', () => {
  const T = lines.LINE_TYPES;
  /* THE REPORT'S QUERY calls the category `category`; THE SCREEN'S calls it
     `nonProject`. That difference is exactly how two opinions start, so the one
     function reads either. */
  assert.equal(lines.typeOf({ category: null, tlAction: null, projectMeeting: 0 }), T.project);
  assert.equal(lines.typeOf({ nonProject: null, tlAction: null, projectMeeting: 0 }), T.project);
  assert.equal(lines.typeOf({ category: 'leave' }), T.leave);
  assert.equal(lines.typeOf({ nonProject: 'leave' }), T.leave);
  assert.equal(lines.typeOf({ category: 'idle' }), T.nonProject);
  assert.equal(lines.typeOf({ nonProject: 'on_site' }), T.nonProject);
  /* Both halves of the one meeting question. */
  assert.equal(lines.typeOf({ category: null, projectMeeting: 1 }), T.meeting);
  assert.equal(lines.typeOf({ category: null, tlAction: 'review' }), T.meeting);
  /* A category this build has never heard of is non-project, not a line that
     falls out of every bucket: a studio adds categories in Settings. */
  assert.equal(lines.typeOf({ category: 'whatever_a_studio_adds' }), T.nonProject);
});

test('the report\'s four buckets are the classifier\'s answer, not a second copy', () => {
  /* If these ever disagree the Submissions sheet stops adding up to the first
     sheet, which is the whole promise of having two. */
  const cases = [
    [{ category: null, tlAction: null, projectMeeting: 0 }, 'project'],
    [{ category: null, projectMeeting: 1 }, 'meeting'],
    [{ category: 'idle' }, 'nonProject'],
    [{ category: 'leave' }, 'leave'],
  ];
  for (const [row, bucket] of cases) assert.equal(exporter.bucketFor(row), bucket);
});

test('a system line is known as one', () => {
  assert.equal(lines.isSystem({ systemSource: 'leave' }), true);
  assert.equal(lines.isSystem({ leaveRequestId: 'req-1' }), true);
  assert.equal(lines.isSystem({}), false);
  assert.equal(lines.isSystem({ systemSource: null, leaveRequestId: null }), false);
});

test('what a mark is worth, and what it is called', () => {
  const mark = (portion, source = 'manual') => ({ kind: 'leave', portion, source, date: '2026-12-15' });
  assert.equal(lines.hoursForMark(mark('full'), 8), 8);
  assert.equal(lines.hoursForMark(mark('first_half'), 8), 4);
  assert.equal(lines.hoursForMark(mark('second_half'), 8), 4);
  /* A studio whose day is not eight hours. */
  assert.equal(lines.hoursForMark(mark('full'), 7.5), 7.5);
  assert.equal(lines.hoursForMark(mark('first_half'), 7.5), 3.75);
  assert.equal(lines.hoursForMark(mark('full'), 0), null);

  /* THE LABEL IS A SUFFIX, not a description. The report writes the category's
     own name and appends this to it, so returning "Leave" here produced
     "Leave — Leave" in the first draft. */
  assert.equal(lines.labelForMark(mark('full')), null);
  assert.equal(lines.labelForMark(mark('first_half')), '1st half');
  assert.equal(lines.labelForMark(mark('second_half')), '2nd half');
  assert.equal(lines.labelForMark(mark('full', 'vacation')), 'Vacation (approved)');
  assert.equal(lines.labelForMark(mark('first_half', 'vacation')), 'Vacation (approved) — 1st half');
});

test('a day that already holds a line is never given a second one', () => {
  const mark = { kind: 'leave', portion: 'full', source: 'manual', date: '2026-12-15', userId: 'u' };
  assert.ok(lines.synthesiseFor(mark, [], { fullDayHours: 8 }));
  /* Any line at all — the materialiser's or the person's own. */
  assert.equal(lines.synthesiseFor(mark, [{ id: 'e1', systemSource: 'leave' }], { fullDayHours: 8 }), null);
  assert.equal(lines.synthesiseFor(mark, [{ id: 'e2' }], { fullDayHours: 8 }), null);
  /* And only leave: an idle or On Site mark is not a day off. */
  assert.equal(lines.synthesiseFor({ kind: 'idle' }, [], { fullDayHours: 8 }), null);
  assert.equal(lines.synthesiseFor({ kind: 'on_site' }, [], { fullDayHours: 8 }), null);
  assert.equal(lines.synthesiseFor(null, [], { fullDayHours: 8 }), null);
});

/* ---- the audit script is read-only ------------------------------------- */

test('scripts/timesheet-export-audit.js writes nothing', () => {
  const code = fs.readFileSync(
    path.join(__dirname, '..', 'scripts', 'timesheet-export-audit.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const verb of ['INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER', 'TRUNCATE', 'REPLACE INTO']) {
    assert.ok(!new RegExp(verb, 'i').test(code),
      `timesheet-export-audit.js must not contain ${verb}`);
  }
  /* And it asks the application's own builder rather than reimplementing the
     query — which is what makes its answer worth anything. */
  assert.match(code, /exporter\.rowsFor/);
  assert.match(code, /lineKinds\.typeOf/);
});

/* ---- the report, end to end -------------------------------------------- */

test('a leave day with no line of its own', { skip: SKIP }, async (t) => {
  let server; let token; let me;

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, {
      BOOTSTRAP_TOKEN: 'tsl',
      EMAIL_ENCRYPTION_KEY: 'tsl-key-0123456789abcdef',
      DEFAULT_USER_PASSWORD: PASSWORD,
    });
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'tsl', name: 'Owner', email: 'owner@tsl.test', password: PASSWORD } });
    token = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@tsl.test', password: PASSWORD } })).body.token;
    me = (await api(server.base, '/auth/me', { token })).body.user;

    const dept = (await api(server.base, '/departments', { token, method: 'POST',
      body: { name: 'Game Art' } })).body.department;
    await api(server.base, '/departments/assign', { token, method: 'POST',
      body: { userIds: [me.id], departmentId: dept.id } });

    const q = (text, params) => sql(cfg, text, params);
    const client = (await q('SELECT id FROM clients LIMIT 1'))[0];
    await q('INSERT INTO projects (id, `name`, client_id, owner_id) VALUES (?, ?, ?, ?)',
      ['p-tsl', 'Quantum Fortune', client.id, me.id]);

    /* THE OLD SHAPE: a mark, a submitted day, and no line. */
    await q(`INSERT INTO user_day_status (id, user_id, \`date\`, kind, \`portion\`, note, source, set_by)
             VALUES ('ds-a', ?, '2026-12-14', 'leave', 'full', 'Family wedding', 'manual', ?)`,
    [me.id, me.id]);
    await q(`INSERT INTO timesheet_days (id, user_id, work_date, status, submitted_at)
             VALUES ('td-a', ?, '2026-12-14', 'submitted', '2026-12-14 13:00:00')`, [me.id]);

    /* A HALF-DAY MARK with the other half typed in: already described. */
    await q(`INSERT INTO user_day_status (id, user_id, \`date\`, kind, \`portion\`, source, set_by)
             VALUES ('ds-b', ?, '2026-12-15', 'leave', 'first_half', 'manual', ?)`, [me.id, me.id]);
    await q(`INSERT INTO timesheet_entries (id, user_id, entry_date, hours, project_id, client_id)
             VALUES ('e-b', ?, '2026-12-15', 4.00, 'p-tsl', ?)`, [me.id, client.id]);
    await q(`INSERT INTO timesheet_days (id, user_id, work_date, status, submitted_at)
             VALUES ('td-b', ?, '2026-12-15', 'submitted', '2026-12-15 13:00:00')`, [me.id]);

    /* A MARK ON A DAY NOBODY FILED: out, exactly as an unfilled working day is. */
    await q(`INSERT INTO user_day_status (id, user_id, \`date\`, kind, \`portion\`, source, set_by)
             VALUES ('ds-c', ?, '2026-12-16', 'leave', 'full', 'manual', ?)`, [me.id, me.id]);
  });

  t.after(async () => { if (server) await stopServer(server); });

  const download = async (from, to) => {
    const res = await fetch(`${server.base}/timesheet/export?from=${from}&to=${to}`,
      { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.deepEqual(validator.validate(buf), []);
    return validator.readZip(buf, []);
  };

  await t.test('it reaches the file, with the studio\'s full day of hours', async () => {
    const zip = await download('2026-12-14', '2026-12-16');
    const s1 = cellsOf(zip.byName.get('xl/worksheets/sheet1.xml').data.toString('utf8'));
    const row = rowOf(s1, 3, 10);
    assert.equal(row[1], 'Owner');
    assert.equal(row[3], 'Non-Project');
    assert.match(row[4], /^Leave/, `expected a Leave row, got ${JSON.stringify(row)}`);
    assert.equal(row[7], '8', 'the studio\'s full day, in Task Hours');
    assert.equal(row[5], 'Game Art', 'and the person\'s department beside it');
  });

  await t.test('a day that already has a line gets no second one', async () => {
    const zip = await download('2026-12-15', '2026-12-15');
    const s1 = cellsOf(zip.byName.get('xl/worksheets/sheet1.xml').data.toString('utf8'));
    /* One row only: the four hours the person typed. */
    assert.equal(rowOf(s1, 3, 10)[7], '4');
    assert.deepEqual(rowOf(s1, 4, 10), new Array(10).fill(''), 'nothing on the next row');
  });

  await t.test('a day nobody submitted stays out', async () => {
    const zip = await download('2026-12-16', '2026-12-16');
    const s1 = cellsOf(zip.byName.get('xl/worksheets/sheet1.xml').data.toString('utf8'));
    assert.deepEqual(rowOf(s1, 3, 10), new Array(10).fill(''));
  });

  await t.test('the Submissions sheet counts it as leave', async () => {
    const zip = await download('2026-12-14', '2026-12-16');
    const s2 = cellsOf(zip.byName.get('xl/worksheets/sheet2.xml').data.toString('utf8'));
    /* 14th: nothing but leave. 15th: the four typed hours. */
    assert.deepEqual(rowOf(s2, 2, 9).slice(4), ['0', '0', '0', '8', '8']);
    assert.deepEqual(rowOf(s2, 3, 9).slice(4), ['4', '0', '0', '0', '4']);
  });

  await t.test('the preview number agrees with the file', async () => {
    /* `lines` IS RESERVED in MariaDB, so the count query that adds these days
       was a syntax error swallowed into a zero — the preview promised one row
       where the file held two. */
    const count = await api(server.base,
      '/timesheet/export/count?from=2026-12-14&to=2026-12-16', { token });
    assert.equal(count.body.lines, 2);
    assert.equal(count.body.people, 1, 'one person, not two — the queries are not added up');

    const zip = await download('2026-12-14', '2026-12-16');
    const s1 = cellsOf(zip.byName.get('xl/worksheets/sheet1.xml').data.toString('utf8'));
    let rows = 0;
    for (let r = 3; r <= 20; r += 1) if (rowOf(s1, r, 10).some(Boolean)) rows += 1;
    assert.equal(rows, count.body.lines);
  });

  await t.test('asking for project work only leaves them out', async () => {
    const res = await fetch(
      `${server.base}/timesheet/export?from=2026-12-14&to=2026-12-16&include=projects`,
      { headers: { Authorization: `Bearer ${token}` } });
    const zip = validator.readZip(Buffer.from(await res.arrayBuffer()), []);
    const s1 = cellsOf(zip.byName.get('xl/worksheets/sheet1.xml').data.toString('utf8'));
    /* The typed project line only. */
    assert.equal(rowOf(s1, 3, 10)[3], 'Quantum Fortune');
    assert.deepEqual(rowOf(s1, 4, 10), new Array(10).fill(''));
    const count = await api(server.base,
      '/timesheet/export/count?from=2026-12-14&to=2026-12-16&include=projects', { token });
    assert.equal(count.body.lines, 1, 'and the preview agrees under that filter too');
  });

  await t.test('the bulk CSV takes a department by name', async () => {
    const retired = (await api(server.base, '/departments', { token, method: 'POST',
      body: { name: 'Retired Unit' } })).body.department;
    await api(server.base, `/departments/${retired.id}`, { token, method: 'PUT',
      body: { active: false } });

    const rows = [
      'name,email,role,reports_to_email,project,department,password',
      'Good Name,good@tsl.test,game_artist,,,Game Art,',
      /* Case and spacing as somebody types it off a screen. */
      'Lower Name,lower@tsl.test,game_artist,,,  game art  ,',
      'Typo Name,typo@tsl.test,game_artist,,,Animaton,',
      'Retired Name,retired@tsl.test,game_artist,,,Retired Unit,',
      'Blank Name,blank@tsl.test,game_artist,,,,',
    ].join('\n');
    const form = new FormData();
    form.append('file', new Blob([rows], { type: 'text/csv' }), 'users.csv');
    const res = await fetch(`${server.base}/users/bulk`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
    const body = await res.json();

    const byColumn = (body.errors || []).filter((e) => e.column === 'department');
    assert.equal(byColumn.length, 2, JSON.stringify(body.errors));
    assert.match(byColumn.find((e) => e.value === 'Animaton').message, /no department has that name/);
    assert.match(byColumn.find((e) => e.value === 'Retired Unit').message, /inactive/);

    const list = (await api(server.base, '/users', { token })).body.users;
    const dept = (name) => (list.find((u) => u.name === name) || {}).departmentName || null;
    assert.equal(dept('Good Name'), 'Game Art');
    assert.equal(dept('Lower Name'), 'Game Art', 'case and spacing are forgiven');
    assert.equal(dept('Blank Name'), null);
    /* THE PERSON IS STILL IMPORTED, without a department — the same thing the
       `project` column does, and better than running a four-hundred-row file
       again over three typos in an optional field. */
    assert.ok(list.some((u) => u.name === 'Typo Name'), 'the typo did not lose the person');
    assert.equal(dept('Typo Name'), null);
    assert.equal(dept('Retired Name'), null);

    /* AND NOTHING WAS CREATED by a name nobody recognised. */
    const all = (await api(server.base, '/departments', { token })).body.departments;
    assert.deepEqual(all.map((d) => d.name).sort(), ['Game Art', 'Retired Unit']);

    /* The template a studio downloads mentions the column. */
    const tmpl = await fetch(`${server.base}/users/import-template.csv`,
      { headers: { Authorization: `Bearer ${token}` } });
    assert.match((await tmpl.text()).split('\n')[0], /department/);
  });

  await t.test('a role that may import but not assign cannot use the column', async () => {
    /* THE GUARD'S ONLY REACHABLE CASE, and the mutation table found it missing:
       every other import in this suite runs as a Super Admin, who holds the
       key, so removing the check changed nothing. Both keys default to the same
       holders, but a Super Admin can take users.assign_department off a role in
       role groups and leave Bulk Upload Users on it — and then the column must
       be refused rather than quietly obeyed. */
    const role = 'coordinator';
    const current = (await api(server.base, `/permissions/roles/${role}`, { token }))
      .body.role.permissions.map((p) => p.key);
    const without = [...new Set([...current, 'user.bulk_upload', 'user.add'])]
      .filter((k) => k !== 'users.assign_department');
    const saved = await api(server.base, `/permissions/roles/${role}`, { token,
      method: 'PUT', body: { permissions: without } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body).slice(0, 200));

    const importer = (await api(server.base, '/users', { token, method: 'POST', body: {
      name: 'Importer', email: 'importer@tsl.test', password: PASSWORD, role } })).body.user;
    assert.ok(importer, 'the importer account was created');
    const theirToken = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'importer@tsl.test', password: PASSWORD } })).body.token;

    const rows = [
      'name,email,role,reports_to_email,project,department,password',
      'Refused Name,refused@tsl.test,game_artist,,,Game Art,',
    ].join('\n');
    const form = new FormData();
    form.append('file', new Blob([rows], { type: 'text/csv' }), 'users.csv');
    const res = await fetch(`${server.base}/users/bulk`, {
      method: 'POST', headers: { Authorization: `Bearer ${theirToken}` }, body: form });
    const body = await res.json();

    const refusal = (body.errors || []).find((e) => e.column === 'department');
    assert.ok(refusal, `expected the column to be refused, got ${JSON.stringify(body.errors)}`);
    assert.match(refusal.message, /not allowed to put people in departments/);

    const list = (await api(server.base, '/users', { token })).body.users;
    const made = list.find((u) => u.name === 'Refused Name');
    if (made) assert.equal(made.departmentName, null, 'and nobody gained one anyway');

    /* Put the role back, so later cases read the studio's own defaults. */
    await api(server.base, `/permissions/roles/${role}`, { token, method: 'PUT',
      body: { permissions: current } });
  });

  await t.test('the audit script explains the reconstructed day', async () => {
    const env = { ...process.env,
      DB_HOST: cfg.host, DB_PORT: String(cfg.port), DB_USER: cfg.user,
      DB_PASSWORD: cfg.password, DB_NAME: cfg.database,
      JWT_SECRET: 'timesheet-lines-suite-secret' };
    let out;
    try {
      out = execFileSync('node', ['scripts/timesheet-export-audit.js',
        'owner@tsl.test', '2026-12-14', '2026-12-16'],
      { cwd: path.join(__dirname, '..'), env, encoding: 'utf8' });
    } catch (err) {
      out = `${err.stdout || ''}${err.stderr || ''}`;
    }
    assert.match(out, /reconstructed from the day-status mark, which is intended/);
    assert.match(out, /No differences the report cannot explain/);
    /* The hours by type come from the report's own Submissions data, so the
       leave day lands under leave and not under project work — which is what
       the first draft got wrong by re-deriving the type from a label. */
    assert.match(out, /leave\s+8\.00 h/);
    assert.match(out, /project\s+4\.00 h/);
  });
});
