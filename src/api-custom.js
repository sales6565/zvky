/* THE THREE DATASETS THAT ARE NOT ONE SELECT.
 *
 * ===========================================================================
 * WHY THESE THREE ARE DIFFERENT, AND WHY THAT IS THE POINT RATHER THAN A GAP.
 *
 * Eight of the eleven datasets are a table with an allowlist over it, and
 * src/api-query.js builds and runs them from the registry. Three are not,
 * because the number a reader expects is NOT in a column:
 *
 *   timesheet_entries  the reported shape of a line — "Non-Project" in the
 *                      project column, the category and sub-option as the
 *                      asset name, blank hour cells for Leave, the TL Action
 *                      and Project Meeting labels, the On Site client — is
 *                      produced by src/timesheet-export.js mapRow(). That is
 *                      the Timesheet download's own mapping, built by Prompt 77
 *                      and extended by Prompt 79, and the brief requires the
 *                      API to match it exactly. So the API calls it.
 *   timesheet_days     required hours and logged hours come from
 *                      src/timesheet-hours-rule.js, which knows that a full
 *                      day of leave requires nothing, that a half day requires
 *                      half, and that a system-generated Leave line does not
 *                      count towards what was logged. None of that is a column.
 *   efficiency         every figure is src/reports.js over src/efficiency.js,
 *                      from the rows src/efficiency-rows.js gathers — the same
 *                      query the screen, the spreadsheet and the PDF use.
 *
 * Writing any of the three as SQL here would have been faster and would be the
 * mutation the brief names: "re-implement efficiency or time in SQL". The
 * failure it prevents is not abstract — it is a report to a client that does
 * not match the screen it was reconciled against, and nobody finding out
 * which one is wrong.
 *
 * ===========================================================================
 * PAGINATION HERE IS STILL KEYSET. Each of the three sorts by a unique key and
 * takes the slice after the cursor's key, so a walk neither repeats nor skips.
 * For timesheet_entries that happens in SQL, as it does for the eight.
 *
 * For efficiency it happens in memory, and that is a bounded decision rather
 * than a shortcut: the row set is one per asset in the client's projects, the
 * report screen already builds exactly that set in memory for the same reason,
 * and the alternative — paging the underlying query and then computing
 * efficiency over a page — would make every figure depend on where the page
 * boundary fell. A per-asset row set is the unit the arithmetic is defined
 * over, so it is the unit that is fetched.
 */
const registry = require('./api-registry');
const exporter = require('./timesheet-export');
const referenceData = require('./reference-data');
const efficiencyRows = require('./efficiency-rows');
const reports = require('./reports');
const efficiency = require('./efficiency');
const sheets = require('./timesheets');
const hoursRule = require('./timesheet-hours-rule');

/* ===========================================================================
 * timesheet_entries
 *
 * The exporter's FROM and its submitted-day rule, with this API's narrowing in
 * place of the download's "people this reader may see" — because a client is
 * not a person and has no reader. Everything that shapes the OUTPUT is the
 * exporter's.
 */
