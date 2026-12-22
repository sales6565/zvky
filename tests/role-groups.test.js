/* ROLE GROUPS: an additive layer, held to "additive" by a snapshot.
 *
 * THE HARD CONSTRAINT IS THE FIRST TEST IN THIS FILE, and it is the reason the
 * fixture exists: effectiveFor() was recorded for all sixty designations BEFORE
 * any of this was written (tests/fixtures/role-permissions-before-groups.json,
 * taken through the real seeding path against a fresh schema). With no groups
 * defined — and for any role in no group — the answer must still be exactly
 * that, key for key.
 *
 * The one permitted difference is the new management key, and it is asserted
 * rather than excused: settings.role_groups reaches Super Admin and nobody else,
 * which is the studio's standing rule that Super Admin receives every new
 * permission.
 *
 * WHAT ELSE THIS FILE IS CAREFUL ABOUT:
 *
 *   THE UNION IS A UNION. One group, two groups, a role in none — and a role
 *      outside a group gains nothing from it existing.
 *   IT REACHES A LIVE TOKEN. Every change — adding a role, removing a
 *      permission, deleting the group — lands on the session that is already
 *      signed in, because authenticate() resolves permissions per request.
 *   ESCALATION IS REFUSED. The two bootstrap keys, and anything the editor does
 *      not hold themselves.
 *   NOTHING IS ORPHANED. Deleting a group takes its members and grants with it
 *      by foreign key; deleting a designation takes its memberships.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const catalog = require('../src/permission-catalog');
const roleGroups = require('../src/role-groups');
const roles = require('../src/roles');
const { config, resetSchema, startServer, stopServer, api, sql, SKIP_REASON } = require('./helpers');

const cfg = config('rolegroups');
const PASSWORD = 'RoleGroups-1!';
const SNAPSHOT = JSON.parse(fs.readFileSync(
  path.join(__dirname, 'fixtures', 'role-permissions-before-groups.json'), 'utf8'));
const MANAGE = 'settings.role_groups';

// ===========================================================================
// 1. THE CONSTRAINT: nothing changed.
// ===========================================================================

/* EVERY KEY ADDED SINCE THE SNAPSHOT WAS TAKEN, named one by one.
 *
 * The fixture was recorded before role groups existed, and the catalogue has
 * grown five times since: settings.role_groups with that feature,
 * settings.email_delivery with the Gmail transport, report.remind with the
 * reminders a lead can send from the follow-up lists, settings.nudges with
 * the start-of-day banner and the top-bar timer — which split the nudge
 * SETTINGS screen away from the key that SENDS reminders — and now the four
 * Leave and Idle keys. The list is EXACT rather than a count, so a key added
 * later has to come past this line and be accounted for, which is the whole
 * point of pinning a snapshot.
 *
 * THE FOUR LEAVE KEYS ARE FOUR AND NOT ONE, and the split is the same kind this
 * file has pinned before: marking somebody's absence removes hours from totals,
 * marking them idle removes nothing, marking a PAST date changes a figure
 * somebody may already have reported on, and deciding the studio has the
 * feature at all moves every future half-day at once. Four powers, four keys.
 *
 * AND NOW THE EIGHT OFFICE FILE SERVER KEYS. Seven for the tab and one for the
 * screen that configures it, and they are eight rather than one for the reason
 * this file keeps pinning: reading a folder, taking a copy of a file out,
 * putting one in, asking for a deletion, answering those asks, browsing the
 * whole share, reading the audit trail, and holding the gateway's keys are
 * eight different powers over a file server in the studio's building. They all
 * start at Super Admin for a reason specific to this feature: on the day it
 * ships no gateway exists, so the tab is hidden and the keys are granted once
 * the office machine is actually there.
 *
 * Each one must reach Super Admin and nobody else, which is this studio's
 * standing rule for a new permission; the snapshot comparison below subtracts
 * exactly these. */
