const test = require('node:test');
const assert = require('node:assert');
const sheets = require('../src/timesheets');
const catalog = require('../src/permission-catalog');
const rolePermissions = require('../src/role-permissions');
const { ROLES } = require('../src/reference-defaults');
const { config, resetSchema, startServer, stopServer, api, sql, pdfText, SKIP_REASON, openStudio, assetRuleOff } = require('./helpers');

const cfg = config('timesheet');

// --- the week arithmetic, with no database in sight -------------------------

test('a week runs Monday to Sunday, and one function says so', () => {
  /* Every lock, total, queue and export turns on "which week is this date in".
     Two implementations of that disagree about Sundays first and everything
     afterwards, so there is one. */
  assert.strictEqual(sheets.weekStart('2026-03-02'), '2026-03-02', 'a Monday is its own week');
  assert.strictEqual(sheets.weekStart('2026-03-05'), '2026-03-02', 'a Thursday looks back');
  assert.strictEqual(sheets.weekStart('2026-03-08'), '2026-03-02',
    'and a Sunday belongs to the week it ends, not the one it precedes');
  assert.strictEqual(sheets.weekStart('2026-03-09'), '2026-03-09', 'Monday starts the next');

  const days = sheets.weekDays('2026-03-05');
  assert.strictEqual(days.length, 7);
  assert.deepStrictEqual(days, ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05',
    '2026-03-06', '2026-03-07', '2026-03-08']);

  // Across a month and a year boundary, which is where naive date maths breaks.
  assert.strictEqual(sheets.weekStart('2026-01-01'), '2025-12-29');
  assert.strictEqual(sheets.weekDays('2026-01-01')[6], '2026-01-04');
});

test('totals add up, and round once at the end', () => {
  /* Quarter hours in floating point otherwise show 7.999999999999999 on an
     ordinary week, which is the kind of number that makes somebody distrust
     the whole screen. */
  const t = sheets.totals([
    { date: '2026-03-02', hours: '3.25' },
    { date: '2026-03-02', hours: '2.25' },
    { date: '2026-03-02', hours: '2.50' },
    { date: '2026-03-04', hours: 8 },
  ], '2026-03-05');
  assert.strictEqual(t.perDay['2026-03-02'], 8);
  assert.strictEqual(t.perDay['2026-03-04'], 8);
  assert.strictEqual(t.perDay['2026-03-03'], 0, 'an untouched day is nought, not absent');
  assert.strictEqual(t.week, 16);
  assert.deepStrictEqual(t.overLong, [], 'and nothing here is unusual');
});

test('a line is a number of hours', () => {
  const line = (hours) => sheets.validateEntry({ date: '2026-03-02', hours, clientId: 'c', projectId: 'p' });

  assert.strictEqual(line('3.5').value.hours, 3.5, 'a string from a form');
  assert.strictEqual(line(3).value.hours, 3, 'and a number from a script');
  assert.strictEqual(line(' 7.25 ').value.hours, 7.25, 'trimmed');

  // Nothing typed is not nought hours, it is nothing — and says so.
  for (const empty of ['', '   ', null, undefined]) {
    const verdict = line(empty);
    assert.strictEqual(verdict.ok, false, `${JSON.stringify(empty)} is not an amount`);
    assert.strictEqual(verdict.field, 'hours');
    assert.match(verdict.error, /how many hours/i);
  }
  assert.strictEqual(line('half a day').ok, false, 'and neither is a word');

  // A line of nothing is a line saying nobody worked.
  assert.strictEqual(line(0).ok, false);
  assert.match(line(0).error, /more than nought/i);
  assert.strictEqual(line(-2).ok, false, 'and negative hours are not a correction');
  assert.strictEqual(line(0.1).ok, false, 'below the quarter-hour grain');
  assert.strictEqual(line(0.25).ok, true, 'which a quarter of an hour meets');
  assert.strictEqual(line(25).ok, false, 'and no single line is longer than a day');
  assert.strictEqual(line(24).ok, true);
});

test('the clock rules went with the clock, and nothing pretends otherwise', () => {
  /* Three rules were removed with the Start/End fields, and this pins their
     absence rather than leaving it to be rediscovered as a bug:

       the 09:30-19:00 window   there is no time to be outside it
       the lunch subtraction    there is no span to overlap it
       the overlap check        two hours figures cannot be compared

     The third is a real loss and is written down as one — it caught the single
     arithmetic error a timesheet cannot catch by adding up. */
  const line = (extra) => sheets.validateEntry(
    { date: '2026-03-02', hours: 3, clientId: 'c', projectId: 'p', ...extra });

  // Anything the old form would have refused for being outside the day is now
  // simply not a question the line can be asked.
  assert.strictEqual(line({ startTime: '06:00', endTime: '09:00' }).ok, true,
    'clock fields are ignored, not honoured and not refused');
  const value = line({}).value;
  assert.strictEqual(value.startMin, null, 'and nothing is invented to store');
  assert.strictEqual(value.endMin, null);

  // The functions that implemented the removed rules are gone from the module,
  // so nothing can quietly start calling them again.
  assert.strictEqual(sheets.workedMinutes, undefined, 'the lunch subtraction is gone');
  assert.strictEqual(sheets.overlaps, undefined, 'and so is the overlap check');
  // These two survive: rows filed before the change still hold a span, and the
  // week view still prints one.
  assert.strictEqual(typeof sheets.clockLabel, 'function');
  assert.strictEqual(typeof sheets.parseClock, 'function');
});

test('eight hours is a warning, and under eight is silent', () => {
  /* Soft, as the studio chose. A genuinely long day exists, and a form that
     refuses one teaches somebody to log eight and go home late. */
  /* THE SPLIT IS PART OF THE DAY NOW, and the whole object is still pinned
     rather than loosened to a field check: these two lines are project work, so
     all nine hours land in `project` and the other two sums are nought. That is
     the assertion that would fail if a line's kind were ever misclassified. */
  assert.deepStrictEqual(sheets.dayTotal([{ hours: 5 }, { hours: 4 }]),
    { hours: 9, lines: 2, overLong: true, maxHours: 8, project: 9, nonProject: 0, idle: 0,
      idleByRemark: [] });
  /* And an idle day, to show which sum moves — now with the breakdown by remark
     beside it. These lines carry none, which is what every Idle line filed
     before the second dropdown existed looks like, so the hours group under
     "not stated" rather than being invented an answer. */
  assert.deepStrictEqual(sheets.dayTotal([{ hours: 5, nonProject: 'idle' }, { hours: 4 }]),
    { hours: 9, lines: 2, overLong: true, maxHours: 8, project: 4, nonProject: 0, idle: 5,
      idleByRemark: [{ key: null, label: 'not stated', stated: false, hours: 5 }] });
  assert.strictEqual(sheets.dayTotal([{ hours: 8 }]).overLong, false, 'exactly eight is not over');
  // A half day is an ordinary thing and worth no words at all.
  assert.strictEqual(sheets.dayTotal([{ hours: 4 }]).overLong, false);
  assert.strictEqual(sheets.dayTotal([]).overLong, false);
});

test('a weekend line is refused outright', () => {
  /* It used to be taken and marked. The studio does not work weekends, so a
     Saturday is no longer a day the sheet has — and the domain layer is where
     that is decided, so the API and the form give one answer.
     
     WHICH DAYS IS A SETTING NOW, and the default is the Monday-to-Friday this
     case was written against — so the behaviour asserted here is unchanged and
     only the sentence moved. It used to read "the studio does not work
     weekends", from an isWeekend() built on the date alone; it is now built from
     the studio's loggable days, so a studio that logs Saturdays reads a refusal
     that matches its own settings instead of one contradicting them. The regex
     follows the new sentence rather than being loosened: what matters is that it
     names the day it refused. */
  const sat = sheets.validateEntry({ date: '2026-03-07', hours: 2, nonProject: 'admin' });
  assert.strictEqual(sat.ok, false);
  assert.strictEqual(sat.field, 'date');
  assert.match(sat.error, /nothing can be logged on a Saturday/i);
  assert.match(sat.error, /The studio logs hours on Monday, Tuesday, Wednesday, Thursday, Friday/,
    'and says which days it does accept');
  assert.strictEqual(sheets.validateEntry({ date: '2026-03-08', hours: 2, nonProject: 'admin' }).ok, false);
  assert.strictEqual(sheets.validateEntry({ date: '2026-03-06', hours: 2, nonProject: 'admin' }).ok, true);

  // The week offers five days, and six when a weekend day already has hours.
  assert.strictEqual(sheets.workingDays('2026-03-04').length, 5);
  assert.strictEqual(sheets.workingDays('2026-03-04', { alsoShow: ['2026-03-07'] }).length, 6);
  // weekDays still spans seven — the RANGE a week is read over has not changed.
  assert.strictEqual(sheets.weekDays('2026-03-04').length, 7);
});
test('a clock time is minutes past midnight IST, and never an instant', () => {
  /* The decision the whole timezone requirement rests on. Stored as minutes,
     09:30 is 09:30 to a server in UTC and to somebody logging in from
     California, with no conversion anywhere and no daylight saving to get
     wrong. */
  assert.strictEqual(sheets.parseClock('09:30'), 570);
  assert.strictEqual(sheets.parseClock('9:30'), 570, 'a single-digit hour is the same time');
  assert.strictEqual(sheets.clockLabel(570), '09:30');
  assert.strictEqual(sheets.clockLabel(1140), '19:00');
  for (const bad of ['25:00', '10:70', 'noon', '', null, '10']) {
    assert.strictEqual(sheets.parseClock(bad), null, `${bad} is not a clock time`);
  }
  // Round trip, at every quarter of the working day.
  for (let m = sheets.DAY_START; m <= sheets.DAY_END; m += 15) {
    assert.strictEqual(sheets.parseClock(sheets.clockLabel(m)), m);
  }
});

