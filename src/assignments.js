// Who has held an asset, in order.
//
// The asset's own row answers "who has this now". This module answers "who has
// had this, and what did each of them do with it" — one row per stretch of time
// the asset sat with one person. An episode.
//
// The distinction the studio asked for lives here, and it lives in the data
// rather than in a branch:
//
//   work sent back to the SAME person   the assignee does not change, so the
//   (TL Feedbacks, CD Feedbacks)          episode does not end. Their time keeps
//                                       accumulating across the round, which is
//                                       the rule already agreed.
//
//   reassigned to a DIFFERENT person    the assignee changes, so the episode
//                                       ends and a new one opens. The new
//                                       person records a fresh start stamp when
//                                       they click Accept and Start, because it
//                                       is a different episode with no sessions
//                                       in it yet. The outgoing person's time
//                                       is not discarded — it stays on their
//                                       closed episode, and in the asset's
//                                       lifetime total.
//
// So nothing has to decide "is this a reset or a continuation". The question is
// only ever "did the assignee change", and the totals follow.
//
// Invariant: at most one open episode per asset. open() enforces it by closing
// whatever was open first, in the caller's transaction.

const { v4: uuid } = require('uuid');
// For the one expression that says which stretch-ends are submissions and which
// are holds. See the note in listFor below.
const workLog = require('./work-log');

// The table arrives with a migration step, and a step can fail — on shared
// hosting, usually for want of CREATE. When it has not arrived, assignment
// history is unavailable but assigning, reviewing and delivering all still
// work. Same bargain work-log makes for the stamps.
function unavailable(err) {
  const code = err && err.code;
  return code === 'ER_NO_SUCH_TABLE' || code === 'ER_BAD_FIELD_ERROR';
}

async function available(db) {
  try {
    await db.query('SELECT 1 FROM asset_assignments LIMIT 1');
    return true;
  } catch (err) {
    if (unavailable(err)) return false;
    throw err;
  }
}

// The episode currently open on this asset, or null.
async function current(db, assetId) {
  try {
    const { rows } = await db.query(
      'SELECT * FROM asset_assignments WHERE asset_id = $1 AND ended_at IS NULL ORDER BY seq DESC LIMIT 1',
      [assetId]
    );
    return rows[0] || null;
  } catch (err) {
    if (unavailable(err)) return null;
    throw err;
  }
}

// Close whatever is open on this asset. Idempotent.
async function close(db, assetId, reason, status) {
  try {
    await db.query(
      `UPDATE asset_assignments SET ended_at = NOW(), ended_reason = $1,
              ended_status = COALESCE($2, (SELECT \`status\` FROM (SELECT \`status\` FROM assets WHERE id = $3) x))
        WHERE asset_id = $4 AND ended_at IS NULL`,
      [reason || null, status || null, assetId, assetId]
    );
  } catch (err) {
    if (!unavailable(err)) throw err;
  }
}

// Open a new episode, closing any that was open. Returns its id, or null when
// the table is not there.
//
// `status` is where the asset was when this person got it — not where it is
// about to be moved to. Reassigning out of TL Review records
// 'pending_tl_review' here while the asset moves to 'assigned' for the new
// person, which is what makes the trail read as what happened.
async function open(db, { assetId, userId, assignedById, status, reason }) {
  /* Who held it a moment ago, read before anything is closed.
   *
   * This is the only point at which both sides of a hand-over are known: after
   * close() the outgoing person is in a row that has already ended, and the
   * three routes that call this each know only their own half. Reading it here
   * is what lets one function tell both people. */
  const outgoing = await current(db, assetId).catch(() => null);
  const previousUserId = outgoing ? outgoing.user_id : null;

  if (!userId) {
    await close(db, assetId, reason || 'unassigned', status);
    await notify(db, { assetId, from: previousUserId, to: null, actorId: assignedById });
    return null;
  }
  try {
    await close(db, assetId, reason || 'reassigned', status);
    const id = uuid();
    await db.query(
      `INSERT INTO asset_assignments (id, asset_id, user_id, assigned_by_id, status_at_assignment)
       VALUES ($1,$2,$3,$4,$5)`,
      [id, assetId, userId, assignedById || null, status || 'not_started']
    );
    /* THE IDLE MARK CLEARS ITSELF HERE, in this transaction, for every assign
       path there is.
     *
     * Raised from open() for exactly the reason notify() is raised from open():
     * five routes change who holds an asset — the panel dropdown, bulk assign,
     * reassign, create-with-assignee and the history repair — and all five come
     * through this function, so the sixth somebody adds later is covered
     * without them having to remember. A test asserts there is no other writer
     * of asset_assignments.
     *
     * NOTHING IS BLOCKED BY IT. onAssigned never throws and never refuses: an
     * assignment that failed because a cosmetic mark could not be cleared would
     * be a far worse bug than a stale mark. */
    await require('./day-status').onAssigned(db, userId, assetId);
    await notify(db, { assetId, from: previousUserId, to: userId, actorId: assignedById, reason });
    return id;
  } catch (err) {
    if (unavailable(err)) return null;
    throw err;
  }
}

