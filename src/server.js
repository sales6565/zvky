require('dotenv').config();
// Before anything else loads: stop with the names of missing or placeholder settings
// (database, JWT_SECRET) rather than failing later on the first sign-in.
require('./config-check').enforce();
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const authRoutes = require('./routes/auth');
const projectRoutes = require('./routes/projects');
const projectReviewRoutes = require('./routes/project-reviews');
const timesheetRoutes = require('./routes/timesheets');
const historyRoutes = require('./routes/history');
const clientRoutes = require('./routes/clients');
const assetRoutes = require('./routes/assets');
const userRoutes = require('./routes/users');
const teamRoutes = require('./routes/team');
const referenceRoutes = require('./routes/reference');
const referenceData = require('./reference-data');
const ipAllowlistRoutes = require('./routes/ip-allowlist');
const ipBlocklistRoutes = require('./routes/ip-blocklist');
const emailConfigRoutes = require('./routes/email-config');
const adminDashboardRoutes = require('./routes/admin-dashboard');
const pnlRoutes = require('./routes/pnl');
const permissionRoutes = require('./routes/permissions');
const roleGroupRoutes = require('./routes/role-groups');
const backupRoutes = require('./routes/backups');
const emailDeliveryRoutes = require('./routes/email-delivery');
const reportRoutes = require('./routes/reports');
const leaveRoutes = require('./routes/leave');
const brandingRoutes = require('./routes/branding');
const brandingIconRoutes = require('./routes/branding-icon');
const themeRoutes = require('./routes/theme');
const themeDelivery = require('./theme-delivery');
const recordingHoursRoutes = require('./routes/recording-hours');
const holidayRoutes = require('./routes/holidays');
const timesheetOptionRoutes = require('./routes/timesheet-options');
const historySettingRoutes = require('./routes/history-settings');
const chatSettingsRoutes = require('./routes/chat-settings');
const assetSettingsRoutes = require('./routes/asset-settings');
const projectHoldSettingsRoutes = require('./routes/project-hold-settings');
const autoResumeSettingsRoutes = require('./routes/auto-resume-settings');
const onsiteRoutes = require('./routes/onsite');
const presenceRoutes = require('./routes/presence');
const presenceSettingsRoutes = require('./routes/presence-settings');
const dailyStopSettingsRoutes = require('./routes/daily-stop-settings');
const departmentsRoutes = require('./routes/departments');
const departmentSettingsRoutes = require('./routes/department-settings');
const onsiteSettingsRoutes = require('./routes/onsite-settings');
const freelancerSettingsRoutes = require('./routes/freelancer-settings');
const nudgeRoutes = require('./routes/nudges');
const leaveSettingsRoutes = require('./routes/leave-settings');
const serverRoutes = require('./routes/server');
const serverSettingsRoutes = require('./routes/server-settings');
const passwordResetSettingsRoutes = require('./routes/password-reset-settings');
/* NAMED CONSTS, NOT INLINE REQUIRES, and not only for tidiness: a guard in
   tests/activity-log.test.js proves every state-changing router is mounted
   AFTER the recorder, and it can only do that by finding the mount — which it
   reads as `app.use('<path>', …, <name>Routes)`. Both of these were mounted
   with an inline require, so the guard could not see them and said so. */
const authSettingsRoutes = require('./routes/auth-settings');
const passwordResetRoutes = require('./routes/password-reset');
const gatewayRoutes = require('./routes/gateway');
const misAccessRoutes = require('./routes/mis-access');
const outsourceRoutes = require('./routes/outsource');
const activityRoutes = require('./routes/activity');
const { activityLogger } = require('./middleware/activity');
const idleRoutes = require('./routes/idle');
const notificationRoutes = require('./routes/notifications');
const pushRoutes = require('./routes/push');
const mobileDistRoutes = require('./routes/mobile-dist');
const chatRoutes = require('./routes/chat');
const chatActivityRoutes = require('./routes/chat-activity');
const chatFiles = require('./chat-files');
const workLog = require('./work-log');
const branding = require('./branding');
const ipGate = require('./middleware/ip-allowlist');
const integrationRoutes = require('./routes/integration');
const integrationAdminRoutes = require('./routes/integration-admin');
/* THE REPORTING API'S MANAGEMENT ROUTER, as a named const like every other.
   NOT mounted inline: tests/activity-log.test.js reads this file to prove that
   every router with a state-changing endpoint sits behind the activity
   recorder, and it finds them by matching `<name>Routes` at the mount. An
   inline require() is invisible to that check — so a router that creates and
   revokes credentials would have been the one thing it could not see. */
const apiAdminRoutes = require('./routes/api-admin');
const studioIpList = require('./ip-allowlist');
const integrationIpList = require('./integration-ip-allowlist');
const integrationIpGate = require('./middleware/integration-ip-allowlist');
const integrationBody = require('./middleware/integration-body');
const { serviceAuth } = require('./middleware/service-auth');
const idempotency = require('./integration-idempotency');
const outbox = require('./integration-outbox');

const app = express();

// On cPanel/Passenger (and behind any reverse proxy) the client address arrives
// in X-Forwarded-For. Without this the rate limiter keys every request to the
// proxy's own address and throttles the whole studio as if it were one user.
app.set('trust proxy', Number(process.env.TRUST_PROXY || 1));

app.use(helmet({ contentSecurityPolicy: false })); // CSP left off for the bundled demo frontend; tighten if you serve it elsewhere
// Browsers send an Origin header with no path and no trailing slash
// ("https://example.com"), so a configured value written as
// "https://example.com/" would never match. Normalise rather than make the
// deployer notice, since the failure is a silent cross-origin block.
const corsOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);
app.use(cors({ origin: corsOrigins.length ? corsOrigins : '*' }));

