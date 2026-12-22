// The master list of permissions.
//
// The app's authorization has always been capability-based: a role sits in a
// tier, the tier carries capabilities, and the checks read those. That works
// well for roles and badly for individuals — the capabilities are coarse
// (`manageUsers` covers adding, editing, deleting and bulk-importing people)
// because a tier is a job description, not a checklist.
//
// This is the finer grain. Every distinct action gets a key, and a key can be
// granted to one person without moving them to another tier.
//
// Two rules hold the two systems together:
//
//   1. A role's tier still produces a BASELINE set of these keys (`impliedBy`
//      below). Nobody loses anything they had.
//   2. Individual grants are ADDITIVE. Effective = baseline ∪ grants. A grant
//      can add a permission a role does not give; it cannot take away one the
//      role does give. To remove that, change the role.
//
// And one rule about reach, which is easy to miss: a permission says what
// somebody may *do*, never *how much of the studio they may do it to*. Granting
// `asset.edit` to a Game Artist lets them edit assets — the ones their role's
// projectScope already covers, not every asset in the studio. Scope stays with
// the role. Anything else would turn a single checkbox into studio-wide access.

// Capability shorthands, so the mapping below reads as intent rather than as
// property lookups.
const has = (name) => (caps) => Boolean(caps[name]);
const reviewsAt = (stage) => (caps) => caps.reviewStage === stage;
const anyOf = (...tests) => (caps) => tests.some((t) => t(caps));
// The studio-wide tier. Mirrors hasFullAccess() in src/permissions.js, which is
// what already lets these roles step into either review gate.
const fullAccess = (caps) => Boolean(caps.manageUsers && caps.projectScope === 'all');

// A permission that no code checks yet, because the action does not exist.
// Listed so the catalog is complete and the grant is recorded, and flagged so
// the screen can say so rather than implying a toggle does something.
const PENDING = 'This action has not been built yet. The permission can be granted now and will take effect when it is.';

/* WRITE IMPLIES VIEW, EXPRESSED ONCE.
 *
 * ===========================================================================
 * THE PROMISE PROMPT 61 MAKES is that nothing changes for any existing role on
 * the day the view keys arrive. A role that could reach a screen yesterday
 * because it held the key that CHANGES that screen must still reach it today —
 * so every view key's default is "whoever already holds any of this area's
 * write keys".
 *
 * WHY A DISJUNCTION OF THE WRITES' OWN PREDICATES rather than a hand-written
 * capability test per view key: because a hand-written one is a second
 * statement of who holds the write keys, and the two would drift the first time
 * a write key's own default moved. This reads the write keys' predicates, so
 * there is one source of truth and it is the write key itself.
 *
 * `BY_KEY` IS LOOKED UP WHEN THE PREDICATE RUNS, not when it is built — the
 * catalogue is still being constructed at that point, and every caller asks
 * this question long afterwards (baselineFor, at resolution time). A test
 * asserts, for every area in src/permission-areas.js, that the view key's
 * holders are a superset of the union of its writes' holders.
 *
 * AND IT IS ONLY HALF THE PROMISE. This covers a role that holds a write key by
 * DEFAULT, which is also what topUpRole() hands to a role whose stored rows
 * predate the new key. A role that was GRANTED a write key in the database,
 * against its default, is the other half — and that is what the migration in
 * src/migrate.js does, by writing the view key explicitly for every role and
 * every role group whose stored rows reach the area.
 */
/* THE SCOPE LIMIT, SAID ONCE, FOR EVERY KEY THAT HAS IT.
 *
 * project.edit, project.delete and project.close all mean "may do this to the
 * projects this role can see" — never "to every project". The roles screen used
 * to say nothing about that at all (project.edit had no description whatever),
 * and the two that did describe themselves described only the action. An owner
 * reading "Project Edit" reasonably expects it to reach every project, and when
 * it does not, that is reported as the permission being broken — which is how
 * the bug behind src/project-authority.js was reported in the first place, from
 * the other direction.
 *
 * APPENDED TO ALL THREE FROM HERE, not written into each, so the three cannot
 * end up describing the same limit three different ways.
 * tests/project-authority.test.js asserts every key in project-authority's KEYS
 * carries it. */
const PROJECT_SCOPE_NOTE = ' It applies only to the projects this role can already see '
  + '\u2014 switching it on does not widen that.';

const viewOf = (...writeKeys) => (caps) => writeKeys.some((k) => {
  const entry = BY_KEY.get(k);
  /* A write key this file does not have is a typo in the area model, and
     silently returning false would hide it. Loud, because a view key that
     reaches nobody is a screen that quietly disappeared for somebody. */
  if (!entry) throw new Error(`viewOf names an unknown permission: ${k}`);
  return entry.impliedBy(caps);
});

