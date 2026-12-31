# Project selection

A memory named “database” can belong to several projects. A date alone cannot identify which one you meant. 3.0 requires a selection by default. The 2.6 preview offers the same checks as an opt-in on an existing cache. There is no table migration or new network dependency.

## Check the active settings

Run `notion-agent-memory scope status` in the directory and environment where you will launch the client. It compares local `recall` and `context` settings with a new `serve` process. No database, token or prior sync is required. For a generated connection, pass the same `--env-file <path>` and `--guard-profile` options the client uses. Use those same flags with `recall` and `context` to check a specific result.

For example, a project `.env` can supply a local index and a project binding without a token. A server from that directory can pick a user profile with a token and a personal binding. Saving a new binding in the user profile changes only one of those files. If the two lines differ, check the directory, the client environment and the intended profile before the next read.

`scope status --json` reports the file checked, the effective policy and binding, and whether a primary source ID is configured. `differences` compares the policy, binding, primary source, additional source roles and resolved cache path. It omits the IDs, paths and credentials. Project names can be private. An empty list only means those settings match. The check does not contact Notion, inspect an already running client or validate permissions.

## Preview on a synced cache

Run from the same directory and with the same environment file as your client. Project names may be private. Review this output locally.

```sh
notion-agent-memory scope preview --json
notion-agent-memory scope preview --scope catalog --as-of 2028-01-01 --json
notion-agent-memory scope preview --auto-scope --include-global-core
notion-agent-memory scope preview --personal
notion-agent-memory scope preview --all-scopes
```

The report compares `legacy` and `explicit` on the same registered, enabled sources and effective date. It lists eligible scopes before matching, ranking, byte limits and decision checks. A scope can appear here even if a later query has no usable evidence. `bootstrap` describes a direct call without global preferences. `context` describes a brief without a task query. `context_with_query` includes projects with matching tiers available only to search. Both account for any requested global layer. `expand` describes which project a citation may read. `""` means personal memory.

The preview takes an offline snapshot. It does not sync, open the live database for writing, disclose page bodies, increase access counts or consume reminders. An unavailable, stale-schema or incompletely synced cache may produce `ok: false`. Fix the cause before interpreting the report. A project file with a matching data source can be used without a token. When the environment supplies the source ID, a file can supply just the binding. An unrelated file is skipped during local retrieval. A complete environment with credentials or an explicit policy and source uses its own settings. When generating a connection, `connect` skips profiles with a different primary source.

Automatically selected files carry `--guard-profile` in the MCP server and hook arguments. At setup and each launch the client rejects conflicting `NOTION_*` or `KB_*` settings, including a different cache, extra source roles or write mode. An existing token keeps the client environment self-contained. An environment with just a token still needs its source ID. To preview a generated connection, copy **both** `--env-file <path>` and `--guard-profile` into `scope preview`. If you intend to override environment settings, choose `connect --env-file <path>` explicitly and pass that path without the guard on other commands. Regenerate old connections to enable the checks.

## Save a choice

Use a dedicated client profile. The commands below target the existing user profile at `~/.notion-agent-memory/.env`. Pass `--env-file /absolute/path/to/client.env` to modify a different file. They never discover the checkout's `.env` implicitly. The first command previews a profile change. Only `--apply` writes. Choose one binding and restart clients using the file.

```sh
notion-agent-memory scope bind --scope catalog
notion-agent-memory scope bind --scope catalog --apply
notion-agent-memory scope status
notion-agent-memory context
notion-agent-memory recall "database" --as-of 2028-01-01 --json
```

- Save personal memory with `scope bind --personal --apply`. This stores an empty string. `scope bind --auto-scope` previews the repository name and saves it as a fixed name when applied.
- Run `scope unbind --apply` to remove the binding and keep requiring a selection. Run `scope unbind --legacy --apply` to return to legacy reads. Remove any binding injected by the host process as well.
- These changes only touch `KB_PROJECT_SCOPE` and `KB_PROJECT_POLICY`. The JSON report uses `null` for an unbound profile and `""` for personal memory. A client with its own complete environment may never load the user file. Pass the same `--env-file` to `serve`, `context` and `scope preview` when in doubt.
- To let a generated session hook infer a project each time it runs, preview `connect claude-code --auto-scope`. The normal hook follows the binding. A hook generated by 2.x may still contain `--auto-scope` until it is updated. Confirm the inferred name with `scope preview --auto-scope` before enabling inference.

