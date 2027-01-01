import { parseArgs } from 'node:util';
import { packageVersion } from '../version.js';

const help = `notion-agent-memory — Notion memory for AI harnesses

Usage
  notion-agent-memory [command] [options]

Get started
  demo                     Try the offline harness demo
  init                     Set up a Notion connection and warm the local cache
  connect <client>         Preview harness configuration. Use --apply to install
  doctor                   Check configuration, cache, Notion, and harness connections

Work with memory
  scope status             Compare local and server settings before any sync
  scope preview            Compare 2.x and explicit project selection offline
  scope bind | unbind      Preview a profile change. Use --apply to save it
  context                  Compile a scoped context brief from the local cache
  recall <query>           Search indexed memory with scores and citations
  verify                   Check quoted paragraphs against the offline cache
  remember <text>          Save a durable memory to Notion
  status                   Show index counts and sync progress
  sync                     Refresh the cache from Notion

Run the service
  serve                    Start the configured MCP transport
  --sync-worker            Run the standalone sync worker
  (no arguments)           Start MCP directly with the process environment

Examples
  notion-agent-memory demo
  notion-agent-memory init --root <notion-page-url> --seed-profile
  notion-agent-memory connect claude-code --project --apply
  notion-agent-memory scope bind --personal\n  notion-agent-memory context --scope catalog --format markdown
  notion-agent-memory recall "database decision" --auto-scope

Use <command> --help for options, or --version for the installed version.`;

const options = {
  serve:
    '[--env-file <path> [--guard-profile]] [--transport stdio|http] [--toolset full|memory|minimal] [--sync-worker]',
  demo: '',
  init: `[--root <url-or-id> | --database <url-or-id> | --data-source <id>]
  [--token <token>] [--env-file <path>] [--cache-path <path>] [--writes true|false]
  [--toolset memory|full|minimal] [--auto-sync-seconds <n>] [--seed-profile]
  [--no-sync] [--non-interactive] [--json]

To create a new custom env file: notion-agent-memory init -- --env-file <new-path>`,
  connect: `<client> [--apply | --dry-run] [--project] [--env-file <path>]
  [--toolset memory|full|minimal] [--with-hooks | --no-hooks] [--auto-scope] [--with-rules]
  Claude Code hooks use the profile binding. Add --auto-scope for repository inference.

Clients: claude-code, codex, cursor, windsurf, claude-desktop, antigravity, openclaw, generic, all`,
  scope: `status [--env-file <path> [--guard-profile]] [--json]
  notion-agent-memory scope preview [--scope <name> | --auto-scope | --personal | --all-scopes] [--no-global | --include-global-core] [--decisions] [--as-of <time>] [--env-file <path> [--guard-profile]] [--json]
  notion-agent-memory scope bind (--scope <name> | --personal | --auto-scope) [--env-file <path>] [--apply] [--json]
  notion-agent-memory scope unbind [--legacy] [--env-file <path>] [--apply] [--json]
  Bind and unbind preview changes to the existing user profile unless --env-file selects a different profile.`,
  context: `[--decisions] [--as-of <time>] [--scope <name> | --auto-scope | --personal] [--cwd <dir>] [--query <text>]
  [--context-query <text>] [--max-tokens <n>] [--no-global | --include-global-core] [--sync-if-stale]
  [--format markdown|json|claude-hook|xml] [--env-file <path> [--guard-profile]]`,
  doctor: '[--env-file <path>] [--offline [--decisions --scope <name> [--show-pages]]] [--json]',
  verify: `[--scope <name> | --personal] [--as-of <iso>] [--env-file <path> [--guard-profile]] [--json]
  Pipe in {"citations":[{"page_id":"...","quote":"...","expand":{...}}]}.
  Use an exact project or binding and the same date as recall --decisions.
  Copy each versioned expand selector unchanged. Add chunk_id for grouped paragraphs.
  Exit 0 means the submitted text matched locally. Review the conclusion separately.`,
  status: '[--env-file <path>] [--json]',
  sync: '[--mode incremental|full|tombstone_sweep] [--page <id>] [--env-file <path>] [--json]',
  remember: `<text> [--title <title>] [--scope <name> | --auto-scope | --personal]
  [--tier core|semantic|procedural|episodic] [--status fact|preference|hypothesis|episode]
  [--importance <0..1>] [--operation-id <uuid>] [--env-file <path>] [--json]`,
  recall: `<query> [--decisions] [--scope <name> | --auto-scope | --personal | --all-scopes] [--as-of <iso>]
  [--detail l0|l1|l2|auto_budget] [--limit <n>] [--max-tokens <n>] [--history]
  [--compact | --grouped] [--follow-clues] [--env-file <path> [--guard-profile]] [--json]

  --compact       Keep versioned source selectors in a shorter response
  --grouped       Share a versioned selector across same-page passages. May add
                  nearby text for current queries. Implies --detail auto_budget.
                  Use --json to get full selectors. For multiple quotes pass
                  verify_quotes to the memory_expand tool.
  --follow-clues  Look for related evidence in the remaining budget. Uses
                  --detail auto_budget and defaults to --compact unless --grouped
                  is set. Excludes --as-of and --history.`,
};