/* Telling people, in the same transaction as the move that caused it.
 *
 * Every route that changes who holds an asset comes through open(), so raising
 * notifications here rather than at the three call sites means the fourth route
 * somebody adds later is covered without them having to remember. Required
 * lazily to keep the module graph acyclic — notifications knows nothing about
 * assignments, and this way assignments need not know much about it either.
 *
 * Deliberately swallowed on failure: somebody being reassigned and not told is
 * a far smaller problem than a reassignment that refuses to happen because a
 * notification could not be written. */
async function notify(db, { assetId, from, to, actorId, reason }) {
  try {
    await require('./notifications').assignmentChanged(db, { assetId, from, to, actorId, reason });
  } catch (err) {
    console.warn(`[notifications] could not record the assignment change on ${assetId}: ${err.message}`);
  }
}

/* Who is waiting to hear that a piece of work has been handed in.
 *
 * Whoever assigned it, and the submitter's team lead — the answer chosen for
 * this studio. Deduplicated, and the submitter is dropped from their own list:
 * a lead who submits their own work does not need telling that they did.
 *
 * assigned_by_id comes off the OPEN episode rather than the newest, because a
 * reassigned task belongs to whoever assigned it LAST, not to whoever started
 * the chain. It falls back to the asset's creator for rows written before
 * episodes existed.
 *
 * IT LIVES HERE because two channels ask the same question — the submission
 * email and the submission notification — and they must not answer it
 * differently. It was written inside src/email-notifications.js when email was
 * the only one; a copy in src/notifications.js would have been a second
 * definition of "who cares about this", free to drift the day somebody changed
 * one. This module already owns assigned_by_id and the episode it hangs off,
 * which is most of the answer.
 *
 * Never throws: a deployment without asset_assignments falls back to telling
 * the creator, which is worth more than telling nobody, and a failure past
 * that returns an empty list rather than failing the submission that asked. */
async function submissionAudience(db, { assetId, actorId }) {
  const ids = new Set();
  try {
    const { rows } = await db.query(
      `SELECT ass.assigned_by_id AS assignedBy, a.created_by AS createdBy, u.team_lead_id AS teamLead
         FROM assets a
         LEFT JOIN asset_assignments ass
                ON ass.asset_id = a.id AND ass.ended_at IS NULL
         LEFT JOIN users u ON u.id = $2
        WHERE a.id = $1`, [assetId, actorId]);
    const row = rows[0];
    if (!row) return [];
    if (row.assignedBy) ids.add(row.assignedBy);
    else if (row.createdBy) ids.add(row.createdBy);
    if (row.teamLead) ids.add(row.teamLead);
  } catch (err) {
    try {
      const { rows } = await db.query('SELECT created_by AS createdBy FROM assets WHERE id = $1', [assetId]);
      if (rows[0] && rows[0].createdBy) ids.add(rows[0].createdBy);
    } catch { return []; }
  }
  /* ---------------------------------------------------------------------
   * ACTING TEAM LEADS ARE ADDED, AND NOBODY IS REPLACED.
   *
   * The audience above is the reporting line — who assigned it, who created it,
   * and the submitter's own team lead. It has never read project membership,
   * which means a Team Lead NAMED ON THE PROJECT does not get a submission
   * notice today unless they are also one of those three. That is existing
   * behaviour and it is deliberately not changed here: widening it would change
   * who gets mailed for every Team Lead in the studio, which is a different
   * decision from adding a stand-in.
   *
   * So this is strictly additive. Whoever was in the audience before is in it
   * now; the acting leads of the asset's project join them, de-duplicated by
   * the Set, for the same in-app notice and the same email, on exactly the
   * events this function already covers. An acting lead who is also the
   * assigner is one recipient, not two.
   *
   * SWALLOWED ON FAILURE, like the block above it: an unmigrated install has no
   * acting table, and telling three people instead of four is worth more than
   * failing the submission that asked. */
  try {
    const { rows: acting } = await db.query(
      `SELECT patl.user_id AS userId
         FROM project_acting_team_leads patl
         JOIN assets a ON a.project_id = patl.project_id
        WHERE a.id = $1`, [assetId]);
    for (const row of acting) if (row.userId) ids.add(row.userId);
  } catch (err) { /* no table, or no project: the audience above still stands */ }

  /* The submitter is never in their own audience, and a Set is what makes the
     assigner-who-is-also-your-lead one recipient rather than two. */
  ids.delete(actorId);
  return [...ids];
}

