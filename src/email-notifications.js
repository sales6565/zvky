// The two things the studio gets email about.
//
// A SECOND CHANNEL, NOT A SECOND SYSTEM. The bell, the desktop notification and
// Pending Actions are untouched by this file and know nothing about it. Nothing
// here writes to the `notifications` table, and no new notification kind was
// added — a submission raises an email and only an email, so somebody who turns
// mail off sees exactly the application they saw before.
//
// WHERE EACH ONE IS RAISED FROM, and why they differ:
//
//   assigned    hung off notifications.raise(), which is the choke point every
//               path that changes who holds an asset already funnels through —
//               creating one with an assignee, editing the assignee, bulk
//               assigning, and the hand-over out of review. Four routes today,
//               one hook, and the fifth somebody adds next year is covered
//               without them remembering.
//
//   submitted   raised from the submit route directly, because there is no
//               existing choke point for it and inventing one would have meant
//               adding a notification kind — which would put a new row in
//               everybody's bell, and the bell was to be left alone.
//
// NOTHING HERE CAN FAIL A REQUEST. Every entry point swallows its own errors
// and returns; the send itself is queued and happens after the response has
// gone. An artist whose asset could not be assigned because a mail server was
// unreachable would be a much worse bug than a missing email.

const emailConfig = require('./email-config');
/* THE QUEUE, not the wire.
 *
 * This file used to call mailer.sendWithSavedConfig() directly, which opened an
 * SMTP connection inside the 1.5-second batch window. It now puts the message on
 * a durable queue and returns; src/email-outbox.js sends it, retries it on the
 * studio's existing six-retry schedule, and holds it rather than losing it when
 * the transport is down.
 *
 * NOTHING ELSE IN THIS FILE CHANGED. The batching window, the opt-out lookup,
 * the message builders, the swallow-everything error handling and both entry
 * points are exactly as they were — the two lines below are the whole diff, and
 * they take the same arguments they always did. */
const emailOutbox = require('./email-outbox');
const branding = require('./branding');

/* How long to wait for more assignments to the same person before sending.
 *
 * This is what turns "bulk assign 40 assets to Priya" into one email rather
 * than forty. The window is short because it is not really a delay — the
 * assignments in a bulk operation all happen inside one request, milliseconds
 * apart, so anything above a few hundred milliseconds catches the whole batch;
 * the rest of the window is only insurance against a slow loop.
 *
 * 0 sends immediately, which is what the tests use so they are not waiting on a
 * timer to make an assertion. */
const BATCH_MS = process.env.EMAIL_BATCH_MS === undefined ? 1500 : Number(process.env.EMAIL_BATCH_MS);

/* How long to wait before the one retry below. Long enough for a transaction to
   commit, short enough that nobody notices. */
const RETRY_MS = 250;

/* Pending assignment emails, keyed by recipient.
 *
 * In memory and per process, deliberately. A durable queue would be the right
 * answer for email that must not be lost; this is a courtesy notification whose
 * authoritative copy is already in the bell, and a table plus a worker to drain
 * it is a great deal of machinery to guarantee delivery of "you have been
 * assigned FX-014". A restart mid-window loses an email and nothing else. */
const pending = new Map();

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

/* A due date as somebody reads it, not as MySQL stores it.
 *
 * Kept to the date alone: due_date is a DATE, and dressing it up with a time
 * would invent a precision the studio never entered. */
function readableDate(value) {
  if (!value) return null;
  const at = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(at.getTime())) return null;
  return at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

function readableDateTime(value) {
  if (!value) return null;
  const at = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(at.getTime())) return null;
  return at.toLocaleString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function appName() {
  try { return branding.current().appName || 'ZVKY FORGE'; }
  catch { return 'ZVKY FORGE'; }
}

// --- who may be written to ---------------------------------------------------

/* One recipient, or null if they must not be mailed.
 *
 * The opt-out is enforced HERE, in the lookup, rather than at each call site.
 * A caller that forgets to check would send mail to somebody who asked not to
 * receive it, and there is no way to un-send that; a lookup that cannot return
 * an opted-out person makes the mistake unavailable.
 *
 * A missing email_opt_out column — a deployment mid-upgrade — is read as "not
 * opted out", which matches the column's own default. */
