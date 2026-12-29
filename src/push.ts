// Decides what to send to the timesheet app, and sends it. Planning never writes anything.
//
// The app bills whatever it holds and has no protection against duplicates, so when something looks
// off the answer is always to leave it alone and say why.

import { createHash } from 'node:crypto';
import type { Client } from './mapping.ts';
import type { ReportRow } from './report.ts';
import type { EntryFields, RemoteEntry, Timesheet } from './timesheet.ts';

/** One client project on one day: the unit that becomes a timesheet entry. */
export interface Slot {
  day: string;
  clientId: number;
  name: string;
}

/** What we last sent for a slot. entryId is null if we never learned whether it arrived. */
export interface Sent extends Slot {
  entryId: number | null;
  hours: number;
  description: string | null;
}

export type Outcome =
  | 'create'
  | 'update'
  | 'same' // already there and correct
  | 'short' // rounds to nothing
  | 'invoiced'
  | 'edited' // you changed it in the timesheet app
  | 'deleted' // you deleted it in the timesheet app
  | 'duplicate' // an entry we didn't make is already there
  | 'stale' // we sent it, but it no longer matches any recorded project
  | 'held' // waiting for a stale entry on the same day
  | 'client'; // the client is missing or renamed

export interface PlanItem extends Slot {
  label: string;
  outcome: Outcome;
  /** Unrounded. */
  ms: number;
  hours: number;
  description: string | null;
  /** The entry to update or adopt. */
  entry: RemoteEntry | null;
  /** Hours this client already has that day from entries we didn't make. */
  otherHours: number;
}

export interface Plan {
  id: string;
  items: PlanItem[];
}

export const slotKey = ({ day, clientId, name }: Slot): string =>
  JSON.stringify([day, clientId, name]);

/** To the nearest quarter hour. */
export const billableHours = (ms: number): number => Math.round(ms / 900_000) / 4;

const same = (a: string | null, b: string | null): boolean => (a ?? '') === (b ?? '');
const sameName = (a: string | null, b: string): boolean =>
  (a ?? '').trim().toLowerCase() === b.trim().toLowerCase();

const matches = (entry: RemoteEntry, slot: Slot, hours: number, text: string | null): boolean =>
  entry.client_id === slot.clientId &&
  entry.date === slot.day &&
  entry.project === slot.name &&
  entry.hours === hours &&
  same(entry.description, text);

export interface PlanInput {
  rows: ReportRow[];
  /** Descriptions by slotKey. */
  descriptions: Map<string, string>;
  /** Everything sent before for the days being planned. */
  sent: Sent[];
  clients: Client[];
  /** Entries for the same days, plus any we sent that have since moved to another day. */
  entries: RemoteEntry[];
  url: string;
}

export function makePlan(input: PlanInput): Plan {
  const entries = new Map(input.entries.map((e) => [e.id, e]));
  const sent = new Map(input.sent.map((s) => [slotKey(s), s]));
  const linked = new Set(input.sent.map((s) => s.entryId));
  const clientNames = new Map(input.clients.map((c) => [c.id, c.name]));
  const items: PlanItem[] = [];
  const wanted = new Set<string>();

  for (const row of input.rows) {
    if (!row.client || row.name === null) continue; // Personal: never billable.
    const slot = { day: row.day, clientId: row.client.id, name: row.name };
    const key = slotKey(slot);
    const hours = billableHours(row.suggested);
    const description = input.descriptions.get(key) ?? null;
    const before = sent.get(key);
    const others = input.entries.filter(
      (e) => e.client_id === slot.clientId && e.date === slot.day && !linked.has(e.id),
    );

    let outcome: Outcome;
    let entry: RemoteEntry | null = null;
    if (before && before.entryId !== null) {
      wanted.add(key);
      entry = entries.get(before.entryId) ?? null;
      if (!entry) outcome = 'deleted';
      else if (matches(entry, slot, hours, description)) outcome = 'same';
      else if (entry.invoice_id !== null) outcome = 'invoiced';
      else if (!matches(entry, slot, before.hours, before.description)) outcome = 'edited';
      else outcome = hours > 0 ? 'update' : 'stale';
    } else {
      // An earlier send was cut off. If it did arrive, take that entry over instead of repeating it.
      const arrived =
        before && others.find((e) => matches(e, slot, before.hours, before.description));
      if (hours === 0 && !arrived) outcome = 'short';
      else if (arrived) {
        entry = arrived;
        if (arrived.invoice_id !== null) outcome = 'invoiced';
        else outcome = hours > 0 ? 'update' : 'stale';
      } else if (others.some((e) => sameName(e.project, slot.name))) outcome = 'duplicate';
      else outcome = 'create';
    }
    if (clientNames.get(slot.clientId) !== row.client.name) outcome = 'client';

    const otherHours = others.filter((e) => e !== entry).reduce((sum, e) => sum + e.hours, 0);
    const { project: label, suggested: ms } = row;
    items.push({ ...slot, label, outcome, ms, hours, description, entry, otherHours });
  }

  // Sent before, but renamed, remapped or ignored since. Sending the new version as well would bill
  // the same time twice, so that whole day waits.
  for (const [key, before] of sent) {
    if (wanted.has(key) || before.entryId === null) continue;
    const entry = entries.get(before.entryId);
    if (!entry) continue;
    items.push({
      day: before.day,
      clientId: before.clientId,
      name: before.name,
      label: `${clientNames.get(before.clientId) ?? 'Unknown client'} / ${before.name}`,
      outcome: 'stale',
      ms: 0,
      hours: 0,
      description: before.description,
      entry,
      otherHours: 0,
    });
  }
  const blocked = new Set(items.filter((i) => i.outcome === 'stale').map((i) => i.day));
  for (const item of items) {
    if (isSend(item) && blocked.has(item.day)) item.outcome = 'held';
  }

  items.sort((a, b) => a.day.localeCompare(b.day) || a.label.localeCompare(b.label));
  const writes = items
    .filter(isSend)
    .map((i) => [slotKey(i), i.outcome, i.hours, i.description, i.entry]);
  const id = createHash('sha256')
    .update(JSON.stringify([input.url, writes]))
    .digest('hex')
    .slice(0, 10);
  return { id, items };
}

export const isSend = (item: PlanItem): boolean =>
  item.outcome === 'create' || item.outcome === 'update';

/** Sends one item. The attempt is saved first, so a crash can't lead to a duplicate later. */
export async function sendItem(
  item: PlanItem,
  timesheet: Timesheet,
  save: (sent: Sent) => void,
): Promise<void> {
  const { day, clientId, name, hours, description, entry } = item;
  const fields: EntryFields = {
    client_id: clientId,
    project: name,
    date: day,
    hours,
    description,
    rate: entry?.rate ?? null, // An update replaces the whole entry, so keep a rate you set.
  };
  const slot = { day, clientId, name };
  if (!entry) save({ ...slot, entryId: null, hours, description });
  const saved = entry
    ? await timesheet.updateEntry(entry.id, fields)
    : await timesheet.createEntry(fields);
  save({ ...slot, entryId: saved.id, hours, description });
  if (!matches(saved, slot, hours, description)) {
    throw new Error(`The timesheet app saved entry ${saved.id} differently from what was sent.`);
  }
}
