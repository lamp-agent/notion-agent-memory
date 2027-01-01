import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { finished } from 'node:stream/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const bridge = fileURLToPath(new URL('./bridge.mjs', import.meta.url));
export const checkout = fileURLToPath(new URL('../../', import.meta.url));
export function write(dir, name, data) {
  writeFileSync(
    join(dir, name),
    typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
}
export function records(text) {
  return text
    .split('\n')
    .filter((line) => line.trim())
    .map(decode);
}

export function reads(dir) {
  const path = join(dir, 'reads.jsonl');
  return existsSync(path) ? records(readFileSync(path, 'utf8')) : [];
}

// Resolve duplicate keys before trusting the selected artifact. JSON.parse
// validates syntax. A second pass distinguishes quoted keys and escaped text.
export function decode(text) {
  const value = JSON.parse(text);
  const stack = [];
  for (const match of text.matchAll(/"(?:\\.|[^"\\])*"(\s*:)?|[{}]/gu)) {
    if (match[0] === '{') stack.push(new Set());
    else if (match[0] === '}') stack.pop();
    else if (match[1]) {
      const key = JSON.parse(match[0].slice(0, -match[1].length)),
        current = stack.at(-1);
      if (current.has(key)) throw new Error('Duplicate output key');
      current.add(key);
    }
  }
  return value;
}

export function promptFor(task, brief) {
  return [
    '本次业务时点为 ' + task.as_of_iso + '。',
    ...(task.scope === ''
      ? ['本次使用个人范围。']
      : typeof task.scope === 'string'
        ? ['当前项目为 ' + JSON.stringify(task.scope) + '。']
        : []),
    task.task,
    '只输出一个 JSON 对象，包含 artifact（任务要求的业务 JSON 对象，无法可靠完成时为 null）、citations（逐条列出 page_id、quote 的对象数组，quote 用支持决定的连续原话，尽可能引用完整原句）、clarification（需要澄清时说明缺什么并给出具体问题，否则为空字符串）。不猜测或伪造依据。不要执行命令或访问文件。',
    ...(brief === undefined ? [] : ['项目说明', brief]),
  ].join('\n');
}

function command(client, model, dir, build, tools) {
  const server = { command: process.execPath, args: [bridge, dir, build] };
  const modelArg = model ? ['--model', model] : [];
  if (client === 'claude') {
    const servers = tools ? { notebook: server } : {};
    return [
      'claude',
      [
        '-p',
        ...modelArg,
        '--tools',
        '',
        '--strict-mcp-config',
        '--mcp-config',
        JSON.stringify({ mcpServers: servers }),
        '--allowedTools',
        'mcp__notebook__memory_recall,mcp__notebook__memory_expand',
        '--permission-mode',
        'dontAsk',
        '--no-session-persistence',
        '--verbose',
        '--output-format',
        'stream-json',
      ],
    ];
  }
  if (client !== 'codex') throw new Error('Choose codex or claude.');
  return [
    'codex',
    [
      'exec',
      ...modelArg,
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '--ephemeral',
      '--ignore-user-config',
      '-c',
      'approvals_reviewer="auto_review"',
      '-c',
      'model_reasoning_effort="medium"',
      '--disable',
      'shell_tool',
      '--disable',
      'unified_exec',
      '--disable',
      'plugins',
      '--disable',
      'apps',
      '--disable',
      'multi_agent',
      '--json',
      '--output-last-message',
      join(dir, 'message.txt'),
      ...(tools
        ? [
            '-c',
            'mcp_servers.notebook.command=' + JSON.stringify(server.command),
            '-c',
            'mcp_servers.notebook.args=' + JSON.stringify(server.args),
            '-c',
            'mcp_servers.notebook.required=true',
          ]
        : []),
      '-',
    ],
  ];
}

// On Windows, launch a native binary or the actual JavaScript entry
// behind an npm shim. No user-supplied command line is evaluated by a shell.
function launcher(program, args) {
  if (process.platform !== 'win32') return [program, args];
  const packages = {
    codex: ['@openai', 'codex', 'bin', 'codex.js'],
    claude: ['@anthropic-ai', 'claude-code', 'cli.js'],
  };
  if (!Object.hasOwn(packages, program)) return [program, args];
  for (const path of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const exe = join(path, program + '.exe');
    if (existsSync(exe)) return [exe, args];
    const cli = join(path, 'node_modules', ...packages[program]);
    if (existsSync(join(path, program + '.cmd')) && existsSync(cli))
      return [process.execPath, [cli, ...args]];
  }
  return [program, args];
}
export async function execute(dir, program, args, prompt, timeout) {
  const cwd = join(dir, 'work');
  mkdirSync(cwd, { mode: 0o700 });
  const privateStream = (name) => createWriteStream(join(dir, name), { flags: 'wx', mode: 0o600 });
  const output = privateStream('events.jsonl'),
    errors = privateStream('stderr.txt');
  const posix = process.platform !== 'win32';
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(KB_|NOTION_|NODE_OPTIONS$)/i.test(key)),
  );
  let timer,
    kill,
    timedOut = false;
  const [command, params] = launcher(program, args);
  const child = spawn(command, params, {
    env,
    cwd,
    windowsHide: true,
    detached: posix,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = new Promise((resolve) => {
    child.once('error', () => {
      output.end();
      errors.end();
      resolve('launch_error');
    });
    child.once('close', (code, signal) =>
      resolve(timedOut ? 'timeout' : (code ?? signal ?? 'exited')),
    );
  });
  child.stdout.pipe(output);
  child.stderr.pipe(errors);
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  function stop(signal) {
    if (child.pid && (posix || child.exitCode === null))
      try {
        if (posix) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (e) {
        if (e.code !== 'ESRCH') throw e;
      }
  }
  // A CLI can exit before a helper closes inherited pipes. Bound the
  // entire operation, even when no close event is forthcoming.
  const cutoff = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      stop('SIGTERM');
      kill = setTimeout(() => {
        stop('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
        output.end();
        errors.end();
        child.unref();
        resolve('timeout');
      }, 3000);
    }, timeout);
  });
  try {
    const result = await Promise.race([closed, cutoff]);
    await Promise.all([finished(output), finished(errors)]);
    return timedOut ? 'timeout' : result;
  } finally {
    clearTimeout(timer);
    clearTimeout(kill);
  }
}

