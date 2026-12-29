import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import type { LedgerEvent } from '../src/ledger.ts';
import type { Kind } from '../src/transcript.ts';

export const MIN = 60_000;

export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'timecard-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export type Step = [minute: number, kind: Kind, extra?: Partial<LedgerEvent>];

/** Ledger events for one thread, timed in minutes from a base. */
export function events(base: number, thread: string, steps: Step[]): LedgerEvent[] {
  return steps.map(([minute, kind, extra], i) => ({
    uuid: `${thread}-${i}`,
    ts: base + minute * MIN,
    kind,
    cwd: '/work/app',
    project: '/work/app',
    branch: null,
    ref: null,
    durationMs: null,
    thread,
    ...extra,
  }));
}

type Json = Record<string, unknown>;

/** Builds transcript records shaped like Claude Code's, with made-up content. */
export class FakeSession {
  #n = 0;
  readonly #base: number;
  readonly #id: string;
  readonly #cwd: string;

  constructor(base: number, id: string, cwd: string) {
    this.#base = base;
    this.#id = id;
    this.#cwd = cwd;
  }

  record(minute: number, fields: Json): Json {
    return {
      uuid: `${this.#id}-${this.#n++}`,
      sessionId: this.#id,
      timestamp: new Date(this.#base + minute * MIN).toISOString(),
      cwd: this.#cwd,
      gitBranch: 'main',
      entrypoint: 'cli',
      ...fields,
    };
  }

  prompt(minute: number, extra: Json = {}): Json {
    return this.record(minute, {
      type: 'user',
      origin: { kind: 'human' },
      promptSource: 'typed',
      message: { role: 'user', content: 'SECRET-PROMPT-TEXT' },
      ...extra,
    });
  }

  local(minute: number, content: string, extra: Json = {}): Json {
    return this.record(minute, { type: 'user', message: { role: 'user', content }, ...extra });
  }

  reply(minute: number, extra: Json = {}): Json {
    const content = [{ type: 'text', text: 'SECRET-REPLY-TEXT' }];
    return this.record(minute, {
      type: 'assistant',
      message: { role: 'assistant', model: 'claude-test', content },
      ...extra,
    });
  }

  tool(minute: number, name: string, id: string): Json {
    const content = [{ type: 'tool_use', id, name, input: {} }];
    return this.reply(minute, { message: { role: 'assistant', model: 'claude-test', content } });
  }

  result(minute: number, id: string): Json {
    const content = [{ type: 'tool_result', tool_use_id: id, content: 'ok' }];
    return this.record(minute, { type: 'user', message: { role: 'user', content } });
  }

  end(minute: number, minutes: number): Json {
    return this.record(minute, {
      type: 'system',
      subtype: 'turn_duration',
      durationMs: minutes * MIN,
    });
  }
}

export function append(path: string, records: Json[]): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, records.map((r) => `${JSON.stringify(r)}\n`).join(''));
}
