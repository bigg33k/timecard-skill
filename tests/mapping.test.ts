process.env.TZ = 'UTC';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Mapping, resolveProject } from '../src/mapping.ts';
import { buildRows } from '../src/report.ts';
import { DEFAULT_RULES } from '../src/time.ts';
import { findClient } from '../src/timesheet.ts';
import { events, MIN, type Step } from './helpers.ts';

const HOME = '/home/me';
const NOON = Date.UTC(2026, 0, 5, 12);
const ACME = { id: 7, name: 'Acme' };
const map = (path: string, extra: Partial<Mapping> = {}): Mapping => ({
  path,
  name: 'Site',
  client: ACME,
  subfolders: false,
  ignored: false,
  ...extra,
});
const TURN: Step[] = [
  [0, 'prompt'],
  [10, 'end'],
];
const at = (project: string, thread: string) =>
  events(
    NOON,
    thread,
    TURN.map(([m, k]) => [m, k, { project }]),
  );
const DAY = '2026-01-05';

test('a mapping covers subfolders only when asked to', () => {
  const label = (path: string, m: Mapping[]) => resolveProject(path, m, HOME).label;
  assert.equal(label('/home/me/dev', [map('/home/me/dev')]), 'Acme / Site');
  assert.equal(label('/home/me/dev/other', [map('/home/me/dev')]), '~/dev/other');
  const wide = map('/home/me/dev', { subfolders: true });
  assert.equal(label('/home/me/dev/other', [wide]), 'Acme / Site');
  assert.equal(label('/home/me/development', [wide]), '~/development');
  const inner = map('/home/me/dev/other', { name: 'Own', client: null });
  assert.equal(label('/home/me/dev/other', [inner, wide]), 'Own');
  assert.equal(label('/home/me/dev/other', [wide, inner]), 'Own');
});

test('folders mapped to one project are combined, and parallel work counts once', () => {
  const data = { events: [...at('/a', '1'), ...at('/b', '2')], manual: [], home: HOME };
  const rows = buildRows({ ...data, mappings: [map('/a'), map('/b')] }, DEFAULT_RULES);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.claude, 10 * MIN);
  assert.equal(rows[0]?.suggested, 10 * MIN);
  assert.deepEqual(rows[0]?.client, ACME);
});

test('ignoring a project never moves its shared minutes to a client', () => {
  const data = { events: [...at('/a', '1'), ...at('/b', '2')], manual: [], home: HOME };
  const rows = buildRows(
    { ...data, mappings: [map('/a'), map('/b', { ignored: true })] },
    DEFAULT_RULES,
  );
  assert.deepEqual(
    rows.map((r) => [r.project, r.suggested]),
    [['Acme / Site', 5 * MIN]],
  );
});

test('time you add joins its project, or stands alone', () => {
  const entry = { id: 1, day: DAY, project: '/a', ms: 30 * MIN, note: 'Call' };
  const manual = [entry, { ...entry, id: 2, project: '/z' }, { ...entry, id: 3, project: '/z' }];
  const rows = buildRows(
    { events: at('/a', '1'), manual, mappings: [map('/a')], home: HOME },
    DEFAULT_RULES,
  );
  assert.deepEqual(
    rows.map((r) => [r.project, r.mapped, r.claude / MIN, r.added / MIN, r.suggested / MIN]),
    [
      ['/z', false, 0, 60, 60],
      ['Acme / Site', true, 10, 30, 40],
    ],
  );
});

test('client names must match exactly one client', () => {
  assert.deepEqual(findClient([ACME], ' acme '), ACME);
  assert.throws(() => findClient([ACME], 'Acm'), /No client is called/);
  assert.throws(() => findClient([ACME, { id: 8, name: 'ACME' }], 'Acme'), /More than one/);
});
