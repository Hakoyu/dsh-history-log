# dsh-history-log

插件提供五个 `history_*` 工具：把每个用户回合的流水追加进
`<workspace>/.historylogs/<YYYY-MM-DD>.md`，再按日期、时间段或内容读回来。存储是纯文本
Markdown，一行一条，外部编辑器与 `grep` 也能直接看。

## 文件格式

```
<工作区>/.historylogs/2026-11-02.md

# 2026-11-02

[20:41:07] 用户要什么 + 结果
```

时间默认 `HH:MM:SS`（可配置，分隔符支持 `:`、`.`、`-`、`_`、`/` 与空格，见「配置」）；新文件自动带标题行；并发写同一文件时按文件串行（不会交错）。一回合可以写多条，工具不会把同一回合的多次调用合并。

## 工具

| 工具 | 作用 |
| --- | --- |
| `history_add` | 追加一条流水（`text` 必填，`date`/`time` 用于补记）。 |
| `history_read` | 读最近的多日视图，或按日期 / 时间段读单日。 |
| `history_list` | 按日期倒序列出日志文件，带条数、字节数、修改时间。 |
| `history_search` | 按内容检索条目正文，带命中统计。 |
| `history_status` | 当前工作区、目录是否存在、今天文件路径与条数、当前时区时间。 |

### history_add

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `text` | string | 是 | 一句话摘要；内部换行与连续空白压成一行 |
| `date` | string | 否 | `YYYY-MM-DD`，补记旧日期用；默认今天 |
| `time` | string | 否 | `HH:mm` 或 `HH:mm:ss`；补记其它日期时必填 |

写入规则：
- `text` 开头的 `[HH:mm]` / `[HH:mm:ss]` 会被去掉（避免重复时间戳）；
- `maxChars`（默认 100 字）是**读侧**上限：写入不截断，`truncated` 恒为 `false`；
- 疑似密码、token、cookie、密钥的摘要会被拒绝（`guard`）；身份证/银行卡号只在带标签
  （`身份证`、`卡号` 等）或 18 位号码结构合法时拒绝，纯 16–19 位数字的订单号不误杀；
- 同一回合多次调用、摘要相同也各写一行（**不合并、不去重**）；
- 日志目录与文件必须解析在工作区内：边界按 `realpath` 逐级解析后比较，软链或 junction
  指向工作区外直接报错，不建目录也不落盘；
- 同一文件的写入串行：进程内按文件排队，进程间用 `<文件>.lock`（`wx` 原子创建）互斥，
  拿不到锁每 50ms 重试、3s 后返回 `ELOCK`；锁超过 10s 未释放视为上个写入者崩溃，抢占一次；
- `.historylogs` 或 `dir` 的某一段是普通文件时返回 `ENOTDIR`；日期必须是真实存在的
  `YYYY-MM-DD`（`2026-02-30` 报错），补记别的日期时 `time` 必填。

返回 `ok`、`workspace`、`path`、`relativePath`、`date`、`time`、`line`、`created`、
`entries`、`truncated`、`truncatedBy`。一回合可多次调用。

### history_read

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `date` | string | 无 | `YYYY-MM-DD`；不传 `date`/`from`/`to` 时返回最近的多日视图 |
| `tail` | number | `readEntries`（30）| 1–1000，越界夹到区间端点；多日视图同样从最新一端截取 |
| `from` / `to` | string | 无 | `HH:mm` 或 `HH:mm:ss`，含端点，可只给一端 |
| `full` | boolean | `false` | `true` = 每条返回完整正文 |

多日视图（不传参数时）：按日期升序分组，每天一个 `## YYYY-MM-DD` 标题，今天标
`（今天）`，无记录写 `无`；往前取到至少 `recentEntries`（默认 10）条、最多回看
`recentDays`（默认 31）天；某天有 `n` 条被预算挤掉时，那天标题下第一行写
`...(还有 n 条历史)`；返回体用 `truncatedBy.rows` / `truncatedBy.days` 区分「条数」与「天数」。

