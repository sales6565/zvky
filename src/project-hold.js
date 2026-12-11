/* PUTTING A WHOLE PROJECT ON HOLD, AND TAKING IT OFF (Prompt 82 Part A).
 *
 * ===========================================================================
 * WHAT A HOLD DOES, in one place, because it is the kind of feature whose
 * meaning drifts if each route decides a bit of it:
 *
 *   on hold    the flag, the stamp, who did it and why are written; every
 *              RUNNING session on the project's assets is closed through the
 *              existing close mechanism with reason 'project_hold'; a log row
 *              is appended; the project's team is told.
 *   off hold   the flag is cleared and a log row appended. NOTHING IS
 *              RESTARTED — see below.
 *
 * ===========================================================================
 * TAKING IT OFF HOLD RESTARTS NOTHING, which is the decision most likely to be
 * questioned, so it is argued here rather than left to be discovered.
 *
 * A hold closes sessions, and reopening them automatically would mean the
 * studio's clock starts running on four artists' behalf at the moment a
 * production manager presses a button — possibly overnight, possibly while two
 * of them are on leave. The existing precedent is exactly this: a leave pause
 * ('on_leave') is never resumed on anybody's behalf either, and
 * resumeOverdue() deliberately reopens only 'off_hours' sessions, which is the
 * one case where the studio itself stopped the clock and can be sure the person
 * meant to keep going. A project coming off Hold is a decision about the
 * PROJECT; whether a given artist is back at their desk on it is a decision
 * about the artist, and they say so by pressing Resume.
 *
 * ===========================================================================
 * IDEMPOTENT, AND THE UPDATE IS THE LOCK.
 *
 * Both actions take the row's state as a WHERE clause — `AND on_hold = 0` to
 * hold, `AND on_hold = 1` to release — so the second of two simultaneous
 * presses updates nothing and is told the project was already in that state.
 * That is cheaper and more reliable than reading, deciding and writing, which
 * is the shape that lets two requests both read 0 and both write 1 with two log
 * rows and two notifications for one hold. The affected-row count IS the
 * answer, so the sessions and the log and the notices are only written by the
 * press that actually moved the flag.
 */
const db = require('./db');
const { randomUUID: uuid } = require('node:crypto');
const workLog = require('./work-log');
const lifecycle = require('./lifecycle');
const permissions = require('./permissions');
const notifications = require('./notifications');
const settings = require('./project-hold-settings');
const workflow = require('./asset-workflow');

const ACTIONS = { hold: 'hold', unhold: 'unhold' };

/* THE PROJECT, WITH THE COLUMNS THIS MODULE AND ITS CALLERS NEED.
 *
 * Explicit rather than SELECT *, for the reason the hold flag itself needs:
 * isProjectOnHold() reads on_hold, and a caller that forgot to select it would
 * get `undefined` and a project that is quietly never on hold. */
const COLUMNS = 'id, `name`, client_id, owner_id, is_active, closed_at, '
  + 'on_hold, held_at, held_by, hold_reason';

async function byId(conn, projectId) {
  const { rows } = await (conn || db).query(
    `SELECT ${COLUMNS} FROM projects WHERE id = $1`, [projectId]
  );
  return rows[0] || null;
}

/* WHO IS TOLD. The project's four membership lists, through the one shared
 * function that owns them (permissions.projectLeadIds — see its note: nothing
 * outside it reads those tables), plus the people actually holding its assets,
 * who are the ones whose afternoon this changes.
 *
 * THE ACTOR IS NOT FILTERED OUT HERE. notifications.raise() already refuses a
 * notice whose recipient is the actor, so the person who pressed the button
 * does not get told what they just did — and leaving the filter there rather
 * than duplicating it means the two cannot disagree about it. */
async function teamOf(conn, projectId) {
  const leads = await permissions.projectLeadIds(projectId).catch(() => []);
  const { rows } = await (conn || db).query(
    `SELECT DISTINCT assignee_id AS id FROM assets
      WHERE project_id = $1 AND assignee_id IS NOT NULL`,
    [projectId]
  ).catch(() => ({ rows: [] }));
  const ids = new Set([...leads, ...rows.map((r) => r.id)].filter(Boolean));
  return [...ids];
}

/* THE RUNNING SESSIONS A HOLD HAS TO STOP.
 *
 * One query for the whole project rather than workLog.openSession() per asset:
 * a project can hold hundreds of assets and at most a handful have a clock
 * running, so asking per asset is hundreds of round trips to find three rows.
 * The CLOSING is still workLog.close() per asset, which is the point — that
 * function owns what a close means (the working-seconds arithmetic, the
 * one-active-task slot, the stamp) and this module must not restate any of it. */