const SINCE_SNAPSHOT = [MANAGE, 'settings.email_delivery', 'report.remind', 'settings.nudges',
  'followup.mark_leave', 'followup.mark_idle', 'followup.mark_past_dates', 'settings.leave.manage',
  'server.view', 'server.download', 'server.upload', 'server.request_delete',
  'server.manage_requests', 'server.browse_all', 'server.view_audit', 'settings.server.manage',
  /* The ninth, added with the Submit Work upload. Super Admin like the rest,
     and for a reason specific to it: there is no "may submit work" key to imply
     it from — submitting is the state machine's assignee rule, not a grant —
     so a studio grants this to its pilot designations deliberately. */
  'server.submit_upload',
  /* And the Artist Report, which is stricter than the two reports beside it on
     purpose: it is a named list of people against their hours, downloadable as
     a file that leaves the building, so holding View Reports does not hand it
     over. */
  'report.artist_report',
  /* Onsight, the third kind of mark, Super Admin like the two beside it. It is
     the mildest of the three — no hours removed, no timesheet excused, no timer
     blocked — but it carries a RANGE, and a fortnight of somebody's attendance
     recorded in one press is a bigger statement than an afternoon's. */
  'followup.mark_onsight',
  /* The sign-in settings (Prompt 88). Super Admin, like every other settings
     key: it decides how long a remembered session lasts for the whole studio
     and whether password-reset mail may reach the roles Prompt 76 excludes. */
  'settings.auth',
  /* Seeing who was online after the evening cutoff (Prompt 90). The strictest
     read in the catalogue and marked dangerous, because it is the only one that
     is not reporting: the counted figure is hours and the Artist Report's key
     already covers it, while this is a list of when a NAMED PERSON was and was
     not at their machine between seven and eight. Reading your OWN needs no key
     at all — somebody whose hours the rule reduced is entitled to the evidence
     it used — so what this governs is reading somebody else's. */
  'time.view_presence',
  /* The studio's own list of what it is made of (Prompt 91). Super Admin and
     danger-flagged because a rename reaches every user and every future report
     at once, and deactivating one changes what the Add User form offers
     everybody. Putting a PERSON in a department is the lighter act and has its
     own, wider key — see WIDER_THAN_SUPER_ADMIN below. */
  'departments.manage',
  /* And the two heavier halves of Vacation mode. Approving somebody's booked
     time off, and reaching into days that have already excluded their hours,
     are both Super Admin until a studio hands them out. */
  'leave.approve', 'leave.manage_all',
  /* How long a chat attachment is kept before it is DELETED. Its own key
     rather than chat.settings for the reason the catalogue gives: the group
     size is a matter of taste, this one is a matter of somebody's work
     disappearing. Super Admin until a studio hands it to whoever watches the
     disk. */
  'settings.chat_retention',
  /* THE TIMESHEET DOWNLOAD, and it belongs in this list for the same reason the
     Artist Report does: reading one person's week on screen and walking out
     with a spreadsheet of the whole studio's months are different acts. The
     screen is auditable by being a screen; a file keeps working after the role
     that made it is taken away. So holding View All Timesheets does not hand
     this over, and it starts Super Admin until a studio gives it to whoever
     actually compiles the month. It widens nobody's reach either way — the
     rows are intersected with the requester's existing timesheet visibility. */
  'timesheet.export',
  /* THE STUDIO-WIDE SWITCH over editing an asset's name. Super Admin only, and
     a different key from the one that DOES the renaming (assets.rename, which
     is in the list below): the designations that may rename an asset are most
     of the studio, and if the switch lived behind that key every one of them
     could take the feature away from everybody else. Using a feature and
     deciding whether the studio has it are different acts. */
  'settings.asset_rename',
  /* THE ONE WAY ROUND THE EXACT-HOURS RULE. With Settings -> Time Sheet's hours
     rule on, a day must total exactly the required hours before it can be
     submitted and a line that would take it over is refused; a holder of this
     key may submit a day that is short or over. It is the only door in that
     rule — there is no per-day override and no "submit anyway" — so it starts
     with the Super Admin and a studio hands it to whoever handles the
     exceptions. Wider by default would make the rule advisory. */
  'timesheet.min_hours_exempt',
  /* THE TWO WAYS ROUND THE TIMESHEET ENTRY WINDOW (Prompt 65 Part B). The
     window — Settings -> Time Sheet's "days open" pair — now governs filing,
     editing, deleting AND submitting, so it can genuinely strand somebody who
     was away. These are the two answers: a standing key for whoever reconciles
     the period, and a one-day-one-person unlock that closes itself when the day
     is submitted. Both start with the Super Admin because both let hours reach
     a period that may already have been reported on; wider by default would
     make the window advisory. */
  'timesheet.backdate',
  'timesheet.unlock_day',
  /* READING SOMEBODY ELSE'S HISTORY (Prompt 65 Part C). history.view itself is
     NOT in this list and must not be: it reaches every designation by default,
     mirroring timesheet.own, because it is a person's own record and anything
     narrower would hide somebody's own week from them. This is the other half —
     a history card is a fuller picture of a working day than a timesheet is
     (what they had open, for how long, what happened to it), so it starts with
     the Super Admin and is scoped by the Time Sheet tab's own visibility union
     on top of that. */
  'history.view_others',
  /* THE DEFAULT PASSWORD AN ADMIN RESET GIVES OUT (Prompt 70). Super Admin only,
     and in this list rather than the one below because whoever holds it chooses
     the string that opens any account an administrator has just reset.

     GRANTABLE, unlike settings.permissions and settings.integrations, and the
     distinction is worth stating because those two are the only non-grantable
     keys in the catalogue. Each of them is a one-way door: one lets you give
     your own role every permission, the other mints a machine credential that
     ignores project scope. This one is neither — the value is useless without
     user.reset_password, and a reset is already refused against an account
     whose role holds settings.permissions unless you hold that too. So a studio
     may put it in a role group for the two or three people who run accounts.

     AND IT DOES NOT GRANT READING THE VALUE. Nothing reads it back, at any
     permission level: there is no route that unseals it. */
  'settings.default_password',
  /* THE TWO BACKUP KEYS. Both Super Admin only, and two rather than one because
     they are different risks: taking a backup produces a file on a server the
     studio already controls, while downloading one produces a copy of every
     password hash, every API token and every encrypted setting in the studio,
     on a laptop, for ever. An office manager who runs the Friday backup is not
     necessarily somebody who may carry that home, and a single key could not
     express the difference. Both are marked dangerous and both ask for the
     account's own password again at the moment of the action. */
  'backup.manage', 'backup.download',
  /* THE TWO REPORTING API KEYS (Prompt 80). Super Admin only, and two rather
     than one for the same shape of reason the two backup keys above are two:
     they are different risks.

     api.manage mints a credential that reads the studio's business data from
     outside the browser, with no session, no screen and no person attached. It
     is marked dangerous and asks for the holder's own password again at the
     moment of the action, exactly as the backup pair does — and the token it
     issues is shown once and stored only as a hash, so the act cannot be
     quietly repeated from the record.

     api.view_log is deliberately NOT implied by it. Noticing that a token is
     being used from an address nobody recognises is a watching job, and a
     studio may well want its office manager or its lead doing that without
     also being able to issue credentials. A single key could not express that,
     and folding the log into api.manage would have meant the only people who
     could spot a misused token were the people who issued it. */
  'api.manage', 'api.view_log',
  /* MANAGING THE PROJECT HOLD SWITCHES (Prompt 82) — "may this studio pause
     projects at all", which is a different act from projects.hold's "may I
     pause this project" and is listed below as deliberately wider. */
  'settings.project_hold',
  /* AND HOW TIME SPENT IS MEASURED (Prompt 85). Super Admin only, marked
     dangerous, and its own key rather than a field on the Asset Names screen
     for a reason the route makes unavoidable: requireSuperAdmin(key) admits a
     Super Admin OR anybody holding that key, so sharing settings.asset_rename
     would have meant everyone allowed to turn name editing on or off could
     also change the hours behind every Profit & Loss figure. Nothing recorded
     changes when it moves — the same work is simply costed against a longer or
     shorter figure — which is precisely why it is dangerous: there is no new
     row anywhere to notice. */
  'settings.time_measure',
  /* THE ON SITE EMPLOYEES TAB (Prompt 84) and FREELANCER STAGE MOVES
     (Prompt 86) switches. Both Super Admin only, both their own key for the
     same reason: deciding the studio HAS a feature is not the same act as
     using it, and the keys that govern using them are held by people who
     should not be able to take the screen or the controls away from everybody
     else. */
  'settings.onsite_tab',
  'settings.freelancer_stage',
  /* SEEING THE ON SITE EMPLOYEES TAB (Prompt 84) — the only new key that
     prompt needed, since followup.mark_onsight already governs marking and
     followup.mark_past_dates already governs past dates. */
  'onsite.view',
  /* KEEPING RECORDING PAST THE DAILY REQUIRED HOURS (Prompt 92). Super Admin
     only, danger-flagged, and the first key in this list that is an EXEMPTION
     rather than an ability — which is why it belongs with the strictest rather
     than the mildest of them. Holding it reopens, for one person, exactly the
     overcounting the daily stop was armed to end: their timers run to the close
     of the recording day and every hour past the requirement is counted. A
     studio will have somebody whose evening genuinely is work, so it is
     grantable; what it must not be is quiet. */
  'timer.beyond_daily_hours'];

/* THE KEYS THAT ARE DELIBERATELY NOT SUPER-ADMIN-ONLY, listed separately so
 * each exception is argued rather than hidden in the list above.
 *
 * leave.request  is ON FOR EVERYBODY, and has to be: the brief asks for
 *                Vacation mode "in every user's profile ... for all users who
 *                can fill a timesheet", and timesheet.own — the key that names
 *                that set — is itself the one permission in this application
 *                implied for every designation. A Super-Admin-only "book your
 *                own holiday" would be a feature nobody can use. The assertion
 *                below ties it to timesheet.own rather than to a hard-coded
 *                list, so if a studio ever narrows who may fill a timesheet,
 *                this fails and somebody decides on purpose.
 *
 * leave.view_team is ON FOR LEADS as well, through leadsTeam — the same
 *                capability asset.hold_any is implied by. It is a READ and
 *                nothing else: who is away, on the dashboard and as a chip on
 *                an assignee picker. A coordinator planning next fortnight's
 *                work needs to know who is on holiday, and does not thereby
 *                need to be able to send anybody on one.
 *
 * timesheet.tl_action is ON FOR THE ROLES THAT LEAD A TEAM, through the same
 *                leadsTeam capability, and for the same shape of reason: it is
 *                about recording YOUR OWN time, not about reaching anybody
 *                else's. A lead files their own project meeting and their own
 *                review time on their own timesheet; nothing it grants touches
 *                another person's week. Super-Admin-only would mean the one
 *                account in the studio that reviews the least work is the only
 *                one that can record reviewing it.
 *
 *                AND IT IS NOT THE WHOLE PERMISSION. Every endpoint behind it
 *                asks a second question the key cannot answer — does this
 *                person lead THIS project — through permissions.isProjectLead(),
 *                which includes Acting Team Leads. So granting it studio-wide
 *                still produces lines only for the projects each person
 *                actually leads. The width here is "this designation reviews
 *                work", which is exactly what leadsTeam says.
 *
 * assets.rename  IS ON FOR EXACTLY THE DESIGNATIONS THAT MAY ALREADY EDIT AN
 *                ASSET, through has('editAsset') — the same predicate asset.edit
 *                itself uses. The argument is "nobody gains anything on the day
 *                this ships, and nobody loses anything either": a studio that
 *                has decided a designation may change an asset's deadline, its
 *                priority and its brief has not been asked a new question by a
 *                name being editable too, and a Super-Admin-only default would
 *                have meant the one account least likely to be looking at the
 *                board is the only one that can correct a typo on it.
 *
 *                AND IT IS NOT THE WHOLE PERMISSION, in the same way
 *                timesheet.tl_action is not: every rename also goes through
 *                canViewAsset, so a contributor reaches the asset on their own
 *                desk and nothing else, and no designation reaches outside its
 *                own projectScope. On top of that there is a studio-wide switch
 *                (settings.asset_rename, in the Super-Admin-only list above),
 *                which is the control a studio uses if it would rather nobody
 *                renamed anything at all.
 *
 *                The assertion below ties it to asset.edit's own holders rather
 *                than to a hard-coded list, so if a studio ever narrows who may
 *                edit an asset, this fails and somebody decides on purpose.
 */