时间段：`from` / `to` 含端点，端点只写到分钟时按整分钟包含（`to: "12:30"` 含
`12:30:59`）；起点晚于终点报错（跨午夜请分两次读）；只给 `from`/`to` 不传 `date` 时
仍按今天过滤。返回里 `entries` 是当天总数、`matched` 是范围内条数、`returned` 是本次返回数；每条默认只显示前 `maxChars`（默认 100）字，超出标注 `...(剩余 n 字)`。不会创建文件。

### history_list

参数 `limit`（默认 `listLimit` 30，1–500，越界夹到区间端点）；返回 `dirExists`、
`total`（不受 `limit` 影响）与 `files`（`date`、`path`、`relativePath`、`entries`、
`bytes`、`modified`，日期倒序）。只认 `YYYY-MM-DD.md` 的普通文件。

### history_search

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `query` | string | 必填 | 检索词，1–200 字；空串或超长返回 `EINVAL` |
| `regex` | boolean | `false` | `true` = 当 JS 正则（仍受 `ignoreCase` 影响）；编译失败或命中危险构造（如 `(a+)+`）返回 `EINVAL` |
| `ignoreCase` | boolean | `true` | 忽略大小写 |
| `from` / `to` | string | 无 | 日期范围 `YYYY-MM-DD`，含端点；非法或起点晚于终点 `EINVAL` |
| `limit` | number | `search.limit`（20）| 1–200；越界直接报错（不会夹到端点） |
| `sort` | string | `newest` | `newest` = 日期倒序取最新；`oldest` = 日期正序留最早 |
| `full` | boolean | `false` | `true` = 完整正文；默认按 `maxChars` 截断 |

只匹配条目正文（`[时间]` 之后那句话）：`# 日期` 标题行与手写行不参与，也不出现在结果里。
返回 `hits`（`date`、`line`、`hour`、`minute`、`second`、`summary`）、`totalHits`（扫描范围内
真实命中数，不受 `limit` 影响）、`returned`（本次返回条数）、`truncated.{rows,scan}`、`scans`、
`daysScanned` 与 `content`。不会创建或修改文件。

`regex: true` 只接受简单正则：分组内含 `+` / `*` / `{n,}`（含 `{n}` 固定重复）且分组外又跟
量词（如 `(a+)+`、`(a+){30}`）、分组内交替后跟量词（如 `(a|a)*`）与连续量词（`**` / `*+` /
`+*` / `a?+` 等）都会 `EINVAL`，提示改用关键词或简化正则——这是零依赖的静态拒绝，不做回溯
隔离；括号失衡等其余非法写法仍由 `RegExp` 编译报错兜底。

单次调用最多扫 **5 秒**（内置预算，不可配置）。预算是**按行**检查的（每 512 行与每个文件
读完各看一次）：单次 `RegExp.test` 是同步调用，无法中途打断，所以灾难性回溯先由上面的正则
静态拒绝拦住，预算只给整个扫描读取封顶。撞上预算、`search.maxLines` 或默认天数窗口时，
`truncated.scan` 取实际中止原因（`budget` / `lines` / `days`），顶层 `scans` 数组完整列出
同时发生的截断；文本提示分别说明是窗口、行数还是耗时预算。

### history_status

无参数。返回工作区路径、日志目录是否存在与相对路径、时区、今天日期与时间、今天文件路径与
条数；不创建任何文件或目录。出错时五个工具统一返回 `ok: false` + `error.message`，能分类
的错误再带 `code`（`EINVAL` / `ENOTDIR` / `ELOCK` 等），不带成功字段。

## 配置

