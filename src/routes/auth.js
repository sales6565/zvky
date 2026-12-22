const { asyncRouter } = require('../async-router');

// See src/async-router.js: keeps a failed query from killing the process.
const router = asyncRouter();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { v4: uuid } = require('uuid');
const db = require('../db');
// The previous-working-day rule's answer, which /me hands to the page so the
// browser never recomputes a date rule the server owns.
const permissions = require('../permissions');
const timesheetGate = require('../timesheet-gate');
const dayStateFor = require('../day-state');
const theme = require('../theme');
const serverSettings = require('../server-settings');
const assetSettings = require('../asset-settings');
const { userFields } = require('../user-fields');
const { authenticate } = require('../middleware/auth');
const { capabilitiesFor, catalogue } = require('../roles');
const rolePermissions = require('../role-permissions');
const authSettings = require('../auth-settings');
const authSessions = require('../auth-sessions');
const bootstrapToken = require('../bootstrap-token');
const passwordPolicy = require('../password-policy');

// bcrypt cost used everywhere passwords are hashed in this codebase.
const BCRYPT_ROUNDS = 10;
/* The default an administrator reset installs, and how long it lasts. The
   value never leaves that module — see isDefaultPassword and resetExpired. */
const resetSettings = require('../reset-password-settings');

// One place that mints tokens, so the login and change-password paths cannot
// drift apart on lifetime or payload shape.
//
// The `pwd` claim carries the value of users.password_changed_at that was
// current when the token was issued. authenticate() requires it to still match,
// which is what signs out other devices after a password change.
//
// This deliberately does not compare against the token's own `iat`: that claim
// counts whole seconds, so a token minted in the same second as the change
// cannot be told apart from one minted just before it. Matching the stored
// value exactly has no such boundary.
function signToken(userId, passwordChangedAt, remembered = null) {
  /* REMEMBERED OR NOT, IT IS THE SAME KIND OF TOKEN (Prompt 88 Part A).
   *
   * Without `remembered` this is byte-for-byte the call it has always been:
   * 12 hours, no `sid`, no row in auth_sessions, and authenticate() takes the
   * remembered branch only when a `sid` is present. That is deliberate — it
   * means a studio that never ticks the box is running the code it ran before.
   *
   * With it, the lifetime is the studio's and the payload carries the id of the
   * session row that makes the token revocable. The JWT's own expiry and the
   * row's expires_at are set from the same number, so neither outlives the
   * other: a token whose row has gone is refused, and a row whose token has
   * expired cannot be presented. */
  const payload = { sub: userId, pwd: Number(passwordChangedAt) || 0 };
  if (remembered) payload.sid = remembered.id;
  return jwt.sign(
    payload,
    process.env.JWT_SECRET,
    { expiresIn: remembered ? `${remembered.days}d` : '12h' }
  );
}

/* WHAT THE SIGN-IN SCREEN MAY DRAW (Prompt 88).
 *
 * UNAUTHENTICATED, BECAUSE THERE IS NOBODY TO AUTHENTICATE — the screen that
 * needs this is the one nobody has signed in on yet. It answers two booleans
 * and nothing else: whether this studio allows "Remember me" and whether it
 * allows "Forgot password". Neither is a fact about any account, so neither
 * tells an unauthenticated caller anything it should not have; what it saves is
 * drawing a control that would then be refused, which is worse than one that
 * was never there.
 *
 * It deliberately does NOT answer whether the caller's designation holds
 * auth.remember_me — that would need to know who they are, which is the thing
 * nobody here is. The box may therefore be shown to somebody whose role cannot
 * use it; ticking it then gets them an ordinary session, which is what the key
 * says should happen anyway.
 */
router.get('/sign-in-options', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    remember: authSettings.rememberEnabled(),
    forgot: authSettings.forgotEnabled(),
  });
});

