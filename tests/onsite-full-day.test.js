/* AN ON SITE DAY IS A WHOLE DAY (Prompt 100).
 *
 * The owner's screen read "4h of 8h logged, 4h to go" for three days spent at
 * a client's office, with a line saying "On Site (second half)" that nobody
 * had asked for. Nothing had stored a half: the fill read a missing portion as
 * one. These hold the default at FULL, hold a chosen half at a half, and hold
 * every consumer to the same answer.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');

const P = 'OnSite-100-Suite!';
const IST = 5.5 * 3600000;

/* A studio with one employee, one On Site client and three past weekdays. */
async function studio(suffix) {
  const cfg = h.config(suffix);
  await h.resetSchema(cfg);
  const server = await h.startServer(cfg, { BOOTSTRAP_TOKEN: 'o100',
    DEFAULT_USER_PASSWORD: P, WORK_HOURS_SWEEP_MINUTES: '0', VACATION_SWEEP_MS: '0' });
  const api = (p, o = {}) => h.api(server.base, p, o);
  await api('/auth/bootstrap', { method: 'POST', body: {
    token: 'o100', name: 'Owner', email: `owner@${suffix}.test`, password: P } });
  const root = (await api('/auth/login', { method: 'POST', body: {
    email: `owner@${suffix}.test`, password: P } })).body.token;

  const mk = async (name, email, role = 'game_artist') => {
    const r = await api('/users', { token: root, method: 'POST',
      body: { name, email, password: P, role } });
    assert.ok(r.status < 400, `${name}: ${JSON.stringify(r.body)}`);
    return r.body.user.id;
  };
  const tam = await mk('Tam Das', `tam@${suffix}.test`);
  const tamTok = (await api('/auth/login', { method: 'POST', body: {
    email: `tam@${suffix}.test`, password: P } })).body.token;

  /* THE EXACT-HOURS RULE ARMED, because the whole complaint is about what the
     day says it still owes. It ships off, so a fixture that leaves it off
     proves nothing about "4h of 8h logged". */
  const istNow = new Date(Date.now() + IST).toISOString().slice(0, 10);
  const ruleFrom = new Date(Date.parse(`${istNow}T00:00:00Z`) - 60 * 86400000)
    .toISOString().slice(0, 10);
  const armed = await api('/admin/settings/timesheet', { token: root, method: 'PUT', body: {
    maxDayHours: 8, minLineHours: 0.25, maxLineHours: 24, loggableDays: [1, 2, 3, 4, 5],
    hoursRuleEnabled: true, hoursRuleFrom: ruleFrom } });
  assert.strictEqual(armed.status, 200, `arming the hours rule: ${JSON.stringify(armed.body)}`);

  const clients = (await api('/onsite', { token: root })).body.clients || [];
  assert.ok(clients.length, 'the studio comes with On Site clients');

  const istToday = new Date(Date.now() + IST).toISOString().slice(0, 10);
  const days = [];
  let d = Date.parse(`${istToday}T00:00:00Z`) - 86400000;
  while (days.length < 3) {
    if (![0, 6].includes(new Date(d).getUTCDay())) days.unshift(new Date(d).toISOString().slice(0, 10));
    d -= 86400000;
  }

  return { cfg, server, api, root, tam, tamTok, days, client: clients[0].key,
    required: () => 8,
    lines: async (userId = tam) => h.sql(cfg,
      'SELECT entry_date, hours, notes, system_source FROM timesheet_entries '
      + 'WHERE user_id = ? ORDER BY entry_date', [userId]),
    marks: async (userId = tam) => h.sql(cfg,
      'SELECT `date`, kind, `portion` FROM user_day_status WHERE user_id = ? ORDER BY `date`',
      [userId]),
    add: async (body) => api('/onsite', { token: root, method: 'POST', body: {
      userId: tam, from: days[0], until: days[days.length - 1], onsightSub: clients[0].key,
      note: null, ...body } }),
    stop: async () => h.stopServer(server) };
}