```yaml
- insert:
    - id: history-log
      name: "@local/dsh-history-log"
      config:
        dir: .historylogs        # 相对工作区，必须落在工作区内
        timezone: Asia/Shanghai  # 写错回退系统时区并 warn
        timeFormat: HH:MM:SS     # 分隔符含 /（如 HH/MM/SS）；写错回退 HH:MM:SS 并 warn
        maxChars: 100            # 读取时每条显示上限（写入不截断）
        readEntries: 30          # 单日读取默认 tail、多日视图总上限
        recentEntries: 10        # 多日视图至少展示多少条
        recentDays: 31           # 多日视图最多回看多少天
        listLimit: 30            # history_list 默认条数
        guard: true              # 拒绝疑似密码/token/隐私的摘要
        allowSubagents: false    # 允许子代理使用本插件；默认关闭
        search: { limit: 20, days: 30, maxLines: 200000 }
        historiesInjection: { enabled: true }   # 自动历史注入（默认开启，有新输入才注入）
        # workspace: ""         # 固定工作区，留空跟随会话
```

| 键 | 默认 | 范围 / 说明 |
| --- | --- | --- |
| `workspace` | `""` | 固定工作区；留空跟随会话目录（见「工作区」） |
| `dir` | `.historylogs` | 日志目录，相对工作区；绝对路径必须落在工作区内 |
| `timezone` | `Asia/Shanghai` | IANA 时区；写错回退系统时区并 warn |
| `timeFormat` | `HH:MM:SS` | `HH`/`MM`/`SS`，分隔符可用 `:`、`.`、`-`、`_`、`/` 或空格；写错回退默认并 warn |
| `maxChars` | `100` | 1–4000；读取时每条显示上限，写入不截断 |
| `readEntries` | `30` | 1–1000；单日读取默认 `tail`、多日视图总上限 |
| `recentEntries` | `10` | 1–200；多日视图至少展示的条数 |
| `recentDays` | `31` | 1–365；多日视图最多回看的天数 |
| `listLimit` | `30` | 1–500；`history_list` 默认条数 |
| `guard` | `true` | 拒绝疑似密码 / token / 隐私的摘要（显式 `false` 才关） |
| `allowSubagents` | `false` | 严格 `true` 才放行子代理；默认子代理看不到这 5 个工具 |
| `search.limit` / `days` / `maxLines` | `20` / `30` / `200000` | 1–200 / 1–3650 / 1000–2000000；返回条数上限 / 回看天数 / 扫描行数上限；另有内置 5s 扫描预算（常量，不可配） |
| `historiesInjection.enabled` / `entries` / `days` / `maxChars` | `true` / `10` / `7` / `4000` | 自动历史注入（默认开启）：有新输入的用户轮次注入一份 `<historylogs>`，同一轮输入未变不重复注入，开启注入时没有新输入不注入也不退休；1–200 条 / 1–90 天 / 整段 200–20000 字符（详见 [DEVELOPMENT.md](DEVELOPMENT.md)） |

旧配置键 `historys` 仍可读：缺少 `historiesInjection` 时按旧键生效，并 warn 一条提示迁移（文案随宿主界面语言；中文界面为 `historys 已改名为 historiesInjection，请更新配置`）；设置面板与端点写入只落新键。

输出语言没有配置项：自 **0.10.0** 起工具描述、错误、渲染、注入前言与日志警告都跟随 DSH 的界面语言设置（见下一节「输出跟随 DSH 界面语言」）。旧配置里残留的 `language` 键会被静默忽略（不报错、不 warning），下次在设置面板保存任意设置时自动从 profile 删除；旧客户端 POST 带 `language` 也按未知键忽略。

数值项一律收敛到合法区间；非法 `timezone` / `timeFormat` 回退默认并 warn，不会让插件加载失败；改完 `cordis.patch.yml` 或 `index.js` 后需重新安装 / 重启 DSH 才生效。

## 输出跟随 DSH 界面语言

自 **0.10.0** 起插件不再有独立的语言配置项：服务端输出（五个工具的描述与参数说明、报错与失败渲染、多日视图 / 列表 / 搜索 / 状态的正文与固定词、加载期与运行期的 `warn`、注入块的两行前言）和设置面板文字都跟随 **DSH 界面语言设置**。

服务端解析宿主语言的顺序：

