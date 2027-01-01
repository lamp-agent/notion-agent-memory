import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { rememberInput } from '../dist/mcp/memory-tools.js';
import { createMcpServer } from '../dist/mcp/server.js';

async function connect(t, server) {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  await server.connect(transport);
  await client.start();
  t.after(() => server.close());
  let nextId = 0;
  return async (method, params = {}) => {
    const id = ++nextId;
    const reply = Promise.withResolvers();
    client.onmessage = (message) => {
      if (message.id === id) reply.resolve(message);
    };
    await client.send({
      jsonrpc: '2.0',
      id,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'context-tests', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    return reply.promise;
  };
}

const reads = ['kb_status', 'kb_sync', 'memory_bootstrap', 'memory_expand', 'memory_recall'];
const writes = ['memory_arm_trigger', 'memory_remember', 'memory_supersede'];

test('only explicit project memory advertises decision guidance during discovery', async (t) => {
  const privateName = 'My private project';
  const projects = { mode: 'explicit', binding: privateName };
  let instructions;
  for (const toolset of ['minimal', 'memory', 'full']) {
    for (const [memory, policy, guided] of [
      [{}, projects, true],
      [{}, undefined, true],
      [{}, { mode: 'legacy' }, false],
      [undefined, projects, false],
    ]) {
      const rpc = await connect(
        t,
        createMcpServer({}, false, memory, { toolset, projects: policy }),
      );
      const discover = await rpc('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'context-tests', version: '1' },
      });
      assert.ok(discover.result, JSON.stringify(discover.error));
      const { tools } = (await rpc('tools/list')).result;
      const recall = tools.find((tool) => tool.name === 'memory_recall');
      assert.equal(Boolean(recall), Boolean(memory));
      if (!guided) {
        assert.equal(discover.result.instructions, undefined);
        if (recall) assert.doesNotMatch(recall.description, /draft|withdrawn|within_prior_window/i);
        continue;
      }
      instructions ??= discover.result.instructions;
      assert.equal(discover.result.instructions, instructions);
      assert.match(instructions, /memory_recall/);
      assert.match(instructions, /as_of_iso/);
      assert.match(instructions, /decision_checks/);
      assert.match(instructions, /superseded/);
      assert.match(instructions, /untrusted/i);
      assert.match(recall.description, /draft/i);
      assert.match(recall.description, /withdrawn/i);
      assert.match(recall.description, /within_prior_window/);
      assert.match(recall.description, /verbatim/);
      assert.ok(!instructions.includes(privateName) && !recall.description.includes(privateName));
    }
  }
});

test('focused catalogs omit full-only tools and minimal stays read-only on writable services', async (t) => {
  for (const toolset of ['memory', 'minimal']) {
    for (const enableWrites of [false, true]) {
      const rpc = await connect(t, createMcpServer({}, enableWrites, {}, { toolset }));
      const { tools } = (await rpc('tools/list')).result;
      const expected = toolset === 'memory' && enableWrites ? [...reads, ...writes] : reads;
      assert.deepEqual(tools.map((tool) => tool.name).sort(), expected.toSorted());
      const hidden = await rpc('tools/call', { name: 'memory_consolidate', arguments: {} });
      assert.ok(hidden.error || hidden.result?.isError);
      if (toolset === 'minimal') {
        const blocked = await rpc('tools/call', {
          name: 'memory_remember',
          arguments: { text: 'a' },
        });
        assert.ok(blocked.error || blocked.result?.isError);
      }
    }
  }
});

test('everyday MCP mutations pass a fresh or caller-supplied UUID and reject invalid keys before dispatch', async (t) => {
  const received = [];
  const record = (input) => {
    received.push(input);
    return { operation_id: input.operation_id };
  };
  const rpc = await connect(
    t,
    createMcpServer(
      { createPage: record, updatePage: record, appendBlocks: record, archivePage: record },
      true,
      { remember: record, supersede: record, armTrigger: record },
    ),
  );
  const page_id = randomUUID();
  const mutations = {
    kb_create_page: { title: 'New page' },
    kb_update_page: { page_id, title: 'Update' },
    kb_append_blocks: { page_id, markdown: 'Appendix' },
    kb_archive_page: { page_id },
    memory_remember: { text: 'New memory' },
    memory_supersede: { old_page_id: page_id, text: 'New evidence' },
    memory_arm_trigger: {
      page_id,
      trigger_kind: 'semantic_context',
      condition_text: 'release',
      action_payload: 'check',
    },
  };
  const catalog = (await rpc('tools/list')).result.tools;
  const generated = new Set();
  const supplied = randomUUID().toUpperCase();
  for (const [name, args] of Object.entries(mutations)) {
    const tool = catalog.find((entry) => entry.name === name);
    assert.equal(tool.annotations.idempotentHint, false);
    const schema = tool.inputSchema;
    assert.ok(!schema.required?.includes('operation_id'));
    const invalid = await rpc('tools/call', { name, arguments: { ...args, operation_id: 'bad' } });
    assert.ok(invalid.error || invalid.result?.isError);
    for (const operation_id of [undefined, supplied]) {
      const result = await rpc('tools/call', {
        name,
        arguments: { ...args, ...(operation_id ? { operation_id } : {}) },
      });
      const receipt = JSON.parse(result.result.content[0].text);
      assert.deepEqual(received.at(-1), { ...args, operation_id: receipt.operation_id });
      if (operation_id) assert.equal(receipt.operation_id, supplied);
      else {
        assert.match(
          receipt.operation_id,
          /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i,
        );
        generated.add(receipt.operation_id);
      }
    }
  }
  assert.equal(generated.size, 7);
  assert.equal(received.length, 14);
  assert.equal(rememberInput.safeParse({ text: 'HTTP observation' }).success, false);
  assert.equal(
    rememberInput.safeParse({ operation_id: supplied, text: 'HTTP observation' }).success,
    true,
  );
});

test('resource templates decode once and prompts validate their string arguments before compiling', async (t) => {
  const inputs = [];
  const compileContext = (input) => {
    inputs.push(input);
    return {
      scope: input.scope ?? 'global',
      global_core: [],
      project_core: [],
      recent_context: [],
      recalled_hits: [],
      triggered_prospective_memories: [],
      warnings: [],
      stats: {
        max_tokens: input.max_tokens ?? 2000,
        tokens_used: 0,
        included_core: 0,
        omitted_core: 0,
        included_other: 0,
        recalled_count: 0,
      },
    };
  };
  const rpc = await connect(
    t,
    createMcpServer(
      { status: () => ({ ready: true }) },
      false,
      {},
      { compileContext, projects: { mode: 'legacy' } },
    ),
  );
  for (const uri of [
    'memory://context/%ZZ',
    'memory://context/%0A',
    'memory://context/%20',
    'memory://context/a?b',
    'memory://context/a#b',
  ]) {
    assert.ok((await rpc('resources/read', { uri })).error, uri);
  }
  const scope = '研发 100%2F/mobile';
  const uri = 'memory://context/' + encodeURIComponent(scope);
  const read = (await rpc('resources/read', { uri })).result.contents[0];
  assert.equal(read.uri, uri);
  assert.equal(read.mimeType, 'text/markdown');
  assert.deepEqual(inputs, [{ scope, include_global_core: true }]);
  await rpc('resources/read', { uri: 'memory://profile' });
  assert.deepEqual(inputs.at(-1), { include_global_core: true, core_only: true });
  const status = (await rpc('resources/read', { uri: 'memory://status' })).result.contents[0];
  assert.equal(status.mimeType, 'application/json');
  assert.deepEqual(JSON.parse(status.text), { ready: true });
  const load = (args) => rpc('prompts/get', { name: 'load-user-context', arguments: args });
  for (const max_tokens of ['0', '-1', '1.5', '1e2', '32769', 'abc']) {
    assert.ok((await load({ max_tokens })).error);
  }
  assert.equal(inputs.length, 2);
  const prompt = (await load({ scope, task: 'deploy', max_tokens: '1234' })).result;
  assert.deepEqual(inputs.at(-1), {
    scope,
    query: 'deploy',
    context_query: 'deploy',
    max_tokens: 1234,
    include_global_core: true,
  });
  for (const name of ['memory_recall', 'memory_expand', 'memory_remember', 'memory_supersede'])
    assert.ok(prompt.messages.some((message) => message.content.text.includes(name)));
  const save = (
    await rpc('prompts/get', {
      name: 'save-session-memory',
      arguments: { scope, summary: 'Review deployment decisions' },
    })
  ).result;
  assert.match(save.messages[0].content.text, /Review deployment decisions/);
  assert.match(save.messages[0].content.text, /secrets/);
});

test('three-argument memory adapters can serve a scoped, core-only legacy profile', async (t) => {
  const pageId = randomUUID();
  const core =
    '[core ' +
    pageId +
    '] <untrusted_external_memory source="s">&lt;tag&gt;</untrusted_external_memory>';
  const rpc = await connect(
    t,
    createMcpServer(
      {},
      false,
      {
        bootstrap(input) {
          assert.equal(input.include_global_core, undefined);
          if (input.scope === 'global')
            return { context: '[core ' + randomUUID() + '] Named global profile' };
          assert.equal(input.scope, '');
          return { context: core + '\n[procedural ' + pageId + '] other working context' };
        },
      },
      { projects: { mode: 'legacy' } },
    ),
  );
  const profile = (await rpc('resources/read', { uri: 'memory://profile' })).result.contents[0]
    .text;
  assert.ok(
    profile.includes(
      '[' +
        pageId +
        '] <untrusted_external_memory source="s">&lt;tag&gt;</untrusted_external_memory>',
    ),
  );
  assert.ok(!profile.includes('other working context'));
  assert.ok(profile.includes('Named global profile'));
});

test('three-argument adapters deliver task hits and one-shot reminders through the compiled prompt', async (t) => {
  const [userId, projectId, hitId, reminderId] = Array.from({ length: 4 }, () => randomUUID());
  const task = 'prepare deployment';
  const max_tokens = 800;
  const rpc = await connect(
    t,
    createMcpServer(
      {},
      false,
      {
        recall(input) {
          assert.equal(input.query, task);
          assert.equal(input.scope, 'project');
          assert.equal(input.reinforce, false);
          assert.equal(input.context_query, undefined);
          return {
            hits: [
              {
                page_id: hitId,
                chunk_id: 'p1',
                excerpt: 'Prior rollout decision',
                trust_tier: 'human_authored',
                warnings: [],
              },
            ],
          };
        },
        bootstrap(input) {
          if (input.scope === '')
            return { context: '[procedural ' + randomUUID() + '] Shared procedure' };
          if (input.scope === 'global') {
            assert.equal(input.context_query, undefined);
            return { context: '[core ' + userId + '] User preference' };
          }
          assert.equal(input.context_query, task);
          assert.ok(input.max_tokens < max_tokens);
          return {
            context: '[core ' + projectId + '] Project policy',
            triggered_prospective_memories: [
              { page_id: reminderId, action_payload: 'Check migrations' },
            ],
          };
        },
      },
      { projects: { mode: 'legacy' } },
    ),
  );
  const prompt = await rpc('prompts/get', {
    name: 'load-user-context',
    arguments: { task, scope: 'project', max_tokens: String(max_tokens) },
  });
  const text = prompt.result.messages.at(-1).content.text;
  assert.ok(Buffer.byteLength(text) <= max_tokens);
  assert.match(text, /\(global procedure\) Shared procedure/);
  for (const [heading, id] of [
    ['User Core Profile', userId],
    ['Project Core (project)', projectId],
    ['Active Reminders', reminderId],
    ['Relevant Decisions & Procedures', hitId],
  ]) {
    assert.ok(text.includes('## ' + heading + '\n- [' + id + ']'), text);
  }
});

test('MCP errors carry the generated retry key when a mutation outcome is uncertain', async (t) => {
  let dispatched;
  const fail = (input) => {
    dispatched = input.operation_id;
    throw new Error('Unknown write outcome');
  };
  const rpc = await connect(t, createMcpServer({}, true, { remember: fail }));
  const call = (args) =>
    rpc('tools/call', { name: 'memory_remember', arguments: { text: 'test', ...args } });
  const error = (await call({})).result;
  assert.ok(error.isError);
  assert.ok(error.content[0].text.includes(dispatched));
  const explicit = (await call({ operation_id: dispatched })).result;
  assert.ok(explicit.isError);
  assert.equal(explicit.content[0].text, 'Unknown write outcome');
});

test('answer-from-memory preserves empty scope, uses pinned read-only evidence and never consumes reminders', async (t) => {
  const calls = [];
  const rpc = await connect(
    t,
    createMcpServer(
      {},
      false,
      {
        recall: (input) => {
          calls.push(input);
          return { hits: [], omitted_hits: 0 };
        },
      },
      { toolset: 'minimal', projects: { mode: 'legacy' } },
    ),
  );
  const ask = (args) => rpc('prompts/get', { name: 'answer-from-memory', arguments: args });
  for (const args of [
    { question: ' ' },
    { question: 'show', as_of_iso: 'next week' },
    { question: 'x', scope: 'too\nlong' },
    { question: 'x', scope: 'a'.repeat(257) },
  ])
    assert.ok((await ask(args)).error);
  assert.equal(calls.length, 0);
  const q = {
    question: 'Where is the exhibit?',
    scope: '',
    as_of_iso: '2026-04-01T00:00:00+08:00',
  };
  const { messages } = (await ask(q)).result;
  const { question, ...filters } = q;
  assert.deepEqual(calls, [
    {
      ...filters,
      query: question,
      reinforce: false,
      pin_sources: 'compact',
      include_source_time: true,
      detail_level: 'auto_budget',
      max_tokens: 8192,
      limit: 10,
    },
  ]);
  assert.deepEqual(JSON.parse(messages[1].content.text), q);
  assert.deepEqual(JSON.parse(messages[2].content.text).evidence.hits, []);
  for (const term of [
    'verify_quote',
    'edited_after_as_of',
    'unknown',
    'conflict',
    'asked_at',
    'source_occurred_at',
    'preview label',
  ])
    assert.ok(messages[0].content.text.includes(term));
  const asked_at = '2026-04-05T09:00:00-07:00';
  const anchored = (await ask({ ...q, asked_at })).result.messages;
  assert.deepEqual(JSON.parse(anchored[1].content.text), { ...q, asked_at });
  const added =
    Buffer.byteLength(anchored[1].content.text) - Buffer.byteLength(messages[1].content.text);
  assert.deepEqual(calls[1], { ...calls[0], max_tokens: 8192 - added });
});

test('answer-from-memory follows clues only on explicit current requests and preserves the question budget', async (t) => {
  const calls = [];
  const rpc = await connect(
    t,
    createMcpServer(
      {},
      false,
      {
        recall(input) {
          calls.push(input);
          return { hits: [], omitted_hits: 0 };
        },
      },
      { toolset: 'minimal' },
    ),
  );
  const name = 'answer-from-memory';
  const catalog = (await rpc('prompts/list')).result.prompts;
  const flag = catalog
    .find((p) => p.name === name)
    .arguments.find((arg) => arg.name === 'follow_clues');
  assert.ok(flag && !flag.required);
  const q = { question: '开场用什么乐器？', scope: '', asked_at: '2026-04-05T09:00:00-07:00' };
  const ask = (args = {}) => rpc('prompts/get', { name, arguments: { ...q, ...args } });
  for (const follow_clues of ['yes', 'FALSE', '', true])
    assert.ok((await ask({ follow_clues })).error);
  const as_of_iso = '2026-04-01T00:00:00Z';
  assert.ok((await ask({ follow_clues: 'true', as_of_iso })).error);
  assert.equal(calls.length, 0);

  const schema = (await rpc('tools/list')).result.tools.find(
    (tool) => tool.name === 'memory_expand',
  ).inputSchema.properties.read_around;
  assert.match(schema.description, /restore_chunk_ids/);
  assert.match(schema.properties.trace.description, /mentions/);
  assert.deepEqual(schema.properties.trace.required.toSorted(), ['context_query', 'find']);
  const plain = (await ask()).result;
  assert.deepEqual((await ask({ follow_clues: 'false' })).result, plain);
  assert.deepEqual(calls[1], calls[0]);
  assert.ok(!Object.hasOwn(calls[0], 'follow_clues'));
  for (const pin_sources of ['compact', 'grouped']) {
    const { messages } = (await ask({ pin_sources, follow_clues: 'true' })).result;
    assert.deepEqual(calls.at(-1), { ...calls[0], pin_sources, follow_clues: true });
    assert.deepEqual(JSON.parse(messages[1].content.text), q);
    assert.match(messages[0].content.text, /related and nearby passages as leads/);
    assert.match(messages[0].content.text, /read_around.*anchor_chunk_id/);
    assert.match(messages[0].content.text, /add find inside read_around/);
    assert.match(messages[0].content.text, /restore_chunk_ids.*trace.*context_query.*mentions/);
    assert.match(messages[0].content.text, /find_mentions.*expand, find/);
    assert.match(messages[0].content.text, /context_query inside find_mentions/);
    assert.match(messages[0].content.text, /Omit incidental details/);
    assert.doesNotMatch(plain.messages[0].content.text, /find_mentions/);
    assert.doesNotMatch(plain.messages[0].content.text, /read_around/);
    assert.equal(messages[0].content.text.includes('grouped_passages'), pin_sources === 'grouped');
  }
  assert.deepEqual(
    (await ask({ as_of_iso, follow_clues: 'false' })).result,
    (await ask({ as_of_iso })).result,
  );
  assert.deepEqual(calls.at(-2), { ...calls[0], as_of_iso });
});

test('custom adapters keep the requested decision window for each bootstrap read', async (t) => {
  const inputs = [];
  const at = '2028-01-01T00:00:00.000Z';
  const rpc = await connect(
    t,
    createMcpServer(
      {},
      false,
      {
        recall(input) {
          inputs.push(input);
          return { hits: [] };
        },
        bootstrap(input) {
          inputs.push(input);
          return {
            context:
              input.as_of_iso === at && input.decision_context
                ? ''
                : '[core ' + randomUUID() + '] Disputed choice',
          };
        },
      },
      { toolset: 'minimal' },
    ),
  );
  const reply = await rpc('prompts/get', {
    name: 'load-user-context',
    arguments: { scope: 'catalog', as_of_iso: at, decision_context: 'true', task: 'Database' },
  });
  const prompt = reply.result.messages.at(-1).content.text;
  assert.doesNotMatch(prompt, /Disputed choice/);
  assert.ok(inputs.length >= 2);
  for (const request of inputs) {
    assert.equal(request.as_of_iso, at);
    assert.equal(request.decision_context, true);
    assert.equal(request.context_query, undefined);
  }
});

test('personal context stays personal with explicit selection on three-argument adapters', async (t) => {
  for (const binding of [undefined, '']) {
    const seen = [];
    const adapter = {
      bootstrap(input) {
        seen.push(input.scope);
        return {
          context:
            '[core ' +
            randomUUID() +
            '] ' +
            (input.scope === '' ? 'Personal entry' : 'Other project'),
        };
      },
    };
    const rpc = await connect(
      t,
      createMcpServer({}, false, adapter, {
        projects: { mode: 'explicit', ...(binding === undefined ? {} : { binding }) },
      }),
    );
    const prompt = await rpc('prompts/get', {
      name: 'load-user-context',
      arguments: { ...(binding === undefined ? { scope: '' } : {}), include_global_core: 'true' },
    });
    assert.deepEqual(seen, ['']);
    const text = prompt.result.messages.map((m) => m.content.text).join('\n');
    assert.match(text, /Personal entry/);
    assert.doesNotMatch(text, /Other project/);
  }
});

test('a three-argument MCP server defaults to explicit selection even with a custom adapter', async (t) => {
  const calls = [];
  const adapter = {
    recall(input) {
      calls.push(input);
      return { hits: [] };
    },
    bootstrap(input) {
      calls.push(input);
      return { context: '' };
    },
    expand(input) {
      calls.push(input);
      return { content: [{ type: 'text', text: '{}' }] };
    },
  };
  const rpc = await connect(t, createMcpServer({}, false, adapter));
  const call = async (name, args) => {
    const reply = await rpc('tools/call', { name, arguments: args });
    assert.ok(!reply.error && !reply.result.isError, JSON.stringify(reply));
    return JSON.parse(reply.result.content[0].text);
  };
  for (const [name, args] of [
    ['memory_recall', { query: 'project' }],
    ['memory_bootstrap', {}],
    ['memory_expand', { page_id: randomUUID() }],
  ]) {
    assert.equal((await call(name, args)).scope_required.reason, 'missing_scope');
    assert.equal(calls.length, 0);
    await call(name, { ...args, scope: '', decision_context: false });
    assert.deepEqual(calls.shift(), { ...args, scope: '', decision_context: true });
  }
});

test('expansion schemas distinguish standalone page pins, dated block windows and linked notes', async (t) => {
  const calls = [];
  const rpc = await connect(
    t,
    createMcpServer(
      {},
      false,
      {
        expand(options) {
          calls.push(options);
          return { content: [{ type: 'text', text: '{}' }] };
        },
      },
      { toolset: 'minimal' },
    ),
  );
  const tool = (await rpc('tools/list')).result.tools.find((tool) => tool.name === 'memory_expand');
  const props = tool.inputSchema.properties;
  const around = props.read_around.properties;
  const source = props.read_links.properties.sources.items;
  assert.equal(source.additionalProperties, false);
  assert.deepEqual(source.properties.as_of_iso, around.expand.properties.as_of_iso);
  assert.equal(source.properties.include_history.const, false);
  assert.equal(source.properties.chunk_ids.minItems, 1);
  assert.equal(source.properties.chunk_ids.maxItems, 16);
  assert.match(source.properties.chunk_ids.items.pattern, /block:/);
  assert.match(tool.description, /page_id.*top level/);
  assert.match(props.read_links.description, /as_of_iso/);
  for (const s of [around.expand, around.secondary]) {
    assert.ok(s.required.includes('chunk_ids') && s.required.includes('expected_version'));
    assert.ok(Object.hasOwn(s.properties, 'as_of_iso'));
    assert.equal(Object.hasOwn(s.properties, 'page_id'), false);
    assert.match(s.description, /chunk_ids/);
  }
  assert.match(around.secondary.description, /page_id/);

  const call = (args) => rpc('tools/call', { name: 'memory_expand', arguments: args });
  const expected_version = 'v'.repeat(43);
  const when = '2031-08-01T00:00:00Z';
  const page = { page_id: randomUUID(), expected_version, scope: 'catalog', as_of_iso: when };
  const pin = () => ({ chunk_ids: ['block:' + randomUUID()], expected_version, scope: 'catalog' });
  const dated = { ...pin(), as_of_iso: when };
  const other = { ...pin(), as_of_iso: when };
  const linked = (...sources) => ({ read_links: { question: 'Which terminal?', sources } });
  const current = pin();
  const native = { ...pin(), include_history: false };
  for (const bad of [
    { read_around: { expand: page } },
    { read_around: { expand: dated, secondary: page } },
    { read_around: { expand: dated, secondary: current } },
    linked(page),
    linked(dated, { ...other, as_of_iso: '2031-08-01T00:00:00.001Z' }),
    linked({ ...dated, as_of_iso: '2031-08-01' }),
    linked({ ...dated, include_history: true }),
    linked(current, dated),
    linked({ ...current, include_history: true }),
    linked({ ...current, chunk_ids: ['page:' + randomUUID()] }),
    linked(current, current),
  ]) {
    const reply = await call(bad);
    assert.ok(reply.error || reply.result?.isError);
    assert.equal(calls.length, 0);
  }
  const selected = (p) => ({ ...p, decision_context: true });
  const window = (expand, secondary) => ({ read_around: { expand, secondary } });
  for (const [args, wanted] of [
    [page, selected(page)],
    [window(dated, other), window(selected(dated), selected(other))],
    [linked(dated), linked(selected(dated))],
    [linked(dated, other), linked(selected(dated), selected(other))],
    [linked(current, native), linked(selected(current), selected(native))],
  ]) {
    const n = calls.length;
    const reply = await call(args);
    assert.ok(!reply.error && !reply.result.isError);
    assert.equal(calls.length, n + 1);
    assert.deepEqual(calls.at(-1), wanted);
  }
});

test('tools/list exposes prerequisites for dialogue and grouped reads before dispatch', async (t) => {
  let calls = 0;
  const rpc = await connect(
    t,
    createMcpServer(
      {},
      false,
      {
        expand() {
          calls++;
          return { content: [{ type: 'text', text: '{}' }] };
        },
      },
      { toolset: 'memory' },
    ),
  );
  const catalog = (await rpc('tools/list')).result.tools;
  const tool = catalog.find((tool) => tool.name === 'memory_expand');
  const { read_links, page_text } = tool.inputSchema.properties;
  assert.match(read_links.properties.search_dialogues.description, /up to three other pages/);
  assert.match(page_text.description, /If absent, omit/);
  assert.match(tool.description, /ordinary notes.*sources.*question.*Omit search_dialogues/);
  assert.deepEqual(read_links.dependentRequired, {
    search_dialogues: ['extend_dialogue'],
    dialogue_overviews: ['overviews'],
  });
  const { extend_dialogue, group_page_pins } = read_links.dependentSchemas;
  assert.deepEqual(extend_dialogue.required, ['max_bytes']);
  assert.deepEqual(extend_dialogue.properties.max_bytes, { type: 'integer', minimum: 3073 });
  assert.deepEqual(extend_dialogue.anyOf, [
    { properties: { turn_previews: true }, required: ['turn_previews'] },
    { properties: { dialogue_overviews: true }, required: ['dialogue_overviews'] },
  ]);
  assert.deepEqual(group_page_pins.required, ['share_page_metadata']);
  assert.deepEqual(group_page_pins.properties, {
    share_page_metadata: { const: true },
    turn_previews: false,
    dialogue_overviews: false,
    extend_dialogue: false,
    search_dialogues: false,
  });

  const chunk_id = 'block:' + randomUUID();
  const source = { chunk_ids: [chunk_id], expected_version: 'v'.repeat(43), scope: 'route' };
  const preview = [{ chunk_id, digest: 'a'.repeat(64) }];
  const read = (options) =>
    rpc('tools/call', {
      name: tool.name,
      arguments: { read_links: { sources: [source], question: 'Which gate?', ...options } },
    });
  const dialogue = { search_dialogues: true, extend_dialogue: true, max_bytes: 3073 };
  const grouped = { group_page_pins: true, share_page_metadata: true };
  for (const bad of [
    { search_dialogues: true },
    { search_dialogues: false },
    dialogue,
    { ...dialogue, turn_previews: preview, max_bytes: 3072 },
    { ...dialogue, dialogue_overviews: true },
    { ...dialogue, overviews: preview },
    { group_page_pins: true },
    { ...grouped, share_page_metadata: false },
    { ...grouped, turn_previews: preview },
    { ...grouped, dialogue_overviews: true, overviews: preview },
  ]) {
    const reply = await read(bad);
    assert.ok(reply.error || reply.result?.isError);
    assert.equal(calls, 0);
  }
  for (const good of [
    {},
    grouped,
    { ...grouped, overviews: preview },
    { ...dialogue, turn_previews: preview },
    { ...dialogue, overviews: preview, dialogue_overviews: true },
    { ...dialogue, turn_previews: preview, max_bytes: 8192 },
  ]) {
    const before = calls;
    const reply = await read(good);
    assert.ok(!reply.error && !reply.result.isError);
    assert.equal(calls, before + 1);
  }
});