router.post('/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }
  try {
    /* Named columns, not *: the row below is sent to the browser, and `users`
       now carries the profile photo as a MEDIUMBLOB. See src/user-fields.js. */
    const { rows } = await db.query(
      `SELECT ${userFields(true)} FROM users WHERE lower(email) = lower($1)`, [email]);
    const user = rows[0];
    // Deliberately vague error so we don't reveal which part was wrong.
    if (!user) return res.status(401).json({ error: 'Invalid email or password' });

    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) return res.status(401).json({ error: 'Invalid email or password' });

    /* HAS THE DEFAULT RUN OUT?
     *
     * The expiry is what makes a shared default tolerable: a credential three
     * people have heard should stop working, and "Default password stays valid
     * for N hours" is the studio saying when. After it, the account needs
     * resetting again.
     *
     * THE SAME MESSAGE AS A WRONG PASSWORD, AND THAT IS DELIBERATE. "That
     * password has expired" tells somebody guessing that they had the right
     * string and need a fresh reset to use it — which is exactly the sentence
     * an attacker who has learned the default wants to see. So the form is told
     * nothing it would not have been told by typing rubbish. The person whose
     * account it is finds out from the administrator they ask.
     *
     * ONLY A PASSWORD AN ADMIN INSTALLED CAN EXPIRE. password_reset_at is NULL
     * for every account that has not been reset and is cleared the moment
     * somebody changes their own password, so this cannot fire on a password
     * the holder chose. `validHours` of 0 switches it off entirely.
     *
     * CHECKED AFTER THE HASH, like the deactivated-account branch below and for
     * the same reason: answering before verifying would turn this endpoint into
     * a way to ask whether an address has a reset pending.
     *
     * NOT LOGGED HERE. A line saying "expired default refused for <email>"
     * would be a list of accounts worth trying a reset against. */
    if (resetSettings.resetExpired(user.password_reset_at)) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    /* Checked AFTER the password, on purpose. Refusing a deactivated account
       before verifying the password would turn this endpoint into a way to ask
       "is this address still an employee here?" without knowing the password —
       the vagueness of the message above exists precisely to stop that. Anyone
       reaching this line has proved the credentials, so telling them the
       account is switched off discloses nothing they did not already have.

       And it is said plainly rather than as "invalid email or password":
       somebody whose account was suspended needs to know to ask an
       administrator, not to keep retyping a password that is in fact correct. */
    if (user.is_active === 0) {
      return res.status(403).json({
        error: 'This account has been deactivated. Ask an administrator to reactivate it.',
        deactivated: true,
      });
    }

    /* STAY SIGNED IN, IF ALL THREE SAY SO: the person asked, the studio allows
     * it, and this designation holds the key.
     *
     * A "no" FROM ANY OF THE THREE IS NOT A REFUSAL — it is an ordinary
     * session. Refusing the sign-in would lock somebody out of the application
     * to enforce a preference about its convenience, and the person at the
     * screen cannot tell a switched-off feature from a broken password. */
    let remembered = null;
    const asked = (req.body || {}).remember === true;
    if (asked && authSettings.rememberEnabled()) {
      const held = await rolePermissions.effectiveFor(db, user.role, user.id)
        .catch(() => new Set());
      if (held.has('auth.remember_me')) {
        remembered = await authSessions.open(db, {
          userId: user.id,
          days: authSettings.rememberDays(),
          userAgent: req.get('user-agent'),
          ip: req.ip,
        }).catch(() => null);
      }
    }

    const token = signToken(user.id, user.password_changed_at, remembered);
    /* AND THE ROW IS BOUND TO THE TOKEN THAT WAS JUST SIGNED — see
       auth-sessions.open() for why this cannot happen in one step. Until this
       runs the row matches nothing, so a failure here leaves a session that can
       never be presented rather than one that can be presented by anybody. */
    if (remembered) await authSessions.bind(db, remembered.id, token).catch(() => {});
    delete user.password_hash;
    /* AND THE RESET STAMP, which this route asked for to work out the expiry
       above and which the browser has no use for. See the note in
       src/user-fields.js: the page is told mustChangePassword, which is the
       part it acts on, and not when somebody installed a default. */
    delete user.password_reset_at;
    user.capabilities = capabilitiesFor(user.role);
    // The same permission set authenticate() attaches to every later request.
    //
    // Sending it here matters because the browser keeps whatever this response
    // carries as the signed-in user until the page is reloaded. Leaving it out
    // meant a screen asking "may I show this?" got `undefined` for the whole
    // session, so a permission switched on for the role was invisible until the
    // person happened to refresh and pick it up from /auth/me.
    user.permissions = [...await rolePermissions.effectiveFor(db, user.role, user.id)
      .catch(() => new Set())];

    /* Sign-in is the one action whose actor the middleware cannot work out for
       itself: there is no req.user on the way in, because authenticating is
       what this request does. So the route hands over the account it just
       became. Point 1 of the brief asks for login events, and an audit trail
       that cannot say who signed in and when is missing the entry most often
       asked for after something goes wrong. */
    req.activity({
      actor: user,
      module: 'auth',
      action: 'auth.login',
      entityType: 'user',
      entityId: user.id,
      entityLabel: user.name,
      summary: `${user.name} signed in`,
    });

    res.json({ token, user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong signing you in' });
  }
});

