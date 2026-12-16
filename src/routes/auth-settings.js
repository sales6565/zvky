/* THE SIGN-IN SETTINGS (Prompt 88).
 *
 * One route, one key, and the audit entry names every switch rather than only
 * the one that moved — see auth-settings.summarise() for why.
 */
const { asyncRouter } = require('../async-router');
const db = require('../db');
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const settings = require('../auth-settings');

const router = asyncRouter();
router.use(authenticate);

router.get('/', requireSuperAdmin('settings.auth'), async (req, res) => {
  res.json({ settings: settings.current(), limits: settings.LIMITS });
});

router.put('/', requireSuperAdmin('settings.auth'), async (req, res) => {
  const before = settings.current();
  const verdict = settings.validate(req.body || {});
  if (!verdict.ok) return res.status(400).json({ problems: verdict.problems });

  const after = await settings.save(db, verdict.columns, req.user.id);

  /* NOTHING MOVED, NOTHING LOGGED. A form posting the values it already has —
     which is what every save from this screen does for the switches nobody
     touched — should not fill the Activity Log with entries saying so. */
  const b = settings.summarise(before);
  const a = settings.summarise(after);
  if (b !== a) {
    req.activity({
      module: 'settings', action: 'settings.auth_updated',
      entityType: 'setting', entityId: 'auth_settings', entityLabel: 'Sign-in',
      summary: `Changed the sign-in settings: ${b} → ${a}`,
    });
  }

  res.json({ settings: after, limits: settings.LIMITS });
});

module.exports = router;
