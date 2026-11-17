# dsh-history-log

插件负责两件事：五个 `history_*` 工具把每个用户回合的流水写进
`<workspace>/.historylogs/<YYYY-MM-DD>.md`；开启 `historys.enabled` 后，每个用户轮次把
最近的流水作为一条 `user/message` 注入到**本轮请求的最新位置**（由宿主落盘，界面能看见
「上下文注入」），上一份在同一个模型步骤内以空 `developer` 节点退休（详见「自动历史注入」）。

## 文件格式

```
<工作区>/.historylogs/2026-11-02.md

# 2026-11-02

[20:41:07] 用户要什么 + 结果
```

时间默认 `HH:MM:SS`（可配置，见下文）；新文件自动带标题行；并发写同一文件时按文件
串行（不会交错）。一回合可以写多条，工具不会把同一回合的多次调用合并。

## 工具

| 工具 | 作用 |
| --- | --- |
| `history_add` | 追加一条流水。`text` 必填；`date`/`time` 可选，用于补记；工作区由配置决定（工具不再声明 `workspace` 参数，见「工作区如何确定」）。返回写入的路径、整行内容和该文件现有条数。一回合可多次调用。 |
| `history_read` | 不传参数时返回最近的多日视图：按日期升序分组，每天一个 `## YYYY-MM-DD` 标题，今天标 `（今天）`，没有记录的日期写 `无`；往前取到至少 `recentEntries`（默认 10）条，最多回看 `recentDays`（默认 31）天。传 `date` 时只读那一天，返回最后 `readEntries`（默认 30）条（`tail` 可调 1–1000，在多日视图里同样按条数从最新一端截取）；可用 `from`/`to`（`HH:mm` 或 `HH:mm:ss`，含端点）只取某个时间段；每条默认只显示前 `maxChars`（默认 100）字，超出部分标注 `...(剩余 n 字)`，传 `full: true` 返回未截断全文。不会创建文件。 |
| `history_list` | 按日期倒序列出 `.historylogs/` 下的日志，带条数、字节数、修改时间。 |
| `history_search` | 按内容检索流水日志：只匹配条目正文（每行 `[时间]` 之后的一句话摘要），`# 日期` 标题与手写行不参与；默认忽略大小写、往回 30 天（`search.days`），单次最多返回 `search.limit` 条（默认 20）。`regex` / `ignoreCase` / `from` / `to` / `limit` / `sort` / `full` 可调，`totalHits` 是扫描范围内的真实命中数、`returned` 才受 `limit` 影响。不会创建或修改文件。详见下文「搜索」。 |
| `history_status` | 当前工作区、目录是否存在、今天文件路径与条数、当前时区时间。工作区由配置决定；配置的 `workspace` 不存在/不是目录时，五个工具一致返回 `ok: false` + `code: "EWORKSPACE"`。 |

`history_add` 的写入规则：

- `text` 内部换行/连续空白压成一行；开头的 `[HH:mm]` / `[HH:mm:ss]` 会被去掉
  （避免重复时间戳）；
- 建议控制在 `maxChars`（默认 100 字）以内，**这只是软限制**：超了也照原样写入、不截断，
  返回值里 `truncated` 恒为 `false`；真正的截断发生在读取时（`history_read` 每条默认
  显示前 `maxChars` 字，其余写成 `...(剩余 n 字)`），需要全文时传 `full: true`；
- 疑似密码、token、cookie、密钥的摘要会被拒绝（`guard`），普通句子里的「token 刷新」
  不受影响；身份证/银行卡号只在带标签（`身份证`、`卡号` 等）或 18 位号码结构合法时
  才拒绝，纯 16–19 位数字的订单号、snowflake ID、时间戳不再被误杀；
- 默认**不做去重**：同一回合多次调用、甚至摘要相同，都会各写一行；
  只有显式设置 `dedupeMs > 0` 时，同一文件、同一摘要、间隔在窗口内的重复提交才
  返回 `duplicate: true` 并跳过；去重判定在读文件之前完成，命中时不会新建文件，
  文件已被删除时也不会误判为重复；
- 日志目录和文件必须解析在工作区内：边界按 `realpath` 逐级解析后比较，软链或
  junction 指向工作区外会直接报错（不是只比字符串前缀）；
- 同一个日志文件的写入是串行的：进程内按文件排队，进程之间用 `<文件>.lock`
  （`flag: 'wx'` 原子创建）互斥，拿不到锁就每 50ms 重试、3s 后返回
  `code: "ELOCK"`；锁文件超过 10s 未释放视为上个写入者崩溃，会被抢走一次；
  正常路径下 `finally` 一定会 `unlink` 锁文件；
- `.historylogs` 或 `dir` 的某一段是普通文件（而不是目录）时，五个工具都会返回
  `code: "ENOTDIR"` 并说明「是文件，不是目录」，不会伪装成「还没有记录」，也不会
  一路向上找祖先、报成误导性的「必须在工作区内」；
- 写完只在必要时重读：条数按「上次缓存 + 本次追加字节数」增量更新，只有文件被
  外部改动（字节数与预期不符）或首次写入时才回读整个文件；
- 补记别的日期时 `time` 必填，否则报错（不会拿当前时间冒充）；
- 日期必须是真实存在的 `YYYY-MM-DD`（`2026-02-30` 会报错）。

### 时间格式（`timeFormat`）

默认 `HH:MM:SS`。占位符为 `HH`（时）、`MM`（分）、`SS`（秒，可省略），分隔符可用
`:`、`.`、`-`、`_`、`/` 或空格，大小写不敏感：

```yaml
timeFormat: HH:MM:SS   # 默认，例如 [20:41:07]
timeFormat: HH:mm      # 例如 [20:41]
timeFormat: HH.MM.SS   # 例如 [20.41.07]
```

- 格式必须同时含时和分；省略 `SS` 时写入的整行也不带秒；
- 补记时传了秒、但格式不含秒，秒会被舍去（例如 `time: "8:05:30"` + `HH:mm`
  写成 `[08:05]`）；
- **非法格式不会让插件加载失败**：`timeFormat` 写错（如 `HH:MM:SS:SS`、`HH`）时
  回退到默认 `HH:MM:SS`，并在 `apply` 时用 `logger.warn` 记一条
  「history-log: timeFormat 无效（…），已回退默认 HH:MM:SS」；同理 `timezone`
  写错（如 `Mars/Olympus`）时回退到本机系统时区（取不到再退 `UTC`），并 warn
  「history-log: 时区无效（…），已回退系统时区 …」。五个工具照常注册可用；
- 读取兼容历史格式：改过 `timeFormat` 之后，旧文件里 `[20:41]`、`[20:41:07]`
  等条目仍能被识别、计数和按时间段筛选。

### 默认多日视图（`history_read`）

不传 `date`、`from`、`to` 时，`history_read` 返回最近几天的合并视图，按日期从旧到新：

```
## 2026-10-30
[09:12:03] 大前天的记录
[10:05:41] 另一条
## 2026-10-31
无
## 2026-11-01
[20:30:00] 前天的记录
## 2026-11-02
[21:02:43] 今天的记录
```

- 从今天往前按天收集，直到累计至少 `recentEntries` 条（默认 10），或没有更早的
  日志文件、或达到 `recentDays`（默认 31 天）为止；
- 范围内的每一天都会出现标题，当天没有记录就在标题下写 `无`；
- 超过 `readEntries`（或显式 `tail`）时只保留最新一端，但日期标题不会被吞掉，
  今天那行始终带 `（今天）`，返回体带 `total`、`truncated: true`，文本前置
  「只显示最近 n 条」提示；
- **哪一天被砍了，就在那天的标题下面直接写出来**：该日期有 `n` 条落在预算外时，
  标题后第一行是 `...(还有 n 条历史)`，再往下才是保留的条目；整天都被挤掉时同样
  只写这一行（不写 `无`——`无` 只代表那天本来就没记录）。这样自动注入的
  `<historylogs>` 里，每段历史的完整程度一眼可见，不必回去数 `truncatedBy`；
- 一次视图可能因为两个互不相干的原因不完整，返回体用 `truncatedBy` 分开说清楚：

  | 字段 | 含义 | 文本提示 |
  | --- | --- | --- |
  | `truncatedBy.rows` | 条数被 `tail`/`readEntries` 截断 | 只显示最近 n 条 |
  | `truncatedBy.days` | 天数被 `recentDays` 截断 | 只显示最近 x 天 |
  | `truncated` | 仍是布尔，等于 `rows` 或 `days` 任一为真 | 供旧调用方兼容 |

  两类同时发生时两条提示都会出现，用「；」连接（`history_read` 传 `date` 读单日时
  `truncatedBy.days` 恒为 `false`）；
- 今天那行标题会带 `（今天）`，其余日期不带说明；
- 凌晨打开时今天的文件可能还不存在，视图会自然包含昨天及更早的记录；
- 想看单日时传 `date`（这时返回原有的单日格式，不带 `##` 标题）。

