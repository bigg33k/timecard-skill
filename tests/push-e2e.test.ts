import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, type TestContext, test } from 'node:test';
import type { RemoteEntry } from '../src/timesheet.ts';
import { setup } from './command.ts';

const DAY = '2026-01-05';

/** An in-memory copy of how the timesheet app handles clients and entries. */
async function fakeApp(t: TestContext) {
  const app = {
    url: '',
    clients: [{ id: 7, name: 'Acme' }],
    entries: [] as RemoteEntry[],
    writes: [] as string[],
    dropReplies: false,
    failFrom: Number.POSITIVE_INFINITY,
  };
  let nextId = 100;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url ?? '', 'http://app');
    const id = Number(url.pathname.split('/')[3]);
    const send = (status: number, body: unknown) =>
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (url.pathname === '/api/clients') return send(200, app.clients);
    if (req.method === 'GET') {
      const [from = '', to = ''] = [url.searchParams.get('from'), url.searchParams.get('to')].map(
        String,
      );
      if (!id)
        return send(
          200,
          app.entries.filter((e) => e.date >= from && e.date <= to),
        );
      const entry = app.entries.find((e) => e.id === id);
      return entry ? send(200, entry) : send(404, { error: 'Not found' });
    }
    app.writes.push(`${req.method} ${url.pathname}`);
    if (app.writes.length >= app.failFrom) return send(500, {});
    let entry = app.entries.find((e) => e.id === id);
    if (!entry) {
      entry = { id: nextId++, invoice_id: null } as RemoteEntry;
      app.entries.push(entry);
    }
    Object.assign(entry, JSON.parse(raw));
    if (app.dropReplies) return res.destroy();
    return send(req.method === 'POST' ? 201 : 200, entry);
  });
  await new Promise<void>((ready) => {
    server.listen(0, '127.0.0.1', ready);
  });
  t.after(() => server.close());
  app.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return app;
}

async function mapped(t: TestContext) {
  const app = await fakeApp(t);
  const session = setup(t, app.url);
  await session.ok('map', '.', '--client', 'Acme', '--name', 'Site');
  const planId = async () => {
    const preview = await session.ok('preview', 'all');
    const id = /Plan ID: (\w+)/.exec(preview)?.[1];
    assert.ok(id, preview);
    return id;
  };
  const push = async () => session.run('push', 'all', '--plan', await planId());
  return { app, planId, push, ...session };
}

