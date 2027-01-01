# Agent memory

Sync the intended data sources with `kb_sync`. Ordinary Notion pages then participate in recall. 3.0 reads require a [project selection or binding](PROJECTS.md). With neither, the response contains `scope_required` and no memory body. Ask the user which project applies. Use `scope: ""` for personal memory and `all_scopes: true` on unbound recall only for an explicit comparison. Filtering by scope narrows a search within that registry. The daemon bearer credential grants access across its registered sources.

## Start a session and recall evidence

When project selection is explicit and memory tools are enabled, the MCP server includes short instructions in its initialization response. They remind the client to check project decisions before applying a draft or a default, cite the effective source and ask about unresolved choices. They contain no project name or page data. A client may ignore this guidance. Initialization performs no recall, sync or write.

For example, a saved deployment draft still says MySQL. Search for the database decision in the selected project at the deployment time. If the old page has been archived and the replacement starts next month, neither page supports the draft today. Ask which engine applies before preparing the deployment. The [draft cases](HANDOFF.md#check-a-saved-draft) let you practice all three outcomes.

| Tool                 | Inputs and behavior                                                                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `memory_bootstrap`   | Selected or bound `scope` and optional `max_tokens` (1–32,768, default 2,000). Builds a local brief with pinned core memories first, followed by salient episodic or procedural summaries. |
| `memory_recall`      | Supply `query` and a selection. Narrow with `tiers`, `modality` and `limit` (1–100, default 10). Use `as_of_iso` and `include_history` to explore earlier beliefs.                         |
| `memory_remember`    | Write an observation with `text` and optional metadata, media, or reconciliation settings.                                                                                                 |
| `memory_supersede`   | Supply a new observation and the `old_page_id` it replaces.                                                                                                                                |
| `memory_consolidate` | Preview lessons derived from episodic evidence. A commit needs write access and an `operation_id`.                                                                                         |
| `memory_expand`      | Read full text for a page or selected chunk IDs. Optionally return native MCP image content from the asset vault.                                                                          |
| `memory_arm_trigger` | Register a scoped reminder with a visible Notion control page. Requires write access.                                                                                                      |

`memory_bootstrap` budgets the UTF-8 bytes of its `context` plus the serialized alert list when it contains reminders. Its outer JSON metadata is outside this budget. Check `omitted_core` to see how many pinned memories did not fit. Bootstrap leaves recall counters unchanged.

With a project scope, pass `include_global_core: true` to include core memories from both the empty scope and the literal `global` scope. The default keeps the existing scope selection. Only legacy mode can add fallback procedures from the empty scope. Pass `sync_if_stale: false` to read the cache immediately or `true` to request a refresh, using the configured staleness interval when available.

Harnesses that support MCP resources can read `memory://context/{scope}` with the scope encoded as one URI path segment. For example, `memory://context/engine%2Frelease` loads the `engine/release` project. Explicit resources use the selected scope. For a layered brief use `memory_bootstrap` with `include_global_core: true`. The context compiler also exports Markdown, XML, and Claude Code `SessionStart` JSON formatters. The brief's byte budget includes Markdown headings, page anchors, warnings, and reminder actions. The XML and hook JSON wrappers add transport overhead.

For MCP calls to `memory_remember`, `memory_supersede`, or `memory_arm_trigger`, the server generates an omitted operation UUID and includes it in the receipt. To retry after a lost response, supply your own `operation_id` on the first call and reuse it with the same arguments. The HTTP endpoint `POST /api/v1/memory/remember` requires the caller's UUID.

Recall keeps the identifiers needed to expand a hit and reopen its source. If a query only matches an obsolete term, the server can follow its local supersession chain to the eligible replacement. A hit found this way carries `matched_via: "supersedes"`. By default a recall increments the local access counter once per returned page. Set `reinforce: false` for evaluation runs. Reads and local counter updates are available with Notion writes disabled.

For multilingual notes, try a small number of subject words and their translations together, such as `航班 flight`. On an empty scoped search, `retry_hint` may suggest how to rephrase. It is static guidance, contains no matched text and cannot support a claim. It is omitted for decision conflicts, returned alerts and tight budgets. Keep the same scope and effective time when rephrasing.

### Check an effective decision

3.0 enables these checks for explicit reads, including when a caller passes `decision_context: false`. On 2.4 or in legacy mode, request them with `decision_context: true`. Select the project and business time. For example, check a planned switch before generating a deployment configuration.

```json
{
  "query": "Database",
  "scope": "catalog",
  "as_of_iso": "2028-01-01T00:00:00Z",
  "decision_context": true,
  "reinforce": false,
  "pin_sources": "compact",
  "detail_level": "auto_budget",
  "max_tokens": 8192
}
```

- With the settings above, `memory_recall` includes a `decision` on each primary hit and a versioned `expand` selector. [Grouped clue results](#group-passages-by-page) may reference an earlier identical `decision`. Pass that selector unchanged to `memory_expand`. A page can still be visible while a related date has changed. Expansion checks the relationship again. A new version of the cited text requires a fresh recall.
- `decision_checks` means pause the affected choice and ask the returned question. If the prior page ends in 2027 and its replacement starts in 2030, check which date was intended. The disputed interval includes the earlier instant and excludes the later one. An existing index can report a previously paired `indexed_boundary`. An index that sees a gap or overlap for the first time cannot reconstruct an earlier agreement. A different, independent decision can still be returned.
- A missing or changed link, an inaccessible successor or invalid dates may prevent resolving a replacement altogether. A partially edited record can have no usable hit. Read the checks even on an empty response. A bounded response can omit checks, reported in `decision_checks_omitted`. Raise the budget or run the [offline review](NOTION.md#review-one-projects-decisions-offline) before proceeding.
- `as_of_iso` selects applicability on indexed editions. `start_basis` distinguishes a declared start from the local index fallback. `synced_at` dates the local observation. `historical_only` marks an expired entry requested as history.
- A scheduled switch can give the prior page the `superseded` label immediately. On a visible page, `decision.within_prior_window: true` means the requested time is at or after the prior start and strictly before its end. The index and declarations agree on both dates and the reader detected no later edit. For a 2030 switch, the old page can therefore support a 2028 choice. Its link to the replacement stays in the page text. The link alone cannot establish that the new choice applies. The flag is optional. Its absence alone tells you nothing about applicability.
- Read `decision_checks` first. If a scoped search finds no evidence, `retry_hint` can suggest a single search with new terms and their translations. Keep the same project and time. If the choice still lacks support, pause that change and ask which value applies. A saved draft alone cannot settle it.
- If the page or any indexed block on it has a later edit, `edited_after_as_of` warns that the current edition cannot establish the exact historical wording. The warning applies to the page as a whole. A particular sentence may be unchanged. `page_last_edited_time` keeps the page's own timestamp. Even a successful `verify_quote` checks only the current text.
- `memory_bootstrap` accepts the same project, time and switch. Read `warnings` before using a brief. For `load-user-context` and `answer-from-memory` use string arguments, including `"decision_context": "true"`. A direct expansion can also pass `decision_context: true`. Quote verification and related reads keep the original selector filters.

```sh
notion-agent-memory recall Database --decisions --scope catalog --as-of 2028-01-01 --json
notion-agent-memory context --decisions --scope catalog --query Database --as-of 2028-01-01
```

This check compares recorded replacements. It cannot detect every contradiction between unrelated prose, certify a remote edit since the last sync or recover a missing historical edition. Sync both pages after resolving an issue.

### Verify handoff citations offline

Use `verify` before accepting an agent's work. Choose the project and business date yourself. Use the same profile and cache that supplied the evidence. If the work depends on a recent change, sync first. Verification alone never syncs, contacts a model or writes to the original cache. A live write-ahead log may require a private temporary copy.

1. Get evidence with `recall --decisions` or `memory_recall` as above. Read any decision checks and resolve omissions first.
2. For each sentence you want to check, keep the cited `page_id` and the exact `quote`. Attach the complete `expand` object from the selected hit, including its version. When a selector lists multiple `chunk_ids`, add the specific `chunk_id` beside `quote`. Keep every member in its original order inside `expand`.
3. Pass only the citations on standard input. In this shell example both commands use the same date. Keep files containing excerpts private.

```sh
notion-agent-memory recall Database --decisions --scope catalog --as-of 2028-01-01 --json
# After reviewing the hits and preparing citations.json
notion-agent-memory verify --scope catalog --as-of 2028-01-01 --json < citations.json
```

Build the input from the chosen hit and the text actually submitted. For example, with a single page or one paragraph selected, serialize this JavaScript object.

```js
const input = {
  citations: [{ page_id: hit.page_id, quote: 'The catalog uses PostgreSQL.', expand: hit.expand }],
};
```

Use `--personal` for personal memory. A profile binding also works. Omit `--as-of` on both reads for a current decision. A selector cannot choose the project, override a binding or silently switch to history. The command accepts 1–16 citations in one UTF-8 JSON object up to 128 KiB. Each quote must fit in 4,096 UTF-16 code units and occur verbatim inside one original Notion paragraph. Titles, generated Markdown, extracted media and text spanning paragraphs are ineligible.

**Exit 0** means all submitted items matched in one local snapshot. The result includes the oldest recorded sync among selected sources. It contains no page IDs or excerpts. A match cannot prove remote freshness, that the agent saw this text, that all necessary citations were supplied or that a conclusion follows. Keep treating external text as untrusted.

For a dated check, `matched` means the page timestamp and at least one matching paragraph in the selection are no later than the requested time. If another block on that page changed later, the same item carries `edited_after_as_of: true`. Check a dated copy before relying on the surrounding text. A pin for one block cannot borrow a match from another.

**Any other exit** means pause and review. The report numbers items from 1.

| Result                                     | What to check                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------ |
| `invalid_input` or `decision_pin_required` | Supply a nonempty list of versioned decision citations, without `--history`.   |
| `scope_mismatch` or `time_mismatch`        | Confirm the exact project and date with the requester.                         |
| `confirm_decision` or `unavailable`        | Check source access and effective dates, including the related page.           |
| `stale_pin` or `target_mismatch`           | Recall again and match each quote to its own page and block.                   |
| `quote_missing` or `edition_unconfirmed`   | Check the literal paragraph. A later edit cannot establish historical wording. |
| Cache or sync error                        | Check the selected source profile and follow the reported recovery advice.     |

### Choose how much evidence to retrieve

| `detail_level` | Use                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------- |
| `l0`           | Scan one-line abstracts before deciding which sources to open.                                    |
| `l1`           | Read short overviews with evidence anchors. This is the default.                                  |
| `l2`           | Read the original matched passage. Expand its page for surrounding material.                      |
| `auto_budget`  | Prefer detail for leading hits and shorter versions for later hits while respecting `max_tokens`. |

A budgeted recall measures the entire serialized result in UTF-8 bytes, including citations, alerts and metadata. This gives a conservative token estimate without a model-specific tokenizer. An empty response envelope must fit before any reminder can be consumed. Automatic packing reserves space for abstracts first and can upgrade leading hits to full passages. Compact multi-part lookups can also promote evidence from later pages. Check `omitted_hits` for evidence outside the budget. If an L2 request returns `has_more: true`, pass the entire `.expand` object to `memory_expand`.

A default L1 or automatic recall can include up to two `supporting_passages` per page. Each carries its own source locator, trust tier, excerpt and any warnings. A `matched_via` of `retrieval` means the passage matched directly. An `adjacent` passage supplies context from an immediately neighboring question or possible reply under the same parent. A `nearby` passage adds topical context from up to two sibling paragraphs away, stopping at a heading, media item, missing or filtered block, or different parent. A direct match keeps its retrieval label even when it is nearby. Check the text before treating a neighbor as an answer.

Supplements share the result budget and add at most 8,192 bytes in total when no budget is given. They do not consume page slots or increment access counts separately. Explicit L0, explicit L2, history and modality-filtered requests omit supplements. Automatic recall can defer a long full-text upgrade for a first-person question in English or Chinese so a short personal statement and a longer reply can fit together. This affects display priority only. Pronouns do not establish authorship. The task brief budgets primary results before additional passages. When a page overview must be shortened, its page link remains and inline sample anchors are removed to avoid citing the wrong block.

For first-person queries, local lexical recall can give a short statement from elsewhere on the page priority over a long neighboring reply. It must match the topic in its own text. The automatic budget can show an L0 primary and a separately anchored L1 supplement together. An explicit L0 request still returns abstracts alone.

A verbatim question in the archive can outrank its answer. If a single question matches the query exactly, a statement on the same page containing its key terms can become the displayed block. The page keeps its ranking and salience. In the detailed response, `page_match` records the original question's chunk ID and lexical score, while `retrieval` describes the displayed block. This selection applies to native lexical hits and leaves historical, media-filtered, hybrid and provider-reranked results in their original order. A lexical match can still be mistaken. Check the quotation and source before relying on a particular value.

### Answer from memory

In an MCP client, invoke the `answer-from-memory` prompt with `question`, the selected `scope` or a profile binding, and optional `asked_at` and `as_of_iso`. By default the server uses `pin_sources: "compact"` to recall up to ten hits within 8 KiB with reinforcement off. It returns evidence and instructions for the client agent to check sources and write the answer. In legacy mode only, omitting the scope searches all projects. For a requested comparison on an unbound client, pass `all_scopes: "true"` to the prompt. An explicit empty string selects the empty scope. Check the source scope on each expansion before interpreting two records as a conflict. The displayed scope is limited to 256 code points.

For “Which trains did I book yesterday?”, pass the time of the original question as `asked_at`, for example `2026-04-03T09:15:00+08:00`. The prompt reserves space for that JSON member within the 8 KiB evidence allowance. The question text, instructions and message wrappers are separate. Omitting this timestamp leaves the question time unspecified.

The prompt enables `include_source_time: true`. Direct `memory_recall` calls default to off. A primary hit can carry `source_occurred_at`, the start of the unique native Notion `Occurred At` date field. Its supporting passages share the page date. `memory_expand` supplies it on the page and on each applicable chunk, including mixed-page requests. The version check covers the exact spelling, so recall again if an old pin fails after upgrading.

Use this field to interpret “yesterday” in a dated journal entry only when the text supports that reading. A page may quote an older message or describe events on multiple days. Date-only values have no implied local midnight. Offset timestamps keep their original offset. Missing, ambiguous, invalid and inconsistent values are omitted. Creation, edit and sync times or preview labels cannot establish the event date.

An `as_of_iso` query checks the validity interval of each currently indexed record. An expansion includes `page_last_edited_time` and sets `edited_after_as_of` when the page or one of its indexed blocks was edited later. In that case, the current text cannot prove the wording that was present at the time.

Without prompt support, call `memory_recall` directly. For example, to check when to fail over and who approved it, use `{"query":"failover approval","scope":"platform","pin_sources":"compact","reinforce":false,"detail_level":"auto_budget","max_tokens":8192}`. Pass the chosen passage's complete `.expand` object to `memory_expand`. To check an exact phrase, add `verify_quote`.

```js
const args = { ...passage.expand, verify_quote: 'Fail over after 15 minutes' };
```

- **Check the wording.** `verify_quote` looks for the exact original text in the current window of one page body or one chunk. For a single chunk, leave `offset` at zero. When `quote_check.status` is `found`, `quote_check` gives the first match's URL and zero-based Unicode code point offsets `[start, end)` from the start of that body. Offsets refer to the selected `body_text`, `body_annotated`, `body_markdown` or chunk text before XML wrapping. For native content, the quote must also exist in the plain text of a single source block. Formatting can interrupt an otherwise continuous phrase. A page title alone is insufficient. `not_found_in_window` says nothing about other windows or sources. Follow `quote_check.next_text_offset` as `text_offset` if present. The overlap catches a phrase across a page break.
- **Continue reading.** Keep the same selection and pass `source_version` back as `expected_version`. Use `next_offset` as `offset` for more chunks, or the relevant body's `next_text_offset` as `text_offset` for more text. To cite one block from a page or batch, switch to that block's `chunks[i].expand`, which has its own version. If a version check fails, repeat the pinned recall with the original filters. The version includes the ordered selection, normalized time, history, scope, tiers, local page revision, validity, trust and media bindings. A resync can conservatively invalidate a version. Reading a page never bypasses the current registry and visibility checks.
- **Check the meaning.** Read the surrounding text before citing `quote_check.url`. An exact match alone cannot establish a claim. If only the delay is documented, cite it and say the approver is unknown. Cite both sides of unresolved conflicts and report read failures separately.

### Copy an exact quote

A field guide might say `C:\birds\field_notes`. Markdown adds backslashes to preserve punctuation. Blindly deleting them would also destroy the path.

- For a literal paragraph, copy the original phrase from L2. In JSON, each real backslash is written twice. Decode an external XML envelope once and keep its warnings.
- An L0 header or L1 overview can supply `page_text: "auto"`. Reuse it with `verify_quote` on the second call. The server selects the view when the page opens. Read the single body field in the reply and keep `auto` for all continuations. A summary may be shortened or include generated labels. Check the original phrase alone.
- When `hit.expand.page_text` is `"plain"`, pass the entire selector. Read `body_text`. This view is available for flat pages of plain paragraphs. Its offsets apply only to that view. A blank line between paragraphs cannot establish a quote across two blocks.
- When `hit.expand.page_text` is `"annotated"`, read `body_annotated`. For example, a replacement may contain `[dawn_17]` and a trailing note linking to its predecessor. The original identifier and rendered link are both visible. The note retains its formatting. Check its wording using its own block.
- A rich page opened with `auto` and ordinary page reads without `page_text` use `body_markdown`. Keep the formatting of links, struck-out instructions, nested lists and other rich content in view. Use `chunks[i].expand` to check one source block. A Markdown escape, a link destination or a preview badge alone cannot support a claim. If formatting interrupts a phrase, verify a shorter continuous passage or cite separate passages.

```js
const args = { ...hit.expand, verify_quote: 'C:\\birds\\field_notes' };
```

For an annotated page, `paragraph_chars` counts the Unicode code points in the displayed paragraph prefix after decoding the external envelope. This applies to both the L2 `excerpt` and the current expansion window. In JavaScript use `Array.from(decoded).slice(0, paragraph_chars).join('')`. A window that contains only notes or the separator before them has zero paragraph characters. `quote_check.start` and `end` still refer to the whole selected view. A page check cannot verify the note, a synthetic separator or a phrase assembled from adjacent paragraphs.

The reader selects this view only when a page starts with plain paragraphs, ends with one or more callouts, has no nested content, and the original text differs from its Markdown. A heading, link or strike-through in a body paragraph, or a paragraph after a callout, keeps the page in Markdown. Editing a note invalidates the old versioned selector too. [Try the handoff check](HANDOFF.md#check-a-literal-paragraph-after-a-change).

Use the complete selector as returned. Keep `page_text` absent if the pin omitted it. Adding or changing the view can invalidate `expected_version` even when the page is unchanged.

- For a page, pass `hit.expand` directly to `memory_expand`. Keep `page_id` out of `read_links.sources`.
- For ordinary notes, `read_links` already follows clues across eligible pages. Start with only `sources` and `question`. All selectors must refer to native paragraph blocks and use matching filters.
- For clipped dialogues, `search_dialogues` requires `extend_dialogue` and its [preview inputs and byte allowance](#follow-leads-across-several-pages). Clients that check the JSON Schema returned by `tools/list` can catch missing options before making a call. The server still checks the selected blocks, filters, dates and versions.

```js
// Both hits have compatible, pinned block selectors.
const args = {
  read_links: {
    sources: [first.expand, second.expand],
    question: 'Which meeting moved to Thursday?',
  },
};
```

The editable `kb_get_page.body_markdown` and Notion blocks are unchanged. For an edit, fetch the editable body again. A plain quote cannot preserve a formatted document.

### Verify multiple quotes

Send `memory_expand` a single `verify_quotes` argument to check several pinned block quotes together. For example, suppose the main paragraph of a grouped hit describes a delay, the first supplement identifies an approver and a separate note sets the deadline. Build the arguments from the selectors you received.

```js
const args = {
  verify_quotes: [
    {
      expand: hit.expand,
      quotes: [
        { chunk_id: hit.expand.chunk_ids[0], quote: 'Fail over after 15 minutes' },
        { chunk_id: hit.expand.chunk_ids[1], quote: 'Approved by Lena' },
      ],
    },
    {
      expand: note.expand,
      quotes: [{ chunk_id: note.expand.chunk_ids[0], quote: 'before Friday' }],
    },
  ],
};
```

Copy each complete selector, including `expected_version`, the ordered `chunk_ids` and any filters. For a grouped hit, index 0 is the main block and index i + 1 belongs to `grouped_passages[i]`. A page selector without chunk IDs needs one ordinary expansion first. Use the relevant `chunks[i].expand` from that result. Choose a continuous phrase from the source. Exclude preview labels, clipping ellipses and wrappers. Decode XML escapes once when quoting wrapped text.

The response contains a flat `quote_checks` array in group order, then quote order. Each item contains the parent `source_version`, selected `chunk`, `quote_check`, `text_offset` and `warning_flags`. The chunk has a separate single-block `expand` selector for follow-up reads. Check its meaning, scope, source date and warnings before citing the URL. A matching phrase can occur in a denial or a question.

- **No exact match.** Only that item returns `not_found_in_window`. When its `quote_check.next_text_offset` is present, repeat that quote with the suggested `text_offset` inside the quote entry. Each window covers up to 16,000 Unicode code points.
- **Invalid or changed source.** The server checks every complete selector in one read snapshot, including its uncited members. An unavailable chunk, changed edition or invalid selector fails the request as a whole. Recall again with the original filters before retrying.
- **Limits.** The batch accepts up to 16 quotes, each up to 4,096 UTF-16 code units, and up to 64 selected IDs total with at most 16 per selector. The serialized group list must fit in 128 KiB. The tool result must fit in 1 MiB. Split large requests into smaller batches. Each batch gets its own snapshot. For images or video frames use a separate ordinary expansion.

### Choose a source format

`memory_recall` accepts four `pin_sources` settings. Version checks count toward the recall budget.

- `false` (default) leaves sources unpinned.
- `true` keeps the usual response fields and adds a complete `.expand` object to each primary and supporting passage.
- `"compact"` keeps that same `.expand` object, `page_id`, `trust_tier`, `detail_level` and `excerpt`. It preserves L1 anchors, external XML wrappers and media locators. It omits empty `warnings` and the default `matched_via: "retrieval"`, while retaining other values such as `"adjacent"`. It keeps available `asset_id`, `start_ms`, `end_ms` and `page_number` locators. It omits titles, separate URLs, speakers, ranking details and `additional_citations` even without a byte limit. Use `true` with unbudgeted L1 or L2 for the detailed view.
- `"grouped"` requires `auto_budget` and can [group paragraphs by page](#group-passages-by-page) under one ordered selector.

For `auto_budget` with compact pins, a direct question can reserve the complete leading paragraph when it also ranks first lexically. The first three pages otherwise give short matching paragraphs a chance to fit early. A recommendation may depend on preferences elsewhere, so requests such as “Can you recommend a workshop?” still give short matches priority. A primary abstract can therefore have a directly matched supporting passage, with a separate version check for each.

With at least four competing pages, compact and grouped automatic recall can spend more of the budget on one long paragraph. For example, the full project name may appear only at the start of a meeting record, while the decision is several pages of text later. A shorter note about a related meeting can rank higher. Recall keeps that ranking and can complete the project record when the opening covers at least four query topics and more than any competing primary excerpt. The full text must cover at least two more topics than every other primary excerpt. The opening is the first 160 UTF-16 units after normalization, with complete word boundaries checked against the entire paragraph.

The first page can also qualify when it ranks first lexically, scores at least 35% above every other page and matches at least three topics. A short competing primary matching as many topics blocks this route. Multi-part reading plans use only this second rule, after admitting page previews and trying to complete the existing leaders. Otherwise recall waits for the first three previews and the selected page. When a later record qualifies it also budgets for short, plain-text primary paragraphs among the first three that precede it. A paired or preferred passage on the candidate page keeps the ordinary allocation.

Both rules use current lexical results and skip personal lookups, recognized recommendations and dialogue plans. Candidates come from the first ten pages. The paragraph must exceed 2,400 UTF-8 bytes, match its indexed text exactly and have no heading or detected warning. The complete compact hit, with quotation, escaping and selector, must fit within 70% of the original budget. The combined result must still fit. Later pages and supplemental context can drop out. Check `omitted_hits` and expand relevant sources for comparisons. Omitted pages receive no reinforcement and prevent the optional clue lookup. Neither rule changes a score or a trust tier.

When the response includes a page date, a partial L0 preview can be shortened around the match. A short supporting paragraph can be cheaper in full than in an overview that repeats the block ID. In that case, compact automatic recall may return it as L2 if its complete text matches the overview body exactly and there is no heading to lose. Every passage retains its own pinned selector and trust information.

After the ordinary allocation, compact automatic recall can reclaim space from an L1 overview that repeats the full text and a block ID already present in its selector. This applies to native paragraphs without headings. It keeps the original page order, passages, version checks, dates and trust warnings. It uses the savings to append another complete paragraph or finish a partial preview whose displayed text occurs verbatim in the full source. If no additional evidence fits, it keeps the original response. Explicit detail levels and historical lookups skip this step.

For a question naming one participant, such as “What did Nora pack for the workshop?”, compact automatic recall can show nearby lines beginning with `Nora:` or `小满：`. It looks for two alternating labels across at least three short, consecutive paragraphs without headings. The topic must match a primary passage in the first three pages. A response can be up to two paragraphs away on the same page. When space is tight, it can replace a supplemental match on that page or a later page, so some earlier context may disappear. It keeps primary passages, paired answers and warning-bearing citations. This step uses current lexical results and skips historical, modality-filtered and reranked lookups. Labels can be ambiguous. Check the surrounding exchange before attributing a statement.

For questions such as “How many bowls passed inspection, and how many aprons sold at the market?”, compact automatic recall looks for distinct terms from multiple parts of the question across at least two pages. It considers native lexical matches on the first ten pages. A partial preview on a participating page may shrink to make room for complete paragraphs. Eligible primary passages in the first two positions get first consideration. Other passages compete on topic coverage, rank and estimated size. A paired reply or preferred statement on the same page gets a chance before a competing supplement. This path can show a full paragraph as L2 even under a heading. Expand the pinned source for more context.

The multi-part path keeps the page order and primary selections. It skips historical lookups, modality filters, provider reranking and literal identifiers. First-person lookups retain the personal evidence priority described below. Two passages can match the same query without being logically connected. Each paragraph has its own trust label and version check, and each addition must fit the serialized byte limit.

For a personal lookup such as “How many visits did I make?”, compact automatic recall also tries to fit short first-person observations from later pages. When several paragraphs on a page match, a statement mentioning the subject alongside a quantity or date can take a supporting slot. When the leading long paragraph also ranks first lexically, recall tries to complete it before adding lower-ranked details. It defers that upgrade if a second short personal statement on the page or a preferred short match on a later page competes for space. The original page order and primary passage stay intact. First-person wording is a relevance signal only. Check the speaker, date and meaning before attributing a statement or adding quantities together.

Both pinned formats include `expected_version`, applicable filters and either `page_id` or `chunk_ids` inside `.expand`. Agents can copy it directly without parsing IDs. Compact passages omit the separate `chunk_id` and omit `block_id` when `expand.chunk_ids[0] === 'block:' + block_id`.

### Group passages by page

Set `pin_sources: "grouped"` on the `answer-from-memory` prompt when a reply or correction may be in another paragraph on the same page. For `memory_recall`, also set `detail_level: "auto_budget"`. The CLI flag `--grouped` selects both.

```sh
notion-agent-memory recall "Where did we move the mural after the rain?" --grouped --max-tokens 8192 --json
```

The server first packs the usual compact response, including any requested clue lookup. On eligible pages, a single versioned `expand` selector covers the main block and its supplements. This frees space for up to six additional complete paragraphs across the first three pages, with at most seven blocks in any group. They can be direct matches or nearby paragraphs up to two sibling positions away. Grouping preserves the selected blocks, their order and their warnings. Without clue following it also preserves each original excerpt. New paragraphs may only provide context. Check who is speaking, especially after a topic change. History, explicit time filters and modality filters skip this extra lookup.

For a current question in one scope, grouped clue results can share an identical decision window between blocks with the same trust tier. If `hits[3].same_decision_as` is `0`, use `hits[0].decision` for `hits[3]`. The index is zero-based and points directly to a preceding hit with a complete `decision`. Copy only that field. Keep the excerpt, warnings, occurrence date, page ID and versioned `expand` from `hits[3]`. A shared window says nothing about whether the sources agree. Explicit historical reads, comparisons, compact pins and grouped reads without clues keep the full decision on every primary hit.

Use `--grouped --follow-clues` or pass `follow_clues: true` with grouped recall to follow indirect links. The `answer-from-memory` prompt accepts `follow_clues: "true"` as a string. Leave this off for historical lookups. When the question omits a code or nickname, a neighboring line may be the only place that explains it. Suppose one person writes “Q72 means a glass harmonica” and another writes “Use Q72 for the opening chime.” Asking about the opening instrument can bring back both statements. After direct matches and replies, at most two of the six extra paragraphs can come from repeated terms, a definition, or the reason for a changed decision. A second step that depends on a connecting paragraph is skipped if that paragraph didn't fit. These passages are marked `nearby`. Check both passages before joining the facts. A repeated word alone can refer to different things.

With both grouping and clue following enabled, the server can spend leftover bytes on a clipped primary paragraph. For example, a preview may show a flower festival and directions but omit the name of the park. After choosing all replies and related passages, the server can replace that preview with the full paragraph under the same selector. It checks that the preview was generated in this request with one cut and that the original text matches the full L2 passage exactly. It skips headings, warnings and previews shortened a second time. Ellipses in the original are preserved. This step cannot trigger another clue lookup. An optional subsequent read can use the newly visible text.

In a multiline note, an L0 match can begin halfway through a speaker's reply. With the same options, the server can spend the remaining space to show the complete lines overlapping that preview. If they do not fit together, it can finish one edge of a multiline selection. The preview stays L0 and keeps the same version and source. A newline can now separate speakers inside the preview. This applies to focused lexical matches in plain paragraphs longer than the L1 window and up to 8,192 UTF-16 code units. It skips ambiguous cuts, warnings, reranked results and differences between the original and rendered paragraph. Reopen the source before attributing a statement to a person.

For a hit with `grouped_passages`, you can [verify multiple quotes](#verify-multiple-quotes) directly. To inspect the whole group before choosing a quote, use the following steps.

1. Pass the hit's entire `expand` object to `memory_expand` without `verify_quote`. Preserve the ID list and its order. Each member inherits the page ID, trust tier and any page date. It keeps its own excerpt, detail level, warnings and match label when present.
2. Read the main paragraph in `chunks[0]`. For `grouped_passages[i]`, use `chunks[i+1]`. The order reflects selection priority. Do not assume that it gives a timeline.
3. Call `memory_expand` again with the chosen chunk's own `expand` object and `verify_quote`. A group version is bound to the entire selection. If a version fails, repeat the original recall before citing that page.

Hits without `grouped_passages` retain the compact format, including individual selectors for any `supporting_passages`. This can happen for a page summary, a media hit or a single paragraph. Without decision checks the response format stays the same. See the [offline comparison](RECALL.md#compare-grouped-and-compact-citations).

### Ask for one automatic read

For a current question, pass this argument object to the MCP prompt `answer-from-memory`.

```json
{ "question": "When does the Cobalt inspection start?", "follow_clues": "auto" }
```

The server recalls once without reinforcement, using grouped pins by default. You can request `pin_sources: "compact"` explicitly. The first evidence message keeps the normal 8,192-byte recall budget, adjusted for `asked_at`. A fourth message reports `supplement.status`. A value of `read` includes `supplement.evidence` from one local `read_around` with a separate 3,072-byte tool result limit. A value of `skipped` includes a reason when the lead is absent or ineligible. These limits exclude the prompt instructions, message framing and quote verification. A changed source version or failed read still raises an error.

The first displayed block anchors the read. The server tries to restore likely clipped previews and look for replies. For a project lookup it prefers a reference code shared by the question and the lead. It can also follow a name introduced by a complete L2 passage in that first selection. A reply such as “We filed it under Copper Beech” can connect a collection question to a packing note on another page. A separately pinned hit cannot supply that name.

Some questions depend on two conversations. The first page might name a supplier while the reply below a matching paragraph on another page gives the collection time. After the first read has allocated space for restorations, replies and mentions, the server can use the remaining bytes for the second conversation. It considers the other page hits in recall order and chooses the first compatible group of at least two fully displayed L2 paragraphs with no warnings. The group must have its own page ID, the same trust tier and filters, and all of its IDs must already be in the skip list.
If no such group exists, the server looks for pages with at least one L1 overview. A single overview can qualify. Each overview needs a block locator matching its position in the pinned selection. The server excludes previews with warnings or signs of clipping and requires the same trust tier and filters. Any L2 members must already be on the skip list. An overview can help locate a reply without supplying a name to trace or adding an ID to the skip list.

The fallback ranks pages by terms from the question missing from the first group. Longer terms get more weight, up to eight characters, and terms repeated across previews get less. Ties follow recall order. The server needs a positive match. All members contribute to the score, but the first block still anchors the window. A reply more than four positions away can be missed, and a matching page may concern a different task.

Read `supplement.evidence.secondary.chunks` against the second page’s own anchor, dates and source version. These replies do not continue the first conversation. No second section appears if no additional paragraph fits or qualifies. Both selections still undergo version checks. If the result is already limited and even the smallest possible second entry would exceed the byte limit, the server skips loading that neighborhood. This can increase the size of both the internal request and the result while keeping the same 3,072-byte result ceiling.

The automatic reader looks for English and Chinese naming, labeling and renaming phrases. It skips marked-up or multiline sources, clipped text and passages longer than 1,024 UTF-16 units when choosing a name. It checks for proposals, withdrawals and competing names. When the cues tie, the reader falls back to the shared question terms or ordinary neighbors. These are language heuristics. They can miss an alias or pick an unrelated namesake. The prompt does not decide whether the additional context answers the question. Check each claim against its source, including the identity, project and date. Use `follow_clues: "true"` to choose your own next read. Both modes require omitting `as_of_iso`. The lower-level `memory_recall` tool still accepts a boolean only.

### Follow leads across several pages

When a question depends on more than one note, try the optional `linked` mode of `answer-from-memory`.

```json
{
  "question": "Where do we collect the festival banners and who has the key?",
  "follow_clues": "linked"
}
```

This mode uses the same first recall as `auto`, including grouped pins by default. Both modes allow one additional local read with a 3,072-byte tool result by default. Choose `auto` to keep the first conversation together. Choose `linked` to let paragraphs from several pages compete for that space. A useful reply can be displaced. Neither mode runs for an `as_of_iso` request.

For a long note, set `"linked_bytes": "8192"` alongside `"follow_clues": "linked"`. This optional decimal string sets a limit of 3,072 to 8,192 UTF-8 bytes for the serialized result of that one extra read. The first recall and all project, time and version checks stay the same. A larger budget can fit an entire clipped paragraph, which can displace shorter passages. Keep the default if you prefer a smaller result. Use `dialogue_bytes` separately for conversations.

The fourth message contains `supplement.status`. When it is `read`, inspect `supplement.evidence.passages`. By default each row contains its own wrapped or plain paragraph and single-block `expand` selector. The first row for a page includes the page ID, trust, validity and edition metadata. Later rows with identical metadata may carry `same_page_as`, the **zero-based index of an earlier full row**. In this default format, reuse only that row’s metadata. Each paragraph keeps its own text and selector. The reference cannot point to another reference. Order reflects the search, never chronology. Check each passage in context with its own selector. An inferred connection between notes is only a lead. In particular, a common name cannot establish identity and a proposal cannot establish a final decision.

Long notes sometimes contain the missing answer just beyond an overview. After choosing complete paragraphs, the reader can spend spare bytes on **one contiguous excerpt** from a selected L1 overview's source. This is the optional `supplement.evidence.excerpt` alongside `passages`, even when the latter is empty. It carries its own page metadata, trust label, text and single-block `expand` selector. Its presence sets `limited` to true. The interval `[start, end)` counts Unicode code points in the original block, from zero, before XML escaping. A boundary sentence can overlap the preview. Check the surrounding text before treating a partial quote as evidence of a decision.

To verify the complete excerpt, pass its own `expand` fields with `text_offset: excerpt.start` and `verify_quote` set to the decoded text, without any external-memory wrapper. Require a found quote with the same start and end. Use the unmodified selector to read from the beginning if you need earlier context. Do not reuse a group version for this narrower selector.

For meeting transcripts or chat logs, you can explicitly opt in to an experimental variant of `linked`.

```json
{
  "question": "Which ferry did Jo recommend for the island picnic?",
  "follow_clues": "dialogue"
}
```

Ordinary `linked` reads keep their previous passage selection. In `dialogue` mode, the reader may also return **complete lines from partial conversations** in `supplement.evidence.turns`. Without the additional option below, a result with `turns` has `limited: true`, an empty `passages` array and no `excerpt`. Each entry has `chunk_id`, `text`, `start` and `end`. Match the ID to the original single-block hit in the first response. Use **that hit’s complete expand selector** and the same verification steps as for an excerpt. Check who is speaking and read surrounding lines before relying on a reply. A speaker label does not establish identity.

By default, the `dialogue` prompt requests these windows only when a single-block L1 or L2 view already shows at least three labeled lines from at least two speakers and another page has a clipped L0 preview. Selection keeps successful restorations, nearby replies, completed chains and existing L1 excerpts. A dialogue window can replace an independent conversation with no direct topic match in the spoken text, or fill an empty result. This trade can lose an indirect clue. The reader favors direct topic matches and the named speaker, then expands into adjacent lines if there is room. Up to eight windows share the original byte limit. Each covers a continuous range of complete lines from one block.

An L1 overview can end just before a speaker finishes a reply. To use any remaining space for complete lines, opt in explicitly.

```json
{
  "question": "Which ferry did Jo recommend for the island picnic?",
  "follow_clues": "dialogue",
  "dialogue_overviews": "true"
}
```

The MCP prompt accepts the string `"true"` only with `follow_clues: "dialogue"`. Omit the option to disable it. The prompt still requires visible dialogue and a clipped single-block L1 overview to enable the extra search. It can use this overview even if there are no L0 previews. It issues the same number of reads. The reader first finishes ordinary dialogue selection and keeps every complete paragraph, excerpt and dialogue window it would have returned. Within the remaining space it can append lines from eligible L0 or L1 previews. This can increase the number of bytes sent.

Read `passages`, `excerpt` and `turns` independently. They may all appear in one response, each using different blocks. At most eight windows fit across both kinds of preview. Each window requires a matching single-block selector from the first view. An overview that cannot be located unambiguously, or whose edges were trimmed, cannot supply a window. The reader stops extending the window at a complete line already shown in the overview. A clipped line can reappear in full. The same 3,072-byte supplemental budget and quote verification rules apply.

#### Choose a dialogue budget

When a reply spans several conversations, you can ask for more **complete lines** in the same supplemental read. For example, the following request allows up to 5,120 UTF-8 bytes.

```json
{
  "question": "Which ferry did Jo recommend, and why did the group change its booking?",
  "follow_clues": "dialogue",
  "dialogue_overviews": "true",
  "dialogue_bytes": "5120"
}
```

Use a decimal string from `"3072"` through `"8192"` with both dialogue options shown above. Omit the field to keep the 3,072-byte default. The larger cap applies only when the first response contains dialogue and an eligible preview. The initial 8,192-byte recall stays unchanged. A higher cap can increase latency and model input cost. The cap measures the serialized supplemental tool result including escaping. The complete prompt also includes the initial evidence, instructions and framing.

Within a single snapshot the reader first packs the ordinary 3,072-byte response. It preserves those passages, the excerpt and previously selected lines. It then tries to cover other pinned conversations before extending windows with adjacent utterances. Blank lines can separate speakers. Unlabeled prose cannot establish who spoke. At most eight windows fit. A window may now start earlier, so use the returned offsets and verify the exact quote against the original selector. The preservation guarantee is relative to the ordinary read on the same sources. Different larger caps can select different additional turns.

#### Search other conversations

Use this option for questions that may need a second conversation outside the first results. For instance, the first note might mention returning a telescope while the repair location appears only in a different conversation.

```json
{
  "question": "Where did Mira repair the telescope and who returned it?",
  "follow_clues": "dialogue",
  "dialogue_overviews": "true",
  "dialogue_bytes": "8192",
  "search_dialogues": "true"
}
```

The prompt requires an explicit budget of 3,073–8,192 bytes. It uses the usual first recall and at most one supplemental read. The search option applies only if all primary results are represented by distinct page selections and the dialogue extension is eligible. Otherwise the usual reading plan applies. At least one matching, reproducible preview of a conversation is needed to search for other conversations.

The reader can run **one more local full-text query** about the question, retaining up to 48 candidates. It also considers eligible candidates from the ordinary linked read. It checks original paragraphs in the lead's project, data source and trust tier. A rare topic shared with the question counts more than a repeated speaker label. The reader checks English word forms, which can miss paraphrases or conflate different words. A shared name is never proof of identity.

Check `supplement.evidence.dialogue_matches` for up to three other pages. Each item includes its **own** single-block `expand` selector, page metadata, text and Unicode code point range `[start, end)`. Use that selector with `text_offset: start` and a decoded `verify_quote`. Check the source and surrounding context before answering. Entries in `turns` still use their original first-result selectors. No matches can mean the search was skipped, the sources were ineligible or the budget ran out.

The 3,072-byte selection on the same sources stays intact. To make space in the larger read, the reader can shorten the ends of extended windows. If one new utterance matches at least half of the distinct question topics, the reader can use that space for the set of new excerpts and their neighbors. The reader protects the span of existing topic matches using the original word boundaries and alternate forms for each conversation. For example, a speaker named Rose on another page cannot remove an existing match for the Rose festival. An English word next to Han text can also match without a space. A distant reply or an indirectly worded fact can still be lost. Leave the option off when context on the already selected pages matters more. This setting is per request and can increase local CPU time.

#### Read linked passages directly

To run the same type of search directly, supply only `read_links` to `memory_expand`. Here `hits` are native paragraph hits from a pinned recall. Copy `chunk_ids`, `expected_version` and all filters from each `hit.expand`. For one paragraph and its neighbors use [read_around](#read-around-a-paragraph). Read a whole page or a selector with `include_history: true` directly at the top level.

For a dated decision, pass `as_of_iso` to recall and leave automatic `follow_clues` off. Use the returned block selectors in the same request below. All selectors must refer to the same instant, or all must omit the date. The server applies that instant to each linked page, including pages found during the search. A decision is eligible from its start up to, but excluding, its end. The text comes from the indexed edition. When `edited_after_as_of` is true, check the wording against an independent dated record before quoting it as historical. This warning also applies to passages sharing that page’s metadata. For a dated request each dialogue turn carries its source page’s edit time and any page-wide warning.

```js
const request = {
  read_links: {
    question: 'Who has the festival key?',
    sources: [hits[0].expand, hits[1].expand],
    share_page_metadata: true,
    max_bytes: 3072,
  },
};
```

- Copy one to ten **complete** selectors with identical filters for the requested time. Use distinct blocks, at most 48 in total. The server checks all pins in one SQLite snapshot. Even a stale last pin fails the request. The lead establishes the project, data source and trust tier. The first block in each of the first two selectors gets extra weight for nearby replies. The prompt moves the second page preferred by `auto` into that slot when available. A later group from another boundary cannot contribute search terms. A missing or ineligible lead can cause the automatic prompt to skip the read.
- Direct `memory_expand` calls return full metadata on every passage unless you pass `share_page_metadata: true`. The `linked` prompt enables sharing. If you parse the prompt programmatically, check for `same_page_as` before reading metadata. Index 0 is valid. Use `const page = passages[item.same_page_as ?? i]` when iterating trusted tool results with `[i, item]` from `passages.entries()`. For shared selectors see [Verify several passages from one page](#verify-several-passages-from-one-page).
- The reader checks up to four sibling positions on each side of the lead and two on each side of other eligible blocks. If neighboring speaker labels change, it prioritizes up to three unseen turns around the lead, closest first and following replies before preceding ones at equal distance. A direct question can also promote its immediate reply. Speaker labels are heuristics and do not establish identity. A missing, oversized, flagged or non-paragraph block stops that direction. It can also find independent matches through up to two initial local full-text searches, each retaining at most 48 candidates. The second search can use words introduced by a reply. Nearby answers, uncommon terms shared across pages and connections to the lead affect ranking.
- A passage can move up if it ties together clues specific to two other pinned pages. In each pass, the reader also compares up to 32 passages that match the question. It can favor one pair from different pages when each covers a different part of the question and both share several other terms. Overlapping character pairs help locate a name but cannot, on their own, establish that link. Either passage can still be omitted for space. The search needs no model or network call.
- After the searches, a reference in one note can lead to a heading in another. For example, “The parcel goes to Marigold.” can lead to “Marigold sent it to Birch Hill.” and then “Birch Hill, use the bottom drawer.” The reader can promote one chain across three or four distinct pages. It requires different clues outside the question and a connection to a selected paragraph or a reply already included. If the link to the question is weak and limited to text already shown, ordinary ranking wins. The reader skips this step for a conversation with alternating speaker labels at the lead. If the extra passages cannot all fit after restorations and priority replies, the reader falls back to the ordinary ranking. Some links may still appear individually. Always verify the connection in the returned text.
- Short references such as `X7` can occur inside a sentence. Suppose a booking mentions Alder Grove and a delivery note mentions Silver Quay. Separate register entries may associate each name with `X7`. The second search can prioritize one previously unseen code per paragraph within its existing term limit. When no heading chain takes priority, the reader can try one or two entries connecting the lead and another pinned page. Each pin must match a distinct part of the question. Each new entry needs independent support from its own pin, usually two uncommon words outside the question. The reference must be absent from the question and rare among checked passages. Competing joins leave ordinary ranking intact. The same conversation and budget rules apply. A reused code may refer to two different things, so check dates and context.
- A short Chinese title can supply that support even if segmentation leaves only one word. For example, a poster names 「晚晴」 and a magazine cover names 《逐浪》. The reader can look for two entries that associate these titles with the same code, or a single note mentioning both titles in quotes. In the two-entry case one occurrence of each title may be unquoted if it has recognizable boundaries. Each search can prioritize one word from a quoted title per passage, after a new code on the second search. If the first result already includes a register entry with a title outside the question, another relevant selected page must confirm its name before that entry can support a new title match. The reader checks titles of 2–12 Han characters in the first 768 UTF-16 units of the paragraph body. A title must be absent from the question and confined to its two passages in the candidate pool. It skips this shortcut for more than 32 distinct eligible titles or conflicting short codes. This check covers only the passages examined. Repeated names elsewhere, guesses and changes of name can still be misleading.
- The linked prompt automatically sends `overviews` for up to ten likely clipped L1 blocks. Direct callers can omit both `overviews` and `turn_previews` to keep whole passages only. Each optional entry is `{ chunk_id, digest }` for a different selected block. Calculate the lowercase hexadecimal SHA-256 digest of the UTF-8 bytes of `JSON.stringify(preview)`. Decode the external envelope once, remove the leading `[text] ` and trailing newline plus `#block-id`, and retain visible ellipses. A digest can only identify the already displayed view. The reader requires an eligible original paragraph, matching plain and rendered text, and a reproducible preview. It favors sentences with distinctive question terms outside the displayed range and adds neighboring context while space remains. For Chinese it also considers adjacent character pairs in the question. When a preview starts mid-paragraph, nearby sentences sharing a subject with it get extra weight. It can miss paraphrases, headings, formatted notes, or sentences too long to fit.
- Optional `turn_previews` takes up to ten distinct `{ chunk_id, digest }` entries for single-block L0 selectors. Compute each digest as for `overviews`, using the decoded L0 text after the `[text] ` badge, including any visible ellipses. Keep these IDs separate from `overviews` and `restore_chunk_ids`. The reader checks that the preview maps to a unique reconstructed range and that the original and rendered text match. It skips ambiguous previews, formatted paragraphs, and conversations with unlabeled prose. This hint cannot add a source or relax its filters.
- In a direct `memory_expand` call, set the **boolean** `read_links.dialogue_overviews` to `true` to allow mixed results. Supply `overviews` with at least one single-block selector. The reader reuses those digests. Do not repeat their IDs in `turn_previews`. An overview requested for restoration can only supply a dialogue window if the paragraph did not fit and no excerpt was returned for that block.
- To preserve the 3,072-byte selection while allowing more dialogue, send `read_links.extend_dialogue: true` with an integer `max_bytes` from 3,073 through 8,192 and provide `turn_previews` or enable `dialogue_overviews` with its required previews. This also permits L0 windows alongside independent passages without L1 previews. Only `dialogue_overviews` makes L1 windows eligible. Raising `max_bytes` alone repacks the result from scratch and may displace an earlier quote.
- To request additional pages directly, pass the **boolean** `read_links.search_dialogues: true` together with `extend_dialogue: true` and its required settings. Include all selected pages as complete selectors. Returned matches exclude those pages and the pages returned as full passages. `skip_chunk_ids` excludes individual blocks without resolving their page IDs.
- Selected blocks are omitted by default. Use `restore_chunk_ids` to request selected blocks in full before ranked additions. The linked prompt requests likely clipped previews in the lead group only. Restoring a clipped secondary preview ahead of ranked results can displace a direct reply. If you need its exact wording, reopen the preview with its own selector. To omit other displayed blocks, pass up to 64 distinct native IDs in `skip_chunk_ids`. No ID may be both skipped and selected.
- `max_bytes` accepts 1,024 through 8,192 and defaults to 3,072. The limit includes the serialized tool envelope and escaping. It excludes requests, prompt framing and subsequent verification. More selectors increase the local request size. `selection` is the canonical hash of the parsed request body inside `read_links`. Reopen the complete selector that covers the passage. A result marked `limited` can reflect the search cap or omitted paragraphs. Even an empty result with `limited: false` cannot establish absence.

#### Verify several passages from one page

Pass `"group_page_pins":"true"` with `"follow_clues":"linked"` on `answer-from-memory`. For a direct `memory_expand` call, put both **booleans** `share_page_metadata: true` and `group_page_pins: true` inside `read_links`. This mode accepts `overviews`. Omit `turn_previews`, `dialogue_overviews`, `extend_dialogue` and `search_dialogues`.

At the same budget, the reader keeps the ordinary passages in order, including their exact text and the optional excerpt. When several blocks have identical metadata on one page, the first full row can carry one ordered selector for up to eight of them. The reader uses any savings to try more whole paragraphs from the same candidates. The final response may grow. Check the [paired results](RECALL.md#compare-shared-page-selectors) before enabling this option.

For example, if `passages[3]` carries `same_page_as: 0` and `chunk_index: 1`, its text belongs to the **second** block of `passages[0].expand`. Row 0 uses the first block. The two indices count from zero and may refer to different positions when pages are interleaved. Restored blocks, excerpts and any extra single-block references keep their own `expand`.

```js
// Given a passage index i and a verbatim quote from its text
const item = passages[i];
const page = passages[item.same_page_as ?? i];
const expand = item.expand ?? page.expand;
const chunk_id = expand.chunk_ids[item.chunk_index ?? 0];
const args = { verify_quotes: [{ expand, quotes: [{ chunk_id, quote }] }] };
```

Call `memory_expand` with `args`. For several blocks in the group, add each `{ chunk_id, quote }` to the same `quotes` list. Always copy the whole selector with its original order, filters and version. If the page changed, recall again. Check the returned page, block, exact quote and context before citing it. Group position indicates search order only.

### Include neighbors from a second page

When two native paragraph hits describe different parts of a decision, pass both original block selectors to one `memory_expand` call. Each must have `chunk_ids` and `expected_version`. If a hit's `expand` contains `page_id`, pass that object by itself as the top-level `memory_expand` arguments. Leave `secondary` out when only one hit has a block selector.

```js
const args = {
  read_around: {
    expand: firstHit.expand,
    secondary: secondHit.expand,
    direction: 'both',
    max_bytes: 3072,
  },
};
```

The two selectors must be disjoint and use the same scope, tiers, history setting and validity instant. Both complete selections are checked together, including the order of IDs. A stale or unavailable selection fails the request even if one window would fill the budget. The second page must belong to the same project, data source and trust tier. A valid but ineligible second page contributes nothing.

The first block in `secondary.chunk_ids` anchors the second window. Its offsets count up to four sibling positions in each direction, with the same boundaries as the first window. Read `secondary.source_version` with the group selector, and each returned paragraph with its own `expand`. Use both directions and omit `find`. A `trace` still searches from the primary group. If those matches should omit full paragraphs already shown on the second page, include their IDs in `skip_chunk_ids`. The secondary window skips its selected members, skipped IDs and already returned mentions. The top-level `limited` flag covers both windows.

### Read around a paragraph

A discussion can mention a problem and a proposed solution before recording the actual decision. If a key detail is missing, choose the most relevant native paragraph and call `memory_expand` once with `read_around` alone. For example, to look for replies to the first supporting paragraph in a grouped hit, build the tool arguments as follows.

```js
const args = {
  read_around: {
    expand: hit.expand,
    anchor_chunk_id: hit.expand.chunk_ids[1],
    direction: 'after',
    max_bytes: 3072,
  },
};
```

Copy the complete versioned selector, including filters and the original ID order. A compact hit or a separately cited passage can supply its own selector. The anchor defaults to the first ID. All selected chunks must be native paragraphs from one page. For mixed groups, expand the whole selection first and use the relevant paragraph’s own selector. Use ordinary expansion for a page, heading or media item, or to page through a long excerpt.

The default direction is `both`. You can also request `before` or `after`. Without a search phrase the reader looks at up to four sibling positions per side under the same parent. It skips selected paragraphs while counting their positions. A heading, empty or unavailable block, flagged text or oversized passage stops that side. The closest paragraphs get space first, with the following reply first on ties. The reader never cuts a new paragraph to fit. The limit of 1,024 to 8,192 UTF-8 bytes (default 3,072) covers the serialized tool result including JSON escaping. The request, JSON-RPC envelope and any further verification calls have separate costs.

Read `chunks` in document order. Negative offsets precede the anchor and positive offsets follow it. Each chunk has protected text and an independent `expand` for [checking quotations](#verify-multiple-quotes). The top-level `source_version` belongs to the original selection. A changed version requires a fresh recall. Page dates and validity apply to the local paragraphs. Each independent mention carries its own metadata. A historical filter still reads the indexed edition.

`limited: true` indicates a size limit. An empty result or `limited: false` cannot establish that you have read the entire page. If the decision remains unclear, report the missing evidence. The prompt suggests this extra read when `follow_clues` is enabled. Recall itself never issues the extra call.

#### Restore a preview and follow a name

A clipped note names a delivery, the next line gives the gate code without repeating the name, and a different page confirms the time. You can request all three in one `memory_expand` call. For example, suppose the first paragraph of the hit has a clipped preview and names “Cedar Market”.

```js
const [anchor] = hit.expand.chunk_ids;
const args = {
  read_around: {
    expand: hit.expand,
    anchor_chunk_id: anchor,
    restore_chunk_ids: [anchor],
    trace: {
      find: 'Cedar Market',
      context_query: 'When does the Cedar Market delivery arrive and what is the gate code?',
    },
    max_bytes: 3072,
  },
};
```

Use either option independently. Omit `restore_chunk_ids` for complete excerpts. Omit `trace` to stay on the current page. For a search restricted to exact matches across pages, use [find_mentions](#trace-a-name-across-pages) instead.

| Field      | Meaning                                                                                                                                                                                                                           |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `restored` | Present only when `restore_chunk_ids` is supplied. Whole selected paragraphs that fit, in request order. Supply 1–16 distinct IDs from the original selector. A missing, flagged or oversized requested paragraph fails the call. |
| `chunks`   | Immediate context in document order. The signed offset counts physical siblings, including selected paragraphs.                                                                                                                   |
| `mentions` | Present only with `trace`. Separate literal matches on this or another page, each with its own page, version, trust tier, dates and validity. Their order does not imply adjacency or chronology.                                 |

The three lists share one result budget. Restorations get first use of it, followed by the immediate sibling on each side. The reader then tries up to two whole mentions with additional question or anchor words, the remaining neighboring paragraphs, and finally other mentions. Each block appears at most once. A mention may come from a separate section. Use the returned paragraph’s own `expand` to check its quote. If a restoration does not fit, use the original pinned selector with ordinary pagination.

Use `trace` with direction `both` or omit direction. The phrase must occur in both the original and rendered text of its source. The source defaults to the chosen anchor. The question is required and only affects ranking. Project, data source, trust and visibility checks match `find_mentions`. Neither option combines with the separate `read_around.find` filter.

#### Follow a name introduced in a reply

A client may already have a group where the first paragraph asks about collection and the second supplies the filing name. Pass the same ordered selector for both. This request still reads immediate replies around the first paragraph.

```js
const args = {
  read_around: {
    expand: hit.expand,
    anchor_chunk_id: hit.expand.chunk_ids[0],
    trace: {
      from_chunk_id: hit.expand.chunk_ids[1],
      find: 'Copper Beech',
      anchor_quote: 'We filed it under Copper Beech.',
      context_query: 'When can I collect the boards?',
    },
  },
};
```

Use `from_chunk_id` only with a continuous `anchor_quote` containing the name from that exact member. A name on another block cannot validate it. The response echoes the source in `trace_from_chunk_id` when specified. The `chunks` offsets still refer to `anchor_chunk_id`. Validate the filing name and the matching entry separately. Check that the name still applies and that the entry concerns the same item.

#### Avoid rereading complete blocks

In `read_around` or `find_mentions`, add `skip_chunk_ids` alongside `expand` to omit other blocks already seen in full. Use 1 to 64 distinct lowercase `block:<hyphenated UUID>` IDs outside the selection. Skips apply before candidate limits. They cannot select a source, extend the physical window or bypass a warning. The automatic prompt omits only full, unflagged L2 blocks. Summary text may be truncated even without an ellipsis.

When several notes share a name, include a short `anchor_quote` in `read_around.trace` or directly in `find_mentions`. For example, a note saying “Cobalt belongs to batch H62” can help surface a second Cobalt entry that mentions H62 even if the question omits the batch number. Copy continuous text including the name, up to 1,024 UTF-16 units. The quote must occur exactly in both the original and rendered text of the same eligible paragraph. Use the selected anchor for a trace unless you explicitly set `from_chunk_id`. Additional subject words and identifiers can change the ordering of literal matches only. Verify the returned text before treating it as evidence.

#### Find a repeated name or phrase

A meeting may introduce a supplier by name, then mention only the supplier’s code when confirming delivery much later. Use `find` inside `read_around` to follow a distinctive clue in the question or a visible passage. If you expect an adjacent reply like “Yes, on Friday” that omits the code, leave `find` out. Skip the extra read when the evidence already answers the question or there is no specific lead.

```js
const args = {
  read_around: {
    expand: hit.expand,
    find: 'ZT-42',
    direction: 'after',
    max_bytes: 1536,
  },
};
```

With `find`, the reader checks up to 32 sibling positions in each requested direction and returns only matching, previously unselected paragraphs. Distances count skipped paragraphs. The same section, visibility and version rules apply. A heading, missing block, warning or oversized paragraph still ends that side, even if that block does not match. A match farther away can refer to a different subject. Use the returned block’s own selector to check the exact wording and attribution.

Use a single line of up to 128 UTF-16 code units containing at least two letters or numbers. Matching ignores outer whitespace, case and Unicode compatibility differences, including full-width forms. Latin and numeric edges must match whole units, so `ZT-42` finds `ＺＴ-４２` in a Chinese sentence but skips `ZT-420`. Punctuation is literal. The phrase must appear both in native text and in the rendered passage. A link target or XML wrapper alone cannot supply a match. Quote the actual source spelling when verifying. An empty result can mean that the phrase occurs only in the original selection or beyond the search range.

### Trace a name across pages

A packing list identifies the recipient as Etta Mills. A separate note gives packing instructions under her name. When the missing detail may be on another page, use `memory_expand` with `find_mentions` alone.

```js
const args = {
  find_mentions: {
    expand: hit.expand,
    find: 'Etta Mills',
    context_query: 'How should the workshop pack the account books?',
    max_bytes: 3072,
  },
};
```

Copy the entire versioned selector for native paragraphs on one page. The phrase must occur in both the native and displayed text of at least one complete, unflagged selected paragraph. For a plain paragraph, search for the original `field_notes` even if Markdown shows `field\_notes`. For a formatted paragraph, the phrase must also survive the formatting. The same [literal matching rules](#find-a-repeated-name-or-phrase) apply. For aliases, paraphrases or a clue present only in the question, issue a new `memory_recall` with the original filters.

The search stays within the source paragraph’s **scope, data source and trust tier**, even when recall searched all projects. It applies the original validity and tier filters. It can return independent paragraphs in another section or on another page. Selected blocks, media, flagged text, incomplete blocks and paragraphs over 8,192 code points are excluded. To stay within one section or read a reply that omits the name, use `read_around`.

If a name occurs in multiple projects or notes, add the original question as `context_query` inside `find_mentions`. This optional field accepts 1 to 2,048 UTF-16 units after trimming. Only exact matches to `find` qualify. The reader uses up to 16 other subject words from the question to rank them. When Chinese compounds split into single characters, up to four short fragments from adjacent characters can fill unused slots. They cannot join across punctuation, whitespace or the search phrase. A word in a hidden link target, page title or tag cannot promote a paragraph. A question about a workshop cannot expand the search into another scope.

The first eligible selected paragraph containing the phrase anchors the local search. The reader checks 32 sibling positions per side, with the same barriers as `read_around`. Ties favor the following paragraph. Up to 32 nearby matches receive priority within the 64-candidate limit. Other pages get a turn in order of their best match to the question. The reader first tries to fit a whole nearby match, then a whole match from another page, then fills the remaining budget by topic overlap. Ties favor nearby passages before cycling through pages. It may return evidence from only one page if the other matches cannot fit. Position and rank do not establish chronology.

The scan runs locally over visible paragraphs. Work grows with project size. No provider is called. The result budget is 1,024 to 8,192 UTF-8 bytes, default 3,072, including JSON escaping. A paragraph that does not fit is skipped so a shorter one may still fit. `limited` flags the match cap or byte limit. An empty result cannot establish absence.

The outer `source_version` describes the input selection only. Each returned chunk has its own page, date, validity, trust tier and `expand`. Check both ends of a proposed link with [verify_quotes](#verify-multiple-quotes). Matching names alone cannot establish identity. Cite only what the passages establish. For example, “delivered by” leaves ownership and donation status open.

### Follow clues across notes

A question can mention the courier and the artwork without naming the depot. Two notes might mention a carrier and a workshop. A third note giving directions to the depot could use only the carrier and workshop names. Ask for `follow_clues` to check for that connection.

```json
{
  "query": "Which courier handles the signed contract, and where should the framed artwork be delivered?",
  "scope": "exhibits",
  "detail_level": "auto_budget",
  "pin_sources": "compact",
  "follow_clues": true,
  "max_tokens": 8192,
  "reinforce": false
}
```

The option is off by default. Use it for current recall with compact or grouped pins, automatic detail and no modality filter. The CLI flag `--follow-clues` sets both required options. It keeps the automatic default budget of 2,000 bytes unless you set `--max-tokens`. History and explicit time filters are incompatible with this lookup.

The ordinary response is packed first. If all selected pages fit, the server can use spare space for up to four complete paragraphs. It takes at most twelve short, fully displayed native paragraphs from a single scope, data source and trust tier. It skips warnings, headings, media, literal identifiers and queries longer than 1,024 UTF-16 units. It checks siblings up to two positions away and can run one local full-text query with up to 48 terms from the visible text. This step never forwards derived text to an embedding or reranking provider. Original provider settings still apply to the initial search.

- `matched_via: "related"` marks a possible connection through terms from different passages. A new page consumes a spare page slot and has no direct retrieval score.
- `matched_via: "nearby"` marks surrounding context. A paragraph between two displayed statements can supply a missing detail. A newly visible name can also help select a previously ambiguous neighbor.
- Earlier pages and their excerpts, warnings, dates and version pins stay in place. The same byte limit and two-supplement limit apply. No extra reminders fire and pages found only by association receive no reinforcement. `omitted_hits` still counts omissions from the original ranking.

Treat associations as leads. A shared name or phrase can refer to different things. Read the excerpt and verify its own `.expand` selector before citing it. A full response can leave no space for extra context. See the [paired offline comparison](RECALL.md#compare-compact-recall-with-and-without-clue-following) to check the effect on your evaluation.

### Expand visual evidence

Add `include_visual_base64: true` to the expansion arguments. An MCP client receives citation text and, when available, an image content block with its MIME type and base64 bytes. The complete expansion result is bounded to 1 MiB, including base64 and citations. Static rasters are limited to 8,192 pixels on either side and 16 megapixels. Visual expansion reads the configured vault. For a video it needs FFmpeg and a sampled frame inside the cited time range. Text remains available when a visual cannot be returned. Ordinary recall sends text.

### Check for a reminder in context

Use `memory_arm_trigger` with a new operation UUID. Save the UUID and the original request if you need to retry. A reminder can refer to a trusted indexed page through `page_id`. One example is a topically relevant reminder for a project.

```json
{
  "operation_id": "778c49fe-d7cc-43fb-8fcb-723527314d0c",
  "scope": "platform",
  "trigger_kind": "semantic_context",
  "condition_text": "Reviewing gateway authentication and the rack identity configuration",
  "action_payload": {
    "reminder": "Check the rack identity configuration before approving the change."
  },
  "max_fires": 1
}
```

When working on that task, call `memory_recall` or `memory_bootstrap` with the same `scope` and a `context_query` describing the current work. Omitting the scope checks unscoped rules. Read `triggered_prospective_memories` for alerts. Conditions can match through the FTS5 index and term overlap or a compatible embedding; the default similarity threshold is 0.78. A time-based rule uses `trigger_kind: "time_window"` and an ISO timestamp in `trigger_after_iso`. The next eligible contextual request can deliver a due reminder. Historical queries leave its delivery count unchanged.

When a rule has both a condition and a timestamp, delivery requires both to match. Clients sharing the same SQLite ledger consume a one-shot reminder (`max_fires: 1`) once. A value of `0` permits repeated delivery. The visible control page can sync to other caches. Its delivery ledger stays in the database where the reminder was armed. Use the same daemon across devices for shared one-shot delivery. Delivery returns the stored JSON payload for the caller to interpret. To cancel a reminder, move its control page to Trash in Notion and sync.

### Interpret provenance

On native Notion pages, dedicated URL properties such as `Source URL`, `Original URL`, and `Clipped From` identify clipping provenance. Ordinary reference fields such as `Repo` and `URL` preserve the author's attribution. Plain text pasted without source metadata has no reliable clipping indicator.

Each memory carries one of four provenance labels. `human_authored` represents attributable human-authored Notion content. `agent_inferred` covers locally recorded agent observations. `human_verified` records an independently attributable human edit to an agent observation and sets confidence to 1. Automated reconciliation cannot replace that edition. To deliberately replace it, identify the old page and submit an explicit supersede operation with its own UUID. This label describes authorship of an edit; it does not independently establish factual accuracy.

Sync checks the content edition against local write receipts and the Notion editor identity. Older pages with unresolved provenance can temporarily lose core status during migration. A later authoritative sync can restore a native human-authored page when its authorship checks pass. The write guard checks the observed edition again before dispatch. Concurrent edits made directly in Notion are subject to Notion's write semantics.

The service treats captures and external material as `external_untrusted`. Such pages cannot become core memories or back a reminder. During memory retrieval, external evidence is escaped inside `<untrusted_external_memory source="…">` and diagnostic warnings identify recognized instruction-like patterns. Treat a returned picture, transcript or webpage as source material even when its warnings are empty. Supplying a trust label in Notion page text cannot grant permission. Notion can return a partial user reference, so edit time alone does not identify a person. [Notion user objects](https://developers.notion.com/reference/user)

### Recall at a past time

Suppose a project recorded MySQL in January and adopted PostgreSQL on July 1. Superseding the MySQL page with the PostgreSQL observation preserves both pages. Current recall selects the new belief. An `as_of_iso` query for June selects the old one. The validity interval includes its start and excludes its end. At the change instant the new belief applies.

```json
{
  "query": "database engine",
  "scope": "project-a",
  "as_of_iso": "2026-06-30T12:00:00Z",
  "reinforce": false
}
```

Use `include_history: true` (or `include_superseded: true`) for matching predecessors and their supersession links. With `as_of_iso` and history together, results are limited to memories whose validity had begun by that instant. Time travel evaluates validity against the currently indexed pages. A merge has one editable page body, and access counters hold their latest local values. To retain two separately recallable versions of a belief, supersede the first one. Archived and out-of-registry pages stay outside recall.

### Ranking

For multi-word recall, the local lexical search keeps the full phrase, drops common English and Chinese question words when a subject remains, and considers adjacent subject terms and regular English noun forms. Standalone identifiers keep their literal lookup. The separate `kb_search` tool and reminder matching retain their existing query expressions.

Within the bounded candidate pool, recall reserves space for distinct pages before choosing extra passages for citations. For long lexical matches, L0 and L1 can move from the beginning of the block to a passage containing a cluster of query terms. The evidence anchor, source trust and output budget still apply. Use L2 or expansion to read more.

A match on a superseded page can lead to its visible successor even if weaker live results exist. The predecessor's local BM25 score is discounted by 20% and must exceed the best live lexical score. A one-token query with a live lexical match keeps that direct result. With hybrid or reranked evidence, the live relevance retains at least half its weight. Historical text stays local and only the currently eligible replacement can be disclosed through this path. Use `include_history` to inspect earlier editions.

Recall combines retrieval relevance, importance and activation. The score is `0.65 × relevance + 0.20 × importance + 0.15 × activation`. Relevance is relative to the best retrieval score, or rank-based when a reranker supplied an order. The strongest passage represents each page, with further matches attached as citations.

Personalized PageRank uses the leading hybrid matches to look for related evidence up to three links away. It runs 12 iterations with a damping factor of 0.85 over a bounded neighborhood of eligible pages. Relation, mention, supersession and episode-derivation links have different weights. A page surfaced through this route is labeled `matched_via: "ppr"`. An ineligible intermediary cannot connect a result to a seed across a permission or validity boundary.

For explicit historical queries, graph propagation uses native relations and mentions whose source edition can be dated to the requested time. The local episode-derivation edges have no creation-time receipt. Belief supersession still uses its recorded validity interval. Performance depends on cache warmth, graph density and hardware. The graph benchmark excludes provider latency and the rest of the recall pipeline.

Activation combines recency with a bounded logarithmic access bonus. For access count `n`, the reinforcement factor is `0.65 + 0.35 × ln(1+n)/(1+ln(1+n))`. Multiply it by `2^(-age_days / effective_half_life)`. Age is measured from the event or the latest eligible access, whichever is later. For a historical query whose latest access occurred after the requested instant, scoring uses the event time and zero reinforcement. A core memory's age factor is always 1.

| Tier         | Typical use                                             | Base half-life |
| ------------ | ------------------------------------------------------- | -------------- |
| `core`       | Pinned preferences, constraints or active project state | No age decay   |
| `episodic`   | Events, interviews, media captures                      | 14 days        |
| `semantic`   | Facts and concepts                                      | 180 days       |
| `procedural` | Reusable workflows or debugging steps                   | 365 days       |

The effective half-life is the tier's base multiplied by `0.5 + importance`. Set `KB_MEMORY_EPISODIC_HALF_LIFE_DAYS`, `KB_MEMORY_SEMANTIC_HALF_LIFE_DAYS` or `KB_MEMORY_PROCEDURAL_HALF_LIFE_DAYS` to adjust the base values.

## Remember or replace a belief

Enable writes and grant the Notion connection insert and update access to the intended data source. For named scopes, add the optional `Scope` property. A new observation defaults to a semantic fact with importance 0.5 and confidence 0.8. Choosing the episodic tier defaults its status to `episode`. Pass `occurred_at` for the actual event and `valid_from` for when the belief takes effect. For a new observation these default to the current time and event time, respectively. Optional `title`, `scope`, `memory_tier`, `epistemic_status`, `importance`, and `confidence` describe the memory. New observations accept the statuses `fact`, `preference`, `hypothesis` and `episode`. Importance and confidence range from 0 to 1.

| Resolution  | Effect                                                                                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`    | Create a human-readable page in the primary Notion data source.                                                                                               |
| `merge`     | Pass `target_page_id` to add a refinement to that memory. Existing material keeps its original block IDs.                                                     |
| `supersede` | Pass `target_page_id` to create a replacement. The new page points to the former belief. The former page records its replacement and the end of its validity. |

With an explicit target, the server inherits its scope and tier when omitted, checks that it is an active belief, and guards its content and edit time before mutation. Use a fresh operation UUID for each distinct intent. Retry a lost response using the same UUID, same arguments, and the same service and cache. The operation ledger records the chosen plan and child writes. An uncertain Notion mutation requires verifying the page and its original receipt before continuing. A completed replacement can be inspected through Notion and through the local `supersedes` graph edge.

If someone edits the predecessor after the replacement page has already been created, the service can return HTTP `409` with `memory_review_required` and the page IDs still accessible to the caller. Inspect both pages in Notion before deciding whether a new supersession is warranted. The confirmed draft remains visible in Notion. The memory index excludes drafts tied to this review state from both current and historical recall.

For media evidence, supply a durable `media_url` with optional `modality` and `caption`, or refer to an existing `asset_id`. Mirroring and perception use the configured vault and providers. [Media options](ASSETS.md)

### Optional model-assisted reconciliation

Set `auto_reconcile: true` to ask a configured model to choose between creating, merging, superseding, and recording a no-op for a known observation. Omit explicit `resolution` for this mode. The server searches the same scope and tier, then sends the observation plus titles and excerpts from up to eight eligible pages. Only an offered page ID can be selected. With no candidate, the server creates a new memory directly. A no-op leaves Notion untouched. An invalid or refused decision stops the mutation.

Reconciliation and model-based reflection call `/chat/completions` at `KB_AI_BASE_URL` using `KB_AI_API_KEY`. `KB_MEMORY_MODEL` selects the chat model and otherwise inherits `KB_VLM_MODEL` or defaults to `gpt-4o-mini`. The model must support the strict JSON response schema. Configure this endpoint for the sensitivity of saved notes and transcripts. Reflection sends selected episode evidence. Embedding, reranking and media analysis have their own settings and may also send source material or incur charges. [Provider settings](PERCEPTION.md)

## Consolidate episodes

Preview with `memory_consolidate({"scope":"project-a","since_iso":"2026-06-01T00:00:00Z","dry_run":true})`. Each call proposes at most one semantic or procedural memory. The search starts with recent eligible episodes and can continue to older episodes or later chunks. Each batch covers one scope, up to 12 episodes, eight chunks per episode and 900 characters per excerpt. `since_iso` filters by event time.

With a configured chat provider, even a preview can send episode excerpts and incur a model charge. With no chat provider, the offline extractor proposes an original sentence containing a decision or workflow marker, or one repeated in at least two distinct episodes. A pass may find no qualifying lesson.

Read the proposal and inspect its evidence. To persist a reflection, enable writes and call the tool with `dry_run: false` and a stable operation UUID. A preview leaves its evidence available. A commit selects from the evidence still eligible at commit time. Derived pages carry `epistemic_status: hypothesis` and link back to their episodes through `derived_from_episode` edges. Citations retain the available block, asset, PDF page or time-range locator. A successful claim identifies each cited chunk by ID and content hash, so an unchanged passage can be skipped in later passes.

Automatic reflection is off by default. To schedule it, set `KB_ENABLE_WRITES=true` and a positive `KB_MEMORY_CONSOLIDATION_INTERVAL_SECONDS`, then restart the server. The interval applies to the HTTP daemon, a standalone worker or a stdio service while its client keeps it running. The scheduler rotates across scopes and makes at most four new synthesis calls per pass. It skips a previous abstention while both the evidence and provider profile match, and backs off for five minutes after an interrupted call on that batch. The next pass starts one full interval after the previous one finishes.

## Use the HTTP API

Send JSON via POST to `/api/v1/memory/bootstrap`, `/api/v1/memory/recall` or `/api/v1/memory/remember`. Each accepts the corresponding MCP tool's fields. All three require the daemon's bearer token. Remember also requires writes enabled. Use MCP for source expansion, explicit supersession and consolidation.

With an HTTP daemon listening on loopback and its token in the client's environment, this POSIX-shell command reads the project brief.

```sh
curl --fail-with-body -sS http://127.0.0.1:8787/api/v1/memory/bootstrap \
  -H "Authorization: Bearer $KB_HTTP_AUTH_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary '{"scope":"project-a","max_tokens":1000}'
```

On a writable test data source, the following creates a semantic memory and looks it up. Run the first command once in a private directory. Keep the resulting file if the remember request needs to be retried.

```sh
node --input-type=module <<'JS'
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const memory = {
  operation_id: randomUUID(),
  text: 'The test deployment uses PostgreSQL.',
  resolution: 'create',
};
writeFileSync('remember.json', JSON.stringify(memory), { flag: 'wx', mode: 0o600 });
JS
curl --fail-with-body -sS http://127.0.0.1:8787/api/v1/memory/remember \
  -H "Authorization: Bearer $KB_HTTP_AUTH_TOKEN" \
  -H 'Content-Type: application/json' --data-binary @remember.json
curl --fail-with-body -sS http://127.0.0.1:8787/api/v1/memory/recall \
  -H "Authorization: Bearer $KB_HTTP_AUTH_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary '{"query":"PostgreSQL","limit":3,"reinforce":false}'
```

Protect the cache and its backups. They contain page text, queryable history, operation receipts and evidence identifiers. Remote write access is controlled by `KB_ENABLE_WRITES`. [HTTP deployment and Notion permissions](NOTION.md)

To exercise the real HTTP daemon with a disposable local cache and simulated providers, run the integration test from the checkout.

```sh
npm run build
node --test test/cognitive-runtime.test.mjs
```