async function recipient(db, userId) {
  if (!userId) return null;
  try {
    const { rows } = await db.query(
      'SELECT id, `name`, email, email_opt_out AS optOut FROM users WHERE id = $1', [userId]);
    const row = rows[0];
    if (!row || !row.email) return null;
    if (row.optOut) return null;
    return { id: row.id, name: row.name || row.email, email: row.email };
  } catch (err) {
    if (err.code === 'ER_BAD_FIELD_ERROR') {
      const { rows } = await db.query('SELECT id, `name`, email FROM users WHERE id = $1', [userId]);
      const row = rows[0];
      return row && row.email ? { id: row.id, name: row.name || row.email, email: row.email } : null;
    }
    return null;
  }
}

/* The task, in the words an email needs. Null if it has gone. */
async function task(db, assetId) {
  const { rows } = await db.query(
    `SELECT a.id, a.\`code\`, a.\`name\`, a.due_date AS dueDate, a.\`status\`,
            p.\`name\` AS projectName, c.\`name\` AS clientName
       FROM assets a
       LEFT JOIN projects p ON p.id = a.project_id
       LEFT JOIN clients  c ON c.id = p.client_id
      WHERE a.id = $1`, [assetId]);
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    code: row.code || '',
    name: row.name || '',
    dueDate: row.dueDate || null,
    projectName: row.projectName || '',
    clientName: row.clientName || '',
  };
}

const personName = async (db, id) => {
  if (!id) return null;
  try {
    const { rows } = await db.query('SELECT `name`, email FROM users WHERE id = $1', [id]);
    return rows[0] ? (rows[0].name || rows[0].email) : null;
  } catch { return null; }
};

/* A task's one-line title: "FX-014 — Dragon idle loop". */
const title = (t) => [t.code, t.name].filter(Boolean).join(' — ') || 'a task';

// --- the shell every message shares ------------------------------------------

/* Plain text and HTML, both, always.
 *
 * The text part is not a fallback nobody sees: it is what a phone notification
 * preview shows, what a screen reader reads, and what survives a client that
 * strips HTML. Writing it as an afterthought is how emails end up previewing as
 * "View this email in your browser".
 *
 * The HTML is inline-styled and table-free by choice. Every real email client
 * strips <style> blocks, so a stylesheet would render as nothing; and a layout
 * table for two paragraphs and a list is machinery this does not need. */
function shell({ heading, lead, rows, footer }) {
  const detail = rows.filter((r) => r.value);
  const text = [
    heading,
    '',
    lead,
    '',
    ...detail.map((r) => `${r.label}: ${r.value}`),
    '',
    footer,
  ].join('\n');

  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;`
    + `font-size:15px;line-height:1.55;color:#1c1e21;max-width:560px;">`
    + `<p style="margin:0 0 4px;font-size:17px;font-weight:600;">${escapeHtml(heading)}</p>`
    + `<p style="margin:0 0 18px;">${escapeHtml(lead)}</p>`
    + `<table style="border-collapse:collapse;margin:0 0 18px;">`
    + detail.map((r) => `<tr>`
      + `<td style="padding:3px 16px 3px 0;color:#6b7280;vertical-align:top;white-space:nowrap;">${escapeHtml(r.label)}</td>`
      + `<td style="padding:3px 0;font-weight:500;">${escapeHtml(r.value)}</td></tr>`).join('')
    + `</table>`
    + `<p style="margin:0;color:#6b7280;font-size:12.5px;border-top:1px solid #e5e7eb;padding-top:12px;">`
    + `${escapeHtml(footer)}</p></div>`;

  return { text, html };
}

/* The same closing line on both messages.
 *
 * It names the opt-out, because an email nobody can turn off is one people
 * filter to spam — which loses the ones that mattered too. */
const footerLine = () =>
  `Sent by ${appName()}. To stop receiving these, open your Profile and switch off email notifications.`;

// --- 1. a task was assigned ---------------------------------------------------

