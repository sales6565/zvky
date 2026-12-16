/* scripts/fix-freelancer-assets.js — THE DRY RUN IS THE WHOLE POINT.
 *
 * Prompt 86 Part A reverses a documented rule, so a studio already running
 * Forge has assets the OLD rule pushed to Not Assigned. This script finds them
 * and, only with --apply, moves them. Everything worth asserting about it is
 * about the PROCESS — that without the flag it writes NOTHING, that the flag is
 * the only thing that writes, and that running it twice is a no-op — so it is
 * driven as a real process rather than by calling its functions.
 *
 * Two mutations survived every other suite before this existed: one that made
 * --apply the default, and one that made the dry run write.
 */
const test = require('node:test');
const assert = require('node:assert');
const { execFile } = require('node:child_process');
const path = require('node:path');

const { config, resetSchema, startServer, stopServer, api, openStudio, sql,
  systemClientId } = require('./helpers');

const cfg = config('fixfreelancer');
const PASSWORD = 'Fix-Freelancer-86-1!';
const SCRIPT = path.join(__dirname, '..', 'scripts', 'fix-freelancer-assets.js');

const run = (args = []) => new Promise((resolve) => {
  execFile(process.execPath, [SCRIPT, ...args], {
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME,
      DB_HOST: cfg.host || '127.0.0.1', DB_NAME: cfg.database,
      DB_USER: cfg.user, DB_PASSWORD: cfg.password,
    },
    timeout: 60000,
  }, (err, stdout, stderr) => resolve({
    code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
    out: `${stdout}${stderr}`,
  }));
});

