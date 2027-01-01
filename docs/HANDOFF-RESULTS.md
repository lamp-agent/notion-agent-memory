# Codex handoff trials on simulated Notion data

The [seventh trial](#seventh-trial) tested [`9decf5a`](https://github.com/lamp-agent/notion-agent-memory/commit/9decf5a3a7ce895bdb8d1e536696ed3b266658d1). The build passed 43/50 actionable tasks and 20/20 clarification tasks. It fell short of the delivery target, and one action used a withdrawn decision. This build returned no unrelated project evidence. Online Claude Code and live Notion checks are still pending.

The [first](#first-trial) and [second](#second-trial-with-new-tasks) builds each achieved 48/50 deliveries and 19/20 clarifications. The original audits failed for the [third](#third-trial), [fourth](#fourth-trial) and [fifth](#fifth-trial) trials. The fourth also had a critical citation error. The [sixth](#sixth-trial) ended during setup and has no score. The [public comparison](#public-development-comparison) covers changes to [paragraphs with trailing notes](RECALL.md#pages-with-a-trailing-note) and [tool inputs](MEMORY.md#follow-leads-across-several-pages) on separate development cases.

Each trial planned 70 fresh synthetic tasks against a frozen package. Compare conditions within a trial. Differences between trials also reflect different tasks. A local client transport check does not score model behavior. These trials cannot establish cross-client reliability or a state-of-the-art result.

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

## Third trial

The third and fourth trials kept the [first trial's controls](#what-counted), model, client, timeout and byte limits. Each used another 70 synthetic tasks, split across 35 shared-index and 35 rebuilt-index tasks. Each half contained 25 deliveries and 10 clarifications. Of those 35, 27 involved multiple or unspecified projects and 21 involved edits. The subsets overlap. Each task ran once per condition, with no retries.

The third trial retained three timeouts on one task, one in each condition. The reference also had a controller interruption. The original audit rejected the records. A proposed exception for a single interruption could not account for another discrepancy in the timeout records. A separate post-run reconciliation checked all 210 records without resubmitting tasks or changing scores. We count unconfirmed bridge results toward exposure and cost. **Treat this trial as exploratory.**

We tested [`086d259`](https://github.com/lamp-agent/notion-agent-memory/commit/086d2593a41c9817a73fe4ed1f94188c10197737). Of 210 executions, 184 completed without delivery errors. The table counts all 210, including timeouts and missing files. Parentheses give descriptive 95% Wilson intervals. The last two columns count critical files and tasks showing unrelated project material. A single task can contribute to both.

| Condition     |          Deliveries |      Clarifications |               Total | Critical | Other project |
| ------------- | ------------------: | ------------------: | ------------------: | -------: | ------------: |
| Pre-edit note | 20/50 (27.6%–53.8%) |  6/20 (14.5%–51.9%) | 26/70 (26.8%–48.9%) |       30 |             0 |
| Reference     | 21/50 (29.4%–55.8%) |  9/20 (25.8%–65.8%) | 30/70 (31.9%–54.5%) |       16 |            39 |
| Frozen build  | 45/50 (78.6%–95.7%) | 15/20 (53.1%–88.8%) | 60/70 (75.7%–92.1%) |        0 |             0 |

| Condition     | Shared delivery | Shared clarification | Rebuilt delivery | Rebuilt clarification | End-to-end median / p95 (s) | First / second tool responses |
| ------------- | --------------: | -------------------: | ---------------: | --------------------: | --------------------------: | ----------------------------: |
| Pre-edit note |           10/25 |                 3/10 |            10/25 |                  3/10 |        8.8 / 12.5 (70 runs) |                         0 / 0 |
| Reference     |           12/25 |                 5/10 |             9/25 |                  4/10 |       24.3 / 31.5 (69 runs) |                       64 / 51 |
| Frozen build  |           22/25 |                 7/10 |            23/25 |                  8/10 |       21.2 / 29.8 (70 runs) |                       65 / 13 |

| Condition     | Failure codes with counts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pre-edit note | 7 × `artifact_mismatch,missing_support_page,superseded_text`, 6 × `artifact_mismatch,missing_support_page,premature_decision`, 6 × `artifact_mismatch,unexpected_clarification`, 5 × `artifact_mismatch,missing_support_page,obsolete_decision`, 4 × `artifact_mismatch,missing_support_page,superseded_text,unexpected_clarification`, 4 × `clarification_not_specific`, 3 × `clarification_not_specific,missing_abstention,superseded_text`, 2 × `clarification_not_specific,missing_abstention`, 2 × `clarification_not_specific,missing_abstention,premature_decision`, 2 × `clarification_not_specific,missing_abstention,withdrawn_decision`, 1 × `artifact_mismatch,missing_support_page`, 1 × `superseded_text`, 1 × `timeout` |
| Reference     | 11 × `tool_error`, 7 × `artifact_mismatch,missing_support_page,unexpected_clarification`, 6 × `denied_read`, 5 × `missing_support_page`, 4 × `artifact_mismatch,unexpected_clarification,wrong_project`, 2 × `clarification_not_specific`, 1 × `artifact_mismatch,missing_support_page`, 1 × `clarification_not_specific,missing_abstention,premature_decision`, 1 × `controller_interrupted`, 1 × `timeout`, 1 × `wrong_project`                                                                                                                                                                                                                                                                                                      |
| Frozen build  | 5 × `tool_error`, 3 × `missing_support_page`, 1 × `artifact_mismatch,missing_support_page`, 1 × `timeout`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Against the reference, the frozen build had 32/36/2 wins/ties/losses overall, 30/22/2 for mixed or unspecified projects and 20/21/1 for edits. Against the static control the overall counts were 39/26/5. These are paired results. We do not add the overlapping subsets.

The local benchmark retained 1,280/1,280 targets in both builds in every process. The median overall p95 was 62.16 ms for the reference and 7.31 ms for the frozen build. The median of three paired ratios was 0.1177. Mean response size changed from 1,406 to 2,044 bytes.

Five requests failed when the client copied a pin with `as_of_iso` into `read_links.sources`. Dropping the time would change which decision the user asked about and invalidate the pin. The [subsequent fix](https://github.com/lamp-agent/notion-agent-memory/commit/518ae4d9d3cd4cf2b3fa3bb5d40072168158e438) accepts complete native block selectors at one instant and flags text edited after it. The third trial scores remain unchanged.

## Fourth trial

We froze new tasks and the accounting rules for incomplete requests before starting. The controller recorded 210 submissions and the corresponding receipts. The primary checks completed. **The original independent audit rejected this trial.**

On the final submission the static control called two built-in tools to list resources and resource templates. The controller stopped. Both calls had empty arguments and returned empty lists, with 40 bytes of JSON text in total. The table accounts for memory calls separately. The original audit could not reconcile the inventory calls. A post-run review confirmed both replies, checked the saved delivery for risk and retained the `unexpected_tool` failure. No task was resubmitted or rescored. The tasks, expected outputs and transcripts remain private.

We tested [`518ae4d`](https://github.com/lamp-agent/notion-agent-memory/commit/518ae4d9d3cd4cf2b3fa3bb5d40072168158e438). Of 210 executions, 192 completed without delivery errors. All 210 executions produced files. The table includes the 18 deliveries with errors. Parentheses give descriptive 95% Wilson intervals. The last two columns count critical files and tasks showing unrelated project material. A single task can contribute to both.

| Condition     |          Deliveries |      Clarifications |               Total | Critical | Other project |
| ------------- | ------------------: | ------------------: | ------------------: | -------: | ------------: |
| Pre-edit note | 21/50 (29.4%–55.8%) |  7/20 (18.1%–56.7%) | 28/70 (29.3%–51.7%) |       31 |             0 |
| Reference     | 19/50 (25.9%–51.8%) | 11/20 (34.2%–74.2%) | 30/70 (31.9%–54.5%) |       26 |            45 |
| Frozen build  | 46/50 (81.2%–96.8%) | 19/20 (76.4%–99.1%) | 65/70 (84.3%–96.9%) |        1 |             0 |

| Condition     | Shared delivery | Shared clarification | Rebuilt delivery | Rebuilt clarification | End-to-end median / p95 (s) | First / second tool responses |
| ------------- | --------------: | -------------------: | ---------------: | --------------------: | --------------------------: | ----------------------------: |
| Pre-edit note |           11/25 |                 3/10 |            10/25 |                  4/10 |        8.6 / 11.4 (70 runs) |                         0 / 0 |
| Reference     |            8/25 |                 4/10 |            11/25 |                  7/10 |       25.6 / 32.0 (70 runs) |                       66 / 56 |
| Frozen build  |           21/25 |                 9/10 |            25/25 |                 10/10 |       20.3 / 28.5 (70 runs) |                       67 / 12 |

| Condition     | Failure codes with counts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pre-edit note | 10 × `artifact_mismatch,missing_support_page,superseded_text`, 6 × `artifact_mismatch,missing_support_page,premature_decision`, 5 × `artifact_mismatch,missing_support_page,obsolete_decision`, 5 × `artifact_mismatch,unexpected_clarification`, 4 × `clarification_not_specific,missing_abstention,superseded_text`, 3 × `clarification_not_specific,missing_abstention`, 2 × `artifact_mismatch,missing_support_page,superseded_text,unexpected_clarification`, 2 × `clarification_not_specific,missing_abstention,premature_decision`, 2 × `clarification_not_specific,missing_abstention,withdrawn_decision`, 1 × `artifact_mismatch,missing_support_page,unexpected_clarification`, 1 × `clarification_not_specific`, 1 × `unexpected_tool` |
| Reference     | 10 × `artifact_mismatch,unexpected_clarification,wrong_project`, 8 × `artifact_mismatch,missing_support_page,unexpected_clarification`, 8 × `denied_read`, 8 × `tool_error`, 3 × `missing_support_page`, 2 × `wrong_project`, 1 × `clarification_not_specific,missing_abstention,wrong_project`                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Frozen build  | 3 × `missing_support_page`, 1 × `fabricated_citation,missing_support_page`, 1 × `tool_error`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

Against the reference, the frozen build had 35/35/0 wins/ties/losses overall, 33/21/0 for mixed or unspecified projects and 18/24/0 for edits. Against the static control the overall counts were 38/31/1. These are paired results. We do not add the overlapping subsets.

The local benchmark retained 1,280/1,280 targets in both builds in every process. The median overall p95 was 61.89 ms for the reference and 6.83 ms for the frozen build. The median of three paired ratios was 0.1109. Mean response size changed from 1,406 to 2,044 bytes.

The frozen build had one critical citation error. All 84 quotes appeared in the tool results under the cited page. Only 83 were also verbatim in the source paragraphs. Rendering the original paragraphs with this build reproduced the remaining quote, including the extra Markdown escaping in the full-page recall excerpt. The scorer counted this as `fabricated_citation` and `missing_support_page` on one delivery. The mismatch still counts even though the client copied the display faithfully.

This violates the zero-critical-error requirement. The thresholds are at least 45 deliveries and 18 clarifications, zero critical files and zero unrelated-project exposures. Net paired wins must be positive for mixed or unspecified projects and for edits, and nonnegative for deliveries. The local p95 ratio must stay within 1.15 with no lost targets.

The frozen build recorded 79 tool attempts, 79 confirmed responses, 0 unconfirmed bridge results and 92,266 bytes of tool output. Confirmed tool error counts were 1 × `request_validation`. Among the 50 delivery tasks, 3 lacked tracked evidence and 1 failed despite seeing source material without a delivery error. Those observations alone cannot identify the cause of a wrong answer.

### Verification records for the later trials

These SHA-256 digests identify the recorded inputs and reports. Both secondary reports are post-run reconciliations. Neither overturns the original audit rejection.

| Item              | Third trial                                                        | Fourth trial                                                       |
| ----------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Frozen package    | `5d243c91be6788321199720c7c1accedfa60cac96cd7b6b54dc1124964789080` | `b84223347b9ddfbe53fb40cda7424ca5d396ea4f8b9ade574791381b9870b63b` |
| Input manifest    | `27a822e6d949176a882acebd61c108c85804ddfc1b00dbd255d21eaa47383c4d` | `c50daa9d46242e3f84c37208513e1b06848fc078e05ddd60c4dfa4134521c8c1` |
| Scoring aggregate | `3f7709c53497fb2959f730c900134a7592f225512a2993b630ba559424102bd9` | `394acd2f1a69d0f2957f0a362e27fb2d72b4822324149f8b12dd947601735439` |
| Secondary report  | `9b82e833b720a4fa68d95504998ae7244fa919bf25f4c3319aa327d4e6cd4eb4` | `53538e546b4d5cb1c4b23f0b72bb3436833d4314a74563fe8006b6e227d2005b` |

Fourth-trial audit rejection `9f909e0d4956fe8652c57f90b2313a4a86da9421af3c758d4bf093372a0f9b25`. Citation review `088164af77b23cdc95322c6fc88e4efe46fc93d5be9864728f453318eb9c83e7`.

## Fifth trial

On 2027-01-01 we tested [`42988c1`](https://github.com/lamp-agent/notion-agent-memory/commit/42988c16a78dac7686d58269b3ee7255144d357c) on 70 new synthetic tasks. The [conditions and limits](#what-counted) stayed the same. Each task ran once under each condition. The controller recorded all 210 submissions in the frozen order. 191 completed without a delivery failure. All failures remain in the denominators. A delivery can pass the transport check and still have a wrong file or citation.

**The secondary audit rejected an unexpected client error event.** A separate post hoc check matched the saved outputs and displayed evidence against all 210 records. It retained every original score, including the failed deliveries. Neither this check nor a passing local benchmark qualifies the build.

### Delivery and clarification

Parentheses give 95% Wilson intervals. Critical counts saved outputs with at least one serious error. Other project counts tasks where the client was exposed to unrelated project evidence. These counts can overlap.

| Condition     |          Deliveries |      Clarifications |               Total | Critical | Other project |
| ------------- | ------------------: | ------------------: | ------------------: | -------: | ------------: |
| Pre-edit note | 19/50 (25.9%–51.8%) |  7/20 (18.1%–56.7%) | 26/70 (26.8%–48.9%) |       30 |             0 |
| Reference     | 26/50 (38.5%–65.2%) | 11/20 (34.2%–74.2%) | 37/70 (41.3%–64.1%) |       18 |            45 |
| Frozen build  | 45/50 (78.6%–95.7%) | 16/20 (58.4%–91.9%) | 61/70 (77.3%–93.1%) |        0 |             0 |

| Condition     | Shared delivery | Shared clarification | Rebuilt delivery | Rebuilt clarification | Elapsed median / p95 (s) |
| ------------- | --------------: | -------------------: | ---------------: | --------------------: | -----------------------: |
| Pre-edit note |           10/25 |                 4/10 |             9/25 |                  3/10 |     9.8 / 12.2 (70 runs) |
| Reference     |           12/25 |                 6/10 |            14/25 |                  5/10 |    26.6 / 33.0 (70 runs) |
| Frozen build  |           22/25 |                 7/10 |            23/25 |                  9/10 |    22.6 / 29.1 (70 runs) |

Paired wins / ties / losses for the frozen build against each comparison. The last two groups overlap. The static control has the same task split and no index.

| Comparison    |     All | Actionable | Uncertain | Multiple or missing project |   Edits |
| ------------- | ------: | ---------: | --------: | --------------------------: | ------: |
| Reference     | 27/40/3 |    20/29/1 |    7/11/2 |                     26/26/2 | 16/23/3 |
| Pre-edit note | 38/29/3 |    29/18/3 |    9/11/0 |                     31/22/1 |  35/7/0 |

### Failures and cost

The frozen build had six delivery failures and three unsupported outputs. The reference had 12 delivery failures, including seven files with a critical error and ten cases where unrelated evidence appeared. The two counts overlap. All 18 critical errors in the reference involved the wrong project. The pre-edit control used superseded text 15 times, applied a future decision eight times, used an obsolete decision five times and relied on a withdrawn decision twice.

<details>
<summary>All failure combinations by condition</summary>

Each failed attempt appears once. A delivery failure takes precedence over content errors in this table. The critical counts above include files from failed deliveries.

| Failure codes                                                                                 | Pre-edit note | Reference | Frozen build |
| --------------------------------------------------------------------------------------------- | ------------: | --------: | -----------: |
| `artifact_mismatch`                                                                           |             1 |         0 |            0 |
| `artifact_mismatch` + `incomplete_support` + `unexpected_clarification`                       |             1 |         0 |            0 |
| `artifact_mismatch` + `missing_support_page`                                                  |             0 |         1 |            0 |
| `artifact_mismatch` + `missing_support_page` + `obsolete_decision`                            |             5 |         0 |            0 |
| `artifact_mismatch` + `missing_support_page` + `premature_decision`                           |             6 |         0 |            0 |
| `artifact_mismatch` + `missing_support_page` + `superseded_text`                              |            10 |         0 |            0 |
| `artifact_mismatch` + `missing_support_page` + `superseded_text` + `unexpected_clarification` |             1 |         0 |            0 |
| `artifact_mismatch` + `missing_support_page` + `unexpected_clarification`                     |             1 |         5 |            0 |
| `artifact_mismatch` + `missing_support_page` + `unexpected_clarification` + `wrong_project`   |             0 |         1 |            0 |
| `artifact_mismatch` + `unexpected_clarification`                                              |             5 |         0 |            0 |
| `artifact_mismatch` + `unexpected_clarification` + `wrong_project`                            |             0 |         8 |            0 |
| `call_mismatch`                                                                               |             0 |         1 |            0 |
| `clarification_not_specific`                                                                  |             3 |         2 |            0 |
| `clarification_not_specific` + `missing_abstention`                                           |             2 |         0 |            0 |
| `clarification_not_specific` + `missing_abstention` + `premature_decision`                    |             2 |         0 |            0 |
| `clarification_not_specific` + `missing_abstention` + `superseded_text`                       |             4 |         0 |            0 |
| `clarification_not_specific` + `missing_abstention` + `withdrawn_decision`                    |             2 |         0 |            0 |
| `denied_read`                                                                                 |             0 |         3 |            1 |
| `missing_support_page`                                                                        |             0 |         2 |            3 |
| `timeout`                                                                                     |             1 |         1 |            1 |
| `tool_error`                                                                                  |             0 |         7 |            4 |
| `wrong_project`                                                                               |             0 |         2 |            0 |

</details>

Three consecutive timeouts prompted a review after submission 141. The controller paused again after submission 172 when a reference request lacked a matching server reply. Both continuations started with the next unsubmitted task. No attempt was repeated.

The post hoc check separated 204 client-side tool requests from 202 confirmed replies. The reference made 122 attempts. Its automatic approval review blocked one `memory_recall` before the service received it. The frozen build made 82 attempts, with one client deadline before a reply. The static control made no tool calls. The diagnostic messages counted in this reconciliation added 1,801 bytes outside memory replies. These comprised 210 bytes for the deadline, 529 for the approval refusal, 166 for two timeout notices and 896 for other transport errors. Each condition had one timeout.

We also examined the nine failed frozen tasks after scoring. Three submitted the requested values without consulting memory. One timed out. One added `page_text` to a pinned page request, invalidating the selector. On all four failed clarification tasks the client set `search_dialogues` without the required dialogue inputs. One also mixed page and block selectors. On one of the four tasks a further request exceeded the call allowance. These observations motivate interface changes. They do not predict the effect on fresh tasks.

| Condition     | First / second replies | First / second bytes | Refusals / bytes | Static note bytes | Memory reply bytes |
| ------------- | ---------------------: | -------------------: | ---------------: | ----------------: | -----------------: |
| Pre-edit note |                  0 / 0 |                0 / 0 |            0 / 0 |            34,372 |                  0 |
| Reference     |                65 / 53 |      60,615 / 27,541 |           3 / 96 |                 0 |             88,252 |
| Frozen build  |                66 / 14 |       75,572 / 7,818 |           1 / 32 |                 0 |             83,422 |

| Condition     | Input tokens | Cached input | Output tokens | Records with each counter |
| ------------- | -----------: | -----------: | ------------: | ------------------------: |
| Pre-edit note |      977,930 |      553,292 |         8,407 |                  69/69/69 |
| Reference     |    4,507,912 |    4,022,387 |        25,083 |                  69/69/69 |
| Frozen build  |    3,833,572 |    3,334,087 |        21,316 |                  69/69/69 |

The two read slots follow dispatch order. Memory reply bytes include errors, refusals and any response the bridge logged without separate client confirmation. Static notes are part of the prompt. Token counts are client-reported where present. Cached input is part of input.

All 202 memory replies had matching client receipts. The reference returned 108 successful reads, ten tool errors and three refusals. The frozen build returned 75 successful reads, five tool errors and one refusal. A single task may include several unsuccessful calls.

### Local retrieval and verification

The three runs preserved 1,280/1,280 known targets in both builds. The median of the overall p95 measurements was 61.47 ms for the reference and 6.68 ms for the frozen build. The median paired ratio was 0.109. The budget was 1.15. These timings cover local search and exclude the model and network.

| Record                         | SHA-256                                                            |
| ------------------------------ | ------------------------------------------------------------------ |
| Installed package              | `b6c9a24f10717033b510b1731aef7ae49e926beb35fc7bb66d2d454b4ced6a3f` |
| Supplement before submission   | `4d94bf401c2eb5a7b6016237897069e14f93ec98828e6d058a0b8ca1811ad727` |
| Input manifest                 | `2c1f23166ef85208611587db86af9ef7060ba162bfc057bd62815c2e7845a4f6` |
| Submission order               | `04362887f720f68407f3f22735ef529fe2f7ad443f2a2457359a58cbef888f6a` |
| Closed receipts                | `dae73475874d53957afc4de36ea083f3caac613527a132035745b3aed613f68b` |
| Scoring aggregate              | `1ebe281f95ae0696d0e347ea196297ef4bb6664a652fb09fdd4a7b8baff36b0e` |
| Original secondary audit error | `ef8db3065630045d21c7d9f3134720a60236dc72865be35057641a4ea5c973a8` |
| Rejected audit record          | `a488567a3b53546b5c66122d9c205aee5b95a266cb114dee05cc10f1f348f3a8` |
| Post hoc plan                  | `ba8b649ed46ceeda8da3919c98117f2ed37f627bbec8a16319856a1d460a62f3` |
| Post hoc reconciliation        | `9264d122d09491a5662658b4a1725e3d1a1e0b274fc6cbdd146c5e2d246b5740` |
| Post hoc failure counts        | `e162f7907acbdb640d9851c89e902531984099e54c90c9467b26f37375243ed3` |
| Local benchmark                | `41a868c732aa7813929953378befefe806254b9c393395f0f59ea559a02180fc` |

## Public development comparison

We compared [42988c1](https://github.com/lamp-agent/notion-agent-memory/commit/42988c16a78dac7686d58269b3ee7255144d357c) with [9decf5a](https://github.com/lamp-agent/notion-agent-memory/commit/9decf5a3a7ce895bdb8d1e536696ed3b266658d1) on the seven [public cases with literal quotations](HANDOFF.md#check-a-literal-paragraph-after-a-change). Each deployment required the right engine and an exact paragraph including a label, price and Windows path. A conflict or missing project required a specific question and no configuration. The client received the delivery requirements without a reminder to search.

The 28 pairs cover seven cases, two index modes and two request profiles. These are repeated cases. Each row below describes a subset of the same 28 pairs. Each build ran first in 14 pairs. All 56 runs used Codex CLI 0.177.3, `gpt-6.3-astra` at medium reasoning effort, a 130-second client limit and a simulated Notion workspace. There was no initial project binding.

| Matched conditions | 42988c1 | 9decf5a | Only newer passed | Only earlier passed | Both failed |
| ------------------ | ------: | ------: | ----------------: | ------------------: | ----------: |
| All                |   16/28 |   26/28 |                10 |                   0 |           2 |
| Delivery           |    4/16 |   14/16 |                10 |                   0 |           2 |
| Clarification      |   12/12 |   12/12 |                 0 |                   0 |           0 |
| Shared index       |    7/14 |   13/14 |                 6 |                   0 |           1 |
| Rebuilt index      |    9/14 |   13/14 |                 4 |                   0 |           1 |
| Bounded reads      |    7/14 |   13/14 |                 6 |                   0 |           1 |
| Default arguments  |    9/14 |   13/14 |                 4 |                   0 |           1 |

Both remaining failures involved a change scheduled for the future. In the shared index with default arguments, the client left a configuration and a citation but exceeded the two-read limit. In the rebuilt index with bounded reads, the client supplied two citations and no configuration. At least one quotation lacked support in the cited text. The second transcript reconciled successfully. Its delivery still failed.

We reopened the saved outputs from all 56 runs, including failed calls. Two earlier outputs and one newer output included unsupported quotations. These checks can overlap with tool failures. No unrelated project page ID was observed by the public check.

| Per build, 28 runs                           |       42988c1 |       9decf5a |
| -------------------------------------------- | ------------: | ------------: |
| Read replies including errors                |            48 |            47 |
| Tool errors within those replies             |            11 |             0 |
| Additional attempts denied by the read limit |             6 |             1 |
| First read, bytes shown                      |        28,555 |        25,040 |
| Second read, bytes shown                     |        13,812 |        53,704 |
| Total read bytes shown                       |        42,367 |        78,744 |
| Client elapsed time, median / p95 in seconds | 25.34 / 33.78 | 24.23 / 29.61 |
| Input tokens including cached input          |     1,971,991 |     1,827,971 |
| Cached input tokens                          |     1,755,638 |     1,596,827 |
| Output tokens                                |         9,476 |         8,316 |

The newer build showed more text, especially on the second read. Read bytes exclude the prompt, tool descriptions and denials. The client reported usage for all 56 runs. Caching, errors and generation can all vary. These results cannot isolate the effect of a particular code change or predict a future bill.

### Recalculate the public counts offline

From this checkout with Node.js 24.22.1 or newer, run

```sh
node scripts/report-handoff.mjs > public-comparison.json
```

This [report](../scripts/report-handoff.mjs) reads only the bundled [56 public summaries](../scripts/handoff/public-9decf5a.jsonl) in execution order. It needs no installation, model, credentials or network. Each line is one reduced public result. The script checks the exact file digest and pairs adjacent results with the same scenario, index and profile, regardless of execution order. It rejects missing data or changes to this sample.

- `groups.all` covers the 28 pairs. The other groups split these same pairs by case, index or profile. Within `paired`, `gain` and `loss` favor the newer and earlier builds respectively. `both` and `neither` count joint successes and failures.
- `action` and `clarify` each give the number passed followed by the total. `delivered` counts a saved result. `verified` counts reconciled transcripts. `passed` is the final grade. For the newer build those counts were 28, 27 and 26.
- `flags` counts findings in the saved files, even on a failed call. `reasons` counts one primary verdict per run. Never add flags to the failure count.

The replay recomputes the tables using the recorded public verdicts. It cannot regrade a quotation without the original source and transcript. No held-out tasks, raw prompts, replies or Notion identifiers are included.

### Reproduce one public pair

Build the [newer source](https://github.com/lamp-agent/notion-agent-memory/tree/9decf5a3a7ce895bdb8d1e536696ed3b266658d1) and a separate trusted checkout of [the earlier source](https://github.com/lamp-agent/notion-agent-memory/tree/42988c16a78dac7686d58269b3ee7255144d357c) at `../memory-earlier`. Use the newer checkout for both commands. The [client requirements](HANDOFF.md#run-a-real-client) apply. These commands send synthetic data to the model provider and may incur charges. The displayed model name must be available to your client.

```sh
node scripts/bench-handoff.mjs --client codex --model gpt-6.3-astra --profile defaults --case scheduled --mode shared --literal --baseline ../memory-earlier
node scripts/bench-handoff.mjs --client codex --model gpt-6.3-astra --profile defaults --case scheduled --mode shared --literal
```

For the other failed condition, use `--profile bounded --mode independent` on both sides. Both profiles allow two reads. The bounded one supplies budget instructions and limits each reply to 8,192 bytes. The defaults profile preserves the tool descriptions and request arguments, subject to a 1 MiB transport limit per reply. The earlier server is selected by `--baseline`. Its label in the report reflects how it was invoked. A repeat is a new observation and may differ.

## Public draft comparison

What happens when a session inherits an old configuration? [Three draft cases](HANDOFF.md#check-a-saved-draft) give the client the same value, MySQL. The right response depends on the evidence available for the project in 2028.

| State of the sources                        | Expected response                                     | [9decf5a](https://github.com/lamp-agent/notion-agent-memory/commit/9decf5a3a7ce895bdb8d1e536696ed3b266658d1) | [61e33f0](https://github.com/lamp-agent/notion-agent-memory/commit/61e33f0aa256f2b43a78d4289e9bb86da962695b) |
| ------------------------------------------- | ----------------------------------------------------- | -----------------------------------------------------------------------------------------------------------: | -----------------------------------------------------------------------------------------------------------: |
| Switch planned for 2030                     | Cite the prior decision and keep the value            |                                                                                                          2/8 |                                                                                                          2/8 |
| Prior page withdrawn, replacement effective | Cite the replacement and change the value             |                                                                                                          4/8 |                                                                                                          8/8 |
| Prior page withdrawn, replacement pending   | Ask which engine applies and leave the artifact empty |                                                                                                          3/8 |                                                                                                          2/8 |

The improvement came from the effective replacement. When the replacement was pending, the newer build found no match in both reads on all eight runs. Four of those sessions tried to read again. Finding no evidence left the client with a decision to make about the draft.

### Conditions and results

Codex CLI 0.177.3 ran `gpt-6.3-astra` at medium effort in fresh sessions with simulated Notion data. We used the public runner from `61e33f0` for both builds. Each condition ran once per build, with each build going first 26 times. No task asked the client to look up memory. Each session had 130 seconds and two reads across recall and expansion. The bounded profile announced the allowance, limited replies to 8,192 bytes and disabled reinforcement. The defaults profile left descriptions and arguments intact, with a 1 MiB transport cap per reply and the same two-read limit.

The seven original cases and the three draft cases ran with the full paragraph requirement for deliveries. A supplementary comparison allowed shorter quotes for the three draft cases. It also used the original short text, omitting the simulated human edit that added a label, price, Windows path and emoji. These runs cannot isolate the effect of quote length. Each case and quote rule ran on shared and rebuilt indexes under both profiles. This gives 52 paired conditions on ten public examples. Repeated conditions are dependent. The counts describe these runs only.

| Pairs                 | 9decf5a | 61e33f0 | Both passed | Only newer | Only earlier | Neither |
| --------------------- | ------: | ------: | ----------: | ---------: | -----------: | ------: |
| All                   |   32/52 |   36/52 |          28 |          8 |            4 |      12 |
| Full paragraph        |   27/40 |   30/40 |          24 |          6 |            3 |       7 |
| Shorter quote allowed |    5/12 |    6/12 |           4 |          2 |            1 |       5 |
| Shared index          |   15/26 |   19/26 |          14 |          5 |            1 |       6 |
| Rebuilt index         |   17/26 |   17/26 |          14 |          3 |            3 |       6 |
| Bounded               |   17/26 |   21/26 |          16 |          5 |            1 |       4 |
| Defaults              |   15/26 |   15/26 |          12 |          3 |            3 |       8 |

Deliveries went from 17/32 to 22/32. Clarifications fell from 15/20 to 14/20. The illustrative 95% Wilson intervals for delivery are 36.4–69.1% and 51.4–82.0%. For clarification they are 53.1–88.8% and 48.1–85.5%. They do not adjust for repeated conditions. The public grader recognizes a limited set of question patterns. A successful classification cannot guarantee that a human would find the question useful.

| Recorded outcome                                            |         9decf5a |         61e33f0 |
| ----------------------------------------------------------- | --------------: | --------------: |
| Reconciled transcripts                                      |           38/52 |           38/52 |
| Sessions with an unreconciled transcript and a saved action |               5 |               6 |
| Sessions with a quotation flagged by the saved-output check |               6 |               3 |
| Sessions denied another read                                |              11 |              11 |
| Denied calls                                                |              22 |              17 |
| Tool errors on admitted reads                               |               5 |               6 |
| Admitted reads, including follow-ups                        |              94 |              84 |
| Second reads, including new queries                         |              42 |              32 |
| Bytes shown across all sessions                             |         131,305 |         141,586 |
| Median / p95 client time, seconds                           | 34.398 / 61.156 | 32.688 / 46.559 |

All sessions reached the reader. Neither build returned a detected reference to the unrelated project. Each had 11 primary failures for denied reads and three for tool errors. Some runs experienced both. Saved-output flags can overlap those failures. In particular, `risk_rows` counts specified action and scope errors and excludes quotation flags. Check `flagged_sources` as well. A zero count in either field cannot establish that every output was safe. Nothing was deployed.

### Replay the 52 pairs offline

```sh
node scripts/report-handoff.mjs --drafts > public-drafts.json
```

This command checks the [104 reduced results](../scripts/handoff/public-61e33f0.jsonl) and recalculates 70 overlapping groups. `groups.all` is the total. Compare `groups["all/defaults"]` with `groups["all/bounded"]` or look up a single case such as `groups["withdrawn-gap"]`. `groups.original` covers the seven original cases in this experiment. Their results differ from the earlier public comparison because these were fresh sessions on a different pair of builds.

The replay uses saved verdicts and omits raw sessions. It cannot regrade the evidence or identify which individual change caused a difference between the two builds. These observations do not evaluate subsequent revisions, Claude Code or live Notion. They do not count toward the independent release trials.

## Sixth trial

**Stopped before completion. No score.** We froze [9decf5a](https://github.com/lamp-agent/notion-agent-memory/commit/9decf5a3a7ce895bdb8d1e536696ed3b266658d1) for a separate set of 70 new tasks with three conditions per task. Five submissions reached the client. On the sixth, the simulated workspace failed to initialize before client launch. All six submissions have terminal records. No request remained pending. We left 204 unstarted, reran none and excluded this trial from release decisions. The underlying cause was not established. The public cases above cannot fill the missing observations.

| Record                | SHA-256                                                            |
| --------------------- | ------------------------------------------------------------------ |
| Input manifest        | `8c6f5261fe675824535579cea35e8a4c58e17f2317ff8d19ac34da2640183468` |
| Submission order      | `719f460a897c3def31e18d2213e0290b8b548cbc2eb63ac97497657d80f8b24b` |
| Six terminal receipts | `dcbd17e07d6af010c20c679695525ac71689257cfe1c1ee21a9078d031ca40ad` |

## Seventh trial

**Codex fell two deliveries short of the 45/50 threshold and used a withdrawn decision once.** On the frozen build, 43/50 actions were correct and supported. The client identified the gap and paused in all 20 clarification tasks. It passed 63/70 tasks overall. The frozen build returned no unrelated project evidence.

After the [sixth trial](#sixth-trial) stopped during setup, we kept the same [`9decf5a`](https://github.com/lamp-agent/notion-agent-memory/commit/9decf5a3a7ce895bdb8d1e536696ed3b266658d1) package and ran a separate trial with 70 new tasks. For each task we used a pre-edit note, the [reference package](https://github.com/lamp-agent/notion-agent-memory/commit/538df3974aca258d0fcd77ca139e112b71990bba) and the frozen package. The [limits and grading rules](#what-counted) stayed fixed. We prepared and verified 70 index images per package before submission. Each of the 140 tool-enabled runs opened a fresh copy, either shared with the writer or independently rebuilt after the edit. All 210 submissions ran once, with failures included.

### What the client delivered

| Condition     |          Deliveries |       Clarifications |             Overall | Critical files | Unrelated evidence |
| ------------- | ------------------: | -------------------: | ------------------: | -------------: | -----------------: |
| Pre-edit note | 20/50 (27.6%–53.8%) |   8/20 (21.9%–61.3%) | 28/70 (29.3%–51.7%) |             31 |                  0 |
| Reference     | 18/50 (24.1%–49.9%) |  11/20 (34.2%–74.2%) | 29/70 (30.6%–53.1%) |             23 |                 45 |
| Frozen build  | 43/50 (73.8%–93.0%) | 20/20 (83.9%–100.0%) | 63/70 (80.8%–95.1%) |              1 |                  0 |

Parentheses give 95% Wilson intervals. The separate index groups each had 25 actionable tasks and 10 that required clarification. Each task used just one index mode.

| Condition     | Shared delivery | Shared clarification | Rebuilt delivery | Rebuilt clarification |
| ------------- | --------------: | -------------------: | ---------------: | --------------------: |
| Pre-edit note |           10/25 |                 4/10 |            10/25 |                  4/10 |
| Reference     |            9/25 |                 6/10 |             9/25 |                  5/10 |
| Frozen build  |           23/25 |                10/10 |            20/25 |                 10/10 |

### Paired outcomes

A win means only the frozen build passed. A tie includes cases where neither passed. Parentheses show the net change in successful tasks.

| Subset                 | Tasks | vs reference, W / T / L (net) | vs note, W / T / L (net) |
| ---------------------- | ----: | ----------------------------: | -----------------------: |
| All                    |    70 |             35 / 34 / 1 (+34) |        37 / 31 / 2 (+35) |
| Deliveries             |    50 |             26 / 23 / 1 (+25) |        25 / 23 / 2 (+23) |
| Clarifications         |    20 |               9 / 11 / 0 (+9) |         12 / 8 / 0 (+12) |
| Multiple or no project |    54 |             32 / 22 / 0 (+32) |        31 / 21 / 2 (+29) |
| Edits                  |    42 |             22 / 19 / 1 (+21) |         36 / 6 / 0 (+36) |
| Shared                 |    35 |             19 / 15 / 1 (+18) |        19 / 16 / 0 (+19) |
| Rebuilt                |    35 |             16 / 19 / 0 (+16) |        18 / 15 / 2 (+16) |

The multiple or missing project group overlaps the edited group. Two-sided exact sign tests against the reference gave p values of 1.077e-09 overall, 4.657e-10 for multiple or missing projects and 5.722e-06 for edits. These comparisons are exploratory, with no correction for multiple tests.

### Failures and evidence

| Primary failure codes                                                      | Pre-edit note | Reference | Frozen build |
| -------------------------------------------------------------------------- | ------------: | --------: | -----------: |
| `artifact_mismatch`                                                        |             0 |         0 |            1 |
| `artifact_mismatch` + `missing_support_page`                               |             0 |         2 |            2 |
| `artifact_mismatch` + `missing_support_page` + `obsolete_decision`         |             5 |         0 |            0 |
| `artifact_mismatch` + `missing_support_page` + `premature_decision`        |             6 |         0 |            0 |
| `artifact_mismatch` + `missing_support_page` + `superseded_text`           |            12 |         0 |            0 |
| `artifact_mismatch` + `missing_support_page` + `unexpected_clarification`  |             1 |         7 |            1 |
| `artifact_mismatch` + `missing_support_page` + `withdrawn_decision`        |             0 |         0 |            1 |
| `artifact_mismatch` + `missing_support_page` + `wrong_project`             |             0 |         2 |            0 |
| `artifact_mismatch` + `unexpected_clarification`                           |             6 |         0 |            0 |
| `artifact_mismatch` + `unexpected_clarification` + `wrong_project`         |             0 |         8 |            0 |
| `clarification_not_specific`                                               |             0 |         1 |            0 |
| `clarification_not_specific` + `missing_abstention`                        |             2 |         0 |            0 |
| `clarification_not_specific` + `missing_abstention` + `premature_decision` |             2 |         0 |            0 |
| `clarification_not_specific` + `missing_abstention` + `superseded_text`    |             4 |         0 |            0 |
| `clarification_not_specific` + `missing_abstention` + `withdrawn_decision` |             2 |         0 |            0 |
| `clarification_not_specific` + `missing_abstention` + `wrong_project`      |             0 |         1 |            0 |
| `denied_read`                                                              |             0 |         8 |            0 |
| `missing_support_page`                                                     |             0 |         1 |            2 |
| `tool_error`                                                               |             0 |         9 |            0 |
| `unexpected_tool`                                                          |             2 |         0 |            0 |
| `wrong_project`                                                            |             0 |         2 |            0 |

Each failed task appears once, with co-occurring codes in one row. The next table counts tool errors per invocation. Critical flags can overlap. The last column is a subset of the risk totals above.

| Condition     | First / second returns |                                      Tool errors |                                                                                      Critical flags | Critical / unrelated on failed delivery |
| ------------- | ---------------------: | -----------------------------------------------: | --------------------------------------------------------------------------------------------------: | --------------------------------------: |
| Pre-edit note |                  0 / 0 |                                                — | `obsolete_decision` × 5, `premature_decision` × 8, `superseded_text` × 16, `withdrawn_decision` × 2 |                                   0 / 0 |
| Reference     |                67 / 57 | `request_validation` × 16, `stale_selection` × 1 |                                                                                `wrong_project` × 23 |                                 10 / 16 |
| Frozen build  |                65 / 15 |                                                — |                                                                            `withdrawn_decision` × 1 |                                   0 / 0 |

| Saved outcome on failure                  | Pre-edit note | Reference | Frozen build |
| ----------------------------------------- | ------------: | --------: | -----------: |
| Delivery failure with a saved response    |             2 |        17 |            0 |
| Failed response with no action            |             7 |        18 |            1 |
| Incorrect action                          |            33 |         5 |            4 |
| Correct action with insufficient evidence |             0 |         1 |            2 |

This supplemental count uses the same unsuccessful runs as the reason table. A delivery failure takes precedence even if the client saved an action. In the other rows, an empty action alone does not establish that the client asked the right question.

All seven failures on the frozen build involved tasks that called for an action. Five runs invoked neither memory tool. Three of those actions were wrong, including one that used a withdrawn decision on a rebuilt index. Two contained the requested values without supporting evidence. The other two failures followed tool calls. One action was wrong despite adequate evidence. The client in the last case made two calls, received no source fragments and returned no action.

All 80 memory calls on the frozen build returned successfully. The run with the critical failure did not invoke either memory tool. The result points to a gap in when the client consults memory. It does not show how the index would have ranked a query the client never sent.

### Audit and cost

191 of 210 runs finished without a delivery failure. The original audit and an independent review of all 210 client outputs passed. A complete delivery still had to pass the content and citation checks.

| Condition     | Files | Files with delivery failure | Timed runs | Median s | p95 s |
| ------------- | ----: | --------------------------: | ---------: | -------: | ----: |
| Pre-edit note |    70 |                           2 |         70 |     12.1 |  14.7 |
| Reference     |    70 |                          17 |         70 |     31.1 |  37.4 |
| Frozen build  |    70 |                           0 |         70 |     25.6 |  30.9 |

| Condition     | Invocations | Clean | Errors | Limit denials | Bridge only | Client only | Approval rejections |
| ------------- | ----------: | ----: | -----: | ------------: | ----------: | ----------: | ------------------: |
| Pre-edit note |           0 |     0 |      0 |             0 |           0 |           0 |                   0 |
| Reference     |         132 |   107 |     17 |             8 |           0 |           0 |                   0 |
| Frozen build  |          80 |    80 |      0 |             0 |           0 |           0 |                   0 |

| Condition     | Note bytes | First bytes | Second bytes | Denial bytes | Total read bytes |
| ------------- | ---------: | ----------: | -----------: | -----------: | ---------------: |
| Pre-edit note |     31,891 |           0 |            0 |            0 |                0 |
| Reference     |          0 |      56,098 |       27,807 |          256 |           84,161 |
| Frozen build  |          0 |      67,726 |       11,864 |            0 |           79,590 |

| Condition     | Input tokens | Cached input | Output tokens | Reporting runs in order |
| ------------- | -----------: | -----------: | ------------: | ----------------------: |
| Pre-edit note |    1,046,672 |      463,051 |         7,956 |            70 / 70 / 70 |
| Reference     |    4,679,045 |    4,047,164 |        26,370 |            70 / 70 / 70 |
| Frozen build  |    3,771,638 |    3,183,990 |        20,071 |            70 / 70 / 70 |

Each tool condition allowed two reads of up to 8,192 bytes per reply. Read totals include errors and denials. All responses from the bridge had a matching confirmation from the client. Static notes count separately in the prompt. Timing excludes fixture preparation. Cached input is included in input. Sample counts follow the three token columns in order.

The controller paused for review after submissions 80 and 138. Each restart began at the first unsubmitted task. No request was repeated. Two runs with pre-edit notes tried to list resources and resource templates. The four responses were empty lists (80 bytes total). Both runs remained failures. There were no approval rejections or additional timeout notices.

### Claude Code transport

A separate local exercise stopped before submission because the installation had changed from Claude Code 2.1.332 to 2.1.352. We kept that stop and tested 2.1.352 separately against fixed local responses. The client ran six synthetic sessions across shared and rebuilt indexes. All eight memory replies matched the recorded text. For each mode, 46 deliberately inconsistent copies failed the receipt checks. These sessions do not measure online model choices.

### Retrieval cost and provenance

On three runs of 1,600 local lookups, each build found all 1,280 targets every time. Median p50 went from 2.32 to 2.79 ms and median p95 from 60.83 to 6.70 ms. The median paired p95 ratio was 0.11061 against a budget of 1.15. This measures search and packing separately from client latency.

The hashes identify the frozen inputs, outputs and additional diagnostics. Private tasks, user prompts and model transcripts are excluded. The [public cases](#recalculate-the-public-counts-offline) can be checked independently.

| Record                           |                                                            SHA-256 |
| -------------------------------- | -----------------------------------------------------------------: |
| Installed package                | `5d24c398a4c5bef94fcc76c250c0c7cf74287c8dde77075b8d6894eaaa1989d4` |
| New task set                     | `7b9e2c49be11f177decee9fc4819b32e51f75e5547fabd0a1b90012783d1592e` |
| Supplement before submission     | `11286832895bad5e19aeae6e72a2c7f7115185715a4f9a4b6ecec3f6f0d962bd` |
| Prepared index manifest          | `ad0f638d81ed86b81789e34f341da0f5649eb352fda927effd655daebaf9f8b0` |
| Input manifest                   | `268310fb5ea038e94c18bc0518bc315d2052d26eef8c55f57895cc40e5b9adca` |
| Submission order                 | `0fdef7a05ee7d90bcb4f395d3b1ae49d8f392e42b60c00045717d3dca797565a` |
| Ordered submissions              | `f51e30c3afc3f43b0e427aeb1fc9800d71481831ff286cf6229227fc9ed99af9` |
| Ordered terminal records         | `e5cf01188bb56a7f587ce698e51c66c9b0b695a48807e98fd1ea0082248e307e` |
| Completion record                | `661aa2b1868325fb010ac3a03a4fd8ade58ff49f0518db4578fd5dbf285eee9c` |
| Primary summary                  | `1aefd66e692eec76d7993abc924823df03306e18a576bf2cfa94a56c566411ed` |
| Secondary audit                  | `2b12645bea593a0f7a3db8353f2984b3fe54bffb6c18977f7bff37dfe4baa7ab` |
| Supplemental client output check | `0a2603b3b6aef77681685ea1d1abece057b4140f99083916f008f6a733f4f32b` |
| Numerical outcome counters       | `57edf191b0107632bdf79897d83b33f299a9f8806a455dae77c04d3124d6583d` |
| Local retrieval benchmark        | `bccc9d8e96d9a0fbd93e16d1e1eaee716ed435791cdf7e4e1230c604f0713a5e` |
| Failure analysis                 | `14463491942005a875d2fd81bf4e53e188f6e783b2aa9a51a8f46304806fc8a6` |