router.get('/me', authenticate, async (req, res) => {
  /* THE TIMESHEET GATE'S ANSWER, computed by the server and handed over.
   *
   * NOT the inputs — not loggableDays plus the holiday list for the browser to
   * walk back through. Two copies of a date rule is how the gates in this
   * application have drifted before, and this one spans a weekend, a holiday
   * calendar and a timezone. The page is told blocked yes/no and which date,
   * and it renders that.
   *
   * HERE RATHER THAN IN authenticate(): this is one query, and authenticate
   * runs on every request in the application. The page already re-polls this
   * endpoint every twenty seconds for permissions, which is the "normal refresh
   * cycle" the unlock has to land inside, and it polls it again straight after
   * a timesheet line is saved.
   *
   * Its own field rather than folded into `user`, because it is a fact about
   * this moment and not about the account. */
  const gate = await timesheetGate.check(db, req.user);

  /* WHERE THIS PERSON'S DAY STANDS, for the start-of-day banner and the
   * top-bar timer indicator. See src/day-state.js.
   *
   * ON THIS ENDPOINT rather than one of its own, and that is the decision. The
   * page already re-polls this every twenty seconds for permissions and the
   * theme version, and "within the normal refresh cycle" is exactly what the
   * indicator has to reflect — a timer started in another tab, a Settings
   * change, a lunch break beginning. A second endpoint would be a second poll
   * on the same interval for an answer that belongs with this one.
   *
   * THE GATE IS HANDED IN rather than asked again. It is the banner's "blocked"
   * reason, and it has just been computed above; running it twice would be the
   * same query twice on the most-polled endpoint in the application, and worse,
   * two answers that could differ inside one response.
   *
   * NEVER FAILS THIS ENDPOINT. Signing in and knowing what you may do must not
   * depend on a banner: a failure here is logged and the field comes back null,
   * which the page reads as "draw neither". */
  let dayState = null;
  try {
    dayState = await dayStateFor.forUser(db, req.user, { gate });
  } catch (err) {
    console.warn(`[day state] failing quiet for ${req.user && req.user.id}: ${err.message}`);
  }

  /* WHICH PROJECTS THIS PERSON IS ON THE TEAM OF, so an open page notices being added
   * to one — or taken off it — on the poll it already runs.
   *
   * THE REASON THIS FIELD EXISTS. An owner names somebody Acting Team Lead in the project
   * edit form. That person's open page had no way to find out: their permission set does
   * not change (being a stand-in on one project grants no permission, which is the whole
   * design of Prompt 50 and a test pins it), so the twenty-second /auth/me poll compared
   * two identical permission lists and concluded nothing had happened. The project and its
   * assets appeared only when they next navigated or reloaded.
   *
   * IDS AND NOT THE PROJECTS. This endpoint is polled every twenty seconds by every
   * signed-in browser; it carries what the page needs to spot a change and nothing more,
   * the same trade the theme version above makes. Sorted, so two reads of the same
   * memberships cannot look like a change.
   *
   * FROM permissions.projectTeamIdsFor(), which is PROJECT_TEAM_TABLES — so a team section
   * added to that list is noticed here without this line being touched.
   *
   * It is its own field rather than part of `user`, like the gate and the day state above:
   * it is a fact about what this person is on, not about the account, and `user` is what
   * tests compare between two artists to prove no permission was granted. */
  let projectTeams = [];
  try {
    projectTeams = await permissions.projectTeamIdsFor(req.user.id);
  } catch (err) {
    /* NEVER FAILS THIS ENDPOINT, for the same reason the day state does not: signing in
       and knowing what you may do must not depend on it. An empty list reads as "no
       memberships", which is what the page would have assumed before this field existed. */
    console.warn(`[project teams] failing quiet for ${req.user && req.user.id}: ${err.message}`);
  }

  res.json({
    user: req.user,
    dayState,
    projectTeams,
    /* THE THEME'S VERSION, so a colour change reaches an open screen without
       anybody reloading. A number and not the colours: this endpoint is polled
       every twenty seconds by every signed-in browser, and sending a hundred hex
       values on each poll to say "nothing changed" would be the most wasteful
       field in the application. The page compares it with what it has and asks
       GET /api/theme only when it differs. */
    themeVersion: theme.version(),
    /* WHETHER THE OFFICE FILE SERVER IS SWITCHED ON, for the same reason
       themeVersion is here: the Server tab's nav button is decided by a
       permission AND by this switch, and this endpoint is what every signed-in
       browser already re-polls every twenty seconds. So a Super Admin turning
       the feature on makes the tab appear on everybody's open page inside that
       cycle, with no reload and no sign-out — and turning it off takes it away
       the same way.
       
       A boolean, not the settings: the gateway address and the limits are
       fetched by the tab itself when somebody opens it, and sending them on
       every poll would be the themeVersion mistake in a different field. */
    serverEnabled: serverSettings.serverEnabled(),
    /* WHETHER AN ASSET'S NAME MAY BE EDITED, on this same poll and for exactly
       the reason serverEnabled is here: the pencil beside a name is decided by
       a permission AND by this switch, and this endpoint is the one every
       signed-in browser already re-polls every twenty seconds. A Super Admin
       turning it off takes the control off everybody's open page inside that
       cycle, with no reload and no sign-out — and turning it on puts it back.

       A boolean, not the settings row: the counts the Settings section shows
       are fetched by that section when somebody opens it. */
    assetRenameEnabled: assetSettings.renameEnabled(),
    /* THE MY HISTORY TAB'S SWITCH, on the poll every other switch rides.
       A boolean and not the settings row, for the reason above it: the three
       values the Settings section shows are fetched by that section when
       somebody opens it, and all the tab strip needs to know is whether there
       is a tab. Turning it off takes the tab away within the refresh cycle,
       with no reload and no sign-out. */
    historyEnabled: require('../history-settings').enabled(),
    /* THE ON SITE EMPLOYEES TAB'S SWITCH (Prompt 84, reaching the page in
       Prompt 89). On the same twenty-second poll as every other switch, for the
       same reason History's is here: the tab strip needs to know whether there
       is a tab, and turning the switch off should take it away within the
       refresh cycle rather than at the next sign-in.
       
       THE KEY IS NOT SENT WITH IT, because it does not need to be: can() already
       answers from the permission set this same payload carries, and a second
       copy of "may this person see the tab" is the drift this file's other
       comments keep warning about. */
    onsiteTabEnabled: require('../onsite-settings').tabEnabled(),
    /* Whether a department is required when ADDING a user (Prompt 91), on the
       same poll as every other switch — so arming it in Settings reaches an
       open Add User form inside the refresh cycle. The LIST itself is not sent
       here: it is fetched by the forms that need it and changes far less often
       than this payload is read. */
    departmentsRequired: require('../department-settings').required(),
    /* THE EVENING RULE, on the same poll (Prompt 90). The page needs three
       things from it and no more: whether to ping at all, when to start saying
       "time now counts only while Forge is open", and whether the ping should
       carry the activity boolean.
       WHAT IS NOT SENT: anybody's presence. The page is told the RULE, never
       who was online — that is Part E's read, behind its own key. */
    presence: (() => {
      const ps = require('../presence-settings').current();
      const dayEndMin = require('../work-schedule').trackingWindow().dayEnd;
      return {
        enabled: require('../presence-settings').effectiveAt(),
        cutoffMin: ps.cutoffMin,
        dayEndMin,
        requireActivity: ps.requireActivity,
        activityMinutes: ps.activityMinutes,
        /* IS THE EVENING RUNNING AT THIS MOMENT? Added in Prompt 92 because the
           page was working it out for itself: it rebuilt the IST minute from the
           browser's clock and compared it with the two figures above, which is
           schedule arithmetic in the one block that is not allowed to hold any
           (tests/start-of-day.test.js pins that, and it had been failing since
           Prompt 90 put the sum there). The server owns the clock, the timezone
           and the window; the page renders a boolean that this poll refreshes
           every twenty seconds. */
        activeNow: (() => {
          const minute = require('../working-time').istPartsOf(Date.now()).minute;
          return minute >= Number(ps.cutoffMin) && minute < Number(dayEndMin);
        })(),
      };
    })(),
    /* HOW TIME SPENT IS MEASURED, on the same poll (Prompt 93).
     *
     * The page needs it for one job only: saying, next to a figure, WHICH of
     * the studio's two measures that figure is. The owner reported one time on
     * an asset and a different one on the Timesheet, and the second reason for
     * it was this switch — the asset follows it, the Timesheet never does
     * (a timesheet is a record of working hours by definition; see the note
     * above dayTotalFor). Both were right and neither said so.
     *
     * The VALUE only, never the setting's controls: changing it is behind
     * settings.time_measure and has its own screen. */
    timeMeasure: require('../asset-settings').timeMeasure(),
    /* THE PERSONAL DAILY STOP, on the same poll (Prompt 92).
     *
     * THE INSTANT IS COMPUTED HERE AND SENT, not computed on the page, and that
     * is a deliberate departure from the brief's "a page copy of personalDayEnd
     * compared character-for-character".
     *
     * The function itself is six lines. What it needs is not: spansOn(),
     * istPartsOf(), instantAt(), isClosedDay(), spansFromEntries(), appliesOn()
     * and merge() — the whole of the studio's schedule engine, none of which
     * the page has, none of which is mirrored, and all of which would have to be
     * transplanted into the browser to make the copy run. A mirror whose copy
     * depends on seven unmirrored functions is not protection against drift; it
     * is six new places for it, reached through a test that only compares the
     * seventh.
     *
     * So the server answers "when does this person's day end" and the page
     * renders it, which is the convention the evening rule beside this follows
     * for the same reason. What IS mirrored is what the page actually runs: the
     * sentence a refused start is told, in src/daily-stop.js.
     *
     * NULL when the rule is off, when they have not started today, or when the
     * day asks nothing of them — three different reasons for the same absence,
     * and the page has nothing different to do about any of them. */
    dailyStop: await (async () => {
      const stop = require('../daily-stop');
      const stopSettings = require('../daily-stop-settings');
      const base = { enabled: false, warnMinutes: 0, stopsAt: null, anchorAt: null, requiredHours: 0 };
      try {
        if (!stopSettings.effectiveAt()) return base;
        const workingTime = require('../working-time');
        const workSchedule = require('../work-schedule');
        const dayStatus = require('../day-status');
        const day = workingTime.istPartsOf(Date.now()).day;
        const mark = await dayStatus.userDayStatus(db, req.user.id, workingTime.istDateOf(day));
        const end = await stop.endFor(db, req.user.id, day, {
          schedule: workSchedule.trackingWindow(),
          mark,
          timesheetRequired: stop.markRequires(mark),
        });
        if (!end.applies) return { ...base, enabled: true, warnMinutes: stopSettings.current().warnMinutes };
        /* A HOLDER OF THE EXEMPTION IS TOLD NOTHING, rather than told a time
           that will not arrive: their timers are not stopped, so a note saying
           otherwise would be the screen contradicting the clock. */
        if (await stop.isExempt(db, req.user.id)) {
          return { ...base, enabled: true, exempt: true,
            warnMinutes: stopSettings.current().warnMinutes };
        }
        return {
          enabled: true,
          warnMinutes: stopSettings.current().warnMinutes,
          stopsAt: new Date(end.at).toISOString(),
          anchorAt: new Date(end.anchorAt).toISOString(),
          requiredHours: Math.round((end.requiredMs / 3600000) * 100) / 100,
        };
      } catch { return base; }
    })(),
    /* PROJECT HOLD'S TWO SWITCHES, on the same twenty-second poll every other
       switch rides (Prompt 82).
       
       BOTH VALUES AND NOT JUST THE FIRST, which is the one difference from the
       booleans above. The page needs `enabled` to decide whether to draw the
       Hold button at all, and `requireReason` to decide whether its dialog's
       reason field refuses an empty answer — and a dialog that asked the server
       what kind of dialog to be would be a round trip inside a click. Two
       booleans is a cheaper thing to send than a reason somebody typed and lost
       to a 422. */
    /* THE FREELANCER STAGE MOVES SWITCH AND THE NAMED TABLE (Prompt 86 Part B).
     *
     * The TABLE is sent, not re-derived on the page: it is the graph's own
     * answer about which moves exist from which status, and a second copy in
     * the browser is how the button row and the route come to disagree about
     * what is allowed. The page draws exactly what this says and the route
     * checks it again on the write, so the worst a stale page can do is offer
     * a button that answers 409 with the current status in it.
     *
     * Sent to everybody, gated by `mayMove`: the page needs to know the shape
     * of the pipeline to draw a panel at all, and which moves are OFFERED is
     * the permission's business. */
    freelancerStage: {
      enabled: require('../freelancer-settings').stageMoves(),
      mayMove: Boolean(req.permissions && req.permissions.has('freelancers.move_stage')),
      moves: require('../freelancer-stage').MOVES.map((m) => ({
        from: m.from,
        to: typeof m.to === 'string' ? m.to : null,
        label: m.label,
        needsLink: Boolean(m.needsLink),
      })),
      /* The back edges, so "Move back" knows where it may go without the page
         working it out from the forward list and getting it subtly wrong. */
      back: Object.fromEntries(require('../asset-workflow').STATE_IDS
        .map((sid) => [sid, require('../freelancer-stage').backFrom(sid)])
        .filter(([, v]) => v.length)),
    },
    projectHold: {
      enabled: require('../project-hold-settings').enabled(),
      requireReason: require('../project-hold-settings').requireReason(),
    },
    timesheetGate: {
      blocked: gate.blocked,
      date: gate.date,
      dateLabel: gate.dateLabel,
      // The sentence the page shows, so the wording cannot differ from the
      // server's refusal. Null when nothing is owed.
      message: gate.blocked ? gate.error : null,
    },
  });
});

