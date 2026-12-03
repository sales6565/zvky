/* SETTINGS -> EMAIL -> PEOPLE WHO NEVER RECEIVE EMAIL, IN A REAL BROWSER.
 *
 * ===========================================================================
 * WHY THIS IS NOT COVERED BY THE ROUTE SUITE.
 *
 * tests/email-suppression.test.js proves the rule holds at the chokepoint. It
 * cannot prove that anybody can see or change it: a block whose container id
 * does not match, a renderer never called, a save button wired to nothing —
 * every one of those leaves a working rule and a screen that cannot touch it,
 * and the owner discovers the switch does nothing at the worst moment.
 *
 * So this drives the real screen: read what it says is covered, tick a
 * designation, save it, and prove the NEXT message honours what was ticked.
 * That last step is the point of the whole file — a Settings screen that saves
 * to a table nothing reads would pass every assertion about its own markup.
 *
 * NO NATIVE DIALOGS: the desktop web view has none.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { config, resetSchema, startServer, stopServer, api } = require('./helpers');

const ROOT = path.join(__dirname, '..');
let chromium = null;
try { chromium = require('playwright-core').chromium; } catch { chromium = null; }
const CANDIDATES = [process.env.CHROMIUM_PATH, '/opt/pw-browsers/chromium', '/usr/bin/chromium'].filter(Boolean);
const EXECUTABLE = CANDIDATES.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || null;
const SKIP = !process.env.TEST_DB_NAME ? 'Set TEST_DB_NAME to run integration tests.'
  : (!chromium ? 'playwright-core is not installed — run `npm install`.'
    : (!EXECUTABLE ? `No Chromium found. Looked in: ${CANDIDATES.join(', ')}.` : false));

const cfg = config('suppressbrowser');
const PASSWORD = 'Browser-Only-Pw-76!x';
const MD = 'managing_director_ceo';
const VP = 'vice_president_global_operations_business_development';

test('Settings → Email → people who never receive email, in a browser', { skip: SKIP }, async (t) => {
  let server; let browser; let page; let origin;
  const token = {};
  const natives = [];
  const errors = [];

  /* What actually goes out, asked of the server rather than of the screen. */
  const sendTo = (address) => {
    const out = execFileSync(process.execPath, ['-e', `
      const db = require('./src/db');
      (async () => {
        await require('./src/reference-data').load(db);
        await require('./src/email-config').load(db);
        const transport = require('./src/email-transport');
        const reached = [];
        transport.send = async (d, m) => { reached.push(m.to); return { ok: true, id: 'x' }; };
        const outbox = require('./src/email-outbox');
        await db.query("DELETE FROM email_outbox");
        await outbox.enqueue(db, { to: ${JSON.stringify(address)}, subject: 's', text: 't' });
        await outbox.drain(db, { limit: 10 });
        console.log(JSON.stringify({ reached }));
        await db.end();
      })();`], {
      cwd: ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        DB_HOST: cfg.host, DB_PORT: String(cfg.port), DB_NAME: cfg.database,
        DB_USER: cfg.user, DB_PASSWORD: cfg.password, DATABASE_URL: '',
        JWT_SECRET: 'suppression-browser-suite-not-used-outside-the-tests',
        EMAIL_SWEEP_MS: '0', BACKUP_TICK_MINUTES: '0',
      },
    });
    const line = out.trim().split('\n').filter((l) => l.startsWith('{')).pop();
    return JSON.parse(line).reached;
  };

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'sup76b', EMAIL_SWEEP_MS: '0' });
    origin = server.base.replace(/\/api$/, '');
    await api(server.base, '/auth/bootstrap', { method: 'POST', body: {
      token: 'sup76b', name: 'Owner', email: 'owner@supb.test', password: PASSWORD } });
    const login = async (email) => (await api(server.base, '/auth/login',
      { method: 'POST', body: { email, password: PASSWORD } })).body.token;
    token.owner = await login('owner@supb.test');

    for (const [name, email, role] of [
      ['A Director', 'md@supb.test', MD],
      ['A Producer', 'prod@supb.test', 'senior_producer'],
    ]) {
      const made = await api(server.base, '/users', { method: 'POST', token: token.owner,
        body: { name, email, role, password: PASSWORD } });
      assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    }
    token.prod = await login('prod@supb.test');

    /* Email on, or the enqueue path short-circuits — see the note in the
       sibling suite. Nothing reaches a mail server: the transport is replaced
       in every child process above. */
    await api(server.base, '/email-config', { method: 'PUT', token: token.owner, body: {
      enabled: true, host: 'mail.supb.test', port: 587, encryption: 'tls',
      fromAddress: 'forge@supb.test', fromName: 'Forge' } }).catch(() => {});

    browser = await chromium.launch({ executablePath: EXECUTABLE, args: ['--no-sandbox'] });
  });

  t.after(async () => {
    if (browser) await browser.close().catch(() => {});
    if (server) stopServer(server);
  });

  const openAs = async (who) => {
    const fresh = await browser.newPage({ viewport: { width: 1400, height: 1100 } });
    fresh.on('pageerror', (e) => errors.push(e.message));
    fresh.on('dialog', async (d) => { natives.push(d.type()); await d.dismiss(); });
    await fresh.addInitScript(() => {
      for (const n of ['alert', 'confirm', 'prompt']) {
        window[n] = () => { throw new Error(`native ${n}()`); };
      }
    });
    await fresh.goto(origin);
    await fresh.evaluate(([t2]) => localStorage.setItem('zvky_token', t2), [token[who]]);
    await fresh.goto(origin);
    await fresh.waitForSelector('#app', { timeout: 30000 });
    await fresh.evaluate(() => fetch('/api/auth/tour-seen', { method: 'POST',
      headers: { Authorization: `Bearer ${localStorage.getItem('zvky_token')}` } })).catch(() => {});
    await fresh.addStyleTag({ content: '.tour-veil{display:none !important;pointer-events:none !important;}' });
    return fresh;
  };

  await t.test('the block is registered, contained and rendered', () => {
    /* The three things a Settings block needs, as source — a missing one is
       invisible at runtime, the screen simply has less on it. This block lives
       inside the existing Email section rather than being its own accordion
       entry, so what is pinned is the renderer and the call, not a registry
       row. */
    const page2 = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    assert.match(page2, /function suppressionBlock\(sup\)\{/, 'the renderer is missing');
    assert.match(page2, /\$\{suppressionBlock\(d\.suppression\)\}/,
      'the block is never placed inside the email section');
    assert.match(page2, /function wireSuppression\(\)\{/, 'nothing wires the controls');
    assert.match(page2, /wireSuppression\(\);/, 'wireSuppression is never called');
  });

  await t.test('a designation without the key sees none of it', async () => {
    const theirs = await openAs('prod');
    try {
      const reachable = await theirs.evaluate(() => (typeof canOpenSettings === 'function'
        ? canOpenSettings() : null));
      if (reachable) {
        await theirs.evaluate(() => setTab('settings'));
        await theirs.waitForTimeout(500);
      }
      assert.strictEqual(await theirs.$('#supBlock'), null,
        'the block must not exist for somebody without settings.email_delivery');
      const text = await theirs.evaluate(() => document.body.innerText);
      assert.ok(!/never receive email/i.test(text));
    } finally { await theirs.close(); }
  });

  await t.test('the owner sees the switch, the covered designations and the counts', async () => {
    page = await openAs('owner');
    await page.evaluate(() => setTab('settings'));
    await page.waitForSelector('#emailDeliverySection', { timeout: 20000 });
    await page.evaluate(() => openSettingsSection('Email (Gmail)'));
    await page.waitForSelector('#supBlock', { state: 'visible', timeout: 10000 });

    assert.strictEqual(await page.isChecked('#sup_top'), true, 'the rule ships ON');

    /* THE READ-ONLY LIST MATCHES THE DATA. The owner has to be able to see
       exactly who "top of hierarchy" means on their own studio's roles. */
    const chips = await page.evaluate(() =>
      [...document.querySelectorAll('#supBlock .sup-chip.rule')].map((c) => c.textContent.trim()).sort());
    assert.deepStrictEqual(chips, [
      'Managing Director & CEO',
      'Vice President - Global Operations & Business Development',
    ]);

    const counts = (await page.textContent('#supBlock .sup-counts')).replace(/\s+/g, ' ');
    assert.match(counts, /1 person covered right now/, 'one Managing Director exists in this fixture');

    /* THE SUPER ADMIN NOTE, because it surprises people and the screen is
       where it has to be said. */
    /* WHITESPACE FLATTENED FIRST. The markup wraps these sentences across
       lines, so a regex written as one line matches the source and not the
       rendered text — which is what this is reading. */
    const body = (await page.textContent('#supBlock')).replace(/\s+/g, ' ');
    assert.match(body, /Super Admin is not part of the top of the hierarchy/);

    /* AND THE PROMISE ABOUT IN-APP NOTICES, said where somebody switching this
       on will read it. */
    assert.match(body, /in-app notifications carry on exactly as before/i);
  });

  await t.test('ticking a designation changes what the next message does', async () => {
    /* BEFORE. The producer's mail goes out. */
    assert.deepStrictEqual(sendTo('prod@supb.test'), ['prod@supb.test']);

    await page.evaluate(() => {
      const row = [...document.querySelectorAll('#supBlock [data-sup-row]')]
        .find((r) => r.dataset.label === 'senior producer');
      row.querySelector('input').click();
    });
    await page.click('#sup_save');
    await page.waitForFunction(() => {
      const el = document.getElementById('toast');
      return el && /Saved/.test(el.textContent);
    }, { timeout: 15000 });

    /* AFTER. The very next message, with no restart and nothing cleared. */
    assert.deepStrictEqual(sendTo('prod@supb.test'), [],
      'the designation ticked on the screen did not reach the send path');
    /* AND NOBODY ELSE MOVED. */
    assert.deepStrictEqual(sendTo('owner@supb.test'), ['owner@supb.test']);
  });

  await t.test('unticking it puts the mail back', async () => {
    await page.waitForSelector('#supBlock', { state: 'visible', timeout: 10000 });
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('#supBlock [data-sup-row]')]
        .find((r) => r.dataset.label === 'senior producer');
      row.querySelector('input').click();
    });
    await page.click('#sup_save');
    await page.waitForFunction(() => {
      const el = document.getElementById('toast');
      return el && /Saved/.test(el.textContent);
    }, { timeout: 15000 });
    assert.deepStrictEqual(sendTo('prod@supb.test'), ['prod@supb.test'],
      'the rule must let go as promptly as it takes hold');
  });

  await t.test('switching the rule off stops covering the directors', async () => {
    await page.waitForSelector('#supBlock', { state: 'visible', timeout: 10000 });
    assert.deepStrictEqual(sendTo('md@supb.test'), [], 'covered while the rule is on');

    await page.uncheck('#sup_top');
    /* THE EXPLICIT LIST STILL HOLDS THEM, which is why this is not yet a send.
       The seeded list carries both designations by id, so turning the switch
       off alone changes nothing — which is the point of having two halves, and
       is what the next step proves. */
    await page.evaluate(() => {
      for (const box of document.querySelectorAll('#supBlock [data-sup-id]')) {
        if (box.checked) box.click();
      }
    });
    await page.click('#sup_save');
    await page.waitForFunction(() => {
      const el = document.getElementById('toast');
      return el && /Saved/.test(el.textContent);
    }, { timeout: 15000 });

    assert.deepStrictEqual(sendTo('md@supb.test'), ['md@supb.test'],
      'with both halves off the Managing Director receives mail again');

    /* Back on, and covered again. */
    await page.waitForSelector('#supBlock', { state: 'visible', timeout: 10000 });
    await page.check('#sup_top');
    await page.click('#sup_save');
    await page.waitForFunction(() => {
      const el = document.getElementById('toast');
      return el && /Saved/.test(el.textContent);
    }, { timeout: 15000 });
    assert.deepStrictEqual(sendTo('md@supb.test'), []);
  });

  await t.test('the change is in the Activity Log, with names and no secrets', async () => {
    const log = await api(server.base, '/activity?limit=100', { token: token.owner });
    assert.strictEqual(log.status, 200);
    const rows = log.body.entries || [];
    const mine = rows.filter((r) => r.action === 'email.suppression');
    assert.ok(mine.length >= 3, `expected an entry per save, saw ${mine.length}`);
    const text = JSON.stringify(mine);
    /* NAMES, NOT IDS: an id in an activity log is a line nobody can read a
       year later. Asked of the CHANGES alone — every log row carries ids of
       its own (the entry, the actor), and those are the log's business. */
    assert.match(text, /Managing Director & CEO|Senior Producer/);
    const changes = JSON.stringify(mine.map((r) => r.changes || {}));
    assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/.test(changes),
      `a role id reached the audit entry's changes: ${changes.slice(0, 200)}`);
    assert.ok(!text.includes(PASSWORD), 'and no credentials');
  });

  await t.test('no native dialog, and the page logged no errors', async () => {
    assert.deepStrictEqual(natives, []);
    assert.deepStrictEqual(errors, []);
    await page.close();
  });
});
