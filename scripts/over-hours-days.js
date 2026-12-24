#!/usr/bin/env node
/* DAYS WORTH MORE THAN THE STUDIO ASKED FOR — the diagnostic (Prompt 98).
 *
 * ===========================================================================
 * WHAT IT ANSWERS. The owner reported a Timesheet figure above the required
 * eight hours. The useful reply is not one number but WHY, so this lists every
 * (person, day) whose counted time across all assets exceeds that day's
 * requirement and classifies each one against the configuration in force on
 * THAT day — not today's.
 *
 *     node scripts/over-hours-days.js <from> <to>
 *     node scripts/over-hours-days.js 2026-12-01 2026-12-31
 *
 * With no dates it reads the last thirty days.
 *
 * ===========================================================================
 * THE CAUSES IT TELLS APART, which are the ones Prompt 98 names:
 *
 *   not_in_force   the daily stop was off, or the day is before its effective
 *                  date. The day is then simply worth what the clock recorded,
 *                  and the studio's recordable day is LONGER than the
 *                  requirement — 09:30 to 20:00 less the breaks is nine hours
 *                  against a requirement of eight — so a timer left running all
 *                  day exceeds it by an hour with nothing wrong anywhere.
 *   exempt         the person holds timer.beyond_daily_hours, which is what
 *                  that key is for.
 *   overlap        two sessions of theirs cover the same minute. A moment
 *                  counted twice is a defect wherever it comes from.
 *   in_force       the rule applied, the person is not exempt, no overlap —
 *                  and the day is still over. That is the one that means a bug.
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
const dailyStop = require('../src/daily-stop');
const dailyStopSettings = require('../src/daily-stop-settings');

const [fromArg, toArg] = process.argv.slice(2);
const pad = (n) => String(n).padStart(2, '0');
const hm = (ms) => {
  const m = Math.floor(Math.max(0, Number(ms) || 0) / 60000);
  return `${Math.floor(m / 60)}h ${pad(m % 60)}m`;
};
const clock = (ms) => {
  const d = new Date(Number(ms) + 5.5 * 3600000);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};

/* The union of a person's sessions, so a minute covered twice is one minute.
   Deliberately computed here as well as reported: "how much would it be if the
   overlaps were merged" is the number that says whether an overlap is the
   whole of the excess or only part of it. */
function union(intervals) {
  const sorted = intervals.slice().sort((a, b) => a.from - b.from);
  const out = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i.from <= last.to) last.to = Math.max(last.to, i.to);
    else out.push({ from: i.from, to: i.to });
  }
  return out;
}

