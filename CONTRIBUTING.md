# Contributing to Notion Agent Memory

Thank you for helping make local AI harnesses remember user and project context cleanly!

## Prerequisites

- **Node.js `>= 24.22.1`** (matches `.nvmrc` and CI; uses built-in `node:sqlite` and `node:test`).
- **Keep runtime dependencies minimal.** Production runtime currently depends only on `@modelcontextprotocol/server` and `zod`. Avoid adding runtime packages unless strictly justified.

## Local Development Workflow

```sh
git clone https://github.com/lamp-agent/notion-agent-memory.git
cd notion-agent-memory
npm ci
npm run check
npm run demo
```

`npm run check` runs:

1. Strict TypeScript compilation (`tsc --noEmit && tsc -p tsconfig.scripts.json`)
2. Prettier formatting verification (`prettier --check .`)
3. Build + full cross-platform test suite (`node --test "test/**/*.test.mjs"`)

Format changes before committing:

```sh
npm run format
```

## Measure historical reads with scheduled changes

Build this checkout and a separate trusted [63f119d checkout](https://github.com/lamp-agent/notion-agent-memory/commit/63f119db6bf613c36807bc341c391c9f754ba432) with the Node version in .nvmrc. Earlier versions use different guidance for an empty result, which fails the byte comparison. Run both commands from the new checkout.

```sh
npm run bench:projects -- --baseline ../baseline --scheduled-pairs 128 --rounds 5
npm run bench:projects -- --baseline ../baseline --scheduled-pairs 128 --rounds 5 --analyze
```

Both readers use the explicit project policy on one disposable SQLite database. The first command uses a fresh index. The second collects SQLite statistics before the warmup. Try 1, 8, 40 and 128 pairs per project. Compare broad requests, exact names, future names, the cutover instant and a project with unrelated future notes. Every pair must return byte-identical JSON, including project, date and citation data. Each round has 52 requests per reader, including repeated queries. Report these timings separately from the [release workload](docs/HANDOFF.md#compare-local-retrieval-cost).

## Check dated block pins through Claude Code

After building, follow the [local transport instructions](docs/HANDOFF.md#check-claude-code-transport-locally) with a trusted installed client. For a single test on Linux, run

```sh
node scripts/check-claude-transport.mjs --claude /usr/bin/claude --case historical --mode independent --linked
```

The ordinary transport check reopens a page. `--linked` searches for a word in the body and sends the original block selector to `memory_expand.read_links`. It explicitly restores that block so the test can compare the complete text, project, validity dates, version and selection digest with the fixture. It verifies the source block and trust level on both reads, including the exact citation URL for an external paragraph. A missing project or conflicting dates must stop after the first request. Omit the case and mode to check all 14 combinations. Repeat with `--policy explicit` for the bound profile.

The client uses a temporary profile and local fixed responses. Success checks request and response handling only. It leaves `model_score` null.

## Good First Contributions

- **New AI Harness connectors** in `src/cli/connect.ts` and `integrations/` (with safe preview + idempotent `--apply` tests).
- **Starter memory templates** in `templates/starter-memories/` for additional workflows (researchers, founders, ops engineers).
- **Documentation & translations** improving onboarding clarity.
- **Bug fixes & edge-case tests** for Notion block types, multilingual tokenization, or hook output formats.

## Pull Request Checklist

- All existing and new tests pass with `npm run check` (zero skips, zero failures).
- No live Notion credentials, private `.env` files, or personal data in commits or test fixtures.
- Existing CLI and MCP backward compatibility is preserved (`node dist/index.js` and `node dist/index.js --sync-worker`).
