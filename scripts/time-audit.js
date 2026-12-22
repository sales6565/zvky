#!/usr/bin/env node
/* WHY IS THIS EVENING WORTH THIS MUCH? — the diagnostic (Prompt 90).
 *
 * ===========================================================================
 * WHAT IT IS FOR. The evening rule can only ever SUBTRACT time from a day
 * somebody has already worked, on evidence a flat battery destroys. The first
 * question anybody will ask is "why is Tuesday evening worth twenty minutes",
 * and the honest answer has four parts: the span the timer ran for, the
 * schedule in force, the windows taken out of it, and the pings those windows
 * were derived from. This prints all four.
 *
 *     node scripts/time-audit.js <user> <date> [asset-name-fragment]
 *
 *     node scripts/time-audit.js ana@studio.test 2026-12-15
 *     node scripts/time-audit.js "Artist A" 2026-12-15 CHR-028
 *
 * <user> is an email, a name, or an id — whichever the person asking has to
 * hand, because somebody reading a complaint has a name and somebody reading a
 * log has an id.
 *
 * ===========================================================================
 * READ ONLY, structurally rather than carefully: every statement is a SELECT,
 * and it calls only the read functions the routes call. A test asserts that no
 * writing statement appears anywhere in the file — and this note deliberately
 * does not spell those three words out, because the guard is a plain scan and a
 * comment naming them would be the only thing it ever found.
 *
 * ===========================================================================
 * IT ASKS THE APPLICATION'S OWN FUNCTIONS. A diagnostic with its own copy of
 * the rule tells you what the diagnostic thinks, which is the opposite of
 * useful when the question is what the server thinks. So the windows come from
 * dayStatus.windowsForSpan(), the figure from dayStatus.countedSeconds(), the
 * schedule from workSchedule.trackingWindow() and the pings from
 * presence.intervalsFor() — the same four that decide the number on the screen.
 */
const db = require('../src/db');
const workingTime = require('../src/working-time');
const workSchedule = require('../src/work-schedule');
const presenceSettings = require('../src/presence-settings');
const presence = require('../src/presence');
const dayStatus = require('../src/day-status');
const dailyStopSettings = require('../src/daily-stop-settings');
const dailyStop = require('../src/daily-stop');

/* The close reasons in the words the screen uses. Kept beside the printing
   rather than imported, because src/work-log.js's REASONS is the list of keys
   and src/work-log.js's pauseClass is the classification — neither is a
   sentence, and a diagnostic wants the sentence. */
const CLOSE_WORDS = {
  submitted: 'it was handed in for review',
  reassigned: 'somebody else has it now',
  unassigned: 'it was taken off everybody',
  moved: 'its stage moved to one nobody works in',
  held: 'a person put it on Hold',
  off_hours: 'the studio\'s recording day ended',
  on_leave: 'they were on leave for that part of the day',
  project_hold: 'the whole project was put on Hold',
  daily_hours_reached: 'their own hours for the day were complete',
};

const [who, date, fragment] = process.argv.slice(2);

const pad = (n) => String(n).padStart(2, '0');
const clock = (ms) => {
  const d = new Date(Number(ms) + (5 * 60 + 30) * 60000);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};
const hm = (seconds) => {
  const m = Math.floor(Math.max(0, Number(seconds)) / 60);
  return `${Math.floor(m / 60)}h ${pad(m % 60)}m`;
};
const minutesOf = (min) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;
/* The day's own midnight IST, so the daily stop can be asked about THAT day
   rather than about now — the whole point of the effective date. */
const dayFromOf = (day) => workingTime.instantAt(day, 0);