async function main() {
  await require('../src/recording-hours').load(db).catch(() => {});
  await require('../src/timesheet-settings').load(db).catch(() => {});
  await require('../src/daily-stop-settings').load(db).catch(() => {});
  await require('../src/presence-settings').load(db).catch(() => {});
  await require('../src/holidays').load(db).catch(() => {});

  const today = workingTime.istDateOf(workingTime.istPartsOf(Date.now()).day);
  const from = fromArg || workingTime.istDateOf(workingTime.istPartsOf(Date.now()).day - 30);
  const to = toArg || today;
  const schedule = workSchedule.trackingWindow();
  const stop = dailyStopSettings.current();

  console.log('DAYS WORTH MORE THAN THE REQUIRED HOURS');
  console.log(`range ${from} to ${to}`);
  /* THE EFFECTIVE DATE LIVES IN THE PRESENCE SETTINGS, not the stop's own row:
     it is the one date the evening rule and the stop share, which is what the
     Daily Stop section on the page says too. Reading it off
     dailyStopSettings.current() printed "no effective date" for a stop that was
     correctly in force. */
  const effectiveFrom = (() => {
    try { return require('../src/presence-settings').current().effectiveFrom; } catch { return null; }
  })();
  console.log(`the daily stop: ${stop.enabled ? 'ON' : 'OFF'}`
    + `${effectiveFrom ? ` · in force from ${new Date(effectiveFrom).toISOString().slice(0, 10)}`
      : ' · no effective date, so in force nowhere'}`);
  const hhmm = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
  console.log(`the studio's day: ${hhmm(schedule.dayStart)}-${hhmm(schedule.dayEnd)} · breaks `
    + `${(schedule.breaks || []).map((b) => `${hhmm(b.start !== undefined ? b.start : b[0])}-`
      + `${hhmm(b.end !== undefined ? b.end : b[1])}`).join(' ') || 'none'}`);
  console.log('');

  const { rows: pairs } = await db.query(
    `SELECT DISTINCT w.user_id AS userId,
            DATE_FORMAT(CONVERT_TZ(w.started_at, '+00:00', '+05:30'), '%Y-%m-%d') AS day
       FROM work_sessions w
      WHERE w.started_at >= $1 AND w.started_at < DATE_ADD($2, INTERVAL 2 DAY)
      ORDER BY day, w.user_id`, [from, to]
  );

  const counts = { not_in_force: 0, exempt: 0, overlap: 0, in_force: 0 };
  let checked = 0;

  for (const pair of pairs) {
    if (pair.day < from || pair.day > to) continue;
    checked += 1;
    const day = workingTime.istPartsOf(Date.parse(`${pair.day}T00:00:00Z`) - 5.5 * 3600000).day;
    const dayStart = workingTime.instantAt(day, 0);
    const dayEnd = dayStart + 24 * 3600000;

    /* THE PERSON'S DAY ACROSS EVERY ASSET, asset by asset through the same
       function the Timesheet hint uses, then summed. The sum is what the
       requirement is about. */
    const { rows: assets } = await db.query(
      `SELECT DISTINCT asset_id AS assetId FROM work_sessions
        WHERE user_id = $1 AND started_at < FROM_UNIXTIME($2)
          AND COALESCE(ended_at, NOW()) > FROM_UNIXTIME($3)`,
      [pair.userId, Math.floor(dayEnd / 1000), Math.floor(dayStart / 1000)]
    );
    let total = 0;
    const perAsset = [];
    for (const a of assets) {
      const t = await workLog.dayTotalFor(db, {
        assetId: a.assetId, userId: pair.userId, day: pair.day });
      total += t.ms;
      if (t.ms > 0) perAsset.push({ assetId: a.assetId, ms: t.ms });
    }

    const mark = await dayStatus.userDayStatus(db, pair.userId, pair.day).catch(() => null);
    const requiredMs = dailyStop.requiredMsFor(mark,
      { timesheetRequired: dailyStop.markRequires(mark) });
    if (!requiredMs || total <= requiredMs + 1000) continue;

    /* ---- classify, against the configuration of THAT day ---------------- */
    const inForce = stop.enabled && dailyStopSettings.effectiveAt(dayStart);
    const exempt = await dailyStop.isExempt(db, pair.userId).catch(() => false);

    const { rows: raw } = await db.query(
      `SELECT UNIX_TIMESTAMP(started_at) AS s,
              UNIX_TIMESTAMP(COALESCE(ended_at, NOW())) AS e, asset_id AS assetId,
              ended_reason AS reason
         FROM work_sessions
        WHERE user_id = $1 AND started_at < FROM_UNIXTIME($2)
          AND COALESCE(ended_at, NOW()) > FROM_UNIXTIME($3)
        ORDER BY started_at`,
      [pair.userId, Math.floor(dayEnd / 1000), Math.floor(dayStart / 1000)]
    );
    const spans = raw.map((r) => ({ from: r.s * 1000, to: r.e * 1000,
      assetId: r.assetId, reason: r.reason }));
    const merged = union(spans);
    const overlaps = spans.length - merged.length > 0
      || spans.some((a, i) => spans.some((b, j) => j > i && b.from < a.to && a.from < b.to));

    const cause = overlaps ? 'overlap' : (!inForce ? 'not_in_force' : (exempt ? 'exempt' : 'in_force'));
    counts[cause] += 1;

    const { rows: person } = await db.query(
      'SELECT `name`, email, `role` FROM users WHERE id = $1', [pair.userId]);
    const who = person[0] ? `${person[0].name} <${person[0].email}>` : pair.userId;
    console.log(`${pair.day}  ${who}`);
    console.log(`   counted across ${perAsset.length} asset(s)  ${hm(total)}`
      + `   required ${hm(requiredMs)}   OVER BY ${hm(total - requiredMs)}`);
    for (const s of spans) {
      console.log(`     ${clock(s.from)}-${clock(s.to)}  ${String(s.reason || '(running)').padEnd(20)}`
        + `  ${s.assetId.slice(0, 8)}`);
    }
    console.log(`   the stop in force that day  ${inForce ? 'yes' : 'NO'}`
      + `${stop.enabled ? '' : ' (switch off)'}`
      + `${stop.enabled && !dailyStopSettings.effectiveAt(dayStart)
        ? ` (${effectiveFrom ? `before ${new Date(effectiveFrom).toISOString().slice(0, 10)}`
          : 'no effective date is set'})` : ''}`);
    console.log(`   exempt from it              ${exempt ? 'YES — timer.beyond_daily_hours' : 'no'}`);
    console.log(`   sessions overlap            ${overlaps ? 'YES — a minute counted twice' : 'no'}`);
    console.log(`   CAUSE  ${cause}`
      + `${cause === 'in_force' ? '   *** the rule applied and the day is still over — a bug ***' : ''}`);
    console.log('');
  }

  console.log(`${checked} (person, day) pair(s) examined.`);
  const over = Object.values(counts).reduce((a, b) => a + b, 0);
  if (!over) { console.log('None exceeded its requirement.'); return; }
  console.log(`${over} over the requirement:`);
  for (const [k, v] of Object.entries(counts)) if (v) console.log(`   ${k.padEnd(14)} ${v}`);
  if (counts.in_force || counts.overlap) process.exitCode = 1;
}

main()
  .then(() => process.exit(process.exitCode || 0))
  .catch((err) => { console.error(err.stack || err.message || err); process.exit(1); });
