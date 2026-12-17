/* DEPARTMENTS, where they meet a person's record (Prompt 91 Part C).
 *
 * The departments module and its Settings routes have their own suite. This one
 * is about the join: the field on a user, the list that shows and filters by
 * it, the bulk move, and the two permissions that decide who may do which.
 *
 * It also carries a guard that has nothing to do with departments and
 * everything to do with how this page is built — see the last test.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { config, resetSchema, startServer, stopServer, api, SKIP_REASON } = require('./helpers');

const cfg = config('deptusers');
const SKIP = cfg ? false : SKIP_REASON;
const PASSWORD = 'Department-Join-1!';

test('a department on a person, and the list that reads it', { skip: SKIP }, async (t) => {
  let server; let token; let art; let ani; let probe;

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, {
      BOOTSTRAP_TOKEN: 'dept',
      EMAIL_ENCRYPTION_KEY: 'dept-suite-key-0123456789abcdef',
      DEFAULT_USER_PASSWORD: PASSWORD,
    });
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'dept', name: 'Owner', email: 'owner@dept.test', password: PASSWORD } });
    token = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@dept.test', password: PASSWORD } })).body.token;

    art = (await api(server.base, '/departments', { token, method: 'POST',
      body: { name: 'Game Art' } })).body.department;
    ani = (await api(server.base, '/departments', { token, method: 'POST',
      body: { name: 'Animation Unit' } })).body.department;
  });

  t.after(async () => { if (server) await stopServer(server); });

  await t.test('a user can be created into a department, and says so back', async () => {
    const made = await api(server.base, '/users', { token, method: 'POST', body: {
      name: 'Dept Probe', email: 'probe@dept.test', password: PASSWORD,
      role: 'team_lead', departmentId: art.id } });
    assert.equal(made.status, 201);
    probe = made.body.user;
    /* The CREATE reply carries it. An earlier draft added the column to
       src/user-fields.js alone and missed the short projection this route uses
       of its own, so the write landed and the reply did not mention it. */
    assert.equal(probe.departmentId, art.id);
  });

  await t.test('the list carries the id and the NAME', async () => {
    const r = await api(server.base, '/users', { token });
    const row = r.body.users.find((u) => u.name === 'Dept Probe');
    assert.equal(row.departmentId, art.id);
    assert.equal(row.departmentName, 'Game Art');
    /* Nobody else is given one by accident. */
    const owner = r.body.users.find((u) => u.name === 'Owner');
    assert.equal(owner.departmentId, null);
    assert.equal(owner.departmentName, null);
  });

  await t.test('a rename reaches the list without touching a user row', async () => {
    await api(server.base, `/departments/${art.id}`, { token, method: 'PUT',
      body: { name: 'Game Art & Look Dev' } });
    const r = await api(server.base, '/users', { token });
    const row = r.body.users.find((u) => u.name === 'Dept Probe');
    assert.equal(row.departmentName, 'Game Art & Look Dev');
    assert.equal(row.departmentId, art.id, 'the id did not move');
    await api(server.base, `/departments/${art.id}`, { token, method: 'PUT', body: { name: 'Game Art' } });
  });

  await t.test('filtering by department', async () => {
    /* THE ID IS A uuid, NOT A NUMBER. The first draft of this filter guarded
       with Number.isFinite and therefore did nothing at all: every department
       answered with the whole roster, which looks like a working filter until
       somebody checks. Each case here is one a browser probe got wrong. */
    const only = async (q) => (await api(server.base, `/users${q}`, { token }))
      .body.users.map((u) => u.name).sort();

    assert.deepEqual(await only(`?department=${art.id}`), ['Dept Probe']);
    assert.deepEqual(await only(`?department=${ani.id}`), []);
    assert.deepEqual(await only('?department=none'), ['Owner']);
    assert.deepEqual(await only(''), ['Dept Probe', 'Owner']);
    /* An id that matches nothing says "nobody", which is true, rather than
       falling back to the whole roster, which is not. */
    assert.deepEqual(await only('?department=not-an-id-at-all'), []);
  });

  await t.test('the bulk move: only what changed is written', async () => {
    const first = await api(server.base, '/departments/assign', { token, method: 'POST',
      body: { userIds: [probe.id], departmentId: ani.id } });
    assert.equal(first.status, 200);
    assert.equal(first.body.changed, 1);
    assert.equal(first.body.asked, 1);

    /* Asking again moves nobody — the reply says 0 rather than claiming work it
       did not do, and nothing is logged for a person who was already there. */
    const again = await api(server.base, '/departments/assign', { token, method: 'POST',
      body: { userIds: [probe.id], departmentId: ani.id } });
    assert.equal(again.body.changed, 0);
    assert.equal(again.body.asked, 1);

    const row = (await api(server.base, '/users', { token }))
      .body.users.find((u) => u.name === 'Dept Probe');
    assert.equal(row.departmentName, 'Animation Unit');
  });

  await t.test('the bulk move can CLEAR a department', async () => {
    const r = await api(server.base, '/departments/assign', { token, method: 'POST',
      body: { userIds: [probe.id], departmentId: null } });
    assert.equal(r.body.changed, 1);
    const row = (await api(server.base, '/users', { token }))
      .body.users.find((u) => u.name === 'Dept Probe');
    assert.equal(row.departmentId, null);
    /* And the person now answers the "nobody has one yet" filter. */
    const none = (await api(server.base, '/users?department=none', { token }))
      .body.users.map((u) => u.name).sort();
    assert.deepEqual(none, ['Dept Probe', 'Owner']);
    await api(server.base, '/departments/assign', { token, method: 'POST',
      body: { userIds: [probe.id], departmentId: art.id } });
  });

  await t.test('nobody new goes into an inactive department', async () => {
    await api(server.base, `/departments/${ani.id}`, { token, method: 'PUT', body: { active: false } });
    const r = await api(server.base, '/departments/assign', { token, method: 'POST',
      body: { userIds: [probe.id], departmentId: ani.id } });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /inactive/i);
    /* …and the person did not move. */
    const row = (await api(server.base, '/users', { token }))
      .body.users.find((u) => u.name === 'Dept Probe');
    assert.equal(row.departmentName, 'Game Art');
    await api(server.base, `/departments/${ani.id}`, { token, method: 'PUT', body: { active: true } });
  });

  await t.test('a department that does not exist is refused, not ignored', async () => {
    const r = await api(server.base, '/departments/assign', { token, method: 'POST',
      body: { userIds: [probe.id], departmentId: '00000000-0000-0000-0000-000000000000' } });
    assert.equal(r.status, 404);
  });

  await t.test('an empty selection is refused rather than treated as "everyone"', async () => {
    const r = await api(server.base, '/departments/assign', { token, method: 'POST',
      body: { userIds: [], departmentId: art.id } });
    assert.equal(r.status, 400);
  });
});