/* history.view   READING YOUR OWN RECORDED DAYS (Prompt 65 Part C). Wider than
 *                Super Admin on purpose and by the same argument as
 *                leave.request: it is a statement about your own time and
 *                nobody else's. It mirrors timesheet.own, which is itself
 *                implied for every designation, and the assertion below ties it
 *                to that key's own holders rather than to a hard-coded list — so
 *                if a studio ever narrows who may fill a timesheet, this fails
 *                and somebody decides on purpose. The half that reads SOMEBODY
 *                ELSE'S history is history.view_others, which is in
 *                SINCE_SNAPSHOT with the rest of the Super-Admin-only keys.
 */
/* timesheet.project_meeting
 *                TIME YOU SPENT IN A MEETING ABOUT A PROJECT YOU ARE ON
 *                (Prompt 67 Part B). Wider than Super Admin on purpose, by the
 *                same argument as history.view above and for the same reason:
 *                it is a statement about your own time and nobody else's, and
 *                the brief asks for every role that can add a timesheet line
 *                today — which is every role, because timesheet.own is implied
 *                for all of them. The assertion below ties it to timesheet.own's
 *                own holders rather than to a hard-coded list, so if a studio
 *                ever narrows who may fill a timesheet, this fails and somebody
 *                decides on purpose.
 *
 *                HOLDING IT REACHES NOTHING ON ITS OWN. The server asks two
 *                further questions the key cannot answer: is the project one
 *                this person can see, and are they NOT its lead. A lead's
 *                meeting time is TL Action, which is the key above and is
 *                narrower on purpose.
 */
const WIDER_THAN_SUPER_ADMIN = ['leave.request', 'leave.view_team', 'timesheet.tl_action',
  'timesheet.project_meeting',
  /* users.assign_department IS WIDER ON PURPOSE (Prompt 91), and the brief says
     so: "every role that can add or edit users today plus Super Admin". It
     reads has('manageUsers') — the same condition user.add, user.edit and
     user.delete all read — so the designations that already fill in somebody's
     record can fill in this part of it too. Deciding what the departments ARE
     is the separate, stricter key. */
  'users.assign_department',
  'assets.rename', 'history.view',
  /* projects.hold IS WIDER ON PURPOSE (Prompt 82), and the brief says so: its
     default is "every role that can edit a project today plus Super Admin".
     It reads has('createProject') — the same condition project.edit,
     project.delete and project.close all read — so the eight designations that
     can already edit a project can hold one, and no studio has to grant
     anything to keep working. A Super-Admin-only default would have meant a
     production manager who can rename a project and close it cannot pause it,
     which is the wrong shape of the three.
     
     A test below asserts this key's holders are EXACTLY project.edit's, so
     "the same as editing" is pinned rather than described. */
  'projects.hold',
  /* freelancers.move_stage IS WIDER ON PURPOSE TOO (Prompt 86 Part B), and for
     a reason with no alternative: Accept and Start and Submit are the
     assignee's own acts, and a freelancer has no login — so on their work
     those two can never be pressed by the person doing it, and the asset sits
     in Assigned for ever unless somebody internal presses them.
     
     Its default derives from outsource.manage rather than copying that key's
     list of twenty-five designations: whoever may hand work to a freelancer is
     who knows when that freelancer has started and finished it. A test below
     asserts the two sets are EXACTLY equal, so "as wide as outsourcing" is
     pinned rather than described.
     
     IT ALSO CARRIES THE MOVE-BACK, which is a genuine widening and is reported
     as one: moving an asset against the flow is otherwise the forced-status
     edit, which refuses anybody without asset.override_stage. It is confined
     to an asset a freelancer actually holds, to one step along the named
     table's own edges, and to a move that carries a reason. */
  'freelancers.move_stage',
  /* auth.remember_me IS THE WIDEST KEY IN THE CATALOGUE — every designation —
     and the brief asks for exactly that: it is non-restrictive, so it ships on.
     
     It is in this list rather than SINCE_SNAPSHOT because it is about its
     HOLDER'S OWN SESSION and grants no reach whatever: a remembered session is
     the same session an ordinary sign-in gets, bound by every rule that governs
     one — a forced password change still blocks the screen, a deactivated
     account is still refused, permissions are still read per request, and the
     session can be ended from the holder's own Profile or revoked by a Super
     Admin. What the key is for is the studio that wants to withhold it from a
     designation working on a shared machine, which is a decision to make rather
     than a default to impose. A test in tests/remember-me.test.js asserts every
     role holds it, so "non-restrictive" is pinned rather than described. */
  'auth.remember_me',
  /* timer.auto_resume IS AS WIDE AS auth.remember_me, and for the same reason:
     it grants nothing its holder cannot already do.
     
     Starting a timer is not gated by a key at all — a person starts work on an
     asset assigned to them, and the only question the route asks is whether it
     is theirs. So this key does not decide whether their clock may run; it
     decides whether the morning's sweep presses Start FOR them, on the round
     they were already recording when the day ended. A role without it is left
     pressing Resume itself, which is what every role does today.
     
     It exists as a key rather than being unconditional so a studio CAN withhold
     it — from a designation sharing a machine, say, or one whose evenings it
     would rather see a deliberate click for. The brief asks for "every role that
     can start timers today plus Super Admin", and since starting is ungated,
     that reading is everybody.
     
     A test in tests/timer-resume.test.js drives the refusal end to end, so
     "without the key the round stays down" is pinned rather than described. */
  'timer.auto_resume'];

/* PROMPT 72'S SPLIT KEY: a fourth category, and it needs one for the same reason the
 * third did.
 *
 * integration.send_to_tech_art is not SINCE_SNAPSHOT, because it is deliberately not
 * Super-Admin-only. It is not WIDER_THAN_SUPER_ADMIN either: every member of that list is
 * asserted to be about its holder's own time or a label on work they can already edit,
 * and sending work out of the studio is neither. And it is not a view key — it changes
 * something.
 *
 * WHAT IT IS: a key CARVED OUT OF ONE THAT ALREADY PERMITTED THE ACT. Before this
 * release, integration.send_to_dev covered both destinations — the Send to Dev & QA modal
 * carried a dropdown whose second option was a Tech Art hand-off, and the key's own
 * description said "a partial drop or a Tech Art hand-off". Every designation holding it
 * could already send work to Tech Art.
 *
 * So its holders are EXACTLY that key's holders: nobody gains an ability, nobody loses
 * one, and the split exists so that a Super Admin can now narrow one without the other —
 * which is precisely what they could not do while it was one key. The equality is
 * asserted below rather than described, because "nobody loses what they had" is the kind
 * of claim that is easy to write and easy to get wrong.
 *
 * A key split this way in future belongs here with its parent named. A key that merely
 * happens to be wide does not. */
const SPLIT_FROM = { 'integration.send_to_tech_art': 'integration.send_to_dev' };
const SPLIT_KEYS = Object.keys(SPLIT_FROM);

/* PROMPT 61'S VIEW KEYS: a third category, and they need one.
 *
 * They are not SINCE_SNAPSHOT, because they are deliberately NOT
 * Super-Admin-only — the whole promise is that whoever could already reach a
 * screen through the key that CHANGES it keeps reaching it, so each view key is
 * implied by exactly the holders of its area's write keys. And they are not
 * WIDER_THAN_SUPER_ADMIN either: that list is about keys that reach further than
 * the Super Admin tier ON PURPOSE for a reason argued per key, and each of its
 * members is asserted to be about its holder's own time. A view key is a
 * different claim — it reaches exactly as far as the writes it shadows.
 *
 * HAND-LISTED AND THEN CHECKED AGAINST src/permission-areas.js, rather than
 * derived from it. Derived, this list would agree with the model by
 * construction and could not notice a key leaving the model; written out, it is
 * an independent statement and the assertion below is what ties the two
 * together. That is the same reason SNAPSHOT itself is a literal.
 */
const VIEW_KEYS = [
  'project.view',
  'chat.settings_view',
  'timesheet.options_view',
  'settings.branding_view',
  'settings.chat_retention_view',
  'settings.email_config_view',
  'settings.email_delivery_view',
  'settings.integrations_view',
  'settings.ip_allowlist_view',
  'settings.ip_blocklist_view',
  'settings.leave.view',
  'settings.mis_access_view',
  'settings.nudges_view',
  'settings.permissions_view',
  'settings.recording_hours_view',
  'settings.reference_view',
  'settings.role_groups_view',
  'settings.roles_view',
  'settings.server.view',
  'settings.theme_view',
  'settings.working_hours_view',
];