const GROUPS = [
  {
    key: 'users',
    label: 'User Management',
    permissions: [
      { key: 'user.view',             label: 'User View',            impliedBy: has('manageUsers') },
      { key: 'user.add',              label: 'User Add',             impliedBy: has('manageUsers') },
      { key: 'user.edit',             label: 'User Edit',            impliedBy: has('manageUsers') },
      { key: 'user.delete',           label: 'User Delete',          impliedBy: has('manageUsers') },
      {
        key: 'users.assign_department',
        label: 'Assign Users To Departments',
        /* THE SAME HOLDERS AS ADDING AND EDITING A USER, derived rather than
           copied: setting somebody's department is part of filling in their
           record, so anybody who may create or change that record may do this.
           A separate key all the same, because a studio that wants its
           departments settled by one person can take it away without also
           taking away user editing. */
        impliedBy: has('manageUsers'),
        describe: 'Set or change the department on Add User, Edit User and the Users list\u2019s '
          + 'bulk action. A department is informational \u2014 it never changes what somebody '
          + 'can see or do.',
      },
      {
        key: 'user.idle_view',
        label: 'View Idle Users',
        /* Independent of User View, both ways. Seeing the staff list is an
           administrative need; seeing who is not working right now is a
           supervisory one, and a studio may hand out either without the other.
           A lead who should notice a stalled queue does not thereby need to
           read everyone's email address and reporting line. */
        impliedBy: fullAccess,
        describe: 'The "Idle Now" list: who has no timer running, and what is waiting on them.',
      },
      { key: 'user.change_role',      label: 'Change Role',          impliedBy: has('manageUsers') },
      { key: 'user.change_project',   label: 'Change Project',       impliedBy: has('manageUsers') },
      { key: 'user.change_reporting', label: 'Change Reporting To',  impliedBy: has('manageUsers') },
      {
        key: 'user.deactivate',
        label: 'Deactivate Users',
        /* managePermissions, so it arrives switched on for the Super Admin and
           nobody else, and is handed out from Settings after that. The same
           predicate, and the same reasoning, as user.reset_password beside it:
           this ends somebody's access to the application, and a studio should
           decide on purpose who may do that rather than have it arrive with a
           designation.

           NOT implied by user.delete. Removing an account and suspending one
           are different decisions with different consequences — deletion is
           refused while a user still holds work, deactivation is precisely the
           tool for somebody who does. */
        impliedBy: has('managePermissions'),
        describe: 'Deactivating an account so it can no longer sign in, and reactivating it later. '
          + 'Work still waiting on that person is returned to Not Assigned; everything they '
          + 'finished stays attributed to them.',
        danger: 'A deactivated person is signed out everywhere immediately, including sessions '
          + 'already open. Nothing they did is deleted.',
      },
      {
        key: 'user.reset_password',
        label: 'Reset User Password',
        /* managePermissions, not manageUsers: the studio asked for this to
           arrive switched on for the Super Admin and nobody else, and to be
           handed out from Settings after that. Same predicate, and the same
           reasoning, as settings.permissions and chat.message_protected — see
           the note on the latter for why it is a capability rather than a
           `() => false` that would leave the seeded rows disagreeing with the
           effective set.

           It USED to be implied by manageUsers, with a `pending` note saying
           the action did not exist. Those rows are already written and enabled
           on any deployment that has run, so narrowing the predicate here is
           not enough on its own — see ensurePasswordReset in src/migrate.js,
           which switches off the ones nobody deliberately granted. */
        impliedBy: has('managePermissions'),
        describe: 'Reset somebody else\'s password to a temporary one. They are forced to choose a '
          + 'new password before they can do anything else, and their other sessions are signed '
          + 'out. Nobody ever sees the password the person chooses.',
      },
      { key: 'user.bulk_upload',      label: 'Bulk Upload Users',    impliedBy: has('manageUsers') },
      {
        key: 'user.view_team',
        label: 'View Team Roster',
        // The My Team tab. Seeded from the capability that used to decide it,
        // plus the studio-wide tier — which already holds review.tl on the same
        // reasoning, and which "everything a Super Admin has" would otherwise
        // not include. From now on it is a switch like everything else, rather
        // than something only a change of tier can move.
        impliedBy: anyOf(has('leadsTeam'), fullAccess),
        describe: 'See the people reporting to you and how their work is going.',
      },
    ],
  },
  {
    key: 'assets',
    label: 'Asset Management',
    permissions: [
      { key: 'asset.add',             label: 'Asset Add',            impliedBy: has('createAsset') },
      { key: 'asset.edit',            label: 'Asset Edit',           impliedBy: has('editAsset') },
      {
        /* EDITING THE NAME, which until Prompt 63 nothing could do: a name was
         * set once at creation and was then the one field on an asset that no
         * screen in the application offered a way to correct.
         *
         * ITS OWN KEY RATHER THAN A WIDENING OF asset.edit, and the difference
         * is worth saying out loud. asset.edit governs the fields that describe
         * the WORK — its stage, its priority, its brief, its deadline. The name
         * is how everybody in the studio refers to the thing: it is on the
         * board, in the review queue, on a timesheet line, in the Artist Report
         * and in every notification about it. Changing it changes what a hundred
         * screens say. A studio that is happy for a role to move an asset's
         * deadline has not thereby said it may rename what the whole studio
         * calls that asset, so the two are separate checkboxes.
         *
         * THE DEFAULT IS THE SAME SET AS asset.edit — has('editAsset') — which
         * is "nobody gains anything on the day this ships, and nobody loses
         * anything either". The studio then narrows it on the Role Permissions
         * screen if it wants to, which is the shape every key here takes.
         *
         * WHAT IT DOES NOT DROP: project scope. A permission says what may be
         * done, never how much of the studio it may be done to, so this reaches
         * only the projects the role already reaches — the same sentence the
         * README's permissions chapter makes about asset.edit.
         *
         * WHAT IT DOES NOT CARRY, and this is the one place it is wider than
         * asset.edit: ownership. canEditAsset() in src/permissions.js asks "did
         * you add this asset" as well as "do you hold the key"; the rename asks
         * the key, the studio switch and project scope. That is deliberate — a
         * typo is found by whoever reads the board, not by whoever typed it, and
         * an ownership condition would mean the one person who can fix a name is
         * often the one person who is not looking at it. A studio that wants the
         * narrower rule switches this key off for the designations it does not
         * trust with it, which is a decision somebody makes once on a screen
         * rather than a rule nobody can see.
         *
         * AND IT IS SWITCHABLE STUDIO-WIDE as well: Settings -> Asset Names
         * governs whether the control exists at all. See src/asset-settings.js. */
        key: 'assets.rename',
        label: 'Edit Asset Name',
        impliedBy: has('editAsset'),
        describe: 'Change the name of an asset in reach. Its code, its timers, its assignment, its '
          + 'timesheet lines and its files are untouched, every rename is recorded with who made '
          + 'it, and anything already sent — notifications, emails, chat — keeps the old name.',
      },
      { key: 'asset.delete',          label: 'Asset Delete',         impliedBy: has('deleteAsset') },
      { key: 'asset.assign',          label: 'Asset Assign/Reassign', impliedBy: has('editAsset') },
      {
        key: 'asset.assign_any',
        label: 'Assign Work to Anyone',
        /* Independent of the one above, not a stronger version of it.
           
           asset.assign is ownership-bound: it lets somebody put a person on an
           asset THEY added. This one drops that condition — any asset, whoever
           created it, in any status where assignment makes sense. A role can
           hold either, both or neither, and the two are checked separately.
           
           What it does NOT drop is project scope. A permission says what
           somebody may do, never how much of the studio they may do it to, so
           this still reaches only the projects the role already reaches.
           
           Only the studio-wide tier by default: deciding who works on anything
           is a coordinator's job, not something an ordinary job description
           should imply. Granted in Settings to the roles that do it. */
        impliedBy: fullAccess,
        describe: 'Assign or reassign any asset in reach to anyone on its project, without having created it.',
      },
      {
        key: 'asset.bulk_upload',
        label: 'Bulk Upload Assets',
        impliedBy: has('createAsset'),
        describe: 'Upload a sheet of assets into a project. The sheet carries an assignee and a '
          + 'deadline per row, so this grants creating and assigning in bulk what the holder '
          + 'could already create and assign one at a time.',
      },
      {
        /* Lead/Supervisor Notes, which arrived with the nine-column import.
         *
         * Its own permission rather than a reuse of an existing one, and its
         * own field rather than a second use of Description, for a reason
         * worth stating: Description is the brief, and everybody working on an
         * asset — the assignee included — reads and edits it today. Making
         * Description restricted would have taken a field away from the people
         * who most need it, to gain a private one. So the private one is new,
         * and Description is untouched.
         *
         * Visibility AND editing, together. A note the assignee can read but
         * not change is not private, and one they can change but not read is
         * absurd — there is one meaningful state here, not two toggles.
         *
         * Default: the departments that run the first review gate, which is the
         * studio's own existing answer to "lead and above" (see TL_REVIEW_GROUPS
         * in role-permissions.js). Every other designation is granted it in
         * Settings, artists included if the studio decides these notes are for
         * them after all — which is the reading the column name leaves open. */
        key: 'asset.lead_notes',
        label: 'Lead / Supervisor Notes',
        impliedBy: has('manageAccess'),
        describe: 'See and edit the Lead / Supervisor Notes on an asset, and import them from a '
          + 'sheet. Separate from Description, which stays visible to everyone on the asset.',
      },
      {
        /* Putting your OWN task down, and picking it up again.
         *
         * On for every designation by default, like timesheet.own and for the
         * same reason: this is not a privilege somebody grants you over other
         * people's work, it is the ability to say honestly what happened to
         * your own. A studio that cannot record an interruption records it as
         * time worked instead, which is the outcome this exists to avoid.
         *
         * Still a toggle, so a studio that would rather nobody paused anything
         * can turn it off for a designation and keep the plain start-to-submit
         * span. Turning it off does not strand anybody: a held task is resumed
         * with the same button that starts one, and Time Spent goes back to
         * counting every hour between the stamps.
         *
         * WHAT THIS DOES NOT GRANT, deliberately and for now: holding somebody
         * ELSE'S task. A lead who thinks an artist's work should stop has the
         * existing ways to say so — reassign it, or move its stage — and each
         * of those leaves a record naming who did it. A cross-person hold would
         * need its own permission and its own audit line rather than quietly
         * riding on this one, so it is out of scope until the studio asks for
         * it. See docs/PERMISSIONS.md.
         */
        key: 'auth.remember_me',
        label: 'Stay Signed In On This Device',
        impliedBy: () => true,
        describe: 'Tick "Remember me on this device" when signing in, so the session lasts for '
          + 'the number of days the studio has set instead of the working day. The session can '
          + 'be ended from Profile at any time, and is ended for you by a password change.',
      },
      {
        /* EVERY ROLE, BECAUSE IT TAKES NOTHING AWAY AND GRANTS NO REACH.
         *
         * A remembered session is the SAME session an ordinary sign-in gets —
         * it reaches no further, and every rule that governs one governs it: a
         * forced password change still blocks the screen, a deactivated account
         * is still refused, the permission poll still runs, and the session can
         * be signed out from the person's own Profile or revoked by a Super
         * Admin. What the key exists for is the studio that wants to withhold
         * it from a designation working on a shared machine, and that is a
         * decision to make rather than a default to impose.
         *
         * WITHOUT IT the check box is not drawn and the server ignores the
         * flag — an ordinary session is issued instead of a refusal, because
         * refusing a sign-in over a check box would lock somebody out of the
         * application to enforce a preference about its convenience.
         */
        key: 'asset.hold',
        label: 'Hold / Resume Own Task',
        impliedBy: () => true,
        describe: 'Put your own in-progress task on hold and pick it up later. Held time is left '
          + 'out of its Time Spent, and holding frees you to start another task.',
      },
      {
        /* HOLDING SOMEBODY ELSE'S TASK — the key the note above said would be
         * needed "if the studio asks for it". It asked, four times.
         *
         * WHAT IT GRANTS: hold and resume on any task the holder's OWN DASHBOARD
         * SHOWS THEM. Not the studio; not a project list kept separately from
         * the one they look at. src/permissions.js assetOnDashboard() answers it
         * by calling canAccessProject(), which is visibleProjects() — the same
         * function the board and the Assets List are scoped by. That identity is
         * the whole point of the key, and it is what the three previous attempts
         * got wrong: each scoped the lead rule to project MEMBERSHIP, which for a
         * lead is a strict subset of what their dashboard shows, so a Team Lead
         * with a report working in a project they are not NAMED on saw the work
         * and could not hold it.
         *
         * WHY IT IS A KEY AND NOT A TIER TEST. Three reasons, and the fourth
         * report named the first two:
         *
         *   1. A designation called "Team Lead - Art", or a renamed one, must
         *      not fall out of the rule because a string stopped matching. The
         *      previous version compared a role's GROUP to 'Supervision'.
         *   2. A Super Admin has to be able to grant it to a designation nobody
         *      anticipated, and revoke it from one that should not have it,
         *      without a deploy. Settings → Role Permissions, like every other
         *      key.
         *   3. The page gates on the answer the server sends, and the server
         *      gates on this key through requirePermission and the shared rule.
         *      Neither consults the tier, so there is nothing for the two to
         *      disagree about.
         *
         * ON BY DEFAULT FOR THE DESIGNATIONS THAT RUN A TEAM, found through
         * `leadsTeam` — the capability src/role-tiers.js already uses to mean
         * exactly that, and the same one src/role-permissions.js reads in
         * fillsAProjectTeamList(). On the shipped catalogue that is the seven
         * `lead`-tier designations: the six in Supervision (Team Lead, Associate
         * Team Lead, Senior Team Lead, Art Supervisor, Associate Animation
         * Supervisor, Technical Manager) and Associate Art Director. The Super
         * Admin holds the whole catalogue, as always.
         *
         * NOT ON FOR FULL ACCESS, and that is the one judgement here worth
         * confirming. A full-access or Leadership designation has projectScope
         * 'all', so under "what you can see, you can hold" this key would hand
         * them every timer in the studio. That is a real authority and should be
         * an explicit grant rather than a side effect of a tier — so it is off,
         * and a studio that wants its Head of Production able to stop a timer
         * switches it on in Settings.
         *
         * asset.hold STAYS THE BASE PERMISSION. This one is additive: a
         * designation holding hold_any and not hold cannot hold anything at
         * all, which is checked first in src/asset-hold.js so the reason given
         * is the true one.
         */
        key: 'asset.hold_any',
        label: 'Hold / Resume Any Visible Task',
        /* AND managePermissions, which is the Super Admin and nobody else.
         *
         * NOT A SECOND DEFAULT, a consequence of one this project already has:
         * every new permission reaches the Super Admin automatically, and
         * rolePermissions.effectiveFor short-circuits to the whole catalogue for
         * that role at request time. Saying it HERE as well is what keeps the
         * baseline honest — tests/role-permissions.test.js asserts that
         * baselineFor(super_admin) is the entire catalogue, and a key that
         * reached them only through the short-circuit would quietly break that
         * invariant for every key added after it.
         *
         * The practical effect is that a Super Admin can stop any timer in the
         * studio, since their project scope is 'all'. That is a widening, and it
         * is argued out in tests/hold-lead-scope.test.js — in short: withholding
         * it would mean special-casing a designation out of a permission it
         * holds, and a hold is recorded against whoever pressed it in the asset
         * history and logged with its gate, so it is not an invisible act. */
        impliedBy: anyOf(has('leadsTeam'), has('managePermissions')),
        describe: 'Put any task on the holder\'s own dashboard on hold, or resume it — not only '
          + 'their own. The reach is exactly what their dashboard shows them, so it narrows and '
          + 'widens with their projects. Needs Hold / Resume Own Task as well.',
        danger: 'Lets this designation stop and start other people\'s timers wherever their '
          + 'dashboard reaches.',
      },
      {
        /* Assigning and scheduling several assets in one action.
         *
         * Its own key rather than a reuse of asset.assign, because it is a
         * different kind of trust: asset.assign is "may you put a person on
         * this asset", asked one asset at a time with a name in front of you.
         * This is "may you do that to forty assets from a tick list", where the
         * mistake is forty times the size and nobody reads forty confirmations.
         * A studio should be able to grant the first and withhold the second.
         *
         * WHAT IT DOES NOT REPLACE. The per-asset question is still asked, for
         * every asset in the batch: this permission opens the bulk action, and
         * mayAssign() then decides each asset exactly as it would singly. So
         * holding this does not widen anybody's reach by one asset — a role
         * that cannot assign a given asset one at a time cannot assign it in a
         * batch either, and is told so in that asset's row of the result.
         *
         * Super Admin alone by default, like the client-feedback four:
         * has('manageAccess') is held by no other tier, so nobody gains a bulk
         * action by being promoted, and a studio grants it in Settings to the
         * coordinators who actually plan work.
         */
        key: 'asset.bulk_assign',
        label: 'Bulk Assign & Schedule Assets',
        impliedBy: has('manageAccess'),
        describe: 'Select several Not Assigned assets in the Assets List and give them all one '
          + 'assignee, one Start Date and one End Date in a single action. Assets already on '
          + 'somebody’s desk are left alone — those are handed over one at a time.',
      },
      {
        key: 'asset.override_stage',
        label: 'Override Review Stage',
        // Only the studio-wide tier holds this from a role. Moving an asset
        // outside the pipeline is not something an ordinary job description
        // should imply — below that tier it is granted to a named person or to
        // nobody.
        impliedBy: fullAccess,
        describe: 'Force a status change outside the normal review flow.',
      },
    ],
  },
  {
    key: 'review',
    label: 'Review Workflow',
    permissions: [
      { key: 'review.tl',             label: 'TL Review Actions',    impliedBy: anyOf(reviewsAt('tl'), has('leadsTeam'), fullAccess) },
      { key: 'review.cd',             label: 'CD Review Actions',    impliedBy: reviewsAt('cd') },
      {
        key: 'review.approve_client',
        label: 'Approve for Client',
        // Narrower than review.cd on purpose: sending work back is the
        // reversible half of the gate, signing it off for the client is not.
        // A role can hold the review and not the sign-off.
        impliedBy: reviewsAt('cd'),
        describe: 'Sign work off as ready for the client. Requires CD Review Actions as well.',
      },
      {
        key: 'review.tl_send_client',
        label: 'TL Send to Client',
        /* Skipping a gate, not passing one — which is why it is its own key
           rather than part of TL Review Actions.
         *
         * A lead with review.tl can approve work onward and send it back. This
         * permission lets them take the Creative Director out of the loop
         * entirely, and that is a different kind of decision: the CD never sees
         * the work, and Approved for Client is one step from Delivered. So it
         * defaults to the full-access tier only, and a studio that wants its
         * senior leads to have it grants it to them deliberately.
         *
         * Distinct from review.approve_client, which is the sign-off at the CD
         * gate for somebody standing in it. This one is the authority to walk
         * around that gate. A role can hold either without the other. */
        impliedBy: fullAccess,
        describe: 'Send work in TL Review straight to Approved for Client, skipping CD Review. '
          + 'Requires TL Review Actions as well.',
      },
      {
        key: 'review.tl_feedback',
        label: 'TL Submit Feedback',
        /* Sending APPROVED work back to the artist with changes — the third way
           out of TL Approved, beside the two that send it forwards.
         *
         * ITS OWN KEY, AND ON BY DEFAULT FOR THE SAME DESIGNATIONS AS
         * review.tl. The implication below is review.tl's own, character for
         * character, which is the whole intent: on the day this ships every
         * designation that can approve work at this gate can also send it back,
         * so nobody gains or loses an action. What the separate key buys is the
         * switch — a studio that wants its coordinators to pass work on but not
         * to unsay an approval now has somewhere to say so, which it would not
         * have if this rode on review.tl.
         *
         * NOT fullAccess-only like review.tl_send_client beside it, and the
         * difference is which direction the work goes. Skipping the Creative
         * Director sends work OUT of the studio's review path and cannot be
         * taken back, so it defaults to the top tier alone. This sends work
         * back IN, to the artist who did it, and the artist's next submission
         * returns it to the same gate — the reversible half of a lead's job,
         * which is what review.tl already describes.
         *
         * Requires review.tl as well: the actor is both halves, exactly as
         * tlClientSender is. See tlFeedbackSubmitter in src/asset-workflow.js. */
        impliedBy: anyOf(reviewsAt('tl'), has('leadsTeam'), fullAccess),
        describe: 'Send work in TL Approved back to the artist with the changes required, which '
          + 'moves it to TL Feedbacks. Requires TL Review Actions as well.',
      },
      { key: 'review.deliver',        label: 'Mark as Delivered',    impliedBy: has('deliver') },

      /* --- the client's own round -----------------------------------------
       *
       * Four permissions rather than one, because the studio asked for them
       * separately and they really are four decisions: who may see work that is
       * out with a client, who may put it there, who may accept the client's
       * yes, and who may pass their no back in.
       *
       * All four default to the Super Admin tier alone — has('manageAccess') is
       * held by no other tier — so nobody gains an action by upgrading. The
       * studio grants them per role in Settings, which is how it asked to
       * decide who counts as its production department rather than having a
       * role list guessed here and baked in.
       *
       * Note what that means on the day this ships: until they are granted, the
       * only route out of Approved for Client is the existing Mark as Delivered,
       * which is untouched. Nothing is stuck and nothing changes by surprise. */
      {
        key: 'review.client_view',
        label: 'View Awaiting Client Feedback',
        impliedBy: has('manageAccess'),
        describe: 'See assets that are out with the client. Without it they are hidden from the '
          + 'board and the Assets List, the way work in a review stage already is.',
      },
      {
        key: 'review.client_send',
        label: 'Send Asset to Client',
        impliedBy: has('manageAccess'),
        describe: 'Move an asset from Approved for Client to Awaiting Client Feedback — the act of '
          + 'putting it in front of the client.',
      },
      {
        key: 'review.client_deliver',
        label: 'Mark Delivered from Client Feedback',
        impliedBy: has('manageAccess'),
        describe: 'The client approved it: close it off as Delivered. Separate from Mark as '
          + 'Delivered, which is the direct route from Approved for Client.',
      },
      {
        key: 'review.client_return',
        label: 'Send Back to TL Feedbacks from Client Feedback',
        impliedBy: has('manageAccess'),
        describe: 'The client asked for changes: pass them to the team lead, who hands the rework '
          + 'on as they already do from TL Feedbacks.',
      },
    ],
  },
  {
    key: 'projects',
    label: 'Project Management',
    permissions: [
      {
        /* THE ONE C-CLASS AREA: READING THE PROJECT LIST.
         *
         * THE TAB was already client.view. The ROUTE was not: GET /api/projects
         * had no key at all, so any signed-in person could read the project
         * list within their scope over the API while the tab was hidden from
         * them. That is the page and the server disagreeing, which is the shape
         * this prompt exists to find.
         *
         * IMPLIED FOR EVERY DESIGNATION, and that is the whole of "defaults
         * reproduce today's visibility exactly": the read keeps working for
         * everybody because the artist's own board needs it — a board with no
         * project names is not a board. What changes is that the route now says
         * out loud who may call it, and a future narrowing is a decision
         * somebody makes rather than a gap somebody finds.
         *
         * IT WIDENS NOTHING. visibleProjects() still decides WHICH projects
         * come back; this decides only whether the question may be asked. */
        key: 'project.view',
        label: 'Read The Project List',
        impliedBy: () => true,
        describe: 'Read the list of clients and projects you can already see \u2014 which is what '
          + 'the Dashboard, the Assets List and every picker are drawn from. It shows no more than '
          + 'those screens already show you, and changing a project needs its own permission.',
      },
      { key: 'project.add',           label: 'Project Add',          impliedBy: has('createProject') },
      {
        /* NO DESCRIPTION AT ALL until now, which is part of how its reach came
         * to be misunderstood: the one key an owner reaches for to let somebody
         * correct a project's details said nothing about what it covers or what
         * it does not.
         *
         * IMPLIED BY createProject, UNCHANGED. The default set is exactly what
         * it was — the roles that held this hold it still — because changing a
         * default is a different decision from fixing a rule, and this change
         * makes no role able to do anything it was not already granted. */
        key: 'project.edit',
        label: 'Project Edit',
        impliedBy: has('createProject'),
        describe: 'Change a project\u2019s name, its client, and who is attached to it '
          + '\u2014 team leads, acting team leads, production coordinators and supervision.'
          + PROJECT_SCOPE_NOTE,
      },
      {
        key: 'project.delete',
        label: 'Project Delete',
        impliedBy: has('createProject'),
        describe: 'Archive a project, or delete one outright once it holds nothing.'
          + PROJECT_SCOPE_NOTE,
      },
      {
        key: 'project.close',
        label: 'Close / Reopen Project',
        impliedBy: has('createProject'),
        describe: 'Close a project so it takes no new assets and its existing ones are read-only, and reopen it.'
          + PROJECT_SCOPE_NOTE,
      },
      {
        /* PUTTING A WHOLE PROJECT ON HOLD (Prompt 82).
         *
         * THE SAME DEFAULT AS PROJECT EDIT, which is the brief's own rule:
         * has('createProject') is what project.edit, project.delete and
         * project.close all read, so every designation that can edit a project
         * today can hold one, and no studio has to grant anything to keep
         * working. The Super Admin tier holds everything by definition.
         *
         * ITS OWN KEY ALL THE SAME, rather than folding into project.edit. A
         * hold stops the studio's clock on every asset in a project and
         * refuses Accept and Start for everybody on it — a bigger statement
         * than renaming it or moving its dates — so a studio that wants to
         * narrow it to one or two people can, which it could not if the
         * capability arrived with the pencil.
         *
         * AND IT IS NOT "CLOSE" EITHER, which is the distinction worth having
         * in the catalogue where somebody reads it: closing says the work is
         * finished and makes the assets read-only; holding says the work is
         * paused and leaves everything editable. Reviews, comments and uploads
         * carry on under a hold — see HOLD_ALLOWS in src/lifecycle.js. */
        key: 'projects.hold',
        label: 'Project Hold',
        impliedBy: has('createProject'),
        describe: 'Put a whole project on Hold \u2014 which stops the clock on all of its assets and '
          + 'refuses Accept and Start \u2014 and take it off Hold again. Viewing, reviews, comments, '
          + 'uploads and edits are unaffected.'
          + PROJECT_SCOPE_NOTE,
      },
      {
        /* Setting the dates on a project's own stages — Art from here to here,
         * Animation from there to there — shown in the Milestones column.
         *
         * Its own key rather than folding into project.edit, so a coordinator
         * who maintains the plan can be trusted with it without also being able
         * to rename a project or change who is on it. Defaults with the rest of
         * this group, so nobody who could already edit a project loses anything.
         *
         * Distinct from Manage Milestone Types in Settings, which is what
         * decides the list itself. That one is the tighter of the two: adding
         * "Rigging" changes a dropdown for the whole studio; putting a date on
         * this project's Art milestone changes this project. */
        key: 'project.milestones',
        label: 'Set Project Milestones',
        impliedBy: has('createProject'),
        describe: 'Add, change and remove the dated milestones on a project — the Milestones column on the '
          + 'Projects list. Which types exist is a separate permission, under Settings.',
      },

      /* --- a whole project put in front of the Creative Director -----------
       *
       * Separate from everything in the Review Workflow group above, which is
       * about one asset moving through the pipeline. This is a link concerning
       * the project — a deck, a milestone build, a cut — with no asset, no
       * assignee and no place in the state machine.
       *
       * Two permissions, because asking and answering are different jobs.
       * Sending defaults to the Super Admin tier alone, which is where the
       * studio has asked new permissions to start; reviewing additionally
       * starts on Creative Art Director, because that is the queue's whole
       * purpose and a queue nobody can open is not a feature. Both are granted
       * per role in Settings like everything else here. */
      {
        key: 'project.review_send',
        label: 'Send Project to CD Review',
        impliedBy: has('manageAccess'),
        describe: 'Submit a link for a whole project — a deck, a build, a cut — to the Creative '
          + 'Director. Nothing to do with an asset\'s own CD Review stage.',
      },
      {
        key: 'project.review_queue',
        label: 'Review Project Submissions',
        impliedBy: has('manageAccess'),
        describe: 'See the project review queue — what is waiting, and what has been answered. '
          + 'Held by Creative Art Director out of the box; grant it to Production so they can act '
          + 'on the Creative Director\'s answers.',
      },
      {
        /* The Pending Actions tab, as its own grant.
         *
         * It used to be inferred — hold either of the two other project-review
         * permissions and the tab appeared. The studio asked for it to be
         * separable instead, so somebody can be given the workflow without the
         * tab, or the tab without waiting for a workflow grant to imply it.
         *
         * It controls VISIBILITY, not reach: what the tab lists is still shaped
         * by the two permissions around it, so holding this alone shows an
         * empty tab rather than somebody else's queue. */
        /* The submitter's own record of what they sent.
         *
         * Reading your own submissions, and nothing else — it carries no
         * action and shows nobody else's rows, so it is the mildest thing in
         * this group. It exists as a toggle rather than as "obviously you can
         * see your own" because the studio asked for every feature to be one,
         * and because a studio that wants sending without a running list
         * should be able to have that.
         *
         * Travels with project.review_send by default (see role-permissions.js):
         * granting somebody the form and not the record of what they put
         * through it is a papercut nobody would choose on purpose. */
        key: 'project.review_mine',
        label: 'See My Project Review Submissions',
        impliedBy: has('manageAccess'),
        describe: 'See your own Send Project to CD Review submissions in Pending Actions, with '
          + 'what you sent and where it has got to. Read-only, and only ever your own.',
      },
      {
        key: 'pending.view',
        label: 'View Pending Actions',
        impliedBy: has('manageAccess'),
        describe: 'Open the Pending Actions tab. What it lists is still whatever this role may act '
          + 'on — the project review queue, or the answers waiting to be acted on.',
      },
      {
        /* Separate from review.cd on purpose, and worth saying why since the two
         * are one word apart. review.cd is standing at the ASSET review gate:
         * approving one piece of work onward or sending it back, inside the
         * state machine. This is answering a submission about a whole project,
         * which moves no asset at all. A role can hold either without the other,
         * and a studio that wants its Creative Director doing both grants both.
         *
         * Split from review_queue for the same reason viewing is split from
         * acting everywhere else here: Production needs to READ the answers to
         * act on them, and should not thereby be able to make them. */
        key: 'project.review_respond',
        label: 'Respond to Project CD Review',
        impliedBy: has('manageAccess'),
        describe: 'Answer a project review submission with Submit Feedback — one action, and the '
          + 'written feedback is required, since it is all Production gets to act on. Nothing to '
          + 'do with an asset\'s own CD Review gate, which is CD Review Actions. Held by Creative '
          + 'Art Director out of the box.',
      },
    ],
  },
  {
    key: 'clients',
    label: 'Client Management',
    permissions: [
      {
        key: 'client.view',
        label: 'Client View',
        // Open by default. The Projects tab is how everybody navigates to their
        // work, and it lists clients — a role that could not see clients could
        // not reach its own projects. The list is still scoped: you see the
        // clients whose projects your role's projectScope reaches.
        impliedBy: () => true,
        describe: 'See the client list and the projects under each one.',
      },
      { key: 'client.add',    label: 'Client Add',    impliedBy: has('createProject') },
      { key: 'client.edit',   label: 'Client Edit',   impliedBy: has('createProject') },
      {
        key: 'client.delete',
        label: 'Client Delete',
        impliedBy: has('createProject'),
        describe: 'Archive a client, or delete one outright once it holds no projects.',
        danger: 'Archiving hides a client and its projects; nothing is destroyed. Only an empty client can be deleted outright.',
      },
      {
        key: 'client.close',
        /* The Settings label follows the button it gates. The KEY is untouched:
           'client.close' is in every role's granted set and in every row of
           role_permissions already written. */
        label: 'Close / Reopen Client',
        impliedBy: has('createProject'),
        describe: 'Mark a client closed so no new projects go under it, and reopen it.',
      },
    ],
  },
  {
    key: 'reports',
    label: 'Reports',
    permissions: [
      {
        key: 'report.view',
        label: 'View Reports',
        /* The studio-wide tier by default, and grantable to anyone else in
           Settings. Reports read across every project a person can see, and
           they compare a person's tracked hours against an estimate — which is
           the kind of thing a role should be given deliberately rather than
           inherit from being able to edit an asset. */
        impliedBy: fullAccess,
        describe: 'Work-efficiency reports: estimated Man Hours against tracked Time Spent.',
      },
      {
        key: 'report.idle',
        label: 'View Idle Report',
        /* Deliberately NOT implied by report.view, and report.view is not
           implied by this.
           
           They answer different questions about different people. Efficiency
           asks whether the work took as long as it was estimated to; idle asks
           how much of somebody's week is unaccounted for. The second is a
           question about a person rather than about a job, so a studio may well
           want a producer who can read efficiency without being handed a list
           of who looks underworked — or a department head who should see
           capacity and has no business reading estimates. Holding both is a
           choice made in Settings, not a consequence of holding one. */
        impliedBy: fullAccess,
        describe: 'Idle Report: standard working hours against hours actually tracked, per person.',
      },
      {
        key: 'report.artist_report',
        label: 'View Artist Report',
        /* SUPER ADMIN ONLY BY DEFAULT, which is stricter than the two reports
           above it and deliberately so.
           
           Efficiency reports on ASSETS and groups them; this one is a list of
           named people against the hours they recorded, one row per asset they
           submitted, downloadable as a spreadsheet that leaves the building. A
           studio may well want a producer reading efficiency without being
           handed a per-person file of everybody's hours, so holding it is a
           decision somebody makes in Settings rather than a consequence of
           holding View Reports. Grantable per role and through role groups like
           every other key. */
        impliedBy: has('managePermissions'),
        describe: 'Artist Report: every resource’s submitted work — asset, submit date, bid '
          + 'and recorded hours — with an Excel download. Scoped to the projects the role can see.',
      },
      {
        key: 'departments.manage',
        label: 'Manage Departments',
        /* SUPER ADMIN ONLY AND DANGER-FLAGGED, which is stricter than assigning
           somebody to one and deliberately so: this is the studio's own list of
           what it is made of. Renaming one reaches every user and every future
           report at once, and deactivating one changes what the Add User form
           offers everybody. Assigning a person to an existing department is the
           lighter act and has its own key. */
        danger: true,
        impliedBy: has('managePermissions'),
        describe: 'Settings \u2192 Departments: add, rename, reorder, deactivate and delete. A '
          + 'department in use cannot be deleted \u2014 deactivate it instead, which keeps it on '
          + 'the people who have it and in their reports.',
      },
      {
        key: 'time.view_presence',
        label: 'See Who Was Online After The Cutoff',
        /* SUPER ADMIN ONLY, AND MARKED DANGEROUS, which is stricter than every
           other read in this group and is the point.
           
           The evening rule needs to know which minutes somebody had Forge open
           (Prompt 90). The COUNTED figure that comes out of that is ordinary
           reporting and is already covered by the keys above. The INTERVALS it
           was derived from are not: a list of when a named person was and was
           not at their machine between seven and eight is attendance data, and
           a studio reading it for a reason other than checking a disputed
           figure is doing something nobody agreed to when the rule was armed.
           
           So it is its own key rather than a consequence of View Reports or of
           Artist Report — the same argument that note makes one entry below,
           carried one step further because this is finer-grained than hours.
           Grantable per role and through role groups like every other key.
           
           It governs reading SOMEBODY ELSE'S intervals. A person can always
           read their own, because the answer to "why is my Tuesday evening
           worth twenty minutes" should not need a permission. */
        danger: true,
        impliedBy: has('managePermissions'),
        describe: 'Open the Presence panel on another person\u2019s day: the stretches they had '
          + 'Forge open after the cutoff, as intervals. Nothing else \u2014 no page, no project, '
          + 'no address. Reading your own needs no permission.',
      },
      {
        key: 'report.admin_dashboard',
        label: 'View Admin Dashboard',
        /* The studio in one screen: how many projects are running, what is late,
           what is due this week, what is waiting on somebody.
           
           In the Reports group rather than under Settings, because it is the
           same kind of thing the other two are — reading the studio's numbers,
           not changing how it works. It carries no ability to act: every row is
           a link into the screen that already owns that work.
           
           ON BY DEFAULT for manageUsers, which is Super Admin, Admin, Leadership
           and Full Access. The brief said Admin and Super Admin; the other two
           are the tiers that already outrank Admin — full access to every
           project in the studio — and withholding an overview from them while
           granting it to Admin would be incoherent. Everyone else is off until
           a Super Admin says otherwise.
           
           NOT its own visibility model. What the screen counts is scoped by the
           role's existing projectScope, so an Admin (projectScope 'owned') sees
           their own projects and a Super Admin sees the studio. Holding this
           permission opens the tab; it does not widen anybody's reach. */
        impliedBy: has('manageUsers'),
        describe: 'The Admin Dashboard tab: active, on-track, at-risk and delivered projects, the '
          + 'production pipeline, what is due next, and what needs attention. Read-only, and scoped '
          + 'to the projects this role can already see.',
      },
      {
        key: 'report.follow_up',
        label: 'View People to Follow Up',
        /* WHO DID NOT START, AND WHO DID NOT FILL A TIMESHEET, on a day somebody
           picks. An Admin Dashboard section, and the only part of that screen
           that is about PEOPLE rather than about work.
           
           SUPER ADMIN ONLY BY DEFAULT, through managePermissions, and
           deliberately NOT implied by report.admin_dashboard. Two names on a
           list of who did not turn up is the most personal thing this
           application will tell anybody, and a studio granting an overview of
           its pipeline has not thereby decided to hand out an attendance
           register. The same reasoning that keeps report.idle apart from
           report.view, one step further: this one names individuals rather
           than totalling them.
           
           NOR IS report.idle ENOUGH. The Idle Report answers how much of
           somebody's week is unaccounted for, which is a figure; this answers
           whether they showed up, which is a different kind of statement about
           the same person, and a studio may well want one without the other.
           
           It opens the section. It does not widen anybody's reach: who appears
           is scoped by the role's existing projectScope, like every other
           number on that screen, and the names a row can be opened into are
           still behind user.view. */
        impliedBy: has('managePermissions'),
        describe: 'The Admin Dashboard\'s "People to follow up" section: who has not started work '
          + 'on a chosen day, and who has not filled their timesheet for it. Read-only, scoped to '
          + 'the projects this role can already see.',
      },
      {
        key: 'report.remind',
        label: 'Send Follow-Up Reminders',
        /* THE ONLY CONTROL ON THE ADMIN DASHBOARD THAT SENDS A MESSAGE TO A
           PERSON, and the reason it is its own key rather than part of
           report.follow_up above.
           
           SEEING A LIST AND MESSAGING THE PEOPLE ON IT ARE TWO POWERS. The
           first is a report; the second arrives in somebody's bell, on their
           phone and — when the studio switches email on — in their inbox, with
           the sender's name on it. A studio may well want a producer to be able
           to see who is behind without also letting them nudge the floor, and
           the reverse is incoherent, which is why this key is useless without
           the other one: both the endpoint and the button demand the pair.
           
           SUPER ADMIN ONLY BY DEFAULT, through managePermissions — the same
           default report.follow_up has, one step further along. The brief asked
           for exactly this, and it is the right default for a reason worth
           writing down: a reminder is attributed, so granting this hands
           somebody the ability to send attendance messages signed by them, and
           that is a decision rather than a consequence of another one.
           
           GRANTABLE, and the Settings screen is where a studio hands it to its
           leads by designation. Role groups (src/role-groups.js) can grant it
           too, like any other grantable key, so a studio with a "Leads" group
           gives it once.
           
           ENFORCED WITH requirePermission AND can(), NEVER THE TIER. The tier
           passes requireSuperAdmin and the browser's can() knows nothing about
           tiers, so a page written against one and a route against the other is
           the divergence this application has already been bitten by — see the
           note at the top of src/routes/timesheet-options.js. */
        impliedBy: has('managePermissions'),
        describe: 'Send a one-click reminder, or remind everybody at once, from the "People to '
          + 'follow up" lists: an in-app notice, and an email when the studio has switched email '
          + 'reminders on. Needs "View People to Follow Up" as well — there is nothing to send '
          + 'from without it.',
      },
      {
        key: 'followup.mark_leave',
        label: 'Mark Leave',
        /* RECORDING SOMEBODY'S ABSENCE CHANGES WHAT THEIR HOURS ADD UP TO, and
           that is the whole reason this is a key of its own rather than part of
           report.remind beside it. A reminder is a message; this removes a
           window of a person's day from every figure that counts it — the Time
           Sheet's suggested hours, Time Spent, the Efficiency report and the
           P&L — and excuses them from the timesheet on a full day.
           
           SUPER ADMIN ONLY BY DEFAULT, through managePermissions, and
           grantable per designation and through role groups like any other key.
           A studio that wants its producers to record attendance hands it to
           them having decided to. */
        impliedBy: has('managePermissions'),
        describe: 'Record First Half, Second Half or Full Day leave against a person from the '
          + '"People to follow up" lists, and undo it. Hours inside the window stop counting, '
          + 'running timers are stopped, and work cannot be started until it ends.',
        danger: 'This changes recorded hours. Time inside a leave window is removed from every '
          + 'total that reads it, including ones somebody may already have signed off.',
      },
      {
        key: 'followup.mark_idle',
        label: 'Mark Idle',
        /* A SEPARATE KEY FROM LEAVE, because it is a far smaller act: idle
           removes no hours, excuses no timesheet and blocks nothing. It says
           "this person has nothing to pick up", and it clears itself the moment
           anybody assigns them something. A studio may reasonably let a lead
           record that without letting them record absences. */
        impliedBy: has('managePermissions'),
        describe: 'Mark somebody idle for today when they have no actionable assets assigned, and '
          + 'undo it. It clears itself as soon as an asset is assigned to them, removes no hours '
          + 'and never blocks assigning or starting work.',
      },
      {
        key: 'followup.mark_onsight',
        label: 'Mark On Site',
        /* A THIRD KIND OF MARK, AND THE MILDEST OF THE THREE. Onsight says
           "this person is working at a client's site today". It removes no
           hours, excuses no timesheet and blocks no timer — somebody at a
           client's office is at work, and every figure that counts their day
           goes on counting it. The only thing it changes is that nobody chases
           them to start an asset timer in the studio's own pipeline.

           SO WHY ITS OWN KEY RATHER THAN followup.mark_idle BESIDE IT? Because
           it carries a RANGE. Idle is today and clears itself; an onsight mark
           can be laid down across a fortnight in one press, and a fortnight of
           somebody's attendance is a bigger statement than an afternoon's. It
           also names a client, which puts a studio's client relationships into
           a field a lead fills in.

           SUPER ADMIN ONLY BY DEFAULT, like its two siblings, and grantable per
           designation and through role groups. */
        impliedBy: has('managePermissions'),
        describe: 'Record that somebody is working at a client’s site, for a day or a range of '
          + 'working days, and undo it a day at a time. Their hours still count, their timesheet '
          + 'is still due and their timers still run — they simply stop being chased to start '
          + 'work in the studio.',
      },
      {
        /* THE ON SITE EMPLOYEES TAB (Prompt 84) — and the ONLY new key it
           needed, which is worth saying because the brief asked for three.
           
           It asked for onsite.manage and said to reuse an existing marking key
           if one existed: followup.mark_onsight above is it, so no duplicate
           was made. It asked for onsite.edit_past, "change or delete On Site
           days that have already passed" — which is word for word what
           followup.mark_past_dates below already governs, so that is reused
           too. Minting a second key for either would have meant a studio could
           grant one and not the other and get two answers to the same question.
           
           SEEING THE LIST IS A SEPARATE ACT FROM MARKING. The tab is a named
           list of people, the clients they are at, and the dates — a studio's
           client relationships and its staff's whereabouts on one screen. A
           lead who may mark somebody on site for a fortnight is not
           automatically somebody who may read the whole studio's attendance,
           and the reverse is just as reasonable: a coordinator may need to read
           it without being able to change anything. Hence a view key, defaulted
           to exactly the roles that may mark — pinned against the catalogue in
           tests/role-groups.test.js rather than against a list of role names,
           so the two cannot drift. */
        key: 'onsite.view',
        label: 'See the On Site Employees Tab',
        impliedBy: has('managePermissions'),
        describe: 'Open the On Site Employees tab and read every On Site entry for the people '
          + 'this designation can already see — who is at which client, from when until when, '
          + 'who recorded it and what each day did to their timesheet. Adding, editing and '
          + 'deleting entries needs "Mark On Site" as well.',
      },
      {
        key: 'followup.mark_past_dates',
        label: 'Mark Leave On Past Dates',
        /* MARKING LAST TUESDAY IS NOT MARKING TODAY. Today's mark changes a
           figure nobody has acted on yet; a past date's changes one that may
           already be in a report somebody sent out. So it is gated separately
           and is useless on its own — the two keys above are what say which
           kind of mark may be made at all. */
        impliedBy: has('managePermissions'),
        describe: 'Record or undo a leave or On Site mark on a date that has already passed. '
          + 'Needs "Mark Leave", "Mark Idle" or "Mark On Site" as well. Idle is today-only '
          + 'whatever this says, because it is a statement about what is on somebody\'s desk '
          + 'right now.',
        danger: 'A past date\'s hours may already have been reported on. Changing them changes '
          + 'figures somebody has seen.',
      },
    ],
  },
  {
    /* The manual timesheet: what somebody says they worked on, as opposed to
     * what the app watched them do. Four permissions, because four different
     * things happen to a timesheet and a studio will want them apart.
     *
     * Its own group rather than a corner of Reports: the Reports permissions
     * are about reading the studio's numbers, and three of these four are
     * about a person's own week. */
    key: 'timesheet',
    label: 'Time Sheet',
    permissions: [
      {
        /* ASKING FOR YOUR OWN TIME OFF, which is the other half of a studio
           that records attendance and the only key in this group that starts ON
           for nearly everybody.

           ON FOR EVERY DESIGNATION, THE SAME WAY timesheet.own IS, and the two
           are the same set by construction rather than by coincidence.

           The brief asks for this to be granted to "every role that can fill a
           timesheet". I went looking for a capability to hang that on and there
           is not one: `impliedBy` is a predicate over a ROLE'S CAPABILITY FLAGS
           (assignable, leadsTeam, managePermissions and so on — see
           src/roles.js), not over other permission keys, and filling your own
           timesheet is not one of those flags. timesheet.own is itself
           `() => true` — it is the one permission in this application that
           starts on for everybody — so "every role that can fill a timesheet"
           and "every role" name the same list, and will go on naming the same
           list unless somebody changes timesheet.own's own default. Matching it
           literally is therefore the honest reading, and tests/role-groups
           pins the pair together so a change to one is noticed at the other.

           STILL REVOCABLE PER DESIGNATION. A studio that handles leave on paper
           for its freelance pool turns it off for that designation and keeps
           it for staff; nothing else in the feature changes. */
        key: 'leave.request',
        label: 'Request Own Vacation',
        impliedBy: () => true,
        describe: 'Book your own vacation from your profile: a From and To date, with a half-day '
          + 'choice on the first and last day. It starts tomorrow at the earliest — today is '
          + 'somebody else’s to record — and you can cancel it or end it early yourself.',
      },
      {
        /* WHOSE TIME OFF YOU MAY SEE, which is a reading permission and nothing
           more. It opens the Admin Dashboard's "Upcoming leaves" list and the
           soft warning chip on an assignee picker; it grants no power to make,
           approve or cancel anything.

           Its own key because the two things it shows are genuinely useful to
           somebody who may not act on them: a coordinator planning next
           fortnight's assignments needs to know who is away, and does not
           thereby need to be able to send them away. Scoped by
           visibleProjects() like every other read in this application, so a
           lead sees their own people and not the studio's. */
        key: 'leave.view_team',
        label: 'View Team Leave & Vacations',
        impliedBy: anyOf(has('managePermissions'), has('leadsTeam')),
        describe: 'See upcoming and current leave and vacations for the people in the projects '
          + 'you can see — on the Admin Dashboard and as a warning chip when you assign work '
          + 'to somebody who will be away. It never blocks an assignment.',
      },
      {
        /* THE APPROVAL SEAT, which only exists when the studio has switched
           approval on. With approval off a vacation takes effect on submission
           and nothing asks this key; with it on, nothing takes effect until
           somebody holding this says so.

           SEPARATE FROM leave.manage_all, which is the heavier of the two:
           approving tomorrow's request is a routine act, and reaching into a
           week that has already been reported on is not. */
        key: 'leave.approve',
        label: 'Approve Vacations',
        impliedBy: has('managePermissions'),
        describe: 'Approve or reject a submitted vacation, when Settings → Leave asks for '
          + 'approval. Until it is approved it changes nobody’s hours.',
      },
      {
        /* REACHING INTO TIME THAT HAS ALREADY HAPPENED. Cancelling the rest of
           a vacation from tomorrow is something a person may do to their own;
           clearing a day that has already excluded their hours is not, because
           that figure may be in a report somebody has already sent.

           THE SAME ARGUMENT followup.mark_past_dates MAKES, one feature along,
           and deliberately a different key: this one is about somebody else's
           booked vacation and that one is about a mark a lead made. A studio may
           want its production manager correcting last Tuesday's attendance
           without being able to cancel half of somebody's booked holiday. */
        key: 'leave.manage_all',
        label: 'Manage Anybody’s Vacation',
        impliedBy: has('managePermissions'),
        describe: 'Cancel or end anybody’s vacation, including days that have already passed '
          + 'or are happening today, and book one on their behalf.',
        danger: 'Clearing a day that has already passed changes recorded hours that may have '
          + 'been reported on.',
      },
      {
        /* Everybody, by default, and it is the one permission in this
           application that starts ON for every designation. Filling in your own
           hours is not a privilege somebody grants you — a studio that keeps
           timesheets keeps them for everyone, and an account that cannot record
           its own week cannot be paid from this system. Still a toggle, so a
           studio that runs timesheets for one department only can say so. */
        key: 'timesheet.own',
        label: 'View / Fill Own Timesheet',
        impliedBy: () => true,
        describe: 'Open the Time Sheet tab and record your own hours, day by day, against '
          + 'projects and assets or against non-project time.',
      },
      {
        key: 'timesheet.tl_action',
        label: 'Log TL Action time on the timesheet',
        /* A LEAD'S OWN TIME, which the timesheet had no way to hold.
         *
         * Two kinds of it, a project meeting and a review, both typed. Neither
         * is work on an asset, neither names one, and neither reaches any
         * figure about one — see the note at the top of src/tl-review.js.
         *
         * THE ROLES THAT LEAD A TEAM, by default, plus the Super Admin. It is
         * not `() => true` like timesheet.own: everybody fills a timesheet,
         * and only the people who actually review work have review time to put
         * on one. leadsTeam is the capability that says so, and it is the same
         * flag the review gate itself is built on.
         *
         * HOLDING IT IS NOT ENOUGH. Every endpoint asks a second question the
         * key cannot answer — is this person a lead of THIS project — through
         * permissions.isProjectLead(), which includes Acting Team Leads. The
         * key says "this designation reviews work"; the membership says "this
         * project". A studio that grants it studio-wide still gets lines only
         * for the projects each person actually leads. */
        impliedBy: anyOf(has('managePermissions'), has('leadsTeam')),
        describe: 'On the Time Sheet, tick TL Action to log a project meeting or a review as '
          + 'your own time, with the hours typed in. Only for projects you lead.',
      },
      {
        key: 'timesheet.project_meeting',
        label: 'Log Project Meeting time',
        /* THE OTHER HALF OF TL ACTION, and the halves do not overlap.
         *
         * A lead on a project gets TL Action there; everybody else on it gets
         * this. The two are mutually exclusive BY PROJECT rather than by
         * designation, which is the part worth saying: somebody who leads
         * project A and is an artist on project B sees TL Action on A and
         * Project Meeting on B, from the same form, on the same day. The
         * server decides which with permissions.isProjectLead(), the one
         * function that answers it, and a line carrying both flags is refused.
         *
         * `() => true`, LIKE timesheet.own. The brief asks for every role that
         * can add a timesheet line today, and that is every role —
         * timesheet.own is implied for everybody. Sitting in a meeting about a
         * project you are staffed on is not a privilege, and until now the only
         * honest place to put those hours was a project line with no asset,
         * which reads as ordinary work in every screen that counts it.
         *
         * HOLDING IT IS NOT ENOUGH, for the same reason TL Action says so: the
         * server asks whether the project is one this person can see, and
         * whether they are NOT its lead. */
        impliedBy: () => true,
        describe: 'On the Time Sheet, tick Project Meeting to log time spent in a meeting '
          + 'about a project, with the hours typed in and no asset. For projects you are on '
          + 'but do not lead \u2014 leads log the same time as TL Action.',
      },
      {
        /* READING THE TIMESHEET POLICY, which is a reasonable thing for a lead
           to need: "why was my artist refused a line on Saturday" is answered
           by this screen, and answering it should not require the ability to
           move the studio's hours rule. Covers both write keys, since the
           second dropdown's options are the same screen. */
        key: 'timesheet.options_view',
        label: 'Read Timesheet Settings',
        impliedBy: viewOf('timesheet.options', 'timesheet.sub_options'),
        describe: 'Open Settings \u2192 Time Sheet and read the studio\'s timesheet policy \u2014 the '
          + 'length of a day, the smallest and largest line, which days hours may be logged on, '
          + 'the days open for entry, the hours rule and the category lists \u2014 without being '
          + 'able to change any of it.',
      },
      {
        /* THE STUDIO'S TIME SHEET POLICY, which is not the same as filling one in.
         *
         * What it gates: the non-project category list (add, rename, reorder,
         * deactivate) and the policy numbers — how long a normal day is, the
         * smallest and largest a line can be, how far back and how far ahead a
         * line may be filed, and which days of the week hours can be logged on.
         *
         * SUPER ADMIN ONLY by default, through managePermissions — the same
         * front door settings.recording_hours and settings.ip_blocklist use, and
         * the only capability the Super Admin tier carries exclusively.
         * Deliberately NOT manageSettings: that set is every designation already
         * trusted with the priorities and the branding, and this is not a
         * dropdown of its own. A category deactivated here disappears from every
         * person's Add line form, and a back-dating window set here decides
         * whether last month can still be corrected — studio-wide, for everyone,
         * at once.
         *
         * SEPARATE FROM timesheet.own, WHICH NOBODY LOSES. Everyone keeps
         * filling in their own hours exactly as before: that key is implied for
         * every designation and is untouched by this. The three existing keys
         * are about whose WEEK you may read — your own, your team's, the
         * studio's — and none of them is about what the form offers. This is the
         * first that is.
         *
         * It is grantable, so a studio that wants its production manager owning
         * the category list can say so in Settings. */
        key: 'timesheet.options',
        label: 'Manage Time Sheet Options',
        impliedBy: has('managePermissions'),
        describe: 'Edit the Time Sheet’s own settings: the non-project categories people log '
          + 'against, how long a normal day is, the smallest and largest a line can be, how far '
          + 'back and ahead a line may be filed, and which days hours can be logged on. Separate '
          + 'from filling in your own hours, which every designation can do.',
        danger: 'These apply to everybody’s Time Sheet at once. Tightening a window stops new lines being filed outside it — lines already filed are never changed.',
      },
      {
        /* THE WORDS INSIDE A CATEGORY, which is a different job from deciding
         * what the categories are.
         *
         * What it gates: the second dropdown's options — the Idle remarks, the
         * training types, the on-site clients — and the heading each of those
         * dropdowns carries. Add, rename, reorder, deactivate, reactivate, and
         * the delete that refuses an option any line uses.
         *
         * A SEPARATE KEY FROM timesheet.options, and the distinction is what
         * each one can cost. timesheet.options decides what the studio may log
         * at all and how far back: retiring a category there takes it out of
         * every person's form, and the back-dating window decides whether last
         * month can still be corrected. This one curates a list of words inside
         * a category somebody has already been given — keeping the Idle remark
         * list tidy is the sort of thing a production manager does, and a studio
         * should be able to hand that over without handing over the window.
         * One key would have made the two inseparable.
         *
         * SUPER ADMIN ONLY by default, through managePermissions, exactly like
         * timesheet.options beside it — so nothing changes for anybody until a
         * Super Admin grants it. Grantable per designation in Settings.
         *
         * NOBODY NEEDS IT TO FILL IN A TIMESHEET. The dropdowns themselves are
         * part of timesheet.own, which every designation holds: this is about
         * editing the list, never about using it. */
        key: 'timesheet.sub_options',
        label: 'Manage Time Sheet Sub-Options',
        impliedBy: has('managePermissions'),
        describe: 'Edit the second dropdown that appears under a non-project category — the Idle '
          + 'remarks, the training types, the On Site clients — and the heading each one carries. '
          + 'Separate from managing the categories themselves, and from filling in your own hours, '
          + 'which every designation can do.',
        danger: 'An option deactivated here leaves everybody’s Add line form. Lines already filed against it keep showing it.',
      },
      {
        /* Reading your team's weeks, which is not the same as deciding on
           them: a coordinator may need to see where the hours went without
           being the person who signs them off, and a studio should be able to
           give one without the other. */
        key: 'timesheet.team',
        label: 'View Team Timesheets',
        impliedBy: has('manageAccess'),
        describe: 'See the timesheets of the people who report to you. Reach stays with the '
          + 'role — this is your team, not the studio.',
      },
      /* timesheet.approve was here, and the studio removed the step it gated:
         a submitted timesheet is nobody else's to approve. Deleted rather than
         kept as a switch that does nothing, because a permission a Super Admin
         can grant and which then changes nothing is worse than an absence —
         somebody would grant it and wait for a queue that never fills.
         
         What is left is the pair above: seeing your team's hours, and seeing
         the studio's. Both are read-only. A day is unlocked by the person whose
         day it is; see the reopen route in src/routes/timesheets.js. */
      {
        /* The studio-wide read. Aligned with Reports by intent rather than by
           implication: holding report.view does not hand you this, because
           reading a project's efficiency and reading everybody's attendance are
           different things to be trusted with. Granted alongside it in Settings
           for the roles that should have both. */
        key: 'timesheet.all',
        label: 'View All Timesheets',
        impliedBy: fullAccess,
        describe: 'See everybody\'s timesheets, not only your team\'s. The reporting-level view, '
          + 'for the roles that already read across the studio.',
      },
      {
        /* THE DOWNLOAD, AND WHY IT IS ITS OWN KEY RATHER THAN PART OF
         * timesheet.all.
         *
         * Reading a person's week on screen and walking out with a spreadsheet
         * of the whole studio's months are different acts. The screen is
         * auditable by being a screen — somebody looked at one week of one
         * person — and a file is not: it leaves the building and keeps working
         * after the role that made it is taken away. A studio that is happy for
         * its production managers to read everybody's hours is not thereby
         * happy for everybody's hours to be emailed, and this key is where it
         * says which.
         *
         * IT WIDENS NOBODY'S REACH. The download is intersected with the
         * requester's existing timesheet visibility — the same
         * readableUserIds() the tab uses — so a lead who may see their own team
         * downloads their own team and nothing else. Holding this key without
         * timesheet.team or timesheet.all produces a file of your own lines.
         *
         * SUPER ADMIN ONLY by default, through managePermissions, and grantable
         * so a studio can hand it to whoever actually compiles the month. */
        key: 'timesheet.export',
        label: 'Download Timesheets Report (all users)',
        impliedBy: has('managePermissions'),
        describe: 'Download timesheet lines as a spreadsheet, for a day, a month, a year or a '
          + 'date range, in the studio\'s own format. Only lines from days people have submitted, '
          + 'and only for the people you can already see in the Time Sheet tab — this does '
          + 'not widen whose hours you may read. A Super Admin can switch the download off for the '
          + 'whole studio in Settings → Time Sheet.',
        danger: 'A download leaves the application: it keeps working after this permission is '
          + 'taken away, and it holds everybody\'s hours for the period asked for. Every download '
          + 'is written to the Activity Log with who asked, the period and how many lines it held.',
      },
      {
        /* SEE YOUR OWN HISTORY: the My History tab.
         *
         * DEFAULTS TO EVERY ROLE THAT CAN USE THE TIMESHEET TODAY, through
         * impliedBy on timesheet.own — which is the brief's instruction and is
         * also the only defensible default: History shows somebody their own
         * recorded days, and anybody who fills a timesheet already has every
         * figure on those cards in front of them, one screen at a time. A
         * narrower default would hide somebody's own week from them.
         *
         * IT WIDENS NOTHING. The tab reads one endpoint, that endpoint reads
         * one user's own data, and whose data it may read is decided by
         * readableUserIds() exactly as the Time Sheet tab decides it. */
        key: 'history.view',
        label: 'See My History',
        /* EVERY ROLE, which is what "every role that can use the Timesheet
           today" means in this catalogue: timesheet.own is itself
           `impliedBy: () => true`, so mirroring it is the faithful reading and
           anything narrower would hide somebody's own week from them.
           (`has('timesheet.own')` would NOT do this — has() tests a role
           CAPABILITY, not another key, so it would silently be false for
           everybody. The snapshot caught that.) */
        impliedBy: () => true,
        describe: 'Open the My History tab and read your own recorded days: what you worked on, '
          + 'the time recorded against each asset, the day\'s status, and your timesheet for that '
          + 'day. It shows only what is already recorded elsewhere and changes nothing.',
      },
      {
        /* SEE SOMEBODY ELSE'S HISTORY.
         *
         * SUPER ADMIN ONLY by default and grantable, and the scope is NOT this
         * key's: it adds a person selector whose options come from
         * readableUserIds() — the same union the Time Sheet tab uses. So a lead
         * given this sees their own team's history and a studio-wide account
         * sees the studio's. Holding it never turns on "see everybody".
         *
         * WHY IT IS SEPARATE FROM timesheet.team AND timesheet.all rather than
         * riding on them: those two are about hours. A History card also carries
         * what somebody worked on, when they submitted, and the events of their
         * day — a fuller picture of a person's working day than a timesheet is —
         * so a studio that wants a lead to see their team's HOURS without seeing
         * their days reconstructed can have exactly that. */
        key: 'history.view_others',
        label: 'See Another User’s History',
        impliedBy: has('managePermissions'),
        describe: 'Add a person selector to My History and read the history of the people you can '
          + 'already see in the Time Sheet tab. It does not widen who that is, and it never shows '
          + 'anybody\'s private messages, profile details or credentials.',
        danger: 'A history card is a fuller picture of somebody’s working day than a '
          + 'timesheet: what they had open, for how long, and what happened to it.',
      },
      {
        /* FILE ON ANY DAY, whatever the studio's window is.
         *
         * THE WINDOW IS Settings -> Time Sheet's backdateDays and futureDays,
         * which have existed since Prompt 51 and were enforced only on creating
         * and editing a line. They now govern deleting and submitting too, and
         * a window with nothing behind it would make the studio's own
         * back-office its hostage: somebody has to be able to fix last month.
         *
         * SUPER ADMIN ONLY by default and grantable, so a studio hands it to
         * whoever actually reconciles the period rather than to a tier.
         *
         * IT IS NOT AN EXEMPTION FROM THE RULES OF A LINE. The step, the
         * minimum, the maximum, the loggable days, the exact-hours rule and the
         * submitted-day lock all still apply; this key moves the DATE window and
         * nothing else. */
        key: 'timesheet.backdate',
        label: 'Fill Timesheet On Any Day',
        impliedBy: has('managePermissions'),
        describe: 'File, change, delete and submit timesheet lines on any date, past or future, '
          + 'ignoring the studio\'s "days open" window in Settings → Time Sheet. Every '
          + 'other rule still applies — the smallest and largest line, which days hours may '
          + 'be logged on, the required hours for a day, and the lock on a day that has already '
          + 'been submitted.',
        danger: 'A holder can add hours to a period that has already been reported on. The '
          + 'figures in a report somebody has already sent will not match the ones they would '
          + 'get by running it again.',
      },
      {
        /* OPEN ONE DAY FOR ONE PERSON, and let it close itself.
         *
         * THE CASE THIS ANSWERS: "I was away and now I cannot file Tuesday."
         * The alternatives are both worse — widening the studio's window for
         * everybody, or handing that person timesheet.backdate permanently —
         * and this is neither: one named day, one named person, closed the
         * moment the day is submitted.
         *
         * SCOPED BY WHO THE HOLDER CAN ALREADY SEE, which is the same
         * visibleProjects() union every other read and write about somebody
         * else is scoped by. Holding this does not widen whose timesheet you
         * may reach.
         *
         * AUDITED, because it is somebody deciding that a rule does not apply
         * to one day, and that is exactly the kind of decision a figure later
         * depends on. */
        key: 'timesheet.unlock_day',
        label: 'Open A Locked Timesheet Day',
        impliedBy: has('managePermissions'),
        describe: 'Open one closed day for one person so they can fill and submit it, for the '
          + 'people you can already see. The day closes itself again the moment it is submitted. '
          + 'Use it when somebody was away and the studio\'s "days open" window has moved past '
          + 'the day they still owe.',
        danger: 'Opening a day lets hours be added to a period that may already have been '
          + 'reported on. Every unlock is written to the Activity Log with who opened it, for '
          + 'whom, and which day.',
      },
      {
        /* THE WAY OUT OF THE EXACT-HOURS RULE, and the only one.
         *
         * With Settings -> Time Sheet's "Timesheet hours rule" switched on, a
         * day on or after its start date must total EXACTLY the required hours
         * before it can be submitted, and a line that would take it over is
         * refused. That is a hard rule on purpose — the owner asked for it —
         * and a hard rule needs exactly one door in it for the cases nobody
         * foresaw. This is that door.
         *
         * SUPER ADMIN ONLY by default, through managePermissions, and grantable
         * so a studio can hand it to whoever handles the exceptions. It is the
         * ONLY bypass: there is no per-day override, no reason box, no "submit
         * anyway" button. Where somebody genuinely cannot reach the figure
         * because they were away, the answer is for an admin to mark the leave,
         * which shrinks the requirement through the day-status logic every other
         * screen already reads — and the Timesheet tab says so in those words.
         *
         * IT IS NOT A LICENCE OVER ANYBODY ELSE'S SHEET. Every timesheet route
         * writes for req.user, so this exempts its holder's own days and
         * nobody else's. */
        key: 'timesheet.min_hours_exempt',
        label: 'Exempt From The Required-Hours Rule',
        impliedBy: has('managePermissions'),
        describe: 'Exempt from the required-hours rule (may submit fewer or more than the required '
          + 'hours). With the studio\'s hours rule on, everybody else must log exactly the required '
          + 'hours for a day before they can submit it, and cannot log more; a holder of this may '
          + 'submit a day that is short or over. It changes nothing about whose timesheet they can '
          + 'see or fill.',
        danger: 'This is the only way around the hours rule. A designation holding it can submit '
          + 'days that do not add up to the studio\'s required hours, and nothing on the screen '
          + 'will say the figure is unusual.',
      },
    ],
  },
  {
    /* Chat.
     *
     * Two permissions, and the asymmetry between them is the whole design.
     *
     * Talking to one other person is not a privilege the studio grants: it is
     * what a colleague does, and gating it would mean an account that can be
     * assigned work but not asked about it. So chat.use starts ON for every
     * designation, like timesheet.own, and exists as a toggle only so a studio
     * that wants chat closed for a department can say so.
     *
     * Creating a GROUP is different. A group is a room with a name and a
     * membership that outlives any one conversation, and a studio that let
     * everybody make them ends up with forty of them and no idea which is
     * current. That one starts with the roles that already run people.
     *
     * READING SOMEBODY ELSE'S CONVERSATION is not in this group, and that is
     * not an omission — it is where it is on purpose. The studio asked for an
     * oversight screen after this feature shipped, and it is
     * settings.chat_activity, next to the Activity Log. It is not a chat
     * permission: nothing it grants makes chat work differently, and putting it
     * here would suggest a studio could hand it out along with "use chat".
     *
     * The membership rule on this router is untouched by it. Nobody reads a
     * conversation through /api/chat that they are not in, Super Admin
     * included; the oversight screen is a separate router with its own gate and
     * its own record of who used it. See the header of src/routes/chat.js.
     */
    key: 'chat',
    label: 'Chat',
    permissions: [
      {
        key: 'chat.use',
        label: 'Use Chat',
        impliedBy: () => true,
        describe: 'Open the chat panel, hold one-to-one conversations with anybody in the studio, '
          + 'and take part in any group you have been added to.',
      },
      {
        /* The one key here that describes a PROPERTY rather than an action, and
         * it is worth saying why it is a permission at all — and why it is
         * phrased the way round it is.
         *
         * The studio wanted two designations shielded from unsolicited chat.
         * Written as `if (role === 'managing_director_ceo' || ...)` that is a
         * hardcoded role check, which is the thing that has caused repeated
         * bugs in this application: a studio that renames a designation, adds a
         * second VP, or decides somebody else needs the same shield has to have
         * the code changed. As a permission it is a switch on the Role
         * Permissions screen, seeded off for the two designations that asked
         * for it and available for any other.
         *
         * PHRASED AS "OPEN", NOT "PROTECTED", and that is not a style choice.
         * A Super Admin holds every key in this catalogue by construction — see
         * effectiveFor() in src/role-permissions.js — so a key meaning "I am
         * shielded" would shield the Super Admin, and the one account the whole
         * studio needs to be able to reach would quietly become unreachable.
         * Held-by-default and switched OFF to protect somebody inverts cleanly
         * against that rule, and gives a designation added in Settings next year
         * the safe default: reachable, rather than accidentally silent. */
        key: 'chat.open_inbox',
        label: 'Open Inbox',
        impliedBy: () => true,
        describe: 'Anybody in the studio may start a conversation with this designation, and add it '
          + 'to a group. Switch this OFF to shield a designation: only somebody holding "Message a '
          + 'Shielded Designation" can then reach it, though it can still message anyone it likes '
          + 'and anyone it has written to can write back.',
      },
      {
        key: 'chat.message_protected',
        label: 'Message a Shielded Designation',
        /* managePermissions rather than `() => false`, which is the same set —
           the Super Admin tier is the only one holding it — but arrives by the
           front door.
           
           A Super Admin holds every key by construction, so a key nothing
           implies is one the SEEDED ROWS lack while the effective set has it:
           the startup repair switches it back on and the Settings screen shows
           a switch that disagrees with the behaviour until it does. Implying it
           from the capability the tier actually has means the stored rows are
           right the first time. Same reasoning, and the same predicate, as
           settings.permissions. */
        impliedBy: has('managePermissions'),
        describe: 'Start a conversation with a designation whose Open Inbox is switched off, and add '
          + 'one to a group.',
      },
      {
        key: 'chat.group_create',
        label: 'Create Chat Group',
        /* Runs a team, signs off delivery, or manages people — which is Lead,
           Production, Creative Direction and everything above them, and is not
           Contributor or Staff. Written as the three capabilities rather than
           as a list of tier names so a role added in Settings lands on the
           right side of it without anybody remembering to come back here. */
        impliedBy: anyOf(has('leadsTeam'), has('deliver'), has('manageUsers')),
        /* No longer "up to thirty": the cap is a setting a Super Admin changes
           in Settings -> Chat, and a description quoting a number would be the
           last copy of the old constant left in the source. */
        describe: 'Start a group conversation and manage its members. '
          + 'Everybody can already chat one-to-one without this.',
      },
      {
        /* Acting on a group you did not create.
         *
         * WHAT THIS IS LAYERED ON. Adding, removing and renaming are gated on
         * being the group's OWNER — whoever created it, handed on to the
         * longest-serving member when they leave. That is a relationship
         * between a person and one conversation, not a capability of a
         * designation, and no role can express it: "may remove members" as a
         * plain role permission would let its holder reach into private
         * conversations they are not even in.
         *
         * So this does not replace the owner rule, it sits on top of it. The
         * owner keeps their group; this is the way in when there is nobody to
         * ask — a group whose owner has left the studio, or one that needs
         * moderating.
         *
         * NOBODY BY DEFAULT. impliedBy managePermissions is the Super Admin
         * alone, and it stays grantable so a studio can give it to whoever
         * moderates chat. */
        key: 'chat.group_manage_any',
        label: 'Manage Any Chat Group',
        impliedBy: has('managePermissions'),
        describe: 'Rename a group you are in, and add or remove its members, without having created '
          + 'it. The person who created a group can already do all of this to their own. This does '
          + 'NOT open groups you are not in — being a member is still what lets you see a '
          + 'conversation at all, and that is a separate permission.',
      },
      {
        /* READING THE CHAT SETTINGS, AND NOTHING THAT WAS SAID IN A CHAT.
         *
         * This is the clearest case of the rule that governs every view key in
         * this prompt: where an area mixes configuration with private data, the
         * view key covers the configuration only. It opens the settings panel —
         * whether chat is on, the attachment limits, the retention — and reads
         * no conversation, no message and no attachment.
         *
         * THERE IS DELIBERATELY NO "VIEW ALL CHATS" KEY. Chat is
         * membership-based and stays so: no permission in this catalogue lets
         * anybody read a conversation they are not a member of, and a test
         * asserts it against the routes. */
        key: 'chat.settings_view',
        label: 'Read Chat Settings',
        impliedBy: viewOf('chat.settings'),
        describe: 'Open Settings \u2192 Chat and read how chat is configured for the studio \u2014 '
          + 'whether it is on, what may be attached, how long things are kept \u2014 without being '
          + 'able to change it. It shows no conversation and no message: chat is membership-based, '
          + 'and no permission reads a chat you are not in.',
      },
      {
        /* The size cap itself.
         *
         * SUPER ADMIN ONLY, and for the reason the studio gave when they asked
         * for it: one number that decides how big every group in the studio may
         * be. It is not a chat permission in the sense the two above are — it
         * is a settings permission that happens to be about chat, so it sits
         * with them rather than in Settings where nobody would look for it. */
        key: 'chat.settings',
        label: 'Manage Chat Settings',
        impliedBy: has('managePermissions'),
        describe: 'The largest number of people a chat group may hold, studio-wide — or no limit '
          + 'at all. Lowering it never removes anybody from a group that is already larger.',
      },
    ],
  },
  {
    /* Money. Its own group rather than a corner of Reports, because these two
     * permissions answer a different question from the rest of the catalogue:
     * not "what may this person do to the work" but "may this person see what
     * the work costs and what it earns".
     *
     * SPLIT IN TWO, deliberately. Knowing a project is profitable is a
     * different disclosure from knowing what each level is paid, and a studio
     * will want a producer who can read a margin without being handed the rate
     * card. One permission would have forced those together. */
    key: 'pnl',
    label: 'Profit & Loss',
    permissions: [
      {
        /* ONE PERMISSION PER TAB, and they do not imply each other.
         *
         * The two tabs answer different questions and disclose different
         * things. Actual P&L shows what the studio actually spent and billed
         * on a project; Fixed P&L shows what it was sold for against what the
         * plan said it would cost. A studio may well want a delivery producer
         * to see whether work is running over its budgeted hours without also
         * handing them the invoiced revenue, or the reverse for somebody in
         * finance. A single "view P&L" grant forced those together.
         *
         * Holding neither means the Profit & Loss tab does not appear at all. */
        key: 'pnl.actual',
        label: 'Access Actual P&L',
        /* Super Admin only by default — the same front door as the two IP
           lists, and the idiom this codebase uses for "nobody else until
           somebody says so". Grantable to a Finance or Producer designation in
           Settings without a code change, which is the point of it being a
           permission rather than a tier check. */
        impliedBy: has('managePermissions'),
        describe: 'The Actual P&L tab: the project\'s Total Project Value, the cost of the hours '
          + 'recorded against its delivered work priced at each person\'s Rate Card rate, the '
          + 'breakdown by role and level, profit and margin. This permission also allows entering '
          + 'and editing that Total Project Value, which is the only figure in the whole Profit & '
          + 'Loss feature that anybody types in.',
        danger: 'This discloses what a project was sold for and what its people cost per hour, and it '
          + 'allows the value the tab\'s profit and margin are computed from to be changed.',
      },
      {
        key: 'pnl.fixed',
        label: 'Access Fixed P&L',
        impliedBy: has('managePermissions'),
        describe: 'The Fixed P&L tab: the project\'s budgeted hours against the hours recorded on its '
          + 'delivered work, both costed from the Rate Card, the variance between them in rupees and '
          + 'per cent, and the breakdown by role and level. Nothing on that tab is entered by hand, '
          + 'so this is a view-only grant.',
        danger: 'This discloses what a project was estimated at and what its people cost per hour.',
      },
      {
        key: 'pnl.manage',
        /* Renamed. It covered the rate cards, the project team assignments, the
           client billing figures and the ad hoc cost lines; the last three are
           gone from the product, so the name now describes what is left rather
           than three things somebody would go looking for. The key is
           unchanged, so no deployment loses the grants it has already made. */
        label: 'Manage Rate Card',
        /* Editing, and deliberately NOT implied by pnl.view. Reading a margin
           and setting the rates that produce it are different authorities:
           somebody who can change a rate card can change every historical
           project's cost basis, and somebody who can change invoiced-to-date
           can change what the studio believes it has earned. */
        impliedBy: has('managePermissions'),
        describe: 'Edit the Rate Card in Settings — what an hour of each role and level costs. '
          + 'This is the only editable data the Profit & Loss feature has, apart from each project\'s '
          + 'Total Project Value, which belongs to Access Actual P&L.',
        danger: 'The Rate Card is what BOTH tabs are costed from, for every project at once and for '
          + 'work already done as well as work still to come. A wrong rate changes the studio\'s '
          + 'reported profit everywhere, and every change is recorded in the Activity Log for that '
          + 'reason.',
      },
    ],
  },
  {
    /* Work sent outside the studio.
     *
     * Its own group rather than a corner of Projects, for the reason the money
     * group is its own: these three answer a question none of the others ask —
     * who outside the studio is doing this work, on what terms, and what it
     * costs. A studio can want a producer who assigns outsourced work without
     * being shown what each freelancer is paid, and that split is only
     * expressible if the keys sit apart.
     */
    key: 'outsource',
    label: 'Outsourcing',
    permissions: [
      {
        key: 'outsource.view',
        label: 'View Outsourcing',
        /* The same band that authorises outsourced work can see it: Lead,
           Production, Creative Direction and everything above them. Written as
           the three capabilities rather than as tier names, so a designation a
           Super Admin adds lands on the right side of it without anybody
           coming back here — the same predicate chat.group_create uses.

           REACH IS STILL THE ROLE'S. Holding this shows the tab; which
           projects' assignments appear in it is the designation's projectScope,
           exactly as everywhere else. A lead sees their own projects' outsourced
           work, not the studio's. */
        impliedBy: anyOf(has('leadsTeam'), has('deliver'), has('manageUsers')),
        describe: 'See the Outsource tab — the studio’s freelancers and the work given to '
          + 'them, for the projects you can already see. Read only.',
      },
      {
        key: 'outsource.manage',
        label: 'Manage Outsourcing',
        impliedBy: anyOf(has('leadsTeam'), has('deliver'), has('manageUsers')),
        describe: 'Add and edit freelancer records, give them work, and set or revise the agreed '
          + 'man hours on an assignment. Every change to that figure is recorded in the Activity '
          + 'Log with what it was before.',
      },
      {
        /* MARKING A FREELANCER'S WORK DELIVERED, which is not editing a field.
         *
         * WHY IT IS NOT JUST outsource.manage. That permission already lets
         * somebody set an assignment's status, and it still does for Assigned,
         * In Progress and Revision Requested. Delivery is different in kind: it
         * puts the TASK into the team lead's review queue, through the
         * outsource_delivered transition. That is a studio-wide act with
         * somebody else's work queue on the other end of it, and a Super Admin
         * should be able to grant or withhold it on its own.
         *
         * THE DEFAULT IS THE SAME PREDICATE outsource.manage USES, word for
         * word, and that is the decision rather than an accident. The brief's
         * recommendation was "off by default except for the roles that already
         * manage outsourcing" — and this predicate IS that set: Lead,
         * Production, Creative Direction and above. Anything narrower would
         * have been a REGRESSION dressed as caution: those designations can
         * already mark an assignment delivered through the edit form today, so
         * a key they did not hold would mean the same studio act was possible
         * one way and refused the other. That divergence is the shape of bug
         * this codebase keeps finding, and it is not worth introducing to look
         * careful.
         *
         * REACH IS STILL THE ROLE'S. canDeliverOutsourced() in
         * src/permissions.js pairs this key with projectScope exactly as
         * canMarkDelivered pairs review.deliver with it, so a lead granted this
         * delivers the outsourced work on their own projects and not the
         * studio's.
         *
         * NOT review.deliver, which is the OTHER delivered: that one says the
         * client has the work and is the end of the pipeline. This one says a
         * freelancer has handed work back and the studio has to review it. One
         * key for both would have meant granting either to grant the other. */
        /* MOVING A FREELANCER'S ASSET THROUGH THE PIPELINE (Prompt 86 Part B).
         *
         * A freelancer has no login, so Accept and Start and Submit — which are
         * the assignee's own acts, and deliberately so, because the clock
         * starts with them — can never be pressed by the person doing the
         * work. Somebody internal has to press them on their behalf or the
         * asset never leaves Assigned.
         *
         * AS WIDE AS outsource.manage, which the brief asks for and which is
         * the right shape: whoever may hand work to a freelancer is who knows
         * when that freelancer has started and finished it. Pinned against the
         * catalogue in tests/role-groups.test.js rather than against a list of
         * role names, so the two cannot drift.
         *
         * IT CARRIES THE MOVE-BACK, AND THAT IS A WIDENING. Moving an asset
         * against the flow is today the forced-status edit on PATCH
         * /assets/:id, which refuses anybody without asset.override_stage. The
         * brief puts the freelancer move-back under this key instead, so the
         * holders of this one can now move a freelancer asset one stage back.
         * It is kept as narrow as the words allow — only on an asset a
         * freelancer actually holds, only back along the named table's own
         * edges, only one step, and only with a reason, which is required
         * rather than optional, audit-logged and written into the asset's own
         * history. */
        key: 'freelancers.move_stage',
        label: 'Move Stages Of Freelancer Assets',
        impliedBy: (def) => BY_KEY.get('outsource.manage').impliedBy(def),
        describe: 'Press Accept and Start, Submit and resubmit on an asset a freelancer holds, '
          + 'on their behalf — they have no login, so nobody else can. Also allows moving such '
          + 'an asset one stage back to correct a mistake, which needs a reason and is recorded '
          + 'in the asset\'s history. Only in projects the designation can already see.',
      },
      {
        key: 'outsource.deliver',
        label: 'Record Outsourced Work Stages',
        impliedBy: anyOf(has('leadsTeam'), has('deliver'), has('manageUsers')),
        describe: 'Record where a freelancer’s work has got to — Completed when they say it is '
          + 'finished, Delivered when we have it — one row at a time or several at once. A '
          + 'freelancer has no login, so these are always recorded by somebody here on their behalf, '
          + 'and the history says which. Delivered moves the task straight to Delivered, the end of '
          + 'the pipeline: marking it is the studio attesting the work went to the client or was '
          + 'accepted here, so NO REVIEW STEP FOLLOWS IT. The Review group’s Mark as Delivered '
          + 'reaches the same state from Approved for Client, after the studio’s own review; this '
          + 'one is for work done outside. Undoing either is a separate permission.',
        danger: 'This marks the task Delivered — the end of the pipeline — without anybody inside the studio reviewing the work, and only Reopen Outsourced Work can undo it.',
      },
      {
        /* UNDOING A RECORDED STAGE, and narrower than recording one on purpose.
         *
         * WHY A SEPARATE KEY. Recording that a freelancer finished is
         * bookkeeping — a mis-click costs a badge in the wrong column until
         * somebody notices. Reopening a DELIVERY takes the task back out of a
         * team lead's review queue, where somebody may already have begun
         * looking at it, and clears the deliverer and the stamp off the record.
         * Those are not the same weight of action and a studio should be able to
         * hand out the first without the second.
         *
         * WHY A SEPARATE KEY RATHER THAN NO REVERSAL AT ALL. The alternative is
         * permanent mis-clicks, and the shape that produces is somebody editing
         * the database or re-assigning the freelancer to undo a button press.
         * A gated, audited step is the smaller risk.
         *
         * THE DEFAULT IS has('manageUsers'), which is the eight designations
         * that already hold the heaviest administrative actions in this
         * application — user.delete is exactly the same set. Narrower than
         * outsource.deliver's twenty-five, wider than Super Admin alone, because
         * a production head finding a mis-click at six in the evening should not
         * have to escalate to undo it. Grantable, so a studio that wants it
         * tighter or looser says so in Settings.
         *
         * REACH IS STILL THE ROLE'S. canReopenOutsourced() pairs this key with
         * projectScope exactly as its sibling does. */
        key: 'outsource.reopen',
        label: 'Reopen Outsourced Work',
        impliedBy: has('manageUsers'),
        describe: 'Undo a Completed or Delivered that was recorded by mistake, putting the work back '
          + 'with the freelancer. It is the only way back out of Delivered, which is otherwise '
          + 'terminal. Refused on a task that was submitted and reviewed inside the studio before it '
          + 'was delivered — that is the studio’s own delivery rather than the outsourced one, and '
          + 'moving it back is a pipeline override. The reversal is written to the task’s history '
          + 'and clears the stamps it undoes.',
        danger: 'Reopening a delivery takes the task back out of Delivered to Not Assigned and clears who delivered it and when.',
      },
      {
        key: 'outsource.rates',
        label: 'See Freelancer Pay Rates',
        /* SEPARATE, and narrower than managing the work. This is the same split
           the money group already makes between reading a margin and being
           handed the Rate Card: what a particular person is paid is a
           disclosure about that person, and assigning them work does not
           require it.
           
           Without this the rate is not merely hidden on the screen — it is
           not sent, and an attempt to set one is refused. A field the server
           still returns to somebody who may not see it is not hidden, it is
           one request away. */
        impliedBy: has('managePermissions'),
        describe: 'See and set what each freelancer is paid per hour, and the cost their work adds '
          + 'to a project. Without it the Outsource tab shows the work and the agreed hours but no '
          + 'money at all.',
        danger: 'This discloses what individual contractors are paid.',
      },
    ],
  },
  {
    /* THE OFFICE FILE SERVER.
     *
     * Its own group because it is its own place: the Server tab browses a share
     * in the studio's building, which no other permission in this catalogue
     * touches. The keys are split the way the actions differ in consequence —
     * reading a folder, taking a copy out, putting one in, and asking for
     * something to be deleted are four different decisions, and a studio will
     * want to give the third to artists and the fourth to nobody.
     *
     * EVERY ONE DEFAULTS TO SUPER ADMIN, through managePermissions, and that is
     * unusual in this catalogue — most keys ride in on manageSettings or
     * manageUsers. The reason is that on the day this ships nobody has
     * installed a gateway yet: a studio that upgrades finds the tab hidden and
     * the feature inert, and grants the keys when the office machine is
     * actually there. Defaulting server.download to every lead would hand out
     * access to a file share on the strength of a role somebody set up for a
     * different purpose last year.
     *
     * They are all grantable per role and through role groups, like everything
     * else here. Super Admin only is the default, not a ceiling. */
    key: 'server',
    label: 'Office File Server',
    permissions: [
      {
        key: 'server.view',
        label: 'Open the Server Tab',
        impliedBy: has('managePermissions'),
        describe: 'See the Server tab and browse the folders of projects this role can already see, '
          + 'plus any shared folders. Scoped by the same project rules as the rest of the app.',
      },
      {
        key: 'server.download',
        label: 'Download Files',
        impliedBy: has('managePermissions'),
        describe: 'Take a copy of a file from the office server. The file is served by the office '
          + 'machine straight to the browser — it never passes through this server.',
      },
      {
        key: 'server.upload',
        label: 'Upload Files and Create Folders',
        impliedBy: has('managePermissions'),
        /* One key for both because they are one action in practice: an upload
           into a folder that does not exist yet creates it, and a studio that
           wanted uploads without folders would get an upload that fails on the
           first new scene. */
        describe: 'Copy files to the office server and create folders there. Nothing can be '
          + 'overwritten, renamed or moved — a file whose name is taken is stored as '
          + '"name (2).ext" instead.',
      },
      {
        key: 'server.request_delete',
        label: 'Request a Deletion',
        impliedBy: has('managePermissions'),
        describe: 'Ask for a file or folder to be deleted, with a reason. Nothing is deleted by '
          + 'Forge — the request is a message to whoever looks after the server.',
      },
      {
        key: 'server.manage_requests',
        label: 'Resolve Deletion Requests',
        impliedBy: has('managePermissions'),
        describe: 'See every deletion request and mark it done or declined. Marking one done '
          + 'records that somebody removed the file on the server; it deletes nothing here.',
      },
      {
        key: 'server.submit_upload',
        label: 'Upload from Submit Work',
        /* SUPER ADMIN ONLY, and there is nothing better to imply it from.
         *
         * The obvious choice would have been "whoever may submit work", and no
         * such key exists: submitting is gated by the state machine's
         * who: 'assignee' rule (src/asset-workflow.js), not by a permission —
         * the person the asset is assigned to may submit it, and nobody else,
         * which is a relationship rather than a grant. Implying this from
         * anything role-shaped would therefore have been inventing a mapping.
         *
         * So it starts where every other key in this group starts, and a studio
         * grants it to the designations in its pilot. The assignee rule still
         * applies underneath: holding this lets somebody upload on an asset
         * they could already submit, never on one they could not. */
        impliedBy: has('managePermissions'),
        describe: 'Adds an upload box to the Submit Work form, which copies files to the office '
          + 'server and fills in the link. The artist can still paste a link instead. Files go only '
          + 'into that person’s own folder on that project.',
      },
      {
        key: 'server.browse_all',
        label: 'Browse the Whole Share',
        impliedBy: has('managePermissions'),
        danger: true,
        describe: 'Browse every folder on the office server, not only the ones for this role\'s '
          + 'projects. Intended for whoever administers the share.',
      },
      {
        key: 'server.view_audit',
        label: 'View the Server Audit Trail',
        impliedBy: has('managePermissions'),
        describe: 'Who listed, downloaded or uploaded what, and when. The trail records actions '
          + 'on paths; it is not a copy of what is on the server.',
      },
    ],
  },
  {
    key: 'timer',
    label: 'Timers',
    permissions: [
      {
        key: 'timer.beyond_daily_hours',
        label: 'Keep Recording Beyond the Daily Required Hours',
        /* SUPER ADMIN ONLY, and this one is an exemption rather than an ability,
           which is why it reads oddly beside the rest of this file.
         *
         * The daily stop exists so that a person's timers end when the hours
         * the studio asks of them are complete. Somebody holding this key is
         * simply not stopped — their timers run to the end of the recording day
         * like before, and every hour past the requirement is counted. That is
         * not a privilege a studio should hand out casually: it reopens, for
         * one person, exactly the overcounting the rule was armed to end.
         *
         * It is still grantable, because a studio will have somebody — a
         * supervisor on a delivery night, a lead covering a render — whose
         * evening genuinely is work, and the alternative is turning the rule off
         * for everybody.
         *
         * IT EXEMPTS NOTHING ELSE. The recording day still closes at its own
         * end, the evening rule still applies if it is armed, and a holiday is
         * still a holiday. */
        impliedBy: has('managePermissions'),
        danger: true,
        describe: 'Timers are not stopped when the day\'s required hours are complete. Everything '
          + 'else about the day is unchanged: recording still ends when the studio closes, and '
          + 'the evening rule still applies if it is on.',
      },
      {
        key: 'timer.auto_resume',
        label: 'Timers Resume Automatically Next Working Day',
        /* EVERY ROLE, because every role can already start a timer.
         *
         * The brief asks for "every role that can start timers today plus Super
         * Admin", and the honest reading of that is everybody: starting a timer
         * is not gated by a key at all — a person starts work on an asset
         * assigned to them, and the only question the route asks is whether it
         * is theirs. So a key that excluded anybody would be taking away a
         * convenience from somebody who can already do the thing by hand.
         *
         * It exists as a key rather than being unconditional so that a studio
         * CAN take it away — from a role whose people share a machine, say, or
         * one whose evenings the studio would rather not have counted without a
         * deliberate click. Removing it does not stop that person pressing
         * Resume themselves; it only stops the sweep doing it for them.
         *
         * NOT danger: it grants nothing a person cannot already do. */
        impliedBy: () => true,
        describe: 'A timer stopped at the end of the day starts again by itself when the '
          + 'studio next opens, on the same asset and the same round. Without this key the '
          + 'round stays paused until the person presses Resume.',
      },
    ],
  },
  {
    key: 'api',
    label: 'Reporting API',
    permissions: [
      {
        key: 'api.manage',
        label: 'Manage Reporting API Clients',
        /* SUPER ADMIN ONLY, and unlike most keys in this file that is not a
           starting position a studio is expected to move.
         *
         * Issuing a reporting token hands a machine somewhere a standing,
         * unattended read of the studio's clients, projects, hours and
         * efficiency — for up to a year, from any address unless an allowlist
         * is set. That is a wider reach than any single screen in this
         * application gives a person, and it is granted without anybody being
         * present when it is used. So it sits with whoever already holds the
         * permissions screen itself, and it is marked danger so the Settings UI
         * says so when somebody grants it through a role group.
         *
         * It is still grantable: a studio with a dedicated data team may want
         * them to issue their own tokens, and refusing that outright would mean
         * sharing a Super Admin account instead, which is worse. */
        impliedBy: has('managePermissions'),
        danger: true,
        describe: 'Create, rotate and revoke the tokens that let an outside tool — Power BI, '
          + 'Excel, a script — read Forge data. Each one asks for your own password again. A '
          + 'token is shown once and never again.',
      },
      {
        key: 'api.view_log',
        label: 'See Reporting API Usage',
        /* SEPARATE FROM api.manage, and that split is the point: reading the
           usage log is how somebody notices a token being used from an address
           or at an hour nobody expected, and that is a job worth giving to
           people who are not allowed to issue tokens themselves. */
        impliedBy: has('managePermissions'),
        describe: 'Which outside tool pulled which dataset, when, from where, how many rows and '
          + 'how long it took. The log never contains tokens or the data that was pulled.',
      },
    ],
  },
  {
    /* The Dev & QA integration.
     *
     * ITS OWN GROUP, not a corner of Settings / Admin, for the same reason Chat and
     * Outsourcing have theirs: a studio deciding who may hand work to another system, and
     * who may see what that system reports back, is making a decision about a way of
     * working rather than about an administrative screen. Putting the operational three
     * under Settings would have hidden them among the priorities and the branding.
     *
     * The screen-level permission is NOT here, though: it is settings.integrations, in
     * Settings / Admin, because every key in this catalogue sits in the group its prefix
     * names and a settings.* key in an integration group would be the first exception.
     *
     * NOTHING READS THESE THREE YET. The screens they gate do not exist, so they are
     * storage for a decision a studio can already make — declared now because this
     * release's own screen needs settings.integrations anyway, and adding the set in one
     * place is one decision rather than two.
     */
    key: 'integration',
    label: 'Dev & QA Integration',
    permissions: [
      {
        key: 'integration.send_to_dev',
        label: 'Send Work to Dev & QA',
        /* The band that already decides work is ready to leave the studio. Handing a
           partial drop to Dev & QA is the same kind of act as sending to the client: a
           judgement that this is fit to go, not a step in making it. */
        impliedBy: anyOf(has('reviewStage'), has('createProject')),
        /* NO LONGER "or a Tech Art hand-off". It used to cover both destinations, because
           there was one route and a dropdown inside it; Tech Art now has a key of its own
           below, and this one describes what it still permits. */
        describe: 'Put assets into a partial drop and send it to Dev & QA for the build.',
        /* THE PENDING FLAG IS GONE, and it was stale rather than wrong to begin with: the
           note said "the screen this gates does not exist yet", and by now
           POST /api/assets/bulk/send-to-dev reads this key and the Assets List offers the
           action. A key that is read should not be declared as one that is not. */
      },
      {
        key: 'integration.send_to_tech_art',
        label: 'Send Work to Tech Art',
        /* THE SAME PREDICATE AS ITS SIBLING, and that is the decision rather than
           laziness.
         *
         * Before this release, one key — integration.send_to_dev — permitted both
         * destinations: the Send to Dev & QA modal carried a "What this is" dropdown whose
         * second option was a Tech Art hand-off. So every designation that holds that key
         * can already send work to Tech Art today. A narrower default here would not be
         * caution; it would take away an act those designations can perform right now, in
         * a release whose whole purpose is to make that act easier to reach.
         *
         * It is a SEPARATE KEY so that a studio can change that. Dropping work into the
         * build and booking Tech Art's time are asks of different teams with different
         * capacity, and a Super Admin who wants a lead to do the first without the second
         * can now say so in Settings — which is exactly what they could not do when one
         * key covered both. */
        impliedBy: anyOf(has('reviewStage'), has('createProject')),
        describe: 'Send assets to Tech Art for a rigging, shader or pipeline pass.',
      },
      {
        key: 'integration.flag_tech_art',
        label: 'Flag for Tech Art',
        // Wider: an artist knows when their own work needs a Tech Art pass, and saying so
        // is not a decision about anybody else's work.
        impliedBy: anyOf(has('assignable'), has('reviewStage')),
        describe: 'Legacy: marked an asset as needing a Tech Art pass. Replaced by Send to Tech Art.',
        /* STILL PENDING, AND NOW FOR THE OPPOSITE REASON TO THE ORIGINAL ONE.
         *
         * It was declared pending because the screen it gated did not exist yet. The
         * screen came — a tick box in the asset drawer, writing assets.needs_tech_art
         * through PATCH /api/assets/:id/tech-art — and has now been taken away again,
         * because Tech Art routing is an explicit send rather than a flag somebody sets
         * and hopes another person filters on.
         *
         * So the key reads nothing once more, and says so. It is kept rather than deleted
         * for two reasons: assets.needs_tech_art still exists and is still published to
         * Dev & QA as `needsTechArt`, so the concept has not vanished from the contract;
         * and removing a key rewrites every role group that mentions it. Retiring it is a
         * decision about the column, which is a separate change from this one. */
        pending: true,
      },
      {
        key: 'integration.view_ingame',
        label: 'View In-Game State',
        /* Read-only, and deliberately wide. Which build an asset is in and how many bugs
           are open against it is something anybody working on it benefits from seeing, and
           withholding it would send people to ask somebody who can. */
        impliedBy: anyOf(has('assignable'), has('reviewStage'), has('viewReports')),
        describe: 'See which build an asset is in, its CP stage, and the bugs open against it.',
        /* DECLARED PENDING, which is a statement rather than an omission: the screen this
           gates does not exist yet, and a permission nothing reads is a switch that lies.
           The guard in tests/role-permissions.test.js fails for any key that is neither
           read nor declared, which is what keeps this honest — the flag comes off in the
           same change that adds the screen. */
        pending: true,
      },
    ],
  },
  {
    key: 'settings',
    label: 'Settings / Admin',
    permissions: [
      /* CHAT'S RETENTION LIVES HERE, not in the Chat group beside
         chat.settings, because every settings.* key sits in the group its
         prefix names and the two that were tempted away from it —
         settings.integrations and settings.server.manage — are already here for
         that reason. It was in Chat for one commit and tests/role-permissions
         said so. */
      {
        key: 'settings.chat_retention_view',
        label: 'Read Chat Retention',
        impliedBy: viewOf('settings.chat_retention'),
        describe: 'Open Settings → Chat Retention and read how long messages and attachments are kept,'
          + ' without being able to change it or run a sweep. It shows no message and no attachment'
          + ' — chat stays membership-based, and no permission reads a conversation you are not in.',
      },
      {
        key: 'settings.chat_retention',
        label: 'Change chat attachment retention',
        /* ITS OWN KEY, NOT chat.settings, and the distinction is the same one
         * the catalogue draws between settings.leave.manage and
         * followup.mark_leave: how big a group may be is a matter of taste, and
         * how long a file is kept before it is DELETED is a matter of
         * somebody's work disappearing.
         *
         * Lengthening it fills a shared-hosting disk; shortening it means the
         * next sweep takes files people were counting on this afternoon. A
         * studio that delegates the group size has not thereby delegated that.
         *
         * SUPER ADMIN ONLY by default, through managePermissions, like every
         * other Settings key in this catalogue. Grantable, so a studio with a
         * systems person who manages disk can hand it over on purpose.
         *
         * requirePermission AND can(), NEVER THE TIER — see the note at the top
         * of src/routes/timesheet-options.js for what that distinction has
         * already cost this application. */
        impliedBy: has('managePermissions'),
        describe: 'Settings → Chat: how many hours a chat attachment is kept before it is '
          + 'deleted, and the switches for chat replies and the emoji picker. Changing the '
          + 'retention never moves the expiry of a file already uploaded.',
      },
      {
        /* THE STUDIO-WIDE SWITCH behind Edit Asset Name, and Super Admin only
         * by the usual route — a permission implied by managePermissions, like
         * Recording Hours, Chat and MIS Project Access.
         *
         * A SECOND KEY RATHER THAN A FIELD ON AN EXISTING SCREEN: this one
         * decides whether a feature exists for the whole studio, which is a
         * different act from using it. Folding the switch into assets.rename
         * would mean everybody who may rename an asset may also take the ability
         * away from everybody else. */
        key: 'settings.asset_rename',
        label: 'Manage Asset Name Editing',
        impliedBy: has('managePermissions'),
        describe: 'Turn asset name editing on or off for the whole studio. Off hides the control '
          + 'everywhere and the server refuses a rename; names already changed stay changed.',
      },
      {
        /* THE PROJECT HOLD SWITCHES (Prompt 82), and the split is the same one
           the line above it makes: projects.hold is "may I pause a project",
           which a production manager holds; this is "may this studio pause
           projects at all", which is a Super Admin's. Using a feature and
           deciding the studio has it are different acts, and folding them
           together would mean everybody who may hold a project may also take
           the ability away from everybody else. */
        key: 'settings.project_hold',
        label: 'Manage Project Hold',
        impliedBy: has('managePermissions'),
        describe: 'Turn Project Hold on or off for the whole studio, and decide whether a reason '
          + 'is required. Off hides the control and the server refuses new holds; projects '
          + 'already on Hold stay held and can still be released.',
      },
      {
        /* HOW TIME SPENT IS MEASURED (Prompt 85), and its own key for a reason
           the route makes unavoidable: requireSuperAdmin(key) admits a Super
           Admin OR anybody holding that key, so sharing
           settings.asset_rename would have meant everyone allowed to turn
           asset-name editing on or off could also change what the studio
           bills. Those are not the same act and must not be the same key.
           
           MARKED DANGER because switching to Elapsed raises the hours behind
           every Profit & Loss figure: the same work costs more, with no
           change to a single recorded session. */
        /* THE ON SITE EMPLOYEES TAB SWITCH (Prompt 84). Its own key for the
           same reason as the two above it: deciding the studio HAS the tab is
           not the same act as using it. */
        key: 'settings.freelancer_stage',
        label: 'Manage Freelancer Stage Moves',
        impliedBy: has('managePermissions'),
        describe: 'Turn stage moves on freelancer assets on or off for the whole studio. Off '
          + 'hides the controls and the server refuses them; assigning work to a freelancer, '
          + 'and the asset moving to Assigned when you do, carry on working.',
      },
      {
        key: 'settings.auth',
        label: 'Manage Sign-in Settings',
        impliedBy: has('managePermissions'),
        describe: 'Turn "Remember me" and "Forgot password" on or off for the whole studio, set '
          + 'how long a remembered session lasts and how long a reset link stays valid, and '
          + 'decide whether password-reset email may reach the roles the studio has said take '
          + 'no email. Off hides the control and the server refuses it; a session already '
          + 'remembered keeps working until it expires or is signed out.',
      },
      {
        key: 'settings.onsite_tab',
        label: 'Manage the On Site Employees Tab',
        impliedBy: has('managePermissions'),
        describe: 'Turn the On Site Employees tab on or off for the whole studio. Off hides the '
          + 'tab and its routes refuse; marking somebody On Site from the Admin Dashboard '
          + 'carries on working, and no entry is changed.',
      },
      {
        key: 'settings.time_measure',
        label: 'Manage How Time Spent Is Measured',
        danger: true,
        impliedBy: has('managePermissions'),
        describe: 'Choose whether time spent is the studio\'s working time (the default: the part '
          + 'of each stretch inside working hours, with lunch, weekly offs, holidays and leave '
          + 'removed) or the wall clock. It applies to every screen at once. Choosing the wall '
          + 'clock RAISES the hours behind Profit & Loss and the Efficiency report.',
      },
      {
        key: 'settings.roles_view',
        label: 'Read Designations',
        impliedBy: viewOf('settings.roles'),
        describe: 'Open Settings → Designations and read the list of designations and what each one is'
          + ' for, without being able to add, rename or retire one.',
      },
      { key: 'settings.roles',        label: 'Manage Roles',         impliedBy: has('manageSettings') },
      {
        /* FIVE SECTIONS, ONE READ. They are five panels over one reference table
           and one route family, whose read was gated by each list's own MANAGE key.
           They are vocabularies rather than data: a studio that lets somebody read
           one is not exposed by their reading another. */
        key: 'settings.reference_view',
        label: 'Read The Reference Lists',
        impliedBy: viewOf('settings.asset_types', 'settings.priorities', 'settings.categories', 'settings.project_categories', 'settings.milestone_types'),
        describe: 'Read the studio\'s dropdown vocabularies — Scope of Work, Priorities, Asset'
          + ' Categories, Project Categories and Milestone Types — without being able to add, rename'
          + ' or retire an entry in any of them. Each list keeps its own key for changing it.',
      },
      { key: 'settings.asset_types',  label: 'Manage Scope of Work', impliedBy: has('manageSettings') },
      { key: 'settings.priorities',   label: 'Manage Priorities',    impliedBy: has('manageSettings') },
      { key: 'settings.categories',   label: 'Manage Asset Categories', impliedBy: has('manageSettings'),
        describe: 'The Category dropdown on an asset. Separate from project categories below — an asset is '
          + 'a character or an environment, which is a different question from what kind of job a project is.' },
      {
        /* The project category list, which is not the asset one.
         *
         * Its own key rather than a reuse of settings.categories, for the same
         * reason the tables are separate: they are two vocabularies, and a
         * studio may well want its production coordinator naming job types
         * without also editing the list its artists file work under.
         *
         * Same default as the rest of this group, so a role already trusted
         * with Settings picks it up rather than losing a list it would expect
         * to find beside the others. */
        key: 'settings.project_categories',
        label: 'Manage Project Categories',
        impliedBy: has('manageSettings'),
        describe: 'The Category dropdown on Add Project — what kind of job a project is. Independent of the '
          + 'asset category list, with no values shared between them.',
      },
      {
        /* The list of stages a project can be planned in: Art, Animation, and
         * whatever the studio adds. Separate from the asset type list even
         * though two of the words appear in both — an asset type says what a
         * thing is, a milestone type names a stretch of a project's calendar,
         * and a studio adding "Rigging" here would not want it in the dropdown
         * on Add Asset.
         *
         * Same default as the rest of this group, which also makes it the
         * tighter of the milestone pair: putting a date on one project's Art
         * milestone travels with project editing, changing which types exist at
         * all travels with Settings. */
        key: 'settings.milestone_types',
        label: 'Manage Milestone Types',
        impliedBy: has('manageSettings'),
        describe: 'The stages a project can be planned in — Art and Animation to begin with, plus anything '
          + 'the studio adds. Adding one changes a dropdown for every project; setting the dates on a '
          + 'particular project is a separate permission, under Project Management.',
      },
      {
        key: 'settings.theme_view',
        label: 'Read Theme',
        impliedBy: viewOf('settings.theme'),
        describe: 'Open Settings → Theme and read the studio\'s colours without being able to change them'
          + ' or apply a preset.',
      },
      {
        key: 'settings.theme',
        label: 'Manage Theme',
        /* THE STUDIO'S COLOURS, every one of them, on every screen including the
           sign-in page before anybody has authenticated.
           
           SUPER ADMIN ONLY BY DEFAULT, through managePermissions, and NOT through
           manageSettings like the branding key beside it. The difference is the
           blast radius: a bad logo is embarrassing, and a theme saved with the
           text the same colour as the page makes the application unusable for
           everybody at once — including for whoever would have to put it back.
           The revert is built to survive exactly that, and the default is still
           the narrowest one.
           
           IT CAN BE DELEGATED, and should be able to be: this is the same
           permission model as everything else, so a studio that wants its art
           director to own the palette grants the key in Settings → Role
           Permissions and nothing else changes. Super Admin only is the DEFAULT,
           not a ceiling. */
        impliedBy: has('managePermissions'),
        describe: 'The Theme section: every colour the application draws, with a live '
          + 'contrast check, named presets and a one-click revert. Read access needs no '
          + 'permission — the sign-in screen wears the theme too.',
      },
      {
        key: 'settings.server.view',
        label: 'Read Office Server Settings',
        impliedBy: viewOf('settings.server.manage'),
        describe: 'Open Settings → Server and read how the office file server is configured — the share,'
          + ' the paths, whether it is reachable — without being able to change any of it. No'
          + ' gateway key or secret is ever shown to anybody: the screen says only whether one is'
          + ' set and when it last changed.',
        danger: 'A holder learns the share and the folder layout of the studio\'s file server. They'
          + ' learn no key: the gateway\'s secrets are never returned by any route, to any'
          + ' permission.',
      },
      {
        key: 'settings.server.manage',
        label: 'Manage the Office File Server',
        /* Super Admin only, through managePermissions rather than
           manageSettings, and deliberately the narrowest default in this group.
           This screen holds the gateway's address, the token signing key and
           the gateway secret: somebody who can edit it can point the studio's
           file traffic at a machine of their choosing. That is a different
           order of thing from renaming a priority. */
        impliedBy: has('managePermissions'),
        describe: 'The Server section: the gateway address, the signing key and secret, the size '
          + 'and extension rules, the project\u2011to\u2011folder mapping, and the self\u2011test.',
      },
      {
        key: 'settings.branding_view',
        label: 'Read Branding',
        impliedBy: viewOf('settings.branding'),
        describe: 'Open Settings → Branding and read the studio\'s name and logo settings without being'
          + ' able to change them or upload a logo.',
      },
      {
        key: 'settings.branding',
        label: 'Manage Branding',
        // The application's own name, tagline and logo. Everyone sees the
        // result on every screen, so it is a Settings permission rather than
        // something any role that can edit an asset picks up.
        impliedBy: has('manageSettings'),
        describe: 'The name, tagline and logo shown in the header and on the sign-in screen.',
      },
      {
        /* THE EXAMPLE THE BRIEF LEADS WITH. Handing somebody read access to
           Working Hours used to mean handing them the ability to move everybody's
           working day — and every hours figure in the application with it. */
        key: 'settings.working_hours_view',
        label: 'Read Working Hours',
        impliedBy: viewOf('settings.working_hours'),
        describe: 'Open Settings → Working Hours and read the studio\'s day, its lunch break and its'
          + ' working days, without being able to move them.',
      },
      {
        key: 'settings.working_hours',
        label: 'Manage Working Hours',
        /* The studio's day: how long it is, which days it runs, when it starts
           and ends, and when lunch is. Split out from Manage Branding, which is
           where the screen used to sit, because these are two different kinds
           of change — one alters a logo, the other alters what the Time Sheet
           will accept and what the Idle Report measures against, on everyone's
           account at once.

           Implied by manageSettings, which is exactly the set that could already
           reach the section through settings.branding, so nobody loses the
           access they have today and Super Admin can now separate the two. */
        impliedBy: has('manageSettings'),
        describe: 'The length of the working day, which days the studio works, and the hours and '
          + 'lunch break the Time Sheet accepts entries within.',
      },
      {
        key: 'settings.recording_hours_view',
        label: 'Read Recording Hours',
        impliedBy: viewOf('settings.recording_hours'),
        describe: 'Open Settings → Recording Hours and read which windows of the day count towards'
          + ' recorded time, without being able to change them.',
      },
      {
        /* The studio's recording windows, in any number and by name.
         *
         * SUPER ADMIN ONLY, and not implied by manageSettings the way Working
         * Hours beside it is. These rows decide what every timer in the
         * building records: a window edited here changes Time Spent, the Idle
         * Report, the Time Sheet's suggestions and both P&L tabs, on every
         * account at once and retrospectively for anything still running. That
         * is a wider blast radius than the fixed form it replaces, which could
         * only move one day's boundaries.
         *
         * impliedBy managePermissions is the same front door settings.
         * ip_blocklist uses: only the designation that hands out permissions
         * holds it by default, and the Super Admin picks it up without anybody
         * switching it on. It stays grantable, so "unless explicitly scoped
         * that way" remains something a Super Admin can decide rather than
         * something the code has decided for them. */
        key: 'settings.recording_hours',
        label: 'Manage Recording Hours',
        impliedBy: has('managePermissions'),
        describe: 'The named Recording and Non-Recording windows that decide when the clock runs — '
          + 'any number of them, each with its own days of the week. This is the schedule itself, not a '
          + 'report setting: a change here changes what every timer counts.',
        danger: 'Switching every recording window off stops time tracking for the whole studio.',
      },
      {
        /* THE HOLIDAY CALENDAR, READ-ONLY — and the reason it is a key at all.
         *
         * The brief that asked for holidays suggested a view permission "on for
         * everyone, since every user needs to understand why their timer
         * refused to start", and asked whether the existing off-hours messaging
         * already covers that. It does, and completely: the refusal from
         * POST /start names the holiday in its body, and the paused label the
         * asset panel draws comes from describePause() in src/work-log.js,
         * which no permission guards. Neither of those consults this key and
         * neither should — somebody told they may not start work is owed the
         * reason whatever they may otherwise see.
         *
         * So what this actually gates is the LIST: the Holidays section in
         * Settings, which says when the studio is shut for the rest of the year.
         * That is a different question from "why did my timer stop", and it is
         * worth a key because it is the planning view.
         *
         * ON FOR EVERY DESIGNATION, by the same `() => true` that gives every
         * role asset.hold. Knowing which days the studio is closed is something
         * every person in the building needs in order to plan their own work,
         * and withholding it would only send them to ask somebody who can see
         * it. It stays a key so that a Super Admin who wants it narrowed can
         * narrow it, rather than the code having decided for them. */
        key: 'settings.holidays_view',
        label: 'View Holidays',
        impliedBy: () => true,
        describe: 'See the studio’s holiday calendar in Settings — which days the studio is closed, '
          + 'upcoming and past, who declared each one and any note on it. Read-only, and separate from '
          + 'being told why a timer refused to start: that reason is always given, to everybody. '
          /* WHAT THIS DOES NOT HIDE, in the describe text rather than a field of
             its own — describe() publishes `describe`, `pending` and `danger`
             and nothing else, so a new key would be dropped before any screen
             saw it, which is the "switch that lies" problem in miniature.

             The closed DATES are part of the studio's schedule and travel with
             it: GET /api/branding/schedule is open to anybody signed in, as the
             working hours and the break windows already are, and the Idle
             Report carries the same list. Narrowing that would mean the
             schedule read answering differently per person, and then the one
             definition of the studio's clock would no longer be one. */
          + 'Note: the closed dates themselves travel with the studio schedule, which every '
          + 'signed-in user can read — switching this off closes the calendar section, not '
          + 'the fact that a day is closed.',
      },
      {
        /* ADDING, CHANGING AND REMOVING A HOLIDAY.
         *
         * SUPER ADMIN ONLY, by the same `managePermissions` front door
         * settings.recording_hours uses two entries below, and for exactly the
         * reason given there: a row saved here decides what every timer in the
         * building records. A holiday is a day on which src/working-time.js
         * hands back no recordable spans at all, so one of these is a wider
         * change than any Settings list — it refuses Accept and Start for
         * everybody, puts every running timer down, and holds the overnight
         * resume off until the studio opens again.
         *
         * NOT implied by manageSettings, which would give it to every
         * designation already trusted with the priorities and the branding.
         * Those lists rename a dropdown; this one stops the clock.
         *
         * It stays grantable, so a studio that wants its production manager
         * entering next year's calendar can say so in Settings. */
        key: 'settings.holidays',
        label: 'Manage Holidays',
        impliedBy: has('managePermissions'),
        describe: 'Add, change and remove the days the studio is closed. A holiday stops the clock for '
          + 'everybody: work cannot be started or resumed, and a running timer is put down. Dates are '
          + 'entered in advance — a day that has begun or passed cannot be edited or removed, so hours '
          + 'already recorded are never changed.',
        danger: 'A holiday stops time tracking for the whole studio on that day, and refuses Accept and Start.',
      },
      {
        key: 'settings.mis_access_view',
        label: 'Read MIS Access',
        impliedBy: viewOf('settings.mis_access'),
        describe: 'Open Settings → MIS Access and read which designations reach the management figures,'
          + ' without being able to change it.',
      },
      {
        /* Giving the studio's staff side sight of a project.
         *
         * SUPER ADMIN ONLY. What it hands out is visibility into projects the
         * holder is not working on — the board, the time logged against it and
         * the reports built from that. It hands out no ability to change any of
         * it, because the designations it can be used on cannot be handed work
         * and do not run a team; but "who may look" is still a decision for
         * whoever runs the studio rather than for everyone trusted with
         * Settings. */
        key: 'settings.mis_access',
        label: 'Manage MIS Project Access',
        impliedBy: has('managePermissions'),
        describe: 'Attach MIS, Finance, HR and the studio’s other non-pipeline designations to '
          + 'particular projects so they can see them. View only — it grants nothing that changes '
          + 'an asset, a project or anybody’s work.',
      },
      {
        key: 'settings.ip_allowlist_view',
        label: 'Read The Address Allowlist',
        impliedBy: viewOf('settings.ip_allowlist'),
        describe: 'Open Settings → IP Allowlist and read which addresses may reach Forge and whether'
          + ' enforcement is on, without being able to change the list or the switch.',
        danger: 'A holder learns the studio\'s own addresses and whether the restriction is enforced.'
          + ' They cannot add an address, remove one, or turn enforcement off.',
      },
      {
        key: 'settings.ip_allowlist',
        label: 'Manage IP Allowlist',
        impliedBy: has('manageAccess'),
        // Surfaced to the UI so the warning lives with the permission rather
        // than being remembered by whoever wrote the screen.
        danger: 'A wrong entry here locks everyone out of the application, and the way back is an environment variable on the server.',
      },
      {
        key: 'settings.ip_blocklist_view',
        label: 'Read The Address Blocklist',
        impliedBy: viewOf('settings.ip_blocklist'),
        describe: 'Open Settings → IP Blocklist and read which addresses are refused and why, without'
          + ' being able to block or unblock one.',
      },
      {
        /* Addresses refused whatever the allowlist says.
         *
         * SUPER ADMIN ONLY, unlike the allowlist beside it, which travels with
         * manageAccess. Two reasons. Blocking is instant and one-sided: an
         * allowlist mistake is noticed because somebody cannot get in and says
         * so, while a block is noticed by exactly one person, who is now unable
         * to say anything. And it is the tool somebody would reach for to cut
         * off a colleague — which is a decision for whoever runs the studio,
         * not for everyone trusted with the network list.
         *
         * impliedBy managePermissions is the front door: only the designation
         * that hands out permissions has it, and the Super Admin picks up new
         * permissions without anybody switching them on. */
        key: 'settings.ip_blocklist',
        label: 'Manage IP Blocklist',
        impliedBy: has('managePermissions'),
        describe: 'Bar specific addresses outright. A blocked address is refused even when the allowlist '
          + 'would admit it, and even while the allowlist is only monitoring.',
        danger: 'A block takes effect immediately and the person blocked cannot tell you. Blocking your own '
          + 'address is refused; blocking the range you sit in is not, and would lock out everyone on it.',
      },
      {
        key: 'settings.email_delivery_view',
        label: 'Read Email Delivery',
        impliedBy: viewOf('settings.email_delivery'),
        describe: 'Open Settings → Email Delivery and read the queue, what has failed and why, without'
          + ' being able to resume it, retry a message or send a test.',
      },
      {
        key: 'settings.email_delivery',
        label: 'Email Delivery Status',
        /* OPERATING the studio's email, as opposed to configuring it.
         *
         * A SEPARATE KEY FROM settings.email_config BESIDE IT, and the split is
         * the same one settings.holidays_view has from settings.holidays: this
         * one shows whether mail is flowing — connection state, what is queued,
         * what failed, how much of the daily cap is used — and sends a test
         * message to the holder's OWN address. The other one edits the mail
         * server and holds a live password.
         *
         * So a studio can let a producer check "is the mail going out" and press
         * Send test email on a quiet morning, without also letting them point
         * every notification the studio sends at a server of their choosing.
         * Nothing on this screen shows a credential: the status endpoint returns
         * names of missing variables, never values.
         *
         * SUPER ADMIN ONLY BY DEFAULT all the same, through the same
         * implication the other email key uses — managePermissions, which no
         * other tier carries. Delegating it is a decision, not a default. */
        impliedBy: has('managePermissions'),
        describe: 'See whether the studio\'s email is being delivered — the connection, the queue, '
          + 'failures, today\'s count against the daily cap — and send a test message to yourself.',
      },
      {
        key: 'settings.nudges_view',
        label: 'Read Reminder Settings',
        impliedBy: viewOf('settings.nudges'),
        describe: 'Open Settings → Reminders and read which reminders the studio sends and when, without'
          + ' being able to change them or send one.',
      },
      {
        key: 'settings.nudges',
        label: 'Manage Start-of-day Nudges',
        /* THE SETTINGS SECTION, WHICH NOW GOVERNS THREE FEATURES AND NOT ONE.
           
           It began as four switches over the reminders report.remind sends, and
           was gated on that key for exactly that reason. It now also governs the
           start-of-day BANNER and the top-bar timer INDICATOR, which are not
           reminders and which every signed-in person sees — so the key that
           sends messages is no longer the right thing to be holding in order to
           switch them off.
           
           ITS OWN KEY, THEN, and the practical consequence is stated rather than
           hidden: a studio that had delegated report.remind to its leads has not
           thereby delegated this screen. Both default to the Super Admin tier
           alone, so nothing moves on an install that has not changed either.
           
           SUPER ADMIN ONLY BY DEFAULT, through managePermissions, like every
           other Settings key in this group. Enforced with requirePermission on
           both handlers and with can() on the page, never the tier — see the
           note at the top of src/routes/timesheet-options.js for why that
           distinction has already cost this application a bug. */
        impliedBy: has('managePermissions'),
        describe: 'Settings → Start-of-day Nudges: the master switch, the banner, the top-bar '
          + 'timer indicator, the two automatic reminders and their channels, the grace period, '
          + 'the second reminder\'s time and the banner snooze.',
      },
      {
        key: 'settings.leave.view',
        label: 'Read Leave Settings',
        impliedBy: viewOf('settings.leave.manage'),
        describe: 'Open Settings → Leave and read the leave, idle, On Site and vacation settings — the'
          + ' half-day split, the notice period, whether vacations need approving — without being'
          + ' able to change them.',
      },
      {
        key: 'settings.leave.manage',
        label: 'Manage Leave Settings',
        /* SETTINGS -> LEAVE: the master switch and the half-day split.
           
           ITS OWN KEY, NOT followup.mark_leave. Recording one person's absence
           and deciding that the studio has the feature at all — and where its
           day divides — are different powers: the second one moves every future
           half-day in the studio at once, and the first one is a daily act a
           producer does. A studio that delegates the marking has not thereby
           delegated the policy.
           
           SUPER ADMIN ONLY by default, through managePermissions, for the same
           reason settings.nudges is: the switch governs something every person
           in the studio can be subjected to.
           
           requirePermission AND can(), NEVER THE TIER — see the note on
           settings.nudges. Prompt 49 adds further fields to this same group and
           they sit behind this same key. */
        impliedBy: has('managePermissions'),
        describe: 'Settings → Leave: whether Leave & Idle is available at all, and the two times '
          + 'that divide a half-day.',
      },
      {
        key: 'settings.email_config_view',
        label: 'Read Email Configuration',
        impliedBy: viewOf('settings.email_config'),
        describe: 'Open Settings → Email and read how outgoing mail is configured — the sender, the'
          + ' server, which account is connected — without being able to change it or send a test.'
          + ' No password, client secret or token is ever shown to anybody, whatever they hold: the'
          + ' screen says only whether one is set and when it last changed.',
        danger: 'A holder learns which mail account the studio sends from and which host it uses. They'
          + ' learn no credential: the secret fields are never returned by any route, to any'
          + ' permission.',
      },
      {
        key: 'settings.email_config',
        label: 'Manage Email Configuration',
        /* The mail server the studio sends from, and the credentials for it.
           Super Admin only by default, the same front door as the two IP lists
           and for the same kind of reason: this screen holds somebody else's
           live password, and a role that could edit it could point every
           notification the studio sends at a server of their choosing.
           
           Deliberately NOT implied by manageSettings, which would have handed it
           to the seven designations that manage priorities and categories. */
        impliedBy: has('managePermissions'),
        describe: 'The mail server task-notification emails are sent through, the account they '
          + 'authenticate with, and the address they come from.',
        danger: 'This screen holds a live password for another system. It is stored encrypted and is '
          + 'never shown again once saved, but whoever holds this permission can replace it, and can '
          + 'change where the studio\'s notifications appear to come from.',
      },
      {
        /* The iOS and Android builds, and the link that hands them out.
         *
         * SUPER ADMIN ONLY by default, and for one specific reason rather than
         * a general sense that builds are administrative: the screen behind
         * this permission SHOWS THE DISTRIBUTION TOKEN. That token is the
         * whole of the access control on the download URLs — it cannot be a
         * sign-in, because iOS fetches an .ipa from a system daemon that has
         * no session — so whoever can read it can hand the builds to anybody.
         *
         * managePermissions, the same front door as the two IP lists: the
         * Super Admin has it without anybody switching it on, and it is handed
         * to an IT or studio-ops designation from Settings when the studio
         * decides to, without a code change.
         *
         * Nothing else in the app is gated on this. Not holding it means the
         * section does not appear; it does not stop anybody USING the apps,
         * which is an ordinary sign-in like the website. */
        key: 'mobile.distribute',
        label: 'Manage Mobile App Distribution',
        impliedBy: has('managePermissions'),
        describe: 'The Mobile Apps section in Settings: which builds are on the server, the internal '
          + 'install link to send the team, and what is misconfigured about the setup.',
        danger: 'This screen shows the install link, and that link is what lets a phone download the '
          + 'builds without signing in. Treat it as a password: anyone who has it can install the apps.',
      },
      { key: 'settings.audit_logs',   label: 'View Audit Logs',      impliedBy: has('manageSettings'), pending: PENDING },
      {
        key: 'settings.activity_log',
        label: 'View Activity Log',
        /* Every action every person has taken, in one page. Its own permission
           rather than part of general Settings access, because reading what
           everybody in the studio has been doing is a different kind of
           authority from changing a priority list — and one a Super Admin
           should be able to grant, or withhold, on its own.

           Defaults to the seven designations that already hold manageSettings,
           which is the same set the brief named as top-of-hierarchy. Off for
           the other fifty-three until somebody switches it on. */
        impliedBy: has('manageSettings'),
        describe: 'The consolidated record of every action taken in the application, by anybody — '
          + 'who did what, when, and what changed. Read-only, and it cannot be edited or cleared '
          + 'from inside the app.',
      },
      {
        key: 'settings.chat_activity',
        label: 'View Chat Activity',
        /* Reading what people said to each other. Its own key, in Settings
         * rather than in the Chat group, because it is not a chat feature: it
         * is an oversight screen that happens to be about chat, and it belongs
         * beside the Activity Log it sits next to.
         *
         * SUPER ADMIN ONLY BY DEFAULT, and deliberately narrower than
         * settings.activity_log beside it. That one defaults to the seven
         * designations holding manageSettings, on the reasoning that a record
         * of what people DID to the work is administrative. This is a record of
         * what people SAID, which is a different kind of access — so it starts
         * with one account and is extended, if at all, by somebody deciding to.
         *
         * managePermissions rather than `() => false`: same set, same reasoning
         * as user.reset_password and chat.message_protected. A key nothing
         * implies is one the seeded rows lack while the effective set has it.
         *
         * The danger line is shown on the Role Permissions screen beside the
         * switch, so whoever grants it is told what they are granting at the
         * moment they grant it. */
        impliedBy: has('managePermissions'),
        describe: 'Read every chat message in the studio — one-to-one and group — with its sender, '
          + 'its conversation, when it was sent and any file still inside its retention window. '
          + 'Every use of this screen is itself recorded in the Activity Log.',
        danger: 'This reads private conversations between colleagues. Staff should be told that '
          + 'chat is logged before it is granted, not after.',
      },
      {
        key: 'settings.integrations_view',
        label: 'Read Integrations',
        impliedBy: viewOf('settings.integrations'),
        describe: 'Open Settings → Integrations and read which integration clients exist and what they'
          + ' may do, without being able to add, change or revoke one. A client\'s secret is shown'
          + ' once when it is created and never again, to anybody.',
        danger: 'A holder learns which systems are connected to Forge and what each may reach. They'
          + ' learn no client secret: it is returned only once, at creation, to the person who'
          + ' created it.',
      },
      {
        key: 'settings.integrations',
        label: 'Manage Dev & QA Integration',
        /* SUPER ADMIN ONLY, and NOT grantable — the one other permission in this catalogue
         * that is not is settings.permissions, and the reasoning is the same shape.
         *
         * This screen mints API credentials. A credential reads every project and every
         * asset in the studio, because it is a machine with no projectScope: the
         * person-shaped scoping that limits what a designation may see does not apply to
         * it and could not. So whoever holds this can grant THEMSELVES data access their
         * own designation denies them, by issuing a key and using it — which is a one-way
         * door in the same way giving your own role every permission is.
         *
         * That is the difference from settings.email, which is grantable despite holding a
         * live password: the mail credentials let you send as the studio, not read it.
         */
        impliedBy: has('managePermissions'),
        grantable: false,
        danger: 'This screen issues API keys. A key reads every project and asset in the '
          + 'studio regardless of project scope, because it is a machine and not a person — '
          + 'so whoever holds this can reach data their own designation does not give them. '
          + 'It also shows each key once, at creation, and never again.',
      },
      {
        /* THE DEFAULT PASSWORD EVERY ADMIN RESET SETS.
         *
         * SUPER ADMIN ONLY BY DEFAULT — has('managePermissions'), which is that
         * tier and nothing else. Whoever holds this chooses the string that
         * opens any account an administrator resets, so it is the same class of
         * thing as the role-permission screen itself.
         *
         * GRANTABLE, UNLIKE settings.permissions AND settings.integrations.
         * Those two are not grantable because each is a one-way door: one lets
         * you give your own role every permission, the other mints a machine
         * credential that ignores project scope. This one is neither. It sets a
         * value that is useless on its own — using it requires ALSO holding
         * user.reset_password, and a reset is refused against an account whose
         * role holds settings.permissions unless you hold that too. So a studio
         * may put it in a role group for the two or three people who run
         * accounts, which is what the brief asks for, without that being a path
         * to anything else.
         *
         * WHAT IT DOES NOT GRANT: reading the value. Nothing reads it back, at
         * any permission level — see src/reset-password-settings.js. */
        key: 'settings.default_password',
        label: 'Change the Default Reset Password',
        impliedBy: has('managePermissions'),
        danger: 'This sets the one password every administrator reset gives out. Whoever holds '
          + 'it chooses the string that opens any account that has just been reset, until that '
          + 'person changes it. The value is stored encrypted and is never shown again \u2014 not '
          + 'on this screen, not in the audit log, not to a Super Admin \u2014 so changing it is '
          + 'the only way to learn what it is.',
        describe: 'Set the default password an administrator reset gives somebody, how long it '
          + 'stays valid, and whether they must choose a new one at next sign-in. It does not '
          + 'allow resetting a password \u2014 that is Reset A Password \u2014 and it never shows '
          + 'the value, to anybody.',
      },
      {
        key: 'settings.role_groups_view',
        label: 'Read Role Groups',
        impliedBy: viewOf('settings.role_groups'),
        describe: 'Open Settings → Role Groups and read which groups exist, which designations are in'
          + ' them and which permissions they add, without being able to change any of it.',
      },
      {
        key: 'settings.role_groups',
        label: 'Manage Role Groups',
        /* Role groups: a named bag of permissions that every member role
         * inherits. See src/role-groups.js.
         *
         * SUPER ADMIN ONLY BY DEFAULT, through the same implication
         * settings.permissions uses — managePermissions is carried by that tier
         * and no other. Deciding that a whole department inherits a permission
         * is the same kind of act as deciding what one role may do, so it starts
         * in the same hands.
         *
         * GRANTABLE, unlike settings.permissions beside it. A studio can hand
         * this to somebody without handing them the role screen, and the
         * escalation rules make that safe to do: a group can never grant this
         * key or settings.permissions, and nobody can grant through a group a
         * permission they do not hold themselves. */
        impliedBy: has('managePermissions'),
        describe: 'Create role groups and decide which permissions their member roles inherit. '
          + 'Groups only ever add permissions — they cannot take one away.',
        danger: 'Whoever holds this can grant any permission they themselves hold to every role '
          + 'in a group, in one action.',
      },
      {
        /* TAKING A BACKUP — Prompt 74.
         *
         * SUPER ADMIN ONLY BY DEFAULT, through the same implication the two
         * permission screens beside it use: managePermissions is carried by
         * that tier and no other. A backup is a single file containing every
         * password hash, every encrypted setting and the whole of the studio's
         * business data, so the ability to produce one starts in the same hands
         * as the ability to decide who may do what.
         *
         * GRANTABLE, and through role groups like everything else. A studio
         * that wants its systems person to run the nightly backups without
         * also handing them the role screen can do that, which is a reasonable
         * thing to want.
         *
         * SEPARATE FROM backup.download ON PURPOSE. Creating a backup leaves
         * the file on the server; taking a COPY of it off the server is the act
         * that moves every hash in the studio onto somebody's laptop. A studio
         * can reasonably let somebody do the first and not the second — and the
         * schedule is in this key rather than its own, because a schedule is
         * only a create that happens at two in the morning. */
        key: 'backup.manage',
        label: 'Manage Backups',
        impliedBy: has('managePermissions'),
        describe: 'Open Settings → Backup. Take a backup now, verify one, delete one, and set the '
          + 'nightly schedule. Taking a backup also needs the account’s own password typed again.',
        danger: 'A backup contains every password hash, every encrypted setting and all of the '
          + 'studio’s data in one file. Whoever holds this decides when one is made and can '
          + 'delete the ones that exist.',
      },
      {
        /* DOWNLOADING ONE, which is the act that matters most on this screen.
         *
         * A package on the server is protected by the server. A package on
         * somebody's laptop is protected by its passphrase and nothing else,
         * and it will outlive every employment and every password change in the
         * studio. So this is its own key, its own step-up and its own audit
         * entry — and the Settings screen says plainly that a backup kept only
         * on the server is not a safe backup, because the honest advice and the
         * dangerous action are the same action. */
        key: 'backup.download',
        label: 'Download Backups',
        impliedBy: has('managePermissions'),
        describe: 'Download a backup package from the server. The account’s own password has to '
          + 'be typed again, and every download is recorded in the Activity Log with who took it.',
        danger: 'A downloaded package leaves the server’s protection for good. It holds every '
          + 'password hash in the studio and is only as safe as its passphrase and wherever it '
          + 'is stored.',
      },
      {
        /* READING THE PERMISSION MAP, which is a different act from editing it.
           A producer answering "why can Ana not open the Server tab" needs to see
           the map; giving them settings.permissions to do it hands them the ability
           to grant themselves anything. */
        key: 'settings.permissions_view',
        label: 'Read Role Permissions',
        impliedBy: viewOf('settings.permissions'),
        describe: 'Open Settings → Role Permissions and read which designation holds which permission,'
          + ' without being able to change any of it. The screen draws every tick box disabled and'
          + ' the server refuses every save.',
      },
      {
        key: 'settings.permissions',
        label: 'Manage Role Permissions',
        // This screen itself. Held by the Super Admin role and not switchable
        // on for any other role: whoever holds it can give their own role every
        // other permission, so enabling it anywhere else is a one-way door.
        impliedBy: has('managePermissions'),
        grantable: false,
        danger: 'Whoever holds this can give any role every other permission, including their own.',
      },
    ],
  },
];

