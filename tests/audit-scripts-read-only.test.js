/* THE TWO AUDIT SCRIPTS, PROVED READ-ONLY (Prompt 93).
 *
 * ===========================================================================
 * WHY A TEST AT ALL. Both scripts say in their own headers that nothing in
 * them writes, and both are meant to be safe to point at a production replica.
 * A promise in a comment is worth exactly nothing the first time somebody adds
 * "while I am here, just mark it" to a diagnostic. This is the thing that
 * stops that.
 *
 * ===========================================================================
 * STATIC, NOT BEHAVIOURAL, and the difference is worth stating. The sibling
 * guard in scripts/discipline-audit.js is a RUNTIME refusal: every statement
 * goes through one function that throws on a writing verb. That is stronger,
 * and it is the right shape for a script with a single query helper.
 *
 * These two have no such helper \u2014 they call db.query and the application's own
 * read functions directly, which is what lets them report what the SERVER
 * thinks rather than what the script thinks. So the guard here is a scan: no
 * writing verb appears in the file at all, in any position. It is blunter, and
 * it is blunt in the safe direction: it refuses a line this project would not
 * want in a diagnostic even when that line would have been harmless.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const SCRIPTS = ['scripts/time-agree.js', 'scripts/audit-access.js',
  /* Prompt 100. It reports which On Site ranges are stored as half days and
     which lines the old fill left behind; it has no --apply at all, because
     changing somebody's filed hours is an act with a name on it and belongs
     behind a permission, not in a script. */
  'scripts/onsite-halfday-check.js',
  /* Prompt 96. It answers "why was this person refused" by printing each
     rule's own verdict, so it reads permissions, projects and the reporting
     columns — and must never write while doing it. */
  'scripts/onsite-can-add.js',
  /* Prompt 97. It re-derives the Timesheet's day figure from the raw session
     rows to check it against dayTotalFor, so it reads sessions, the schedule
     and the leave windows — and must never write while doing it. */
  'scripts/timesheet-day-check.js',
  /* Prompt 98. It lists days worth more than the studio asked for and says
     why, so it reads sessions, the schedule, the marks and the stop's own
     settings — and must never write while doing it. */
  'scripts/over-hours-days.js'];

/* THE SHAPES, NOT THE BARE VERBS — and the first version of this file used the
   bare verbs and was wrong for an instructive reason.
   
   scripts/audit-access.js enumerates HTTP methods, one of which is `delete`, so
   a scan for the word refused a file that writes nothing. Allowlisting that one
   line would have been the easy fix and the wrong one: an allowlist is a hole
   somebody later widens. Matching the STATEMENT shape instead — `DELETE FROM`,
   `INSERT INTO`, `UPDATE <name> SET` — refuses what a writing statement looks
   like and lets an HTTP verb be an HTTP verb.
   
   The four that cannot appear innocently keep their bare-word check. */
const WRITE_SHAPES = [
  [/\bDELETE\s+FROM\b/i, 'DELETE FROM'],
  [/\bINSERT\s+(IGNORE\s+)?INTO\b/i, 'INSERT INTO'],
  [/\bUPDATE\s+[`\w.]+\s+SET\b/i, 'UPDATE … SET'],
  [/\bREPLACE\s+INTO\b/i, 'REPLACE INTO'],
  [/\bALTER\s+TABLE\b/i, 'ALTER TABLE'],
  [/\bCREATE\s+(TABLE|INDEX|DATABASE|VIEW)\b/i, 'CREATE …'],
  [/\bSET\s+GLOBAL\b/i, 'SET GLOBAL'],
  /* THESE THREE WERE BARE WORDS and had to become shapes for the same reason
     DELETE did: a file that explains itself in English contains them.
     audit-access.js says "an explicit grant" about a permission, and a comment
     about a sweep says "drop the running timer". Refusing those is refusing
     prose, and a guard that cries wolf is a guard somebody switches off. */
  [/\bGRANT\s+(ALL|SELECT|INSERT|UPDATE|DELETE|USAGE)\b/i, 'GRANT …'],
  [/\bDROP\s+(TABLE|DATABASE|INDEX|COLUMN|VIEW)\b/i, 'DROP …'],
  [/\bTRUNCATE\s+(TABLE\s+)?[`\w.]+/i, 'TRUNCATE …'],
];