test('the keys that are wider than Super Admin are wider on purpose', () => {
  const holdersOf = (key) => roles.roleKeys().filter((k) => {
    const def = roles.roleDef(k);
    return def && catalog.BY_KEY.get(key).impliedBy(def);
  });

  /* Booking your own time off reaches exactly the people who can fill a
     timesheet — asserted as a set comparison, not as a list, so the two cannot
     drift apart without this failing. */
  assert.deepStrictEqual(holdersOf('leave.request'), holdersOf('timesheet.own'),
    'leave.request must reach exactly the designations that can fill a timesheet');
  assert.ok(holdersOf('leave.request').length > 1,
    'and that is more than the Super Admin, or Vacation mode is a feature nobody can use');

  /* Reading who is away reaches the leads and the Super Admin, and nobody who
     merely contributes. */
  const viewers = holdersOf('leave.view_team');
  assert.ok(viewers.includes('super_admin'), 'the Super Admin sees team leave');
  for (const key of viewers) {
    const def = roles.roleDef(key);
    assert.ok(def.leadsTeam || def.managePermissions,
      `${key} sees team leave only by leading a team or administering the studio`);
  }
  assert.ok(viewers.some((k) => k !== 'super_admin'), 'and a lead is among them');

  /* Logging your own lead time reaches the leads and the Super Admin, and
     nobody who merely contributes — the same shape as leave.view_team above,
     and asserted as the RULE rather than as a list, so a designation added
     later with leadsTeam gets it and one without does not. */
  const loggers = holdersOf('timesheet.tl_action');
  assert.ok(loggers.includes('super_admin'), 'the Super Admin holds it');
  assert.ok(loggers.includes('team_lead'), 'and so does a Team Lead');
  for (const key of loggers) {
    const def = roles.roleDef(key);
    assert.ok(def.leadsTeam || def.managePermissions,
      `${key} logs TL Action time only by leading a team or administering the studio`);
  }
  assert.ok(!loggers.includes('game_artist'), 'and an artist does not');

  /* EDITING A NAME REACHES EXACTLY THE DESIGNATIONS THAT MAY EDIT AN ASSET —
     asserted as a set comparison, not as a list, so the two cannot drift apart
     without this failing. */
  assert.deepStrictEqual(holdersOf('assets.rename'), holdersOf('asset.edit'),
    'Edit Asset Name must reach exactly the designations that may edit an asset');
  assert.ok(holdersOf('assets.rename').includes('super_admin'), 'the Super Admin holds it');
  assert.ok(!holdersOf('assets.rename').includes('art_director'),
    'and Creative Direction, which gives direction as feedback, does not');

  /* READING YOUR OWN HISTORY REACHES EXACTLY THE PEOPLE WHO CAN FILL A
     TIMESHEET, as a set comparison for the same reason leave.request's is: the
     two must not drift apart, and "every role that can use the Timesheet today"
     is what the brief asked for. */
  assert.deepStrictEqual(holdersOf('history.view'), holdersOf('timesheet.own'),
    'history.view must reach exactly the designations that can fill a timesheet');
  assert.ok(holdersOf('history.view').length > 1, 'which is more than the Super Admin');
  /* AND THE OTHER HALF IS NOT WIDE. Reading somebody else's history is a
     different act and stays with the Super Admin. */
  assert.deepStrictEqual(holdersOf('history.view_others'), ['super_admin']);

  /* AND LOGGING A PROJECT MEETING REACHES THE SAME SET, for the same reason and
     tied the same way: the brief asked for every role that can add a timesheet
     line today, which is every role that holds timesheet.own. A studio that
     narrows one must decide about the other on purpose. */
  assert.deepStrictEqual(holdersOf('timesheet.project_meeting'), holdersOf('timesheet.own'),
    'timesheet.project_meeting must reach exactly the designations that can fill a timesheet');
  /* AND IT IS WIDER THAN TL ACTION, which is the point of the pair: a lead logs
     the same meeting through the narrower key, and the server decides which of
     the two applies per PROJECT rather than per designation. */
  assert.ok(holdersOf('timesheet.project_meeting').length
    > holdersOf('timesheet.tl_action').length,
  'more designations can log a meeting than can log TL Action');

  /* NONE OF THEM IS AN APPROVAL, A CANCELLATION, OR A REACH INTO SOMEBODY
     ELSE'S WEEK. That is what makes "wider than Super Admin" defensible for
     all four: each is about your own time, about reading who is away, or about
     a label on work the holder can already edit. */
  for (const key of WIDER_THAN_SUPER_ADMIN) {
    assert.ok(!['leave.approve', 'leave.manage_all', 'timesheet.team', 'timesheet.all']
      .includes(key), `${key} reaches only its holder's own time`);
  }

  /* AND A SPLIT KEY REACHES EXACTLY ITS PARENT'S HOLDERS. Not a subset, which would take
     away an act a designation can perform today; not a superset, which would hand it to
     somebody who could not do it yesterday. An equality, because the promise is that the
     split changed who may do nothing at all — only who may be stopped. */
  for (const [key, parent] of Object.entries(SPLIT_FROM)) {
    assert.deepStrictEqual(holdersOf(key), holdersOf(parent),
      `${key} must reach exactly the designations that hold ${parent}`);
    assert.ok(holdersOf(key).length > 1,
      `${key} is not Super-Admin-only, which is why it is in this category`);
  }
});

test('the view keys reach exactly as far as the writes they shadow', () => {
  /* THE PROMISE OF PROMPT 61, as one assertion per area: nothing changes for
     any existing role. A role that could reach a screen yesterday because it
     held the key that CHANGES that screen must reach it today, and a role that
     could not must still not.

     SO IT IS AN EQUALITY, NOT A SUPERSET. A view key whose holders were a
     strict superset of its writes' would be handing a screen to somebody who
     could not see it yesterday — additive, but not "nothing changes", and the
     studio asked for the second. The one exception is the C-class area, where
     the read was ALREADY open to everybody over the API and the key is what
     says so out loud. */
  const { AREAS } = require('../src/permission-areas');
  const holdersOf = (key) => roles.roleKeys().filter((k) => {
    const def = roles.roleDef(k);
    return def && catalog.BY_KEY.get(key).impliedBy(def);
  }).sort();

  /* THE HAND-WRITTEN LIST AND THE MODEL AGREE. Either one changing without the
     other is what this catches — a view key added to the model and never built,
     or built and never accounted for here. */
  assert.deepStrictEqual([...VIEW_KEYS].sort(),
    AREAS.filter((a) => a.addView).map((a) => a.addView).sort(),
    'every view key the area model declares is accounted for here, and vice versa');

  for (const area of AREAS.filter((a) => a.addView)) {
    assert.ok(catalog.BY_KEY.has(area.addView),
      `${area.addView} is in the catalogue, or the area model is describing a plan`);
    const view = holdersOf(area.addView);
    const writes = [...new Set(area.writes.flatMap(holdersOf))].sort();
    if (area.class === 'C') {
      /* THE ONE C-CLASS AREA. GET /api/projects had no key at all, so the read
         was open to every signed-in person within their scope — and the artist's
         own board needs it. Implied for everybody is therefore what "reproduces
         today exactly" means here, and it is wider than the writes on purpose. */
      assert.deepStrictEqual(view, roles.roleKeys().sort(),
        `${area.addView} is implied for every designation, as the read already was`);
      continue;
    }
    assert.deepStrictEqual(view, writes,
      `${area.addView} reaches exactly the designations that can change ${area.label}`);
  }

  /* AND NO VIEW KEY IS A WRITE KEY'S EQUAL IN POWER: each one is grantable on
     its own, which is what makes a view-only role possible at all. */
  for (const key of VIEW_KEYS) {
    assert.notStrictEqual(catalog.BY_KEY.get(key).grantable, false,
      `${key} can be granted by itself — that is the view-only role`);
  }
});

