/* COVERED DAYS, MATERIALISED: Leave until, On Site until, and the timesheet
 * lines all three sources fill in.
 *
 * ===========================================================================
 * WHAT THIS SUITE IS FOR. Prompt 78 gave People to follow up a range and gave
 * the timesheet a system line per covered day. Three things make that risky and
 * each of them is a section below:
 *
 *   THE RANGE IS WRITTEN AS ORDINARY DAY ROWS, so everything that already reads
 *     day status keeps working — and so a bug in the range writes rows nobody
 *     looked at. Hence: skipped non-working days, the ceiling, the overlap
 *     refusal, and the one range id.
 *   THE LINES ARE WRITTEN BY A SWEEP, so they must never appear before the day
 *     arrives, never appear twice, and never land on a day somebody has already
 *     spoken for. Hence: idempotence across reruns and concurrent sweeps, and
 *     the four skip rules.
 *   THE LINES CHANGE WHAT A DAY REQUIRES, which is the one that can quietly
 *     produce a false timesheet: a half-day leave day whose system line COUNTED
 *     would read as complete with no work done. Hence the exact-hours section.
 *
 * THE CLOCK IS THE SERVER'S AND THE DATES ARE RELATIVE TO IT. Every date here
 * is derived from the server's own idea of today (the follow-up payload says
 * so) rather than from a fixed calendar, because the thing under test is "today
 * and the days after it" — a suite pinned to fixed dates would test a different
 * sentence every week, which is exactly what two other suites in this repo now
 * do by accident.
 */
const test = require('node:test');
const assert = require('node:assert');

const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON,
  openTodayForTimesheet } = require('./helpers');

const cfg = config('dayfill');
const SKIP = cfg ? false : SKIP_REASON;
const PASSWORD = 'Day-Fill-1!';

/* The seeded On Site Clients — sub-options of the on_site category. Named here
   from the seed rather than typed, so a studio that renames one does not break
   this suite and a studio that removes one fails it loudly. */
const ON_SITE = 'on_site_csr2_on_site';
const ON_SITE_LABEL = 'CSR2 On Site';

