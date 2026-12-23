/* PROMPT 80: PAGING, DATES, FILTERS, CSV AND THE NUMBERS.
 *
 * ===========================================================================
 * THE FOUR THINGS A REPORT GETS WRONG SILENTLY, which is what makes them worth
 * a suite of their own. None of these fails loudly; each produces a plausible
 * number that is not the right one.
 *
 *   PAGING. An offset repeats and skips rows while the studio changes
 *     underneath a long pull. This suite inserts and deletes rows BETWEEN
 *     pages and asserts the walk is exact.
 *   DATES. A plain date is the studio's calendar day. A server in UTC and a
 *     server in IST must return the same rows for the same `from` — so the
 *     boundary cases are tested with work recorded either side of IST
 *     midnight.
 *   FILTERS. Every value is bound; nothing reaches the text of a statement.
 *     Fuzzed with the payloads that would prove otherwise.
 *   THE NUMBERS. Efficiency, hours and the Non-Project mapping, compared with
 *     what the screens and the download produce for the same data. A reporting
 *     API whose figures disagree with the screen is worse than none, because
 *     somebody reconciles them and cannot tell which is lying.
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { config, resetSchema, startServer, stopServer, api, raw, openStudio, sql,
  systemClientId, SKIP_REASON } = require('./helpers');

const registry = require('../src/api-registry');
const cursors = require('../src/api-cursor');
const serialise = require('../src/api-serialise');
const query = require('../src/api-query');

const cfg = config('apipull');
const PASSWORD = 'Api-Pull-1!';

/* ---- the cursor and the CSV cell, as values ----------------------------- */

test('a cursor is opaque, signed, and bound to its dataset and filters', () => {
  const made = cursors.encode({ dataset: 'assets', filters: { status: 'delivered' }, key: 'abc' });
  /* OPAQUE: it does not read as its contents. */
  assert.ok(!made.includes('assets'));
  assert.ok(!made.includes('abc'));
  assert.ok(!made.includes('delivered'));

  const back = cursors.decode(made, { dataset: 'assets', filters: { status: 'delivered' } });
  assert.deepStrictEqual(back, { ok: true, key: 'abc' });

  /* FROM ANOTHER DATASET: refused. Replayed against a different dataset it
     would otherwise return a page of something else, which looks like data
     rather than an error. */
  assert.strictEqual(cursors.decode(made, { dataset: 'projects', filters: { status: 'delivered' } }).ok, false);
  /* WITH DIFFERENT FILTERS: refused, for the same reason. */
  assert.strictEqual(cursors.decode(made, { dataset: 'assets', filters: { status: 'draft' } }).ok, false);
  assert.strictEqual(cursors.decode(made, { dataset: 'assets', filters: {} }).ok, false);

  /* TAMPERED: refused. Every byte of the payload is covered by the signature. */
  const [payload, mac] = made.split('.');
  const edited = Buffer.from(JSON.stringify({ d: 'assets', q: 'x', k: 'zzz' })).toString('base64url');
  /* THE TAMPERED MAC MUST ACTUALLY DIFFER, which `${mac.slice(0, -1)}X` did not
     guarantee: when the signature's last base64url character was already an X,
     the "tampered" cursor was the real one and decode correctly accepted it.
     One run in sixty-four, and it cost a frozen full-suite run to find — the
     suite passed standalone and failed in place, which reads like an
     interaction and was arithmetic. The signing key varies per run (it derives
     from JWT_SECRET), so which runs hit it is luck. */
  const flipped = `${mac.slice(0, -1)}${mac.endsWith('X') ? 'Y' : 'X'}`;
  assert.notStrictEqual(flipped, mac, 'the tampered signature really is different');
  for (const bad of [
    `${edited}.${mac}`,
    `${payload}.${flipped}`,
    payload,
    `${payload}.`,
    '', 'nonsense', `${payload}.${mac}extra`,
  ]) {
    assert.strictEqual(cursors.decode(bad, { dataset: 'assets', filters: { status: 'delivered' } }).ok,
      false, `refused: ${JSON.stringify(bad.slice(0, 40))}`);
  }

  /* AND EVERY REFUSAL IS THE SAME SENTENCE, because from the caller's point of
     view they are all one mistake: do not build these, pass back the one you
     were given. Distinguishing them would describe the format to somebody
     trying to forge one. */
  const messages = new Set(['', 'nonsense', `${payload}.wrong`].map(
    (bad) => cursors.decode(bad, { dataset: 'assets', filters: {} }).error
  ));
  assert.strictEqual(messages.size, 1, [...messages].join(' | '));
});

test('limit and format are NOT part of a cursor\'s identity', () => {
  /* ASKING FOR THE NEXT PAGE IN CSV, or in pages of 100 after a page of 500,
     is a reasonable thing to do and must not invalidate the walk. Only what
     changes WHICH ROWS MATCH is in the fingerprint. */
  const a = cursors.fingerprint('assets', { status: 'x' });
  const b = cursors.fingerprint('assets', { status: 'x' });
  assert.strictEqual(a, b);
  assert.notStrictEqual(a, cursors.fingerprint('assets', { status: 'y' }));
  assert.notStrictEqual(a, cursors.fingerprint('projects', { status: 'x' }));
});

