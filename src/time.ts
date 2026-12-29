// Turns recorded events into time. Pure functions: no files, no clock.

import type { LedgerEvent } from './ledger.ts';

export interface Rules {
  /** A longer gap before you act means you were away, and none of it counts. */
  idleMs: number;
  /** Silence inside a turn longer than this is a stall (a sleeping laptop), not work. */
  stallMs: number;
}

export const DEFAULT_RULES: Rules = { idleMs: 10 * 60_000, stallMs: 30 * 60_000 };

export interface Interval {
  start: number;
  end: number;
  who: 'you' | 'claude';
  project: string;
}

/** One turn measured two ways, to notice when the transcript format changes under us. */
export interface TurnCheck {
  derivedMs: number;
  reportedMs: number;
}

export interface Timeline {
  intervals: Interval[];
  /** Every moment you demonstrably did something. */
  actions: number[];
  checks: TurnCheck[];
}

const HUMAN = new Set(['prompt', 'queued', 'act', 'answer', 'stop']);

function readThread(events: LedgerEvent[], rules: Rules, out: Timeline): void {
  let turn: { start: number; prompted: boolean } | null = null;
  let waitingFor: string | null = null;
  let last: LedgerEvent | null = null; // Last event that marks activity by you or Claude.

  const add = (who: Interval['who'], start: number, end: number, project: string): void => {
    if (end > start) out.intervals.push({ start, end, who, project });
  };
  const claudeUntil = (event: LedgerEvent): void => {
    if (last && event.ts - last.ts <= rules.stallMs) add('claude', last.ts, event.ts, last.project);
  };
  const youUntil = (event: LedgerEvent): void => {
    if (last && event.ts - last.ts <= rules.idleMs) add('you', last.ts, event.ts, event.project);
  };

  for (const event of events) {
    if (HUMAN.has(event.kind)) out.actions.push(event.ts);

    // While a question is open, Claude is waiting for you, whatever else is logged meanwhile.
    if (waitingFor) {
      const resolved = event.kind === 'answer' && event.ref === waitingFor;
      if (event.kind === 'work' || (event.kind === 'answer' && !resolved)) continue;
      waitingFor = null;
      if (HUMAN.has(event.kind)) youUntil(event);
      last = event;
      if (resolved || event.kind === 'queued') continue;
      turn = null;
      if (event.kind === 'prompt' || event.kind === 'auto') {
        turn = { start: event.ts, prompted: true };
      }
      continue;
    }

    switch (event.kind) {
      case 'prompt':
      case 'auto':
        // If a turn is still open here, it died without an end record: stop it at its last event.
        if (event.kind === 'prompt') youUntil(event);
        turn = { start: event.ts, prompted: true };
        last = event;
        break;
      case 'act':
        if (turn) claudeUntil(event);
        else youUntil(event);
        last = event;
        break;
      case 'queued':
      case 'work':
      case 'ask':
      case 'answer':
        if (turn) claudeUntil(event);
        else {
          if (event.kind === 'queued') youUntil(event);
          turn = { start: event.ts, prompted: event.kind === 'queued' };
        }
        if (event.kind === 'ask') waitingFor = event.ref;
        last = event;
        break;
      case 'stop':
      case 'end':
        if (turn) {
          claudeUntil(event);
          if (event.kind === 'end' && event.durationMs !== null && turn.prompted) {
            out.checks.push({ derivedMs: event.ts - turn.start, reportedMs: event.durationMs });
          }
        }
        turn = null;
        last = event;
        break;
    }
  }
}

export function buildTimeline(events: LedgerEvent[], rules: Rules): Timeline {
  const threads = new Map<string, LedgerEvent[]>();
  for (const event of events) {
    const thread = threads.get(event.thread);
    if (thread) thread.push(event);
    else threads.set(event.thread, [event]);
  }
  const timeline: Timeline = { intervals: [], actions: [], checks: [] };
  for (const thread of threads.values()) {
    readThread(
      thread.sort((a, b) => a.ts - b.ts),
      rules,
      timeline,
    );
  }
  return timeline;
}

export interface Totals {
  /** Your time: reading, thinking and typing between turns. */
  you: number;
  /** Claude's time on this project, counting parallel work once. */
  claude: number;
  /** The part of claude when you weren't around. */
  away: number;
  /** Your time plus Claude's while you were around. Shared minutes are split between projects. */
  suggested: number;
}

export interface DayRow extends Totals {
  day: string;
  project: string;
}

/** Local calendar date, as YYYY-MM-DD. */
export function localDay(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function nextMidnight(ts: number): number {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

type Active = { you: number; claude: number };

/** Sweeps through time once, so overlapping work is never counted twice. */
export function summarize(timeline: Timeline, rules: Rules): DayRow[] {
  const changes: { ts: number; apply: () => void }[] = [];
  const active = new Map<string, Active>();
  let present = 0;

  for (const { start, end, who, project } of timeline.intervals) {
    const state = active.get(project) ?? { you: 0, claude: 0 };
    active.set(project, state);
    changes.push({ ts: start, apply: () => state[who]++ });
    changes.push({ ts: end, apply: () => state[who]-- });
  }
  for (const ts of timeline.actions) {
    changes.push({ ts: ts - rules.idleMs, apply: () => present++ });
    changes.push({ ts: ts + rules.idleMs, apply: () => present-- });
  }
  changes.sort((a, b) => a.ts - b.ts);

  const rows = new Map<string, DayRow>();
  const record = (start: number, end: number): void => {
    const busy = [...active].filter(([, s]) => s.you > 0 || s.claude > 0);
    const attended = busy.filter(([, s]) => s.you > 0 || present > 0).length;
    const day = localDay(start);
    for (const [project, state] of busy) {
      const key = `${day}\0${project}`;
      const row = rows.get(key) ?? { day, project, you: 0, claude: 0, away: 0, suggested: 0 };
      rows.set(key, row);
      const ms = end - start;
      if (state.you > 0) row.you += ms;
      if (state.claude > 0) row.claude += ms;
      if (state.you > 0 || present > 0) row.suggested += ms / attended;
      else row.away += ms;
    }
  };

  changes.forEach((change, i) => {
    change.apply();
    const until = changes[i + 1]?.ts ?? change.ts;
    for (let from = change.ts; from < until; ) {
      const to = Math.min(until, nextMidnight(from));
      record(from, to);
      from = to;
    }
  });
  return [...rows.values()].sort(
    (a, b) => a.day.localeCompare(b.day) || b.suggested - a.suggested || b.claude - a.claude,
  );
}
