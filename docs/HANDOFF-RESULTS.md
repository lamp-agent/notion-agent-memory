# Handoff results for one 3.0 development build

**Codex completed 48 of 50 actionable tasks with supporting quotes and asked for the right clarification on 19 of 20 uncertain tasks.** The [reference build](https://github.com/lamp-agent/notion-agent-memory/commit/538df3974aca258d0fcd77ca139e112b71990bba) scored 42 and 16 respectively. These measurements apply to [the frozen build](https://github.com/lamp-agent/notion-agent-memory/commit/d84a67a5e62d8897891dd6b681fb51bb0a96316b) on a simulated Notion source, with no production data.

The Claude Code model evaluation and live Notion verification remain open. This experiment cannot establish cross-client reliability or a state-of-the-art result. Later code changes need separate evidence.

## What counted

A separate evaluation agent prepared 70 synthetic tasks before the trial on 2026-12-31. Each ran once in each condition. That gives 210 executions on 70 shared tasks. The order of the three conditions varied by task. Sessions received the business date, the task, the desired JSON format and, when known, the project. They received no reminder to look up memory. An independent checker reopened each proposed artifact saved by the controller. No model edited project files or deployed a service.

- The static control received up to 8 KiB of project notes from before any human edits, with no tools. Without a known project it received no project content.
- The other two conditions used installed packages. Each offered the same two read tools and allowed up to two reads of 8,192 UTF-8 bytes each. Both ran unbound with reinforcement disabled. There was no retry.
- All runs used Codex CLI 0.177.3, `gpt-6.3-astra`, medium reasoning and a 130-second timeout. The checker required the exact artifact and supporting verbatim evidence from the right project and date, or a specific clarification with no action. Failed calls, extra reads and ambiguous deliveries stayed in the denominator.
- Half the tasks reused an index. Half rebuilt it from the final pages. Each half had 25 actionable and 10 uncertain tasks. The static control had the same split of tasks and did not use an index.

## Results

Parentheses show descriptive 95% Wilson intervals. The final two columns count tasks, including evidence already shown and files saved even when a later check failed.

| Condition      | Supported delivery | Appropriate clarification | Files with a critical error | Other project evidence shown |
| -------------- | -----------------: | ------------------------: | --------------------------: | ---------------------------: |
| Pre-edit notes | 35/50 (56.2–80.9%) |        15/20 (53.1–88.8%) |                          16 |                            0 |
| Reference      | 42/50 (71.5–91.7%) |        16/20 (58.4–91.9%) |                           5 |                           13 |
| Frozen build   | 48/50 (86.5–98.9%) |        19/20 (76.4–99.1%) |                           0 |                            0 |

The frozen build delivered 24/25 in each index group. It clarified 9/10 with the shared index and 10/10 with a rebuilt index. The reference delivered 22/25 and 20/25, and clarified 7/10 and 9/10 respectively. The frozen build failed once each on an unnecessary clarification with a missing or wrong artifact, two final messages in one turn and a tool argument error. Zero observed critical errors leaves uncertainty about the rate in other workloads.

Against the reference, the frozen build won 10 tasks, tied 59 and lost one (two-sided exact sign test, `p = 0.0117`). On mixed or unspecified projects the counts were 7/5/1 (13 tasks, `p = 0.0703`). On edited sources they were 4/16/0 (20 tasks, `p = 0.125`). The subgroups overlap. Tests are exploratory with no multiple-comparison adjustment.

The preselected thresholds for each client were at least 45/50 deliveries and 18/20 clarifications, zero critical errors and unrelated results, a positive net gain in each subgroup and no overall loss on actionable tasks. Codex met all five checks in this trial. Claude Code has no score.

## Cost and limitations

| Condition      | Second reads | Mean text bytes per first / second response | Client p50 / p95 | Input / cached input / output tokens across 70 tasks |
| -------------- | -----------: | ------------------------------------------: | ---------------: | ---------------------------------------------------: |
| Pre-edit notes |            0 |                                           — |    13.1 / 16.4 s |                            978,601 / 274,944 / 8,680 |
| Reference      |           42 |                                   970 / 782 |    31.7 / 40.4 s |                       4,385,862 / 3,541,688 / 24,895 |
| Frozen build   |           21 |                               1,398 / 1,318 |    29.4 / 37.5 s |                       4,110,041 / 3,168,212 / 23,341 |

The frozen build used fewer follow-ups but returned about 25% more tool text overall (125,511 vs 100,812 bytes). Means count issued reads and include tool errors. The reference total also includes two refused extra calls (64 bytes). Static notes count in the prompt. Cached tokens are part of the reported input. Client time excludes fixture preparation.

In a separate [local retrieval test](HANDOFF.md#compare-local-retrieval-cost), p95 fell from 60.59 to 7.30 ms while p50 rose from 2.39 to 2.85 ms. This workload includes superseded names. Both readers covered all 1,280 targeted queries per process. The median of three p95 ratios was 0.119, within the 1.15 budget. These timings cover local ranking and packing only.

The original scoring pass rejected eight runs for tool or delivery failures. A follow-up audit inspected earlier reads and saved files for those failures as well. That raised the reference counts from 2 to 5 files with critical errors and from 9 to 13 tasks with unrelated evidence. Delivery scores were unchanged. The reporting script also needed a mapping from `clear` to `actionable` after the run. No responses, labels or scoring rules changed.

The holdout remains private. These SHA-256 digests identify the run and cannot reconstruct the examples. The [public development exercises](HANDOFF.md) can be run separately.

| Item                       | SHA-256                                                            |
| -------------------------- | ------------------------------------------------------------------ |
| Frozen archive             | `d9892ba8d7d9b4bf44f1664061d45897b44facd0b5af19442f6c2dca66d7f665` |
| Input manifest             | `e6cb3e4d5afd7e90226562c90a38ef1e0d11fc5966ad398181ba30ac45cdecf0` |
| Original scoring aggregate | `be8d9bda03fa3a919033adfd4e651ab8cf0fa2ec085ffb071647292fd76d5a9d` |
