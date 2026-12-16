/* GETTING BACK IN (Prompt 88 Part B).
 *
 * The thing this flow must not do is tell anybody whether an account exists,
 * and most of what follows is that claim tested the only way it can be: by
 * comparing the ANSWERS to each other rather than checking each against a
 * sentence written here. Five inputs — a real account, an unknown one, a
 * deactivated one, one with no address, and one whose role takes no email —
 * have to come back byte for byte identical.
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { config, resetSchema, startServer, stopServer, api, openStudio, sql } = require('./helpers');

const cfg = config('forgotpassword');
const PASSWORD = 'Forgot-Password-Test-1!';

test('the reset flow, and what it refuses to disclose', async (t) => {
  let server;
  const token = {};
  const who = {};
  const call = (p, o = {}) => api(server.base, p, o);
  const as = (p, o = {}) => call(p, { ...o, token: token.root });
  const ask = (identifier) => call('/password-reset', { method: 'POST', body: { identifier } });
  /* MAIL THAT WAS ACTUALLY QUEUED TO GO. A suppressed message is recorded in
     the SAME table with status 'suppressed' — the chokepoint writes the row so
     a studio can see what its own rule held back — so a count that did not
     filter on status would read "sent" for a message that was stopped. */
  const mailsFor = async (email) => sql(cfg,
    `SELECT subject, body_text FROM email_outbox
      WHERE recipient = '${email}' AND \`status\` <> 'suppressed' ORDER BY id`);
  const suppressedFor = async (email) => sql(cfg,
    `SELECT suppressed_reason FROM email_outbox
      WHERE recipient = '${email}' AND \`status\` = 'suppressed'`);
  const linkIn = (text) => ((String(text || '').match(/https:\/\/\S+/) || [])[0] || '');
  const tokenIn = (text) => decodeURIComponent((linkIn(text).match(/reset=([^\s&]+)/) || [])[1] || '');

  /* THE LIVE LINK, FOUND BY ITS ROW RATHER THAN BY ORDERING THE MAIL.
   *
   * "The latest mail" cannot be asked for here: email_outbox is keyed by a
   * uuid, so ORDER BY id is arbitrary, and created_at is a DATETIME whose
   * one-second granularity ties for messages sent in the same test. Three cases
   * failed on that — reading an older mail's token and reporting it as a hash
   * mismatch or a dead link.
   *
   * So the unused row is read first and the mail is the one whose token hashes
   * to it. That is deterministic whatever order anything comes back in, and it
   * asserts the binding between the two as a side effect. */
  const liveLinkFor = async (userId) => {
    const rows = await sql(cfg,
      `SELECT token_hash FROM password_resets
        WHERE user_id = '${userId}' AND used_at IS NULL AND expires_at > NOW()`);
    assert.strictEqual(rows.length, 1, 'exactly one live reset row');
    const user = (await sql(cfg, `SELECT email FROM users WHERE id = '${userId}'`))[0];
    for (const mail of await mailsFor(user.email)) {
      const tok = tokenIn(mail.body_text);
      if (!tok) continue;
      if (crypto.createHash('sha256').update(tok).digest('hex') === rows[0].token_hash) {
        return { token: tok, mail };
      }
    }
    throw new Error('no mail carries the live token');
  };

  const makeUser = async (name, role, email) => {
    const r = await as('/users', { method: 'POST', body: {
      name, email, role, password: PASSWORD } });
    assert.strictEqual(r.status, 201, `${name}: ${JSON.stringify(r.body)}`);
    return r.body.user.id;
  };

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'fp-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
      APP_URL: 'https://forge.test',
      /* THE PER-ADDRESS LIMIT IS LIFTED FOR THIS SUITE, and that is the point
         rather than a workaround. Every case here calls from one address, so
         the shipped ceiling of 20 per fifteen minutes is spent by the third
         case and everything after it reads 429 — which hid the PER-ACCOUNT
         limit this suite is actually about, and made two later cases fail for a
         reason that had nothing to do with them. The address limiter gets its
         own case, on its own server, at the bottom. */
      PASSWORD_RESET_RATE_MAX: '1000' });
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'fp-token', name: 'Root', email: 'root@fp.test', password: PASSWORD } });
    token.root = (await call('/auth/login', { method: 'POST', body: {
      email: 'root@fp.test', password: PASSWORD } })).body.token;
    await openStudio(server.base, token.root);

    who.ana = await makeUser('Ana', 'game_artist', 'ana@fp.test');
    who.lee = await makeUser('Lee', 'team_lead', 'lee@fp.test');
    who.off = await makeUser('Olu', 'game_artist', 'olu@fp.test');
    await as(`/users/${who.off}/deactivate`, { method: 'POST', body: {} });
    who.blank = await makeUser('Bea', 'game_artist', 'bea@fp.test');
    /* THE TOP OF THE HIERARCHY, which takes no email at all (Prompt 76). The
       suite had none, so every case about suppression was vacuous — a mutation
       that stopped suppressing ANYTHING passed the whole suite. */
    who.boss = await makeUser('Dev Boss', 'managing_director_ceo', 'boss@fp.test');
    /* NO ADDRESS ON THE ACCOUNT. Set directly, because the form that creates a
       user requires one — an account can lose its address later. */
    await sql(cfg, `UPDATE users SET email = '' WHERE id = '${who.blank}'`);
  });

  t.after(async () => { if (server) await stopServer(server); });

  await t.test('every input gets the same answer, byte for byte', async () => {
    const answers = [];
    for (const identifier of ['ana@fp.test', 'nobody@nowhere.test', 'olu@fp.test',
      'Bea', 'Ana', '', '   ', 'not an email at all']) {
      const r = await ask(identifier);
      answers.push(`${r.status} ${JSON.stringify(r.body)}`);
    }
    const distinct = [...new Set(answers)];
    assert.strictEqual(distinct.length, 1,
      `a real account, an unknown one, a deactivated one, one with no address and `
      + `rubbish must be indistinguishable:\n  ${distinct.join('\n  ')}`);
    assert.match(answers[0], /If an account matches, a reset link has been sent/);
    assert.match(answers[0], /^200 /);
  });

  await t.test('and only the account that could be mailed was', async () => {
    /* THE ANSWERS ARE IDENTICAL; THE EFFECTS ARE NOT. Ana has mail, and the
       deactivated account and the one with no address have none — which is the
       other half of the claim: silence is not achieved by sending nothing. */
    assert.ok((await mailsFor('ana@fp.test')).length >= 1, 'Ana was mailed');
    assert.strictEqual((await mailsFor('olu@fp.test')).length, 0, 'the deactivated one was not');
    const rows = await sql(cfg,
      `SELECT COUNT(*) AS n FROM password_resets WHERE user_id = '${who.off}'`);
    assert.strictEqual(Number(rows[0].n), 0, 'and no row was even created for them');
  });

  await t.test('the top of the hierarchy is told the same thing and sent nothing', async () => {
    /* PROMPT 76'S RULE, HONOURED BY DEFAULT. The reply is the same sentence —
       so the form cannot be used to find out which designations take no email,
       which would be a list of the people worth phoning instead. */
    const answer = await ask('boss@fp.test');
    assert.strictEqual(answer.status, 200);
    assert.match(answer.body.message, /If an account matches/);
    assert.strictEqual((await mailsFor('boss@fp.test')).length, 0, 'and nothing was sent');
    /* THE ROW IS STILL MADE, which is deliberate: the suppression decision
       belongs to the email chokepoint, and a route that skipped the row would
       be a second place that knows the rule. */
    const rows = await sql(cfg,
      `SELECT COUNT(*) AS n FROM password_resets WHERE user_id = '${who.boss}'`);
    assert.ok(Number(rows[0].n) >= 1, 'the link exists, it is simply not delivered');
    /* AND IT IS RECORDED AS SUPPRESSED rather than silently dropped. */
    const held = await suppressedFor('boss@fp.test');
    assert.ok(held.length >= 1, 'the chokepoint recorded it rather than dropping it silently');
    assert.ok(held[0].suppressed_reason, 'with the reason it was held for');
  });

  await t.test('the one switch that changes that, and only for this mail', async () => {
    const on = await as('/admin/settings/auth', { method: 'PUT',
      body: { topRoleResetMail: true } });
    assert.strictEqual(on.status, 200, JSON.stringify(on.body));
    try {
      await ask('boss@fp.test');
      const mails = await mailsFor('boss@fp.test');
      assert.strictEqual(mails.length, 1, 'now a reset link reaches them');
      assert.match(mails[0].subject, /Reset your Forge password/);

      /* AND THE MAIL THAT GOT THROUGH IS THE RESET KIND, not mail in general.
       *
       * Asserted on the ROW the chokepoint wrote, which is the strongest thing
       * available from here: the exemption is keyed on `kind`, and the row
       * records the kind it was queued under. A message of any other kind to
       * this person still takes the suppressed path.
       *
       * I first tried to prove that by calling enqueue() from the test process
       * with an ordinary kind — which is unsound, and quietly so: the
       * suppression decision reads settings this process never loaded, and the
       * shim I handed it does not duplicate a repeated $1 the way src/db's
       * translate() does, so decide() was asked the wrong question and answered
       * "not suppressed". A comparison worth making has to go through the
       * server; what makes this one unnecessary is case three above, which
       * shows the default path suppressing. */
      const row = await sql(cfg,
        `SELECT \`kind\`, \`status\` FROM email_outbox
          WHERE recipient = 'boss@fp.test' AND \`status\` <> 'suppressed'`);
      assert.strictEqual(row.length, 1);
      assert.strictEqual(row[0].kind, require('../src/email-outbox').KIND.passwordReset,
        'the exemption is keyed on the kind, and this is that kind');
    } finally {
      await as('/admin/settings/auth', { method: 'PUT', body: { topRoleResetMail: false } });
    }
  });

  await t.test('no token and no link is ever written to the log', async () => {
    /* THE BRIEF'S RULE, CHECKED AGAINST WHAT THE SERVER ACTUALLY PRINTED rather
       than against the shape of the source. A link in a log file is a working
       credential sitting in a file that gets copied, tailed and pasted. */
    await ask('ana@fp.test');
    const { token: tok } = await liveLinkFor(who.ana);
    const printed = server.output ? server.output() : '';
    assert.ok(printed.length > 0, 'the server printed something, so this can mean anything');
    assert.ok(!printed.includes(tok), 'the token is in the log');
    assert.ok(!/reset=[A-Za-z0-9_-]{20,}/.test(printed), 'nor any link carrying one');
    assert.ok(!printed.includes(PASSWORD), 'nor a password');
  });

  await t.test('the link: 32 random bytes, stored as a hash, single use', async () => {
    const rows = await sql(cfg,
      `SELECT * FROM password_resets WHERE user_id = '${who.ana}' AND used_at IS NULL`);
    assert.strictEqual(rows.length, 1, 'exactly one live row — a new ask invalidates the last');
    const { token: tok, mail } = await liveLinkFor(who.ana);
    assert.strictEqual(Buffer.from(tok, 'base64url').length, 32, 'at least 32 bytes of randomness');
    assert.strictEqual(rows[0].token_hash, crypto.createHash('sha256').update(tok).digest('hex'),
      'the stored value IS the digest of the token that was sent');
    for (const [col, v] of Object.entries(rows[0])) {
      assert.ok(!String(v).includes(tok), `the token itself is in ${col}`);
    }
    /* AND NOT IN THE MAIL BEYOND THE LINK — no password, and the person's first
       name only. A mail that spelled out the username would be a username in
       whatever inbox it reached, including a wrong one. */
    assert.ok(!mail.body_text.includes(PASSWORD), 'no password in the mail');
    assert.ok(!mail.body_text.includes('ana@fp.test'), 'and not the account name either');
    assert.match(mail.body_text, /Hello Ana,/);
    assert.match(mail.subject, /^Reset your Forge password$/);
  });

  await t.test('a new ask kills the last link', async () => {
    await ask('lee@fp.test');
    const first = (await liveLinkFor(who.lee)).token;
    await ask('lee@fp.test');
    const second = (await liveLinkFor(who.lee)).token;
    assert.notStrictEqual(first, second, 'two different links');
    assert.strictEqual((await call(`/password-reset/${encodeURIComponent(first)}`)).status, 400,
      'and the first is dead');
    assert.strictEqual((await call(`/password-reset/${encodeURIComponent(second)}`)).status, 200);
  });

  await t.test('every bad link gives one answer, and never says which kind of bad', async () => {
    const bodies = [];
    /* UNKNOWN, EXPIRED AND ALREADY USED. "Expired" tells somebody holding a
       stale link that it was once real; "already used" tells them somebody
       acted on it. */
    bodies.push((await call('/password-reset/not-a-real-token-at-all')).body);

    await ask('ana@fp.test');
    const expiring = (await liveLinkFor(who.ana)).token;
    await sql(cfg, `UPDATE password_resets SET expires_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE)
      WHERE used_at IS NULL AND user_id = '${who.ana}'`);
    bodies.push((await call(`/password-reset/${encodeURIComponent(expiring)}`)).body);

    await ask('ana@fp.test');
    const used = (await liveLinkFor(who.ana)).token;
    await sql(cfg, `UPDATE password_resets SET used_at = NOW()
      WHERE used_at IS NULL AND user_id = '${who.ana}'`);
    bodies.push((await call(`/password-reset/${encodeURIComponent(used)}`)).body);

    const distinct = [...new Set(bodies.map((b) => JSON.stringify(b)))];
    assert.strictEqual(distinct.length, 1, `one answer for all three: ${distinct.join(' | ')}`);
    assert.match(bodies[0].error, /invalid or has expired/);
  });

  await t.test('setting the password: sessions gone, no auto-login, link spent', async () => {
    /* A REMEMBERED SESSION FIRST, so there is something for the reset to end. */
    const remembered = (await call('/auth/login', { method: 'POST', body: {
      email: 'lee@fp.test', password: PASSWORD, remember: true } })).body.token;
    assert.strictEqual((await call('/auth/me', { token: remembered })).status, 200);

    await ask('lee@fp.test');
    const found = await liveLinkFor(who.lee);
    const link = found.token;
    assert.match(linkIn(found.mail.body_text), /^https:\/\/forge\.test\//,
      'the link is built from APP_URL, not from the request that asked for it');

    /* LOOKING DOES NOT SPEND IT — somebody opens the mail on a phone and
       finishes on a laptop. */
    assert.strictEqual((await call(`/password-reset/${encodeURIComponent(link)}`)).status, 200);
    assert.strictEqual((await call(`/password-reset/${encodeURIComponent(link)}`)).status, 200);

    const weak = await call(`/password-reset/${encodeURIComponent(link)}`, { method: 'POST',
      body: { password: 'abc', confirm: 'abc' } });
    assert.strictEqual(weak.status, 400);
    assert.ok(Array.isArray(weak.body.failed), 'and says which rules it failed');

    const mismatch = await call(`/password-reset/${encodeURIComponent(link)}`, { method: 'POST',
      body: { password: 'Lee-Brand-New-7!', confirm: 'Lee-Brand-New-8!' } });
    assert.strictEqual(mismatch.status, 400);
    assert.match(mismatch.body.error, /do not match/);

    const done = await call(`/password-reset/${encodeURIComponent(link)}`, { method: 'POST',
      body: { password: 'Lee-Brand-New-7!', confirm: 'Lee-Brand-New-7!' } });
    assert.strictEqual(done.status, 200, JSON.stringify(done.body));
    /* NO TOKEN BACK. Whoever holds the link has proved they can read the
       mailbox, which is not the same as having been the owner all along. */
    assert.strictEqual(done.body.token, undefined, 'and no session is handed out');

    assert.strictEqual((await call('/auth/login', { method: 'POST', body: {
      email: 'lee@fp.test', password: PASSWORD } })).status, 401, 'the old password is dead');
    assert.strictEqual((await call('/auth/login', { method: 'POST', body: {
      email: 'lee@fp.test', password: 'Lee-Brand-New-7!' } })).status, 200, 'and the new one works');
    assert.strictEqual((await call('/auth/me', { token: remembered })).status, 401,
      'the remembered session is gone');
    /* AND THE ROW WITH IT, which is a separate claim and was unasserted: the
       `pwd` claim already refuses every token minted under the old password, so
       ACCESS ends whether or not anything revokes the row. What the revocation
       is for is the device list — a session whose token is dead but whose row is
       live still shows in Profile as a place this person is signed in, which is
       how somebody comes to believe an account they have just secured is still
       open somewhere. A mutation that dropped the revocation passed every other
       assertion here. */
    const rowsLeft = await sql(cfg, `SELECT COUNT(*) AS n FROM auth_sessions
      WHERE user_id = '${who.lee}' AND revoked_at IS NULL AND expires_at > NOW()`);
    assert.strictEqual(Number(rowsLeft[0].n), 0,
      'no row is left claiming they are signed in somewhere');

    assert.strictEqual((await call(`/password-reset/${encodeURIComponent(link)}`, { method: 'POST',
      body: { password: 'Lee-Brand-New-9!', confirm: 'Lee-Brand-New-9!' } })).status, 400,
    'and the link cannot be used twice');

    /* THE NOTICE, AND THE AUDIT ENTRY WITH NO SECRET IN IT. */
    const notice = (await mailsFor('lee@fp.test')).find((m) => /was changed/.test(m.subject));
    assert.ok(notice, 'they are told their password changed');
    const log = await sql(cfg,
      `SELECT * FROM activity_log WHERE action = 'auth.password_reset_completed'`);
    assert.strictEqual(log.length, 1);
    assert.ok(!JSON.stringify(log[0]).includes(link), 'no token in the audit entry');
    assert.ok(!JSON.stringify(log[0]).includes('Lee-Brand-New-7!'), 'and no password');
  });

  await t.test('the forced-change flag is cleared, so the way out stays open', async () => {
    /* SOMEBODY AN ADMINISTRATOR RESET, who then uses a link instead. The flag
       exists to make a temporary password unusable for anything else; a person
       who has just chosen their own must not land in the modal that asks them
       to choose one. */
    await sql(cfg, `UPDATE users SET must_change_password = 1, password_reset_at = NOW()
      WHERE id = '${who.ana}'`);
    await ask('ana@fp.test');
    const link = (await liveLinkFor(who.ana)).token;
    const done = await call(`/password-reset/${encodeURIComponent(link)}`, { method: 'POST',
      body: { password: 'Ana-Chose-This-5!', confirm: 'Ana-Chose-This-5!' } });
    assert.strictEqual(done.status, 200, JSON.stringify(done.body));

    const row = (await sql(cfg,
      `SELECT must_change_password, password_reset_at FROM users WHERE id = '${who.ana}'`))[0];
    assert.strictEqual(Number(row.must_change_password), 0, 'the flag is cleared');
    assert.strictEqual(row.password_reset_at, null, 'and so is the expiry clock');

    const tok = (await call('/auth/login', { method: 'POST', body: {
      email: 'ana@fp.test', password: 'Ana-Chose-This-5!' } })).body.token;
    assert.strictEqual((await call('/auth/me', { token: tok })).status, 200,
      'and the application opens');
  });

  await t.test('the per-account limit sends nothing and still says the same thing', async () => {
    /* ITS OWN ACCOUNT, UNTOUCHED BY EVERY OTHER CASE. The budget is five per
       fifteen minutes per account, and by the time this runs the accounts above
       have spent theirs — so a case that reused one would find nothing got out
       and report it as the limit working when it was already exhausted. */
    const who2 = await makeUser('Rate Case', 'game_artist', 'rate@fp.test');
    assert.ok(who2, 'a fresh account');
    const seen = new Set();
    const mailsBefore = (await mailsFor('rate@fp.test')).length;
    for (let i = 0; i < 9; i += 1) {
      const r = await ask('rate@fp.test');
      seen.add(`${r.status} ${JSON.stringify(r.body)}`);
    }
    assert.strictEqual(seen.size, 1,
      'a limited request is answered exactly like an accepted one — a 429 here '
      + 'would tell somebody probing that they had found a real account');
    const after = (await mailsFor('rate@fp.test')).length;
    assert.ok(after - mailsBefore <= 5,
      `at most five mails got out, not nine: ${after - mailsBefore}`);
    assert.ok(after > mailsBefore, 'and the first few did');
  });

  await t.test('the switch off hides it and the routes refuse', async () => {
    const off = await as('/admin/settings/auth', { method: 'PUT', body: { forgotEnabled: false } });
    assert.strictEqual(off.status, 200, JSON.stringify(off.body));
    assert.strictEqual((await call('/auth/sign-in-options')).body.forgot, false);

    /* 404, NOT 403: with the feature off the link is not drawn, so a request
       here is an old page or somebody poking, and "this does not exist" reveals
       nothing about whether it ever did. */
    assert.strictEqual((await ask('ana@fp.test')).status, 404);
    assert.strictEqual((await call('/password-reset/anything')).status, 404);
    assert.strictEqual((await call('/password-reset/anything', { method: 'POST',
      body: { password: 'x', confirm: 'x' } })).status, 404);

    /* AND PROMPT 70'S ADMIN RESET KEEPS WORKING, which the brief requires. */
    const reset = await as(`/users/${who.ana}/reset-password`, { method: 'POST', body: {} });
    assert.ok(reset.status === 200 || reset.status === 201 || reset.body.code === 'no_default_password',
      `an administrator can still reset: ${reset.status} ${JSON.stringify(reset.body)}`);

    await as('/admin/settings/auth', { method: 'PUT', body: { forgotEnabled: true } });
  });

  await t.test('the per-address limit also sends nothing, and says the same thing', async () => {
    /* ITS OWN SERVER, because the ceiling is read from the environment at boot
       and cannot be lowered on a running one. Two requests allowed, so the
       third is limited — and has to be answered exactly like the first two. */
    const tight = config('forgotlimit');
    await resetSchema(tight);
    const low = await startServer(tight, { BOOTSTRAP_TOKEN: 'fp-low',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
      APP_URL: 'https://forge.test', PASSWORD_RESET_RATE_MAX: '2' });
    try {
      const at = (p, o = {}) => api(low.base, p, o);
      await at('/auth/bootstrap', { method: 'POST', body: {
        token: 'fp-low', name: 'Root', email: 'root@low.test', password: PASSWORD } });
      const answers = [];
      for (let i = 0; i < 4; i += 1) {
        const r = await at('/password-reset', { method: 'POST', body: { identifier: 'root@low.test' } });
        answers.push(`${r.status} ${JSON.stringify(r.body)}`);
      }
      /* THE LIMITER'S OWN 429 IS VISIBLE HERE, and that is a difference from
         the per-account limit on purpose: express-rate-limit answers before the
         route runs, so the route cannot shape that reply. What matters is that
         it is a NETWORK-level message naming no account — it says "from this
         network", not "for this account" — so it still discloses nothing about
         whether root@low.test exists. The per-account limit, which DOES know
         the account, is the one that must be indistinguishable. */
      assert.strictEqual(answers[0], answers[1], 'the first two are accepted alike');
      assert.match(answers[3], /429/);
      assert.match(answers[3], /from this network/);
      assert.ok(!/account/i.test(answers[3]), 'and names no account');
      const sent = await sql(tight, 'SELECT COUNT(*) AS n FROM email_outbox');
      assert.strictEqual(Number(sent[0].n), 2, 'and only the allowed two were sent');
    } finally {
      await stopServer(low);
    }
  });

  await t.test('the purge takes old rows and nothing else', async () => {
    const reset = require('../src/password-reset');
    const before = await sql(cfg, 'SELECT COUNT(*) AS n FROM password_resets');
    const users = await sql(cfg, 'SELECT COUNT(*) AS n FROM users');
    const sessions = await sql(cfg, 'SELECT COUNT(*) AS n FROM auth_sessions');

    await sql(cfg, `UPDATE password_resets SET created_at = DATE_SUB(NOW(), INTERVAL 30 DAY)
      WHERE user_id = '${who.lee}'`);
    const old = Number((await sql(cfg,
      `SELECT COUNT(*) AS n FROM password_resets WHERE user_id = '${who.lee}'`))[0].n);
    assert.ok(old > 0, 'there is something old to purge');

    /* RUN THROUGH THE MODULE, which is what the sweep calls. A test that ran its
       own DELETE would prove nothing about the thing that ships — and that is
       what the first version of this did by accident: the shim it handed over
       threw, the catch swallowed it, and the case went on to assert that rows
       had gone when nothing had run.
     *
     * A test process may not require src/db (it would open a second pool
     * against the suite's database), so the shim is the smallest object
     * purge() actually uses: one query() returning { rows, result }. The
     * statement carries no placeholders, which is why this is enough. */
    const shim = { query: async (text) => {
      const out = await sql(cfg, text);
      return { rows: Array.isArray(out) ? out : [], result: out };
    } };
    const n = await reset.purge(shim);
    assert.ok(n >= old, `purged at least the ${old} old row(s): ${n}`);

    const left = await sql(cfg, 'SELECT COUNT(*) AS n FROM password_resets');
    assert.ok(Number(left[0].n) < Number(before[0].n), 'rows went');
    /* AND THE RECENT ONES STAYED, which is the half this case was missing: a
       purge with no age condition passes "rows went" and "users untouched"
       perfectly well while deleting everything. */
    assert.ok(Number(left[0].n) > 0, 'rows younger than the window survived');
    const young = await sql(cfg,
      `SELECT COUNT(*) AS n FROM password_resets
        WHERE created_at >= DATE_SUB(NOW(), INTERVAL ${reset.PURGE_AFTER_DAYS} DAY)`);
    assert.strictEqual(Number(young[0].n), Number(left[0].n),
      'everything left is inside the window, and everything inside it is left');
    assert.strictEqual((await sql(cfg, 'SELECT COUNT(*) AS n FROM users'))[0].n, users[0].n,
      'and users are untouched');
    assert.strictEqual((await sql(cfg, 'SELECT COUNT(*) AS n FROM auth_sessions'))[0].n,
      sessions[0].n, 'and so are sessions');
  });
});
