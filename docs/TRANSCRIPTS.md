# Evidence inside session transcripts

This local benchmark asks whether the **complete marked turn** appears at its original position in the text delivered by the `answer-from-memory` MCP prompt. It uses a second layout of the same LoCoMo10 conversations and questions used in development. It measures evidence visibility on these inputs. It cannot establish performance on unseen conversations, answer correctness, official LoCoMo scores or a ranking against other systems.

## Run and compare

Use the Node version in `.nvmrc` and a built checkout. Obtain `data/locomo10.json` and `LICENSE.txt` from [LoCoMo, Maharana et al., ACL 2024](https://github.com/snap-research/locomo/tree/3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376) under **CC BY-NC 4.0**. The runner checks both file hashes before parsing. Keep the inputs outside the repository. There is no download, live Notion connection, embedding service or model call.

```sh
npm ci
npm run build
npm run --silent bench:transcripts -- "$LOCOMO_FILE" "$LOCOMO_LICENSE" > before.json
npm run --silent bench:transcripts -- --check before.json > summary.json
```

The default run uses `follow_clues=linked`. To compare the optional `follow_clues=dialogue` mode on the same build, run both commands below. Dialogue mode can use the same supplemental read to recover complete lines from clipped conversation previews.

```sh
npm run --silent bench:transcripts -- --dialogue "$LOCOMO_FILE" "$LOCOMO_LICENSE" > after.json
npm run --silent bench:transcripts -- --compare before.json after.json > comparison.json
```

To measure the personal-scope path with the 3.0 project policy, add `--personal` before the mode. The default command keeps the original unscoped 2.x packet for reproducibility.

```sh
npm run --silent bench:transcripts -- --personal --dialogue-overviews "$LOCOMO_FILE" "$LOCOMO_LICENSE" > personal.json
npm run --silent bench:transcripts -- --check personal.json > personal-summary.json
```

Use `--personal-legacy` for a [2.x personal control](RECALL.md#measure-the-personal-scope). Both send the same explicit empty scope through the MCP prompt. The 3.0 run also checks applicability and reopens each cited block in its own scope at the fixed fixture time. The observer hashes the exact replies and compares selectors by their full field values, preserving chunk order. Replay checks the recorded profile and settings. Use `--compare` only within the same profile. Report different profiles separately, including their byte costs.

To test the additional `dialogue_overviews: "true"` prompt argument against ordinary dialogue on the same inputs, keep `after.json` from the previous command.

```sh
npm run --silent bench:transcripts -- --dialogue-overviews "$LOCOMO_FILE" "$LOCOMO_LICENSE" > mixed.json
npm run --silent bench:transcripts -- --compare after.json mixed.json > additions.json
```

This measurement records `mode: "dialogue_overviews"`. The observer checks each additional window against the initial pin and source text. A mixed response must keep the blocks of complete passages, the excerpt and dialogue windows distinct. A response without the opt-in cannot mix windows and other passages.

To measure the optional deeper read on the same build, keep `mixed.json` from the previous step.

```sh
npm run --silent bench:transcripts -- --dialogue-extended "$LOCOMO_FILE" "$LOCOMO_LICENSE" > extended.json
npm run --silent bench:transcripts -- --compare mixed.json extended.json > extended-comparison.json
node scripts/compare-transcript-pages.mjs mixed.json extended.json > page-changes.json
```

The `dialogue_extended` mode sends the same prompt arguments plus `dialogue_bytes: "8192"`. Look at the paired gains and losses, `initialChanged`, the cost of the actual responses and the byte ceiling shown for each arm. This comparison measures the effect of allowing extra text. It cannot establish superiority at a fixed budget. The first recall must match when only this option changes.

To compare adding other conversation pages within the same byte limit, run the following pair on one build.

```sh
npm run --silent bench:transcripts -- --dialogue-search "$LOCOMO_FILE" "$LOCOMO_LICENSE" > search.json
npm run --silent bench:transcripts -- --compare extended.json search.json > search-comparison.json
node scripts/compare-transcript-pages.mjs extended.json search.json > search-pages.json
```

The `dialogue_search` mode adds `search_dialogues: "true"` to the extended prompt. Compare both `allPages` and `allTurnsFull` in the multi-page stratum. Check losses as well as gains. The first recall and byte limit must stay fixed. The second strategy can run one extra local full-text query during the same read. It may trim peripheral dialogue lines to fit independently cited matches. `withMatches` counts questions with new windows and `matchChecks` counts the windows themselves.

To compare two builds in the same mode, repeat that mode's measurement on the second build with the same runner and runtime. Both replay commands accept plain or gzip-compressed JSON. Dialogue measurements record `mode: "dialogue"` at the top level. Linked measurements omit the field, preserving the original file format. Replay reports show the effective mode in `before.mode` and, when comparing, `after.mode`.

Each measurement includes `summary` and `groups`. Each group contains its packed `layout`, exclusions and rows identified by the zero-based source question `index`. The runner records SHA-256 digests, positions, sizes and scores. It omits question text, answers, dialogue text and RPC payloads. Keep the reports local. Digests do not guarantee anonymity.

Both replay commands work without the input files. They check the interval bounds, label positions, per-question scores, receipt structure, quote bindings and totals. A comparison allows the prompt mode, its associated byte ceiling and the engine build to differ. It requires matching input hashes, layout, labels, runtime, recall settings and runner. `paired` reports changes to the first view, linked requests, responses and complete passages, then lists both question and individual turn gains and losses. Run hashes cover the exact files, including compression. An offline replay checks internal consistency only. Authenticating the digests, labels and displayed text requires repeating the measurement on the original inputs.

## Find missing pages and clipped turns

For a question that needs evidence from three sessions, finding two of them counts as two delivered pages and zero complete page sets. A question with all three pages can still lack a complete utterance. Compare these outcomes before changing the ranking on a running server.

The optional `KB_MEMORY_TRANSCRIPT_SELECTION=1` setting applies to grouped lexical recall with `follow_clues` enabled. It can therefore affect the first response in linked and dialogue modes. The server and benchmark both default to off. Use `0` or remove the variable to disable it. Restart a running server after changing the setting. In code, pass `{ transcriptSelection: true }` in the ranking options.

```sh
KB_MEMORY_TRANSCRIPT_SELECTION=0 npm run --silent bench:transcripts -- --dialogue-overviews "$LOCOMO_FILE" "$LOCOMO_LICENSE" > original.json
KB_MEMORY_TRANSCRIPT_SELECTION=1 npm run --silent bench:transcripts -- --dialogue-overviews "$LOCOMO_FILE" "$LOCOMO_LICENSE" > selected.json
node scripts/compare-transcript-pages.mjs original.json selected.json > pages.json
```

Keep the two commands with their outputs. The engine digest identifies compiled files and does not encode environment settings. The comparison accepts JSON or gzip. Inspect `multiPage.allPages`, `multiPage.allTurnsFull` and `multiPage.pagesButIncomplete` together. A larger last count may mean that previously absent pages now appear as snippets. Check `keys.allTurnsFull.losses` to find questions that lost evidence. Page counts deduplicate the initial response and supplement. They give no credit for a separate audit read.

The experiment is intended for notebooks where each page holds a conversation with named speakers. It preserves the first three ranked pages and can replace later pages using up to 32 existing candidates. It considers which topics occur together in an utterance and whether the person named in the question spoke about them. It uses local paragraph reads in the same visibility snapshot. English suffix matching and Chinese topic fragments are approximate. Shorter previews for weak matches can free space for a longer passage elsewhere. The changed selection and packing can also displace previously visible evidence, including during the supplemental read. Verify quotations against their original versioned pins.

Only result limits from 5 to 16 with more candidates than slots qualify. The initial selection must contain eligible dialogue paragraphs from one scope, data source and trust tier. Mixed ordinary notes, history, contextual queries, provider reranking, hybrid or degraded retrieval, replacement matches and graph activation keep the existing path. The experiment adds no provider call.

## Fixed protocol

- Each conversation gets a separate in-memory database. Each session becomes an untitled page. Render each turn as `speaker: text` in the original order. Join with LF until adding the next turn would exceed 6,000 Unicode code points. Start a new paragraph for that turn. Reject a single oversized turn. The engine receives only the packed text and trimmed questions.
- Of 1,986 questions across 10 conversations, exclude 446 adversarial questions, four without evidence and nine with unresolved references. Deduplicate references within each question. This leaves 1,527 questions and 2,329 marked turn occurrences. Markers, labels and answers stay outside retrieval.
- Determine strata before querying. A long paragraph has **more than 2,400 UTF-8 bytes**. In `allLong`, every target occurs in a long paragraph. In `short`, none do. `mixed` has both. `anyLong` combines `allLong` and `mixed`. The primary denominator is `all`.
- Call `prompts/get` for `answer-from-memory` with `follow_clues=linked` by default or `follow_clues=dialogue` with any dialogue flag. `--dialogue-overviews`, `--dialogue-extended` and `--dialogue-search` enable L1 dialogue windows. The initial grouped recall disables reinforcement and allows up to 10 pages and 8,192 bytes. The prompt can request one additional read with a 3,072-byte result budget. Both `--dialogue-extended` and `--dialogue-search` raise that limit to 8,192 bytes when dialogue previews are eligible. The observer checks that the request can be planned from the first response alone.
- `first` scores only the initial response. In both modes, the score field `linked` includes the optional supplement. In either case, the speaker and full turn must fit **one** displayed interval on the correct page and paragraph. Coordinates are zero-based Unicode code points, with the end excluded. An excerpt can cover a full turn without covering its paragraph. Two fragments cannot be stitched together.
- For previews without offsets, allow literal and generated ellipses. Keep the intersection of all plausible matches. Split intervals wherever a tab or newline became a space. Report ambiguous and unaligned previews separately. An unaligned preview earns no credit.
- After the prompt returns, reopen each selector to verify source version and contents. For each L1 excerpt or dialogue window, use `memory_expand`, `text_offset` and `verify_quote` to check that the decoded text starts and ends at the displayed positions. Each `turns` window must reuse a displayed single-block L0 selector or, with the explicit option enabled, a single-block L1 selector. Check both outer line boundaries against the original text, including any embedded line breaks within a turn. The audit text never supplies evidence or affects planning.
- Only the search mode may return `dialogue_matches`. Each match needs its own independent selector, version, source metadata, line boundaries and quote check. Check that its page is absent from the first results and that neither a full passage nor another match already represents that page. The new window can include a whole short block. It still counts as one match. Its position is recorded after the ordinary passages, excerpt and turns. A returned match can be unrelated to any marked answer.

## Reading the numbers

`allTurnsFull` counts questions with every marked turn visible. `rate` divides by questions in the stratum. `macro` averages the rates of nonempty conversation groups equally. `fullTurns` counts individual marked turns and `fullLongTurns` counts those in long paragraphs. Different questions may share evidence.

When the planner requests dialogue previews, `withTurnPreviews` counts questions with such a request. `withTurns` counts questions that actually received dialogue windows and `turnChecks` counts successfully verified windows. One window may contain multiple utterances. Report losses as well as gains. Ordinary dialogue can replace a complete passage that supplied useful indirect context. Enabling dialogue overviews preserves that dialogue result and can append more evidence. The separate whole-paragraph benchmark gives no whole-block credit for partial text.

`serviceTotal` counts serialized recall and linked service arguments and results. A declined read still costs its request. `promptTotal` counts the complete JSON-RPC prompt request and response. These are overlapping views of the same work. Both use UTF-8 JSON bytes and exclude audit calls and model generation. The 95th percentile uses nearest rank.
