# Evidence inside session transcripts

This local benchmark asks whether the **complete marked turn** appears at its original position in the text delivered by the linked MCP prompt. It uses a second layout of the same LoCoMo10 conversations and questions used in development. It measures evidence visibility on these inputs. It cannot establish performance on unseen conversations, answer correctness, official LoCoMo scores or a ranking against other systems.

## Run and compare

Use the Node version in `.nvmrc` and a built checkout. Obtain `data/locomo10.json` and `LICENSE.txt` from [LoCoMo, Maharana et al., ACL 2024](https://github.com/snap-research/locomo/tree/3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376) under **CC BY-NC 4.0**. The runner checks both file hashes before parsing. Keep the inputs outside the repository. There is no download, live Notion connection, embedding service or model call.

```sh
npm ci
npm run build
npm run --silent bench:transcripts -- "$LOCOMO_FILE" "$LOCOMO_LICENSE" > before.json
npm run --silent bench:transcripts -- --check before.json > summary.json
```

Repeat the measurement with the same runner and runtime against a second build, saving `after.json`. The comparison accepts plain or gzip-compressed JSON.

```sh
npm run --silent bench:transcripts -- --compare before.json after.json > comparison.json
```

Each measurement includes `summary` and `groups`. Each group contains its packed `layout`, exclusions and rows identified by the zero-based source question `index`. The runner records SHA-256 digests, positions, sizes and scores. It omits question text, answers, dialogue text and RPC payloads. Keep the reports local. Digests do not guarantee anonymity.

Both replay commands work without the input files. They check the interval bounds, label positions, per-question scores, receipt structure, quote bindings and totals. A comparison also requires matching input hashes, layout, labels, runtime, settings and runner. `paired` reports changes to the first view, linked requests, responses and complete passages, then lists both question and individual turn gains and losses. Run hashes cover the exact files, including compression. An offline replay checks internal consistency only. Authenticating the digests, labels and displayed text requires repeating the measurement on the original inputs.

## Fixed protocol

- Each conversation gets a separate in-memory database. Each session becomes an untitled page. Render each turn as `speaker: text` in the original order. Join with LF until adding the next turn would exceed 6,000 Unicode code points. Start a new paragraph for that turn. Reject a single oversized turn. The engine receives only the packed text and trimmed questions.
- Of 1,986 questions across 10 conversations, exclude 446 adversarial questions, four without evidence and nine with unresolved references. Deduplicate references within each question. This leaves 1,527 questions and 2,329 marked turn occurrences. Markers, labels and answers stay outside retrieval.
- Determine strata before querying. A long paragraph has **more than 2,400 UTF-8 bytes**. In `allLong`, every target occurs in a long paragraph. In `short`, none do. `mixed` has both. `anyLong` combines `allLong` and `mixed`. The primary denominator is `all`.
- Call `prompts/get` for `answer-from-memory` with `follow_clues=linked`. The initial grouped recall disables reinforcement and allows up to 10 pages and 8,192 bytes. The prompt can request one additional read with a 3,072-byte result budget. The observer checks that the request can be planned from the first response alone.
- `first` scores only the initial response. `linked` includes the optional supplement. In either case, the speaker and full turn must fit **one** displayed interval on the correct page and paragraph. Coordinates are zero-based Unicode code points, with the end excluded. An excerpt can cover a full turn without covering its paragraph. Two fragments cannot be stitched together.
- For previews without offsets, allow literal and generated ellipses. Keep the intersection of all plausible matches. Split intervals wherever a tab or newline became a space. Report ambiguous and unaligned previews separately. An unaligned preview earns no credit.
- After the prompt returns, reopen each selector to verify source version and contents. Check the single optional excerpt with `memory_expand`, `text_offset` and `verify_quote`. The audit text never supplies evidence or affects planning.

## Reading the numbers

`allTurnsFull` counts questions with every marked turn visible. `rate` divides by questions in the stratum. `macro` averages the rates of nonempty conversation groups equally. `fullTurns` counts individual marked turns and `fullLongTurns` counts those in long paragraphs. Different questions may share evidence.

`serviceTotal` counts serialized recall and linked service arguments and results. A declined read still costs its request. `promptTotal` counts the complete JSON-RPC prompt request and response. These are overlapping views of the same work. Both use UTF-8 JSON bytes and exclude audit calls and model generation. The 95th percentile uses nearest rank.