test('holding a project is exactly as wide as editing one', () => {
  /* THE CLAIM THE WIDER_THAN_SUPER_ADMIN COMMENT MAKES, pinned rather than
     described (Prompt 82). projects.hold's default is meant to be "whoever can
     edit a project today", so the two holder sets are compared directly — and
     if somebody narrows project.edit later, this fails and the decision about
     holding gets made on purpose rather than inherited by accident. */
  const holders = (key) => roles.roleKeys()
    .filter((k) => {
      const def = roles.roleDef(k);
      return def && catalog.BY_KEY.get(key).impliedBy(def);
    })
    .sort();
  const hold = holders('projects.hold');
  assert.deepStrictEqual(hold, holders('project.edit'),
    'a hold is as wide as the pencil, and no wider');
  assert.ok(hold.includes('super_admin'), 'and the Super Admin tier is in it');
  assert.ok(hold.length > 1, 'and it is genuinely wider than the Super Admin alone');

  /* AND IT IS GRANTABLE, so a studio that wants it narrower or wider can put
     it in a role group. Only two keys in the catalogue are not. */
  assert.ok(catalog.grantableKeys().includes('projects.hold'));
});

test('every key added since the snapshot is Super Admin only', () => {
  const added = catalog.KEYS.filter((k) => !SNAPSHOT.roles.super_admin.includes(k))
    .filter((k) => !WIDER_THAN_SUPER_ADMIN.includes(k))
    .filter((k) => !VIEW_KEYS.includes(k))
    .filter((k) => !SPLIT_KEYS.includes(k));
  assert.deepStrictEqual(added.sort(), [...SINCE_SNAPSHOT].sort(),
    'a catalogue key was added without being accounted for here');
  assert.strictEqual(catalog.KEYS.length,
    SNAPSHOT.catalogueSize + SINCE_SNAPSHOT.length + WIDER_THAN_SUPER_ADMIN.length
    + VIEW_KEYS.length + SPLIT_KEYS.length);

  for (const key of SINCE_SNAPSHOT) {
    const entry = catalog.BY_KEY.get(key);
    assert.ok(entry, `${key} is in the catalogue`);
    const holders = roles.roleKeys().filter((k) => {
      const def = roles.roleDef(k);
      return def && entry.impliedBy(def);
    });
    assert.deepStrictEqual(holders, ['super_admin'],
      `${key} must start with the Super Admin tier alone`);
  }
  assert.strictEqual(catalog.BY_KEY.get(MANAGE).label, 'Manage Role Groups');
});

test('THE SNAPSHOT: with no groups defined, every role is unchanged',
  { skip: cfg ? false : SKIP_REASON }, async () => {
  /* Against a fresh schema and the real module, exactly as the snapshot was
     taken — so this compares the seeding path with itself across the change
     rather than comparing two different ways of asking. */
  await resetSchema(cfg);
  const server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'rgsnap' });
  try {
    const db = dbFor(cfg);
    const rolePermissions = require('../src/role-permissions');
    assert.ok(Object.keys(SNAPSHOT.roles).length >= 60, 'the snapshot covers the studio');

    for (const [roleKey, expected] of Object.entries(SNAPSHOT.roles)) {
      const held = await rolePermissions.effectiveFor(db, roleKey);
      /* BOTH LISTS ARE SUBTRACTED. SINCE_SNAPSHOT is the Super-Admin-only
         additions; WIDER_THAN_SUPER_ADMIN is the keys that reach further on
         purpose, and they reach the Super Admin too — so leaving
         them in would read as "super_admin changed" for a change argued and
         asserted twenty lines above. The test above is what holds their width;
         this one is about everything that did NOT change. */
      /* AND THE SPLIT KEYS, for the same reason as the other two lists: they reach
         designations the snapshot predates, by an equality argued and asserted above. */
      const added = [...SINCE_SNAPSHOT, ...WIDER_THAN_SUPER_ADMIN, ...VIEW_KEYS, ...SPLIT_KEYS];
      const now = [...held].filter((k) => !added.includes(k)).sort();
      assert.deepStrictEqual(now, expected,
        `${roleKey} changed: +${now.filter((k) => !expected.includes(k))} `
        + `-${expected.filter((k) => !now.includes(k))}`);
    }

    /* AND THE TABLES ARE EMPTY. The migration seeds no groups, which is what
       makes the comparison above a statement about the feature rather than
       about this fixture. */
    for (const table of ['role_groups', 'role_group_members', 'role_group_permissions']) {
      const [{ n }] = await sql(cfg, `SELECT COUNT(*) AS n FROM ${table}`);
      assert.strictEqual(Number(n), 0, `${table} must start empty`);
    }
  } finally { stopServer(server); }
});

/* A db handle the real modules can use, over the suite's own sql() helper.
 *
 * NOT src/db.js: that builds a connection POOL at require time from the
 * environment, and a pool in the test process outlives the test — node --test
 * waits for the event loop to drain, so the first version of this hung for ten
 * minutes with every assertion already passed. This opens and closes a
 * connection per query, which is slower and finishes.
 *
 * It speaks the same $1 dialect src/db.js does, translated the same way: each
 * placeholder becomes a ? and the parameters are reordered by appearance, so a
 * statement written for the application runs here unchanged. */
function dbFor(c) {
  return {
    query: async (statement, params = []) => {
      const order = [];
      const sqlText = statement.replace(/\$(\d+)/g, (m, n) => { order.push(Number(n)); return '?'; });
      const args = order.map((n) => params[n - 1]);
      const rows = await sql(c, sqlText, args);
      return { rows: Array.isArray(rows) ? rows : [], result: rows };
    },
  };
}

// ===========================================================================
// 2. THE MODULE: validation, with no server.
// ===========================================================================

test('a group is one of three kinds, and nothing else', () => {
  assert.deepStrictEqual(roleGroups.KINDS, ['department', 'level', 'custom']);
  for (const kind of roleGroups.KINDS) assert.strictEqual(roleGroups.validateKind(kind).ok, true);
  for (const bad of ['', null, 'team', 'DEPARTMENT ', 'squad']) {
    const v = roleGroups.validateKind(bad);
    if (bad === 'DEPARTMENT ') {
      assert.strictEqual(v.ok, true, 'case and spaces are tolerated');
      continue;
    }
    assert.strictEqual(v.ok, false, `${JSON.stringify(bad)} is not a kind`);
    assert.strictEqual(v.field, 'kind');
  }
});

test('a name is required, trimmed and bounded', () => {
  assert.strictEqual(roleGroups.validateName('  Supervision  ').name, 'Supervision');
  for (const bad of ['', '   ', null, undefined]) {
    assert.strictEqual(roleGroups.validateName(bad).ok, false);
  }
  const long = roleGroups.validateName('x'.repeat(roleGroups.NAME_MAX + 1));
  assert.strictEqual(long.ok, false);
  assert.strictEqual(roleGroups.validateName('x'.repeat(roleGroups.NAME_MAX)).ok, true);
});

test('unknown keys and duplicates: refused by name, collapsed quietly', () => {
  const holds = new Set(catalog.KEYS);
  const unknown = roleGroups.validatePermissions(['review.tl', 'not.a.key'], holds);
  assert.strictEqual(unknown.ok, false);
  assert.strictEqual(unknown.status, 400);
  assert.match(unknown.error, /not\.a\.key/, 'the typo is named rather than dropped');

  /* A DUPLICATE IS NOT AN ERROR: sending a key twice is asking for it to be
     granted, which it is. Collapsed rather than refused. */
  const dupes = roleGroups.validatePermissions(['review.tl', 'review.tl', 'asset.add'], holds);
  assert.strictEqual(dupes.ok, true);
  assert.deepStrictEqual(dupes.permissions.sort(), ['asset.add', 'review.tl']);

  const badRoles = roleGroups.validateRoles(['team_lead', 'wizard']);
  assert.strictEqual(badRoles.ok, false);
  assert.match(badRoles.error, /wizard/);
  const dupeRoles = roleGroups.validateRoles(['team_lead', 'team_lead']);
  assert.deepStrictEqual(dupeRoles.roles, ['team_lead']);
});

test('the two bootstrap keys can never be granted through a group', () => {
  /* THE ESCALATION RULE, at its root: a group that could grant the group screen
     or the role screen could add its own members to a group granting
     everything. Refused even for an editor who holds both. */
  assert.deepStrictEqual(roleGroups.NEVER_GRANTABLE,
    ['settings.permissions', 'settings.role_groups']);
  const everything = new Set(catalog.KEYS);
  for (const key of roleGroups.NEVER_GRANTABLE) {
    const v = roleGroups.validatePermissions([key], everything);
    assert.strictEqual(v.ok, false, `${key} must be refused`);
    assert.strictEqual(v.status, 400);
    assert.ok(!roleGroups.grantable(key), `grantable(${key}) must be false`);
  }
});

