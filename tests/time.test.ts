process.env.TZ = 'America/New_York';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LedgerEvent } from '../src/ledger.ts';
import { total as totalOf } from '../src/report.ts';
import { buildTimeline, type DayRow, DEFAULT_RULES, summarize } from '../src/time.ts';
import { events, MIN, type Step } from './helpers.ts';

const total = (rows: DayRow[]) => totalOf(rows.map((r) => ({ ...r, added: 0 })));
const NOON = new Date(2026, 0, 5, 12).getTime();
const rowsOf = (all: LedgerEvent[], rules = DEFAULT_RULES) =>
  summarize(buildTimeline(all, rules), rules);

/** Totals in minutes for one session. */
function minutes(steps: Step[], rules = DEFAULT_RULES) {
  const t = total(rowsOf(events(NOON, 's', steps), rules));
  const round = (ms: number) => Math.round((ms / MIN) * 100) / 100;
  return {
    you: round(t.you),
    claude: round(t.claude),
    away: round(t.away),
    suggested: round(t.suggested),
  };
}

test('counts a turn as Claude and a short gap as you', () => {
  assert.deepEqual(
    minutes([
      [0, 'prompt'],
      [3, 'work'],
      [4, 'end'],
      [9, 'prompt'],
      [10, 'work'],
      [11, 'end'],
    ]),
    { you: 5, claude: 6, away: 0, suggested: 11 },
  );
});

test('a gap longer than the idle cutoff counts as nothing', () => {
  const steps: Step[] = [
    [0, 'prompt'],
    [2, 'end'],
    [14, 'prompt'],
    [15, 'end'],
  ];
  assert.equal(minutes(steps).you, 0);
  assert.equal(minutes(steps, { ...DEFAULT_RULES, idleMs: 15 * MIN }).you, 12);
});

test('resuming an old session days later adds nothing', () => {
  // Regression: this pattern once turned 13 hours into 404.
  const t = minutes([
    [0, 'prompt'],
    [2, 'end'],
    [21_810, 'work'],
  ]);
  assert.deepEqual(t, { you: 0, claude: 2, away: 0, suggested: 2 });
});

test('waiting for your answer is not Claude working', () => {
  const ask = { ref: 'q' };
  assert.deepEqual(
    minutes([
      [0, 'prompt'],
      [1, 'ask', ask],
      [1.5, 'work'],
      [427, 'answer', ask],
      [429, 'end'],
    ]),
    { you: 0, claude: 3, away: 0, suggested: 3 },
  );
  assert.deepEqual(
    minutes([
      [0, 'prompt'],
      [1, 'ask', ask],
      [5, 'answer', ask],
      [6, 'end'],
    ]),
    { you: 4, claude: 2, away: 0, suggested: 6 },
  );
});

test('abandoning a question and prompting again starts a new turn', () => {
  assert.deepEqual(
    minutes([
      [0, 'prompt'],
      [1, 'ask', { ref: 'q' }],
      [4, 'prompt'],
      [6, 'end'],
    ]),
    { you: 3, claude: 3, away: 0, suggested: 6 },
  );
});

test('long silence inside a turn is a stall, not work', () => {
  assert.equal(
    minutes([
      [0, 'prompt'],
      [1, 'work'],
      [120, 'work'],
      [121, 'end'],
    ]).claude,
    2,
  );
});

test('a turn that died without an end record stops at its last event', () => {
  assert.deepEqual(
    minutes([
      [0, 'prompt'],
      [2, 'work'],
      [7, 'prompt'],
      [8, 'end'],
    ]),
    { you: 5, claude: 3, away: 0, suggested: 8 },
  );
});

test('queued prompts and interruptions leave the working time intact', () => {
  assert.deepEqual(
    minutes([
      [0, 'prompt'],
      [2, 'queued'],
      [3, 'act'],
      [5, 'stop'],
      [6, 'act'],
      [8, 'queued'],
      [9, 'end'],
    ]),
    { you: 3, claude: 6, away: 0, suggested: 9 },
  );
});

test('work long after your last action is away time and not suggested', () => {
  const steps: Step[] = [[0, 'prompt']];
  for (let m = 5; m <= 60; m += 5) steps.push([m, 'work']);
  steps.push([60, 'end'], [200, 'prompt'], [201, 'end']);
  assert.deepEqual(minutes(steps), { you: 0, claude: 61, away: 50, suggested: 11 });
});

test('background tasks count as Claude, not as you', () => {
  assert.deepEqual(
    minutes([
      [0, 'prompt'],
      [1, 'end'],
      [5, 'auto'],
      [6, 'end'],
    ]),
    { you: 0, claude: 2, away: 0, suggested: 2 },
  );
});

test('parallel projects split shared minutes and never exceed elapsed time', () => {
  const steps: Step[] = [
    [0, 'prompt'],
    [10, 'end'],
  ];
  const other = { project: '/work/other' };
  const rows = rowsOf([
    ...events(NOON, 'a', steps),
    ...events(
      NOON,
      'b',
      steps.map(([m, k]) => [m, k, other]),
    ),
  ]);
  assert.deepEqual(
    rows.map((r) => [r.project, r.claude / MIN, r.suggested / MIN]),
    [
      ['/work/app', 10, 5],
      ['/work/other', 10, 5],
    ],
  );
});

test('parallel work on one project counts once', () => {
  const rows = rowsOf([
    ...events(NOON, 'a', [
      [0, 'prompt'],
      [10, 'end'],
    ]),
    ...events(NOON, 'a/sub', [
      [2, 'work'],
      [8, 'work'],
    ]),
  ]);
  assert.equal(total(rows).claude, 10 * MIN);
});

test('time is attributed to where the work happened, within one session', () => {
  const other = { project: '/work/other' };
  const rows = rowsOf(
    events(NOON, 's', [
      [0, 'prompt'],
      [4, 'work', other],
      [5, 'end', other],
    ]),
  );
  assert.deepEqual(
    rows.map((r) => [r.project, r.claude / MIN]),
    [
      ['/work/app', 4],
      ['/work/other', 1],
    ],
  );
});

test('splits at local midnight, including when the clocks change', () => {
  for (const [month, day] of [
    [0, 5],
    [2, 7], // Clocks go forward the next morning.
    [9, 31], // Clocks go back the next morning.
  ] as const) {
    const late = new Date(2026, month, day, 23, 50).getTime();
    const rows = rowsOf(
      events(late, 's', [
        [0, 'prompt'],
        [15, 'end'],
      ]),
    );
    assert.deepEqual(
      rows.map((r) => r.claude / MIN),
      [10, 5],
    );
  }
});

test('compares prompted turns with the reported duration', () => {
  const { checks } = buildTimeline(
    events(NOON, 's', [
      [0, 'prompt'],
      [4, 'end', { durationMs: 4 * MIN }],
      [5, 'work'],
      [6, 'end', { durationMs: 9 * MIN }],
    ]),
    DEFAULT_RULES,
  );
  assert.deepEqual(checks, [{ derivedMs: 4 * MIN, reportedMs: 4 * MIN }]);
});
