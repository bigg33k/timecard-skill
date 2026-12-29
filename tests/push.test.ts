import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  billableHours,
  makePlan,
  type PlanInput,
  type PlanItem,
  type Sent,
  sendItem,
  slotKey,
} from '../src/push.ts';
import type { ReportRow } from '../src/report.ts';
import { type RemoteEntry, Timesheet } from '../src/timesheet.ts';
import { MIN } from './helpers.ts';

const ACME = { id: 7, name: 'Acme' };
const DAY = '2026-01-05';
const SLOT = { day: DAY, clientId: 7, name: 'Site' };

const row = (extra: Partial<ReportRow> = {}): ReportRow => ({
  day: DAY,
  project: 'Acme / Site',
  name: 'Site',
  client: ACME,
  mapped: true,
  you: 0,
  claude: 0,
  away: 0,
  added: 0,
  suggested: 60 * MIN,
  ...extra,
});
const remote = (extra: Partial<RemoteEntry> = {}): RemoteEntry => ({
  id: 1,
  client_id: 7,
  project: 'Site',
  date: DAY,
  hours: 1,
  description: null,
  rate: null,
  invoice_id: null,
  ...extra,
});
const sent = (extra: Partial<Sent> = {}): Sent => ({
  ...SLOT,
  entryId: 1,
  hours: 1,
  description: null,
  ...extra,
});
const plan = (input: Partial<PlanInput> = {}) =>
  makePlan({
    rows: [row()],
    descriptions: new Map(),
    sent: [],
    clients: [ACME],
    entries: [],
    url: 'http://app',
    ...input,
  });
const outcomes = (input: Partial<PlanInput>) => plan(input).items.map((i) => i.outcome);
const LONGER = [row({ suggested: 120 * MIN })];

test('rounds to the nearest quarter hour', () => {
  assert.deepEqual(
    [0, 7, 8, 22, 23, 60, 67, 68].map((m) => billableHours(m * MIN)),
    [0, 0, 0.25, 0.25, 0.5, 1, 1, 1.25],
  );
});

test('only plans projects that have a client', () => {
  assert.deepEqual(
    outcomes({ rows: [row({ client: null }), row({ name: null, client: null })] }),
    [],
  );
});

test('bills suggested time, which leaves out Claude working while you were away', () => {
  const [item] = plan({ rows: [row({ claude: 300 * MIN, away: 240 * MIN })] }).items;
  assert.equal(item?.hours, 1);
});

test('creates, updates, or does nothing as needed', () => {
  assert.deepEqual(outcomes({}), ['create']);
  assert.deepEqual(outcomes({ sent: [sent()], entries: [remote()] }), ['same']);
  assert.deepEqual(outcomes({ rows: LONGER, sent: [sent()], entries: [remote()] }), ['update']);
  assert.deepEqual(outcomes({ rows: [row({ suggested: 5 * MIN })] }), ['short']);
  const descriptions = new Map([[slotKey(SLOT), 'Launch']]);
  assert.deepEqual(outcomes({ descriptions, sent: [sent()], entries: [remote()] }), ['update']);
});

test('never touches an entry that is invoiced, edited or deleted', () => {
  const base = { rows: LONGER, sent: [sent()] };
  assert.deepEqual(outcomes({ ...base, entries: [remote({ invoice_id: 3 })] }), ['invoiced']);
  assert.deepEqual(outcomes({ ...base, entries: [] }), ['deleted']);
  for (const edit of [
    { hours: 1.5 },
    { description: 'Mine' },
    { project: 'Renamed' },
    { client_id: 8 },
    { date: '2026-01-06' },
  ]) {
    assert.deepEqual(outcomes({ ...base, entries: [remote(edit)] }), ['edited']);
  }
});

test('does not add to a day you already entered by hand', () => {
  assert.deepEqual(outcomes({ entries: [remote({ project: ' site ' })] }), ['duplicate']);
  const [other] = plan({ entries: [remote({ project: 'Else', hours: 2 })] }).items;
  assert.equal(other?.outcome, 'create');
  assert.equal(other?.otherHours, 2);
});

