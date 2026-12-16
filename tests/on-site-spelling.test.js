/* "ON SITE", AND NOWHERE "ONSIGHT" (Prompt 82 Part B).
 *
 * ===========================================================================
 * THE BUG. The Admin Dashboard said "Onsight", which is not a word. The
 * Timesheet has always called the same arrangement "On Site" — that is the
 * label of the `on_site` non-project category in src/reference-defaults.js — so
 * a studio had two names for one thing and the one on the dashboard was
 * misspelt.
 *
 * ===========================================================================
 * WHY A SCAN AND NOT JUST A FIX. Four separate places produced the word:
 * dayStatus.describe(), chipFor() and the portionLabel in src/follow-up.js, and
 * a button in public/index.html. Four copies of a label is four chances to fix
 * three of them. So the label is now one constant and this test is what stops
 * the fifth copy being typed.
 *
 * ===========================================================================
 * THE ALLOWLIST IS THE INTERESTING HALF, and every entry in it is an INTERNAL
 * IDENTIFIER OR A STORED VALUE. None is renamed, because renaming any of them
 * would be a data migration in exchange for a tidier spelling:
 *
 *   KINDS.onsight / 'onsight'   the value in user_day_status.kind on every row
 *                               a studio has ever written.
 *   followup.mark_onsight       a permission key. Renaming it would silently
 *                               revoke the permission from every role group
 *                               that holds it, because a role group stores the
 *                               key as text.
 *   onsight_sub                 a column on user_day_status.
 *   fuOnsightWrap / fuOnsightTitle / openOnsight / saveOnsight / mayOnsight /
 *   onsightBtn / fuOnsightModal / data-fu-os-save
 *                               element ids, function names and data
 *                               attributes in the page. Not visible to anybody.
 *   onsight-vacation.test.js / onsight-browser.test.js
 *                               file names.
 *
 * So the rule this file enforces is precise: the forbidden spellings must not
 * appear in text a PERSON reads. An identifier may keep them.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

/* THE SPELLINGS THAT MUST NEVER REACH A SCREEN. "Onsite" and "On-site" are here
   as well as "Onsight" because the point is ONE spelling, not merely a fixed
   typo: a reader who corrects "Onsight" to "Onsite" has not helped. */
const FORBIDDEN = /Onsight|Onsite|On-site/i;

/* TELLING AN IDENTIFIER FROM A WORD — BY SHAPE, NOT BY A LIST OF NAMES.
 *
 * The first draft of this test listed the identifiers it knew about and flagged
 * ninety lines of perfectly good code: onsightSub, onsightLabel,
 * onsightCategory, onsightClient, FU_ONSIGHT, data-fu-onsight,
 * hist-chip-onsite, ONSITE_CATEGORY — every one a variable, a column, a CSS
 * class or a data attribute. A list of names needs extending every time
 * somebody declares a variable, which is a test nobody keeps.
 *
 * THE SHAPE IS THE RULE INSTEAD. A forbidden spelling that is part of a LONGER
 * TOKEN is an identifier; one standing ALONE is a word somebody reads:
 *
 *   onsightSub         identifier — the spelling plus more word characters
 *   FU_ONSIGHT         identifier — an underscore before it
 *   data-fu-onsight    identifier — inside a hyphenated attribute
 *   hist-chip-onsite   identifier — inside a hyphenated class
 *   ONSITE_CATEGORY    identifier — an underscore after it
 *   >Onsight</button>  A WORD — alone between tags
 *   "the on-site clients"  A WORD — alone in a sentence
 *
 * So the scan deletes whole tokens that merely CONTAIN a forbidden spelling and
 * then looks at what is left. The planted-typo test at the bottom is what
 * proves the deletion is not a hole.
 */