async function timesheetEntries(db, dataset, parsed, { projectIds = null } = {}) {
  const params = [];
  const bind = (value) => { params.push(value); return `$${params.length}`; };
  const where = [`d.status IN (${bind(exporter.SUBMITTED_STATUSES)})`];

  if (projectIds && projectIds.length) where.push(`e.project_id IN (${bind(projectIds)})`);
  if (parsed.filters.project_id) where.push(`e.project_id = ${bind(parsed.filters.project_id)}`);
  if (parsed.filters.user_id) where.push(`e.user_id = ${bind(parsed.filters.user_id)}`);

  /* THE DOWNLOAD'S OWN include CHOICE, parsed by the download's own parser, so
     "projects", "nonprojects" and "both" mean here exactly what they mean
     there. An absent value means both, which is what an old URL got. */
  /* parseInclude() RETURNS ITS LIST AS `include`, not `value` — read off the
     exporter rather than assumed, which is what the first draft of this got
     wrong: `include.value.length` threw, the route turned it into its uniform
     500, and the only thing that said so was the opaque error body. That
     opacity is correct for a caller and is why the test asserts 200 on every
     dataset rather than trusting the absence of a complaint. */
  const include = exporter.parseInclude(parsed.filters.include);
  if (!include.ok) {
    /* THE REFUSAL DOES NOT ECHO WHAT WAS SENT, and the exporter's own does.
     *
     * parseInclude() builds its message as `"${unknown[0]}" is not a kind of
     * time`, which is right for the download's modal — a person sees their own
     * typo back. On a public API it means an arbitrary query value is reflected
     * into a response body, which is a small reflection in its own right and
     * which made the injection fuzz unreadable: a refusal quoting
     * "1' union select token_hash from api_clients" looks exactly like a leak
     * when it is an echo. So this path says the same thing without the quote.
     *
     * THE EXPORTER IS LEFT ALONE: its message is correct where it is used, and
     * changing a shared module to suit one caller is how a sentence comes to
     * read oddly in both places. */
    return {
      error: {
        status: 400, field: 'include',
        error: `include takes ${exporter.INCLUDE_ALL.join(', ')}, or both of them separated by `
          + 'a comma. The default is both.',
      },
    };
  }
  if (include.include.length === 1) {
    where.push(include.include[0] === exporter.INCLUDE_PROJECTS
      ? 'e.non_project IS NULL' : 'e.non_project IS NOT NULL');
  }

  if (parsed.updatedSince) where.push(`e.updated_at >= ${bind(parsed.updatedSince)}`);
  if (parsed.from) where.push(`e.entry_date >= ${bind(parsed.from)}`);
  if (parsed.to) where.push(`e.entry_date <= ${bind(parsed.to)}`);
  if (parsed.after !== undefined) where.push(`e.id > ${bind(parsed.after)}`);

  const { rows } = await db.query(
    `SELECT e.id,
            DATE_FORMAT(e.entry_date, '%Y-%m-%d') AS day,
            e.user_id            AS userId,
            u.\`name\`             AS artist,
            c.\`name\`             AS clientName,
            p.\`name\`             AS projectName,
            a.\`name\`             AS assetName,
            a.type               AS assetType,
            a.category           AS assetCategory,
            a.man_hours          AS bidHours,
            e.hours              AS hours,
            e.non_project        AS category,
            e.non_project_sub    AS subKey,
            e.tl_action          AS tlAction,
            e.project_meeting    AS projectMeeting,
            e.project_id         AS projectId,
            e.notes              AS notes,
            DATE_FORMAT(e.updated_at, '%Y-%m-%dT%H:%i:%sZ') AS updatedAt
       FROM timesheet_entries e
       JOIN timesheet_days d ON d.user_id = e.user_id AND d.work_date = e.entry_date
       JOIN users u ON u.id = e.user_id
       LEFT JOIN projects p ON p.id = e.project_id
       LEFT JOIN clients  c ON c.id = COALESCE(e.client_id, p.client_id)
       LEFT JOIN assets   a ON a.id = e.asset_id
      WHERE ${where.join('\n        AND ')}
      ORDER BY e.id ASC
      LIMIT ${Number(parsed.limit) + 1}`,
    params
  );

  /* THE MAPPING, FROM THE DOWNLOAD. Both lookups built once for the page, not
     once per row, exactly as the exporter does for a spreadsheet. */
  const labels = await exporter.subLabels(rows.map((r) => r.subKey));
  const disciplines = referenceData.categoryDisciplines();
  const categories = exporter.categoryLabels();

  return {
    rows: rows.map((row) => {
      const mapped = exporter.mapRow(row, labels, disciplines, categories);
      /* THE REPORTED LINE, RENAMED TO THIS API'S FIELD NAMES AND NOTHING MORE.
         Every value is the download's; only the keys differ, because an API
         uses snake_case and a spreadsheet uses column headings. */
      return {
        __key: row.id,
        id: row.id,
        date: mapped.date,
        user_id: row.userId,
        artist: mapped.artist,
        client_name: mapped.clientName,
        project_name: mapped.projectName,
        asset_name: mapped.assetName,
        department: mapped.department,
        bid_hours: mapped.bidHours,
        task_hours: mapped.taskHours,
        idle_hours: mapped.idleHours,
        remarks: mapped.remarks,
        non_project: row.category || null,
        project_id: row.projectId || null,
        updated_at: row.updatedAt,
      };
    }),
  };
}

/* ===========================================================================
 * timesheet_days
 *
 * The row is the day; the two hour figures and "is this filed" are the shared
 * rule's.
 */
