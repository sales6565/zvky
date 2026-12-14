/* THE ONE QUERY BEHIND EVERY EFFICIENCY FIGURE.
 *
 * ===========================================================================
 * WHY THIS FILE EXISTS, which is a Prompt 80 decision worth stating plainly.
 *
 * The maths has always lived in src/efficiency.js and src/reports.js, and the
 * Reports tab's comment makes the promise that matters: "a download that says
 * something different from the screen it was taken from is worse than no
 * download, and the only way to be sure they agree is for there to be one
 * query and one set of filters rather than a copy per format." The screen, the
 * spreadsheet and the PDF already honour that.
 *
 * The Reporting API is a FOURTH consumer, and the first one outside the
 * browser. Prompt 80 requires that its numbers come from "the SAME shared
 * functions the page uses, never re-implemented in SQL for the API" — and the
 * maths functions were shared while the QUERY was not: it sat inline in
 * src/routes/reports.js. Giving the API its own copy of that SELECT would have
 * satisfied the letter of "use the shared functions" while breaking the thing
 * the rule is for: two SELECTs that must agree about outsourced work, held
 * time, round 1, which event means delivered and what "finished" means will
 * eventually disagree, and the first anybody would know is a report to a client
 * that does not match the screen.
 *
 * So the SELECT moved here, unchanged, and both callers ask for it. The route's
 * behaviour is identical — same SQL text, same bindings, same order — and
 * tests/api-parity.test.js compares the API's efficiency rows with the report
 * route's for the same data, which is what would catch any drift this
 * extraction introduced.
 *
 * ===========================================================================
 * WHAT IS AND IS NOT HERE. This gathers rows. It computes nothing: every
 * number a reader sees is produced by src/reports.js (prepare, build,
 * exclusionReason) from src/efficiency.js (aggregate, round1, hoursFromSeconds)
 * over these rows. A caller that wants figures calls those; a caller that wants
 * rows calls this.
 */

/* WHEN THE WORK LANDED, as one expression used in both the SELECT list and the
 * date filters — so "the period this asset belongs to" cannot be one thing in
 * the range and another in the column.
 *
 * Delivery if it got there (assets carry no delivered_at column, so the date
 * comes from the deliver event), otherwise the last submission, which is the
 * bar for being in this report at all. */
const workLog = require('./work-log');

const FINISHED_AT = `COALESCE(
      (SELECT MAX(e.created_at) FROM asset_events e WHERE e.asset_id = a.id AND e.action = 'deliver'),
      (SELECT MAX(v.created_at) FROM asset_versions v WHERE v.asset_id = a.id))`;

/* The filters the Reports tab offers, as data, so a caller does not have to
   know the column names. Every value is bound, never interpolated. */
const FILTERS = [
  ['projectId', 'a.project_id = ?'],
  ['clientId', 'p.client_id = ?'],
  ['assigneeId', 'a.assignee_id = ?'],
  ['category', 'a.category = ?'],
  ['scope', 'a.`type` = ?'],
];

/* One row per asset.
 *
 * The two time numbers come from work_sessions, which records one row per
 * stretch of work with the round it belonged to. `round` is set at start to
 * (submissions so far + 1), so round 1 is everything done before the first
 * submission — the first pass, without having to guess from timestamps.
 *
 * `contributors` counts the people who have held the asset, so a By User row
 * can say how much of its work was somebody else's.
 */
/* A FUNCTION, NOT A CONSTANT (Prompt 85), and the difference is the whole
   point: this SELECT now asks workLog.MEASURE_SQL which expression to use, and
   a module-level template literal would have asked ONCE, at require time,
   freezing the studio's measure at whatever it was when the process booted. A
   Super Admin moving the setting would then change every screen except this
   one, until somebody restarted the server. */
