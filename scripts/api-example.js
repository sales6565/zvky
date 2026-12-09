#!/usr/bin/env node
/* PULLING A DATASET OUT OF FORGE, as a worked example.
 *
 * ===========================================================================
 * WHAT TO DO WITH THIS. Copy it, point it at your own deployment, and build
 * from it. It does the three things a real puller has to do and that a
 * one-liner with curl does not:
 *
 *   1. PAGES THROUGH EVERY ROW with the cursor. A report built on one page of
 *      500 rows is a report that quietly stops being complete the day the
 *      studio has 501 — and nothing about it looks wrong.
 *   2. READS THE TOKEN FROM THE ENVIRONMENT, never from a file in the repo and
 *      never from a command-line argument. An argument is visible to every
 *      other process on the machine in `ps` and is kept in shell history.
 *   3. BACKS OFF when told to. A 429 carries RateLimit-Reset; honouring it is
 *      the difference between a puller and a nuisance.
 *
 * ===========================================================================
 * THERE IS NO TOKEN IN THIS FILE, and there must never be one. It reads
 * FORGE_API_TOKEN from the environment and refuses to run without it:
 *
 *   export FORGE_API_URL=https://forge.example.com
 *   export FORGE_API_TOKEN=frg_rpt_...
 *   node scripts/api-example.js assets
 *   node scripts/api-example.js timesheet_entries --from 2026-01-01 --to 2026-01-31
 *   node scripts/api-example.js assets --updated-since 2026-01-01T00:00:00Z
 *
 * It prints counts and a sample row rather than the whole pull, because the
 * point of running it is to find out whether the connection works and what the
 * shape is — not to put the studio's data on a terminal.
 */
'use strict';

const BASE = (process.env.FORGE_API_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.FORGE_API_TOKEN || '';

/* WHAT A PAGE IS ASKED FOR. A thousand is a reasonable compromise: large
   enough that a studio-sized dataset is a handful of requests, small enough
   that one slow page does not hit the server's statement timeout. */
const PAGE_SIZE = 1000;

function usage(message) {
  if (message) console.error(`\n${message}`);
  console.error(`
Usage: node scripts/api-example.js <dataset> [options]

  --from YYYY-MM-DD          earliest date, inclusive (studio timezone)
  --to YYYY-MM-DD            latest date, inclusive
  --updated-since <iso>      only rows changed since this UTC timestamp
  --<filter> <value>         any filter the dataset declares

Environment:
  FORGE_API_URL     https://your-forge-host
  FORGE_API_TOKEN   the client's token (never pass it as an argument)

Try "ping" as the dataset to check the token without reading any data.
`);
  process.exit(message ? 1 : 0);
}

function parseArgs(argv) {
  const [dataset, ...rest] = argv;
  if (!dataset || dataset === '--help' || dataset === '-h') usage();
  const query = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith('--')) usage(`Did not expect "${arg}".`);
    const key = arg.slice(2).replace(/-/g, '_');
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) usage(`"${arg}" needs a value.`);
    query[key] = value;
    i += 1;
  }
  return { dataset, query };
}

async function get(path, query = {}) {
  const url = new URL(`${BASE}/api/v1/${path}`);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, value);
  }
  const res = await fetch(url, {
    /* THE HEADER, AND ONLY THE HEADER. The API refuses a token in the query
       string, which is the right refusal and not something to work around. */
    headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/json' },
  });

  if (res.status === 429) {
    /* BACK OFF FOR AS LONG AS IT SAYS, then try the same page again. A retry
       without the wait is how a rate limit turns into a loop. */
    const wait = Number(res.headers.get('retry-after') || res.headers.get('ratelimit-reset') || 5);
    console.error(`  rate limited; waiting ${wait}s`);
    await new Promise((r) => setTimeout(r, Math.min(wait, 120) * 1000));
    return get(path, query);
  }

  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }

  if (!res.ok) {
    /* THE SERVER'S OWN MESSAGE. Every refusal it sends names what to change —
       which parameter, which scope, which dataset — so printing it beats
       inventing a summary of it. */
    const detail = (body && (body.error || body.code)) || text.slice(0, 200) || res.statusText;
    throw new Error(`HTTP ${res.status}: ${detail}`);
  }
  return body;
}

async function main() {
  if (!BASE) usage('Set FORGE_API_URL to your Forge address.');
  if (!TOKEN) usage('Set FORGE_API_TOKEN. Never pass a token as a command-line argument.');

  const { dataset, query } = parseArgs(process.argv.slice(2));

  /* PING FIRST, ALWAYS, even when a dataset was asked for. It costs one request
     and it tells the difference between "the token is wrong", "the API is off",
     "this client cannot read that" and "the dataset name is a typo" — which
     otherwise all look like a failed pull. */
  const ping = await get('ping');
  console.log(`Connected as "${ping.client}".`);
  console.log(`  scopes:   ${ping.scopes.join(', ')}`);
  console.log(`  datasets: ${ping.datasets.join(', ')}`);
  console.log(`  expires:  ${ping.expires_at}`);
  if (ping.project_restricted) console.log(`  limited to ${ping.projects} project(s)`);
  if (ping.using_previous_token) {
    console.log('  NOTE: this is the PREVIOUS token, inside a rotation window. Update it to the '
      + 'new one before the window closes.');
  }
  if (dataset === 'ping') return;

  if (!ping.datasets.includes(dataset)) {
    throw new Error(`This token cannot read "${dataset}". It can read: ${ping.datasets.join(', ')}.`);
  }

  console.log(`\nPulling ${dataset}…`);
  let cursor = null;
  let pages = 0;
  let total = 0;
  let sample = null;
  const started = Date.now();

  do {
    const page = await get(dataset, { ...query, limit: PAGE_SIZE, cursor });
    pages += 1;
    total += page.count;
    if (!sample && page.data.length) sample = page.data[0];
    console.log(`  page ${pages}: ${page.count} row(s)`);
    /* THE CURSOR FROM THE RESPONSE, PASSED BACK UNCHANGED. Not an offset, not
       a row id, not anything this script works out for itself: the server
       issued it and only the server can read it. null means there is no more. */
    cursor = page.next_cursor;
  } while (cursor);

  console.log(`\n${total} row(s) in ${pages} page(s), ${Date.now() - started} ms.`);
  if (sample) {
    /* ONE ROW, so somebody can see the field names and types without the whole
       pull landing in a terminal or a log. */
    console.log('\nThe shape of a row:');
    console.log(JSON.stringify(sample, null, 2));
  }
}

main().catch((err) => {
  console.error(`\n${err.message}`);
  process.exit(1);
});
