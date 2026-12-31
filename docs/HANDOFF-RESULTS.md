# Four Codex handoff trials on simulated Notion data

**The [fourth build](#fourth-trial) failed the citation requirement.** It achieved 46/50 deliveries and 19/20 clarifications, with one critical error. The [third build](#third-trial) missed the clarification threshold. Both later trials failed their original audits. Their results are exploratory. The [first](#first-trial) and [second](#second-trial-with-new-tasks) builds each achieved 48/50 deliveries and 19/20 clarifications.

Each trial used 70 fresh synthetic tasks and its own frozen package. Compare conditions within a trial. Differences between trials also reflect different tasks. An online Claude Code model evaluation and live Notion verification remain open. A local client transport check does not score model behavior. These trials cannot establish cross-client reliability or a state-of-the-art result. Later code changes need separate evidence.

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