test('who may read a department, and who may set one', { skip: SKIP }, async (t) => {
  let server; let token; let dept; let outsider; let outsiderToken;

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, {
      BOOTSTRAP_TOKEN: 'dept2',
      EMAIL_ENCRYPTION_KEY: 'dept-suite-key-0123456789abcdef',
      DEFAULT_USER_PASSWORD: PASSWORD,
    });
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'dept2', name: 'Owner', email: 'owner@dept.test', password: PASSWORD } });
    token = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'owner@dept.test', password: PASSWORD } })).body.token;
    dept = (await api(server.base, '/departments', { token, method: 'POST',
      body: { name: 'Game Art' } })).body.department;

    outsider = (await api(server.base, '/users', { token, method: 'POST', body: {
      name: 'Plain Artist', email: 'artist@dept.test', password: PASSWORD,
      role: 'game_artist' } })).body.user;
    outsiderToken = (await api(server.base, '/auth/login', { method: 'POST', body: {
      email: 'artist@dept.test', password: PASSWORD } })).body.token;
  });

  t.after(async () => { if (server) await stopServer(server); });

  await t.test('reading the list of departments needs no key', async () => {
    /* Deliberate: a person's own Profile names their department, and the forms
       that offer it have to draw their own dropdown. The organisation chart is
       not the secret here — changing it is the privileged act. */
    const r = await api(server.base, '/departments', { token: outsiderToken });
    assert.equal(r.status, 200);
    assert.ok(r.body.departments.some((d) => d.name === 'Game Art'));
  });

  await t.test('setting one needs users.assign_department', async () => {
    const r = await api(server.base, '/departments/assign', { token: outsiderToken,
      method: 'POST', body: { userIds: [outsider.id], departmentId: dept.id } });
    assert.equal(r.status, 403);
  });

  await t.test('managing the list itself needs departments.manage', async () => {
    const made = await api(server.base, '/departments', { token: outsiderToken,
      method: 'POST', body: { name: 'Sneaky' } });
    assert.equal(made.status, 403);
    const renamed = await api(server.base, `/departments/${dept.id}`, { token: outsiderToken,
      method: 'PUT', body: { name: 'Sneaky' } });
    assert.equal(renamed.status, 403);
    const removed = await api(server.base, `/departments/${dept.id}`, { token: outsiderToken,
      method: 'DELETE' });
    assert.equal(removed.status, 403);
  });

  await t.test('a person cannot put THEMSELVES in a department', async () => {
    /* The same key governs it whoever the target is. Changing your own record
       is the case worth pinning, because a form that edits "me" is the one a
       person always has open. */
    const r = await api(server.base, `/users/${outsider.id}`, { token: outsiderToken,
      method: 'PATCH', body: { departmentId: dept.id } });
    assert.ok(r.status === 403 || r.status === 400, `expected a refusal, got ${r.status}`);
    const after = (await api(server.base, `/users/${outsider.id}`, { token })).body.user;
    assert.equal(after.departmentId, null);
  });

  await t.test('the switch only decides whether a department is REQUIRED', async () => {
    /* Default OFF: a studio that has not adopted departments must still be able
       to add people. */
    const before = await api(server.base, '/users', { token, method: 'POST', body: {
      name: 'No Dept', email: 'nodept@dept.test', password: PASSWORD, role: 'game_artist' } });
    assert.equal(before.status, 201);

    await api(server.base, '/admin/settings/departments', { token, method: 'PUT',
      body: { requireOnAdd: true } });
    const after = await api(server.base, '/users', { token, method: 'POST', body: {
      name: 'Still No Dept', email: 'nodept2@dept.test', password: PASSWORD, role: 'game_artist' } });
    assert.equal(after.status, 400);
    assert.match(JSON.stringify(after.body), /department/i);

    /* …and an existing person without one is NOT blocked from anything. */
    const edit = await api(server.base, `/users/${outsider.id}`, { token, method: 'PATCH',
      body: { name: 'Plain Artist Renamed' } });
    assert.equal(edit.status, 200, 'an unrelated edit still goes through');

    await api(server.base, '/admin/settings/departments', { token, method: 'PUT',
      body: { requireOnAdd: false } });
  });
});

