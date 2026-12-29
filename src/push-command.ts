import type { Ledger } from './ledger.ts';
import { resolveProject } from './mapping.ts';
import {
  isSend,
  makePlan,
  type Outcome,
  type Plan,
  type PlanItem,
  sendItem,
  slotKey,
} from './push.ts';
import { columns, duration, inRange, type Range, type ReportRow } from './report.ts';
import { localDay } from './time.ts';
import type { Timesheet } from './timesheet.ts';

export async function preparePlan(
  ledger: Ledger,
  timesheet: Timesheet,
  rows: ReportRow[],
  range: Range,
): Promise<Plan> {
  const sent = inRange(ledger.sent(), range);
  const [clients, entries] = await Promise.all([
    timesheet.clients(),
    timesheet.entries(range.from, range.to),
  ]);
  // Entries you moved to a day outside this period are edited, not deleted.
  const listed = new Set(entries.map((e) => e.id));
  for (const { entryId } of sent) {
    if (entryId === null || listed.has(entryId)) continue;
    const moved = await timesheet.entry(entryId);
    if (moved) entries.push(moved);
  }

  // Notes on time you added are the starting point. A description you set replaces them.
  const mappings = ledger.mappings();
  const notes = new Map<string, string[]>();
  for (const { day, project, note } of ledger.manualEntries()) {
    const { client, name } = resolveProject(project, mappings, '');
    if (!client || name === null) continue;
    const key = slotKey({ day, clientId: client.id, name });
    notes.set(key, [...(notes.get(key) ?? []), note]);
  }
  const descriptions = new Map([...notes].map(([key, list]) => [key, list.join('; ')]));
  for (const d of ledger.descriptions()) descriptions.set(slotKey(d), d.text);

  const plan = makePlan({ rows, descriptions, sent, clients, entries, url: timesheet.url });
  // If a reply was lost, the app has our change but we don't know it. Catch up, so that it isn't
  // mistaken for an edit of yours later.
  for (const item of plan.items) {
    if (item.outcome === 'same' && item.entry) ledger.saveSent({ ...item, entryId: item.entry.id });
  }
  return plan;
}

const REASONS: Record<Exclude<Outcome, 'create' | 'update' | 'same'>, string> = {
  short: 'rounds to zero',
  invoiced: 'already invoiced, so left alone',
  edited: 'you changed this entry in the timesheet app, so left alone',
  deleted: 'you deleted this entry in the timesheet app (use resend to allow it again)',
  duplicate: 'the timesheet app already has an entry for this project that day',
  stale: 'sent before, but no longer matches. Delete that entry in the timesheet app',
  held: 'waiting until the outdated entry for that day is deleted, to avoid billing twice',
  client: 'the client was renamed or removed in the timesheet app. Map the folder again',
};

function reason(item: PlanItem): string {
  const { outcome, entry, hours, ms } = item;
  const text = REASONS[outcome as keyof typeof REASONS];
  if (outcome === 'short') return `${duration(ms)} ${text}`;
  if (entry && outcome !== 'stale') return `${text} (there: ${entry.hours}h, recorded: ${hours}h)`;
  return entry ? `${text} (entry ${entry.id}, ${entry.hours}h)` : text;
}

/** Session titles, to help write a description. */
function sessionTitles(ledger: Ledger, items: PlanItem[], home: string): Map<string, Set<string>> {
  const mappings = ledger.mappings();
  const titles = new Map(items.map((item) => [slotKey(item), new Set<string>()]));
  for (const event of ledger.events()) {
    const { client, name } = resolveProject(event.project, mappings, home);
    if (!client || name === null) continue;
    const found = titles.get(slotKey({ day: localDay(event.ts), clientId: client.id, name }));
    const title = found && ledger.title(event.thread);
    if (title) found.add(title);
  }
  return titles;
}

export function makePreview(plan: Plan, ledger: Ledger, home: string, today: string): string[] {
  const sends = plan.items.filter(isSend);
  const skipped = plan.items.filter((i) => !isSend(i) && i.outcome !== 'same');
  const same = plan.items.filter((i) => i.outcome === 'same').length;
  const lines: string[] = [];

  if (sends.length > 0) {
    const rows = sends.map((i) => {
      const change = i.outcome === 'create' ? 'new' : `was ${i.entry?.hours}h`;
      return [i.day, i.label, change, i.description ?? '(none)', duration(i.ms), `${i.hours}h`];
    });
    const total = sends.reduce((sum, i) => sum + i.hours, 0);
    const header = ['Day', 'Project', 'Change', 'Description', 'Recorded', 'Billed'];
    lines.push(columns([header, ...rows, ['Total', '', '', '', '', `${total}h`]], 4));

    const titles = sessionTitles(ledger, sends, home);
    for (const item of sends) {
      const where = `${item.day} ${item.label}`;
      const about = [...(titles.get(slotKey(item)) ?? [])];
      if (!item.description && about.length > 0)
        lines.push(`Sessions, ${where}: ${about.join('; ')}`);
      if (item.otherHours > 0) {
        lines.push(`Note, ${where}: this client already has ${item.otherHours}h that day.`);
      }
    }
    if (sends.some((i) => i.day === today)) {
      lines.push("Note: today isn't over. You can push again later to update it.");
    }
  }
  if (skipped.length > 0) {
    lines.push('Not sending:');
    for (const item of skipped) lines.push(`  ${item.day} ${item.label}: ${reason(item)}`);
  }
  if (same > 0) lines.push(`Already up to date: ${same}`);
  lines.push(sends.length > 0 ? `Nothing has been sent. Plan ID: ${plan.id}` : 'Nothing to send.');
  return lines;
}

export async function pushPlan(
  plan: Plan,
  ledger: Ledger,
  timesheet: Timesheet,
  print: (line: string) => void,
): Promise<number> {
  const sends = plan.items.filter(isSend);
  let done = 0;
  for (const item of sends) {
    try {
      await sendItem(item, timesheet, (sent) => ledger.saveSent(sent));
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Stopped at ${item.day} ${item.label} after sending ${done} of ${sends.length}. ${why}\n` +
          'Preview again before retrying.',
      );
    }
    done++;
    const verb = item.outcome === 'create' ? 'Added' : 'Updated';
    print(`${verb} ${item.day} ${item.label}: ${item.hours}h`);
  }
  print(done === 0 ? 'Nothing to send.' : `Sent ${done} of ${sends.length}.`);
  return 0;
}