function assignedMessage({ tasks, assignedBy }) {
  const by = assignedBy ? `${assignedBy} assigned` : 'You have been assigned';
  const many = tasks.length > 1;

  if (!many) {
    const t = tasks[0];
    return {
      subject: `Assigned to you: ${title(t)}`,
      ...shell({
        heading: 'A task has been assigned to you',
        lead: assignedBy ? `${assignedBy} assigned you ${title(t)}.` : `You have been assigned ${title(t)}.`,
        rows: [
          { label: 'Task', value: title(t) },
          { label: 'Project', value: [t.clientName, t.projectName].filter(Boolean).join(' · ') },
          { label: 'Due', value: readableDate(t.dueDate) },
          { label: 'Assigned by', value: assignedBy },
        ],
        footer: footerLine(),
      }),
    };
  }

  /* The digest. One bulk assign is one email, because forty separate ones for
     one action is the thing that makes people switch email off entirely. */
  const lines = tasks.map((t) => {
    const due = readableDate(t.dueDate);
    return `• ${title(t)}${due ? ` (due ${due})` : ''}`;
  });
  const text = [
    `${tasks.length} tasks have been assigned to you`,
    '',
    assignedBy ? `${assignedBy} assigned you ${tasks.length} tasks.` : `You have been assigned ${tasks.length} tasks.`,
    '',
    ...lines,
    '',
    footerLine(),
  ].join('\n');
  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;`
    + `font-size:15px;line-height:1.55;color:#1c1e21;max-width:560px;">`
    + `<p style="margin:0 0 4px;font-size:17px;font-weight:600;">${tasks.length} tasks have been assigned to you</p>`
    + `<p style="margin:0 0 14px;">${escapeHtml(by === 'You have been assigned'
      ? `You have been assigned ${tasks.length} tasks.` : `${assignedBy} assigned you ${tasks.length} tasks.`)}</p>`
    + `<ul style="margin:0 0 18px;padding-left:20px;">`
    + tasks.map((t) => {
      const due = readableDate(t.dueDate);
      return `<li style="margin-bottom:5px;">${escapeHtml(title(t))}`
        + (due ? ` <span style="color:#6b7280;">— due ${escapeHtml(due)}</span>` : '') + `</li>`;
    }).join('')
    + `</ul>`
    + `<p style="margin:0;color:#6b7280;font-size:12.5px;border-top:1px solid #e5e7eb;padding-top:12px;">`
    + `${escapeHtml(footerLine())}</p></div>`;

  return { subject: `${tasks.length} tasks assigned to you`, text, html };
}

/* Queue an assignment email, and flush after the window.
 *
 * Called from notifications.raise(). Returns immediately; the send happens on a
 * timer, off the request. */
function queueAssignment({ recipientId, actorId, assetId }) {
  if (!recipientId || recipientId === actorId || !assetId) return;
  if (!emailConfig.isUsable()) return;   // cheap: no DB work when email is off

  const key = recipientId;
  const entry = pending.get(key) || { recipientId, actorId, assetIds: [], timer: null, attempt: 0 };
  entry.actorId = entry.actorId || actorId;
  if (!entry.assetIds.includes(assetId)) entry.assetIds.push(assetId);
  pending.set(key, entry);

  if (BATCH_MS <= 0) { flushOne(key); return; }
  if (!entry.timer) {
    entry.timer = setTimeout(() => { flushOne(key); }, BATCH_MS);
    /* unref so a pending email cannot keep a process alive — it matters for the
       test runner, and for a worker being shut down for a deploy. */
    if (entry.timer.unref) entry.timer.unref();
  }
}

/* THE POOL, NOT THE CALLER'S CONNECTION.
 *
 * queueAssignment is called from inside the transaction that performs the
 * assignment, and this runs on a timer some time after that transaction has
 * committed — or rolled back. Holding its connection would mean querying a
 * connection that has been returned to the pool and handed to somebody else,
 * which is the kind of bug that shows up as one request seeing another's data.
 * The pool is asked for a fresh one here instead, and required lazily so this
 * module stays loadable without a database (the template tests do that). */
