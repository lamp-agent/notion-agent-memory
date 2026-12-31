import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { finalFixture } from '../test/final-runtime-fixture.mjs';

const version = (root) => JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

// Replay two distinct losses. In the first, the service committed its
// receipt but the client discarded the reply. In the second, the simulated
// remote accepted a create and closed the socket before the service knew.
export async function checkHandoff(previous, candidate) {
  const cleanup = [];
  try {
    const f = await finalFixture(
      {
        after(fn) {
          cleanup.push(fn);
        },
      },
      {
        properties: {
          Tier: 'select',
          Status: 'select',
          'Valid From': 'date',
          'Valid Until': 'date',
          'Superseded By': 'relation',
        },
      },
    );
    async function session(root, run, options = {}) {
      const server = await f.launch({
        packageEntry: join(root, 'dist', 'index.js'),
        models: false,
        ...options,
      });
      try {
        const info = await server.rpc('initialize', {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'installed-upgrade', version: '1.0.0' },
        });
        assert.equal(info.result.serverInfo.version, version(root));
        await run(server);
      } finally {
        await server.stop();
      }
    }
    const stored = {
      operation_id: randomUUID(),
      resolution: 'create',
      scope: 'catalog',
      title: 'Cutover plan',
      text: 'The selected storage engine is PostgreSQL.',
    };
    const pending = {
      operation_id: randomUUID(),
      title: 'Unacknowledged create',
      scope: 'catalog',
    };
    const later = {
      operation_id: randomUUID(),
      resolution: 'create',
      scope: 'catalog',
      title: 'Rollout',
      text: 'Run the migration on Tuesday.',
    };
    let priorId, remoteId, receipt, added;
    const capture = (server, input) => server.call('memory_remember', input);
    const checkPending = async (server) => {
      const count = f.calls.writes.length;
      await assert.rejects(server.call('kb_create_page', pending), /pending/i);
      await assert.rejects(
        server.call('kb_create_page', { ...pending, title: 'Different input' }),
        /different request/i,
      );
      assert.equal(f.calls.writes.length, count);
      assert.equal(f.pages.get(remoteId).properties.Name.title[0].text.content, pending.title);
    };
    await session(previous, async (server) => {
      await capture(server, stored); // Intentionally discard the client's receipt.
      assert.equal(f.calls.creates, 1);
      priorId = [...f.pages.keys()][0];
      f.faults.dropCreateReply = true;
      await assert.rejects(server.call('kb_create_page', pending), /uncertain/i);
      assert.equal(f.calls.creates, 2);
      remoteId = [...f.pages.keys()].find((id) => id !== priorId);
      assert.ok(remoteId);
    });
    // No Notion connectivity. Selection and cited recall must use the
    // existing cache. An unselected read cannot silently become unscoped.
    await session(
      candidate,
      async (server) => {
        const query = 'PostgreSQL';
        const unselected = await server.call('memory_recall', { query });
        assert.equal(unselected.scope_required?.reason, 'missing_scope');
        const scoped = await server.call('memory_recall', {
          query,
          scope: 'catalog',
          reinforce: false,
        });
        assert.equal(scoped.hits[0].page_id, priorId);
        assert.equal(scoped.hits[0].expand.scope, 'catalog');
        const verified = await server.call('memory_expand', scoped.hits[0].expand);
        assert.ok(JSON.stringify(verified).includes(query));
      },
      { offline: true, writes: false },
    );
    await session(candidate, async (server) => {
      receipt = await capture(server, stored);
      assert.equal(receipt.operation_id, stored.operation_id);
      assert.equal(receipt.page_id, priorId);
      await checkPending(server);
      added = await capture(server, later);
      assert.equal(added.operation_id, later.operation_id);
      assert.notEqual(added.page_id, priorId);
      assert.equal(f.calls.creates, 3);
    });
    const writes = f.calls.writes.length;
    for (const root of [previous, candidate])
      await session(root, async (server) => {
        await checkPending(server);
        assert.deepEqual(await capture(server, stored), receipt);
        assert.deepEqual(await capture(server, later), added);
        assert.equal(f.calls.creates, 3);
        assert.equal(f.calls.writes.length, writes);
      });
    console.log(
      'Installed handoff',
      version(previous),
      'to',
      version(candidate),
      'and back. Three creates, no repeats, one remote acknowledgement still pending.',
    );
  } finally {
    for (const done of cleanup.reverse()) await done();
  }
}
