const jwt = require('jsonwebtoken');
const db = require('../db');
const { userFields } = require('../user-fields');
const { roleDef, capabilitiesFor } = require('../roles');
const authSessions = require('../auth-sessions');
const referenceData = require('../reference-data');
const rolePermissions = require('../role-permissions');

/* What an account with must_change_password set may still reach.
 *
 * req.path here is the path WITHIN the mount — authenticate() runs under
 * /api/auth for two of these and directly on the router for the rest — so both
 * shapes are matched. Kept deliberately short: every entry is a hole in the
 * lock, and none of these changes anything but the caller's own password.
 */
const ALLOWED_WHILE_LOCKED = [
  /^\/(api\/auth\/)?password$/,
  /^\/(api\/auth\/)?password-policy$/,
  /^\/(api\/auth\/)?me$/,
];

// Verifies the bearer token and attaches the current user (fetched fresh
// from the database, not just trusted from the token) to req.user.
// Fetching fresh means a role change or removal takes effect immediately
// instead of waiting for the token to expire.
async function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing bearer token' });
  }
  const token = header.slice(7);
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const { rows } = await db.query(
      `SELECT ${userFields()} FROM users WHERE id = $1`,
      [payload.sub]
    );
    if (!rows.length) {
      return res.status(401).json({ error: 'This account no longer exists' });
    }
    const user = rows[0];

    // The token records which password it was issued under (see signToken).
    // Anything carrying a stale value is a session started with the old
    // password — the account's other devices — so refuse it. Tokens predating
    // this claim read as 0, which matches an account that has never changed its
    // password, so deploying this does not sign anyone out.
    const tokenPwd = Number(payload.pwd) || 0;
    const currentPwd = Number(user.password_changed_at) || 0;
    if (tokenPwd !== currentPwd) {
      return res.status(401).json({ error: 'Your password was changed. Please sign in again.' });
    }
    delete user.password_changed_at;

    /* A REMEMBERED SESSION HAS TO STILL BE THERE (Prompt 88 Part A).
     *
     * `sid` is on a long-lived token and on no other, so an ordinary 12-hour
     * token takes none of this and behaves exactly as it did — which is what
     * makes "did not tick the box" a path this change cannot have altered.
     *
     * A token with a `sid` is refused the moment its row is revoked or expires:
     * signed out from Profile, signed out of all devices, a password change, an
     * administrator's reset, deactivation, or a Super Admin revoking it. That
     * is the whole point of the row — a bearer token with no server-side record
     * cannot be taken away before it expires, and a 30-day one that could not be
     * taken away would be a worse thing than a 12-hour one.
     *
     * 401, LIKE EVERY OTHER DEAD SESSION, so the page clears its token and
     * returns to the sign-in screen rather than sitting on a screen whose every
     * request fails. */
    if (payload.sid) {
      const session = await authSessions.live(db, payload.sid, token);
      if (!session) {
        return res.status(401).json({
          error: 'This device was signed out. Please sign in again.',
          code: 'SESSION_REVOKED',
        });
      }
      req.authSessionId = session.id;
      /* NOT AWAITED. "Last seen" is for the device list and must never slow a
         request down or fail one. */
      authSessions.touch(db, session.id).catch(() => {});
    }

    /* Deactivation has to end sessions that are ALREADY OPEN, not just stop new
       sign-ins. Checking only at /auth/login would leave a suspended account
       fully usable for as long as somebody's tab stayed open — and the window
       somebody is deactivated to close is exactly that one. The token stays
       cryptographically valid; the account behind it no longer is.

       401 rather than 403, so the browser treats it the way it treats any dead
       session: clear the token and return to the sign-in screen. A 403 would
       leave them sitting on a screen whose every request fails. */
    if (user.is_active === 0) {
      return res.status(401).json({
        error: 'This account has been deactivated. Ask an administrator to reactivate it.',
        deactivated: true,
      });
    }

    if (!roleDef(user.role)) {
      // Either the designation really was removed, or this process is holding a
      // catalogue older than the account. The second is ordinary: the role may
      // have been added a moment ago, by a SQL script or by a sibling worker
      // whose write this process never saw. Reloading before deciding turns
      // what was a hard 403 — signed in, then refused on every request, purely
      // according to which worker answered — into a miss that heals itself.
      await referenceData.refresh(db).catch(() => {});
    }
    if (!roleDef(user.role)) {
      // Now it is a real absence: the designation is not in the table. Fail
      // closed rather than granting an undefined role whatever the last
      // permission check happens to default to.
      return res.status(403).json({
        error: `Your role "${user.role}" is no longer configured. Ask an admin to reassign it.`,
      });
    }
    user.capabilities = capabilitiesFor(user.role);

    // What this person may do: their role's permissions, the groups their role
    // is in, and the groups they were added to individually. Per request off
    // the freshly-read account, so changing a role's permissions — moving
    // somebody to another role, or putting them in a group — takes effect on
    // their very next request. No re-login, no waiting for a token to expire,
    // and nothing cached to invalidate.
    //
    // THE ACCOUNT ID IS PASSED, which is what turns on the third source. It is
    // read from the row this function just loaded, so a membership added a
    // second ago is in the answer.
    const held = await rolePermissions.effectiveFor(db, user.role, user.id).catch(() => new Set());
    user.permissions = [...held];
    req.permissions = held;

    req.user = user;

    /* An account whose password somebody else reset does one thing and nothing
       else: choose a new password.
       
       Enforced here rather than in the browser, because a lock only the page
       honours is not a lock — the temporary password would otherwise be a
       working credential for as long as its holder never opened the modal. The
       allowlist below is the minimum a person needs to get out of this state:
       the rules to type against, the change itself, and the read that tells
       the page which state it is in. Signing out is a GET of nothing, so it
       needs no entry.
       
       The flag is cleared by the change (see POST /api/auth/password), which
       means the way out is always available and always sufficient. */
    if (user.mustChangePassword && !ALLOWED_WHILE_LOCKED.some((re) => re.test(req.path))) {
      return res.status(403).json({
        error: 'Your password was reset by an administrator. Choose a new password to carry on.',
        /* THE FLAG THE PAGE HAS ALWAYS READ, kept as it is: public/index.html
           branches on it in two places and an older page must keep working
           against a newer server. */
        mustChangePassword: true,
        /* AND A STABLE CODE BESIDE IT, which is what a client other than this
           page matches on. A boolean field is fine for the browser that ships
           with the server; a machine integration should not have to know that
           `mustChangePassword: true` is the signal, and a code is the shape
           every other refusal in this application already uses. */
        code: 'MUST_CHANGE_PASSWORD',
      });
    }

    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired session' });
  }
}

