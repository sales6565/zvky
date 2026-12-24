#!/usr/bin/env node
/* DOES THE TIMESHEET SHOW *THIS PERSON'S* TIME ON *THE SELECTED DAY*? (Prompt 97)
 *
 * ===========================================================================
 * WHAT IT CHECKS, AND WHAT MAKES THE CHECK WORTH ANYTHING.
 *
 * The add-line form fills its locked Hours field from
 * GET /api/timesheets/suggest, which is workLog.dayTotalFor(). The claim under
 * test is narrow and specific: that figure is the time THE SHEET'S OWNER
 * recorded on THAT ASSET on THAT IST DAY, as working time — not the asset's
 * total, not everybody's, not the whole session's.
 *
 * So the expected figure here is worked out from the RAW SESSION ROWS by
 * arithmetic written in this file: clip each session to the day, clip it to the
 * day's recording spans, subtract leave windows, sum. It shares the schedule
 * and the leave list with the application — re-deriving a studio's recording
 * windows from the settings tables would be a second implementation of the
 * thing most likely to be wrong — but the part under test, the clipping and the
 * per-person filter, is independent. A checker that called dayTotalFor twice
 * would prove only that it equals itself.
 *
 *     node scripts/timesheet-day-check.js                 # every case it finds
 *     node scripts/timesheet-day-check.js <user> <date>    # one person, one day
 *
 * ===========================================================================
 * READ ONLY, structurally: every statement is a SELECT and it calls only the
 * read functions the routes call. A test asserts no writing statement appears.
 */
const db = require('../src/db');
const workLog = require('../src/work-log');
const workingTime = require('../src/working-time');
const workSchedule = require('../src/work-schedule');
const dayStatus = require('../src/day-status');
const history = require('../src/history');

const [who, onDate] = process.argv.slice(2);
const DAYS_BACK = 30;

const pad = (n) => String(n).padStart(2, '0');
const istClock = (ms) => {
  const d = new Date(Number(ms) + 5.5 * 3600000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} `
    + `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};
const hm = (ms) => {
  const m = Math.floor(Math.max(0, Number(ms) || 0) / 60000);
  return `${Math.floor(m / 60)}h ${pad(m % 60)}m`;
};
const hours2 = (ms) => Math.round((Number(ms) || 0) / 36000) / 100;

/* THE INDEPENDENT ARITHMETIC. Intersect [from, to) with the day, then with each
   of the day's recording spans, then take out the leave windows. Deliberately
   written as plain interval maths rather than by calling countedMsByDay. */
function overlap(aFrom, aTo, bFrom, bTo) {
  const lo = Math.max(aFrom, bFrom);
  const hi = Math.min(aTo, bTo);
  return hi > lo ? hi - lo : 0;
}

function expectedMs(sessions, day, schedule, leaveWindows) {
  const dayStart = workingTime.instantAt(day, 0);
  const dayEnd = dayStart + 24 * 3600000;
  const spans = workingTime.spansOn(day, schedule)
    .map(([from, to]) => [workingTime.instantAt(day, from), workingTime.instantAt(day, to)]);
  let total = 0;
  for (const s of sessions) {
    const from = Math.max(s.from, dayStart);
    const to = Math.min(s.to, dayEnd);
    if (to <= from) continue;
    for (const [spanFrom, spanTo] of spans) {
      let slice = overlap(from, to, spanFrom, spanTo);
      if (!slice) continue;
      /* The part of this slice that leave takes out. Each window separately,
         after merging, which is what the application does too — overlapping
         windows would otherwise be subtracted twice. */
      const sliceFrom = Math.max(from, spanFrom);
      const sliceTo = Math.min(to, spanTo);
      for (const w of mergeWindows(leaveWindows)) {
        slice -= overlap(sliceFrom, sliceTo, w.from, w.to);
      }
      total += Math.max(0, slice);
    }
  }
  return total;
}

function mergeWindows(windows) {
  const sorted = (windows || []).map((w) => ({ from: Number(w.from), to: Number(w.to) }))
    .filter((w) => Number.isFinite(w.from) && Number.isFinite(w.to) && w.to > w.from)
    .sort((a, b) => a.from - b.from);
  const out = [];
  for (const w of sorted) {
    const last = out[out.length - 1];
    if (last && w.from <= last.to) last.to = Math.max(last.to, w.to);
    else out.push({ ...w });
  }
  return out;
}

