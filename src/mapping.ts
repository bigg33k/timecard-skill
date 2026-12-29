// Which client and project name a folder's time belongs to.

export interface Client {
  id: number;
  name: string;
}

export interface Mapping {
  path: string;
  name: string;
  client: Client | null;
  /** Also applies to folders below, unless they have a mapping of their own. */
  subfolders: boolean;
  /** Leave this folder's time out of reports. */
  ignored: boolean;
}

export interface Project {
  /** Folders with the same key are reported as one project. */
  key: string;
  label: string;
  /** Null if the folder has no project name of its own. */
  name: string | null;
  client: Client | null;
  mapped: boolean;
  ignored: boolean;
}

export function findMapping(path: string, mappings: Mapping[]): Mapping | null {
  let best: Mapping | null = null;
  for (const m of mappings) {
    const applies = m.path === path || (m.subfolders && path.startsWith(`${m.path}/`));
    if (applies && (!best || m.path.length > best.path.length)) best = m;
  }
  return best;
}

export const shorten = (path: string, home: string): string =>
  path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;

export function resolveProject(path: string, mappings: Mapping[], home: string): Project {
  const m = findMapping(path, mappings);
  if (!m || m.ignored) {
    const label = shorten(path, home);
    return { key: path, label, name: null, client: null, mapped: m !== null, ignored: m !== null };
  }
  return {
    key: JSON.stringify([m.client?.id ?? null, m.name]),
    label: m.client ? `${m.client.name} / ${m.name}` : m.name,
    name: m.name,
    client: m.client,
    mapped: true,
    ignored: false,
  };
}