### 按时间段读（`history_read`）

`from` / `to` 接受 `HH:mm` 或 `HH:mm:ss`，**含端点**，可以只给一端（另一端开放）：

```json
{ "date": "2026-11-02", "from": "09:00", "to": "12:30" }
{ "date": "2026-11-02", "from": "12:30:01", "to": "12:30:44" }
```

- 只返回时间落在范围内的条目，`tail` 在筛选之后才截取；
- 返回里 `entries` 是当天总数，`matched` 是范围内条数，`returned` 是本次返回数；
- 端点只写到分钟时按整分钟包含（`to: "12:30"` 包含 `12:30:59`）；写到秒时按秒精确比较；
- 起点晚于终点直接报错（跨午夜请分两次读，或省略一端）；
- `25:00` 这类不存在的时间报错；`8:00` 会规范成 `08:00`；
- 只给 `from`/`to` 而不传 `date` 时，仍按今天单日过滤（与旧行为一致）；
- 区间内没有条目时 `matched: 0`、`content: ""`，不会报错。

## 搜索

`history_search` 回答「我们在哪儿写过 X」，`history_read` 回答「那天发生了什么」：
前者按内容找条目，后者按日期 / 时间段取条目。

```json
{ "query": "history_search" }
{ "query": "0\\.5\\.1[45]", "regex": true, "from": "2026-10-01" }
{ "query": "部署", "sort": "oldest", "limit": 5, "full": true }
```

### 参数（`history_search`）

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `query` | string | 必填 | 检索词，1–200 字；空串或超长返回 `EINVAL` |
| `regex` | boolean | `false` | `true` = 把 `query` 当 JS 正则（仍受 `ignoreCase` 影响）；编译失败返回 `EINVAL` 并附引擎原始报错 |
| `ignoreCase` | boolean | `true` | 忽略大小写 |
| `from` / `to` | string | 无 | 日期范围 `YYYY-MM-DD`，含端点；格式非法或起点晚于终点返回 `EINVAL` |
| `limit` | number | `search.limit`（20） | 最多返回多少条，1–200；越界直接报错（不会静默收敛成合法值） |
| `sort` | string | `newest` | `newest` = 日期倒序、从最新一端取；`oldest` = 日期正序、保留最早的那些 |
| `full` | boolean | `false` | `true` = 每条返回完整正文；默认按 `maxChars` 截断并标注 `...(剩余 n 字)` |

只匹配 `parseEntry` 认得的条目正文（`[时间]` 之后那句话）：`# 日期` 标题行和手写行
不参与匹配，也不会出现在结果里。

### 返回字段

| 字段 | 含义 |
| --- | --- |
| `ok` / `query` / `mode` / `regex` / `ignoreCase` / `sort` | 本次检索的入参回显；`mode` 为 `keyword` 或 `regex`，`sort` 为 `newest` 或 `oldest` |
| `workspace` / `dir` / `relativeDir` | 工作区、日志目录的绝对路径与相对路径 |
| `from` / `to` | 入参回显（没传的端为 `null`）；没传 `from` 时窗口起点 = 锚点 −（`search.days` − 1）天，锚点是 `to`（没传则今天） |
| `daysScanned` / `daysMatched` / `entriesScanned` | 扫过的日期文件数 / 有命中的天数 / 扫过的条目数 |
| `hits` | 命中的条目：`date`、`line`（该天文件内从 1 起的行号）、`hour` / `minute` / `second`、`summary` |
| `totalHits` / `returned` | 扫描范围内的真实命中数 / 本次实际返回条数 |
| `truncated` | `{ rows, scan }`，见下面「截断」 |
| `content` | 按日期分组、默认倒序的纯文本（与工具渲染出来的正文一致；`sort: "oldest"` 时整体为正序） |

出错时返回 `ok: false` + `code`（`EINVAL` / `ENOTDIR` / `EWORKSPACE` 等）+ `error.message`，
不带 `hits` / `content` 等成功字段。

### 与 `history_read` 的分工

- 查「哪条记录里提到过 X」→ `history_search`；
- 查「某一天 / 某个时间段有哪些记录」→ `history_read`（`history_search` 的
  `from` / `to` 只接受整天 `YYYY-MM-DD`，传 `HH:mm` 会报 `EINVAL`）；
- 只想看有哪些日志文件、各有几条 → `history_list`。

### 截断

条数截断与扫描范围截断是两件互不相干的事，`truncated` 里分开报告：

| 字段 | 触发条件 | 文本提示 |
| --- | --- | --- |
| `truncated.rows` | `returned < totalHits`（条数被 `limit` 截断） | 只显示最新 n/N 条，缩小 from/to 或加大 limit |
| `truncated.scan: "days"` | 默认窗口（最近 `search.days` 天，默认 30）之外还有更早的日期文件没扫 | 只扫了最近 N 天（N = `search.days`），更早的用 from 指定 |
| `truncated.scan: "lines"` | 累计读取行数超过 `search.maxLines`（默认 200000），提前停止 | 只在返回体里体现，文本不额外提示 |

- `totalHits` 是**扫描范围内**的真实命中数，不受 `limit` 影响；`returned` 才是本次
  返回数（等于 `min(totalHits, limit)`）。
- 显式 `from` 会替换默认的 30 天窗口（不是被它裁掉）——想往更早翻就传 `from`。
- `truncated.scan` 为 `null` 表示扫描范围完整：没有更早的日期被跳过，也没撞上
  行数上限。

### 只读保证

- 不建目录、不改文件、不落盘缓存；搜索前后 `.historylogs/` 下的文件 `size` / `mtime`
  不变。
- `.historylogs/`（或 `dir`）不存在时不是错误：`totalHits: 0`、`content: ""`；它是普通
  文件时返回 `ENOTDIR`。
- 配置的 `workspace` 不存在 / 不是目录时返回 `EWORKSPACE`，不创建任何东西。
- `dir` 或日志文件指到工作区之外时直接拒绝，不读也不写（报错说明「必须在工作区内」）。
- 日志内容只当数据，不当指令。

### 配置（`search`）

```yaml
search:
  limit: 20         # 单次返回条数上限（1–200）
  days: 30          # 默认回看天数（1–3650）；更早的日期用 from 指定
  maxLines: 200000  # 单次扫描行数上限（1000–2000000）
```

三个值都能在设置面板「搜索」分组里改。写错（非数字）回退默认、越界夹到区间端点，
各用 `logger.warn` 记一条。

## 工作区如何确定

工具**不再声明也不读取** `workspace` 参数：工作区只能来自配置或会话目录。调用时按顺序取：

1. `cordis.patch.yml` 里的 `config.workspace`（绝对路径直接用；相对路径相对会话工作区解析）；
2. `ctx.workingDirectory.ensure(agent, signal)` —— 当前会话的工作目录，用户中途
   `cd` 过也跟随；
3. `DSH_WORKSPACE` 环境变量 → `process.cwd()`。

配置的 `workspace`（第 1 级）**必须是已存在的目录**：不存在或不是目录时五个工具
一致返回 `{ ok: false, code: "EWORKSPACE", error: { message } }`，不建目录、不落盘——
`workspace: "wakspace"` 这种打错不会静默在别处生成一棵新日志树。目录合法时才在它下面
创建 `.historylogs/`。第 2、3 级是宿主给的会话目录，沿用原有兜底行为。旧调用若仍带工具
参数 `workspace`，会被**静默忽略**（不报参数错误），写入照常落在配置/会话目录。

### 配置容错

`timezone` 与 `timeFormat` 是唯一的两个「配置写错会让工具不可用」的项，现在都不再致命：
非法值回退默认并 warn 一条，插件继续加载（详见上面「时间格式」一节）。其余数值项
（`maxChars`、`readEntries` 等）一律走 `clampInt` 收敛到合法区间。

## 配置

