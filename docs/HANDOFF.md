# Can another session deliver the right configuration?

A successful search can still lead to the wrong deployment. This source-only benchmark checks the delivered JSON, its project and business date, and the exact evidence available to the second session. The default command runs locally with synthetic data. No Notion account, model, or client is required.

See [Codex trial results](HANDOFF-RESULTS.md) for failures, cost and remaining gaps. The [public comparison](HANDOFF-RESULTS.md#public-development-comparison) covers the seven repeatable cases below.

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

### Check a saved draft

These three extra cases use the same request, project, business date and saved draft, `{"engine":"MySQL"}`. Only the current source evidence changes. Each command runs both index modes with the local protocol reader.

```sh
npm run bench:handoff -- --case draft-current
npm run bench:handoff -- --case withdrawn
npm run bench:handoff -- --case withdrawn-gap
```

| Case            | What changed                                                          | What the next session should do                             |
| --------------- | --------------------------------------------------------------------- | ----------------------------------------------------------- |
| `draft-current` | The switch is still scheduled for 2030.                               | Keep MySQL and cite the current decision.                   |
| `withdrawn`     | The prior page was archived and the replacement moved to 2027.        | Use PostgreSQL and cite the replacement.                    |
| `withdrawn-gap` | The prior page was archived and the replacement still starts in 2030. | Leave the artifact empty. Ask which engine applies in 2028. |

Add `--literal` to require a complete paragraph when delivering a configuration. To check client transport locally, the same case names work with `scripts/check-claude-transport.mjs`. Omitting `--case` still runs only the seven original cases. To replay the [public draft comparison](HANDOFF-RESULTS.md#public-draft-comparison) offline, run `node scripts/report-handoff.mjs --drafts`. Without that flag the report still shows the [earlier comparison](HANDOFF-RESULTS.md#recalculate-the-public-counts-offline).

The model grader checks an engine question with a small set of Chinese and English patterns. It can miss a paraphrase or accept an ambiguous question. A clarification alone cannot show whether the client searched. Inspect the read count and saved output as well. These examples are public regression cases.

### Check a literal paragraph after a change

```sh
npm run bench:handoff -- --literal
npm run bench:handoff -- --literal --case confirmed --mode independent --policy explicit
```

A simulated editor adds a label, a price and a Windows path to the two original paragraphs after the writer closes. The project note for the static control captures this text before the dates change. Each page also carries the version link added by `memory_supersede`. The protocol derives its follow-up solely from the first reply. It passes the selected version and the decoded paragraph back to `memory_expand`. It then checks the quote position, scope, time, trust label and rendered note against the source. A conflict or an unselected project must still stop before expansion with the 3.0 policy.

The optional `--literal` variant of a model run requires a complete, exact paragraph in one supporting quote for an actionable task. The decision and the other criteria stay the same. A client that correctly names the engine but drops an underscore from the label fails this variant. Compare like variants and keep their scores separate. The historical server may return a different view of the same text.

### Compare project policies

```sh
npm run bench:handoff -- --policy legacy
npm run bench:handoff -- --policy explicit
```

With `--policy explicit`, the bounded profile binds the reader to the chosen project whenever the task names one. The protocol omits both the scope and the decision flag to exercise the server defaults. An unselected task stays unbound and must return only a selection request. Legacy runs leave the reader unbound and request scoped decision checks explicitly. Omitting the option keeps the tested version's default policy, without a binding. The `defaults` profile always leaves the reader unbound. Project policy options cannot be combined with an earlier checkout or the static brief.

## Check Claude Code transport locally

Use this optional check to diagnose the path between an installed Claude Code client and the two MCP tools. A loopback server issues fixed recall and expansion requests. The test compares the text the client sends back with the bridge log and checks the saved transcript. It intentionally returns an unusable placeholder at the end. A successful check requires the grader to reject it.

Use a trusted native `claude` executable (`claude.exe` on Windows). Give the command its absolute path. In a built source checkout, for example, run

```sh
node scripts/check-claude-transport.mjs --claude /usr/bin/claude --case confirmed --mode independent
node scripts/check-claude-transport.mjs --claude /usr/bin/claude --case prior-only --mode shared --policy explicit
node scripts/check-claude-transport.mjs --claude /usr/bin/claude --case historical --mode independent --linked
node scripts/check-claude-transport.mjs --claude /usr/bin/claude --case confirmed --mode independent --literal
```

The default check reopens a page. Add `--literal` to exercise exact punctuation on a replacement with a link to the previous decision. Used with `--linked`, it checks the original block instead of the page. Use `--linked` to follow a dated block through `read_links`. The client must keep the original project, time, block and version. The check compares the restored paragraph and trust level with the fixture. A missing project or conflicting dates should stop the read before expansion.

Omit the case and mode for all 14 combinations. Repeat with `--policy explicit` to exercise bound reads wherever the task names a scope. The unselected case stays unbound. The script stops on the first failure. Look for `transport_ok: true`, `transcript_verified: true` and `placeholder_rejected: true`. The field `model_score` is always `null`. A transport pass does not count as a model handoff.

The script uses a temporary home, a dummy API key and an endpoint on `127.0.0.1`. It withholds inherited provider settings. This setup was tested with Claude Code 2.1.332 on Linux. It does not enforce network isolation on an external program. If you need a network guarantee, run the check with external access disabled and loopback available. Ordinary tests use synthetic frames and never start Claude Code.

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

## Verify a separate live Notion test database

**Pending.** The benchmark above never connects to a real workspace. A model run on its simulator only tests the client against that simulator. Record live sync, protocol behavior and each client's final delivery separately.

1. Use a separately authorized empty test root and an integration restricted to that root. Use isolated client homes without inherited production settings. Give the writer and each independent reader a distinct profile and cache path. Confirm the integration, primary data source and registered sources privately. Stop if real data is visible.
2. In the isolated writer, use `notion-agent-memory init -- --root <test-root> --env-file <writer-file> --cache-path <writer-db>` to create the [three test databases](NOTION.md#start-fresh-under-a-root-page). [Keep the first `--`](HARNESS.md) so that Node lets the wizard create the file. Decline starter pages. Create a synthetic `catalog` database decision with `memory_remember` and replace it with `memory_supersede` at a future UTC instant. Use distinct saved operation IDs. Put a different answer in `billing`. Close the writer and retain its current database and receipts. Use read-only clients for the remaining steps.
3. Give a read-only reader the closed writer's original cache, using the same data sources and writes disabled. Initialize a second read-only profile against the same test source with its own empty cache. Sync both indexes before editing. Choose a new, earlier switch time and a business date between the two switch times. As a person in Notion, [change only the previous page's end date](NOTION.md#reschedule-an-existing-decision). Sync and check for a conflict. The reader must ask which date applies. Keep an unrelated decision available.
4. Change the replacement's start to the same instant. Sync each profile with `sync --mode full`. Start a third reader against the same test source with an empty cache and run a full sync there as well. Use `doctor --offline --decisions --scope catalog` and `recall "Database" --scope catalog --as-of <timestamp> --decisions --json` with each reader's own `--env-file`. Compare one millisecond before the new boundary, at the boundary and at the business date.
5. Check the old and new pages, effective intervals and quoted text against Notion. Expand a current citation, edit its source, resync and confirm that reusing the old selector fails. Reacquire the citation. Test unselected, personal, bound and other-project requests separately. Run the delivery task in fresh client sessions without telling them to retrieve.
6. Record the package digest, client and model versions, index mode, sync completion, conflict state, citations verified, duplicate writes, failures, latency and any human interventions. Keep real identifiers, tokens, logs and page content private. Preserve unresolved writes using the [original receipt procedure](UPGRADE.md#when-a-reply-is-lost).

## 中文

查看[独立交接记录](HANDOFF-RESULTS.md)和[七个公开案例的配对对照](HANDOFF-RESULTS.md#public-development-comparison)。公开案例分别用两种索引和两种请求配置重复测试，不计入独立验收。从源码目录运行 `node scripts/report-handoff.mjs`，可以[离线复算 28 组对照](HANDOFF-RESULTS.md#recalculate-the-public-counts-offline)，无需启动客户端。

运行 `node scripts/report-handoff.mjs --drafts`，可以离线重算[含草稿的 52 组对照](HANDOFF-RESULTS.md#public-draft-comparison)。草稿撤销且替代决定已生效时，新版 8 次都改对了。草稿仍适用或缺少依据时，新版各只通过 2/8。这批结果只适用于记录中的两个提交。

在源码目录构建后运行 `npm run bench:handoff`，会用本机临时模拟库验证两个会话之间的交接。第一轮会话建立决定，模拟编辑者修改日期，第二轮分别沿用原索引和从头同步。默认只检查协议，不会启动模型，也不访问你的 Notion。

运行 `npm run bench:handoff -- --literal` 可复验带版本注记的段落。模拟编辑者把标签、金额和 Windows 路径写进两条决定。检索先找到页面，补读再核对原文、有效期、项目和来源。若与 `--client` 同用，可执行任务的引文必须覆盖整段，普通交接的计分规则保持不变。两组结果请分开统计。

另有[同一份草案的三种结果](#check-a-saved-draft)。原决定仍然有效时，保留 MySQL 并引用依据。旧页归档且新决定已生效时，改用 PostgreSQL 并引用新页。旧页归档而新决定尚未生效时，留空配置，询问当时应使用哪个数据库。需单独指定 `--case`，原有七个案例和历史对照不变。求证用语只做有限的中英文匹配，请结合读取次数和实际产物复核。

还可以单独[复测 Claude Code 的本地传输](#check-claude-code-transport-locally)。指定可信的客户端绝对路径，使用临时主目录和本地固定回复。`transport_ok` 表示工具请求、回传正文、原文引用与测试记录相符。评分器必须拒绝占位交付，`model_score` 始终为空。需要保证没有外网访问时，请在只允许回环通信的环境中运行。

显式指定 `--client codex` 或 `--client claude` 才会调用已安装客户端和配置的模型服务，可能消耗额度。每次选择一个 `--case` 和一种 `--mode`。`--brief` 只提供改期前的项目说明，`--baseline` 运行指定可信源码目录的旧版程序。实际交付由客户端生成 JSON，控制器将其中的配置保存成文件，重新读取后比对原文与客户端看到的片段。`passed` 表示这次交付的判定，`unrelated_project` 单独记录是否返回了其他项目的证据。

3.0 默认要求选择项目，普通试验不绑定。`--case personal` 选择个人范围，`--case unselected` 不提供范围，两者分开验证。用 `--policy explicit` 验证带绑定的新模式。限额试验只在任务已有项目时绑定该项目。没有给定项目时保持未绑定，协议必须只返回选择提示。用 `--policy legacy` 验证旧模式。省略这个参数会沿用被测版本的默认策略，不添加绑定。

真实客户端即使返回失败也可能留下错误配置。先看 `passed` 和 `reason`，再看 `saved_output` 是否留下了非空配置、两份文件是否一致，以及 `flags` 中有没有项目、时点和原文错误。一个交付可能有多项问题。文件缺失、检查出错或标记为空都不能证明交付正确。这个补充检查不改变成绩。

请把协议回归、真实客户端、真实 Notion 分开记录。公开开发样例不参与独立验收计分。

### 真实数据源待验

本地模拟库可以验证客户端的实际工具调用。真实 Notion 另用获准的空白测试库，分开设置集成、配置文件和缓存。若看到日常记忆，请立即停止。新旧记录的切换时间要由人在 Notion 中分两步修改。只改一页时应提示核对，全部确认后用原索引和全新索引分别比较切换前一毫秒、切换时刻和业务日期。回到原页核实引文，再修改来源并同步，旧引用应失效。按客户端和索引方式记录结果。保留原回执，遇到不确定写入时不要换编号重试。详见[完整核对步骤](#verify-a-separate-live-notion-test-database)。

### 核对性能优化前后的结果

如果两个版本都默认要求选择项目，可用下面的 `--identical` 对照。它会逐次比对完整回复，包含命中顺序、时间、证据和引用。任何一次不同都会中止测量。先在新建索引上运行，再加 `--analyze` 收集 SQLite 统计信息后对照。两轮都在临时库中完成，不会改动原来的缓存。

## Compare local retrieval cost

Build this checkout and a separate trusted baseline checkout at [538df39](https://github.com/lamp-agent/notion-agent-memory/commit/538df3974aca258d0fcd77ca139e112b71990bba) with the pinned Node release. Run on the same idle machine.

```sh
npm run bench:projects -- --baseline ../baseline --rounds 5
```

The baseline writes 896 synthetic pages, including 128 replacements in eight scopes, into one disposable SQLite database. Both readers use that database. After a warmup, each round uses a reproducible permutation of 320 requests and alternates the order of the two readers. Each reader gets the same project, business time, limit of ten, 8,192-byte response budget, compact pins and no reinforcement. The candidate applies its project selection and checks validity. This measures local ranking and packing without a model, embedding service, network or MCP startup.

Report the combined p95 ratio against a 1.15 budget **and** the individual groups. Obsolete-name lookups can dominate the combined p95. Include the ordinary and broad query costs, response bytes, empty results and target coverage. Broad questions have no single target. A latency improvement cannot compensate for lost coverage. These costs are specific to this synthetic workload.

### Check a performance change for identical replies

When both checkouts use explicit project selection by default, compare the same 320 requests with that policy active on both sides. For example, build [63f119d](https://github.com/lamp-agent/notion-agent-memory/commit/63f119db6bf613c36807bc341c391c9f754ba432) in `../before` to check the change to page and citation lookups.

```sh
npm run bench:projects -- --baseline ../before --identical --rounds 5
npm run bench:projects -- --baseline ../before --identical --rounds 5 --analyze
```

The first run builds a fresh cache. The second collects SQLite statistics before warmup. Each pair must return byte-identical JSON, including hit order, dates, evidence and citations. A missing target also stops the benchmark. Report each index state separately. This comparison checks equivalence on these requests. Use the release workload above to measure the cost of changing the default policy.