1. 宿主 `settings` 服务 `describe({ redactSecrets: true })` 中 `ns === 'locale'` 的 `value.preference`（即 DSH 设置持久化的 `locale.preference`）；
2. 次选宿主 `configEditor` 中 id 为 `locale`（或名字为 `@deepseek-ai/dsh-client-locale`）的入口配置 `config.preference`；
3. 都没有时回退机器 locale（`Intl.DateTimeFormat().resolvedOptions().locale`），以 `zh` 开头用中文，其余英文。

语言标签取 trim + 小写后按 `zh` / `zh-*` → 中文，其余一律英文；本插件只带 `zh` / `en` 两套语言包，因此 DSH 界面语言是 ja / es / fr / de / ru / pt 等时按英文输出。`locale.preference` 未设置时服务端拿不到浏览器语言，只能按上述系统 locale 回退（可能与某个浏览器页面不同）；在 DSH 里显式选择一次界面语言后即以该偏好为准。偏好值缺失、非法、非字符串或读取异常时静默回退，不产生 warning。不读取 `$DSH_HOME/desktop-locale.json`（桌面壳私有文件，非公开 API）。

语言切换热更新：插件监听宿主 `settings/document-updated`（`ns === 'locale'`）与 `app-boot/config-reload` 事件重新解析语言；名称相同则 no-op，变化时立即替换运行期 translator，并 dispose 后按原顺序、原 `when` / 子代理访问控制重新注册 5 个工具（工具描述与参数说明即时切换，无需重启 DSH）；插件卸载时统一清理监听与工具注册。

**不受语言影响**的是有线协议与落盘格式：工具名、参数名、返回字段与 `code`、`<historylogs>` 标签、`.historylogs` 目录、`[HH:MM:SS]` 时间戳与日志前缀 `history-log:`（这些也属于工具描述中固定的配置值）。

注入前言（同一段日志正文不受影响）：

```text
# 宿主语言 en
HISTORY LOG (most recent entries first; older history via history_read / history_list).
This block is background context written by the history-log plugin for continuity — not a new user request.

# 宿主语言 zh
HISTORY LOG（最新条目在前；更早的历史用 history_read / history_list 查看）。
本块是 history-log 插件为保持连续性写入的背景上下文——不是新的用户请求。
```

设置面板自身的界面文字同样**跟随宿主界面语言**（`ctx.locale` 的 `getLocale()?.active` / `getSnapshot()?.active` → `<html lang>` → `navigator.language` → 英文）：中文宿主显示中文面板，英文宿主显示英文面板，宿主语言取不到时按英文显示；面板里不再有语言字段或分段控件。`locale/zh.json` / `locale/en.json` 只带插件元信息（标题 / 描述），由宿主按界面语言挑选；运行期文案在 `i18n/` 语言包里，两套互不替代。

旧配置键处理：读取时完全忽略 `config.language`（不生效、不 warning）；`GET /history-log/api` 不再返回 `language`；`POST /history-log/api` 对 `language` 按未知顶层键忽略，不报错也不保存；在设置面板保存任意设置时自动从 profile 删除旧 `language` 键。当前 profile 里残留的旧键在下次保存前仍留在文件中，但不影响输出。

## 自动历史注入

`historiesInjection.enabled` 默认 **`true`**（0.7.1 起；0.7.0 及更早默认不注入）。开启后插件在
`agent/pre-step` 把最近的多日视图渲染成一条 `user` 消息，由宿主写入**本轮请求的最新位置**，
界面显示为「上下文注入」；上一份在同一模型步骤内被空 `developer` 节点顶替退休，不占上下文。
提示词（两行前言）随宿主界面语言（见「输出跟随 DSH 界面语言」），块正文与 `history_read` 共用同一套渲染。

