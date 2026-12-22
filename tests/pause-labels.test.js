/* WHAT A PAUSED CLOCK IS CALLED (Prompt 95 item 1).
 *
 * The studio reported "the end of the working day puts every running asset on
 * Hold". Nothing puts anything on Hold — see tests/day-end-hold-repair.test.js
 * for the proof that the status cannot even hold the value. What happened is
 * that every pause whose reason was not off_hours fell through to the words
 * "On hold" on every screen, and the day-complete one then told the person to
 * press a Resume that Prompt 92's rule refuses them.
 *
 * These hold the classification, the sentences, and the mirror between them.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src', 'work-log.js');
const PAGE = path.join(__dirname, '..', 'public', 'index.html');
const workLog = require('../src/work-log');

const between = (text, name) => {
  const a = text.indexOf(`/* ===== MIRROR START: ${name} ===== */`);
  const b = text.indexOf(`/* ===== MIRROR END: ${name} ===== */`);
  assert.ok(a > 0 && b > a, `the ${name} mirror block is present`);
  return text.slice(a, b);
};

/* The page's own pauseWords, lifted and called rather than scanned for strings:
   a test that greps for a sentence passes on a sentence that is never reached. */
function pageWords() {
  const page = fs.readFileSync(PAGE, 'utf8');
  const cut = (name) => {
    const at = page.indexOf(`function ${name}(`);
    assert.ok(at > 0, `${name} is on the page`);
    let i = page.indexOf('{', at);
    let depth = 0;
    for (; i < page.length; i += 1) {
      if (page[i] === '{') depth += 1;
      else if (page[i] === '}') { depth -= 1; if (!depth) break; }
    }
    return page.slice(at, i + 1);
  };
  const fmtIST = (iso) => {
    const d = new Date(new Date(iso).getTime() + 5.5 * 3600000);
    const hh = d.getUTCHours();
    return `${hh % 12 === 0 ? 12 : hh % 12}:${String(d.getUTCMinutes()).padStart(2, '0')} `
      + `${hh < 12 ? 'AM' : 'PM'}`;
  };
  return new Function('fmtIST',
    `${cut('pauseClass')}\n${cut('pauseWords')}\nreturn pauseWords;`)(fmtIST);
}

test('the page and the server classify a pause with the same code', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  const page = fs.readFileSync(PAGE, 'utf8');
  assert.strictEqual(between(src, 'pause-class'), between(page, 'pause-class'),
    'the pause-class mirror is identical, character for character');
});

test('every reason the clock can stop for has a class, and none is left over', () => {
  /* Read off REASONS rather than listed here: a reason renamed or added without
     a class would fall to `person` and be announced as a hold, which is exactly
     the bug. The four that end a round rather than pausing it are classed too —
     harmlessly, since they never reach describePause — so this list is every
     reason the module knows. */
  const expected = {
    off_hours: 'studio',
    daily_hours_reached: 'day_complete',
    on_leave: 'leave',
    project_hold: 'project',
    held: 'person',
    submitted: 'person',
    reassigned: 'person',
    unassigned: 'person',
    moved: 'person',
  };
  assert.deepStrictEqual(Object.keys(workLog.REASONS).sort(), Object.keys(expected).sort(),
    'REASONS and this table name the same reasons');
  for (const [reason, want] of Object.entries(expected)) {
    assert.strictEqual(workLog.pauseClass(workLog.REASONS[reason]), want, reason);
  }
  // A row written before the reason column existed reads as a person's hold.
  assert.strictEqual(workLog.pauseClass(null), 'person');
  assert.strictEqual(workLog.pauseClass(undefined), 'person');
  assert.strictEqual(workLog.pauseClass('something_new'), 'person');
});

test('each pause gets its own words, and only a person\'s is called a hold', () => {
  const words = pageWords();
  const at = '2026-12-23T04:00:00.000Z';   // 09:30 IST
  const say = (over) => words({ since: at, opensAt: at, pauseClass: 'person',
    byStudio: false, pausedFor: null, holiday: null, ...over });

  const dayEnd = say({ pauseClass: 'studio', byStudio: true, pausedFor: 'day' });
  assert.strictEqual(dayEnd.short, 'Outside working hours');
  assert.strictEqual(dayEnd.resumesItself, true);

  const brk = say({ pauseClass: 'studio', byStudio: true, pausedFor: 'break' });
  assert.strictEqual(brk.short, 'Break');

  const complete = say({ pauseClass: 'day_complete' });
  assert.strictEqual(complete.short, 'Day complete');
  assert.match(complete.why, /not a hold/i, 'it says plainly that it is not a hold');
  assert.strictEqual(complete.resumesItself, true,
    'and that nothing needs pressing — Prompt 92 refuses a Start today anyway');
  assert.match(complete.opens, /on the next working day/);

  const leave = say({ pauseClass: 'leave' });
  assert.strictEqual(leave.short, 'On leave');
  assert.match(leave.why, /not a hold/i);
  assert.ok(!leave.resumesItself, 'a leave pause is never resumed on anybody\u2019s behalf');

  const project = say({ pauseClass: 'project' });
  assert.strictEqual(project.short, 'Project on hold');

  const person = say({ pauseClass: 'person' });
  assert.strictEqual(person.short, 'On hold');

  /* THE REGRESSION, stated as the one thing that must stay true: exactly one of
     these six is called a hold, and it is the one somebody pressed. */
  const asHold = [dayEnd, brk, complete, leave, person]
    .filter((w) => w.short === 'On hold');
  assert.strictEqual(asHold.length, 1, 'only a person\u2019s pause reads "On hold"');
});

test('a hold cannot be written without a person', async () => {
  /* The two assertions that keep item 1 true. Asked of the functions rather
     than of a comment, because a comment does not throw. */
  const stub = { query: () => Promise.resolve({ rows: [], result: { affectedRows: 0 } }) };
  await assert.rejects(() => workLog.close(stub, 'asset-1', 'held'),
    /must come from a person/, 'close() refuses the reason without byPerson');
  // And hold() is the one caller that opens the gate.
  await assert.doesNotReject(() => workLog.hold(stub, 'asset-1'));

  const routes = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'routes', 'assets.js'), 'utf8');
  const fn = routes.slice(routes.indexOf('async function recordAssetEvent('));
  assert.match(fn.slice(0, fn.indexOf('\n}\n')),
    /action === 'hold' && !\(req\.user && req\.user\.id\)/,
    'and a hold event must name its actor');
});

test('a day-taking pause is told when it comes back, not when the studio reopens', () => {
  /* nextWorkingOpening, which exists because nextOpening() answers "later
     today" when asked from inside the studio's window — so a personal end at
     half past seven promised a resume "on the next working day" at half past
     seven. */
  const src = fs.readFileSync(SRC, 'utf8');
  const fn = src.slice(src.indexOf('function nextWorkingOpening('));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  assert.match(body, /istPartsOf\(at\)\.day \+ 1/,
    'it walks to the next IST day before asking the schedule');

  const describe = src.slice(src.indexOf('function describePause('));
  const head = describe.slice(0, describe.indexOf('\n}\n'));
  assert.match(head, /kind === 'day_complete' \|\| kind === 'leave'\s*\?\s*nextWorkingOpening/,
    'and the two day-taking pauses use it');
  assert.match(head, /byStudio \? nextOpening\(\)/,
    'while the studio\u2019s own pauses still ask for the next opening of any kind');
});