async function flushOne(key) {
  const db = require('./db');
  const entry = pending.get(key);
  if (!entry) return;
  pending.delete(key);
  if (entry.timer) clearTimeout(entry.timer);

  try {
    const to = await recipient(db, entry.recipientId);
    /* Said out loud, both of them.
     *
     * These are the two ways a queued email disappears without anything going
     * wrong, and a silent return makes "nobody is getting mail" impossible to
     * diagnose from the outside — the administrator sees a configured screen, a
     * green state and an empty inbox. Logged at info rather than warn for the
     * opt-out, which is somebody's choice working correctly. */
    if (!to) {
      console.log(`[email] no assignment notice for ${entry.recipientId}: no address, or opted out`);
      return;
    }
    const found = [];
    for (const id of entry.assetIds) {
      const t = await task(db, id);
      if (t) found.push(t);
    }
    if (!found.length) {
      /* THE COMMIT RACE, and the one place it can appear.
       *
       * queueAssignment is called from inside the transaction that writes the
       * assignment — and, when the asset is being CREATED, from inside the one
       * that writes the asset itself. This flush reads through the pool, on a
       * different connection, which cannot see either until that transaction
       * commits. Lose the race and the task "does not exist", so the email is
       * dropped for a row that is about to be perfectly real.
       *
       * The batching window normally hides this, which is worse than it
       * sounding: it means the failure depends on how long a transaction took,
       * so it would appear as email that works in testing and goes missing
       * under load. One retry, once, a moment later, removes the timing
       * dependence rather than widening the window and hoping.
       *
       * Bounded at one. If the task is still unreadable after that it has
       * genuinely gone — a rolled-back transaction, or an asset deleted in the
       * meantime — and in both cases NOT sending is the right answer. */
      if (entry.attempt === 0) {
        entry.attempt = 1;
        entry.timer = null;
        pending.set(key, entry);
        const retry = setTimeout(() => { flushOne(key); }, RETRY_MS);
        if (retry.unref) retry.unref();
        entry.timer = retry;
        return;
      }
      console.warn(`[email] dropped an assignment notice to ${to.email}: `
        + `none of ${entry.assetIds.length} task(s) could be read back`);
      return;
    }
    const assignedBy = await personName(db, entry.actorId);
    const message = assignedMessage({ tasks: found, assignedBy });
    await emailOutbox.enqueue(db, { to: to.email, recipientId: to.id, ...message });
  } catch (err) {
    console.warn(`[email] assignment notice to ${entry.recipientId} failed: ${err.message}`);
  }
}

/* Send anything still waiting. For the tests, and for a clean shutdown. */
async function flushAll() {
  for (const key of [...pending.keys()]) await flushOne(key);
}

// --- 2. a task was submitted --------------------------------------------------

function submittedMessage({ task: t, completedBy, at }) {
  return {
    subject: `Submitted: ${title(t)}`,
    ...shell({
      heading: 'A task has been submitted for review',
      lead: `${completedBy || 'Somebody'} has submitted ${title(t)}.`,
      rows: [
        { label: 'Task', value: title(t) },
        { label: 'Project', value: [t.clientName, t.projectName].filter(Boolean).join(' · ') },
        { label: 'Submitted by', value: completedBy },
        { label: 'Submitted', value: readableDateTime(at || new Date()) },
      ],
      footer: footerLine(),
    }),
  };
}

/* Who hears that a task is done.
 *
 * Whoever assigned it, and the submitter's team lead. The rule USED TO BE
 * spelled out here, when email was the only channel that asked. The bell asks
 * the same question now, and two copies of "who cares about this" is one copy
 * too many — the day somebody adds the reviewer, or drops the creator
 * fallback, only one of them would have got it. So the definition moved to
 * src/assignments.js, which already owns assigned_by_id and the episode it
 * hangs off, and both channels read it from there.
 *
 * Kept as a named export because that is what this module's API is; it is the
 * same list, not a second opinion about it. */
const submissionRecipients = (db, opts) => require('./assignments').submissionAudience(db, opts);

/* Raise the completion email. Never throws, never awaited by the route. */
async function taskSubmitted(db, { assetId, actorId, at, recipientIds }) {
  try {
    if (!emailConfig.isUsable()) return;
    const t = await task(db, assetId);
    if (!t) return;
    const completedBy = await personName(db, actorId);
    /* The caller may have worked the audience out already — the submit route
       does, because the bell needs the same list a moment earlier. Taking it
       saves a query and, more to the point, guarantees the two channels tell
       the SAME people about one submission rather than asking twice and
       getting two answers if anything moved in between. Asked here when
       nobody hands one over, so this function still stands on its own. */
    const ids = recipientIds || await submissionRecipients(db, { assetId, actorId });
    for (const id of ids) {
      const to = await recipient(db, id);
      if (!to) continue;                    // no address, or opted out
      const message = submittedMessage({ task: t, completedBy, at });
      await emailOutbox.enqueue(db, { to: to.email, recipientId: to.id, ...message });
    }
  } catch (err) {
    console.warn(`[email] submission notice for ${assetId} failed: ${err.message}`);
  }
}

