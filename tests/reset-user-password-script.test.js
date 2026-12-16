/* scripts/reset-user-password.js — THE BREAK-GLASS (Prompt 88 Part B item 7).
 *
 * Driven as a real process, because every claim worth making about it is about
 * one: that the password is NEVER an argument, that nothing secret is printed,
 * and that it does the same three things a reset link completing does.
 *
 * WHY IT EXISTS AT ALL is the case nothing else in this prompt covers: the top
 * of the hierarchy takes no email (Prompt 76), so a studio whose only Super
 * Admin is locked out has no link to send and nobody above them to press the
 * button.
 */
const test = require('node:test');
const assert = require('node:assert');
const { execFile } = require('node:child_process');
const path = require('node:path');
const bcrypt = require('bcryptjs');

const { config, resetSchema, startServer, stopServer, api, openStudio, sql } = require('./helpers');

const cfg = config('resetscript');
const PASSWORD = 'Reset-Script-Test-1!';
const CHOSEN = 'Script-Chose-This-8!';
const SCRIPT = path.join(__dirname, '..', 'scripts', 'reset-user-password.js');

const run = (args = [], extraEnv = {}) => new Promise((resolve) => {
  execFile(process.execPath, [SCRIPT, ...args], {
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME,
      DB_HOST: cfg.host || '127.0.0.1', DB_NAME: cfg.database,
      DB_USER: cfg.user, DB_PASSWORD: cfg.password,
      ...extraEnv,
    },
    timeout: 60000,
  }, (err, stdout, stderr) => resolve({
    code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
    out: `${stdout}${stderr}`,
  }));
});

