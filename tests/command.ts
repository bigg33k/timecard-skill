// Runs the real command in a throwaway home folder.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import { append, FakeSession, tempDir } from './helpers.ts';

export const ROOT = resolve(import.meta.dirname, '..');
const NO_APP = 'http://127.0.0.1:1'; // Nothing listens here, so tests can't reach the real app.

export interface Result {
  status: number | null;
  stdout: string;
  stderr: string;
}

export function execute(
  command: string,
  args: string[],
  env: object,
  cwd: string,
): Promise<Result> {
  return new Promise((done, fail) => {
    const { PATH, NODE_V8_COVERAGE } = process.env; // The second lets coverage see the command.
    const inherited = NODE_V8_COVERAGE ? { PATH, NODE_V8_COVERAGE } : { PATH };
    const child = spawn(command, args, { env: { ...inherited, ...env }, cwd });
    let [stdout, stderr] = ['', ''];
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', fail);
    child.on('close', (status) => done({ status, stdout, stderr }));
  });
}

export function setup(t: TestContext, timesheet = NO_APP) {
  const home = realpathSync(tempDir(t));
  const project = join(home, 'app');
  mkdirSync(project);
  const file = join(home, '.claude', 'projects', '-app', 's1.jsonl');
  const s = new FakeSession(Date.UTC(2026, 0, 5, 12), 's1', project);
  append(file, [s.prompt(0), s.reply(3), s.end(4, 4), s.prompt(9), s.reply(10), s.end(11, 2)]);
  const env = { HOME: home, TZ: 'UTC', TIMECARD_TIMESHEET_URL: timesheet };
  const run = (...args: string[]) => execute(join(ROOT, 'bin/timecard'), args, env, project);
  const ok = async (...args: string[]) => {
    const { status, stdout, stderr } = await run(...args);
    assert.equal(stderr, '');
    assert.equal(status, 0);
    return stdout;
  };
  return { home, project, file, env, run, ok };
}