async function sessionsFor(userId, assetId) {
  const { rows } = await db.query(
    `SELECT id, UNIX_TIMESTAMP(started_at) AS startedAt,
            UNIX_TIMESTAMP(ended_at) AS endedAt,
            ended_at IS NULL AS stillOpen, ended_reason AS reason, seconds, round
       FROM work_sessions WHERE user_id = $1 AND asset_id = $2
       ORDER BY started_at`, [userId, assetId]
  );
  const now = Date.now();
  return rows.map((r) => ({
    id: r.id,
    from: Number(r.startedAt) * 1000,
    to: r.endedAt === null ? now : Number(r.endedAt) * 1000,
    open: Number(r.stillOpen) === 1,
    reason: r.reason || (Number(r.stillOpen) === 1 ? '(running)' : null),
    stored: r.seconds === null ? null : Number(r.seconds),
    round: Number(r.round) || null,
  }));
}

/* Which (person, asset, day) triples are worth printing: every day a session of
   theirs touched, in the window. */
async function cases() {
  if (who && onDate) {
    const { rows } = await db.query(
      `SELECT id, \`name\`, email FROM users WHERE id = $1 OR email = $1 OR \`name\` = $1 LIMIT 1`,
      [who]
    );
    if (!rows.length) { console.error(`No user matches "${who}".`); process.exit(1); }
    const { rows: assets } = await db.query(
      `SELECT DISTINCT w.asset_id AS assetId FROM work_sessions w WHERE w.user_id = $1`, [rows[0].id]
    );
    return assets.map((a) => ({ user: rows[0], assetId: a.assetId, day: onDate }));
  }
  const { rows } = await db.query(
    `SELECT DISTINCT w.user_id AS userId, w.asset_id AS assetId,
            DATE_FORMAT(CONVERT_TZ(w.started_at, '+00:00', '+05:30'), '%Y-%m-%d') AS day
       FROM work_sessions w
      WHERE w.started_at >= NOW() - INTERVAL ${DAYS_BACK} DAY
      ORDER BY day, w.user_id`
  );
  const people = new Map();
  for (const r of rows) {
    if (!people.has(r.userId)) {
      const { rows: u } = await db.query(
        'SELECT id, `name`, email FROM users WHERE id = $1', [r.userId]);
      people.set(r.userId, u[0] || { id: r.userId, name: r.userId, email: '' });
    }
  }
  return rows.map((r) => ({ user: people.get(r.userId), assetId: r.assetId, day: r.day }));
}