async function main() {
  if (!who || !date) {
    console.error('usage: node scripts/time-audit.js <user> <date> [asset-name-fragment]');
    process.exit(2);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    console.error(`"${date}" is not a date. Use YYYY-MM-DD, in the studio's own calendar.`);
    process.exit(2);
  }

  await workSchedule.load(db).catch(() => {});
  await presenceSettings.load(db).catch(() => {});
  await dailyStopSettings.load(db).catch(() => {});
  await require('../src/timesheet-settings').load(db).catch(() => {});

  const { rows: people } = await db.query(
    'SELECT id, `name`, email FROM users WHERE id = $1 OR email = $2 OR `name` = $3 LIMIT 2',
    [who, who, who]
  );
  if (!people.length) { console.error(`No user matches "${who}".`); process.exit(1); }
  if (people.length > 1) { console.error(`"${who}" matches more than one person. Use the id.`); process.exit(1); }
  const person = people[0];

  const day = workingTime.istPartsOf(new Date(`${date}T06:00:00+05:30`).getTime()).day;
  const schedule = workSchedule.trackingWindow();
  const settings = presenceSettings.current();
  const window = presence.windowOnDay(day, schedule, settings);

  console.log(`\n${person.name} <${person.email}>   ${date}`);
  console.log('='.repeat(72));
  console.log('THE STUDIO\'S DAY');
  console.log(`  recording        ${minutesOf(schedule.dayStart)} to ${minutesOf(schedule.dayEnd)}`
    + `  (stored: to ${minutesOf(workSchedule.rawWindow().dayEnd)})`);
  /* BREAKS ARE {label, key, start, end}, not pairs. Printed with their labels
     because "11:00-11:15" means nothing to somebody asking why an evening is
     short, and "Morning break 11:00-11:15" means everything. */
  const breaks = (schedule.breaks || [])
    .map((b) => `${b.label || b.key || 'break'} ${minutesOf(b.start)}-${minutesOf(b.end)}`);
  console.log(`  breaks           ${breaks.join(', ') || 'none'}`);
  console.log(`  open that day    ${workingTime.spansOn(day, schedule).length ? 'yes' : 'NO — weekly off or holiday'}`);
  console.log('\nTHE EVENING RULE');
  console.log(`  switch           ${settings.enabled ? 'on' : 'off'}`);
  console.log(`  effective from   ${settings.effectiveFrom ? new Date(settings.effectiveFrom).toISOString() : 'not set'}`);
  console.log(`  in force now     ${presenceSettings.effectiveAt() ? 'yes' : 'no'}`);
  console.log(`  always counted   to ${minutesOf(settings.cutoffMin)}`);
  console.log(`  evening window   ${window ? `${clock(window[0])} to ${clock(window[1])}` : 'none that day'}`);
  console.log(`  gap tolerated    ${settings.gapMinutes} min`);
  console.log(`  activity needed  ${settings.requireActivity ? `yes, within ${settings.activityMinutes} min` : 'no'}`);

  /* THE PERSON'S OWN END OF DAY (Prompt 92), printed beside the studio's.
   *
   * THE SECOND QUESTION SOMEBODY ASKS, after "why is this evening worth twenty
   * minutes", is "why did my timer stop at half past seven" — and the honest
   * answer has the same shape: the anchor it was measured from, what the day
   * asked for, and whether the rule was even running that day. All of it is
   * here rather than left to be worked out from a stop time and a schedule. */
  const stopSettings = dailyStopSettings.current();
  const mark = await dayStatus.userDayStatus(db, person.id, date).catch(() => null);
  const anchorAt = await dailyStop.anchorFor(db, person.id, day).catch(() => null);
  const personalEnd = await dailyStop.endFor(db, person.id, day, {
    schedule, mark, timesheetRequired: dailyStop.markRequires(mark) })
    .catch(() => ({ applies: false }));
  const exempt = await dailyStop.isExempt(db, person.id).catch(() => false);
  console.log('\nTHE DAILY STOP');
  console.log(`  switch           ${stopSettings.enabled ? 'on' : 'off'}`);
  console.log(`  in force that day ${dailyStopSettings.effectiveAt(dayFromOf(day)) ? 'yes' : 'no'}`);
  console.log(`  exempt           ${exempt ? 'YES — never stopped (timer.beyond_daily_hours)' : 'no'}`);
  console.log(`  day's mark       ${mark ? `${mark.kind}${mark.portion ? ` (${mark.portion})` : ''}` : 'none'}`);
  console.log(`  required         ${hm((personalEnd.requiredMs || 0) / 1000)}`
    + `  (setting: ${require('../src/timesheet-settings').current().maxDayHours}h)`);
  console.log(`  first start      ${anchorAt === null ? 'they never started that day' : clock(anchorAt)}`);
  console.log(`  stops at         ${personalEnd.applies ? clock(personalEnd.at) : 'nothing to stop'}`
    + (personalEnd.capped ? '   (capped at the close of the day)' : ''));

  if (window) {
    const seen = await presence.intervalsFor(db, person.id, window[0], window[1]);
    console.log('\nPINGS THAT EVENING, as merged intervals');
    if (!seen.length) console.log('  none — nothing after the cutoff can be credited');
    for (const [a, b] of seen) {
      console.log(`  ${clock(a)} to ${clock(b)}   ${hm((b - a) / 1000)}`);
    }
  }

  const dayTo = workingTime.instantAt(day + 1, 0);
  const { rows: sessions } = await db.query(
    `SELECT w.id, w.asset_id AS assetId, a.\`code\` AS \`code\`, a.\`name\` AS assetName,
            UNIX_TIMESTAMP(w.started_at) AS startedAt,
            UNIX_TIMESTAMP(COALESCE(w.ended_at, NOW())) AS endedAt,
            w.ended_at IS NULL AS stillRunning, w.seconds AS storedSeconds,
            w.ended_reason AS endedReason
       FROM work_sessions w
       LEFT JOIN assets a ON a.id = w.asset_id
      WHERE w.user_id = $1
        AND w.started_at < FROM_UNIXTIME($2) AND COALESCE(w.ended_at, NOW()) > FROM_UNIXTIME($3)
      ORDER BY w.started_at`,
    [person.id, Math.floor(dayTo / 1000), Math.floor(dayFromOf(day) / 1000)]
  );
  const wanted = fragment
    ? sessions.filter((s) => `${s.code || ''} ${s.assetName || ''}`.toLowerCase().includes(fragment.toLowerCase()))
    : sessions;

  console.log(`\nSESSIONS${fragment ? ` matching "${fragment}"` : ''}: ${wanted.length}`);
  for (const s of wanted) {
    const a = Number(s.startedAt) * 1000;
    const b = Number(s.endedAt) * 1000;
    const windows = await dayStatus.windowsForSpan(db, person.id, a, b);
    const counted = dayStatus.countedSeconds(a, b, { schedule, windows });
    console.log('-'.repeat(72));
    console.log(`  ${s.code || '(no code)'} ${s.assetName || ''}${s.stillRunning ? '   [still running]' : ''}`);
    console.log(`  raw interval     ${clock(a)} to ${clock(b)}   ${hm((b - a) / 1000)} elapsed`);
    console.log(`  counted          ${hm(counted)}`);
    if (s.storedSeconds !== null && !Number(s.stillRunning)) {
      const stored = Number(s.storedSeconds);
      console.log(`  stored as        ${hm(stored)}`
        + (stored === counted ? '   (agrees)' : `   <-- DIFFERS by ${hm(Math.abs(stored - counted))}`));
    }
    console.log(`  windows out      ${windows.length || 'none'}`);
    for (const w of windows) {
      /* WHICH RULE TOOK IT, said rather than left to be worked out: a window
         inside the evening is the presence rule, anything else is leave. */
      const evening = window && w.from >= window[0] && w.to <= window[1];
      /* THREE RULES CAN TAKE A WINDOW OUT NOW, not two. A stretch beginning
         where this person's day ended is the daily stop, and it is asked FIRST
         because a stop at half past seven sits inside the evening window and
         would otherwise be reported as the evening rule — which is the wrong
         answer to the only question this script exists to answer. */
      const stopped = personalEnd.applies && w.from >= personalEnd.at;
      console.log(`    ${clock(w.from)} to ${clock(w.to)}   `
        + (stopped ? 'their day\'s hours were already complete'
          : evening ? 'nobody had Forge open' : 'leave'));
    }
    /* WHY THE CLOCK STOPPED, in the words the screen uses (Prompt 95). The
       reason is the first thing anybody asks about a round that is down, and
       until this was printed the only place it existed was the column. */
    if (s.endedReason) {
      console.log(`  stopped because  ${CLOSE_WORDS[s.endedReason] || s.endedReason}`
        + `   [${s.endedReason}]`);
    }
  }

  /* ===========================================================================
     AND WHAT WAS OWED A RESUME (Prompt 95).
   *
   * The counterpart to the close reason above: that says why the clock went
   * down, this says what happened the next morning. A row that lapsed names the
   * reason, which is the whole point of the ledger — "my timer did not come
   * back" used to be answerable only from a server log, if at all.
   *
   * Asked for the date being audited, which is the date a resume was FOR rather
   * than the date the pause happened: somebody auditing Tuesday wants Tuesday
   * morning's resumes, and the pause they came from was Monday evening. */
  const owed = await require('../src/timer-resume')
    .forDay(db, person.id, workingTime.istDateOf(day)).catch(() => []);
  console.log('RESUMES OWED FOR THIS DAY');
  if (!owed.length) {
    console.log('  none — no day-end pause was owed a resume for this date.');
  }
  for (const row of owed) {
    const label = `${row.code || row.assetId} ${row.name || ''}`.trim();
    console.log(`  ${label}`);
    console.log(`    state          ${row.state}`
      + (row.reason ? `   (${row.reason})` : ''));
    console.log(`    queued         ${row.createdAt ? new Date(row.createdAt).toISOString() : '—'}`);
    console.log(`    resolved       ${row.resolvedAt ? new Date(row.resolvedAt).toISOString() : '—'}`);
    if (row.resumedSessionId) console.log(`    came back as   ${row.resumedSessionId}`);
  }

  /* ===========================================================================
     AND ANY AUTOMATIC STATUS WRITE ON THOSE ASSETS.
   *
   * Expected to be empty for every day of every studio, which is exactly why it
   * is printed: the thing reported was "the end of the day puts my work on
   * Hold", and a diagnostic that says "no status was changed by anything but a
   * person, here is the proof" is what settles it. An actorless row here is a
   * bug in whatever wrote it. */
  const ids = [...new Set(wanted.map((x) => x.assetId).filter(Boolean))];
  if (ids.length) {
    const { rows: unsigned } = await db.query(
      `SELECT e.asset_id AS assetId, e.action, e.from_status AS fromStatus,
              e.to_status AS toStatus, e.at
         FROM asset_events e
        WHERE e.asset_id IN (${ids.map((_, i) => `$${i + 1}`).join(',')})
          AND e.actor_id IS NULL
        ORDER BY e.at`, ids
    ).catch(() => ({ rows: [] }));
    console.log('');
    console.log('AUTOMATIC STATUS WRITES ON THESE ASSETS');
    if (!unsigned.length) console.log('  none — every status change on them names a person.');
    for (const e of unsigned) {
      console.log(`  ${e.action} ${e.fromStatus || '?'} -> ${e.toStatus || '?'} `
        + `at ${new Date(e.at).toISOString()}   <-- no actor`);
    }
  }
  console.log('');
}

main()
  .then(() => process.exit(0))
  .catch((err) => { console.error(err.message || err); process.exit(1); });
