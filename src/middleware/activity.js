// Records every state-changing request that succeeded.
//
// Why a middleware rather than a record() call in each route: there are
// sixty-six state-changing endpoints today. Wiring each by hand gives a log
// that is complete on the day it ships and quietly wrong from the first
// endpoint added afterwards — and nothing fails when that happens. The hole is
// invisible, and the log goes on being trusted. Here, coverage is a property of
// the mount rather than of anybody's diligence.
//
// The routes still say more where more is worth saying: req.activity(...)
// replaces the generic entry with a description and before/after values. That
// is enrichment on top of guaranteed coverage, which is the right way round.
//
// Three deliberate exclusions, none of them a state change worth a line:
//
//   reads               a GET or a HEAD that hands back a screen's own data.
//                       Point 1 of the brief, and the reason the log stays
//                       legible — page views would bury the actions. See the
//                       one exception below, which is a GET that hands over a
//                       FILE.
//   4xx and 5xx         nothing happened. A refused request is not an action,
//                       and logging every failed validation would make the
//                       page mostly noise about typos.
//   the log's own reads reading /api/activity is a GET of a screen's own data,
//                       so it is excluded by the rule above; naming it here
//                       says it is on purpose, because a log that records
//                       being read fills itself up. Downloading the log as a
//                       file is a different act and IS recorded — one line per
//                       export, which is not the same thing at all.
//
// ===========================================================================
// THE ONE KIND OF READ THAT IS AN ACTION: A DOWNLOAD.
//
// Somebody taking the whole studio's hours away as a spreadsheet has done
// something, and "who downloaded this, and for which period?" is exactly the
// question an audit trail exists to answer. Every export route in this
// application knew that: src/routes/timesheet-export.js builds a full
// req.activity() record under a comment reading "AUDIT-LOGGED ON THE WAY OUT",
// and src/routes/reports.js and src/routes/idle.js gave up and wrote
// `console.log(`${req.user.email} downloaded ...`)` to stdout instead. None of
// the three produced a row, because all three are GETs and this middleware
// dropped every GET. The timesheet download has never been on the record, on
// any deployment, since the day it shipped.
//
// WHY THE RULE IS THE RESPONSE AND NOT A FLAG ON THE ROUTE. The obvious fix is
// an opt-in — req.activityForce(), or an allowlist of paths beside IGNORE —
// and it is the wrong shape for exactly the reason this middleware exists at
// all (see the top of this file): coverage that depends on each route
// remembering to ask is complete on the day it ships and quietly wrong from
// the first export added afterwards, and nothing fails when that happens.
//
// So the question asked here is a property of the RESPONSE: did this request
// hand over a file? `Content-Disposition: attachment` is how a route says so,
// and it is the same header the browser acts on — a download that reaches
// somebody's Downloads folder cannot avoid setting it. It is readable here
// because `finish` fires after the headers are on the socket but while the
// response object still holds them, and it is readable however the route set
// it: setHeader(), res.set({...}) and writeHead(status, {...}) all land in the
// same place. tests/activity-downloads.test.js pins all three, because that
// last one is a Node implementation detail this rule leans on.
//
// WHAT THIS MEANS FOR A NEW EXPORT. Nothing: it is recorded the moment it
// sets the header, with a generic entry naming the path. A route that wants
// the period and the row count in the record enriches with req.activity() as
// src/routes/timesheet-export.js does; one that wants to stay out of the log
// says req.activitySkip(), as the two blank CSV templates would if they were
// not already in IGNORE below.
//
// AND PROMPT 74 SHOWS WHAT THE ALTERNATIVE COST. The backup download is
// `POST /api/backups/:id/download` — a POST for a read, chosen so that the
// one download in this application nobody could afford to lose would be
// logged. That workaround is no longer the only way to be audited; it is left
// alone because changing a route's method is a page change for no gain.
const activity = require('../activity');
const db = require('../db');

const CHANGES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function handedOverAFile(req, res) {
  /* GET ONLY. A HEAD of a download sends the headers and no bytes, so nothing
     left the building — and a browser issues one to read a Content-Length. */
  if (req.method !== 'GET') return false;
  /* THE STRING RULE IS activity.isAttachment(), beside moduleOf() and
     describe(), so it can be tested without a response object — and it reads
     an array of header values as well as a single one. What is decided here is
     only where to read the header from. */
  return activity.isAttachment(res.getHeader('Content-Disposition'));
}

/* Requests that change something but are not worth a person's attention.
 *
 * Marking a notification read is a state change, and logging it would put a
 * line in the studio's activity record every time somebody glanced at the bell.
 * That is the difference between a log of what people DID and a log of what
 * their browser did, and the second one is unreadable. */
