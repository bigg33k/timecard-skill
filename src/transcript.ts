// The only module that knows the shape of Claude Code's transcript files. That format is internal
// and undocumented, so everything here tolerates missing or unknown fields.

export type Kind =
  | 'prompt' // you sent a prompt, which starts a turn
  | 'queued' // you sent a prompt while Claude was still working
  | 'act' // you did something that doesn't start a turn, such as a ! command
  | 'auto' // something other than you started a turn, such as a finished background task
  | 'work' // Claude replied or a tool returned
  | 'ask' // Claude asked you a question and is waiting
  | 'answer' // you answered it
  | 'stop' // you interrupted Claude
  | 'end'; // the turn finished

export interface TranscriptEvent {
  uuid: string;
  ts: number;
  kind: Kind;
  cwd: string;
  branch: string | null;
  /** Tool use id, for ask and answer. */
  ref: string | null;
  /** Claude Code's own measure of the turn, for end. */
  durationMs: number | null;
}

export interface Title {
  title: string;
  custom: boolean;
}

type Json = Record<string, unknown>;

const WAITS_FOR_USER = new Set(['AskUserQuestion', 'ExitPlanMode']);

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null;
const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

function blocks(record: Json): Json[] {
  const content = isObject(record.message) ? record.message.content : null;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content.filter(isObject) : [];
}

type Classified = { kind: Kind; ref?: string | null };

function classifyUser(record: Json, isAsk: (id: string) => boolean): Classified | null {
  const content = blocks(record);
  const results = content.filter((b) => b.type === 'tool_result');
  if (results.length > 0) {
    const answered = results.map((b) => text(b.tool_use_id)).find((id) => id !== null && isAsk(id));
    return answered ? { kind: 'answer', ref: answered } : { kind: 'work' };
  }
  if (record.isMeta === true || record.isCompactSummary === true) return null;

  const origin = isObject(record.origin) ? record.origin.kind : null;
  if (origin === 'human') {
    // Scripts that run `claude -p` are not you at the keyboard.
    if (text(record.entrypoint)?.startsWith('sdk')) return { kind: 'auto' };
    return { kind: record.promptSource === 'queued' ? 'queued' : 'prompt' };
  }
  if (origin) return { kind: 'auto' };

  const first = text(content.find((b) => b.type === 'text')?.text) ?? '';
  if (first.startsWith('[Request interrupted')) return { kind: 'stop' };
  if (first.startsWith('<bash-input') || first.startsWith('<command-name')) return { kind: 'act' };
  return null;
}

function classify(record: Json, isAsk: (id: string) => boolean): Classified | null {
  if (record.type === 'user') return classifyUser(record, isAsk);
  if (record.type === 'assistant') {
    // Placeholders written locally, for example when an old session is resumed. Not Claude working.
    if (isObject(record.message) && record.message.model === '<synthetic>') return null;
    const ask = blocks(record).find(
      (b) => b.type === 'tool_use' && WAITS_FOR_USER.has(String(b.name)),
    );
    return ask ? { kind: 'ask', ref: text(ask.id) } : { kind: 'work' };
  }
  if (record.type === 'system' && record.subtype === 'turn_duration') return { kind: 'end' };
  return null;
}

/** Returns null for records that say nothing about time. */
export function parseEvent(
  record: unknown,
  options: { subagent: boolean; isAsk: (id: string) => boolean },
): TranscriptEvent | null {
  if (!isObject(record)) return null;
  const uuid = text(record.uuid);
  const cwd = text(record.cwd);
  const ts = Date.parse(text(record.timestamp) ?? '');
  if (!uuid || !cwd || Number.isNaN(ts)) return null;

  const found = classify(record, options.isAsk);
  if (!found) return null;
  return {
    uuid,
    ts,
    // Nothing in a subagent's transcript is typed by you: its prompts come from Claude.
    kind: options.subagent ? 'work' : found.kind,
    cwd,
    branch: text(record.gitBranch),
    ref: options.subagent ? null : (found.ref ?? null),
    durationMs:
      found.kind === 'end' && typeof record.durationMs === 'number' ? record.durationMs : null,
  };
}

export function parseTitle(record: unknown): Title | null {
  if (!isObject(record)) return null;
  const custom = record.type === 'custom-title' ? text(record.customTitle) : null;
  if (custom) return { title: custom, custom: true };
  const ai = record.type === 'ai-title' ? text(record.aiTitle) : null;
  return ai ? { title: ai, custom: false } : null;
}
