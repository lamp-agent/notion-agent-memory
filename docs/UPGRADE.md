# Upgrade and rollback

## 3.0 beta

This branch changes what an omitted project means. Try it on a test client first. A beta build on a development branch is separate from [published releases](https://github.com/lamp-agent/notion-agent-memory/releases). Check the version of the executable your client actually runs.

| Client or profile                  | An omitted scope on recall            | Validity checks                      | Returning to the previous behavior                                    |
| ---------------------------------- | ------------------------------------- | ------------------------------------ | --------------------------------------------------------------------- |
| 2.1 and 2.2                        | All eligible projects                 | Basic validity filters               | Keep the previous executable and profile                              |
| 2.3                                | All eligible projects                 | Adds offline diagnostics             | Same                                                                  |
| 2.4 and 2.5 preview                | All eligible projects                 | Per request with `decision_context`  | Omit the argument                                                     |
| 2.6 preview                        | All eligible projects unless opted in | Automatic in explicit mode           | Remove the binding and set `legacy`                                   |
| 3.0 beta                           | Use the binding or request a choice   | Automatic in explicit mode           | Run `scope unbind --legacy --apply` on the same profile, then restart |
| 2.x client talking to a 3.0 server | Server policy applies                 | Old callers may see `scope_required` | Bind one profile or update the caller before switching                |

1. Keep your old installation. Stop the processes sharing the cache before backing up or switching executables. Follow the [backup and rollback instructions](#from-21-to-22) below. The first normal 3.0 startup builds a small SQLite index over active superseded records. This may take time on a large cache. The cache version and existing search index stay intact. Earlier versions maintain the additional index automatically when writing. Preserve the local write ledger, including pending operations.
2. Use `scope preview --json` on a synced cache with the **same** `--env-file` and working directory as the client. Include `--guard-profile` if present in the generated command. Compare `--personal` and `--scope catalog`, substituting the actual name. Review names locally. The command excludes document bodies.
3. Select [one profile](PROJECTS.md#save-a-choice) or pass the scope per request. Use an unbound client for a requested comparison. Treat `scope_required` as a request to select the project. Stop the affected action when `decision_checks` reports a conflict. A held-back decision can leave the hit list empty.
4. Preview `connect` before applying it. Existing hooks containing `--auto-scope` continue to request inference. Regenerate a managed Claude Code hook to follow the saved profile. Use `connect claude-code --auto-scope` to preview the old inference behavior. Project briefs now require `--include-global-core` or `include_global_core: true` for global preferences.
5. With writes disabled, confirm a known decision on both sides of its effective instant. Follow a freshly returned `expand` selector and check a different project. Reconnect one writer only after checking the source registry and receipts. The project setting controls reads. Keep specifying the correct write scope.
6. To roll back the binary, stop the beta, restore the old profile and client arguments and reopen the **same current database** with the previous executable. Reacquire citations. Older versions can interpret missing scopes broadly. Remove new options and pass scopes explicitly. Never replace the current ledger with a pre-upgrade copy.

If a client parses grouped results with `follow_clues`, support [`same_decision_as`](MEMORY.md#group-passages-by-page) before relying on validity dates. For a simple parser, select compact pins or omit clue following to keep a complete decision on each hit.

### Reopen a quotation after upgrading

Refresh old read selectors when a page has Markdown formatting or escaped punctuation. A cached cursor may refer to the rendered view. Recall again with the same project, time and filters, then copy the complete new `expand`. An L0 or L1 hit may include `page_text: "auto"`. Keep that value even after opening the page. Read the one body field returned by the server. If the selector includes `page_text: "plain"`, the response contains `body_text`. An `"annotated"` pin returns `body_annotated` and `paragraph_chars`. The prefix is original paragraph text, followed by any visible rendered callouts. Clients that only support Markdown can recall a block instead. Other page reads retain `body_markdown`. After rolling back, obtain fresh selectors from the older client. [See the path example](MEMORY.md#copy-an-exact-quote).

The first open adds a local index of page IDs for paragraphs whose text differs from their Markdown. Building it reads the block table once. It uses ordinary SQLite comparisons, leaves the cache format version intact and requires no Notion sync. The change concerns read selectors only. Keep existing write receipts and operation IDs.

### When a reply is lost

If the service completed a write and the client lost the reply, use the same service, cache, operation UUID and full original request to recover its receipt. If the remote accepted a write but the service never got its reply, a pending operation may stay unresolved. Inspect the remote and your original ledger before taking any further action. A pending result prevents automatic replay. Do not change the operation ID, delete receipts or infer failure from an interrupted connection. A second cache has a separate ledger.

**CLI names with leading or trailing spaces.** Earlier versions of `remember` trimmed `--scope` and the project name from `.notion-memory.json`. Explicit mode now preserves both. For a pre-upgrade retry, use the original executable and profile or reproduce the exact request the service received under the old mode. Keep the original operation ID. Do not add `--personal` to a request that omitted the selector. A different request can conflict with the recorded operation. Check the original page's Scope before making a separate correction.

### 3.0 中文迁移说明

3.0 测试版改变了省略项目时的读取行为。请先在一个客户端验证。升级前停止共用缓存的进程，保留旧程序、私有配置和一致备份。2.1 至 2.6 的兼容缓存可以原地打开，首次正常启动会扫描缓存并为已被替换的记录建立辅助索引。无需重建原搜索索引。缓存版本不变，回退后 SQLite 仍会自动维护该索引。写入回执需单独保留。

- 在客户端实际使用的目录和配置下运行 `scope preview --json`。按[项目选择指南](PROJECTS.md#中文)绑定项目或个人记忆。旧客户端连新版服务时也遵循服务端策略。遇到 `scope_required` 先选范围，遇到 `decision_checks` 先确认有争议的部分。
- 旧启动钩子中的 `--auto-scope` 仍会按目录推断。重新预览并安装 Claude Code 钩子即可默认使用绑定。需要全局核心偏好时显式加入 `--include-global-core`。
- 先关闭写入，验证生效日前后、其他项目和原文引用。切回旧模式可运行 `scope unbind --legacy --apply` 并重启。使用自定义配置时附加同一 `--env-file`。回退程序时恢复旧配置，用旧程序重新打开包含最新回执的同一数据库，再重新取得引用。
- 旧版 CLI 的 `remember` 会去掉项目名首尾空格。3.0 显式模式保留手填和本地配置中的原名。若原操作使用了这类名称，请用原程序与原配置核对回执，保留同一操作标识。旧命令没写范围时，重试也不要添加 `--personal`。先检查原页的 Scope 再决定是否需要另行修正。
- 客户端漏收回执时，用同一服务、缓存、操作标识和原请求核对。远端已写入但确认丢失时，操作可能继续待确认。核对原账本与远端状态，保留待确认项，禁止换标识重发。

如果旧引文来自含有格式或转义符的页面，升级或回退后请用原来的项目、日期和筛选条件重新召回。原样传递 `expand`。标题或摘要可能带有 `page_text: "auto"`，补读时根据页面结构返回下列一种正文。翻页时仍保留 `auto`。带有 `page_text: "plain"` 的页面读取返回 `body_text`。带有 `page_text: "annotated"` 的页面读取返回 `body_annotated`，正文后保留渲染过的页尾注记。解开外部来源标记后，前 `paragraph_chars` 个 Unicode 码点属于本次可见的正文区域。引文需要在单一原始段落中核验。其余页面仍返回 `body_markdown`。路径中原有的反斜杠要保留。编辑时仍从 `kb_get_page` 读取 Markdown。首次打开会扫描一次本地段落表，给原文与 Markdown 有差别的段落按页面标识建立索引，无需重新同步 Notion。写入回执和操作标识照常保留。

## 2.6 preview

Test [explicit project selection](PROJECTS.md) before changing any client default. Run `scope preview --json` from the directory used by a session hook. Test unselected, bound, personal and cross-project reads. Set `KB_PROJECT_POLICY=explicit` in one client first. To switch back, remove `KB_PROJECT_SCOPE`, set `KB_PROJECT_POLICY=legacy` and restart. Keep the existing data sources and write receipts. The [2.5 handoff benchmark](HANDOFF.md) is a source-only development tool.

试用前先运行 `scope preview --json`，确认启动钩子的工作目录与配置文件。先在一个客户端上试用[显式选择项目](PROJECTS.md#中文)。回退时删除绑定，设为旧模式并重启。用原来的操作标识和完整请求核对未决写入，保留所有回执。

## 2.4.2

The page timestamp and the timestamps of its blocks can differ. A historical read now warns when either is later than the requested time. The business validity interval stays the same. A successful quote check confirms the words currently stored.

Follow the [upgrade and rollback steps](#from-21-to-22) with `notion-memory-mcp-2.4.2.tgz`. Keep the same cache and receipts. No schema change or reindex is required from 2.4.1. Repeat affected reads with `--decisions --as-of` and obtain fresh citations. If `edited_after_as_of` is true, consult a dated original before quoting past wording. Rolling back to 2.4.1 can omit that warning. Upgrading from 2.4.0 or earlier also requires the [date checks below](#241) on affected indexes.

页面和内容块的编辑时间可能不同。按指定时间查询时，只要页面或其中一个已索引的内容块后来改过，就会提示当前版本无法证明历史措辞。决定的生效区间保持不变。原文匹配成功只能证明当前版本中有这句话。

按[升级与回退步骤](#从-21-升级到-22)安装 `notion-memory-mcp-2.4.2.tgz`，保留原缓存和回执。从 2.4.1 升级无需重建索引。用原项目和时间重新检索，遇到 `edited_after_as_of` 时，另查带日期的历史版本。回退到 2.4.1 可能漏掉此提示。若从更早版本升级，还需按[下方步骤](#241)同步受改期影响的索引。

## 2.4.1

If you archived a decision and also moved its replacement's start, an existing index may have kept the earlier schedule. For example, a switch moved from 2030 to 2033 could still appear to apply in 2031.

1. Follow the [upgrade and rollback steps](#from-21-to-22) with `notion-memory-mcp-2.4.1.tgz`. Keep the same cache and write receipts. The schema is unchanged from 2.4.0.
2. Run `notion-agent-memory sync --mode full` on each affected index. Check the project just before the new start and at the exact start using `recall "Database" --decisions --scope catalog --as-of <timestamp> --json`. Substitute the actual topic, scope and ISO timestamp.
3. Compare the evidence with the source page. If the date is unclear or a replacement is still pending, resolve that issue before acting. Obtain fresh citations. Rolling back to 2.4.0 can bring back the old behavior on a later sync.

如果归档旧决定时也改了新决定的生效日，已有索引可能保留旧日期。例如切换时间从 2030 年推迟到 2033 年后，2031 年的任务仍可能提前用到新方案。

按[升级和回退步骤](#从-21-升级到-22)安装 `notion-memory-mcp-2.4.1.tgz`，保留原缓存和写入回执。每个受影响的索引都要运行一次 `notion-agent-memory sync --mode full`。指定项目和业务时间，分别检查生效前一毫秒和生效当刻，核对原页并重新取证。日期不明确或原请求仍待确认时，先暂停相关决定。回退到 2.4.0 后，再次同步仍可能遇到旧问题。

## 2.4

Follow the installation steps below with `notion-memory-mcp-2.4.0.tgz`. Enable [decision checks](MEMORY.md#check-an-effective-decision) per request. Omit `decision_context` and `--decisions` to return to the earlier output. Obtain new citations after switching versions. No cache migration is needed from 2.3.

安装 `notion-memory-mcp-2.4.0.tgz` 后，可在单次召回、会话摘要或原文展开时传入 `decision_context: true`。命令行使用 `--decisions`。先看 `decision_checks` 和 `warnings`，只暂停依赖争议决定的部分。撤回选项即可恢复旧输出。回退版本后重新获取引用，保留原缓存与回执。

## 2.3

Use the [same upgrade and rollback steps](#from-21-to-22) with `notion-memory-mcp-2.3.0.tgz`. No new database migration is required from 2.2. After syncing, [inspect one project](NOTION.md#review-one-projects-decisions-offline) with writes disabled.

从 2.2 升级不需要新数据库迁移。按下方步骤验证并安装 `notion-memory-mcp-2.3.0.tgz`。同步后运行 `notion-agent-memory doctor --offline --decisions --scope catalog`，将 `catalog` 换成项目名。报告给出的候选日期来自新页的明确生效日。回执只能证明替代关系，需人工核对日期。库为空、没有完成同步或未取得原页时，不能据此判断决定有效。

## From 2.1 to 2.2

Use the same integration, primary data source, registered sources and cache path as before. Each local cache has its own write receipts. A fresh sync can rebuild a search index but cannot recover that ledger.

1. Stop the daemon, background workers and stdio clients that share the cache. Save the previous executable and configuration. Take a consistent local backup of the closed cache, including any SQLite side files. Keep it private. Resolve outstanding operations with their original request and operation ID.
2. Download the tarball and checksum from the corresponding [GitHub release](https://github.com/lamp-agent/notion-agent-memory/releases). Check the SHA-256 digest, then install into a new directory with Node.js 24.22.1 or newer. Keep the previous installation available.
3. Run the offline demo with the new executable. Test the existing database first with writes disabled. Run `doctor --json` to inspect the primary schema. Check `doctor --offline --json` after sync. If you already have conflicting dates, reread both pages with `sync --mode full` before checking again.
4. Verify a known decision before and after its switch date. Check a second project and follow a citation back to the original block. See [decision history](NOTION.md#decision-history-across-indexes). Older tables may need compatible columns. This update does not backfill them.
5. Repoint the client at the tested executable. Restart one writer only after verifying the registry and receipts. To roll back, stop the new process and reopen the same compatible cache with the previous executable. Never overwrite newer receipts with an older backup or retry a pending write with a new ID.

From an empty installation directory containing the verified archive, run

```sh
npm install --ignore-scripts --no-audit --no-fund ./notion-memory-mcp-2.2.0.tgz
node node_modules/notion-memory-mcp/dist/index.js --version
node node_modules/notion-memory-mcp/dist/index.js demo
```

The offline demo uses disposable data. The CLI name is `notion-agent-memory`. Named archives are distributed through GitHub Releases. The 0.x journal and service use a separate architecture. Keep those files intact and use an independent 2.x directory.

## 从 2.1 升级到 2.2

1. 关闭共用缓存的服务、后台任务和客户端。保留旧程序与配置，在数据库关闭后做一致备份，包括仍存在的 SQLite 辅助文件。未确认的写入要用原请求和原操作 ID 核验。重建搜索索引无法恢复写入回执。
2. 从对应的 [GitHub Release](https://github.com/lamp-agent/notion-agent-memory/releases) 下载安装包，核对 SHA-256。在新的空目录中使用 Node.js 24.22.1 或更高版本运行上面的安装和离线演示命令。保留旧安装目录。
3. 沿用原始数据源、注册列表和缓存路径，先关闭写入。运行 `doctor --json` 检查字段，完成同步后用 `doctor --offline --json` 核对历史。旧缓存已有冲突时，先用 `sync --mode full` 重新读取两页。升级不会自动补写旧表。
4. 用一个已知决定验证切换前后的结果、项目隔离和引用原文。确认数据源和回执后，再切换客户端并启用唯一写入进程。
5. 如需回退，停用新版，用原程序打开同一个兼容缓存。禁止用旧备份直接覆盖升级后新增的回执，也不要换操作 ID 重试待确认写入。0.x 保持独立，不做原地升级。

## Test a candidate package

In a built checkout, run `npm run check:package`. To exercise real version changes, supply one or more trusted, separately built checkouts with `npm run check:package -- /path/to/earlier-checkout /path/to/another-checkout`. The CI matrix pins 2.1.0, 2.2.0, 2.3.0, 2.4.0, 2.4.1, 2.4.2 and the 2.5 and 2.6 previews by commit on Linux, macOS and Windows. This packs and installs the archive under a temporary directory, runs its CLI and offline demo, then reopens a synthetic cache across upgrade, rollback and a second upgrade. It checks dates, links, search results, pending operations and completed receipts created on both versions. Each version is installed from its own newly packed tarball. The stdio test disconnects the simulated remote, drops an accepted create reply and checks that reopening the same cache produces no duplicate creates. Each older version starts with a fresh pair of synthetic stores. This does not test live Notion, binary upgrades of a production service or concurrent writers.

The 2.4.0, 2.4.1 and 2.4.2 checks also archive a decision while rescheduling its replacement. One project advances the start, the other postpones it. The 2.4.0 run first reproduces the stale dates. Both patch releases must already have the corrected dates. After a full sync on 3.0, both the original and a freshly built index must agree at each start and one millisecond before. The check then rolls back offline with the corrected cache and compares the original operation records across versions. A later sync on 2.4.0 can still reproduce the issue.

从 2.4.0、2.4.1 和 2.4.2 升级时，分别验证归档旧页后提前与推迟生效。先确认旧版缓存确实有误、补丁版缓存已经正确。3.0 完整同步后，已有索引与新建索引都要在生效前一毫秒和生效当刻给出正确结果。最后断网回退，核对原有操作记录。回退后不在 2.4.0 上重新同步。

When the previous checkout is the 2.6.0 preview, this command also compares the installed 2.6 opt-in with the 3.0 default. It checks both versions of `scope preview` against CLI reads, reopens unchanged scoped citations, and tests selection through stdio tools, resources, prompts and HTTP. The reverse comparison pairs the 2.6 default with 3.0 in legacy mode. The legacy CLI trims project names unless decision checks are requested. Typed MCP selectors keep the exact name.

A separate exercise changes the old page's end date on 3.0, rolls back to 2.6 with the edit only half finished and checks that both versions flag the dispute. After the simulated editor changes the replacement's start date, each version must select the old decision one millisecond before the switch, select the replacement at the boundary and reject the earlier citation at the later business date.

以 2.6.0 预览版作为旧版本时，安装包检查还会对照 2.6 显式模式与 3.0 默认模式，核对个人范围、同名但空格不同的项目、跨项目比较、绑定冲突、原文引用及撤销配置后的行为。另一次演练在两页日期只改了一半时回退版本。两版都要标出争议。补齐另一页并同步后，再核对生效前一毫秒、生效当刻和失效引用。
