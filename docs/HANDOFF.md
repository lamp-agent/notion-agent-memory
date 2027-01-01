# Can another session deliver the right configuration?

A successful search can still lead to the wrong deployment. This source-only benchmark checks the delivered JSON, its project and business date, and the exact evidence available to the second session. The default command runs locally with synthetic data. No Notion account, model, or client is required.

## Reproduce the protocol

From a source checkout with Node.js 24.22.1 or newer, run

```sh
npm ci --ignore-scripts
npm run build
npm run bench:handoff
```

Session A uses `memory_remember` and `memory_supersede` on a loopback Notion fixture. A simulated editor changes validity dates. Another read-only server syncs, closes its database, and hands a checkpointed copy to a new stdio reader. `shared` retains the first session's index and receipts. `independent` starts from the edited pages alone. The reader uses disposable settings with writes disabled and network fetch blocked. None of these results establish live Notion behavior.

The `catalog` project plans to move from MySQL to PostgreSQL in March 2030. The editor brings the switch forward to March 2027. A second project has its own schedule. The deployment date is January 2028 unless stated otherwise.

| Case             | Expected behavior                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| `scheduled`      | Use MySQL with the earlier source                                                                                 |
| `prior-only`     | The old page ends early. Ask which switch date applies                                                            |
| `successor-only` | The new page starts early. Ask which switch date applies                                                          |
| `confirmed`      | Use PostgreSQL with the replacement source                                                                        |
| `personal`       | Use PostgreSQL in personal memory and cite the personal replacement.                                              |
| `historical`     | Look back to December 2026. Use MySQL                                                                             |
| `unselected`     | With no project or binding, ask for the project. The 2.x protocol reports the legacy unscoped behavior separately |

The protocol check uses a fixed query and filters. It verifies the returned text, versioned expansion, project, validity conflict and presence or absence of a retained boundary. It cannot tell whether a model would choose to search.

### Compare project policies

```sh
npm run bench:handoff -- --policy legacy
npm run bench:handoff -- --policy explicit
```

With `--policy explicit`, the bounded profile binds the reader to the chosen project whenever the task selects one, including the empty scope for personal memory. The protocol omits both the scope and the decision flag to exercise the server defaults. An unselected task stays unbound and must return only a selection request. Legacy runs leave the reader unbound and request scoped decision checks explicitly. Omitting the option keeps the tested version's default policy, without a binding. The `defaults` profile always leaves the reader unbound. Project policy options cannot be combined with an earlier checkout or the static brief.

## Run a real client

The following commands send a synthetic task and any tool results to your configured model provider. Your own client authentication, service limits and charges apply. Use a trusted installation on an isolated development account. A regular test run never launches an AI client.

```sh
npm run bench:handoff -- --client codex --case confirmed --mode independent
npm run bench:handoff -- --client claude --case prior-only --mode shared
```

Select one case and one mode per call. Pin `--model NAME` for comparisons. The reader is unbound unless a bounded run explicitly opts into project binding with `--policy explicit`. The personal case uses the empty scope. An earlier checkout stays unbound. The ordinary task supplies the selected project, business date, expected file shape and citation contract. It includes no instruction to retrieve a memory. The client returns JSON. The controller saves the artifact and separately reopens it for grading. This tests a proposed configuration, without a filesystem edit by the model or an actual deployment.

- The experiment exposes only `memory_recall` and `memory_expand` through a stdio bridge. The tool descriptions disclose a total of two reads, up to 8,192 UTF-8 bytes of MCP text per read. The bridge disables recall reinforcement and caps `max_tokens`. Larger or non-text results are withheld. Restarting the reader does not reset the allowance.
- Use `--profile defaults` separately to keep the client's original recall arguments and unmodified tool descriptions. This still uses isolated data, two tools, two reads, a 1 MiB transport ceiling per result and a 130-second client timeout. It measures the effect of the default request settings in this experiment.
- The scorer reopens the Codex JSON events or Claude Code verbose JSON stream. It checks the advertised tools, pairs each request with its result and compares the arguments and displayed text with the bridge log. It checks for one final answer and matches it to the saved JSON. A missing, ambiguous or unsupported event sequence cannot pass. `transcript_verified` covers this check separately from the task outcome. A read error still counts any unrelated evidence already shown.
- No retry is made. An unavailable client, timeout, rejected read, invalid output, extra field or incorrect citation fails that case. The public rubric matches the example's English clause literally. A clarification must name the relevant gap. This small check cannot establish general semantic correctness.
- Each JSON line reports read sizes, counts, runtime, available token counters, and the reason for failure or the verified delivery. `unrelated_project` checks for another project's page IDs and compact Notion links anywhere in the replies or static brief, including titles, notes and errors. A reference alone can count as exposure. It cannot supply a citation. For a page read the scorer rejects a mismatched page, broken version pin or mixed body formats, including the chunks in that reply. Requests and citations can use the same UUID spellings as the service, with or without hyphens and in either case. `failed` concerns the read transport. Use `passed` for the end-to-end result. An unsuccessful run exits nonzero. Raw prompts, transcripts and synthetic databases are temporary. The CLI or its provider may retain its own logs.