test('nobody grants through a group what they do not hold themselves', () => {
  const modest = new Set(['asset.add']);
  const v = roleGroups.validatePermissions(['asset.add', 'asset.delete'], modest);
  assert.strictEqual(v.ok, false);
  assert.strictEqual(v.status, 403, 'that is a refusal about the person, not the request');
  assert.match(v.error, /do not hold it yourself/);
  assert.strictEqual(roleGroups.validatePermissions(['asset.add'], modest).ok, true);
});

test('every catalogue key except the two bootstrap keys is grantable by a group', () => {
  /* THE BRIEF ASKS THAT EVERY KEY BE GRANTABLE THROUGH A GROUP. Asserted over
     the whole catalogue rather than a sample, so a key added later with a shape
     this layer cannot carry fails here. */
  const everything = new Set(catalog.KEYS);
  const refused = catalog.KEYS.filter((k) => !roleGroups.validatePermissions([k], everything).ok);
  /* Sorted on both sides: `refused` comes back in CATALOGUE order and
     NEVER_GRANTABLE is written in the order the two keys are explained in, and
     this test is about the set rather than the order. */
  assert.deepStrictEqual(refused.sort(), [...roleGroups.NEVER_GRANTABLE].sort(),
    'exactly the two bootstrap keys are refused, and every other key can be granted');
  const batch = roleGroups.validatePermissions(
    catalog.KEYS.filter((k) => roleGroups.grantable(k)), everything);
  assert.strictEqual(batch.ok, true, 'and all of them at once');
  assert.strictEqual(batch.permissions.length, catalog.KEYS.length - 2);
});

// ===========================================================================
// 3. AGAINST A LIVE SERVER: the union, and every way it changes.
// ===========================================================================

