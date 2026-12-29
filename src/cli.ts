import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ingest } from './ingest.ts';
import { Ledger } from './ledger.ts';
import { findMapping, resolveProject, shorten } from './mapping.ts';
import { projectRoot } from './project.ts';
import { slotKey } from './push.ts';
import { makePreview, preparePlan, pushPlan } from './push-command.ts';
import {
  buildRows,
  columns,
  diagnose,
  duration,
  inRange,
  parseDay,
  parseDuration,
  parseRange,
  type Range,
  reportTable,
  total,
} from './report.ts';
import { buildTimeline, DEFAULT_RULES, localDay, type Rules } from './time.ts';
import { DEFAULT_URL, findClient, Timesheet } from './timesheet.ts';

const USAGE = `Usage: timecard <command>

Reports
  report [today|yesterday|week|month|all]   show time by day and project (default: today)
      --from YYYY-MM-DD, --to YYYY-MM-DD    a custom period
      --idle MINUTES                        gaps longer than this don't count (default: 10)
      --json                                machine-readable output, in milliseconds

Time outside Claude Code
  add TIME NOTE                             add time, such as: add 45m "Call about launch"
      --project FOLDER                      default: the current folder
      --date YYYY-MM-DD                     or yesterday (default: today)
  entries [period]                          list time you added
  remove ID                                 delete time you added

Projects
  projects                                  list folders and what they're mapped to
  clients                                   list clients in the timesheet app
  map FOLDER                                set the project a folder's time belongs to
      --client NAME                         a client in the timesheet app
      --name NAME                           project name (default: the folder's name)
      --subfolders                          also apply to folders inside it
      --ignore                              leave its time out of reports instead
  unmap FOLDER                              undo map

Billing (only projects mapped to a client)
  preview PERIOD                            show what push would send, without sending it
      --from YYYY-MM-DD, --to YYYY-MM-DD    a custom period
  describe DAY PROJECT TEXT                 set the invoice description for "Client / Project"
  push PERIOD --plan ID                     send exactly what that preview showed
  resend DAY PROJECT                        allow sending again after you deleted the entry

Upkeep
  ingest                                    copy new transcript data into the ledger
      --quiet                               print nothing on success
  doctor                                    check our numbers against Claude Code's

You            time between Claude finishing and your next action
Claude         time Claude spent working
Claude (away)  the part of that when you did nothing for a while before and after
Added          time you added yourself
Suggested      Added, your time, and Claude's while you were around, with overlaps counted once`;

const OPTIONS = {
  from: { type: 'string' },
  to: { type: 'string' },
  idle: { type: 'string' },
  json: { type: 'boolean' },
  project: { type: 'string' },
  date: { type: 'string' },
  client: { type: 'string' },
  name: { type: 'string' },
  subfolders: { type: 'boolean' },
  ignore: { type: 'boolean' },
  quiet: { type: 'boolean' },
  plan: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

type Option = keyof typeof OPTIONS;

/** What each command accepts, so a misplaced option is an error rather than silently ignored. */
const COMMANDS: Record<string, { min: number; max: number; options: Option[] }> = {
  report: { min: 0, max: 1, options: ['from', 'to', 'idle', 'json'] },
  add: { min: 2, max: 2, options: ['project', 'date'] },
  entries: { min: 0, max: 1, options: ['from', 'to'] },
  remove: { min: 1, max: 1, options: [] },
  projects: { min: 0, max: 0, options: [] },
  clients: { min: 0, max: 0, options: [] },
  map: { min: 1, max: 1, options: ['client', 'name', 'subfolders', 'ignore'] },
  unmap: { min: 1, max: 1, options: [] },
  preview: { min: 0, max: 1, options: ['from', 'to'] },
  describe: { min: 3, max: 3, options: [] },
  push: { min: 0, max: 1, options: ['from', 'to', 'plan'] },
  resend: { min: 2, max: 2, options: [] },
  ingest: { min: 0, max: 0, options: ['quiet'] },
  doctor: { min: 0, max: 0, options: [] },
};

function parse(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: OPTIONS,
  });
  const [command = 'report', ...args] = positionals;
  const spec = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (values.help) return { command: 'help', args, values };
  if (!spec) throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
  if (args.length < spec.min) {
    throw new Error(`"${command}" needs more information. See timecard --help.`);
  }
  if (args.length > spec.max) throw new Error(`Unexpected argument "${args[spec.max]}".`);
  for (const option of Object.keys(values) as Option[]) {
    if (!spec.options.includes(option)) {
      throw new Error(`--${option} doesn't apply to "${command}".`);
    }
  }
  if (args.length > 0 && (values.from || values.to)) {
    throw new Error(`Use either "${args[0]}" or --from and --to, not both.`);
  }
  return { command, args, values };
}

