/* ON SITE ENTRIES (Prompt 84) — list, add, edit, delete.
 *
 * THIS MODULE CREATES NO TIMESHEET LINE AND REMOVES NONE. Every act that
 * touches a line goes through vacationTimesheet.materialise() and
 * clearRange(), which Prompt 78 built as the ONE mechanism for leave,
 * vacation and On Site alike. What this module owns is the header record, the
 * day rows for a range, and the arithmetic of what an edit changed — then it
 * hands the resulting day sets to that mechanism and lets it decide what a
 * line is, when to skip one and why.
 *
 * THE SHAPE OF AN EDIT, which is the whole of the hard part:
 *
 *   old covered days  the working days the entry covers now
 *   new covered days  the working days it would cover after the edit
 *   added             materialise() these, under Prompt 78's rules
 *   removed           clearRange() these, from TODAY onward unless the actor
 *                     holds followup.mark_past_dates
 *   kept              left alone, EXCEPT when the client changed, which
 *                     rewrites the sub-option on today and future lines (and
 *                     on past ones only with the key and the explicit option)
 *
 * A diff rather than a delete-and-rebuild, and the difference matters: a
 * rebuild would delete a line the person's day was auto-submitted against and
 * recreate it, which reopens and re-submits a day for no reason, loses the
 * line's own id from the audit trail, and on a range of sixty days does sixty
 * pairs of writes to change one.
 *
 * WHAT IS NOT HERE. Marking from People to follow up is untouched: that route
 * goes on writing day rows and calling the materialiser exactly as it did, and
 * ensureOnsiteRanges's backfill plus addEntry's own header write are what make
 * those entries appear in this tab. The brief requires that flow to keep
 * working unchanged, so nothing in it was rerouted through here.
 */
const { v4: uuid } = require('uuid');
const dayStatus = require('./day-status');
const vacationTimesheet = require('./vacation-timesheet');
const timesheetGate = require('./timesheet-gate');
const leaveSettings = require('./leave-settings');
const holidays = require('./holidays');
const onsiteDay = require('./onsite-day');

const isDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
const iso = (d) => {
  if (!d) return null;
  if (typeof d === 'string') return d.slice(0, 10);
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? null : t.toISOString().slice(0, 10);
};

/* THE STATUSES THE TAB SHOWS, computed in the STUDIO'S day and not the
   server's. `today` comes from timesheetGate.istDate(now), which is the same
   function the materialiser uses to decide what is due — so an entry cannot
   read "Upcoming" here while its first day is already being filled. */
const STATUS = {
  upcoming: 'Upcoming',
  active: 'Active today',
  ended: 'Ended',
  deleted: 'Deleted',
};

function statusOf(row, today) {
  if (row.deleted_at) return STATUS.deleted;
  const from = iso(row.from_date);
  const until = iso(row.until_date);
  if (until && until < today) return STATUS.ended;
  if (from && from > today) return STATUS.upcoming;
  return STATUS.active;
}

/* EVERY WORKING DAY IN A RANGE, through the same helper the materialiser uses.
   Weekly offs and holidays are not covered days: Prompt 78 skips them, so an
   entry that spans a weekend covers the weekdays either side and nothing in
   between, and the tab's "working days" count says so. */
function workingDaysBetween(from, until) {
  const out = [];
  if (!isDate(from) || !isDate(until) || until < from) return out;
  /* THE SAME TWO INPUTS src/day-status.js gives isWorkingDay, read the same
     way: the studio's loggable weekdays from timesheet_settings and the
     holiday calendar. Taking them from anywhere else would be a second
     definition of "a working day", which is the one thing this must not be. */
  const loggableDays = require('./timesheet-settings').current().loggableDays;
  const isHoliday = (d) => Boolean(holidays.on(d));
  let cursor = from;
  let guard = 0;
  while (cursor <= until && guard < 400) {
    if (timesheetGate.isWorkingDay(cursor, { loggableDays, isHoliday })) out.push(cursor);
    cursor = timesheetGate.shiftDays(cursor, 1);
    guard += 1;
  }
  return out;
}

/* CALENDAR days, for the maximum check. The limit the studio set is a limit on
   how far ahead one press may reach, not on how much work it covers — sixty
   working days is three months of calendar and is not what anybody means. */