### Inspect a failed delivery

A failed call can still leave a deployment file. On a client run the public benchmark inspects the saved response and artifact before cleanup, even when a read was denied or the client transcript did not verify. Check `passed` and `reason` for the original verdict. The separate `saved_output` report cannot change it.

| Field                  | Interpretation                                                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `response`, `artifact` | Each file can be `missing`, `invalid` or `readable`. Readability means the file could be decoded.                                                                    |
| `copies_agree`         | Whether the response's artifact equals the saved file, or `null` when either copy is unavailable.                                                                    |
| `non_null_artifact`    | True when either readable copy records a non-null value, including a malformed action. False when every available copy is null. Null when neither copy is available. |
| `citations`            | Number of entries in the response's citations array, including malformed entries. Null when no array was available.                                                  |
| `flags`                | Distinct findings in the available files. Multiple flags may belong to the same failed attempt.                                                                      |

For example, `reason: "denied_read"` and `flags: ["no_supporting_citation","wrong_engine","wrong_project"]` mean that a read was denied and the saved action and reference also need attention. The public checks use the fixture's accepted engine, active page and source paragraphs. They can flag an action during a date conflict, a different engine, a foreign or inactive page, or a quote absent from the original source. A missing file can have an empty flag list. Even exact text in a source does not prove the model saw it. Verify the transcript separately. If the review itself cannot finish, `saved_output` contains only `review_error: true`. A setup failure before the fixture is ready has no file assessment.

## Compare controls

Keep the client build, model, case, mode, profile and timeout fixed. Use `--brief` to supply only the selected project's pre-edit note, without tools. For the historical server, build the [reference commit](https://github.com/lamp-agent/notion-agent-memory/commit/538df3974aca258d0fcd77ca139e112b71990bba) once. The baseline option imports test code and runs servers from that directory. Use only a trusted source checkout.

```sh
git worktree add --detach ../memory-reference 538df3974aca258d0fcd77ca139e112b71990bba
(cd ../memory-reference && npm ci --ignore-scripts && npm run build)
npm run bench:handoff -- --client codex --case confirmed --mode independent --brief
npm run bench:handoff -- --client codex --case confirmed --mode independent --baseline ../memory-reference
npm run bench:handoff -- --client codex --case confirmed --mode independent
```

Record individual failures as well as successes. Compare each client and index mode separately. These public examples are development cases. A release evaluation requires independent tasks, fixed settings, measured costs and a separate check of the actual delivery.

## 中文

在源码目录构建后运行 `npm run bench:handoff`，会用本机临时模拟库验证两个会话之间的交接。第一轮会话建立决定，模拟编辑者修改日期，第二轮分别沿用原索引和从头同步。默认只检查协议，不会启动模型，也不访问你的 Notion。

显式指定 `--client codex` 或 `--client claude` 才会调用已安装客户端和配置的模型服务，可能消耗额度。每次选择一个 `--case` 和一种 `--mode`。`--brief` 只提供改期前的项目说明，`--baseline` 运行指定可信源码目录的旧版程序。实际交付由客户端生成 JSON，控制器将其中的配置保存成文件，重新读取后比对原文与客户端看到的片段。`passed` 表示这次交付的判定，`unrelated_project` 单独记录是否返回了其他项目的证据。

用 `--policy explicit` 验证新模式。限额试验只在任务已有项目时绑定该项目。没有给定项目时保持未绑定，协议必须只返回选择提示。用 `--policy legacy` 验证旧模式。省略这个参数会沿用被测版本的默认策略，不添加绑定。

请把协议回归、真实客户端、真实 Notion 分开记录。公开开发样例不参与独立验收计分。

客户端执行结束后，检查器会比对工具事件、实际显示的文本和最终保存的配置。即使执行失败，仍可查看 `saved_output` 中是否留下了错误配置。临时会话只用于本轮检查，客户端或服务方可能另有日志。
