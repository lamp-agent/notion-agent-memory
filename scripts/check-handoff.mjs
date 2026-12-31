import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cliFixture } from '../test/cli-fixture.mjs';
import { finalFixture } from '../test/final-runtime-fixture.mjs';

const version = (root) => JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

// Prior CLI releases trimmed project names. An operation ID must still
// resolve only to the request that actually reached the service.
async function checkCliUpgrade(previous, candidate) {
  const cleanup = [];
  try {
    const f = await cliFixture({
      after(fn) {
        cleanup.push(fn);
      },
    });
    const old = f.cli(join(previous, 'dist', 'index.js'));
    const next = f.cli(join(candidate, 'dist', 'index.js'));
    const id = randomUUID();
    const scope = ' catalog ';
    const args = [
      'remember',
      'The periwinkle workflow starts on Friday.',
      '--operation-id',
      id,
      '--scope',
    ];
    const receipt = await old.json(...args, scope);
    assert.equal(
      f.pages.get(receipt.page_id).properties.Scope.rich_text[0].text.content,
      scope.trim(),
    );
    const originalWrites = f.calls.writes.length;
    await assert.rejects(next.run(...args, scope), (error) => {
      assert.ok(error.stderr.includes(id));
      assert.match(error.stderr, /different memory request/);
      return true;
    });
    assert.equal(f.calls.writes.length, originalWrites);
    assert.deepEqual(await next.json(...args, scope.trim()), receipt);
    const created = await next.json(
      'remember',
      'The periwinkle review starts on Monday.',
      '--scope',
      scope,
    );
    assert.equal(f.pages.get(created.page_id).properties.Scope.rich_text[0].text.content, scope);
    assert.deepEqual(await old.json(...args, scope), receipt);
    await next.json('sync', '--mode', 'full');
    for (const [name, expected] of [
      [scope, created],
      [scope.trim(), receipt],
    ]) {
      const result = await next.json('recall', 'periwinkle', '--scope', name);
      assert.deepEqual(
        result.hits.map((h) => h.page_id),
        [expected.page_id],
      );
      assert.equal(result.hits[0].expand.scope, name);
    }
    assert.equal(f.calls.creates, 2);
    console.log(
      'Installed CLI project names and receipt round trip verified for',
      version(previous),
    );
  } finally {
    for (const done of cleanup.reverse()) await done();
  }
}

// Check the interrupted memory request separately from its acknowledged
// remote create. Read only after the server exits, including on Windows.
function confirmedStep(cache, request, state) {
  const db = new DatabaseSync(cache, { readOnly: true });
  try {
    const row = db
      .prepare(
        `SELECT m.state AS parent, w.state AS child, w.result_json AS receipt,
              w.operation_id AS operation, w.target_page_id AS target
       FROM memory_operations m JOIN write_operations w ON w.operation_id=m.create_id
       WHERE m.operation_id=?`,
      )
      .get(request.operation_id);
    assert.equal(row?.parent, state);
    assert.equal(row.child, 'completed');
    const receipt = JSON.parse(row.receipt);
    assert.equal(receipt.cache_refreshed, false);
    assert.equal(receipt.operation_id, row.operation);
    assert.equal(receipt.page_id, row.target);
    return receipt;
  } finally {
    db.close();
  }
}

// Replay two distinct losses. In the first, the service committed its
// receipt but the client discarded the reply. In the second, the simulated
// remote accepted a create and closed the socket before the service knew.
export async function checkHandoff(previous, candidate) {
  if (version(previous).startsWith('2.')) await checkCliUpgrade(previous, candidate);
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
    // A third failure mode has a confirmed child write but no usable
    // local copy. Interrupt once in each version and resume in the other.
    async function interrupt(server, term) {
      const input = {
        operation_id: randomUUID(),
        resolution: 'create',
        scope: 'catalog',
        title: 'Inventory policy',
        text: `The rollout requires ${term} review.`,
      };
      const creates = f.calls.creates;
      f.faults.pageReads = true;
      try {
        await assert.rejects(capture(server, input));
      } finally {
        f.faults.pageReads = false;
      }
      assert.equal(f.calls.creates, creates + 1);
      return { input, term };
    }
    async function recover(server, { input, term }, child) {
      const count = f.calls.writes.length;
      assert.ok(f.pages.has(child.page_id));
      await assert.rejects(
        capture(server, { ...input, text: 'Different input' }),
        /different memory request/i,
      );
      const result = await capture(server, input);
      assert.equal(result.operation_id, input.operation_id);
      assert.equal(result.page_id, child.page_id);
      const { hits } = await server.call('memory_recall', {
        query: term,
        scope: input.scope,
        reinforce: false,
      });
      assert.equal(hits[0]?.page_id, result.page_id);
      assert.equal(f.calls.writes.length, count);
      return result;
    }
    let upgrading, rollingBack;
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
      upgrading = await interrupt(server, 'moonstone');
    });
    const before = confirmedStep(f.cache, upgrading.input, 'pending');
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
    assert.deepEqual(confirmedStep(f.cache, upgrading.input, 'pending'), before);
    let recovered, rolledBack;
    await session(candidate, async (server) => {
      recovered = await recover(server, upgrading, before);
      receipt = await capture(server, stored);
      assert.equal(receipt.operation_id, stored.operation_id);
      assert.equal(receipt.page_id, priorId);
      await checkPending(server);
      added = await capture(server, later);
      assert.equal(added.operation_id, later.operation_id);
      assert.notEqual(added.page_id, priorId);
      assert.equal(f.calls.creates, 4);
      rollingBack = await interrupt(server, 'tourmaline');
    });
    assert.deepEqual(confirmedStep(f.cache, upgrading.input, 'completed'), before);
    const after = confirmedStep(f.cache, rollingBack.input, 'pending');
    const writes = f.calls.writes.length;
    for (const root of [previous, candidate]) {
      await session(root, async (server) => {
        assert.deepEqual(await capture(server, upgrading.input), recovered);
        const result = await recover(server, rollingBack, after);
        if (rolledBack) assert.deepEqual(result, rolledBack);
        rolledBack = result;
        await checkPending(server);
        assert.deepEqual(await capture(server, stored), receipt);
        assert.deepEqual(await capture(server, later), added);
        assert.equal(f.calls.creates, 5);
        assert.equal(f.calls.writes.length, writes);
      });
      assert.deepEqual(confirmedStep(f.cache, upgrading.input, 'completed'), before);
      assert.deepEqual(confirmedStep(f.cache, rollingBack.input, 'completed'), after);
    }
    console.log(
      'Installed handoff',
      version(previous),
      'to',
      version(candidate),
      'and back. Five creates, two cache repairs, no repeats, one remote acknowledgement still pending.',
    );
  } finally {
    for (const done of cleanup.reverse()) await done();
  }
}