const COMPOUND = [
  // part of a longer word-character token: onsightSub, FU_ONSIGHT, ONSITE_CATEGORY
  /[A-Za-z0-9_$]*(?:onsight|onsite)[A-Za-z0-9_$]+/gi,
  /[A-Za-z0-9_$]+(?:onsight|onsite)[A-Za-z0-9_$]*/gi,
  // inside a hyphenated class or data attribute: hist-chip-onsite, data-fu-onsight
  /[a-z0-9]+-(?:on-site|onsight|onsite)[a-z0-9-]*/gi,
  /(?:onsight|onsite)-[a-z0-9-]+/gi,
  /* A PROPERTY, A KEY OR A QUOTED VALUE — three more identifier shapes, each
     found by this test failing on code that was perfectly correct:
       KINDS.onsight            a property access
       onsight: 'on_site'       an object key
       kind === 'onsight'       the stored value in quotes
       IN ('leave', 'onsight')  the same, inside SQL
     All three are the stored value or a name for it, and Part B's whole rule is
     that the stored value does not change. */
  /\.(?:onsight|onsite)\b/gi,
  /* AN OBJECT KEY, AND ONLY WHERE A KEY CAN BE — at the start of a line or
     straight after a { or a comma. The first version matched any
     `onsight:` anywhere, which also swallowed the display string
     `Onsight: ${client}` inside a template literal: a mutation that put
     exactly that back into src/follow-up.js survived this scan, which is how
     the hole was found. A key cannot follow a backtick. */
  /(?:^\s*|[{,]\s*)(?:onsight|onsite)\s*:/gim,
  /['"`](?:onsight|onsite)['"`]/gi,
  /* A MODULE OBJECT OR A DOTTED KEY — the spelling followed by a dot and a
     name, which Prompt 84 added in two shapes this test had not met:
       onsite.iso(d)                  the required module, by its variable name
       requirePermission('onsite.view')   a permission key, whose text IS the key
       action: 'onsite.add'           the Activity Log's action name
     The dot plus a name is what makes it a path to something rather than a word
     in a sentence; a person never reads "On Site.view". */
  /(?:onsight|onsite)\.[A-Za-z0-9_$]+/gi,
  /* AND THE BINDING THAT NAMES IT — `const onsite = require('../onsite-ranges')`.
     Only in a declaration, so a bare `Onsite` in prose is still caught. */
  /\b(?:const|let|var)\s+(?:onsight|onsite)\b/gi,
  /* A QUOTED PATH — a module path or a mounted route, which src/server.js has
     three of:
       require('./routes/onsite')
       app.use('/api/onsite', onsiteRoutes)
     A path STARTS LIKE A PATH — with ./ ../ or / — and holds no spaces. The
     first draft only demanded a slash somewhere, which would have swallowed a
     display string such as 'Leave/Onsight'; anchoring the start closes that. */
  /['"`](?:\.{1,2}\/|\/)[A-Za-z0-9_$.@/-]*(?:onsight|onsite)[A-Za-z0-9_$.@/-]*['"`]/gi,
  /* AND A PATH BUILT IN A TEMPLATE LITERAL, which is how the page calls its own
     API: `/onsite?${qs}`, `/onsite/${id}/days`. The shape above wants the path
     to run to a closing quote, and these run into a ${...} instead — so four
     ordinary fetch calls read as four misspelt sentences. Anchored the same
     way, on ./ ../ or / after the backtick, and ended at the interpolation. */
  /`(?:\.{1,2}\/|\/)[A-Za-z0-9_$.@/?=-]*(?:onsight|onsite)[A-Za-z0-9_$.@/?=-]*(?=\$\{|`)/gi,
];

/* AND THE FILES THAT ARE ALLOWED PROSE MATCHES, each with its reason. These are
   developer-facing comments, not text anybody reads in the application — but
   they are listed rather than skipped wholesale, so a new one has to be added
   on purpose. */
const COMMENT_ONLY = new Set([
  'src/day-status.js',          // the note explaining why the KEY is not renamed
  'src/follow-up.js',           // the note above chipFor
  'src/permission-catalog.js',  // the note on the mark_onsight key
  'src/leave-settings.js',      // the note on the audit clause's commas
  'src/routes/admin-dashboard.js',
  'src/vacation-timesheet.js',
  'src/timesheets.js',
  'src/migrate.js',
  'src/schema-check.js',
  'src/api-registry.js',
  'src/vacation.js',
  'src/history.js',
  'src/routes/timesheets.js',
  'src/timesheet-export.js',
  'src/routes/leave.js',
  'public/index.html',
]);

/* The files a person's eyes actually reach, as opposed to a developer's. */
const USER_FACING = [
  'public/index.html',
  'README.md',
];

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* STRIP THE COMMENTS, then look. A rule about what a person reads has to be
   applied to the text a person reads, and the first draft of this test did not
   strip anything — so it failed on the very comment that explains why the key
   keeps its spelling. */
function codeOf(src, { html = false } = {}) {
  let out = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
  if (html) out = out.replace(/<!--[\s\S]*?-->/g, ' ');
  /* AND WHOLE-LINE SQL COMMENTS, which src/migrate.js is full of: a `--` line
     inside a CREATE TABLE template documents a column for a developer and
     reaches no screen. Whole-line only, so a `--` mid-sentence is untouched. */
  out = out.replace(/^\s*--.*$/gm, ' ');
  return out;
}

function offendersIn(src, rel) {
  const html = rel.endsWith('.html');
  const code = codeOf(src, { html });
  const bad = [];
  for (const line of code.split('\n')) {
    if (!FORBIDDEN.test(line)) continue;
    /* THE COMPOUND TOKENS DELETED FIRST, then look at the words that remain. */
    let words = line;
    for (const shape of COMPOUND) words = words.replace(shape, ' ');
    if (FORBIDDEN.test(words)) bad.push(line.trim().slice(0, 140));
  }
  return bad;
}

test('no user-visible string says Onsight, Onsite or On-site', () => {
  const walk = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory()
      ? walk(path.join(dir, e.name))
      : [path.join(dir, e.name)]));

  const files = [...walk('src'), ...USER_FACING]
    .filter((f) => /\.(js|html|md)$/.test(f));

  const problems = [];
  for (const rel of files) {
    const bad = offendersIn(read(rel), rel);
    if (!bad.length) continue;
    if (COMMENT_ONLY.has(rel)) {
      /* ALLOWED, BUT ONLY FOR COMMENTS — and the comments are already stripped
         above, so reaching here means the match is in CODE. The allowlist is
         not a licence for that. */
      problems.push(`${rel}: ${bad.join(' | ')}`);
      continue;
    }
    problems.push(`${rel}: ${bad.join(' | ')}`);
  }
  assert.deepStrictEqual(problems, [],
    `these are user-visible and misspelt:\n  ${problems.join('\n  ')}`);
});