async function timesheetDays(db, dataset, parsed) {
  const params = [];
  const bind = (value) => { params.push(value); return `$${params.length}`; };
  const where = [];
  if (parsed.filters.user_id) where.push(`d.user_id = ${bind(parsed.filters.user_id)}`);
  if (parsed.filters.status) where.push(`d.status = ${bind(parsed.filters.status)}`);
  if (parsed.updatedSince) where.push(`d.updated_at >= ${bind(parsed.updatedSince)}`);
  if (parsed.from) where.push(`d.work_date >= ${bind(parsed.from)}`);
  if (parsed.to) where.push(`d.work_date <= ${bind(parsed.to)}`);
  if (parsed.after !== undefined) where.push(`d.id > ${bind(parsed.after)}`);

  const { rows } = await db.query(
    `SELECT d.id,
            DATE_FORMAT(d.work_date, '%Y-%m-%d') AS date,
            d.user_id, u.\`name\` AS user_name,
            d.status, d.auto_submitted,
            DATE_FORMAT(d.submitted_at, '%Y-%m-%dT%H:%i:%sZ') AS submitted_at,
            d.decider_email,
            DATE_FORMAT(d.updated_at, '%Y-%m-%dT%H:%i:%sZ') AS updated_at
       FROM timesheet_days d
       JOIN users u ON u.id = d.user_id
      ${where.length ? `WHERE ${where.join('\n        AND ')}` : ''}
      ORDER BY d.id ASC
      LIMIT ${Number(parsed.limit) + 1}`,
    params
  );
  if (!rows.length) return { rows: [] };

  /* THE TWO HOUR FIGURES, PER DAY, FROM THE RULE THE ROUTE CALLS.
   *
   * src/routes/timesheets.js hoursRuleFor() is the one place that composes this
   * for the Timesheet tab, and what it composes is: the studio's required
   * hours, the rule's effective date, the day's MARK, whether a timesheet is
   * owed at all, and the day's LINES WITH THEIR CATEGORY AND SYSTEM MARKER —
   * that last part being load-bearing, because the rule discounts a Leave line
   * the system filed and a SELECT of `hours` alone would make every line look
   * like a person's own.
   *
   * So this calls hoursRule.decide() with the same five inputs, and gets back
   * the same `required` and `logged` the screen shows. What it does NOT do is
   * call the route's helper: that takes a `user` and asks holds() for an
   * exemption permission, and an API client is not a person and holds no
   * permissions. A client reads what the rule says about the DAY; an exemption
   * is a fact about an account.
   *
   * ONE QUERY FOR THE PAGE'S LINES AND ONE FOR ITS MARKS, not one per row:
   * dayStatus.timesheetRequiredOn() is the sync half of the pair, which exists
   * precisely because the week payload shapes seven days from marks already in
   * hand. Same reason here, for up to 5000.
   */
  const dayStatus = require('./day-status');
  const settings = require('./timesheet-settings').current();

  const userIds = [...new Set(rows.map((r) => r.user_id))];
  const sorted = [...new Set(rows.map((r) => r.date))].sort();

  const { rows: entries } = await db.query(
    `SELECT user_id, DATE_FORMAT(entry_date, '%Y-%m-%d') AS day, hours, non_project,
            leave_request_id, system_source
       FROM timesheet_entries
      WHERE user_id IN ($1) AND entry_date IN ($2)`,
    [userIds, sorted]
  ).catch(() => ({ rows: [] }));
  const linesBy = new Map();
  for (const e of entries) {
    const key = `${e.user_id}|${e.day}`;
    if (!linesBy.has(key)) linesBy.set(key, []);
    linesBy.get(key).push({
      hours: e.hours,
      non_project: e.non_project,
      leave_request_id: e.leave_request_id,
      system_source: e.system_source,
    });
  }

  /* statusesFor() takes positional arguments and returns a Map keyed by
     `${userId}|${date}` — read from the module rather than reshaped here. */
  const marks = await dayStatus.statusesFor(db, userIds, sorted[0], sorted[sorted.length - 1])
    .catch(() => new Map());

  for (const row of rows) {
    const key = `${row.user_id}|${row.date}`;
    const mark = marks.get ? (marks.get(key) || null) : null;
    const verdict = hoursRule.decide({
      enabled: true,
      exempt: false,
      requiredHours: settings.maxDayHours,
      effectiveFrom: settings.hoursRuleFrom,
      date: row.date,
      mark,
      timesheetRequired: dayStatus.timesheetRequiredOn(row.date, mark, { settings }),
      entries: linesBy.get(key) || [],
    });
    row.required_hours = hoursRule.toHours(verdict.required);
    row.logged_hours = hoursRule.toHours(verdict.logged);
    /* AND WHETHER IT IS FILED, from the download's own list, so "submitted"
       means one thing across the screen, the spreadsheet and this API. */
    row.is_submitted = exporter.SUBMITTED_STATUSES.includes(row.status);
    row.__key = row.id;
  }
  return { rows };
}

/* ===========================================================================
 * efficiency
 */
