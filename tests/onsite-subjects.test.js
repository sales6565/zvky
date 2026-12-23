/* WHOSE ON SITE MAY THIS PERSON ARRANGE (Prompt 96).
 *
 * The reported bug was the Employee dropdown offering somebody the server then
 * refused with "That is not somebody you can see." — the form asked for the
 * studio roster and the routes asked who was in the asker's projects, and
 * nothing reconciled them.
 *
 * The one thing these tests exist to hold is therefore an EQUALITY: for every
 * actor and every employee, the dropdown's list and the server's accepted set
 * are the same set. A test that only checked the owner's case would pass on a
 * fix that merely widened the server far enough to cover it.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');

const P = 'Subjects-96-Test!';

/* The fixture: one project, and people in each of the states that mattered in
   the reproduction — in a project, holding an asset, reporting to a lead but in
   no project at all (Tamoghna's state), a project lead, inactive, and self. */
async function studio(suffix) {
  const cfg = h.config(suffix);
  await h.resetSchema(cfg);
  const server = await h.startServer(cfg, {
    BOOTSTRAP_TOKEN: 's96', DEFAULT_USER_PASSWORD: P, WORK_HOURS_SWEEP_MINUTES: '0' });
  await h.api(server.base, '/auth/bootstrap', { method: 'POST', body: {
    token: 's96', name: 'Owner', email: `owner@${suffix}.test`, password: P } });
  const root = (await h.api(server.base, '/auth/login', { method: 'POST', body: {
    email: `owner@${suffix}.test`, password: P } })).body.token;
  const me = (await h.api(server.base, '/auth/me', { token: root })).body.user;

  const mk = async (name, email, role) => {
    const r = await h.api(server.base, '/users', { token: root, method: 'POST',
      body: { name, email, password: P, role } });
    assert.ok(r.status < 400, `${name}: ${JSON.stringify(r.body)}`);
    return r.body.user.id;
  };
  const login = async (email) => (await h.api(server.base, '/auth/login',
    { method: 'POST', body: { email, password: P } })).body.token;

  const id = {
    tamoghna: await mk('Tamoghna Das', `tamoghna@${suffix}.test`, 'game_artist'),
    priya: await mk('Priya Nair', `priya@${suffix}.test`, 'game_artist'),
    manager: await mk('Manager Person', `manager@${suffix}.test`, 'coordinator'),
    lead: await mk('Lead Person', `lead@${suffix}.test`, 'team_lead'),
    stranger: await mk('Other Studio', `stranger@${suffix}.test`, 'game_artist'),
    gone: await mk('Gone Already', `gone@${suffix}.test`, 'game_artist'),
    owner: me.id,
  };


  /* THE GRANT the owner's studio made: the manage key to roles through role
     groups, which Prompt 84 allows, plus the key that opens the tab. */
  const give = async (role, extra) => {
    const cur = (await h.api(server.base, '/permissions/roles', { token: root }))
      .body.roles.find((r) => r.key === role);
    const put = await h.api(server.base, `/permissions/roles/${role}`, { token: root,
      method: 'PUT', body: { permissions: [...new Set([...(cur.permissions || []), ...extra])] } });
    assert.strictEqual(put.status, 200, `grant ${role}: ${JSON.stringify(put.body)}`);
  };
  for (const role of ['coordinator', 'team_lead']) {
    await give(role, ['onsite.view', 'followup.mark_onsight', 'user.view']);
  }

  const client = (await h.sql(cfg, 'SELECT id FROM clients LIMIT 1'))[0];
  await h.sql(cfg, 'INSERT INTO projects (id, `name`, client_id, owner_id) VALUES (?,?,?,?)',
    ['p-s96', 'Quantum Fortune', client.id, me.id]);
  /* The manager and the lead are leads of it, which is how a coordinator
     ('assigned' scope) and a team lead ('team' scope) come to see a project at
     all — project_members alone does not do it, which cost an hour to find. */
  for (const u of [id.manager, id.lead]) {
    await h.sql(cfg, 'INSERT INTO project_team_leads (project_id, user_id) VALUES (?,?)',
      ['p-s96', u]).catch(() => {});
  }
  const made = await h.api(server.base, '/assets/project/p-s96', { token: root, method: 'POST',
    body: { name: 'PRP-001 Theirs', type: 'prop', assigneeId: id.priya } });
  assert.ok(made.status < 400, JSON.stringify(made.body));
  /* THE DEACTIVATED ACCOUNT HOLDS AN ASSET THERE TOO, and that is what makes it
     a test rather than a coincidence: the reporting-line query filters on
     is_active itself, so somebody who is only reachable that way is never in
     the reach to begin with and the active filter is never exercised. Holding
     an asset puts them in through the project branch, where nothing else
     removes them. */
  const theirs = await h.api(server.base, '/assets/project/p-s96', { token: root, method: 'POST',
    body: { name: 'PRP-002 Left behind', type: 'prop', assigneeId: id.gone } });
  assert.ok(theirs.status < 400, JSON.stringify(theirs.body));
  /* TAMOGHNA'S STATE, which is the reported case: he reports to the lead and to
     the manager, and is in no project and holds no asset. */
  await h.sql(cfg, 'UPDATE users SET team_lead_id = ?, reports_to_id = ? WHERE id = ?',
    [id.lead, id.manager, id.tamoghna]);

  // Deactivated last, so the asset assignment above is a real one.
  await h.sql(cfg, 'UPDATE users SET is_active = 0 WHERE id = ?', [id.gone]);

  const sub = 'on_site_scientific_games_on_site';
  return { cfg, server, root, me, id, login, sub,
    stop: () => h.stopServer(server) };
}

