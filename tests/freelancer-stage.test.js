/* PROMPT 86 — a freelancer's asset: assigned on assignment, moved by proxy.
 *
 * TWO THINGS THIS FILE EXISTS FOR, and the first is the reason it exists at
 * all. When Part A reversed normalise() — which had deliberately pushed an
 * outsourced asset BACK to Not Assigned and written an override event saying
 * so — tests/outsource.test.js went on passing 13 of 13. Nothing in the suite
 * asserted the old behaviour, so nothing noticed the new one. A documented,
 * deliberate rule with no test is a rule that can be reversed by accident, and
 * that is now the first assertion here.
 *
 * The second is Part B: the proxy moves, which are the only way a freelancer's
 * work can leave Assigned at all, because the person doing it has no login.
 */
const test = require('node:test');
const assert = require('node:assert');

const { config, resetSchema, startServer, stopServer, api, openStudio, sql,
  systemClientId, SKIP_REASON } = require('./helpers');

const cfg = config('freelancerstage');
const PASSWORD = 'Freelancer-Stage-1!';

test('a freelancer\'s asset', { skip: cfg ? false : SKIP_REASON }, async (t) => {
  let server;
  const token = {}, who = {}, id = {};
  const call = (p, o = {}) => api(server.base, p, o);
  const as = (k, p, o = {}) => api(server.base, p, { ...o, token: token[k] });
  const q = (text, params) => sql(cfg, text, params);

  const statusOf = async (assetId) =>
    (await q('SELECT `status` FROM assets WHERE id = ?', [assetId]))[0].status;
  const eventsOf = async (assetId) => q(
    'SELECT action, from_status, to_status, note FROM asset_events '
    + 'WHERE asset_id = ? ORDER BY created_at, seq', [assetId]
  ).catch(() => q('SELECT action, from_status, to_status, note FROM asset_events '
    + 'WHERE asset_id = ? ORDER BY created_at', [assetId]));

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, {
      BOOTSTRAP_TOKEN: 'freelancer-stage-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
    });
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'freelancer-stage-token', name: 'Root', email: 'root@fls.test', password: PASSWORD } });
    const login = async (email) => (await call('/auth/login', {
      method: 'POST', body: { email, password: PASSWORD } })).body.token;
    token.root = await login('root@fls.test');
    await openStudio(server.base, token.root);
    id.client = await systemClientId(server.base, token.root);

    /* AN ART DIRECTOR, who holds outsource.manage and is NOT a planner — the
       pair of roles Part A's note is about. */
    for (const [name, role] of [['dee', 'art_director'], ['ana', 'game_artist'],
      ['lee', 'team_lead']]) {
      const made = await as('root', '/users', { method: 'POST', body: {
        name, email: `${name}@fls.test`, role, password: PASSWORD } });
      assert.strictEqual(made.status, 201, `${role}: ${JSON.stringify(made.body)}`);
      who[name] = made.body.user.id;
      token[name] = await login(`${name}@fls.test`);
    }

    /* A SECOND LEAD, OF A SECOND PROJECT. Needed to isolate the SCOPE check:
       a team lead holds freelancers.move_stage, so one who cannot reach this
       asset is refused by scope and by nothing else. Without them, the only
       actor being refused was an artist — refused twice over, by the key and by
       the scope, so removing either left the other answering and a mutation
       against either survived. */
    const other = await as('root', '/users', { method: 'POST', body: {
      name: 'mo', email: 'mo@fls.test', role: 'team_lead', password: PASSWORD } });
    assert.strictEqual(other.status, 201, JSON.stringify(other.body));
    who.mo = other.body.user.id;
    token.mo = await login('mo@fls.test');

    const p = await as('root', '/projects', { method: 'POST',
      body: { name: 'Freelance Project', clientId: id.client, teamLeadIds: [who.lee] } });
    assert.strictEqual(p.status, 201, JSON.stringify(p.body));
    id.project = p.body.project.id;

    const f = await as('root', '/outsource/freelancers', { method: 'POST',
      body: { name: 'Fran Freelance', discipline: 'art' } });
    assert.strictEqual(f.status, 201, JSON.stringify(f.body));
    id.freelancer = f.body.freelancer.id;
  });
  t.after(async () => { if (server) await stopServer(server); });

  /* A fresh asset, outsourced. Returns its id. */
  const outsourced = async (name, actor = 'root') => {
    const a = await as('root', `/assets/project/${id.project}`, { method: 'POST',
      body: { name, type: 'prop' } });
    assert.strictEqual(a.status, 201, JSON.stringify(a.body));
    const sent = await as(actor, '/outsource/assignments', { method: 'POST', body: {
      freelancerId: id.freelancer, projectId: id.project,
      assetId: a.body.asset.id, decidedManHours: 6 } });
    assert.strictEqual(sent.status, 201, JSON.stringify(sent.body));
    return a.body.asset.id;
  };

  const move = (actor, assetId, body) =>
    as(actor, `/assets/${assetId}/freelancer-stage`, { method: 'POST', body });

  // -------------------------------------------------------------------------
  // PART A.
  // -------------------------------------------------------------------------

  await t.test('assigning to a freelancer moves the asset to Assigned', async () => {
    const assetId = await outsourced('FLS_001');
    assert.strictEqual(await statusOf(assetId), 'assigned',
      'THE REVERSAL: normalise() used to push this back to not_started on '
      + 'purpose. If this reads not_started, Part A has been undone.');

    const events = await eventsOf(assetId);
    const assigned = events.find((e) => e.action === 'assign');
    assert.ok(assigned, `an assign event was written: ${JSON.stringify(events)}`);
    assert.strictEqual(assigned.from_status, 'not_started');
    assert.strictEqual(assigned.to_status, 'assigned');
    assert.match(assigned.note, /Assigned to freelancer Fran Freelance/,
      'and it names the freelancer');

    /* AND NOTHING ROUTED. routeTo is 'assignee' and there is no internal
       assignee: nobody in the studio is holding a freelancer's task, which is
       true and is what the board needs to know. */
    const row = await q('SELECT routed_to_id FROM assets WHERE id = ?', [assetId]);
    assert.strictEqual(row[0].routed_to_id, null);
  });

  await t.test('an Art Director can do it, though they are not a planner', async () => {
    /* THE CONCRETE REASON Part A does not ask workflow.evaluate()'s `who` gate:
       `assign` wants a planner, and Art Director and Creative Art Director hold
       outsource.manage without being one. Routing through that gate would have
       left exactly these two roles' assignments stuck at Not Assigned — the bug
       Part A removes, for two of the roles most likely to hit it. */
    const catalog = require('../src/permission-catalog');
    const roles = require('../src/roles');
    const def = roles.roleDef('art_director');
    assert.ok(catalog.BY_KEY.get('outsource.manage').impliedBy(def),
      'an Art Director may outsource');
    assert.ok(!catalog.BY_KEY.get('asset.assign').impliedBy(def)
      && !catalog.BY_KEY.get('asset.edit').impliedBy(def),
      'and is not a planner — which is the whole point of this case');

    const assetId = await outsourced('FLS_002', 'dee');
    assert.strictEqual(await statusOf(assetId), 'assigned');
  });

  await t.test('a running clock is stopped and its hours banked', async () => {
    const a = await as('root', `/assets/project/${id.project}`, { method: 'POST',
      body: { name: 'FLS_003', type: 'prop', assigneeId: who.ana } });
    const assetId = a.body.asset.id;
    const started = await as('ana', `/assets/${assetId}/start`, { method: 'POST', body: {} });
    assert.strictEqual(started.status, 200, JSON.stringify(started.body));
    assert.strictEqual(await statusOf(assetId), 'in_progress');

    const open = await q('SELECT COUNT(*) AS n FROM work_sessions '
      + 'WHERE asset_id = ? AND ended_at IS NULL', [assetId]);
    assert.strictEqual(Number(open[0].n), 1, 'a clock is running');

    /* The app clears the internal assignee before sending work out. */
    await q('UPDATE assets SET assignee_id = NULL WHERE id = ?', [assetId]);
    const sent = await as('root', '/outsource/assignments', { method: 'POST', body: {
      freelancerId: id.freelancer, projectId: id.project, assetId, decidedManHours: 4 } });
    assert.strictEqual(sent.status, 201, JSON.stringify(sent.body));

    const after = await q('SELECT COUNT(*) AS n, SUM(seconds IS NOT NULL) AS banked '
      + 'FROM work_sessions WHERE asset_id = ?', [assetId]);
    assert.strictEqual(Number(after[0].n), 1, 'the session is not deleted');
    assert.strictEqual(Number(after[0].banked), 1, 'and its seconds are stored');
    const stillOpen = await q('SELECT COUNT(*) AS n FROM work_sessions '
      + 'WHERE asset_id = ? AND ended_at IS NULL', [assetId]);
    assert.strictEqual(Number(stillOpen[0].n), 0, 'and nothing is still running');

    /* IN PROGRESS STAYS, which is the other half of the reversal: it now means
       the freelancer is working on it, which is what Part B's first move
       writes. A rework status is left alone for the same reason. */
    assert.strictEqual(await statusOf(assetId), 'in_progress');
  });

  // -------------------------------------------------------------------------
  // PART B.
  // -------------------------------------------------------------------------

  await t.test('the named table is the graph\'s, not a second opinion', () => {
    const freelancerStage = require('../src/freelancer-stage');
    const workflow = require('../src/asset-workflow');
    for (const m of freelancerStage.MOVES) {
      const entry = workflow.TRANSITIONS.filter((tr) => tr.action === m.action
        && tr.from.includes(m.from));
      assert.strictEqual(entry.length, 1,
        `${m.action} from ${m.from} must match exactly one transition`);
      assert.strictEqual(m.to, entry[0].to,
        `${m.action} from ${m.from} lands where the graph says`);
    }
    /* AND THE TWO MOVES THE BRIEF ASKED FOR THAT THE GRAPH HAS NOT GOT. If
       somebody later adds a feedback -> in_progress transition, this fails and
       the table should gain a row rather than the pipeline gaining a second
       definition of rework. */
    assert.deepStrictEqual(
      freelancerStage.forwardFrom('tl_changes_requested').map((m) => m.to),
      ['pending_tl_review'],
      'rework resubmits straight from the feedback status, as an artist does — '
      + 'there is no "started rework" state in this pipeline');
  });

  await t.test('the proxy moves, and what each one requires', async () => {
    const assetId = await outsourced('FLS_010');

    const start = await move('root', assetId, { to: 'in_progress' });
    assert.strictEqual(start.status, 200, JSON.stringify(start.body));
    assert.strictEqual(await statusOf(assetId), 'in_progress');

    /* THE SUBMISSION LINK RULE IS THE ARTIST'S OWN, not a second one. */
    const noLink = await move('root', assetId, { to: 'pending_tl_review' });
    assert.strictEqual(noLink.status, 400, JSON.stringify(noLink.body));
    assert.strictEqual(noLink.body.field, 'link');
    assert.strictEqual(await statusOf(assetId), 'in_progress', 'and nothing moved');

    const submit = await move('root', assetId, {
      to: 'pending_tl_review', link: 'https://example.com/v1' });
    assert.strictEqual(submit.status, 200, JSON.stringify(submit.body));
    assert.strictEqual(await statusOf(assetId), 'pending_tl_review');

    /* THE SAME VERSION ROW AN ARTIST'S SUBMIT WRITES, so the review queue
       cannot tell them apart and does not need to. */
    const versions = await q('SELECT version_number, stage, link, description '
      + 'FROM asset_versions WHERE asset_id = ? ORDER BY version_number', [assetId]);
    assert.strictEqual(versions.length, 1);
    assert.strictEqual(Number(versions[0].version_number), 1);
    assert.strictEqual(versions[0].stage, 'tl');
    assert.match(versions[0].description, /on behalf of freelancer Fran Freelance/i);

    /* THE LEAD REVIEWS IT WITH THE NORMAL ACTION AND THE NORMAL AUTHORITY. */
    const back = await as('lee', `/assets/${assetId}/review`, { method: 'POST',
      body: { decision: 'changes_requested', text: 'tighten the silhouette' } });
    assert.strictEqual(back.status, 200, JSON.stringify(back.body));
    assert.strictEqual(await statusOf(assetId), 'tl_changes_requested');

    const again = await move('root', assetId, {
      to: 'pending_tl_review', link: 'https://example.com/v2' });
    assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    const v2 = await q('SELECT COUNT(*) AS n FROM asset_versions WHERE asset_id = ?', [assetId]);
    assert.strictEqual(Number(v2[0].n), 2, 'and the round is numbered, not replaced');

    /* ON BEHALF OF, in the asset's own history. */
    const events = await eventsOf(assetId);
    const proxied = events.filter((e) => /Freelancer (started|submitted|resubmitted)/.test(e.note || ''));
    assert.ok(proxied.length >= 3,
      `each proxy move names the freelancer: ${JSON.stringify(events.map((e) => e.note))}`);
    assert.ok(proxied.every((e) => /Fran Freelance/.test(e.note)));

    /* AND NEVER A TIMER. */
    const ws = await q('SELECT COUNT(*) AS n FROM work_sessions WHERE asset_id = ?', [assetId]);
    assert.strictEqual(Number(ws[0].n), 0,
      'a freelancer is not a Forge user and has no work session, ever');
  });

  await t.test('a move off the table is refused, with the current status', async () => {
    const assetId = await outsourced('FLS_011');
    const bad = await move('root', assetId, { to: 'delivered' });
    assert.strictEqual(bad.status, 409, JSON.stringify(bad.body));
    assert.strictEqual(bad.body.code, 'NOT_IN_TABLE');
    /* THE STATUS IS IN THE BODY, which is what makes a stale page recoverable:
       somebody opened the panel when it said Assigned and pressed a button
       after a colleague had already moved it. */
    assert.strictEqual(bad.body.status, 'assigned');
    assert.strictEqual(await statusOf(assetId), 'assigned');
  });

  await t.test('a non-freelancer asset is refused', async () => {
    const a = await as('root', `/assets/project/${id.project}`, { method: 'POST',
      body: { name: 'FLS_NORMAL', type: 'prop' } });
    const bad = await move('root', a.body.asset.id, { to: 'in_progress' });
    assert.strictEqual(bad.status, 409, JSON.stringify(bad.body));
    assert.strictEqual(bad.body.code, 'NOT_OUTSOURCED');
  });

  await t.test('moving back needs a reason, and only along the table', async () => {
    const assetId = await outsourced('FLS_012');
    await move('root', assetId, { to: 'in_progress' });

    const noReason = await move('root', assetId, { to: 'assigned', back: true });
    assert.strictEqual(noReason.status, 422, JSON.stringify(noReason.body));
    assert.strictEqual(noReason.body.code, 'REASON_REQUIRED');
    assert.strictEqual(await statusOf(assetId), 'in_progress', 'and nothing moved');

    const nowhere = await move('root', assetId, {
      to: 'delivered', back: true, note: 'nope' });
    assert.strictEqual(nowhere.status, 409, JSON.stringify(nowhere.body));
    assert.strictEqual(nowhere.body.code, 'NOT_IN_TABLE');

    const ok = await move('root', assetId, {
      to: 'assigned', back: true, note: 'started it by mistake' });
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
    assert.strictEqual(await statusOf(assetId), 'assigned');

    /* RECORDED AS THE OVERRIDE IT IS, with the reason, so the history reads the
       same however an asset got moved against the flow. */
    const events = await eventsOf(assetId);
    const over = events.find((e) => e.action === 'override');
    assert.ok(over, `an override event was written: ${JSON.stringify(events)}`);
    assert.match(over.note, /started it by mistake/);
    assert.match(over.note, /on behalf of freelancer Fran Freelance/i);
  });

  await t.test('the permission and the scope both govern it', async () => {
    const assetId = await outsourced('FLS_013');
    const artist = await move('ana', assetId, { to: 'in_progress' });
    assert.strictEqual(artist.status, 403,
      `an artist holds no key: ${JSON.stringify(artist.body)}`);
    assert.strictEqual(await statusOf(assetId), 'assigned');

    const catalog = require('../src/permission-catalog');
    const roles = require('../src/roles');
    const holders = (key) => roles.roleKeys()
      .filter((k) => { const d = roles.roleDef(k); return d && catalog.BY_KEY.get(key).impliedBy(d); })
      .sort();
    assert.deepStrictEqual(holders('freelancers.move_stage'), holders('outsource.manage'),
      'whoever may hand work to a freelancer may move it for them, and no wider');

    /* THE SCOPE, ON ITS OWN. mo is a team lead — so mo HOLDS the key — and
       leads a different project, so the only thing left to refuse is reach. */
    const outside = await move('mo', assetId, { to: 'in_progress' });
    assert.strictEqual(outside.status, 403,
      `a key-holder out of scope is refused: ${JSON.stringify(outside.body)}`);
    assert.match(outside.body.error, /No access to that asset/,
      'and by the scope check, not by the key');
    assert.strictEqual(await statusOf(assetId), 'assigned', 'and nothing moved');

    /* WHY THE KEY CHECK CANNOT BE ISOLATED THE SAME WAY, written down rather
     * than left as a gap somebody re-finds. A mutation that DELETES the key
     * check survives every test here, and that is a fact about the role model
     * rather than a hole in this suite: every role that lacks
     * outsource.manage has projectScope 'own_work', and a freelancer's asset
     * has NO ASSIGNEE, so such a role can never reach one to be refused by the
     * key in the first place. The check is a backstop against that stopping
     * being true, and this is the assertion that would notice.
     */
    const defs = roles.roleKeys().map((k) => roles.roleDef(k)).filter(Boolean);
    const widerWithoutTheKey = defs
      .filter((d) => !catalog.BY_KEY.get('freelancers.move_stage').impliedBy(d))
      .filter((d) => d.projectScope !== 'own_work')
      .map((d) => d.key);
    assert.deepStrictEqual(widerWithoutTheKey, [],
      'a role can now see beyond its own work WITHOUT the key — so the permission '
      + 'check on /freelancer-stage is reachable at last and needs a case of its own');
  });

  await t.test('the switch hides it, and Part A carries on', async () => {
    const assetId = await outsourced('FLS_014');
    const off = await as('root', '/admin/settings/freelancer-stage', {
      method: 'PUT', body: { stageMoves: false } });
    assert.strictEqual(off.status, 200, JSON.stringify(off.body));

    const refused = await move('root', assetId, { to: 'in_progress' });
    assert.strictEqual(refused.status, 404,
      '404 and not 503: a 503 tells an unauthenticated caller the feature is here');

    /* AND ASSIGNING STILL MOVES THE ASSET, which the brief asks for in so many
       words — a switch hides a control, it does not undo a fix. */
    const another = await outsourced('FLS_015');
    assert.strictEqual(await statusOf(another), 'assigned');

    await as('root', '/admin/settings/freelancer-stage', {
      method: 'PUT', body: { stageMoves: true } });
  });
});