test('the break-glass script', async (t) => {
  let server;
  const token = {};
  const who = {};
  const call = (p, o = {}) => api(server.base, p, o);
  const as = (p, o = {}) => call(p, { ...o, token: token.root });
  const userRow = async (id) => (await sql(cfg,
    `SELECT password_hash, must_change_password, password_reset_at FROM users WHERE id = '${id}'`))[0];

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'rs-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0' });
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'rs-token', name: 'Root', email: 'root@rs.test', password: PASSWORD } });
    token.root = (await call('/auth/login', { method: 'POST', body: {
      email: 'root@rs.test', password: PASSWORD } })).body.token;
    await openStudio(server.base, token.root);
    const made = await as('/users', { method: 'POST', body: {
      name: 'Ana', email: 'ana@rs.test', role: 'game_artist', password: PASSWORD } });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    who.ana = made.body.user.id;
  });

  t.after(async () => { if (server) await stopServer(server); });

  await t.test('the password is never an argument', async () => {
    /* AN ARGUMENT IS VISIBLE IN `ps` TO EVERY ACCOUNT ON A SHARED HOST and
       lands in the shell's history file, so the spellings somebody would reach
       for all have to be refused rather than quietly honoured. */
    const before = await userRow(who.ana);
    for (const args of [['ana@rs.test', CHOSEN], ['ana@rs.test', '--password', CHOSEN],
      ['--password=' + CHOSEN, 'ana@rs.test'], []]) {
      const r = await run(args);
      assert.notStrictEqual(r.code, 0, `${JSON.stringify(args)} must not succeed`);
      assert.ok(!r.out.includes(CHOSEN), `and must not echo it: ${r.out.slice(0, 160)}`);
      const after = await userRow(who.ana);
      assert.strictEqual(after.password_hash, before.password_hash,
        `${JSON.stringify(args)} changed the password`);
    }
    const usage = await run([]);
    assert.match(usage.out, /FORGE_NEW_PASSWORD/, 'and it says where the password does come from');
    assert.match(usage.out, /never an argument/i);
  });

  await t.test('from the environment it sets the password, forces a change and ends sessions', async () => {
    const remembered = (await call('/auth/login', { method: 'POST', body: {
      email: 'ana@rs.test', password: PASSWORD, remember: true } })).body.token;
    assert.strictEqual((await call('/auth/me', { token: remembered })).status, 200);

    const r = await run(['ana@rs.test'], { FORGE_NEW_PASSWORD: CHOSEN });
    assert.strictEqual(r.code, 0, r.out);

    /* NOTHING SECRET IN THE OUTPUT, and nothing that narrows it — not the
       length, not where it came from. Everything it prints should be safe to
       paste into a ticket. */
    assert.ok(!r.out.includes(CHOSEN), `the password is printed: ${r.out}`);
    assert.ok(!/\b\d{1,3} characters\b/.test(r.out), 'nor its length');
    assert.match(r.out, /must change their password at the next sign-in/);
    assert.match(r.out, /1 remembered session\(s\) were signed out/);

    const row = await userRow(who.ana);
    assert.ok(await bcrypt.compare(CHOSEN, row.password_hash), 'the new password is stored');
    assert.ok(!(await bcrypt.compare(PASSWORD, row.password_hash)), 'and the old one is gone');
    /* FORCED, BECAUSE WHOEVER TYPED IT IS NOT THE OWNER. The owner has to end up
       with a password only they know, which is the same reason an
       administrator's reset sets this flag. */
    assert.strictEqual(Number(row.must_change_password), 1);
    assert.ok(row.password_reset_at, 'and the expiry clock is started');

    assert.strictEqual((await call('/auth/me', { token: remembered })).status, 401,
      'the remembered session is gone');
    assert.strictEqual((await call('/auth/login', { method: 'POST', body: {
      email: 'ana@rs.test', password: PASSWORD } })).status, 401, 'the old password is dead');

    const signedIn = await call('/auth/login', { method: 'POST', body: {
      email: 'ana@rs.test', password: CHOSEN } });
    assert.strictEqual(signedIn.status, 200, 'the new one works');
    /* AND LANDS IN THE FORCED-CHANGE STATE rather than in the application. */
    const locked = await call('/assets/project/none', { token: signedIn.body.token });
    assert.strictEqual(locked.body.code, 'MUST_CHANGE_PASSWORD');
  });

  await t.test('it writes an audit entry with no secret in it', async () => {
    const log = await sql(cfg,
      "SELECT * FROM activity_log WHERE action = 'auth.password_reset_script'");
    assert.strictEqual(log.length, 1);
    assert.match(log[0].summary, /reset-user-password\.js/);
    const whole = JSON.stringify(log[0]);
    assert.ok(!whole.includes(CHOSEN), 'no password');
    assert.ok(!whole.includes(PASSWORD), 'nor the previous one');
  });

  await t.test('a weak password is refused by the studio\'s own policy', async () => {
    const before = await userRow(who.ana);
    const r = await run(['ana@rs.test'], { FORGE_NEW_PASSWORD: 'abc' });
    assert.notStrictEqual(r.code, 0);
    assert.match(r.out, /at least 10 characters/i, 'and says which rules it failed');
    assert.ok(!r.out.includes('abc'), 'without echoing what was typed');
    assert.strictEqual((await userRow(who.ana)).password_hash, before.password_hash);
  });

  await t.test('an unknown account is named, unlike the public form', async () => {
    /* DELIBERATELY DIFFERENT FROM THE WEB FORM. Whoever can run a script on the
       server already knows who works here, so the reticence the public endpoint
       needs would only make this harder to use at the moment it is needed. */
    const r = await run(['nobody@nowhere.test'], { FORGE_NEW_PASSWORD: CHOSEN });
    assert.notStrictEqual(r.code, 0);
    assert.match(r.out, /No account matches/);
  });

  await t.test('and it carries no default password of its own', () => {
    /* PROMPT 70'S SHARED DEFAULT LIVES IN THE SETTINGS AND IN THE ENVIRONMENT,
       and this must neither contain it nor read it: a script carrying a known
       password would be a second copy of the thing an expiry exists to limit. */
    const src = require('node:fs').readFileSync(SCRIPT, 'utf8');
    assert.ok(!/DEFAULT_USER_PASSWORD/.test(src), 'it does not read the configured default');
    assert.ok(!/reset-password-settings/.test(src), 'nor the settings that hold one');
    for (const shape of [/['"][A-Za-z0-9@#$%!?]{10,}['"]/]) {
      const hits = (src.match(shape) || [])
        /* The usage text and the audit summary are prose, not candidates. */
        .filter((h) => !/[ .,]/.test(h));
      assert.deepStrictEqual(hits, [], `a password-shaped literal: ${hits.join(', ')}`);
    }
  });
});
