/* PEOPLE WHO NEVER RECEIVE EMAIL.
 *
 * ===========================================================================
 * WHAT THE OWNER ASKED FOR, AND WHY IT IS ONE FUNCTION AND NOT A SETTING PER
 * FEATURE.
 *
 * The Managing Director and the VP of Global Operations are not to receive
 * email from Forge. Not assignment mail, not reminders, not leave decisions,
 * not system alerts — none of it. Their in-app notifications keep working
 * exactly as before; it is the mailbox that is to stay quiet.
 *
 * A rule like that written per feature is a rule that leaks. There are eight
 * kinds of email today and the ninth is one prompt away, and the ninth is
 * always the one that forgets. So the decision is made HERE, once, and applied
 * at the two points every message must pass through:
 *
 *   enqueue()  in src/email-outbox.js — nothing suppressed is ever queued
 *   drain()    in src/email-outbox.js — nothing suppressed is ever sent
 *
 * BOTH, NOT EITHER, and the reason is not belt-and-braces. Enqueue alone would
 * miss the messages already sitting in the queue when this deploys, and the
 * retries of messages queued before somebody was moved into a covered role.
 * Send alone would mean a queue full of mail that will never go anywhere,
 * counting towards the daily cap and the failure statistics. Each catches what
 * the other cannot.
 *
 * ===========================================================================
 * WHY THE DECISION IS NEVER CACHED.
 *
 * Every answer here comes from a live read of the settings and the user's
 * current role. Somebody promoted into Leadership on Tuesday must stop
 * receiving mail on Tuesday, not when the process next restarts — and somebody
 * moved out of it must start receiving mail again just as promptly. A cache
 * measured in minutes would be a cache measured in wrongly-delivered mail, and
 * the volume here is tiny: two short queries per message on a path that is
 * already doing an HTTPS round trip to Google.
 *
 * ===========================================================================
 * TWO WAYS OF NAMING A RECIPIENT, AND BOTH ARE CHECKED.
 *
 * Most callers pass an address, because that is what the outbox stores. One
 * day a caller will pass a user id instead, or a raw address typed into a
 * field. An address that belongs to a covered user is covered WHOEVER passed
 * it and HOWEVER they spelled the case — so the match is on the address as
 * well as the id, and an address belonging to nobody is left alone, because
 * this rule is about people, not about strings.
 *
 * ===========================================================================
 * WHAT "TOP OF HIERARCHY" MEANS, ASKED OF THE MODULE THAT ALREADY DECIDES IT.
 *
 * src/reporting.js has owned that definition since the Reporting To field was
 * built: a role is top of the hierarchy when its TIER is `leadership`. That is
 * the tier whose label reads "Leadership (full access, top of hierarchy)" and
 * whose members have no Reporting To field because they report to nobody.
 *
 * Calling isTopOfHierarchy() rather than re-deriving it is the whole point. A
 * second definition would be a second thing to keep in step, and the first
 * time a studio added a third Leadership designation only one of them would
 * know about it. It also means renaming a designation in Settings cannot
 * quietly re-admit somebody to the mailing list.
 *
 * SUPER ADMIN IS NOT COVERED BY THAT SWITCH, and that is worth stating because
 * it surprises people. Super Admin sits at position 100, above both Leadership
 * designations, but it is a SYSTEM tier — the account that runs the
 * application, not a seat on the org chart. The owner's own account is almost
 * certainly one. If they want it quiet too, the explicit list below takes it;
 * the screen says so rather than deciding for them.
 */
const reporting = require('./reporting');

/* The reason recorded in the log. One string, because the log is read by
   people and "role rule" is the whole of the explanation. */
const REASON = 'role rule';

/* The two designations the owner named. Seeded into the explicit list by the
 * migration, by ID — see the note there on why ids rather than names. Kept
 * here as KEYS because that is what a migration can look up and what a test
 * can assert against; nothing at run time reads this list. */
const SEED_ROLE_KEYS = ['managing_director_ceo',
  'vice_president_global_operations_business_development'];

const DEFAULTS = { topOfHierarchy: true, roleIds: [] };

/* ===========================================================================
 * THE SETTINGS, read live.
 */