/* The two answers, for one actor and one employee. `add` really calls the Add
   route and undoes itself, because asking the decision function twice would
   prove only that it equals itself. */
async function verdicts(s, token, userId) {
  const list = await h.api(s.server.base, '/onsite/subjects', { token });
  const offered = ((list.body.users || [])).some((u) => u.id === userId);
  const add = await h.api(s.server.base, '/onsite', { token, method: 'POST', body: {
    userId, onsightSub: s.sub, fromDate: '2026-12-23', untilDate: '2026-12-24', note: 't' } });
  const accepted = add.status < 400;
  if (accepted) {
    await h.sql(s.cfg, 'DELETE FROM onsite_ranges WHERE user_id = ?', [userId]).catch(() => {});
    await h.sql(s.cfg, 'DELETE FROM user_day_status WHERE user_id = ?', [userId]).catch(() => {});
  }
  return { offered, accepted, status: add.status, error: String(add.body.error || ''),
    code: add.body.code || null };
}

test('the dropdown and the server accept the same people, for every actor', async (t) => {
  const s = await studio('subj_equal');
  t.after(() => s.stop());

  const actors = [
    ['Super Admin', s.root],
    ['a manager', await s.login(`manager@subj_equal.test`)],
    ['a team lead', await s.login(`lead@subj_equal.test`)],
  ];
  const people = [['Tamoghna (reports, no project)', s.id.tamoghna],
    ['Priya (holds an asset)', s.id.priya], ['the lead', s.id.lead],
    ['the manager', s.id.manager], ['a stranger', s.id.stranger],
    ['an inactive account', s.id.gone], ['the owner', s.id.owner]];

  const rows = [];
  for (const [actorLabel, token] of actors) {
    for (const [who, userId] of people) {
      const v = await verdicts(s, token, userId);
      rows.push(`${actorLabel} / ${who}: offered=${v.offered} accepted=${v.accepted}`);
      /* THE EQUALITY. Not "the owner's case works" — this is the property the
         bug violated, and the one a narrower fix would still violate. */
      assert.strictEqual(v.offered, v.accepted,
        `the form and the server disagree — ${actorLabel} / ${who} `
        + `(offered=${v.offered}, server=${v.status} ${v.error})`);
    }
  }
  assert.strictEqual(rows.length, 21, 'every pair was asked');
});