test('a line is project work or non-project time, never both and never neither', () => {
  const at = (extra) => ({ date: '2026-03-02', hours: 3, ...extra });

  const ok = sheets.validateEntry(at({ clientId: 'c', projectId: 'p' }));
  assert.strictEqual(ok.ok, true, JSON.stringify(ok));
  assert.strictEqual(ok.value.hours, 3, 'and the duration is the number that was typed');

  const category = sheets.validateEntry(at({ nonProject: 'leave' }));
  assert.strictEqual(category.ok, true);
  assert.strictEqual(category.value.clientId, null);

  /* Both is the one that matters: a row carrying a client and "Leave" would be
     counted twice or thrown away depending on which report ran. */
  const both = sheets.validateEntry(at({ clientId: 'c', projectId: 'p', nonProject: 'leave' }));
  assert.strictEqual(both.ok, false);
  assert.match(both.error, /either project work or non-project time/);

  const neither = sheets.validateEntry(at({}));
  assert.strictEqual(neither.ok, false);
  assert.strictEqual(neither.field, 'clientId');

  // A client on its own is half an answer; the project is what the hours hang off.
  const noProject = sheets.validateEntry(at({ clientId: 'c' }));
  assert.strictEqual(noProject.ok, false);
  assert.strictEqual(noProject.field, 'projectId');

  const madeUp = sheets.validateEntry(at({ nonProject: 'sabbatical' }));
  assert.strictEqual(madeUp.ok, false);
  assert.strictEqual(madeUp.field, 'nonProject');
});

test('every designation can fill in its own timesheet', () => {
  /* The one permission in this application that starts ON for everybody. A
     studio that keeps timesheets keeps them for everyone, and an account that
     cannot record its own week cannot be paid from this system. */
  const without = ROLES.filter((r) => !rolePermissions.defaultsFor(r.key).has('timesheet.own'));
  assert.deepStrictEqual(without.map((r) => r.label), [],
    'these designations cannot record their own hours');

  // And the other three are grants, not defaults, for everybody below a lead.
  const artists = ROLES.filter((r) => /Game Artist/.test(r.label));
  assert.ok(artists.length);
  for (const artist of artists) {
    const held = rolePermissions.defaultsFor(artist.key);
    assert.ok(!held.has('timesheet.team'), `${artist.label} should not read the team's by default`);
    assert.ok(!held.has('timesheet.all'), `${artist.label} should not read the studio's by default`);
  }

  // Super Admin holds the whole catalogue, these four included, without anybody
  // toggling anything.
  const superAdmin = rolePermissions.defaultsFor('super_admin');
  /* Three, not four. timesheet.approve went with the step it gated — see the
     note where it used to sit in src/permission-catalog.js. */
  assert.ok(!catalog.KEYS.includes('timesheet.approve'),
    'a permission that gates nothing must not be grantable');
  for (const key of ['timesheet.own', 'timesheet.team', 'timesheet.all']) {
    assert.ok(catalog.KEYS.includes(key), `${key} must be in the catalogue`);
    assert.ok(superAdmin.has(key), `Super Admin must hold ${key}`);
  }

  // Team Lead gets team + approve, which is the studio's "lead and above".
  const lead = rolePermissions.defaultsFor('team_lead');
  assert.ok(lead.has('timesheet.team'), 'a lead reads their team\'s hours');
  assert.ok(!lead.has('timesheet.approve'), 'and has nothing to approve');
  assert.ok(!lead.has('timesheet.all'), 'but not the whole studio');
});

// --- against a live server ---------------------------------------------------