/* --- 3. a lead nudged somebody ------------------------------------------------
 *
 * THE THIRD THING THE STUDIO GETS EMAIL ABOUT, and the first one a person
 * chooses to send rather than a side effect of work moving.
 *
 * THE SENTENCE IS NOT WRITTEN HERE. src/reminders.js composes it once and hands
 * it in, because the same words go into the in-app notice, this email and the
 * history row — and three copies of one sentence is three places for the date
 * inside it to come out formatted differently.
 *
 * THE OPT-OUT AND THE MISSING ADDRESS ARE ONE GATE, recipient() above, which is
 * where every other email in this file is gated. A reminder is a courtesy
 * notice like the other two, so somebody who switched email notifications off in
 * their Profile is not mailed one — their bell still rings, which is the channel
 * they did not switch off.
 *
 * RETURNS, UNLIKE ITS TWO NEIGHBOURS, and that is the one structural difference.
 * queueAssignment and taskSubmitted are fire-and-forget; a reminder is an action
 * somebody took and is waiting on, and the row that records it has to say which
 * channels actually carried it. So this reports rather than swallowing — but it
 * still never throws, because a mail queue must not fail the click.
 */
async function reminder(db, { recipientId, kind, subjectDate, sentence, origin }) {
  try {
    if (!emailConfig.isUsable()) {
      return { queued: false, reason: 'email_off' };
    }
    const to = await recipient(db, recipientId);
    if (!to) return { queued: false, reason: 'no_mailable_address' };
    const message = reminderMessage({ kind, subjectDate, sentence, origin });
    const result = await emailOutbox.enqueue(db, { to: to.email, recipientId: to.id, ...message });
    return result && result.ok
      ? { queued: true, reason: null, id: result.id }
      : { queued: false, reason: (result && result.error) || 'not_queued' };
  } catch (err) {
    console.warn(`[email] reminder for ${recipientId} failed: ${err.message}`);
    return { queued: false, reason: 'error' };
  }
}

/* THE OFFICE FILE SERVER: a deletion request, and its answer.
 *
 * Email as well as in-app because of what the request is: a file somebody
 * wants gone, which somebody else has to walk over to a machine and delete.
 * That is not a bell notification, it is a job, and it can wait a day in a bell
 * without anybody noticing. In-app is always raised; this half is the switch an
 * admin can turn off in Settings → Server.
 *
 * NO PATH IS A SECRET HERE but no CONTENT is included either: the mail names the
 * path, the reason and who asked, and nothing from inside the file. Nothing is
 * attached — there is no file on this server to attach.
 */
async function deletionRequested(db, { recipients, actor, path: target, type, reason, requestId, origin }) {
  try {
    if (!emailConfig.isUsable()) return { queued: 0, reason: 'email_off' };
    let queued = 0;
    for (const person of recipients || []) {
      if (!person || !person.id || (actor && person.id === actor.id)) continue;
      const to = await recipient(db, person.id);
      if (!to) continue;
      const message = deletionRequestedMessage({ actor, path: target, type, reason, origin });
      const result = await emailOutbox.enqueue(db, { to: to.email, recipientId: to.id, ...message });
      if (result && result.ok) queued += 1;
    }
    return { queued, reason: null, requestId };
  } catch (err) {
    console.warn(`[email] deletion request mail failed: ${err.message}`);
    return { queued: 0, reason: 'error' };
  }
}

async function deletionResolved(db, { requesterId, actor, path: target, status, note, origin }) {
  try {
    if (!emailConfig.isUsable()) return { queued: false, reason: 'email_off' };
    const to = await recipient(db, requesterId);
    if (!to) return { queued: false, reason: 'no_mailable_address' };
    const result = await emailOutbox.enqueue(db, { to: to.email, recipientId: to.id, ...deletionResolvedMessage({ actor, path: target, status, note, origin }) });
    return result && result.ok ? { queued: true, id: result.id } : { queued: false, reason: (result && result.error) || 'not_queued' };
  } catch (err) {
    console.warn(`[email] deletion resolution mail failed: ${err.message}`);
    return { queued: false, reason: 'error' };
  }
}