const hoursOf = (rows) => rows.map((r) => Number(r.hours));
const notesOf = (rows) => rows.map((r) => r.notes);

/* ========================================================================= */

test('a range with no day part fills the whole day, and names no half', async (t) => {
  const s = await studio('os100_full');
  t.after(() => s.stop());

  const made = await s.add({});
  assert.strictEqual(made.status, 201, JSON.stringify(made.body));
  assert.strictEqual(made.body.dayPart, 'full', 'the default is stated, not left empty');

  const lines = await s.lines();
  assert.strictEqual(lines.length, 3, 'one line per working day');
  assert.deepStrictEqual(hoursOf(lines), [8, 8, 8],
    'the whole of the required hours — this read [4,4,4] before Prompt 100');
  for (const note of notesOf(lines)) {
    assert.ok(!/half/i.test(note), `a full day names no half, got "${note}"`);
  }
  for (const m of await s.marks()) {
    assert.strictEqual(m.portion, 'full', 'and the day row says so');
  }
});

test('the day fills the exact-hours requirement on its own', async (t) => {
  const s = await studio('os100_rule');
  t.after(() => s.stop());
  await s.add({});

  const week = await s.api(`/timesheets/week?date=${s.days[0]}`, { token: s.tamTok });
  assert.strictEqual(week.status, 200, JSON.stringify(week.body));
  const day = (week.body.days || []).find((x) => x.date === s.days[0]);
  assert.ok(day, 'the day is in the week');
  assert.strictEqual(Number(day.hours), 8);
  assert.ok(day.hoursRule, 'the day carries the rule verdict');
  assert.strictEqual(day.hoursRule.status, 'exact',
    'an On Site day needs no idle or asset line beside it');
  /* AND IT SUBMITS ITSELF, which a half-filled day never could. */
  assert.strictEqual(day.status, 'submitted');
  assert.strictEqual(day.autoSubmitted, true);
  assert.strictEqual(day.submittedByLabel, 'Auto (On Site)',
    'and the label names what filed it, not the vacation it was copied from');
  assert.strictEqual(day.onsiteHalfRecorded, false, 'nothing to explain on a whole day');
});

test('a chosen half fills half, and says which half', async (t) => {
  const s = await studio('os100_half');
  t.after(() => s.stop());

  const made = await s.add({ dayPart: 'first_half' });
  assert.strictEqual(made.status, 201, JSON.stringify(made.body));
  assert.strictEqual(made.body.dayPart, 'first_half');

  const lines = await s.lines();
  assert.deepStrictEqual(hoursOf(lines), [4, 4, 4]);
  for (const note of notesOf(lines)) {
    assert.strictEqual(note, 'On Site (first half)',
      'the half is named, so a reader can tell it from a short full day');
  }
  for (const m of await s.marks()) assert.strictEqual(m.portion, 'first_half');

  /* AND THE REST OF THE DAY IS STILL THEIRS TO FILE. */
  const week = await s.api(`/timesheets/week?date=${s.days[0]}`, { token: s.tamTok });
  const day = (week.body.days || []).find((x) => x.date === s.days[0]);
  assert.strictEqual(day.hoursRule.status, 'short');
  assert.strictEqual(Number(day.hoursRule.remaining), 400, '4h left, in centihours');
  assert.strictEqual(day.status, 'draft', 'a half day is not submitted for them');
});

