/* THE ON SITE EMPLOYEES TAB (Prompt 84).
 *
 * Read and write over onsite_ranges, scoped by the same user-visibility the
 * follow-up lists use, gated by three keys of which only one is new:
 *
 *   onsite.view               open the tab and read entries (NEW)
 *   followup.mark_onsight     add, edit and delete (REUSED — it is already
 *                             "may I record somebody on site", and minting a
 *                             second key would let a studio grant one and not
 *                             the other and get two answers)
 *   followup.mark_past_dates  reach days that have already passed (REUSED —
 *                             its description already says "record or undo a
 *                             leave or On Site mark on a date that has
 *                             already passed")
 *
 * THE SWITCH IS CHECKED BEFORE AUTHENTICATION DECIDES ANYTHING, and answers
 * 404 rather than 503: a 503 tells an unauthenticated caller that this
 * deployment has the feature and is merely resting. Off hides the tab and
 * refuses these routes; marking from the Admin Dashboard is untouched.
 */
const { asyncRouter } = require('../async-router');

const router = asyncRouter();
const db = require('../db');
const { authenticate, requirePermission, can } = require('../middleware/auth');
const onsite = require('../onsite-ranges');
const onsiteSettings = require('../onsite-settings');
const subjects = require('../onsite-subjects');
const permissions = require('../permissions');
const dayStatus = require('../day-status');
const onsiteDay = require('../onsite-day');

/* THE DAY PART IN WORDS, for the audit entry and the notice (Prompt 100). The
   log is read by people, and 'second_half' is not a sentence. */
const dayPartWords = (part) => ({
  full: 'a full day', first_half: 'the first half', second_half: 'the second half',
}[onsiteDay.onsiteDayPart(part)]);
const timesheetGate = require('../timesheet-gate');
const notifications = require('../notifications');
const sheets = require('../timesheets');

const MANAGE = 'followup.mark_onsight';
const PAST = 'followup.mark_past_dates';

/* THE SWITCH, FIRST AND FOR EVERY ROUTE. */
router.use((req, res, next) => {
  if (!onsiteSettings.tabEnabled()) return res.status(404).json({ error: 'Not found' });
  return next();
});
router.use(authenticate);

/* WHO THIS VIEWER MAY SEE, through follow-up's own inScope — the shared
   function, not a second definition. null means no narrowing. */
async function scopeFor(req) {
  /* THE SAME REACH THE FORM USES, minus the active filter (Prompt 96).
   *
   * This asked followUp.inScope — "who is a project member or holds an asset in
   * a project you can see" — while the Employee dropdown asked for the studio
   * roster. That was the reported bug, and fixing only the two of them left a
   * third disagreement behind it: a lead could CREATE an entry and then not SEE
   * it in the list, which a test caught at once.
   *
   * Reading is deliberately the wider of the two: a trip somebody took before
   * they left the studio still belongs in the Ended view. See readableSetFor. */
  return subjects.readableSetFor(req.user);
}

const mayManage = (req) => can(req, MANAGE);
const mayEditPast = (req) => can(req, PAST);

