import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { ingest } from '../src/ingest.ts';
import { Ledger } from '../src/ledger.ts';
import { projectRoot } from '../src/project.ts';
import { append, FakeSession, tempDir } from './helpers.ts';

const BASE = Date.UTC(2026, 0, 5, 12);

function setup(t: TestContext) {
  const dir = tempDir(t);
  const app = join(dir, 'app');
  mkdirSync(join(app, '.git'), { recursive: true });
  const claude = join(dir, 'claude');
  const home = join(dir, 'home');
  const ledger = new Ledger(home);
  t.after(() => ledger.close());
  const file = join(claude, 'projects', '-app', 's1.jsonl');
  return { app, claude, home, ledger, file, session: new FakeSession(BASE, 's1', app) };
}

test('ingests only what is new', (t) => {
  const { claude, ledger, file, session } = setup(t);
  append(file, [session.prompt(0), session.reply(1)]);
  assert.deepEqual(ingest(ledger, claude), { files: 1, events: 2 });
  assert.deepEqual(ingest(ledger, claude), { files: 0, events: 0 });
  append(file, [session.end(2, 2)]);
  assert.deepEqual(ingest(ledger, claude), { files: 1, events: 1 });
  assert.deepEqual(
    ledger.events().map((e) => e.kind),
    ['prompt', 'work', 'end'],
  );
});

test('leaves a half-written line for next time', (t) => {
  const { claude, ledger, file, session } = setup(t);
  append(file, [session.prompt(0)]);
  const line = JSON.stringify(session.reply(1, { note: 'é' }));
  appendFileSync(file, line.slice(0, 40));
  assert.equal(ingest(ledger, claude).events, 1);
  appendFileSync(file, `${line.slice(40)}\n`);
  assert.equal(ingest(ledger, claude).events, 1);
  assert.equal(ledger.health().badLines, 0);
});

test('records copied into another session, or a rewritten file, are not counted twice', (t) => {
  const { claude, ledger, file, session } = setup(t);
  const records = [session.prompt(0), session.reply(1)];
  append(file, records);
  append(join(claude, 'projects', '-app', 's2.jsonl'), records);
  assert.equal(ingest(ledger, claude).events, 2);
  writeFileSync(file, `${JSON.stringify(records[0])}\n`);
  assert.equal(ingest(ledger, claude).events, 0);
});

test('counts broken lines and carries on', (t) => {
  const { claude, ledger, file, session } = setup(t);
  append(file, [session.prompt(0)]);
  appendFileSync(file, '{broken\n');
  append(file, [session.reply(1)]);
  assert.equal(ingest(ledger, claude).events, 2);
  assert.equal(ledger.health().badLines, 1);
});

test('recognises an answer to a question ingested earlier', (t) => {
  const { claude, ledger, file, session } = setup(t);
  append(file, [session.prompt(0), session.tool(1, 'AskUserQuestion', 'q1')]);
  ingest(ledger, claude);
  append(file, [session.result(3, 'q1')]);
  ingest(ledger, claude);
  assert.equal(ledger.events().at(-1)?.kind, 'answer');
});

test('treats subagent prompts as Claude', (t) => {
  const { claude, ledger, session } = setup(t);
  append(join(claude, 'projects', '-app', 's1', 'subagents', 'agent-1.jsonl'), [session.prompt(0)]);
  ingest(ledger, claude);
  const [event] = ledger.events();
  assert.equal(event?.kind, 'work');
  assert.equal(event?.thread, 's1/subagents/agent-1');
});

test('keeps your title over a generated one', (t) => {
  const { claude, ledger, file } = setup(t);
  append(file, [
    { type: 'ai-title', aiTitle: 'First' },
    { type: 'custom-title', customTitle: 'Mine' },
    { type: 'ai-title', aiTitle: 'Later' },
  ]);
  ingest(ledger, claude);
  assert.equal(ledger.title('s1'), 'Mine');
  assert.equal(ledger.title('nope'), null);
});

test('the ledger is private and holds no conversation text', (t) => {
  const { claude, home, ledger, file, session } = setup(t);
  append(file, [session.prompt(0), session.reply(1)]);
  ingest(ledger, claude);
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, 'ledger.db')).mode & 0o777, 0o600);
  for (const name of ['ledger.db', 'ledger.db-wal']) {
    assert.doesNotMatch(readFileSync(join(home, name), 'latin1'), /SECRET-/);
  }
});

test('a failed transaction leaves nothing behind', (t) => {
  const { ledger } = setup(t);
  assert.throws(() =>
    ledger.transaction(() => {
      ledger.setTitle('x', { title: 'X', custom: false });
      throw new Error('boom');
    }),
  );
  assert.equal(ledger.title('x'), null);
});

test('finds the project for a directory', (t) => {
  const { app } = setup(t);
  const sub = join(app, 'src', 'deep');
  assert.equal(projectRoot(sub), app); // Works even if the folder is gone.
  const plain = join(app, '..', 'plain');
  assert.equal(projectRoot(plain), plain);

  const worktree = join(app, '..', 'worktree');
  mkdirSync(worktree);
  writeFileSync(join(worktree, '.git'), `gitdir: ${app}/.git/worktrees/worktree\n`);
  assert.equal(projectRoot(worktree), app);
  const submodule = join(app, 'vendor');
  mkdirSync(submodule);
  writeFileSync(join(submodule, '.git'), 'gitdir: ../.git/modules/vendor\n');
  assert.equal(projectRoot(submodule), submodule);
});