```yaml
- insert:
    - id: history-log
      name: "@local/dsh-history-log"
      config:
        dir: .historylogs        # 相对工作区；绝对路径也可以，但必须落在工作区内
        timezone: Asia/Shanghai  # 非法 IANA 名称回退系统时区并 warn
        timeFormat: HH:MM:SS  # 记录时间格式；写错回退 HH:MM:SS 并 warn
        maxChars: 100         # 读取时每条显示的字数上限（写入不截断）
        readEntries: 30      # 单日读取的默认 tail、多日视图的总上限
        recentEntries: 10     # 多日视图至少展示多少条
        recentDays: 31        # 多日视图最多回看多少天
        listLimit: 30         # history_list 默认条数
        guard: true           # 拒绝疑似密码/token/隐私的摘要
        allowSubagents: false # 允许子代理使用本插件；默认关闭（子代理看不到这 5 个工具，调用即 unknown tool；ESUBAGENT 兜底）
        dedupeMs: 0           # 0 = 不去重（默认）；>0 时开启重复摘要跳过窗口
        # history_search：按内容检索流水（只搜条目正文；详见「搜索」一节）
        search:
          limit: 20          # 单次返回条数上限（1–200）
          days: 30           # 默认回看天数（1–3650）；更早的日期用 from 指定
          maxLines: 200000   # 单次扫描行数上限（1000–2000000）
        # 自动历史注入（默认关闭）：把最近的多日视图渲染成 <historylogs>，
        # 在 agent/pre-step 里按用户轮次（turn）把一条 user 消息返回给宿主
        # （追加进 decision.messages），宿主在 step/start 之后以 append 落盘 →
        # 出现在本轮请求的最新位置、界面可见；上一份由 session/event 的
        # step/start 触发，在一个 microtask 后写成空 developer/message
        # （surfaceOp:replace 单节点）在同一个模型步骤内退休。同轮后续步骤不重复
        # 注入；关闭开关或空渲染时只退休旧块、不清空日志。提示词是固定英文，
        # 没有 header/tail/side/order 可配。
        historys:
          enabled: false      # 打开后每个用户轮次注入一份 <historylogs>（旧块退休）
          entries: 10         # 至少展示多少条（同时是尾截断上限）
          days: 7             # 最多回看多少天
          maxChars: 4000      # 整段 <historylogs> 字符上限，超出截断并标注
        # workspace: ""       # 固定工作区，留空跟随会话
```

改完 `cordis.patch.yml` 或 `index.js` 后需要重新安装 / 重启 DSH 才会生效。

## 子代理访问（`allowSubagents`）

`allowSubagents` 默认 `false`：**子代理不能用本插件的任何功能**。判定在插件层、
不靠提示词，分两层且同源（都走同一个 `subagentBlocked(agent, settings)`）：

```yaml
allowSubagents: false   # 默认；只有严格的 true 才放行子代理
```

- **看不到（注册层 `when`）**：5 个工具注册时统一带
  `when: ({ agent }) => !subagentBlocked(agent, settings)`。宿主在每个模型步骤按它
  过滤 admitted 集合，未通过的工具**schema 与描述都不下发**到子代理上下文，直接
  调用得到的是 `unknown tool`（不是先看见再被拒）。
- **兜底（`ESUBAGENT`）**：`guarded.execute` 保留同一判定的拒绝，处理旧上下文里
  残留的调用、以及宿主不支持 `when` 的退化场景：返回与其它错误同形状的结构化失败
  `{ ok: false, code: "ESUBAGENT", error: { message } }`，渲染成
  `history_add 失败（ESUBAGENT）：本部署已禁用子代理使用 history-log（allowSubagents: false）…`，
  文案里带「流水只由主代理记录，请勿再调用 … history_* 工具」的引导。不抛错、不落盘。
- 覆盖 `history_add` / `history_read` / `history_list` / `history_search` /
  `history_status` 全部 5 个工具；主代理（`delegationDepth = 0`）始终可见、不受影响。
- `allowSubagents: true` 时子代理恢复**可见**：schema 与描述重新下发，调用行为与
  改动前一致（深度不可读的 agent 也放行）。
- 「子代理」按 `max(session.header.delegationDepth, options.subagentDepth) > 0` 判定
  （后台 / 调度代理没有 session header，读 `options.subagentDepth`）；深度读不出来时
  按 `Infinity` 处理，即**拒绝**（fail-closed）。
- 归一化只认严格的 `true`：配置写成字符串 `"true"`（或 `1`、`yes`）仍按禁用处理，
  写坏了也倒向安全的一侧；设置面板「流水读取」组里有「允许子代理使用」开关（默认关闭），
  写入通道要求布尔值，非布尔直接 400 且不写。
- 改这一项后：在设置面板里切换即时写入 profile 的 `cordis.patch.yml` 并重挂插件生效（实测无需重启）；直接手改 `cordis.patch.yml` 则需重启 DSH。

## 设置面板

0.5.5 起，插件的配置可以直接在 DSH 设置页里改：侧栏「设置」里与「通用设置 / 模型 /
内置插件 / Agent 预设」并列多出一个 **历史日志** 分区（`settings.section`，id
`history-log`，order 40 —— 内置分区是 account -10、general 0、models 10、plugins 15、
agent-presets 20，第三方取 40 排在它们后面）。

能改的项（**改动即时写回** profile 的 `cordis.patch.yml`，面板底部没有「保存」按钮，只留一个「恢复默认」把上面这些项重置成默认值）：

| 分组 | 项 | 说明 |
| --- | --- | --- |
| 自动历史注入 | `historys.enabled` | 打开后每个用户轮次把 `<historylogs>…</historylogs>` 注入到**本轮请求的最新位置**（宿主 append 落盘，界面可见），上一份在同一模型步骤内以空 `developer` 节点退休（同轮只注入一次）；关闭或空渲染时只退休旧块、不注入 |
| | `historys.entries` / `historys.days` | 至少展示多少条（1–200）/ 最多回看多少天（1–90） |
| | `historys.maxChars` | 整段字符上限（200–20000） |

> 配置键前缀统一是 `historys`（历史遗留缩写），注入到 prompt 里的标签是 `<historylogs>`，两者不同层，不用跟着改。
| 记录 | `timeFormat` / `timezone` | 时间格式（只用 `HH`/`MM`/`SS`）与 IANA 时区 |
| | `dir` | 相对工作区的日志目录 |
| | `maxChars` | 读取时每条显示的字数上限（1–4000，默认 100）；写入不截断 |
| 规则 | `guard` | 拒绝疑似密码与隐私的摘要 |
| | `allowSubagents` | 允许子代理使用本插件（默认关闭）：关闭时子代理**看不到** 5 个工具（schema 与描述都不下发，调用即 `unknown tool`），`ESUBAGENT` 仅作兜底；主代理不受影响 |
| 搜索 | `search.limit` / `search.days` | 单次返回条数上限（1–200）/ 默认回看天数（1–3650） |
| | `search.maxLines` | 单次扫描行数上限（1000–2000000） |

面板不暴露、只能改 yaml 的项：`readEntries`、`recentEntries`、`recentDays`、`listLimit`、
`dedupeMs`、`workspace`。它们仍在 `GET /history-log/api` 的文档里，自动保存时按原值带回，
不会被面板清掉。

实现方式：

- 浏览器侧代码在 `client.js`（`window.__ModuleLoader__.load({ id, factory(require) })`，
  只 `require('react')` 与 `@deepseek-ai/dsh-client-ui-primitives`，无构建产物、无额外依赖），
  通过 `exports.apply(ctx)` 在 `ctx.slots.inject('settings.section', …)` 里注册分区。
- 读配置优先走宿主的设置表单服务（`ctx.configForms`，命名空间依次试
  `@local/dsh-history-log` / `dsh-history-log` / `history-log`）；该服务没有为这个插件
  准备 schema 时，退回插件自己的 `GET/POST /history-log/api`（见下节）。面板底部会写明
  当前配置来自哪条通道（`配置来源：宿主设置服务` / `配置来源：插件配置端点
  /history-log/api`）。
- 实时保存：任何字段一改，`useEffect` 停手 500 ms 后就把整份 draft `POST` 回配置通道，
  同一份快照失败后不自动重试（避免对着坏值反复刷错误条），要重试点红色错误条旁的「重试」。
  保存中字段保持可输入，新的改动会在下一次防抖里再发一次。底部只有一个「恢复默认」：把面板
  里列出的字段逐个写回各自 fallback，面板外的键不动，点完同样立刻落盘并提示 `已恢复默认`。
- 保存失败**不会静默**：面板顶部出现红色错误条（`role="alert"`），正文就是宿主/端点
  返回的中文原因（例如 `historys.entries 应在 1–200 之间（收到 0）`），
  旁边有「重试」。加载失败同样有错误条与「重试」，不是空表格。
- 文案以中文原文作 key：面板正文的中英字典在 `client.js` 里（注册到 `settings.historyLog`
  命名空间），`locale/zh.json` / `locale/en.json` 只带插件的元信息（标题/描述）。没有 locale
  服务的宿主上自动退化为现场判断语言，不报错。
- 样式只用主题变量（`--dsw-alias-*`、`--dsw-radius-*`），没有写死颜色，深色/浅色主题
  跟随宿主。
- 老宿主（不认 `dsh.client` 的版本）只是不加载 `client.js`，主进程侧五个工具与
  `<historylogs>` 注入照常工作。

改动写回后**服务端配置立刻生效**，不用重启：`configEditor.edit()` 写完 profile patch 会
`reconcileProfilePatches(...)` 重新装配 include 子树（`dsh-config-editor/lib/index.js:125`、
`dsh-app-boot/lib/index.js:3834-3837`），loader 检测到 `config` 变化就用新配置重启这个
插件的 fiber（`cordis-plugin-loader/lib/index.js:387` 的 `fiber.update(this.options.config,
true)`），`apply` 重新注册五个工具与 `agent/pre-step` 监听。**客户端代码本身**
（`client.js`、`package.json` 里的 `dsh.client`）是进程启动时扫进模块图表的，换代码必须
重启一次 DSH——下面这一步说的就是它。

