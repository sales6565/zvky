#!/usr/bin/env node
/* DO THE SCREENS AGREE ABOUT HOW LONG SOMETHING TOOK? — the diagnostic (Prompt 93).
 *
 * ===========================================================================
 * WHAT IT IS FOR. The owner reported one time on an asset and a different one
 * on the Timesheet for what looked like the same work. There are nine readers
 * of recorded time in this application and they do not all answer the same
 * question — some legitimately. This prints, for every (user, asset, day) that
 * has a session in range, what each reader would show, and classifies every
 * disagreement so that the arguable ones are told apart from the wrong ones.
 *
 *     node scripts/time-agree.js [from] [to] [asset-code-fragment]
 *
 *     node scripts/time-agree.js                      the last 30 days
 *     node scripts/time-agree.js 2026-12-01 2026-12-22
 *     node scripts/time-agree.js 2026-12-01 2026-12-22 COL-002
 *
 * ===========================================================================
 * READ ONLY, structurally rather than carefully: every statement is a SELECT
 * and it calls only the read functions the routes call. A test asserts that no
 * writing statement appears anywhere in the file — and this note deliberately
 * does not spell those words out, because the guard is a plain scan and a
 * comment naming them would be the only thing it ever found.
 *
 * ===========================================================================
 * IT ASKS THE APPLICATION'S OWN FUNCTIONS. A diagnostic with its own copy of
 * the arithmetic tells you what the diagnostic thinks, which is the opposite of
 * useful when the question is what the server thinks.
 *
 * ===========================================================================
 * THE CLASSIFICATION, which is the point of the output. A disagreement is only
 * worth reporting once somebody knows which kind it is:
 *
 *   (a) different functions       two readers computing "the same" figure
 *   (b) unit or rounding          the same quantity, rounded differently
 *   (c) whole asset vs one share  everybody who held it vs one person
 *   (d) running timer             live vs saved-only
 *   (e) UTC vs IST day split      a day boundary disagreement
 *   (f) elapsed vs working        the Prompt 85 measure switch
 *   (g) crosses midnight          attributed whole vs split across days
 *   (h) handed-over asset         episode vs the person's lifetime on it
 *   (i) typed vs recorded         a timesheet line is what somebody WROTE
 *   (j) unclassified              the ones worth looking at hardest
 */
const db = require('../src/db');
const workingTime = require('../src/working-time');
const workSchedule = require('../src/work-schedule');
const assetSettings = require('../src/asset-settings');
const workLog = require('../src/work-log');
const dayStatus = require('../src/day-status');
const history = require('../src/history');
const duration = require('../src/duration');

const [fromArg, toArg, fragment] = process.argv.slice(2);

const istDate = (ms) => workingTime.istDateOf(workingTime.istPartsOf(ms).day);
const hm = (seconds) => duration.formatDuration(Math.max(0, Number(seconds) || 0) * 1000);
const round2 = (n) => Math.round(Number(n) * 100) / 100;

/* Two figures agree when they are within a second of each other. Not exact
   equality: one path rounds to centihours on its way through the timesheet
   column and a second is below anything a screen can show. */
const AGREE_SECONDS = 1;
const agree = (a, b) => Math.abs(Number(a) - Number(b)) <= AGREE_SECONDS;