/* GET /api/onsite — the list, with its filters, and the summary strip. */
router.get('/', requirePermission('onsite.view'), async (req, res) => {
  const today = timesheetGate.istDate();
  const scope = await scopeFor(req);

  const where = [];
  const params = [];
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };

  /* DEFAULT: ACTIVE AND UPCOMING. Ended and deleted entries are there to be
     asked for, not to fill the first screen somebody opens. */
  const show = String(req.query.show || 'open');
  if (show === 'open') where.push('r.deleted_at IS NULL AND r.until_date >= CURDATE()');
  else if (show === 'ended') where.push('r.deleted_at IS NULL AND r.until_date < CURDATE()');
  else if (show === 'deleted') where.push('r.deleted_at IS NOT NULL');
  /* 'all' adds nothing. */

  if (req.query.client) add('r.onsight_sub = ?', String(req.query.client));
  if (req.query.userId) add('r.user_id = ?', String(req.query.userId));
  if (req.query.from) add('r.until_date >= ?', String(req.query.from));
  if (req.query.to) add('r.from_date <= ?', String(req.query.to));
  if (req.query.q) {
    params.push(`%${String(req.query.q)}%`);
    where.push(`u.\`name\` LIKE $${params.length}`);
  }
  if (scope) {
    if (!scope.size) return res.json({ entries: [], total: 0, summary: emptySummary(), today });
    params.push([...scope]);
    where.push(`r.user_id IN ($${params.length})`);
  }

  const SORTS = {
    from: 'r.from_date', until: 'r.until_date', employee: 'u.`name`',
    client: 'r.onsight_sub', created: 'r.created_at',
  };
  const sort = SORTS[String(req.query.sort || 'from')] || SORTS.from;
  const dir = String(req.query.dir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const offset = Math.max(Number(req.query.offset) || 0, 0);

  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { rows } = await db.query(
    `${onsite.HEADER_SQL} ${clause} ORDER BY ${sort} ${dir}, u.\`name\` ASC `
    + `LIMIT ${limit} OFFSET ${offset}`, params
  ).catch(() => ({ rows: [] }));

  const { rows: counted } = await db.query(
    `SELECT COUNT(*) AS n FROM onsite_ranges r LEFT JOIN users u ON u.id = r.user_id ${clause}`,
    params
  ).catch(() => ({ rows: [{ n: 0 }] }));

  const clients = new Map((sheets.subOptionsFor(dayStatus.TIMESHEET_CATEGORY.onsight) || [])
    .map((o) => [o.key, o.label]));

  res.json({
    today,
    total: Number(counted[0].n || 0),
    limit,
    offset,
    mayManage: mayManage(req),
    mayEditPast: mayEditPast(req),
    clients: [...clients].map(([key, label]) => ({ key, label })),
    entries: rows.map((r) => shape(r, today, clients)),
    summary: await summaryFor(scope, today),
  });
});

function emptySummary() {
  return { activeToday: 0, upcoming: 0, ended: 0, clients: 0 };
}

async function summaryFor(scope, today) {
  const params = [];
  let clause = 'WHERE r.deleted_at IS NULL';
  if (scope) {
    if (!scope.size) return emptySummary();
    params.push([...scope]);
    clause += ` AND r.user_id IN ($${params.length})`;
  }
  const { rows } = await db.query(
    `SELECT
       SUM(r.from_date <= CURDATE() AND r.until_date >= CURDATE()) AS activeToday,
       SUM(r.from_date > CURDATE()) AS upcoming,
       SUM(r.until_date < CURDATE()) AS ended,
       COUNT(DISTINCT r.onsight_sub) AS clients
     FROM onsite_ranges r ${clause}`, params
  ).catch(() => ({ rows: [{}] }));
  const r = rows[0] || {};
  return {
    activeToday: Number(r.activeToday || 0),
    upcoming: Number(r.upcoming || 0),
    ended: Number(r.ended || 0),
    clients: Number(r.clients || 0),
  };
}

function shape(r, today, clients) {
  const days = onsite.workingDaysBetween(onsite.iso(r.fromDate), onsite.iso(r.untilDate));
  return {
    id: r.id,
    rangeId: r.rangeId,
    userId: r.userId,
    userName: r.userName || 'somebody who no longer has an account',
    userRole: r.userRole || null,
    /* THE DESIGNATION'S LABEL, not only its key. Prompt 84 asks the row to show
       the person's role, and "senior_game_artist" is a key for code to match on
       rather than a word to show somebody. Resolved here because the catalogue
       lives on the server; the page has no copy of it to look in. */
    userRoleLabel: (r.userRole && (require('../roles').roleDef(r.userRole) || {}).label)
      || r.userRole || null,
    category: 'On Site',
    onsightSub: r.onsightSub || null,
    /* AN EM DASH FOR A PRE-PROMPT-78 MARK, which had no client because the
       field did not exist. Not an empty string, and emphatically not a guess. */
    clientLabel: r.onsightSub ? (clients.get(r.onsightSub) || r.onsightSub) : '—',
    studioClientName: r.clientName || null,
    fromDate: onsite.iso(r.fromDate),
    untilDate: onsite.iso(r.untilDate),
    /* WHICH PART OF THE DAY (Prompt 100), normalised rather than passed
       through: a row written before the column existed carries nothing, and
       nothing is a full day. The page's badge and its "Change to full day"
       action both read this. */
    dayPart: onsiteDay.onsiteDayPart(r.dayPart),
    workingDays: days.length,
    status: onsite.statusOf({ ...r, from_date: r.fromDate, until_date: r.untilDate,
      deleted_at: r.deletedAt }, today),
    note: r.note || null,
    createdByName: r.createdByName || null,
    createdAt: r.createdAt || null,
    updatedByName: r.updatedByName || null,
    updatedAt: r.updatedAt || null,
    deletedByName: r.deletedByName || null,
    deletedAt: r.deletedAt || null,
    /* The optimistic-concurrency version the form carries back. */
    version: Number(r.version) || 1,
  };
}