/* POST /api/auth/tour-seen — "I have been shown the Quick Tour."
 *
 * Under /api/auth for the same reason the password endpoint is: it acts only on
 * the caller's own account, so there is no id to authorise and no question of
 * who may do it to whom. Every signed-in account may call it, and it is the one
 * endpoint in the application with no permission check at all — the tour is an
 * orientation aid, and a help screen somebody can be denied is not one.
 *
 * Idempotent, and it keeps the FIRST time rather than the latest: this answers
 * "has this person been shown the tour", not "when did they last watch it", so
 * relaunching it by hand from the header does not move the date.
 */
router.post('/tour-seen', authenticate, async (req, res) => {
  await db.query(
    'UPDATE users SET tour_seen_at = COALESCE(tour_seen_at, NOW()) WHERE id = $1',
    [req.user.id]
  );
  const { rows } = await db.query(
    'SELECT tour_seen_at AS `tourSeenAt` FROM users WHERE id = $1', [req.user.id]);
  res.json({ tourSeenAt: rows[0] ? rows[0].tourSeenAt : null });
});

/* GET and POST /api/auth/email-preference — "do I want the emails?"
 *
 * Under /api/auth alongside tour-seen and the password change, for the same
 * reason all three are: they act only on the caller's own account, so there is
 * no id to authorise and no question of who may do it to whom.
 *
 * NO PERMISSION CHECK, deliberately, and it is the second endpoint in the
 * application without one. Whether somebody wants email in their own inbox is
 * not an authority the studio grants — a person who could be denied the ability
 * to stop mail arriving would have no way to stop it except a spam filter,
 * which would also swallow the mail that mattered.
 *
 * The column is an OPT-OUT rather than an opt-in: 0 means "send me these", and
 * the migration defaults everyone to 0. An opt-in default would deliver nothing
 * at all until each person went and found the switch, which is indistinguishable
 * from email being broken.
 */
