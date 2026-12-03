const { asyncRouter } = require('../async-router');
const { authenticate, requirePermission } = require('../middleware/auth');
const emailOutbox = require('../email-outbox');
const transport = require('../email-transport');
const gmail = require('../gmail-transport');
const branding = require('../branding');
const db = require('../db');

const router = asyncRouter();

/* IS THE STUDIO'S EMAIL GOING OUT, and a button to find out for certain.
 *
 * GATED ON settings.email_delivery, with requirePermission and not on a tier —
 * see the catalogue entry for why it is its own key rather than part of
 * settings.email_config.
 *
 * NOTHING HERE RETURNS A SECRET. Not the client secret, not the refresh token,
 * not the SMTP password, not a bearer token, and not a message body. What a
 * missing credential produces is its VARIABLE NAME: "GMAIL_REFRESH_TOKEN is not
 * set" is what somebody needs; the value would be a credential in a JSON
 * response, which is a credential in a browser's network tab and in whatever
 * logs it. A test asserts that the response matches no secret this server holds.
 */
router.use(authenticate);
router.use(requirePermission('settings.email_delivery'));

// GET /api/email-delivery — the whole status panel, in one call.
router.get('/', async (req, res) => {
  const stats = await emailOutbox.stats(db);
  const connection = await transport.checkConnection();
  const chosen = transport.chosen();
  const settings = chosen === 'gmail_api' ? gmail.settings() : null;

  res.json({
    transport: chosen,
    /* MASTER ENABLE. The existing email_config.enabled row, which already gates
       every notification — read, not re-invented: a second switch would be a
       second thing to forget. */
    enabled: require('../email-config').current().enabled === true,
    sender: settings
      /* READ-ONLY, FROM CONFIGURATION, as the brief asks. An address editable
         here would be a lie: Gmail rewrites any From that is not the
         authenticated mailbox, so the only honest value is the one the refresh
         token belongs to. */
      ? { address: settings.from || null, name: settings.fromName || null,
          replyTo: settings.replyTo || null }
      : null,
    connection: {
      state: connection.state,
      ok: connection.ok === true,
      assumed: connection.assumed === true,
      /* The names of what is unset — never the values. */
      missing: connection.missing || [],
      /* The transport's own sentence when it has one. gmail-transport.js masks
         the credential inside it before it ever reaches here. */
      error: connection.error || stats.reason || null,
    },
    queue: {
      pending: stats.pending,
      failedLast24h: stats.failedLast24h,
      sentToday: stats.sentToday,
      dailyCap: stats.dailyCap,
      perMinute: stats.perMinute,
      /* The 80% line, so the screen can colour it rather than compute it. */
      warnAt: Math.floor(stats.dailyCap * emailOutbox.warnAt()),
      lastSuccessAt: stats.lastSuccessAt,
      healthy: stats.healthy,
      pausedSince: stats.unhealthySince,
    },
    scope: gmail.SCOPE,
    authorizeCommand: 'node scripts/gmail-authorize.js',
    /* PEOPLE WHO NEVER RECEIVE EMAIL, on the same payload the rest of the
       screen is drawn from, so the block cannot show a different answer from
       the one the chokepoint is using. */
    suppression: await suppressionPanel(),
  });
});

/* THE SUPPRESSION BLOCK'S DATA.
 *
 * COVERAGE IS COMPUTED, NOT STORED. The read-only list under the switch is
 * derived from the same coveredRoleKeys() the send path calls, so a studio
 * that adds a third Leadership designation sees it appear here without
 * anybody editing a list. A hand-maintained copy would be a second answer to
 * "who is covered", and the screen is precisely where a second answer would
 * be believed.
 */