test('the reach really contains the people it is supposed to', async (t) => {
  /* THE EQUALITY TEST ABOVE CANNOT CATCH THIS, and that is why this exists: the
     picker and the routes read ONE function, so a change that narrows the rule
     narrows both sides together and they go on agreeing — about the wrong
     answer. A mutation that stopped consulting projects altogether survived the
     equality test for exactly that reason. This names who must be in. */
  const s = await studio('subj_members');
  t.after(() => s.stop());

  const reachOf = async (email) => {
    const token = await s.login(email);
    const got = await h.api(s.server.base, '/onsite/subjects', { token });
    assert.strictEqual(got.status, 200, JSON.stringify(got.body));
    return new Set((got.body.users || []).map((u) => u.id));
  };

  const lead = await reachOf('lead@subj_members.test');
  assert.ok(lead.has(s.id.tamoghna), 'a lead reaches somebody who reports to them');
  assert.ok(lead.has(s.id.priya), 'and somebody holding an asset on their project');
  assert.ok(lead.has(s.id.lead), 'and themselves');
  assert.ok(lead.has(s.id.manager), 'and the project\u2019s other lead');
  assert.ok(!lead.has(s.id.stranger), 'but not somebody outside both');
  assert.ok(!lead.has(s.id.gone), 'and never a deactivated account');

  const manager = await reachOf('manager@subj_members.test');
  assert.ok(manager.has(s.id.tamoghna), 'a manager reaches their report');
  assert.ok(manager.has(s.id.priya), 'and the asset holder on their project');
  assert.ok(!manager.has(s.id.stranger));

  const root = new Set(((await h.api(s.server.base, '/onsite/subjects',
    { token: s.root })).body.users || []).map((u) => u.id));
  for (const [who, uid] of [['Tamoghna', s.id.tamoghna], ['Priya', s.id.priya],
    ['the lead', s.id.lead], ['the manager', s.id.manager], ['a stranger', s.id.stranger]]) {
    assert.ok(root.has(uid), `a Super Admin reaches ${who}`);
  }
  assert.ok(!root.has(s.id.gone), 'but not a deactivated account, even studio-wide');
});

test('the owner\'s case: a lead can now arrange Tamoghna\'s trip', async (t) => {
  const s = await studio('subj_owner');
  t.after(() => s.stop());
  const lead = await s.login('lead@subj_owner.test');

  const list = await h.api(s.server.base, '/onsite/subjects', { token: lead });
  assert.ok(((list.body.users || [])).some((u) => u.name === 'Tamoghna Das'),
    'he is in the picker');

  const add = await h.api(s.server.base, '/onsite', { token: lead, method: 'POST', body: {
    userId: s.id.tamoghna, onsightSub: s.sub,
    fromDate: '2026-12-23', untilDate: '2026-12-24', note: 'Scientific Games' } });
  assert.ok(add.status < 400, `the owner's exact case: ${add.status} ${JSON.stringify(add.body)}`);

  // And it is really there, in the tab's own list.
  const shown = await h.api(s.server.base, '/onsite?show=all', { token: lead });
  const mine = (shown.body.entries || []).find((e) => e.userId === s.id.tamoghna);
  assert.ok(mine, 'the entry shows in the tab');
  assert.strictEqual(mine.clientLabel, 'Scientific Games On Site');

  /* AND THE TIMESHEET IS FILLED for the covered working days, which is what the
     entry is for — Prompt 78's materialiser, reached through the same path. */
  const lines = await h.sql(s.cfg,
    'SELECT entry_date FROM timesheet_entries WHERE user_id = ? ORDER BY entry_date',
    [s.id.tamoghna]);
  assert.ok(lines.length >= 1, 'at least one On Site line was filled');
});

test('somebody out of reach is refused with a reason they can act on', async (t) => {
  const s = await studio('subj_refuse');
  t.after(() => s.stop());
  const lead = await s.login('lead@subj_refuse.test');

  const add = await h.api(s.server.base, '/onsite', { token: lead, method: 'POST', body: {
    userId: s.id.stranger, onsightSub: s.sub, fromDate: '2026-12-23', untilDate: '2026-12-24' } });
  assert.strictEqual(add.status, 403);
  assert.strictEqual(add.body.code, 'out_of_reach');
  assert.match(add.body.error, /only arrange On Site for people in your team or on your projects/);
  /* AND IT DISCLOSES NOTHING. The old sentence was careful about that and this
     keeps it: no name, no email, no designation, no hint that the id is a
     person at all. */
  for (const leak of ['Other Studio', 'stranger@', s.id.stranger]) {
    assert.ok(!add.body.error.includes(leak), `the refusal must not mention ${leak}`);
  }

  const off = await h.api(s.server.base, '/onsite', { token: lead, method: 'POST', body: {
    userId: s.id.gone, onsightSub: s.sub, fromDate: '2026-12-23', untilDate: '2026-12-24' } });
  assert.strictEqual(off.status, 422, 'a deactivated account keeps its own status');
  assert.strictEqual(off.body.code, 'inactive');
  assert.match(off.body.error, /deactivated/);
});

