import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

// This process forwards the actual server protocol. It has no oracle or
// answer fallback. Keep only tool calls and evidence, never client metadata.
const [dir, build] = process.argv.slice(2);
const config = JSON.parse(readFileSync(join(dir, 'reader.json'), 'utf8'));
const allowed = ['memory_recall', 'memory_expand'];
const bounded = config.profile !== 'defaults';
const child = spawn(
  process.execPath,
  [
    '--import',
    new URL('offline.mjs', import.meta.url).href,
    join(build, 'dist/index.js'),
    'serve',
    '--toolset',
    'memory',
  ],
  {
    cwd: dir,
    env: {
      HOME: dir,
      USERPROFILE: dir,
      LANG: 'C.UTF-8',
      NOTION_DATA_SOURCE_ID: config.source,
      NOTION_TOKEN: 'fixture-notion',
      KB_CACHE_PATH: join(dir, 'index.sqlite'),
      KB_ENABLE_WRITES: 'false',
      KB_TRANSPORT: 'stdio',
      ...(config.policy ? { KB_PROJECT_POLICY: config.policy } : {}),
      ...(typeof config.binding === 'string' ? { KB_PROJECT_SCOPE: config.binding } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  },
);
const pending = new Map();
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const log = (event) =>
  appendFileSync(join(dir, 'reads.jsonl'), JSON.stringify(event) + '\n', { mode: 0o600 });
function reserve() {
  // A client restart cannot replenish the two-read allowance.
  for (const i of [1, 2]) {
    try {
      writeFileSync(join(dir, 'read-' + i), '', { flag: 'wx', mode: 0o600 });
      return i;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
}
const error = (text) => ({ isError: true, content: [{ type: 'text', text }] });
const input = createInterface({ input: process.stdin });
input.on('line', (line) => {
  const request = JSON.parse(line);
  const { id, method } = request;
  let index;
  if (method === 'tools/call') {
    const { name } = request.params;
    if (!allowed.includes(name) || !(index = reserve())) {
      log({ denied: allowed.includes(name) ? name : 'unknown' });
      send({ id, jsonrpc: '2.0', result: error('Tool or read budget unavailable.') });
      return;
    }
    if (bounded && name === 'memory_recall') {
      const args = request.params.arguments ?? {};
      request.params.arguments = {
        ...args,
        reinforce: false,
        max_tokens: Math.min(args.max_tokens ?? 8192, 8192),
      };
    }
  }
  if (
    ![
      'tools/call',
      'tools/list',
      'initialize',
      'ping',
      'notifications/cancelled',
      'notifications/initialized',
    ].includes(method)
  ) {
    if (id !== undefined)
      send({
        id,
        jsonrpc: '2.0',
        error: { code: -32601, message: 'Method outside the handoff probe.' },
      });
    return;
  }
  if (id !== undefined)
    pending.set(id, { method, index, name: request.params?.name, args: request.params?.arguments });
  child.stdin.write(JSON.stringify(request) + '\n');
});
createInterface({ input: child.stdout }).on('line', (line) => {
  const message = JSON.parse(line);
  const request = pending.get(message.id);
  pending.delete(message.id);
  if (request?.method === 'tools/list' && message.result?.tools) {
    message.result.tools = message.result.tools.filter((tool) => allowed.includes(tool.name));
    // Disclose the fixed allowance equally to both systems. Do not coach a
    // query, reveal a scenario label, or change the actual input schemas.
    if (bounded)
      for (const tool of message.result.tools)
        tool.description =
          (tool.description ?? '') +
          ' Session limit across both tools is two calls total, each up to 8192 UTF-8 bytes.';
    log({ tools: message.result.tools.map((t) => t.name) });
  }
  if (request?.method === 'tools/call') {
    const body = message.result?.content ?? [];
    if (message.error) message.error = { code: -32603, message: 'Tool failed.' };
    const text = body.map((c) => c.text ?? '').join('');
    const size = Buffer.byteLength(text);
    if (
      size > (bounded ? 8192 : 1048576) ||
      (!message.error && body.length !== 1) ||
      body.some((c) => c.type !== 'text' || typeof c.text !== 'string') ||
      message.result?.structuredContent !== undefined
    )
      message.result = error('Evidence budget exceeded.');
    if (message.result)
      message.result = {
        content: message.result.content.map((c) => ({ type: 'text', text: c.text })),
        isError: !!message.result.isError,
      };
    const shown = message.result?.content?.map((c) => c.text).join('') ?? '';
    log({
      index: request.index,
      tool: request.name,
      args: request.args,
      error: !!(message.error || message.result?.isError),
      returned_bytes: size,
      shown_bytes: Buffer.byteLength(shown),
      text: shown,
    });
  }
  send(message);
});
input.on('close', () => child.stdin.end());
child.stdin.on('error', (e) => {
  if (e.code !== 'EPIPE') throw e;
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => child.kill(sig));
child.once('exit', (code) => process.exit(code ?? 1));