// Everything below this line is only reachable from an allowed address. It sits
// ahead of authentication deliberately: checking afterwards would leave the
// login endpoint open to addresses that should not reach the app at all. The
// ways back in when the list is wrong live in the environment — see
// src/middleware/ip-allowlist.js.
app.use(ipGate.middleware);

/* THE ONE PLACE ANY OTHER ROUTE'S BODY PARSING COULD HAVE BEEN DISTURBED, and
   it is not. The integration API verifies an HMAC over the bytes that actually
   arrived, so it needs them before anything consumes the stream — and
   express.json() below consumes it. So the raw capture is mounted HERE, scoped
   to that one path, ahead of the global parser.

   express.raw() sets req._body once it has read the stream, and every
   body-parser returns immediately when it sees that flag — so the global
   express.json() on the next line does not run on this path, and every other
   route's parsing is byte-for-byte what it was. See
   src/middleware/integration-body.js. */
app.use('/api/integration', integrationBody.capture, integrationBody.parse);
/* The office file gateway signs its calls over the bytes that arrived, exactly
   as the integration API does, so it needs the same raw capture ahead of the
   global parser. Same middleware, same scoping, same reason — see the note
   above and src/middleware/integration-body.js. */
app.use('/api/gateway', integrationBody.capture, integrationBody.parse);

app.use(express.json());

// Slow down brute-force login attempts. The limit is per client address and
// counts the whole studio when everyone shares one office IP, so it is set high
// enough for a full team's morning sign-in and tunable per deployment.
const loginLimiter = rateLimit({
  windowMs: Number(process.env.LOGIN_RATE_WINDOW_MINUTES || 15) * 60 * 1000,
  max: Number(process.env.LOGIN_RATE_MAX || 100),
  standardHeaders: true,
  message: { error: 'Too many sign-in attempts from this network. Try again in a few minutes.' },
});
app.use('/api/auth/login', loginLimiter);

// Changing a password requires the current one, so the endpoint is a place to
// guess passwords. Limit it harder than sign-in: it is used once in a while by
// one person, never in bursts by a whole office.
const passwordChangeLimiter = rateLimit({
  windowMs: Number(process.env.PASSWORD_CHANGE_RATE_WINDOW_MINUTES || 15) * 60 * 1000,
  max: Number(process.env.PASSWORD_CHANGE_RATE_MAX || 10),
  standardHeaders: true,
  message: { error: 'Too many password change attempts. Try again in a few minutes.' },
});
app.use('/api/auth/password', passwordChangeLimiter);

/* THE ICON UPLOAD.
 *
 * The brief asks for this to be limited "like other upload routes", and there
 * was nothing to copy: as the note below says, nothing in this application was
 * limited except sign-in and password changes, and that includes every existing
 * upload -- the logo, avatars, thumbnails, chat attachments. So this is shaped
 * like the three limiters here rather than like a precedent that does not
 * exist, and the existing uploads are left alone: retrofitting limits onto them
 * would change behaviour the studio relies on in a change that was asked to add
 * an icon.
 *
 * Twenty an hour. Setting the studio's icon is something somebody does once,
 * then twice more because the first export was the wrong size -- not something
 * anybody does twenty times in an hour except by accident or on purpose. It
 * covers the removal as well, which shares the path; both are writes behind the
 * same permission, and a loop of either is the thing being bounded.
 *
 * Keyed per address like the others, which in an office that shares one address
 * means the studio shares the allowance. That is the right trade here: the
 * allowance is far above honest use, and the thing being protected is a route
 * that reads half a megabyte and hashes it. */
const iconUploadLimiter = rateLimit({
  windowMs: Number(process.env.FAVICON_UPLOAD_RATE_WINDOW_MINUTES || 60) * 60 * 1000,
  max: Number(process.env.FAVICON_UPLOAD_RATE_MAX || 20),
  standardHeaders: true,
  message: { error: 'Too many icon changes from this network. Try again shortly.' },
});
app.use('/api/branding/favicon', iconUploadLimiter);

/* The integration API, which until now was the only part of this application
   with no limit on it at all: the two limiters above cover sign-in and password
   changes, and nothing else had any. An external caller retrying a failing job
   in a loop is the ordinary way that becomes a problem, so it is bounded with
   the same library and the same shape. Keyed per address, like the others. */
const integrationLimiter = rateLimit({
  windowMs: Number(process.env.INTEGRATION_RATE_WINDOW_MINUTES || 1) * 60 * 1000,
  max: Number(process.env.INTEGRATION_RATE_MAX || 120),
  standardHeaders: true,
  message: { error: 'Too many integration requests. Slow down and try again shortly.' },
});

/* Before every route, so the handle exists by the time one runs, and so that
   coverage is a property of this line rather than of sixty-six others. It
   records on response `finish`, which means it sees the status the route
   actually returned and never delays it. */
app.use('/api', activityLogger);

