#!/usr/bin/env node
/* WHICH ROUTE IS BEHIND WHICH KEY? — the access matrix (Prompt 93, Job 2).
 *
 * ===========================================================================
 * WHAT IT IS FOR. "Who can do what" is answered in this application by a
 * permission key on a route, a tier check, a scope check inside a handler, or
 * by nothing at all — and which of those applies to any given route is not
 * visible from any one place. This walks the Express router that the server
 * actually built and prints one row per route: the method, the path, the guard
 * it carries, and whether anything downstream narrows it to rows the caller
 * may see.
 *
 *     node scripts/audit-access.js                 a table, grouped
 *     node scripts/audit-access.js --csv           the matrix, for a spreadsheet
 *     node scripts/audit-access.js --unguarded     only the rows with no key
 *
 * ===========================================================================
 * READ ONLY, AND FROM THE SOURCE RATHER THAN FROM A RUNNING SERVER — which is
 * a departure from the obvious approach and the reason is worth stating.
 *
 * Walking Express's own router is the faithful way to ask what is mounted, and
 * it was written that way first. But src/server.js calls start() at module
 * scope with no require.main guard, so REQUIRING it binds a port, runs the
 * migration and starts every sweep: the pause sweep, the leave sweep, the
 * timesheet materialiser, the email outbox, the backup scheduler. An audit that
 * writes to the database is not an audit. (That there is no guard is itself a
 * finding, and it is in the report.)
 *
 * So this reads the mounts out of src/server.js and the route declarations out
 * of src/routes/*.js, and cross-checks that every mount it found has a file
 * behind it. What that cannot see is a route mounted by some means other than
 * `app.use('/path', routerVariable)` — the summary says how many mounts were
 * resolved so the gap, if any, is visible rather than silent.
 *
 * A row marked `handler` carries no router-level guard and decides inside the
 * handler instead, which is legitimate (most of the asset routes do it, because
 * the answer depends on the row) and is also where an unguarded route would
 * hide. Those rows are the ones worth reading.
 */
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const asCsv = process.argv.includes('--csv');
const onlyUnguarded = process.argv.includes('--unguarded');

/* ---------------------------------------------------------------------------
 * 1. WHAT THE SERVER MOUNTED, from the router it built.
 */