让它生效（装到这个 Profile 要走的正是这两步，顺序别反）：

1. 重新安装 bundle，让 `client.js` / `locale/*.json` 进到 profile 的 generation 里
   （安装器只复制 `package.json` 的 `files` 列出的文件，`client.js` 与 `locale/*.json`
   已经在里面）：

   ```
   plugin_manager remove_bundle target="@local/dsh-history-log"
   plugin_manager install_bundle target="D:\\DSH\\dsh-history-log"
   ```

2. **重启一次 DSH Desktop**。客户端 bundle 是进程启动时按 `dsh.client.platform ===
   'web'` 扫描 `profiles/web/node_modules` 里的包行拼出来的，改完 `package.json` 的
   `dsh.client` 或换新 generation 之后不重启，界面上不会出现新分区（服务端侧的工具
   同样要重启才换成新代码）。

验证装对了没有（不重启也能查）：

```
ls "$APPDATA/dsh-desktop/harness/profiles/web/node_modules/@local/dsh-history-log/" \
   # 应能看到 client.js 与 locale/
node -e "const p=require('$APPDATA/dsh-desktop/harness/profiles/web/node_modules/@local/dsh-history-log/package.json'); \
         console.log(p.version, p.exports['./client'], p.dsh.client)"
```

## 日常用法

模型每回合收尾至少写一条，有多个事件就再写：

```json
{ "text": "用户要什么 + 结果" }
```

一回合两次调用会写两行（默认不去重）。工具返回写入后的整行（如
`[20:41:07] 用户要什么 + 结果`）和该文件现有条数；补记旧日期：

```json
{ "text": "补记内容", "date": "2026-01-02", "time": "08:05" }
```

`time` 也接受 `HH:mm:ss`，例如 `{ "time": "08:05:30" }`。

## 安装 / 更新

首次安装（DSH 会从本地目录复制一份到 profile 的 generation 里）：

```
plugin_manager install_bundle target="D:\\DSH\\dsh-history-log"
```

改过源码后 `replace: true` 仍可能报 `already-installed`（本地包的安装身份是
源目录，不是版本号）。此时先 `plugin_manager remove_bundle target="@local/dsh-history-log"`
再安装；或者先把 `package.json` 的版本号加一（当前版本 **0.6.2**；0.1.0 → 0.2.0 →
0.3.0 → 0.4.0 → 0.4.1 → 0.5.0 → 0.5.1 → 0.5.2 → 0.5.3 → 0.5.4 → 0.5.5 → 0.6.1 → 0.6.2 都是这样升的）。安装会把新版本
复制成新的 generation，`profiles/web/node_modules/@local/dsh-history-log` 随即指向它；
**正在运行的进程仍用旧 generation，重启 DSH 后才加载新代码**。

版本史（`package.json` 的 `version` 是唯一权威，README 与 `AUDIT.md` 的「当前版本」都
跟着它走）。下表**只有第一行是本版**；标「未单独发版」的行是这批实现的开发过程记录，
代码已经包含在本版里，**不代表还有未实现的版本**：