test('the label is one constant, and the page holds a pinned copy of it', () => {
  const dayStatus = require('../src/day-status');
  assert.strictEqual(dayStatus.KIND_LABELS.onsight, 'On Site',
    'the shared label is the Timesheet\'s own spelling');

  /* AND IT MATCHES THE TIMESHEET'S CATEGORY LABEL, which is the thing it is
     supposed to agree with. Read from the seed rather than retyped, so the two
     cannot drift: if a studio renames the category the label follows, and if
     somebody changes this constant to something else the mismatch fails here. */
  const defaults = require('../src/reference-defaults');
  const onSite = defaults.TIMESHEET_CATEGORIES.find((c) => c.key === 'on_site');
  assert.ok(onSite, 'the Timesheet has an on_site category');
  assert.strictEqual(dayStatus.KIND_LABELS.onsight, onSite.label,
    'the dashboard and the Timesheet call it the same thing');

  /* THE PAGE'S COPY. public/index.html has no build step, so it cannot require
     the module; the copy is pinned by value here, which is the same bargain
     src/project-authority.js's mirror makes. */
  const page = read('public/index.html');
  assert.match(page, />On Site<\/button>/,
    'the follow-up button reads On Site');
});

test('nothing stored or identified was renamed', () => {
  const dayStatus = require('../src/day-status');
  /* THE KEY IS STILL THE OLD WORD, and that is the point of Part B rather than
     an oversight: it is the value in user_day_status.kind on every row a studio
     has written, and the suffix of a permission key that role groups store as
     text. Renaming it would silently revoke the permission from every group
     holding it. */
  assert.strictEqual(dayStatus.KINDS.onsight, 'onsight',
    'the stored value is untouched');

  const catalog = require('../src/permission-catalog');
  assert.ok(catalog.BY_KEY.get('followup.mark_onsight'),
    'the permission key is untouched');
  assert.strictEqual(catalog.BY_KEY.get('followup.mark_onsight').label, 'Mark On Site',
    'and only its label changed');

  /* AND THE COLUMN. Read off the schema rather than asserted from memory. */
  const schema = read('sql/schema.sql') + read('src/migrate.js');
  assert.match(schema, /onsight_sub/, 'the column keeps its name');
});

test('the scan fails on a planted typo', () => {
  /* THE TEST ABOVE IS ONLY WORTH ANYTHING IF IT CAN FAIL, and a scan with a
     generous excuse rule is exactly the kind that quietly cannot. Three plants,
     one per forbidden spelling, each in the shape a person would really type:
     a sentence, not an identifier. */
  for (const typo of [
    '      <button class="btn">Onsight</button>',
    '  const label = "Onsite today";',
    '    return `On-site at ${client}`;',
  ]) {
    const bad = offendersIn(typo, 'public/index.html');
    assert.strictEqual(bad.length, 1, `the scan catches: ${typo.trim()}`);
  }

  /* AND PASSES THE IDENTIFIERS IT IS MEANT TO PASS, which is the other half:
     a scan that flagged these would be turned off within a week. */
  for (const fine of [
    "  if (row.kind === dayStatus.KINDS.onsight) {",
    "  const mayOnsight = can('followup.mark_onsight');",
    '  return `<div class="modal-wrap show" id="fuOnsightWrap"',
    "  'onsight_sub', 'VARCHAR(64) NULL',",
  ]) {
    assert.deepStrictEqual(offendersIn(fine, 'public/index.html'), [],
      `the scan allows the identifier: ${fine.trim()}`);
  }
});