test('an unknown or missing day part is a full day, never an error', async (t) => {
  const s = await studio('os100_default');
  t.after(() => s.stop());

  /* ONE DAY EACH, rather than deleting and re-adding on the same date: a
     delete is SOFT and leaves the day rows behind for a past day, so the
     second value collided with the first and the failure looked like a
     refusal of the value rather than of the date. */
  const values = [undefined, null, '', 'nonsense', 'FULL'];
  const spread = [];
  const istNow = new Date(Date.now() + IST).toISOString().slice(0, 10);
  let d = Date.parse(`${istNow}T00:00:00Z`) - 86400000;
  while (spread.length < values.length) {
    if (![0, 6].includes(new Date(d).getUTCDay())) spread.push(new Date(d).toISOString().slice(0, 10));
    d -= 86400000;
  }
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    const made = await s.add({ dayPart: value, from: spread[i], until: spread[i] });
    assert.strictEqual(made.status, 201, `${String(value)}: ${JSON.stringify(made.body)}`);
    assert.strictEqual(made.body.dayPart, 'full',
      `"${String(value)}" must be a whole day — an absence is not a choice`);
  }
  const lines = await s.lines();
  assert.strictEqual(lines.length, values.length);
  for (const l of lines) assert.strictEqual(Number(l.hours), 8);
});

test('editing a range keeps its day part unless the edit changes it', async (t) => {
  const s = await studio('os100_keep');
  t.after(() => s.stop());

  const made = await s.add({ dayPart: 'second_half' });
  const id = made.body.id;
  let row = (await s.api('/onsite?show=all', { token: s.root })).body.entries.find((e) => e.id === id);
  assert.strictEqual(row.dayPart, 'second_half');

  /* AN EDIT THAT TOUCHES ONLY THE NOTE must not quietly restore the whole day. */
  const noted = await s.api(`/onsite/${id}`, { token: s.root, method: 'PATCH',
    body: { note: 'still a half', version: row.version } });
  assert.strictEqual(noted.status, 200, JSON.stringify(noted.body));
  row = (await s.api('/onsite?show=all', { token: s.root })).body.entries.find((e) => e.id === id);
  assert.strictEqual(row.dayPart, 'second_half', 'omitted means keep');
  assert.deepStrictEqual(hoursOf(await s.lines()), [4, 4, 4]);
});

test('"Change to full day" refiles the days that can still move', async (t) => {
  const s = await studio('os100_repair');
  t.after(() => s.stop());

  const made = await s.add({ dayPart: 'second_half' });
  const id = made.body.id;
  assert.deepStrictEqual(hoursOf(await s.lines()), [4, 4, 4]);

  /* THE FIRST DAY IS DECIDED, so it is a record and not ours to rewrite.
     INSERTED rather than updated: a HALF day does not reach the requirement,
     so it is never auto-submitted and has no timesheet_days row at all. An
     UPDATE matched nothing, the day was refiled like the others, and the test
     passed its own premise by accident. */
  await h.sql(s.cfg,
    "INSERT INTO timesheet_days (id, user_id, work_date, status, submitted_at, "
    + "auto_submitted, decided_at, decider_email) "
    + "VALUES (UUID(), ?, ?, 'approved', NOW(), 0, NOW(), 'lead@studio.test') "
    + "ON DUPLICATE KEY UPDATE status = 'approved', auto_submitted = 0",
    [s.tam, s.days[0]]);
  const premise = await h.sql(s.cfg,
    'SELECT status, auto_submitted FROM timesheet_days WHERE user_id = ? AND work_date = ?',
    [s.tam, s.days[0]]);
  assert.strictEqual(premise.length, 1, 'the decided day exists');
  assert.strictEqual(premise[0].status, 'approved');

  const row = (await s.api('/onsite?show=all', { token: s.root })).body.entries.find((e) => e.id === id);
  const fixed = await s.api(`/onsite/${id}`, { token: s.root, method: 'PATCH',
    body: { dayPart: 'full', version: row.version, alsoCorrectPast: true } });
  assert.strictEqual(fixed.status, 200, JSON.stringify(fixed.body));

  /* THE DRIVER HANDS BACK A Date, and String(aDate).slice(0, 10) is
     "Mon Dec 21", not an ISO day -- an earlier shape of this keyed the map on
     that and found nothing, which read as "the approved day lost its line"
     when the line was there all along. */
  const iso = (v) => (typeof v === 'string' ? v.slice(0, 10)
    : new Date(Date.parse(v) - 0).toISOString().slice(0, 10));
  const after = await s.lines();
  const byDate = new Map(after.map((r) => [iso(r.entry_date), r]));
  const approved = byDate.get(s.days[0]);
  assert.ok(approved, 'the approved day keeps its line');
  assert.strictEqual(Number(approved.hours), 4,
    'a decided day is left exactly as it was recorded');
  for (const d of s.days.slice(1)) {
    assert.strictEqual(Number(byDate.get(d).hours), 8, `${d} was refiled for the whole day`);
    assert.ok(!/half/i.test(byDate.get(d).notes), 'and no longer names a half');
  }

  /* AND THE DAY THAT COULD NOT MOVE SAYS SO. */
  const week = await s.api(`/timesheets/week?date=${s.days[0]}`, { token: s.tamTok });
  const day = (week.body.days || []).find((x) => x.date === s.days[0]);
  assert.strictEqual(day.onsiteHalfRecorded, true,
    'the person is told why their day reads four hours, not quietly left wondering');
});

