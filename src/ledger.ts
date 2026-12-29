import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Mapping } from './mapping.ts';
import type { Sent, Slot } from './push.ts';
import type { Title, TranscriptEvent } from './transcript.ts';

export interface LedgerEvent extends TranscriptEvent {
  /** One transcript file: a session, or one subagent within it. */
  thread: string;
  project: string;
}

/** Time you added yourself, for work outside Claude Code. */
export interface ManualEntry {
  id: number;
  day: string;
  project: string;
  ms: number;
  note: string;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS files (
    path TEXT PRIMARY KEY,
    offset INTEGER NOT NULL,
    bad_lines INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    custom INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    uuid TEXT NOT NULL UNIQUE,
    thread TEXT NOT NULL,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    cwd TEXT NOT NULL,
    project TEXT NOT NULL,
    branch TEXT,
    ref TEXT,
    duration_ms INTEGER
  );
  CREATE TABLE IF NOT EXISTS mappings (
    path TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    client_id INTEGER,
    client_name TEXT,
    subfolders INTEGER NOT NULL,
    ignored INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS manual (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    day TEXT NOT NULL,
    project TEXT NOT NULL,
    ms INTEGER NOT NULL,
    note TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS descriptions (
    day TEXT NOT NULL,
    client_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    text TEXT NOT NULL,
    PRIMARY KEY (day, client_id, name)
  );
  CREATE TABLE IF NOT EXISTS sent (
    day TEXT NOT NULL,
    client_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    entry_id INTEGER,
    hours REAL NOT NULL,
    description TEXT,
    PRIMARY KEY (day, client_id, name)
  );
  CREATE INDEX IF NOT EXISTS events_thread ON events (thread, ts, id);
  CREATE INDEX IF NOT EXISTS events_ref ON events (ref) WHERE ref IS NOT NULL;
`;

/** Durable record of when things happened. It never holds prompt or reply text. */
export class Ledger {
  readonly #db: DatabaseSync;
  readonly #home: string;

  constructor(home: string) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const file = join(home, 'ledger.db');
    this.#home = home;
    this.#db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.#db.exec('PRAGMA busy_timeout = 5000');
    this.#db.exec('PRAGMA journal_mode = WAL');
    this.#db.exec(SCHEMA);
  }

  close(): void {
    this.#db.close();
  }

  transaction(work: () => void): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      work();
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  offset(path: string): number {
    const row = this.#db.prepare('SELECT offset FROM files WHERE path = ?').get(path);
    return row ? Number(row.offset) : 0;
  }

  saveOffset(path: string, offset: number, badLines: number): void {
    this.#db
      .prepare(
        `INSERT INTO files (path, offset, bad_lines) VALUES (?, ?, ?)
         ON CONFLICT (path) DO UPDATE
         SET offset = excluded.offset, bad_lines = bad_lines + excluded.bad_lines`,
      )
      .run(path, offset, badLines);
  }

  isAsk(ref: string): boolean {
    return (
      this.#db.prepare("SELECT 1 FROM events WHERE ref = ? AND kind = 'ask'").get(ref) !== undefined
    );
  }

  /** Returns false if the event was already recorded. */
  addEvent(e: LedgerEvent): boolean {
    const result = this.#db
      .prepare(
        `INSERT OR IGNORE INTO events
         (uuid, thread, ts, kind, cwd, project, branch, ref, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(e.uuid, e.thread, e.ts, e.kind, e.cwd, e.project, e.branch, e.ref, e.durationMs);
    return Number(result.changes) > 0;
  }

  /** A title you chose is never replaced by a generated one. */
  setTitle(thread: string, { title, custom }: Title): void {
    this.#db
      .prepare(
        `INSERT INTO threads (id, title, custom) VALUES (?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET title = excluded.title, custom = excluded.custom
         WHERE excluded.custom >= custom`,
      )
      .run(thread, title, custom ? 1 : 0);
  }

  title(thread: string): string | null {
    const row = this.#db.prepare('SELECT title FROM threads WHERE id = ?').get(thread);
    return row ? String(row.title) : null;
  }

  events(): LedgerEvent[] {
    return this.#db
      .prepare(
        `SELECT uuid, thread, ts, kind, cwd, project, branch, ref, duration_ms AS durationMs
         FROM events ORDER BY thread, ts, id`,
      )
      .all() as unknown as LedgerEvent[];
  }

  /** Every folder with recorded or manual time. */
  folders(): string[] {
    return this.#db
      .prepare('SELECT project FROM events UNION SELECT project FROM manual ORDER BY project')
      .all()
      .map((row) => String(row.project));
  }

  mappings(): Mapping[] {
    return this.#db
      .prepare('SELECT * FROM mappings ORDER BY path')
      .all()
      .map((row) => ({
        path: String(row.path),
        name: String(row.name),
        client:
          row.client_id === null
            ? null
            : { id: Number(row.client_id), name: String(row.client_name) },
        subfolders: row.subfolders === 1,
        ignored: row.ignored === 1,
      }));
  }

  saveMapping({ path, name, client, subfolders, ignored }: Mapping): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO mappings
         (path, name, client_id, client_name, subfolders, ignored) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(path, name, client?.id ?? null, client?.name ?? null, +subfolders, +ignored);
  }

  removeMapping(path: string): boolean {
    return Number(this.#db.prepare('DELETE FROM mappings WHERE path = ?').run(path).changes) > 0;
  }

  manualEntries(): ManualEntry[] {
    return this.#db
      .prepare('SELECT id, day, project, ms, note FROM manual ORDER BY day, id')
      .all() as unknown as ManualEntry[];
  }

  addManual({ day, project, ms, note }: Omit<ManualEntry, 'id'>): number {
    const result = this.#db
      .prepare('INSERT INTO manual (day, project, ms, note) VALUES (?, ?, ?, ?)')
      .run(day, project, ms, note);
    return Number(result.lastInsertRowid);
  }

  removeManual(id: number): boolean {
    return Number(this.#db.prepare('DELETE FROM manual WHERE id = ?').run(id).changes) > 0;
  }

  descriptions(): (Slot & { text: string })[] {
    return this.#db
      .prepare('SELECT day, client_id AS clientId, name, text FROM descriptions')
      .all() as unknown as (Slot & { text: string })[];
  }

  describe({ day, clientId, name }: Slot, text: string): void {
    this.#db
      .prepare(
        'INSERT OR REPLACE INTO descriptions (day, client_id, name, text) VALUES (?, ?, ?, ?)',
      )
      .run(day, clientId, name, text);
  }

  sent(): Sent[] {
    return this.#db
      .prepare(
        `SELECT day, client_id AS clientId, name, entry_id AS entryId, hours, description
         FROM sent ORDER BY day`,
      )
      .all() as unknown as Sent[];
  }

  saveSent({ day, clientId, name, entryId, hours, description }: Sent): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO sent
         (day, client_id, name, entry_id, hours, description) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(day, clientId, name, entryId, hours, description);
  }

  forgetSent({ day, clientId, name }: Slot): boolean {
    const result = this.#db
      .prepare('DELETE FROM sent WHERE day = ? AND client_id = ? AND name = ?')
      .run(day, clientId, name);
    return Number(result.changes) > 0;
  }

  /** Holds a lock for one push at a time. The system releases it if the process dies. */
  async exclusively<T>(work: () => Promise<T>): Promise<T> {
    const lock = new DatabaseSync(join(this.#home, 'push.lock'));
    try {
      try {
        lock.exec('BEGIN EXCLUSIVE');
      } catch {
        throw new Error('Another push is running. Try again when it finishes.');
      }
      return await work();
    } finally {
      lock.close();
    }
  }

  health(): { files: number; badLines: number } {
    const row = this.#db
      .prepare('SELECT COUNT(*) AS files, COALESCE(SUM(bad_lines), 0) AS bad FROM files')
      .get();
    return { files: Number(row?.files), badLines: Number(row?.bad) };
  }
}