// Every episode on a set of assets, oldest first, with the time spent in each
// and what was submitted during it.
//
// The time is per episode, which is the whole point: it is what lets the Assets
// List show the outgoing person's completed round next to the incoming person's
// fresh one. Sessions written before episodes existed have no assignment_id and
// are attributed to the episode that was open when they started, by time.
async function listFor(db, assetIds) {
  if (!assetIds.length) return new Map();
  let rows = [];
  try {
    /* Asked through work-log's helper so this query's submit stamp is the same
       expression as the panel's and the Assets List's.
       
       It has to be. This is the query the Assets List actually reads — the
       other two are the fallback for a deployment with no episodes — so a
       held asset read as submitted HERE regardless of what the other two said.
       Three readers of one idea, which is two more than there should be; the
       expression is shared so they cannot drift again. */
    /* ELAPSED, THROUGH THE SHARED EXPRESSION (Prompt 83).
     *
     * THE SUBQUERY'S seconds WAS THE BUG, and it was half right. It read the
     * cached seconds column for a closed session — COUNTED working time, with
     * the schedule, the breaks and any leave removed — and fell back to a raw
     * TIMESTAMPDIFF for an open one. So a single episode could mix the two
     * measures, and the panel built on it disagreed with the Assets List by
     * exactly one lunch hour per elapsed day.
     *
     * workLog.MEASURE_SQL is now the one expression every reader uses — this,
     * totalsFor(), roundsFor(), My History and the Artist Report — so a figure
     * on one screen cannot mean something different from the same figure on
     * another, at either setting of "Time spent is measured as" (Prompt 85).
     *
     * IT WAS ELAPSED FOR ONE COMMIT, hard-coded here and in the two work-log
     * readers, which fixed this panel's mixing by making the Assets List
     * disagree with Profit & Loss instead — a bigger break, and one the studio
     * costs money from. The measure is not a decision for any single reader.
     *
     * NOTE THE OPEN SESSION. Under the default measure this sums a cached
     * column that is NULL while a session runs, and this query has no JS pass
     * after it to add the live part — so a running episode reads as the time
     * already banked, not including the minutes since the last close. That is
     * the same figure the Assets List shows for the same episode, because
     * totalsFor()'s current_seconds is the same cached column; it is why the
     * two agree, which is the whole point.
     *
     * The comment is HERE rather than inside the template below because that
     * is a template literal: a stray backtick in prose closes the string, which
     * is exactly what the first draft of this did. */
    ({ rows } = await workLog.askStamped(db, (stamp) =>
      `SELECT ass.*, u.\`name\` AS user_name, u.avatar_updated_at AS user_photo_at,
              b.\`name\` AS assigned_by_name,
              COALESCE(t.seconds, 0) AS seconds,
              COALESCE(t.still_open, 0) AS still_open,
              COALESCE(t.rounds, 0) AS work_rounds,
              t.work_started_at, t.work_ended_at,
              /* Projected OUT of the subquery, not merely computed in it —
                 which is where the first attempt at this stopped, leaving the
                 live figure forever nought because its inputs never arrived. */
              t.open_age, t.open_user_id
         FROM asset_assignments ass
         LEFT JOIN users u ON u.id = ass.user_id
         LEFT JOIN users b ON b.id = ass.assigned_by_id
         LEFT JOIN (
           SELECT assignment_id,
                  ${workLog.MEASURE_SQL('')} AS seconds,
                  SUM(ended_at IS NULL) AS still_open,
                  MIN(started_at) AS work_started_at,
                  MAX(${stamp()}) AS work_ended_at,
                  COUNT(DISTINCT round) AS rounds,
                  ${workLog.RECORDED_OPEN_AGE_SQL('')} AS open_age,
                  MIN(CASE WHEN ended_at IS NULL THEN user_id END) AS open_user_id
             FROM work_sessions WHERE assignment_id IS NOT NULL GROUP BY assignment_id
         ) t ON t.assignment_id = ass.id
        WHERE ass.asset_id IN ($1)
        ORDER BY ass.seq`,
    [assetIds]));
  } catch (err) {
    if (!unavailable(err)) throw err;
    console.warn(`[schema] assignment history unavailable (${err.code}) — the Assets List falls back to one row per asset. See /api/health.`);
    return new Map();
  }

  // What each person submitted while they held it: the versions uploaded
  // between the episode opening and closing. Read separately rather than joined
  // so an episode with two submissions is not duplicated into two rows.
  let versions = [];
  try {
    ({ rows: versions } = await db.query(
      `SELECT asset_id, version_number, stage, link, description, uploaded_by, created_at
         FROM asset_versions WHERE asset_id IN ($1) ORDER BY version_number`,
      [assetIds]
    ));
  } catch (err) {
    if (!unavailable(err)) throw err;
  }

  /* Asked once for the whole list, and not at all when the measure already
     includes the running session. */
  const addLive = workLog.measureAddsLive();
  const liveIdx = addLive ? await workLog.liveLeaveIndex(db) : new Map();
  const now = Date.now();

  const byAsset = new Map();
  for (const row of rows) {
    const started = new Date(row.assigned_at).getTime();
    const ended = row.ended_at ? new Date(row.ended_at).getTime() : Infinity;
    // Whose submission this was, decided by who uploaded it rather than by when.
    // Timestamps alone were not enough: DATETIME keeps seconds, and a handover
    // made in the same second as the submission put the outgoing person's work
    // on the incoming person's row. The window still separates two stretches by
    // the SAME person, which is the only case uploaded_by cannot settle.
    const mine = versions.filter((v) => {
      if (v.asset_id !== row.asset_id) return false;
      if (v.uploaded_by !== row.user_id) return false;
      const at = new Date(v.created_at).getTime();
      return at >= started - 1000 && at <= ended;
    });
    const episode = {
      id: row.id,
      assetId: row.asset_id,
      userId: row.user_id,
      userName: row.user_name || 'somebody who no longer has an account',
      userPhotoAt: row.user_photo_at || null,
      assignedById: row.assigned_by_id,
      assignedByName: row.assigned_by_name || null,
      assignedAt: row.assigned_at,
      statusAtAssignment: row.status_at_assignment,
      endedStatus: row.ended_status || null,
      endedAt: row.ended_at,
      endedReason: row.ended_reason,
      active: row.ended_at === null,
      /* THE LIVE FIGURE, WHEN THE MEASURE LEAVES IT OUT (Prompt 85).
         
         Working time sums work_sessions.seconds, which close() writes and
         which is NULL while a session runs — so without this an episode with
         a running clock read as 0 while the Assets List, which does add it,
         read the full hour. "The panel says 0s and the list says 3601s for the
         same asset at the same instant" is what the equality test said, and it
         was true of this query long before the measure became a setting: the
         old expression coalesced to a RAW TIMESTAMPDIFF for the open row,
         which is a different wrong answer rather than no answer. */
      seconds: (Number(row.seconds) || 0)
        + (addLive
          ? workLog.liveSeconds(row.open_age, now, liveIdx.get(row.open_user_id) || [])
          : 0),
      /* The two stamps this stretch of work is measured by. `workOpen` means
         started and not yet handed in — a state, not a clock. A stretch still
         open has no submit stamp: reporting MAX(ended_at) there would hand back
         the end of an earlier closed session in the same episode, which reads
         on screen as "submitted" when nothing has been. */
      workOpen: Number(row.still_open) > 0,
      startedAt: row.work_started_at || null,
      submittedAt: Number(row.still_open) > 0 ? null : (row.work_ended_at || null),
      /* How many rounds are inside this stretch. Sent because the stamps are
         the FIRST start and the LAST submit, and across two rounds those are
         not the ends of one span — an episode with a rework loop can show
         "5h" beside stamps 26 hours apart, and without the count that reads
         as an arithmetic error rather than as two rounds with a review
         between them. */
      rounds: Number(row.work_rounds) || 0,
      submissions: mine.map((v) => ({
        versionNumber: v.version_number, stage: v.stage, link: v.link,
        description: v.description, at: v.created_at,
      })),
    };
    if (!byAsset.has(row.asset_id)) byAsset.set(row.asset_id, []);
    byAsset.get(row.asset_id).push(episode);
  }
  return byAsset;
}

module.exports = { open, close, current, listFor, available, submissionAudience };