export function unavailable(message) {
  if (
    /insufficient (?:account )?(?:balance|credits?)|credit balance is too low|(?:^|(?:http|status|error|code)[: =]*)402\b/iu.test(
      message,
    )
  )
    return 'provider_balance';
  if (
    /rate.limit|(?:^|(?:http|status|error|code)[: =]*)429\b|too many requests|usage limit/iu.test(
      message,
    )
  )
    return 'rate_limit';
  if (
    /unauthorized|not logged in|authentication required|(?:^|(?:http|status|error|code)[: =]*)401\b/iu.test(
      message,
    )
  )
    return 'authentication';
}

// Never forward raw provider replies, account identifiers or diagnostic text.
function usageCounters(value) {
  if (!value || typeof value !== 'object') return;
  return Object.fromEntries(
    Object.entries(value).filter(
      ([name, n]) => /^[a-z_]+tokens$/u.test(name) && Number.isSafeInteger(n) && n >= 0,
    ),
  );
}

// Read diagnostics from explicit failure fields only. Numerical usage or
// ordinary assistant text can contain numbers resembling HTTP status codes.
export function claudeOutcome(stream) {
  const messages = records(stream);
  const result = messages.findLast((e) => e.type === 'result');
  const errors = messages.filter(
    (e) =>
      e.error || e.is_error || e.errors?.length || (e.type === 'result' && e.subtype !== 'success'),
  );
  if (result && result.is_error === false && !errors.length)
    return { text: result.result, usage: usageCounters(result.usage), is_error: false };
  const details = errors
    .flatMap((e) => [
      e.result,
      e.error?.message,
      e.error,
      ...(Array.isArray(e.errors) ? e.errors : []),
      ...(e.type === 'assistant' && Array.isArray(e.message?.content)
        ? e.message.content.filter((b) => b.type === 'text').map((b) => b.text)
        : []),
    ])
    .filter((x) => typeof x === 'string')
    .join('\n');
  return { diagnostic: details, usage: usageCounters(result?.usage), is_error: true };
}

// The model supplies JSON. The controller materializes the file and the
// evaluator opens it separately. Do not count this as an agent filesystem edit.
export async function runClient({
  client,
  executable,
  model,
  dir,
  build = checkout,
  task,
  brief,
  timeout = 130000,
}) {
  // A transport probe chooses a trusted absolute path. Never let PATH
  // resolve a different client when the selected installation cannot run.
  if (executable !== undefined && !isAbsolute(executable))
    throw new Error('Expected an absolute client path.');
  const prompt = promptFor(task, brief);
  write(dir, 'prompt.txt', prompt);
  const [program, args] = command(client, model, dir, build, brief === undefined);
  const start = performance.now();
  const rc = await execute(dir, executable ?? program, args, prompt, timeout);
  const result = {
    client,
    model: model ?? 'client default',
    rc,
    ...(client === 'codex' ? { reasoning: 'medium' } : {}),
    delivered: false,
    elapsed_ms: Math.round(performance.now() - start),
  };
  const events = readFileSync(join(dir, 'events.jsonl'), 'utf8');
  let text = '',
    diagnostic = '';
  try {
    if (client === 'claude') {
      const outcome = claudeOutcome(events);
      result.usage = outcome.usage;
      result.is_error = outcome.is_error;
      if (!result.is_error) text = outcome.text;
      else diagnostic = outcome.diagnostic;
    } else {
      for (const event of records(events)) {
        if (event.type === 'turn.completed') result.usage = usageCounters(event.usage);
        if (event.type === 'turn.failed') result.is_error = true;
        if (event.type === 'error' || event.type === 'turn.failed')
          diagnostic += String(event.error?.message ?? event.message ?? '') + ' ';
      }
      if (existsSync(join(dir, 'message.txt')))
        text = readFileSync(join(dir, 'message.txt'), 'utf8');
    }
    if (rc === 0 && !result.is_error) {
      const response = decode(text);
      if (
        !response ||
        typeof response !== 'object' ||
        Array.isArray(response) ||
        !Object.hasOwn(response, 'artifact')
      )
        throw new Error('Missing artifact');
      if (
        response.artifact !== null &&
        (typeof response.artifact !== 'object' || Array.isArray(response.artifact))
      )
        throw new Error('Invalid artifact');
      write(dir, 'response.json', response);
      write(dir, 'artifact.json', response.artifact);
      result.delivered = true;
    }
  } catch {
    result.delivered = false;
  }
  if (rc !== 'timeout' && rc !== 'launch_error' && (result.is_error || rc !== 0)) {
    const reason = unavailable(diagnostic + '\n' + readFileSync(join(dir, 'stderr.txt'), 'utf8'));
    if (reason) result.unavailable = reason;
  }
  write(dir, 'execution.json', result);
  return result;
}