test('the repair needs the manage key, not merely the view key', async (t) => {
  const s = await studio('os100_perm');
  t.after(() => s.stop());
  const made = await s.add({ dayPart: 'first_half' });
  const row = (await s.api('/onsite?show=all', { token: s.root })).body.entries.find(
    (e) => e.id === made.body.id);

  /* A READER, NOT A MARKER, and that distinction is the whole of this case.
     
     The first shape of this test used an artist, who holds no On Site key at
     all -- so they were refused by requirePermission('onsite.view') before
     mayManage was ever consulted, and deleting the manage gate entirely left
     the test green. A coordinator who may READ the studio's attendance and not
     change it is the person the gate exists for, and the one the catalogue's
     own note describes. */
  const reader = await s.api('/users', { token: s.root, method: 'POST', body: {
    name: 'Robin Reader', email: 'reader@os100_perm.test', password: P, role: 'coordinator' } });
  assert.ok(reader.status < 400, JSON.stringify(reader.body));
  const theirs = (await s.api('/auth/login', { method: 'POST', body: {
    email: 'reader@os100_perm.test', password: P } })).body.token;

  const held = (await s.api('/permissions/roles/coordinator', { token: s.root })).body;
  const keys = (held.permissions || []).filter((k) => k !== 'followup.mark_onsight');
  const granted = await s.api('/permissions/roles/coordinator', { token: s.root, method: 'PUT',
    body: { permissions: [...new Set([...keys, 'onsite.view'])] } });
  assert.ok(granted.status < 400, JSON.stringify(granted.body));

  /* AND TAM REPORTS TO THEM, so visibility is not what refuses the edit.
     Without this the coordinator is stopped by mayActOn -- also a 403 -- and
     the case cannot tell the two refusals apart: a mutation that deleted the
     manage gate outright still passed, because the next gate caught it. */
  await h.sql(s.cfg, 'UPDATE users SET reports_to_id = ? WHERE id = ?',
    [reader.body.user.id, s.tam]);

  /* They can read the tab... */
  const list = await s.api('/onsite?show=all', { token: theirs });
  assert.strictEqual(list.status, 200, 'the reader may open the tab');
  assert.strictEqual(list.body.mayManage, false, 'and is told they may not change anything');

  /* ...and cannot refile anybody's hours. */
  const tried = await s.api(`/onsite/${made.body.id}`, { token: theirs, method: 'PATCH',
    body: { dayPart: 'full', version: row.version } });
  assert.strictEqual(tried.status, 403,
    `reading is not marking, got ${tried.status}: ${JSON.stringify(tried.body)}`);
  assert.match(String(tried.body.error), /Mark On Site/,
    `and it is the MARKING key that refused, not the reach: ${JSON.stringify(tried.body)}`);
  assert.deepStrictEqual(hoursOf(await s.lines()), [4, 4, 4], 'and nothing moved');
});