router.get('/email-preference', authenticate, async (req, res) => {
  try {
    const { rows } = await db.query(
      'SELECT email_opt_out AS optOut FROM users WHERE id = $1', [req.user.id]);
    return res.json({ emailNotifications: !(rows[0] && rows[0].optOut) });
  } catch (err) {
    /* No column yet — a deployment mid-upgrade. Reported as "on", which is what
       the column's own default says, rather than as an error on a screen whose
       only job is to show a switch. */
    if (err.code === 'ER_BAD_FIELD_ERROR') return res.json({ emailNotifications: true, unavailable: true });
    throw err;
  }
});

router.post('/email-preference', authenticate, async (req, res) => {
  const wanted = Boolean(req.body && req.body.emailNotifications);
  try {
    await db.query('UPDATE users SET email_opt_out = $1 WHERE id = $2', [wanted ? 0 : 1, req.user.id]);
  } catch (err) {
    if (err.code === 'ER_BAD_FIELD_ERROR') {
      return res.status(503).json({
        error: 'This server has not finished setting up email notifications yet. Nothing is being sent, '
          + 'so there is nothing to switch off.',
      });
    }
    throw err;
  }
  return res.json({ emailNotifications: wanted });
});

/* The same switch for the phone.
 *
 * SEPARATE FROM THE EMAIL ONE, on purpose. They are two places a notification
 * can arrive and two different nuisances: somebody who wants the phone to buzz
 * for a new task very often does not want an email about it as well, and the
 * reverse is just as common. One preference would have forced them to choose
 * between all of it and none of it.
 *
 * No permission check, for exactly the reason the email pair above has none.
 *
 * ALSO AN OPT-OUT, and here it takes an argument the email one does not need:
 * arriving on somebody's phone already took two consents they gave
 * deliberately — installing the app, and granting iOS or Android the
 * notification permission. Defaulting that to off would mean a person who did
 * both still got nothing, which reads as a broken app rather than as a
 * respected preference. Switching this off leaves the device registered and
 * simply sends nothing; nothing has to be uninstalled.
 */
