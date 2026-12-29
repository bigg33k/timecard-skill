import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseEvent, parseTitle } from '../src/transcript.ts';
import { FakeSession } from './helpers.ts';

const s = new FakeSession(Date.UTC(2026, 0, 5, 12), 's', '/work/app');
const kind = (record: unknown, asks: string[] = [], subagent = false) =>
  parseEvent(record, { subagent, isAsk: (id) => asks.includes(id) })?.kind;

test('classifies what you do', () => {
  assert.equal(kind(s.prompt(0)), 'prompt');
  assert.equal(kind(s.prompt(0, { promptSource: 'queued' })), 'queued');
  assert.equal(kind(s.local(0, '<bash-input>ls</bash-input>')), 'act');
  assert.equal(kind(s.local(0, '<command-name>/cost</command-name>')), 'act');
  assert.equal(kind(s.local(0, '[Request interrupted by user]')), 'stop');
  assert.equal(kind(s.result(0, 'q1'), ['q1']), 'answer');
});

test('classifies what Claude does', () => {
  assert.equal(kind(s.reply(0)), 'work');
  assert.equal(kind(s.tool(0, 'Bash', 'b1')), 'work');
  assert.equal(kind(s.result(0, 'b1')), 'work');
  assert.equal(kind(s.tool(0, 'AskUserQuestion', 'q1')), 'ask');
  assert.equal(kind(s.tool(0, 'ExitPlanMode', 'q2')), 'ask');
  assert.equal(kind(s.end(5, 5)), 'end');
});

test('does not mistake automation for you', () => {
  assert.equal(kind(s.prompt(0, { origin: { kind: 'task-notification' } })), 'auto');
  assert.equal(kind(s.prompt(0, { entrypoint: 'sdk-cli' })), 'auto');
  assert.equal(kind(s.prompt(0), [], true), 'work');
});

test('ignores bookkeeping records', () => {
  assert.equal(kind(s.reply(0, { message: { model: '<synthetic>', content: [] } })), undefined);
  assert.equal(kind(s.record(0, { type: 'system', subtype: 'away_summary' })), undefined);
  assert.equal(kind(s.local(0, 'caveat', { isMeta: true })), undefined);
  assert.equal(kind(s.local(0, 'summary', { isCompactSummary: true })), undefined);
  assert.equal(kind(s.local(0, '<bash-stdout>x</bash-stdout>')), undefined);
});

test('tolerates malformed records', () => {
  for (const record of [
    null,
    3,
    'x',
    [],
    {},
    { type: 'user', uuid: 'a', cwd: '/', timestamp: 1 },
  ]) {
    assert.equal(kind(record), undefined);
  }
  assert.equal(kind(s.reply(0, { timestamp: 'not a date' })), undefined);
  assert.equal(kind(s.reply(0, { message: null })), 'work');
});

test('reads titles', () => {
  assert.deepEqual(parseTitle({ type: 'ai-title', aiTitle: 'A' }), { title: 'A', custom: false });
  assert.deepEqual(parseTitle({ type: 'custom-title', customTitle: 'B' }), {
    title: 'B',
    custom: true,
  });
  assert.equal(parseTitle({ type: 'ai-title' }), null);
  assert.equal(parseTitle(null), null);
});
