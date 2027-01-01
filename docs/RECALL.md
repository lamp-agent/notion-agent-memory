# Measuring memory recall

Use this offline development benchmark to check whether the first few pages contain all the sessions needed for a question. A reader can still answer incorrectly, even when every required session is present.

## Reproduce a run

Download [longmemeval_s_cleaned.json](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_s_cleaned.json) from the [MIT-licensed dataset](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/tree/98d7416c24c778c2fee6e6f3006e7a073259d48f) to a location outside the checkout. The runner verifies SHA-256 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`. Use the Node version in `.nvmrc`.

```sh
npm ci --ignore-scripts
npm run build
npm run --silent bench:recall -- /path/to/longmemeval_s_cleaned.json > run.json
node -p 'require("./run.json").summary'
```

To compare an older revision, copy the same `scripts/bench-recall.mjs`, `scripts/benchmark-profile.mjs` and `scripts/evidence-utils.mjs` into a separate checkout of that revision, build it and run the script with Node. Keep the runtime, runner digest, data digest, options and per-question input hashes identical. Each report binds the compiled JavaScript and WebAssembly files to the run and records predicted and expected zero-based session positions. A malformed reference, invalid ranking or execution error aborts the run. No live Notion account, external model or network access is needed for evaluation.

The runner verifies the pinned file before ingestion. It streams one question at a time and checks the file digest again at the end.

## Measure the personal scope

Without a profile flag these scripts measure the historical direct ranking calls. To test the 3.0 project policy, put `--personal` first. This selects personal memory, enables decision checks and charges their bytes to the normal budget. The overview and automatic reading runners reopen the exact selectors after scoring inputs have been captured. Personal recall and its follow-up reads use the same fixed clock. The audit checks each hit's decision window against its own source, even if it references another hit.

```sh
npm run --silent bench:recall -- --personal /path/to/longmemeval_s_cleaned.json > sessions.json
npm run --silent bench:overviews -- --personal > personal-overviews.json
npm run --silent bench:auto -- --personal --linked locomo /path/to/locomo10.json /path/to/LICENSE.txt > personal-locomo.json
npm run --silent bench:auto -- --personal --linked mobilemem /path/to/mobilemem_data.json > personal-mobile.json
```

For a 2.x control, use `--personal-legacy` with the same runner files. It supplies the same explicit empty scope without enabling the new decision checks. To compare with commit `538df39`, build each checkout in a separate directory. Use an identical copy of the 3.0 `scripts/` directory beside each build's `dist/` and `node_modules/` in disposable directories. Run `node scripts/bench-auto.mjs` or the other entry points there with the matching profile. Keep the reported build hashes, runner hashes, selectors, runtime versions and file hashes with the results. The control flag by itself does not install an older build.

The public datasets use a single personal scope. Synthetic pages can share timestamps. Pages synced separately or carrying different valid dates may need more space. These measurements cover evidence shown in the tool response. They cannot measure cross-project isolation, prove an agent adopted the right decision or establish the behavior of a live Notion workspace.

### Evidence coverage in the 3.0 preview

These results compare the [reference](https://github.com/lamp-agent/notion-agent-memory/commit/538df3974aca258d0fcd77ca139e112b71990bba) and [development build](https://github.com/lamp-agent/notion-agent-memory/commit/1270cdc845384d85e32709190b801e2cbca62026) using the same development runner scripts and the two profiles above. The 3.0 profile charges validity and project information against the same 8,192-byte first response. Each cell gives the number of questions meeting the criterion, in reference → development order. The last two columns include one optional linked read. A dash means this combination was not measured.

| Visible evidence                        | Tasks | First response | With 3 KiB follow-up | With 8 KiB follow-up |
| --------------------------------------- | ----: | -------------: | -------------------: | -------------------: |
| Bilingual notes, target quotation       |    64 |        44 → 44 |              55 → 55 |              61 → 61 |
| Bilingual notes, whole target paragraph |    64 |        32 → 30 |              32 → 30 |              38 → 38 |
| LoCoMo, separate turns                  | 1,527 |      910 → 883 |            994 → 968 |        1,035 → 1,023 |
| LoCoMo, one transcript per session      | 1,527 |      939 → 905 |            982 → 951 |                    — |
| MobileMem, retrospective                | 1,317 |      589 → 540 |            780 → 739 |            957 → 936 |
| MobileMem, temporal                     |    56 |        19 → 19 |              22 → 21 |              26 → 26 |

LoCoMo and MobileMem require every marked turn in full. The [transcript run](TRANSCRIPTS.md) used `--dialogue-overviews`. It found every required page for 1,303 reference and 1,300 development questions after the follow-up. Finding a page can still leave a required sentence out of view. The two LoCoMo rows use the same questions and the two note rows use the same notes.

On the development build, widening the read preserved the first response for every paired question. For separate LoCoMo turns, 55 questions gained full coverage and none lost it. Mean follow-up bytes per question rose from 2,889 to 8,029. For retrospective MobileMem, 198 gained and one lost full coverage as the reader selected different passages. Mean bytes rose from 2,815 to 7,931. At equal limits the reference still covered more questions on both datasets. These development measurements and the [independent handoff trials](HANDOFF-RESULTS.md) evaluate different outcomes.

## Compare first and repeated queries

Use a checkout built as above and a second trusted build of [the 2.x comparison point](https://github.com/lamp-agent/notion-agent-memory/commit/538df3974aca258d0fcd77ca139e112b71990bba). Each build needs its own dependencies. The command executes code from both paths. The default candidate is the checkout containing the script. To compare installed packages, pass the two package roots containing `dist/` as `--baseline` and `--candidate`.

```sh
node scripts/bench-history.mjs --baseline /path/to/baseline --dataset /path/to/longmemeval_s_cleaned.json > history.json
node -p 'require("./history.json").summary'
```

For each of the 470 eligible questions the baseline writes one new, disposable database. Three connections then query it twice. `baseline` selects personal memory explicitly, `baselinePinned` adds versioned citations and `candidate` uses the 3.0 project policy with decision checks. All ask for ten L1 hits without reinforcement, embeddings or reranking. The runner rotates through six orders and reverses the query order for the second read. The `paired-history-v2` report requires all six responses to agree on page order. After both passes the runner verifies that each pinned result identifies its original block, exact project filters and version in the database. Use the [recall benchmark](#reproduce-a-run) to study changes in ranking.

`summary[0]` measures the first query on each new connection. `summary[1]` measures the second. Both report nearest-rank p50, p95 and p99 for elapsed milliseconds and serialized UTF-8 response bytes. The timer includes policy selection and recall, and excludes database setup, result validation, serialization and scoring. The operating system can cache pages across connections. This measures neither cold disk reads nor end-to-end client latency. Keep these measurements separate from the [scheduled project changes benchmark](HANDOFF.md#compare-local-retrieval-cost).

The report records build hashes, importer and runner hashes, question IDs, input digests, per-query measurements and evidence coverage. It omits questions, session text and returned excerpts. Keep raw datasets outside the checkout.

## What the scores cover

- Follow the [dataset definition](https://github.com/xiaowu0162/LongMemEval#-dataset-format) of session evidence, `answer_session_ids`. Skip the 30 questions ending in `_abs` because abstention requires an answering system. Retain all 470 remaining questions, including the three with more than five evidence sessions.
- Start an empty in-memory SQLite store per question. Import each session as one untitled page with a single paragraph, joining **all** user and assistant turns with newlines. Assign IDs by position and one fixed timestamp. The retrieval input contains only the text and question. Original IDs, roles, dates, answer flags, answer, category and expected positions stay outside the engine.
- Call `SqliteStore.upsertPage` and `MemoryRanking.recall` with the real local search and disclosure implementation. Request ten L1 hits with reinforcement off and no byte cap, embeddings, reranker or network. Measure elapsed time inside recall only, excluding setup and ingestion.
- **Hit@1** counts questions where the first result is an evidence session. **All@5** and **All@10** count questions with every evidence session in the first five or ten results. Empty retrieval scores zero. Counts use questions as the denominator, including multi-session questions.
- This is a full-history snapshot and a known-data development comparison. The [reference retrieval script](https://github.com/xiaowu0162/LongMemEval/blob/9e0b455f4ef0e2ab8f2e582289761153549043fc/src/retrieval/run_retrieval.py#L188-L214) uses a different turn selection. These scores cannot be compared directly with its leaderboard or with end-to-end answer accuracy. They do not establish time-travel behavior, evidence visibility inside an excerpt, or performance on unseen workloads.

Use the synthetic tests in `test/focused-excerpt.test.mjs`, `test/superseded-recall.test.mjs` and `test/recall-quality.test.mjs` to check passage visibility, trust labels, byte budgets, replacement timing, page diversity and isolation of evaluation labels.

## Compare full sessions with SQLite BM25

To isolate page selection, compare the project's personal-scope L1 reader with two text-only search controls. Use the same cleaned LongMemEval_S file as above. The [runner](../scripts/bench-lexical.mjs) checks the dataset digest before and after the run.

```sh
node scripts/bench-lexical.mjs /path/to/longmemeval_s_cleaned.json > lexical.json
```

All three readers see the question and the same full sessions in source order. Each session is one document containing all user and assistant turns. Each reader returns up to ten documents per question. Only the scorer receives the answer labels and original identifiers. The rankers see no role or time metadata. The two controls create separate in-memory FTS5 tables with `unicode61` and `porter unicode61`. The query uses the distinct `unicode61` tokens as quoted alternatives, with no stop-word list. The Porter table applies stemming after this step. BM25 ties use input order. Empty results stay in the denominator.

For each measure, `summary` reports the project score in `project` and each control’s score in `correct`. A win means only the project passed that question, a loss means only that control passed it. Ties include shared failures. The per-question records include positions and input digests for auditing. Keep them private.

We ran the [benchmark](https://github.com/lamp-agent/notion-agent-memory/commit/acc0f6dccfab2644e7ef431c46035467a5011811) with Node.js 24.22.1 and SQLite 3.53.4. Across 470 questions and 22,419 session positions, the project found all required pages more often at ten results. Both controls placed an evidence session first more often. Numbers in parentheses give project wins, ties and losses against that control.

| Measure | Project |        Unicode BM25 |         Porter BM25 |
| ------- | ------: | ------------------: | ------------------: |
| Hit@1   |     410 | 414 (13 / 440 / 17) | 412 (18 / 432 / 20) |
| All@5   |     398 | 394 (17 / 440 / 13) | 400 (13 / 442 / 15) |
| All@10  |     435 |  425 (16 / 448 / 6) |  431 (11 / 452 / 7) |

These are small differences on a known dataset. For All@10, exploratory two-sided exact sign tests give `p = 0.0525` and `p = 0.4807` respectively, without adjustment for multiple comparisons. The controls only rank text. They do not perform the project's access checks or render evidence. This comparison measures neither answer quality nor latency.

### Can an existing hit move to first?

A user who opens only the first result may miss an answer that is already in the list. The [offline replay](../scripts/bench-session-order.mjs) uses the three ranked lists from the previous comparison. It does not retrieve more pages or change how the server sorts results.

```sh
node scripts/bench-session-order.mjs lexical.json > order.json
```

Use the complete report, including all 470 questions and both controls. The script checks the corpus digest recorded there, the reader settings, row IDs, position ranges and scores, and the original paired totals. It cannot establish where a file came from. The output includes the digest of the input file and grouped counts, with no question IDs or text.

Each variant can promote a single page from the reader's first five. The other pages retain their relative order. The two fusion variants sum `1 / (60 + rank)` for the reader and one BM25 list, counting from 1 and adding zero for a missing rank. Ties favor reader order. The agreement variant moves the controls' common first choice if both have one and it is eligible. None of these choices uses the answer labels.

The full-session comparison at [`9decf5a`](https://github.com/lamp-agent/notion-agent-memory/commit/9decf5a3a7ce895bdb8d1e536696ed3b266658d1) returned the same ordered lists as [42988c1](https://github.com/lamp-agent/notion-agent-memory/commit/42988c16a78dac7686d58269b3ee7255144d357c) on all 470 questions. The following table applies to both builds. In this exploratory replay the Porter variant improved Hit@1 on 14 questions and lost two. It also changed which questions had all their evidence by the third result. The net difference at three was zero. Wins and losses below are for the variant against the original reader.

| Variant             | First hit changed | Hit@1 | Hit@1 wins / losses | All@3 | All@3 wins / losses |
| ------------------- | ----------------: | ----: | ------------------: | ----: | ------------------: |
| Original reader     |                 0 |   410 |               0 / 0 |   367 |               0 / 0 |
| With Unicode BM25   |                22 |   418 |              10 / 2 |   367 |               0 / 0 |
| With Porter BM25    |                38 |   422 |              14 / 2 |   367 |               1 / 1 |
| Both controls agree |                51 |   421 |              13 / 2 |   367 |               0 / 0 |

With Porter, Hit@1 went from 139 to 147 on the 170 questions requiring one session and from 271 to 275 on the 300 requiring several. A first hit can still leave other required sessions missing. All@5 (398) and All@10 (435) stay constant by construction. This is one known dataset with multiple variants. The controls require full session indexes. The replay cannot predict their cost, the effect of a byte limit, citation accuracy or performance on fresh handoffs.

**中文**　首条命中表示第一项的会话 ID 属于标准答案列出的证据会话。完整覆盖表示所需会话 ID 已找齐。这两项都无法判断返回的摘录是否展示了关键原文。用上面的两条命令先生成 `lexical.json`，再统计 `order.json`。在同一批 470 道已知问题上，`42988c1` 与 `9decf5a` 各自跑了一遍完整检索，逐题比较的会话排序相同。把原本排在前五的一项提到首位，Porter 方案多命中 14 题，少命中 2 题。前三项找齐证据的题数虽然仍是 367，但新增和丢失各 1 题。此实验不改变默认排序。

## Check the actual words in long overviews

For multi-line conversation notes, use the [session transcript benchmark](TRANSCRIPTS.md). It follows each marked turn to its exact position inside the merged paragraph and reports which turns are lost or recovered between two runs.

After building the project, run the offline bilingual benchmark. Both synthetic sets are checked into `scripts/overview-cases/` and are known regression material. Each set has 32 questions in eight separate notebooks. In `shared`, both single-fact questions in a notebook need the same long paragraph. In `paired`, they need different pages. Each notebook also has one question combining two pages and one asking about a short correction.

```sh
npm run --silent bench:overviews > overviews.json
node -p 'require("./overviews.json").reports.map(r => [r.suite, r.overall])'
```

The engine receives only the text and the question. The runner uses grouped, read-only recall with source times, clue following and an 8,192-byte evidence limit. It plans at most one linked read from that response, capped at 3,072 bytes. A skipped read earns no additional evidence. Reopening the versioned selectors checks provenance and contributes no text to either score.

For `first` and `linked` (first plus its own supplement), each field counts **questions** where every target meets the requirement. A two-page question needs both targets. Use the per-question `targets` array to locate partial successes.

| Field        | Requirement                                                               |
| ------------ | ------------------------------------------------------------------------- |
| `pageShown`  | Some material from the specified page is visible.                         |
| `blockShown` | The reader sees part of the specified block.                              |
| `quoteShown` | The exact answer phrase occurs in one continuous excerpt from that block. |
| `full`       | The complete original paragraph is visible.                               |

If a linked read returns an additional partial excerpt, `receipts.excerpt` records its zero-based page, block, start and exclusive end. The runner checks the exact code-point range against the pinned source. Only the actual excerpt can contribute to the quote score. The public full-turn benchmark also verifies this interval and charges the returned bytes, while leaving the list of complete passages unchanged.

A change in excerpt position can improve `quoteShown` while the other three totals stay fixed. Inspect gains and losses by ID, language and question kind. Compare the four fixture digests, runner, settings and runtime before comparing builds. These counts measure visible evidence. Answer correctness and the adequacy of a reader's citations require separate assessment.

## Measure visible evidence within 8 KiB

A page-level hit can hide the answer hundreds of lines below the displayed excerpt. The passage runners check the bytes an agent actually receives. These are local retrieval diagnostics on public data. They do not run a reader, grade generated answers or test abstention.

Run from a source checkout after the build above. Supply [LoCoMo10](https://github.com/snap-research/locomo/blob/3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376/data/locomo10.json) and its [CC BY-NC 4.0 license](https://github.com/snap-research/locomo/blob/3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376/LICENSE.txt) separately for the second command. Respect the dataset license, including its noncommercial restriction. Both files must match their pinned SHA-256 digests. No dataset or model weights are included.

```sh
npm run --silent bench:evidence -- /path/to/longmemeval_s_cleaned.json > turns.json
npm run --silent bench:locomo -- /path/to/locomo10.json /path/to/LICENSE.txt > conversations.json
node -p 'require("./turns.json").summary'
node -p 'require("./conversations.json").groupMacro'
```

Each session is an untitled page with one paragraph per turn. The harness uses position-based IDs, a fixed timestamp, no model providers, no reinforcement and the production `auto_budget` recall path with a ten-page limit. A trace records the ordered primary and supporting block positions, excerpt hashes, detail levels, completeness, serialized bytes and local recall time. The scorer checks the page, block, source URL, trust envelope and actual text for every passage. It refuses duplicate blocks, malformed bindings, unexpected text and responses over 8,192 UTF-8 bytes. It never expands a citation. A complete turn must match the original after decoding the envelope, removing the display badge and anchor, and normalizing whitespace.

| Metric       | LongMemEval_S                                                                        | LoCoMo10                                                        |
| ------------ | ------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `sessionAll` | Every required session appears                                                       | Every session containing referenced dialogue appears            |
| `locatedAll` | At least one marked turn from each required session appears, including clipped turns | Every referenced dialogue turn appears, including clipped turns |
| `fullAll`    | At least one complete marked turn from each required session appears                 | Every referenced dialogue turn appears in full                  |

- **LongMemEval_S** uses a fresh store for each of 470 non-abstention questions. Only text and the question enter retrieval. In 32 questions, at least one required session lacks a turn marked `has_answer`. Their `locatedAll` and `fullAll` are null. Session counts still cover 470 questions, complete-session turn metrics cover 438, and micro counts use all 886 marked turns.
- **LoCoMo10** uses one store per conversation and preserves the speaker prefix. Images, captions, dates and annotations stay outside the engine. Following the [source evaluation categories](https://github.com/snap-research/locomo/blob/3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376/task_eval/evaluation.py#L208-L217), report the 446 adversarial questions separately as excluded from this retrieval diagnostic. Four questions have no evidence and nine have unresolved references. The remaining 1,527 questions contain 2,329 references after deduplicating within each question. Use `groupMacro.fullAll` to give each of the ten conversations equal weight. Questions sharing a conversation are dependent.

For paired comparisons, use the same copies of `scripts/evidence-utils.mjs` and each runner on both builds. Check the runner, dataset, runtime, options, input hashes and reference positions before comparing aligned questions. Inspect both improvements and regressions, serialized byte counts and latency. Report session-level and turn-level results separately because the index granularity and output budget differ.

## Compare source formats

To measure how much evidence a version check leaves room for, use the same cleaned LongMemEval_S input as above.

```sh
npm run --silent bench:pins -- /path/to/longmemeval_s_cleaned.json > formats.json
```

The three entries under `arms` share one fresh index per question and run with reinforcement off. Compare `default` (unpinned), `pin` (versioned with separate IDs) and `compact` (versioned brief view). Each has its own `summary`, `categories` and per-question `results`. The compact scorer reads the block locator from the returned selector and checks that the serialized response is unchanged. No follow-up reads enter the score. The fixed order can warm the index, so use separate runs for latency comparisons.

## Measure the space used by dates

```sh
npm run --silent bench:time -- /path/to/longmemeval_s_cleaned.json > time.json
node -p 'require("./time.json").summary'
```

Both arms index the same session dates in Notion’s `Occurred At` field. The dataset supplies local calendar fields without a zone, so the fixture uses a single synthetic UTC clock. Validity begins in 2000 for all records. The plain arm requests compact evidence. The dated arm uses the prompt's recall settings and charges the additional `asked_at` member against the same 8,192 bytes. Each page date counts once. `chargedBytes` includes the question timestamp, and `bytes` measures only the serialized recall response. Follow-up expansion verifies every pin and date separately. The program reports full-turn coverage and paired changes, with no reader or answer score. Both arms can see the entire history. Keep this experiment separate from a prefix-only test.

## Check earlier evidence at the time of a question

The [MobileMem text dataset](https://huggingface.co/datasets/zjunlp/MobileMem/tree/989ba00900bddf4e0d4b0c7dd52f0840a7ee3a54/text) contains two independent synthetic histories. Download the MIT-licensed `text/mobilemem_data.json` separately. The runner checks SHA-256 `73977e068030cee506c32b4cd01cdec788938777450a57312b5f27ce136745b1`.

```sh
npm run --silent bench:mobilemem -- /path/to/mobilemem_data.json > mobile.json
node -p 'require("./mobile.json").temporal.summary.earlier'
node -p 'require("./mobile.json").retrospective.summary'
```

The 1,319 original questions include two whose cited message is empty. In every remaining question, the last message visible at the effective time is one of the reference messages. For 1,261 of those 1,317 questions, all reference messages come from the last visible session. A system that always returns the newest turn would therefore get credit for finding evidence in every required session on almost 96% of the questions, before accounting for output length.

Use the two views separately.

- **Earlier evidence** uses the 56 questions that need at least two sessions. Reconstruct each user's history through the inclusive `effective_timestamp` of the question. Cut off later messages even within a partially visible session. Keep the last visible session in the index. The primary metric `temporal.summary.earlier.fullAll` counts questions with a fully visible marked message from each earlier required session. Also check `temporal.summary.fullAll`, which includes the last required session.
- **Retrospective lookup** searches the two full histories for all 1,317 questions. Later events and repeated facts can help or hinder retrieval. This measures the ability to find original sources when searching an archive. It cannot establish what was knowable at an earlier time. Use `allTurnsLocated` and `allTurnsFull` for every cited message, or `fullAll` for one complete marked message per required session.

Both use the same 8 KiB disclosure rules as the other passage tests. The engine receives only original sender names and message text grouped by session, plus the current query. Profiles, graphs, answer keys, message IDs and cutoffs stay outside the index. The evaluator binds labels by source ID, timestamp, role and content. It accepts a different display name on an annotation and uses the original sender in retrieval. Per-question hashes cover the request, visible source and cutoff. Inspect each history separately as there are only two independent users. This is a retrieval diagnostic derived from [MobileMem](https://github.com/zjunlp/MobileMem) with a custom scoring protocol.

## Measure compact previews on MobileMem and LoCoMo

Add `--compact` after the local files to include a versioned selector for each primary and supporting paragraph. Omit it to run the original unpinned format. Compare builds with the same flag, dataset, runtime and runner digest.

```sh
npm run --silent bench:mobilemem -- /path/to/mobilemem_data.json --compact > mobile-compact.json
npm run --silent bench:locomo -- /path/to/locomo10.json /path/to/LICENSE.txt --compact > locomo-compact.json
node -p 'require("./mobile-compact.json").temporal.summary'
node -p 'require("./locomo-compact.json").summary'
```

The scorer uses the block IDs already present in each selector. It measures the original serialized response, including the selectors, and never expands a passage for credit. The request hash includes the format. A compact preview can locate a source without showing its full text. On MobileMem, compare `sessionAll`, `locatedAll`, `fullAll` and `allTurnsFull` to separate these outcomes. On LoCoMo, `fullAll` already requires every marked turn. Compare per-question gains and losses even when the total stays the same.

## Compare grouped and compact citations

Use the same local LoCoMo and MobileMem files as above after building the package.

```sh
node scripts/bench-groups.mjs locomo "$LOCOMO" "$LOCOMO_LICENSE" > locomo-groups.json
node scripts/bench-groups.mjs mobilemem "$MOBILEMEM" > mobile-groups.json
```

Each run builds independent indexes for `compact` and `grouped` with the same ten-page, 8 KiB budget. It scores only the original serialized recall response. For groups, the main selector lists the main block first and each supplement in displayed order. The observer reads those IDs without changing the wire bytes. After scoring, the runner reopens the pinned groups and verifies the individual block bindings, full text for L2 and the complete original compact response. The comparison fails on dropped passages, broken pins, order changes or additions beyond the documented bounds.

Check `delta` for added excerpts, newly visible annotated turns and newly complete questions. More excerpts can also mean more noise. Evaluate the actual answers and their sources separately. Grouped verification requires opening the batch before checking a quotation on its individual block.

## Compare compact recall with and without clue following

Run either comparison with the same pinned local files and licenses described above.

```sh
npm run --silent bench:clues -- locomo /path/to/locomo10.json /path/to/LICENSE.txt > clue-locomo.json
npm run --silent bench:clues -- mobilemem /path/to/mobilemem_data.json > clue-mobile.json
node -p 'require("./clue-locomo.json").delta.locomo'
node -p 'require("./clue-mobile.json").delta.temporal'
```

Each arm rebuilds the same in-memory indexes. Both request compact pins, automatic disclosure, at most ten pages and 8,192 bytes, with reinforcement disabled. Only the second arm asks for `follow_clues: true`. The `before` and `after` reports retain the original scoring rules and groups. Inspect the MobileMem cutoff and retrospective tracks separately. The latter includes later history. Timing uses a fixed arm order and can reflect cache warming.

The comparison rejects changed prior passages, reordered pages, more than two supplements per page or incomplete additions. It verifies every returned selector by reopening it after scoring the second preview. Expanded text earns no credit. Each `after` row lists added positions and how they were found. In `delta`, `addedPassages` counts new excerpts across requests, `addedMarkedTurns` counts those at annotated positions and `addedFullAll` counts newly complete questions. A complete question can require multiple additions. The annotations may omit other useful passages. These counts alone cannot measure answer accuracy or the relevance of every addition.

## Measure automatic reading

After building the project, use the pinned local files described above. Run from the source checkout.

```sh
npm run --silent bench:auto -- locomo /path/to/locomo10.json /path/to/LICENSE.txt > auto-locomo.json
npm run --silent bench:auto -- mobilemem /path/to/mobilemem_data.json > auto-mobile.json
node -p 'require("./auto-locomo.json").locomo.summary.delta.secondary'
node -p 'require("./auto-mobile.json").temporal.summary.delta.auto'
```

The runner shares one grouped recall with clue following across three readings. `first` scores the original excerpts. `primary` adds one read with any second page removed from the plan. `auto` executes the complete plan under the same 3,072-byte result limit. Reopening a passage for verification earns no credit. Each track includes a summary, groups and per-question results. Compare `delta.primary` with `delta.secondary` to see what each step adds. `delta.auto` measures the total gain over the first display.

When comparing builds, run the full benchmark separately for each build. Grouped clue recall may use spare space for a complete primary paragraph after choosing the same neighbors. This can change which paragraphs the next request asks for. Pair by source, question and initial request. Count each build's first response together with its own supplement and report both gains and losses in coverage of the annotated turns.

A complete leading paragraph may replace several lower-ranked previews under the same limit. Check the change in pages and passages on each question. Count every newly visible or missing marked turn even if the question still lacks some other required evidence. A drop in total context can coincide with higher coverage of marked turns. Inspect multi-page and correction questions separately.

For the strictest comparison, use `allTurnsFull`, which requires every marked turn in full. MobileMem's `fullAll` only requires one full marked turn per marked session. Keep the temporal and retrospective tracks separate because they overlap. These scores measure evidence coverage. The runner generates no answers.

Request and response bytes for `primary` and `auto` count only their respective extra read. Add `first` once to get the total for either strategy. This excludes MCP transport framing and verification calls. `secondary.limited` counts requests with a second page and a limited result. `newlyLimited` counts only those where the primary read alone was unrestricted.

### Compare multi-page reading under the same result limit

```sh
npm run --silent bench:auto -- --linked locomo /path/to/locomo10.json /path/to/LICENSE.txt > linked-locomo.json
npm run --silent bench:auto -- --linked mobilemem /path/to/mobilemem_data.json > linked-mobile.json
node -p 'require("./linked-locomo.json").locomo.summary.linkedVsAuto'
```

`--linked` preserves all three original readings and adds a fourth, using the same first display and a separate 3,072-byte read. In each track, compare `linked` to `auto` using `allTurnsFull`. Inspect both `linkedVsAuto.wins` and `linkedVsAuto.losses`. Even with identical totals, the two strategies can miss different questions. The same applies to `addedTurns` and `lostTurns`. Per-question `positions.linked` contains the extra passages only. Add the first display once for total service bytes. The runner charges the original compact response. It reopens each linked passage with its own selector and checks that any shared metadata agrees with the reopened paragraph.

To measure a second read with the same 8 KiB ceiling as the first, replace `--linked` with `--linked-8k`. This is a separate cost comparison. The usual `primary` and `auto` arms keep their 3,072-byte limit. Only `read_links.max_bytes` changes. Compare the same selection and dataset at both budgets. Keep initial reply digests, requested selectors and the positions of the marked turns fixed. Count gains as well as losses. A larger linked read can change which passages fit and does not guarantee a superset.

```sh
npm run --silent bench:overviews -- --personal --linked-8k > overviews-8k.json
npm run --silent bench:auto -- --personal --linked-8k locomo /path/to/locomo10.json /path/to/LICENSE.txt > personal-locomo-8k.json
npm run --silent bench:auto -- --personal --linked-8k mobilemem /path/to/mobilemem_data.json > personal-mobile-8k.json
```

The 8 KiB runs record `maxLinkedBytes: 8192` and distinct protocol versions (`grouped-auto-linked-8k-v1` or `overview-evidence-linked-8k-v1`). They measure the [explicit linked budget](MEMORY.md#follow-leads-across-several-pages) using the same direct `read_links` option on both builds. The older prompt lacks the `linked_bytes` argument. For `bench:auto`, compare `linked.allTurnsFull`, `linked.responseBytes` and `linked.requestBytes` in each summary. For `bench:overviews`, compare `quoteShown` and `full` separately. Its `reports[].rows[].receipts` include `initialBytes` and `extraBytes` for responses, with only a digest for the planned request. The limits count serialized UTF-8 bytes. The second includes the MCP content envelope. The audit's independent reopens verify the displayed quotes and do not contribute evidence.

When comparing two versions of linked reading, check which evidence disappeared as well as which questions improved. For a cross-page question, require the passage connecting the names or events along with the final fact. A cropped excerpt can hide part of a name even when the right block ID is visible. For example, if a name links two pages, check that the reader saw who introduced the name and where it was used. A matching heading alone can refer to someone else. Compare under the same serialized byte limit, including any repeated page metadata. The public benchmark requires complete marked turns. If testing exact quotes instead, record that separately and never credit text obtained only by reopening a citation during verification.

For a short reference inside a sentence, include cases where two catalogues reuse a number, where a hyphenated identifier shares a prefix, and where the two supporting paragraphs cannot both fit. Check for loss of a direct reply. Compare identical initial responses, ordinary automatic reads and linked request hashes if only the linked reader changed. Keep cases used to develop the ranking separate from fresh questions.

For a Chinese title, vary the quote marks, include a longer title containing the same words, add an unrelated page with the same name and change one registration code at a time. Check both a single paragraph mentioning two titles and two separate entries sharing a code. Score a read with both starting pages supplied separately from a question-only run. A changed record may still appear in ordinary search results. Track the paragraphs promoted by the join separately from the final passages and from answer correctness.

### Compare shared page selectors

How much evidence fits if several passages from a page share one citation? The [paired runner](https://github.com/lamp-agent/notion-agent-memory/blob/7e3e719c0be618d0955b72ece227678b326ff491/scripts/bench-linked-pins.mjs) measures the optional [`group_page_pins` format](MEMORY.md#verify-several-passages-from-one-page) on paragraphs. Each question uses one 8 KiB first display with personal scope and decision checks. At each follow-up limit the two arms use the same inputs, with only the grouping option changed. A win requires every marked turn in full after grouping when the ordinary read missed at least one. A loss is the reverse. An excerpt alone earns no full paragraph credit.

| Task                    | Questions | Limit | Complete, ordinary → grouped | Wins / losses | Whole passages, ordinary → grouped | Grouped selectors | Mean reply bytes, ordinary → grouped |
| ----------------------- | --------: | ----: | ---------------------------: | ------------: | ---------------------------------: | ----------------: | -----------------------------------: |
| LoCoMo                  |     1,527 | 3 KiB |                    968 → 981 |        13 / 0 |                      6,754 → 8,160 |             3,032 |                    2,888.9 → 2,956.2 |
| LoCoMo                  |     1,527 | 8 KiB |                1,023 → 1,027 |         4 / 0 |                    17,790 → 19,677 |            10,854 |                    8,029.3 → 8,068.1 |
| MobileMem retrospective |     1,317 | 3 KiB |                    739 → 743 |         4 / 0 |                      3,294 → 3,522 |             2,172 |                    2,814.6 → 2,803.1 |
| MobileMem retrospective |     1,317 | 8 KiB |                    936 → 939 |         3 / 0 |                      8,037 → 8,633 |             5,436 |                    7,930.5 → 7,941.7 |
| MobileMem temporal      |        56 | 3 KiB |                      21 → 21 |         0 / 0 |                          137 → 145 |                99 |                    2,794.3 → 2,786.1 |
| MobileMem temporal      |        56 | 8 KiB |                      26 → 26 |         0 / 0 |                          337 → 362 |               242 |                    7,910.8 → 7,958.5 |

Counts of passages and selectors cover the follow-up only. The grouped selector count includes individual selectors that remain. Each ordinary passage has one selector. Mean bytes include the serialized tool envelope, with zero for a missing reply. Requests and audit reads are separate. The runner reopens every returned selector, checks block order, text, page, edition and metadata, and requires the original passages and excerpt to survive. It scores the displayed evidence only.

These are development measurements on the same questions at two limits. With 3 KiB the LoCoMo gains appeared in eight of ten conversations. Both MobileMem histories gained retrospective coverage and neither gained temporal coverage. More paragraphs can raise the model input cost. The [earlier reference](#evidence-coverage-in-the-30-preview) still covered more complete questions on several rows. This comparison measures neither answer accuracy nor overall client performance.

Use the same pinned local files and licenses as above. The benchmark uses Node.js 24.22.1 with the default ranking settings. Keep per-question receipts local.

```sh
node scripts/bench-linked-pins.mjs locomo /path/to/locomo10.json /path/to/LICENSE.txt > page-pins-locomo.json
node scripts/bench-linked-pins.mjs mobilemem /path/to/mobilemem_data.json > page-pins-mobile.json
node -p 'require("./page-pins-locomo.json").locomo.summary'
```

For smaller batches, insert `--group N` before the dataset name. Use each zero-based group once, 0–9 for LoCoMo or 0–1 for MobileMem. The table combines those batches by summing counts and bytes and dividing bytes by the total question count. Verify matching engine, runner and dataset digests first. In each arm a zero-byte request means no eligible plan. A positive request with a zero-byte result records an ineligible read. Both stay in the denominator.

## Verify literal quotations

A copied field like `dawn\_17` can look plausible in Markdown and still be wrong for a configuration file that requires `dawn_17`. This check starts with native text in synthetic Notion paragraphs. It compares each L2 excerpt against that text, then asks the returned selector to verify the original paragraph and the copied excerpt separately. See [how to quote a source](MEMORY.md#copy-an-exact-quote) for the difference between page text and editable Markdown.

Run from a built checkout. The default uses its own compiled code. To compare two trusted builds, point to the package roots containing `dist/`. The runner imports their JavaScript. It never contacts a client, an answer model or a Notion workspace.

```sh
node scripts/bench-quotes.mjs > quotes.json
node -p 'require("./quotes.json").candidate.summary'
node scripts/bench-quotes.mjs --baseline /path/to/old --candidate /path/to/new > paired.json
node -p 'require("./paired.json").paired'
node scripts/bench-quotes.mjs --callout --baseline /path/to/old --candidate /path/to/new > with-note.json
```

The 20 synthetic paragraphs include real backslashes, Markdown punctuation, Unicode, line breaks and currency symbols. Each is read via a title hit and a block hit under two trust settings. That gives 80 paired checks on 20 texts. An external envelope is checked and decoded once. A supported copy must reproduce the full source and verify at the reported code point range on the same edition. The runner checks the scope, page or block ID, citation URL and trust label. An inconsistent verification record stops measurement.

| Installed snapshot                                                                                           | Exact excerpt | Original verified | Supported copy | Total first-read bytes |
| ------------------------------------------------------------------------------------------------------------ | ------------: | ----------------: | -------------: | ---------------------: |
| [518ae4d](https://github.com/lamp-agent/notion-agent-memory/commit/518ae4d9d3cd4cf2b3fa3bb5d40072168158e438) |         12/80 |             12/80 |          12/80 |                 68,323 |
| [42988c1](https://github.com/lamp-agent/notion-agent-memory/commit/42988c16a78dac7686d58269b3ee7255144d357c) |         80/80 |             80/80 |          80/80 |                 68,541 |

Both builds passed the same 12 checks. The later build gained 68 and lost none. Each first display has an 8,192-byte limit. Totals exclude the two verification calls per check. The paired report records JavaScript and WebAssembly digests as well as the runner and fixture digests. On Node.js 24.22.1 the fixture SHA-256 was `d2e4fda8df53546aca2c2e98c9b257b9ff2df22c902051ced7c8ea22ba584ebe`.

### Pages with a trailing note

Replacing a decision can append a callout with a link to the other version. A title lookup then returns a page containing both the decision and the link. A block lookup goes straight to the decision. Run the same 80 checks with `--callout` to isolate the effect of this extra block. The synthetic callout has fixed text. The [handoff exercise](HANDOFF.md) uses actual replacement links in its local fixture.

For both builds, the runner checks the exact suffix before removing it from a page copy. It checks the note's ID, URL, trust and contents separately. A quote must finish inside the original paragraph. The new view also reports the length of that prefix in Unicode code points. A missing or inconsistent boundary fails the check.

| Source revision                                                                                              | Title copies supported | Block copies supported | Total first-read bytes |
| ------------------------------------------------------------------------------------------------------------ | ---------------------: | ---------------------: | ---------------------: |
| `42988c1`                                                                                                    |                   6/40 |                  40/40 |                 69,946 |
| [07b1e2d](https://github.com/lamp-agent/notion-agent-memory/commit/07b1e2db18c6aad478db2c475075891f7eb74bf1) |                  40/40 |                  40/40 |                 71,247 |

The change recovered 34 title reads with no losses. The total grew by 1,301 bytes over the 80 reads. Both revisions passed all 80 checks on pages without a note, with identical first-read byte totals. The callout fixture SHA-256 is `ac682918776c6507752cd995a5b25d6b4591fe6bac9a864eb74cde7b916be810`.

This is a development comparison on deliberately punctuation-heavy, unstyled paragraphs. It cannot estimate accuracy on formatted documents, question answering or unseen [client handoffs](HANDOFF-RESULTS.md).

## Check answers and exact quotations

The answer diagnostic uses 25 synthetic pages and 15 questions with 28 fields. The cases include changed decisions, different projects, insufficient evidence, external material and contradictory records. This is a small functional check. It does not estimate general question-answering accuracy.

Build the checkout first. Generate one packet per condition.

```sh
npm run --silent bench:answers -- preview > preview.json
npm run --silent bench:answers -- expanded > expanded.json
```

Both conditions ask the [answer-from-memory prompt](MEMORY.md#answer-from-memory) through an in-memory MCP transport with the same 8 KiB recall budget. The preview packet contains the actual excerpts, which may include complete passages. The expanded packet follows the pinned sources and supplies their individual text blocks. These extra reads have their own budgets. Neither condition contacts Notion or a model.

Give a fresh reader only the packet's `view`, keeping the source fixture and expected answers separate. For independent judgments, split even and odd zero-based question positions across separate readers to avoid showing two questions from one project together. The harness handles tool calls and URL checks. The reader supplies a list of fields in the requested order under each question ID. For each field return an empty array if unknown, a single claim if known or every supported alternative if the evidence conflicts. Copy a minimal exact value, including any units, and a continuous quotation from that source containing the value. Use the source label from that question only. For example, a response with two fields, one of them unknown, would have this shape.

```json
{
  "packetSha256": "<copy from the packet>",
  "answers": {
    "<question ID>": [[{ "ref": "S1", "value": "8 days", "quote": "The term is 8 days." }], []]
  }
}
```

Combine the readers' answers without editing them and score each response against its own packet.

```sh
npm run --silent bench:answers -- preview preview-answers.json > preview-results.json
npm run --silent bench:answers -- expanded expanded-answers.json > expanded-results.json
```

The scorer reconstructs the packet, checks its digest and verifies each proposed quote through `memory_expand`. A quote from a page overview must resolve to one specific block. Each field requires the exact set of values with the expected page and block. A missing field or missing response fails, including for unanswerable questions. A question passes only if every field passes. The report keeps failed checks and the first-read expansion costs separately. Invalid inputs and infrastructure errors stop a run and must be recorded as failures. Exact string matching can reject equivalent wording. It also cannot establish whether a source logically supports a conclusion. Review the text and context before relying on the result.
