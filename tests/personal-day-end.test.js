/* WHEN ONE PERSON'S DAY IS DONE (Prompt 92).
 *
 * personalDayEnd() is pure — a schedule, a day, an anchor and a number of
 * required milliseconds — so every case below is arithmetic with no database,
 * no settings and no clock in the way. That is deliberate: the server, the
 * page's copy of the function and the audit script all have to give one answer
 * for a stop time somebody is going to be held to.
 *
 * THE OWNER'S EXAMPLES ARE THE FIRST TABLE, and they are reproduced exactly —
 * but only on a day that ends at 20:00. As the studio is configured the
 * recording day ends at 19:00, and three of the four are then capped there. The
 * second table pins that, because it is what a studio running this today would
 * actually see, and a test that only covered the happy schedule would let the
 * difference go unnoticed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const workingTime = require('../src/working-time');

/* A Monday, fixed — nothing here may depend on the day this runs. */
const DAY = 20808;
const H = 3600000;
const at = (min) => workingTime.instantAt(DAY, min);
const hhmm = (ms) => new Date(ms + (5 * 60 + 30) * 60000).toISOString().slice(11, 16);
const min = (h, m = 0) => (h * 60) + m;

/* The schedule the owner's examples assume: open 09:30 to 20:00, with the
   studio's real breaks, which total an hour and a half. */
const EVENING = {
  workingDays: [1, 2, 3, 4, 5],
  dayStart: min(9, 30),
  dayEnd: min(20),
  breaks: [
    { label: 'Morning break', start: min(11), end: min(11, 15) },
    { label: 'Lunch', start: min(13), end: min(14) },
    { label: 'Evening break', start: min(16), end: min(16, 15) },
  ],
  holidays: [],
  timezone: 'Asia/Kolkata',
};
/* The same studio as it is configured today. */
const CONFIGURED = { ...EVENING, dayEnd: min(19) };

test('the owner\'s examples, on a day that ends at 20:00', () => {
  /* "if they start at 10:00 their timer should stop at exactly 8 hours, i.e.
     19:30; if they start at 10:30 it should stop at 20:00; whenever they start,
     exactly after 8 hours it should stop; breaks are the same" */
  const cases = [
    [min(9, 30), '19:00', 8.0, false],
    [min(10), '19:30', 8.0, false],
    /* THE MINUTE BEFORE THE CLIFF. 10:29 still reaches eight hours, at one
       minute to eight in the evening — so the boundary is 10:30 exactly and not
       a rounded "about half past ten". */
    [min(10, 29), '19:59', 8.0, false],
    [min(10, 30), '20:00', 8.0, false],
    [min(10, 45), '20:00', 7.75, true],
    [min(11), '20:00', 7.5, true],
  ];
  for (const [start, stop, hours, capped] of cases) {
    const r = workingTime.personalDayEnd(EVENING, at(start), 8 * H);
    assert.equal(hhmm(r.at), stop, `a start at ${hhmm(at(start))} stops at ${stop}`);
    assert.equal(r.countedMs / H, hours, `and counts ${hours}h`);
    assert.equal(r.capped, capped);
  }
});

test('every weekday answers the same, Friday included', () => {
  /* THE OWNER'S RULE IS MONDAY TO FRIDAY, and Friday is named because the
     studio has had an earlier Friday end before. Under the new day every
     weekday is 09:30-20:00, so the same start gives the same stop on all five
     — and a test that only ever ran on one weekday would not notice if it did
     not. DAY is a Monday, so +4 is the Friday. */
  for (let offset = 0; offset <= 4; offset += 1) {
    const day = DAY + offset;
    assert.equal(workingTime.dowOf(day), offset + 1, 'Monday through Friday');
    const r = workingTime.personalDayEnd(EVENING, workingTime.instantAt(day, min(10)), 8 * H);
    assert.equal(hhmm(r.at), '19:30', `${workingTime.istDateOf(day)} stops at 19:30`);
    assert.equal(r.countedMs / H, 8);
    assert.equal(r.capped, false);
  }
});

test('the same starts on the studio as it is configured', () => {
  /* THE DIFFERENCE, PINNED. The recording day ends at 19:00 today, so only
     somebody who starts by half past nine ever reaches eight hours. This is not
     a defect in the rule — it is what the rule says about this schedule — and
     it is the figure the owner will see until the day is extended. */
  const cases = [
    [min(9, 30), '19:00', 8.0, false],
    [min(10), '19:00', 7.5, true],
    [min(10, 30), '19:00', 7.0, true],
    [min(11), '19:00', 6.5, true],
  ];
  for (const [start, stop, hours, capped] of cases) {
    const r = workingTime.personalDayEnd(CONFIGURED, at(start), 8 * H);
    assert.equal(hhmm(r.at), stop);
    assert.equal(r.countedMs / H, hours);
    assert.equal(r.capped, capped, 'capped at the studio\'s own close');
  }
});

test('the anchor is their first start, clamped to the opening', () => {
  /* Somebody at their desk before the studio opens does not buy a later stop:
     the minutes before it were never counted. */
  const early = workingTime.personalDayEnd(EVENING, at(min(8)), 8 * H);
  assert.equal(hhmm(early.anchorAt), '09:30');
  assert.equal(hhmm(early.at), '19:00');

  /* And the anchor is never past the close. */
  const late = workingTime.personalDayEnd(EVENING, at(min(23)), 8 * H);
  assert.equal(hhmm(late.anchorAt), '20:00');
  assert.equal(hhmm(late.at), '20:00');
  assert.equal(late.countedMs, 0);
  assert.equal(late.capped, true);
});