/* ---------------------------------------------------------------------------
 * VACATIONS.
 *
 * TWO DIRECTIONS AND THEREFORE TWO FUNCTIONS, the same split deletionRequested
 * and deletionResolved already make: a booking travels UP to the leads who have
 * to plan around it, and a decision travels BACK to the person who asked.
 *
 * THE PERSON IS NEVER MAILED ABOUT THEIR OWN ACTION, and it is enforced twice
 * on purpose: `recipients` excludes the actor here, exactly as the deletion
 * mail does, and src/notifications.js's raise() refuses recipientId === actorId
 * for the in-app half. Either one alone would be a rule somebody could delete
 * without a test noticing; both means the mutation that removes one is caught
 * by the other and by its own test.
 *
 * THE SWITCH IS THE CALLER'S TO READ. Settings → Leave has its own email
 * toggle, and it is checked at the call site rather than in here, so that this
 * function has one job and the switch has one reading. isUsable() below is the
 * different question of whether the studio has a mail server at all.
 *
 * A FAILURE NEVER FAILS THE REQUEST. Every path returns a reason instead of
 * throwing, which is what the whole of this file already does and what the
 * brief asks for in as many words.
 */
async function vacationSubmitted(db, { recipients, actor, person, request, action, origin }) {
  try {
    if (!emailConfig.isUsable()) return { queued: 0, reason: 'email_off' };
    let queued = 0;
    const seen = new Set();
    for (const to of recipients || []) {
      if (!to || !to.id) continue;
      /* THE ACTOR IS SKIPPED, and so is a duplicate: a lead who is also an
         approver appears in both lists and must not be mailed twice. */
      if (actor && to.id === actor.id) continue;
      if (seen.has(to.id)) continue;
      seen.add(to.id);
      const address = await recipient(db, to.id);
      if (!address) continue;
      const result = await emailOutbox.enqueue(db, {
        recipientId: address.id,
        to: address.email,
        ...vacationSubmittedMessage({ actor, person, request, action, origin }),
      });
      if (result && result.ok) queued += 1;
    }
    return { queued, reason: null };
  } catch (err) {
    console.warn(`[email] vacation mail failed: ${err.message}`);
    return { queued: 0, reason: 'error' };
  }
}

async function vacationDecided(db, { recipientId, actor, request, approved, note, origin }) {
  try {
    if (!emailConfig.isUsable()) return { queued: false, reason: 'email_off' };
    if (actor && actor.id === recipientId) return { queued: false, reason: 'own_action' };
    const address = await recipient(db, recipientId);
    if (!address) return { queued: false, reason: 'no_mailable_address' };
    const result = await emailOutbox.enqueue(db, {
      recipientId: address.id,
      to: address.email,
      ...vacationDecidedMessage({ actor, request, approved, note, origin }),
    });
    return result && result.ok ? { queued: true, id: result.id } : { queued: false, reason: (result && result.error) || 'not_queued' };
  } catch (err) {
    console.warn(`[email] vacation decision mail failed: ${err.message}`);
    return { queued: false, reason: 'error' };
  }
}

const VACATION_HEADINGS = {
  submitted: 'Somebody booked a vacation',
  pending: 'A vacation is waiting for approval',
  cancelled: 'A vacation was cancelled',
  ended_early: 'A vacation was ended early',
};

function vacationSubmittedMessage({ actor, person, request, action, origin }) {
  const name = appName();
  const who = (person && person.name) || 'Somebody';
  const heading = VACATION_HEADINGS[action] || VACATION_HEADINGS.submitted;
  const lead = action === 'pending'
    ? `${who} has asked for time off. It changes nobody’s hours until it is approved.`
    : (action === 'cancelled'
      ? `${who} cancelled their vacation. Those days count as ordinary working days again.`
      : (action === 'ended_early'
        ? `${who} came back early. The remaining days have been cleared.`
        : `${who} will be away. Their hours are excluded for those days and they are off the `
          + 'follow-up lists while they are gone.'));
  return {
    subject: `${name}: ${who} — ${action === 'pending' ? 'vacation to approve' : 'vacation'}`,
    ...shell({
      heading,
      lead,
      rows: [
        { label: 'Who', value: who },
        { label: 'Dates', value: request && request.label },
        { label: 'Note', value: (request && request.note) || '' },
        { label: 'Booked by', value: (actor && actor.name) || '' },
      ],
      footer: origin ? `${origin}` : null,
    }),
  };
}

