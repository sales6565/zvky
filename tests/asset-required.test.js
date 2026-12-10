/* PROMPT 79: AN ASSET IS MANDATORY ON PROJECT-WORK LINES.
 *
 * ===========================================================================
 * WHAT THE OWNER ASKED FOR. On Timesheet > Add a line, the Asset dropdown is
 * optional today — it opens on "No specific asset" and a line filed that way
 * is project time against nothing in particular. It becomes mandatory for
 * every user, and it stays HIDDEN for the kinds of line that have no asset by
 * design: Project Meeting, TL Action, every Non-Project category, and the
 * system-generated Leave and On Site lines.
 *
 * ===========================================================================
 * WHAT THESE TESTS ARE REALLY ABOUT, which is not "a field is required".
 *
 *   1. THE EXEMPTIONS ARE THE FEATURE. Four kinds of line must keep having no
 *      asset, and each of them is a line somebody files every week. Getting
 *      the requirement right and an exemption wrong makes Leave, or a lead's
 *      review, or a meeting unfilable — which is worse than the optional field
 *      this prompt replaces. So the table below walks every kind, both ways,
 *      and the switch is part of the table rather than a separate test.
 *
 *   2. THE SERVER'S ACCEPTED SET AND THE DROPDOWN'S OFFERED SET ARE ONE RULE.
 *      The brief says the server must use "the same rule that feeds the
 *      dropdown today (never a wider rule)". A wider rule is not a theoretical
 *      flaw: it means an asset nobody was offered can be filed against from a
 *      crafted request, and the asset's own hours then carry somebody else's
 *      time. Proved by fetching the dropdown and then trying every asset in
 *      the project through the real route — over HTTP, so neither side is the
 *      other's copy.
 *
 *   3. LEGACY LINES ARE NOT COLLATERAL. Thousands of asset-less project lines
 *      exist in a production studio. They are not rewritten, not deleted, and
 *      their hours stay editable — because a day whose hours must come to
 *      exactly the requirement cannot be fixed if the line holding the wrong
 *      figure has become read-only. But changing what such a line IS needs an
 *      asset like anything new.
 *
 *   4. OFF MEANS EXACTLY TODAY. Not "today, but with the visibility check" —
 *      exactly today. The first draft of the rule got this wrong and two
 *      suites caught it; the table pins it so a third draft cannot.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { config, resetSchema, startServer, stopServer, api, openStudio, sql,
  systemClientId, SKIP_REASON } = require('./helpers');

const timesheetSettings = require('../src/timesheet-settings');
const sheets = require('../src/timesheets');

const cfg = config('assetreq');
const PASSWORD = 'Asset-Required-1!';
const PAGE = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

/* ---- the setting, as a value -------------------------------------------- */

test('the switch is on by default and is its own setting', () => {
  assert.strictEqual(timesheetSettings.DEFAULTS.requireAssetOnProjectWork, true,
    'ON by default, which is what the brief asks for');

  /* TURNING IT OFF LEAVES EVERYTHING ELSE ALONE. The timesheet settings are
     saved as one row, so a validator that reset a neighbour would turn this
     switch into a way of clearing the studio's day limits. */
  const v = timesheetSettings.validate({ requireAssetOnProjectWork: false },
    { ...timesheetSettings.DEFAULTS });
  assert.strictEqual(v.ok, true, JSON.stringify(v));
  assert.strictEqual(v.value.requireAssetOnProjectWork, false);
  assert.strictEqual(v.value.maxDayHours, timesheetSettings.DEFAULTS.maxDayHours);
  assert.strictEqual(v.value.hoursRuleEnabled, timesheetSettings.DEFAULTS.hoursRuleEnabled);
  assert.strictEqual(v.value.projectMeeting, timesheetSettings.DEFAULTS.projectMeeting);
  assert.strictEqual(v.value.tlAction, timesheetSettings.DEFAULTS.tlAction);

  /* AND IT IS A BOOLEAN, not a string that happens to be truthy. A settings
     row read back as 'false' would be a switch that cannot be turned off. */
  const back = timesheetSettings.validate({ requireAssetOnProjectWork: true },
    { ...timesheetSettings.DEFAULTS, requireAssetOnProjectWork: false });
  assert.strictEqual(back.value.requireAssetOnProjectWork, true);
});

test('the audit sentence names the switch, and the sentence is not the record', () => {
  /* THE CLAUSE, PINNED DIRECTLY. A mutation run deleted it from summarise()
     and nothing failed: the end-to-end audit case asserts the switch's own
     short field in `changes`, which is the part that cannot be clipped, so it
     passed with the sentence silent about the rule. Both halves matter and
     neither covers the other, so each is now asserted where it lives. */
  const on = timesheetSettings.summarise(
    { ...timesheetSettings.DEFAULTS, loggableDays: [1, 2, 3, 4, 5], loggableDayShort: ['Mon'],
      requireAssetOnProjectWork: true });
  const off = timesheetSettings.summarise(
    { ...timesheetSettings.DEFAULTS, loggableDays: [1, 2, 3, 4, 5], loggableDayShort: ['Mon'],
      requireAssetOnProjectWork: false });
  assert.match(on, /asset required on project work on/);
  assert.match(off, /asset required on project work OFF/);

  /* AND IT IS THE LAST CLAUSE, which is a requirement rather than an accident.
     describeChange() diffs these clauses POSITION BY POSITION and src/activity
     .js clips every logged value at 200 characters — a sentence this one
     already exceeds — so a clause inserted in the middle pushes a later one
     out of the clipped window and the log silently stops recording changes to
     it. That is not hypothetical: it is what happened when this clause first
     went in beside the download switch, and tests/timesheet-hours-rule.test.js
     caught the exact-hours field vanishing from the entry. */
  assert.ok(on.endsWith('asset required on project work on'),
    `appended, not inserted: the sentence ends "${on.slice(-60)}"`);
  assert.ok(on.length > 200,
    'and the sentence is already past the clip, which is why the short field exists');
});