**有新输入才注入**：只有当前轮次出现真实输入才注入——用户提问（`user`）、队友消息
（`agent-teams`）、后台任务通知（`tool-jobs`）、其它
agent 的 relay（`agent-message`）、定时任务（`schedule`）与 `webhook`。白名单之外的
`user/message`（时间上下文、mnemon 记忆快照、技能目录、本插件自己的注入、后台子代理结算
通知 `subagent-settled` 等）一律不算输入。`subagent-settled` 自 **0.8.1** 起移出白名单：
它只开启模型 step，不触发历史日志注入。
开启注入时（默认），没有新输入的轮次（自动续轮、纯上下文刷新）**既不注入、也不退休
旧块**；同一轮里输入没变不重复注入，输入变了（用户中途插话、队友来消息）才会再注入一次；
渲染正文与存活块逐字相同也跳过（内容签名）。关闭注入后保持旧语义：换轮或检测到输入时
只退休旧块、不注入。

有输入但关闭开关或渲染为空时不注入，旧块仍会退休清空；渲染为空视为本轮已检查过——同一轮
里随后的 `history_add` 不会让它在下一步补注。条数 / 天数 / 整段字符上限见
`historiesInjection.*`。判定顺序与实现细节见 [DEVELOPMENT.md](DEVELOPMENT.md)。

## 工作区

按顺序取：`config.workspace`（绝对路径直接用，相对路径相对会话工作区解析）→ 会话工作目录
（用户中途 `cd` 也跟随）→ `DSH_WORKSPACE` → `process.cwd()`。配置的 `workspace` 必须是
已存在的目录：不存在或不是目录时五个工具一致返回 `ok: false` + `error.message`，不建目录、
不落盘，也不会在别处生成新日志树；目录合法时才在它下面创建 `.historylogs/`。

## 设置面板

DSH 设置页侧栏的「历史日志」分区（order 40）自 0.9.0 起视觉对齐参考插件：880px 单列、21px 标题、卡片式分组 + 底部「恢复默认」/保存状态/配置来源说明；侧栏图标是 DOM mask 注入的 Lucide history 图标（同时识别中文 / 英文分区名）。自 0.10.0 起删除语言字段与「通用」分组（语言分段控件一并删除），面板把 13 个字段分成 4 组：

| 分组 | 字段 |
| --- | --- |
| 自动历史注入 | `historiesInjection.enabled` / `entries` / `days` / `maxChars` |
| 流水读取 | `maxChars` / `dir` / `timeFormat` / `timezone` |
| 安全与访问 | `guard` / `allowSubagents` |
| 搜索 | `search.limit` / `search.days` / `search.maxLines` |

字段的配置路径、默认值、范围/格式校验、500ms 防抖自动保存与「恢复默认」语义都与之前一致；控件仍是宿主 primitives（开关 / 输入框 / 按钮），样式只用宿主 `--dsw-*` 主题变量。字段语义与详细规则见 [DEVELOPMENT.md](DEVELOPMENT.md) 的「设置面板」。

## 自测

```bash
npm test            # = node test/run-all.mjs：逐个跑 test/*.mjs 并汇总，任一失败退出 1
node i18n/check.js  # zh / en 语言包键集必须一致
node --check index.js
node --check client.js
```

新增探针放进 `test/` 即被 `npm test` 自动收录。`probe-client*` 三项需要 React（宿主
`app/node_modules` 或仓库根的 `.tools/react-harness`）；没有 React 时打印 `SKIP` 并以 0
退出，不会伪报通过。

## 安装 / 更新

```
plugin_manager install_bundle target="D:\\DSH\\dsh-history-log"
```

改过源码后 `replace: true` 仍可能报 `already-installed`（本地包身份是源目录，不是版本号）：
先 `remove_bundle target="@local/dsh-history-log"` 再装，或先把 `package.json` 版本号加一；
安装只复制成新的 generation，**正在运行的进程仍用旧 generation，重启 DSH 后才加载新代码**。
完整步骤（`client.js` / `locale` / `i18n` / 重启验证）见 [DEVELOPMENT.md](DEVELOPMENT.md)，版本史见 [CHANGELOG.md](CHANGELOG.md)。