test('the timesheet', { skip: cfg ? false : SKIP_REASON }, async (t) => {
  const PASSWORD = 'Timesheet-Test-1!';
  const MON = '2026-03-02';        // a Monday
  /* A Saturday, kept because two subtests are about the studio not working
     weekends. Everything else that used it wanted "some day of this week" and
     now names a weekday, since a weekend line is refused. */
  const SAT = '2026-03-07';
  const FRI = '2026-03-06';
  let server;
  const token = {};
  const people = {};
  let clientId;
  let projectId;
  let assetId;

  const call = (path, options) => api(server.base, path, options);
  const as = (who, path, options = {}) => call(path, { ...options, token: token[who] });
  const add = (who, body) => as(who, '/timesheets/entries', { method: 'POST', body });
  const week = async (who, userId) => (await as(who,
    `/timesheets/week?date=${MON}${userId ? `&userId=${userId}` : ''}`)).body;
  const dayOf = async (who, date, userId) =>
    (await week(who, userId)).days.find((d) => d.date === date);

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'ts-token' });
    await call('/auth/bootstrap', { method: 'POST',
      body: { token: 'ts-token', name: 'Root', email: 'root@zvky.test', password: PASSWORD } });
    const login = async (email) => (await call('/auth/login', {
      method: 'POST', body: { email, password: PASSWORD } })).body.token;
    token.root = await login('root@zvky.test');
    /* Hold the studio open for this suite.
     *
     * Recorded time is now the part of a session inside the studio's working
     * window, so a suite that starts a timer and expects a number would assert
     * something different at nine at night than at eleven in the morning. This
     * pins that one input; see openStudio in tests/helpers.js. */
    await openStudio(server.base, token.root);
    /* PROMPT 79's ASSET RULE OFF: this suite is not about the asset field, and
       uses project work with no asset as its ordinary line. See assetRuleOff
       in tests/helpers.js for the whole of that reasoning. */
    await assetRuleOff(server.base, token.root);

    clientId = (await as('root', '/clients')).body.clients[0].id;
    projectId = (await as('root', '/projects', { method: 'POST',
      body: { clientId, name: 'Nightgarden' } })).body.project.id;

    /* hop holds a designation that has settings.working_hours by default and
       is not Super Admin, so the permission can actually be switched off for
       it — which is the only way to prove the endpoint reads that key and
       not the branding one beside it. */
    for (const [who, role] of [['lee', 'team_lead'], ['ana', 'game_artist'],
      ['bo', 'game_artist'], ['hop', 'head_of_production']]) {
      const made = await as('root', '/users', { method: 'POST',
        body: { name: who, email: `${who}@zvky.test`, role, password: PASSWORD, projectId } });
      assert.strictEqual(made.status, 201, JSON.stringify(made.body));
      people[who] = made.body.user.id;
      token[who] = await login(`${who}@zvky.test`);
    }
    // Ana reports to Lee; Bo reports to nobody, which is what makes the team
    // scope testable rather than assumed.
    await as('root', `/users/${people.ana}`, { method: 'PATCH',
      body: { reportsToId: people.lee, teamLeadId: people.lee } });
    assetId = (await as('root', `/assets/project/${projectId}`, { method: 'POST',
      body: { name: 'River Spirit', type: 'character', assigneeId: people.ana } })).body.asset.id;
    /* An asset line is now worth whatever the timer recorded, so the fixture
       has to have run the timer. Two hours on the Monday, which is what the
       lines below used to type by hand. */
    await record(assetId, 7200, { on: MON, from: '10:00:00', to: '12:00:00' });
  });

  /* The timer, without the endpoints: an asset line's hours are read from
     work_sessions now, so a test that files one has to put a stretch there
     first. Closed and submitted, because that is the ordinary case. */
  const record = (asset, seconds, { userId = people.ana, on = MON, from = '10:00:00', to = '12:00:00' } = {}) =>
    sql(cfg,
      `INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)
       VALUES (UUID(), ?, ?, 1, ?, ?, ?, 'submitted')`,
      [asset, userId, `${on} ${from}`, `${on} ${to}`, seconds]);
  t.after(() => stopServer(server));

  await t.test('a day takes several lines, and the hours add up', async () => {
    const lines = [
      { date: MON, hours: 2, clientId, projectId, assetId, notes: 'Rough pass' },
      { date: MON, hours: 1, clientId, projectId },
      /* Training carries a second dropdown now, so a line against it names a
         type — a category with active sub-options requires one. */
      { date: '2026-03-03', hours: 3, nonProject: 'training',
        nonProjectSub: 'training_training_2d_art' },
    ];
    for (const line of lines) {
      const made = await add('ana', line);
      assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    }
    const mine = await week('ana');
    const monday = mine.days.find((d) => d.date === MON);
    assert.strictEqual(monday.hours, 3, '2 plus 1');
    assert.strictEqual(monday.overLong, false);
    assert.strictEqual(mine.days.find((d) => d.date === '2026-03-03').hours, 3);
    assert.strictEqual(mine.weekHours, 6);

    const first = monday.entries.find((e) => e.notes === 'Rough pass');
    assert.strictEqual(Number(first.hours), 2);
    assert.strictEqual(first.projectName, 'Nightgarden');
    assert.ok(first.assetCode);
    /* No clock labels on a line filed as hours. Empty rather than "00:00",
       which is what rendering a null minute would print and which reads as
       midnight rather than as absent. */
    assert.strictEqual(first.startLabel, '');
    assert.strictEqual(first.endLabel, '');

    /* ONE RULE BECAME SIX, and the point of this assertion is unchanged.
     *
     * It pinned `{ timezone, maxHours }` to say that the clock times and the
     * lunch hour had gone with the clock fields — "a payload still carrying
     * them would mean a form still drawing them". That claim is still what is
     * being made, and the NEGATIVE half of it is now asserted directly rather
     * than by the object being exactly two fields: dayStart, dayEnd, lunchStart
     * and lunchEnd must not be here.
     *
     * What IS here is the studio's Time Sheet policy, because the form has to
     * quote it: which days hours may be logged on, the line limits, and the two
     * filing windows. Those were constants and a hardcoded isWeekend() before,
     * so the form said "Monday to Friday" and "8 hours" in words while the
     * server decided from somewhere else. Keeping the deep-equal and adding the
     * fields keeps this honest both ways — a seventh field appearing fails here
     * and has to be justified. */
    for (const gone of ['dayStart', 'dayEnd', 'lunchStart', 'lunchEnd']) {
      assert.ok(!(gone in mine.workingDay), `${gone} went with the clock fields`);
    }
    assert.deepStrictEqual(mine.workingDay, {
      timezone: 'IST',
      maxHours: 8,
      loggableDays: [1, 2, 3, 4, 5],
      loggableDayNames: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
      minLineHours: 0.25,
      maxLineHours: 24,
      // Null is "no limit", which is what this application did before the two
      // windows existed and what a studio that has not set one still gets.
      backdateDays: null,
      futureDays: null,
      /* AND WHETHER THE TL ACTION BOX EXISTS AT ALL, published with the rest of
         the policy so the form does not fetch the settings separately. True on
         a fresh install, which is this fixture. It is only the studio-wide
         switch: the page still asks can() for the key, and the server still
         asks which projects this person leads. */
      tlAction: true,
      /* AND THE OTHER HALF OF IT, published beside tlAction and for the same
         reason: the form draws one box or the other from the same payload. True
         on a fresh install, which is this fixture. It too is only the
         studio-wide switch — the page still asks can() for the key, and the
         server still asks whether this person leads the project, because the
         box a non-lead gets is this one and the box a lead gets is the one
         above. */
      projectMeeting: true,
      /* AND WHETHER AN ASSET IS MANDATORY ON PROJECT WORK (Prompt 79), which
         the form reads to label the field, drop "No specific asset" from it
         and shut Add line until one is chosen. FALSE here because this suite
         turns the studio switch off in t.before — its fixture files lines with
         no asset by design, which is the behaviour the switch restores — and
         pinned in this deep-equal so that turning the switch off is visible in
         the payload rather than an absence somebody has to infer. */
      requireAsset: false,
      /* AND WHETHER THE DOWNLOAD BUTTON EXISTS AT ALL, published beside
         tlAction for exactly the same reason and justified here as that
         deep-equal demands: the Timesheet tab already fetches this payload to
         draw the week, and a second request on every visit to the tab just to
         learn whether to draw one button would be a request for nothing. True
         on a fresh install, which is this fixture. Also only the studio-wide
         switch: the page still asks can('timesheet.export'), and
         /api/timesheet/export refuses regardless — which is what makes hiding
         the button a courtesy rather than the rule. */
      exportEnabled: true,
      /* AND THE EXACT-HOURS RULE'S TWO FIELDS, published for the same reason as
         the two above and justified here as this deep-equal demands: the week
         payload is what the Timesheet tab already fetches, and the progress bar
         it draws has to know whether the rule exists at all before it draws
         anything. The PER-DAY numbers are on each day (see day.hoursRule), not
         here — these two are the studio-wide facts: is it on, and from when.
         Off with no date on a fresh install, which is this fixture, and which
         is what makes the feature inert until a Super Admin starts it. */
      hoursRuleEnabled: false,
      hoursRuleFrom: null,
    });
  });

  await t.test('a line filed before the change keeps its clock', async () => {
    /* The reason start_min and end_min were relaxed rather than dropped. Hours
       are paid from this table, and the span is the record of what somebody
       claimed — a schema tidy-up that deletes it is destroying evidence. */
    const before = await add('ana', { date: '2026-03-04', hours: 2, clientId, projectId });
    await sql(cfg, 'UPDATE timesheet_entries SET start_min = 600, end_min = 720 WHERE id = ?',
      [before.body.entry.id]);

    const day = await dayOf('ana', '2026-03-04');
    const old = day.entries.find((e) => e.id === before.body.entry.id);
    assert.strictEqual(old.startLabel, '10:00', 'the older row still reads as it was written');
    assert.strictEqual(old.endLabel, '12:00');
    assert.strictEqual(Number(old.hours), 2, 'and its hours are unchanged');

    // New rows leave the columns empty rather than inventing a span.
    const fresh = await sql(cfg, 'SELECT start_min, end_min FROM timesheet_entries WHERE id = ?',
      [(await add('ana', { date: '2026-03-04', hours: 1, clientId, projectId })).body.entry.id]);
    assert.strictEqual(fresh[0].start_min, null);
    assert.strictEqual(fresh[0].end_min, null);
  });

  await t.test('nothing checks a clock any more', async () => {
    /* Every rule that needed two times, gone — asserted through the endpoint,
       because a rule can survive in a route after it has left the module.
       
       The overlap is the one that stings: two lines claiming the same three
       hours are now both accepted, and nothing in the application can tell.
       Written down as a fact of the design rather than left to be found. */
    const early = await add('ana', { date: '2026-03-05', hours: 3, clientId, projectId, notes: 'Before nine' });
    assert.strictEqual(early.status, 201, 'work outside the old 09:30-19:00 window is taken');

    const twice = await add('ana', { date: '2026-03-05', hours: 3, clientId, projectId, notes: 'Same hours again' });
    assert.strictEqual(twice.status, 201, 'and so is a second line that would once have overlapped');
    assert.strictEqual((await dayOf('ana', '2026-03-05')).hours, 6,
      'both count, which is the whole cost of losing the clock');

    // Clock fields sent by an old client are ignored, not honoured.
    const stale = await add('ana', {
      date: '2026-03-05', hours: 1, clientId, projectId, startTime: '03:00', endTime: '04:00' });
    assert.strictEqual(stale.status, 201);
    const row = await sql(cfg, 'SELECT start_min FROM timesheet_entries WHERE id = ?',
      [stale.body.entry.id]);
    assert.strictEqual(row[0].start_min, null, 'and leave nothing behind');
  });

  await t.test('the hours offered are what THIS DAY came to, not what the asset came to', async () => {
    /* THE REVERSAL, AND THE BUG IT FIXES.
     *
     * This subtest used to assert the opposite: that a day's line was worth the
     * asset's whole recorded time for this person, less everything they had
     * ever filed against it. Three hours on Monday and one on Tuesday therefore
     * offered FOUR AND A HALF on Monday — and filed it, because the field is
     * locked and the server recalculates — and then refused Tuesday's line as
     * "already on your timesheet". A timesheet line is a day, a person and an
     * asset, so the figure is that day's.
     *
     * THE PROPERTY THE OLD RULE BOUGHT IS KEPT, and the last assertion here is
     * it: what gets filed across the days still equals what was recorded,
     * exactly once. The old rule needed the whole-asset total to achieve that
     * because the day figure DROPPED any stretch running past midnight; that is
     * fixed at the source now — such a stretch is split between the two days —
     * so the days add up on their own.
     */
    const day = '2026-03-09';
    const other = '2026-03-10';
    const assetId = (await as('root', `/assets/project/${projectId}`, { method: 'POST',
      body: { name: 'Three Day Job', type: 'prop', assigneeId: people.ana } })).body.asset.id;
    const mk = async (startedAt, endedAt, seconds, userId = people.ana) => sql(cfg,
      `INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)
       VALUES (UUID(), ?, ?, 1, ?, ?, ?, 'submitted')`,
      [assetId, userId, startedAt, endedAt, seconds]);

    // Two stretches on one day — a hold in the middle — and one the day after.
    await mk(`${day} 10:00:00`, `${day} 12:00:00`, 7200);
    await mk(`${day} 14:00:00`, `${day} 15:30:00`, 5400);
    await mk(`${other} 09:00:00`, `${other} 10:00:00`, 3600);

    const ask = async (who, date) =>
      (await as(who, `/timesheets/suggest?assetId=${assetId}&date=${date}`)).body;

    const s1 = await ask('ana', day);
    assert.strictEqual(s1.onThisDay, 3.5, 'the two stretches that happened on this day');
    assert.strictEqual(s1.logged, 0, 'none of it filed yet');
    assert.strictEqual(s1.hours, 3.5, 'so that is what is offered — not the 4.5 the asset came to');
    assert.strictEqual(s1.date, day, 'and the answer says which day it is for');
    /* THE WHOLE-ASSET TOTAL IS NOT IN THE ANSWER AT ALL. It was `recorded`, and
       it was the figure the field was filled from. A timesheet context has no
       business showing it. */
    assert.strictEqual(s1.recorded, undefined, 'the asset\'s own total is gone from this payload');

    /* THE NUMBER IS STILL THE SERVER'S. The field is locked, so what the
       request carries is ignored — filing here with a typed 9 files the three
       and a half this person recorded that day. */
    const filed = await add('ana', { date: day, hours: 9, clientId, projectId, assetId });
    assert.strictEqual(filed.status, 201);
    assert.strictEqual(Number(filed.body.entry.hours), 3.5,
      'the day\'s calculated figure, not the 9 the request asked for');

    // And the next day offers its own hour, where before it was refused outright.
    const s2 = await ask('ana', other);
    assert.strictEqual(s2.onThisDay, 1, 'that day\'s own stretch');
    assert.strictEqual(s2.logged, 0, 'nothing filed against it on that day');
    assert.strictEqual(s2.hours, 1);
    const second = await add('ana', { date: other, hours: 1, clientId, projectId, assetId });
    assert.strictEqual(second.status, 201, JSON.stringify(second.body));
    assert.strictEqual(Number(second.body.entry.hours), 1);

    // Filed once per day: asking again offers nothing rather than the same hour twice.
    const s3 = await ask('ana', other);
    assert.strictEqual(s3.logged, 1);
    assert.strictEqual(s3.hours, null, 'nothing left on that day');
    const again = await add('ana', { date: other, hours: 1, clientId, projectId, assetId });
    assert.strictEqual(again.status, 400);
    assert.match(again.body.error, /already on your timesheet for that day/i);

    /* THE STUDIO'S SIXTH TESTING STEP, as an equation rather than a reading:
       what was filed equals what was recorded. Two lines now instead of one,
       and the sum is the same. */
    const banked = await sql(cfg,
      'SELECT COALESCE(SUM(hours),0) AS h FROM timesheet_entries WHERE user_id = ? AND asset_id = ?',
      [people.ana, assetId]);
    assert.strictEqual(Number(banked[0].h), 4.5, 'filed hours equal recorded hours, with no double count');

    /* A STRETCH ACROSS MIDNIGHT IS SPLIT, which is what the old per-day reading
       got wrong — it dropped the row and left the hours to be picked up by the
       whole-asset total. 22:30 to 01:30 IST is an hour and a half on each side,
       and the two halves add up to the stretch. */
    const across = '2026-03-11';
    const next = '2026-03-12';
    await mk(`${across} 17:00:00`, `${across} 20:00:00`, 10800);  // 22:30 to 01:30 IST
    const first = await ask('ana', across);
    const after = await ask('ana', next);
    assert.strictEqual(first.onThisDay, 1.5, 'the part before midnight');
    assert.strictEqual(after.onThisDay, 1.5, 'and the part after it');
    assert.strictEqual(first.onThisDay + after.onThisDay, 3, 'which add up to the stretch, exactly');
    assert.strictEqual(first.crossing, 1, 'and the caller is told the day holds part of a stretch');
    assert.strictEqual(after.crossing, 1);

    /* Somebody else's hours on the same asset are not yours to file. After a
       hand-over the asset's Time Spent includes the previous holder; this
       figure must not, and the two are allowed to differ. */
    await mk(`${day} 16:00:00`, `${day} 18:00:00`, 7200, people.bo);
    assert.strictEqual((await ask('ana', day)).onThisDay, 3.5, 'still only Ana\'s own stretches');
    assert.strictEqual((await ask('bo', day)).onThisDay, 2);
    assert.strictEqual((await ask('bo', day)).hours, 2, 'and Bo is offered his own two hours');

    /* An asset with nothing recorded on that day offers nothing, which is not
       an error — AND IT HAS TO BE ONE SHE IS ASSIGNED (Prompt 81).
       
       This used to be an unassigned asset called 'Untouched' that nobody held.
       Since Prompt 81 the clock endpoint is gated by the same rule as the
       dropdown and the save — are you assigned it today, or did your clock
       touch it on this day — so an asset that is neither is now a 403 rather
       than a zero. The behaviour this assertion is about is still worth
       pinning, so it is pinned on an asset that really is on offer: assigned
       to Ana, with no session of hers on THIS day. Zero hours on an asset you
       hold is an ordinary morning, not an error. */
    const idle = (await as('root', `/assets/project/${projectId}`, { method: 'POST',
      body: { name: 'Untouched', type: 'prop', assigneeId: people.ana } })).body.asset.id;
    const nothing = (await as('ana', `/timesheets/suggest?assetId=${idle}&date=${day}`)).body;
    assert.strictEqual(nothing.hours, null);
    assert.strictEqual(nothing.onThisDay, 0);

    /* AND THE ASSET NOBODY HOLDS AND SHE NEVER WORKED IS REFUSED, which is the
       other half of the same change and is asserted rather than left implied:
       the endpoint and the dropdown answer the same question now, so an asset
       the dropdown would not offer cannot be asked about. */
    const strangerId = (await as('root', `/assets/project/${projectId}`, { method: 'POST',
      body: { name: 'Nobody\'s', type: 'prop' } })).body.asset.id;
    const stranger = await as('ana', `/timesheets/suggest?assetId=${strangerId}&date=${day}`);
    assert.strictEqual(stranger.status, 403, JSON.stringify(stranger.body));
    const refused = await add('ana', { date: day, hours: 1, clientId, projectId, assetId: idle });
    assert.strictEqual(refused.status, 400);
    assert.match(refused.body.error, /Nothing was recorded against that asset by you on/,
      'and the refusal names the day, not the asset\'s whole history');
    assert.match(refused.body.error, /without naming an asset/,
      'and says how to file time the timer never saw');

    /* More filed than the clock recorded can no longer be TYPED — the field is
       locked — but the rows filed before the lock still exist, and the
       subtraction has to clamp at nothing rather than go negative into an
       input that would refuse it. */
    const overfilled = (await as('root', `/assets/project/${projectId}`, { method: 'POST',
      body: { name: 'Overfiled', type: 'prop', assigneeId: people.ana } })).body.asset.id;
    await record(overfilled, 3600, { on: '2026-03-12', from: '10:00:00', to: '11:00:00' });
    const one = await add('ana', { date: '2026-03-12', hours: 4, clientId, projectId, assetId: overfilled });
    assert.strictEqual(Number(one.body.entry.hours), 1, 'the hour recorded, not the four asked for');
    await sql(cfg, 'UPDATE timesheet_entries SET hours = 4 WHERE id = ?', [one.body.entry.id]);
    const clamped = (await as('ana', `/timesheets/suggest?assetId=${overfilled}&date=2026-03-12`)).body;
    assert.strictEqual(clamped.onThisDay, 1);
    assert.strictEqual(clamped.logged, 4);
    assert.strictEqual(clamped.hours, null, 'nothing left, and never a negative number');

    /* NOT a suggestion. A request asking for six hours against an asset gets
       the day's figure or a refusal — the studio asked for the figure to be
       non-negotiable, and a lock the API ignores is not one. */
    const overfilled2 = (await as('root', `/assets/project/${projectId}`, { method: 'POST',
      body: { name: 'Six Requested', type: 'prop', assigneeId: people.ana } })).body.asset.id;
    /* Tuesday the 17th, which nothing else in this file touches. The Friday the
       13th is deliberately left empty: two subtests further down use it for
       "an empty day is not a submission" and for a day that is still open. */
    await record(overfilled2, 7200, { on: '2026-03-17', from: '10:00:00', to: '12:00:00' });
    const typed = await add('ana', { date: '2026-03-17', hours: 6, clientId, projectId, assetId: overfilled2 });
    assert.strictEqual(typed.status, 201);
    assert.strictEqual(Number(typed.body.entry.hours), 2, 'the two hours recorded, not the six asked for');
    /* And the same six against a day the timer never ran on that asset is
       refused rather than filed — which is the old rule's loophole closed: it
       would have offered those two hours on any day at all. A refusal files
       nothing, so the 18th is left as empty as it was found. */
    const elsewhere = await add('ana', { date: '2026-03-18', hours: 6, clientId, projectId,
      assetId: overfilled2 });
    assert.strictEqual(elsewhere.status, 400);
    assert.match(elsewhere.body.error, /Nothing was recorded against that asset by you on/);
  });