test('neither audit script contains a writing statement', () => {
  for (const rel of SCRIPTS) {
    const text = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    for (const [re, label] of WRITE_SHAPES) {
      const hit = text.match(re);
      assert.ok(!hit, `${rel} contains ${label} (as "${hit && hit[0]}") — a diagnostic writes nothing`);
    }
  }
});

test('the guard itself refuses what it is meant to refuse', () => {
  /* A SCAN THAT MATCHES NOTHING PASSES EVERYTHING, so the patterns are tried
     against the statements they exist to catch before they are trusted. */
  const planted = [
    'await db.query("DELETE FROM work_sessions WHERE id = $1", [id]);',
    'await db.query("INSERT INTO audit_log (id) VALUES ($1)", [id]);',
    'await db.query("INSERT IGNORE INTO t (id) VALUES ($1)", [id]);',
    'await db.query("UPDATE assets SET status = $1", [s]);',
    'await db.query("REPLACE INTO t VALUES (1)");',
    'await db.query("ALTER TABLE t ADD COLUMN x INT");',
    'await db.query("CREATE TABLE t (id INT)");',
    'await db.query("SET GLOBAL max_connections = 5");',
    "await db.query('GRANT ALL ON *.* TO x');",
    "await db.query('DROP TABLE work_sessions');",
    "await db.query('TRUNCATE TABLE activity_log');",
  ];
  for (const line of planted) {
    assert.ok(WRITE_SHAPES.some(([re]) => re.test(line)), `not caught: ${line}`);
  }
  /* And the reads, the HTTP verb and the innocent column names are not. */
  for (const ok of [
    'const { rows } = await db.query("SELECT id, created_at, updated_at FROM t");',
    "for (const m of text.matchAll(/router\\.(get|post|put|patch|delete)\\(/g)) {}",
    'const updates = rows.filter(Boolean);',
    'console.log("the asset was updated by somebody else");',
    "'Super Admin (or an explicit grant)'",
    '/* drop the running timer from the figure */',
  ]) {
    assert.ok(!WRITE_SHAPES.some(([re]) => re.test(ok)), `wrongly caught: ${ok}`);
  }
});

test('and neither writes to the filesystem', () => {
  /* THE OTHER WAY A DIAGNOSTIC CAN CHANGE SOMETHING. scripts/audit-access.js
     reads the source tree, so it holds fs \u2014 what it must not hold is a way to
     put anything back. */
  for (const rel of SCRIPTS) {
    const text = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    for (const call of ['writeFile', 'appendFile', 'unlink', 'rmdir', 'rm(', 'mkdir',
      'rename', 'copyFile', 'chmod', 'truncate']) {
      assert.ok(!text.includes(call), `${rel} calls ${call}`);
    }
  }
});

test('the access matrix does not require the server, which would start it', () => {
  /* THE SIDE EFFECT THAT IS EASY TO MISS, and the reason this script reads the
     source rather than walking Express's own router.
     
     src/server.js calls start() at module scope with no require.main guard, so
     REQUIRING it binds a port, runs the migration and starts five sweeps. The
     first version of the script did exactly that, which would have made an
     "audit" write to whatever database it was pointed at. The finding is in the
     report; this keeps the script on the safe side of it meanwhile. */
  const text = fs.readFileSync(path.join(__dirname, '..', 'scripts/audit-access.js'), 'utf8');
  assert.ok(!/require\([^)]*server['"]\)/.test(text),
    'scripts/audit-access.js must not require src/server.js');
  assert.match(text, /readFileSync/, 'it reads the source instead');
});

test('both scripts parse', () => {
  const { execFileSync } = require('node:child_process');
  for (const rel of SCRIPTS) {
    execFileSync(process.execPath, ['--check', path.join(__dirname, '..', rel)]);
  }
});