// Each test has its own home folder and server, so they can overlap.
describe('billing', { concurrency: 3 }, () => {
  test('previews without writing, then sends exactly that once', async (t) => {
    const { app, ok, planId } = await mapped(t);
    const preview = await ok('preview', 'all');
    assert.match(preview, /2026-01-05 {2}Acme \/ Site +new +\(none\) +11m +0\.25h/);
    assert.deepEqual(app.writes, []);

    const id = await planId();
    assert.match(
      await ok('push', 'all', '--plan', id),
      /Added 2026-01-05 Acme \/ Site: 0.25h\nSent 1/,
    );
    const fields = { client_id: 7, project: 'Site', date: DAY, hours: 0.25 };
    assert.deepEqual(app.entries, [
      { id: 100, invoice_id: null, ...fields, description: null, rate: null },
    ]);
    assert.match(await ok('preview', 'all'), /Already up to date: 1\nNothing to send/);
    assert.equal(app.writes.length, 1);
  });

  test('refuses to push a plan that is out of date', async (t) => {
    const { app, ok, run, planId } = await mapped(t);
    const id = await planId();
    await ok('add', '1h', 'Call', '--date', DAY);
    const { status, stderr } = await run('push', 'all', '--plan', id);
    assert.equal(status, 1);
    assert.match(stderr, /Something changed since that preview, so nothing was sent/);
    assert.deepEqual(app.writes, []);
  });

  test('updates an entry when more time is recorded, with notes and descriptions', async (t) => {
    const { app, ok, push } = await mapped(t);
    await push();
    await ok('add', '1h', 'Launch call', '--date', DAY);
    assert.match(await ok('preview', 'all'), /was 0\.25h +Launch call +1h 11m +1\.25h/);
    await ok('describe', DAY, 'Acme / Site', 'Checkout fixes');
    assert.equal((await push()).status, 0);
    assert.equal(app.entries.length, 1);
    assert.equal(app.entries[0]?.hours, 1.25);
    assert.equal(app.entries[0]?.description, 'Checkout fixes');
  });

  test('leaves alone entries you invoiced, edited, moved or deleted', async (t) => {
    const { app, ok, run, push } = await mapped(t);
    await push();
    const [entry] = app.entries;
    assert.ok(entry);
    await ok('add', '1h', 'Call', '--date', DAY);
    const preview = () => ok('preview', '--from', DAY, '--to', DAY);

    entry.invoice_id = 1;
    assert.match(
      await preview(),
      /already invoiced, so left alone \(there: 0\.25h, recorded: 1\.25h\)/,
    );
    Object.assign(entry, { invoice_id: null, hours: 3 });
    assert.match(await preview(), /you changed this entry/);
    Object.assign(entry, { hours: 0.25, date: '2026-01-09' });
    assert.match(await preview(), /you changed this entry/);
    assert.match((await run('resend', DAY, 'Acme / Site')).stderr, /still in the timesheet app/);

    app.entries = [];
    assert.match(await preview(), /you deleted this entry.*\nNothing to send/);
    await ok('resend', DAY, 'Acme / Site');
    assert.match(await preview(), /new +Call +1h 11m +1\.25h/);
    assert.equal(app.writes.length, 1);
  });

  test('a lost reply never leads to a second entry', async (t) => {
    const { app, ok, push } = await mapped(t);
    app.dropReplies = true;
    const { status, stderr } = await push();
    assert.equal(status, 1);
    assert.match(stderr, /Stopped at 2026-01-05 Acme \/ Site after sending 0 of 1/);
    app.dropReplies = false;
    await push();
    assert.equal(app.entries.length, 1);

    // The same for an update: our own change must not look like an edit of yours.
    await ok('add', '1h', 'Call', '--date', DAY);
    app.dropReplies = true;
    assert.equal((await push()).status, 1);
    app.dropReplies = false;
    assert.match(await ok('preview', 'all'), /Already up to date: 1/);
    await ok('add', '1h', 'More', '--date', DAY);
    assert.equal((await push()).status, 0);
    assert.deepEqual(
      app.entries.map((e) => e.hours),
      [2.25],
    );
  });

  test('a failure part way keeps what was sent, and carries on next time', async (t) => {
    const { app, ok, push } = await mapped(t);
    await ok('add', '1h', 'Call', '--date', '2026-01-06');
    app.failFrom = 2;
    const { stdout, stderr } = await push();
    assert.match(stdout, /Added 2026-01-05/);
    assert.match(stderr, /Stopped at 2026-01-06 .* after sending 1 of 2\. .*status 500/);
    app.failFrom = Number.POSITIVE_INFINITY;
    assert.match((await push()).stdout, /Added 2026-01-06 .*\nSent 1 of 1/);
    assert.equal(app.entries.length, 2);
  });

  test('personal projects are never sent', async (t) => {
    const { app, ok } = await mapped(t);
    await ok('unmap', '.');
    assert.equal(await ok('preview', 'all'), 'Nothing to send.\n');
    await ok('map', '.', '--name', 'Fun');
    assert.equal(await ok('preview', 'all'), 'Nothing to send.\n');
    assert.deepEqual(app.writes, []);
  });

  test('only one push runs at a time', async (t) => {
    const { app, home, run, planId } = await mapped(t);
    const id = await planId();
    const lock = new DatabaseSync(join(home, '.timecard', 'push.lock'));
    lock.exec('BEGIN EXCLUSIVE');
    assert.match((await run('push', 'all', '--plan', id)).stderr, /Another push is running/);
    lock.close();
    assert.deepEqual(app.writes, []);
  });

  test('explains billing mistakes', async (t) => {
    const { run } = await mapped(t);
    const cases: [string[], RegExp][] = [
      [['preview'], /Say which period/],
      [['push', 'week'], /push needs --plan/],
      [['preview', 'week', '--plan', 'x'], /--plan doesn't apply/],
      [['describe', DAY, 'Nobody / X', 'text'], /not mapped to a client/],
      [['describe', DAY, 'Acme / Site', ''], /description can't be empty/],
      [['resend', DAY, 'Acme / Site'], /Nothing was sent/],
    ];
    for (const [args, message] of cases) {
      const { status, stderr } = await run(...args);
      assert.equal(status, 1);
      assert.match(stderr, message);
    }
  });
});