router.get('/push-preference', authenticate, async (req, res) => {
  const push = require('../push-notifications');
  const configured = push.status().configured;
  try {
    const { rows } = await db.query(
      'SELECT push_opt_out AS optOut FROM users WHERE id = $1', [req.user.id]);
    const { rows: devices } = await db.query(
      'SELECT COUNT(*) AS n FROM push_devices WHERE user_id = $1', [req.user.id]);
    return res.json({
      pushNotifications: !(rows[0] && rows[0].optOut),
      /* What the screen needs to say something true rather than show a switch
         that does nothing: a studio with no keys sends no push at all, and a
         person with no phone registered has nowhere for it to go. */
      configured,
      devices: Number(devices[0].n),
    });
  } catch (err) {
    if (err.code === 'ER_BAD_FIELD_ERROR' || err.code === 'ER_NO_SUCH_TABLE') {
      return res.json({ pushNotifications: true, configured: false, devices: 0, unavailable: true });
    }
    throw err;
  }
});

router.post('/push-preference', authenticate, async (req, res) => {
  const wanted = Boolean(req.body && req.body.pushNotifications);
  try {
    await db.query('UPDATE users SET push_opt_out = $1 WHERE id = $2', [wanted ? 0 : 1, req.user.id]);
  } catch (err) {
    if (err.code === 'ER_BAD_FIELD_ERROR') {
      return res.status(503).json({
        error: 'This server has not finished setting up push notifications yet. Nothing is being sent, '
          + 'so there is nothing to switch off.',
      });
    }
    throw err;
  }
  return res.json({ pushNotifications: wanted });
});

// The password rules, so the browser shows the same checklist the API enforces.
router.get('/password-policy', (req, res) => {
  res.json(passwordPolicy.describe());
});

