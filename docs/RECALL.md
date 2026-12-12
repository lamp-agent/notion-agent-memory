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

To compare an older revision, copy the same `scripts/bench-recall.mjs` into a separate checkout of that revision, build it and run the script with Node. Keep the runtime, runner digest, data digest, options and per-question input hashes identical. Each report binds the compiled JavaScript and WebAssembly files to the run and records predicted and expected zero-based session positions. A malformed reference, invalid ranking or execution error aborts the run. No live Notion account, external model or network access is needed for evaluation.

## What the scores cover

- Follow the [dataset definition](https://github.com/xiaowu0162/LongMemEval#-dataset-format) of session evidence, `answer_session_ids`. Skip the 30 questions ending in `_abs` because abstention requires an answering system. Retain all 470 remaining questions, including the three with more than five evidence sessions.
- Start an empty in-memory SQLite store per question. Import each session as one untitled page with a single paragraph, joining **all** user and assistant turns with newlines. Assign IDs by position and one fixed timestamp. The retrieval input contains only the text and question. Original IDs, roles, dates, answer flags, answer, category and expected positions stay outside the engine.
- Call `SqliteStore.upsertPage` and `MemoryRanking.recall` with the real local search and disclosure implementation. Request ten L1 hits with reinforcement off and no byte cap, embeddings, reranker or network. Measure elapsed time inside recall only, excluding setup and ingestion.
- **Hit@1** counts questions where the first result is an evidence session. **All@5** and **All@10** count questions with every evidence session in the first five or ten results. Empty retrieval scores zero. Counts use questions as the denominator, including multi-session questions.
- This is a full-history snapshot and a known-data development comparison. The [reference retrieval script](https://github.com/xiaowu0162/LongMemEval/blob/9e0b455f4ef0e2ab8f2e582289761153549043fc/src/retrieval/run_retrieval.py#L188-L214) uses a different turn selection. These scores cannot be compared directly with its leaderboard or with end-to-end answer accuracy. They do not establish time-travel behavior, evidence visibility inside an excerpt, or performance on unseen workloads.

Use the synthetic tests in `test/focused-excerpt.test.mjs`, `test/superseded-recall.test.mjs` and `test/recall-quality.test.mjs` to check passage visibility, trust labels, byte budgets, replacement timing, page diversity and isolation of evaluation labels.
