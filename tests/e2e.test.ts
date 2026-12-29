import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, type TestContext, test } from 'node:test';
import { execute, ROOT, setup } from './command.ts';
import { append, FakeSession, MIN } from './helpers.ts';

/** Stands in for the timesheet app, and records what was asked of it. */
async function fakeTimesheet(t: TestContext, body: unknown, status = 200) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>((ready) => {
    server.listen(0, '127.0.0.1', ready);
  });
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

// Each test has its own home folder and server, so they can overlap.
describe('timecard', { concurrency: 3 }, () => {
  test('reports time from transcripts', async (t) => {
    const { ok } = setup(t);
    assert.match(await ok('report', 'all'), /2026-01-05 {2}~\/app +5m +6m +- +- +11m/);
    assert.match(await ok(), /No time recorded/);
  });

  test('keeps history after Claude Code deletes the transcript', async (t) => {
    const { file, ok } = setup(t);
    assert.match(await ok('ingest'), /Recorded 6 new events from 1 transcripts/);
    rmSync(file);
    const day = '2026-01-05';
    const report = JSON.parse(await ok('report', '--from', day, '--to', day, '--json'));
    const times = { you: 5 * MIN, claude: 6 * MIN, away: 0, added: 0, suggested: 11 * MIN };
    assert.deepEqual(report.rows, [
      { day, project: '~/app', name: null, client: null, mapped: false, ...times },
    ]);
    assert.deepEqual(report.total, times);
  });

  test('the idle cutoff is adjustable', async (t) => {
    const { ok } = setup(t);
    assert.match(await ok('report', 'all', '--idle', '4'), /~\/app +- +6m +- +- +6m/);
  });

  test('adds, lists and removes time from outside Claude Code', async (t) => {
    const { ok, run } = setup(t);
    assert.match(
      await ok('add', '1h30m', 'Launch call', '--date', '2026-01-05'),
      /Added entry 1: 1h 30m on 2026-01-05 to ~\/app/,
    );
    assert.match(await ok('entries'), /1 +2026-01-05 +1h 30m +~\/app +Launch call/);
    assert.match(await ok('report', 'all'), /~\/app +5m +6m +- +1h 30m +1h 41m/);
    assert.match(await ok('remove', '1'), /Removed entry 1: .*"Launch call"/);
    assert.match(await ok('entries'), /No time added/);
    assert.match((await run('remove', '1')).stderr, /There is no entry 1/);
    await ok('add', '5m', 'Later');
    assert.match(await ok('entries', 'today'), /^2 /m); // Numbers are never reused.
  });

  test('maps folders to clients from the timesheet app, only ever reading from it', async (t) => {
    const app = await fakeTimesheet(t, [
      { id: 7, name: 'Acme', email: 'private@example.com' },
      { id: 8, name: 'Zenith' },
    ]);
    const { ok, run } = setup(t, app.url);
    assert.equal(await ok('clients'), 'Acme\nZenith\n');
    assert.match(await ok('projects'), /~\/app +- +- +not mapped/);
    assert.match(
      await ok('map', '.', '--client', 'acme', '--name', 'Site'),
      /Mapped ~\/app to Acme \/ Site/,
    );
    assert.match(await ok('projects'), /~\/app +Acme +Site +mapped/);
    assert.match(await ok('report', 'all'), /Acme \/ Site +5m +6m/);
    const { rows } = JSON.parse(await ok('report', 'all', '--json'));
    assert.deepEqual(rows[0].client, { id: 7, name: 'Acme' });

    assert.match(
      (await run('map', '.', '--client', 'Nobody')).stderr,
      /No client is called "Nobody"/,
    );
    assert.match(await ok('projects'), /~\/app +Acme +Site/); // The failed change did nothing.

    assert.match(await ok('map', '.', '--ignore'), /Ignoring ~\/app\./);
    assert.match(await ok('report', 'all'), /No time recorded/);
    await ok('unmap', '.');
    assert.match(await ok('report', 'all'), /~\/app/);
    assert.match((await run('unmap', '.')).stderr, /no mapping of its own/);
    assert.deepEqual([...new Set(app.requests)], ['GET /api/clients']);
  });

  test('reports still work when the timesheet app is down or broken', async (t) => {
    const down = setup(t);
    assert.match((await down.run('clients')).stderr, /timesheet app at .* could not be used/);
    assert.match(await down.ok('map', '.', '--name', 'Mine'), /Mapped ~\/app to Mine/);
    assert.match(await down.ok('report', 'all'), /Mine +5m/);

    const failing = await fakeTimesheet(t, {}, 500);
    assert.match((await setup(t, failing.url).run('clients')).stderr, /status 500/);
    const other = await fakeTimesheet(t, { hello: 1 });
    assert.match((await setup(t, other.url).run('clients')).stderr, /does not look like/);
  });

  test('the session hook saves time and says nothing', async (t) => {
    const { env, home, project } = setup(t);
    const { hooks } = JSON.parse(readFileSync(join(ROOT, 'hooks/hooks.json'), 'utf8'));
    const hook = hooks.SessionStart[0].hooks[0];
    assert.equal(hook.async, true); // It must never hold up a session.
    const command = hook.command.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/, ROOT);
    const result = await execute(command, hook.args, env, project);
    assert.deepEqual(result, { status: 0, stdout: '', stderr: '' }); // Output would reach Claude.
    assert.equal(existsSync(join(home, '.timecard', 'ledger.db')), true);
  });

  test('sessions starting together do not lose or repeat time', async (t) => {
    const { ok, run } = setup(t);
    const results = await Promise.all(Array.from({ length: 6 }, () => run('ingest', '--quiet')));
    assert.deepEqual(
      results.map((r) => [r.status, r.stderr]),
      results.map(() => [0, '']),
    );
    assert.match(await ok('report', 'all'), /~\/app +5m +6m +- +- +11m/);
  });

  test('doctor passes on healthy data and fails on drift', async (t) => {
    const { file, ok, run } = setup(t);
    assert.match(await ok('doctor'), /No problems found/);
    const s = new FakeSession(Date.UTC(2026, 0, 6, 12), 's2', '/x');
    append(file, [s.prompt(0), s.end(1, 20)]);
    const { status, stdout } = await run('doctor');
    assert.equal(status, 1);
    assert.match(stdout, /Problem: Turn times disagree/);
  });

  test('explains mistakes without a stack trace or creating files', async (t) => {
    const { home, run, ok } = setup(t);
    const cases: [string[], RegExp][] = [
      [['nope'], /Unknown command "nope"/],
      [['constructor'], /Unknown command "constructor"/],
      [['report', 'someday'], /Unknown period/],
      [['report', 'week', 'extra'], /Unexpected argument "extra"/],
      [['report', 'week', '--from', '2026-01-01'], /not both/],
      [['report', '--idle', 'x'], /--idle must be/],
      [['report', '--client', 'Acme'], /--client doesn't apply to "report"/],
      [['ingest', 'today'], /Unexpected argument "today"/],
      [['add', '45m'], /needs more information/],
      [['add', '45', 'Call'], /is not a length of time/],
      [['add', '45m', ' '], /note can't be empty/],
      [['add', '45m', 'Call', '--date', '2999-01-01'], /in the future/],
      [['remove', 'x'], /not an entry number/],
      [['map', '.', '--ignore', '--name', 'X'], /can't be combined/],
      [['map', '.', '--client', ''], /--client can't be empty/],
      [['--bogus'], /Unknown option/],
    ];
    const results = await Promise.all(cases.map(([args]) => run(...args)));
    results.forEach(({ status, stderr }, i) => {
      assert.equal(status, 1);
      assert.match(stderr, cases[i]?.[1] ?? /never/);
      assert.doesNotMatch(stderr, /\n\s+at /);
    });
    assert.equal(existsSync(join(home, '.timecard')), false);
    assert.match(await ok('--help'), /Usage: timecard/);
    assert.match((await run('map', './typo')).stderr, /There is no folder/);
  });

  test('says so when there are no transcripts', async (t) => {
    const { home, run } = setup(t);
    rmSync(join(home, '.claude'), { recursive: true });
    const { status, stderr } = await run('report');
    assert.equal(status, 1);
    assert.match(stderr, /No Claude Code transcripts found/);
  });
});