await t.test('the calculated figure cannot be edited round either', async () => {
    /* The field being locked in the form is a convenience; the lock is the
       API's. A PATCH is the obvious way round a disabled input, so it applies
       the same subtraction — with this row's own hours left out of it, or an
       edit that changed only the notes would shrink the line to nothing. */
    const day = '2026-03-16';
    const asset = (await as('root', `/assets/project/${projectId}`, { method: 'POST',
      body: { name: 'Not Yours To Type', type: 'prop', assigneeId: people.ana } })).body.asset.id;
    await record(asset, 9000, { on: day, from: '10:00:00', to: '12:30:00' });   // 2.5h

    const line = await add('ana', { date: day, hours: 8, clientId, projectId, assetId: asset });
    assert.strictEqual(Number(line.body.entry.hours), 2.5, 'the recorded figure on the way in');

    const edited = await as('ana', `/timesheets/entries/${line.body.entry.id}`, {
      method: 'PATCH', body: { hours: 8 } });
    assert.strictEqual(edited.status, 200);
    assert.strictEqual(Number(edited.body.entry.hours), 2.5, 'and on the way out');

    // Changing something else about the line leaves the figure where it was.
    const renoted = await as('ana', `/timesheets/entries/${line.body.entry.id}`, {
      method: 'PATCH', body: { notes: 'Ridge pass' } });
    assert.strictEqual(Number(renoted.body.entry.hours), 2.5,
      'its own hours are not subtracted from itself');

    /* A line with no asset has nothing to calculate from, so it stays typed —
       leave, holidays, meetings and training have no timer to read. */
    const own = await add('ana', { date: day, hours: 3, nonProject: 'training',
      nonProjectSub: 'training_training_game_design' });
    assert.strictEqual(Number(own.body.entry.hours), 3);
    const changed = await as('ana', `/timesheets/entries/${own.body.entry.id}`, {
      method: 'PATCH', body: { hours: 4 } });
    assert.strictEqual(Number(changed.body.entry.hours), 4, 'and is still editable');
  });

  await t.test('a figure that looks wrong is flagged, with a reason', async () => {
    /* The safety valve. Nobody can correct a locked figure, so the only honest
       alternative to typing over it is saying so on the record. */
    const day = '2026-03-17';
    const asset = (await as('root', `/assets/project/${projectId}`, { method: 'POST',
      body: { name: 'Looks Wrong', type: 'prop', assigneeId: people.ana } })).body.asset.id;
    await record(asset, 3600, { on: day, from: '10:00:00', to: '11:00:00' });

    // A flag with no reason is a flag nobody can act on.
    const bare = await add('ana', { date: day, hours: 1, clientId, projectId,
      assetId: asset, flagged: true });
    assert.strictEqual(bare.status, 400);
    assert.strictEqual(bare.body.field, 'flagNote');
    assert.match(bare.body.error, /what looks wrong/i);

    const flagged = await add('ana', { date: day, hours: 1, clientId, projectId, assetId: asset,
      flagged: true, flagNote: 'Worked three hours; the timer was never started.' });
    assert.strictEqual(flagged.status, 201, JSON.stringify(flagged.body));
    assert.strictEqual(flagged.body.entry.flagNote, 'Worked three hours; the timer was never started.');
    assert.ok(flagged.body.entry.flaggedAt, 'and stamped with when it was raised');

    // It travels with the day, which is the point — an approver has to see it.
    /* Read through the week endpoint for that day's own week — dayOf reads the
       suite's Monday, and this is a fortnight later. */
    const shown = (await as('ana', `/timesheets/week?date=${day}`)).body.days
      .find((d) => d.date === day).entries.find((e) => e.id === flagged.body.entry.id);
    assert.strictEqual(shown.flagNote, 'Worked three hours; the timer was never started.');
    const theirs = (await as('lee', `/timesheets/week?date=${day}&userId=${people.ana}`))
      .body.days.find((d) => d.date === day).entries.find((e) => e.id === flagged.body.entry.id);
    assert.strictEqual(theirs.flagNote, 'Worked three hours; the timer was never started.',
      'and the lead sees the reason, not just a mark');

    // Raised and lowered by editing, and the hours are untouched either way.
    const cleared = await as('ana', `/timesheets/entries/${flagged.body.entry.id}`, {
      method: 'PATCH', body: { flagged: false, flagNote: '' } });
    assert.strictEqual(cleared.status, 200);
    assert.strictEqual(cleared.body.entry.flagNote, null);
    assert.strictEqual(cleared.body.entry.flaggedAt, null);
    assert.strictEqual(Number(cleared.body.entry.hours), 1);

    // And a note is enough on its own — the mark and the reason are one thing.
    const again = await as('ana', `/timesheets/entries/${flagged.body.entry.id}`, {
      method: 'PATCH', body: { flagNote: 'Still looks short.' } });
    assert.ok(again.body.entry.flaggedAt, 'the reason is what raises the flag');
  });

  await t.test('an asset still in progress counts up to now, on today\'s line', async () => {
    /* The studio's third testing step. An open session has no `seconds` yet, so
       its figure is the open-hours span from its start to NOW — the same
       expression the asset panel and the Efficiency report use, so the three
       cannot disagree.

       And the held gap is excluded without any subtraction: a hold CLOSES a row
       and a resume opens another, so the gap between them was never in a row to
       begin with.

       THE ONE CASE THAT CANNOT USE A FIXED DATE, and it is the point of it: a
       live session is measured against the real now, so the day it belongs to
       is the real today. The DURATIONS are still fixed, and the assertion is
       made over today AND yesterday so a suite running in the small hours — when
       a four-hour-old stretch legitimately began yesterday — measures the same
       three hours rather than failing on the clock. */
    const live = (await as('root', `/assets/project/${projectId}`, { method: 'POST',
      body: { name: 'Still Going', type: 'prop', assigneeId: people.ana } })).body.asset.id;

    // Two closed hours, an hour of hold, and a stretch that is still running.
    await sql(cfg,
      `INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)
       VALUES (UUID(), ?, ?, 1, NOW() - INTERVAL 4 HOUR, NOW() - INTERVAL 2 HOUR, 7200, 'held')`,
      [live, people.ana]);
    await sql(cfg,
      `INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)
       VALUES (UUID(), ?, ?, 1, NOW() - INTERVAL 1 HOUR, NULL, NULL, NULL)`,
      [live, people.ana]);

    const istDay = (offsetDays = 0) => new Date(Date.now() + (5 * 60 + 30) * 60000
      + offsetDays * 86400000).toISOString().slice(0, 10);
    const ask = async (date) => (await as('ana', `/timesheets/suggest?assetId=${live}&date=${date}`)).body;

    const today = await ask(istDay(0));
    const yesterday = await ask(istDay(-1));
    assert.strictEqual(today.open, true, 'the endpoint says a session is still running today');
    /* Two closed hours plus about one live one. NOT four: the hour held between
       them is the gap between two rows and is in neither. */
    const both = today.onThisDay + yesterday.onThisDay;
    assert.ok(both >= 2.9 && both <= 3.1,
      `about three hours, not the four that have elapsed — got ${both}`);
    assert.strictEqual(today.hours, today.onThisDay, 'and today\'s part is offered, none filed yet');

    /* AND NOT ON A PAST DAY. The same open session must not pour its live hours
       into a line for last week — that is what "count up to now" would mean if
       the day were not clipped first. */
    const lastWeek = await ask('2026-03-13');
    assert.strictEqual(lastWeek.onThisDay, 0, 'nothing of it lands on an unrelated past day');
    assert.strictEqual(lastWeek.hours, null);
    assert.strictEqual(lastWeek.open, false, 'and that day is not told a session is open on it');

    // A day that has not begun holds nothing, and says so rather than erroring.
    const ahead = await ask(istDay(3));
    assert.strictEqual(ahead.onThisDay, 0);
    assert.strictEqual(ahead.future, true, 'a future date is zero by construction');
  });