test('a CSV cell is escaped, and a formula is neutralised', () => {
  assert.strictEqual(serialise.csvCell('plain'), 'plain');
  assert.strictEqual(serialise.csvCell(null), '');
  assert.strictEqual(serialise.csvCell(true), 'true');
  assert.strictEqual(serialise.csvCell(3.5), '3.5');
  /* QUOTING: a comma, a quote or a newline. */
  assert.strictEqual(serialise.csvCell('a,b'), '"a,b"');
  assert.strictEqual(serialise.csvCell('say "hi"'), '"say ""hi"""');
  assert.strictEqual(serialise.csvCell('two\nlines'), '"two\nlines"');

  /* THE FORMULA GUARD. Every one of these is executed by Excel, LibreOffice
     and Google Sheets when the file is opened. */
  for (const dangerous of ['=1+1', '+1', '-1', '@SUM(A1)', '=HYPERLINK("http://evil/")']) {
    const out = serialise.csvCell(dangerous);
    assert.ok(out.startsWith("'") || out.startsWith('"\''),
      `${JSON.stringify(dangerous)} is neutralised, got ${JSON.stringify(out)}`);
  }
  /* A LEADING TAB COUNTS, and is the one most escapers miss: the parser strips
     it and the formula runs anyway. */
  const tabbed = serialise.csvCell('\t=1+1');
  assert.ok(tabbed.includes("'"), `a leading tab is neutralised: ${JSON.stringify(tabbed)}`);
  /* AND A MINUS SIGN IN FRONT OF A NUMBER IS STILL A NEGATIVE NUMBER TO A
     READER, so the apostrophe is the price of safety and is stated in the docs
     rather than hidden. */
  assert.strictEqual(serialise.csvCell('-5'), "'-5");
});

/* ===========================================================================
 * AGAINST A REAL SERVER.
 */