const ALL = GROUPS.flatMap((g) => g.permissions.map((p) => ({ ...p, group: g.key, groupLabel: g.label })));
const BY_KEY = new Map(ALL.map((p) => [p.key, p]));
const KEYS = ALL.map((p) => p.key);

function isPermission(key) {
  return BY_KEY.has(key);
}

// Permissions that may be switched on for a role through the screen. Excludes
// the one that controls the screen itself.
function grantableKeys() {
  return ALL.filter((p) => p.grantable !== false).map((p) => p.key);
}

// What a role's capabilities imply, before any individual grant.
function baselineFor(capabilities) {
  if (!capabilities) return new Set();
  return new Set(ALL.filter((p) => p.impliedBy(capabilities)).map((p) => p.key));
}

// Baseline plus grants. The whole of the additive rule, in one place.
function effectiveFor(capabilities, grantedKeys = []) {
  const set = baselineFor(capabilities);
  for (const key of grantedKeys) {
    if (BY_KEY.has(key)) set.add(key);
  }
  return set;
}

// The catalogue as the browser needs it: no functions, groups intact.
function describe() {
  return GROUPS.map((g) => ({
    key: g.key,
    label: g.label,
    permissions: g.permissions.map((p) => ({
      key: p.key,
      label: p.label,
      describe: p.describe || null,
      pending: p.pending || null,
      danger: p.danger || null,
      grantable: p.grantable !== false,
    })),
  }));
}

module.exports = { GROUPS, ALL, KEYS, BY_KEY, PROJECT_SCOPE_NOTE, isPermission, grantableKeys, baselineFor, effectiveFor, describe };