function calendarSpan(from, until) {
  if (!isDate(from) || !isDate(until)) return 0;
  return Math.round((Date.parse(`${until}T00:00:00Z`)
    - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
}

/* ---------------------------------------------------------------------------
 * THE OVERLAP RULE, Prompt 78's, with one addition the brief asks for.
 *
 * A day already carrying a conflicting mark refuses the whole action and names
 * the days. The addition is `ignoreRangeId`: an EDIT must not collide with its
 * own days, or shortening a range by one day would be refused by the other
 * fifty-nine. Asked of statusesFor(), the same shared reader, in one query.
 */
async function conflictsFor(db, { userId, days, ignoreRangeId = null }) {
  if (!days.length) return [];
  const marks = await dayStatus.statusesFor(db, [userId], days[0], days[days.length - 1])
    .catch(() => new Map());
  const clashes = [];
  for (const date of days) {
    const row = marks.get(`${userId}|${date}`);
    if (!row) continue;
    if (ignoreRangeId && row.requestId === ignoreRangeId) continue;
    clashes.push({ date, what: dayStatus.describe(row) || row.kind });
  }
  return clashes;
}

/* ---------------------------------------------------------------------------
 * READING.
 */
const HEADER_SQL = `
  SELECT r.id, r.range_id AS rangeId, r.user_id AS userId, r.onsight_sub AS onsightSub,
         r.client_id AS clientId, r.from_date AS fromDate, r.until_date AS untilDate,
         r.day_part AS dayPart,
         r.note, r.created_by AS createdBy, r.created_at AS createdAt,
         r.updated_by AS updatedBy, r.updated_at AS updatedAt,
         r.deleted_at AS deletedAt, r.deleted_by AS deletedBy, r.version,
         u.\`name\` AS userName, u.role AS userRole,
         cb.\`name\` AS createdByName, ub.\`name\` AS updatedByName,
         db2.\`name\` AS deletedByName, c.\`name\` AS clientName
    FROM onsite_ranges r
    LEFT JOIN users u ON u.id = r.user_id
    LEFT JOIN users cb ON cb.id = r.created_by
    LEFT JOIN users ub ON ub.id = r.updated_by
    LEFT JOIN users db2 ON db2.id = r.deleted_by
    LEFT JOIN clients c ON c.id = r.client_id`;

async function byId(db, id) {
  const { rows } = await db.query(`${HEADER_SQL} WHERE r.id = $1`, [id])
    .catch(() => ({ rows: [] }));
  return rows[0] || null;
}

/* ---------------------------------------------------------------------------
 * WRITING. Three operations, one transaction each.
 */

/* The day rows for a range, written through dayStatus.mark() — the same
   function the Admin Dashboard press uses, so a row written here is
   indistinguishable from one written there. */
async function markDays(conn, { userId, days, onsightSub, clientId, note, setBy, rangeId,
  dayPart = null }) {
  for (const date of days) {
    await dayStatus.mark(conn, {
      userId,
      date,
      /* WHICH PART OF THE DAY (Prompt 100). It used to be left out, and the
         fill read its absence as a half -- see the note at the head of
         src/onsite-day.js. The day rows carry it now, so the minute-tick sweep
         reads the same answer the immediate fill does. */
      portion: onsiteDay.onsiteDayPart(dayPart),
      kind: dayStatus.KINDS.onsight,
      note: note || null,
      setBy: setBy || null,
      clientId: clientId || null,
      requestId: rangeId,
      onsightSub: onsightSub || null,
    });
  }
}

async function clearDays(conn, { userId, days, clearedBy, reason }) {
  for (const date of days) {
    await dayStatus.clear(conn, { userId, date, clearedBy, reason })
      .catch(() => {});
  }
}

/* ADD. The entry, its day rows, and whatever the materialiser decides to fill
   for the days that are today or in the past. */
async function addEntry(db, {
  userId, onsightSub, clientId = null, from, until, note = null, actorId,
  dayPart = null,
}, { now = Date.now() } = {}) {
  /* A FULL DAY UNLESS SOMEBODY CHOSE A HALF, normalised once at the door so
     neither the row nor the day rows nor the fill can hold a third opinion. */
  const part = onsiteDay.onsiteDayPart(dayPart);
  const today = timesheetGate.istDate(now);
  if (!isDate(from) || !isDate(until)) {
    return { ok: false, status: 422, error: 'Give a From date and an Until date.' };
  }
  if (until < from) {
    return { ok: false, status: 422, error: 'Until cannot be before From.', field: 'until' };
  }
  const span = calendarSpan(from, until);
  const limit = Number(leaveSettings.current().markMaxRangeDays) || 60;
  if (span > limit) {
    return { ok: false, status: 422, field: 'until',
      error: `That is ${span} days. The most an On Site entry may cover is ${limit}.` };
  }
  const days = workingDaysBetween(from, until);
  if (!days.length) {
    return { ok: false, status: 422, field: 'until',
      error: 'There are no working days in that range — it is all weekly offs and holidays.' };
  }

  const clashes = await conflictsFor(db, { userId, days });
  if (clashes.length) {
    return { ok: false, status: 409, code: 'overlap', conflicts: clashes,
      error: `Those days already have something on them: ${
        clashes.map((c) => `${c.date} (${c.what})`).join(', ')}.` };
  }

  const rangeId = uuid();
  const id = uuid();
  const conn = await db.connect();
  try {
    await conn.query('BEGIN');
    await conn.query(
      `INSERT INTO onsite_ranges
         (id, range_id, user_id, onsight_sub, client_id, from_date, until_date,
          day_part, note, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
      [id, rangeId, userId, onsightSub || null, clientId || null, from, until,
        part, note || null, actorId || null]
    );
    await markDays(conn, { userId, days, onsightSub, clientId, note, setBy: actorId, rangeId,
      dayPart: part });
    await conn.query('COMMIT');
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }

  /* THE MATERIALISER, OUTSIDE THE TRANSACTION and after it, exactly as the
     Admin Dashboard press does it: it reads the day rows it is about to fill
     from, so it must see them committed. */
  const filled = await vacationTimesheet.materialise(db, {
    userId,
    rangeId,
    source: vacationTimesheet.SOURCES.onsight,
    days: days.map((date) => ({ date, portion: part })),
    onsightSub: onsightSub || null,
    note: note || null,
  }, { now }).catch(() => ({ created: [], skipped: [] }));

  return { ok: true, id, rangeId, days, today, filled, dayPart: part };
}

/* EDIT. The diff, and the three things it can change.
 *
 * `expectedVersion` is the entry's updated_at as the form loaded it. A save
 * whose version no longer matches is refused with 409 and the current row, so
 * the page can say who changed it rather than silently overwriting them. */
async function editEntry(db, {
  id, onsightSub, clientId = null, from, until, note = null, actorId, dayPart = undefined,
  expectedVersion = null, mayEditPast = false, alsoCorrectPast = false,
}, { now = Date.now() } = {}) {
  const today = timesheetGate.istDate(now);
  const row = await byId(db, id);
  if (!row) return { ok: false, status: 404, error: 'That entry is not there any more.' };
  if (row.deletedAt) {
    return { ok: false, status: 409, error: 'That entry has been deleted.' };
  }

  /* THE VERSION IS A COUNTER, not the timestamp. See the column's own note in
     src/migrate.js: a DATETIME version cannot tell two edits in the same
     second apart, which is the one case this is for. */
  if (expectedVersion !== null && expectedVersion !== undefined && expectedVersion !== '') {
    const held = Number(expectedVersion);
    if (!Number.isFinite(held) || held !== Number(row.version)) {
      return { ok: false, status: 409, code: 'stale', current: row,
        error: `${row.updatedByName || 'Somebody'} changed this entry while you had it open.` };
    }
  }

  const oldFrom = iso(row.fromDate);
  const oldUntil = iso(row.untilDate);
  const started = oldFrom <= today;
  const newFrom = isDate(from) ? from : oldFrom;
  const newUntil = isDate(until) ? until : oldUntil;

  /* A STARTED RANGE KEEPS ITS START. Moving the first day of a range somebody
     has already been on site for is not an edit, it is a different entry. */
  if (started && newFrom !== oldFrom) {
    return { ok: false, status: 422, field: 'from',
      error: 'This entry has already started, so its From date cannot be moved.' };
  }
  if (newUntil < newFrom) {
    return { ok: false, status: 422, field: 'until', error: 'Until cannot be before From.' };
  }
  /* AND UNTIL CANNOT BE PULLED INTO THE PAST without the key, because that is
     a claim that somebody was not on site on a day they were recorded as
     being — which is what followup.mark_past_dates governs. */
  if (started && newUntil < today && !mayEditPast) {
    return { ok: false, status: 403, field: 'until', code: 'past_forbidden',
      error: 'Ending this before today changes days that have already passed, which needs '
        + 'the "Mark Leave On Past Dates" permission.' };
  }
  const span = calendarSpan(newFrom, newUntil);
  const limit = Number(leaveSettings.current().markMaxRangeDays) || 60;
  if (span > limit) {
    return { ok: false, status: 422, field: 'until',
      error: `That is ${span} days. The most an On Site entry may cover is ${limit}.` };
  }

  const oldDays = workingDaysBetween(oldFrom, oldUntil);
  const newDays = workingDaysBetween(newFrom, newUntil);
  const oldSet = new Set(oldDays);
  const newSet = new Set(newDays);
  const added = newDays.filter((d) => !oldSet.has(d));
  const removed = oldDays.filter((d) => !newSet.has(d));
  const kept = newDays.filter((d) => oldSet.has(d));

  if (!newDays.length) {
    return { ok: false, status: 422, field: 'until',
      error: 'There are no working days left in that range.' };
  }

  /* THE OVERLAP RULE, IGNORING THIS ENTRY'S OWN DAYS. Without the exclusion a
     one-day shortening would be refused by the fifty-nine days it kept. */
  if (added.length) {
    const clashes = await conflictsFor(db, { userId: row.userId, days: added,
      ignoreRangeId: row.rangeId });
    if (clashes.length) {
      return { ok: false, status: 409, code: 'overlap', conflicts: clashes,
        error: `Those days already have something on them: ${
          clashes.map((c) => `${c.date} (${c.what})`).join(', ')}.` };
    }
  }

  /* DAYS BEING REMOVED THAT ARE ALREADY PAST need the key, whichever direction
     the edit came from. */
  const removedPast = removed.filter((d) => d < today);
  if (removedPast.length && !mayEditPast) {
    return { ok: false, status: 403, code: 'past_forbidden', conflicts:
      removedPast.map((date) => ({ date, what: 'already passed' })),
    error: 'That would remove days that have already passed, which needs the '
      + '"Mark Leave On Past Dates" permission.' };
  }

  const clientChanged = (onsightSub || null) !== (row.onsightSub || null)
    || (clientId || null) !== (row.clientId || null);

  /* THE DAY PART (Prompt 100). Omitted means KEEP: an edit that changes only
     the until date must not quietly turn a chosen half into a full day. The
     row's own value is normalised through the same function, so a row written
     before the column existed reads as the full day it always was. */
  const part = dayPart === undefined
    ? onsiteDay.onsiteDayPart(row.dayPart)
    : onsiteDay.onsiteDayPart(dayPart);
  const partChanged = part !== onsiteDay.onsiteDayPart(row.dayPart);

  const conn = await db.connect();
  try {
    await conn.query('BEGIN');
    await conn.query(
      `UPDATE onsite_ranges
          SET onsight_sub = $2, client_id = $3, from_date = $4, until_date = $5,
              note = $6, day_part = $8, updated_by = $7, version = version + 1
        WHERE id = $1`,
      [id, onsightSub || null, clientId || null, newFrom, newUntil,
        note === undefined ? row.note : (note || null), actorId || null, part]
    );
    if (removed.length) {
      await clearDays(conn, { userId: row.userId, days: removed,
        clearedBy: actorId, reason: 'onsite_edit' });
    }
    if (added.length) {
      await markDays(conn, { userId: row.userId, days: added, onsightSub, clientId,
        note, setBy: actorId, rangeId: row.rangeId, dayPart: part });
    }
    /* THE KEPT DAYS, when the client or the note moved: the day rows carry
       both, and a row still naming the old client would make the chip and the
       timesheet line disagree with the entry they came from. */
    if (kept.length && (clientChanged || partChanged || (note || null) !== (row.note || null))) {
      await markDays(conn, { userId: row.userId, days: kept, onsightSub, clientId,
        note, setBy: actorId, rangeId: row.rangeId, dayPart: part });
    }
    await conn.query('COMMIT');
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }

  /* NOW THE LINES, through the one mechanism. Removed days first, so a day
     that moved out of the range cannot keep a line; then the materialiser over
     the whole new set, which is idempotent and will not duplicate the kept
     days' lines. */
  let cleared = { removed: [], reopened: [] };
  if (removed.length) {
    cleared = await vacationTimesheet.clearRange(db, {
      rangeId: row.rangeId,
      userId: row.userId,
      from: removed[0],
      to: removed[removed.length - 1],
      includePast: mayEditPast && removedPast.length > 0,
      now,
    }).catch(() => ({ removed: [], reopened: [] }));
  }

  /* A CHANGED CLIENT REWRITES THE LINES IT IS ALLOWED TO. Today and future by
     default; past days only with the key AND the explicit option, and never a
     day holding a user-entered line — which clearRange and materialise already
     refuse between them, so this does not re-decide it. */
  /* OR A CHANGED DAY PART (Prompt 100), down the same path and under the same
     rules: a full day that was recorded as a half is corrected for today and
     the days to come, and a past day only with the key AND the explicit
     option. A submitted day is never rewritten -- clearRange and materialise
     refuse it between them, which is why this does not re-decide it. */
  if (clientChanged || partChanged) {
    const correctFrom = (mayEditPast && alsoCorrectPast) ? newFrom : today;
    const toRewrite = kept.filter((d) => d >= correctFrom);
    if (toRewrite.length) {
      await vacationTimesheet.clearRange(db, {
        rangeId: row.rangeId,
        userId: row.userId,
        from: toRewrite[0],
        to: toRewrite[toRewrite.length - 1],
        includePast: mayEditPast && alsoCorrectPast,
        now,
      }).catch(() => {});
    }
  }

  const filled = await vacationTimesheet.materialise(db, {
    userId: row.userId,
    rangeId: row.rangeId,
    source: vacationTimesheet.SOURCES.onsight,
    days: newDays.map((date) => ({ date, portion: part })),
    onsightSub: onsightSub || null,
    note: note || null,
  }, { now }).catch(() => ({ created: [], skipped: [] }));

  return { ok: true, id, rangeId: row.rangeId, before: row, today,
    added, removed, kept, clientChanged, partChanged, dayPart: part, cleared, filled };
}

/* DELETE. Soft, always — and in two strengths.
 *
 *   without the key   today and future days are taken back (system lines
 *                     removed, system submissions reopened, day rows cleared
 *                     so the person is chased as normal again). Days that have
 *                     passed stay exactly as recorded, and the entry is shown
 *                     as Ended rather than Deleted, because that is what it
 *                     now is: a range that ran until yesterday.
 *   with the key      past system lines go too and the entry is soft-deleted,
 *                     shown under Deleted.
 *
 * Nothing is physically removed either way, and a user-entered line is never
 * touched — the materialiser's own skip rules see to that. */
async function deleteEntry(db, { id, actorId, includePast = false, mayEditPast = false },
  { now = Date.now() } = {}) {
  const today = timesheetGate.istDate(now);
  const row = await byId(db, id);
  if (!row) return { ok: false, status: 404, error: 'That entry is not there any more.' };
  /* IDEMPOTENT: deleting a deleted entry is not an error, it is a no-op that
     reports what is already true. */
  if (row.deletedAt) return { ok: true, id, already: true, row };

  const wholeThing = includePast && mayEditPast;
  const days = workingDaysBetween(iso(row.fromDate), iso(row.untilDate));
  const toClear = wholeThing ? days : days.filter((d) => d >= today);

  const conn = await db.connect();
  try {
    await conn.query('BEGIN');
    if (toClear.length) {
      await clearDays(conn, { userId: row.userId, days: toClear,
        clearedBy: actorId, reason: 'onsite_deleted' });
    }
    if (wholeThing) {
      await conn.query(
        'UPDATE onsite_ranges SET deleted_at = NOW(), deleted_by = $2, updated_by = $2, '
        + 'version = version + 1 WHERE id = $1',
        [id, actorId || null]
      );
    } else {
      /* ENDED, NOT DELETED. The until date is pulled back to yesterday so the
         entry describes what actually happened; if it had not started yet,
         there is nothing to keep and it is soft-deleted after all. */
      const yesterday = timesheetGate.shiftDays(today, -1);
      if (iso(row.fromDate) > today) {
        await conn.query(
          'UPDATE onsite_ranges SET deleted_at = NOW(), deleted_by = $2, updated_by = $2, '
        + 'version = version + 1 WHERE id = $1',
          [id, actorId || null]
        );
      } else {
        await conn.query(
          'UPDATE onsite_ranges SET until_date = $2, updated_by = $3, version = version + 1 '
          + 'WHERE id = $1',
          [id, yesterday, actorId || null]
        );
      }
    }
    await conn.query('COMMIT');
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }

  const cleared = toClear.length ? await vacationTimesheet.clearRange(db, {
    rangeId: row.rangeId,
    userId: row.userId,
    from: toClear[0],
    to: toClear[toClear.length - 1],
    includePast: wholeThing,
    now,
  }).catch(() => ({ removed: [], reopened: [] })) : { removed: [], reopened: [] };

  return { ok: true, id, rangeId: row.rangeId, before: row, today,
    cleared, days: toClear, wholeThing };
}

module.exports = {
  STATUS, statusOf, workingDaysBetween, calendarSpan, conflictsFor,
  addEntry, editEntry, deleteEntry,
  HEADER_SQL, byId, isDate, iso, uuid,
  maxDays: () => Number(leaveSettings.current().markMaxRangeDays) || 60,
  vacationTimesheet, dayStatus, timesheetGate,
};