// Usage: requireRole('super_admin', 'admin') — for the few places that really
// do mean specific roles rather than a capability.
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'You do not have permission to do that' });
    }
    next();
  };
}

// Usage: requireCapability('manageUsers') — the preferred check, since it keeps
// working as designations are added to the catalogue.
function requireCapability(capability) {
  return (req, res, next) => {
    const def = req.user && roleDef(req.user.role);
    if (!def || !def[capability]) {
      return res.status(403).json({ error: 'You do not have permission to do that' });
    }
    next();
  };
}

// The finer-grained gate: one catalogue permission, from the role's baseline or
// from an individual grant. Prefer this over requireCapability for anything a
// Super Admin might want to hand to one person.
function requirePermission(key) {
  return (req, res, next) => {
    if (!req.permissions || !req.permissions.has(key)) {
      return res.status(403).json({ error: 'You do not have permission to do that' });
    }
    next();
  };
}

/* Super Admin, or somebody a Super Admin has explicitly handed this one key to.
 *
 * WHY A SEPARATE GATE rather than requirePermission alone. The settings this
 * guards decide what every timer in the studio records, so the question being
 * asked is "does whoever runs this studio want this person changing the clock"
 * — and the answer has to come from the role the SERVER resolved for the
 * authenticated session, never from anything the page sent. Hiding the section
 * in the browser is a courtesy to the reader; this is the lock.
 *
 * It is deliberately not requireRole('super_admin'), which would make the
 * permission ungrantable and quietly contradict the catalogue entry beside it.
 * The rule is: the TIER passes on its own, and anybody else passes only on an
 * explicit individual grant of `key`. A designation cannot pick this up by
 * holding manageSettings, because the catalogue entry is implied by
 * managePermissions, which only the Super Admin tier carries.
 *
 * req.user.role is the key read back out of the database for this session, and
 * roleDef resolves it against the live designation catalogue — so a role
 * demoted out of the Super Admin tier loses this on its next request rather
 * than at its next sign-in.
 */
function requireSuperAdmin(key = null) {
  return (req, res, next) => {
    const def = req.user && roleDef(req.user.role);
    const isSuperAdmin = Boolean(def && def.tier === 'super_admin');
    const granted = Boolean(key && req.permissions && req.permissions.has(key));
    if (!isSuperAdmin && !granted) {
      return res.status(403).json({ error: 'Only a Super Admin can change this' });
    }
    next();
  };
}

// The same question, asked inside a handler that has more to weigh than one key.
function can(req, key) {
  return Boolean(req.permissions && req.permissions.has(key));
}

module.exports = {
  authenticate, requireRole, requireCapability, requirePermission, requireSuperAdmin, can,
};
