#!/usr/bin/env node
/* DOES THE REPORTING API ANSWER? — a read-only check somebody can run from
 * anywhere, including from outside the studio's network.
 *
 * WHY THIS EXISTS. The API's off-state and a bad key and a stripped header all
 * look the same from outside: 404 for the first, an identical 401 for the
 * other two, deliberately, so that nothing reveals which. That is right for a
 * stranger and unhelpful for the person who owns the key. This walks the three
 * things in order and says which one actually failed.
 *
 *   node scripts/api-selftest.js
 *
 * THE KEY COMES FROM THE ENVIRONMENT AND NOWHERE ELSE:
 *
 *   FORGE_API_URL   the site's base URL, e.g. https://forge.example.com
 *   FORGE_API_KEY   the key, as issued
 *
 * NOT FROM AN ARGUMENT, because a command line is in the shell history, in
 * `ps` output while it runs, and in a CI log afterwards. Not from a file in
 * the repository, because a key in a working tree gets committed eventually.
 * And it is NEVER PRINTED — not in full, not as a prefix, not as a length.
 * Everything this prints could be pasted into a public issue.
 */
const BASE = String(process.env.FORGE_API_URL || '').replace(/\/+$/, '');
const KEY = process.env.FORGE_API_KEY || '';
/* Which header to send. Either works; this lets somebody on a host that
   strips Authorization check the other one without editing the script. */
const HEADER = String(process.env.FORGE_API_HEADER || 'authorization').toLowerCase();

if (!BASE || !KEY) {
  console.error('Set FORGE_API_URL and FORGE_API_KEY in the environment.');
  console.error('');
  console.error('  FORGE_API_URL=https://forge.example.com \\');
  console.error('  FORGE_API_KEY=<your-key> node scripts/api-selftest.js');
  process.exit(2);
}

const headers = HEADER === 'x-api-key'
  ? { 'X-API-Key': KEY }
  : { Authorization: `Bearer ${KEY}` };

let failures = 0;
const pass = (label, detail) => console.log(`PASS  ${label}${detail ? ` — ${detail}` : ''}`);
const fail = (label, detail) => { failures += 1; console.log(`FAIL  ${label} — ${detail}`); };

async function get(path) {
  const started = Date.now();
  try {
    const res = await fetch(`${BASE}${path}`, { headers });
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    return { status: res.status, body, ms: Date.now() - started };
  } catch (err) {
    /* A NETWORK FAILURE IS NOT A STATUS CODE, and saying "FAIL 0" would be a
       lie about what happened. */
    return { status: 0, body: null, ms: Date.now() - started, error: err.message };
  }
}

/* WHAT A STATUS ACTUALLY MEANS HERE, in the words somebody needs. The API's
   own bodies are deliberately uninformative about which of several causes
   applied; this says what to check, which is the whole point of the script. */
function explain(status, body) {
  const code = body && body.code;
  if (status === 0) return 'could not reach the server at all — check the URL and that the site is up';
  if (status === 404 && code === 'not_found' && !(body && body.hint)) {
    return 'the Reporting API is SWITCHED OFF for this studio, or this is not a Forge site. '
      + 'Settings -> Reporting API -> "Enable the Reporting API". Every path answers this '
      + 'while it is off, including ones that exist';
  }
  if (status === 401) {
    return 'the key was not accepted. It may be revoked, expired, superseded by a rotation, '
      + `or this address may not be on its IP allowlist — the API does not say which, by design. `
      + `If the site is behind a host that strips the Authorization header, try `
      + `FORGE_API_HEADER=x-api-key`;
  }
  if (status === 403) return `this key has no scope for that dataset (${code || 'forbidden'})`;
  if (status === 429) return `rate limited (${code || 'too many requests'}) — wait and retry`;
  if (status === 405) return 'only GET is allowed on this API';
  return `unexpected status${code ? ` (${code})` : ''}`;
}

(async () => {
  console.log(`Forge Reporting API self-test — ${BASE}`);
  console.log(`Sending the key in: ${HEADER === 'x-api-key' ? 'X-API-Key' : 'Authorization: Bearer'}`);
  console.log('');

  /* 1. THE ROOT. Checked first because its answer distinguishes "switched off"
        from "key refused" from "working", which the other two cannot. */
  const root = await get('/api/v1');
  if (root.status === 200 && root.body && Array.isArray(root.body.endpoints)) {
    pass('GET /api/v1', `200 in ${root.ms}ms — ${root.body.endpoints.length} endpoints, `
      + `client "${root.body.client && root.body.client.name}"`);
  } else {
    fail('GET /api/v1', `${root.status || 'no response'} — ${explain(root.status, root.body)}`);
  }

  /* 2. PING. */
  const ping = await get('/api/v1/ping');
  if (ping.status === 200 && ping.body && ping.body.ok === true) {
    const left = ping.body.rate_limit && ping.body.rate_limit.remaining;
    pass('GET /api/v1/ping', `200 in ${ping.ms}ms — server time ${ping.body.time}`
      + (left === undefined ? '' : `, ${left} calls left this minute`));
    if (ping.body.using_previous_token) {
      console.log('WARN  this key is the PREVIOUS token of a rotated client — it will stop '
        + 'working when the grace window closes');
    }
  } else {
    fail('GET /api/v1/ping', `${ping.status || 'no response'} — ${explain(ping.status, ping.body)}`);
  }

  /* 3. ONE DATA ENDPOINT, chosen from what the root said this key may call —
        rather than a name guessed here, which would fail for a key scoped to
        anything else and report the wrong thing. */
  const dataset = root.status === 200 && root.body
    ? (root.body.endpoints || []).find((e) => e.scope)
    : null;
  if (!dataset) {
    fail('one data endpoint', root.status === 200
      ? 'this key has no dataset scopes at all, so there is nothing to read'
      : 'skipped: the root did not answer, so there is no list to choose from');
  } else {
    const path = `${dataset.path.replace(/^\/api\/v1/, '/api/v1')}?limit=1`;
    const data = await get(path);
    if (data.status === 200 && data.body && Array.isArray(data.body.data)) {
      pass(`GET ${dataset.path}`, `200 in ${data.ms}ms — ${data.body.data.length} row(s), `
        + `schema_version ${data.body.schema_version}`);
    } else {
      fail(`GET ${dataset.path}`,
        `${data.status || 'no response'} — ${explain(data.status, data.body)}`);
    }
  }

  console.log('');
  console.log(failures ? `${failures} check(s) failed.` : 'All checks passed.');
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error(`FAILED: ${err.message}`);
  process.exit(1);
});