/* ---------------------------------------------------------------------------
 * NOT ABOUT DEPARTMENTS: a guard for the bug that cost this feature two
 * debugging rounds.
 *
 * public/index.html is one file with no build step, and every modal in it is
 * static markup addressed by getElementById. Two modals that share an id do not
 * fail loudly: getElementById returns the FIRST, so the newer dialog fills in
 * correctly, its buttons appear to work, and the clicks land on an invisible
 * element belonging to a dialog nobody opened. It has happened twice —
 *
 *   pr_save      the password-reset panel already owned the pr_ prefix, so a
 *                Settings panel's Save never fired and reported no error.
 *   bd_confirm   the "Mark as delivered" dialog already owned bd_, so the bulk
 *                department move filled in and then did nothing.
 *
 * — and neither was caught by any test, because both pages rendered perfectly.
 *
 * Only STATIC markup is scanned. Ids written inside template literals in the
 * script are rendered one branch at a time, and two of those in mutually
 * exclusive branches of the same template are legitimate.
 * ------------------------------------------------------------------------- */
test('no two static elements on the page share an id', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const markup = page.replace(/<script(?![^>]*src=)[^>]*>[\s\S]*?<\/script>/g, '');

  const seen = new Map();
  for (const m of markup.matchAll(/\sid="([A-Za-z][A-Za-z0-9_-]*)"/g)) {
    seen.set(m[1], (seen.get(m[1]) || 0) + 1);
  }
  const duplicates = [...seen].filter(([, n]) => n > 1).map(([id, n]) => `${id} (x${n})`);

  assert.ok(seen.size > 300, `expected the page's markup to be scanned, found ${seen.size} ids`);
  assert.deepEqual(duplicates, [],
    'two static elements share an id — getElementById will silently return the first:\n  '
    + duplicates.join('\n  '));
});