test('Edit and Delete ask the same question as Add', async (t) => {
  const s = await studio('subj_edit');
  t.after(() => s.stop());
  const lead = await s.login('lead@subj_edit.test');

  // The lead arranges Tamoghna's trip, then edits and deletes it themselves.
  const add = await h.api(s.server.base, '/onsite', { token: lead, method: 'POST', body: {
    userId: s.id.tamoghna, onsightSub: s.sub, fromDate: '2026-12-23', untilDate: '2026-12-24' } });
  assert.ok(add.status < 400, JSON.stringify(add.body));
  const entryId = add.body.entry ? add.body.entry.id : add.body.id;
  assert.ok(entryId, `the entry carries an id: ${JSON.stringify(add.body)}`);

  const edit = await h.api(s.server.base, `/onsite/${entryId}`, { token: lead, method: 'PATCH',
    body: { untilDate: '2026-12-25', version: 1 } });
  assert.ok(edit.status < 400, `edit: ${edit.status} ${JSON.stringify(edit.body)}`);

  /* AND A STRANGER'S ENTRY IS REFUSED BY THE SAME FUNCTION — made by the Super
     Admin, who can reach everybody, and then touched by the lead, who cannot. */
  const theirs = await h.api(s.server.base, '/onsite', { token: s.root, method: 'POST', body: {
    userId: s.id.stranger, onsightSub: s.sub, fromDate: '2026-12-23', untilDate: '2026-12-24' } });
  assert.ok(theirs.status < 400, JSON.stringify(theirs.body));
  const strangerEntry = theirs.body.entry ? theirs.body.entry.id : theirs.body.id;

  for (const [method, label] of [['PATCH', 'edit'], ['DELETE', 'delete']]) {
    const tried = await h.api(s.server.base, `/onsite/${strangerEntry}`, { token: lead,
      method, body: method === 'PATCH' ? { untilDate: '2026-12-25', version: 1 } : {} });
    assert.strictEqual(tried.status, 403, `${label} is refused`);
    assert.strictEqual(tried.body.code, 'out_of_reach', `${label} gives the same reason`);
  }

  const gone = await h.api(s.server.base, `/onsite/${entryId}`, { token: lead, method: 'DELETE' });
  assert.ok(gone.status < 400, `delete their own: ${gone.status} ${JSON.stringify(gone.body)}`);
});

test('a role with no team and no projects is told why the list is empty', async (t) => {
  const s = await studio('subj_empty');
  t.after(() => s.stop());
  /* An artist granted the keys but with nothing in view: the picker must say
     what is wrong rather than being an empty box, which reads as broken. */
  const give = async (role, extra) => {
    const cur = (await h.api(s.server.base, '/permissions/roles', { token: s.root }))
      .body.roles.find((r) => r.key === role);
    await h.api(s.server.base, `/permissions/roles/${role}`, { token: s.root, method: 'PUT',
      body: { permissions: [...new Set([...(cur.permissions || []), ...extra])] } });
  };
  await give('game_artist', ['onsite.view', 'followup.mark_onsight']);
  const artist = await s.login('stranger@subj_empty.test');

  const list = await h.api(s.server.base, '/onsite/subjects', { token: artist });
  assert.strictEqual(list.status, 200);
  /* They reach exactly themselves, which the rule says plainly — self is always
     in reach, and that is a correction rather than a privilege (a studio-wide
     actor could always arrange their own trip). */
  assert.deepStrictEqual((list.body.users || []).map((u) => u.id), [s.id.stranger],
    'an artist with nothing in view reaches themselves and nobody else');

  const own = await h.api(s.server.base, '/onsite', { token: artist, method: 'POST', body: {
    userId: s.id.stranger, onsightSub: s.sub, fromDate: '2026-12-23', untilDate: '2026-12-24' } });
  assert.ok(own.status < 400, `their own trip: ${own.status} ${JSON.stringify(own.body)}`);

  const other = await h.api(s.server.base, '/onsite', { token: artist, method: 'POST', body: {
    userId: s.id.priya, onsightSub: s.sub, fromDate: '2026-12-23', untilDate: '2026-12-24' } });
  assert.strictEqual(other.status, 403);
  assert.strictEqual(other.body.code, 'out_of_reach');
});