async function runningAssets(conn, projectId) {
  const { rows } = await conn.query(
    `SELECT DISTINCT w.asset_id AS assetId
       FROM work_sessions w
       JOIN assets a ON a.id = w.asset_id
      WHERE a.project_id = $1 AND w.ended_at IS NULL`,
    [projectId]
  ).catch(() => ({ rows: [] }));
  return rows.map((r) => r.assetId);
}

/* ---------------------------------------------------------------- the actions */

/* PUT IT ON HOLD.
 *
 * `reason` is optional unless the studio's switch says otherwise. The switch is
 * read here as well as at the route, and that is deliberate rather than
 * redundant: this function is the one that writes, so the rule that governs
 * what may be written belongs where the write is. A second caller added later
 * cannot bypass it by forgetting a check.
 */
async function hold(projectId, actorId, { reason = null } = {}) {
  if (!settings.enabled()) {
    return { ok: false, status: 409, code: 'hold_disabled',
      error: 'Project Hold is switched off in Settings.' };
  }
  const clean = reason === null || reason === undefined ? null : String(reason).trim();
  if (settings.requireReason() && !clean) {
    return { ok: false, status: 422, code: 'reason_required', field: 'reason',
      error: 'A reason is required when putting a project on Hold.' };
  }
  if (clean && clean.length > settings.MAX_REASON) {
    return { ok: false, status: 422, code: 'reason_too_long', field: 'reason',
      error: `Keep the reason under ${settings.MAX_REASON} characters.` };
  }

  const conn = await db.connect();
  try {
    await conn.query('BEGIN');
    const project = await byId(conn, projectId);
    if (!project) {
      await conn.query('ROLLBACK');
      return { ok: false, status: 404, error: 'That project does not exist.' };
    }

    /* THE STATE IS THE WHERE CLAUSE — see the header. */
    const { result } = await conn.query(
      `UPDATE projects SET on_hold = 1, held_at = NOW(), held_by = $2, hold_reason = $3
        WHERE id = $1 AND on_hold = 0`,
      [projectId, actorId || null, clean]
    );
    const moved = Number(result && (result.affectedRows ?? result.changedRows)) > 0;
    if (!moved) {
      /* ALREADY ON HOLD. Not an error — the brief asks for idempotence — and
         the caller is told so it can say "it already is" rather than "done". */
      await conn.query('COMMIT');
      return { ok: true, already: true, project: await byId(null, projectId) };
    }

    /* AND THE CLOCKS STOP. Through workLog.close(), inside this transaction, so
       a failure anywhere leaves neither the flag nor the sessions changed. */
    const stopped = [];
    for (const assetId of await runningAssets(conn, projectId)) {
      // eslint-disable-next-line no-await-in-loop
      const closed = await workLog.close(conn, assetId, workLog.REASONS.project_hold);
      if (closed && closed.wasOpen) stopped.push(assetId);
    }

    await conn.query(
      `INSERT INTO project_hold_log (id, project_id, action, user_id, reason)
       VALUES ($1,$2,$3,$4,$5)`,
      [uuid(), projectId, ACTIONS.hold, actorId || null, clean]
    );
    await conn.query('COMMIT');

    /* THE NOTICES AFTER THE COMMIT, never inside it. A notification is not part
       of the hold: if one fails, the project is still on hold and the studio
       still needs to know it worked. Raising them inside the transaction would
       make a notification table problem roll back a production decision. */
    const after = await byId(null, projectId);
    await notify(after, actorId, ACTIONS.hold, clean);
    return { ok: true, project: after, stopped };
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/* TAKE IT OFF HOLD.
 *
 * NOT GATED ON THE SWITCH, and that is the asymmetry the settings module
 * argues: turning the feature off means no NEW holds, and a studio that turned
 * it off while a project was held must still be able to release that project.
 * A switch that could strand work on Hold would be a worse feature than no
 * switch at all.
 */
async function unhold(projectId, actorId, { reason = null } = {}) {
  const clean = reason === null || reason === undefined ? null : String(reason).trim();
  const conn = await db.connect();
  try {
    await conn.query('BEGIN');
    const project = await byId(conn, projectId);
    if (!project) {
      await conn.query('ROLLBACK');
      return { ok: false, status: 404, error: 'That project does not exist.' };
    }
    const { result } = await conn.query(
      `UPDATE projects SET on_hold = 0, held_at = NULL, held_by = NULL, hold_reason = NULL
        WHERE id = $1 AND on_hold = 1`,
      [projectId]
    );
    const moved = Number(result && (result.affectedRows ?? result.changedRows)) > 0;
    if (!moved) {
      await conn.query('COMMIT');
      return { ok: true, already: true, project: await byId(null, projectId) };
    }
    await conn.query(
      `INSERT INTO project_hold_log (id, project_id, action, user_id, reason)
       VALUES ($1,$2,$3,$4,$5)`,
      [uuid(), projectId, ACTIONS.unhold, actorId || null, clean]
    );
    await conn.query('COMMIT');

    /* AND NOTHING IS RESTARTED. There is deliberately no loop here — see the
       header. The absence is the feature, which is why it is commented. */
    const after = await byId(null, projectId);
    await notify(after, actorId, ACTIONS.unhold, clean);
    return { ok: true, project: after };
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/* THE IN-APP NOTICE, through the existing path. Emails follow whatever the
   email rules say about this kind — nothing here decides that, which is the
   point of going through notifications.raise(). */
async function notify(project, actorId, action, reason) {
  if (!project) return;
  const team = await teamOf(null, project.id);
  const held = action === ACTIONS.hold;
  const detail = held
    ? `${project.name} has been put on Hold, so no time can be recorded against it`
      + `${reason ? `: ${reason}` : '.'}`
    : `${project.name} has been taken off Hold. Press Resume or Accept and Start to pick your work `
      + 'back up — nothing was restarted for you.';
  for (const recipientId of team) {
    // eslint-disable-next-line no-await-in-loop
    await notifications.raise(db, {
      recipientId,
      actorId: actorId || null,
      kind: notifications.KINDS.project_hold,
      projectId: project.id,
      detail,
    }).catch(() => { /* one failed notice must not fail the rest */ });
  }
}

/* WHO CANNOT START ANYTHING, BECAUSE EVERY ASSET THEY HOLD IS IN A HELD
 * PROJECT (Prompt 82 Part A).
 *
 * ===========================================================================
 * NOBODY IS CHASED FOR WORK THEY CANNOT START — the brief's rule, and the one
 * effect of a hold that reaches a screen the held project is not on. Without
 * this, a studio that pauses its only live project spends the next morning
 * reading a "People to follow up" list of every artist on it, and sending each
 * of them a nudge email asking why they have not started.
 *
 * ===========================================================================
 * "EVERY ASSET THEY HOLD", AND THE WORD `EVERY` IS THE WHOLE RULE.
 *
 * An artist with work in two projects, one of them paused, is still expected at
 * their desk — they have something to start. So this returns somebody only
 * when they have at least one assigned asset AND all of them are in held
 * projects. A person with NO assets at all is deliberately NOT returned:
 * they are on the follow-up list today for a different reason (nobody has given
 * them anything), and a hold somewhere else in the studio is not an answer to
 * that. Treating "no assets" and "no startable assets" alike would quietly
 * empty the list that exists to catch unstaffed people.
 *
 * ONE QUERY, GROUPED, because both callers ask about everybody at once: the
 * follow-up payload has a few hundred people in hand and the nudge sweep has
 * the whole studio. A per-person call would be the N+1 shape.
 */
async function stalledByHold(conn, userIds = null) {
  const scoped = Array.isArray(userIds) && userIds.length;
  const places = scoped ? userIds.map((_, i) => `$${i + 1}`).join(', ') : null;
  const { rows } = await (conn || db).query(
    `SELECT a.assignee_id AS userId,
            COUNT(*) AS total,
            SUM(CASE WHEN p.on_hold = 1 THEN 1 ELSE 0 END) AS held
       FROM assets a
       JOIN projects p ON p.id = a.project_id
      WHERE a.assignee_id IS NOT NULL
        ${scoped ? `AND a.assignee_id IN (${places})` : ''}
      GROUP BY a.assignee_id`,
    scoped ? userIds : []
  ).catch(() => ({ rows: [] }));
  const out = new Set();
  for (const row of rows) {
    const total = Number(row.total) || 0;
    if (total > 0 && Number(row.held) === total) out.add(String(row.userId));
  }
  return out;
}

/* ------------------------------------------------------------------ reading */

/* THE LOG FOR ONE PROJECT, oldest first, with the actor's name resolved.
   Readable by anybody who can see the project — the brief's rule — so there is
   no permission check here and the route does the visibility one. */
async function logFor(projectId) {
  const { rows } = await db.query(
    `SELECT l.action, l.reason, l.at, l.user_id AS userId, u.\`name\` AS userName
       FROM project_hold_log l
       LEFT JOIN users u ON u.id = l.user_id
      WHERE l.project_id = $1
      ORDER BY l.seq`,
    [projectId]
  ).catch(() => ({ rows: [] }));
  return rows.map((r) => ({
    action: r.action,
    reason: r.reason || null,
    at: r.at ? new Date(r.at).toISOString() : null,
    userId: r.userId || null,
    userName: r.userName || null,
  }));
}

/* EVERY HELD PROJECT THE VIEWER CAN SEE, with what the On Hold tab prints.
 *
 * SCOPED THROUGH visibleProjects(), which is the same function the project
 * picker and every board use — so the tab cannot show somebody a project they
 * could not otherwise reach, and a held project does not become visible by
 * being held. That is also why this filters an already-scoped list rather than
 * querying `WHERE on_hold = 1`: a query of its own would be a second,
 * unscoped definition of who sees what.
 */
async function heldFor(user) {
  const visible = await permissions.visibleProjects(user);
  const held = visible.filter((p) => lifecycle.isProjectOnHold(p));
  if (!held.length) return [];

  const ids = held.map((p) => p.id);
  const places = ids.map((_, i) => `$${i + 1}`).join(', ');
  const { rows: counts } = await db.query(
    `SELECT project_id AS projectId, \`status\`, COUNT(*) AS n
       FROM assets WHERE project_id IN (${places}) GROUP BY project_id, \`status\``,
    ids
  ).catch(() => ({ rows: [] }));
  const { rows: names } = await db.query(
    `SELECT p.id, c.\`name\` AS clientName, u.\`name\` AS heldByName
       FROM projects p
       LEFT JOIN clients c ON c.id = p.client_id
       LEFT JOIN users u ON u.id = p.held_by
      WHERE p.id IN (${places})`,
    ids
  ).catch(() => ({ rows: [] }));
  const nameOf = new Map(names.map((r) => [String(r.id), r]));

  return held.map((p) => {
    const extra = nameOf.get(String(p.id)) || {};
    /* THE STATUSES WITH THEIR STUDIO LABELS, not raw keys.
       
       Labelled HERE rather than on the page, because the label belongs to
       src/asset-workflow.js and every other panel on that screen is given its
       labels the same way — the pipeline rows arrive with theirs. A page-side
       map of status keys to words would be a second copy of the workflow's
       names, free to drift the moment a studio renames a stage.
       
       IN THE WORKFLOW'S OWN ORDER, which is the order the pipeline panel above
       it uses, so a reader scanning both sees the same stages in the same
       sequence rather than two different sorts of the same list. */
    const byStatus = {};
    const counted = new Map();
    for (const row of counts) {
      if (String(row.projectId) !== String(p.id)) continue;
      byStatus[row.status] = Number(row.n);
      counted.set(row.status, Number(row.n));
    }
    const statuses = workflow.STATE_IDS
      .filter((id) => counted.has(id))
      .map((id) => ({ status: id, label: workflow.label(id), count: counted.get(id) }));
    /* AND ANYTHING THE WORKFLOW NO LONGER KNOWS ABOUT, kept rather than
       dropped: a studio that retires a stage still has assets sitting in it,
       and a panel that silently omitted them would under-report what is held. */
    for (const [status, n] of counted) {
      if (!workflow.STATE_IDS.includes(status)) {
        statuses.push({ status, label: status, count: n });
      }
    }
    return {
      id: p.id,
      name: p.name,
      clientId: p.client_id,
      clientName: extra.clientName || null,
      heldAt: p.held_at ? new Date(p.held_at).toISOString() : null,
      heldBy: p.held_by || null,
      heldByName: extra.heldByName || null,
      reason: p.hold_reason || null,
      assetsByStatus: byStatus,
      statuses,
      assetCount: Object.values(byStatus).reduce((a, b) => a + b, 0),
    };
  }).sort((a, b) => String(b.heldAt || '').localeCompare(String(a.heldAt || '')));
}

module.exports = {
  ACTIONS, COLUMNS,
  byId, teamOf, runningAssets, stalledByHold,
  hold, unhold, logFor, heldFor,
};
