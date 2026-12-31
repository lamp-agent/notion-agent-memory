# Try explicit project selection

A memory named “database” can belong to several projects. A date alone cannot identify which one you meant. The 2.6 preview keeps the 2.x default and lets you test the proposed 3.0 behavior on an existing cache. There is no table migration or new network dependency.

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

The preview takes an offline snapshot. It does not sync, open the live database for writing, disclose page bodies, increase access counts or consume reminders. An unavailable, stale-schema or incompletely synced cache may produce `ok: false`. Fix the cause before interpreting the report. A project file with a matching data source can be used without a token. When the environment supplies the source ID, a file can supply just the binding. An unrelated file is skipped during local retrieval. A complete environment with credentials or an explicit policy and source uses its own settings. If profiles differ, supply the same `--env-file` to both commands.

## Choose a project

In one private server profile, set `KB_PROJECT_POLICY=explicit` and restart the client. For a dedicated project, add `KB_PROJECT_SCOPE=catalog`. For a personal-only client, set `KB_PROJECT_SCOPE=""` in that file. Even an empty binding enables explicit selection. Leaving the key out keeps the client unbound. Use separate profiles when different clients need different bindings.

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

## Limits and rollback

Project selection narrows retrieval within the existing source permissions. It is not a tenant access control. In the full toolset, `kb_search` also requires selection and both `kb_find_similar_or_conflicts` and `memory_consolidate` previews need one project in explicit mode. For a consolidation commit, always specify the same scope as the preview and reuse the original request on retry. Administrative and direct-ID knowledge tools, source registration and write receipts keep their existing meanings. A binding does not choose a write destination. Continue to specify the intended scope on authorized writes.

To use 2.x behavior, remove `KB_PROJECT_SCOPE`, set `KB_PROJECT_POLICY=legacy` and restart. Never combine a binding with `legacy`. Remove preview-only arguments when reconnecting an older executable. Follow the [upgrade guide](UPGRADE.md) for binary rollback, and preserve every operation receipt.

## 中文

2.6 默认沿用旧版。先在客户端相同的目录和配置下执行 `notion-agent-memory scope preview --json`。报告用同一份本地快照列出两种策略下能参与检索的项目，尚未计算查询相关性、预算和争议日期。它不读出正文、不同步、不增加访问次数，也不消费提醒。`ok: false` 表示本次无法检查。项目名也可能敏感，请在私有终端查看。

在私有配置文件中设置 `KB_PROJECT_POLICY=explicit`，重启客户端。专用项目可设 `KB_PROJECT_SCOPE=catalog`。个人用户可设 `KB_PROJECT_SCOPE=""`。留空值表示明确绑定个人记忆，删除整行才是解除绑定。项目名按原文精确匹配，`global` 与个人范围分开。

- 查单个项目用 `--scope catalog`，个人记忆用 `--personal`。在 MCP 中分别传 `scope: "catalog"` 和 `scope: ""`。使用 `--auto-scope` 的启动钩子应先预览推断结果。
- 没有选择或与绑定冲突时，先向用户确认。`scope_required` 不代表库里没有记录。会话默认只加载本项目，需要全局核心偏好时加 `--include-global-core`。
- 明确需要比较多个项目时，用未绑定的客户端执行 `recall "数据库" --all-scopes --json`。分别看每条证据的项目标签，按各自的 `expand` 参数核对原文。比较不会强化访问记录或触发提醒。
- 检索范围不会改变数据源权限。写入仍须指定目标并取得授权。恢复旧模式时删除 `KB_PROJECT_SCOPE`，改为 `KB_PROJECT_POLICY=legacy` 并重启。回退程序时保留同一缓存中的操作回执。