## Choose a project

For manual setup on 3.0, `KB_PROJECT_POLICY=explicit` is already the default. Set it explicitly on the 2.6 preview and restart the client. For a dedicated project, add `KB_PROJECT_SCOPE=catalog`. For a personal-only client, set `KB_PROJECT_SCOPE=""` in that file. Even an empty binding enables explicit selection. Leaving the key out keeps the client unbound. Use separate profiles when different clients need different bindings.

| Intent                                | CLI                                             | MCP and HTTP memory reads                                          |
| ------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------ |
| Read a named project                  | `recall "database" --scope catalog`             | `{"query":"database","scope":"catalog"}`                           |
| Read personal memory                  | `recall "database" --personal`                  | `{"query":"database","scope":""}`                                  |
| Use the binding                       | `context`                                       | `memory_bootstrap({})`                                             |
| Add global core preferences           | `context --scope catalog --include-global-core` | `memory_bootstrap({"scope":"catalog","include_global_core":true})` |
| Compare projects on an unbound client | `recall "database" --all-scopes --json`         | `{"query":"database","all_scopes":true}`                           |

- Project names are exact, including case and meaningful spaces. The literal scope `global` differs from `""`. `--auto-scope` explicitly requests the local override, Git origin or directory convention. Check that name before enabling a hook. Use a single-line project name for environment bindings and prompt fields. Existing multiline names can still be read by their exact JSON tool selectors. A conflicting binding stops the read.
- In explicit mode, an unbound request without a selection returns `scope_required`. Ask for the project, then retry with the answer. A binding conflict requires a matching project or a change of profile. Do not automatically retry with `all_scopes`. This response is neither a search miss nor permission to make a change.
- A project brief includes only its own memories by default. Opting into global core preferences adds core entries from `""` and `global`. It does not import unrelated project procedures. A personal-only brief stays personal.
- A comparison is a passive recall. It skips reminders and reinforcement. Treat each labeled result separately. Follow each `expand` selector unchanged and keep batches within a single project. A binding cannot be widened into a comparison.
- Explicit reads apply [decision checks](MEMORY.md#check-an-effective-decision) even if an old caller passes `decision_context: false`. Check `decision_checks` and `warnings`. Verify the source before acting on a disputed decision. Sync after edits to Notion.
- Resource reads use the binding or `memory://context/{scope}`. The prompts `load-user-context` and `answer-from-memory` take a scope. Prompt booleans are strings, including `all_scopes: "true"` for a requested comparison. The HTTP memory endpoints follow the same selection as MCP.

## Choose a write destination

A read binding never chooses where `remember` writes. For an authorized write use `--scope <name>`, `--personal` or `--auto-scope`. If omitted, the destination remains personal. A project read binding may then hide that new note until you select personal memory in an unbound client.

In 3.0 explicit mode a CLI write uses the exact name from `--scope` or the `scope` field of `.notion-memory.json`, including leading and trailing spaces. The names `" catalog "` and `"catalog"` can identify different projects. The legacy CLI trims both names. Git or directory inference continues to normalize names. For an earlier write, use the [original request and selection rules](UPGRADE.md#when-a-reply-is-lost).

## Limits and rollback

Project selection narrows retrieval within the existing source permissions. It is not a tenant access control. In the full toolset, `kb_search` also requires selection and both `kb_find_similar_or_conflicts` and `memory_consolidate` previews need one project in explicit mode. For a consolidation commit, always specify the same scope as the preview and reuse the original request on retry. Administrative and direct-ID knowledge tools, source registration and write receipts keep their existing meanings. A binding does not choose a write destination. Continue to specify the intended scope on authorized writes.

To use 2.x behavior, remove `KB_PROJECT_SCOPE`, set `KB_PROJECT_POLICY=legacy` and restart. Never combine a binding with `legacy`. Remove preview-only arguments when reconnecting an older executable. Follow the [upgrade guide](UPGRADE.md) for binary rollback, and preserve every operation receipt.

## 中文

先在客户端实际启动的目录和环境里运行 `notion-agent-memory scope status`。它不打开数据库，也不连接 Notion。第一行是本地 `recall` 和 `context` 的设置，第二行是新启动 `serve` 时的设置。例如，目录里的 `.env` 可供本地检索使用，却没有服务端需要的令牌，服务端可能另选用户配置。两行的项目不同时先核对配置。启动参数包含 `--env-file` 和 `--guard-profile` 时，检查和运行 `recall`、`context` 时也要带上相同参数。

`--json` 的 `differences` 列出策略、绑定、主数据源、附加数据源角色和缓存路径的差异。项目名可能涉及隐私，请在本地查看。检查不会显示数据源标识、缓存路径和令牌。设置相同也要单独验证连接、同步和实际运行的客户端。

3.0 默认要求选择项目，2.6 预览版仍默认沿用旧模式。先在客户端相同的目录和配置下执行 `notion-agent-memory scope preview --json`。报告用同一份本地快照列出两种策略下能参与检索的项目，尚未计算查询相关性、预算和争议日期。它不读出正文、不同步、不增加访问次数，也不消费提醒。`ok: false` 表示本次无法检查。项目名也可能敏感，请在私有终端查看。

先预览，再加 `--apply` 保存。下列命令只编辑已有的用户配置 `~/.notion-agent-memory/.env`。自定义配置请给每条命令加同一 `--env-file`。切换后重启相关客户端。

```sh
notion-agent-memory scope bind --scope catalog
notion-agent-memory scope bind --scope catalog --apply
notion-agent-memory scope status
notion-agent-memory context
notion-agent-memory recall "数据库" --as-of 2028-01-01 --json
```

个人记忆用 `scope bind --personal --apply`。解除绑定但继续要求选择，用 `scope unbind --apply`。恢复旧模式用 `scope unbind --legacy --apply`。宿主环境如果另设了 `KB_PROJECT_SCOPE`，也要清除。保存绑定只修改配置文件，原有记忆与写入目标不变。

`connect` 自动选择的配置会带上 `--guard-profile`。生成配置时和每次启动时都会检查缓存路径、附加数据源及角色、写入开关等是否与环境冲突。已有令牌时只用宿主配置，宿主也要提供数据源。预览时把生成的 `--env-file <路径> --guard-profile` 一并传给 `scope preview`。确需文件覆盖环境时，在 `connect` 命令中手动指定 `--env-file`。已有的旧连接需重新生成才能使用这些检查。

在 2.6 预览版的私有配置文件中设置 `KB_PROJECT_POLICY=explicit` 并重启客户端即可试用。3.0 已默认开启。专用项目可设 `KB_PROJECT_SCOPE=catalog`。个人用户可设 `KB_PROJECT_SCOPE=""`。留空值表示明确绑定个人记忆，删除整行才是解除绑定。项目名按原文精确匹配，`global` 与个人范围分开。

- 查单个项目用 `--scope catalog`，个人记忆用 `--personal`。在 MCP 中分别传 `scope: "catalog"` 和 `scope: ""`。Claude Code 新钩子默认使用绑定。若要按目录选择，先用 `scope preview --auto-scope` 验证推断结果，再运行 `connect claude-code --auto-scope` 预览钩子。
- 没有选择或与绑定冲突时，先向用户确认。`scope_required` 不代表库里没有记录。会话默认只加载本项目，需要全局核心偏好时加 `--include-global-core`。
- 明确需要比较多个项目时，用未绑定的客户端执行 `recall "数据库" --all-scopes --json`。分别看每条证据的项目标签，按各自的 `expand` 参数核对原文。比较不会强化访问记录或触发提醒。
- 绑定不决定写入位置。经授权后用 `remember --scope <名称>` 选定项目，或用 `remember --personal` 写入个人范围。省略选择仍写入个人范围。3.0 显式模式会保留手填名称和 `.notion-memory.json` 中的首尾空格。旧版命令会去掉这些空格，核对原操作时要沿用原请求。
- 检索范围不会改变数据源权限。写入仍须指定目标并取得授权。恢复旧模式时删除 `KB_PROJECT_SCOPE`，改为 `KB_PROJECT_POLICY=legacy` 并重启。回退程序时保留同一缓存中的操作回执。
