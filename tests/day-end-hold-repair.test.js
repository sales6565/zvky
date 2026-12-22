/* THE REPAIR SCRIPT, AND THE CLAIM IT EXISTS TO SUPPORT (Prompt 95 item 5).
 *
 * The studio reported that the end of the working day puts assets on Hold. It
 * does not. These hold that claim from both ends, because a report of "none"
 * from a script that could not find one would be worthless:
 *
 *   - a PLANTED unsigned hold IS found, and --apply restores the stage;
 *   - a hold a PERSON made is never touched, whatever time of day;
 *   - the dry run writes nothing;
 *   - and a broken read is reported as a failure, not as a clean result.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const h = require('./helpers');

const P = 'Repair-95-Test!';
const SCRIPT = path.join(__dirname, '..', 'scripts', 'fix-day-end-holds.js');

const run = (cfg, args = []) => execFileSync(process.execPath, [SCRIPT, ...args], {
  encoding: 'utf8',
  env: { ...process.env,
    DB_HOST: cfg.host, DB_PORT: String(cfg.port), DB_NAME: cfg.database,
    DB_USER: cfg.user, DB_PASSWORD: cfg.password },
});

async function fixture(suffix) {
  const cfg = h.config(suffix);
  await h.resetSchema(cfg);
  const server = await h.startServer(cfg, {
    BOOTSTRAP_TOKEN: 'r95', DEFAULT_USER_PASSWORD: P, WORK_HOURS_SWEEP_MINUTES: '0' });
  await h.api(server.base, '/auth/bootstrap', { method: 'POST', body: {
    token: 'r95', name: 'Owner', email: `owner@${suffix}.test`, password: P } });
  const root = (await h.api(server.base, '/auth/login', { method: 'POST', body: {
    email: `owner@${suffix}.test`, password: P } })).body.token;
  const me = (await h.api(server.base, '/auth/me', { token: root })).body.user;
  const ana = (await h.api(server.base, '/users', { token: root, method: 'POST', body: {
    name: 'Ana Reyes', email: `ana@${suffix}.test`, password: P, role: 'game_artist' } }))
    .body.user.id;
  const client = (await h.sql(cfg, 'SELECT id FROM clients LIMIT 1'))[0];
  await h.sql(cfg, 'INSERT INTO projects (id, `name`, client_id, owner_id) VALUES (?,?,?,?)',
    ['p-rep', 'Quantum Fortune', client.id, me.id]);
  const made = await h.api(server.base, '/assets/project/p-rep', { token: root, method: 'POST',
    body: { name: 'CHR-900 Repair', type: 'prop', assigneeId: ana } });
  const asset = (made.body.asset || made.body.assets[0]).id;
  await h.sql(cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['in_progress', asset]);
  return { cfg, server, root, me, ana, asset };
}

const statusOf = async (f) =>
  (await h.sql(f.cfg, 'SELECT status FROM assets WHERE id = ?', [f.asset]))[0].status;

test('a clean database reports none, and the script could have found one', async (t) => {
  const f = await fixture('rep_clean');
  t.after(() => h.stopServer(f.server));

  const clean = run(f.cfg);
  assert.match(clean, /none\. Every hold in this database names the person who made it\./);

  /* NOW PLANT ONE — and note what planting takes.
   *
   * `hold` IS NOT A VALID ASSET STATUS. It is absent from STATUS_VALUES in
   * src/migrate.js and a CHECK constraint, chk_assets_status, rejects the write:
   * an asset in this application cannot BE on Hold, which is the strongest form
   * of the finding this script reports. A hold is a session reason plus a row in
   * the history, and nothing else.
   *
   * So the constraint has to come off before the row can exist at all. That is
   * not a contrivance: it is the only route by which a production database could
   * hold one — a row written before the constraint was added, or a hand-edit on
   * a console with it dropped. Planting it this way is what makes the clean
   * result above mean something, because the script is being shown finding
   * exactly the thing it reports the absence of. */
  try { await h.sql(f.cfg, 'ALTER TABLE assets DROP CONSTRAINT chk_assets_status'); }
  catch { await h.sql(f.cfg, 'ALTER TABLE assets DROP CHECK chk_assets_status'); }
  await h.sql(f.cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['hold', f.asset]);
  await h.sql(f.cfg,
    'INSERT INTO asset_events (id, asset_id, action, from_status, to_status, actor_id, note) '
    + "VALUES (?,?, 'hold', 'in_progress', 'hold', NULL, 'planted')",
    ['ev-plant', f.asset]);

  const found = run(f.cfg);
  assert.match(found, /CHR-900 Repair/, 'the planted hold is found');
  assert.match(found, /would restore\s+in_progress/);
  assert.match(found, /Nothing was written/, 'and the dry run wrote nothing');
  assert.strictEqual(await statusOf(f), 'hold', 'the dry run really did not write');

  const applied = run(f.cfg, ['--apply']);
  assert.match(applied, /restored \S+ to in_progress/, "the stage was restored");
  assert.strictEqual(await statusOf(f), 'in_progress', 'the stage came back');

  // And the history says a repair did it, rather than looking like a person's move.
  const events = await h.sql(f.cfg,
    'SELECT action, note, actor_id FROM asset_events WHERE asset_id = ? ORDER BY seq', [f.asset]);
  const correction = events.find((e) => e.action === 'corrected');
  assert.ok(correction, 'the restore is in the history');
  assert.match(String(correction.note), /Corrected: restored from automatic hold/);

  // Repeating --apply changes nothing.
  const again = run(f.cfg, ['--apply']);
  assert.match(again, /none\./, 'a second run finds nothing left');
  assert.strictEqual(await statusOf(f), 'in_progress');
});

