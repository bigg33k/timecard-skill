import { closeSync, existsSync, fstatSync, globSync, openSync, readSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Ledger } from './ledger.ts';
import { projectRoot } from './project.ts';
import { parseEvent, parseTitle } from './transcript.ts';

export interface IngestResult {
  files: number;
  events: number;
}

/** Reads from offset up to the last complete line, since a session may be mid-write. */
function readNewLines(path: string, offset: number): { lines: string[]; next: number } {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const start = size < offset ? 0 : offset; // Shorter than before: it was rewritten.
    const buffer = Buffer.alloc(size - start);
    const read = readSync(fd, buffer, 0, buffer.length, start);
    const end = buffer.subarray(0, read).lastIndexOf(0x0a) + 1;
    const lines = buffer.toString('utf8', 0, end).split('\n');
    return { lines: lines.filter((line) => line.trim() !== ''), next: start + end };
  } finally {
    closeSync(fd);
  }
}

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** Copies anything new from Claude Code's transcripts into the ledger. Safe to repeat. */
export function ingest(ledger: Ledger, claudeDir: string): IngestResult {
  const projects = join(claudeDir, 'projects');
  if (!existsSync(projects)) throw new Error(`No Claude Code transcripts found in ${projects}`);

  const roots = new Map<string, string>();
  const rootOf = (cwd: string): string => {
    const root = roots.get(cwd) ?? projectRoot(cwd);
    roots.set(cwd, root);
    return root;
  };

  const result: IngestResult = { files: 0, events: 0 };
  for (const relative of globSync('**/*.jsonl', { cwd: projects }).sort()) {
    const path = join(projects, relative);
    // <project>/<session>.jsonl is a session. Anything deeper belongs to a subagent.
    const parts = relative.split('/');
    const subagent = parts.length > 2;
    const thread = parts.slice(1, -1).concat(basename(relative, '.jsonl')).join('/');

    ledger.transaction(() => {
      const offset = ledger.offset(path);
      const { lines, next } = readNewLines(path, offset);
      if (next === offset) return;
      let badLines = 0;
      for (const line of lines) {
        const record = parseJson(line);
        if (record === undefined) badLines++;
        const title = parseTitle(record);
        if (title) ledger.setTitle(thread, title);
        const event = parseEvent(record, { subagent, isAsk: (id) => ledger.isAsk(id) });
        if (event && ledger.addEvent({ ...event, thread, project: rootOf(event.cwd) })) {
          result.events++;
        }
      }
      ledger.saveOffset(path, next, badLines);
      result.files++;
    });
  }
  return result;
}