function commandHelp(command: string) {
  if (!Object.hasOwn(options, command))
    throw new Error('Unknown command. Run notion-agent-memory --help for usage.');
  return (
    'Usage: notion-agent-memory ' +
    command +
    ' ' +
    options[command as keyof typeof options]
  ).trimEnd();
}

export async function main(argv: string[]) {
  const [command, ...args] = argv;
  if (command === undefined || (command === '--sync-worker' && !args.length)) {
    const { runServer } = await import('../runtime/server-runtime.js');
    return runServer(command === '--sync-worker');
  }
  if (command === 'help' && args.length === 1) return console.log(commandHelp(args[0]!));
  if (['help', '--help', '-h'].includes(command) && !args.length) return console.log(help);
  if (['--version', '-v'].includes(command) && !args.length) return console.log(packageVersion);
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!))
    return console.log(commandHelp(command));
  switch (command) {
    case 'serve': {
      const { values } = parseArgs({
        args,
        options: {
          'env-file': { type: 'string' },
          'guard-profile': { type: 'boolean' },
          'sync-worker': { type: 'boolean' },
          transport: { type: 'string' },
          toolset: { type: 'string' },
        },
      });
      const { loadCliEnv } = await import('./env.js');
      const { env } = loadCliEnv({
        envFile: values['env-file'],
        guardProfile: values['guard-profile'],
        fallback: 'server',
      });
      if (values['guard-profile'] && !env.KB_TOOLSET?.trim()) env.KB_TOOLSET = 'memory';
      if (values.transport !== undefined) {
        if (values.transport !== 'stdio' && values.transport !== 'http')
          throw new Error('--transport must be stdio or http');
        // A harness reusing a daemon profile shares its cache. The daemon owns its webhook listener.
        if (
          values.transport === 'stdio' &&
          env.KB_TRANSPORT?.trim() === 'http' &&
          !values['sync-worker']
        )
          delete env.KB_WEBHOOK_PORT;
        env.KB_TRANSPORT = values.transport;
      }
      if (values.toolset !== undefined) {
        if (!['full', 'memory', 'minimal'].includes(values.toolset))
          throw new Error('--toolset must be full, memory or minimal');
        env.KB_TOOLSET = values.toolset;
      }
      const { runServer } = await import('../runtime/server-runtime.js');
      return runServer(values['sync-worker'], env);
    }
    case 'demo':
      parseArgs({ args, options: {} });
      return (await import('./demo.js')).runDemo();
    case 'init':
      return console.log(await (await import('./init.js')).runInit(args));
    case 'connect':
      return console.log(await (await import('./connect.js')).runConnect(args));
    case 'scope':
      if (args[0] === 'status')
        return console.log((await import('./scope-status.js')).scopeStatus(args.slice(1)));
      if (args[0] === 'bind' || args[0] === 'unbind')
        return console.log(await (await import('./scope-profile.js')).scopeProfile(args));
      return console.log(await (await import('./scope-preview.js')).scopePreview(args));
    case 'context':
      return console.log(await (await import('./context.js')).runContext(args));
    case 'verify': {
      const result = await (await import('./verify.js')).runVerify(args);
      if (!result.ok) process.exitCode = 1;
      return console.log(result.output);
    }
    case 'doctor':
    case 'status':
    case 'sync':
    case 'remember':
    case 'recall':
      return console.log(
        await (
          await import('./commands.js')
        ).runCommand(command, args, {
          onUnhealthy: () => {
            process.exitCode = 1;
          },
        }),
      );
    default:
      throw new Error('Unknown command or option. Run notion-agent-memory --help for usage.');
  }
}