async function suppressionPanel() {
  const suppression = require('../email-suppression');
  const roles = require('../roles');
  const reporting = require('../reporting');

  const config = await suppression.settings(db);
  const covered = await suppression.coveredRoleKeys(db);

  /* Every designation, with its id, so the multi-select can store ids and the
     screen can still show names. Inactive ones included: a designation can be
     retired while people still hold it, and their mail is still covered. */
  const all = roles.entries({ includeInactive: true })
    .map((r) => ({
      id: r.id || null,
      key: r.key,
      label: r.label,
      tier: r.tier,
      isActive: r.isActive !== false,
      topOfHierarchy: reporting.isTopOfHierarchy(r.key),
      covered: covered.has(r.key),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));

  return {
    topOfHierarchy: config.topOfHierarchy,
    roleIds: config.roleIds,
    updatedAt: config.updatedAt,
    updatedBy: config.updatedBy,
    roles: all,
    /* What the switch covers on its own, named, so the owner sees exactly who
       the words "top of hierarchy" mean on THIS studio's data. */
    topRoles: all.filter((r) => r.topOfHierarchy).map((r) => ({ key: r.key, label: r.label })),
    coveredUsers: await suppression.coveredUserCount(db),
    suppressedLast30Days: await suppression.suppressedCount(db, { days: 30 }),
    /* SUPER ADMIN IS NOT TOP OF HIERARCHY, and the screen says so rather than
       leaving somebody to discover it. See src/email-suppression.js. */
    note: 'Super Admin is not part of the top of the hierarchy — it is the account that runs the '
      + 'application, not a seat on the org chart. Add it to the list below if it should be quiet too.',
  };
}

/* PUT /api/email-delivery/suppression — the switch and the list.
 *
 * The same key as the rest of this screen. Audit-logged with the old and new
 * values, because who may receive email is the kind of setting whose change
 * somebody will want to explain later.
 */
router.put('/suppression', async (req, res) => {
  const suppression = require('../email-suppression');
  const body = req.body || {};
  const before = await suppression.settings(db);

  let topOfHierarchy = before.topOfHierarchy;
  if (body.topOfHierarchy !== undefined) topOfHierarchy = Boolean(body.topOfHierarchy);

  let roleIds = before.roleIds;
  if (body.roleIds !== undefined) {
    if (!Array.isArray(body.roleIds)) {
      req.activitySkip();
      return res.status(400).json({ error: 'Send the designations as a list.', field: 'roleIds' });
    }
    const wanted = [...new Set(body.roleIds.map((v) => String(v || '').trim()).filter(Boolean))];
    /* EVERY ID MUST BE A REAL DESIGNATION. An id that is not one is a mistake
       worth naming rather than a row worth writing — the foreign key would
       refuse it anyway, with a database error nobody can read. */
    if (wanted.length) {
      const { rows } = await db.query('SELECT id FROM roles WHERE id IN ($1)', [wanted]);
      const known = new Set(rows.map((r) => r.id));
      const unknown = wanted.filter((id) => !known.has(id));
      if (unknown.length) {
        req.activitySkip();
        return res.status(400).json({
          error: `${unknown.length} of those designations no longer exist. Reload the page and try again.`,
          field: 'roleIds',
        });
      }
    }
    roleIds = wanted;
  }

  const sameSwitch = topOfHierarchy === before.topOfHierarchy;
  const sameList = before.roleIds.length === roleIds.length
    && before.roleIds.every((id) => roleIds.includes(id));
  if (sameSwitch && sameList) {
    req.activitySkip();
    return res.json({ ok: true, suppression: await suppressionPanel(), summary: 'Nothing changed.' });
  }

  await db.query(
    `INSERT INTO email_suppression (id, top_of_hierarchy, updated_by) VALUES (1, $1, $2)
     ON DUPLICATE KEY UPDATE top_of_hierarchy = VALUES(top_of_hierarchy),
                             updated_by = VALUES(updated_by)`,
    [topOfHierarchy ? 1 : 0, req.user.email || req.user.name || null]);

  if (!sameList) {
    await db.query('DELETE FROM email_suppression_roles');
    for (const id of roleIds) {
      await db.query(
        'INSERT IGNORE INTO email_suppression_roles (role_id, added_by) VALUES ($1, $2)',
        [id, req.user.email || req.user.name || null]);
    }
  }

  /* THE AUDIT ENTRY NAMES DESIGNATIONS, NOT IDS. An id in an activity log is a
     line nobody can read a year later. */
  const nameOf = async (ids) => {
    if (!ids.length) return 'none';
    const { rows } = await db.query('SELECT label FROM roles WHERE id IN ($1) ORDER BY label', [ids]);
    return rows.map((r) => r.label).join(', ') || 'none';
  };
  req.activity({
    module: 'settings',
    action: 'email.suppression',
    entityType: 'email_suppression',
    entityId: 'suppression',
    entityLabel: 'People who never receive email',
    summary: `${req.user.name} changed who never receives email`,
    changes: {
      ...(sameSwitch ? {} : { topOfHierarchyRule: {
        from: before.topOfHierarchy ? 'on' : 'off', to: topOfHierarchy ? 'on' : 'off' } }),
      ...(sameList ? {} : { designations: {
        from: await nameOf(before.roleIds), to: await nameOf(roleIds) } }),
    },
  });

  res.json({ ok: true, suppression: await suppressionPanel(), summary: 'Saved.' });
});

/* POST /api/email-delivery/test — send one message, to the caller's own address.
 *
 * TO THEMSELVES AND NOWHERE ELSE. A test button that takes a recipient is a
 * button that sends mail from the studio's address to an address of the
 * presser's choosing, which is a small open relay. req.user.email is what the
 * server resolved for this session, so there is nothing to validate and nothing
 * to abuse.
 *
 * SENT DIRECTLY RATHER THAN QUEUED, deliberately: the person is standing in
 * front of the screen waiting to know whether it works, and a queued message
 * would answer "accepted" and tell them nothing. The real result, or the real
 * error, is what comes back.
 */
router.post('/test', async (req, res) => {
  const to = req.user && req.user.email;
  if (!to) return res.status(400).json({ error: 'Your account has no email address to send to.' });

  /* THE ONE PATH THAT DOES NOT GO THROUGH THE OUTBOX STILL GOES THROUGH THE
   * RULE, and this is exactly the kind of place a rule written per feature
   * would have leaked.
   *
   * This route sends directly rather than queueing, deliberately — see the
   * note above — so neither of src/email-outbox.js's two chokepoints sees it.
   * The decision is therefore asked here, by hand, from the same module.
   * tests/email-suppression.test.js greps for any other direct transport call
   * so the next one cannot be added quietly.
   *
   * IT IS NOT SILENT HERE, UNLIKE EVERYWHERE ELSE. Suppression is invisible to
   * the person being suppressed, but this is somebody pressing a button and
   * waiting to find out whether email works. Telling them "sent" when nothing
   * was sent would be a lie, and leaving them to wonder why no message arrived
   * would waste an afternoon. So this one says plainly what happened. */
  const verdict = await require('../email-suppression').decide(db, {
    userId: req.user.id, email: to });
  if (verdict.suppressed) {
    req.activitySkip();
    return res.status(409).json({
      error: 'Your own designation is on the list of people who never receive email, so this test '
        + 'would go nowhere. Settings → Email → People who never receive email says who is covered. '
        + 'Ask somebody not on that list to run the test.',
      code: 'recipient_suppressed',
    });
  }

  const app = (() => { try { return branding.current().appName || 'ZVKY FORGE'; }
    catch { return 'ZVKY FORGE'; } })();
  const when = new Date().toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });

  const result = await transport.send(db, {
    to,
    subject: `${app}: test email`,
    text: `This is a test from ${app}, sent at ${when}.\n\n`
      + 'If you are reading it, the studio\'s email is working.',
    html: `<p>This is a test from <b>${emailOutbox.escapeHtml(app)}</b>, sent at `
      + `${emailOutbox.escapeHtml(when)}.</p><p>If you are reading it, the studio's email is working.</p>`,
  });

  if (result.ok) {
    await emailOutbox.markHealthy(db).catch(() => {});
    req.activity({
      module: 'settings',
      action: 'email.test',
      entityType: 'email',
      entityLabel: 'Test email',
      summary: `Sent a test email to themselves through the ${result.transport} transport`,
    });
    return res.json({ ok: true, to, transport: result.transport,
      summary: `Sent to ${to}. It should arrive in a moment.` });
  }

  /* THE REAL ERROR, not a tidy one. "Check your settings" is what makes a
     support thread take three days; Google's own sentence is what makes it take
     five minutes. The transport has already masked the credential inside it. */
  if (result.kind === 'reauthorise') await emailOutbox.markUnhealthy(db, result.error).catch(() => {});
  req.activity({
    module: 'settings',
    action: 'email.test',
    entityType: 'email',
    entityLabel: 'Test email',
    summary: `A test email failed (${result.kind || 'error'})`,
  });
  return res.status(result.kind === 'unconfigured' ? 409 : 502).json({
    error: result.error || 'The message could not be sent.',
    kind: result.kind || 'temporary',
    transport: result.transport,
  });
});

/* POST /api/email-delivery/resume — try the connection again now.
 *
 * The queue probes once per pass on its own, so this is only ever impatience
 * after re-authorising — which is a perfectly good reason to have a button. It
 * does not clear the flag by itself: it asks the transport, and only a working
 * answer resumes sending. A button that could mark a dead connection healthy
 * would just empty the queue into failures. */
router.post('/resume', async (req, res) => {
  const probe = await transport.checkConnection();
  if (!probe.ok) {
    return res.status(502).json({
      error: probe.error || 'The connection is still not working.',
      state: probe.state,
    });
  }
  const was = await emailOutbox.markHealthy(db);
  const out = await emailOutbox.drain(db);
  req.activity({
    module: 'settings',
    action: 'email.resume',
    entityType: 'email',
    entityLabel: 'Email sending',
    summary: was ? 'Resumed email sending after a connection failure' : 'Checked the email connection',
  });
  res.json({ ok: true, resumed: was, sent: out.sent, pending: (await emailOutbox.stats(db)).pending });
});

module.exports = router;