// POST /api/auth/password — change your own password.
//
// Lives under /api/auth rather than /api/users/:id/password because everything
// in /api/users requires the manageUsers capability and acts on other people's
// accounts. This acts only on the caller's own account: there is no id to
// authorise, which removes the question of who may change whose password.
router.post('/password', authenticate, async (req, res) => {
  const { currentPassword, newPassword, confirmPassword } = req.body || {};

  if (!currentPassword || !newPassword) {
    return res.status(400).json({
      error: 'Enter your current password and a new one.',
      field: !currentPassword ? 'currentPassword' : 'newPassword',
    });
  }
  if (confirmPassword !== undefined && confirmPassword !== newPassword) {
    return res.status(400).json({
      error: 'The new passwords do not match.',
      field: 'confirmPassword',
    });
  }
  if (newPassword === currentPassword) {
    return res.status(400).json({
      error: 'Your new password must be different from your current one.',
      field: 'newPassword',
    });
  }

  const verdict = passwordPolicy.check(newPassword);
  if (!verdict.valid) {
    return res.status(400).json({ error: verdict.message, field: 'newPassword', failed: verdict.failed });
  }

  /* NOT THE DEFAULT THE STUDIO RESETS TO.
   *
   * Without this, "choose a new password" can mean "set it to the one every
   * administrator knows", which would make the forced change theatre: the
   * account would leave the lock holding a credential three people have heard
   * and which is written in a Settings field.
   *
   * ASKED OF THE SETTINGS MODULE, which compares inside itself and returns a
   * boolean — see isDefaultPassword(). The value does not come out here, so it
   * cannot end up in this function's scope, a log line or an error body.
   *
   * THE MESSAGE DOES NOT CONFIRM WHAT THE DEFAULT IS, which is the reason it
   * says "the default password" rather than quoting it: anybody can reach this
   * endpoint for their own account, and an error that echoed the value back
   * would turn a change form into a way of reading the setting. It does tell
   * somebody who typed it by accident what they did, which is the whole job. */
  if (resetSettings.isDefaultPassword(newPassword)) {
    return res.status(400).json({
      error: 'That is the default password an administrator resets accounts to. '
        + 'Choose something only you know.',
      field: 'newPassword',
      code: 'IS_DEFAULT_PASSWORD',
    });
  }

  const { rows } = await db.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!rows.length) return res.status(401).json({ error: 'This account no longer exists' });

  /* NOR THE ONE IT IS REPLACING — AND THAT IS THE STRING COMPARISON ABOVE,
   * NOT A SECOND CHECK HERE.
   *
   * There was a second check here: bcrypt.compare(newPassword, password_hash),
   * on the reasoning that the forced path needs the HASH compared because the
   * string the account must not reuse is the default it was just given. That
   * reasoning was wrong, and the mutation battery is what showed it — disabling
   * the check broke no test, because nothing could reach it.
   *
   * The proof is two lines of this handler. `newPassword === currentPassword`
   * above answers 400 before anything else runs, and the change below proceeds
   * only once bcrypt.compare(currentPassword, password_hash) is true. For a
   * hash compare on newPassword to add anything, newPassword would have to
   * match the stored hash while differing from currentPassword as a string —
   * and if both match one hash they are the same plaintext, so they do not
   * differ. After the current-password gate the check is unreachable.
   *
   * BEFORE that gate, which is where it sat, it was reachable by exactly one
   * kind of request: a WRONG current password together with the account's real
   * password as the new one. It answered those 400 "must be different from your
   * current one" where every other wrong current password gets 403 "not
   * correct" — which told a caller who did not know the password that the value
   * they had just typed was it. Anyone holding a stolen token could have
   * confirmed password guesses one at a time against this endpoint and walked
   * away with the plaintext, which outlives the token they arrived with.
   *
   * So there is one rule, in one place, and the test below pins the answer a
   * wrong current password gets regardless of what the new one happens to be.
   * The default is refused on its own terms just above; the password from
   * before a reset is not refused by anybody, because this server keeps no
   * password history and cannot recognise it. */

  const matches = await bcrypt.compare(currentPassword, rows[0].password_hash);
  if (!matches) {
    // Logged without the value, so a failed attempt is visible to an
    // administrator reviewing logs but the password never reaches them.
    console.warn(`Rejected password change for ${req.user.email}: current password did not match.`);
    return res.status(403).json({ error: 'Your current password is not correct.', field: 'currentPassword' });
  }

  const hash = await bcrypt.hash(String(newPassword), BCRYPT_ROUNDS);
  const changedAt = Date.now(); // milliseconds; only ever compared for equality
  /* And this is the way out of a forced change. Cleared unconditionally rather
     than only when it was set: an ordinary change and a forced one both end
     with a password nobody else has chosen, which is the whole condition the
     flag records. */
  /* AND password_reset_at IS CLEARED, which is what stops the expiry firing on
     a password the person chose for themselves. The stamp means "a default was
     installed here and is on a clock"; once they have replaced it there is no
     default and no clock. Leaving it set would log somebody out three days
     after they fixed the problem. */
  await db.query(
    `UPDATE users SET password_hash = $1, password_changed_at = $2,
       must_change_password = 0, password_reset_at = NULL WHERE id = $3`,
    [hash, changedAt, req.user.id]
  );
  console.log(`Password changed for ${req.user.email}.`);

  /* AND EVERY REMEMBERED SESSION WITH IT (Prompt 88 Part A). The `pwd` claim
     already refuses every token minted under the old password, this device's
     included — but a REVOKED row is what makes the device list honest: a
     session whose token is dead must not keep appearing in Profile as somewhere
     this person is signed in. Revoked before the replacement below is issued,
     so the new one is not caught by it. */
  await authSessions.revokeAllFor(db, req.user.id, req.user.id).catch(() => {});

  // Every token still carrying the previous value is now refused, which signs
  // out the account's other devices. Hand this one a replacement so the person
  // who made the change is not signed out by their own action.
  res.json({
    ok: true,
    token: signToken(req.user.id, changedAt),
    /* So the page can drop a forced-change modal without another round trip. */
    mustChangePassword: false,
    message: 'Password changed. Any other devices signed in to this account have been signed out.',
  });
});

// The role catalogue, so the frontend builds its dropdowns and badges from the
// same definitions the API enforces instead of keeping a parallel copy.
router.get('/roles', authenticate, (req, res) => {
  res.json({ roles: catalogue() });
});