test('breaks are excluded, and that is the whole of the arithmetic', () => {
  /* A day with NO breaks: eight hours from ten o'clock is six in the evening,
     and the hour and a half of difference above is exactly the breaks. */
  const noBreaks = { ...EVENING, breaks: [] };
  const r = workingTime.personalDayEnd(noBreaks, at(min(10)), 8 * H);
  assert.equal(hhmm(r.at), '18:00');

  /* One break of exactly an hour, inside the span: an hour later. */
  const oneHour = { ...EVENING, breaks: [{ label: 'Lunch', start: min(13), end: min(14) }] };
  assert.equal(hhmm(workingTime.personalDayEnd(oneHour, at(min(10)), 8 * H).at), '19:00');

  /* A break the span never reaches does not count against it. */
  const earlyBreak = { ...EVENING, breaks: [{ label: 'Tea', start: min(9, 30), end: min(9, 45) }] };
  assert.equal(hhmm(workingTime.personalDayEnd(earlyBreak, at(min(10)), 8 * H).at), '18:00',
    'a break before the anchor is irrelevant');
});

test('the hours completing exactly on a break boundary', () => {
  /* The awkward case: the requirement is met at the very instant a break
     begins. The stop is that instant — not the far side of the break, which
     would credit the break, and not a minute earlier. */
  const r = workingTime.personalDayEnd(EVENING, at(min(9, 30)), (min(11) - min(9, 30)) * 60000);
  assert.equal(hhmm(r.at), '11:00');
  assert.equal(r.capped, false);

  /* And one millisecond more lands on the far side, because the break is not
     time anybody worked. */
  const over = workingTime.personalDayEnd(EVENING, at(min(9, 30)),
    ((min(11) - min(9, 30)) * 60000) + 1);
  assert.equal(hhmm(over.at), '11:15');
});

test('a half day, and a day that owes nothing', () => {
  /* requiredCentiFor() halves the requirement for a half-day leave mark, and
     this function simply takes the number it is given — so four hours from ten
     o'clock is half past two, the lunch hour not yet reached. */
  /* FOUR HOURS FROM TEN O'CLOCK IS QUARTER PAST THREE, not two: the quarter
     hour at eleven and the lunch hour are both inside the span, and neither is
     work. My own first draft of this case said 14:00 and the function was
     right. */
  assert.equal(hhmm(workingTime.personalDayEnd(EVENING, at(min(10)), 4 * H).at), '15:15');
  /* A minute more is a minute later — the lunch hour is already behind it. */
  assert.equal(
    hhmm(workingTime.personalDayEnd(EVENING, at(min(10)), (4 * H) + 60000).at), '15:16');

  /* NOTHING OWED IS NO RULE AT ALL — a full day of leave or vacation, where
     requiredCentiFor() answers zero. The person is not stopped; they are simply
     not required to be there. */
  assert.equal(workingTime.personalDayEnd(EVENING, at(min(10)), 0), null);
  assert.equal(workingTime.personalDayEnd(EVENING, at(min(10)), -1), null);
  assert.equal(workingTime.personalDayEnd(EVENING, at(min(10)), NaN), null);
});

test('a shut day has no personal end', () => {
  /* A weekly off, a holiday, and a week the studio works on no day at all. The
     rule does not apply, which is not the same as applying with a stop of
     midnight — a caller must be able to tell. */
  const saturday = DAY + 5;   // 20808 is a Monday, so +5 is a Saturday
  assert.equal(workingTime.dowOf(saturday), 6);
  assert.equal(workingTime.personalDayEnd(EVENING, workingTime.instantAt(saturday, min(10)), 8 * H), null);

  const holiday = { ...EVENING, holidays: [workingTime.istDateOf(DAY)] };
  assert.equal(workingTime.personalDayEnd(holiday, at(min(10)), 8 * H), null);

  const never = { ...EVENING, workingDays: [] };
  assert.equal(workingTime.personalDayEnd(never, at(min(10)), 8 * H), null);
});

test('a shorter day, such as an early Friday', () => {
  /* The studio's own close is the ceiling whatever it is, so a day that ends at
     five stops everybody at five however early they came in. */
  const shortDay = { ...EVENING, dayEnd: min(17) };
  const r = workingTime.personalDayEnd(shortDay, at(min(9, 30)), 8 * H);
  assert.equal(hhmm(r.at), '17:00');
  assert.equal(r.countedMs / H, 6, 'seven and a half hours less the hour and a half of breaks');
  assert.equal(r.capped, true);
});

test('a different required-hours setting moves every stop with it', () => {
  /* The brief's promise: changing "Exact hours required per day" changes the
     stop times and nothing else has to be edited. */
  for (const [hours, stop] of [[6, '17:30'], [7, '18:30'], [8, '19:30'], [9, '20:00']]) {
    const r = workingTime.personalDayEnd(EVENING, at(min(10)), hours * H);
    assert.equal(hhmm(r.at), stop, `${hours}h from ten o'clock`);
  }
});
