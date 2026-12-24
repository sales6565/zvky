#!/usr/bin/env node
/* WHICH ON SITE RANGES ARE RECORDED AS HALF DAYS — the report (Prompt 100).
 *
 * ===========================================================================
 * WHAT IT IS FOR. An On Site day is a full working day, and until Prompt 100
 * every one of them was filed as HALF the required hours and labelled
 * "(second half)" — not because anybody chose a half, but because the fill
 * read a missing portion as one (see the head of src/onsite-day.js). The
 * column that records the choice exists now and defaults to 'full', so no
 * stored range says "half" unless somebody picked it.
 *
 * This prints what is actually there, so the correction is a decision
 * somebody makes rather than a migration that rewrites the record:
 *
 *   - every range stored as a half day, with who created it and when;
 *   - the timesheet lines those ranges filed, split by whether the day is
 *     still a DRAFT (correctable) or SUBMITTED/APPROVED (not ours to rewrite);
 *   - and, separately, the lines a half-filled range left behind BEFORE the
 *     column existed — recognisable by the words on the line.
 *
 *     node scripts/onsite-halfday-check.js
 *
 * ===========================================================================
 * READ ONLY, AND A DRY RUN IS ALL IT HAS. There is no --apply. The correction
 * is one click per row in Settings -> On Site Employees, behind onsite.manage
 * and audit-logged, because changing somebody's filed hours is an act with a
 * person's name on it and not a thing a script should do in the dark.
 *
 * Every statement here is a SELECT, and tests/audit-scripts-read-only.test.js
 * asserts that no writing verb appears in this file.
 */
const db = require('../src/db');

const PART = require('../src/onsite-day');

/* 'YYYY-MM-DD' whatever the driver handed back. */
const iso = (v) => {
  if (!v) return '';
  if (typeof v === 'string') return v.slice(0, 10);
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-`
      + `${String(v.getDate()).padStart(2, '0')}`;
  }
  return String(v).slice(0, 10);
};

async function main() {
  /* ---- the ranges somebody chose a half for ----------------------------- */
  const { rows: halves } = await db.query(
    `SELECT r.id, r.user_id AS userId, u.\`name\` AS userName, r.day_part AS dayPart,
            r.from_date AS fromDate, r.until_date AS untilDate, r.onsight_sub AS onsightSub,
            r.created_at AS createdAt, cb.\`name\` AS createdByName
       FROM onsite_ranges r
       LEFT JOIN users u ON u.id = r.user_id
       LEFT JOIN users cb ON cb.id = r.created_by
      WHERE r.deleted_at IS NULL AND r.day_part IN ('first_half', 'second_half')
      ORDER BY r.from_date DESC, u.\`name\``
  ).catch(() => ({ rows: [] }));

  console.log('ON SITE RANGES STORED AS A HALF DAY');
  console.log('===================================');
  if (!halves.length) {
    console.log('  none — every live range is a full day.\n');
  } else {
    for (const r of halves) {
      console.log(`  ${String(r.userName || r.userId).padEnd(24)} `
        + `${iso(r.fromDate)} .. ${iso(r.untilDate)}  ${PART.onsiteDayLabel(r.dayPart)}`);
      console.log(`    client ${r.onsightSub || '—'}   added by ${r.createdByName || 'somebody'} `
        + `on ${iso(r.createdAt)}`);
    }
    console.log('');
  }

  /* ---- and the days those ranges filed, by whether they can be corrected - */
  const { rows: days } = await db.query(
    `SELECT r.id AS rangeRow, u.\`name\` AS userName, e.entry_date AS entryDate,
            e.hours, e.notes,
            COALESCE(d.status, 'draft') AS dayStatus
       FROM onsite_ranges r
       LEFT JOIN users u ON u.id = r.user_id
       JOIN timesheet_entries e
         ON e.leave_request_id = r.range_id AND e.user_id = r.user_id
       LEFT JOIN timesheet_days d ON d.user_id = e.user_id AND d.work_date = e.entry_date
      WHERE r.deleted_at IS NULL AND r.day_part IN ('first_half', 'second_half')
      ORDER BY u.\`name\`, e.entry_date`
  ).catch(() => ({ rows: [] }));

  if (days.length) {
    console.log('THE DAYS THEY FILLED');
    console.log('====================');
    for (const d of days) {
      const can = d.dayStatus === 'draft' ? 'draft — a correction would refresh it'
        : `${d.dayStatus} — left alone`;
      console.log(`  ${String(d.userName || '').padEnd(24)} ${iso(d.entryDate)}  `
        + `${Number(d.hours).toFixed(2)}h  "${d.notes}"  (${can})`);
    }
    console.log('');
  }

  /* ---- the lines the BUG left behind ------------------------------------ *
   * These are not half-day ranges; they are full days that were filed as
   * halves before the fill knew the difference. The words on the line are what
   * identifies them, because the range they came from says 'full'. */
  const { rows: legacy } = await db.query(
    `SELECT u.\`name\` AS userName, e.entry_date AS entryDate, e.hours, e.notes,
            COALESCE(d.status, 'draft') AS dayStatus
       FROM timesheet_entries e
       LEFT JOIN users u ON u.id = e.user_id
       LEFT JOIN timesheet_days d ON d.user_id = e.user_id AND d.work_date = e.entry_date
       LEFT JOIN onsite_ranges r
         ON r.range_id = e.leave_request_id AND r.user_id = e.user_id AND r.deleted_at IS NULL
      WHERE e.system_source = 'onsight'
        AND e.notes LIKE '%half)'
        AND (r.id IS NULL OR r.day_part = 'full')
      ORDER BY u.\`name\`, e.entry_date`
  ).catch(() => ({ rows: [] }));

  console.log('LINES A FULL DAY WAS FILED AS A HALF (the bug, before the fix)');
  console.log('==============================================================');
  if (!legacy.length) {
    console.log('  none.\n');
  } else {
    const draft = legacy.filter((l) => l.dayStatus === 'draft');
    const closed = legacy.filter((l) => l.dayStatus !== 'draft');
    for (const l of legacy) {
      console.log(`  ${String(l.userName || '').padEnd(24)} ${iso(l.entryDate)}  `
        + `${Number(l.hours).toFixed(2)}h  "${l.notes}"  (${l.dayStatus})`);
    }
    console.log(`\n  ${legacy.length} line(s): ${draft.length} still draft, `
      + `${closed.length} submitted or decided.`);
    console.log('  Correct them one range at a time in Settings -> On Site Employees:');
    console.log('  the row carries a "Half day" badge and a "Change to full day" action.');
    console.log('  A submitted day is never rewritten — it shows a note instead, and the');
    console.log('  normal TL Action / edit-past route is where a correction belongs.\n');
  }
}

main()
  .then(() => db.end())
  .then(() => process.exit(0))
  .catch(async (err) => {
    console.error('FAILED:', (err && err.message) || err);
    await db.end().catch(() => {});
    process.exit(1);
  });
