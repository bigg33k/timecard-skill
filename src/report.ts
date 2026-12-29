import type { LedgerEvent, ManualEntry } from './ledger.ts';
import { type Client, type Mapping, resolveProject } from './mapping.ts';
import {
  buildTimeline,
  localDay,
  type Rules,
  summarize,
  type Totals,
  type TurnCheck,
} from './time.ts';

export interface Range {
  from: string;
  to: string;
}

export interface ReportTotals extends Totals {
  /** Time you added yourself. Included in suggested. */
  added: number;
}

export interface ReportRow extends ReportTotals {
  day: string;
  project: string;
  name: string | null;
  client: Client | null;
  mapped: boolean;
}

export function buildRows(
  data: { events: LedgerEvent[]; manual: ManualEntry[]; mappings: Mapping[]; home: string },
  rules: Rules,
): ReportRow[] {
  const cache = new Map<string, ReturnType<typeof resolveProject>>();
  const projects = new Map<string, ReturnType<typeof resolveProject>>();
  const keyOf = (path: string): string => {
    const project = cache.get(path) ?? resolveProject(path, data.mappings, data.home);
    cache.set(path, project);
    projects.set(project.key, project);
    return project.key;
  };

  // Combine folders before adding up, so parallel work in two of them counts once.
  const events = data.events.map((e) => ({ ...e, project: keyOf(e.project) }));
  const rows = new Map<string, Totals & { day: string; project: string; added: number }>();
  for (const row of summarize(buildTimeline(events, rules), rules)) {
    rows.set(`${row.day} ${row.project}`, { ...row, added: 0 });
  }
  for (const { day, project: path, ms } of data.manual) {
    const project = keyOf(path);
    const key = `${day} ${project}`;
    const row = rows.get(key) ?? {
      day,
      project,
      you: 0,
      claude: 0,
      away: 0,
      added: 0,
      suggested: 0,
    };
    row.added += ms;
    row.suggested += ms;
    rows.set(key, row);
  }

  const result: ReportRow[] = [];
  for (const { day, project: key, you, claude, away, added, suggested } of rows.values()) {
    const project = projects.get(key);
    // Ignored time is dropped only now, so minutes shared with it aren't moved to a client.
    if (!project || project.ignored) continue;
    const { label, name, client, mapped } = project;
    result.push({ day, project: label, name, client, mapped, you, claude, away, added, suggested });
  }
  return result.sort(
    (a, b) => a.day.localeCompare(b.day) || b.suggested - a.suggested || b.claude - a.claude,
  );
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function parseDay(value: string): string {
  const date = new Date(`${value}T12:00:00`);
  if (!DAY.test(value) || Number.isNaN(date.getTime()) || localDay(date.getTime()) !== value) {
    throw new Error(`"${value}" is not a date. Use YYYY-MM-DD.`);
  }
  return value;
}

export function parseRange(name: string, now: Date, from?: string, to?: string): Range {
  const today = localDay(now.getTime());
  if (from || to) {
    const range = { from: from ? parseDay(from) : '0000-01-01', to: to ? parseDay(to) : today };
    if (range.from > range.to) throw new Error(`--from ${range.from} is after --to ${range.to}.`);
    return range;
  }
  const back = (days: number) =>
    localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, 12).getTime());
  switch (name) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday':
      return { from: back(1), to: back(1) };
    case 'week': // Monday to today
      return { from: back((now.getDay() + 6) % 7), to: today };
    case 'month':
      return { from: `${today.slice(0, 8)}01`, to: today };
    case 'all':
      return { from: '0000-01-01', to: today };
    default:
      throw new Error(`Unknown period "${name}". Use today, yesterday, week, month or all.`);
  }
}

export const inRange = <T extends { day: string }>(rows: T[], { from, to }: Range): T[] =>
  rows.filter((row) => row.day >= from && row.day <= to);

export function total(rows: ReportTotals[]): ReportTotals {
  const sum: ReportTotals = { you: 0, claude: 0, away: 0, added: 0, suggested: 0 };
  for (const row of rows) {
    sum.you += row.you;
    sum.claude += row.claude;
    sum.away += row.away;
    sum.added += row.added;
    sum.suggested += row.suggested;
  }
  return sum;
}

export function parseDuration(value: string): number {
  const match = /^(?:(\d+(?:\.\d+)?)h)?\s*(?:(\d+)m)?$/i.exec(value.trim());
  const minutes = Math.round(Number(match?.[1] ?? 0) * 60 + Number(match?.[2] ?? 0));
  if (!match || minutes <= 0 || minutes > 24 * 60) {
    throw new Error(`"${value}" is not a length of time. Use 45m, 1h30m or 1.5h, up to 24h.`);
  }
  return minutes * 60_000;
}

export function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes === 0) return ms > 0 ? '<1m' : '-';
  const h = Math.floor(minutes / 60);
  return h > 0 ? `${h}h ${String(minutes % 60).padStart(2, '0')}m` : `${minutes}m`;
}

/** Lines up columns. The first few are text and the rest are numbers. */
export function columns(lines: string[][], textColumns: number): string {
  const widths = lines[0]?.map((_, i) => Math.max(...lines.map((l) => l[i]?.length ?? 0))) ?? [];
  const pad = (cell: string, i: number) =>
    i < textColumns ? cell.padEnd(widths[i] ?? 0) : cell.padStart(widths[i] ?? 0);
  return lines.map((line) => line.map(pad).join('  ').trimEnd()).join('\n');
}

const cells = (t: ReportTotals): string[] =>
  [t.you, t.claude, t.away, t.added, t.suggested].map(duration);

export function reportTable(rows: ReportRow[]): string {
  if (rows.length === 0) return 'No time recorded for this period.';
  const lines = [['Day', 'Project', 'You', 'Claude', 'Claude (away)', 'Added', 'Suggested']];
  let day = '';
  for (const row of rows) {
    lines.push([row.day === day ? '' : row.day, row.project, ...cells(row)]);
    day = row.day;
  }
  lines.push(['Total', '', ...cells(total(rows))]);
  return columns(lines, 2);
}

export interface Health {
  files: number;
  badLines: number;
  events: number;
  actions: number;
  checks: TurnCheck[];
}

const MAX_DRIFT = 0.05;

/** Compares our numbers with Claude Code's own turn timer. */
export function diagnose(health: Health): { lines: string[]; problems: string[] } {
  const derived = health.checks.reduce((sum, c) => sum + c.derivedMs, 0);
  const reported = health.checks.reduce((sum, c) => sum + c.reportedMs, 0);
  // Per turn, so that errors in opposite directions can't cancel out.
  const off = health.checks.reduce((sum, c) => sum + Math.abs(c.derivedMs - c.reportedMs), 0);
  const drift = reported > 0 ? off / reported : 0;
  const problems: string[] = [];
  if (health.badLines > 0)
    problems.push(`${health.badLines} transcript lines were not valid JSON.`);
  if (health.events === 0) problems.push('No events were found in any transcript.');
  else if (health.actions === 0) problems.push('None of your prompts were recognised.');
  else if (health.checks.length === 0) problems.push('No turn timings were found to compare with.');
  if (drift > MAX_DRIFT) {
    problems.push('Turn times disagree with Claude Code. The transcript format may have changed.');
  }
  return {
    lines: [
      `Transcripts read:   ${health.files}`,
      `Events recorded:    ${health.events}`,
      `Turns compared:     ${health.checks.length}`,
      `Our turn total:     ${duration(derived)}`,
      `Claude Code's:      ${duration(reported)} (${(drift * 100).toFixed(1)}% difference)`,
    ],
    problems,
  };
}