/* WHOSE ON SITE THIS PERSON MAY ARRANGE — the one answer (Prompt 96).
 *
 * scopeFor() above still scopes the LIST, which is a different question: which
 * entries may I read. This is "may I act on this person", and it is the one the
 * Employee dropdown asks too — see src/onsite-subjects.js for why they used to
 * disagree and what the rule now is. Both sides call this, so they cannot.
 *
 * The refusal carries the reason's own sentence rather than one catch-all, and
 * still discloses nothing: whether that id is a person at all is not something
 * these answers reveal. */
async function mayActOn(req, userId) {
  const verdict = await subjects.mayArrangeFor(req.user, userId);
  /* THE STATUS EACH REASON ALWAYS HAD. A deactivated account was a 422 with a
     field, because it is a thing wrong with the form's own answer; being out of
     reach was a 403, because it is a thing wrong with the asker. Replacing the
     sentence must not quietly move either, so the status is chosen here from
     the reason rather than fixed at the call sites. */
  const status = verdict.why === subjects.WHY.inactive ? 422 : 403;
  return { ...verdict, status };
}

/* GET /api/onsite/subjects — WHO THE EMPLOYEE DROPDOWN MAY OFFER (Prompt 96).
 *
 * The dropdown used to fill itself from `GET /users?status=active`, the studio
 * roster, which carries no visibility narrowing — so it offered people the Add
 * route then refused. This endpoint answers the SAME question the Add, Edit and
 * Delete routes ask, through the same function, so the form cannot offer
 * somebody the server will turn away.
 *
 * Behind onsite.view like the rest of the tab, and it needs no roster key of
 * its own: it returns only people the viewer may already act on, which is
 * narrower than the roster the tab's own list already shows them.
 *
 * `scope` and `empty` are for the form's own wording: a lead with nobody to
 * offer needs telling why the list is empty, not an empty list.
 */
router.get('/subjects', requirePermission('onsite.view'), async (req, res) => {
  const reach = await subjects.onsiteSubjectsFor(req.user);
  if (!reach.ids.length) {
    return res.json({ users: [], scope: reach.scope, empty: subjects.SENTENCE[subjects.WHY.no_projects] });
  }
  const holes = reach.ids.map((_, n) => `$${n + 1}`).join(',');
  /* NO `AND is_active = 1` HERE, deliberately (Prompt 96).
   *
   * It used to be, and it was a second copy of a rule onsiteSubjectsFor already
   * applies to `ids`. Two copies of one rule is how a mutation that deleted the
   * real one survived the whole suite: the picker stayed correct because this
   * query quietly did the filtering instead, so nothing could observe the
   * deletion. The rule lives in one place now and this reads the answer. */
  const { rows } = await db.query(
    `SELECT id, \`name\`, email, \`role\` FROM users
      WHERE id IN (${holes}) ORDER BY \`name\``,
    reach.ids
  ).catch(() => ({ rows: [] }));
  const roleLabelOf = (key) => {
    const def = require('../roles').roleDef(key);
    return (def && def.label) || key || null;
  };
  res.json({
    users: rows.map((u) => ({ id: u.id, name: u.name, email: u.email,
      role: u.role, roleLabel: roleLabelOf(u.role) })),
    scope: reach.scope,
  });
});

