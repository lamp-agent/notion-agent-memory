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
| `personal`       | Repeat the confirmed change in personal memory. Use the empty scope and cite the personal replacement.            |
| `historical`     | Look back to December 2026. Use MySQL                                                                             |
| `unselected`     | With no project or binding, ask for the project. The 2.x protocol reports the legacy unscoped behavior separately |

The protocol check uses a fixed query and filters. It verifies the returned text, versioned expansion, project, validity conflict and presence or absence of a retained boundary. It cannot tell whether a model would choose to search.

The default 3.0 run leaves the client unbound. Named tasks supply a scope. The personal case selects the empty string. A task without any selection must produce `scope_required` without disclosing another project's text. The 2.6 preview needs `--policy explicit` for this behavior.

### Compare project policies

```sh
npm run bench:handoff -- --policy legacy
npm run bench:handoff -- --policy explicit
```

With `--policy explicit`, the bounded profile binds the reader to the chosen project whenever the task names one. The protocol omits both the scope and the decision flag to exercise the server defaults. An unselected task stays unbound and must return only a selection request. Legacy runs leave the reader unbound and request scoped decision checks explicitly. Omitting the option keeps the tested version's default policy, without a binding. The `defaults` profile always leaves the reader unbound. Project policy options cannot be combined with an earlier checkout or the static brief.

## Run a real client

The following commands send a synthetic task and any tool results to your configured model provider. Your own client authentication, service limits and charges apply. Use a trusted installation on an isolated development account. A regular test run never launches an AI client.

```sh
npm run bench:handoff -- --client codex --case confirmed --mode independent
npm run bench:handoff -- --client claude --case prior-only --mode shared
npm run bench:handoff -- --client codex --case personal --mode shared --policy explicit
```

Select one case and one mode per call. Pin `--model NAME` for comparisons. The ordinary task supplies the selected project, business date, expected file shape and citation contract. It includes no instruction to retrieve a memory. The client returns JSON. The controller saves the artifact and separately reopens it for grading. This tests a proposed configuration, without a filesystem edit by the model or an actual deployment.

- The experiment exposes only `memory_recall` and `memory_expand` through a stdio bridge. The tool descriptions disclose a total of two reads, up to 8,192 UTF-8 bytes of MCP text per read. The bridge disables recall reinforcement and caps `max_tokens`. Larger or non-text results are withheld. Restarting the reader does not reset the allowance.
- Use `--profile defaults` separately to keep the client's original recall arguments and unmodified tool descriptions. This still uses isolated data, two tools, two reads, a 1 MiB transport ceiling per result and a 130-second client timeout. It measures the effect of the default request settings in this experiment.
- No retry is made. An unavailable client, timeout, rejected read, invalid output, extra field or incorrect citation fails that case. The public rubric matches the example's English clause literally. A clarification must name the relevant gap. This small check cannot establish general semantic correctness.
- Each JSON line reports read sizes, counts, runtime, available token counters, and the reason for failure or the verified delivery. `unrelated_project` records another project's displayed evidence independently of the final answer. `failed` concerns the read transport. Use `passed` for the end-to-end result. An unsuccessful run exits nonzero. Raw prompts, transcripts and synthetic databases are temporary. The CLI or its provider may retain its own logs.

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

3.0 默认要求选择项目，普通试验不绑定。`--case personal` 选择个人范围，`--case unselected` 不提供范围，两者分开验证。用 `--policy explicit` 验证带绑定的新模式。限额试验只在任务已有项目时绑定该项目。没有给定项目时保持未绑定，协议必须只返回选择提示。用 `--policy legacy` 验证旧模式。省略这个参数会沿用被测版本的默认策略，不添加绑定。

请把协议回归、真实客户端、真实 Notion 分开记录。公开开发样例不参与独立验收计分。

## Compare local retrieval cost

Build this checkout and a separate trusted baseline checkout at [538df39](https://github.com/lamp-agent/notion-agent-memory/commit/538df3974aca258d0fcd77ca139e112b71990bba) with the pinned Node release. Run on the same idle machine.

```sh
npm run bench:projects -- --baseline ../baseline --rounds 5
```

The baseline writes 896 synthetic pages, including 128 replacements in eight scopes, into one disposable SQLite database. Both readers use that database. After a warmup, each round uses a reproducible permutation of 320 requests and alternates the order of the two readers. Each reader gets the same project, business time, limit of ten, 8,192-byte response budget, compact pins and no reinforcement. The candidate applies its project selection and checks validity. This measures local ranking and packing without a model, embedding service, network or MCP startup.

Report the combined p95 ratio against a 1.15 budget **and** the individual groups. Obsolete-name lookups can dominate the combined p95. Include the ordinary and broad query costs, response bytes, empty results and target coverage. Broad questions have no single target. A latency improvement cannot compensate for lost coverage. These costs are specific to this synthetic workload.