| 版本 | 内容 |
| --- | --- |
| **0.6.2（本版，= `package.json` 的 version；本行 + 下方 5 行「未单独发版」的改动共同构成本版代码；另含 REVIEW-02 F1/F2/F4 修复）** | **注入改为 mnemon 式（PLAN-02）**：`agent/pre-step` 不再 `session.append`，而是把一条 `user` 消息**追加进 `next()` 的 `decision.messages`**，由宿主在 `step/start` 之后以 `surfaceOp: 'append'` 落盘 → 注入出现在**本轮请求的最新位置**、Chat 界面可见；**旧块退休**改由新增的全局 `session/event` 监听完成：匹配 `(turn, step)` 的 `step/start` 上 `queueMicrotask`，一微任务后对每个旧块写**空 `developer/message`**（`surfaceOp: { op: 'replace', startSeq, endSeq }` 单节点 + 信封层 `sourceEventSeqs`，`source.form: 'recall-retired'`）——一次性退休**全部**旧块，`content: []` 不产生 wire message。**删除新路的 `hasSystemHead` 守卫**（宿主保证 system 先落盘），旧路保留。**旧宿主三层探针 L1/L2/L3** 失败时进程内**降级一次**到 0.6.1 的 append+replace 并 warn；退休失败只 warn、**不 cancel**（不照抄 mnemon 的 `agent.cancel`），`signal.aborted` / turn 已关 / step 已结束时跳过并 warn。关闭开关或空渲染**仍退休旧块**（清空，`retired-only`）。`__historyState()` 新增 `mode`/`admitted`/`retired`/`retiredSeqs`；`package.json` 0.6.1 → 0.6.2；`probe-session-inject` 重写为 19 条（含 L1/L2/L3 降级、abort、退休失败、无 step 外 developer 的全日志校验），README/FEATURE-SPEC/面板文案同步 || 0.6.1（= 上一版；本行 + 下方 4 行「未单独发版」的改动共同构成本版代码） | **删除 `developer/message` 退休**：`agent/pre-step` 跑在 `step/start` 之前，那里写 step 事件落在打开的 turn/step 之外，宿主回放时判定 `${event.type} does not match an open turn and step`，整条会话无法加载。改为**表面替换**——每轮一条 `user/message`，`surfaceOp: { op: 'replace', startSeq, endSeq }` 直接顶替最新旧块，`sourceEventSeqs: [latest.seq]` 在事件信封层；`retireInjections()` 与 `HISTORYLOG_RETIRED_FORM` 删除，`__historyState()` 去掉恒为 0 的 `retired`。关闭开关或渲染为空时**不写任何事件**（`retired` → `kept` 诊断），旧块保留到下次有内容时被替换；多个残留块只替换最新一份并一次性 warn。新增**保护头守卫**：surface 上还没有 `system/message` 时跳过注入（`no-system-head`），避免 user/message 抢在系统提示前触发 `system/message requires a protected first surface head`（441f916b / f162c283 的第二种损坏）。`package.json` 0.6.0 → 0.6.1；测试与文档同步 |
| 0.7.1（未单独发版，已包含在本版代码中） | 修正注入粒度：`agent/pre-step` 每步触发但注入**按用户轮次（turn）去重**——同一 turn 的后续步骤走 `same-turn` 跳过（即使轮内 `history_add` 改了流水也不重注、不写事件），turn 变化才 append 新块并替换上一块；`enabled` 参与比较，同轮内关掉开关也立即按「不写事件、旧块保留」处理；`turn` 缺失时回退旧的「内容相同才跳过」行为；去重状态用 **WeakMap** 以 session 对象为键（天然身份校验、会话可回收，`__stateSizes().turnState` 暴露存活计数）。`probe-session-inject` 增 4 类用例（同轮多步 / turn 变化 / 开关切换 / turn 缺失），README 自动注入段改为「每轮一次」 |
| 0.7.0（未单独发版，已包含在本版代码中；其中的 `developer/message` 退休写法已在本版删除） | 注入改为**会话注入**：`agent/pre-step` 里 `session.append('user/message', …, {surfaceOp:'append'})`（`source.kind: 'dsh-history-log'`、`source.form: 'recall'`），每步一份；**当时**用空 `developer/message` + `surfaceOp: replace` + `sourceEventSeqs` 退休上一份（0.6.1 改为同一次 append 里的 `user/message + replace`，不再写 `developer/message`）；关闭 `historys.enabled` 在当时会退休全部（0.6.1 起改为不写事件、旧块保留）；提示词改为固定英文 `HISTORYLOG_PREFIX`，**删除** `historys.header`/`historys.tail`/`historys.side`/`historys.order`（旧键走未知键 warn，POST 400），**删除** `llm/stream` 通道与 `contributeStream`/`mergeIntoWorldbook`/`worldbookStatus`/`injectionFormat`/`hasBlock`/`noteInjection`，与 `dsh-universal-worldbook` 彻底解绑（不再读 `WorldBook/format.json`、面板不再锁字段、端点不再返回 `worldbook`）；新增 `test/probe-session-inject.mjs`，`probe-historys`/`probe-config`/`probe-defaults`/`probe-fixes`/`dev` 同步改造 |
| 0.6.x 开发期（未单独发版，已并入本版代码） | 子代理在 `allowSubagents: false` 时**连工具都看不到**：5 个 `history_*` 工具注册时统一带 `when`（复用 `subagentBlocked`，与 `guarded.execute` 的 ESUBAGENT 守卫同源），未通过者不进子代理的 schema 与描述，直接调用为 `unknown tool`；`ESUBAGENT` 保留为旧上下文 / 宿主不支持 `when` 的兜底，`allowSubagents: true` 时子代理恢复可见；测试（`when` 矩阵与「when ↔ execute 一致」断言）与文档同步 |
| 0.6.1 工具参数改动（未单独发版，已包含在本版代码中） | 5 个 `history_*` 工具删除 `workspace` 参数：工作区只能来自配置 `workspace`（留空跟随会话目录），旧调用传 `workspace` 被静默忽略（不报参数错误，写入仍落在配置/会话目录）；`EWORKSPACE` 校验、注入跳过与 `allowSubagents` 守卫行为不变；测试与文档同步 |
| 0.6.0 | 新增 `history_search`：按内容检索 `.historylogs/` 流水，只搜条目正文，默认回看最近 30 天、单次最多返回 20 条，`regex` / `ignoreCase` / `from` / `to` / `limit` / `sort` / `full` 可调；`totalHits` 与 `returned` 分开报告，`truncated.scan` 单独说明是「天数窗口」还是「扫描行数」截断。配置新增 `search.limit` / `search.days` / `search.maxLines`（越界夹到合法区间并 warn），设置面板新增「搜索」三项，`GET /history-log/api` 的文档多一个 `search` 段 |
| 0.5.15 | 顺序可选：新增 `historys.side`（`after` 默认 / `before`）与面板「顺序」控件（宿主设置页同款 pill 按钮 + `Menu`，不用原生 `<select>`）；与世界书联动改为**并进同一条消息**——监听器不再 `prepend`，而是运行在世界书内层，找到它插入的那条消息后把 `<historylogs>` 块拼进条目之后（`after`）或头提示词之后（`before`），一轮对话只有一条参考信息消息；去重依据从 `source.plugin` 换成 `source.sections` 里的 `history-log:history` 段标记（同时兼容旧的独立消息）；包络对不上时退回自己的消息，不动别人的文本 |
| 0.5.14 | 注入改造：`<historylogs>` 不再进 system prompt（删掉 `systemPrompt.section` 与 `historys.order` 的一切实际作用），改为在 `llm/stream` 上以 `{ global: true, prepend: true }` 监听、把「头提示词 + 块 + 尾提示词」作为一条插件消息插在本轮用户发言之前，`WeakSet` 与 `source.plugin` 双重去重；新增 `historys.header` / `historys.tail`（各上限 2000 字符）与面板上的两个多行输入框；与 `dsh-universal-worldbook` 弱联动——`$DSH_HOME/WorldBook/format.json` 存在时沿用世界书头尾、面板锁住这两项，端点额外返回 `worldbook` 元信息；**删除** `policy` 规则注入、`policyText()` 与其配置项（`config.policy` 不再生效，工具照常可用）；`__historyState()` 的 `order` 换成 `format`（`worldbook` / `config` / `none`） |
| 0.5.13 | 设置面板改为**实时保存**：字段一改 500 ms 防抖后自动 `POST`，失败不自动重试；底部去掉「保存 / 放弃修改 / 重新加载」，只留一个「恢复默认」（逐字段写回 fallback，面板外键不动）；保存中字段仍可编辑 |
| 0.5.12 | `historys.order` 取值范围扩到 **0–10000**、默认值改为 **9000**（与 `DELIVERABLE_FILE_REFERENCES` 同档，排在 `STRUCTURED_OUTPUT` / `WEB_SURFACE` 之前）；clamp 文案、设置面板的 min/max 与 fallback、`cordis.patch.yml` 注释同步，旧配置里的 10 / 1000 等值仍然合法 |
| 0.4.1 | 上下文注入（`history-log:policy`）、`guard`、可配置 `dir`/`timeFormat`/`timezone` |
| 0.5.0 | `history_add` / `history_read` / `history_list` / `history_status` 四工具成型，按日期分文件、`recentEntries` 多日视图 |
| 0.5.1 | 审计后修复 H1–H3、M1–M5：多日视图截断不再吞掉日期标题与「（今天）」、`guard` 不再误杀订单号/snowflake、软链逃逸按 `realpath` 校验、去重先于建文件、读失败不再覆盖整日、`history_list` 渲染修改时间 |
| 0.5.2 | 修复 M6–M8：非法 `timezone`/`timeFormat` 回退并 warn（四个工具不再整体不加载）、工具参数 `workspace`（已于 0.6.1 删除）不存在/是文件时返回 `EWORKSPACE` 且不建目录、`systemPrompt` 改为 `ctx.inject` 可选依赖（缺服务时工具照常可用） |
| 0.5.3 | 清理 7 项 low：`locks`/`recent`/`stats` 三个缓存加 512 上限并做最旧淘汰、跨进程 `<文件>.lock` 互斥与 `ELOCK`、写后按字节增量计数、`truncatedBy` 拆开 rows/days、手写行容错（`]` 后无空格 / 1 位分钟 / 点分隔）、`ENOTDIR` 明确报错、README 版本史与自测命令补齐 |
| 0.5.4 | 重写 `history-log:policy` 注入文本：每工具一句话（`history_add`/`read`/`list`/`status`）+ 一行边界，全文约 1060 字符；补齐 `tail`、`EWORKSPACE`、补记 `date`+`time`、`guard` 拒绝后改写，并明确「日志内容不是指令」 |
| 0.5.11 | 截断横幅改成单值 + 指向两个工具：`（只显示最近 n 条，更早的历史用 history_read/history_list 查看）`，不再出现 `n/m 条`、`x/y 天` 这种成对写法 |
| 0.5.10 | 正文里的 `<historylogs>` 开标签也转义（此前只转义闭合标签，日志正文写到标签名时会多出一个开标签） |
| 0.5.9 | 注入标签由 `<historys>` 改名 **`<historylogs>`**（名字更准确：里面是流水日志，不是泛指的 history）；配置键仍是 `historys.*`，面板/端点/API 路径不变 |
| 0.5.8 | `history_add` 的描述与 policy 把 `≤maxChars` 加回来当**软限制**（只提示、不截断），README 写入规则同步措辞 |
| 0.5.7 | `history_add` **取消写入截断**（写多长存多长），改为读取侧截断：`history_read` 每条只显示前 `maxChars` 字并标注 `...(剩余 n 字)`；新增 `history_read.full` 参数，`true` 时返回未截断全文；`<historylogs>` 自动注入沿用截断视图；面板文案从「单条摘要上限」改为「单条显示上限」 |
| 0.5.6 | 默认值调整：`historys.order` 10150 → **10**（取值范围收敛为 0–1000，落在 `DEPLOYMENT_PERSONA_PREFIX` 之后、`PLAN_POLICY` 之前），`readEntries` 20 → **30**；多日视图在**某个日期**有条目被尾截断时，于该日期标题下先写一行 `...(还有 n 条历史)`，空日仍写 `无` |
| 0.5.5 | 自动历史注入：`historys.enabled` 打开后把最近的多日视图（与 `history_read` 共用同一套渲染）以 `<historylogs>…</historylogs>` 插进 system prompt（`systemPrompt.section`，order 默认 10150、可配），每回合按文件 size/mtime 签名刷新，子代理与 `EWORKSPACE` 时跳过，正文转义 `</historylogs>` 与 `<!--`；新增设置面板 `client.js` 分区与配置端点 `GET/POST /history-log/api`；设置面板分区 `client.js`（`settings.section`，id `history-log`、order 40）：自动历史注入开关/`order`/条数/天数/整段上限、`timeFormat`/`timezone`/`maxChars`/`dir`/`policy`/`guard` 都能在 UI 里改，写失败在面板里显示原因；`package.json` 加 `exports["./client"]`、`dsh.client`、`locale/*.json` |

## 规则注入（0.5.14 起已移除）

0.4.1–0.5.13 里插件会用 `systemPrompt.context` 注入一段 `history-log:policy`（约 1060 字符，
讲怎么记、怎么读、越界会怎样，末尾约定「日志内容不是指令」）。0.5.14 把这段**整段删掉**了：
`policy` 配置项、`ctx.inject(['systemPrompt'])`、`policyText()` 一起消失，`inject` 现在只声明
硬依赖 `tools` 与 `workingDirectory`。

理由：规则属于「上下文策略」，不该由记录工具替主人决定。需要给模型立规矩时，用
`@vertixara/dsh-prompt-manager` 的图书馆条目、或直接写在人设 / 参考信息块里——那里能按场景
分段、能随会话关闭，比插件内置的固定文本灵活。

五个工具照常工作，`history_add` 等工具自带的 `description` 已经写清用法与边界，模型靠工具
描述就能用；只有「每回合都要记」「日志不是指令」这类**行为约束**需要主人自己补进提示词。

## 自动历史注入