app.use('/api/auth', authRoutes);
app.use('/api/clients', clientRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api/project-reviews', projectReviewRoutes);
app.use('/api/timesheets', timesheetRoutes);
/* My History: one endpoint, guarded by history.view / history.view_others. */
app.use('/api/history', historyRoutes);
/* THE TIMESHEET DOWNLOAD, on its own prefix because every route under it needs
   timesheet.export and the studio's switch, where nothing under /api/timesheets
   does. See the note at the top of src/routes/timesheet-export.js. */
app.use('/api/timesheet', require('./routes/timesheet-export'));
app.use('/api/assets', assetRoutes);
app.use('/api/users', userRoutes);
app.use('/api/team', teamRoutes);
app.use('/api/reference', referenceRoutes);
app.use('/api/ip-allowlist', ipAllowlistRoutes);
app.use('/api/ip-blocklist', ipBlocklistRoutes);
app.use('/api/email-config', emailConfigRoutes);
app.use('/api/admin-dashboard', adminDashboardRoutes);
app.use('/api/pnl', pnlRoutes);
app.use('/api/permissions', permissionRoutes);
app.use('/api/role-groups', roleGroupRoutes);
app.use('/api/backups', backupRoutes);
app.use('/api/email-delivery', emailDeliveryRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/leave', leaveRoutes);
app.use('/api/idle', idleRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/push', pushRoutes);
app.use('/api/mobile', mobileDistRoutes.api);
app.use('/api/chat', chatRoutes);
/* Its own mount, NOT a path under /api/chat. The chat router applies chat.use
   and membership to everything below it; hanging oversight off it would put a
   screen that reads everybody's messages behind the gate that decides whether
   somebody may send their own. Separate mount, separate permission. */
app.use('/api/chat-activity', chatActivityRoutes);
app.use('/api/branding', brandingRoutes);
/* THE TAB ICON, OFF /api DELIBERATELY. The head of the page points a browser at
   it, so it is fetched before sign-in, from bookmarks and from pinned tabs, and
   it carries no API concerns. The reasoning is at the top of the route file.
   Ahead of the static handler and the single-page fallback, both of which would
   otherwise answer this path with the page itself. */
app.use('/branding', brandingIconRoutes);
/* The theme stylesheet gets its own mount: app.use() matches whole path
   segments, so /api/theme.css would never reach the router mounted at
   /api/theme and would fall through to the SPA catch-all — answering a request
   for CSS with a page of HTML and a 200. */
app.get('/api/theme.css', themeRoutes.cssHandler);
app.use('/api/theme', themeRoutes);
app.use('/api/admin/settings/recording-hours', recordingHoursRoutes);
app.use('/api/admin/settings/holidays', holidayRoutes);
app.use('/api/admin/settings/timesheet', timesheetOptionRoutes);
app.use('/api/admin/settings/history', historySettingRoutes);
/* Settings -> Asset Names: whether an asset's name can be edited after it is
   created. Its own key, settings.asset_rename — see the route. */
app.use('/api/admin/settings/asset-names', assetSettingsRoutes);
/* Prompt 82: the two Project Hold switches. Named const, not an inline
   require, so tests/activity-log.test.js can see a state-changing router. */
app.use('/api/admin/settings/project-hold', projectHoldSettingsRoutes);
app.use('/api/onsite', onsiteRoutes);
/* "Forge is open" (Prompt 90). Mounted unconditionally: it writes nothing while
   the evening rule is off, so there is nothing for a switch to protect, and a
   page can keep pinging across the rule being armed without a reload. */
app.use('/api/presence', presenceRoutes);
app.use('/api/admin/settings/presence', presenceSettingsRoutes);
app.use('/api/admin/settings/daily-stop', dailyStopSettingsRoutes);
app.use('/api/admin/settings/auto-resume', autoResumeSettingsRoutes);
app.use('/api/departments', departmentsRoutes);
app.use('/api/admin/settings/departments', departmentSettingsRoutes);
app.use('/api/admin/settings/onsite', onsiteSettingsRoutes);
app.use('/api/admin/settings/auth', authSettingsRoutes);
/* THE PUBLIC RESET ROUTES (Prompt 88 Part B). Pre-login by necessity, so they
   are mounted OUTSIDE anything that authenticates — and limited by address the
   way sign-in is, on top of the per-account tally inside the router. */
const resetLimiter = rateLimit({
  windowMs: Number(process.env.PASSWORD_RESET_RATE_WINDOW_MINUTES || 15) * 60 * 1000,
  max: Number(process.env.PASSWORD_RESET_RATE_MAX || 20),
  standardHeaders: true,
  message: { error: 'Too many password reset requests from this network. Try again in a few minutes.' },
});
app.use('/api/password-reset', resetLimiter, passwordResetRoutes);
app.use('/api/admin/settings/freelancer-stage', freelancerSettingsRoutes);
app.use('/api/admin/settings/chat-group-limit', chatSettingsRoutes);
/* The attachment retention and the two chat switches. Its own mount because it
   is its own permission — settings.chat_retention rather than the Super Admin
   tier the group-limit router is gated on. */
app.use('/api/admin/settings/chat-policy', chatSettingsRoutes.policy);
/* Settings -> Start-of-day nudges: the four switches that govern the reminders
   sent from the Admin Dashboard's follow-up lists. */
app.use('/api/admin/settings/nudges', nudgeRoutes);
/* Settings -> Leave: the master switch over Leave & Idle and the two times that
   divide a half-day. Its own key, settings.leave.manage — see the route. */
app.use('/api/admin/settings/leave', leaveSettingsRoutes);
app.use('/api/admin/settings/server', serverSettingsRoutes);
/* Settings -> Password reset. One key on every route, read included; see the
   note at the top of src/routes/password-reset-settings.js.
   
   A NAMED CONST, like every other router here, and not an inline require. The
   route walker in scripts/route-guards.js pairs each router variable declared
   at the top of this file with the mount that names it, so an inline require
   made all four of these routes read as "(not mounted)" in
   docs/permission-snapshot.txt.
   
   AND THIS NOTE MUST NOT SPELL THAT PATTERN OUT. The first version of it quoted
   the mount expression the walker scans for, and the walker matched THE COMMENT
   — taking the placeholder inside it as the mount path, so every route in this
   file was recorded under a prefix that does not exist. A comment that happens
   to be valid input to a scanner is a comment that gets scanned. */
app.use('/api/admin/settings/password-reset', passwordResetSettingsRoutes);
/* The Server tab, and the gateway's own channel. Two routers rather than one
   because they are authenticated in completely different ways: /api/server is
   a signed-in person with server.* permissions, /api/gateway is a machine with
   an HMAC and no session at all. Mounting them together would have meant one
   router deciding per-route which kind of caller it had, which is exactly the
   mistake that leaves one route checking neither. */
app.use('/api/server', serverRoutes);
app.use('/api/gateway', gatewayRoutes);
/* The integration's management screen. Its own mount under /api/admin, and every route
   in it behind settings.integrations — which is not grantable to anybody but the Super
   Admin, because issuing a key grants data access no designation limits. */
app.use('/api/admin/integration', integrationAdminRoutes);
app.use('/api/admin/reporting-api', apiAdminRoutes);
/* The integration API. Its own address gate, its own rate limit, and a machine
   credential rather than a session — none of it routed through authenticate(),
   requirePermission or any of the person-shaped gates. Mounted after
   activityLogger above, so serviceAuth can name the actor on the log entry
   before the route runs. */
/* THE VERSIONED MOUNT, and the endpoints move rather than being served at both.
 *
 * Mounting the same router at /api/integration AND /api/integration/v1 looks harmless
 * and is not: the broader mount matches the narrower path too, so a /v1 request would
 * pass through this whole chain twice — serviceAuth would run first with req.path
 * '/v1/assets/x', derive the action "v1", and refuse it 403 for a capability no
 * credential will ever hold. The limiter would double-count as well.
 *
 * Nesting a /v1 router inside the old mount has the same fault for the same reason.
 * The only arrangement in which the action name stays readable off the URL is one
 * mount at the versioned prefix, so req.path is '/assets/x' and the action is "assets".
 *
 * So ping, counter and events move to /api/integration/v1 with everything else. They
 * were never reachable on a deployment: the integration is inert without
 * INTEGRATION_INBOUND_SECRET, which no environment has set. */
/* THE SWITCH. The integration answers only while INTEGRATION_ENABLED is true, so
   configuring secrets and issuing a key is not, by itself, going live. Checked first,
   before the address gate, so a switched-off server says only that. */
app.use('/api/integration/v1', (req, res, next) => {
  if (require('./integration-events').enabled()) return next();
  return res.status(503).json({ error: 'The Dev & QA integration is switched off on this server.', code: 'integration_disabled' });
});
app.use('/api/integration/v1',
  integrationIpGate.middleware,
  integrationLimiter,
  serviceAuth,
  /* AFTER serviceAuth, because it needs the credential: an idempotency key is
     scoped to the client that chose it, so there is nothing to scope it to until
     the credential is known. Mounting it earlier would also mean an
     unauthenticated caller learned which headers this API wants, which is more
     than "I do not know you" should give away.

     These two cover the part that must not be forgettable — a mutation with no
     key is refused, and one that never reached withIdempotency says so in the
     log. The atomic half is in the handlers, which call withIdempotency
     themselves; see src/integration-idempotency.js for why it cannot be done
     from here. */
  idempotency.requireKey,
  idempotency.warnIfUnused(),
  integrationRoutes);

/* ===========================================================================
 * THE READ-ONLY REPORTING API (Prompt 80).
 *
 * MOUNTED AFTER THE INTEGRATION AND BEFORE THE SPA FALLBACK, and the three
 * things in front of it are the whole of its front door:
 *
 *   express.json()   already applied above. This API has no body, but a POST
 *                    to it must still be answered rather than hang, and the
 *                    405 comes from the middleware below.
 *   apiLimiter       a studio-wide floor, keyed per address, in the same shape
 *                    as the login and integration limiters. The PER-CLIENT
 *                    limit is in the middleware, where the client is known;
 *                    this one bounds an unauthenticated flood, which has no
 *                    client to be limited by.
 *   apiAuth          the switch, the method, the token, the address list, the
 *                    concurrency cap and the per-client rate limit.
 *
 * NOT BEHIND activityLogger. That middleware records state CHANGES by a PERSON
 * (and, since the download-audit work, files handed out to one) into
 * activity_log, keyed by req.user — and there is no req.user on this path by
 * design. This API keeps its own log, in its own table, with its own retention:
 * see src/api-log.js. Putting reads by a machine into the studio's activity
 * feed would also bury a day's real actions under a BI tool's hourly poll.
 */
const apiLimiter = rateLimit({
  windowMs: Number(process.env.REPORTING_API_RATE_WINDOW_MINUTES || 1) * 60 * 1000,
  max: Number(process.env.REPORTING_API_RATE_MAX || 240),
  standardHeaders: true,
  message: { error: 'Too many requests. Slow down and try again shortly.', code: 'rate_limited' },
});
/* THE DATABASE HANDLE, REQUIRED HERE. src/server.js does not keep one at the
   top level — the two places that need it require it inside a function — so the
   middleware factory is handed one at mount time rather than closing over a
   name that does not exist in this scope. */
app.use('/api/v1', apiLimiter,
  require('./middleware/api-auth').apiAuth(require('./db')),
  require('./routes/api-v1'));

app.use('/api/outsource', outsourceRoutes);
app.use('/api/admin/mis-assignments', misAccessRoutes);
app.use('/api/admin/projects', misAccessRoutes.byProject);
app.use('/api/activity', activityRoutes);

// Health check. Deliberately reports the database too: a deployment whose
// process is up but whose credentials are wrong looks identical from outside
// otherwise, and the symptom that reaches the user is a failed sign-in.
// Reports whether any account exists, never how many or whose.
// What the startup schema repair reported, held so /api/health can answer
// "did every migration actually apply?" from a URL. Reading server logs was
// the only way to know before, and a step that fails silently is exactly how
// a deployment ends up serving code against a schema it does not have.
let lastMigration = null;

/* GET /api/version — WHAT IS RUNNING, answerable without a session.
 *
 * ADDED ON THE FOURTH REPORT OF THE HOLD BUTTON, because the first question on
 * that report — is the earlier fix even deployed? — could not be answered from
 * anything the users or we could see. package.json has read 1.0.0 since the
 * first commit and nothing surfaced it anyway.
 *
 * UNAUTHENTICATED, deliberately. A build identifier is not a secret: it is a
 * hash of a file every visitor already downloads in full and a version string
 * from package.json. Putting it behind a login would make it useless for the one
 * case it is for — somebody on a stale page, which is a page that may not be
 * able to log in. It names no table, no column and no path, unlike
 * /api/health/errors next door, which is authenticated for exactly that reason.
 *
 * `page` IS THE STAMP THAT MATTERS. The browser's own copy of it arrives in a
 * <meta> that src/theme-delivery.js injects as the HTML is served, so the page
 * can compare the two and say "you are running an older page, reload" rather
 * than leaving somebody to describe behaviour from a build nobody is looking
 * at. */
app.get('/api/version', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(require('./build-info').current());
});

/* The backup half of /api/health. Never throws: a deployment whose migration
   has not yet created the table is a deployment whose health endpoint must
   still answer, and "cannot tell" is a truthful answer where a 503 is not. */
async function backupHealth(db) {
  try {
    const last = await require('./backup').lastGood(db);
    const stale = !last.exists || last.ageDays >= 7;
    return {
      ok: !stale,
      exists: last.exists,
      at: last.exists ? last.at : null,
      ageDays: last.exists ? last.ageDays : null,
      sizeMb: last.exists ? Math.floor(Number(last.size) / 1048576) : null,
      staleAfterDays: 7,
      ...(stale ? { hint: last.exists
        ? 'The last verified backup is more than a week old. Settings → Backup, or npm run backup.'
        : 'This installation has never been backed up. Settings → Backup, or npm run backup.' } : {}),
    };
  } catch {
    return { ok: null, checked: false, hint: 'The backups table could not be read on this database.' };
  }
}

app.get('/api/health', async (req, res) => {
  const db = require('./db');
  try {
    const { rows } = await db.query('SELECT COUNT(*) AS n FROM users');
    const seeded = Number(rows[0].n) > 0;
    const repairsFailed = (lastMigration && lastMigration.failed) || [];
    // What the schema is actually missing, whatever the migration reported. A
    // step can report success on one boot and the column still be absent —
    // asking the database directly is the answer that cannot be stale.
    const gaps = await require('./schema-check').gaps(db).catch(() => null);
    res.json({
      ok: repairsFailed.length === 0 && (gaps ? gaps.length === 0 : true),
      // What is running, so one URL answers both "is it healthy" and "is it the
      // build we think it is". Same object as GET /api/version.
      build: require('./build-info').current(),
      database: 'connected',
      accounts: seeded ? 'present' : 'none',
      schemaRepairs: repairsFailed.length
        ? { applied: false, failed: repairsFailed,
            hint: 'These startup schema repairs did not apply. The server log from startup has each one\'s database error; parts of the app will fail until they are fixed.' }
        : { applied: true },
      schema: gaps === null
        ? { checked: false, hint: 'information_schema could not be read on this database user.' }
        : (gaps.length
            ? {
              complete: false,
              missing: gaps.map((g) => `${g.name} (${g.kind})${g.detail ? ` — ${g.detail}` : ''}`),
              steps: [...new Set(gaps.map((g) => g.step))],
              hint: 'The app is running against a schema it does not have, which is why some requests fail with a database error. '
                + 'Most often the database user lacks ALTER or CREATE — grant those and restart, or apply the matching statements from sql/schema.sql by hand.',
            }
            : { complete: true }),
      /* IS IT BACKED UP? On the one URL that already answers "is this
         installation healthy", because a studio whose database is fine and
         whose last backup was in August is not healthy — it is one disk away
         from having nothing. Unauthenticated like the rest of this endpoint,
         so it says WHEN and HOW BIG and nothing else: no folder, no file name,
         no schedule. scripts/check-backup.js is the full version, and it runs
         on the server where those details are already visible. */
      backup: await backupHealth(db),
      ...(seeded ? {} : {
        hint: 'No accounts exist yet. Run "npm run seed", or — if you have no shell on this host — '
          + 'set BOOTSTRAP_TOKEN in the environment and POST it to /api/auth/bootstrap.',
      }),
    });
  } catch (err) {
    // err.code distinguishes bad credentials from a missing schema; the message
    // is the driver's own and says which, without exposing the credentials.
    res.status(503).json({
      ok: false,
      database: 'unreachable',
      code: err.code || null,
      error: err.sqlMessage || err.message,
    });
  }
});

/* GET /api/health/errors — the last few database faults this process has seen.
   
   Authenticated and behind full studio access: the messages name tables and
   columns, which is the point, and that is not for everybody. */
app.get('/api/health/errors', require('./middleware/auth').authenticate, (req, res) => {
  const { hasFullAccess } = require('./permissions');
  if (!hasFullAccess(req.user)) return res.status(403).json({ error: 'Not for this role.' });
  res.json({
    count: RECENT_DB_ERRORS.length,
    errors: RECENT_DB_ERRORS,
    hint: RECENT_DB_ERRORS.length
      ? 'Each entry names the request and what the database said. A missing column or table means a startup schema change did not apply — /api/health names which.'
      : 'No database faults since this process started.',
  });
});

/* The internal app downloads, at /m/<token>/.
 *
 * AHEAD OF THE STATIC DIRECTORY AND THE SPA CATCH-ALL, deliberately. The
 * catch-all answers every unmatched GET with index.html and a 200 — so a
 * distribution route mounted after it would not 404 when it was wrong, it
 * would hand iOS's installer daemon a page of HTML with a success status and
 * the install would fail with a message that names neither.
 *
 * Unauthenticated, gated on an unguessable token. Why it cannot be a sign-in,
 * and what that does and does not expose, is set out at the top of
 * src/mobile-dist.js. */
app.use('/m', mobileDistRoutes.publicRouter);

/* Serve the bundled frontend.
 *
 * THE PAGE GOES THROUGH THE THEME FIRST, which is what stops a flash of the
 * colours the application shipped with on every load — see src/theme-delivery.js
 * for why that is done in the HTML rather than by fetching JSON after load. It
 * is mounted AHEAD of express.static so that /index.html gets the theme too,
 * and it falls through on anything it cannot build, which leaves the page served
 * exactly as it was before any of this existed.
 */
app.get(['/', '/index.html'], themeDelivery.middleware);
/* REVALIDATED ON EVERY LOAD, said out loud rather than left to a default.
 *
 * MEASURED ON THE FOURTH REPORT OF THE HOLD BUTTON: express.static's own default
 * for these two files is `public, max-age=0`, which does revalidate — but
 * `public` lets any proxy between the studio and this process keep a copy, and
 * this application is deployed behind cPanel on shared hosting whose caching is
 * not ours to inspect. A lead on a page cached by something in the middle would
 * go on seeing the previous build's behaviour however many times we fixed it,
 * which is one of the three explanations the fourth report had to rule out.
 *
 * `no-cache` is not "do not store": the copy is kept and revalidated, so the
 * common answer is still a 304 with no body. It is the strongest header that
 * costs nothing, and it is set for the HTML and the scripts — the two kinds of
 * file whose staleness changes behaviour. Images and fonts, if any are ever
 * added here, keep the default. */
const REVALIDATE = /\.(?:html|js|mjs|css|webmanifest)$/i;
app.use(express.static(path.join(__dirname, '..', 'public'), {
  setHeaders(res, filePath) {
    if (REVALIDATE.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
  },
}));
app.get('*', themeDelivery.middleware, (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// Fallback error handler — surfaces the actual message (e.g. multer's file-type
// or size-limit errors) rather than a generic 500, since those are meant for the user.
// Database errors are the exception: their messages name tables and columns, so
// log those in full and hand the caller the error code alone.
/* The last few database faults, in memory.
   
   Shared hosting frequently gives a studio no way to read the server log, so
   an error that says "look in the log" is an error that ends the
   investigation. This keeps enough to diagnose one and no more: when, which
   request, the driver's code and message. No row values and no credentials,
   and it is behind full access. */
const RECENT_DB_ERRORS = [];
const RECENT_LIMIT = 25;

app.use((err, req, res, next) => {
  console.error(`${req.method} ${req.originalUrl} failed:`, err);
  if (err && (err.code || '').startsWith('ER_')) {
    RECENT_DB_ERRORS.unshift({
      at: new Date().toISOString(),
      method: req.method,
      path: req.originalUrl,
      code: err.code,
      message: err.sqlMessage || err.message,
    });
    RECENT_DB_ERRORS.length = Math.min(RECENT_DB_ERRORS.length, RECENT_LIMIT);
  }

  // Multer reports an oversized or unexpected upload through its own error
  // class. These are all the caller's doing, so answer 400 with the reason.
  if (err.name === 'MulterError') {
    const explain = {
      LIMIT_FILE_SIZE: 'That file is larger than this endpoint accepts.',
      LIMIT_FILE_COUNT: 'Too many files were uploaded at once.',
      LIMIT_UNEXPECTED_FILE: `Unexpected file field "${err.field}".`,
    };
    return res.status(400).json({ error: explain[err.code] || `Upload rejected: ${err.message}`, code: err.code });
  }

  const isDatabaseError = typeof err.code === 'string' && /^(ER_|PROTOCOL_|ECONN)/.test(err.code);
  if (isDatabaseError) {
    // A CHECK constraint refusing a value is not an opaque database fault: it
    // means this build is writing something the schema was never widened to
    // accept, which is a deployment problem with a known remedy. Say so, and
    // name the constraint.
    //
    // The driver's own `code` is worse than useless here — MariaDB reuses error
    // number 4025 for a CHECK failure, and mysql2's table maps it to the
    // unrelated ER_INNODB_AUTOEXTEND_SIZE_OUT_OF_RANGE. The message is the
    // truth, so it is the message that gets read.
    // Both engines' wordings, because they do not agree:
    //   MariaDB   CONSTRAINT `chk_assets_status` failed: db.assets
    //   MySQL 8   Check constraint 'assets_chk_2' is violated.
    // Only the first was matched, so on MySQL 8 the studio got the generic
    // "database error" for the one fault this message exists to name.
    const message = err.sqlMessage || err.message || '';
    const constraint = /CONSTRAINT [`'\"]?([A-Za-z0-9_]+)[`'\"]? failed/i.exec(message)
      || /check constraint [`'\"]?([A-Za-z0-9_]+)[`'\"]? is violated/i.exec(message);
    if (constraint) {
      return res.status(500).json({
        error: `This deployment's database rejected the value: the "${constraint[1]}" constraint has not been updated for this version. `
          + 'Open /api/health — it names the schema changes that have not been applied.',
        constraint: constraint[1],
        detail: message,
      });
    }
    /* A column or table this build needs that the database does not have.
       
       The generic message below is what somebody saw when creating an asset
       against a deployment whose newest migration had not applied: true, and
       useless. These two errors have one cause and one remedy, so they say so
       and name the piece — the same treatment the CHECK constraint above gets.
       
       MySQL and MariaDB word these the same way:
         Unknown column 'a.category' in 'field list'
         Table 'db.asset_assignments' doesn't exist  */
    const schemaFault = err.code === 'ER_BAD_FIELD_ERROR' || err.code === 'ER_NO_SUCH_TABLE';
    if (schemaFault) {
      const named = /Unknown column '([^']+)'/i.exec(message)
        || /Table '(?:[^.']*\.)?([^']+)' doesn't exist/i.exec(message);
      return res.status(500).json({
        error: `This deployment's database is missing ${named ? `"${named[1]}"` : 'something this version needs'}, `
          + 'which a startup schema change should have added. '
          + 'Open /api/health — it names every schema change that has not been applied, and the step to re-run.',
        missing: named ? named[1] : undefined,
        code: err.code,
        detail: message,
      });
    }
    /* Every other database fault.
       
       This used to hand back the code alone, on the reasoning that driver
       messages name tables and columns and belong in the log. On shared
       hosting there is often no log anyone can reach, so "a database error"
       was the whole of what a studio could find out — twice now. The message
       names schema, not data: no row values, no credentials. It is worth more
       in the reply than it is withheld. */
    return res.status(500).json({
      error: `The database refused that request: ${message || 'no detail given'}`,
      code: err.code,
      detail: message,
      hint: 'Open /api/health — if a schema change has not applied it is named there. '
        + 'GET /api/health/errors has the last few of these in full, for a host with no reachable log.',
    });
  }
  res.status(err.status || 500).json({ error: err.message || 'Unexpected server error' });
});

// Last line of defence. Routes are wrapped (src/async-router.js) so their
// failures reach the handler above, but anything that escapes — a rejection
// from a timer or an event emitter — would otherwise terminate the process and
// turn every subsequent request into a 502. Log it and keep serving; a stack
// trace in the log is far easier to act on than a dead container.
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection (server kept running):', reason);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception (server kept running):', err);
});

// Keep this process's copy of the value lists from drifting.
//
// Reads refresh it, so a browser looking at Settings always sees the table. But
// the same mirror answers the synchronous permission checks on every request,
// and those cannot wait on a query — so a worker that nobody happens to ask for
// reference data would carry a stale catalogue indefinitely, and refuse anyone
// holding a role added since it started. This bounds that to one interval.
//
// Set REFERENCE_REFRESH_SECONDS=0 to switch it off on a single-process
// deployment where nothing else writes to the database.
/* OLD RESET ROWS, SWEPT (Prompt 88 Part B item 8).
 *
 * Touches password_resets and nothing else — the DELETE is in
 * src/password-reset.js and names that one table. A used or expired row is kept
 * for a week because it is the only record that a reset happened; the audit
 * entry names the act but not the row, so deleting these on use would leave no
 * way to answer "how often is this being asked for" after the fact.
 *
 * ONCE A DAY IS PLENTY and the interval is unref'd like every other sweep here,
 * so it never holds the process open. Zero switches it off, which is what a
 * deployment that prunes with its own cron wants.
 */
function startResetPurge(db) {
  const hours = Number(process.env.PASSWORD_RESET_PURGE_HOURS ?? 24);
  if (!Number.isFinite(hours) || hours <= 0) return null;
  const timer = setInterval(() => {
    require('./password-reset').purge(db)
      .then((n) => { if (n) console.log(`[password reset] purged ${n} expired or used row(s).`); })
      .catch((err) => console.error(`[password reset] purge failed: ${err.sqlMessage || err.message}`));
  }, hours * 3600 * 1000);
  timer.unref();
  return timer;
}

function startReferenceRefresh(db) {
  const seconds = Number(process.env.REFERENCE_REFRESH_SECONDS ?? 30);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const timer = setInterval(() => {
    referenceData.refreshIfChanged(db)
      .then((changed) => {
        if (changed) console.log('[reference] value lists changed elsewhere; reloaded.');
      })
      .catch((err) => console.error(`[reference] refresh failed: ${err.sqlMessage || err.message}`));
  }, seconds * 1000);
  // Never hold the process open for this.
  timer.unref();
  return timer;
}

/* The two address lists, caught up with whatever another worker changed.
 *
 * Both gates read an in-memory mirror, because they run ahead of everything on
 * every request and cannot wait on a query. A write refreshes the mirror belonging
 * to the worker that handled it — and no other. This deployment runs several
 * workers against one database (Passenger and most cPanel setups do), so without
 * this every other worker carries a stale list until it is restarted: a newly
 * allowed office gets in only sometimes, depending on who answers, and a REVOKED
 * address keeps working. The second of those is the access control silently not
 * being applied, which nobody reports, because from outside it looks fine.
 *
 * Exactly the arrangement startReferenceRefresh above uses, and for exactly the
 * same reason — this codebase already had this bug with roles, and already answered
 * it. Not a new consistency model, the existing one applied to the list that was
 * missing it.
 *
 * One interval for both lists: they answer different questions, but "how quickly
 * must a change to an address table reach every worker" is the same question for
 * each. Set IP_ALLOWLIST_REFRESH_SECONDS=0 to switch it off on a single-process
 * deployment where nothing else writes to the database.
 */
function startAllowlistRefresh(db) {
  const seconds = studioIpList.refreshSeconds();
  if (!seconds) return null;

  const timer = setInterval(() => {
    /* A FAILED POLL IS REPORTED BUT COSTS NOTHING. refreshIfChanged leaves the mirror,
       the loaded state and the storage state exactly as they were when it cannot read —
       so a momentary fault does not throw away a known-good list and open the gate, which
       is what it used to do. It is said out loud anyway: a poll that keeps failing means
       every worker is drifting from the table, and that is worth seeing in the log even
       though nothing is broken this minute. */
    studioIpList.refreshIfChanged(db)
      .then((r) => {
        if (r.changed) console.log('[ip-allowlist] the address list changed elsewhere; reloaded.');
        else if (!r.ok) console.error(`[ip-allowlist] could not refresh: ${r.error}. `
          + 'The list in memory is unchanged and still in force.');
      })
      // Never throws upward either: this runs on a timer with nothing above it to catch,
      // and an unhandled rejection in a background job takes the process down.
      .catch((err) => console.error(`[ip-allowlist] refresh failed: ${err.sqlMessage || err.message}`));

    integrationIpList.refreshIfChanged(db)
      .then((r) => {
        if (r.changed) console.log('[integration-ip] the address list changed elsewhere; reloaded.');
        else if (!r.ok) console.error(`[integration-ip] could not refresh: ${r.error}. `
          + 'The list in memory is unchanged and still in force.');
      })
      .catch((err) => console.error(`[integration-ip] refresh failed: ${err.sqlMessage || err.message}`));
  }, seconds * 1000);
  // Never hold the process open for this.
  timer.unref();
  return timer;
}

const PORT = process.env.PORT || 4000;

// Migrate and load the reference data BEFORE accepting requests.
//
// These used to run from inside the listen callback, which meant the server
// answered requests — health checks included — while the asset types, priorities
// and roles were still being seeded. A request landing in that window saw empty
// dropdowns, and the permission checks read the built-in defaults rather than
// what the database actually held.
async function start() {
  const db = require('./db');
  try {
    // Repairs a schema left over from an earlier version, seeds the reference
    // tables, and loads the mirror the permission checks read from.
    lastMigration = await require('./migrate').run(db);
    // Then say so if nobody can sign in yet — otherwise every attempt just
    // fails as "Invalid email or password" with no explanation.
    await require('./bootstrap-token').announce(db);
    ipGate.describeAtStartup();
    integrationIpGate.describeAtStartup();
    outbox.describeAtStartup();
    require('./integration-secrets').describeAtStartup();
    startReferenceRefresh(db);
    startAllowlistRefresh(db);
    startResetPurge(db);
    /* WHERE CHAT FILES GO, SAID OUT LOUD, BEFORE ANY OF THEM MOVE.
     *
     * The second report of vanishing attachments was a storage path inside the
     * application folder, which a cPanel deploy replaces. This prints the
     * resolved folder on every boot and shouts when it is unusable, because the
     * thing that made that bug expensive was not the path — it was that nothing
     * anywhere said what the path was. See src/chat-storage.js.
     *
     * Then the one-time catch-up: whatever is still in the old folder and still
     * belongs to a live row is COPIED into the configured one. Nothing is
     * moved and nothing is deleted, and the old folder goes on being read. */
    const chatStorage = require('./chat-storage').describeAtStartup();
    if (chatStorage.ok) {
      await require('./chat-storage').copyForward(db, { log: console.log })
        .catch((err) => console.warn(`[chat] upload folder catch-up failed: ${err.message}`));
    }
    /* Chat attachments live twelve hours. The first pass runs now rather than
       in ten minutes' time: a process that was restarted comes back holding
       files that expired while it was down, and no timer ever fired for those.
       Safe on more than one worker — see the sweep in src/chat-files.js. */
    chatFiles.schedule(db);
    /* And put down any timer the studio closed around. First pass now, for the
       same reason as the line above: a process restarted overnight comes back
       holding sessions that ran past seven while nothing was listening. */
    workLog.scheduleAutoPause(db);
    /* AND THE START-OF-DAY REMINDERS, beside the hours sweep because they are
       the same kind of job and share its shape: an immediate pass so a restart
       catches up, then an interval that only decides how soon after the due
       minute a reminder lands. See src/start-reminders.js. */
    require('./start-reminders').schedule(db);
    /* And forget integration idempotency keys older than a week. Same reasoning
       as the two sweeps above: the pass that runs now is the one that clears
       what expired while this process was not running. */
    idempotency.schedule(db);
    /* And forget Reporting API log lines older than ninety days. Same shape and
       same reasoning as the sweep above it: the pass that runs now is the one
       that clears what expired while this process was not running. */
    require('./api-log').schedule(db);
    /* And forget presence intervals past their retention (Prompt 90). Same
       shape and same reasoning as the sweep above it, with one difference
       worth naming: the window is a SETTING rather than a constant, because
       presence is the one log here that records when a named person was at
       their desk. A studio that wants to keep less than ninety days of that
       should be able to say so without a deployment. */
    require('./presence').schedule(db);
    /* And deliver what this application owes the outside world. Inert unless both
       INTEGRATION_OUTBOUND_URL and INTEGRATION_OUTBOUND_SECRET are set, so a
       deployment that has not configured an integration runs exactly as before —
       rows accumulate and nothing is sent. Startup pass first, like the two sweeps
       above: a restarted process comes back holding rows that came due while it
       was down. */
    outbox.schedule(db);
    /* The email queue's own worker, on the same footing as the webhook outbox
       above it: one timer, unref'd, and a no-op when EMAIL_SWEEP_MS is 0 (which
       is what the test suite sets, so a suite never races a background send). */
    require('./email-outbox').schedule(db);
    /* WHERE BACKUPS GO, SAID OUT LOUD, for exactly the reason the chat folder
       above is: a backup written inside the application folder is deleted by
       the next cPanel deploy, and the thing that makes that expensive is that
       nothing anywhere says where it went. See src/backup-storage.js. */
    require('./backup-storage').describeAtStartup();
    /* AND THE SCHEDULE, which is off until somebody switches it on and stores a
       passphrase. NO STARTUP PASS, unlike every sweep above it: those catch up
       on work that came due while the process was down, and catching up on a
       missed backup means writing a 20 MB package on every restart — a restart
       loop would fill the disk. The tick is five minutes away at worst. It also
       raises the "nothing has been backed up for a week" notice. See
       src/backup-scheduler.js. */
    require('./backup-scheduler').start(db);
  } catch (err) {
    // Start anyway: a server that is up can report through /api/health why the
    // database is unreachable, where one that exited says nothing at all.
    console.error('Startup checks failed; starting anyway so /api/health can report why.', err);
  }

  app.listen(PORT, () => {
    console.log(`Zvky backend listening on http://localhost:${PORT}`);
  });
}

start();

module.exports = app;
