process.env.TZ = 'America/New_York';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagnose, duration, parseDuration, parseRange, reportTable } from '../src/report.ts';
import { MIN } from './helpers.ts';

const SUNDAY = new Date(2026, 2, 8, 0, 30); // Just after midnight, on a day the clocks change.

test('resolves periods in local time', () => {
  const range = (name: string) => Object.values(parseRange(name, SUNDAY));
  assert.deepEqual(range('today'), ['2026-03-08', '2026-03-08']);
  assert.deepEqual(range('yesterday'), ['2026-03-07', '2026-03-07']);
  assert.deepEqual(range('week'), ['2026-03-02', '2026-03-08']);
  assert.deepEqual(range('month'), ['2026-03-01', '2026-03-08']);
  assert.equal(range('all')[1], '2026-03-08');
  assert.throws(() => range('fortnight'), /Unknown period/);
});

test('validates custom dates', () => {
  assert.deepEqual(parseRange('today', SUNDAY, '2026-01-01', '2026-01-31'), {
    from: '2026-01-01',
    to: '2026-01-31',
  });
  assert.throws(() => parseRange('today', SUNDAY, '2026-02-30'), /not a date/);
  assert.throws(() => parseRange('today', SUNDAY, '1/2/2026'), /not a date/);
  assert.throws(() => parseRange('today', SUNDAY, '2026-02-02', '2026-01-01'), /is after/);
});

test('formats durations', () => {
  assert.deepEqual([0, 5000, 5 * MIN, 59.9 * MIN, 125 * MIN].map(duration), [
    '-',
    '<1m',
    '5m',
    '1h 00m',
    '2h 05m',
  ]);
});

test('reads lengths of time', () => {
  const minutes = (value: string) => parseDuration(value) / MIN;
  assert.deepEqual(
    ['45m', '1h30m', '1h 30m', '1.5h', '2H', '24h'].map(minutes),
    [45, 90, 90, 90, 120, 1440],
  );
  for (const bad of ['', '45', 'h', '0m', '-5m', '25h', '1.5m', '1:30', 'an hour']) {
    assert.throws(() => parseDuration(bad), /is not a length of time/, bad);
  }
});

test('prints a table with totals', () => {
  const row = {
    name: null,
    client: null,
    mapped: false,
    you: MIN,
    claude: 2 * MIN,
    away: 0,
    added: 0,
  };
  const out = reportTable([
    { ...row, day: '2026-01-05', project: '~/app', suggested: 3 * MIN },
    { ...row, day: '2026-01-05', project: 'Acme / Site', added: 5 * MIN, suggested: 8 * MIN },
  ]);
  assert.match(out, /2026-01-05 {2}~\/app +1m +2m +- +- +3m/);
  assert.match(out, /\n {12}Acme \/ Site +1m +2m +- +5m +8m/);
  assert.match(out, /Total +2m +4m +- +5m +11m/);
  assert.match(reportTable([]), /No time recorded/);
});

test('doctor reports what looks wrong', () => {
  const ok = { derivedMs: 100 * MIN, reportedMs: 101 * MIN };
  const health = { files: 1, badLines: 0, events: 5, actions: 2, checks: [ok] };
  assert.deepEqual(diagnose(health).problems, []);
  const problem = (changes: object) => diagnose({ ...health, ...changes }).problems.join();
  assert.match(problem({ badLines: 2 }), /not valid JSON/);
  assert.match(problem({ events: 0 }), /No events/);
  assert.match(problem({ actions: 0 }), /None of your prompts/);
  assert.match(problem({ checks: [] }), /No turn timings/);
  // Opposite errors must not cancel out.
  const checks = [
    { derivedMs: 50 * MIN, reportedMs: 100 * MIN },
    { derivedMs: 150 * MIN, reportedMs: 100 * MIN },
  ];
  assert.match(problem({ checks }), /disagree/);
});