async function main() {
  await workSchedule.load(db).catch(() => {});
  await assetSettings.load(db).catch(() => {});
  await require('../src/timesheet-settings').load(db).catch(() => {});
  await require('../src/presence-settings').load(db).catch(() => {});
  await require('../src/daily-stop-settings').load(db).catch(() => {});
  await require('../src/recording-hours').load(db).catch(() => {});

  const to = toArg || istDate(Date.now());
  const from = fromArg || istDate(Date.now() - 30 * 86400000);
  const measure = assetSettings.timeMeasure();

  console.log(`\nTIME AGREEMENT  ${from} to ${to}`);
  console.log('='.repeat(78));
  console.log(`  measure            ${measure}`
    + (measure === 'elapsed' ? '   <-- the wall clock, not working time' : ''));
  const w = workSchedule.trackingWindow();
  console.log(`  recording day      ${Math.floor(w.dayStart / 60)}:${String(w.dayStart % 60).padStart(2, '0')}`
    + ` to ${Math.floor(w.dayEnd / 60)}:${String(w.dayEnd % 60).padStart(2, '0')}`);
  console.log(`  breaks             ${(w.breaks || []).length}`);

  /* Every session that touches the range, with its asset and person. The day
     filter is the IST calendar day of the START, widened by one day on each
     side so a session that began before the range and ran into it is seen. */
  const { rows: sessions } = await db.query(
    `SELECT w.id, w.asset_id AS assetId, w.user_id AS userId, w.round,
            w.assignment_id AS assignmentId,
            UNIX_TIMESTAMP(w.started_at) AS startedAt,
            UNIX_TIMESTAMP(COALESCE(w.ended_at, NOW())) AS endedAt,
            w.ended_at IS NULL AS stillOpen,
            w.seconds AS storedSeconds, w.ended_reason AS reason,
            a.\`code\` AS \`code\`, a.\`name\` AS assetName, a.assignee_id AS assigneeId,
            u.\`name\` AS userName
       FROM work_sessions w
       LEFT JOIN assets a ON a.id = w.asset_id
       LEFT JOIN users u ON u.id = w.user_id
      WHERE DATE_ADD(w.started_at, INTERVAL 330 MINUTE) >= DATE_SUB($1, INTERVAL 2 DAY)
        AND DATE_ADD(w.started_at, INTERVAL 330 MINUTE) < DATE_ADD($2, INTERVAL 2 DAY)
      ORDER BY w.started_at`,
    [from, to]
  ).catch(() => ({ rows: [] }));

  const wanted = fragment
    ? sessions.filter((s) => `${s.code || ''} ${s.assetName || ''}`.toLowerCase()
      .includes(String(fragment).toLowerCase()))
    : sessions;

  console.log(`  sessions in range  ${wanted.length}`
    + (fragment ? ` (matching "${fragment}")` : ''));

  /* The (user, asset, day) cells to ask about: every IST day a session covers,
     not only the day it began on, because which of those two a reader picks is
     itself one of the disagreements being looked for. */
  const cells = new Map();
  const assets = new Map();
  for (const s of wanted) {
    const a = Number(s.startedAt) * 1000;
    const b = Number(s.endedAt) * 1000;
    assets.set(s.assetId, { code: s.code, name: s.assetName, assigneeId: s.assigneeId });
    const firstDay = workingTime.istPartsOf(a).day;
    const lastDay = workingTime.istPartsOf(b).day;
    if (lastDay - firstDay > 60) continue;              // a runaway open row
    for (let d = firstDay; d <= lastDay; d += 1) {
      const date = workingTime.istDateOf(d);
      if (date < from || date > to) continue;
      const key = `${s.userId}|${s.assetId}|${date}`;
      if (!cells.has(key)) {
        cells.set(key, { userId: s.userId, userName: s.userName, assetId: s.assetId,
          date, code: s.code, assetName: s.assetName, crossing: false, open: false,
          startDay: workingTime.istDateOf(firstDay) });
      }
      const cell = cells.get(key);
      if (firstDay !== lastDay) cell.crossing = true;
      if (Number(s.stillOpen) === 1) cell.open = true;
    }
  }

  const findings = [];
  const note = (kind, text, detail) => findings.push({ kind, text, detail });

  /* ---- the whole-asset readers, which must agree with one another -------- */
  console.log(`\nPER ASSET — the whole of it, across everybody who held it`);
  console.log('-'.repeat(78));
  const totals = await workLog.totalsFor(db, [...assets.keys()]).catch(() => new Map());
  for (const [assetId, meta] of assets) {
    const panel = await workLog.summary(db, assetId, null, meta.assigneeId).catch(() => null);
    const listed = totals.get(assetId);
    if (!panel || !listed) continue;
    const panelTotal = Number(panel.totalSeconds);
    const listTotal = Number(listed.seconds);
    const roundSum = (panel.rounds || []).reduce((n, r) => n + Number(r.seconds || 0), 0);
    const flag = agree(panelTotal, listTotal) ? '' : '   <-- DISAGREE';
    console.log(`  ${(meta.code || assetId).padEnd(12)} panel ${hm(panelTotal).padStart(9)}`
      + `   list ${hm(listTotal).padStart(9)}   rounds ${hm(roundSum).padStart(9)}${flag}`);
    if (!agree(panelTotal, listTotal)) {
      note('(a) different functions',
        `${meta.code || assetId}: the asset panel says ${hm(panelTotal)} and the Assets List says ${hm(listTotal)}`,
        'workLog.summary() against workLog.totalsFor()');
    }
    if (!agree(roundSum, panelTotal)) {
      note('(d) running timer',
        `${meta.code || assetId}: the rounds add to ${hm(roundSum)} but the panel's total is ${hm(panelTotal)}`,
        'a live top-up counted in one and not the other');
    }
    /* THE CURRENT HOLDER'S SHARE, which the panel scopes to the assignment
       EPISODE and the list scopes to the person. They are the same number
       until an asset comes back to somebody it was taken from. */
    if (listed.currentSeconds !== undefined && panel.currentSeconds !== undefined
        && panel.currentSeconds !== null) {
      if (!agree(Number(panel.currentSeconds), Number(listed.currentSeconds))) {
        note('(h) handed-over asset',
          `${meta.code || assetId}: "current" is ${hm(panel.currentSeconds)} on the panel `
          + `and ${hm(listed.currentSeconds)} in the list`,
          'summary() scopes to the assignment episode; totalsFor() scopes to the person');
      }
    }
  }

  /* ---- the per-person-per-day readers ------------------------------------ */
  console.log(`\nPER PERSON, PER ASSET, PER DAY`);
  console.log('-'.repeat(78));
  console.log('  ' + 'person'.padEnd(14) + 'asset'.padEnd(13) + 'day'.padEnd(12)
    + 'timesheet'.padStart(10) + 'history'.padStart(10) + 'filed'.padStart(10));

  const historyByUser = new Map();
  for (const cell of cells.values()) {
    if (!historyByUser.has(cell.userId)) {
      historyByUser.set(cell.userId,
        await history.recordedByDay(db, cell.userId, from, to).catch(() => new Map()));
    }
    const byDay = historyByUser.get(cell.userId);
    const histRow = (byDay.get(cell.date) || []).find((r) => r.assetId === cell.assetId);
    const hist = histRow ? Number(histRow.seconds) : 0;

    const figure = await workLog.dayTotalFor(db,
      { assetId: cell.assetId, userId: cell.userId, day: cell.date }).catch(() => null);
    const sheet = figure ? Number(figure.seconds) : 0;

    /* AND WHAT THEY ACTUALLY FILED, which is a different thing on purpose. */
    const { rows: filed } = await db.query(
      `SELECT COALESCE(SUM(hours), 0) AS hours FROM timesheet_entries
        WHERE user_id = $1 AND asset_id = $2 AND \`date\` = $3`,
      [cell.userId, cell.assetId, cell.date]
    ).catch(() => ({ rows: [{ hours: 0 }] }));
    const filedHours = Number(filed[0].hours) || 0;

    const marks = [];
    if (!agree(sheet, hist)) marks.push('<-- TIMESHEET vs HISTORY');
    console.log('  ' + String(cell.userName || cell.userId).slice(0, 13).padEnd(14)
      + String(cell.code || cell.assetId).slice(0, 12).padEnd(13)
      + cell.date.padEnd(12)
      + hm(sheet).padStart(10) + hm(hist).padStart(10)
      + `${round2(filedHours)}h`.padStart(10)
      + (marks.length ? '   ' + marks.join(' ') : ''));

    if (!agree(sheet, hist)) {
      const why = cell.crossing
        ? '(g) crosses midnight'
        : (cell.open ? '(d) running timer' : '(a) different functions');
      note(why,
        `${cell.userName || cell.userId} / ${cell.code || cell.assetId} / ${cell.date}: `
        + `the Timesheet offers ${hm(sheet)} and My History shows ${hm(hist)}`,
        cell.crossing
          ? `the session began on ${cell.startDay}; My History puts a whole session on the `
            + 'day it STARTED, the Timesheet splits it across the days it covered'
          : 'two readers of one quantity');
    }
    if (filedHours > 0 && !agree(sheet, filedHours * 3600)) {
      note('(i) typed vs recorded',
        `${cell.userName || cell.userId} / ${cell.code || cell.assetId} / ${cell.date}: `
        + `filed ${round2(filedHours)}h against ${hm(sheet)} recorded`,
        'a timesheet line is what somebody WROTE — this is not a fault');
    }
  }

  /* ---- what the two whole-asset measures would say ------------------------ */
  console.log(`\nTHE MEASURE SWITCH — what each asset is worth either way`);
  console.log('-'.repeat(78));
  for (const [assetId, meta] of assets) {
    const { rows } = await db.query(
      `SELECT ${workLog.MEASURE_SQL_FOR('working', '')} AS working,
              ${workLog.MEASURE_SQL_FOR('elapsed', '')} AS elapsed
         FROM work_sessions WHERE asset_id = $1`, [assetId]
    ).catch(() => ({ rows: [{ working: 0, elapsed: 0 }] }));
    const working = Number(rows[0].working) || 0;
    const elapsed = Number(rows[0].elapsed) || 0;
    console.log(`  ${(meta.code || assetId).padEnd(12)} working ${hm(working).padStart(9)}`
      + `   elapsed ${hm(elapsed).padStart(9)}`
      + (agree(working, elapsed) ? '' : `   differ by ${hm(Math.abs(elapsed - working))}`));
    if (measure === 'elapsed' && !agree(working, elapsed)) {
      note('(f) elapsed vs working',
        `${meta.code || assetId}: the asset shows ${hm(elapsed)} (elapsed, per the switch) `
        + `while the Timesheet offers ${hm(working)} (always working time)`,
        'deliberate — see the note above dayTotalFor; it needs saying on screen, not fixing');
    }
  }

  /* ---- the summary ------------------------------------------------------- */
  console.log(`\nFINDINGS`);
  console.log('='.repeat(78));
  if (!findings.length) {
    console.log('  Every reader agreed, within a second, on every cell in range.');
  }
  const byKind = new Map();
  for (const f of findings) {
    if (!byKind.has(f.kind)) byKind.set(f.kind, []);
    byKind.get(f.kind).push(f);
  }
  for (const [kind, list] of [...byKind.entries()].sort()) {
    console.log(`\n  ${kind}  (${list.length})`);
    for (const f of list.slice(0, 12)) {
      console.log(`    ${f.text}`);
      console.log(`      ${f.detail}`);
    }
    if (list.length > 12) console.log(`    ...and ${list.length - 12} more`);
  }
  console.log('');
}

main()
  .then(() => process.exit(0))
  .catch((err) => { console.error(err.stack || err.message || err); process.exit(1); });