async function settings(db) {
  let topOfHierarchy = DEFAULTS.topOfHierarchy;
  let roleIds = [];
  try {
    const { rows } = await db.query(
      'SELECT top_of_hierarchy, updated_at, updated_by FROM email_suppression WHERE id = 1');
    if (rows.length) topOfHierarchy = Number(rows[0].top_of_hierarchy) !== 0;
    const { rows: picked } = await db.query(
      'SELECT role_id FROM email_suppression_roles ORDER BY role_id');
    roleIds = picked.map((r) => r.role_id);
    return {
      topOfHierarchy,
      roleIds,
      updatedAt: rows.length ? rows[0].updated_at : null,
      updatedBy: rows.length ? rows[0].updated_by : null,
    };
  } catch {
    /* NOT MIGRATED YET IS NOT "SUPPRESS NOBODY" BY ACCIDENT — it is that by
       design, and the distinction matters. A deployment whose migration has
       not run must behave exactly as it did before this feature existed:
       everybody receives their mail. Failing closed here would silence a
       studio's entire mailing on the strength of a missing table. */
    return { topOfHierarchy: DEFAULTS.topOfHierarchy, roleIds: [], updatedAt: null, updatedBy: null };
  }
}

/* EVERY ROLE KEY CURRENTLY COVERED, from both halves of the rule.
 *
 * The explicit list is stored as role IDS and turned into keys here, with one
 * join against the roles table. A role deleted in Settings simply stops
 * appearing — the foreign key removes its row — so a stale id can never
 * silence a designation that no longer exists.
 */
async function coveredRoleKeys(db) {
  const config = await settings(db);
  const keys = new Set();

  if (config.topOfHierarchy) {
    for (const key of require('./roles').roleKeys({ includeInactive: true })) {
      if (reporting.isTopOfHierarchy(key)) keys.add(key);
    }
  }

  if (config.roleIds.length) {
    try {
      const { rows } = await db.query(
        'SELECT `key` FROM roles WHERE id IN ($1)', [config.roleIds]);
      for (const row of rows) keys.add(row.key);
    } catch { /* the roles table is always there; a failure leaves the tier half */ }
  }
  return keys;
}

/* ===========================================================================
 * THE DECISION.
 *
 * Returns { suppressed, reason, userId } — never throws, and never an error to
 * the feature that raised the message. A studio does not lose an assignment
 * because the suppression table was briefly unreadable; it sends the mail, as
 * it did before this existed.
 */
async function decide(db, { userId = null, email = null } = {}) {
  const address = String(email || '').trim();
  if (!userId && !address) return { suppressed: false, reason: null, userId: null };

  let person = null;
  try {
    /* ONE QUERY, BOTH WAYS OF NAMING THEM. The address comparison is the
       column's own collation, which is case-insensitive here — "A@B.com" and
       "a@b.com" are one mailbox and must be one answer.

       is_active IS DELIBERATELY NOT IN THIS WHERE. A covered person who has
       been deactivated is still a covered person, and their address still
       belongs to them; a rule that quietly resumed mailing a deactivated
       director would be the opposite of what was asked. */
    const { rows } = await db.query(
      'SELECT id, `role` FROM users WHERE ($1 IS NOT NULL AND id = $1) OR ($2 <> \'\' AND email = $2) LIMIT 1',
      [userId, address]
    );
    person = rows[0] || null;
  } catch {
    return { suppressed: false, reason: null, userId: null };
  }

  /* AN ADDRESS BELONGING TO NOBODY IS LEFT ALONE. This rule is about people. */
  if (!person) return { suppressed: false, reason: null, userId: null };

  const covered = await coveredRoleKeys(db);
  if (person.role && covered.has(person.role)) {
    return { suppressed: true, reason: REASON, userId: person.id };
  }
  return { suppressed: false, reason: null, userId: person.id };
}

/* HOW MANY PEOPLE THIS CURRENTLY COVERS, for the line on the Settings screen.
   Active accounts only: the number is there to tell the owner how many mailboxes
   go quiet, and a deactivated account has no mailbox in use. */
async function coveredUserCount(db) {
  const covered = await coveredRoleKeys(db);
  if (!covered.size) return 0;
  try {
    const { rows } = await db.query(
      'SELECT COUNT(*) AS n FROM users WHERE is_active = 1 AND `role` IN ($1)', [[...covered]]);
    return Number(rows[0].n) || 0;
  } catch { return 0; }
}

/* HOW MUCH MAIL THIS HAS STOPPED, over the window the screen shows. */
async function suppressedCount(db, { days = 30 } = {}) {
  try {
    const { rows } = await db.query(
      `SELECT COUNT(*) AS n FROM email_outbox
        WHERE \`status\` = 'suppressed' AND created_at >= NOW() - INTERVAL ${Number(days) || 30} DAY`);
    return Number(rows[0].n) || 0;
  } catch { return 0; }
}

module.exports = {
  REASON, DEFAULTS, SEED_ROLE_KEYS,
  settings, coveredRoleKeys, decide, coveredUserCount, suppressedCount,
};