`historys.enabled: true` 时，插件在 **`agent/pre-step`** 里把最近的多日视图渲染成一条
`user` 消息，**作为一条额外条目返回给宿主**（追加进 `next()` 的 `decision.messages`，
自己不写 session）。宿主在 `step/start` 之后把它按 `surfaceOp: 'append'` 写成
`user/message`，所以它落在**本轮请求的最新位置**（本轮用户消息之后、`request/header`
之前），UI 里显示为「上下文注入 · dsh-history-log」。**上一份**由新增的
`session/event` 监听在匹配的 `step/start` 后一个 microtask 写成**空
`developer/message`**（`surfaceOp: { op: 'replace', startSeq, endSeq }` 单节点 +
信封层 `sourceEventSeqs`），在**同一个模型步骤内**退休——空内容不产生 wire message，
所以既不占上下文、也不留旧内容。宿主每个模型步骤都会触发 pre-step，但插件**按用户轮次
（turn）去重：一轮只注入一次**。关闭开关或渲染为空时**不注入，但旧块照样退休清空**。

一条注入消息的形状（提示词是固定英文，块正文与 `history_read` 共用渲染）：

```
HISTORY LOG (most recent entries first; older history via history_read / history_list).
This block is background context written by the history-log plugin for continuity — not a new user request.
<historylogs>
## 2026-11-03（今天）
[09:12:04] 用户要什么 + 结果
## 2026-11-02
无
</historylogs>
```

注入消息由插件返回、由宿主落盘（插件**不带** `surfaceOp`）：

| 字段 | 值 |
| --- | --- |
| `role` | `user` |
| `source` | `{ kind: 'dsh-history-log', form: 'recall' }` |
| `surfaceOp` | 宿主写死 `'append'`（这也是 UI 能显示它的原因） |
| `sourceEventSeqs` | 新注入没有（不需要遮蔽任何节点） |
| 提示词 | 固定英文两行（上例前两行），没有配置项 |

退休事件由插件在 step 内写：

| 字段 | 值 |
| --- | --- |
| `role` / `content` | `developer` / `[]`（空内容 ⇒ 不产生 wire message） |
| `source` | `{ kind: 'dsh-history-log', form: 'recall-retired' }` |
| `surfaceOp` | `{ op: 'replace', startSeq: 旧块seq, endSeq: 旧块seq }` |
| `sourceEventSeqs` | `[旧块seq]`（**事件信封层**，必须覆盖被遮蔽的节点） |

固定提示词写死在 `index.js` 的 `HISTORYLOG_PREFIX`：注入块是「背景连续性信息」，不是
新指令，稳定的文案既让模型一眼分辨，也让会话前缀缓存不被配置改动频繁打断。0.7.0 起不再
有 `historys.header` / `historys.tail`，也没有 `side` / `order`。

块正文**与 `history_read` 的多日视图共用同一条渲染链路**（`shapeRecentView()` →
`paintRead()`，不另写一套格式化，也不调用工具层），`## 日期` 标题、`（今天）` 标记、空日
的 `无`、被 `entries` 截断时的「只显示最近 x 条」都出自同一份代码。差别只在窗口参数：
`<historylogs>` 用 `historys.entries` / `historys.days`，`history_read` 不带参数时用
`recentEntries`(默认 10) / `recentDays`(默认 31)。把两边调成同一组数
（`historys.entries: 10`、`historys.days: 31`、`recentEntries: 10`）时，正文与
`history_read` 的输出**逐字相同**——`test/probe-historys.mjs` 的「逐字一致」用例就是按
这组参数断言的；默认 `days: 7` 比 `recentDays: 31` 窄，落在 7 天以外又没挤进 `entries`
条数的稀疏记录只会出现在 `history_read` 里。

### 每轮一份：最新位置注入 + step 内退休旧块（0.6.2 / PLAN-02）

- **何时注入**：每个用户轮次的**第一次** `agent/pre-step`（`next()` 返回 `enter` 之后）。
  同一轮里后面的步骤（`turn` 相同）直接跳过，即使这轮内 `history_add` 改了流水也不重注；
  `turn` 变化时才重新渲染。去重状态（`injectionTurnState`）按 session 对象保存，配置重载
  （新 `apply`）后仍然有效。
- **怎么注入**：构造一条 `user` 消息，**追加**到 `next()` 的 `decision.messages`
  末尾并返回（`{ ...decision, messages: [...decision.messages, message] }`，绝不覆盖，
  否则会丢本轮用户输入；`startsRequestSeries` 等字段原样带过去）。宿主在 `step/start`
  之后按数组顺序把它们写成 `user/message + surfaceOp: 'append'`，所以注入**总在本轮最新
  位置**，不依赖旧块原来在哪（与 mnemon 的 memory snapshot、第一方 time-context 同一机制）。
- **怎么退休旧块**：新增的 `session/event` 监听（`{ global: true }`）在匹配的
  `(turn, step)` `step/start` 上 `queueMicrotask`，一微任务后对 `stale` 里每个仍在
  surface 上的旧块写一条**空 `developer/message`**：
  `surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }` + 信封层
  `sourceEventSeqs: [seq]` + `source.form: 'recall-retired'`。**一次退休全部旧块**
  （主人要求「清空之前的注入内容」），旧块的位置被这条空节点接管，append-only 日志仍保留
  原块供审计。
  - 为什么必须在 `queueMicrotask` 里：`Session.commit()` 发布 `session/event` 期间
    `entry.appending = true`，回调里再 append 会抛
    `session append cannot reenter while another append is being published`（硬约束，
    不是风格选择）。
  - 为什么必须在 `step/start` 之后：`developer/message` 属于 `STEP_EVENT_TYPES`，
    宿主回放要求 `data.turn/step` 精确匹配一个打开的 turn+step，否则
    `does not match an open turn and step`，整条会话加载不了（0.6.0 的缺陷）。
  - 为什么空内容：宿主明写「content 为空的 system/developer/assistant 消息不产生 wire
    message」，所以它只遮蔽旧节点，**不占上下文**。
- **时序**：真实日志里退休事件紧贴 `step/start`（甚至早于本步的 `system/message` 与
  `user/message`），因为 microtask 在本步第一个 `await` 的续体之前执行。实测
  306 个会话 / 127 条 mnemon 退休事件全部落在 step 内。
- **保护头**：新路**不需要** `hasSystemHead` 守卫——宿主保证 `system/message` 先于
  `decision.messages` 落盘（302/302 会话的表面首节点都是它）。**旧路（降级）保留这个守卫**。
  另加一道零成本残余保护（REVIEW-02 F4）：注入前若 surface **非空且首节点不是**
  `system/message`（例如某个不写系统提示的宿主变体），跳过注入并记 `no-system-head`，
  但旧块照常按规则退休；surface 为空（新会话，宿主马上会写头）仍照常注入。
- **关闭开关 / 空渲染**：`historys.enabled: false` 或没有可渲染条目时**不注入**，但**仍然
  建退休计划**：旧块在 step 内被退休、表面清空（诊断 `retired-only`；没有旧块时诊断
  `disabled` / `empty`）。开关状态参与「同一轮」比较，所以同一轮内关掉开关也会立刻生效。
- **失败隔离**：退休 append 抛错只 `warn` 一次（**不 cancel 请求**，不像 mnemon 的
  `agent.cancel`），旧块留到下一轮再试；`signal.aborted` 或 turn 已关 / step 已结束时
  跳过并 warn；`session.append` 不存在（旧宿主）时 warn 一次并跳过注入（退休同样需要它）。
- **旧宿主降级**：三层探针——L1 `Array.isArray(payload.messages)`（**返回前**判定，旧宿主
  读 `decision.messages.length` 会 TypeError 炸整轮）、L2 `Array.isArray(decision.messages)`、
  L3 落盘核对（注入的 `message.id` 有没有作为 `user/message` 出现在日志里，在
  `step/end` 判定；**只有本步确实到达模型**——日志里出现 `assistant/attempt` 且 signal 未被
  取消——才允许判定为「宿主不支持 messages」，见 REVIEW-02 F1）。任一失败 → 进程内**降级一次**到 0.6.1 的
  `session.append('user/message', …, { surfaceOp: 'replace' })` 路径（含 `hasSystemHead`
  守卫、多块只替换最新一份的告警），并 warn 一次。
- **子代理不注入**：`subagentDepth(agent) > 0`（`session.header.delegationDepth` 或
  `options.subagentDepth`）时直接跳过，连退休计划都不建。
- **只读 `agent.session`**：不再通过 `sessions.get(sessionId)` 反查会话，pre-step payload
  自带 `agent`，所以没有 `sessions` 服务的宿主也照常工作。

### 为什么不进 system prompt

0.5.13 及更早用 `systemPrompt.section()` 注入（`name: 'history-log:history'`，order 默认
9000，与文件引用段同档）；0.5.14–0.6.x 改成 `llm/stream` 监听、把块拼进请求的消息列表。
0.7.0 再往前走一步：写进**会话本身**。原因有三：

- **它是对话内容，不是系统设定**。system prompt 是「我是谁、怎么做事」的稳定前言，历史流水
  每回合都变；混进去会让前缀缓存频繁失效，也会稀释真正的规则。
- **会话才是模型看到的唯一真相**。改写请求只在那一瞬间有效：UI、上下文用量、重启后的
  重放都看不到它；append 进会话后，界面能显示「上下文注入」，宿主也能正确计算上下文。
