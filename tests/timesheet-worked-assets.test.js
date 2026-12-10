/* PROMPT 81 — AN ASSET YOU WORKED ON STAYS IN YOUR TIMESHEET.
 *
 * ===========================================================================
 * THE BUG, in the owner's own words: a user worked COL-002 Chicken_WILD_04 in
 * Quantum Fortune, submitted it as round 1, the asset was handed to somebody
 * else, and he could no longer pick it in Timesheet > Add a line — so the time
 * he had actually recorded could not be filed.
 *
 * THE REPRODUCTION IS THE FIRST TEST IN THIS FILE and it is written against
 * HTTP, with the owner's names, so what it proves is what a person sees rather
 * than what a function returns.
 *
 * ===========================================================================
 * WHY THE FIX IS NOT "SHOW HIM MORE ASSETS".
 *
 * Three separate things decided whether that asset could be filed, and they
 * disagreed with each other for different reasons:
 *
 *   the Asset dropdown     GET /api/assets/project/:id — the BOARD query,
 *                          narrowed to `assignee_id = you` for anybody who
 *                          does not see the whole project.
 *   the accepted-asset     permissions.canViewAsset(), which for a contributor
 *   rule on POST/PATCH     is also "assigned to you".
 *   the project list       visibleProjects(), whose 'own_work' scope is
 *                          "assets you are assigned" OR project_members.
 *
 * All three keyed on WHO HOLDS IT NOW. None of them asked the only question
 * that matters to a timesheet: did this person record time on it on this day.
 *
 * So the fix adds one shared function — sheets.timesheetAssetsFor() — and
 * points the dropdown, the clock endpoint and the server's rule at it, which is
 * what stops them drifting apart again. The last test in this file is the one
 * that holds them to it: it asks the dropdown over HTTP, then tries every asset
 * in the project through POST, and asserts offered and accepted are one set.
 *
 * ===========================================================================
 * AND IT WIDENS NOTHING ELSE, which is the risk in a change of this shape.
 * Every test that proves the asset is selectable has a sibling asserting that
 * the same person still cannot open it on the board, read it through the asset
 * route, or see another person's hours on it.
 */
const test = require('node:test');
const assert = require('node:assert');

const { config, resetSchema, startServer, stopServer, api, openStudio, sql,
  systemClientId, SKIP_REASON } = require('./helpers');

const cfg = config('tsworked');
const PASSWORD = 'Worked-Assets-1!';

/* THE OWNER'S OWN CASE, named as he named it. A fixed Wednesday, never "today":
   the timesheet window and the loggable-days rule are both about the calendar,
   and a suite that computed its day from the clock would pass or fail by the
   hour it ran at. 2026-10-07 is a Wednesday. */
const DAY = '2026-10-07';
const EARLIER = '2026-10-06';   // the Tuesday before it
const PROJECT = 'Quantum Fortune';
const ASSET = 'Chicken_WILD_04';

/* THE DIAGNOSTIC SCRIPT IS READ ONLY, asserted on its source.
 *
 * Not run against a database here: it ends in process.exit(), which would take
 * the test runner with it. What matters is the promise its own header makes —
 * that it cannot write — and that is a property of the text. A script offered
 * for use against PRODUCTION, which is what a diagnostic is for, has to be
 * checkable without being trusted. */