const selectSql = () => `SELECT a.id, a.code, a.\`name\`, a.\`type\`, a.category, a.man_hours AS manHours,
            a.status, a.assignee_id AS assigneeId, u.\`name\` AS assigneeName,
            a.project_id AS projectId, p.\`name\` AS projectName,
            p.client_id AS clientId, c.\`name\` AS clientName,
            ${FINISHED_AT} AS finishedAt,
            (a.status = 'delivered') AS delivered,
            (SELECT COUNT(*) FROM asset_versions v WHERE v.asset_id = a.id) AS rounds,
            /* Is this task out with a freelancer, or was it? The Efficiency
               report excludes it either way — there is no measured time on work
               the studio does not run its clock on — and this is what lets the
               Excluded list say THAT rather than "never submitted", which reads
               as somebody having forgotten. Cancelled assignments do not count:
               taking the work back makes the task the studio's again. */
            EXISTS (SELECT 1 FROM outsource_assignments oa
                     WHERE oa.asset_id = a.id AND oa.status <> 'cancelled') AS outsourced,
            (SELECT COUNT(DISTINCT x.user_id) FROM asset_assignments x WHERE x.asset_id = a.id) AS contributors,
            /* Did a team lead take the Creative Director out of the loop?
             *
             * Read from the event rather than from the status, because status
             * cannot answer it: both routes to Approved for Client end in the
             * same state, which is exactly why the action was made distinct
             * when Send to Client was built. EXISTS rather than a count — a
             * skip can only happen once per asset, since it is only reachable
             * from TL Review and there is no way back into that queue. */
            EXISTS(SELECT 1 FROM asset_events e
                    WHERE e.asset_id = a.id AND e.action = 'tl_send_to_client') AS skippedCd,
            /* THE SHARED MEASURE (Prompt 85). The Efficiency report is one of
               the screens that shows an asset's time, so it cannot have a
               measure of its own — efficiency is time spent against bid hours,
               and two definitions of "spent" are two efficiencies. Every
               session feeding a finished efficiency row is closed, so there is
               no live part missing. */
            COALESCE((SELECT ${workLog.MEASURE_SQL('w.')} FROM work_sessions w
                       WHERE w.asset_id = a.id), 0) AS totalSeconds,
            COALESCE((SELECT ${workLog.MEASURE_SQL('w.')} FROM work_sessions w
                       WHERE w.asset_id = a.id AND w.round = 1), 0) AS firstPassSeconds,
            /* Was any of this asset's time declared as a hold?
             *
             * Time Spent is a SUM over session rows, so a held stretch is
             * already absent from it — nothing has to subtract anything. What
             * this flag buys is honesty about WHICH assets that happened to:
             * two assets showing eight hours mean different things if one of
             * them had a day of holds taken out and the other did not, and a
             * report that cannot say so invites a comparison it cannot support.
             *
             * EXISTS rather than a total, because the held time itself is not
             * recorded anywhere — it is the gap BETWEEN rows, which is exactly
             * why it costs nothing to exclude. */
            EXISTS(SELECT 1 FROM work_sessions w
                    WHERE w.asset_id = a.id AND w.ended_reason = 'held') AS wasHeld
       FROM assets a
       JOIN projects p ON p.id = a.project_id
       LEFT JOIN clients c ON c.id = p.client_id
       LEFT JOIN users u ON u.id = a.assignee_id`;

/* Gather the rows.
 *
 * `projectIds` is the reader's reach and is NOT optional: every caller has
 * one — the screen passes visibleProjects(), the API passes the client's
 * restriction or every project. A caller with an empty reach gets no rows
 * without a query being run, which is also what the route did.
 *
 * `query` is the Reports tab's own filter object (projectId, clientId,
 * assigneeId, category, scope, from, to), taken as a plain object so the API
 * can pass its validated filters and the route can pass req.query.
 *
 * DELIBERATELY NOT CAUGHT, and the route's own comment says why: a missing
 * table used to be swallowed into an empty report, which reports "0 assets, no
 * efficiency" when the truth is "this deployment cannot answer".
 */
async function rowsFor(db, { projectIds = [], query = {} } = {}) {
  const ids = (projectIds || []).filter(Boolean);
  if (!ids.length) return [];

  const where = ['a.project_id IN ($1)'];
  const params = [ids];
  const add = (clause, value) => {
    params.push(value);
    where.push(clause.replace('?', `$${params.length}`));
  };

  for (const [key, clause] of FILTERS) {
    if (query[key]) add(clause, query[key]);
  }

  /* The date range applies to when the work FINISHED, not when the asset was
     created — "how did we do in October" is a question about work that landed
     in October. An asset created in September and delivered in October belongs
     to October. */
  if (query.from) add(`${FINISHED_AT} >= ?`, `${query.from} 00:00:00`);
  if (query.to) add(`${FINISHED_AT} <= ?`, `${query.to} 23:59:59`);

  const { rows } = await db.query(`${selectSql()}\n      WHERE ${where.join(' AND ')}`, params);

  /* TWO FIELDS NORMALISED HERE, AND THIS IS THE WHOLE POINT OF THE FILE.
   *
   * src/reports.js exclusionReason() reads `submitted` and `outsourced`, and
   * neither is a column: the first is "has this been submitted at least once",
   * derived from the round count, and the second is MySQL's 1/0 read as a
   * boolean. The Reports route used to derive both itself, immediately after
   * running this query.
   *
   * WHAT HAPPENED WHEN THEY STAYED THERE: the Reporting API called this
   * function, got rows without `submitted`, and exclusionReason() read
   * undefined as "never submitted" — so every asset the screen included, the
   * API excluded, with a plausible-looking reason. The parity test caught it,
   * which is exactly what that test is for; nothing about either response
   * looked wrong on its own.
   *
   * So the shape a consumer needs comes from the function that gathers it. The
   * LABELS stay with the caller, because resolving a key to the studio's own
   * word is a presentation decision and each screen makes it from its own
   * reference lists. */
  return rows.map((row) => ({
    ...row,
    // An asset is in the report once it has been submitted at least once —
    // before that there is nothing to have been efficient about.
    submitted: Number(row.rounds) > 0,
    // From MySQL as 1 or 0; every consumer reads a boolean.
    outsourced: Boolean(Number(row.outsourced)),
  }));
}

module.exports = { rowsFor, FINISHED_AT, FILTERS, selectSql };