/* GET /api/onsite/:id/days — the row expansion.
 *
 * What each covered day DID, which is the question an admin opening a row is
 * actually asking: did it fill a timesheet line, was it skipped, and if so
 * why. The three skip reasons the materialiser logs are the three it can
 * refuse for — a user-entered line already there, a day the person submitted
 * themselves, or a day that is not a working day. */
router.get('/:id/days', requirePermission('onsite.view'), async (req, res) => {
  const entry = await onsite.byId(db, req.params.id);
  if (!entry) return res.status(404).json({ error: 'That entry is not there any more.' });
  const allowed = await mayActOn(req, entry.userId);
  if (!allowed.ok) return res.status(allowed.status).json({ error: allowed.message, code: allowed.why });

  const today = timesheetGate.istDate();
  const days = onsite.workingDaysBetween(onsite.iso(entry.fromDate), onsite.iso(entry.untilDate));
  if (!days.length) return res.json({ days: [] });

  const { rows: lines } = await db.query(
    `SELECT entry_date AS entryDate, leave_request_id AS requestId, id
       FROM timesheet_entries
      WHERE user_id = $1 AND entry_date IN ($2)`,
    [entry.userId, days]
  ).catch(() => ({ rows: [] }));
  const { rows: dayRows } = await db.query(
    `SELECT work_date AS workDate, status, auto_submitted AS autoSubmitted
       FROM timesheet_days WHERE user_id = $1 AND work_date IN ($2)`,
    [entry.userId, days]
  ).catch(() => ({ rows: [] }));

  const linesBy = new Map();
  for (const l of lines) {
    const d = onsite.iso(l.entryDate);
    if (!linesBy.has(d)) linesBy.set(d, []);
    linesBy.get(d).push(l);
  }
  const dayBy = new Map(dayRows.map((d) => [onsite.iso(d.workDate), d]));

  res.json({
    today,
    days: days.map((date) => {
      const onThat = linesBy.get(date) || [];
      const ours = onThat.filter((l) => l.requestId === entry.rangeId);
      const theirs = onThat.filter((l) => !l.requestId);
      const day = dayBy.get(date) || {};
      let state;
      let why = null;
      if (ours.length) {
        state = 'line created';
      } else if (theirs.length) {
        state = 'skipped';
        why = 'the day already had a line the person entered themselves';
      } else if (day.status && day.status !== 'draft') {
        state = 'skipped';
        why = 'the person had already submitted that day';
      } else {
        state = date > today ? 'not yet due' : 'skipped';
        if (state === 'skipped') why = 'no line was created — see the audit entry for the reason';
      }
      return {
        date,
        state,
        why,
        submitted: day.status && day.status !== 'draft' ? day.status : null,
        autoSubmitted: Boolean(day.autoSubmitted),
        closed: day.status === 'closed',
      };
    }),
  });
});

/* THE NOTICE THE PERSON GETS. Through the existing path, with the existing
   rules — this adds no channel and sends no email of its own. */
async function tell(userId, actorId, text) {
  await notifications.raise(db, {
    recipientId: userId,
    actorId,
    /* THE SAME KIND THE ADMIN DASHBOARD MARK USES. A second kind would mean a
       person's notification settings could silence one and not the other for
       what is, to them, the same event: somebody changed where they are
       expected to be. */
    kind: notifications.KINDS.day_status,
    detail: text,
  }).catch(() => {});
}