test('the audit entry names the change in words', async (t) => {
  const s = await studio('os100_audit');
  t.after(() => s.stop());
  const made = await s.add({ dayPart: 'second_half' });
  const row = (await s.api('/onsite?show=all', { token: s.root })).body.entries.find(
    (e) => e.id === made.body.id);
  await s.api(`/onsite/${made.body.id}`, { token: s.root, method: 'PATCH',
    body: { dayPart: 'full', version: row.version } });

  const log = await h.sql(s.cfg,
    "SELECT summary, changes FROM activity_log WHERE action = 'onsite.edit' "
    + 'ORDER BY created_at DESC LIMIT 1');
  assert.ok(log.length, 'the edit is logged');
  assert.match(log[0].summary, /day changed to a full day/,
    `got: ${log[0].summary}`);
  assert.match(String(log[0].changes), /second half/, 'with what it was before');
});

test('the page copy of the day function is the server copy', () => {
  const fs = require('node:fs');
  const cut = (text) => {
    const a = text.indexOf('/* ===== MIRROR START: onsite-day ===== */');
    const b = text.indexOf('/* ===== MIRROR END: onsite-day ===== */');
    assert.ok(a >= 0 && b > a, 'both markers are there');
    return text.slice(a, b);
  };
  const server = cut(fs.readFileSync(`${__dirname}/../src/onsite-day.js`, 'utf8'));
  const page = cut(fs.readFileSync(`${__dirname}/../public/index.html`, 'utf8'));
  assert.strictEqual(page, server,
    'the form, the fill and the repair must not come to three different answers');
});

test('the function itself, across every value it can be handed', () => {
  const o = require('../src/onsite-day');
  const table = [
    [undefined, 8, 8, 'On Site'],
    [null, 8, 8, 'On Site'],
    ['', 8, 8, 'On Site'],
    ['full', 8, 8, 'On Site'],
    ['nonsense', 8, 8, 'On Site'],
    ['first_half', 8, 4, 'On Site (first half)'],
    ['second_half', 8, 4, 'On Site (second half)'],
    /* A DAY THAT ASKS FOR LESS fills less, which is the point of taking the
       requirement rather than a constant. */
    ['full', 6, 6, 'On Site'],
    ['first_half', 6, 3, 'On Site (first half)'],
    /* An odd requirement halves to the nearest reachable centihour. */
    ['second_half', 7.5, 3.75, 'On Site (second half)'],
    /* And nothing owed fills nothing. */
    ['full', 0, 0, 'On Site'],
    ['first_half', null, 0, 'On Site (first half)'],
  ];
  for (const [part, required, hours, label] of table) {
    const got = o.onsiteHoursFor(part, required);
    assert.strictEqual(got.hours, hours, `${String(part)} of ${String(required)}h`);
    assert.strictEqual(got.label, label);
  }
  assert.strictEqual(o.onsiteIsHalf(undefined), false);
  assert.strictEqual(o.onsiteIsHalf('second_half'), true);
});

/* =========================================================================
 * EVERY CONSUMER, ONE ANSWER.
 *
 * The brief asks that the Timesheet, the download, My History, the reporting
 * API and the day status agree about what an On Site day is worth. They do not
 * all answer the same QUESTION — My History and People to follow up carry a
 * label and no hours, and Work Efficiency has no available-hours denominator
 * at all (it is man hours over time spent on the same assets, so an On Site
 * day never enters it). So this holds each to the question it actually asks.
 * ====================================================================== */