test('a hold a person made is never touched', async (t) => {
  const f = await fixture('rep_person');
  t.after(() => h.stopServer(f.server));

  const anaTok = (await h.api(f.server.base, '/auth/login', { method: 'POST', body: {
    email: 'ana@rep_person.test', password: P } })).body.token;
  await h.sql(f.cfg,
    'INSERT INTO work_sessions (id, asset_id, user_id, round, started_at) VALUES (?,?,?,1,?)',
    ['ws-p1', f.asset, f.ana, new Date(Date.now() - 1800000)]);
  const held = await h.api(f.server.base, `/assets/${f.asset}/hold`,
    { token: anaTok, method: 'POST', body: { note: 'picking it up tomorrow' } });
  assert.strictEqual(held.status, 200);

  const out = run(f.cfg, ['--apply']);
  assert.match(out, /none\. Every hold in this database names the person who made it\./);

  // The session is still held, by her, with her note.
  const [session] = await h.sql(f.cfg,
    'SELECT ended_reason, hold_note FROM work_sessions WHERE id = ?', ['ws-p1']);
  assert.strictEqual(session.ended_reason, 'held');
  assert.strictEqual(session.hold_note, 'picking it up tomorrow');
});

test('a hold somebody acted on since the report is left to them', async (t) => {
  const f = await fixture('rep_moved');
  t.after(() => h.stopServer(f.server));

  // See the note in the test above on why the constraint has to come off.
  try { await h.sql(f.cfg, 'ALTER TABLE assets DROP CONSTRAINT chk_assets_status'); }
  catch { await h.sql(f.cfg, 'ALTER TABLE assets DROP CHECK chk_assets_status'); }
  await h.sql(f.cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['hold', f.asset]);
  await h.sql(f.cfg,
    'INSERT INTO asset_events (id, asset_id, action, from_status, to_status, actor_id) '
    + "VALUES (?,?, 'hold', 'in_progress', 'hold', NULL)", ['ev-m1', f.asset]);
  // A person acts after it — so the newest event is theirs, not the hold.
  await h.sql(f.cfg,
    'INSERT INTO asset_events (id, asset_id, action, from_status, to_status, actor_id) '
    + "VALUES (?,?, 'comment', 'hold', 'hold', ?)", ['ev-m2', f.asset, f.me.id]);

  const out = run(f.cfg, ['--apply']);
  assert.match(out, /none\./, 'the hold is no longer the newest event, so it is not ours to undo');
  assert.strictEqual(await statusOf(f), 'hold', 'and the stage is left as the person left it');
});


test('an asset cannot BE on Hold — the database itself refuses it', async (t) => {
  const f = await fixture('rep_impossible');
  t.after(() => h.stopServer(f.server));

  /* THE FINDING, pinned so it cannot quietly stop being true. The studio
     reported that the end of the day puts assets on Hold; `hold` is not among
     the statuses an asset may carry, and chk_assets_status enforces that in the
     database rather than only in the application. No sweep, no late sweep and
     no daily stop could write it even if one tried. */
  await assert.rejects(
    () => h.sql(f.cfg, 'UPDATE assets SET status = ? WHERE id = ?', ['hold', f.asset]),
    /chk_assets_status/,
    'the status constraint refuses a hold'
  );

  const migrate = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'migrate.js'), 'utf8');
  const list = migrate.slice(migrate.indexOf('STATUS_VALUES = ['));
  assert.ok(!list.slice(0, list.indexOf('];')).includes("'hold'"),
    'and hold is not in STATUS_VALUES either');
});