const IGNORE = [
  /^\/api\/notifications\/[^/]*\/?read/,
  /^\/api\/notifications\/read-all/,
  /^\/api\/auth\/tour-seen/,
  /* Chat message traffic, and it is here as well as at the routes for the same
     reason the whole middleware exists: the routes call req.activitySkip(), and
     an exclusion that depends on every future route remembering to is one that
     is correct on the day it ships and quietly wrong afterwards. This is the
     latch that does not depend on anybody's diligence.
     
     Not because it would leak the words — the middleware never sees a request
     body, so it could not — but because a line per message would record who
     talked to whom and how often, which is most of what a message log is for.
     Chat is private between its participants; see the header of
     src/routes/chat.js for the whole of that decision.
     
     Group ADMINISTRATION is deliberately not matched here. Creating a group,
     renaming it and changing who is in it are administrative facts about a
     studio object, and they stay in the log. */
  /^\/api\/chat\/[^/]+\/messages/,
  /^\/api\/chat\/[^/]+\/read\b/,
  /^\/api\/chat\/[^/]+\/leave/,
  /^\/api\/chat\/direct/,
  /* AND THE FILES IN A CONVERSATION, now that a download is recorded. Opening
     an attachment somebody sent you is reading your own messages, and a line
     per attachment would record who is talking to whom — which is the whole of
     what the four patterns above exist to keep out of this table. Both doors:
     the conversation's own, and the Chat Activity screen's. */
  /^\/api\/chat\/attachments\//,
  /^\/api\/chat-activity\/attachments\//,
  /* THE BLANK IMPORT TEMPLATES. They are downloads and they carry no data at
     all — a header row and nothing under it — so a line saying somebody
     fetched one is a line about their browser. */
  /^\/api\/assets\/import-template\.csv/,
  /^\/api\/users\/import-template\.csv/,
  /* THE MOBILE BUILDS. The Android and iOS packages, which are this
     application rather than anybody's data. Installing the app is not an act
     on the studio's records. */
  /^\/api\/mobile\//,
];

function activityLogger(req, res, next) {
  let enrichment = null;
  /* The handle a route uses to say what really happened. Called during the
     request; read after it, once the status is known — so a route that
     enriches and then fails still records nothing. */
  req.activity = (detail) => { enrichment = { ...(enrichment || {}), ...(detail || {}) }; };
  req.activitySkip = () => { enrichment = { skip: true }; };

  res.on('finish', () => {
    try {
      /* A state change, or a file handed over. Nothing else. */
      const download = handedOverAFile(req, res);
      if (!CHANGES.has(req.method) && !download) return;
      /* A REFUSED DOWNLOAD RECORDS NOTHING, same as a refused change: a 400
         from the row cap and a 403 from the studio switch both leave with no
         file and no line. */
      if (res.statusCode >= 400) return;
      const path = req.originalUrl.split('?')[0];
      if (IGNORE.some((re) => re.test(path))) return;
      if (enrichment && enrichment.skip) return;

      /* The actor. req.user for anything behind authenticate(); a route that
         runs without one — signing in, bootstrapping — passes its own, because
         it knows who it just became. */
      const actor = (enrichment && enrichment.actor) || req.user || null;
      /* No actor at all means an unauthenticated state change, which is either
         the bootstrap or something wrong. Recorded either way, with the actor
         blank, because "somebody unidentified did this" is exactly the entry a
         person auditing this table would want to see. */
      const e = enrichment || {};
      /* Not awaited — the response has already gone out, and holding the
         handler open to write a log line would make every action slower for no
         benefit. Caught explicitly for the same reason it is not awaited:
         nothing is watching this promise, so a rejection escaping here would
         be an unhandled rejection, and in this Node version that takes the
         whole server process down. record() already swallows its own errors;
         this is the second latch on the same door, because the failure it
         prevents is the server dying rather than a line going missing. */
      activity.record(db, {
        actor: actor || {},
        module: e.module || activity.moduleOf(path),
        /* `<module>.download` rather than `<module>.get` for a file, because
           the action column is read by people and "reports.get" says nothing
           about what happened. A route that enriches names its own. */
        action: e.action || `${activity.moduleOf(path)}.${download ? 'download' : req.method.toLowerCase()}`,
        entityType: e.entityType || null,
        entityId: e.entityId || activity.entityIdOf(path),
        entityLabel: e.entityLabel || null,
        summary: e.summary || activity.describe(req.method, path),
        changes: e.changes || null,
        method: req.method,
        path,
      }).catch((err) => console.error('[activity] could not record an entry:', err.message));
    } catch (err) {
      // Never let recording an action interfere with having performed it.
      console.error('[activity] middleware:', err.message);
    }
  });

  next();
}

module.exports = { activityLogger };