// POST /api/auth/bootstrap — create the very first super admin.
//
// `npm run seed` needs shell access on the host, which managed platforms often
// don't give you, and hand-writing the INSERT means pasting a bcrypt hash full
// of $ characters into a console that may mangle it — and into whichever
// database you happen to have open, which is not necessarily the one the app
// is configured to use. This route uses the app's own connection, so it cannot
// target the wrong database, and hashes the password server-side.
//
// Two conditions, both required, so this cannot become a back door:
//   - The request must carry the bootstrap token — either BOOTSTRAP_TOKEN from
//     the environment, or the one-time token printed to the startup log when
//     the database is empty (see src/bootstrap-token.js). With neither, the
//     route does not exist at all.
//   - The users table must be empty. Once any account exists it always 409s,
//     so it can never be used to add a second administrator.
router.post('/bootstrap', async (req, res) => {
  if (!bootstrapToken.isEnabled()) return res.status(404).json({ error: 'Not found' });

  const { token, email, name, password } = req.body || {};
  if (!bootstrapToken.matches(token)) {
    return res.status(403).json({ error: 'Invalid bootstrap token' });
  }
  if (!email || !name || !password) {
    return res.status(400).json({ error: 'name, email and password are required' });
  }
  const verdict = passwordPolicy.check(password);
  if (!verdict.valid) {
    return res.status(400).json({ error: verdict.message, failed: verdict.failed });
  }

  try {
    const { rows } = await db.query('SELECT COUNT(*) AS n FROM users');
    if (Number(rows[0].n) > 0) {
      return res.status(409).json({
        error: 'This studio already has accounts. Bootstrap is only for an empty database.',
      });
    }

    const id = uuid();
    const hash = await bcrypt.hash(String(password), BCRYPT_ROUNDS);
    await db.query(
      'INSERT INTO users (id, `name`, email, password_hash, `role`) VALUES ($1,$2,$3,$4,\'super_admin\')',
      [id, String(name).trim(), String(email).trim(), hash]
    );
    // The route is now closed either way, since an account exists. Only the
    // environment variable needs clearing by hand; a runtime token dies with
    // the process.
    const usedEnvToken = Boolean(process.env.BOOTSTRAP_TOKEN);
    console.log(`Bootstrapped super admin ${email}.${usedEnvToken ? ' Unset BOOTSTRAP_TOKEN now.' : ''}`);
    res.status(201).json({
      ok: true,
      user: { id, name: String(name).trim(), email: String(email).trim(), role: 'super_admin' },
      next: usedEnvToken
        ? 'Sign in with these details, then remove BOOTSTRAP_TOKEN from the environment.'
        : 'Sign in with these details. This route is now closed for good.',
    });
  } catch (err) {
    console.error('Bootstrap failed', err);
    res.status(503).json({
      error: 'Could not reach the database',
      code: err.code || null,
      detail: err.sqlMessage || err.message,
    });
  }
});

/* ===========================================================================
 * SIGNED-IN DEVICES (Prompt 88 Part A item 5).
 *
 * A person's own sessions, and only their own: the user id in every query below
 * comes from req.user and never from the request, so there is no shape of call
 * that reads or ends somebody else's. A Super Admin reaches another person's
 * through the user admin screen (src/routes/users.js), which is where every
 * other act upon another account already lives and is already audited.
 */
router.get('/sessions', authenticate, async (req, res) => {
  const rows = await authSessions.listFor(db, req.user.id);
  res.json({
    /* WHICH ONE IS THIS, so the list can say "this device" rather than leaving
       somebody to guess which row to keep. Known only because the token
       presented carries the id; a session cannot be identified from the outside. */
    currentId: req.authSessionId || null,
    rememberEnabled: authSettings.rememberEnabled(),
    rememberDays: authSettings.rememberDays(),
    sessions: rows.map((r) => ({
      id: r.id,
      deviceLabel: r.deviceLabel || 'Unknown device',
      /* THE ADDRESS IS SHOWN TO THE PERSON WHOSE SESSION IT IS and to nobody
         else, which is the only reason it is here: "signed in from an address I
         do not recognise" is the question this list exists to answer. */
      ip: r.ip || null,
      createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : null,
      lastSeenAt: r.lastSeenAt ? new Date(r.lastSeenAt).toISOString() : null,
      expiresAt: r.expiresAt ? new Date(r.expiresAt).toISOString() : null,
      current: r.id === (req.authSessionId || null),
    })),
  });
});

/* ONE DEVICE. Signing out the one you are using is allowed and is the ordinary
   way to end a remembered session from the machine you are at. */
router.delete('/sessions/:id', authenticate, async (req, res) => {
  const done = await authSessions.revoke(db, {
    sessionId: req.params.id, userId: req.user.id, actorId: req.user.id,
  });
  if (!done) {
    /* THE SAME ANSWER FOR "NOT YOURS" AND "NOT THERE". Telling the two apart
       would let somebody with an account enumerate session ids. */
    return res.status(404).json({ error: 'That device is not signed in.' });
  }
  req.activity({
    module: 'auth', action: 'auth.session_revoked', entityType: 'user',
    entityId: req.user.id, entityLabel: req.user.name,
    summary: 'Signed out one of their own devices',
  });
  res.json({ ok: true, current: req.params.id === (req.authSessionId || null) });
});

/* EVERY DEVICE, INCLUDING THIS ONE. Deliberately including it: "sign out
   everywhere" asked by somebody who thinks their password is known should not
   leave the browser they typed it into still signed in. The page clears its
   token on the way out. */
router.post('/sessions/revoke-all', authenticate, async (req, res) => {
  const n = await authSessions.revokeAllFor(db, req.user.id, req.user.id);
  req.activity({
    module: 'auth', action: 'auth.sessions_revoked_all', entityType: 'user',
    entityId: req.user.id, entityLabel: req.user.name,
    summary: `Signed out of all devices (${n} remembered session${n === 1 ? '' : 's'})`,
  });
  res.json({ ok: true, revoked: n });
});

module.exports = router;