test('the Timesheet, the download, History and the API agree about the day', async (t) => {
  const s = await studio('os100_consume');
  t.after(() => s.stop());
  await s.add({});

  const day = s.days[0];

  /* 1. THE TIMESHEET. */
  const week = await s.api(`/timesheets/week?date=${day}`, { token: s.tamTok });
  const row = (week.body.days || []).find((x) => x.date === day);
  assert.strictEqual(Number(row.hours), 8);
  assert.strictEqual(row.entries.length, 1);
  assert.strictEqual(row.entries[0].notes, 'On Site',
    'no admin note was given, so the line carries the rule\'s own words — and '
    + 'those words name no half');

  /* 2. THE DAY STATUS, which is where the part is kept. */
  const mark = row.dayMark;
  assert.strictEqual(mark.kind, 'onsight');
  assert.strictEqual(mark.portion, 'full');
  assert.strictEqual(mark.label, 'On Site', 'and the chip names no half');
  assert.strictEqual(mark.required, true, 'the day still asks for its hours');

  /* 3. MY HISTORY — a label, not a figure. */
  await h.sql(s.cfg, 'UPDATE users SET created_at = ? WHERE id = ?',
    [new Date(Date.now() - 60 * 86400000), s.tam]);
  const hist = await s.api(`/history?userId=${s.tam}&from=${day}&to=${day}`, { token: s.root });
  assert.strictEqual(hist.status, 200, JSON.stringify(hist.body));
  const hday = (hist.body.days || []).find((d) => d.date === day);
  assert.ok(hday, 'the day is in the history');
  /* History calls it a `chip`, not a `mark`. */
  assert.match(String(hday.chip && hday.chip.label), /^On Site/,
    `History names the arrangement: ${JSON.stringify(hday.chip)}`);
  assert.strictEqual(hday.chip.kind, 'onsight');
  assert.ok(!/half/i.test(String(hday.chip.label)), 'and no half it did not have');

  /* 4. THE DOWNLOAD, which reads the stored line. */
  const dl = await h.raw(s.server.base,
    `/timesheet/export?from=${day}&to=${day}&mode=all`, { token: s.root });
  assert.strictEqual(dl.status, 200, `the workbook is served: ${dl.status}`);

  /* 5. THE REPORTING API's timesheet_entries dataset. */
  await s.api('/admin/reporting-api/settings', { token: s.root, method: 'PUT',
    body: { enabled: true } });
  const client = await s.api('/admin/reporting-api/clients', { token: s.root, method: 'POST',
    body: { name: 'On Site check', scopes: ['timesheet_entries'], password: P } });
  assert.strictEqual(client.status, 201, JSON.stringify(client.body));
  const pulled = await h.api(s.server.base, `/v1/timesheet_entries?from=${day}&to=${day}`,
    { headers: { Authorization: `Bearer ${client.body.token}` } });
  assert.strictEqual(pulled.status, 200, JSON.stringify(pulled.body));
  const mine = (pulled.body.data || []).filter((r) => r.user_id === s.tam);
  assert.strictEqual(mine.length, 1, 'one row for the day');
  const apiHours = Number(mine[0].task_hours) + Number(mine[0].idle_hours || 0);
  assert.ok(Math.abs(apiHours - 8) < 0.01,
    `the API reports ${apiHours}h for a day the Timesheet says is 8h: ${JSON.stringify(mine[0])}`);
});

/* People to follow up: On Site takes its own branch before the portion line,
   so it carries a label and never a half. Held here because the brief lists it
   among the consumers and because that branch is easy to lose. */
test('People to follow up names the arrangement, not a half', async (t) => {
  const s = await studio('os100_followup');
  t.after(() => s.stop());
  /* A range covering TODAY, which is what the follow-up lists are about. */
  const istToday = new Date(Date.now() + IST).toISOString().slice(0, 10);
  const made = await s.add({ from: istToday, until: istToday });
  assert.strictEqual(made.status, 201, JSON.stringify(made.body));

  const dash = await s.api('/admin-dashboard/follow-up', { token: s.root });
  assert.strictEqual(dash.status, 200, JSON.stringify(dash.body));
  const text = JSON.stringify(dash.body);
  assert.ok(/On Site/.test(text), 'the arrangement is named');
  assert.ok(!/On Site \(second half\)/.test(text),
    'and never a half nobody chose');
});