test('covered days, materialised', { skip: SKIP }, async (t) => {
  await resetSchema(cfg);
  /* THE MINUTE TICK IS OFF. Every sweep in this suite is called explicitly, so
     a line that appears is a line a named act produced — not one a background
     tick happened to write between two assertions. */
  const server = await startServer(cfg, {
    BOOTSTRAP_TOKEN: 'fill78', WORK_HOURS_SWEEP_MINUTES: '0',
    EMAIL_SWEEP_MS: '0', EMAIL_BATCH_MS: '0',
  });
  const base = server.base;
  t.after(() => stopServer(server));

  await api(base, '/auth/bootstrap', { method: 'POST', body: {
    token: 'fill78', name: 'Root', email: 'root@fill.test', password: PASSWORD } });
  const token = {};
  const login = async (email) => (await api(base, '/auth/login',
    { method: 'POST', body: { email, password: PASSWORD } })).body.token;
  token.root = await login('root@fill.test');

  const as = (who, path, options = {}) => api(base, path, { ...options, token: token[who] });
  const people = {};
  const makePerson = async (key, name) => {
    const res = await as('root', '/users', { method: 'POST',
      body: { name, email: `${key}@fill.test`, role: 'game_artist', password: PASSWORD } });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    people[key] = res.body.user.id;
    token[key] = await login(`${key}@fill.test`);
    return res.body.user.id;
  };

  /* ---- the server's calendar ------------------------------------------- */

  /* TODAY HAS TO BE A DAY THE STUDIO LOGS ON, because every range in this
     suite starts today — the admin mark may never begin in the past — and on a
     Saturday or Sunday the seeded Monday-to-Friday week refuses the first day
     of it. openTodayForTimesheet() adds today to the week and nothing else, so
     the fortnight below still contains a closed day for the skip assertions to
     find. Without it this suite lost twenty-three cases every weekend. */
  await openTodayForTimesheet(base, token.root);

  const followUp = async (date) => (await as('root',
    `/admin-dashboard/follow-up${date ? `?date=${date}&mode=day` : ''}`)).body;
  const TODAY = (await followUp()).leave.date;
  const addDays = (date, n) =>
    new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

  /* WHICH OF THE NEXT FOURTEEN DAYS THE STUDIO WORKS — FROM THE SETTINGS, AND
     NOT FROM A PRESS.
     
     THE FIRST VERSION OF THIS DERIVED IT BY PRESSING A LONG RANGE AND READING
     BACK WHICH DAYS GOT ROWS, on the reasoning that "working day" is the
     studio's own setting and a second copy of that arithmetic in a test is a
     second thing to be wrong. The mutation run showed what that costs: a
     mutation that made the range materialise weekends ALSO made the probe
     return all fourteen days, so the expectation moved with the bug and the
     test that exists to catch it passed by reporting "the studio works all
     fourteen days". A fixture that asks the system under test what the answer
     should be cannot fail.
     
     SO IT IS COMPUTED HERE, from loggable_days and the holiday list, both read
     over the API. The day-of-week arithmetic IS a second copy — deliberately,
     because independence is the whole point of it. */
  const policy = (await as('root', '/admin/settings/timesheet')).body;
  const loggable = policy.settings ? policy.settings.loggableDays : policy.loggableDays;
  assert.ok(Array.isArray(loggable) && loggable.length, `loggable days: ${JSON.stringify(loggable)}`);
  const holidayList = (await as('root', '/admin/settings/holidays')).body;
  const HOLIDAYS = new Set(((holidayList.entries || holidayList.holidays || [])).map((h) => h.date));
  /* ISO weekday: Monday 1 .. Sunday 7, which is what loggable_days holds. */
  const isoDow = (date) => (new Date(`${date}T00:00:00Z`).getUTCDay() || 7);
  const WORKING = [];
  const SKIPPED_DAYS = [];
  for (let i = 0; i <= 13; i += 1) {
    const d = addDays(TODAY, i);
    (loggable.includes(isoDow(d)) && !HOLIDAYS.has(d) ? WORKING : SKIPPED_DAYS).push(d);
  }
  assert.ok(WORKING.length >= 5, `the studio works at least 5 of the next 14 days: ${WORKING}`);
  t.diagnostic(`today ${TODAY}; working days (from the settings): ${WORKING.join(' ')}`);

  /* ---- the things under test ------------------------------------------- */

  const mark = (body) => as('root', '/admin-dashboard/follow-up/day-status',
    { method: 'POST', body });
  const endRange = (userId, rangeId) => as('root', '/admin-dashboard/follow-up/day-status/end-range',
    { method: 'POST', body: { userId, rangeId } });
  const undo = (userId, date) => as('root', '/admin-dashboard/follow-up/day-status/clear',
    { method: 'POST', body: { userId, date, reason: 'test' } });

  const dayRows = (userId) => sql(cfg,
    'SELECT DATE_FORMAT(`date`, "%Y-%m-%d") d, kind, `portion` p, request_id r, onsight_sub sub '
    + 'FROM user_day_status WHERE user_id = ? AND cleared_at IS NULL ORDER BY `date`', [userId]);
  const lines = (userId) => sql(cfg,
    'SELECT DATE_FORMAT(entry_date, "%Y-%m-%d") d, non_project cat, non_project_sub sub, '
    + 'hours, notes, system_source src, leave_request_id link '
    + 'FROM timesheet_entries WHERE user_id = ? ORDER BY entry_date, created_at', [userId]);
  const sheetDays = (userId) => sql(cfg,
    'SELECT DATE_FORMAT(work_date, "%Y-%m-%d") d, status, auto_submitted auto '
    + 'FROM timesheet_days WHERE user_id = ? ORDER BY work_date', [userId]);

  /* ===================================================================== */
  /* RANGE CREATION                                                        */
  /* ===================================================================== */

  await t.test('a single day is a range of one, and reads as it always did', async () => {
    const id = await makePerson('single', 'Single Day');
    const r = await mark({ userId: id, kind: 'leave', portion: 'full' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.days, [TODAY]);
    assert.strictEqual(r.body.until, null, 'no "until" to show for one day');
    const rows = await dayRows(id);
    assert.strictEqual(rows.length, 1);
    assert.ok(rows[0].r, 'and it still carries a range id, so End early needs no special case');
    await undo(id, TODAY);
  });

  await t.test('a multi-day range writes one row per working day, sharing one id', async () => {
    const id = await makePerson('multi', 'Multi Day');
    const until = addDays(TODAY, 13);
    const r = await mark({ userId: id, kind: 'leave', portion: 'full', until });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.days, WORKING, 'exactly the studio’s working days');
    assert.deepStrictEqual(r.body.skipped, SKIPPED_DAYS, 'and the rest are named as skipped');

    const rows = await dayRows(id);
    assert.deepStrictEqual(rows.map((x) => x.d), WORKING);
    assert.strictEqual(new Set(rows.map((x) => x.r)).size, 1, 'one range id across every row');
    assert.strictEqual(rows[0].r, r.body.rangeId, 'and it is the one the response named');
    await endRange(id, r.body.rangeId);
  });

  await t.test('a half-day range applies that half to every day in it', async () => {
    const id = await makePerson('halfrange', 'Half Range');
    const r = await mark({ userId: id, kind: 'leave', portion: 'second_half',
      until: addDays(TODAY, 6) });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const rows = await dayRows(id);
    assert.ok(rows.length > 1, 'more than one day');
    assert.deepStrictEqual([...new Set(rows.map((x) => x.p))], ['second_half'],
      'every day carries the half, not just the first');
    await endRange(id, r.body.rangeId);
  });

  await t.test('the ceiling, a backwards range and a past start are each refused', async () => {
    const id = await makePerson('bounds', 'Bounds');

    /* THE CEILING IS THE SETTING, so it is read and then exceeded by one rather
       than compared with a number typed here. */
    const limit = (await followUp()).leave.markMaxRangeDays;
    assert.strictEqual(limit, 60, 'the default the brief asks for');
    const tooLong = await mark({ userId: id, kind: 'leave', portion: 'full',
      until: addDays(TODAY, limit) });
    assert.strictEqual(tooLong.status, 400, JSON.stringify(tooLong.body));
    assert.strictEqual(tooLong.body.code, 'too_long');
    assert.match(tooLong.body.error, new RegExp(`at most ${limit}`));
    /* AND EXACTLY THE CEILING IS ALLOWED, which is what makes it inclusive. */
    const atLimit = await mark({ userId: id, kind: 'leave', portion: 'full',
      until: addDays(TODAY, limit - 1) });
    assert.strictEqual(atLimit.status, 200, JSON.stringify(atLimit.body));
    await endRange(id, atLimit.body.rangeId);

    const backwards = await mark({ userId: id, kind: 'leave', portion: 'full',
      until: addDays(TODAY, -1) });
    assert.strictEqual(backwards.status, 400, JSON.stringify(backwards.body));
    assert.strictEqual(backwards.body.code, 'bad_range');

    /* A START IN THE FUTURE is refused by the route's own long-standing rule;
       a START IN THE PAST needs the past-date key, which root holds. Both are
       stated here so the range cannot be read as having widened either. */
    const ahead = await mark({ userId: id, kind: 'leave', portion: 'full',
      date: addDays(TODAY, 1) });
    assert.strictEqual(ahead.status, 400, JSON.stringify(ahead.body));
    assert.match(ahead.body.error, /has not happened yet/);
  });

  await t.test('an overlap refuses the whole press and names the days', async () => {
    const id = await makePerson('overlap', 'Overlapping');
    const first = await mark({ userId: id, kind: 'leave', portion: 'full',
      until: addDays(TODAY, 13) });
    assert.strictEqual(first.status, 200, JSON.stringify(first.body));

    /* ON SITE OVER IT: refused, with every clashing day named, and NOTHING
       written — which is the half that matters. A press that half-applied
       would leave somebody half on leave and half on site. */
    const clash = await mark({ userId: id, kind: 'onsight', until: addDays(TODAY, 3),
      onsightSub: ON_SITE });
    assert.strictEqual(clash.status, 409, JSON.stringify(clash.body));
    assert.strictEqual(clash.body.code, 'overlap');
    assert.ok(clash.body.conflicts.length >= 1);
    const stillLeave = await dayRows(id);
    assert.deepStrictEqual([...new Set(stillLeave.map((x) => x.kind))], ['leave'],
      'not one day was overwritten');

    /* AND A DIFFERENT LEAVE PORTION OVER IT is a clash too — it is a different
       statement about the same day. */
    const otherHalf = await mark({ userId: id, kind: 'leave', portion: 'first_half',
      until: addDays(TODAY, 3) });
    assert.strictEqual(otherHalf.status, 409, JSON.stringify(otherHalf.body));

    /* RE-PRESSING THE SAME RANGE IS NOT AN OVERLAP, and keeps the same id, so
       the lines it already filed stay reachable by End early. */
    const again = await mark({ userId: id, kind: 'leave', portion: 'full',
      until: addDays(TODAY, 13) });
    assert.strictEqual(again.status, 200, JSON.stringify(again.body));
    assert.strictEqual(again.body.rangeId, first.body.rangeId, 'the same range, not a second');
    await endRange(id, first.body.rangeId);
  });

  await t.test('the refusal and the creation are both on the record', async () => {
    const entries = async () => ((await as('root', '/activity?module=users&limit=200')).body.entries || []);
    const id = await makePerson('audited', 'Audited');
    const r = await mark({ userId: id, kind: 'leave', portion: 'full', until: addDays(TODAY, 6) });
    assert.strictEqual(r.status, 200);

    const made = (await entries()).find((e) => e.action === 'day_status.leave'
      && (e.entity || {}).id === id);
    assert.ok(made, 'the creation is logged');
    assert.match(made.summary, /working day\(s\)/, 'and the entry names the RANGE, not one day');
    assert.strictEqual((made.changes || {}).rangeId.to, r.body.rangeId);

    const refused = await mark({ userId: id, kind: 'onsight', until: addDays(TODAY, 2),
      onsightSub: ON_SITE });
    assert.strictEqual(refused.status, 409);
    /* THE REFUSAL IS LOGGED TOO, which the middleware cannot do (it drops 4xx)
       and the route therefore does itself. Polled, because that write is not
       awaited. */
    let logged = null;
    for (let i = 0; i < 20 && !logged; i += 1) {
      logged = (await entries()).find((e) => e.action === 'day_status.onsight.refused');
      if (!logged) await new Promise((r2) => setTimeout(r2, 100));
    }
    assert.ok(logged, 'the refused overlap is logged');
    assert.match(logged.summary, /already marked/);

    await endRange(id, r.body.rangeId);
  });

  /* ===================================================================== */
  /* MATERIALISATION                                                       */
  /* ===================================================================== */

  await t.test('full-day leave: one line, the full hours, submitted by the system', async () => {
    const id = await makePerson('fullleave', 'Full Leave');
    const r = await mark({ userId: id, kind: 'leave', portion: 'full', until: addDays(TODAY, 13) });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));

    /* TODAY ONLY. The press backfills today and any past day of the range, and
       NEVER a day that has not arrived — a fortnight written in advance is a
       fortnight to find and remove if the range is ended on the third day. */
    const filled = await lines(id);
    assert.strictEqual(filled.length, 1, `today only: ${JSON.stringify(filled)}`);
    assert.strictEqual(filled[0].d, TODAY);
    assert.strictEqual(filled[0].cat, 'leave');
    assert.strictEqual(Number(filled[0].hours), 8);
    assert.strictEqual(filled[0].notes, 'Leave');
    assert.strictEqual(filled[0].src, 'leave');
    assert.strictEqual(filled[0].link, r.body.rangeId, 'linked to the range');
    assert.strictEqual(filled[0].sub, null, 'a leave line names no client');

    const days = await sheetDays(id);
    assert.strictEqual(days.length, 1);
    assert.strictEqual(days[0].status, 'submitted');
    assert.strictEqual(Number(days[0].auto), 1, 'and the system says it was the system');

    await endRange(id, r.body.rangeId);
  });

  await t.test('half-day leave: half the hours, and the day is NOT submitted', async () => {
    const id = await makePerson('halfleave', 'Half Leave');
    const r = await mark({ userId: id, kind: 'leave', portion: 'first_half',
      until: addDays(TODAY, 6) });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));

    const filled = await lines(id);
    assert.strictEqual(filled.length, 1);
    assert.strictEqual(Number(filled[0].hours), 4, 'half of the studio’s 8');
    assert.match(filled[0].notes, /first half/, 'and the half is named on the line');
    assert.strictEqual(filled[0].src, 'leave');

    const days = await sheetDays(id);
    assert.ok(!days.some((d) => d.status === 'submitted'),
      'NOT submitted — the person owes the other half and a submitted day takes no lines');

    await endRange(id, r.body.rangeId);
  });

  await t.test('On Site: the client goes on the line, and the day is submitted', async () => {
    const id = await makePerson('onsite', 'On Site');
    const r = await mark({ userId: id, kind: 'onsight', until: addDays(TODAY, 6),
      onsightSub: ON_SITE, note: 'at the client for the build' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));

    const filled = await lines(id);
    assert.strictEqual(filled.length, 1);
    assert.strictEqual(filled[0].cat, 'on_site');
    assert.strictEqual(filled[0].sub, ON_SITE, 'filed against the Timesheet’s On Site Client');
    assert.strictEqual(Number(filled[0].hours), 8, 'a full day — they were at work');
    assert.strictEqual(filled[0].notes, 'at the client for the build', 'the admin’s own note');
    assert.strictEqual(filled[0].src, 'onsight');

    const days = await sheetDays(id);
    assert.strictEqual(days[0].status, 'submitted');
    assert.strictEqual(Number(days[0].auto), 1);

    /* AND THE CLIENT IS REQUIRED. Pressing without one is refused, by the same
       rule the Timesheet's own line route applies. */
    const none = await makePerson('noclient', 'No Client');
    const refused = await mark({ userId: none, kind: 'onsight', onsightSub: null });
    assert.strictEqual(refused.status, 400, JSON.stringify(refused.body));
    assert.strictEqual(refused.body.code, 'onsight_client_required');
    const bogus = await mark({ userId: none, kind: 'onsight', onsightSub: 'not_a_client' });
    assert.strictEqual(bogus.status, 400);
    assert.strictEqual(bogus.body.code, 'onsight_client_unknown');

    await endRange(id, r.body.rangeId);
  });

  await t.test('a future day gets its line only when it arrives', async () => {
    const id = await makePerson('future', 'Future');
    const r = await mark({ userId: id, kind: 'leave', portion: 'full', until: addDays(TODAY, 13) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await lines(id)).length, 1, 'today only, to begin with');

    /* THE SWEEP RUN AS IF IT WERE THE NEXT WORKING DAY. The module takes `now`,
       which is how the clock is controlled here rather than by waiting. */
    const fill = require('../src/vacation-timesheet');
    const handle = { query: async (text, params) => ({ rows: await sql(cfg, text.replace(/\$(\d+)/g, '?'), params) }) };
    const nextWorking = WORKING.find((d) => d > TODAY);
    assert.ok(nextWorking, 'there is a later working day in the range');

    const done = await fill.sweepMarks(handle, {
      now: Date.parse(`${nextWorking}T06:00:00Z`), userId: id,
    });
    const after = (await lines(id)).map((l) => l.d);
    assert.deepStrictEqual(after, [TODAY, nextWorking].sort(),
      `the next day arrived and got its line: ${JSON.stringify(done)}`);

    /* AND RUNNING IT AGAIN CHANGES NOTHING — idempotent across reruns. */
    await fill.sweepMarks(handle, { now: Date.parse(`${nextWorking}T07:00:00Z`), userId: id });
    assert.strictEqual((await lines(id)).length, 2, 'no duplicate on a second sweep');

    /* AND TWO SWEEPS AT ONCE do the same work once. The unique key is what
       makes that true rather than the read; both are exercised. */
    const later = WORKING.filter((d) => d > nextWorking)[0];
    if (later) {
      const at = Date.parse(`${later}T06:00:00Z`);
      await Promise.all([
        fill.sweepMarks(handle, { now: at, userId: id }),
        fill.sweepMarks(handle, { now: at, userId: id }),
        fill.sweepMarks(handle, { now: at, userId: id }),
      ]);
      const dates = (await lines(id)).map((l) => l.d);
      assert.strictEqual(new Set(dates).size, dates.length,
        `three concurrent sweeps wrote one line each: ${dates.join(' ')}`);
    }
    await endRange(id, r.body.rangeId);
  });

  await t.test('materialise() itself refuses a day that has not arrived', async () => {
    /* THE INVARIANT ASKED OF THE ONE FUNCTION THAT WRITES A LINE, directly.
       
       "Never before the day arrives" is guarded in three places — this
       function's own filter, the sweep's SQL, and dueDays() for a vacation —
       and the mutation run showed that the two outer ones hid the inner one:
       breaking materialise's filter changed nothing any test could see. That is
       the wrong way round. The inner one is where the invariant belongs,
       because materialise() is exported and is the only code that writes a
       system line; the outer two are there so a sweep does not fetch rows it
       cannot use. So it is asked here on its own, with a future day handed
       straight to it. */
    const id = await makePerson('direct', 'Direct Call');
    const fill = require('../src/vacation-timesheet');
    const handle = { query: async (text, params) => ({ rows: await sql(cfg, text.replace(/\$(\d+)/g, '?'), params) }) };
    const tomorrow = WORKING.find((d) => d > TODAY);
    assert.ok(tomorrow, 'there is a later working day');

    const made = await fill.materialise(handle, {
      userId: id, rangeId: 'a-range-of-one-future-day', source: 'leave',
      days: [{ date: tomorrow, portion: 'full' }],
    }, { now: Date.parse(`${TODAY}T09:00:00Z`) });
    assert.deepStrictEqual(made.created, [], 'nothing was written');
    assert.deepStrictEqual(made.skipped, [], 'and it was not even considered a skip');
    assert.strictEqual((await lines(id)).length, 0);

    /* AND THE SAME CALL ON THE DAY ITSELF DOES WRITE, so the refusal above is
       the date and not something else about the call. */
    const now = await fill.materialise(handle, {
      userId: id, rangeId: 'a-range-of-one-future-day', source: 'leave',
      days: [{ date: tomorrow, portion: 'full' }],
    }, { now: Date.parse(`${tomorrow}T09:00:00Z`) });
    assert.deepStrictEqual(now.created, [tomorrow]);
    await sql(cfg, 'DELETE FROM timesheet_entries WHERE user_id = ?', [id]);
  });

  /* ===================================================================== */
  /* THE SKIP RULES                                                        */
  /* ===================================================================== */

  await t.test('a day the person has already filed is never overwritten', async () => {
    const id = await makePerson('theirs', 'Their Own Line');
    const own = await as('theirs', '/timesheets/entries', { method: 'POST',
      body: { date: TODAY, hours: 2, nonProject: 'admin', notes: 'my own paperwork' } });
    assert.strictEqual(own.status, 201, JSON.stringify(own.body));

    const r = await mark({ userId: id, kind: 'leave', portion: 'full', until: addDays(TODAY, 6) });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.timesheet, 0, 'nothing was filled');

    const filled = await lines(id);
    assert.strictEqual(filled.length, 1, 'their line and no other');
    assert.strictEqual(filled[0].notes, 'my own paperwork');
    assert.strictEqual(filled[0].src, null, 'and it is still theirs');
    assert.ok(!(await sheetDays(id)).some((d) => Number(d.auto) === 1),
      'and the system submitted nothing');
    await endRange(id, r.body.rangeId);
  });

  await t.test('a day the person submitted themselves is never overwritten', async () => {
    const id = await makePerson('submitted', 'Already Submitted');
    await as('submitted', '/timesheets/entries', { method: 'POST',
      body: { date: TODAY, hours: 8, nonProject: 'admin', notes: 'a full day of admin' } });
    const sub = await as('submitted', '/timesheets/submit', { method: 'POST', body: { date: TODAY } });
    assert.strictEqual(sub.status, 200, JSON.stringify(sub.body));

    const r = await mark({ userId: id, kind: 'leave', portion: 'full' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const days = await sheetDays(id);
    assert.strictEqual(days[0].status, 'submitted');
    assert.ok(!Number(days[0].auto), 'their submission, not the system’s');
    assert.strictEqual((await lines(id)).length, 1, 'and still only their line');
    await undo(id, TODAY);
  });

  await t.test('a weekly off or a holiday gets no row and no line', async () => {
    const id = await makePerson('nonworking', 'Non Working');
    if (!SKIPPED_DAYS.length) {
      t.diagnostic('the studio works all fourteen days, so there is nothing to skip');
      return;
    }
    const r = await mark({ userId: id, kind: 'leave', portion: 'full', until: addDays(TODAY, 13) });
    assert.strictEqual(r.status, 200);
    const rows = (await dayRows(id)).map((x) => x.d);
    for (const d of SKIPPED_DAYS) {
      assert.ok(!rows.includes(d), `${d} is a non-working day and got no row`);
    }
    assert.deepStrictEqual(r.body.skipped, SKIPPED_DAYS, 'and the press names them');
    await endRange(id, r.body.rangeId);
  });

  /* ===================================================================== */
  /* THE EXACT-HOURS RULE                                                  */
  /* ===================================================================== */

  await t.test('a system Leave line never helps anybody reach the requirement', async () => {
    const ruleOn = await as('root', '/admin/settings/timesheet', { method: 'PUT',
      body: { hoursRuleEnabled: true, hoursRuleFrom: addDays(TODAY, -60), maxDayHours: 8 } });
    assert.strictEqual(ruleOn.status, 200, JSON.stringify(ruleOn.body));

    const dayOf = async (who, date) => {
      const week = await as(who, `/timesheets/week?date=${date}`);
      return (week.body.days || []).find((d) => d.date === date);
    };

    /* A HALF DAY: the requirement is half, the system line is half, and the
       system line does not count — so the person still owes the other half.
       This is the loophole Part C exists to close, stated as a figure. */
    const half = await makePerson('rulehalf', 'Rule Half');
    const rh = await mark({ userId: half, kind: 'leave', portion: 'first_half' });
    assert.strictEqual(rh.status, 200, JSON.stringify(rh.body));
    let card = await dayOf('rulehalf', TODAY);
    assert.strictEqual(card.hoursRule.applies, true);
    assert.strictEqual(card.hoursRule.required, 400, 'half the setting');
    assert.strictEqual(card.hoursRule.logged, 0, 'and the system Leave line counts for nothing');
    assert.strictEqual(card.hoursRule.status, 'short');
    assert.strictEqual(card.hoursRule.canSubmit, false);
    assert.strictEqual((await as('rulehalf', '/timesheets/submit',
      { method: 'POST', body: { date: TODAY } })).status, 422, 'and submit is refused');

    /* AND THE ADD FORM IS LIMITED TO THE HALF THEY OWE, not to a day's worth
       and not to nothing. */
    const over = await as('rulehalf', '/timesheets/entries', { method: 'POST',
      body: { date: TODAY, hours: 5, nonProject: 'admin' } });
    assert.strictEqual(over.status, 422, JSON.stringify(over.body));
    const fits = await as('rulehalf', '/timesheets/entries', { method: 'POST',
      body: { date: TODAY, hours: 4, nonProject: 'admin', notes: 'the morning I worked' } });
    assert.strictEqual(fits.status, 201, JSON.stringify(fits.body));
    card = await dayOf('rulehalf', TODAY);
    assert.strictEqual(card.hoursRule.logged, 400, 'their own four hours, and only theirs');
    assert.strictEqual(card.hoursRule.status, 'exact');
    assert.strictEqual((await as('rulehalf', '/timesheets/submit',
      { method: 'POST', body: { date: TODAY } })).status, 200, 'now it submits');

    /* A FULL DAY: nothing is owed at all, so the rule says nothing. */
    const full = await makePerson('rulefull', 'Rule Full');
    await mark({ userId: full, kind: 'leave', portion: 'full' });
    card = await dayOf('rulefull', TODAY);
    assert.strictEqual(card.hoursRule.applies, false);
    assert.strictEqual(card.hoursRule.required, 0);
    assert.strictEqual(card.hoursRule.inactiveBecause, 'nothing_owed');

    /* ON SITE: a full day's requirement, met exactly by the system line, which
       DOES count — because they were at work. */
    const site = await makePerson('rulesite', 'Rule Site');
    await mark({ userId: site, kind: 'onsight', onsightSub: ON_SITE });
    card = await dayOf('rulesite', TODAY);
    assert.strictEqual(card.hoursRule.required, 800, 'a day at the desk, wherever the desk is');
    assert.strictEqual(card.hoursRule.logged, 800, 'and the On Site line counts');
    assert.strictEqual(card.hoursRule.status, 'exact');
    assert.strictEqual(card.status, 'submitted', 'which is why the system could submit it');

    await as('root', '/admin/settings/timesheet', { method: 'PUT',
      body: { hoursRuleEnabled: false } });
  });

  /* ===================================================================== */
  /* SYSTEM LINES ARE NOT THE PERSON'S                                     */
  /* ===================================================================== */

  await t.test('a system line cannot be edited or deleted by the person', async () => {
    const id = await makePerson('readonly', 'Read Only');
    const r = await mark({ userId: id, kind: 'onsight', onsightSub: ON_SITE });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const [line] = await sql(cfg,
      'SELECT id FROM timesheet_entries WHERE user_id = ? AND entry_date = ?', [id, TODAY]);
    assert.ok(line, 'the system filed one');

    /* THE DAY IS REOPENED FIRST, so the refusal that follows is about the LINE
       and not about the day being locked — which would have passed for the
       wrong reason. */
    const reopened = await as('root', '/timesheets/reopen',
      { method: 'POST', body: { date: TODAY, userId: id } });
    assert.ok([200, 403, 404].includes(reopened.status), `reopen: ${reopened.status}`);

    const patched = await as('readonly', `/timesheets/entries/${line.id}`,
      { method: 'PATCH', body: { hours: 1 } });
    assert.strictEqual(patched.status, 409, JSON.stringify(patched.body));
    assert.match(patched.body.error, /On Site mark/, 'and it names the source it came from');
    const deleted = await as('readonly', `/timesheets/entries/${line.id}`, { method: 'DELETE' });
    assert.strictEqual(deleted.status, 409, JSON.stringify(deleted.body));
    assert.strictEqual((await lines(id)).length, 1, 'the line is still there');
    await endRange(id, r.body.rangeId);
  });

  /* ===================================================================== */
  /* ENDING EARLY                                                          */
  /* ===================================================================== */

  await t.test('End early clears today and after, and never the past', async () => {
    const id = await makePerson('ending', 'Ending Early');
    const past = addDays(TODAY, -7);
    const until = addDays(TODAY, 13);

    /* A PAST DAY, MARKED SEPARATELY, so there is a past to protect. Root holds
       followup.mark_past_dates. */
    const back = await mark({ userId: id, kind: 'leave', portion: 'full', date: past });
    assert.ok([200, 409].includes(back.status), JSON.stringify(back.body));
    const pastFilled = back.status === 200 ? (await lines(id)).length : 0;

    const r = await mark({ userId: id, kind: 'leave', portion: 'full', until });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const before = await lines(id);
    assert.ok(before.some((l) => l.d === TODAY), 'today was filled');

    const end = await endRange(id, r.body.rangeId);
    assert.strictEqual(end.status, 200, JSON.stringify(end.body));
    assert.ok(end.body.ended.length >= 1);
    assert.ok(end.body.ended.every((d) => d >= TODAY), 'only today and after');

    const rowsLeft = (await dayRows(id)).map((x) => x.d);
    assert.ok(rowsLeft.every((d) => d < TODAY), `nothing from today on: ${rowsLeft.join(' ')}`);
    const linesLeft = await lines(id);
    assert.ok(linesLeft.every((l) => l.d < TODAY), 'and no system line from today on');
    if (pastFilled) {
      assert.ok(linesLeft.some((l) => l.d === past), 'the past day keeps its line');
    }

    /* ENDING IT TWICE IS A 404 AND NOT A SECOND REMOVAL. */
    const again = await endRange(id, r.body.rangeId);
    assert.strictEqual(again.status, 404, JSON.stringify(again.body));
    assert.strictEqual(again.body.code, 'nothing_to_end');
  });

  await t.test('End early leaves a line the person typed alone', async () => {
    const id = await makePerson('mixed', 'Mixed Days');
    const r = await mark({ userId: id, kind: 'leave', portion: 'second_half',
      until: addDays(TODAY, 6) });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    /* A half day is not submitted, so they can still file their own half. */
    const own = await as('mixed', '/timesheets/entries', { method: 'POST',
      body: { date: TODAY, hours: 4, nonProject: 'admin', notes: 'the half I worked' } });
    assert.strictEqual(own.status, 201, JSON.stringify(own.body));

    const end = await endRange(id, r.body.rangeId);
    assert.strictEqual(end.status, 200, JSON.stringify(end.body));
    const left = await lines(id);
    assert.strictEqual(left.length, 1, JSON.stringify(left));
    assert.strictEqual(left[0].notes, 'the half I worked', 'their line survived');
    assert.strictEqual(left[0].src, null);
  });

  await t.test('undoing today’s mark takes its line and submission back', async () => {
    const id = await makePerson('undone', 'Undone');
    const r = await mark({ userId: id, kind: 'leave', portion: 'full' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await lines(id)).length, 1);
    assert.strictEqual((await sheetDays(id))[0].status, 'submitted');

    const u = await undo(id, TODAY);
    assert.strictEqual(u.status, 200, JSON.stringify(u.body));
    assert.strictEqual((await lines(id)).length, 0, 'the system line is gone');
    assert.ok(!(await sheetDays(id)).some((d) => d.status === 'submitted'),
      'and the system submission with it');
  });

  /* ===================================================================== */
  /* THE SWITCH, AND THE PERMISSIONS                                       */
  /* ===================================================================== */

  await t.test('the switch off stops new lines and leaves old ones alone', async () => {
    const id = await makePerson('switched', 'Switched Off');
    const on = await mark({ userId: id, kind: 'leave', portion: 'full' });
    assert.strictEqual(on.status, 200);
    assert.strictEqual((await lines(id)).length, 1, 'filled while it was on');

    const off = await as('root', '/admin/settings/leave', { method: 'PUT',
      body: { enabled: true, autoTimesheetMarks: false } });
    assert.strictEqual(off.status, 200, JSON.stringify(off.body));

    const other = await makePerson('switched2', 'Switched Off Too');
    const after = await mark({ userId: other, kind: 'onsight', onsightSub: ON_SITE });
    assert.strictEqual(after.status, 200, JSON.stringify(after.body));
    assert.strictEqual((await lines(other)).length, 0, 'nothing new is written');
    assert.strictEqual((await lines(id)).length, 1, 'and the old line stays');

    await as('root', '/admin/settings/leave', { method: 'PUT',
      body: { enabled: true, autoTimesheetMarks: true } });
  });

  await t.test('the maximum-days setting is validated and is obeyed', async () => {
    const bad = await as('root', '/admin/settings/leave', { method: 'PUT',
      body: { enabled: true, markMaxRangeDays: 400 } });
    assert.strictEqual(bad.status, 422, JSON.stringify(bad.body));
    assert.ok((bad.body.errors || []).some((e) => e.field === 'markMaxRangeDays'));
    assert.strictEqual((await as('root', '/admin/settings/leave', { method: 'PUT',
      body: { enabled: true, markMaxRangeDays: 0 } })).status, 422, 'and zero');

    const narrowed = await as('root', '/admin/settings/leave', { method: 'PUT',
      body: { enabled: true, markMaxRangeDays: 3 } });
    assert.strictEqual(narrowed.status, 200, JSON.stringify(narrowed.body));
    const id = await makePerson('narrow', 'Narrow');
    const tooLong = await mark({ userId: id, kind: 'leave', portion: 'full',
      until: addDays(TODAY, 3) });
    assert.strictEqual(tooLong.status, 400, JSON.stringify(tooLong.body));
    assert.match(tooLong.body.error, /at most 3/);

    await as('root', '/admin/settings/leave', { method: 'PUT',
      body: { enabled: true, markMaxRangeDays: 60 } });
  });

  await t.test('the same keys as before govern marking and ending', async () => {
    /* NO NEW PERMISSION WAS ADDED. The range is marked with the key that marked
       the day, and ended with the key that marked it — the brief's rule, and
       what this asserts by taking each key away in turn. */
    const id = await makePerson('perms', 'Perms');
    const role = 'team_lead';
    const held = (await as('root', `/permissions/roles/${role}`)).body.role.permissions
      .filter((p) => p.enabled).map((p) => p.key);
    const grant = (keys) => as('root', `/permissions/roles/${role}`, { method: 'PUT',
      body: { permissions: keys } });

    const lead = await as('root', '/users', { method: 'POST',
      body: { name: 'Lead', email: 'lead@fill.test', role, password: PASSWORD } });
    assert.strictEqual(lead.status, 201, JSON.stringify(lead.body));

    /* BOTH ON ONE PROJECT. People to follow up is scoped by project reach for
       anybody who is not studio-wide, so a lead with no project in view is
       refused before the key is even consulted — which is a different refusal
       from the one this test is about, and the first draft of it tripped on
       exactly that. */
    const client = await as('root', '/clients', { method: 'POST', body: { name: 'Fill Co' } });
    assert.strictEqual(client.status, 201, JSON.stringify(client.body));
    const project = await as('root', '/projects', { method: 'POST',
      body: { name: 'Fill Project', clientId: client.body.client.id } });
    assert.strictEqual(project.status, 201, JSON.stringify(project.body));
    for (const who of [id, lead.body.user.id]) {
      await as('root', `/users/${who}`, { method: 'PATCH', body: { projectId: project.body.project.id } });
    }
    await as('root', `/users/${id}`, { method: 'PATCH', body: { reportsToId: lead.body.user.id } });
    token.lead = await login('lead@fill.test');

    const base2 = [...new Set([...held, 'report.follow_up', 'report.admin_dashboard'])];
    await grant(base2.filter((k) => k !== 'followup.mark_leave'));
    token.lead = await login('lead@fill.test');
    const denied = await api(base, '/admin-dashboard/follow-up/day-status', { method: 'POST',
      token: token.lead, body: { userId: id, kind: 'leave', portion: 'full' } });
    assert.strictEqual(denied.status, 403, JSON.stringify(denied.body));

    await grant([...base2, 'followup.mark_leave']);
    token.lead = await login('lead@fill.test');
    const allowed = await api(base, '/admin-dashboard/follow-up/day-status', { method: 'POST',
      token: token.lead, body: { userId: id, kind: 'leave', portion: 'full', until: addDays(TODAY, 6) } });
    assert.strictEqual(allowed.status, 200, JSON.stringify(allowed.body));

    /* AND ENDING IT NEEDS THE SAME KEY, not a new one. */
    await grant(base2.filter((k) => k !== 'followup.mark_leave'));
    token.lead = await login('lead@fill.test');
    const cannotEnd = await api(base, '/admin-dashboard/follow-up/day-status/end-range',
      { method: 'POST', token: token.lead, body: { userId: id, rangeId: allowed.body.rangeId } });
    assert.strictEqual(cannotEnd.status, 403, JSON.stringify(cannotEnd.body));

    await grant([...base2, 'followup.mark_leave']);
    token.lead = await login('lead@fill.test');
    const canEnd = await api(base, '/admin-dashboard/follow-up/day-status/end-range',
      { method: 'POST', token: token.lead, body: { userId: id, rangeId: allowed.body.rangeId } });
    assert.strictEqual(canEnd.status, 200, JSON.stringify(canEnd.body));

    await grant(held);
  });

  /* ===================================================================== */
  /* WHAT THE REST OF THE APPLICATION SEES                                 */
  /* ===================================================================== */

  await t.test('the chip, the download and My History all say the right thing', async () => {
    const id = await makePerson('seen', 'Seen Everywhere');
    const r = await mark({ userId: id, kind: 'onsight', until: addDays(TODAY, 6),
      onsightSub: ON_SITE, note: 'the integration' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));

    /* THE CHIP says how far it runs and offers End early. */
    const fu = await followUp(TODAY);
    const row = [...(fu.notFilled.rows || []), ...(fu.notStarted.rows || []),
      ...(fu.leave.rows || [])].find((x) => (x.id || x.userId) === id);
    assert.ok(row, 'the person is on the screen somewhere');
    const mk = row.dayStatus || row;
    if (mk && mk.until !== undefined) {
      assert.ok(mk.until > TODAY, `the chip knows it runs on: ${mk.until}`);
      assert.strictEqual(mk.rangeId, r.body.rangeId);
    }

    /* MY HISTORY shows the day as submitted by the system. */
    const hist = await as('seen', `/history?from=${TODAY}&to=${TODAY}`);
    assert.strictEqual(hist.status, 200, JSON.stringify(hist.body));
    const card = (hist.body.days || []).find((d) => d.date === TODAY);
    assert.ok(card, 'the day is in My History');
    assert.strictEqual(card.timesheet.autoSubmitted, true, 'and says the system submitted it');
    assert.strictEqual(card.timesheet.status, 'submitted');

    /* THE DOWNLOAD puts the On Site Client in the Client Name column. */
    const held = (await as('root', '/permissions/roles/super_admin')).body.role.permissions
      .filter((p) => p.enabled).map((p) => p.key);
    assert.ok(held.includes('timesheet.export'), 'root can download');
    const res = await fetch(`${base}/timesheet/export?from=${TODAY}&to=${TODAY}&include=nonprojects`,
      { headers: { Authorization: `Bearer ${token.root}` } });
    assert.strictEqual(res.status, 200);
    /* PARSED, NOT GREPPED. An .xlsx is a zip, so the label is not in the raw
       bytes at all — the first draft of this searched them and failed for that
       reason rather than for the one it was testing. */
    const validator = require('./xlsx-validator');
    const parts = validator.parts(Buffer.from(await res.arrayBuffer()));
    const sheet = validator.parseXml(parts.parts.get('xl/worksheets/sheet1.xml').toString('utf8'));
    const kid = (n, name) => n.children.find((c) => c.name === name);
    const kids = (n, name) => n.children.filter((c) => c.name === name);
    const rows = kids(kid(sheet, 'sheetData'), 'row').filter((r) => Number(r.attrs.r) >= 3);
    const cells = (row) => {
      const by = new Map();
      for (const c of kids(row, 'c')) {
        const is = kid(c, 'is');
        by.set(c.attrs.r.replace(/\d+/g, ''), is ? (kid(is, 't') || {}).text : null);
      }
      return by;
    };
    const mine = rows.map(cells).filter((m) => m.get('B') === 'Seen Everywhere');
    assert.strictEqual(mine.length, 1, `one line in the file: ${rows.length} rows`);
    /* COLUMN C IS Client Name, AND IT HOLDS THE On Site Client — Prompt 78's one
       change to Prompt 77's mapping. Column E names it too, as the category and
       sub-option it is. */
    assert.strictEqual(mine[0].get('C'), ON_SITE_LABEL, 'Client Name holds the On Site Client');
    assert.strictEqual(mine[0].get('D'), 'Non-Project');
    assert.match(mine[0].get('E') || '', /On Site/);

    await endRange(id, r.body.rangeId);
  });
});
