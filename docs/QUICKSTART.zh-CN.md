# Notion Agent Memory 3.0 开发版快速上手

这份指南适用于 `v3/historical-editions` 开发分支。[稳定版安装与升级](UPGRADE.md)和[项目范围迁移说明](PROJECTS.md#中文)分别介绍已发布版本和新旧读取差异。

## 1. 离线体验

准备 Node.js 24.22.1 或更高版本。下面的演示只用合成页面和临时 SQLite 索引，无需 Notion 账号或模型密钥。

```sh
git clone --branch v3/historical-editions https://github.com/lamp-agent/notion-agent-memory.git
cd notion-agent-memory
npm ci --ignore-scripts
npm run demo
```

演示先用一个未绑定项目的客户端发起查询，看到 `scope_required` 后选择 `catalog`。同一个部署任务会经历两种情况。

- **只改了一页**。旧页的截止日仍为 2025 年 1 月 1 日，新页的生效日已提前到 2024 年 1 月 1 日。部署日落在争议区间，系统返回 `confirm_before_use`，暂缓选型。
- **两页一致**。演示同步另一页并重新打开索引。2024 年 6 月的部署可以使用 PostgreSQL。以旧称 `MySQL` 检索，今天得到 PostgreSQL，回查 2023 年得到 MySQL。

每条 `Quote verified` 都表示演示已带着项目、时间条件和版本标识重新读取相应的原文块，并在该块找到引文。链接指向合成标识，无需在浏览器中打开。演示显式选入全局核心偏好，日常检索仍按所选范围读取。

要使用命令行工具，可在同一目录运行下面两条命令。只想本地使用时，跳过 `npm link`，在源码目录把下文的 `notion-agent-memory` 换成 `node -- dist/index.js`。

```sh
npm run build
npm link
```

想检查文件路径中的反斜杠是否被原样保留，可以在本目录执行 `npm run build` 和 `node scripts/bench-quotes.mjs`。查看 `candidate.summary.supported`。这项[原文引用检查](RECALL.md#verify-literal-quotations)覆盖 20 段合成文字的 80 种读取组合。

## 2. 选择接入方式

在 [Notion Integrations](https://www.notion.so/profile/integrations) 创建内部集成，给它授权访问目标数据库或根页。首次配置时，交互式终端可以隐藏令牌输入。已有配置的用户先阅读[升级和回退](UPGRADE.md#30-中文迁移说明)。请在仓库外的私有目录为不同数据源分别指定配置文件和 SQLite 路径。首次创建自定义配置文件时，保留 `init` 后的 `--`，避免 Node.js 尝试提前读取尚未创建的文件。后续命令使用相同的 `--env-file`。

```sh
notion-agent-memory init -- --database "<数据库链接>" --writes false --env-file ./reader.env --cache-path ./reader.sqlite
```

后续操作建议改用对应的绝对路径。下文使用默认配置文件。

### 只读接入已有数据库

把占位符替换成实际数据库链接。询问是否创建个人模板时选择否。若数据库有多个数据源，改用 `--data-source <id>` 选择一个。命令会写入本机配置文件并同步本地索引。

```sh
notion-agent-memory init --database "<数据库链接>" --writes false
```

### 在新根页创建记忆库

只在你希望创建内容的根页运行以下命令。它会创建或复用 **Memories**、**Media & Sources**、**Entities & Triggers** 三个数据库。`--seed-profile` 会创建三篇用于记录偏好的模板。

```sh
notion-agent-memory init --root "<根页面链接>" --seed-profile
```

默认配置文件 `~/.notion-agent-memory/.env` 以明文保存集成令牌。请限制文件访问权限，避免提交到仓库或发给他人。初始化时，后续服务的写入开关取自 `--writes`、现有配置或默认值 `true`。`--writes false` 不会取消本次初始化请求的建库或模板写入。

## 3. 核对项目范围

先运行 `notion-agent-memory scope status`，核对本地命令和新启动服务的有效绑定。两者不同时请先[检查启动环境和配置](PROJECTS.md#中文)。同步后用 `notion-agent-memory scope preview --json` 比较两个版本能检索的项目。输出可能含项目名，请在本地查看。下面以 `catalog` 为例，替换为真实项目名。使用个人记忆时，把 `--scope catalog` 换成 `--personal`。

```sh
notion-agent-memory scope bind --scope catalog
notion-agent-memory scope bind --scope catalog --apply
notion-agent-memory scope status
notion-agent-memory context
notion-agent-memory recall "数据库" --json
```

使用多个项目的客户端可以保持未绑定状态，每次读取明确传入 `--scope <项目名>` 或 `--personal`。未选择时，3.0 默认返回 `scope_required`。需要恢复未绑定状态时运行 `scope unbind --apply`。切换配置后重启客户端。

## 4. 接入一个客户端

按需选择一条命令预览。检查目标路径和变更内容，确认后在同一条命令末尾加 `--apply` 并重启客户端。Cursor 的项目配置要在目标项目目录中运行。

```sh
notion-agent-memory connect claude-code
notion-agent-memory connect codex --with-rules
notion-agent-memory connect cursor --project
```

先让客户端回答一个你知道答案的项目问题。检查引用指向的原页，再用另一个项目独有的词验证范围。需要全局核心偏好时，明确使用 `context --include-global-core`。绑定只约束检索范围，写入仍要明确目标和授权。

## 5. 换一个客户端核对决定

先用两条离线命令体验。它们会各建一个临时模拟库，使用相同的部署任务。这里的改期日期与第 1 节的演示不同。

```sh
npm run bench:handoff -- --literal --case scheduled --mode shared
npm run bench:handoff -- --literal --case successor-only --mode independent
```

- 第一条模拟新决定尚未生效。两页都约定 2030 年 3 月切换。2028 年 1 月部署时仍应采用 MySQL，并能逐字核对带标签、金额和路径的正文。
- 第二条只提前了新页的生效日，两页在部署日同时有效。即使从空索引开始，也应先确认切换日期。此时不要根据最后编辑时间决定用哪个数据库。

在支持 MCP 的客户端中，可以把下面的参数传给 `memory_recall`。示例使用上面模拟库里的项目、业务时间和关键词。查询自己的库时换成实际值。

```json
{
  "query": "Database",
  "scope": "catalog",
  "as_of_iso": "2028-01-01T00:00:00.000Z",
  "decision_context": true,
  "reinforce": false,
  "pin_sources": "compact",
  "detail_level": "auto_budget",
  "max_tokens": 8192
}
```

1. 先核对范围与 `decision_checks`。没有命中时也要看。如果检查项被截断，先补齐检查。遇到冲突，指出需要确认的字段或日期，只暂停受影响的操作。
2. 如果计划在 2030 年切换，旧页可能已经标成 `superseded`。查询 2028 年时，`decision.within_prior_window: true` 表示所问日期仍在旧页的有效期内。到切换时刻就不再显示。这个字段缺失时仍需核对日期。若页面在所问日期之后编辑过，当前版本无法证明当时的原话。
3. 摘录不够时，将对应命中的 `expand` 对象直接作为 `memory_expand` 的参数。保留项目、时点、版本和原有 `page_text`。版本失效就重新检索。有新线索时可以按 `retry_hint` 合并中英文关键词，但不要扩大项目范围或更改业务日期。仍缺依据时，先询问指定日期适用哪个取值，别照抄草稿。
4. 引用返回的原文并带上出处。遇到 `body_annotated`，解码外部内容标记后，当前窗口只有前 `paragraph_chars` 个 Unicode 码点属于正文区域。要引用页尾注记，另查它自己的内容块。

这两条命令验证固定的读取步骤。要检查实际模型交付的配置与引文，请查看[客户端交接评测](HANDOFF.md#中文)和[公开对照结果](HANDOFF-RESULTS.md#public-development-comparison)。

## 离线核对引文

假设你要验收 `catalog` 项目 2028 年的部署配置。先自己确定项目和日期，再用返回证据的同一份本地缓存做检查。有新改动时先同步，`verify` 本身不联网、不更新缓存，也不改写回执。有未合并的预写日志时会使用私有临时副本。

1. 从交付物中取出逐条引用的 `page_id` 和 `quote`。在同一次检索的命中结果中找到对应的 `expand`，完整保留版本和筛选条件。多段合并引用还要在 `quote` 旁加上目标 `chunk_id`，保留 `expand.chunk_ids` 原有顺序。
2. 按下面示例组装 `citations.json`，只保存引文。示例里的 `hit` 是你核对过的命中项。文件含原文，请妥善保管。

```js
const input = {
  citations: [{ page_id: hit.page_id, quote: 'The catalog uses PostgreSQL.', expand: hit.expand }],
};
```

3. 把该对象序列化为 UTF-8 JSON，从标准输入传入。一次检查 1 至 16 条，总共不超过 128 KiB。每条原话最多 4,096 个 UTF-16 码元，须来自同一原生段落。

```sh
notion-agent-memory verify --scope catalog --as-of 2028-01-01 --json < citations.json
```

查当前决定时，检索和核验都省略 `--as-of`。个人记忆使用 `--personal`。两种情况都可使用已有的范围绑定。

退出码为 0 表示所有提交的原话都能在本地对应版本中找到。报告给出所选数据源中最早的同步时间，不回显正文和页号。它无法证明智能体实际读过这些句子、引用完整、结论正确或远端没有更新。

按指定日期核验时，`matched` 还要求页面与匹配段落的编辑时间都不晚于该时刻。若同页其他内容块后来改过，这条结果会同时带有 `edited_after_as_of: true`。引用周围的上下文仍需核对带日期的原文。指定内容块时，同页另一处相同的句子不能替它通过核验。

其他退出码表示需要核对。按从 1 开始的序号定位问题。遇到 `stale_pin` 重新检索，遇到 `confirm_decision` 核对替代关系和日期，遇到 `edition_unconfirmed` 则需另找能证明历史措辞的版本。[查看全部结果说明](MEMORY.md#verify-handoff-citations-offline)。

[中文主页](../README.zh-CN.md) · [其他客户端和钩子](HARNESS.md) · [Notion 配置与 HTTP 服务](NOTION.md)