function rulesFrom(idle: string | undefined): Rules {
  if (idle === undefined) return DEFAULT_RULES;
  const minutes = Number(idle);
  if (!(minutes >= 1 && minutes <= 240)) {
    throw new Error('--idle must be a number of minutes from 1 to 240.');
  }
  return { ...DEFAULT_RULES, idleMs: minutes * 60_000 };
}

function parseEntryDay(value: string, now: Date): string {
  if (value === 'today' || value === 'yesterday') return parseRange(value, now).from;
  const day = parseDay(value);
  if (day > localDay(now.getTime())) throw new Error(`${day} is in the future.`);
  return day;
}

/** Folders are accepted if they exist or have recorded time, which catches typing mistakes. */
function findFolder(value: string, ledger: Ledger): string {
  const path = resolve(value);
  const known = [...ledger.folders(), ...ledger.mappings().map((m) => m.path)];
  if (known.includes(path)) return path;
  if (existsSync(path)) return realpathSync(path);
  throw new Error(`There is no folder ${path}, and no time recorded for it.`);
}

function required(value: string | undefined, what: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new Error(`${what} can't be empty.`);
  return trimmed;
}

export async function run(
  argv: string[],
  env: NodeJS.ProcessEnv,
  print: (line: string) => void,
): Promise<number> {
  const { command, args, values } = parse(argv);
  if (command === 'help') {
    print(USAGE);
    return 0;
  }
  const now = new Date();
  const home = env.HOME ?? homedir();
  const timesheet = new Timesheet(env.TIMECARD_TIMESHEET_URL ?? DEFAULT_URL);

  if (command === 'clients') {
    const clients = await timesheet.clients();
    print(clients.map((c) => c.name).join('\n') || 'The timesheet app has no clients.');
    return 0;
  }

  // Check everything you typed before touching any files.
  const rules = rulesFrom(values.idle);
  const defaultPeriod = command === 'entries' ? 'all' : 'today';
  const period = ['report', 'entries', 'preview', 'push'].includes(command) ? args[0] : undefined;
  const range: Range = parseRange(period ?? defaultPeriod, now, values.from, values.to);
  const ms = command === 'add' ? parseDuration(args[0] ?? '') : 0;
  const note = command === 'add' ? required(args[1], 'The note') : '';
  const billing = command === 'preview' || command === 'push';
  if (billing && !period && !values.from) {
    throw new Error(`Say which period to ${command}, such as "week" or --from YYYY-MM-DD.`);
  }
  if (command === 'push' && !values.plan) {
    throw new Error('push needs --plan with the ID that preview printed.');
  }
  const named = command === 'describe' || command === 'resend';
  const day = parseEntryDay((named ? args[0] : values.date) ?? 'today', now);
  const text = command === 'describe' ? required(args[2], 'The description') : '';
  if (command === 'map') {
    if (values.ignore && (values.client !== undefined || values.name !== undefined)) {
      throw new Error("--ignore can't be combined with --client or --name.");
    }
    if (values.client !== undefined) required(values.client, '--client');
    if (values.name !== undefined) required(values.name, '--name');
  }
  if (command === 'remove' && !/^\d+$/.test(args[0] ?? '')) {
    throw new Error(`"${args[0]}" is not an entry number. Run "timecard entries" to see them.`);
  }

  const ledger = new Ledger(env.TIMECARD_HOME ?? join(home, '.timecard'));
  const ingestNew = () => ingest(ledger, env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'));
  const labelOf = (path: string) => resolveProject(path, ledger.mappings(), home).label;
  const reportRows = () => {
    const data = {
      events: ledger.events(),
      manual: ledger.manualEntries(),
      mappings: ledger.mappings(),
      home,
    };
    return inRange(buildRows(data, rules), range);
  };
  try {
    switch (command) {
      case 'ingest': {
        const added = ingestNew();
        if (!values.quiet) {
          print(`Recorded ${added.events} new events from ${added.files} transcripts.`);
        }
        return 0;
      }

      case 'doctor': {
        ingestNew();
        const events = ledger.events();
        const timeline = buildTimeline(events, rules);
        const { lines, problems } = diagnose({
          ...ledger.health(),
          events: events.length,
          actions: timeline.actions.length,
          checks: timeline.checks,
        });
        for (const line of lines) print(line);
        for (const problem of problems) print(`Problem: ${problem}`);
        if (problems.length === 0) print('No problems found.');
        return problems.length > 0 ? 1 : 0;
      }

      case 'add': {
        const project = values.project
          ? findFolder(values.project, ledger)
          : projectRoot(process.cwd());
        const id = ledger.addManual({ day, project, ms, note });
        print(`Added entry ${id}: ${duration(ms)} on ${day} to ${labelOf(project)}.`);
        return 0;
      }

      case 'entries': {
        const entries = inRange(ledger.manualEntries(), range);
        const lines = entries.map((e) => [
          String(e.id),
          e.day,
          duration(e.ms),
          labelOf(e.project),
          e.note,
        ]);
        if (lines.length === 0) print('No time added for this period.');
        else print(columns([['ID', 'Day', 'Time', 'Project', 'Note'], ...lines], 5));
        return 0;
      }

      case 'remove': {
        const id = Number(args[0]);
        const entry = ledger.manualEntries().find((e) => e.id === id);
        if (!entry || !ledger.removeManual(id)) throw new Error(`There is no entry ${id}.`);
        print(
          `Removed entry ${id}: ${duration(entry.ms)} on ${entry.day} to ` +
            `${labelOf(entry.project)}, "${entry.note}".`,
        );
        return 0;
      }

      case 'projects': {
        ingestNew();
        const mappings = ledger.mappings();
        const paths = new Set([...ledger.folders(), ...mappings.map((m) => m.path)]);
        const lines = [...paths].sort().map((path) => {
          const m = findMapping(path, mappings);
          if (!m) return [shorten(path, home), '-', '-', 'not mapped'];
          const how = m.path !== path ? `from ${shorten(m.path, home)}` : '';
          const status = m.ignored ? 'ignored' : 'mapped';
          const scope = m.path === path && m.subfolders ? 'with subfolders' : how;
          return [
            shorten(path, home),
            m.ignored ? '-' : (m.client?.name ?? 'no client'),
            m.ignored ? '-' : m.name,
            [status, scope].filter(Boolean).join(', '),
          ];
        });
        if (lines.length === 0) print('No projects recorded yet.');
        else print(columns([['Folder', 'Client', 'Project', 'Status'], ...lines], 4));
        return 0;
      }

      case 'map': {
        ingestNew();
        const path = findFolder(args[0] ?? '', ledger);
        const client =
          values.client === undefined ? null : findClient(await timesheet.clients(), values.client);
        const name = values.name?.trim() ?? basename(path);
        const [subfolders, ignored] = [values.subfolders ?? false, values.ignore ?? false];
        ledger.saveMapping({ path, name, client, subfolders, ignored });
        const where = `${shorten(path, home)}${subfolders ? ' and its subfolders' : ''}`;
        print(ignored ? `Ignoring ${where}.` : `Mapped ${where} to ${labelOf(path)}.`);
        return 0;
      }

      case 'unmap': {
        const path = findFolder(args[0] ?? '', ledger);
        if (!ledger.removeMapping(path)) throw new Error(`${path} has no mapping of its own.`);
        print(`Removed the mapping for ${shorten(path, home)}.`);
        return 0;
      }

      case 'preview': {
        ingestNew();
        const plan = await preparePlan(ledger, timesheet, reportRows(), range);
        const today = localDay(now.getTime());
        for (const line of makePreview(plan, ledger, home, today)) print(line);
        return 0;
      }

      case 'push':
        return await ledger.exclusively(async () => {
          ingestNew();
          const plan = await preparePlan(ledger, timesheet, reportRows(), range);
          if (plan.id !== values.plan) {
            throw new Error(
              'Something changed since that preview, so nothing was sent. Preview again.',
            );
          }
          return pushPlan(plan, ledger, timesheet, print);
        });

      case 'describe':
      case 'resend': {
        const label = args[1] ?? '';
        const target = ledger
          .mappings()
          .find((m) => m.client && `${m.client.name} / ${m.name}` === label);
        if (!target?.client) {
          throw new Error(`"${label}" is not mapped to a client. Write it as in the preview.`);
        }
        const slot = { day, clientId: target.client.id, name: target.name };
        if (command === 'describe') {
          ledger.describe(slot, text);
          print(`Description for ${label} on ${day}: ${text}`);
        } else {
          const sent = ledger.sent().find((s) => slotKey(s) === slotKey(slot));
          if (!sent) throw new Error(`Nothing was sent for ${label} on ${day}.`);
          if (sent.entryId !== null && (await timesheet.entry(sent.entryId))) {
            throw new Error(
              `Entry ${sent.entryId} is still in the timesheet app. Delete it there first.`,
            );
          }
          ledger.forgetSent(slot);
          print(`${label} on ${day} can be sent again. Preview it first.`);
        }
        return 0;
      }

      default: {
        ingestNew();
        const rows = reportRows();
        if (values.json) print(JSON.stringify({ ...range, rows, total: total(rows) }, null, 2));
        else print(reportTable(rows));
        return 0;
      }
    }
  } finally {
    ledger.close();
  }
}