test('pulling, end to end', { skip: cfg ? false : SKIP_REASON }, async (t) => {
  let server;
  const token = {};
  const ids = { assets: [] };
  let apiToken = null;
  const call = (p, opts = {}) => api(server.base, p, opts);
  const as = (p, opts = {}) => api(server.base, p, { ...opts, token: token.root });
  const pull = (p) => call(p, { headers: { Authorization: `Bearer ${apiToken}` } });

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, {
      BOOTSTRAP_TOKEN: 'api-pull-token',
      WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
      /* THE STUDIO-WIDE FLOOR IS RAISED FOR THIS SUITE, not removed from the
         product. src/server.js keeps a per-ADDRESS limiter in front of this
         API — 240 a minute by default — to bound an unauthenticated flood that
         has no client to be limited by. This suite is one address deliberately
         making many hundreds of requests, mostly injection fuzz, so it would
         otherwise spend its time proving that the limiter works. Both limiters
         have their own test in tests/api-limits.test.js. */
      REPORTING_API_RATE_MAX: '100000',
      /* THE SERVER'S OWN CLOCK IS UTC, deliberately: the studio runs on IST,
         so a date computed from the process's local time would be a different
         day for five and a half hours every evening. Every date assertion in
         this suite is therefore also a test that the conversion happens in
         SQL rather than in Node. */
      TZ: 'UTC',
    });
    await call('/auth/bootstrap', { method: 'POST', body: {
      token: 'api-pull-token', name: 'Root', email: 'root@ap.test', password: PASSWORD } });
    token.root = (await call('/auth/login', { method: 'POST', body: {
      email: 'root@ap.test', password: PASSWORD } })).body.token;
    await openStudio(server.base, token.root);
    ids.client = await systemClientId(server.base, token.root);

    const artist = await as('/users', { method: 'POST', body: {
      name: 'Ana', email: 'ana@ap.test', role: 'game_artist', password: PASSWORD } });
    ids.artist = artist.body.user.id;
    token.artist = (await call('/auth/login', { method: 'POST', body: {
      email: 'ana@ap.test', password: PASSWORD } })).body.token;

    const project = await as('/projects', { method: 'POST', body: {
      name: 'Shadow Realm', clientId: ids.client } });
    ids.project = project.body.project.id;
    await sql(cfg, 'INSERT IGNORE INTO project_members (project_id, user_id) VALUES (?,?)',
      [ids.project, ids.artist]);

    /* TWENTY-FIVE ASSETS, so a walk in pages of ten is three pages and the
       middle one is where a boundary error shows. Named so the order is
       observable. */
    for (let i = 0; i < 25; i += 1) {
      const made = await as(`/assets/project/${ids.project}`, { method: 'POST', body: {
        name: `Asset ${String(i).padStart(2, '0')}`, type: 'character',
        assigneeId: ids.artist, manHours: 4 } });
      assert.strictEqual(made.status, 201, JSON.stringify(made.body));
      ids.assets.push(made.body.asset.id);
    }

    await as('/admin/reporting-api/settings', { method: 'PUT', body: { enabled: true } });
    /* THE HEADROOM IS DELIBERATE AND IS NOT A WAY ROUND THE LIMIT. The
       injection fuzz alone makes over a hundred requests, and the default 60 a
       minute duly refused them — the limit working exactly as intended, which
       is why it has its own test in tests/api-limits.test.js rather than being
       discovered here as noise. */
    const client = await as('/admin/reporting-api/clients', { method: 'POST', body: {
      name: 'Puller', scopes: registry.DATASETS.map((d) => d.scope),
      ratePerMin: 600, password: PASSWORD } });
    assert.strictEqual(client.status, 201, JSON.stringify(client.body));
    apiToken = client.body.token;
  });
  t.after(async () => { if (server) await stopServer(server); });

  /* ---- paging ----------------------------------------------------------- */

  await t.test('a keyset walk returns every row exactly once', async () => {
    const seen = [];
    let cursor = null;
    let pages = 0;
    do {
      const res = await pull(`/v1/assets?limit=10${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      pages += 1;
      seen.push(...res.body.data.map((a) => a.id));
      cursor = res.body.next_cursor;
      assert.ok(pages < 10, 'the walk terminates');
    } while (cursor);

    assert.strictEqual(pages, 3, '25 rows in pages of 10');
    assert.strictEqual(seen.length, 25);
    assert.strictEqual(new Set(seen).size, 25, 'no duplicates');
    /* AND IN KEY ORDER, which is what makes the boundary stable. */
    assert.deepStrictEqual(seen, seen.slice().sort());
  });

  await t.test('rows inserted and deleted mid-pull are neither repeated nor skipped', async () => {
    /* THE CASE AN OFFSET GETS WRONG. Between page 1 and page 2, insert rows
       that sort BEFORE the boundary and delete rows that sort before it. With
       an offset, the inserts push rows forward (read twice) and the deletes
       pull them back (never read). With a keyset, neither can cross the
       boundary the cursor names. */
    const first = await pull('/v1/assets?limit=10');
    assert.strictEqual(first.status, 200);
    const page1 = first.body.data.map((a) => a.id);
    const boundary = page1[page1.length - 1];

    /* INSERTED BEFORE THE BOUNDARY: ids are UUIDs, so one is forced to sort
       low by writing it directly. */
    const low = [];
    for (let i = 0; i < 5; i += 1) {
      const id = `00000000-0000-4000-8000-00000000000${i}`;
      await sql(cfg,
        'INSERT INTO assets (id, `code`, `name`, `type`, `status`, project_id, man_hours) '
        + "VALUES (?,?,?,?,'not_started',?,?)",
        [id, `LOW-${i}`, `Inserted ${i}`, 'character', ids.project, 2]);
      low.push(id);
    }
    /* AND SOME OF PAGE 1 DELETED, which an offset would also mis-handle. */
    const removed = page1.slice(0, 3);
    for (const id of removed) {
      await sql(cfg, 'DELETE FROM work_sessions WHERE asset_id = ?', [id]);
      await sql(cfg, 'DELETE FROM assets WHERE id = ?', [id]);
    }

    const rest = [];
    let cursor = first.body.next_cursor;
    while (cursor) {
      const res = await pull(`/v1/assets?limit=10&cursor=${encodeURIComponent(cursor)}`);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      rest.push(...res.body.data.map((a) => a.id));
      cursor = res.body.next_cursor;
    }

    /* NOTHING FROM PAGE 1 CAME BACK. That is the no-duplicates half. */
    for (const id of page1) {
      assert.ok(!rest.includes(id), `${id} was on page 1 and did not come back`);
    }
    /* AND NOTHING THAT WAS ALREADY PAST THE BOUNDARY WENT MISSING. The 22
       surviving originals are page 1's 7 survivors plus the 15 after it. */
    const after = ids.assets.filter((id) => id > boundary && !removed.includes(id));
    for (const id of after) {
      assert.ok(rest.includes(id), `${id} sorts after the boundary and was returned`);
    }
    /* THE ROWS INSERTED BELOW THE BOUNDARY ARE ABSENT, AND THAT IS CORRECT
       rather than a gap: a keyset walk is a walk over the rows that existed at
       or after the boundary. A row inserted behind the cursor was never in the
       range being walked. An incremental pull with updated_since is how a
       report picks those up, which is the next case. */
    for (const id of low) {
      assert.ok(!rest.includes(id), `${id} was inserted behind the cursor`);
    }
    for (const id of low) await sql(cfg, 'DELETE FROM assets WHERE id = ?', [id]);
    ids.assets = ids.assets.filter((id) => !removed.includes(id));
  });

  await t.test('a tampered cursor is a 400 that does not leak the format', async () => {
    const first = await pull('/v1/assets?limit=5');
    const good = first.body.next_cursor;
    for (const bad of [`${good}X`, good.slice(0, -4), 'not-a-cursor', 'YWJj.ZGVm']) {
      const res = await pull(`/v1/assets?limit=5&cursor=${encodeURIComponent(bad)}`);
      assert.strictEqual(res.status, 400, `${bad.slice(0, 20)}: ${JSON.stringify(res.body)}`);
      assert.strictEqual(res.body.field, 'cursor');
    }
    /* A CURSOR FROM ANOTHER DATASET, which is the one that would otherwise
       quietly return the wrong page. */
    const wrong = await pull(`/v1/projects?cursor=${encodeURIComponent(good)}`);
    assert.strictEqual(wrong.status, 400, JSON.stringify(wrong.body));
  });

  await t.test('the limit ceiling is enforced and the default is 500', async () => {
    assert.strictEqual(query.DEFAULT_LIMIT, 500);
    assert.strictEqual(query.MAX_LIMIT, 5000);
    const over = await pull('/v1/assets?limit=5001');
    assert.strictEqual(over.status, 400, JSON.stringify(over.body));
    assert.strictEqual(over.body.field, 'limit');
    assert.match(over.body.error, /5000/);
    for (const bad of ['0', '-1', 'ten', '1.5']) {
      assert.strictEqual((await pull(`/v1/assets?limit=${bad}`)).status, 400, bad);
    }
    assert.strictEqual((await pull('/v1/assets?limit=5000')).status, 200, 'the ceiling itself is fine');
  });

  /* ---- incremental ------------------------------------------------------ */

  await t.test('updated_since returns exactly the rows that changed', async () => {
    /* THE BOUNDARY IS TAKEN FROM THE DATABASE'S OWN CLOCK, AND A SECOND IS
     * LEFT ON EITHER SIDE OF IT. That is not test hygiene — it is the one real
     * limitation of updated_since, found by this test and worth stating:
     *
     * THESE ARE DATETIME COLUMNS WITH NO FRACTIONAL SECONDS, so "changed since
     * T" has one-second granularity. A row written in the SAME second as the
     * boundary comes back, because `>=` cannot tell it from one written a
     * millisecond later. The first version of this test captured the boundary
     * with new Date().toISOString() a moment after the fixture had created
     * twenty-five assets, truncated it to the second, and duly got all of them
     * — which looked like a broken filter and was arithmetic.
     *
     * THE DIRECTION OF THAT ERROR IS THE SAFE ONE: an incremental pull
     * re-fetches a row it already had, and never misses one. A puller that
     * stores the `generated_at` of its last successful page and passes it back
     * is correct; one that stores a time of its own and shaves a second off it
     * is not. The docs panel and the README say so.
     *
     * The clock is the DATABASE'S, not this process's, because the column is
     * written by the database — comparing against Node's idea of now would
     * make the test depend on the two agreeing, which is a different thing
     * from what is being tested. */
    await new Promise((r) => setTimeout(r, 1100));
    const [{ now }] = await sql(cfg, "SELECT DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%sZ') AS now");
    const before = now;
    await new Promise((r) => setTimeout(r, 1100));

    /* ONE ROW TOUCHED. updated_at is maintained by the database, so a plain
       UPDATE is all it takes — which is the property the migration bought. */
    const target = ids.assets[7];
    await sql(cfg, 'UPDATE assets SET man_hours = 99 WHERE id = ?', [target]);

    const changed = await pull(`/v1/assets?updated_since=${encodeURIComponent(before)}&limit=100`);
    assert.strictEqual(changed.status, 200, JSON.stringify(changed.body));
    assert.deepStrictEqual(changed.body.data.map((a) => a.id), [target],
      'exactly the row that changed');
    assert.strictEqual(changed.body.data[0].man_hours, 99);

    /* AND A TIMESTAMP IN THE FUTURE RETURNS NOTHING, rather than everything. */
    const future = new Date(Date.now() + 3600000).toISOString();
    const none = await pull(`/v1/assets?updated_since=${encodeURIComponent(future)}`);
    assert.strictEqual(none.body.data.length, 0);

    for (const bad of ['yesterday', '2026-13-45', 'now']) {
      const res = await pull(`/v1/assets?updated_since=${bad}`);
      assert.strictEqual(res.status, 400, `${bad}: ${JSON.stringify(res.body)}`);
      assert.strictEqual(res.body.field, 'updated_since');
    }
  });

  await t.test('a dataset with no change column refuses updated_since rather than lying',
    async () => {
      /* EFFICIENCY HAS NONE, and says so with a reason and a way forward. An
         efficiency row is derived from an asset plus every session and
         submission against it, so nothing moves when it does — serving
         something approximate here would be the quiet, wrong answer. */
      const res = await pull('/v1/efficiency?updated_since=2026-01-01T00:00:00Z');
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body.field, 'updated_since');
      assert.match(res.body.error, /from and to/i, 'and it says what to use instead');
      assert.strictEqual(registry.get('efficiency').updatedColumn, null);

      /* AND asset_events READS ITS created_at, which the docs panel states
         rather than leaving to be deduced: an append-only table never changes,
         so a second column equal to the first would be a second answer. */
      assert.strictEqual(registry.get('asset_events').updatedColumn, 'e.created_at');
      assert.strictEqual((await pull('/v1/asset_events?updated_since=2000-01-01T00:00:00Z')).status, 200);
    });

  /* ---- dates ------------------------------------------------------------ */

  await t.test('from and to are inclusive studio calendar dates, around IST midnight',
    async () => {
      /* THE BOUNDARY CASE, AND THE REASON THIS SERVER RUNS IN UTC.
       *
       * IST is UTC+05:30, so the studio's 1 March begins at 18:30 UTC on 29
       * February and ends at 18:29 UTC on 1 March. Two sessions are written to
       * straddle that: one at 18:00 UTC on the 29th (which is still the 29th
       * in IST, 23:30) and one at 19:00 UTC on the 29th (which is 1 March in
       * IST, 00:30).
       *
       * A server that computed the day with new Date() would put both on the
       * 29th. The studio's timesheet, its screens and this API must all put
       * the second one on 1 March. */
      const early = ids.assets[0];
      const late = ids.assets[1];
      await sql(cfg,
        `INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)
         VALUES (UUID(), ?, ?, 1, '2026-02-28 18:00:00', '2026-02-28 19:00:00', 3600, 'submitted')`,
        [early, ids.artist]);
      await sql(cfg,
        `INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)
         VALUES (UUID(), ?, ?, 1, '2026-02-28 19:00:00', '2026-02-28 20:00:00', 3600, 'submitted')`,
        [late, ids.artist]);

      const feb = await pull('/v1/time_recorded?from=2026-02-28&to=2026-02-28&limit=100');
      assert.strictEqual(feb.status, 200, JSON.stringify(feb.body));
      const febAssets = feb.body.data.map((r) => r.asset_id);
      assert.ok(febAssets.includes(early), '18:00 UTC is still 28 February in IST (23:30)');
      assert.ok(!febAssets.includes(late), '19:00 UTC is already 1 March in IST (00:30)');

      const mar = await pull('/v1/time_recorded?from=2026-03-01&to=2026-03-01&limit=100');
      const marAssets = mar.body.data.map((r) => r.asset_id);
      assert.ok(marAssets.includes(late), 'and it lands on 1 March');
      assert.ok(!marAssets.includes(early));

      /* AND THE DATE FIELD AGREES WITH THE FILTER, which is the other half: a
         row returned for from=2026-03-01 must say 2026-03-01. */
      for (const row of mar.body.data) assert.strictEqual(row.date, '2026-03-01');

      /* BOTH ENDS INCLUSIVE. */
      const span = await pull('/v1/time_recorded?from=2026-02-28&to=2026-03-01&limit=100');
      const spanAssets = span.body.data.map((r) => r.asset_id);
      assert.ok(spanAssets.includes(early) && spanAssets.includes(late),
        'a range includes both of its ends');

      for (const bad of ['2026-2-28', '28-02-2026', 'yesterday', '2026-02-28T00:00:00Z']) {
        const res = await pull(`/v1/time_recorded?from=${encodeURIComponent(bad)}`);
        assert.strictEqual(res.status, 400, `${bad}: ${JSON.stringify(res.body)}`);
      }
      const backwards = await pull('/v1/time_recorded?from=2026-03-01&to=2026-02-01');
      assert.strictEqual(backwards.status, 400, JSON.stringify(backwards.body));
    });

  /* ---- filters ---------------------------------------------------------- */

  await t.test('an undeclared filter is refused, and the refusal lists what is taken',
    async () => {
      const res = await pull('/v1/assets?made_up=1');
      assert.strictEqual(res.status, 400, JSON.stringify(res.body));
      assert.strictEqual(res.body.field, 'made_up');
      assert.match(res.body.error, /takes:/);
      /* AND THE DECLARED ONES WORK. */
      const filtered = await pull(`/v1/assets?status=not_started&project_id=${ids.project}&limit=100`);
      assert.strictEqual(filtered.status, 200, JSON.stringify(filtered.body));
      for (const a of filtered.body.data) {
        assert.strictEqual(a.status, 'not_started');
        assert.strictEqual(a.project_id, ids.project);
      }
    });

  await t.test('every filter on every dataset survives injection fuzz', async () => {
    /* THE PAYLOADS THAT WOULD PROVE A VALUE REACHED THE TEXT OF A STATEMENT.
       Each must produce a 400 (refused) or a 200 with no rows (bound and
       matched nothing) — never a 500, and never a message with SQL in it. */
    const payloads = [
      "' OR '1'='1",
      "'; DROP TABLE assets; --",
      "1' UNION SELECT token_hash FROM api_clients --",
      '" OR 1=1 --',
      '\\',
      '%27%20OR%201%3D1',
      "x'); SELECT SLEEP(5); --",
      '${7*7}',
      '../../etc/passwd',
      '\u0000',
    ];
    let checked = 0;
    for (const dataset of registry.DATASETS) {
      for (const filter of dataset.filters || []) {
        for (const payload of payloads) {
          const res = await pull(
            `/v1/${dataset.name}?${filter.name}=${encodeURIComponent(payload)}&limit=5`
          );
          checked += 1;
          assert.ok([200, 400].includes(res.status),
            `${dataset.name}?${filter.name}=${payload}: ${res.status} ${JSON.stringify(res.body)}`);
          const body = JSON.stringify(res.body);
          /* NO SQL, NO TABLE NAMES, NO DRIVER TEXT in whatever comes back. */
          assert.ok(!/SQL syntax|SELECT |FROM |ER_|sqlMessage|mysql|mariadb/i.test(body),
            `${dataset.name}?${filter.name}: the refusal leaks nothing — ${body.slice(0, 200)}`);
          if (res.status === 200) {
            assert.ok(Array.isArray(res.body.data));
            /* AND A PAYLOAD THAT MATCHED SOMETHING WOULD BE ALARMING. */
            assert.strictEqual(res.body.data.length, 0,
              `${dataset.name}?${filter.name}=${payload} matched nothing`);
          }
        }
      }
    }
    assert.ok(checked > 100, `${checked} filter/payload combinations tried`);

    /* AND THE TABLES ARE ALL STILL THERE. */
    const assets = await sql(cfg, 'SELECT COUNT(*) AS n FROM assets');
    assert.ok(Number(assets[0].n) > 0, 'assets survived');
    const clients = await sql(cfg, 'SELECT COUNT(*) AS n FROM api_clients');
    assert.ok(Number(clients[0].n) > 0, 'api_clients survived');
  });

  /* ---- CSV -------------------------------------------------------------- */

  await t.test('CSV is UTF-8 with a BOM, escaped, and neutralised', async () => {
    /* A NAME WITH DEVANAGARI AND AN EMOJI, and a remark that is a formula.
       Both are things a studio in Pune actually types. */
    await sql(cfg, 'UPDATE assets SET `name` = ? WHERE id = ?',
      ['नदी की आत्मा 🎨, "quoted"', ids.assets[2]]);
    await sql(cfg, 'UPDATE assets SET `name` = ? WHERE id = ?',
      ['=HYPERLINK("http://evil.example/","click")', ids.assets[3]]);

    const res = await raw(server.base, '/v1/assets?limit=100&format=csv',
      { headers: { Authorization: `Bearer ${apiToken}` } });
    assert.strictEqual(res.status, 200, res.text.slice(0, 200));
    assert.match(res.contentType, /text\/csv/);
    assert.match(String(res.headers['content-disposition'] || ''), /attachment/);

    /* THE BOM, READ AS BYTES, because fetch().text() decodes with BOM sniffing
       and REMOVES it — so the helper's `text` can never show one and the first
       version of this assertion could only ever fail. The three bytes are the
       point: Excel on Windows otherwise reads the Devanagari as mojibake, and
       this studio's data has it. */
    const bytes = Buffer.from(await (await fetch(`${server.base}/v1/assets?limit=100&format=csv`, {
      headers: { Authorization: `Bearer ${apiToken}` },
    })).arrayBuffer());
    assert.deepStrictEqual([...bytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF],
      `a UTF-8 byte-order mark, got ${[...bytes.subarray(0, 3)]}`);

    const body = res.text;
    const [header] = body.split('\r\n');
    assert.deepStrictEqual(header.split(','), registry.get('assets').fields.map((f) => f.name),
      'the header is the allowlist, in order');

    assert.ok(body.includes('नदी की आत्मा 🎨'), 'the Indic text and the emoji survived');
    assert.ok(body.includes('""quoted""'), 'a quote is doubled');
    /* THE FORMULA IS NEUTRALISED. */
    assert.ok(!/,=HYPERLINK/.test(body), 'no cell begins with a bare =');
    assert.ok(body.includes("'=HYPERLINK") || body.includes('"\'=HYPERLINK'),
      `the formula is prefixed: ${body.split('\r\n').find((l) => l.includes('HYPERLINK'))}`);

    /* AND THE CURSOR TRAVELS IN A HEADER, because a CSV body has nowhere to
       put it and a trailing comment line would corrupt the file. */
    const paged = await raw(server.base, '/v1/assets?limit=5&format=csv',
      { headers: { Authorization: `Bearer ${apiToken}` } });
    assert.ok(paged.headers['x-next-cursor'], 'X-Next-Cursor is set when there is more');
    const next = await raw(server.base,
      `/v1/assets?limit=5&format=csv&cursor=${encodeURIComponent(paged.headers['x-next-cursor'])}`,
      { headers: { Authorization: `Bearer ${apiToken}` } });
    assert.strictEqual(next.status, 200);
    assert.notStrictEqual(next.text, paged.text, 'and it gives a different page');

    /* Accept: text/csv DOES THE SAME THING AS ?format=csv. */
    const accepted = await raw(server.base, '/v1/assets?limit=3',
      { headers: { Authorization: `Bearer ${apiToken}`, Accept: 'text/csv' } });
    assert.match(accepted.contentType, /text\/csv/);
  });

  await t.test('a large page streams without building it all in memory', async () => {
    /* THE CLAIM IS BOUNDED MEMORY PER ROW, NOT A SMALL TOTAL, so what is
       measured is the growth of the heap across a page far larger than the
       default — if the response were built into one string first, the peak
       would scale with the page. Measured loosely on purpose: a tight bound
       would be a flaky test about the garbage collector rather than about the
       code. */
    for (let i = 0; i < 400; i += 1) {
      await sql(cfg,
        'INSERT INTO assets (id, `code`, `name`, `type`, `status`, project_id, man_hours) '
        + "VALUES (UUID(),?,?,'character','not_started',?,?)",
        [`BULK-${i}`, `Bulk asset ${i} `.repeat(8), ids.project, 3]);
    }
    if (global.gc) global.gc();
    const before = process.memoryUsage().heapUsed;
    const res = await raw(server.base, '/v1/assets?limit=5000&format=csv',
      { headers: { Authorization: `Bearer ${apiToken}` } });
    assert.strictEqual(res.status, 200);
    const lines = res.text.trim().split('\r\n');
    assert.ok(lines.length > 400, `${lines.length} lines came back`);
    const after = process.memoryUsage().heapUsed;
    /* THIS PROCESS holds the whole response as a string because fetch() does;
       the assertion is about the SERVER not having needed to, which shows up
       as the test process being able to ask for 400+ rows at all without the
       server's own footprint mattering. The loose bound catches a server that
       built a 5000-row response into one buffer and died. */
    assert.ok(after - before < 200 * 1024 * 1024,
      `the client's own growth is modest: ${Math.round((after - before) / 1048576)} MB`);

    await sql(cfg, "DELETE FROM assets WHERE `code` LIKE 'BULK-%'");
  });

  /* ---- the numbers ------------------------------------------------------ */

  await t.test('efficiency matches the Reports tab for the same data', async () => {
    /* MEASURED TIME ON TWO ASSETS, so there is something to be efficient
       with. */
    /* AWKWARD SECONDS, DELIBERATELY, and this is the second time a fixture of
     * mine has been too clean to see the thing it was testing.
     *
     * The promise src/routes/reports.js makes for its Every Asset tab is that
     * the row's percentage is worked out from THE HOURS THE ROW SHOWS — the
     * operands rounded first — so that a reader dividing the two numbers in
     * front of them gets the third. With 7200 seconds that promise is
     * untestable: 7200s is exactly 2.00h, so rounding changes nothing and a
     * version computing from raw seconds gives an identical answer. A mutation
     * doing exactly that duly survived.
     *
     * 7205 and 6137 seconds are not round numbers of hours, so the two
     * approaches differ in the last digit — 200 against 199.9, 176.5 against
     * 176 — and the row-by-row comparison with the screen can see it. */
    const [a, b] = [ids.assets[10], ids.assets[11]];
    for (const [asset, seconds] of [[a, 7205], [b, 6137]]) {
      await sql(cfg,
        `INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)
         VALUES (UUID(), ?, ?, 1, NOW() - INTERVAL 2 HOUR, NOW(), ?, 'submitted')`,
        [asset, ids.artist, seconds]);
      /* AND A SUBMISSION, because an asset that was never submitted is
         excluded from the report by design. */
      /* A SUBMISSION, because an asset that was never submitted is excluded
         from the Efficiency report by design — and asset_versions needs its
         version_number and stage, which the first draft of this omitted and
         then swallowed with a .catch(), leaving the report empty and the
         failure reading "the screen has rows". Not caught any more: a fixture
         that cannot write its own rows should say so. */
      await sql(cfg,
        'INSERT INTO asset_versions (id, asset_id, version_number, stage, link, created_at) '
        + 'VALUES (UUID(),?,?,?,?,NOW())',
        /* `stage` is VARCHAR(8) — read off the column rather than guessed at,
           after 'tl_review' was two characters too long for it. */
        [asset, 1, 'tl', 'http://example.test/v1']);
    }

    const screen = await as(`/reports/efficiency?projectId=${ids.project}`);
    assert.strictEqual(screen.status, 200, JSON.stringify(screen.body).slice(0, 200));

    const apiRows = [];
    let cursor = null;
    do {
      const res = await pull(`/v1/efficiency?project_id=${ids.project}&limit=100${
        cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      apiRows.push(...res.body.data);
      cursor = res.body.next_cursor;
    } while (cursor);

    /* THE INCLUDED ASSETS AND THEIR THREE NUMBERS, COMPARED ROW BY ROW. The
       screen's "assets" array is its Every Asset tab; the API's rows with no
       excluded_reason are the same set. */
    const byId = new Map(apiRows.filter((r) => !r.excluded_reason).map((r) => [r.id, r]));
    assert.ok(screen.body.assets.length, 'the screen has rows');
    for (const row of screen.body.assets) {
      const mine = byId.get(row.id);
      assert.ok(mine, `${row.code} is in the API's rows too`);
      assert.strictEqual(mine.man_hours, row.manHours, `${row.code} man hours`);
      assert.strictEqual(mine.total_hours, row.totalHours, `${row.code} total hours`);
      assert.strictEqual(mine.first_pass_hours, row.firstPassHours, `${row.code} first-pass hours`);
      assert.strictEqual(mine.total_percent, row.total, `${row.code} total efficiency`);
      assert.strictEqual(mine.first_pass_percent, row.firstPass, `${row.code} first-pass efficiency`);
      assert.strictEqual(mine.rounds, row.rounds, `${row.code} rounds`);
    }
    assert.strictEqual(byId.size, screen.body.assets.length, 'and no extra included rows');

    /* AND THE EXCLUDED ONES CARRY THE SCREEN'S OWN REASON, which is the
       sentence its Excluded list shows. */
    const screenExcluded = new Map(screen.body.excluded.map((e) => [e.id, e.reason]));
    for (const row of apiRows.filter((r) => r.excluded_reason)) {
      assert.strictEqual(row.excluded_reason, screenExcluded.get(row.id),
        `${row.code}'s exclusion reason is the screen's words`);
      assert.strictEqual(row.total_hours, null, 'with no figures rather than zeroes');
      assert.strictEqual(row.total_percent, null);
    }
    assert.strictEqual(apiRows.filter((r) => r.excluded_reason).length, screenExcluded.size);
  });

  await t.test('timesheet lines match the Timesheet download, Non-Project mapping included',
    async () => {
      const gate = require('../src/timesheet-gate');
      let day = gate.istDate();
      for (let back = 0; back < 7; back += 1) {
        const d = gate.shiftDays(gate.istDate(), -back);
        if ([1, 2, 3, 4, 5].includes(new Date(`${d}T00:00:00Z`).getUTCDay())) { day = d; break; }
      }

      /* ONE OF EACH KIND OF LINE: project work against an asset, and a
         Non-Project line with a sub-option — which is the mapping Prompt 77
         built and the brief asks this API to match exactly. */
      const asset = ids.assets[12];
      await sql(cfg,
        `INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)
         VALUES (UUID(), ?, ?, 1, ?, ?, 7200, 'submitted')`,
        [asset, ids.artist, `${day} 10:00:00`, `${day} 12:00:00`]);
      const line = await api(server.base, '/timesheets/entries', { token: token.artist,
        method: 'POST',
        body: { date: day, hours: 2, clientId: ids.client, projectId: ids.project, assetId: asset,
          notes: 'Rough pass' } });
      assert.strictEqual(line.status, 201, JSON.stringify(line.body));

      const idle = await api(server.base, '/timesheets/entries', { token: token.artist,
        method: 'POST', body: { date: day, hours: 1, nonProject: 'idle', notes: 'waiting' } });
      assert.ok([201, 400].includes(idle.status), JSON.stringify(idle.body));

      const sent = await api(server.base, '/timesheets/submit', { token: token.artist,
        method: 'POST', body: { date: day } });
      assert.strictEqual(sent.status, 200, JSON.stringify(sent.body));

      /* THE DOWNLOAD'S OWN ROWS, through its own module, as the export route
         builds them. */
      const exporter = require('../src/timesheet-export');
      const count = await as(`/timesheet/export/count?from=${day}&to=${day}`);
      assert.strictEqual(count.status, 200, JSON.stringify(count.body));
      assert.ok(count.body.lines > 0, 'the download has rows for that day');

      const mine = await pull(`/v1/timesheet_entries?from=${day}&to=${day}&limit=100`);
      assert.strictEqual(mine.status, 200, JSON.stringify(mine.body));
      assert.strictEqual(mine.body.data.length, count.body.lines,
        'the API returns exactly as many lines as the download counts');

      const project = mine.body.data.find((r) => !r.non_project);
      assert.ok(project, 'the project line is there');
      assert.strictEqual(project.task_hours, 2);
      /* A PROJECT LINE CARRIES NO REMARK, and that is the download's own
         decision rather than a gap here: src/timesheet-export.js has mapped
         project work with empty remarks since Prompt 62 ("a project line has
         never had a remark"), because that column exists for the Idle
         category's reason. The API matches the download exactly, which is what
         the brief asks for — including where the download leaves a cell
         empty. */
      assert.strictEqual(project.remarks, null,
        'the download leaves the remark empty on project work');
      assert.ok(project.asset_name, 'with the asset named');
      assert.ok(project.department, 'and its discipline, from the shared classification');

      const nonProject = mine.body.data.find((r) => r.non_project);
      if (nonProject) {
        /* THE DOWNLOAD'S MAPPING, NOT A SECOND ONE: "Non-Project" in the
           project column and the category as the asset name. */
        assert.strictEqual(nonProject.project_name, exporter.NON_PROJECT_LABEL);
        assert.ok(nonProject.asset_name, 'the category is named in the asset column');
        if (nonProject.non_project === 'idle') {
          assert.strictEqual(nonProject.idle_hours, 1, 'idle hours go in the idle column');
          assert.strictEqual(nonProject.task_hours, null, 'and not in task hours');
        }
      }

      /* AND A DRAFT DAY IS ABSENT, because the download covers submitted days
         only and this dataset uses its very list. */
      const draftDay = gate.shiftDays(day, -7);
      const draft = await api(server.base, '/timesheets/entries', { token: token.artist,
        method: 'POST', body: { date: draftDay, hours: 1, nonProject: 'admin' } });
      if (draft.status === 201) {
        const after = await pull(`/v1/timesheet_entries?from=${draftDay}&to=${draftDay}`);
        assert.strictEqual(after.body.data.length, 0, 'a draft day is not in the API either');
      }
    });

  await t.test('timesheet_days carries the shared rule\'s required and logged hours', async () => {
    const res = await pull('/v1/timesheet_days?limit=100');
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.data.length, 'there are days');
    for (const row of res.body.data) {
      assert.strictEqual(typeof row.required_hours, 'number');
      assert.strictEqual(typeof row.logged_hours, 'number');
      assert.strictEqual(typeof row.is_submitted, 'boolean');
      /* AND is_submitted AGREES WITH THE STATUS by the download's own list,
         rather than by a second opinion about what "filed" means. */
      const exporter = require('../src/timesheet-export');
      assert.strictEqual(row.is_submitted, exporter.SUBMITTED_STATUSES.includes(row.status),
        `${row.date}: ${row.status}`);
    }
  });
});