test('the script that fixes what the old rule stranded', async (t) => {
  let server;
  const token = {};
  const id = {};
  const call = (p, o = {}) => api(server.base, p, o);
  const as = (p, o = {}) => call(p, { ...o, token: token.root });

  const eventsOn = async (assetId) => Number((await sql(cfg,
    `SELECT COUNT(*) AS n FROM asset_events WHERE asset_id = '${assetId}'`))[0].n);
  const statusOf = async (assetId) => (await sql(cfg,
    `SELECT status FROM assets WHERE id = '${assetId}'`))[0].status;

  /* THE REAL PRE-PROMPT-86 SHAPE: outsourced, and then put back to Not
     Assigned, which is exactly what the old normalise() did. Built that way
     rather than by writing a row, so what the script finds is a row the
     application really used to make. */
  const stranded = async (name) => {
    const a = await as(`/assets/project/${id.project}`, { method: 'POST',
      body: { name, type: 'prop', manHours: 8 } });
    assert.strictEqual(a.status, 201, JSON.stringify(a.body));
    const asset = a.body.asset;
    const r = await as('/outsource/assignments', { method: 'POST', body: {
      freelancerId: id.freelancer, projectId: id.project, assetId: asset.id,
      decidedManHours: 8 } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    await sql(cfg, `UPDATE assets SET status = 'not_started' WHERE id = '${asset.id}'`);
    return asset;
  };

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'fix-fl-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0' });
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'fix-fl-token', name: 'Root', email: 'root@ff.test', password: PASSWORD } });
    token.root = (await call('/auth/login', { method: 'POST', body: {
      email: 'root@ff.test', password: PASSWORD } })).body.token;
    await openStudio(server.base, token.root);
    id.client = await systemClientId(server.base, token.root);
    id.project = (await as('/projects', { method: 'POST', body: {
      name: 'Stranded Work', clientId: id.client } })).body.project.id;
    id.freelancer = (await as('/outsource/freelancers', { method: 'POST', body: {
      name: 'Fran Freelance', discipline: 'Rigging', ratePerHour: 500 } })).body.freelancer.id;
  });

  t.after(async () => { if (server) await stopServer(server); });

  await t.test('the dry run lists the stranded ones and writes nothing at all', async () => {
    const a = await stranded('Stuck One');
    const b = await stranded('Stuck Two');
    /* AND ONE THAT IS NOT STRANDED, so the query is proved to select rather
       than to sweep everything. */
    const clean = await as(`/assets/project/${id.project}`, { method: 'POST',
      body: { name: 'Nobody Sent This Out', type: 'prop', manHours: 8 } });
    const cleanId = clean.body.asset.id;

    const before = {
      a: await eventsOn(a.id), b: await eventsOn(b.id), clean: await eventsOn(cleanId),
    };

    const r = await run();
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /Stuck One/);
    assert.match(r.out, /Stuck Two/);
    assert.ok(!/Nobody Sent This Out/.test(r.out),
      `an asset nobody outsourced is not listed:\n${r.out}`);
    assert.match(r.out, /DRY RUN/, 'and it says so');
    assert.match(r.out, /--apply/, 'and how to make it write');

    /* NOTHING MOVED AND NOTHING WAS WRITTEN. Both halves: the status, and the
       event trail — a script that moved an asset without an event would pass a
       status check alone. */
    assert.strictEqual(await statusOf(a.id), 'not_started');
    assert.strictEqual(await statusOf(b.id), 'not_started');
    assert.strictEqual(await eventsOn(a.id), before.a, 'no event was written for the first');
    assert.strictEqual(await eventsOn(b.id), before.b, 'nor the second');
    assert.strictEqual(await eventsOn(cleanId), before.clean);
  });

  await t.test('--apply moves exactly those, with an event each', async () => {
    const stuckIds = (await sql(cfg,
      `SELECT a.id FROM assets a JOIN outsource_assignments oa ON oa.asset_id = a.id
        WHERE a.status = 'not_started' AND oa.status <> 'cancelled'`)).map((r) => r.id);
    assert.strictEqual(stuckIds.length, 2, 'two are stranded going in');

    const r = await run(['--apply']);
    assert.strictEqual(r.code, 0, r.out);

    for (const sid of stuckIds) {
      assert.strictEqual(await statusOf(sid), 'assigned', 'moved');
      const ev = await sql(cfg, `SELECT action, from_status, to_status, note FROM asset_events
        WHERE asset_id = '${sid}' ORDER BY created_at DESC`);
      const corrected = ev.find((e) => /^Corrected: assigned to freelancer /.test(e.note || ''));
      assert.ok(corrected, `an event says what happened: ${JSON.stringify(ev)}`);
      assert.strictEqual(corrected.action, 'assign', 'through the graph\'s own transition');
      assert.strictEqual(corrected.from_status, 'not_started');
      assert.strictEqual(corrected.to_status, 'assigned');
    }
  });

  await t.test('a second --apply finds nothing, which is the point', async () => {
    const eventsBefore = Number((await sql(cfg,
      'SELECT COUNT(*) AS n FROM asset_events'))[0].n);
    const r = await run(['--apply']);
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /Nothing to correct/i);
    assert.strictEqual(Number((await sql(cfg, 'SELECT COUNT(*) AS n FROM asset_events'))[0].n),
      eventsBefore, 'and wrote nothing the second time');
  });

  await t.test('no other flag writes, and no environment variable does either', async () => {
    const again = await stranded('Stuck Three');
    const before = await eventsOn(again.id);

    /* THE FLAG IS THE ONLY THING THAT WRITES. Its header says there is no
       environment variable and no other spelling; these are the spellings
       somebody would reach for. */
    for (const args of [[], ['-a'], ['apply'], ['--Apply'], ['--dry-run'], ['--force']]) {
      const r = await run(args);
      assert.strictEqual(await statusOf(again.id), 'not_started',
        `${JSON.stringify(args)} must not write: ${r.out.slice(0, 200)}`);
      assert.strictEqual(await eventsOn(again.id), before,
        `${JSON.stringify(args)} wrote an event`);
    }
    const viaEnv = await new Promise((resolve) => {
      execFile(process.execPath, [SCRIPT], {
        env: {
          PATH: process.env.PATH, HOME: process.env.HOME,
          DB_HOST: cfg.host || '127.0.0.1', DB_NAME: cfg.database,
          DB_USER: cfg.user, DB_PASSWORD: cfg.password,
          APPLY: '1', FIX_FREELANCER_APPLY: '1', DRY_RUN: '0',
        },
        timeout: 60000,
      }, (err, stdout, stderr) => resolve(`${stdout}${stderr}`));
    });
    assert.strictEqual(await statusOf(again.id), 'not_started',
      `an environment variable must not write: ${viaEnv.slice(0, 200)}`);
    assert.strictEqual(await eventsOn(again.id), before);
  });
});