async function main() {
  const list = await cases();
  if (!list.length) {
    console.log('No work sessions in the window — nothing to check.');
    return;
  }
  /* THE STUDIO'S OWN SCHEDULE HAS TO BE LOADED FIRST, and forgetting it is the
   * kind of mistake this script exists to catch in others.
   *
   * work-schedule reads a mirror that src/recording-hours.js fills from the
   * database. In the server that happens at boot; in a script it does not, so
   * trackingWindow() hands back the SEEDED DEFAULT — and every figure, both the
   * expected one and dayTotalFor's, is then computed against a schedule the
   * studio does not use. Both sides agreed, because both read the same wrong
   * mirror, which is exactly how this hid: a fifteen-minute break in the
   * default schedule quietly took a quarter hour off every morning session.
   *
   * Loaded before anything is computed, and the window is printed below so the
   * reader can see which schedule the numbers are against. */
  await require('../src/recording-hours').load(db).catch(() => {});
  const schedule = workSchedule.trackingWindow();
  const hhmm = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
  console.log(`THE TIMESHEET'S DAY FIGURE, CHECKED AGAINST THE RAW SESSIONS`);
  console.log(`${list.length} (person, asset, day) case(s)`);
  console.log(`the studio's week: ${(schedule.workingDays || []).join(',')} · `
    + `${hhmm(schedule.dayStart)}-${hhmm(schedule.dayEnd)} · breaks `
    + `${(schedule.breaks || []).map((b) => `${hhmm(b.start !== undefined ? b.start : b[0])}-`
      + `${hhmm(b.end !== undefined ? b.end : b[1])}`).join(' ') || 'none'}\n`);

  let agreed = 0;
  const problems = [];

  for (const c of list) {
    const { rows: asset } = await db.query(
      'SELECT `code`, `name`, assignee_id AS assigneeId FROM assets WHERE id = $1', [c.assetId]);
    const label = asset[0] ? `${asset[0].code || ''} ${asset[0].name || ''}`.trim() : c.assetId;
    const sessions = await sessionsFor(c.user.id, c.assetId);
    const day = workingTime.istPartsOf(Date.parse(`${c.day}T00:00:00Z`) - 5.5 * 3600000).day;
    const dayStart = workingTime.instantAt(day, 0);
    const leaveWindows = await dayStatus
      .windowsForSpan(db, c.user.id, dayStart, dayStart + 24 * 3600000).catch(() => []);

    const mine = expectedMs(sessions, day, schedule, leaveWindows);
    const theirs = await workLog.dayTotalFor(db, {
      assetId: c.assetId, userId: c.user.id, day: c.day });

    /* FOR CONTRAST, not as a check: the same day summed over EVERYBODY who
       touched the asset. This is the figure the reported worry was about — a
       hint showing the asset rather than the person — so it is the one worth
       printing beside the hint on a shared day.
       Computed here rather than read from workLog.totalsFor, which sums the
       cached `seconds` column: that cache is written by close(), so a fixture
       that inserts rows directly leaves it NULL and the contrast would read
       zero for reasons that have nothing to do with the question. */
    const { rows: alsoWorked } = await db.query(
      'SELECT DISTINCT user_id AS userId FROM work_sessions WHERE asset_id = $1', [c.assetId]);
    let assetDayMs = 0;
    for (const other of alsoWorked) {
      const theirDay = await workLog.dayTotalFor(db, {
        assetId: c.assetId, userId: other.userId, day: c.day });
      assetDayMs += theirDay.ms;
    }

    /* And what My History puts on that day for the same asset. It returns a Map
       keyed by IST day, each holding one cell per asset. */
    const worked = await history.recordedByDay(db, c.user.id, c.day, c.day).catch(() => null);
    const cell = worked && worked.get
      ? (worked.get(c.day) || []).find((r) => r.assetId === c.assetId)
      : null;
    const histMs = worked && worked.get ? Math.round((cell ? cell.seconds : 0) * 1000) : null;

    const sameAsRaw = Math.abs(mine - theirs.ms) <= 1000;
    if (sameAsRaw) agreed += 1;
    else problems.push({ ...c, label, mine, theirs: theirs.ms });

    console.log(`${c.user.name} · ${label} · ${c.day}`);
    for (const s of sessions) {
      const touches = s.to > dayStart && s.from < dayStart + 24 * 3600000;
      console.log(`   ${touches ? '*' : ' '} ${istClock(s.from)} -> ${s.open ? 'running' : istClock(s.to)}`
        + `   ${String(s.reason || '').padEnd(20)} round ${s.round || '?'}`);
    }
    if (!sessions.length) console.log('     (no sessions of theirs on this asset at all)');
    console.log(`     expected, from the rows   ${hm(mine)}   (${hours2(mine)}h)`);
    console.log(`     the Timesheet hint        ${hm(theirs.ms)}   (${hours2(theirs.ms)}h)`
      + `${theirs.open ? ' · a timer is running' : ''}`
      + `${theirs.crossing ? ` · ${theirs.crossing} crossing` : ''}`
      + `${theirs.openCapped ? ` · ${theirs.openCapped} capped at the day end` : ''}`);
    if (histMs !== null) {
      console.log(`     My History, same day      ${hm(histMs)}`
        + `${Math.abs(histMs - theirs.ms) > 1000 ? '   <-- DIFFERS from the hint' : ''}`);
    }
    console.log(`     the asset, all people     ${hm(assetDayMs)}`
      + `   (same day, ${alsoWorked.length} person(s) — for contrast)`
      + `${assetDayMs - theirs.ms > 1000 ? '   <-- the hint is NOT this' : ''}`);
    console.log(`     VERDICT  ${sameAsRaw ? 'the hint is this person\'s time on this day'
      : '*** MISMATCH ***'}`);
    console.log('');
  }

  console.log(`${agreed} of ${list.length} agreed with the raw sessions.`);
  if (problems.length) {
    console.log('\nMISMATCHES');
    for (const p of problems) {
      console.log(`  ${p.user.name} · ${p.label} · ${p.day}: `
        + `rows say ${hm(p.mine)}, the hint says ${hm(p.theirs)}`);
    }
    process.exitCode = 1;
  }
}

main()
  .then(() => process.exit(process.exitCode || 0))
  .catch((err) => { console.error(err.stack || err.message || err); process.exit(1); });