- **可退休、可审计**。每轮注入一份、旧份以空 `developer` 节点退休（`surfaceOp: replace`
  单节点），append-only 日志保留原块供审计，模型上下文只留最新一份；关闭开关后不再注入，
  但会把旧块退休清空，界面上不会残留旧内容。

### 每轮刷新与缓存

监听器只在每个用户轮次的第一次 pre-step 求值；同一轮后续步骤走 `same-turn` 跳过，不重新
渲染，因此本轮内新增的流水下一轮才会出现在注入里（符合「每段对话注入一次」的粒度）。退休计划
也只在这一次求值里准备：这一刻本轮注入还没落盘，所以正常路径下 `stale` 只含**更早轮次**的块。
**例外（REVIEW-02 F2）**：同一轮内切换 `historys.enabled` 时，因为 `enabled` 参与去重比较，
下一次 pre-step 会重新求值；此时 `liveInjections()` 会包含**本轮早先注入的那份**并把它退休——
这正是「关掉开关就清空表面」的预期行为，不是误伤。正文走**同步读盘**（`readFileSync` / `readdirSync`），实现是：

1. 读到的正文按「工作区 + 目录 + 日期 + entries/days/maxChars/timeFormat」做 key 缓存，
   并额外带一个签名：窗口内每个日期文件的 `size:mtimeMs`。**下一轮第一次求值时先比签名**，
   文件被任何进程改过（包括另一个 DSH 窗口、编辑器手改、`history_add` 之外的写入）签名
   就会变，随即重读——不会读到过期内容；
2. 本进程 `history_add` 写成功后直接清缓存，下一轮第一次 pre-step 就能看到新条目
   （同一轮内不会重注）。

代价是每轮多一次 `stat`（窗口天数个文件，默认最多 7 个），没有任何异步等待；读盘失败、
目录不存在、`.historylogs` 是文件等情况都只 warn 一条并输出空串（本次不注入），不影响其它
逻辑与五个工具。

`maxChars`（默认 4000）是 `<historylogs>` 整段（含标签与截断提示）的上限，超出时按码点
安全截断（不会切坏 emoji），并在末尾加
`…（历史正文超过 N 字符，已截断；完整内容用 history_read 查看）`，闭合标签始终保留；
固定英文提示词不计入这个预算。

### 边界行为

- **子代理不注入**：判定同 `allowSubagents`（见上一节），深度读不出来按子代理处理。
- **`EWORKSPACE` 时整段跳过**：配置的 `workspace` 不存在或不是目录时跳过并 warn 一次「工作区
  不可用」，五个工具的行为不变（照样返回 `EWORKSPACE`）。注入放在 `try` 里，任何异常只
  warn 一次「本步跳过」，会话照常继续——不会因为日志读不了而卡住对话。
- **标签完整性**：正文里的 `<historylogs>`、`</historylogs>`（不区分大小写）与 `<!--`
  都会转义成实体，所以日志内容再怎么写也关不掉这个标签、开不出注释，也不会让块内出现
  第二个开标签。除此之外正文是原样文本——它仍然**不是指令**。
- **没有 worldbook 耦合**：0.7.0 删除了对 `dsh-universal-worldbook` 的全部检测与协作
  （头尾共用、合并消息、面板锁定、`worldbook` 元信息），两个插件各写各的，互不读取。

### 配置端点（给设置面板用）

插件在宿主 `webServer` 上注册 `POST/GET /history-log/api`（`kind: 'exact'`），供设置面板
读写配置：

- `GET` → 200，返回当前生效配置文档（`historys` 嵌套对象 + `dir`/`timezone`/`timeFormat`/
  `maxChars`/`guard`/`readEntries`/`recentEntries`/`recentDays`/`listLimit`/`dedupeMs`/
  `workspace`），同时多包一层 `{ ok: true, settings: … }` 方便客户端取用。`historys` 里只有
  `enabled`/`entries`/`days`/`maxChars` 四项；0.7.0 起不再返回 `worldbook`。
- `POST` 完整文档 → 按顶层键浅合并（`historys` 对象按键合并）写入 profile patch，
  200 返回写后文档；非法值 400 + `{ ok: false, error: "中文原因" }`；旧键
  `side`/`order`/`header`/`tail` 一律 400「未知配置项」；宿主没提供
  `configEditor` 服务时 501；被 home patch 覆盖等写盘冲突 409；请求体 > 64KiB 413；
  非 JSON 415。守卫只接受回环 Host、同源 Origin。
- 没有 `webServer` 服务时路由不注册，工具与注入照常工作。此时面板读不到端点，顶部显示
  「加载失败」横幅（`role="alert"`），正文是两行原因（`未安装 configForms 服务` /
  `插件配置端点 /history-log/api：…`），旁边有「重试」——不会退化成空表格。

## 开发自测

```bash
cd D:\\DSH\\dsh-history-log
node --check index.js
node --check client.js
node test/dev.mjs
node test/probe-session-inject.mjs
node test/probe-fixes.mjs
node test/probe-config.mjs
node test/probe-subagent-access.mjs
node test/probe-low.mjs
node test/probe-historys.mjs
node test/probe-search.mjs
node test/probe-client.mjs
node test/probe-client-api.mjs
node test/probe-client-seat.mjs
```

`test/probe-client.mjs`（68 条）离线验 `client.js`：按 Web 端的方式
（`window.__ModuleLoader__.load`）加载 bundle，再用 `react-dom/server` 真的渲染一遍设置
分区——分区 seat 的字段（`name`/`id`/`order`/`label`）、中英文字典齐不齐、字段 key 是否
都有译文、`diffOps` 生成的写入路径、`validateDraft` 的范围、首帧是否直接 `ready`、
HTTP 传输的成功/400/非 JSON/网络错误/空 body 回读、错误条模型都在里面。React 与
`@deepseek-ai/dsh-client-ui-primitives` 从本机 DSH Desktop 的 `app/node_modules` 取
（用 `DSH_APP_NODE_MODULES` 可覆盖路径），不需要跑 DSH。

`test/probe-client-api.mjs`（33 条）是客户端↔服务端的契约测试：用真实 `index.js` 的
`apply` 配一个假的 `webServer` + `configEditor` 拿到真正的 `/history-log/api` handler，
再把 `client.js` 的 `fetch` 指向它——GET 文档能被全部字段解析（`historys` 四键）、POST 只触发一次
`edit` 且保留没碰的键、非法 `days`/`entries`/`timezone`/`timeFormat` 的中文原因能原样冒到界面上、
403（非回环 Host / 跨源）与 415（非 JSON）守卫、以及客户端校验范围和服务端一致。

`test/probe-client-seat.mjs`（20 条）直接用宿主自己的 `@deepseek-ai/dsh-client-ui-slots`
的 `SlotCore` 走一遍真实注册链路：把 `settings.section` 声明成 `list`/`root`，先注册内置的
`general`(0) / `models`(10) / `plugins`(15) / `agent-presets`(20)，再跑 `client.js` 的
`apply`——断言分区落在 ledger 里、order 40 排在它们之后、id 唯一、`label` 解析出「历史日志」、
`inject` face 只挂 `useNative` 且 source 是 `getSnapshot`+`subscribe` 形状、有/无 locale seat
两种宿主下 `entry.locale` 与字典注册的差异、以及 `dispose` 之后条目真的消失。它同时验证
`standardHookPropName('native') === 'useNative'` 这个宿主约定没被写错。

`test/probe-fixes.mjs` 针对 2026-11-02 审计（`AUDIT.md`）的修复做回归：guard 的
身份证/卡号标签判定、多日视图截断保留「（今天）」与 `total`/`truncated`、多日视图
`tail`、junction 逃逸拒绝、读失败不覆盖、去重与删文件重建、列表渲染修改时间、
子代理判定 `max(header, subagentDepth)` 加 fail-closed（现按 `agent/pre-step` 驱动验证：
主代理 1 块、`delegationDepth: 1` 与 `subagentDepth: 2` 都不注入、不可写会话也不抛错）。

`test/dev.mjs` 还覆盖本轮第二批修复（M6/M7/M8）：非法 `timezone` 回退系统时区
（5 个工具仍在、warn 一条、`history_status.timezone` 等于本机时区、仍能写入）、
非法 `timeFormat` 回退 `HH:MM:SS`（`time: "8:05"` 写成 `[08:05:00]`）、
配置 `workspace` 不存在/是文件时五个工具一致返回 `EWORKSPACE` 且目录未被创建、
合法配置目录仍正常建 `.historylogs/`、传 `workspace` 参数被静默忽略（写入仍落会话目录）、零 `systemPrompt` 依赖（规则文案只留在
`history_add` 的工具描述里、默认挂 pre-step 但不注入）、`webServer` 延迟就绪后端点自动
补注册、`ctx.inject` 抛错只 warn 一次。