test('role groups, end to end', { skip: cfg ? false : SKIP_REASON }, async (t) => {
  let server;
  const tok = {};
  const id = {};
  const as = (who, p, o = {}) => api(server.base, p, { ...o, token: tok[who] });
  const login = async (email) => (await api(server.base, '/auth/login',
    { method: 'POST', body: { email, password: PASSWORD } })).body.token;
  /* WHAT THIS SESSION MAY DO, asked of the server on the token it already has.
     /auth/me is what the page polls, so this is the same answer a signed-in
     browser gets without re-authenticating — which is how every "takes effect
     on the existing token" claim below is measured. */
  const permsOf = async (who) => new Set((await as(who, '/auth/me')).body.user.permissions);
  const makeGroup = async (body) => {
    const r = await as('root', '/role-groups', { method: 'POST', body });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    return r.body.group;
  };
  const setPerms = (groupId, permissions) => as('root',
    `/role-groups/${groupId}/permissions`, { method: 'PUT', body: { permissions } });
  const setRoles = (groupId, roles) => as('root',
    `/role-groups/${groupId}/roles`, { method: 'PUT', body: { roles } });

  t.before(async () => {
    await resetSchema(cfg);
    server = await startServer(cfg, { BOOTSTRAP_TOKEN: 'rgroups' });
    await api(server.base, '/auth/bootstrap', { method: 'POST',
      body: { token: 'rgroups', name: 'Root', email: 'root@rg.test', password: PASSWORD } });
    tok.root = await login('root@rg.test');
    const mk = async (who, role) => {
      const r = await as('root', '/users', { method: 'POST',
        body: { name: who, email: `${who}@rg.test`, role, password: PASSWORD } });
      assert.strictEqual(r.status, 201, `${role}: ${JSON.stringify(r.body)}`);
      id[who] = r.body.user.id;
      tok[who] = await login(`${who}@rg.test`);
    };
    await mk('lead', 'team_lead');
    await mk('artist', 'game_artist');
    await mk('producer', 'producer');
  });
  t.after(() => stopServer(server));

  await t.test('a role outside every group is untouched by one existing', async () => {
    const before = await permsOf('artist');
    const group = await makeGroup({ name: 'Leads', kind: 'level', description: 'Lead level' });
    await setPerms(group.id, ['pnl.actual']);
    await setRoles(group.id, ['team_lead']);

    const after = await permsOf('artist');
    assert.deepStrictEqual([...after].sort(), [...before].sort(),
      'the artist is in no group and nothing about them moved');
    assert.ok(!after.has('pnl.actual'));
    id.leads = group.id;
  });

  await t.test('THE UNION: the role\'s own, plus the group\'s', async () => {
    const own = new Set((await as('root', '/permissions/roles/team_lead')).body.role
      .permissions.filter((p) => p.enabled).map((p) => p.key));
    assert.ok(!own.has('pnl.actual'), 'the role does not hold it in its own right');

    const held = await permsOf('lead');
    assert.ok(held.has('pnl.actual'), 'but it is held through the group');
    for (const key of own) {
      assert.ok(held.has(key), `${key}: the role's own permissions all survive the union`);
    }
    assert.strictEqual(held.size, own.size + 1, 'and the group added exactly the one key');
  });

  await t.test('two groups combine, and removing one leaves the other', async () => {
    const second = await makeGroup({ name: 'Art Department', kind: 'department' });
    await setPerms(second.id, ['report.view', 'pnl.actual']);
    await setRoles(second.id, ['team_lead', 'game_artist']);
    id.art = second.id;

    const lead = await permsOf('lead');
    assert.ok(lead.has('pnl.actual') && lead.has('report.view'),
      'the lead is in both groups and holds the union of them');
    const artist = await permsOf('artist');
    assert.ok(artist.has('report.view') && artist.has('pnl.actual'),
      'the artist is in one of them');

    /* pnl.view is granted by BOTH. Taking it out of one must not take it away,
       which is the property that makes a union a union rather than a last-write. */
    await setPerms(second.id, ['report.view']);
    const still = await permsOf('lead');
    assert.ok(still.has('pnl.actual'), 'still granted by the other group');
    const artistNow = await permsOf('artist');
    assert.ok(!artistNow.has('pnl.actual'), 'but the artist, in only that group, loses it');
    assert.ok(artistNow.has('report.view'));
  });

  await t.test('a permission granted by a group arrives through the real gate', async () => {
    /* NOT JUST IN THE SET — through requirePermission. report.view is what the
       Efficiency endpoint asks for, so this is the permission doing its job
       rather than appearing in a list.
       
       Asserted as "not 403" rather than as 200: the endpoint may answer 400 for
       a missing filter, and what is under test is the GATE. */
    const granted = await as('artist', '/reports/efficiency');
    assert.notStrictEqual(granted.status, 403,
      `the artist is past the gate through the group: ${JSON.stringify(granted.body)}`);
    const refused = await as('producer', '/reports/efficiency');
    assert.strictEqual(refused.status, 403, 'and a role in no group is not');
  });

  await t.test('removing a role from a group takes effect on the token it holds', async () => {
    assert.ok((await permsOf('artist')).has('report.view'));
    const r = await setRoles(id.art, ['team_lead']);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.removed, ['game_artist']);
    assert.ok(!(await permsOf('artist')).has('report.view'),
      'no sign-out: authenticate() resolves permissions per request');
    assert.strictEqual((await as('artist', '/reports/efficiency')).status, 403,
      'and the route refuses it again');
  });

  await t.test('withdrawing a permission from a group takes effect at once', async () => {
    assert.ok((await permsOf('lead')).has('report.view'));
    await setPerms(id.art, []);
    assert.ok(!(await permsOf('lead')).has('report.view'));
    assert.ok((await permsOf('lead')).has('pnl.actual'), 'the other group is unaffected');
  });

  await t.test('deleting a group says what will be lost, then takes it away', async () => {
    const impact = await as('root', `/role-groups/${id.leads}/impact`);
    assert.strictEqual(impact.status, 200, JSON.stringify(impact.body));
    const forLead = impact.body.losses.find((l) => l.role === 'team_lead');
    assert.ok(forLead, `the member role is listed: ${JSON.stringify(impact.body.losses)}`);
    assert.deepStrictEqual(forLead.lost, ['pnl.actual']);
    assert.ok(forLead.lostLabels[0], 'and in words, not only in keys');

    const gone = await as('root', `/role-groups/${id.leads}`, { method: 'DELETE' });
    assert.strictEqual(gone.status, 200, JSON.stringify(gone.body));
    assert.ok(!(await permsOf('lead')).has('pnl.actual'),
      'the grant is gone on the existing token');

    /* NO ORPHANS. The members and the grants cascade with the group row. */
    for (const table of ['role_group_members', 'role_group_permissions']) {
      const [{ n }] = await sql(cfg,
        `SELECT COUNT(*) AS n FROM ${table} WHERE group_id = ?`, [id.leads]);
      assert.strictEqual(Number(n), 0, `${table} kept a row for a deleted group`);
    }
  });

  await t.test('a permission the role holds in its own right is not reported as a loss', async () => {
    /* The impact view is per role and only counts what would ACTUALLY go. A
       warning that over-reported would be noise. */
    const group = await makeGroup({ name: 'Overlap', kind: 'custom' });
    await setPerms(group.id, ['review.tl']);           // team_lead holds this already
    await setRoles(group.id, ['team_lead']);
    const impact = await as('root', `/role-groups/${group.id}/impact`);
    assert.deepStrictEqual(impact.body.losses, [],
      'nothing is lost, because the role holds it anyway');
    await as('root', `/role-groups/${group.id}`, { method: 'DELETE' });
    assert.ok((await permsOf('lead')).has('review.tl'), 'and it really does keep it');
  });

  await t.test('the role view shows which group each inherited permission came from', async () => {
    const group = await makeGroup({ name: 'Supervision', kind: 'department' });
    await setPerms(group.id, ['pnl.actual']);
    await setRoles(group.id, ['team_lead']);

    const view = (await as('root', '/permissions/roles/team_lead')).body.role;
    /* CONTAINS, not equals: team_lead is still in Art Department from the case
       above — which is the ordinary state of a studio, a role in more than one
       group, and the thing this view has to render. What IS exact is where the
       inherited key comes from, because only one group grants it. */
    assert.ok(view.groups.map((g) => g.name).includes('Supervision'),
      `the view names the groups: ${view.groups.map((g) => g.name).join(', ')}`);
    assert.ok(view.groups.every((g) => typeof g.grants === 'number'),
      'with how much each one grants');
    const row = view.permissions.find((p) => p.key === 'pnl.actual');
    assert.deepStrictEqual(row.inheritedFrom.map((g) => g.name), ['Supervision']);
    assert.strictEqual(row.enabled, false,
      'the CHECKBOX is the role\'s own answer — inherited is not stored against the role');

    /* AND THE EDITOR DOES NOT BAKE IT IN. Saving the role exactly as the screen
       shows it must leave the role's own set alone, or a group grant would
       become the role's permanently the first time anybody pressed Save. */
    const ticked = view.permissions.filter((p) => p.enabled).map((p) => p.key);
    const saved = await as('root', '/permissions/roles/team_lead',
      { method: 'PUT', body: { permissions: ticked } });
    assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
    assert.deepStrictEqual(saved.body.enabled, []);
    assert.deepStrictEqual(saved.body.disabled, []);
    const after = (await as('root', '/permissions/roles/team_lead')).body.role;
    assert.strictEqual(after.permissions.find((p) => p.key === 'pnl.actual').enabled, false,
      'still inherited rather than owned');
    assert.ok((await permsOf('lead')).has('pnl.actual'), 'and still held');
    id.supervision = group.id;
  });

  await t.test('a group grant survives the role switching the same key off', async () => {
    /* THE DOCUMENTED CONFLICT, pinned so it is a decision rather than a
       surprise: an explicit role-level "off" does not block a group grant,
       because the storage cannot tell a deliberate revoke from a key nobody
       ticked. See the note at the top of src/role-groups.js. */
    const own = (await as('root', '/permissions/roles/team_lead')).body.role
      .permissions.filter((p) => p.enabled).map((p) => p.key);
    assert.ok(own.includes('review.tl'));
    await as('root', '/permissions/roles/team_lead',
      { method: 'PUT', body: { permissions: own.filter((k) => k !== 'review.tl') } });
    assert.ok(!(await permsOf('lead')).has('review.tl'), 'off, with no group granting it');

    await setPerms(id.supervision, ['pnl.actual', 'review.tl']);
    assert.ok((await permsOf('lead')).has('review.tl'),
      'the group re-grants it — additive, and visible on the role view');
    const row = (await as('root', '/permissions/roles/team_lead')).body.role
      .permissions.find((p) => p.key === 'review.tl');
    assert.strictEqual(row.enabled, false, 'the role still does not hold it');
    assert.deepStrictEqual(row.inheritedFrom.map((g) => g.name), ['Supervision'],
      'and the view says where it comes from');

    // Put it back, so the cases after this one see an ordinary team lead.
    await as('root', '/permissions/roles/team_lead', { method: 'PUT', body: { permissions: own } });
    await setPerms(id.supervision, ['pnl.actual']);
  });

  await t.test('escalation is refused on the route, not only in the module', async () => {
    for (const key of roleGroups.NEVER_GRANTABLE) {
      const r = await setPerms(id.supervision, ['pnl.actual', key]);
      assert.strictEqual(r.status, 400, `${key}: ${JSON.stringify(r.body)}`);
      assert.strictEqual(r.body.field, 'permissions');
    }
    const unknown = await setPerms(id.supervision, ['not.a.key']);
    assert.strictEqual(unknown.status, 400);
    const badRole = await setRoles(id.supervision, ['wizard']);
    assert.strictEqual(badRole.status, 400);
    const dupe = await as('root', '/role-groups', { method: 'POST',
      body: { name: 'Supervision', kind: 'custom' } });
    assert.strictEqual(dupe.status, 409, 'and a name is unique');

    /* Nothing of that landed: the group still grants what it granted. */
    const group = (await as('root', '/role-groups')).body.groups
      .find((g) => g.id === id.supervision);
    assert.deepStrictEqual(group.permissions, ['pnl.actual']);
    assert.deepStrictEqual(group.roles.map((r) => r.key), ['team_lead']);
  });

  await t.test('403 without the key, and success on the same token after a grant', async () => {
    /* THE GATE, both ways, on ONE token — so what is being tested is the
       server resolving permissions per request rather than a fresh sign-in. */
    for (const path of ['/role-groups', '/role-groups/audit']) {
      assert.strictEqual((await as('lead', path)).status, 403, `${path} is gated`);
    }
    assert.strictEqual((await as('lead', '/role-groups', { method: 'POST',
      body: { name: 'Mine', kind: 'custom' } })).status, 403, 'and so is creating one');

    const held = (await as('root', '/permissions/roles/team_lead')).body.role
      .permissions.filter((p) => p.enabled).map((p) => p.key);
    const grant = await as('root', '/permissions/roles/team_lead',
      { method: 'PUT', body: { permissions: [...held, roleGroups.MANAGE_KEY] } });
    assert.strictEqual(grant.status, 200, JSON.stringify(grant.body));

    const now = await as('lead', '/role-groups');
    assert.strictEqual(now.status, 200, 'the same token now reaches it');
    /* AND THEIR OWN CEILING APPLIES: a lead cannot grant through a group a
       permission they do not hold. */
    assert.ok(!now.body.grantable.includes('asset.delete'),
      'the picker does not offer what they cannot grant');
    const beyond = await as('lead', `/role-groups/${id.supervision}/permissions`,
      { method: 'PUT', body: { permissions: ['asset.delete'] } });
    assert.strictEqual(beyond.status, 403, JSON.stringify(beyond.body));
    assert.match(beyond.body.error, /do not hold it yourself/);

    await as('root', '/permissions/roles/team_lead', { method: 'PUT', body: { permissions: held } });
    assert.strictEqual((await as('lead', '/role-groups')).status, 403, 'and it is taken back');
  });

  await t.test('every change is audited', async () => {
    const { entries } = (await as('root', '/role-groups/audit')).body;
    const actions = entries.map((e) => e.action);
    for (const action of ['created', 'members', 'permissions', 'deleted']) {
      assert.ok(actions.includes(action), `${action} is in the audit: ${actions.join(',')}`);
    }
    assert.ok(entries.every((e) => e.actor), 'and every entry names who did it');
    const created = entries.filter((e) => e.action === 'created');
    assert.ok(created.some((e) => e.group === 'Supervision'));
  });

  await t.test('deleting a designation forgets its group membership', async () => {
    const role = await as('root', '/reference/roles', { method: 'POST',
      body: { label: 'Temporary Designation', tier: 'contributor', group: 'Art' } });
    assert.strictEqual(role.status, 201, JSON.stringify(role.body));
    const key = role.body.entry.key;
    await setRoles(id.supervision, ['team_lead', key]);
    const [{ n: before }] = await sql(cfg,
      'SELECT COUNT(*) AS n FROM role_group_members WHERE role_key = ?', [key]);
    assert.strictEqual(Number(before), 1);

    const gone = await as('root', `/reference/roles/${encodeURIComponent(key)}`, { method: 'DELETE' });
    assert.strictEqual(gone.status, 200, JSON.stringify(gone.body));
    const [{ n: after }] = await sql(cfg,
      'SELECT COUNT(*) AS n FROM role_group_members WHERE role_key = ?', [key]);
    assert.strictEqual(Number(after), 0, 'no orphan membership for a deleted designation');
  });

  await t.test('renaming a group keeps its members and its grants', async () => {
    const r = await as('root', `/role-groups/${id.supervision}`, { method: 'PATCH',
      body: { name: 'Supervision & Direction', kind: 'level', description: 'Renamed' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.group.name, 'Supervision & Direction');
    assert.strictEqual(r.body.group.kind, 'level');
    assert.deepStrictEqual(r.body.group.permissions, ['pnl.actual']);
    assert.ok((await permsOf('lead')).has('pnl.actual'), 'and the grant still reaches the role');
  });

  await t.test('the migration is idempotent, and seeds no groups', async () => {
    /* Run again against a database that already has everything. The counts
       either side are what makes "idempotent" a measurement rather than a
       claim. */
    const counts = async () => {
      const out = {};
      for (const table of ['role_groups', 'role_group_members', 'role_group_permissions',
        'role_permissions']) {
        const [{ n }] = await sql(cfg, `SELECT COUNT(*) AS n FROM ${table}`);
        out[table] = Number(n);
      }
      return out;
    };
    const before = await counts();
    const second = await startServer(cfg, { BOOTSTRAP_TOKEN: 'again' });
    try {
      const after = await counts();
      assert.deepStrictEqual(after, before, 'a second migration changed rows');
    } finally { stopServer(second); }
  });
});

// ===========================================================================
// 4. THE PAGE: gated by the key, and honest about inheritance.
// ===========================================================================

test('the page gates the section on the key, never on a tier', () => {
  const PAGE = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

  /* BOTH HALVES, as everywhere else in this application: the section is drawn
     behind can('settings.role_groups') and every route behind
     requirePermission. The hidden section is a courtesy; the route is the lock. */
  assert.match(PAGE, /\$\{can\('settings\.role_groups'\) \? '<div id="roleGroupsSection"><\/div>' : ''\}/,
    'the section is drawn behind the key');
  assert.match(PAGE, /if\(can\('settings\.role_groups'\)\) await renderRoleGroups\(\);/,
    'and loaded behind it too');

  /* AND NOT ON A TIER. The screen must not ask what designation somebody holds;
     the server resolved their permissions and the page reads that answer. */
  const from = PAGE.indexOf('async function renderRoleGroups(){');
  const to = PAGE.indexOf("/* ---------- profile / change password ---------- */", from);
  assert.ok(from !== -1 && to > from, 'the section is in the page');
  const code = PAGE.slice(from, to).replace(/\/\*[\s\S]*?\*\//g, '');
  for (const leak of ['super_admin', 'tier', 'fullAccess(']) {
    assert.ok(!code.includes(leak), `the group screen must not decide on ${leak}`);
  }
  /* The picker's options come from the server's `grantable`, not from the
     catalogue the page happens to hold — so it cannot offer a key the write
     would refuse. */
  assert.match(code, /\(rgState\.grantable\|\|\[\]\)\.includes\(p\.key\)/);
  /* And deleting asks the server what will be lost rather than working it out. */
  assert.match(code, /\/impact/, 'the confirmation is built from the server\'s own answer');
  assert.match(code, /askConfirm\(\{/, 'and asked in the page\'s own modal');
  for (const native of ['prompt(', 'confirm(', 'alert(']) {
    assert.ok(!code.includes(native), `no native ${native} — it throws in the desktop app`);
  }
});

test('the role view marks an inherited permission without untickable boxes', () => {
  const PAGE = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const from = PAGE.indexOf('async function showRolePermissions(roleKey){');
  const to = PAGE.indexOf("/* ---------- role groups: the additive layer ---------- */", from);
  assert.ok(from !== -1 && to > from);
  const code = PAGE.slice(from, to);

  /* THE TAG NAMES THE GROUP, and the checkbox stays bound to the role's own
     answer — `state.enabled`, which the server fills from ownFor(). A box
     ticked by inheritance would be written back as the role's own on the next
     Save. */
  assert.match(code, /state\.inheritedFrom \|\| \[\]/);
  assert.match(code, /from a group: \$\{escapeHTML\(from\.map\(x=>x\.name\)\.join\(', '\)\)\}/);
  assert.match(code, /\$\{state\.enabled\?'checked':''\}/,
    'the checkbox follows the role\'s own set, not the effective one');
  assert.match(code, /held by inheritance only/,
    'and a key held ONLY through a group says so');

  /* NOT FADED. .pm-row.inherited dims to 62% and dot-underlines the label — it
     belongs to the per-user grant screen that was removed, and it reads as
     "disabled". An inherited permission is held. */
  assert.ok(!/\$\{from\.length\?' inherited'/.test(code),
    'the dimmed legacy class must not be reused for a permission that IS held');
  assert.match(code, /from-group/);
  assert.match(PAGE, /\.pm-row\.from-group\{background:var\(--info-t10\)/,
    'and its style is tokens, like every other colour in the page');
});

// ===========================================================================
// 5. THE COST: one query, and it does not grow.
// ===========================================================================

test('the group layer adds exactly one query per request, whatever the group count', () => {
  /* MEASURED, not asserted in prose. A counting db stands in for the pool and
   * reports how many statements effectiveFor() issues — which is what runs on
   * every authenticated request.
   *
   * THE STEADY STATE is what is being measured: role_permissions already holds
   * a row for every catalogue key, so topUpRole() finds nothing missing and
   * writes nothing. A role seeded before the catalogue grew costs its INSERTs
   * once and never again, which is the existing behaviour and not this layer's.
   */
  const fakeDb = (groups) => {
    const log = [];
    return {
      log,
      query: async (statement) => {
        log.push(statement.replace(/\s+/g, ' ').trim());
        if (/FROM role_permissions WHERE role_key = \$1 AND enabled = 1/.test(statement)) {
          return { rows: [{ permission_key: 'asset.add' }] };
        }
        if (/SELECT permission_key FROM role_permissions WHERE role_key/.test(statement)) {
          return { rows: catalog.KEYS.map((k) => ({ permission_key: k })) };
        }
        if (/FROM role_group_members gm/.test(statement)) {
          const rows = [];
          for (let g = 0; g < groups; g += 1) {
            for (let i = 0; i < 3; i += 1) {
              rows.push({ permission_key: catalog.KEYS[(g + i) % catalog.KEYS.length] });
            }
          }
          return { rows };
        }
        return { rows: [] };
      },
    };
  };
  const rolePermissions = require('../src/role-permissions');

  const counts = [];
  for (const groups of [0, 1, 2, 40]) {
    const db = fakeDb(groups);
    counts.push(rolePermissions.effectiveFor(db, 'team_lead')
      .then((held) => ({ log: db.log, held })));
  }
  return Promise.all(counts).then((runs) => {
    const logs = runs.map((r) => r.log);
    const sizes = logs.map((l) => l.length);
    assert.deepStrictEqual(sizes, [3, 3, 3, 3],
      `the query count moved with the number of groups: ${sizes.join(', ')}`);
    /* And exactly one of the three is this layer's: the other two are
       forRole() and topUpRole()'s read, both of which predate it. */
    const groupQueries = logs[3].filter((q) => /role_group_members/.test(q));
    assert.strictEqual(groupQueries.length, 1, 'one group query, not one per group');
    assert.match(groupQueries[0], /SELECT DISTINCT gp\.permission_key/,
      'and it is the single join, not a per-group lookup');
    assert.ok(runs[3].held.size > runs[0].held.size,
      'and the forty groups really did grant something through that one query');
    /* NOT A QUERY PER PERMISSION EITHER, which is the other way this could have
       grown: forty groups granting three keys each is still the one statement
       counted above, and the held set proves the answer really came back. */
  });
});
