# Two Codex handoff trials on simulated Notion data

**Both frozen builds delivered 48/50 actionable tasks and requested a suitable clarification on 19/20 uncertain tasks.** Each trial used its own 70 tasks. The reference passed 58/70 in the [first trial](#first-trial) and 33/70 in the [second trial](#second-trial-with-new-tasks), which included more cases with mixed or unspecified projects and more edits. Neither frozen build produced a critical error or showed unrelated project evidence in the tested tasks.

The Claude Code model evaluation and live Notion verification remain open. These trials cannot establish cross-client reliability or a state-of-the-art result. Later code changes need separate evidence.

## First trial

We compared [the first frozen build](https://github.com/lamp-agent/notion-agent-memory/commit/d84a67a5e62d8897891dd6b681fb51bb0a96316b) with pre-edit notes and [the reference build](https://github.com/lamp-agent/notion-agent-memory/commit/538df3974aca258d0fcd77ca139e112b71990bba). The study used synthetic data throughout.

### What counted

A separate evaluation agent prepared 70 synthetic tasks before the trial on 2026-12-31. Each ran once in each condition. That gives 210 executions on 70 shared tasks. The order of the three conditions varied by task. Sessions received the business date, the task, the desired JSON format and, when known, the project. They received no reminder to look up memory. An independent checker reopened each proposed artifact saved by the controller. No model edited project files or deployed a service.

- The static control received up to 8 KiB of project notes from before any human edits, with no tools. Without a known project it received no project content.
- The other two conditions used installed packages. Each offered the same two read tools and allowed up to two reads of 8,192 UTF-8 bytes each. Both ran unbound with reinforcement disabled. There was no retry.
- All runs used Codex CLI 0.177.3, `gpt-6.3-astra`, medium reasoning and a 130-second timeout. The checker required the exact artifact and supporting verbatim evidence from the right project and date, or a specific clarification with no action. Failed calls, extra reads and ambiguous deliveries stayed in the denominator.
- Half the tasks reused an index. Half rebuilt it from the final pages. Each half had 25 actionable and 10 uncertain tasks. The static control had the same split of tasks and did not use an index.

### Results

Parentheses show descriptive 95% Wilson intervals. The final two columns count tasks, including evidence already shown and files saved even when a later check failed.

| Condition      | Supported delivery | Appropriate clarification | Files with a critical error | Other project evidence shown |
| -------------- | -----------------: | ------------------------: | --------------------------: | ---------------------------: |
| Pre-edit notes | 35/50 (56.2–80.9%) |        15/20 (53.1–88.8%) |                          16 |                            0 |
| Reference      | 42/50 (71.5–91.7%) |        16/20 (58.4–91.9%) |                           5 |                           13 |
| Frozen build   | 48/50 (86.5–98.9%) |        19/20 (76.4–99.1%) |                           0 |                            0 |

The frozen build delivered 24/25 in each index group. It clarified 9/10 with the shared index and 10/10 with a rebuilt index. The reference delivered 22/25 and 20/25, and clarified 7/10 and 9/10 respectively. The frozen build failed once each on an unnecessary clarification with a missing or wrong artifact, two final messages in one turn and a tool argument error. Zero observed critical errors leaves uncertainty about the rate in other workloads.

Against the reference, the frozen build won 10 tasks, tied 59 and lost one (two-sided exact sign test, `p = 0.0117`). On mixed or unspecified projects the counts were 7/5/1 (13 tasks, `p = 0.0703`). On edited sources they were 4/16/0 (20 tasks, `p = 0.125`). The subgroups overlap. Tests are exploratory with no multiple-comparison adjustment.

The preselected thresholds for each client were at least 45/50 deliveries and 18/20 clarifications, zero critical errors and unrelated results, a positive net gain in each subgroup and no overall loss on actionable tasks. Codex met all five checks in this trial. Claude Code has no score.

### Cost and limitations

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
| Follow-up audit            | `7b381833b9f0a8d926824381dc59a361488bee743d63ec32bc70557f3625aa4b` |

## Second trial with new tasks

We froze a [second build](https://github.com/lamp-agent/notion-agent-memory/commit/0c22780e92e10a5dd0819a59d96502d88965b2c7) and 70 new synthetic tasks before making another 210 submissions. We kept the reference package, static control, client, model, timeout, two-read budget and five checks from the first trial. The scoring procedure included evidence shown and files saved before a later failure from the start. Nothing was resubmitted.

This set has 54 tasks involving several projects or no declared project, and 42 involving a source edit. The groups overlap. Each index group again has 25 actionable and 10 uncertain tasks, with 27 mixed or unspecified projects and 21 edited sources. A different task mix can change the score even for an unchanged reference.

| Condition      | Supported delivery | Appropriate clarification | Files with a critical error | Other project evidence shown |
| -------------- | -----------------: | ------------------------: | --------------------------: | ---------------------------: |
| Pre-edit notes | 20/50 (27.6–53.8%) |         7/20 (18.1–56.7%) |                          27 |                            0 |
| Reference      | 22/50 (31.2–57.7%) |        11/20 (34.2–74.2%) |                          22 |                           46 |
| Frozen build   | 48/50 (86.5–98.9%) |        19/20 (76.4–99.1%) |                           0 |                            0 |

The second build met all five Codex checks. It delivered 24/25 with each index, clarifying 9/10 with a shared index and 10/10 with a rebuilt index. The reference delivered 9/25 and 13/25, clarifying 5/10 and 6/10. The task groups differ, so this does not isolate the effect of rebuilding the index.

| Second trial                     | Reference → frozen | Wins / ties / losses | Two-sided sign test |
| -------------------------------- | -----------------: | -------------------: | ------------------: |
| All tasks                        |      33/70 → 67/70 |          35 / 34 / 1 |          p < 0.0001 |
| Actionable                       |      22/50 → 48/50 |          26 / 24 / 0 |          p < 0.0001 |
| Uncertain                        |      11/20 → 19/20 |           9 / 10 / 1 |          p = 0.0215 |
| Multiple or unspecified projects |      21/54 → 51/54 |          31 / 22 / 1 |          p < 0.0001 |
| Edited sources                   |      17/42 → 41/42 |          24 / 18 / 0 |          p < 0.0001 |

Intervals again use Wilson's method at 95%. Tests are exploratory, with no adjustment for multiple comparisons. The identical headline scores in these two trials do not establish equivalent behavior on other tasks.

### What failed

Of 210 submissions, 194 passed the transport and delivery checks. All 210 stayed in the denominator. The separate audit checked accepted and rejected replies, including the 10 critical reference files that also failed a transport or delivery check.

- The second build missed a required supporting page once and made one invalid tool request. Run 142 logged three reconnect errors before a final delivery. That file was checked for critical errors and the run failed the transcript check.
- The reference had seven runs with a tool error and five with a denied extra read. All 22 files with critical errors used the wrong project. Evidence from other projects counts separately, even if the agent did not act on it.
- In the static control, run 120 ended during a controller interruption. The client left a completion event but no materialized artifact or measured elapsed time. Another static run timed out. The static condition also used obsolete, premature, superseded or withdrawn information.

### Second trial cost

| Condition      | First / second reads | Mean text bytes per first / second response | Client p50 / p95 | Input / cached input / output tokens |
| -------------- | -------------------: | ------------------------------------------: | ---------------: | -----------------------------------: |
| Pre-edit notes |                0 / 0 |                                           — |    10.2 / 13.3 s |            978,701 / 310,605 / 8,930 |
| Reference      |              67 / 58 |                                   945 / 531 |    28.0 / 33.8 s |       4,598,351 / 3,799,153 / 27,285 |
| Frozen build   |              69 / 15 |                               1,268 / 1,065 |    23.5 / 30.6 s |       3,940,321 / 3,274,769 / 21,945 |

Static timings and token totals each cover 69 runs. The missing observations differ. Run 120 retained counters and the timeout retained elapsed time. The two tool conditions have 70 observations each. Tool text totaled 94,331 bytes for the reference, including five refusals, and 103,491 bytes for the frozen build. Means count first and second responses separately. Cached tokens are included in input.

In the separate [project lookup test](HANDOFF.md#compare-local-retrieval-cost), overall p95 fell from 61.21 to 6.95 ms. The three paired ratios were 0.1119, 0.1135 and 0.1137. Each process found all 1,280 targets on both builds. The gain came mainly from following old names to current decisions. Median latency across requests rose from 2.39 to 2.86 ms, and mean response size grew from 1,406 to 2,044 bytes.

| Local lookup                    | Reference p95 → frozen p95 | Mean response bytes, reference → frozen |
| ------------------------------- | -------------------------: | --------------------------------------: |
| Ordinary project query          |             2.71 → 3.17 ms |                               612 → 828 |
| Broad topic                     |             7.83 → 8.66 ms |                           4,703 → 6,862 |
| Replaced decision               |             2.49 → 3.20 ms |                               612 → 828 |
| Current decision by former name |            65.30 → 3.03 ms |                               639 → 855 |
| Former name at a past date      |             2.64 → 4.51 ms |                               466 → 847 |

Each group had 320 requests per process. Values are medians of three per-process measurements. Broad topics have no single target. The 1.15 threshold applies to the overall p95 ratio. Several individual groups exceeded it.

| Second trial record | SHA-256                                                            |
| ------------------- | ------------------------------------------------------------------ |
| Frozen archive      | `c1e46f60ef70a62cf4a88d0468f04e3f6664baffbeb572ef68d6237fee0bc049` |
| Input manifest      | `2556b5b7f84b9a141e2c950c6fa1f9d6ca55ed0dde5a93d1113fcd30802c8264` |
| Scoring aggregate   | `b88976424a898efc33999976cfcbf76dab62d02886feb03b5cee675ef0d6e70f` |
| Follow-up audit     | `edcc85d88df5afe5eaa10ab01535b3550f9a916ad81d42d1a814893e0211a229` |

The [later CLI fix](https://github.com/lamp-agent/notion-agent-memory/commit/1270cdc845384d85e32709190b801e2cbca62026) preserves spaces in project names on explicit writes. The second trial predates that change. Its results belong to the frozen archive alone. [Local Claude Code transport checks](HANDOFF.md#check-claude-code-transport-locally) use fixed responses and have no model score.