/* POST /api/onsite — add. */
router.post('/', requirePermission('onsite.view'), async (req, res) => {
  if (!mayManage(req)) {
    return res.status(403).json({ error: 'Recording somebody On Site needs the "Mark On Site" permission.' });
  }
  const b = req.body || {};
  const userId = String(b.userId || '');
  if (!userId) return res.status(422).json({ error: 'Which employee?', field: 'userId' });

  const allowed = await mayActOn(req, userId);
  if (!allowed.ok) {
    return res.status(allowed.status).json({ error: allowed.message, code: allowed.why, field: 'userId' });
  }
  /* ACTIVE EMPLOYEES ONLY, which the brief asks for and which is also the only
     sensible reading: a deactivated account cannot be at a client's site. */
  const { rows: who } = await db.query(
    'SELECT id, `name`, is_active FROM users WHERE id = $1', [userId]
  ).catch(() => ({ rows: [] }));
  if (!who.length) return res.status(404).json({ error: 'No such employee.' });
  if (!Number(who[0].is_active)) {
    return res.status(422).json({ error: 'That account is deactivated.', field: 'userId' });
  }

  const sub = typeof b.onsightSub === 'string' && b.onsightSub.trim() ? b.onsightSub.trim() : null;
  const options = sheets.subOptionsFor(dayStatus.TIMESHEET_CATEGORY.onsight) || [];
  if (options.length) {
    if (!sub) {
      return res.status(422).json({ error: 'Which On Site Client? Pick one from the list.',
        field: 'onsightSub', code: 'onsight_client_required' });
    }
    if (!options.some((o) => o.key === sub)) {
      return res.status(422).json({ error: 'That is not one of the On Site Clients.',
        field: 'onsightSub', code: 'onsight_client_unknown' });
    }
  }

  const today = timesheetGate.istDate();
  const from = String(b.from || today);
  /* A PAST START NEEDS THE PAST KEY, the same rule the Admin Dashboard press
     makes about marking a date that has already gone. */
  if (from < today && !mayEditPast(req)) {
    return res.status(403).json({ field: 'from', code: 'past_forbidden',
      error: 'Starting before today records a mark on a date that has already passed, '
        + 'which needs the "Mark Leave On Past Dates" permission.' });
  }

  const out = await onsite.addEntry(db, {
    userId, onsightSub: sub, clientId: b.clientId || null,
    /* WHICH PART OF THE DAY (Prompt 100). Omitted means the whole day, which
       is what an On Site day is unless somebody says otherwise; an unknown
       value means the same rather than an error, because the one thing that
       must never happen again is a day being shortened by an absence. */
    dayPart: b.dayPart,
    from, until: String(b.until || from), note: b.note || null, actorId: req.user.id,
  });
  if (!out.ok) return res.status(out.status).json(out);

  req.activity({
    module: 'onsite', action: 'onsite.add', entityType: 'onsite', entityId: out.id,
    entityLabel: `${who[0].name} — On Site`,
    summary: `${who[0].name} is On Site from ${from} to ${b.until || from}`
      + `${sub ? ` (${sub})` : ''} — ${out.days.length} working day`
      + `${out.days.length === 1 ? '' : 's'}, ${out.filled.created.length} line`
      + `${out.filled.created.length === 1 ? '' : 's'} filled, ${out.filled.skipped.length} skipped`,
    changes: { onsite: { from: null, to: `${from}..${b.until || from}${sub ? ` ${sub}` : ''}` } },
  });
  await tell(userId, req.user.id,
    `You are marked On Site from ${from} to ${b.until || from} by ${req.user.name}.`);
  res.status(201).json(out);
});