/* ---- the form, read off the page ---------------------------------------- */

test('the page asks the server whether an asset is mandatory, and never decides itself', () => {
  /* ONE FUNCTION READS THE SWITCH, out of the week payload. A second reader
     is how a page comes to disagree with the server about what it will
     accept. */
  const readers = PAGE.match(/requireAsset/g) || [];
  assert.ok(readers.length >= 3, 'the page reads the flag');
  assert.match(PAGE, /function tlAssetRequired\(\)\{[\s\S]*?wd\.requireAsset === false/,
    'tlAssetRequired() is where the switch is read');

  /* AND THE THREE EXEMPTIONS ARE THE SERVER'S THREE, in the same function. */
  const fn = PAGE.slice(PAGE.indexOf('function tlAssetRequired()'),
    PAGE.indexOf('function tlAssetBlank()'));
  assert.match(fn, /tl_kind'\)\.value !== 'project'/, 'non-project time is exempt');
  assert.match(fn, /tl_action'\)\.checked/, 'a TL Action is exempt');
  assert.match(fn, /pmTicked\(\)/, 'a Project Meeting is exempt');
});

test('"No specific asset" is offered from one place, and not while an asset is mandatory', () => {
  /* THE OPTION IS THE REFUSAL. Four places build the asset list; every one of
     them has to ask, because one that still typed the literal would be a form
     offering the choice the server refuses. */
  const sites = PAGE.match(/<option value="">No specific asset<\/option>/g) || [];
  assert.strictEqual(sites.length, 1,
    'the wording exists once — inside tlAssetBlank(), for the switch being off');
  const blank = PAGE.slice(PAGE.indexOf('function tlAssetBlank()'),
    PAGE.indexOf('function tlAssetBlank()') + 400);
  assert.match(blank, /tlAssetRequired\(\)/);
  assert.match(blank, /Choose an asset/, 'and the placeholder replaces it when one is needed');

  /* NOBODY BUILDS THE LIST WITHOUT ASKING. Counted rather than eyeballed. */
  const calls = PAGE.match(/tlAssetBlank\(\)/g) || [];
  assert.ok(calls.length >= 5,
    `every builder calls it (found ${calls.length}: the four lists plus its own use)`);
});

test('Add line is shut while a required asset is unchosen, by the one function that shuts it', () => {
  const gate = PAGE.slice(PAGE.indexOf('function tlSyncSaveState()'),
    PAGE.indexOf('function tlLockHours('));
  assert.match(gate, /tlAssetRequired\(\) && !document\.getElementById\('tl_asset'\)\.value/,
    'the asset reason');
  assert.match(gate, /btn\.disabled = true/);
  /* AND THE OTHER REASON IS STILL THERE. Two reasons, one button: a second
     function deciding it is how a button comes to be enabled for one reason
     while disabled for another. */
  assert.match(gate, /field\.readOnly && Number\.isFinite\(typed\) && typed > left/,
    'the time-left reason, unchanged');
});

test('the hours stay the clock\'s: choosing no asset does not open the field for typing', () => {
  const handler = PAGE.slice(PAGE.indexOf("document.getElementById('tl_asset').addEventListener('change'"));
  assert.match(handler.slice(0, 900), /tlLockHours\(tlAssetRequired\(\), \{ flag: false \}\)/,
    'read-only while an asset is mandatory and none is chosen');
  /* AND THE RESTORE PATH TOO, which is the one that used to leak: un-ticking
     TL Action handed back a typeable field whatever the studio had set. */
  const restore = PAGE.slice(PAGE.indexOf('function tlRestoreAssetField()'),
    PAGE.indexOf('function tlHelpText('));
  assert.match(restore, /tlLockHours\(tlAssetRequired\(\), \{ flag: false \}\)/);

  /* THE HELPER TEXT NO LONGER PROMISES A TYPED FIGURE FOR PROJECT WORK. */
  assert.match(PAGE, /Project work is logged against an asset/);
  const promise = /time with no asset are typed in/g;
  const left = PAGE.match(promise) || [];
  assert.strictEqual(left.length, 1,
    'the old sentence survives once, for the switch being off');
});

test('the switch is on the Super Admin Settings screen, and is always sent', () => {
  /* THE CONTROL ITSELF. A setting the server honours and no screen offers is a
     setting a studio cannot change — which is how I nearly shipped this: the
     rule, the route and the form were all done before anybody could turn it
     off. */
  assert.match(PAGE, /id="tso_requireAssetOnProjectWork"/, 'the check box exists');
  assert.match(PAGE, /s\.requireAssetOnProjectWork\?' checked':''/,
    'and it is drawn from the saved value, not left to default');
  assert.match(PAGE, /Require an asset on project-work\s+lines/,
    'labelled the way the brief names it');

  /* SENT ON EVERY SAVE. The validator reads an absent boolean as "leave it as
     it was", so a page that only sent it when ticked would leave a studio that
     turned it on unable to turn it back off. Same trap exportEnabled and the
     hours rule each carry a comment about. */
  const save = PAGE.slice(PAGE.indexOf('maxDayHours: val(\'maxDayHours\')'));
  assert.match(save.slice(0, 2000),
    /requireAssetOnProjectWork:\s*\n?\s*document\.getElementById\('tso_requireAssetOnProjectWork'\)\.checked/,
    'the save body carries it unconditionally');
});

test('the empty list says who can fix it, and the legacy marker is drawn', () => {
  assert.match(PAGE, /You have no assets in this project to log time against\. Ask your Team Lead to assign one, '\s*\n?\s*\+ 'or use Non-Project or Project Meeting\./,
    'the brief\'s own sentence, for a project with nothing to log against');
  assert.match(PAGE, /Select the asset you worked on\./, 'and the message under the field');
  assert.match(PAGE, /ts-noasset">No asset</, 'the legacy marker in the week\'s list');
  /* NOT ON A LINE THAT HAS NO ASSET BY DESIGN, and not while the switch is
     off — either would be calling correct lines defective. */
  const marker = PAGE.slice(PAGE.indexOf('AND "NO ASSET" ON A LEGACY LINE'),
    PAGE.indexOf('ts-noasset">No asset<') + 40);
  assert.match(marker, /!e\.tlActionLabel/);
  assert.match(marker, /requireAsset !== false/);
});

/* ===========================================================================
 * AGAINST A REAL DATABASE AND A REAL SERVER.
 */
test('an asset is mandatory on project work, end to end', { skip: cfg ? false : SKIP_REASON },
  async (t) => {
    let server;
    const token = {};
    const people = {};
    const id = {};
    const call = (p, opts = {}) => api(server.base, p, opts);
    const as = (who, p, opts = {}) => api(server.base, p, { ...opts, token: token[who] });
    const q = (text, params) => sql(cfg, text, params);
    const gate = require('../src/timesheet-gate');

    /* A WORKING DAY, WALKED BACK FROM TODAY. The studio logs Monday to Friday,
       so a fixed offset is a weekend two days in seven and the window refuses
       it long before any of this is consulted. */
    const workingDay = (skip = 0) => {
      let found = 0;
      for (let back = 0; back < 14; back += 1) {
        const date = gate.shiftDays(gate.istDate(), -back);
        if ([1, 2, 3, 4, 5].includes(new Date(`${date}T00:00:00Z`).getUTCDay())) {
          if (found === skip) return date;
          found += 1;
        }
      }
      throw new Error('no working day in a fortnight');
    };
    const DAY = () => workingDay(0);

    const line = (who, body) => as(who, '/timesheets/entries', { method: 'POST', body });
    const patch = (who, entryId, body) =>
      as(who, `/timesheets/entries/${entryId}`, { method: 'PATCH', body });
    const setSwitch = async (on) => {
      const res = await as('root', '/admin/settings/timesheet', { method: 'PUT',
        body: { maxDayHours: 24, minLineHours: 0.25, maxLineHours: 24,
          loggableDays: [1, 2, 3, 4, 5], requireAssetOnProjectWork: on } });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return res.body;
    };
    /* THE TIMER'S OWN ROWS. A line against an asset is worth whatever the
       timer recorded, so a fixture that files one has to have recorded it. */
    const record = (asset, { userId, on, from = '10:00:00', to = '12:00:00', seconds = 7200 }) =>
      q(`INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)
         VALUES (UUID(), ?, ?, 1, ?, ?, ?, 'submitted')`,
      [asset, userId, `${on} ${from}`, `${on} ${to}`, seconds]);
    const wipeDay = async (who, date) => {
      const week = await as(who, `/timesheets/week?date=${date}`);
      const day = week.body.days.find((d) => d.date === date);
      if (!day) return;
      if (day.locked) await as(who, '/timesheets/reopen', { method: 'POST', body: { date } });
      const again = await as(who, `/timesheets/week?date=${date}`);
      for (const e of again.body.days.find((d) => d.date === date).entries) {
        await as(who, `/timesheets/entries/${e.id}`, { method: 'DELETE' });
      }
    };

    t.before(async () => {
      await resetSchema(cfg);
      server = await startServer(cfg, {
        BOOTSTRAP_TOKEN: 'asset-req-token',
        WORK_HOURS_SWEEP_MINUTES: '0', EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
      });
      await call('/auth/bootstrap', { method: 'POST', body: {
        token: 'asset-req-token', name: 'Root', email: 'root@ar.test', password: PASSWORD } });
      const login = async (email) => (await call('/auth/login', {
        method: 'POST', body: { email, password: PASSWORD } })).body.token;
      token.root = await login('root@ar.test');
      people.root = (await as('root', '/auth/me')).body.user.id;
      await openStudio(server.base, token.root);
      id.client = await systemClientId(server.base, token.root);

      for (const [who, role] of [['ana', 'game_artist'], ['bo', 'game_artist'],
        ['lee', 'team_lead']]) {
        const made = await call('/users', { token: token.root, method: 'POST',
          body: { name: who, email: `${who}@ar.test`, role, password: PASSWORD } });
        assert.strictEqual(made.status, 201, JSON.stringify(made.body));
        people[who] = made.body.user.id;
        token[who] = await login(`${who}@ar.test`);
      }

      const mkProject = async (key, name, leadIds = []) => {
        const r = await as('root', '/projects', { method: 'POST',
          body: { name, clientId: id.client, teamLeadIds: leadIds } });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        id[key] = r.body.project.id;
      };
      /* TWO PROJECTS. Lee leads Alpha, which is what makes a TL Action line
         filable; Beta exists so "an asset from another project" is a real
         asset and not an invented id. */
      await mkProject('alpha', 'Alpha', [people.lee]);
      await mkProject('beta', 'Beta');
      for (const [project, user] of [
        [id.alpha, people.ana], [id.beta, people.ana],
        [id.alpha, people.bo], [id.beta, people.bo],
      ]) {
        await q('INSERT IGNORE INTO project_members (project_id, user_id) VALUES (?,?)',
          [project, user]);
      }

      /* THREE ASSETS IN ALPHA, deliberately assigned to different people:
         Ana's, Bo's, and one in Beta. An artist sees their own assignments
         only, so Bo's asset is the one Ana must not be able to file against
         even though she can name its id. */
      const mkAsset = async (key, project, name, assignee) => {
        const r = await as('root', `/assets/project/${project}`, { method: 'POST',
          body: { name, type: 'character', assigneeId: assignee } });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        id[key] = r.body.asset.id;
      };
      await mkAsset('anaAsset', id.alpha, 'River Spirit', people.ana);
      await mkAsset('boAsset', id.alpha, 'Stone Golem', people.bo);
      await mkAsset('betaAsset', id.beta, 'Night Heron', people.ana);
      /* A FOURTH, ADDED BY PROMPT 81 and never worked by Ana.
         
         It is what "an asset this person may not log against" needs now. The
         three above all have her recorded time on them — the loop below records
         against each — and since Prompt 81 recorded time on a day is ITSELF
         what grants an asset for that day, so none of them can be the refusal
         case any more. This one has no session of hers, ever. */
      await mkAsset('untouchedAsset', id.alpha, 'Clay Sentinel', people.bo);

      await setSwitch(true);
    });
    t.after(async () => { if (server) await stopServer(server); });

    /* ---- the column and the payload ------------------------------------- */

    await t.test('the setting has a column, and the week payload publishes it', async () => {
      const col = await q(
        `SELECT COLUMN_NAME AS c, COLUMN_DEFAULT AS d FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_settings'
            AND COLUMN_NAME = 'require_asset_on_project_work'`);
      assert.strictEqual(col.length, 1, 'the migration added the column');
      assert.strictEqual(String(col[0].d), '1', 'defaulting to on');

      /* THE PAGE LEARNS IT FROM THE WEEK IT ALREADY FETCHES. A second request
         on every visit to the tab, just to learn whether to label a field,
         would be a request for nothing. */
      const week = await as('ana', `/timesheets/week?date=${DAY()}`);
      assert.strictEqual(week.status, 200, JSON.stringify(week.body));
      assert.strictEqual(week.body.workingDay.requireAsset, true);

      await setSwitch(false);
      const off = await as('ana', `/timesheets/week?date=${DAY()}`);
      assert.strictEqual(off.body.workingDay.requireAsset, false);
      await setSwitch(true);
    });

    /* ---- the table ------------------------------------------------------ */

    await t.test('every kind of line, with the switch on and off', async () => {
      const day = DAY();
      /* THE TIMER RECORDED TIME AGAINST ALL THREE ASSETS, FOR ANA, and that is
         a fixture decision the table depends on.
         
         hoursFor() runs before the asset rule — it has to, because every limit
         below it applies to the figure that actually gets filed — so an asset
         with NO recorded time is refused for that before the asset rule is
         ever asked. The refusal is correct either way, but it would mean this
         table measured the clock rather than the rule. Recording against all
         three makes every row reach the rule.
         
         That Ana has hours on an asset now assigned to Bo is not contrived: it
         is what a reassignment leaves behind, and it is the exact case that
         caught the first draft of this rule. */
      for (const asset of [id.anaAsset, id.boAsset, id.betaAsset]) {
        await record(asset, { userId: people.ana, on: day });
      }

      /* ONE ROW PER KIND OF LINE, and the two columns are the two switch
         positions. Written as data because the point is the SHAPE of the
         answer across the whole set: a requirement that caught an exemption
         would show up here as a 422 in a row that should read 201, which is
         much harder to miss than a failing assertion in a test of its own. */
      const KINDS = [
        ['project work, with an asset',
          { hours: 2, clientId: id.client, projectId: id.alpha, assetId: () => id.anaAsset },
          201, 201],
        ['project work, with no asset',
          { hours: 2, clientId: id.client, projectId: id.alpha },
          422, 201],
        ['a Project Meeting',
          { hours: 1.5, clientId: id.client, projectId: id.beta, projectMeeting: true },
          201, 201],
        /* OFF ACCEPTS ALL THREE OF THESE, and that is not a bug in this test.
           Today a line may name any asset id the caller likes; "OFF restores
           today's optional behaviour exactly" is the brief's own wording, and
           a check that survived the switch would make off STRICTER than today
           rather than identical to it. The three 201s below are what the
           studio is choosing when it turns the rule off. */
        ['an asset from another project',
          { hours: 2, clientId: id.client, projectId: id.alpha, assetId: () => id.betaAsset },
          400, 201],
        /* WORKED BY ANA, HELD BY BO — AND NOW ACCEPTED (Prompt 81).
           
           THIS ROW READ 403 UNTIL PROMPT 81, AND IT WAS THE BUG. The comment
           above the record() loop already said that Ana having hours on an
           asset now assigned to Bo "is what a reassignment leaves behind" —
           and this row then asserted that she could not file them. That is
           precisely the owner's report: a person who worked an asset,
           submitted it and watched it be handed on could not file the time his
           own clock had recorded.
           
           So the expectation is 201 on both settings now. Time she recorded on
           that day is hers to file, whoever holds the asset today. */
        ['an asset she worked but no longer holds',
          { hours: 2, clientId: id.client, projectId: id.alpha, assetId: () => id.boAsset },
          201, 201],
        /* AND THE REFUSAL CASE, which needs an asset she never touched.
           
           REFUSED AT 400 BY THE CLOCK rather than 403 by the visibility rule,
           and the ordering is the point: hoursFor() runs before the asset rule,
           so an asset with no recorded time is refused for having no hours
           before it is ever asked who may log against it. That was true before
           Prompt 81 too; what changed is that the 403 is no longer reachable
           through this route at all, because "recorded time on the day" is now
           itself what grants an asset. The visibility refusal is proved
           directly against GET /suggest instead, which has no clock gate —
           see tests/timesheet-worked-assets.test.js. */
        ['an asset she never worked',
          { hours: 2, clientId: id.client, projectId: id.alpha,
            assetId: () => id.untouchedAsset },
          /* 400 ON BOTH SETTINGS, and the second one is worth a word because I
             expected 201 and was wrong. The clock's zero-hours refusal does NOT
             branch on the switch — only the ADVICE at the end of its sentence
             does (hoursFor(): with the rule on it says to start the timer, with
             it off it says to file the hours without naming an asset). So an
             asset with no recorded time is refused either way, which is the
             behaviour that predates all of this. */
          400, 400],
        /* AND AN ASSET THAT DOES NOT EXIST IS REFUSED BY THE CLOCK, not by
           the asset rule, on either setting — because it cannot have recorded
           time and hoursFor() asks about recorded time first. loggableAsset()
           answers 404 for it, and that answer is a backstop this route cannot
           reach: an id with no asset has no work_sessions rows either. Pinned
           at 400 rather than wished to 404, so the ordering is recorded
           instead of discovered again later. */
        ['an asset that does not exist',
          { hours: 2, clientId: id.client, projectId: id.alpha,
            assetId: () => '00000000-0000-0000-0000-000000000000' },
          400, 400],
      ];
      /* AND EVERY NON-PROJECT CATEGORY, FROM THE WEEK PAYLOAD — which is the
         server's own list, including each category's ACTIVE sub-options.
         
         Not from src/timesheets.js's exports: those read a settings cache that
         is loaded by the server process, and this test process has no database
         connection of its own, so requiresSubOption() answered "no" here for a
         category the server then refused for want of one. Asking the running
         server means a category a studio adds is in this table on the next run
         with nothing to edit here, and the answer is never a stale copy. */
      const payload = await as('ana', `/timesheets/week?date=${day}`);
      assert.strictEqual(payload.status, 200, JSON.stringify(payload.body));
      const categories = payload.body.workingDay.nonProjectTypes || payload.body.nonProjectTypes;
      assert.ok(categories && categories.length, `the week lists the categories: ${
        JSON.stringify(Object.keys(payload.body.workingDay))}`);
      for (const category of categories) {
        const body = { hours: 1, nonProject: category.key };
        if ((category.subOptions || []).length) body.nonProjectSub = category.subOptions[0].key;
        KINDS.push([`non-project: ${category.key}`, body, 201, 201]);
      }

      const results = { on: [], off: [] };
      for (const on of [true, false]) {
        await setSwitch(on);
        for (const [what, template, wantOn, wantOff] of KINDS) {
          await wipeDay('ana', day);
          const body = { date: day, ...template };
          if (typeof body.assetId === 'function') body.assetId = body.assetId();
          const res = await line('ana', body);
          const want = on ? wantOn : wantOff;
          results[on ? 'on' : 'off'].push([what, res.status]);
          assert.strictEqual(res.status, want,
            `${what}, switch ${on ? 'on' : 'off'}: wanted ${want}, got ${res.status} `
            + JSON.stringify(res.body));
          if (want === 422) {
            assert.strictEqual(res.body.code, 'ASSET_REQUIRED', JSON.stringify(res.body));
            assert.strictEqual(res.body.field, 'assetId');
            assert.match(res.body.error, /Select the asset you worked on/);
          }
          /* AND WHICH RULE ANSWERED, where the status alone cannot say. Two
             different refusals return 400 here, and a test that read only the
             number would pass while the asset rule was never reached. */
          if (on && what === 'an asset from another project') {
            assert.match(res.body.error, /not in the project you chose/,
              'the asset rule answered, not the clock');
          }
          if (on && what === 'an asset she never worked') {
            assert.match(res.body.error, /Nothing was recorded against that asset by you/,
              'the clock answered, which is the only rule this asset can reach');
          }
          if (what === 'an asset that does not exist') {
            assert.match(res.body.error, /Nothing was recorded against that asset/,
              'the clock answered, which is all this id can reach');
            /* AND THE ADVICE AT THE END FOLLOWS THE SWITCH. With the rule on,
               the old sentence recommended filing project time with no asset —
               a refusal recommending a second refusal. */
            if (on) assert.match(res.body.error, /start the timer on it and the hours follow/);
            else assert.match(res.body.error, /without naming an asset and the figure is yours/);
          }
        }
      }
      await setSwitch(true);

      /* THE ONE ROW THAT DIFFERS BETWEEN THE TWO COLUMNS IS THE RULE ITSELF,
         plus the three asset checks that only exist while it is on. Asserted
         as a set so that a rule leaking into the switch-off column — which is
         the mistake the first draft made — fails here rather than in whichever
         suite happens to file an asset-less line next. */
      const differs = results.on
        .filter(([what, status], i) => status !== results.off[i][1])
        .map(([what]) => what).sort();
      assert.deepStrictEqual(differs, [
        'an asset from another project',
        'project work, with no asset',
      ], 'off changes nothing else about what can be filed');
      /* TWO ROWS NOW, NOT THREE — PROMPT 81 TOOK ONE OUT OF THIS LIST and the
         reason is the fix rather than a loosening.
         
         "an asset this person may not log against" used to differ between the
         columns: 403 with the rule on, 201 with it off. There is no such row
         any longer, because the two assets that could play the part now have
         different answers that are the SAME on both settings — one she worked
         (201 either way: her recorded time is hers to file) and one she never
         worked (400 either way: the clock refuses it before the rule is
         asked). The switch still governs whether an asset is REQUIRED and
         whether its project is checked, which is what the two remaining rows
         are. */
    });

    await t.test('a non-project line can never carry a project, which is what exempts it',
      async () => {
        /* THE INVARIANT THE RULE LEANS ON, pinned here because it lives in
           another function.
           
           assetIsRequiredOn() ends with `Boolean(line.projectId)`, so a
           non-project line is exempt because it HAS no project — not because
           of the `if (line.nonProject) return false` above it, which a
           mutation run proved cannot fire. That makes this refusal, in
           validateEntry, the thing actually protecting every Leave, Training
           and Idle line in the studio from a mandatory asset. Loosen it and
           the guard stops being a backstop and starts being the only defence,
           so it is asserted where somebody changing it will see it. */
        await setSwitch(true);
        const res = await line('ana', { date: DAY(), hours: 1, nonProject: 'admin',
          clientId: id.client, projectId: id.alpha });
        assert.strictEqual(res.status, 400, JSON.stringify(res.body));
        assert.match(res.body.error, /either project work or non-project time, not both/);
        assert.strictEqual(res.body.field, 'nonProject');
      });

    await t.test('a lead\'s TL Action line needs no asset, with the switch on', async () => {
      const day = DAY();
      await wipeDay('lee', day);
      /* TL ACTION IS ITS OWN KIND and its hours come from the review
         sessions, not from a clock on an asset — so this row is not in the
         table above, which files everything as Ana. */
      const res = await line('lee', { date: day, hours: 1, clientId: id.client,
        projectId: id.alpha, tlAction: 'review' });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const week = await as('lee', `/timesheets/week?date=${day}`);
      const entry = week.body.days.find((d) => d.date === day).entries[0];
      assert.strictEqual(entry.assetCode, null, 'and it carries no asset');
      assert.match(entry.tlActionLabel, /^TL · /);
      await wipeDay('lee', day);
    });

    /* ---- the dropdown and the server are one rule ----------------------- */

    await t.test('an asset the dropdown does not offer is refused', async () => {
      const day = DAY();
      await setSwitch(true);

      /* WHAT THIS TEST COMPARES, AND WHY IT CHANGED IN PROMPT 81.
       *
       * It used to fetch GET /assets/project/:id — the board — because that was
       * what the Add-a-line form asked for its asset list. It is not any more:
       * the form asks GET /api/timesheets/assets, which adds the assets this
       * person's clock touched on the chosen DAY. Comparing against the board
       * now would compare the server's rule with a list the form no longer
       * draws, and would fail for the right behaviour.
       *
       * AND IT IS ASKED PER ASSET, INSIDE THE LOOP, which makes the test
       * stronger than it was. The loop records a session against each asset in
       * turn and deletes it afterwards, so the offered set genuinely changes
       * from iteration to iteration — and the equivalence is checked against
       * the list as it stands at that moment rather than against one snapshot
       * taken before any of it.
       */
      const all = (await as('root', `/assets/project/${id.alpha}`)).body.assets.map((a) => a.id);
      assert.ok(all.length >= 3, `the project holds several assets: ${all.length}`);

      let everOffered = 0;
      let everRefused = 0;
      for (const assetId of all) {
        for (const withSession of [true, false]) {
          await wipeDay('ana', day);
          await q('DELETE FROM work_sessions WHERE asset_id = ? AND user_id = ?',
            [assetId, people.ana]);
          if (withSession) await record(assetId, { userId: people.ana, on: day });

          const list = await as('ana',
            `/timesheets/assets?projectId=${id.alpha}&date=${day}`);
          assert.strictEqual(list.status, 200, JSON.stringify(list.body));
          const offered = list.body.assets.map((a) => a.id).includes(assetId);

          const res = await line('ana',
            { date: day, hours: 2, clientId: id.client, projectId: id.alpha, assetId });
          const refusedByRule = res.status === 403
            && /cannot log time against that asset/.test(res.body.error || '');

          if (offered) {
            everOffered += 1;
            assert.ok(!refusedByRule,
              `${assetId} (session: ${withSession}) is offered, so the rule must accept it: `
              + `${res.status} ${JSON.stringify(res.body)}`);
          } else {
            everRefused += 1;
            assert.ok(res.status >= 400,
              `${assetId} (session: ${withSession}) is not offered, so it must be refused: `
              + `${res.status} ${JSON.stringify(res.body)}`);
          }
        }
        await q('DELETE FROM work_sessions WHERE asset_id = ? AND user_id = ?',
          [assetId, people.ana]);
      }
      /* BOTH BRANCHES WERE REACHED, or the loop proved nothing. Without this a
         fixture where every asset happened to be offered would pass while the
         refusal was never exercised once. */
      assert.ok(everOffered > 0 && everRefused > 0,
        `both outcomes occurred: ${everOffered} offered, ${everRefused} refused`);
      await wipeDay('ana', day);
    });

    /* ---- legacy lines --------------------------------------------------- */

    await t.test('a legacy asset-less project line keeps its hours editable', async () => {
      const day = DAY();
      await wipeDay('ana', day);
      await setSwitch(false);
      const made = await line('ana', { date: day, hours: 2, clientId: id.client,
        projectId: id.alpha, notes: 'filed under the old rule' });
      assert.strictEqual(made.status, 201, JSON.stringify(made.body));
      const entryId = made.body.entry.id;
      await setSwitch(true);

      /* THE DEPLOY TOUCHES NOTHING. The line is still there, still asset-less,
         still the hours it was filed with. */
      const week = await as('ana', `/timesheets/week?date=${day}`);
      const entry = week.body.days.find((d) => d.date === day).entries
        .find((e) => e.id === entryId);
      assert.ok(entry, 'the legacy line survived the switch being turned on');
      assert.strictEqual(entry.assetCode, null);
      assert.strictEqual(Number(entry.hours), 2);

      /* ITS HOURS ARE THE PERSON'S TO FIX, which is what lets a day still be
         brought to exactly the required figure. */
      const fixed = await patch('ana', entryId, { hours: 3 });
      assert.strictEqual(fixed.status, 200, JSON.stringify(fixed.body));
      const notes = await patch('ana', entryId, { notes: 'and the note too' });
      assert.strictEqual(notes.status, 200, JSON.stringify(notes.body));

      /* AND SO IS SENDING THE SAME VALUES BACK. "Untouched" is measured
         against the row, not inferred from which fields the request names, so
         a page that posts the whole line on every save is not punished. */
      const same = await patch('ana', entryId,
        { hours: 3, projectId: id.alpha, clientId: id.client });
      assert.strictEqual(same.status, 200, JSON.stringify(same.body));

      /* CHANGING WHAT IT IS NEEDS AN ASSET, like anything new. */
      const moved = await patch('ana', entryId, { projectId: id.beta });
      assert.strictEqual(moved.status, 422, JSON.stringify(moved.body));
      assert.strictEqual(moved.body.code, 'ASSET_REQUIRED');

      /* CHANGING THE KIND IS REFUSED BEFORE THE ASSET RULE IS EVEN REACHED,
         by a rule that predates this prompt: an ordinary line cannot become a
         Project Meeting, it has to be deleted and re-added. Asserted here
         because the brief asks that "any edit that changes the project or the
         kind ... requires an asset", and the honest answer is that for the
         kind there is nothing left to require — the edit is already
         impossible, which is a stricter outcome and not a gap. */
      const kind = await patch('ana', entryId, { projectMeeting: true });
      assert.strictEqual(kind.status, 400, JSON.stringify(kind.body));
      assert.match(kind.body.error, /cannot become a Project Meeting line/);

      /* AND A NEW LINE STILL NEEDS ONE, on the same day beside the legacy one.
         A rule that let the legacy case widen to "this day already has an
         asset-less line" would be no rule at all. */
      const fresh = await line('ana',
        { date: day, hours: 1, clientId: id.client, projectId: id.alpha });
      assert.strictEqual(fresh.status, 422, JSON.stringify(fresh.body));
      assert.strictEqual(fresh.body.code, 'ASSET_REQUIRED');
      await wipeDay('ana', day);
    });

    /* ---- the other writer of timesheet_entries -------------------------- */

    await t.test('system-generated lines are written whatever the switch says', async () => {
      /* THE ONLY OTHER CREATOR PATH (Step 0 item 2): the materialiser in
         src/vacation-timesheet.js, which files a Leave or an On Site line for
         a covered day. It does not go through POST /entries at all — so the
         rule cannot reach it — and both the lines it writes are non-project
         categories, which the first exemption would cover even if it could.
         Driven here through the admin mark that produces one, with the switch
         ON, because "cannot reach it" is a claim about the code and this is
         the claim about the behaviour. */
      await setSwitch(true);
      const day = DAY();
      await wipeDay('bo', day);
      const marked = await as('root', '/admin-dashboard/follow-up/day-status',
        { method: 'POST', body: { userId: people.bo, date: day, kind: 'leave',
          portion: 'full', note: 'asset rule must not touch this' } });
      assert.strictEqual(marked.status, 200, JSON.stringify(marked.body));

      const week = await as('bo', `/timesheets/week?date=${day}`);
      const entries = week.body.days.find((d) => d.date === day).entries;
      assert.strictEqual(entries.length, 1,
        `the materialiser filed its line: ${JSON.stringify(entries)}`);
      assert.strictEqual(entries[0].nonProject, 'leave');
      assert.strictEqual(entries[0].assetCode, null);

      const rows = await q(
        'SELECT system_source, asset_id FROM timesheet_entries WHERE user_id = ? AND entry_date = ?',
        [people.bo, day]);
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].system_source, 'leave');
      assert.strictEqual(rows[0].asset_id, null);

      await as('root', '/admin-dashboard/follow-up/day-status/clear',
        { method: 'POST', body: { userId: people.bo, date: day, reason: 'test over' } });
    });

    await t.test('deleting an asset turns its lines into legacy lines, not refusals',
      async () => {
        /* THE ONE PATH THAT STILL MINTS ASSET-LESS PROJECT LINES after this
           rule ships, and it is not a creator path at all.
           
           src/migrate.js declares `fk_tse_asset ... ON DELETE SET NULL`, so
           deleting an asset empties asset_id on every timesheet line that
           named it. Those lines were filed correctly, under the rule, against
           an asset that existed; what is gone is the asset, not the hours. So
           the right outcome is that they become LEGACY lines — kept, marked
           "No asset" in the week, hours still editable — and that is what this
           asserts. The alternative, refusing to let somebody fix the hours on
           a day whose asset an admin deleted, would make the rule punish the
           wrong person. */
        await setSwitch(true);
        const day = DAY();
        await wipeDay('ana', day);

        const doomed = await as('root', `/assets/project/${id.alpha}`, { method: 'POST',
          body: { name: 'To Be Deleted', type: 'prop', assigneeId: people.ana } });
        assert.strictEqual(doomed.status, 201, JSON.stringify(doomed.body));
        const assetId = doomed.body.asset.id;
        await record(assetId, { userId: people.ana, on: day });

        const made = await line('ana',
          { date: day, hours: 2, clientId: id.client, projectId: id.alpha, assetId });
        assert.strictEqual(made.status, 201, JSON.stringify(made.body));
        const entryId = made.body.entry.id;

        /* DELETED THROUGH THE DATABASE, because whether a route offers this is
           a different question: the constraint is what decides what happens to
           the line, and the constraint is what this is about. */
        await q('DELETE FROM work_sessions WHERE asset_id = ?', [assetId]);
        await q('DELETE FROM assets WHERE id = ?', [assetId]);

        const week = await as('ana', `/timesheets/week?date=${day}`);
        const entry = week.body.days.find((d) => d.date === day).entries
          .find((e) => e.id === entryId);
        assert.ok(entry, 'the line survived the asset being deleted');
        assert.strictEqual(entry.assetCode, null, 'with its asset emptied by the constraint');
        assert.strictEqual(entry.projectName, 'Alpha', 'and its project intact');

        /* AND ITS HOURS ARE STILL THE PERSON'S TO FIX, by the legacy rule —
           which measures "untouched" against the stored row, and the stored
           row now has no asset either. */
        const fixed = await as('ana', `/timesheets/entries/${entryId}`,
          { method: 'PATCH', body: { hours: 1.5 } });
        assert.strictEqual(fixed.status, 200, JSON.stringify(fixed.body));
        await wipeDay('ana', day);
      });

    /* ---- the readers ---------------------------------------------------- */

    await t.test('the readers still work for a line with no asset', async () => {
      const day = DAY();
      await wipeDay('ana', day);
      await setSwitch(false);
      const made = await line('ana', { date: day, hours: 2, clientId: id.client,
        projectId: id.alpha, notes: 'legacy, read by everything' });
      assert.strictEqual(made.status, 201, JSON.stringify(made.body));
      await setSwitch(true);

      /* MY HISTORY (Prompt 65), which reads timesheet_entries with its own
         SELECT and its own LEFT JOIN to assets. */
      const hist = await as('ana', `/history?from=${day}&to=${day}`);
      assert.strictEqual(hist.status, 200, JSON.stringify(hist.body));
      const histDay = (hist.body.days || []).find((d) => d.date === day);
      assert.ok(histDay, `the day is in My History: ${JSON.stringify(hist.body.days)}`);
      const histLine = (((histDay.timesheet || {}).lines) || [])
        .find((e) => /legacy/.test(e.notes || ''));
      assert.ok(histLine, `and the asset-less line is on it: ${JSON.stringify(histDay)}`);
      assert.strictEqual(histLine.assetCode, null, 'with a null asset, not a crash');
      assert.strictEqual(histLine.projectName, 'Alpha', 'and its project still named');

      /* THE DOWNLOAD (Prompts 62, 77). Counted rather than built: the count
         runs the same FROM and the same joins as the workbook — that is the
         whole point of Prompt 77's shared builder — so a legacy line missing
         from the count is a legacy line missing from the file.
         
         THE DAY HAS TO BE SUBMITTED FIRST. The download covers submitted and
         approved days only; a draft day counting as zero is the download
         working correctly, not the legacy line being dropped. */
      const sent = await as('ana', '/timesheets/submit', { method: 'POST', body: { date: day } });
      assert.strictEqual(sent.status, 200, JSON.stringify(sent.body));
      const counted = await as('root',
        `/timesheet/export/count?from=${day}&to=${day}`);
      assert.strictEqual(counted.status, 200, JSON.stringify(counted.body));
      assert.ok(counted.body.lines >= 1,
        `the asset-less line is in the download's rows: ${JSON.stringify(counted.body)}`);

      /* AND THE WEEK ITSELF, which is the page's own reader. */
      const week = await as('ana', `/timesheets/week?date=${day}`);
      assert.strictEqual(week.status, 200);
      const entry = week.body.days.find((d) => d.date === day).entries[0];
      assert.strictEqual(entry.assetCode, null, 'a null asset, not a crash and not an invention');
      assert.strictEqual(entry.projectName, 'Alpha');
      await wipeDay('ana', day);
    });

    /* ---- the audit ------------------------------------------------------ */

    await t.test('turning the switch is recorded, in a field of its own', async () => {
      await setSwitch(true);
      await setSwitch(false);
      const log = await as('root', '/activity?module=settings&limit=40');
      assert.strictEqual(log.status, 200, JSON.stringify(log.body));
      const mine = (log.body.entries || log.body.items || [])
        .filter((e) => /timesheet/i.test(JSON.stringify(e.changes || {}))
          || /timesheet/i.test(e.action || ''));
      assert.ok(mine.length, 'the settings change is in the Activity Log');

      /* ITS OWN SHORT FIELD, and that is not a style preference. Every logged
         value is clipped at 200 characters; the policy sentence already
         reaches that clip, so a clause appended to it would push the switch's
         words past the end and both sides of the diff would read identically —
         which is how a change comes to be logged as no change at all. */
      const withAsset = mine.find((e) => /asset/i.test(JSON.stringify(e.changes || {})));
      assert.ok(withAsset, `a field naming the asset rule: ${JSON.stringify(mine[0])}`);
      const field = Object.entries(withAsset.changes)
        .find(([k]) => /asset/i.test(k));
      assert.ok(field, 'the field is named for the rule');
      assert.ok(String(field[1].from) !== String(field[1].to),
        `both sides of the diff survived the clip: ${JSON.stringify(field)}`);
      await setSwitch(true);
    });

    await t.test('the maximum and the shape of the setting are validated', async () => {
      for (const bad of ['yes', 2, null]) {
        const res = await as('root', '/admin/settings/timesheet', { method: 'PUT',
          body: { maxDayHours: 24, minLineHours: 0.25, maxLineHours: 24,
            loggableDays: [1, 2, 3, 4, 5], requireAssetOnProjectWork: bad } });
        /* A BOOLEAN SETTING TAKES A BOOLEAN. Whether a given deployment's
           validator coerces or refuses, what it must never do is store
           something that reads back as neither true nor false. */
        if (res.status === 200) {
          assert.strictEqual(typeof res.body.settings.requireAssetOnProjectWork, 'boolean',
            `${JSON.stringify(bad)} was coerced to a boolean, not stored raw`);
        } else {
          assert.strictEqual(res.status, 400, JSON.stringify(res.body));
        }
      }
      await setSwitch(true);
    });

    await t.test('no new permission key was added for this', async () => {
      /* THE BRIEF ASKS THIS BE STATED. Filing a line is still
         timesheet.own; the rule narrows what that key can file, it does not
         gate it behind a second one. */
      const catalog = require('../src/permission-catalog');
      const asset = catalog.ALL
        .filter((e) => /asset.*(require|mandator)/i.test(e.key));
      assert.deepStrictEqual(asset, [], 'no key was added');

      const res = await line('ana', { date: DAY(), hours: 1, clientId: id.client,
        projectId: id.alpha });
      assert.strictEqual(res.status, 422, 'and an ordinary artist meets the rule, not a 403');
      assert.strictEqual(res.body.code, 'ASSET_REQUIRED');
    });
  });
