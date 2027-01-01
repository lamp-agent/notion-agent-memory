# Upgrade and rollback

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

In a built checkout, run `npm run check:package`. To exercise real version changes, supply a separately built earlier checkout with `npm run check:package -- /path/to/earlier-checkout`. This packs and installs the archive under a temporary directory, runs its CLI and offline demo, then reopens a synthetic cache across upgrade, rollback and a second upgrade. It checks dates, links, search results, pending operations and completed receipts created on both versions. No live Notion pages are required.