function vacationDecidedMessage({ actor, request, approved, note, origin }) {
  const name = appName();
  return {
    subject: `${name}: your vacation was ${approved ? 'approved' : 'not approved'}`,
    ...shell({
      heading: approved ? 'Your vacation was approved' : 'Your vacation was not approved',
      lead: approved
        ? 'Those days are now excluded from your hours and you will not be asked for a timesheet '
          + 'on a full day.'
        : 'Nothing has changed about your hours. Speak to whoever decided it if you need to.',
      rows: [
        { label: 'Dates', value: request && request.label },
        { label: 'Decided by', value: (actor && actor.name) || '' },
        { label: 'Note', value: note || '' },
      ],
      footer: origin ? `${origin}` : null,
    }),
  };
}

function deletionRequestedMessage({ actor, path: target, type, reason, origin }) {
  const name = appName();
  return {
    subject: `${name}: deletion requested on the office file server`,
    ...shell({
      heading: 'Somebody asked for a file to be deleted',
      lead: `${(actor && actor.name) || 'Somebody'} asked for a ${type === 'folder' ? 'folder' : 'file'} on the office `
        + 'file server to be deleted. Nothing has been deleted — this is a request.',
      rows: [
        { label: type === 'folder' ? 'Folder' : 'File', value: target },
        { label: 'Reason', value: reason },
        { label: 'Asked by', value: (actor && actor.name) || null },
        { label: 'Open', value: origin ? String(origin) : null },
      ],
      footer: footerLine(),
    }),
  };
}

function deletionResolvedMessage({ actor, path: target, status, note, origin }) {
  const name = appName();
  const done = status === 'done';
  return {
    subject: done
      ? `${name}: your deletion request was carried out`
      : `${name}: your deletion request was declined`,
    ...shell({
      heading: done ? 'The file was removed on the office server' : 'Your deletion request was declined',
      lead: done
        ? `${(actor && actor.name) || 'An admin'} removed it on the office server itself.`
        : `${(actor && actor.name) || 'An admin'} decided not to delete it.`,
      rows: [
        { label: 'Path', value: target },
        { label: 'Note', value: note || null },
        { label: 'Open', value: origin ? String(origin) : null },
      ],
      footer: footerLine(),
    }),
  };
}

/* The two reminder messages.
 *
 * ONE SHELL, TWO SUBJECTS, and the body's first line is the sentence that was
 * already composed. The link is the application's own origin, taken from the
 * request that sent the reminder — there is no configured public URL in this
 * deployment and this single-page application has no route for a date, so a
 * "/timesheet?date=" link would land on the dashboard and look broken. The
 * exact day is named in the words instead, which is what somebody actually
 * needs in order to act.
 */
function reminderMessage({ kind, subjectDate, sentence, origin }) {
  const name = appName();
  const start = kind === 'start';
  const link = origin ? String(origin) : null;
  return {
    subject: start ? `${name}: you have not started work today`
      : `${name}: your timesheet for ${subjectDate} is missing`,
    ...shell({
      heading: start ? 'A reminder to start your day' : 'A reminder to fill your timesheet',
      lead: sentence,
      rows: [
        { label: start ? 'Day' : 'Timesheet for', value: subjectDate },
        { label: 'Open', value: link },
      ],
      footer: footerLine(),
    }),
  };
}

/* The message the Test button sends.
 *
 * Deliberately says what it proves and what it does not: a delivered test says
 * the server accepted the credentials and the route out is open, and says
 * nothing about whether the two real emails are switched on. */
function testMessage({ to, byName }) {
  const name = appName();
  return {
    to,
    subject: `${name}: test email`,
    ...shell({
      heading: 'Email is working',
      lead: `This is a test message from ${name}. If you are reading it, the mail server accepted the `
        + 'settings on that screen and this host can reach it.',
      rows: [
        { label: 'Sent', value: readableDateTime(new Date()) },
        { label: 'Requested by', value: byName },
      ],
      footer: 'Nothing else was sent. Task notifications go out only when the master switch on the '
        + 'Email Configuration screen is on.',
    }),
  };
}

module.exports = {
  queueAssignment, flushAll, taskSubmitted, testMessage, reminder,
  deletionRequested, deletionResolved, deletionRequestedMessage, deletionResolvedMessage,
  vacationSubmitted, vacationDecided, vacationSubmittedMessage, vacationDecidedMessage,
  // exported for the tests, which assert on the rendered strings
  assignedMessage, submittedMessage, reminderMessage, submissionRecipients, recipient, BATCH_MS,
};