/* PATCH /api/onsite/:id — edit. */
router.patch('/:id', requirePermission('onsite.view'), async (req, res) => {
  if (!mayManage(req)) {
    return res.status(403).json({ error: 'Changing an On Site entry needs the "Mark On Site" permission.' });
  }
  const entry = await onsite.byId(db, req.params.id);
  if (!entry) return res.status(404).json({ error: 'That entry is not there any more.' });
  const allowed = await mayActOn(req, entry.userId);
  if (!allowed.ok) return res.status(allowed.status).json({ error: allowed.message, code: allowed.why });

  const b = req.body || {};
  const sub = typeof b.onsightSub === 'string' && b.onsightSub.trim()
    ? b.onsightSub.trim() : entry.onsightSub;
  const options = sheets.subOptionsFor(dayStatus.TIMESHEET_CATEGORY.onsight) || [];
  if (options.length && sub && !options.some((o) => o.key === sub)) {
    return res.status(422).json({ error: 'That is not one of the On Site Clients.',
      field: 'onsightSub', code: 'onsight_client_unknown' });
  }

  const out = await onsite.editEntry(db, {
    id: req.params.id,
    onsightSub: sub,
    clientId: b.clientId === undefined ? entry.clientId : (b.clientId || null),
    from: b.from,
    until: b.until,
    note: b.note,
    /* OMITTED MEANS KEEP (Prompt 100): an edit that changes only the until
       date must not turn a chosen half into a full day. */
    dayPart: b.dayPart,
    actorId: req.user.id,
    expectedVersion: b.version || null,
    mayEditPast: mayEditPast(req),
    alsoCorrectPast: Boolean(b.alsoCorrectPast),
  });
  if (!out.ok) return res.status(out.status).json(out);

  req.activity({
    module: 'onsite', action: 'onsite.edit', entityType: 'onsite', entityId: out.id,
    entityLabel: `${entry.userName} — On Site`,
    summary: `${entry.userName}'s On Site entry changed: ${out.added.length} day`
      + `${out.added.length === 1 ? '' : 's'} added, ${out.removed.length} removed`
      + `${out.clientChanged ? ', client changed' : ''}`
      /* THE DAY PART NAMED IN WORDS (Prompt 100), because "changed to a full
         day" is the sentence somebody reading the log needs; the before and
         after are in `changes` below. */
      + `${out.partChanged ? `, day changed to ${dayPartWords(out.dayPart)}` : ''}`
      + ` — ${out.filled.created.length} line${out.filled.created.length === 1 ? '' : 's'} filled, `
      + `${out.filled.skipped.length} skipped`,
    changes: {
      onsite: {
        from: `${onsite.iso(entry.fromDate)}..${onsite.iso(entry.untilDate)}`
          + `${entry.onsightSub ? ` ${entry.onsightSub}` : ''}`,
        to: `${out.added.concat(out.kept).sort()[0] || ''}..`
          + `${out.added.concat(out.kept).sort().slice(-1)[0] || ''}${sub ? ` ${sub}` : ''}`,
      },
      skipped: { from: null, to: out.filled.skipped.map((s) => `${s.date}: ${s.why}`).join('; ') || null },
      ...(out.partChanged ? { dayPart: {
        from: dayPartWords(onsiteDay.onsiteDayPart(entry.dayPart)),
        to: dayPartWords(out.dayPart),
      } } : {}),
    },
  });
  await tell(entry.userId, req.user.id,
    `Your On Site details changed — ${req.user.name} updated the entry.`);
  res.json(out);
});

/* DELETE /api/onsite/:id — soft, in two strengths. */
router.delete('/:id', requirePermission('onsite.view'), async (req, res) => {
  if (!mayManage(req)) {
    return res.status(403).json({ error: 'Removing an On Site entry needs the "Mark On Site" permission.' });
  }
  const entry = await onsite.byId(db, req.params.id);
  if (!entry) return res.status(404).json({ error: 'That entry is not there any more.' });
  const allowed = await mayActOn(req, entry.userId);
  if (!allowed.ok) return res.status(allowed.status).json({ error: allowed.message, code: allowed.why });

  const wantsWhole = String(req.query.includePast || '') === '1'
    || Boolean((req.body || {}).includePast);
  if (wantsWhole && !mayEditPast(req)) {
    return res.status(403).json({ code: 'past_forbidden',
      error: 'Removing days that have already passed needs the "Mark Leave On Past Dates" permission.' });
  }

  const out = await onsite.deleteEntry(db, {
    id: req.params.id, actorId: req.user.id,
    includePast: wantsWhole, mayEditPast: mayEditPast(req),
  });
  if (!out.ok) return res.status(out.status).json(out);
  if (out.already) return res.json(out);

  req.activity({
    module: 'onsite', action: 'onsite.delete', entityType: 'onsite', entityId: out.id,
    entityLabel: `${entry.userName} — On Site`,
    summary: out.wholeThing
      ? `${entry.userName}'s On Site entry was removed in full, including `
        + `${out.days.length} day${out.days.length === 1 ? '' : 's'} that had already passed`
      : `${entry.userName}'s On Site entry was ended — ${out.days.length} day`
        + `${out.days.length === 1 ? '' : 's'} from today onward taken back, earlier days kept`,
    changes: {
      onsite: { from: `${onsite.iso(entry.fromDate)}..${onsite.iso(entry.untilDate)}`, to: null },
    },
  });
  await tell(entry.userId, req.user.id,
    `Your On Site entry was removed by ${req.user.name}.`);
  res.json(out);
});

module.exports = router;
module.exports.MANAGE = MANAGE;
module.exports.PAST = PAST;
