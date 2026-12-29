import type { Client } from './mapping.ts';

export const DEFAULT_URL = 'http://localhost:3001';

export interface EntryFields {
  client_id: number | null;
  project: string | null;
  date: string;
  hours: number;
  description: string | null;
  rate: number | null;
}

export interface RemoteEntry extends EntryFields {
  id: number;
  invoice_id: number | null;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** The timesheet app's API. */
export class Timesheet {
  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  async #request(method: string, path: string, body?: EntryFields): Promise<unknown> {
    try {
      const response = await fetch(new URL(path, this.url), {
        method,
        signal: AbortSignal.timeout(5000),
        ...(body && {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      });
      if (response.status === 404 && method === 'GET') return null;
      if (!response.ok) throw new Error(`it answered with status ${response.status}`);
      return await response.json();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`The timesheet app at ${this.url} could not be used: ${reason}`);
    }
  }

  #entry(value: unknown): RemoteEntry {
    if (
      !isObject(value) ||
      !Number.isInteger(value.id) ||
      typeof value.date !== 'string' ||
      typeof value.hours !== 'number' ||
      value.invoice_id === undefined
    ) {
      throw this.#unexpected();
    }
    const { id, client_id, project, date, hours, description, rate, invoice_id } = value;
    return { id, client_id, project, date, hours, description, rate, invoice_id } as RemoteEntry;
  }

  #unexpected(): Error {
    return new Error(`${this.url} does not look like the timesheet app.`);
  }

  async clients(): Promise<Client[]> {
    const body = await this.#request('GET', '/api/clients');
    if (!Array.isArray(body)) throw this.#unexpected();
    return body
      .filter((c) => Number.isInteger(c?.id) && typeof c?.name === 'string')
      .map(({ id, name }) => ({ id, name }));
  }

  async entries(from: string, to: string): Promise<RemoteEntry[]> {
    const body = await this.#request('GET', `/api/time-entries?from=${from}&to=${to}`);
    if (!Array.isArray(body)) throw this.#unexpected();
    return body.map((e) => this.#entry(e));
  }

  /** Returns null if it doesn't exist. */
  async entry(id: number): Promise<RemoteEntry | null> {
    const body = await this.#request('GET', `/api/time-entries/${id}`);
    return body === null ? null : this.#entry(body);
  }

  async createEntry(fields: EntryFields): Promise<RemoteEntry> {
    return this.#entry(await this.#request('POST', '/api/time-entries', fields));
  }

  async updateEntry(id: number, fields: EntryFields): Promise<RemoteEntry> {
    return this.#entry(await this.#request('PUT', `/api/time-entries/${id}`, fields));
  }
}

export function findClient(clients: Client[], name: string): Client {
  const wanted = name.trim().toLowerCase();
  const matches = clients.filter((c) => c.name.trim().toLowerCase() === wanted);
  if (matches.length === 1 && matches[0]) return matches[0];
  throw new Error(
    matches.length > 1
      ? `More than one client is called "${name}". Rename one in the timesheet app.`
      : `No client is called "${name}". Run "timecard clients" to see them.`,
  );
}