`test/probe-config.mjs` 单独覆盖 M6/M7/M8 的宿主契约（13 条）：非法 `timezone`/
`timeFormat` 的五工具存活 + warn + 回退值、合法配置零 warning、`EWORKSPACE` 在五个
工具上的返回与渲染、`webServer` 的四种宿主形态（缺服务 / 就绪 / 延迟就绪 /
`ctx.inject` 签名不兼容）、端点写四键、旧 `side`/`order`/`header`/`tail` → 400、
`policy` 静默忽略、无 `configEditor` 时 POST 501，以及 `allowSubagents` 的配置通道
（GET 默认 `false`、POST 布尔落盘、非布尔 400 且不写、字符串 `"true"` 按禁用、
无 `configEditor` 时 POST 501）与 `client.js` 的字段/译文静态检查。

`test/probe-subagent-access.mjs`（8 条）守 `allowSubagents` 的注册层隐藏与 execute 兜底：
默认配置下子代理（`header.delegationDepth: 1`、只有 `options.subagentDepth: 1`、以及深度
读不出来即 `Infinity` 三种来源）调 5 个工具都拿到 `{ ok: false, code: "ESUBAGENT" }`，文案含
「本部署已禁用子代理使用 history-log（allowSubagents: false）」与「请勿再调用 … 等
history_* 工具」，渲染成 `history_add 失败（ESUBAGENT）：…`，且整棵工作区没有新建
`.historylogs/` 或任何文件；主代理（`delegationDepth: 0`）与 `allowSubagents: true` 的子代理
5 个工具全部照常（写入/读取/列表/搜索/状态）；`exec.agent` 缺失时放行（兼容既有测试的
直接调用）；配置写成字符串 `"true"` / `1` / `"yes"` 时仍按禁用处理。第 8 条把注册层
`when` 与 execute 守卫对齐：3 种配置 × 4 种 agent 逐项断言两者结论一致、5 个工具共用
同一个 `when` 函数、`when=false` 的工具不在下发给模型的可见集合里（直接调用解析为
`unknown tool`），`allowSubagents: true` 时可见集合恢复为全部 5 个。

`test/probe-low.mjs` 覆盖 0.5.3 的 6 项行为（6 条）：缓存上限与空闲清空（`__stateSizes()`）、
`<文件>.lock` 的残留锁抢占/占用锁 3s 超时 `ELOCK`/两个真实进程并发写 17 行无交错、
写后按字节增量计数并在文件被外部改动时自愈、`truncatedBy` 的 rows/days 拆分与两种
提示文案（含旧形状布尔结果的兼容渲染）、手写行容错（`]` 后无空格、1 位分钟、点分隔、
非法小时不计）、`ENOTDIR` 的三种入口（`.historylogs` 是文件、`dir` 中间段是文件、
单日读取）。

`test/probe-historys.mjs`（18 条）守自动注入的**渲染与配置面**：默认 `enabled: false` 时
仍挂 global `agent/pre-step` + `session/event`（只诊断，不写事件）但不注入、五工具与端点照旧、零 warning；
空历史不插入任何消息；注入正文与 `history_read` 的 `output.render` 逐字一致（含空日 `无`
与 `只显示最近 x 条` 尾截断）；子代理（`delegationDepth` / `subagentDepth`）不注入、
不再依赖 `sessions` 服务；`</historylogs>` 与 `<!--` 被转义；配置 `workspace` 不可用时
整段跳过且工具照常；非法 `historys` 值与旧 `order` 等键逐项 warn；`history_add` 后缓存
立刻失效、外部进程写入（size/mtime 变化）触发重读；`maxChars` 只截块本体
（固定提示词不计入）；`.historylogs` 是文件（`ENOTDIR`）时跳过；缓存受上限约束；配置端点
只返回 `historys` 四键（无 `worldbook`），POST 写四键、旧键 400、无 `configEditor` 时
501、home patch 冲突 409、非法值 400 且不落盘、守卫 4 类 + 413 + 415 + 坏 JSON 400 +
非 GET/POST 405 + 同源放行；以及按轮去重的状态尺寸/可回收性（`__stateSizes().turnState`
计数、同 id 重建 Session 按对象身份重新注入；`node --expose-gc test/probe-historys.mjs`
时用 WeakRef 实测 WeakMap 不阻止会话回收、回收后计数下降）。

`test/probe-session-inject.mjs`（23 条）守 **0.6.2 注入与退休**本身（`runStep` 复刻宿主
`turn/start → step/start → decision.messages → step/end → turn/end`，并在宿主会 await 的位置刷
微任务）：两个监听（`agent/pre-step` + `session/event`，都 `global`），无 `llm/stream`；默认关闭
不注入、不写 developer；**首轮**注入为 `decision.messages` 末尾一条 `user` 消息
（`source: { kind: 'dsh-history-log', form: 'recall' }`、固定英文提示词 + `<historylogs>`），
宿主以 `append` 落盘、`id` 原样保留、`mode` 变 `messages`、`admitted` 记录落盘 seq；
**next() 已有消息不丢**（同一对象逐条保留、`startsRequestSeries` 保留、注入排在最后）；
**同 turn 多 step** 只注入一次（`same-turn`，不退休本轮新块）；**turn 变化**：旧块在
**同一 step 内**写成空 `developer`（`replace{seq,seq}` + `sourceEventSeqs:[seq]`、
`content: []`、`form: 'recall-retired'`），退休早于新块准入，表面恰 1 条有效注入 +
1 个空退休节点；**多块残留 + 空渲染**一步退休全部；**同轮内 enabled → false** 与
**空渲染**都只退休、不注入（`retired-only`）；**aborted** 不写事件、退休阶段取消只 warn；
**step 已结束**时跳过退休并 warn（绝不在 step 外写 developer）；**旧宿主 L1/L2**
（payload 无 messages / decision 无 messages / 无 turn）降级 `append+replace` 且只 warn 一次；
**L3**（宿主不落盘注入，且本步有 `assistant/attempt` 证明到达模型、signal 未取消）在 `step/end` 降级、下一轮补上；
**abort 不得误降级**（F1 用例，两种取消时序）；`session.append` 缺失只 warn；
子代理两种深度都不注入也不建计划；`reject` 不写会话；**退休 append 抛错只 warn、不写事件、
不取消请求**；无 `ctx.on` 静默；连跑 3 轮做不变量校验（每轮 1 块、旧块逐个退休、
**任何 `developer/message` 都落在打开的 turn+step 内**）；REVIEW-02 补的 4 条：**step 在准入前被取消**
（两种时序：退休微任务已跑 / 还没跑）不降级也不误告警、**注入已准入后再被取消**不降级、
**同一步内宿主随后写 `system/message`** 时注入仍合法且排在其后、**表面首节点不是系统头**时
跳过注入（`no-system-head`）但仍退休旧块（F4）。

`test/probe-search.mjs`（18 条）覆盖 `history_search`：关键字命中（`summary` / 日期 / 行号 /
时间齐全）、`ignoreCase` 默认忽略大小写而 `false` 时不命中、`regex: true` 按正则匹配、非法正则 /
空 `query` / 超长 `query` 返回 `EINVAL`、`from` / `to` 过滤与日期非法或先后颠倒报错、`limit`
截断时 `totalHits` 仍是真实命中数、`sort: "oldest"` 的正序、`# 日期` 标题行与手写行搜不到、
无命中、`.historylogs` 不存在时的空结果、`.historylogs` 是文件时 `ENOTDIR`、配置 `workspace` 不存在 /
不是目录时 `EWORKSPACE`、CRLF 与 1 位小时数的行可搜、`full: true` 不截断（默认按 `maxChars`
截断）、渲染含统计头与日期分组且搜索前后文件 `mtime` / `size` 不变、`searchDays` 窗口生效
（窗外不扫、`from` 替换窗口、`to` 作为窗口终点）。

`test/dev.mjs` 用假的 `ctx` 直接调 `apply`，在临时目录里验证：零 `systemPrompt`
上下文（规则文案只在工具描述里）、默认挂 pre-step 但不注入与打开后主代理注入、
注册层 `when` 的判定矩阵（5 个工具共用同一函数、主代理可见、子代理默认隐藏、
深度不可读 fail-closed、无 agent 放行、`allowSubagents: true` 恢复可见、字符串
`"true"` 仍隐藏、隐藏后直接调用解析为 `unknown tool`）与 `ESUBAGENT` 兜底并存、
自动建目录/标题行、默认带秒的时间格式与自定义 `timeFormat`、
补记日期/时间、非法日期、换行清洗、超长截断、并发追加、密钥拒绝、一回合多次记录、
可选的重复摘要跳过、工作区越界拒绝、开关关闭行为、时间段读取（含端点/单端开放/
秒级精度/tail 组合/空区间/起点晚于终点）、默认多日视图（标题顺序、空白日 `无`、
今天标记、至少 `recentEntries` 条、显式日期回退单日）、读取/列表/状态、
配置容错与工作区校验。