function mountedRoutes() {
  const text = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  const names = new Map();
  for (const m of text.matchAll(/const\s+(\w+)\s*=\s*require\('\.\/routes\/([\w-]+)'\)/g)) {
    names.set(m[1], `${m[2]}.js`);
  }
  const mounts = [];
  const unresolved = [];
  for (const m of text.matchAll(/app\.use\(\s*'([^']+)'\s*,\s*([^)]+)\)/g)) {
    const last = m[2].split(',').map((x) => x.trim()).filter(Boolean).pop();
    const file = names.get(last);
    if (file) mounts.push({ base: m[1], file });
    else unresolved.push(`${m[1]}  ${m[2].trim().slice(0, 60)}`);
  }

  const out = [];
  for (const { base, file } of mounts) {
    const src = fs.readFileSync(path.join(ROOT, 'src/routes', file), 'utf8');
    for (const m of src.matchAll(
      /router\.(get|post|put|patch|delete)\(\s*(['"`])([^'"`]*)\2/g)) {
      const sub = m[3] === '/' ? '' : m[3];
      out.push({ method: m[1].toUpperCase(), path: base + sub, file });
    }
  }
  return { routes: out, mounts, unresolved };
}

/* ---------------------------------------------------------------------------
 * 2. WHICH KEY EACH ROUTE NAMES, from the source that mounts it.
 */
function keysFromSource() {
  const found = new Map();                       // "METHOD /sub/path" -> guard
  const fileGuards = new Map();                  // file -> router.use guards
  const mounts = mountsFromServer();

  const unmounted = [];
  for (const file of routeFiles()) {
    const text = fs.readFileSync(path.join(ROOT, 'src/routes', file), 'utf8');
    /* A FILE WHOSE MOUNT THIS COULD NOT RESOLVE IS SKIPPED, NOT GIVEN AN EMPTY
       BASE — and the difference was a wrong answer on the report's most
       alarming line.
       
       src/routes/integration.js is mounted with extra middleware
       (`app.use('/api/integration', integrationBody.capture, ..., routes)`), so
       the strict mount regex did not resolve it; its base became '' and its own
       `GET /clients` overwrote the real `GET /clients` from clients.js. The
       matrix then reported the studio's client list as reachable with no
       sign-in and no key, when it carries authenticate and client.view. Skipped
       and counted instead, so an unresolved mount shows up as a gap in the
       coverage rather than as a false accusation. */
    const base = mounts.get(file);
    if (base === undefined) { unmounted.push(file); continue; }

    /* router.use(...) guards, which apply to every route in the file. */
    const used = [];
    for (const m of text.matchAll(/router\.use\(\s*(requireSuperAdmin|requirePermission|authenticate)\(?\s*([^)\n]*)\)?/g)) {
      used.push(guardText(m[1], m[2], text));
    }
    for (const m of text.matchAll(/router\.use\(\s*(\w+)\s*\)/g)) {
      if (['authenticate', 'requireAuth'].includes(m[1])) used.push('authenticate');
    }
    fileGuards.set(file, used);

    for (const m of text.matchAll(
      /router\.(get|post|put|patch|delete)\(\s*(['"`])([^'"`]*)\2\s*,?\s*([^\n]*)/g)) {
      const method = m[1].toUpperCase();
      const sub = m[3] === '/' ? '' : m[3];
      const rest = m[4] || '';
      const guards = [...used];
      const g = rest.match(/(requirePermission|requireSuperAdmin)\(\s*([^)]*)\)/);
      if (g) guards.push(guardText(g[1], g[2], text));
      else if (/requireRole\(/.test(rest)) guards.push('tier:' + (rest.match(/requireRole\(\s*([^)]*)\)/) || [])[1]);
      else {
        /* A NAMED MIDDLEWARE THIS SCRIPT DOES NOT KNOW. src/routes/reference.js
           guards its writes with requireCollectionPermission, which decides the
           key from the collection in the path — perfectly sound, and invisible
           to a scan looking only for the two standard factories. Reported by
           NAME rather than folded into "handler", because the difference
           between "a middleware I did not recognise" and "nothing at all" is
           the whole point of this column. */
        /* EVERY BARE IDENTIFIER BETWEEN THE PATH AND THE HANDLER, including the
           FIRST one — which an earlier version missed, because it required a
           comma on both sides and the first middleware has only the path's
           comma behind it. The cost of that was a summary claiming twenty-six
           routes had no sign-in when fifteen of them pass `authenticate`
           inline. A headline like that, wrong, is worse than no audit. */
        for (const mw of String(rest).matchAll(/(^|,)\s*([A-Za-z_$][\w$]*)\s*(?=,)/g)) {
          const name = mw[2];
          if (['async', 'function', 'req', 'res', 'next'].includes(name)) continue;
          guards.push(name === 'authenticate' ? 'authenticate' : `mw:${name}`);
        }
      }
      found.set(`${method} ${base}${sub}`, { guards, file });
    }
  }
  return { found, fileGuards, unmounted };
}

/* `requirePermission(PERMISSION)` names a constant; resolve it to the string
   the constant holds, in the same file, or report the identifier. */
function guardText(kind, arg, text) {
  let key = String(arg || '').trim().replace(/^['"`]|['"`]$/g, '');
  if (key && /^[A-Z_][A-Z0-9_]*$/.test(key)) {
    const c = text.match(new RegExp(`const\\s+${key}\\s*=\\s*['"\`]([^'"\`]+)`));
    if (c) key = c[1];
  }
  if (kind === 'requireSuperAdmin') return key ? `super_admin|${key}` : 'super_admin';
  if (kind === 'authenticate') return 'authenticate';
  return key || '?';
}

/* Every .js under src/, at any depth. */
function srcFiles(dir = path.join(ROOT, 'src')) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...srcFiles(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function routeFiles() {
  return fs.readdirSync(path.join(ROOT, 'src/routes')).filter((f) => f.endsWith('.js'));
}

/* Where each route file is mounted, read from src/server.js. */
function mountsFromServer() {
  const text = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  const names = new Map();
  for (const m of text.matchAll(/const\s+(\w+)\s*=\s*require\('\.\/routes\/([\w-]+)'\)/g)) {
    names.set(m[1], `${m[2]}.js`);
  }
  const out = new Map();
  for (const m of text.matchAll(/app\.use\(\s*'([^']+)'\s*,\s*(\w+)\s*\)/g)) {
    const file = names.get(m[2]);
    if (file) out.set(file, m[1].replace(/^\/api/, ''));
  }
  return out;
}

/* ---------------------------------------------------------------------------
 * 3. DOES ANYTHING NARROW IT TO ROWS THE CALLER MAY SEE?
 *
 * A permission says what somebody may DO; it never says how much of the studio
 * they may do it to. This looks for the named functions that answer the second
 * question, inside the file that mounts the route.
 */
const SCOPE_MARKERS = [
  'visibleProjects', 'assetVisibleTo', 'readableUserIds', 'projectTeamIdsFor',
  'seesWholeProject', 'mayAdministerUser', 'canEditProject', 'scopeFor',
  'req.user.id', 'ownsAsset', 'isProjectLead',
];
function scopeOf(file) {
  const text = fs.readFileSync(path.join(ROOT, 'src/routes', file), 'utf8');
  return SCOPE_MARKERS.filter((m) => text.includes(m));
}

/* ------------------------------------------------------------------------- */
function main() {
  const { routes: mounted, mounts, unresolved } = mountedRoutes();
  const { found, unmounted } = keysFromSource();
  const scopeCache = new Map();

  const rows = mounted.map((r) => {
    const hit = found.get(`${r.method} ${r.path.replace(/^\/api/, '')}`);
    const guards = hit ? hit.guards : [];
    const file = hit ? hit.file : r.file;
    if (file && !scopeCache.has(file)) scopeCache.set(file, scopeOf(file));
    const authed = guards.includes('authenticate');
    const keys = guards.filter((g) => g !== 'authenticate');
    return {
      method: r.method,
      path: r.path,
      file,
      guard: keys.length ? keys.join(' + ') : (file ? 'handler' : '?'),
      authenticated: authed ? 'yes' : (file ? 'no' : '?'),
      /* FILE-LEVEL, NOT ROUTE-LEVEL, and the column says so in the header: it
         reports which scope-narrowing functions appear anywhere in the file
         that mounts the route. It answers "does this file think about reach at
         all", which is a useful thing to sort by and is NOT a statement that
         this particular route is scoped. */
      scope: (scopeCache.get(file) || []).slice(0, 3).join(' ') || '',
    };
  }).sort((a, b) => (a.path === b.path ? a.method.localeCompare(b.method)
    : a.path.localeCompare(b.path)));

  /* --unguarded means the rows that no middleware stops: no sign-in, no key.
     The ones that are signed in and decide inside the handler are a different
     and much longer list, and lumping them together is how the short list that
     matters gets lost in it. */
  const shown = onlyUnguarded
    ? rows.filter((r) => (r.guard === 'handler' && r.authenticated !== 'yes') || r.guard === '?')
    : rows;

  if (asCsv) {
    console.log('method,path,file,guard,authenticated,scope_markers_in_file');
    for (const r of shown) {
      console.log([r.method, r.path, r.file, r.guard, r.authenticated, r.scope]
        .map((x) => `"${String(x).replace(/"/g, '""')}"`).join(','));
    }
    return;
  }

  console.log(`\nACCESS MATRIX  ${rows.length} routes across ${mounts.length} mounted routers`);
  if (unmounted.length) {
    console.log(`  ${unmounted.length} route file(s) whose mount could not be read, so their`
      + ` keys are not in this matrix: ${unmounted.join(', ')}`);
  }
  if (unresolved.length) {
    console.log(`  ${unresolved.length} app.use mount(s) could not be resolved to a route file:`);
    for (const u of unresolved) console.log(`      ${u}`);
  }
  console.log('='.repeat(100));
  for (const r of shown) {
    console.log(`  ${r.method.padEnd(7)}${r.path.padEnd(44)}${r.guard.padEnd(30)}${r.scope}`);
  }

  const byGuard = new Map();
  for (const r of rows) {
    const kind = r.guard === '?' ? 'not matched to a source route'
      : r.guard.startsWith('mw:') ? 'a route-specific middleware'
        : r.guard.startsWith('super_admin') ? 'Super Admin (or an explicit grant)'
          : r.guard !== 'handler' ? 'a permission key'
            : (r.authenticated === 'yes'
              ? 'signed in, then decided in the handler'
              : 'NO SIGN-IN AND NO KEY \u2014 read these');
    byGuard.set(kind, (byGuard.get(kind) || 0) + 1);
  }
  console.log(`\nSUMMARY`);
  console.log('='.repeat(100));
  for (const [kind, n] of [...byGuard.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(n).padStart(4)}  ${kind}`);
  }

  /* KEYS IN THE CATALOGUE THAT NO ROUTE NAMES. Not a fault on its own \u2014 a key
     can be enforced inside a handler through can(), or govern a page control
     only \u2014 but it is the list worth reading for a key that governs nothing. */
  const catalog = require(path.join(ROOT, 'src/permission-catalog.js'));
  /* THE WHOLE OF src/, NOT ONLY THE ROUTE FILES. The first version of this
     scan read src/routes and server.js, and reported asset.edit, asset.delete,
     asset.assign and four more as "named only on the page" — every one of them
     enforced in src/permissions.js, which it was not reading. A matrix that
     overstates what it found is worse than no matrix, so it walks the tree. */
  const srcText = srcFiles().map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const pageText = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const serverOnly = [];
  const pageOnly = [];
  const neither = [];
  for (const key of catalog.KEYS) {
    const onServer = srcText.includes(`'${key}'`) || srcText.includes(`"${key}"`);
    const onPage = pageText.includes(`'${key}'`) || pageText.includes(`"${key}"`);
    if (!onServer && !onPage) neither.push(key);
    else if (!onServer) pageOnly.push(key);
    else if (!onPage) serverOnly.push(key);
  }
  console.log(`\n  catalogue keys: ${catalog.KEYS.length}`);
  console.log(`  named in neither the routes nor the page: ${neither.length}`);
  for (const k of neither) console.log(`      ${k}`);
  console.log(`  named only on the page (no route mentions them): ${pageOnly.length}`);
  for (const k of pageOnly) console.log(`      ${k}`);
  console.log(`  named only on the server (no page control): ${serverOnly.length}`);
  for (const k of serverOnly) console.log(`      ${k}`);
  console.log('');
}

main();
