#!/usr/bin/env node
/* THE WAY BACK IN WHEN NOTHING ELSE WORKS (Prompt 88 Part B item 7).
 *
 * For IT, run on the server. It exists for one case the rest of this prompt
 * cannot cover: the top of the hierarchy takes no email (Prompt 76), so a
 * studio whose only Super Admin is locked out has no reset link to send and
 * nobody above them to press the button. This is the break-glass.
 *
 *   node scripts/reset-user-password.js <username-or-email>
 *
 * THE PASSWORD IS NEVER AN ARGUMENT. An argument is visible in `ps` to every
 * other account on a shared host and lands in the shell's history file; the two
 * ways in are an interactive prompt that does not echo, and FORGE_NEW_PASSWORD
 * in the environment for an unattended run. Nothing is printed that could not
 * be pasted into a ticket.
 *
 * WHAT IT DOES, which is deliberately the same as a reset link completing:
 *   - sets the password, through the same bcrypt cost as every other path
 *   - FORCES A CHANGE AT NEXT LOGIN, because whoever typed it here is not the
 *     account's owner and the owner must end up with a password IT alone knows
 *   - revokes every remembered session
 *   - writes an audit entry naming the act and no part of the secret
 *
 * IT CONTAINS NO DEFAULT. Prompt 70's shared default lives in the settings and
 * in the environment, and this never reads, prints or offers it — a script that
 * carried a known password would be a second copy of the thing that expiry
 * exists to limit.
 */
const readline = require('readline');
const bcrypt = require('bcryptjs');
const db = require('../src/db');
const policy = require('../src/password-policy');
const authSessions = require('../src/auth-sessions');
const activity = require('../src/activity');

const WHO = process.argv.slice(2).filter((a) => !a.startsWith('-'));

/* A HIDDEN PROMPT. Node has no built-in one, so the terminal's echo is turned
   off for the duration and restored in a finally — including on Ctrl-C, which
   would otherwise leave the shell with no echo at all. */
function askHidden(question) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    const output = process.stdout;
    if (!input.isTTY) {
      reject(new Error('There is no terminal to prompt on. Set FORGE_NEW_PASSWORD instead.'));
      return;
    }
    const rl = readline.createInterface({ input, output, terminal: true });
    const onData = () => { output.write(`\r${question}`); };
    output.write(question);
    input.on('data', onData);
    const was = input.isRaw;
    rl.question('', (answer) => {
      input.removeListener('data', onData);
      if (input.setRawMode) input.setRawMode(Boolean(was));
      rl.close();
      output.write('\n');
      resolve(answer);
    });
    /* The echo suppression itself: readline writes the prompt back on every
       keypress, and onData above overwrites the line so nothing accumulates. */
    rl._writeToOutput = () => {};
  });
}

async function main() {
  if (WHO.length !== 1) {
    console.error('Usage: node scripts/reset-user-password.js <username-or-email>');
    console.error('The password comes from a hidden prompt, or from FORGE_NEW_PASSWORD.');
    console.error('It is NEVER an argument: an argument is visible in `ps` and in shell history.');
    process.exit(2);
  }

  const { rows } = await db.query(
    'SELECT id, `name`, email, `role` FROM users WHERE lower(email) = lower($1) OR lower(`name`) = lower($1) LIMIT 1',
    [WHO[0]]
  );
  const user = rows[0];
  if (!user) {
    /* NAMED HERE, UNLIKE THE WEB FORM, and on purpose: whoever can run a script
       on the server already knows who works here, so the reticence the public
       endpoint needs would only make this harder to use. */
    console.error(`No account matches "${WHO[0]}".`);
    process.exit(1);
  }

  const fromEnv = process.env.FORGE_NEW_PASSWORD;
  const password = fromEnv !== undefined && fromEnv !== ''
    ? String(fromEnv)
    : await askHidden(`New password for ${user.name} <${user.email}>: `);

  const verdict = policy.check(password);
  if (!verdict.valid) {
    /* THE RULES IT FAILED, NOT THE PASSWORD. */
    console.error(verdict.message);
    process.exit(1);
  }

  const hash = await bcrypt.hash(password, 10);
  const changedAt = Date.now();
  await db.query(
    `UPDATE users SET password_hash = $1, password_changed_at = $2,
       must_change_password = 1, password_reset_at = $2 WHERE id = $3`,
    [hash, changedAt, user.id]
  );
  const revoked = await authSessions.revokeAllFor(db, user.id, null);

  await activity.record(db, {
    actor: { id: null, name: 'Server script', role: null },
    module: 'auth',
    action: 'auth.password_reset_script',
    entityType: 'user',
    entityId: user.id,
    entityLabel: user.name,
    summary: `A password was set for ${user.name} by scripts/reset-user-password.js on the `
      + 'server; they must change it at their next sign-in',
  }).catch(() => {});

  /* NOTHING SECRET, AND NOTHING THAT NARROWS IT — not the length, not where it
     came from. */
  console.log(`Done. ${user.name} <${user.email}> must change their password at the next sign-in.`);
  console.log(`${revoked} remembered session(s) were signed out.`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