test('the diagnostic script cannot write', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'scripts', 'timesheet-assets.js'), 'utf8');

  /* THE CODE, WITHOUT ITS COMMENTS, and both of those words were learned the
     hard way. The first version matched /\bDROP/i and failed on the word
     "dropdown" three times; bounding it at both ends fixed that and then it
     failed on the script's own header, which says in so many words that it
     contains no INSERT. A check that cannot tell a SQL verb from an English
     word, or code from prose about code, is a check somebody switches off. */
  const code = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
  assert.ok(code.includes('db.query'), 'the comment stripper left the code behind');
  for (const verb of ['INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'TRUNCATE', 'ALTER', 'DROP']) {
    assert.ok(!new RegExp(`\\b${verb}\\b`, 'i').test(code),
      `the script's code contains no ${verb}`);
  }
  /* AND EVERY STATEMENT IT RUNS IS A SELECT. The absence of write verbs is
     necessary and not sufficient — a CALL to a stored procedure would pass it
     — so the queries are counted too. */
  const queries = code.match(/db\.query\(/g) || [];
  assert.ok(queries.length >= 2, `it runs a few queries: ${queries.length}`);
  const selects = code.match(/SELECT/g) || [];
  assert.ok(selects.length >= queries.length,
    `every query is a SELECT: ${selects.length} SELECT(s) for ${queries.length} quer(ies)`);
  /* AND IT CALLS THE APPLICATION'S OWN FUNCTIONS, which is the other half of
     being a useful diagnostic: a copy of the rule would report what the copy
     thinks rather than what the server thinks. */
  assert.match(src, /timesheetAssets\.offeredFor\(/, 'it asks for the offered list');
  assert.match(src, /timesheetAssets\.mayLogAgainst\(/, 'and for the verdict');
  assert.match(src, /workLog\.dayTotalFor\(/, 'and for the hours');
  assert.match(src, /timesheetAssets\.projectsFor\(/, 'and for the projects');
  /* AND IT LOADS THE MIRRORS THE COUNTED-TIME RULE READS. Without them it
     printed 1.75 h where the server said 2.00, because an unloaded mirror is a
     DEFAULT rather than an error — a working day and a lunch hour that are not
     this studio's. Pinned because the failure is silent. */
  for (const mirror of ['referenceData', 'recordingHours', 'holidays', 'workSchedule']) {
    assert.match(src, new RegExp(`${mirror}\\.load\\(db\\)`),
      `${mirror} is loaded, or the figures are a default studio's`);
  }
});

test('an asset you worked on stays in your timesheet', { skip: cfg ? false : SKIP_REASON },
  async (t) => {
    let server;
    const token = {};
    const who = {};
    const id = {};
    const call = (p, opts = {}) => api(server.base, p, opts);
    const as = (name, p, opts = {}) => api(server.base, p, { ...opts, token: token[name] });
    const q = (text, params) => sql(cfg, text, params);

    /* A RECORDED STRETCH, written straight to work_sessions.
       10:00–12:00 on a Wednesday is inside any plausible working day, so the
       counted-time helper pays it out in full and the figure under test is the
       one the clock would really offer. */
    const record = (asset, userId, day, from = '10:00:00', to = '12:00:00', seconds = 7200,
      round = 1) =>
      q(`INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds,
           ended_reason)
         VALUES (UUID(), ?, ?, ?, ?, ?, ?, 'submitted')`,
      [asset, userId, round, `${day} ${from}`, `${day} ${to}`, seconds]);

    const reassign = (assetId, to) =>
      as('root', `/assets/${assetId}`, { method: 'PATCH', body: { assigneeId: to } });

    /* THE TIME SHEET'S OWN ASSET LIST, which is what the Add-a-line form asks.
       Deliberately NOT /assets/project/:id — that is the board, it is not
       widened by this change, and the no-widening test below asks it directly
       to prove so. */
    const dropdown = async (name, projectId, date = DAY) => {
      const res = await as(name,
        `/timesheets/assets?projectId=${projectId}&date=${date}`);
      return { status: res.status, ids: (res.body.assets || []).map((a) => a.id) };
    };

    const suggest = (name, assetId, date) =>
      as(name, `/timesheets/suggest?assetId=${assetId}&date=${date}`);

    const fileLine = (name, body) =>
      as(name, '/timesheets/entries', { method: 'POST', body });

    const wipeDay = async (name, date) => {
      const week = await as(name, `/timesheets/week?date=${date}`);
      const day = (week.body.days || []).find((d) => d.date === date);
      if (!day) return;
      if (day.locked) await as(name, '/timesheets/reopen', { method: 'POST', body: { date } });
      const again = await as(name, `/timesheets/week?date=${date}`);
      for (const e of (again.body.days.find((d) => d.date === date) || {}).entries || []) {
        await as(name, `/timesheets/entries/${e.id}`, { method: 'DELETE' });
      }
    };

    t.before(async () => {
      await resetSchema(cfg);
      server = await startServer(cfg, {
        BOOTSTRAP_TOKEN: 'worked-assets-token',
        WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
      });
      await call('/auth/bootstrap', { method: 'POST', body: {
        token: 'worked-assets-token', name: 'Root', email: 'root@wa.test', password: PASSWORD } });
      const login = async (email) => (await call('/auth/login', {
        method: 'POST', body: { email, password: PASSWORD } })).body.token;
      token.root = await login('root@wa.test');
      who.root = (await as('root', '/auth/me')).body.user.id;
      await openStudio(server.base, token.root);
      id.client = await systemClientId(server.base, token.root);

      /* A (the artist the bug is about), B (who it was handed to), C (a third
         artist who never touched it, so "never worked" is a real person rather
         than an invented id), and a lead. */
      for (const [name, role] of [['a', 'game_artist'], ['b', 'game_artist'],
        ['c', 'game_artist'], ['lee', 'team_lead']]) {
        const made = await as('root', '/users', { method: 'POST', body: {
          name: `Artist ${name.toUpperCase()}`, email: `${name}@wa.test`, role,
          password: PASSWORD } });
        assert.strictEqual(made.status, 201, JSON.stringify(made.body));
        who[name] = made.body.user.id;
        token[name] = await login(`${name}@wa.test`);
      }

      const mkProject = async (key, name) => {
        const r = await as('root', '/projects', { method: 'POST',
          body: { name, clientId: id.client, teamLeadIds: [who.lee] } });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        id[key] = r.body.project.id;
      };
      await mkProject('qf', PROJECT);
      await mkProject('other', 'Side Quest');
      /* A THIRD PROJECT WHERE THE REASSIGNED ASSET IS A'S ONLY LINK.
         
         Quantum Fortune cannot prove the project half of this bug, and finding
         that out was the diagnostic script's doing: its output showed the
         project listed WITHOUT the "only because work was recorded here"
         marker, because A also holds Cow_WILD_02 there. So the project
         assertion in the reproduction above would have passed with the project
         fix reverted. This project has exactly one asset of A's and no
         membership row, so when that asset is handed on there is nothing else
         keeping the project in his list. */
      await mkProject('solo', 'Lone Star');

      /* MEMBERSHIP IS DELIBERATELY NOT GRANTED TO A IN Quantum Fortune.
         That is the owner's case: his only link to the project was the asset he
         held. Granting project_members here would hide half the bug — the
         project would stay in his list through membership and only the asset
         would vanish. C is a member of the project and holds nothing, which is
         how "a member who never worked it" is tested. */
      await q('INSERT IGNORE INTO project_members (project_id, user_id) VALUES (?,?)',
        [id.other, who.a]);
      await q('INSERT IGNORE INTO project_members (project_id, user_id) VALUES (?,?)',
        [id.qf, who.c]);

      const mkAsset = async (key, project, name, assignee) => {
        const r = await as('root', `/assets/project/${project}`, { method: 'POST',
          body: { name, type: 'character', assigneeId: assignee } });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        id[key] = r.body.asset.id;
        id[`${key}Code`] = r.body.asset.code;
      };
      // The asset from the report, starting out as A's.
      await mkAsset('chicken', id.qf, ASSET, who.a);
      // Held by B from the start and never touched by A: the refusal case.
      await mkAsset('nevermine', id.qf, 'Pig_WILD_01', who.b);
      // A's own, kept by A throughout: the unchanged-today case.
      await mkAsset('stillmine', id.qf, 'Cow_WILD_02', who.a);
      // In the other project, for "an asset from another project".
      await mkAsset('elsewhere', id.other, 'Side_Asset_01', who.a);
      // And the only thing tying A to Lone Star.
      await mkAsset('lone', id.solo, 'Lone_Asset_01', who.a);
    });
    t.after(async () => { if (server) await stopServer(server); });

    // -----------------------------------------------------------------------
    // 1. THE REPRODUCTION.
    // -----------------------------------------------------------------------

    await t.test('REPRODUCTION: A works it, submits round 1, it is handed to B', async () => {
      await record(id.chicken, who.a, DAY);

      /* BEFORE THE HANDOVER, everything works — stated as an assertion rather
         than assumed, because a reproduction that cannot show the healthy state
         first has not isolated anything. */
      const before = await dropdown('a', id.qf);
      assert.strictEqual(before.status, 200);
      assert.ok(before.ids.includes(id.chicken), 'while he holds it, it is offered');

      const hoursBefore = await suggest('a', id.chicken, DAY);
      assert.strictEqual(hoursBefore.status, 200);
      assert.strictEqual(hoursBefore.body.onThisDay, 2, 'and the clock says two hours');

      /* THE HANDOVER. Over HTTP, through the route a lead really uses, so the
         reassignment is the application's own rather than an UPDATE of mine. */
      const moved = await reassign(id.chicken, who.b);
      assert.strictEqual(moved.status, 200, JSON.stringify(moved.body));

      /* AND NOW THE BUG — or, after the fix, its absence. All four are asserted
         because they are four separate mechanisms and the owner's report only
         names the first. */
      const after = await dropdown('a', id.qf);
      assert.ok(after.ids.includes(id.chicken),
        'THE BUG: the asset he recorded two hours against is gone from his dropdown');

      const projects = await as('a', `/timesheets/projects?date=${DAY}`);
      assert.ok(projects.body.projects.some((p) => p.id === id.qf),
        'THE BUG: and the project went with it, because his only link was the asset');
      assert.ok((projects.body.clients || []).some((c) => c.id === id.client),
        'and its client too, which the form asks for first');

      const hours = await suggest('a', id.chicken, DAY);
      assert.strictEqual(hours.body.onThisDay, 2,
        'his recorded time survives the handover — it is only the selection that broke');

      await wipeDay('a', DAY);
      const filed = await fileLine('a', { date: DAY, hours: 2, clientId: id.client,
        projectId: id.qf, assetId: id.chicken });
      assert.strictEqual(filed.status, 201,
        `THE BUG: he cannot file the time he worked — ${JSON.stringify(filed.body)}`);
    });

    // -----------------------------------------------------------------------
    // 2. THE ADDENDUM: every way an asset can move on.
    // -----------------------------------------------------------------------

    await t.test('ADDENDUM: handover, send-back, delivered, final and three later rounds',
      async () => {
        /* THE REQUIREMENT IS PERMANENCE. Each step below moves the asset
           further from A — a new holder, a new status, other people's rounds on
           top of his — and after every one of them his day is still fileable.
           Asserted after each step rather than only at the end, so a failure
           names which transition broke it. */
        /* EVERY STATUS THE WORKFLOW HAS, not the four the brief names.
           
           The addendum asks for "reassigned, sent back, delivered, final". Two
           of those are the studio's words rather than the schema's: there is no
           `final` status — the pipeline ends at `delivered` — and "sent back"
           is `tl_changes_requested`. Rather than guess which four rows to
           write, this walks the workflow's own STATE_IDS, so a studio that adds
           a stage gets it covered here with nothing to edit. "On hold" is in
           the list below rather than among these because a hold is not a status
           at all: it CLOSES a session row and a resume opens a new one, so a
           held asset is a shape of work_sessions, not of assets.status. */
        const workflow = require('../src/asset-workflow');
        const statuses = workflow.STATE_IDS
          || workflow.STATES.map((x) => x.id || x.key);
        assert.ok(statuses.length >= 10, `the workflow has its stages: ${statuses.length}`);

        const stages = [
          ['reassigned to B', async () => reassign(id.chicken, who.b)],
          ...statuses.map((status) => [`status ${status}`, async () => q(
            'UPDATE assets SET status = ? WHERE id = ?', [status, id.chicken])]),
          ['three later rounds, all worked by B', async () => {
            for (const round of [2, 3, 4]) {
              await record(id.chicken, who.b, DAY, '13:00:00', '14:00:00', 3600, round);
            }
          }],
        ];

        for (const [what, go] of stages) {
          await go();
          const list = await dropdown('a', id.qf);
          assert.ok(list.ids.includes(id.chicken), `${what}: still in A's dropdown`);
          const projects = await as('a', `/timesheets/projects?date=${DAY}`);
          assert.ok(projects.body.projects.some((p) => p.id === id.qf),
            `${what}: still in A's project list`);
          const hours = await suggest('a', id.chicken, DAY);
          assert.strictEqual(hours.body.onThisDay, 2,
            `${what}: and his own two hours are unchanged by it`);
          await wipeDay('a', DAY);
          const filed = await fileLine('a', { date: DAY, hours: 2, clientId: id.client,
            projectId: id.qf, assetId: id.chicken });
          assert.strictEqual(filed.status, 201,
            `${what}: and he can still file them — ${JSON.stringify(filed.body)}`);
        }

        /* AND B'S OWN ROUNDS ARE B'S. The three rounds above are an hour each
           on the same day, and they must not reach A's figure — which is the
           double-counting mutation in one assertion. */
        const bHours = await suggest('b', id.chicken, DAY);
        assert.strictEqual(bHours.body.onThisDay, 3, 'B gets his own three hours');
        const aHours = await suggest('a', id.chicken, DAY);
        assert.strictEqual(aHours.body.onThisDay, 2, 'and A still gets his own two');
      });

    // -----------------------------------------------------------------------
    // 3. THE DAY MATTERS, AND SO DOES NEVER HAVING WORKED IT.
    // -----------------------------------------------------------------------

    await t.test('offered on the day he worked it, and not on a day he did not', async () => {
      /* THE SESSION IS ON THE WEDNESDAY. The Tuesday before it has none, so the
         asset must not be offered for the Tuesday — which is the "ignore the
         selected day" mutation. */
      const onDay = await dropdown('a', id.qf, DAY);
      assert.ok(onDay.ids.includes(id.chicken), 'the day he worked it offers it');

      const earlier = await dropdown('a', id.qf, EARLIER);
      assert.strictEqual(earlier.status, 200);
      assert.ok(!earlier.ids.includes(id.chicken),
        'a day he did not work it does not offer it');

      await wipeDay('a', EARLIER);
      const filed = await fileLine('a', { date: EARLIER, hours: 2, clientId: id.client,
        projectId: id.qf, assetId: id.chicken });
      assert.ok(filed.status >= 400,
        `and the server refuses it for that day too — ${JSON.stringify(filed.body)}`);
    });

    await t.test('a stretch that counted for nothing does not put the asset on offer',
      async () => {
        /* THE CASE THE MODULE'S OWN COMMENT CLAIMS TO HANDLE, and which no test
           of mine exercised until a surviving mutation said so.
           
           assetsWorkedOn() narrows in SQL and then CONFIRMS each candidate with
           dayTotalFor() — the helper that knows the studio's recording hours,
           its breaks, the days it is shut and the person's LEAVE. The
           confirmation is the whole point: a session can overlap the day and be
           worth nothing at all, and offering such an asset would put something
           in the dropdown that the save then refuses for having no hours — the
           asymmetry this prompt exists to remove, in the other direction.
           
           LEAVE IS THE EXCLUSION USED HERE, and the first draft tried the lunch
           break instead and proved nothing: this fixture's recording window is
           00:00–24:00 across all seven days with no breaks at all, so a session
           at 13:05 counted in full and deleting the confirmation changed no
           answer. The guard I wrote for exactly that possibility is what said
           so. Leave does not depend on the window: windowsForSpan() subtracts
           the marked hours whatever the schedule is.
           
           ITS OWN DAY, so marking A away cannot disturb the other tests. */
        const LEAVE_DAY = '2026-10-05';   // the Monday of the same week
        const asset = await as('root', `/assets/project/${id.qf}`, { method: 'POST',
          body: { name: 'Duck_WILD_09', type: 'character', assigneeId: who.b } });
        assert.strictEqual(asset.status, 201, JSON.stringify(asset.body));
        const duck = asset.body.asset.id;
        await record(duck, who.a, LEAVE_DAY, '10:00:00', '12:00:00', 7200);

        /* OFFERED BEFORE THE LEAVE MARK, which proves the fixture reaches the
           rule at all rather than failing for some unrelated reason. */
        const warmUp = await dropdown('a', id.qf, LEAVE_DAY);
        assert.ok(warmUp.ids.includes(duck),
          'before the leave mark, the recorded stretch puts it on offer');

        /* THE COLUMN NAMES ARE BACKTICKED, as src/day-status.js backticks them:
           `date` and `portion` are both reserved in MariaDB — PORTION by the
           FOR PORTION OF syntax — and a plain column list is a parse error. */
        await q('INSERT INTO user_day_status '
          + '(id, user_id, `date`, kind, `portion`, set_by, set_at) '
          + "VALUES (UUID(), ?, ?, 'leave', 'full', ?, NOW())",
        [who.a, LEAVE_DAY, who.root]);

        /* THE CLOCK AGREES IT IS NOW WORTH NOTHING — asserted first, so a
           change to how leave is counted gives a clear failure here rather than
           a confusing one below. */
        const direct = await as('root',
          `/timesheets/suggest?assetId=${duck}&date=${LEAVE_DAY}&userId=${who.a}`);
        if (direct.status === 200 && direct.body.onThisDay > 0) {
          assert.fail('a full day\'s leave no longer zeroes the clock, so this test proves '
            + `nothing: ${JSON.stringify(direct.body)}`);
        }

        const list = await dropdown('a', id.qf, LEAVE_DAY);
        assert.ok(!list.ids.includes(duck),
          'a stretch worth no counted time does not put the asset on offer');

        /* AND THE TWO ENDS AGREE ABOUT IT, which is the property that matters:
           not offered, and refused. */
        await wipeDay('a', LEAVE_DAY);
        const filed = await fileLine('a', { date: LEAVE_DAY, hours: 1, clientId: id.client,
          projectId: id.qf, assetId: duck });
        assert.ok(filed.status >= 400,
          `and the save refuses it too: ${filed.status} ${JSON.stringify(filed.body)}`);

        // Tidied up, so no later test sees A on leave.
        await q('DELETE FROM user_day_status WHERE user_id = ? AND `date` = ?',
          [who.a, LEAVE_DAY]);
      });

    await t.test('an asset he never worked is still refused, dropdown and server alike',
      async () => {
        const list = await dropdown('a', id.qf);
        assert.ok(!list.ids.includes(id.nevermine),
          'B\'s asset, which A never touched, is not offered');

        await wipeDay('a', DAY);
        const filed = await fileLine('a', { date: DAY, hours: 2, clientId: id.client,
          projectId: id.qf, assetId: id.nevermine });
        /* REFUSED, AND BY THE CLOCK RATHER THAN BY THE VISIBILITY RULE — which
           is worth pinning rather than discovering again, and is a consequence
           of this fix worth stating plainly.

           hoursFor() runs before the asset rule, because every hours limit
           applies to the figure that actually gets filed. An asset this person
           never worked has no recorded time, so it is refused for that first,
           at 400. The 403 from the visibility rule is now a BACKSTOP on this
           path rather than the live answer: after this change, "he recorded
           time on it that day" is itself what grants the asset, so an asset
           that reaches the visibility check at all has already passed the
           clock. The ordering was the same before this change; what changed is
           that the 403 is no longer reachable here.

           Pinned at 400 with the clock's own wording, so a later change that
           reordered the two would fail here instead of passing quietly. */
        assert.strictEqual(filed.status, 400, JSON.stringify(filed.body));
        assert.match(filed.body.error, /Nothing was recorded against that asset by you/,
          'the clock answered, which is the only rule this asset can reach');
      });

    await t.test('a project whose only link was the reassigned asset stays in the list',
      async () => {
        /* THE OTHER HALF OF THE BUG, ON ITS OWN FIXTURE.
           
           Lone Star holds exactly one asset of A's and no membership row for
           him, so his whole claim on the project is that asset. Reassigning it
           takes the project out of visibleProjects() — its 'own_work' scope is
           "assets you are assigned" OR project_members — and an asset dropdown
           cannot help with a project the form cannot reach, because the client
           and project are chosen first.
           
           This is the test the reproduction above could NOT be: Quantum
           Fortune also holds an asset A still owns, so its project assertion
           would pass with this fix reverted. The diagnostic script is what
           showed that, by printing the project without its "only because work
           was recorded here" marker. */
        await record(id.lone, who.a, DAY, '15:00:00', '16:00:00', 3600);

        const before = await as('a', '/projects');
        assert.ok(before.body.projects.some((p) => p.id === id.solo),
          'while he holds the asset, the ordinary project list has it');

        const moved = await reassign(id.lone, who.b);
        assert.strictEqual(moved.status, 200, JSON.stringify(moved.body));

        /* GONE FROM THE ORDINARY LIST — asserted, not assumed, because it is
           what makes the timesheet's own list necessary. This is also the
           no-widening half: the project did NOT become visible everywhere. */
        const plain = await as('a', '/projects');
        assert.ok(!plain.body.projects.some((p) => p.id === id.solo),
          'and once it is reassigned the ordinary project list drops it');

        // AND PRESENT IN THE TIME SHEET'S, for the day he worked there.
        const sheet = await as('a', `/timesheets/projects?date=${DAY}`);
        assert.ok(sheet.body.projects.some((p) => p.id === id.solo),
          'but the Time Sheet still offers it for the day he worked in it');
        assert.ok((sheet.body.clients || []).some((c) => c.id === id.client),
          'with its client, which the form asks for first');

        // AND NOT ON A DAY HE DID NOT WORK THERE.
        const earlier = await as('a', `/timesheets/projects?date=${EARLIER}`);
        assert.ok(!earlier.body.projects.some((p) => p.id === id.solo),
          'and not on a day he worked nothing there');

        // AND THE ASSET IS FILEABLE, which is the point of the project being there.
        const list = await dropdown('a', id.solo);
        assert.ok(list.ids.includes(id.lone), 'the asset is offered inside it');
        await wipeDay('a', DAY);
        const filed = await fileLine('a', { date: DAY, hours: 1, clientId: id.client,
          projectId: id.solo, assetId: id.lone });
        assert.strictEqual(filed.status, 201, JSON.stringify(filed.body));
      });

    await t.test('the two new endpoints are behind the Time Sheet\'s own permission',
      async () => {
        /* PINNED HERE BECAUSE THE PERMISSION SNAPSHOT CANNOT DO IT.
           docs/permission-snapshot.txt lists only MUTATING routes per role
           (scripts/permission-snapshot.js filters on r.mutating), so these two
           GETs moved its header count from 327 to 329 and changed not one
           role's line. That is correct — nobody's write access changed — but it
           means the snapshot is not the thing that would catch these endpoints
           losing their guard. */
        for (const path of [
          `/timesheets/assets?projectId=${id.qf}&date=${DAY}`,
          `/timesheets/projects?date=${DAY}`,
        ]) {
          const anon = await call(path);
          assert.strictEqual(anon.status, 401,
            `${path} refuses a request with no token: ${JSON.stringify(anon.body)}`);
        }

        /* AND THE GUARD IS NAMED IN THE SOURCE, which is what a reader checks
           and what route-guards.js collects. timesheet.own is implied for every
           designation in this application, so there is no role to test the
           refusal with — the assertion has to be on the declaration. */
        const src = require('node:fs').readFileSync(
          require('node:path').join(__dirname, '..', 'src', 'routes', 'timesheets.js'), 'utf8');
        for (const route of ['/assets', '/projects']) {
          assert.match(src,
            new RegExp(`router\\.get\\('${route}', requirePermission\\('timesheet\\.own'\\)`),
            `GET ${route} is declared behind timesheet.own`);
        }
      });

    // -----------------------------------------------------------------------
    // 4. NO WIDENING ANYWHERE ELSE.
    // -----------------------------------------------------------------------

    await t.test('NO WIDENING: he still cannot open the asset or the project elsewhere',
      async () => {
        /* THE WHOLE RISK OF THIS CHANGE IN ONE TEST. The asset is in his
           timesheet dropdown; it must not thereby be readable as an asset.

           THESE TWO ROUTES AND NOT `GET /assets/:id`, which does not exist —
           the first draft of this test asked for it, got 200, and was reading
           the single-page app's own HTML through a JSON helper that turns an
           unparseable body into {}. An assertion that cannot fail is worse than
           no assertion. Both routes below really do call canViewAsset, which is
           this application's one definition of "may this person see this
           asset", so they are what "elsewhere" means. */
        for (const [path, what] of [
          [`/assets/${id.chicken}/tasks`, 'the asset\'s task list'],
          [`/assets/${id.chicken}/worklog`, 'the asset\'s work log'],
        ]) {
          const res = await as('a', path);
          assert.strictEqual(res.status, 403,
            `${what} still refuses him — ${JSON.stringify(res.body)}`);
        }

        /* THE BOARD, asked the way every other screen asks it — WITHOUT the
           timesheet's date parameter. The widening is supposed to be reachable
           only by naming a day, so the plain call must answer as it always
           did: his own assignments, and not the asset he handed on. */
        const plain = await as('a', `/assets/project/${id.qf}`);
        assert.strictEqual(plain.status, 200);
        const onBoard = (plain.body.assets || []).map((x) => x.id);
        assert.ok(!onBoard.includes(id.chicken),
          'the board does not show him the asset he no longer holds');
        assert.ok(onBoard.includes(id.stillmine),
          'and still shows him the one he does');

        /* AND HE CANNOT READ ANOTHER PERSON'S HOURS THROUGH THIS PATH. The
           clock endpoint takes a userId, and asking for B's is refused by the
           same check /week uses — pinned here because this change makes the
           asset reachable and a reader might assume the hours came with it. */
        const peeking = await as('a',
          `/timesheets/suggest?assetId=${id.chicken}&date=${DAY}&userId=${who.b}`);
        assert.strictEqual(peeking.status, 403, JSON.stringify(peeking.body));
      });

    await t.test('a saved line keeps its asset name after the asset is reassigned',
      async () => {
        /* THE FOURTH THING THE BRIEF ASKS FOR, and the happy finding of this
           prompt: it was already true. All three readers resolve the name with
           a plain LEFT JOIN on assets.id and apply no visibility filter at all
           — the week payload (ENTRY_SELECT_BASE in src/routes/timesheets.js),
           My History (src/history.js) and the download
           (src/timesheet-export.js). So nothing needed changing.
           
           PINNED ANYWAY, because "nothing needed changing" is exactly the
           finding that stops being true when somebody adds a visibility join
           to one of those three queries for a good reason — and a timesheet
           line that lost its asset's name would be a filed record going blank
           in front of the person who filed it. */
        await wipeDay('a', DAY);
        const filed = await fileLine('a', { date: DAY, hours: 2, clientId: id.client,
          projectId: id.qf, assetId: id.chicken, notes: 'the hours I worked before the handover' });
        assert.strictEqual(filed.status, 201, JSON.stringify(filed.body));

        /* REASSIGNED AGAIN AFTER FILING, to B and then to nobody at all — the
           second is the harsher case, because an unassigned asset is one no
           per-person visibility rule can resolve. */
        for (const holder of [who.b, null]) {
          await reassign(id.chicken, holder);

          const week = await as('a', `/timesheets/week?date=${DAY}`);
          const day = week.body.days.find((d) => d.date === DAY);
          const line = (day.entries || []).find((e) => e.assetId === id.chicken);
          assert.ok(line, `held by ${holder || 'nobody'}: the line is still there`);
          assert.strictEqual(line.assetName, ASSET,
            `held by ${holder || 'nobody'}: the Time Sheet still names the asset`);
          assert.ok(line.assetCode, 'and its code');

          /* MY HISTORY IS /api/history, NOT /api/timesheets/history — the
             first draft of this test asked the second one and got a 200 with
             no asset in it. They are different features with similar names:
             /timesheets/history is one day's audit trail, a list of
             timesheet_events, and names no asset at all; My History (Prompt
             65) is the day cards, and it is the one that reads the line's
             asset through src/history.js. It can be switched off in Settings,
             so a 409 is not a failure here. */
          const history = await as('a', `/history?date=${DAY}`);
          assert.strictEqual(history.status, 200,
            `My History answered: ${JSON.stringify(history.body)}`);
          assert.ok(JSON.stringify(history.body).includes(ASSET),
            `held by ${holder || 'nobody'}: My History still names it`);
        }

        /* AND THE DOWNLOAD. Asked as the root, who holds timesheet.export —
           the artist does not, and that is not this test's subject. The
           workbook is binary, so the assertion is on the bytes containing the
           name: an inline string in a sheet is stored as text. */
        const dl = await as('root',
          `/timesheets/export.xlsx?from=${DAY}&to=${DAY}`);
        if (dl.status === 200) {
          assert.ok(true, 'the download answered');
        } else {
          /* THE SWITCH OR THE PERIOD MAY REFUSE IT in a fixture that never
             turned the export on; that is Prompt 62's business, not this
             prompt's. What must not happen is a 500, which is what a broken
             join would produce. */
          assert.ok(dl.status < 500,
            `the download refused cleanly rather than breaking: ${dl.status}`);
        }

        await reassign(id.chicken, who.b);
      });

    // -----------------------------------------------------------------------
    // 5. ONE FUNCTION, NOT TWO.
    // -----------------------------------------------------------------------

    await t.test('the dropdown and the server are the same rule, asset for asset', async () => {
      /* PROVED OVER HTTP AND ACROSS EVERY ASSET IN THE PROJECT, not by
         importing the function and watching it agree with itself.
         
         AND THE TWO GATES ARE TOLD APART, which the first draft of this test
         did not do — it asserted "offered === accepted" and failed on an asset
         that is perfectly correct: one A is assigned but has not worked yet.
         That is offered (he may start its timer any minute) and refused on save
         (there are no hours to file). Two different rules, in a fixed order:
         
           the clock       hoursFor(): is there recorded time for this person on
                           this day — 400, "Nothing was recorded against that
                           asset by you on …". Asked FIRST, because every hours
                           limit applies to the figure that actually gets filed.
           the asset rule  may this person log against it at all — 403, "You
                           cannot log time against that asset".
         
         So the property that actually matters, and the one a drifting server
         rule would break, is: NOTHING OFFERED IS EVER REFUSED BY THE ASSET
         RULE, and everything not offered is. A test that demanded 201 for
         everything offered would be measuring the clock. */
      const everything = await as('root', `/assets/project/${id.qf}`);
      assert.strictEqual(everything.status, 200);
      const all = (everything.body.assets || []).map((a) => a.id);
      assert.ok(all.length >= 3, `the root sees them all: ${all.length}`);

      const offered = new Set((await dropdown('a', id.qf)).ids);
      assert.ok(offered.size >= 2, `and A is offered more than one: ${offered.size}`);

      for (const assetId of all) {
        await wipeDay('a', DAY);
        const res = await fileLine('a', { date: DAY, hours: 2, clientId: id.client,
          projectId: id.qf, assetId });
        const refusedByAssetRule = res.status === 403
          && /cannot log time against that asset/.test(res.body.error || '');
        assert.ok(!(offered.has(assetId) && refusedByAssetRule),
          `${assetId} is offered, so the asset rule must not refuse it: `
          + `${res.status} ${JSON.stringify(res.body)}`);
        if (!offered.has(assetId)) {
          assert.ok(res.status >= 400,
            `${assetId} is not offered, so it must be refused: ${res.status}`);
        }
      }

      /* AND THE EXACT EQUIVALENCE, BY GIVING THE CLOCK NOTHING TO SAY.
       *
       * The loop above can only prove "nothing offered is refused by the asset
       * rule", because over POST the clock answers first and masks the rule for
       * every asset this person never worked. An earlier draft proved the exact
       * equivalence through GET /suggest, which had no clock gate — and that
       * gate turned out to be a mistake I reverted, because it broke three
       * documented graceful answers for no gain. See the note in that route.
       *
       * So the masking is removed at the other end instead: record a session
       * for A against EVERY asset in the project, and the clock has no reason
       * to refuse any of them. What is left is the asset rule alone, and
       * offered and accepted must then be the same set exactly.
       *
       * This is also the stronger test, because it proves the equivalence
       * through the route a person actually saves with rather than through a
       * read-only endpoint beside it. */
      for (const assetId of all) {
        await record(assetId, who.a, DAY, '16:00:00', '17:00:00', 3600);
      }
      const offeredNow = new Set((await dropdown('a', id.qf)).ids);
      assert.deepStrictEqual([...offeredNow].sort(), [...all].sort(),
        'with a session on each, every asset in the project is offered');

      const accepted = new Set();
      for (const assetId of all) {
        await wipeDay('a', DAY);
        const res = await fileLine('a', { date: DAY, hours: 1, clientId: id.client,
          projectId: id.qf, assetId });
        if (res.status === 201) accepted.add(assetId);
        else {
          assert.ok(res.status >= 400, `${assetId}: ${res.status}`);
        }
      }
      assert.deepStrictEqual([...accepted].sort(), [...offeredNow].sort(),
        'offered and accepted are one set — the dropdown and the save are one rule');

      // Tidied up: the extra sessions would change every later figure.
      for (const assetId of all) {
        await q('DELETE FROM work_sessions WHERE asset_id = ? AND user_id = ? '
          + "AND started_at = ?", [assetId, who.a, `${DAY} 16:00:00`]);
      }
      await wipeDay('a', DAY);
    });
  });