await t.test('the edge cases the studio named: a weekend, a handover, and repeated holds', async () => {
    /* Three shapes that test a per-day reading of the timer, checked together.
       The figure is the person's own recorded time on the asset ON THE DAY the
       line is for, less what they have already filed against it that day. */

    // ---- worked over a weekend the sheet does not have ---------------------
    /* THE COST OF THE PER-DAY RULE, PINNED RATHER THAN HIDDEN.
     *
     * Somebody comes in on the Saturday. The studio logs hours Monday to Friday
     * (loggable_days, a Settings value), so there is no Saturday row to file
     * against — and the Monday's figure is now Monday's own hours, which are
     * none. So the weekend's two and a half hours CANNOT be filed against this
     * asset at all.
     *
     * That is a real loss and it is the opposite of what this subtest asserted
     * before, when the Monday carried the whole outstanding total. It is the
     * arithmetic the studio asked for — a line is worth what was recorded on
     * its own day — and the two ways out are both existing settings rather than
     * new rules: a Super Admin turns Saturday on in Settings → Time Sheet, or
     * the hours go on as project time with no asset, where the figure is typed.
     * Reported with the change rather than discovered later. */
    const weekender = (await as('root', `/assets/project/${projectId}`, { method: 'POST',
      body: { name: 'Weekend Push', type: 'prop', assigneeId: people.ana } })).body.asset.id;
    await record(weekender, 7200, { on: '2026-03-20', from: '10:00:00', to: '12:00:00' }); // Fri
    await record(weekender, 5400, { on: '2026-03-21', from: '11:00:00', to: '12:30:00' }); // Sat
    await record(weekender, 3600, { on: '2026-03-22', from: '11:00:00', to: '12:00:00' }); // Sun

    const sat = (await as('ana', `/timesheets/suggest?assetId=${weekender}&date=2026-03-21`)).body;
    assert.strictEqual(sat.onThisDay, 1.5, 'the Saturday stretch is recorded all the same');
    assert.strictEqual((await add('ana', { date: '2026-03-21', hours: 1,
      clientId, projectId, assetId: weekender })).status, 400, 'but no line can be put there');

    const friday = await add('ana', { date: '2026-03-20', hours: 1, clientId, projectId,
      assetId: weekender });
    assert.strictEqual(friday.status, 201);
    assert.strictEqual(Number(friday.body.entry.hours), 2, 'the Friday carries the Friday\'s two hours');

    const monday = await add('ana', { date: '2026-03-23', hours: 1, clientId, projectId,
      assetId: weekender });
    assert.strictEqual(monday.status, 400,
      'and the Monday carries its own hours, which are none — the weekend\'s are not swept into it');
    assert.match(monday.body.error, /Nothing was recorded against that asset by you on/);
    /* The hours are not lost to the studio — the clock still holds them, and
       Time Spent on the asset still counts all four and a half. What cannot
       happen any more is one day's line claiming another day's work. */
    const spent = await sql(cfg,
      'SELECT COALESCE(SUM(seconds),0) AS s FROM work_sessions WHERE asset_id = ?', [weekender]);
    assert.strictEqual(Number(spent[0].s), 4.5 * 3600, 'the clock is untouched by any of this');

    // ---- held and resumed several times -----------------------------------
    /* Each hold CLOSES a row and each resume opens another, so the gaps are
       excluded by construction rather than by subtracting anything. Three
       stretches with two holds between them: five hours across a nine-hour
       span. */
    const stuttered = (await as('root', `/assets/project/${projectId}`, { method: 'POST',
      body: { name: 'Stop And Start', type: 'prop', assigneeId: people.ana } })).body.asset.id;
    const day = '2026-03-24';
    await sql(cfg,
      `INSERT INTO work_sessions (id, asset_id, user_id, round, started_at, ended_at, seconds, ended_reason)
       VALUES (UUID(), ?, ?, 1, '${day} 09:00:00', '${day} 11:00:00', 7200, 'held'),
              (UUID(), ?, ?, 1, '${day} 13:00:00', '${day} 14:00:00', 3600, 'held'),
              (UUID(), ?, ?, 1, '${day} 16:00:00', '${day} 18:00:00', 7200, 'submitted')`,
      [stuttered, people.ana, stuttered, people.ana, stuttered, people.ana]);
    const stutter = (await as('ana', `/timesheets/suggest?assetId=${stuttered}&date=${day}`)).body;
    assert.strictEqual(stutter.onThisDay, 5,
      'five worked hours across a nine-hour span — the four held are in no row');
    assert.strictEqual(stutter.sessions, undefined, 'the payload says hours, not row counts');
    assert.strictEqual(Number((await add('ana', { date: day, hours: 9, clientId, projectId,
      assetId: stuttered })).body.entry.hours), 5, 'and five is what gets filed');

    // ---- handed over part-way through -------------------------------------
    /* After a hand-over the ASSET's Time Spent is both people's. Each
       timesheet figure is that person's own, and the two are meant to differ
       — filing the asset's total twice is exactly the double count this
       feature exists to prevent. */
    const handed = (await as('root', `/assets/project/${projectId}`, { method: 'POST',
      body: { name: 'Handed On', type: 'prop', assigneeId: people.ana } })).body.asset.id;
    const over = '2026-03-25';
    await record(handed, 7200, { on: over, from: '09:00:00', to: '11:00:00' });
    await as('root', `/assets/${handed}`, { method: 'PATCH', body: { assigneeId: people.bo } });
    await record(handed, 5400, { on: over, from: '11:00:00', to: '12:30:00', userId: people.bo });

    assert.strictEqual((await as('ana', `/timesheets/suggest?assetId=${handed}&date=${over}`)).body.onThisDay, 2,
      'Ana is offered her own two hours');
    assert.strictEqual((await as('bo', `/timesheets/suggest?assetId=${handed}&date=${over}`)).body.onThisDay, 1.5,
      'and Bo his own hour and a half, not the three and a half the asset came to');

    assert.strictEqual(Number((await add('ana', { date: over, hours: 3.5, clientId, projectId,
      assetId: handed })).body.entry.hours), 2);
    assert.strictEqual(Number((await add('bo', { date: over, hours: 3.5, clientId, projectId,
      assetId: handed })).body.entry.hours), 1.5);
    const both = await sql(cfg,
      'SELECT COALESCE(SUM(hours),0) AS h FROM timesheet_entries WHERE asset_id = ?', [handed]);
    assert.strictEqual(Number(both[0].h), 3.5,
      'and between them they file the asset\'s time exactly once');
  });

  await t.test('over eight hours is flagged, and a half day is silent', async () => {
    /* Inside the week the suite reads, or the day would not be in it to check,
       and one no other subtest writes to, so nine is nine. It used to be the
       Sunday, which stopped being a day the sheet has. */
    const day = FRI;
    assert.strictEqual((await dayOf('ana', day)).hours, 0, 'starting from an empty day');
    await add('ana', { date: day, hours: 5, clientId, projectId });
    const long = await add('ana', { date: day, hours: 4, clientId, projectId });
    assert.strictEqual(long.status, 201, 'nine hours is allowed');
    assert.strictEqual(long.body.overLong, true, 'and flagged');

    const shown = await dayOf('ana', day);
    assert.strictEqual(shown.hours, 9);
    assert.strictEqual(shown.overLong, true, 'the day says so without any clock times');

    const easy = '2026-03-04';
    assert.strictEqual((await dayOf('ana', easy)).overLong, false, 'a shorter day says nothing');
  });

  await t.test('a weekend cannot be filled in at all', async () => {
    /* The studio does not work weekends, so Saturday and Sunday are not
       fillable — refused by the API as well as absent from the week, because a
       client that has not been updated must not be able to put a row somewhere
       the screen will never show it. */
    /* The default is still Monday to Friday, so this refusal is unchanged — only
       its wording, which is now built from the studio's loggable-days setting
       rather than from a hardcoded isWeekend(). A studio that logs Saturdays can
       now say so, and then reads no refusal at all. */
    const sat = await add('ana', { date: SAT, hours: 2, clientId, projectId });
    assert.strictEqual(sat.status, 400);
    assert.match(sat.body.error, /nothing can be logged on a Saturday/i);
    assert.strictEqual(sat.body.field, 'date');

    const sun = await add('ana', { date: '2026-03-08', hours: 2, clientId, projectId });
    assert.strictEqual(sun.status, 400, 'Sunday too');

    // And the week it belongs to offers five days, not seven.
    const week = (await as('ana', `/timesheets/week?date=${FRI}`)).body;
    assert.strictEqual(week.days.length, 5, week.days.map((d) => d.date).join(', '));
    assert.ok(!week.days.some((d) => d.weekend), 'and none of them is a weekend');
    assert.strictEqual(week.weekendOff, true, 'the screen is told why');
  });

  await t.test('a weekend day that already has hours on it is still shown', async () => {
    /* Nothing already filed disappears. A row written before the rule — or on a
       deployment that had it switched off — keeps its place in the week, and in
       the week's total, so a person's Saturday is not quietly missing from
       their own record. It simply cannot be added to. */
    await sql(cfg,
      `INSERT INTO timesheet_entries (id, user_id, entry_date, client_id, project_id, hours, notes)
       VALUES (UUID(), ?, ?, ?, ?, 3, 'filed before the rule')`,
      [people.ana, SAT, clientId, projectId]);

    const week = (await as('ana', `/timesheets/week?date=${FRI}`)).body;
    assert.strictEqual(week.days.length, 6, 'five weekdays and the filled Saturday');
    const saturday = week.days.find((d) => d.date === SAT);
    assert.ok(saturday, 'the Saturday is there');
    assert.strictEqual(saturday.hours, 3, 'with its hours');
    assert.ok(week.weekHours >= 3, 'and they count towards the week');

    // Still cannot be added to.
    assert.strictEqual((await add('ana', { date: SAT, hours: 1, clientId, projectId })).status, 400);
    await sql(cfg, 'DELETE FROM timesheet_entries WHERE user_id = ? AND entry_date = ?', [people.ana, SAT]);
  });

  await t.test('one DAY is submitted and locks, leaving the rest of the week alone', async () => {
    const sent = await as('ana', '/timesheets/submit', { method: 'POST', body: { date: MON } });
    assert.strictEqual(sent.status, 200, JSON.stringify(sent.body));
    assert.strictEqual(sent.body.day.status, 'submitted');
    assert.strictEqual(sent.body.day.locked, true);

    const blocked = await add('ana', { date: MON, hours: 1, clientId, projectId });
    assert.strictEqual(blocked.status, 409, 'a submitted day takes no more lines');

    const tuesday = await add('ana', { date: '2026-03-03', hours: 1, nonProject: 'admin' });
    assert.strictEqual(tuesday.status, 201, 'and the rest of the week carries on');

    assert.strictEqual((await as('ana', '/timesheets/submit', { method: 'POST',
      body: { date: MON } })).status, 409, 'submitting twice is refused');
  });

  await t.test('a submitted day is reopened by the person whose day it is', async () => {
    /* What replaced approval. Submitting still locks — the studio kept that —
       but with nobody to ask for it back, a locked day would be locked for
       ever and a mistyped figure would be permanent. */
    const reopened = await as('ana', '/timesheets/reopen', { method: 'POST', body: { date: MON } });
    assert.strictEqual(reopened.status, 200, JSON.stringify(reopened.body));
    assert.strictEqual(reopened.body.day.status, 'draft');
    assert.strictEqual(reopened.body.day.locked, false);

    const fixed = await add('ana', { date: MON, hours: 1, clientId, projectId, notes: 'The correction' });
    assert.strictEqual(fixed.status, 201, 'and it takes lines again');

    // Nobody else can reopen it, because it is not their day.
    await as('ana', '/timesheets/submit', { method: 'POST', body: { date: MON } });
    const byLead = await as('lee', '/timesheets/reopen', { method: 'POST', body: { date: MON } });
    assert.notStrictEqual(byLead.status, 200, 'a lead reopens their own days, not Ana\'s');
    assert.strictEqual((await dayOf('ana', MON)).status, 'submitted');

    // A day that is not locked has nothing to reopen.
    assert.strictEqual((await as('ana', '/timesheets/reopen', { method: 'POST',
      body: { date: '2026-03-03' } })).status, 409);
    await as('ana', '/timesheets/reopen', { method: 'POST', body: { date: MON } });
  });

  await t.test('there is nothing left to approve, anywhere', async () => {
    /* Removed, not hidden. A route that still answers is a route somebody can
       still call — the buttons being gone from the page would prove nothing. */
    const submitted = await as('ana', '/timesheets/submit', { method: 'POST', body: { date: FRI } });
    assert.strictEqual(submitted.status, 200, JSON.stringify(submitted.body));
    for (const [who, path, body] of [
      ['lee', `/timesheets/${people.ana}/${FRI}/decision`, { decision: 'approve' }],
      ['root', `/timesheets/${people.ana}/${FRI}/decision`, { decision: 'reject', reason: 'no' }],
    ]) {
      const gone = await as(who, path, { method: 'POST', body });
      assert.strictEqual(gone.status, 404, `${path} should not exist — got ${gone.status}`);
    }
    /* The queue is a GET, and an unmatched GET falls through to the single-page
       app rather than 404ing — so what is asserted is that no queue comes back,
       which is the thing that matters, plus that the route is not in the source
       at all. Asserting a status here would have been asserting Express's
       fallback, not this feature. */
    const queue = await as('lee', '/timesheets/pending');
    assert.ok(!queue.body || queue.body.days === undefined,
      `no queue should come back — got ${JSON.stringify(queue.body).slice(0, 80)}`);
    const source = require('fs').readFileSync(
      require('path').join(__dirname, '..', 'src', 'routes', 'timesheets.js'), 'utf8');
    for (const gone of ["'/pending'", "'/:userId/:date/decision'"]) {
      assert.ok(!source.includes(gone), `${gone} is still declared in the route file`);
    }

    // The day stays exactly as its owner left it.
    assert.strictEqual((await dayOf('lee', FRI, people.ana)).status, 'submitted');
  });

  await t.test('an empty day is not a submission', async () => {
    /* A weekday nothing in this suite has filed against — the Friday it used
       to name now carries the nine-hour day above. */
    const nothing = await as('ana', '/timesheets/submit', { method: 'POST', body: { date: '2026-03-13' } });
    assert.strictEqual(nothing.status, 400);
    assert.match(nothing.body.error, /nothing on that day/i);
  });

  await t.test('everybody sees their own and nobody else\'s', async () => {
    assert.strictEqual((await as('bo', `/timesheets/week?date=${MON}`)).status, 200);
    assert.strictEqual((await as('bo', `/timesheets/week?date=${MON}&userId=${people.ana}`)).status, 403);
    assert.deepStrictEqual((await as('bo', '/timesheets/people')).body.users.map((u) => u.name), ['bo']);

    const theirs = (await dayOf('root', MON, people.ana)).entries[0];
    assert.strictEqual((await as('bo', `/timesheets/entries/${theirs.id}`,
      { method: 'PATCH', body: { endTime: '11:00' } })).status, 403);
    assert.strictEqual((await as('bo', `/timesheets/entries/${theirs.id}`, { method: 'DELETE' })).status, 403);
  });

  await t.test('a lead sees their own team, and only their own team', async () => {
    assert.strictEqual((await as('lee', `/timesheets/week?date=${MON}&userId=${people.ana}`)).status, 200);
    assert.strictEqual((await as('lee', `/timesheets/week?date=${MON}&userId=${people.bo}`)).status, 403);
    const visible = (await as('lee', '/timesheets/people')).body;
    assert.deepStrictEqual(visible.users.map((u) => u.name).sort(), ['ana', 'lee']);
    assert.strictEqual(visible.scope, 'team');
    assert.strictEqual((await as('root', `/timesheets/week?date=${MON}&userId=${people.bo}`)).status, 200);
    assert.strictEqual((await as('root', '/timesheets/people')).body.scope, 'all');
  });

  await t.test('every change is on the record, including a person\'s own', async () => {
    // A line added and taken away again, so the record has both to show.
    const spare = await add('ana', { date: MON, hours: 1, clientId, projectId, notes: 'Mistake' });
    assert.strictEqual(spare.status, 201, JSON.stringify(spare.body));
    await as('ana', `/timesheets/entries/${spare.body.entry.id}`, { method: 'DELETE' });

    const { events } = (await as('lee', `/timesheets/history?userId=${people.ana}&date=${MON}`)).body;
    const actions = events.map((e) => e.action);
    /* The four that exist now. `rejected` and `approved` are gone with the step
       that wrote them; `reopened` is what took their place, and it is here
       because a day taken back and refiled has to say so. */
    for (const expected of ['entry_added', 'entry_removed', 'submitted', 'reopened']) {
      assert.ok(actions.includes(expected), `${expected} is missing: ${actions.join(', ')}`);
    }
    assert.ok(!actions.includes('approved') && !actions.includes('rejected'),
      'and nothing approves or rejects any more');

    const reopen = events.find((e) => e.action === 'reopened');
    assert.strictEqual(reopen.actorEmail, 'ana@zvky.test', 'a day is reopened by its own owner');

    // A line's own entry names its hours and what they were against.
    const added = events.find((e) => e.action === 'entry_added');
    assert.match(added.detail, /\dh/, 'the hours are in the record');
    assert.match(added.detail, /Nightgarden/);
    assert.match(events.find((e) => e.action === 'entry_removed').detail, /\dh removed/);
  });

  await t.test('the exports carry the hours, and no longer a clock', async () => {
    const xlsx = await fetch(`${server.base}/timesheets/export.xlsx?from=${MON}&to=2026-03-08`,
      { headers: { Authorization: `Bearer ${token.ana}` } });
    assert.strictEqual(xlsx.status, 200);
    const workbookBytes = Buffer.from(await xlsx.arrayBuffer());
    /* AND A PACKAGE EXCEL WILL OPEN, on the real bytes. See
       tests/xlsx-validator.js: added after the Artist Report shipped a file
       Excel refused, so "written with SheetJS, so it cannot have that bug" is
       checked rather than assumed. */
    assert.deepStrictEqual(require('./xlsx-validator').strictly(
      require('./xlsx-validator').validate(workbookBytes)), [], 'the timesheet workbook is a valid .xlsx');
    const book = require('xlsx').read(workbookBytes, { type: 'buffer' });
    const text = require('xlsx').utils.sheet_to_csv(book.Sheets[book.SheetNames[0]]);
    assert.match(text, /Times shown in,IST/, 'the sheet still says which studio clock the days are on');
    assert.match(text, /Nightgarden/);
    assert.match(text, /submitted/, 'with the day\'s own status');

    /* The two clock columns are gone, header and all. Kept as a check on the
       HEADER rather than on the absence of "10:00" anywhere, because a note or
       a project name could contain a time and the point is the shape of the
       sheet. */
    const header = text.split('\n').find((l) => l.startsWith('Date,'));
    assert.ok(header, `there is a header row — got ${text.split('\n').slice(0, 6).join(' | ')}`);
    /* Option sits beside Category, and carries the second dropdown's choice —
       the Idle remark, the training type, the on-site client. ONE column rather
       than one per category: the heading differs per category and a spreadsheet
       gets one column, so it is named for what it holds. Blank on a project
       line and on a line filed before the dropdown existed. */
    /* AND TL ACTION BESIDE THEM, in its own column rather than folded into
       Category — Category is the non-project list, and a TL Action line IS
       project work. Anybody adding a project's hours up outside Forge needs to
       be able to take a lead's review time out of them, and a column they can
       filter on is how. Blank on every ordinary line. */
    assert.deepStrictEqual(header.trim().split(','),
      ['Date', 'Client', 'Project', 'Asset', 'Category', 'Option', 'TL Action',
        'Hours', 'Notes', 'Status'],
      'and it is the hours-based shape, with no Start and no End');
    const trained = text.split('\n').find((l) => l.includes('Training'));
    if (trained) {
      assert.match(trained, /Training,Training 2D Art/,
        'and a training line prints its type beside its category');
    }

    // The hours themselves are on the rows.
    const dataRows = text.split('\n').filter((l) => /^\d{4}-\d{2}-\d{2},/.test(l));
    assert.ok(dataRows.length > 1, 'there is more than one line to read');
    assert.ok(dataRows.some((l) => /,\d+(\.\d+)?,/.test(l)), 'each carries a number of hours');

    /* The PDF has to carry the same lines, not merely be a PDF.
     *
     * This assertion used to stop at the "%PDF" magic bytes, and that is
     * exactly how the export shipped empty: the route handed report-pdf an
     * array of positional arrays where it reads each cell by header name, so
     * every row drew blank. The bytes were a valid PDF the whole time. What
     * follows compares the document's text against the spreadsheet's. */
    const pdf = await fetch(`${server.base}/timesheets/export.pdf?from=${MON}&to=2026-03-08`,
      { headers: { Authorization: `Bearer ${token.ana}` } });
    assert.strictEqual(pdf.status, 200);
    const bytes = Buffer.from(await pdf.arrayBuffer());
    assert.strictEqual(bytes.subarray(0, 4).toString(), '%PDF');

    const printed = pdfText(bytes).text;
    assert.match(printed, /Time sheet/, 'and says what it is, not "Work efficiency"');
    assert.match(printed, /Hours/, 'the Hours column is on the page');
    assert.ok(!/\bStart\b/.test(printed), 'and the Start column is not');
    assert.match(printed, /Nightgarden/, 'and the project');
    assert.match(printed, /submitted/, 'and the day\'s status');
    // Every value in the spreadsheet's data rows appears in the document too.
    for (const line of text.split('\n')) {
      if (!/^\d{4}-\d{2}-\d{2},/.test(line)) continue;
      for (const cell of line.split(',')) {
        const value = cell.trim();
        if (!value) continue;
        assert.ok(printed.includes(value),
          `the PDF is missing ${JSON.stringify(value)}, which the spreadsheet has`);
      }
    }

    // A range with nothing in it says so, rather than looking like a failure.
    const quiet = await fetch(`${server.base}/timesheets/export.pdf?from=2019-01-07&to=2019-01-13`,
      { headers: { Authorization: `Bearer ${token.ana}` } });
    assert.strictEqual(quiet.status, 200);
    assert.match(pdfText(Buffer.from(await quiet.arrayBuffer())).text, /No time was logged in this range/);

    assert.strictEqual((await fetch(
      `${server.base}/timesheets/export.xlsx?userId=${people.ana}&from=${MON}&to=2026-03-08`,
      { headers: { Authorization: `Bearer ${token.bo}` } })).status, 403);
  });

  await t.test('an hours figure is stored as hours, with no clock beside it', async () => {
    /* What replaced "the clock is stored as minutes". A line is one number now,
       and the two columns that held its span stay empty rather than holding a
       span nobody typed. */
    const rows = await sql(cfg,
      'SELECT start_min, end_min, hours FROM timesheet_entries WHERE user_id = ? AND entry_date = ?',
      [people.ana, MON]);
    assert.ok(rows.length, 'there are lines on that day');
    for (const row of rows) {
      assert.strictEqual(row.start_min, null, 'nothing invents a start');
      assert.strictEqual(row.end_min, null);
      assert.ok(Number(row.hours) > 0, 'and the hours are what was typed');
    }
  });

  await t.test('the soft cap is its own number, not the standard day', async () => {
    /* Found while rewriting this suite, and worth pinning rather than
       assuming: the eight hours a Time Sheet flags at is NOT the hours-per-day
       in Settings. hoursPerDay is what a full day is EXPECTED to be and is what
       the Idle report divides by; the cap is the point past which a day is
       worth a second look. A studio could expect eight and only want flagging
       above ten, which is why they were never merged.
       
       The old version of this subtest proved a settings change moved what the
       form ACCEPTED. Nothing is refused now, so what is proved instead is that
       the two numbers stay independent — and that the stored clock window
       survives a save from a form that no longer carries it. */
    const WED = '2026-03-04';
    const before = (await week('ana')).workingDay.maxHours;
    assert.strictEqual(before, 8);

    /* The window as it stands, read rather than assumed. This suite holds the
       studio open so its timers run (see openStudio in the before hook), so
       the stored clock is that window and not the 09:30 default — and the
       claim below is "a partial save leaves it alone", which is about it not
       CHANGING rather than about what it happens to be. */
    const windowBefore = await sql(cfg,
      'SELECT day_start_min, day_end_min, lunch_start_min FROM work_schedule LIMIT 1');

    const short = await as('root', '/branding/schedule', {
      method: 'PUT', body: { hoursPerDay: 4, workingDays: [1, 2, 3, 4, 5] } });
    assert.strictEqual(short.status, 200, JSON.stringify(short.body));
    assert.strictEqual(short.body.schedule.hoursPerDay, 4, 'the expected day moved');
    assert.strictEqual((await week('ana')).workingDay.maxHours, 8,
      'and the flag did not follow it');
    assert.strictEqual((await dayOf('ana', WED)).overLong, false,
      'so a day under eight is still unremarkable');

    /* The clock half of the setting is left alone by a request that does not
       mention it. The four inputs have gone from the form, and the stored
       window has to survive that rather than being blanked by every save —
       a studio that goes back to clock times should get its own back. */
    const stored = await sql(cfg,
      'SELECT day_start_min, day_end_min, lunch_start_min FROM work_schedule LIMIT 1');
    assert.strictEqual(Number(stored[0].day_start_min), Number(windowBefore[0].day_start_min),
      'the start of the day is still on the row');
    assert.strictEqual(Number(stored[0].day_end_min), Number(windowBefore[0].day_end_min),
      'and the end of it');
    assert.strictEqual(stored[0].lunch_start_min, windowBefore[0].lunch_start_min,
      'and lunch, whether it was set or not');

    // Put it back for the rest of the suite.
    assert.strictEqual((await as('root', '/branding/schedule', {
      method: 'PUT', body: { hoursPerDay: 8, workingDays: [1, 2, 3, 4, 5] } })).status, 200);
  });

  await t.test('changing the studio\'s hours is its own permission', async () => {
    /* Not branding's. Whoever can change the logo should not automatically be
       able to change what every account may record — and the artist whose hours
       these are certainly should not. */
    const asArtist = await as('ana', '/branding/schedule', {
      method: 'PUT',
      body: { hoursPerDay: 8, workingDays: [1, 2, 3, 4, 5] },
    });
    assert.strictEqual(asArtist.status, 403, JSON.stringify(asArtist.body));

    // Reading it is open to anyone signed in: the form has to draw the window
    // it will be judged against.
    assert.strictEqual((await as('ana', '/branding/schedule')).status, 200);

    /* And the gate is settings.working_hours specifically, not the branding
       permission that used to sit beside it. The two are held by exactly the
       same designations by default, so the only way to tell them apart is to
       switch one off and watch the answer change. */
    const permsOf = async (role) => (await as('root', `/permissions/roles/${role}`))
      .body.role.permissions.filter((p) => p.enabled).map((p) => p.key);
    const setPerms = async (role, keys) => {
      const r = await as('root', `/permissions/roles/${role}`, { method: 'PUT', body: { permissions: keys } });
      assert.ok(r.status < 400, JSON.stringify(r.body));
    };
    const held = await permsOf('head_of_production');
    assert.ok(held.includes('settings.working_hours') && held.includes('settings.branding'),
      'the fixture role starts with both');

    const move = (who) => as(who, '/branding/schedule', {
      method: 'PUT',
      body: { hoursPerDay: 8, workingDays: [1, 2, 3, 4, 5],
        dayStart: '09:00', dayEnd: '19:00', lunchStart: '13:00', lunchEnd: '14:00' },
    });
    assert.strictEqual((await move('hop')).status, 200, 'with the permission, it works');

    try {
      await setPerms('head_of_production', held.filter((k) => k !== 'settings.working_hours'));
      const denied = await move('hop');
      assert.strictEqual(denied.status, 403,
        'without it, it does not — even though the role still has settings.branding');
    } finally {
      await setPerms('head_of_production', held);
    }
    assert.strictEqual((await move('hop')).status, 200, 'and switching it back restores it');

    // And a window that cannot hold a day's work is refused even from an
    // account that may set it.
    const silly = await as('root', '/branding/schedule', {
      method: 'PUT',
      body: { hoursPerDay: 8, workingDays: [1, 2, 3, 4, 5],
        dayStart: '09:30', dayEnd: '15:00', lunchStart: '13:00', lunchEnd: '14:00' },
    });
    assert.strictEqual(silly.status, 400, JSON.stringify(silly.body));
    assert.match(silly.body.error, /loggable hours/);
    /* Read from the stored row, not from the Time Sheet's window: the form no
       longer carries the clock and the week payload no longer reports it, so
       the only place left that can say whether anything was written is the
       table. The endpoint still validates the window because a studio can set
       it through the API, and a refusal that half-applies would be worse than
       no validation at all. */
    const untouched = await sql(cfg, 'SELECT day_end_min FROM work_schedule LIMIT 1');
    assert.strictEqual(Number(untouched[0].day_end_min), 1140, 'and nothing was written');
  });

  await t.test('the weekly shape is gone, everywhere', async () => {
    /* The studio asked for the daily cycle to REPLACE the weekly one rather
       than sit beside it. Two cycles would be two answers to "is this
       approved". */
    const tables = await sql(cfg,
      "SELECT TABLE_NAME AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_weeks'");
    assert.strictEqual(tables.length, 0, 'timesheet_weeks must not exist');
    const columns = await sql(cfg,
      "SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'timesheet_entries'");
    assert.ok(!columns.some((c) => c.n === 'week_start'), 'nor week_start on a line');
    assert.ok(columns.some((c) => c.n === 'start_min'), 'and the clock is there instead');
  });

  await t.test('the asset pipeline and its measured time are untouched', async () => {
    /* Filing hours must not write a measured session.
       
       Measured directly — count, file a line, count again — rather than by
       comparing the total against the sessions carrying ended_reason
       'submitted', which was a proxy for "the ones this suite seeded" and
       stopped being true the moment a subtest seeded a held or an open one.
       A proxy that has to be kept in step with the fixtures is a test that
       fails for reasons unrelated to what it checks. */
    const count = async () => Number(
      (await sql(cfg, 'SELECT COUNT(*) AS n FROM work_sessions'))[0].n);
    const before = await count();
    // A day still open: the Friday this used to name is submitted by now.
    const filed = await add('ana', { date: '2026-03-13', hours: 2, clientId, projectId });
    assert.strictEqual(filed.status, 201);
    assert.strictEqual(await count(), before,
      'logging hours must not have written a measured session of its own');
    const asset = (await as('root', `/assets/project/${projectId}`)).body.assets
      .find((a) => a.id === assetId);
    assert.strictEqual(asset.status, 'assigned');
    const events = await sql(cfg,
      "SELECT COUNT(*) AS n FROM asset_events WHERE action LIKE '%timesheet%'");
    assert.strictEqual(Number(events[0].n), 0, 'a timesheet line is not an asset event');
  });
});