test('takes over an entry whose confirmation was lost, instead of repeating it', () => {
  const lost = [sent({ entryId: null })];
  const [item] = plan({ sent: lost, entries: [remote()] }).items;
  assert.equal(item?.outcome, 'update');
  assert.equal(item?.entry?.id, 1);
  assert.deepEqual(outcomes({ sent: lost, entries: [] }), ['create']); // It never arrived.
  assert.deepEqual(outcomes({ sent: lost, entries: [remote({ hours: 3 })] }), ['duplicate']);
  assert.deepEqual(outcomes({ sent: lost, entries: [remote({ invoice_id: 2 })] }), ['invoiced']);
});

test('renaming a project cannot bill the same time twice', () => {
  const rows = [row({ name: 'Shop', project: 'Acme / Shop' })];
  const next = row({ day: '2026-01-06', name: 'Shop', project: 'Acme / Shop' });
  const found = plan({ rows: [...rows, next], sent: [sent()], entries: [remote()] }).items;
  assert.deepEqual(
    found.map((i) => [i.day, i.name, i.outcome]),
    [
      [DAY, 'Shop', 'held'],
      [DAY, 'Site', 'stale'],
      ['2026-01-06', 'Shop', 'create'],
    ],
  );
  assert.deepEqual(outcomes({ rows, sent: [sent()], entries: [] }), ['create']); // Old one deleted.
});

test('an entry whose time shrank to nothing is reported, not zeroed', () => {
  const rows = [row({ suggested: MIN })];
  assert.deepEqual(outcomes({ rows, sent: [sent()], entries: [remote()] }), ['stale']);
});

test('refuses a client that was renamed or removed', () => {
  assert.deepEqual(outcomes({ clients: [] }), ['client']);
  assert.deepEqual(outcomes({ clients: [{ id: 7, name: 'Someone else' }] }), ['client']);
});

test('the plan ID changes with anything that would be sent, and nothing else', () => {
  const { id } = plan();
  assert.equal(plan().id, id);
  assert.equal(plan({ rows: [row({ suggested: 61 * MIN })] }).id, id); // Rounds the same.
  const changes: Partial<PlanInput>[] = [
    { rows: LONGER },
    { url: 'http://other' },
    { descriptions: new Map([[slotKey(SLOT), 'x']]) },
    { rows: [row(), row({ day: '2026-01-06' })] },
  ];
  for (const change of changes) assert.notEqual(plan(change).id, id);
});

class FakeApp extends Timesheet {
  calls: unknown[] = [];
  reply: Partial<RemoteEntry> = {};
  constructor() {
    super('http://app');
  }
  override async createEntry(fields: Omit<RemoteEntry, 'id' | 'invoice_id'>) {
    this.calls.push(['create', fields]);
    return remote({ ...fields, ...this.reply });
  }
  override async updateEntry(id: number, fields: Omit<RemoteEntry, 'id' | 'invoice_id'>) {
    this.calls.push(['update', id, fields]);
    return remote({ ...fields, id, ...this.reply });
  }
}
const first = (input: Partial<PlanInput>): PlanItem => {
  const [item] = plan(input).items;
  assert.ok(item);
  return item;
};

test('records an attempt before sending, then the entry number', async () => {
  const [app, saved] = [new FakeApp(), [] as (number | null)[]];
  await sendItem(first({}), app, (s) => saved.push(s.entryId));
  assert.deepEqual(saved, [null, 1]);
});

test('an update keeps a rate you set', async () => {
  const app = new FakeApp();
  const entries = [remote({ rate: 95 })];
  await sendItem(first({ rows: LONGER, sent: [sent()], entries }), app, () => {});
  const fields = {
    client_id: 7,
    project: 'Site',
    date: DAY,
    hours: 2,
    description: null,
    rate: 95,
  };
  assert.deepEqual(app.calls, [['update', 1, fields]]);
});

test('stops if the app saved something else', async () => {
  const app = new FakeApp();
  app.reply = { hours: 9 };
  await assert.rejects(
    sendItem(first({}), app, () => {}),
    /saved entry 1 differently/,
  );
});
