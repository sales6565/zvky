/* scripts/api-selftest.js — THE THING SOMEBODY RUNS WHEN THE API "IS BROKEN".
 *
 * Driven as a real process against a real server, because every claim worth
 * making about it is about a process: that it reads the key from the
 * ENVIRONMENT and nowhere else, that it NEVER PRINTS the key, and that its exit
 * code says what happened. A unit test of its functions would prove none of
 * those.
 */
const test = require('node:test');
const assert = require('node:assert');
const { execFile } = require('node:child_process');
const path = require('node:path');

const { config, resetSchema, startServer, stopServer, api, openStudio } = require('./helpers');

const cfg = config('apiselftest');
const PASSWORD = 'Api-Selftest-1!';
const SCRIPT = path.join(__dirname, '..', 'scripts', 'api-selftest.js');

const runScript = (env) => new Promise((resolve) => {
  execFile(process.execPath, [SCRIPT], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    timeout: 60000,
  }, (err, stdout, stderr) => resolve({
    code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
    out: `${stdout}${stderr}`,
  }));
});

test('the self-test script, run as a process', async (t) => {
  let server;
  let origin;
  const token = {};
  const key = {};
  const call = (p, o = {}) => api(server.base, p, o);
  const as = (p, o = {}) => call(p, { ...o, token: token.root });

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'st-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
      APP_URL: 'https://forge.test' });
    origin = server.base.replace(/\/api$/, '');
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'st-token', name: 'Root', email: 'root@st.test', password: PASSWORD } });
    token.root = (await call('/auth/login', { method: 'POST', body: {
      email: 'root@st.test', password: PASSWORD } })).body.token;
    await openStudio(server.base, token.root);
    key.good = (await as('/admin/reporting-api/clients', { method: 'POST', body: {
      name: 'Selftest', scopes: ['clients', 'projects'], expiryDays: 30,
      password: PASSWORD } })).body.token;
  });

  t.after(async () => { if (server) await stopServer(server); });

  await t.test('with nothing set it says what to set, and exits 2', async () => {
    const r = await runScript({});
    assert.strictEqual(r.code, 2, r.out);
    assert.match(r.out, /FORGE_API_URL/);
    assert.match(r.out, /FORGE_API_KEY/);
  });

  await t.test('against a switched-off API it names the switch, not a bug', async () => {
    /* THE WHOLE REASON THIS SCRIPT EXISTS. The API ships off and answers 404 on
       every path, which is indistinguishable from "nothing is deployed here" —
       so the script has to say which, in words, or it sends somebody hunting
       for a fault that is a check box. */
    const r = await runScript({ FORGE_API_URL: origin, FORGE_API_KEY: key.good });
    assert.strictEqual(r.code, 1, r.out);
    assert.match(r.out, /SWITCHED OFF|switched off/);
    assert.match(r.out, /Settings/, 'and where to turn it on');
    assert.ok(!r.out.includes(key.good), 'and does not print the key');
  });

  await t.test('with the API on and a good key, every check passes and it exits 0', async () => {
    await as('/admin/reporting-api/settings', { method: 'PUT', body: {
      enabled: true, password: PASSWORD } });
    const r = await runScript({ FORGE_API_URL: origin, FORGE_API_KEY: key.good });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /PASS/);
    assert.ok(!/FAIL/.test(r.out), `nothing failed:\n${r.out}`);
    /* IT READS A DATASET THE KEY IS ACTUALLY SCOPED FOR, chosen from what the
       root said rather than hard-coded: a fixed dataset name would fail for a
       differently-scoped key and report the wrong cause. */
    assert.match(r.out, /clients|projects/);
    assert.ok(!r.out.includes(key.good), 'and the key is nowhere in the output');
  });

  await t.test('a bad key fails every check with a clear reason, and never echoes it', async () => {
    const BAD = 'forge_this_key_is_not_real_0123456789abcdef';
    const r = await runScript({ FORGE_API_URL: origin, FORGE_API_KEY: BAD });
    assert.strictEqual(r.code, 1, r.out);
    assert.match(r.out, /FAIL/);
    assert.match(r.out, /401/, 'with the status code it got');
    /* NOT EVEN THE WRONG KEY IS PRINTED. Everything this script writes should be
       safe to paste into a bug report as it stands, and a reader cannot tell a
       real key from a wrong one in somebody else's paste. */
    assert.ok(!r.out.includes(BAD), `the key it was given appears:\n${r.out}`);
  });

  await t.test('the other header is testable from the environment too', async () => {
    const r = await runScript({ FORGE_API_URL: origin, FORGE_API_KEY: key.good,
      FORGE_API_HEADER: 'x-api-key' });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /PASS/);
    assert.ok(!r.out.includes(key.good));
  });

  await t.test('the key cannot be passed as an argument, and the repo holds none', async () => {
    /* AS AN ARGUMENT IT IS IGNORED, because an argument is visible in `ps` to
       every other account on a shared host. */
    const viaArg = await new Promise((resolve) => {
      execFile(process.execPath, [SCRIPT, origin, key.good], {
        env: { PATH: process.env.PATH, HOME: process.env.HOME }, timeout: 60000,
      }, (err, stdout, stderr) => resolve({
        code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
        out: `${stdout}${stderr}`,
      }));
    });
    assert.strictEqual(viaArg.code, 2, 'the environment is the only way in');
    assert.ok(!viaArg.out.includes(key.good));

    /* AND NO REAL KEY IS COMMITTED IN IT. The placeholder is allowed; a
       forge_-prefixed string of token length is not. */
    const src = require('fs').readFileSync(SCRIPT, 'utf8');
    assert.ok(!/forge_[A-Za-z0-9_-]{30,}/.test(src), 'no token-shaped literal in the script');
  });
});
