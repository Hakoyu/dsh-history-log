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

时间默认 `HH:MM:SS`（可配置，见「配置」）；新文件自动带标题行；并发写同一文件时按文件串行（不会交错）。一回合可以写多条，工具不会把同一回合的多次调用合并。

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
| `regex` | boolean | `false` | `true` = 当 JS 正则（仍受 `ignoreCase` 影响）；编译失败 `EINVAL` |
| `ignoreCase` | boolean | `true` | 忽略大小写 |
| `from` / `to` | string | 无 | 日期范围 `YYYY-MM-DD`，含端点；非法或起点晚于终点 `EINVAL` |
| `limit` | number | `search.limit`（20）| 1–200；越界直接报错（不会夹到端点） |
| `sort` | string | `newest` | `newest` = 日期倒序取最新；`oldest` = 日期正序留最早 |
| `full` | boolean | `false` | `true` = 完整正文；默认按 `maxChars` 截断 |

只匹配条目正文（`[时间]` 之后那句话）：`# 日期` 标题行与手写行不参与，也不出现在结果里。
返回 `hits`（`date`、`line`、`hour`、`minute`、`second`、`summary`）、`totalHits`（扫描范围内
真实命中数，不受 `limit` 影响）、`returned`（本次返回条数）、`truncated.{rows,scan}`、
`daysScanned` 与 `content`。不会创建或修改文件。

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
        timeFormat: HH:MM:SS     # 写错回退 HH:MM:SS 并 warn
        maxChars: 100            # 读取时每条显示上限（写入不截断）
        readEntries: 30          # 单日读取默认 tail、多日视图总上限
        recentEntries: 10        # 多日视图至少展示多少条
        recentDays: 31           # 多日视图最多回看多少天
        listLimit: 30            # history_list 默认条数
        guard: true              # 拒绝疑似密码/token/隐私的摘要
        allowSubagents: false    # 允许子代理使用本插件；默认关闭
        search: { limit: 20, days: 30, maxLines: 200000 }
        historiesInjection: { enabled: false }  # 自动历史注入（默认关闭）
        # workspace: ""         # 固定工作区，留空跟随会话
```

| 键 | 默认 | 范围 / 说明 |
| --- | --- | --- |
| `workspace` | `""` | 固定工作区；留空跟随会话目录（见「工作区」） |
| `dir` | `.historylogs` | 日志目录，相对工作区；绝对路径必须落在工作区内 |
| `timezone` | `Asia/Shanghai` | IANA 时区；写错回退系统时区并 warn |
| `timeFormat` | `HH:MM:SS` | `HH`/`MM`/`SS`，分隔符可换；写错回退默认并 warn |
| `maxChars` | `100` | 1–4000；读取时每条显示上限，写入不截断 |
| `readEntries` | `30` | 1–1000；单日读取默认 `tail`、多日视图总上限 |
| `recentEntries` | `10` | 1–200；多日视图至少展示的条数 |
| `recentDays` | `31` | 1–365；多日视图最多回看的天数 |
| `listLimit` | `30` | 1–500；`history_list` 默认条数 |
| `guard` | `true` | 拒绝疑似密码 / token / 隐私的摘要（显式 `false` 才关） |
| `allowSubagents` | `false` | 严格 `true` 才放行子代理；默认子代理看不到这 5 个工具 |
| `search.limit` / `days` / `maxLines` | `20` / `30` / `200000` | 1–200 / 1–3650 / 1000–2000000；返回条数上限 / 回看天数 / 扫描行数上限 |
| `historiesInjection.enabled` / `entries` / `days` / `maxChars` | `false` / `10` / `7` / `4000` | 自动历史注入：打开后每个用户轮次注入一份 `<historylogs>`；1–200 条 / 1–90 天 / 整段 200–20000 字符（详见 [DEVELOPMENT.md](DEVELOPMENT.md)） |

旧配置键 `historys` 仍可读：缺少 `historiesInjection` 时按旧键生效，并 warn 一条提示迁移（`historys 已改名为 historiesInjection，请更新配置`）；设置面板与端点写入只落新键。

数值项一律收敛到合法区间；非法 `timezone` / `timeFormat` 回退默认并 warn，不会让插件加载失败；改完 `cordis.patch.yml` 或 `index.js` 后需重新安装 / 重启 DSH 才生效。

## 工作区

按顺序取：`config.workspace`（绝对路径直接用，相对路径相对会话工作区解析）→ 会话工作目录
（用户中途 `cd` 也跟随）→ `DSH_WORKSPACE` → `process.cwd()`。配置的 `workspace` 必须是
已存在的目录：不存在或不是目录时五个工具一致返回 `ok: false` + `error.message`，不建目录、
不落盘，也不会在别处生成新日志树；目录合法时才在它下面创建 `.historylogs/`。

## 安装 / 更新

```
plugin_manager install_bundle target="D:\\DSH\\dsh-history-log"
```

改过源码后 `replace: true` 仍可能报 `already-installed`（本地包身份是源目录，不是版本号）：
先 `remove_bundle target="@local/dsh-history-log"` 再装，或先把 `package.json` 版本号加一；
安装只复制成新的 generation，**正在运行的进程仍用旧 generation，重启 DSH 后才加载新代码**。
完整步骤（`client.js` / `locale` / 重启验证）见 [DEVELOPMENT.md](DEVELOPMENT.md)，版本史见 [CHANGELOG.md](CHANGELOG.md)。