async function efficiencyDataset(db, dataset, parsed, { projectIds = null } = {}) {
  const ids = projectIds && projectIds.length
    ? projectIds
    : (await db.query('SELECT id FROM projects')).rows.map((r) => r.id);
  if (!ids.length) return { rows: [] };

  const rows = await efficiencyRows.rowsFor(db, {
    projectIds: ids,
    query: {
      projectId: parsed.filters.project_id,
      clientId: parsed.filters.client_id,
      assigneeId: parsed.filters.assignee_id,
      category: parsed.filters.category,
      scope: parsed.filters.scope,
      from: parsed.from,
      to: parsed.to,
    },
  });

  /* LABELS, AS THE REPORT LABELS THEM — the same reference lists, including
     retired entries, so a category taken out of Settings last month still
     reads by name. */
  const labelFrom = (collection) => new Map(
    referenceData.list(collection, { includeInactive: true }).map((e) => [e.key, e.label])
  );
  const categories = labelFrom('categories');
  const scopes = labelFrom('asset_types');

  const prepared = rows.map((r) => ({
    ...r,
    categoryLabel: categories.get(r.category) || r.category,
    typeLabel: scopes.get(r.type) || r.type,
  }));

  /* THE SPLIT AND THE REASONS ARE src/reports.js's. prepare() decides which
     assets have an efficiency at all and exclusionReason() says why not — the
     same words the Excluded list on the screen shows. */
  const { included, excluded } = reports.prepare(prepared);
  const excludedBy = new Map(excluded.map((e) => [e.id, e.reason]));

  const out = [];
  for (const a of included) {
    /* THE ROW'S PERCENTAGES ARE WORKED OUT FROM THE HOURS THE ROW SHOWS, which
       is the promise src/routes/reports.js makes for its Every Asset tab and
       the reason the operands are rounded first. Copied in behaviour by calling
       the same functions in the same order, not by restating the arithmetic. */
    const manHours = efficiency.round1(a.manHours);
    const round2 = (v) => Math.round(v * 100) / 100;
    const firstPassHours = round2(efficiency.hoursFromSeconds(a.firstPassSeconds));
    const totalHours = round2(efficiency.hoursFromSeconds(a.totalSeconds));
    out.push({
      __key: a.id,
      id: a.id, code: a.code, name: a.name,
      project_id: a.projectId, project_name: a.projectName, client_name: a.clientName,
      assignee_name: a.assigneeName || null,
      category: a.categoryLabel || a.category, scope: a.typeLabel || a.type,
      man_hours: manHours,
      first_pass_hours: firstPassHours,
      total_hours: totalHours,
      first_pass_percent: efficiency.round1(
        efficiency.aggregate([{ manHours, hours: firstPassHours }]).percent
      ),
      total_percent: efficiency.round1(
        efficiency.aggregate([{ manHours, hours: totalHours }]).percent
      ),
      rounds: Number(a.rounds || 0),
      contributors: Number(a.contributors || 0),
      delivered: Boolean(a.delivered),
      finished_at: a.finishedAt ? new Date(a.finishedAt).toISOString() : null,
      excluded_reason: null,
    });
  }
  /* AND THE EXCLUDED ASSETS, IN THE SAME DATASET WITH THEIR REASON, because
     the brief asks for the reasons and because leaving them out would make the
     API's row count disagree with the screen's "N excluded" line for no
     visible cause. Their figures are null rather than zero: an asset with no
     estimate has no efficiency, and 0 would be read as a bad one. */
  for (const row of prepared) {
    const reason = excludedBy.get(row.id);
    if (!reason) continue;
    out.push({
      __key: row.id,
      id: row.id, code: row.code, name: row.name,
      project_id: row.projectId, project_name: row.projectName, client_name: row.clientName,
      assignee_name: row.assigneeName || null,
      category: row.categoryLabel || row.category, scope: row.typeLabel || row.type,
      man_hours: row.manHours === null || row.manHours === undefined ? null : efficiency.round1(row.manHours),
      first_pass_hours: null, total_hours: null,
      first_pass_percent: null, total_percent: null,
      rounds: Number(row.rounds || 0), contributors: Number(row.contributors || 0),
      delivered: Boolean(row.delivered),
      finished_at: row.finishedAt ? new Date(row.finishedAt).toISOString() : null,
      excluded_reason: reason,
    });
  }

  /* KEYSET, IN MEMORY, over the asset id — see the note at the top of this file
     for why this one set is built whole. */
  out.sort((a, b) => (a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)));
  const after = parsed.after;
  const page = (after === undefined ? out : out.filter((r) => r.id > after))
    .slice(0, Number(parsed.limit) + 1);
  return { rows: page };
}

const HANDLERS = {
  timesheetEntries,
  timesheetDays,
  efficiency: efficiencyDataset,
};

module.exports = { HANDLERS, timesheetEntries, timesheetDays, efficiencyDataset };