test('the page copy of the reason function equals the server copy', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const cut = (text) => {
    const a = text.indexOf('/* ===== MIRROR START: onsite-subject-reason ===== */');
    const b = text.indexOf('/* ===== MIRROR END: onsite-subject-reason ===== */');
    assert.ok(a > 0 && b > a, 'the mirror block is present');
    return text.slice(a, b);
  };
  const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'onsite-subjects.js'), 'utf8');
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.strictEqual(cut(server), cut(page), 'character for character');

  /* AND THE PICKER ASKS THE RIGHT ENDPOINT. The bug was one line: it asked for
     the roster. A test that only compared the mirror would not have caught it. */
  const picker = page.slice(page.indexOf('async function osEmpFillPeople()'));
  const body = picker.slice(0, picker.indexOf('\n}\n'));
  assert.match(body, /api\('\/onsite\/subjects'\)/, 'it asks for the subjects list');
  assert.ok(!/\/users\?status=active/.test(body), 'and never for the studio roster');
});

test('onsiteSubjectsFor never returns a deactivated account, at any scope', async (t) => {
  /* THE INVARIANT, asked of the function rather than through a route.
   *
   * Two guards keep an inactive person out of the picker — this filter, and the
   * `AND is_active = 1` in the /subjects query — and the reason function checks
   * the inactive list before the ids list, so dropping any one of the three
   * changes nothing observable through the HTTP surface. That is good
   * engineering and a bad test: a mutation that removed the filter survived the
   * whole suite. This holds the filter directly, so the belt and the braces are
   * each held by something. */
  const s = await studio('subj_inactive');
  const onsiteSubjects = require('../src/onsite-subjects');
  /* THE POOL HAS TO BE CLOSED, and this is the only test here that opens one.
   *
   * Calling onsiteSubjectsFor in THIS process pulls in src/db, which opens a
   * connection pool on first use. node --test waits for the loop to drain, so a
   * pool left open does not fail the suite — it hangs it, after every test has
   * already printed ok. That cost two mutation runs before it was spotted, and
   * the giveaway was a 240-second timeout on a suite whose tests had all
   * passed. Closed here rather than in the shared studio() helper because no
   * other test in this file touches the pool. */
  t.after(async () => { await s.stop(); await require('../src/db').end().catch(() => {}); });

  const users = await h.api(s.server.base, '/users?status=all&limit=500', { token: s.root });
  const byId = new Map((users.body.users || []).map((u) => [u.id, u]));

  for (const email of [`owner@subj_inactive.test`, `manager@subj_inactive.test`,
    `lead@subj_inactive.test`]) {
    const [actor] = await h.sql(s.cfg,
      'SELECT id, `role`, email FROM users WHERE email = ?', [email]);
    const reach = await onsiteSubjects.onsiteSubjectsFor(actor);
    for (const id of reach.ids) {
      const u = byId.get(id);
      assert.ok(!u || Number(u.isActive ?? u.is_active ?? 1),
        `${email} (scope ${reach.scope}) was offered the deactivated ${id}`);
    }
    assert.ok(!reach.ids.includes(s.id.gone),
      `${email} (scope ${reach.scope}) must not reach a deactivated account`);
    /* AND THE READ SET IS THE WIDER ONE ON PURPOSE: the Ended view must still
       show a trip somebody took before they left. */
    const readable = await onsiteSubjects.readableSetFor(actor);
    if (readable) {
      assert.ok(reach.all.length >= reach.ids.length,
        'the read reach is never narrower than the arrange reach');
    }
  }
});
