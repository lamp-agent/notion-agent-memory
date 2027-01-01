# Changelog

## 3.0.0-beta.1 (in development)

- Look up selected pages and citations by ID. Skip graph expansion for isolated seeds and dated searches with no closed versions in the selected project. [Compare full replies](docs/HANDOFF.md#check-a-performance-change-for-identical-replies) before and after collecting SQLite statistics.
- Distinguish a scheduled replacement from a decision that already expired. [Dated recall and expansion](docs/MEMORY.md#start-a-session-and-recall-evidence) can now mark the prior interval. A scoped miss tells the reader when to pause and ask which value applies.
- [Replay 52 public handoff pairs](docs/HANDOFF-RESULTS.md#public-draft-comparison) from 104 recorded Codex results, including drafts that are still usable, withdrawn or awaiting a successor.
- Carry the [2.4.2 warning](docs/UPGRADE.md#242) through dated links and reopened paragraphs. In a dated `verify` report, a matching paragraph can still show a warning about later edits elsewhere on the page.
- [Check handoff citations locally](docs/MEMORY.md#verify-handoff-citations-offline) with `verify`. A missing, changed or disputed source returns a nonzero exit code. The check reads the selected cache without syncing or changing receipts.
- Remind clients to [check a project decision](docs/MEMORY.md#start-a-session-and-recall-evidence) before applying a saved draft. The guidance is advisory and carries no page data. Try the [three draft scenarios](docs/HANDOFF.md#check-a-saved-draft) with a local reader or client.
- [Recalculate 28 public handoff pairs](docs/HANDOFF-RESULTS.md#recalculate-the-public-counts-offline) from recorded summaries and inspect the [separate Codex trial](docs/HANDOFF-RESULTS.md#seventh-trial) for `9decf5a`. Both reports use simulated Notion data.
- [Compare first results](docs/RECALL.md#can-an-existing-hit-move-to-first) from the same session rankings with two SQLite text indexes. This offline experiment leaves the server order unchanged.
- Preserve original paragraph text on pages ending in callouts, including the link added by `memory_supersede`. A title or overview can now defer the choice of page format to expansion with `page_text: "auto"`. [Check the selected page view](docs/MEMORY.md#copy-an-exact-quote) before copying or verifying an exact quote.
- [Exercise handoffs with `--literal`](docs/HANDOFF.md#check-a-literal-paragraph-after-a-change), inspect saved artifacts even after failed reads and [compare quoted text](docs/RECALL.md#verify-literal-quotations) across two builds with synthetic source pages.
- Compare the installed 2.6 preview and 3.0 project selection during [package checks](docs/UPGRADE.md#test-a-candidate-package), including rollback between two edits to a decision.
- **Breaking change**. Unbound memory reads now request a project. An explicit empty scope selects personal memory. Comparisons require a deliberate request, and project briefs include global core only on request. [Migration and rollback](docs/UPGRADE.md#30-beta)
- Keep exact project names in CLI `remember` and `recall` in explicit mode, including spaces in a local override. Use `remember --personal` to name the personal destination. Review [older write receipts](docs/UPGRADE.md#when-a-reply-is-lost) before switching modes.
- Check validity and disputed dates even for older clients omitting decision options. Preserve existing source permissions and the write ledger.
- Compare local CLI and server settings with [`scope status`](docs/PROJECTS.md#check-the-active-settings) before opening a cache or connecting to Notion.
- [Save or clear a binding](docs/PROJECTS.md#save-a-choice) with `scope bind` and `scope unbind`. Review first and save with `--apply`. Newly generated Claude Code hooks follow the profile. Directory inference requires `--auto-scope`.
- In [grouped clue results](docs/MEMORY.md#group-passages-by-page), reuse identical decision windows across hits to leave more room for excerpts. Each citation keeps its own selector and source version.
- Read [linked paragraphs](docs/MEMORY.md) at a single `as_of_iso` instant. Preserve edition checks and flag text edited after that instant. The MCP tool schema still excludes `include_history: true` from `read_links`. Distinguish whole-page citations from paragraph selectors for [neighbor reads](docs/MEMORY.md#include-neighbors-from-a-second-page).
- Set [`linked_bytes`](docs/MEMORY.md#follow-leads-across-several-pages) to give an optional follow-up read more room for long notes. The default stays at 3 KiB.
- Opt into [shared same-page selectors](docs/MEMORY.md#verify-several-passages-from-one-page) on linked reads. Keep each original passage and the excerpt before filling space saved by grouping. Single-block selectors remain the default.
- Run the [personal-scope benchmarks](docs/RECALL.md#measure-the-personal-scope) with and without decision checks. Stream the pinned LongMemEval questions to limit peak memory.
- Skip the historical search when the project has no superseded records. A new partial SQLite index also tracks records missing a replacement link.
- Follow obsolete names using indexed lookups in the visible supersession chain. Compare retrieval latency and coverage with `npm run bench:projects`.
- Check a local Claude Code installation with [fixed loopback messages](docs/HANDOFF.md#check-claude-code-transport-locally) and report transport separately from model quality.
- Verify Codex and Claude Code tool transcripts against the bridge receipts and the single final answer in [handoff trials](docs/HANDOFF.md#run-a-real-client).
- Exercise installed packages across upgrade, offline reads, lost acknowledgements, rollback and reopening with new receipts.

## 2.6.0 (in development)

- [Preview project selection](docs/PROJECTS.md) locally with `scope preview`. Opt in to binding and explicit selection across CLI, MCP, memory prompts, resources and HTTP reads. Unchanged 2.x profiles keep their existing defaults.
- Select personal memory without passing an empty shell argument. Compare projects on an unbound client with labeled, project-specific citations, without reinforcement or reminder consumption.
- Run the public handoff cases with `--policy explicit` and `--policy legacy` to check both behaviors.

## 2.5.0 (in development)

- Add a source-only [handoff benchmark](docs/HANDOFF.md) with shared and independent indexes. Model calls require a client, case and mode. Compare a static project brief, an earlier checkout and the candidate.
- Separate delivered artifacts and visible quotations from protocol coverage, unrelated results, missing clients and calls over budget. No client runs during installation or CI.

## 2.4.2

- Warn about historical wording when a block was edited after the requested time even if the page timestamp is earlier. Recall, expansion and related paragraph reads check the same local edition. The page timestamp, decision dates and write receipts stay unchanged.
- [Recheck historical quotations](docs/UPGRADE.md#242) after upgrading. A word-for-word match with the current source cannot establish what an earlier edition said.

## 2.4.1

- Fix a stale effective date when a team archives a decision and changes its replacement's start in the same sync. An existing index could omit the replacement after an earlier start or return it too soon after a postponement.
- Recheck adjacent decisions and pending replacements before accepting an earlier start. Keep the original write receipts. Range dates and instants that lose precision at the millisecond boundary cannot confirm a change.
- [Sync the affected cache and refresh citations](docs/UPGRADE.md#241) after upgrading. The 2.4 API and opt-in decision checks are unchanged.

## 2.4.0

- Add opt-in [decision checks](docs/MEMORY.md#check-an-effective-decision) to recall, expansion, session context and the two reading prompts. Check disputed dates even across restarts and independently rebuilt indexes.
- Keep a disputed replacement out of task evidence while continuing to return independent decisions. Distinguish an effective date from an edited page's wording. Pass the returned selector to recheck the source before quoting it.
- Treat sub-millisecond dates that would change under rounding as ambiguous during offline review.

## 2.3.0

- Inspect a single project's [replacement dates and relationships](docs/NOTION.md#review-one-projects-decisions-offline) with `doctor --offline --decisions --scope catalog`. The existing summary remains available without the new flags.
- Distinguish a completed local check from missing or unreadable evidence. Page links require `--show-pages`. A suggested end date requires both a visible dated successor and a matching local receipt.

## 2.2.0

See the [installation and rollback guide](docs/UPGRADE.md) for moving from 2.1. An installed-package smoke test covers both directions on a synthetic cache.

### Decision history

- Sync now [applies a rescheduled decision](docs/NOTION.md#reschedule-an-existing-decision) when both pages have matching dates and verified human edits. An index with a confirmed switch time keeps it during a partial edit.
- New Memories tables preserve effective dates and replacement links so a separate index can recover scheduled decisions and find current evidence by an old name.
- `init` and online `doctor` [report missing or incompatible decision columns](docs/NOTION.md#decision-history-across-indexes) without backfilling existing pages. Offline `doctor` also counts incomplete and conflicting replacement records in the local index.

### Recall and citations

- Keep transcript selection available when the preview ends before the first line break. Show matches in the original spelling when Unicode normalization changes character positions.
- Improve multilingual matching and follow superseded terms to current memories. Recall can now show separately cited supporting passages, including nearby replies, within the response budget.
- Add optional source versions to `memory_recall`. Use `--compact` or `--grouped` with CLI recall and `--json` to get reusable selectors. Direct recall still defaults to unpinned overviews.
- Preserve historical filters when expanding a passage. Use `memory_expand` to verify one or several exact quotes, read surrounding paragraphs or trace a phrase across notes. If a source version no longer matches, repeat recall with the original filters.
- Add the [`answer-from-memory` MCP prompt](docs/MEMORY.md#answer-from-memory) for checking claims, citing conflicting evidence and identifying gaps. It distinguishes the question date, the source’s explicit Notion `Occurred At` date and the validity filter. Filtering by date cannot recover earlier wording from an edited page.

### Optional follow-up reads and evaluation

- Use `recall --follow-clues` for related passages on current queries. The prompt also offers one extra read to recover clipped text, follow references across pages or retrieve complete dialogue lines. Searching additional conversations and changing transcript page selection are opt-in.
- Add offline [recall](docs/RECALL.md) and [transcript](docs/TRANSCRIPTS.md) benchmarks to compare page coverage, visible quotes and complete turns under byte limits.

## 2.1.0 (2026-12-05)

### Harness-First Context Engine & Zero-Friction DX

- **Layered Global User Profile + Project Context (`include_global_core`)**: `memory_bootstrap` and the new `compileContextBrief` compiler layer global user core memories (`scope` empty or `global`) with project-scoped core, recalled decisions, procedures, and due reminders under strict UTF-8 byte budgets and provenance firewalls.
- **Native MCP Resources, Prompts & Focused Toolsets**: Added `memory://profile`, `memory://context`, `memory://context/{scope}`, and `memory://status` resources, `load-user-context` and `save-session-memory` prompts, and `KB_TOOLSET=memory|minimal|full` (`memory` cuts tool-schema bloat to 8 focused tools). Everyday MCP write tools now auto-generate `operation_id` when omitted while preserving explicit UUID retries.
- **Smart Lazy Staleness Sync (`KB_AUTO_SYNC_STALE_SECONDS`)**: Single-flight coalesced incremental refresh with bounded timeout and graceful offline fallback to local SQLite cache, without pruning other clients' registered sources in shared caches.
- **Full CLI (`notion-agent-memory`)**: Added `init` (Notion URL parsing, auto-provisioning or database source discovery, `--seed-profile` starter templates), `connect` (one-command safe merge for Claude Code + `SessionStart` hook, Codex TOML, Cursor, Windsurf, Antigravity, Claude Desktop, OpenClaw, and generic MCP), `context` (`markdown` / `json` / `claude-hook` / `xml` + `--auto-scope`), `doctor`, `status`, `sync`, `remember`, `recall`, `serve`, and upgraded `demo`.
- **Drop-In Harness Kit & Bilingual Presentation**: Added universal `skills/notion-agent-memory/SKILL.md`, per-harness snippets under `integrations/`, starter memory templates, architectural SVG diagrams, bilingual `README.md` / `README.zh-CN.md`, `glama.json`, and `server.json`. Verified across 477 tests with zero new runtime dependencies.

## 2.0.0

- Add `npm run notion:bootstrap` to preview a root, provision linked V2 databases, import readable legacy notes and warm a local search index.

- Add progressive recall, on-demand visual expansion, context and time reminders, and multi-hop associative retrieval. Schema 8 records provenance, enforces trust boundaries for core memories and reminders, and recognizes independently attributable human edits.

- Add core, episodic, semantic and procedural memory with temporal recall, local access reinforcement, versioned belief lineage and evidence-linked consolidation. Schema 7 upgrades V2 caches in place. Five memory tools and three authenticated REST routes share the existing knowledge service.

- Search text and media with multilingual BM25, optional embeddings, graph-aware reciprocal rank fusion and optional reranking. Schema 6 indexes only changed passages and retains their citations. Review possible duplicates or contradictions before creating a page.
- Serve Streamable HTTP MCP, authenticated quick capture, signed Notion events and health on one port. Stdio clients can keep their existing configuration.

- Index image OCR, PDF pages and time-aligned audio/video transcripts. Reuse AI results by content hash and optionally publish a companion note beside the original media. Schema 5 retains existing text search, media and write receipts.

- Mirror media to a local or S3-compatible content-addressed vault, recover expired Notion file URLs and ingest native media with searchable captions. Schema 4 preserves previous media processing results.

- Support multi-source incremental sync, deletion inventories, signed Notion webhooks and durable background jobs. Follow relation or mention edges with `kb_get_neighbors`.

- Edit rich Markdown in place, preserve referenced media and read-only blocks, and append to a selected section with `kb_append_blocks`. Block search results include their heading path.

- Introduce the V2 knowledge base with native Notion blocks, a local SQLite block and media index, and a new `kb_*` MCP tool interface.
- Start with a separate V2 cache. The 0.x runtime, its journal format, and its private service adapters belong to the previous architecture.

## 0.3.3

- Enforce terminal operation state before a write reaches the authority. Incomplete terminal receipts fail closed.
- Add regressions for rejected, completed, and uncertain operations.

## 0.3.2

- Accept schema-valid authority input up to the default 512 KiB limit. Explicit lower limits still apply.

## 0.3.1

- Stage authority operations atomically before remote mutation.
- Preserve original request bodies and byte-level digests for recovery and verification.
