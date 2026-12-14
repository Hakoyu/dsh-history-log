# DEVELOPMENT — dsh-history-log 开发与实现说明

开发与实现说明；使用文档见 [README.md](README.md)，版本史见 [CHANGELOG.md](CHANGELOG.md)。
本文件从原 README 拆出：正文保持原文（含表格与代码块），只把配置工作区不可用的表述改成
中性描述，并去掉对已不存在的历史审计 / 规格文档的引用。

## 时间格式（`timeFormat`）

默认 `HH:MM:SS`。占位符为 `HH`（时）、`MM`（分）、`SS`（秒，可省略），分隔符可用
`:`、`.`、`-`、`_`、`/` 或空格，大小写不敏感：

```yaml
timeFormat: HH:MM:SS   # 默认，例如 [20:41:07]
timeFormat: HH:mm      # 例如 [20:41]
timeFormat: HH.MM.SS   # 例如 [20.41.07]
timeFormat: HH/MM/SS   # 例如 [20/41/07]（0.7.1 起实现与文档一致）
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

## 默认多日视图（`history_read`）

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

## 按时间段读（`history_read`）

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
| `regex` | boolean | `false` | `true` = 把 `query` 当 JS 正则（仍受 `ignoreCase` 影响）；编译失败返回 `EINVAL` 并附引擎原始报错；危险构造（嵌套量词 / 交替后量词 / 连续量词）同样 `EINVAL`，见「正则安全与扫描预算」 |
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
| `scans` | 顶层数组：本次扫描的所有中止原因（`days` / `lines` / `budget`，可多项共存） |
| `content` | 按日期分组、默认倒序的纯文本（与工具渲染出来的正文一致；`sort: "oldest"` 时整体为正序） |

出错时返回 `ok: false` + `code`（`EINVAL` / `ENOTDIR` 等）+ `error.message`，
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
| `truncated.scan: "lines"` | 累计读取行数超过 `search.maxLines`（默认 200000），提前停止 | 已达扫描行数上限，缩小日期范围或提高 `search.maxLines` |
| `truncated.scan: "budget"` | 单次调用的 5s 扫描预算耗尽，提前停止 | 超过 5 秒扫描预算，缩小日期范围或改用关键词 |

- `totalHits` 是**扫描范围内**的真实命中数，不受 `limit` 影响；`returned` 才是本次
  返回数（等于 `min(totalHits, limit)`）。
- 显式 `from` 会替换默认的 30 天窗口（不是被它裁掉）——想往更早翻就传 `from`。
- `truncated.scan` 取**实际中止原因**（`lines` 或 `budget`），没有中止时才是 `days`；
  为 `null` 表示扫描范围完整：没有更早的日期被跳过，也没撞上行数上限或预算。
  顶层 `scans` 是数组，把同时发生的截断完整列出（`days` / `lines` / `budget` 可共存）。

### 正则安全与扫描预算

`regex: true` 先做零依赖的静态检查（`dangerousRegexReason`），命中下列构造直接 `EINVAL`，
提示「改用关键词或简化正则」，不会进入匹配：

- 分组内含量词或交替，且分组后紧跟量词（`(a+)+`、`(a|a)*`、`(\w+){2,}`）；
- `{m}` / `{m,n}` / `{m,}` 统一按**上界**判大范围重复（0.7.2）：`{m}` 的上界是 `m`、`{m,n}`
  取 `n`、`{m,}` 视为无穷，上界 ≥ 2（含无穷）算重复。所以 `(a+){30}`、`(a{10})+`、
  `(a{2,}){20}`、`(a+){2}` 都拒，`(ab){2}`、`a{1,1}` 照常放行——0.7.1 只认带逗号的
  `{m,n}`，`{m}` 这类固定重复因此整体绕过了检查；
- 连续量词（`**`、`*+`、`+*`、`?*` 等明显写错的组合）：所有合法量词（含 `?`、`{1}`、
  `{0,1}`）都会进入「量词态」，`a?+`、`a?*`、`a{0,1}+` 同样报「连续量词」；单个 `?` 只当
  惰性修饰，`a??`、`a{0,1}?` 合法（0.7.2 修掉 `a?+` 漏判）；
- 括号失衡等真正非法的写法：仍由 `new RegExp` 编译报错兜底，同样 `EINVAL`。

这是「拒绝典型灾难性回溯写法」的静态规则，不做回溯隔离或子进程执行；合法但复杂的
正则仍可能较慢，所以还有第二道限额：`SEARCH_BUDGET_MS = 5000`（内置常量，**不新增
配置键**）。扫描循环每读完一个日期文件、以及每 512 行检查一次 `Date.now() - started`，
超预算即 `break`，`truncated.scan = 'budget'`。预算**只在行与行之间**（以及文件之间）生效：
单次 `RegExp.test` 是同步调用、无法中途打断，所以灾难性回溯首先由上面的静态拒绝兜底，
`SEARCH_BUDGET_MS` 只给整个扫描读取封顶。路径安全也做了收敛：根目录 `realpath`
缓存一次，日期文件先 `lstat`，非软链直接用已校验目录下的路径读取，只有软链才再走
`assertInside`。

### 只读保证

- 不建目录、不改文件、不落盘缓存；搜索前后 `.historylogs/` 下的文件 `size` / `mtime`
  不变。
- `.historylogs/`（或 `dir`）不存在时不是错误：`totalHits: 0`、`content: ""`；它是普通
  文件时返回 `ENOTDIR`。
- 配置的 `workspace` 不存在 / 不是目录时直接返回失败（配置工作区不可用），不创建任何东西。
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
各用 `logger.warn` 记一条。另有内置的 5s 扫描预算（`SEARCH_BUDGET_MS`），它是常量、
不是配置键，面板里也不暴露；详细规则见「正则安全与扫描预算」。

## 工作区如何确定

工作区只能来自配置或会话目录。调用时按顺序取：

1. `cordis.patch.yml` 里的 `config.workspace`（绝对路径直接用；相对路径相对会话工作区解析）；
2. `ctx.workingDirectory.ensure(agent, signal)` —— 当前会话的工作目录，用户中途
   `cd` 过也跟随；
3. `DSH_WORKSPACE` 环境变量 → `process.cwd()`。

配置的 `workspace`（第 1 级）**必须是已存在的目录**：不存在或不是目录时五个工具一致返回
`{ ok: false, error: { message } }`，不建目录、不落盘——`workspace: "wakspace"` 这种打错
不会在别处生成一棵新日志树。目录合法时才在它下面创建 `.historylogs/`。第 2、3 级是宿主给的
会话目录，沿用原有兜底行为。

## 配置容错

`timezone` 与 `timeFormat` 是唯一的两个「配置写错会让工具不可用」的项，现在都不再致命：
非法值回退默认并 warn 一条，插件继续加载（详见上面「时间格式」一节）。其余数值项
（`maxChars`、`readEntries` 等）一律走 `clampInt` 收敛到合法区间。输出语言已经没有配置项：
旧 `language` 键被静默忽略，语言来自宿主设置（详见下一节）。

## 语言包与宿主语言跟随（i18n）

运行期文案在 `i18n/`——**不是** `locale/*.json`：后者是宿主插件元信息（标题 / 描述），
由宿主按界面语言挑选，和插件输出无关。自 0.10.0 起插件没有 `language` 配置项，
服务端输出与设置面板都跟随 DSH 的界面语言设置。

```
i18n/
  index.js   # 宿主语言解析 + t() + 键集检查
  zh.js      # 中文包（160 键）
  en.js      # 英文包（160 键，回退包）
  check.js   # node i18n/check.js：zh 与 en 的键集必须完全一致
```

- `i18n/index.js` 导出：
  - `languageFromTag(value)`：trim + 小写；`zh` / `zh-*` → `zh`，其它非空字符串一律 `en`
    （插件只带 zh / en 两包，ja / es / fr / de / ru / pt 等按 en）；非字符串/空串 → `null`。
  - `systemLocale()`：`Intl.DateTimeFormat().resolvedOptions().locale`，取不到返回空串。
  - `resolveHostLanguage(ctx)`：宿主语言解析，优先级为
    ① `ctx.get('settings')?.describe({ redactSecrets: true })` 中 `ns === 'locale'` 行的
    `value.preference`；② `ctx.get('configEditor')?.entries()` 中 `options.id === 'locale'`
    或 `options.name === '@deepseek-ai/dsh-client-locale'` 行的 `options.config.preference`；
    ③ `systemLocale()`（`zh*` → zh，其余 → en，取不到 → en）。每一级都可选且包在
    try/catch 里，缺失/非法偏好/读取异常静默落到下一级，绝不 throw、绝不 warn；
    偏好是有效非 zh 字符串（如 `ja`）时直接按 `en`，不再往下回退。
  - `createTranslator(language, { warn })`（`language` 为解析后的 `zh`/`en` 或任意标签，
    经 `languageFromTag` 选包；`warn` 仅供开发 / 测试），以及给检查脚本用的
    `missingKeys()` / `assertBundleKeys()`。
  - 不再有 `LANGUAGES` / `DEFAULT_LANGUAGE` / `normalizeLanguage` / `resolveLanguage`，
    也删除了 `warn.language` 与 `error.config.language` 两个语言专用键（162 → 160）。
  - 不读取 `$DSH_HOME/desktop-locale.json`（桌面壳私有恢复文件，不是公开 API）；
    settings / configEditor 都是可选服务，只经 `ctx.get` 尝试，不加入 `inject` 强依赖。
- `t(key, params)` 用 `{name}` 占位符插值：占位符名必须是字母/下划线开头，`params` 里没有的
  占位符**原样保留**，所以 `historiesInjection.{enabled,maxChars}` 这类字面量不会被破坏。
- **缺键回退**：先在所选语言包里找，找不到退到 `en`；两边都没有就原样返回 key。
  `createTranslator(language, { warn })` 支持可选的 `warn` 回调（开发 / 测试用，同一个
  缺失的 key 只报一次）；生产路径 `readConfig` 调用的是 `createTranslator(locale)`、**没有传
  `warn`**，所以运行期不会因为缺键刷警告。`zh` 与 `en` 的键集由 `node i18n/check.js` 强制一致。
- 键按用途分组：`tool.*`（5 个工具的描述与参数说明）、`error.*`（含 `error.config.*` 与
  `error.http.*`）、`render.*`（工具返回正文与失败渲染）、`inject.*`（注入前言、`（今天）`、
  截断提示）、`warn.*`、`log.*`、`label.*`、`list.*`、`state.*`、`value.*`。
- **不翻译**：工具名、参数名、返回字段与 `code`、`<historylogs>` 标签、`.historylogs` 目录、
  `[HH:MM:SS]` 时间戳与日志前缀 `history-log:`；`truncated.scan` 的 `budget` / `lines` / `days`
  这类枚举值也保持英文（只有说明文案翻译）。

### 配置解析与旧键兼容

- `apply(ctx, config)` 调 `readConfig(config, ctx)`：**先**用 `resolveHostLanguage(ctx)` 解析宿主语言
  并建 translator，再收集 warn——之后所有 warn（时区 / 时间格式回退、数值 clamp、注入相关 warn）
  都已经用选定语言，不会出现「先中文后英文」的混排。
- `settings` 里保留 `locale`（真正使用的语言包 `zh` / `en`，只读诊断）与可变引用 `t`；
  `language` 不再来自 config、不再出现在 `settings` 与配置文档里。`readConfig` 完全忽略旧
  `config.language`（不警告、不影响输出）。
- `GET /history-log/api` 的配置文档不再包含 `language`；`POST` 走 `readConfigPatch`，旧的
  `language` 字段按未知顶层键忽略（不校验、不报错、不写盘）；`editor.edit` 写入任意配置时
  `delete next.language`（与清理旧 `historys` 同理），下次面板保存时从 profile 清掉旧键。
- 面板（`client.js`）删除 `language` 字段、`LanguageRow` / `segmentStep` / `SEGMENT_*` 与
  `.hl-seg*` 样式；面板自身文案继续跟随宿主界面语言（`detectLocale` 取宿主 locale，取不到
  回退 `en`），宿主语言取不到时不报错。

### 热更新（跟随宿主语言切换）

- `apply` 在工具与注入监听之后用 `ctx.effect` 注册两个轻量监听：
  `ctx.on('settings/document-updated', ns => { if (ns === 'locale') refreshLanguage() })` 与
  `ctx.on('app-boot/config-reload', () => refreshLanguage())`（后者是兜底：profile patch
  reconcile 后即使 settings 事件顺序异常也能生效）。两者都只重读偏好，语言不变直接 no-op。
- `refreshLanguage()` 重新 `resolveHostLanguage(ctx)`；变化时：① 更新 `settings.locale` 与
  `settings.t`（所有运行期 `settings.t` 使用点——错误 / 警告 / 注入前言 / 渲染 / 配置端点——
  立即跟随；`configHandler` 每个请求开始才读 `settings.t`，不跨请求缓存）；② 先 dispose 当前
  5 个工具注册，再按 `buildTools()` 以新 `t` 重新构造定义并 `ctx.tools.register`（保持原注册
  顺序、参数结构、同一个 `when` 闭包与 `guarded.execute` 的 ESUBAGENT 守卫）。
- 生命周期：工具注册整体由一个 `ctx.effect(() => { registerTools(); return disposeTools })` 拥有，
  语言监听由另一个 `ctx.effect` 拥有；插件卸载时统一清理当前工具注册与两个监听，
  `disposeTools` 用 splice 清空列表，不会重复释放。
- 不依赖 `loader/volatile-update`（只发给 locale 插件自己的 fiber）和客户端 `locale/change`
  （服务端不可见）。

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
  写坏了也倒向安全的一侧；设置面板「安全与访问」组里有「允许子代理使用」开关（默认关闭），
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
| 自动历史注入 | `historiesInjection.enabled` | **默认开启**（0.7.1 起）：有新输入的轮次把 `<historylogs>…</historylogs>` 注入到**本轮请求的最新位置**（宿主 append 落盘，界面可见），上一份在同一模型步骤内以空 `developer` 节点退休；开启注入时，同一轮输入未变不重复注入、没有新输入时既不注入也不退休；关闭后（有输入时）只退休旧块、不注入 |
| | `historiesInjection.entries` / `historiesInjection.days` | 至少展示多少条（1–200）/ 最多回看多少天（1–90） |
| | `historiesInjection.maxChars` | 整段字符上限（200–20000） |
| 流水读取 | `maxChars` | 读取时每条显示的字数上限（1–4000，默认 100）；写入不截断 |
| | `dir` | 相对工作区的日志目录 |
| | `timeFormat` / `timezone` | 时间格式（`HH`/`MM`/`SS`，分隔符含 `/`）与 IANA 时区 |
| 安全与访问 | `guard` | 拒绝疑似密码与隐私的摘要 |
| | `allowSubagents` | 允许子代理使用本插件（默认关闭）：关闭时子代理**看不到** 5 个工具（schema 与描述都不下发，调用即 `unknown tool`），`ESUBAGENT` 仅作兜底；主代理不受影响 |
| 搜索 | `search.limit` / `search.days` | 单次返回条数上限（1–200）/ 默认回看天数（1–3650） |
| | `search.maxLines` | 单次扫描行数上限（1000–2000000）；另内置 5s 扫描预算（常量） |

> 配置键统一是 `historiesInjection.*`；旧键 `historys` 仍可读（缺失新键时按旧键生效并 warn 提示迁移）。注入到 prompt 里的标签是 `<historylogs>`，两者不同层，不用跟着改。

面板不暴露、只能改 yaml 的项：`readEntries`、`recentEntries`、`recentDays`、`listLimit`、
`workspace`。它们仍在 `GET /history-log/api` 的文档里，自动保存时按原值带回，
不会被面板清掉。

实现方式：

- 浏览器侧代码在 `client.js`（`window.__ModuleLoader__.load({ id, factory(require) })`，
  只 `require('react')` 与 `@deepseek-ai/dsh-client-ui-primitives`，无构建产物、无额外依赖），
  通过 `exports.apply(ctx)` 在 `ctx.slots.inject('settings.section', …)` 里注册分区。
- 页面视觉对齐参考插件 `@copylee/dsh-computer-use`：`.hl-section` 880px 单列、21px 标题、
  副标题 secondary 色；字段按 4 个分组渲染为 `section.hl-card`（自动历史注入 / 流水读取 /
  安全与访问 / 搜索，卡片头是 `h3.hl-cardTitle`）；0.10.0 起删除 `language` 字段与空掉的
  「通用」分组（`language` 的分段控件、键盘函数与 `.hl-seg*` 样式一并删除），共 13 个字段。
  布尔行用 ToggleRow 式两端对齐
  + 宿主 `primitives.Switch`，文本/数字行两列网格、hover 高亮、无行分隔线。文本/数字输入仍是宿主 `primitives.Input`（其 `className` 落在外层
  span 上，`.hl-input` 给外框、`.hl-input input` 覆盖内层字号），`.hl-invalid`/`aria-invalid`
  校验逻辑与 NumberRow 文本同步不变。
- 侧栏导航图标是 DOM 注入式（宿主 `settings.section` 只接受 id/order/label，没有 icon 字段）：
  `installNavIcon()` 扫描 `[role="dialog"] nav button`，给文本为 `历史日志` 或 `History Log`
  的按钮打 `data-dsh-history-log-settings-nav`，由同一份插件样式里的 `mask`/`-webkit-mask`
  规则画 16×16 Lucide `history` 图标（内联 SVG data URI，`background:currentColor` 跟随
  hover/active 颜色）并隐藏原首个子节点；`MutationObserver(document.body, { childList, subtree,
  characterData })` + `requestAnimationFrame` 节流，`ctx.effect` 清理 observer 与属性，
  无 `document` 环境安全跳过。样式仍只有 `<style data-plugin-css>` 一个标签。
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
  返回的中文原因（例如 `historiesInjection.entries 应在 1–200 之间（收到 0）`），
  旁边有「重试」。加载失败同样有错误条与「重试」，不是空表格。
- 文案以中文原文作 key：面板正文的中英字典在 `client.js` 里（注册到 `settings.historyLog`
  命名空间），`locale/zh.json` / `locale/en.json` 只带插件的元信息（标题/描述）。没有 locale
  服务的宿主上自动退化为现场判断语言（取不到按 `en` 显示），不报错。服务端运行期文案
  （工具描述、错误、渲染、注入前言）不在这里，见「语言包与宿主语言跟随（i18n）」。
- 样式只用宿主主题变量（`--dsw-alias-*`、`--dsw-radius-*`），没有写死颜色、不引入参考插件
  私有的 `--dshcu-accent`，深色/浅色主题跟随宿主；所有类名保持 `hl-` 前缀并都在同一份 CSS
  里有声明。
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

1. 重新安装 bundle，让 `client.js` / `locale/*.json` / `i18n/` 进到 profile 的 generation 里
   （安装器只复制 `package.json` 的 `files` 列出的文件，这三项已经在里面）：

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
   # 应能看到 client.js、locale/ 与 i18n/
node -e "const p=require('$APPDATA/dsh-desktop/harness/profiles/web/node_modules/@local/dsh-history-log/package.json'); \
         console.log(p.version, p.exports['./client'], p.dsh.client)"
```

## 日常用法

模型每回合收尾至少写一条，有多个事件就再写：

```json
{ "text": "用户要什么 + 结果" }
```

一回合两次调用会写两行（本版删除了去重窗口，重复摘要不再跳过、各写一行）。工具返回写入后的整行（如
`[20:41:07] 用户要什么 + 结果`）和该文件现有条数；补记旧日期：

```json
{ "text": "补记内容", "date": "2026-01-02", "time": "08:05" }
```

`time` 也接受 `HH:mm:ss`，例如 `{ "time": "08:05:30" }`。

## 安装 / 更新（完整版）

首次安装（DSH 会从本地目录复制一份到 profile 的 generation 里）：

```
plugin_manager install_bundle target="D:\\DSH\\dsh-history-log"
```

改过源码后 `replace: true` 仍可能报 `already-installed`（本地包的安装身份是
源目录，不是版本号）。此时先 `plugin_manager remove_bundle target="@local/dsh-history-log"`
再安装；或者先把 `package.json` 的版本号加一（当前版本 **0.10.0**；0.1.0 → 0.2.0 →
0.3.0 → 0.4.0 → 0.4.1 → 0.5.0 → 0.5.1 → 0.5.2 → 0.5.3 → 0.5.4 → 0.5.5 → 0.6.1 → 0.6.2 → 0.7.0 → 0.7.1 → 0.7.2 → 0.8.0 → 0.8.1 → 0.9.0 → 0.10.0 都是这样升的）。安装会把新版本
复制成新的 generation，`profiles/web/node_modules/@local/dsh-history-log` 随即指向它；
**正在运行的进程仍用旧 generation，重启 DSH 后才加载新代码**。

## 自动历史注入

配置键是 `historiesInjection.*`（旧键 `historys` 仍可读并 warn 提示迁移），注入到 prompt 里的标签是 `<historylogs>`，默认流水目录
是 `.historylogs`——三者不同层，不用跟着改。

`historiesInjection.enabled` **默认 `true`**（0.7.1 起正式默认开启；0.7.0 及更早默认不注入）。开启后，
插件在 **`agent/pre-step`** 把最近的多日视图渲染成一条 `user` 消息，**作为一条额外条目返回
给宿主**（追加进 `next()` 的 `decision.messages`，自己不写 session）。宿主在 `step/start`
之后把它按 `surfaceOp: 'append'` 写成 `user/message`，所以它落在**本轮请求的最新位置**
（本轮用户消息之后、`request/header` 之前），UI 里显示为「上下文注入 · dsh-history-log」。
**上一份**由 `session/event` 监听在匹配的 `step/start` 后一个 microtask 写成**空
`developer/message`**（`surfaceOp: { op: 'replace', startSeq, endSeq }` 单节点 +
信封层 `sourceEventSeqs`），在**同一个模型步骤内**退休——空内容不产生 wire message，
所以既不占上下文、也不留旧内容。

**注入时机是「有新输入才注入」**（0.7.1 并入 PLAN-06）：开启注入时，只有当前轮次出现白名单
输入才注入；没有新输入的轮次（自动续轮、纯上下文刷新）**既不注入、也不退休旧块**，
旧块原样留在 surface 上。有输入但关闭开关或渲染为空时**不注入，但旧块照样退休清空**。判定顺序与白名单见下面
「有新输入才注入（输入闸）」一节。

一条注入消息的形状（提示词随宿主界面语言，上例为英文宿主；块正文与 `history_read` 共用渲染）：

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
| 提示词 | 随宿主界面语言的两行前言（上例为英文），没有配置项；同一语言下固定，prompt 缓存不会被打断；切换宿主语言后由热更新替换 translator |

退休事件由插件在 step 内写：

| 字段 | 值 |
| --- | --- |
| `role` / `content` | `developer` / `[]`（空内容 ⇒ 不产生 wire message） |
| `source` | `{ kind: 'dsh-history-log', form: 'recall-retired' }` |
| `surfaceOp` | `{ op: 'replace', startSeq: 旧块seq, endSeq: 旧块seq }` |
| `sourceEventSeqs` | `[旧块seq]`（**事件信封层**，必须覆盖被遮蔽的节点） |

固定提示词写死在 `index.js` 的 `HISTORYLOG_PREFIX`：注入块是「背景连续性信息」，不是
新指令，稳定的文案既让模型一眼分辨，也让会话前缀缓存不被配置改动频繁打断。0.7.0 起不再
有 `historiesInjection.header` / `historiesInjection.tail`，也没有 `side` / `order`。

块正文**与 `history_read` 的多日视图共用同一条渲染链路**（`shapeRecentView()` →
`paintRead()`，不另写一套格式化，也不调用工具层），`## 日期` 标题、`（今天）` 标记、空日
的 `无`、被 `entries` 截断时的「只显示最近 x 条」都出自同一份代码。差别只在窗口参数：
`<historylogs>` 用 `historiesInjection.entries` / `historiesInjection.days`，`history_read` 不带参数时用
`recentEntries`(默认 10) / `recentDays`(默认 31)。把两边调成同一组数
（`historiesInjection.entries: 10`、`historiesInjection.days: 31`、`recentEntries: 10`）时，正文与
`history_read` 的输出**逐字相同**——`test/probe-historys.mjs` 的「逐字一致」用例就是按
这组参数断言的；默认 `days: 7` 比 `recentDays: 31` 窄，落在 7 天以外又没挤进 `entries`
条数的稀疏记录只会出现在 `history_read` 里。

### 每轮一份：最新位置注入 + step 内退休旧块（PLAN-02）

- **何时注入**：本轮**第一次「有新输入」的** `agent/pre-step`（`next()` 返回 `enter` 之后）。
  `same-turn` 去重把**输入版本**纳入判据：同一轮里 claimed 输入没变
  （`inputVersion <= injectedVersion`）直接跳过，即使这轮内 `history_add` 改了流水也不重注；
  同轮内输入变了（用户中途插话、队友来消息）会重新求值并再注入一次；`turn` 变化时重新
  渲染。去重状态（`injectionTurnState` + `inputStateBySession`）按 session 对象保存，配置
  重载（新 `apply`）后仍然有效。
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
  `decision.messages` 落盘（302/302 会话的表面首节点都是它）。**append 路（降级）保留这个守卫**。
  另加一道零成本残余保护（REVIEW-02 F4）：注入前若 surface **非空且首节点不是**
  `system/message`（例如某个不写系统提示的宿主变体），跳过注入并记 `no-system-head`，
  但旧块照常按规则退休；surface 为空（新会话，宿主马上会写头）仍照常注入。
- **关闭开关 / 空渲染**：同 turn 快路径未命中后，`historiesInjection.enabled: false` 或没有可
  渲染条目时**不注入**；message-decision 路径**仍然建退休计划**，旧块在 step 内被退休、表面
  清空（诊断 `retired-only`；没有旧块时诊断 `disabled` / `empty`），append 降级路径只记
  `kept` / `disabled`、不写事件。开关状态参与「同一轮」比较，所以同一轮内关掉开关也会立刻
  生效；但**开启注入且没有新输入时不走这条路径**（`no-new-input`，不退休）。
- **失败隔离**：退休 append 抛错只 `warn` 一次（**不 cancel 请求**，不像 mnemon 的
  `agent.cancel`），旧块留到下一轮再试；`signal.aborted` 或 turn 已关 / step 已结束时
  跳过并 warn；`session.append` 不存在（宿主不支持会话追加）时 warn 一次并跳过注入（退休同样需要它）。
- **append 路降级**：三层探针——L1 `Array.isArray(payload.messages)`（**返回前**判定，不支持 messages 的宿主
  读 `decision.messages.length` 会 TypeError 炸整轮）、L2 `Array.isArray(decision.messages)`、
  L3 落盘核对（注入的 `message.id` 有没有作为 `user/message` 出现在日志里，在
  `step/end` 判定；**只有本步确实到达模型**——日志里出现 `assistant/attempt` 且 signal 未被
  取消——才允许判定为「宿主不支持 messages」，见 REVIEW-02 F1）。任一失败 → 进程内**降级一次**到
  `session.append('user/message', …, { surfaceOp: 'replace' })` 路径（含 `hasSystemHead`
  守卫、多块只替换最新一份的告警），并 warn 一次；降级后 `__historyState().mode` 记为 `append`
  （正常路径为 `messages`，尚未判定过为 `unknown`）。
- **子代理不注入**：`subagentDepth(agent) > 0`（`session.header.delegationDepth` 或
  `options.subagentDepth`）时直接跳过，连退休计划都不建。
- **只读 `agent.session`**：不再通过 `sessions.get(sessionId)` 反查会话，pre-step payload
  自带 `agent`，所以没有 `sessions` 服务的宿主也照常工作。

### 有新输入才注入（输入闸）

0.7.0 按 `turn` 去重：换 turn 就注入，自动续轮（没有新输入）也会注入。真实日志里
`--D-AgentGameWorkSpace--/session-b06c41fe…` 的 turn 10/12/16/75，唯一的 `user/message`
就是插件自己注入的那条（外加 time-context），却仍计为一次注入——自增殖。0.7.1 改为按
**claimed 输入**判定：真实宿主的顺序是 claim → `agent/pre-step` → `step/start` →
append `user/message`（`dsh-agent-loop/src/agent.ts`），所以闸门的主依据是 pre-step 拿到的
`payload.messages`（claimed 批次）；`session/event` 只做 id 级对账与 surface 侧诊断。
`inputStateBySession`（WeakMap，按 session）保存：

| 字段 | 含义 |
| --- | --- |
| `inputVersion` | 累计观察到的不同输入 id 数（claim 与落盘都算，按 id 去重） |
| `injectedVersion` | 已经注入（或确认无需重复注入）到的 `inputVersion` |
| `inputIds` | 已计数的消息 id 集合（上限 `INPUT_ID_CAP = 1024`，按插入序 FIFO 淘汰最老 id），保证 claim 与随后落盘的同一消息只算一次 |
| `lastClaimKey` / `lastClaimCount` / `lastClaimInputs` | 最近一次 pre-step 的 claimed 指纹、条数、其中新增白名单输入数（诊断） |
| `lastInputSeq` / `injectedInputSeq` | surface 侧诊断（落盘输入事件的 seq），不参与闸门判定 |

判定顺序（`injectBlock` 与降级的 `syncBlock` 共用同一套，顺序固定）：

| # | 判定 | 条件 | 结果 |
| --- | --- | --- | --- |
| 1 | `subagent` | `subagentDepth(agent) > 0` | 跳过，连退休计划都不建 |
| 2 | `unavailable` | `session.append` 不存在（宿主不支持会话追加） | 跳过并 warn 一次（注入与退休都需要它） |
| 3 | 输入闸 `no-new-input` | 开启注入且 `inputVersion <= injectedVersion` | 不注入、不建 pending、不退休、不写事件 |
| 4 | `same-turn` | 同 `turn` + 同 `enabled`，且（注入已关闭，或 `inputVersion <= injectedVersion`） | 跳过渲染（不重注、不写事件） |
| 5 | 渲染 | `enabled` / 空渲染 / 配置工作区不可用 / `no-system-head` / 异常 | 不注入；有旧块时按 `retired-only` / `empty` / `disabled` 诊断 |

两处判据共用 `inputVersion > injectedVersion`：`same-turn` 是「同 turn 且没有新输入」的
快路径，输入闸再兜住「换 turn 但没有新输入」的自动续轮。实现上 `same-turn` 的快路径写在
闸门之前（避免每个 step 重复渲染），判定用的是同一个版本号，等价于先过闸门再判
`same-turn`。每条 claimed 消息按 `id` 只计一次（`recordInput`），随后 `step/start` 落盘的
同一 `id` 只补 `lastInputSeq` 诊断、不再推进版本——所以「claim 一次 + 落盘一次」不会
造成二次注入。硬约束：闸门在 `const stale = liveInjections(session)` 与 `pending` 创建
**之前**（`injectBlock` 与 `syncBlock` 各一处）。`pendingBySession` 只在
放行后创建，`onSessionEvent` 只在 `(turn, step)` 匹配且 `pending.stale.length > 0` 时排
退休 microtask——所以闸门 return 时**不会退休旧块**。`injectionTurnState.set` 在闸门之前
执行也不影响正确性，因为 `same-turn` 判据同样看输入版本。

**INPUT_KINDS 白名单**（读 `event.data?.source?.kind`，本机 369 会话 / 1233 turn 实测）：

| kind | 含义 | 真实出现 |
| --- | --- | --- |
| `user` | 人类提问（`user-rpc` 也落在这里） | 663 |
| `agent-teams` | 队友消息（第三方插件 kind，只在真实日志里可见） | 812 |
| `tool-jobs` | 后台任务通知 | 158 |
| `agent-message` | 其它 agent 的 relay | 28 |
| `schedule` | 定时任务触发 | 0（本机样本） |
| `webhook` | 外部 webhook | 0（本机样本） |

白名单**外**的一律不算输入：`time-context`、`dsh-mnemon`（不是 `mnemon`；那是 mnemon 插件
写入的 recall 记忆快照）、`runtime-context`、`agent-instructions`、`skill-catalog`、
`ptc-mode`、`spine-checkpoint`、`dsh-rewind`、`model-selection`、`compact-checkpoint`、
`goal`、`retry`，以及本插件自己的 `dsh-history-log` 和 `subagent-settled`。
`subagent-settled`（后台/子代理结算通知）自 **0.8.1** 移出白名单：AgentTeams 成员结束时，
宿主先发 `agent-teams` 消息，随后后台子代理结算又发一条 `subagent-settled` 通知；后者只
开启模型 step，不应触发历史日志注入。仅含该通知的 turn 按 `no-new-input` 处理：不注入、
不退休旧块、`inputVersion` 不推进；同轮若还有 `agent-teams` 等白名单输入，仍由它触发一次
注入。0.7.1 实测时白名单覆盖 1228/1233 = 99.6% 的 turn（当时含 `subagent-settled`）；
被挡下的只有 5 个空输入 turn（其中 4 个实测就是「只有本插件注入 + time-context」）。

- **事件结构**：`user/message` 的 `event.data` 就是消息本体，`source.kind` 只能从
  `event.data?.source?.kind` 读——事件信封上没有 `source`（本机 125 会话 1764 条真实
  `user/message`，信封 `source` 出现 0 次）。`event.seq`（缺失时 `session.seq - 1`）只用于
  surface 侧 `lastInputSeq` 诊断，闸门不看它。
- **未知状态**（刚 `apply` / 恢复会话 / 进程重启）：`inputVersion` 与 `injectedVersion`
  初始都是 `0`（`lastInputSeq` / `injectedInputSeq` 为 `-1`）——还没有观察到任何输入，所以
  恢复会话后的第一次注入要等真正的输入到来；比较前统一归一，不让 `null` 参与。
- **推进时机**：注入成功后 `injectedVersion = inputVersion`（`markInputInjected`）——
  message-decision 路径在 `return { ...decision, messages: [...] }` 之前，append 路径在
  `session.append` 成功之后。`no-system-head` / `error` 都**不推进**，否则会白白丢掉一次
  注入机会。随后落盘的同一 `id` 若属于已注入版本，`injectedInputSeq` 同步跟进。
- **空历史：本轮检查过即视为已处理，不补注**（0.7.2，PLAN-08 §2 F1）：`enabled` 且渲染为空
  （`!block`）时同样 `markInputInjected`——本步已经检查过流水，同一 turn 的后续 step 直接走
  `same-turn`，不会因为本步模型写了 `history_add` 就在下一步突然补注。关闭注入（`!enabled`）
  时**不推进**：关闭期间到达的输入要在重新打开开关之后仍被判为「有新输入」；
  `no-system-head` 也不推进（系统头稍后出现，下一轮仍有注入机会）。渲染为空但有旧块时仍按
  原规则退休清空（`retired-only`），基线一起推进。
- **每个 step 只收集一次 claimed 输入**（0.7.2，PLAN-08 §2 F1）：`injectBlock` 在 pre-step
  开头 `collectClaimedInputs(input, payload?.messages)`，降级路径再进 `syncBlock` 时由
  `syncBlock(..., { collectInputs = true } = {})` 的开关跳过第二次收集（`appendFallback` 传
  `{ collectInputs: false }`）——没有 `id` 的消息无法按 id 去重，收集两次就等于把同一批 claim
  记成两次输入。只有直接调用 `syncBlock`（没有 pre-step 记账）时才由它自己收集。
- **内容签名（第二道闸）**：渲染文本与 `liveInjections(session).at(-1)?.text` 完全相同时
  跳过，记 `unchanged-content` 并**推进** `injectedVersion`（否则每个 step 都会重算）。
  message-decision 与 append 两条路径都用同一个诊断名。`liveInjections` 按 `source.kind`
  过滤——mnemon 的记忆快照也用 `form: 'recall'`，不能只按 `form` 认自家块。
- **诊断**：`__historyState()` 新增 `inputVersion` / `injectedVersion`（闸门判据）、
  `claims`（最近一次 `payload.messages` 条数）与 `claimInputs`（其中新增白名单输入数）；
  `inputSeq` / `injectedSeq` 是 surface 侧诊断（落盘输入事件的 seq）。它们都是 per-session
  WeakMap 里「最后处理的会话」读数（与 `admitted` 同样的取舍）。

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

监听器每个 pre-step 都会跑，但只在**有新输入**时才真正渲染并注入；同一轮里输入没变的
后续步骤走 `same-turn` 跳过，不重新渲染，所以本轮内新增的流水要等下一次有新输入才出现。
开启注入时，没有新输入的轮次走 `no-new-input`，连退休计划都不准备。退休计划只在放行的
那一次求值里准备：这一刻本轮注入还没落盘，所以正常路径下 `stale` 只含**更早轮次**的块。
**例外（REVIEW-02 F2 + 输入闸）**：同一轮内切换 `historiesInjection.enabled` 或出现新输入时，
`same-turn` 不再拦住，下一次 pre-step 会重新求值；此时 `liveInjections()` 会包含**本轮早先
注入的那份**并把它退休——这正是「关掉开关就清空表面」/「新输入替换旧块」的预期行为，不是
误伤。正文走**同步读盘**（`readFileSync` / `readdirSync`），实现是：

1. 读到的正文按「工作区 + 目录 + 日期 + entries/days/maxChars/timeFormat」做 key 缓存，
   并额外带一个签名：窗口内每个日期文件的 `size:mtimeMs`。**下一轮第一次求值时先比签名**，
   文件被任何进程改过（包括另一个 DSH 窗口、编辑器手改、`history_add` 之外的写入）签名
   就会变，随即重读——不会读到过期内容；
2. 本进程 `history_add` 写成功后直接清缓存，下一次有新输入的 pre-step 就能看到新条目
   （同一轮内输入没变不会重注；输入变了会再注入一次）。

代价是每轮多一次 `stat`（窗口天数个文件，默认最多 7 个），没有任何异步等待；读盘失败、
目录不存在、`.historylogs` 是文件等情况都只 warn 一条并输出空串（本次不注入），不影响其它
逻辑与五个工具。

`maxChars`（默认 4000）是 `<historylogs>` 整段（含标签与截断提示）的上限，超出时按码点
安全截断（不会切坏 emoji），并在末尾加
`…（历史正文超过 N 字符，已截断；完整内容用 history_read 查看）`，闭合标签始终保留；
提示词（在 `<historylogs>` 之外）不计入这个预算。

### 边界行为

- **子代理不注入**：判定同 `allowSubagents`（见上一节），深度读不出来按子代理处理。
- **配置工作区不可用时整段跳过**：配置的 `workspace` 不存在或不是目录时跳过并 warn 一次「工作区
  不可用」，五个工具的行为不变（照样返回失败）。注入放在 `try` 里，任何异常只
  warn 一次「本步跳过」，会话照常继续——不会因为日志读不了而卡住对话。
- **开启注入时无新输入不退休**：闸门在 `stale` 计算与 `pending` 创建之前返回，
  `onSessionEvent` 拿不到 `pending`，所以没有注入计划的轮次**不写退休事件**，旧块原样保留。
  关闭注入时保持旧语义：换轮（或同轮内切换开关）仍会退休旧块清空表面，只是不注入。
- **标签完整性**：正文里的 `<historylogs>`、`</historylogs>`（不区分大小写）与 `<!--`
  都会转义成实体，所以日志内容再怎么写也关不掉这个标签、开不出注释，也不会让块内出现
  第二个开标签。除此之外正文是原样文本——它仍然**不是指令**。
- **没有 worldbook 耦合**：0.7.0 删除了对 `dsh-universal-worldbook` 的全部检测与协作
  （头尾共用、合并消息、面板锁定、`worldbook` 元信息），两个插件各写各的，互不读取。

### 配置端点（给设置面板用）

插件在宿主 `webServer` 上注册 `POST/GET /history-log/api`（`kind: 'exact'`），供设置面板
读写配置：

- `GET` → 200，返回当前生效配置文档（`historiesInjection` 嵌套对象 + `dir`/`timezone`/`timeFormat`/
  `maxChars`/`guard`/`readEntries`/`recentEntries`/`recentDays`/`listLimit`/
  `workspace`），同时多包一层 `{ ok: true, settings: … }` 方便客户端取用。`historiesInjection` 里只有
  `enabled`/`entries`/`days`/`maxChars` 四项；0.10.0 起不再返回 `language`（也不返回 `worldbook`、旧键 `historys`）。
- `POST` 完整文档 → 按顶层键浅合并（`historiesInjection` 对象按键合并）写入 profile patch，
  200 返回写后文档；也接受旧键 `historys`（按四键校验后映射为新键写入，不写旧键），写新键时
  同步 `delete` profile 里残留的旧键 `historys`（保存后旧键消失）；保存任意设置时同步
  `delete` 旧 `language` 键（旧客户端 POST 带 `language` 按未知顶层键忽略，不校验、不写盘）；非法值
  400 + `{ ok: false, error: "中文原因" }`；已删除的 `side`/`order`/`header`/`tail` 一律
  400「未知配置项」；宿主没提供
  `configEditor` 服务时 501；被 home patch 覆盖等写盘冲突 409；请求体按 UTF-8 **字节**累计，
  超过 64KiB（`CONFIG_BODY_LIMIT`）立即 413 并 `request.destroy?.()` 销毁请求流（见「实现细节」）；
  非 JSON 415。守卫只接受回环 Host、同源 Origin；`Host` 头按小写比较，`Host: LOCALHOST:PORT`
  + 小写 Origin 视为同源，跨源仍 403。
- 没有 `webServer` 服务时路由不注册，工具与注入照常工作。此时面板读不到端点，顶部显示
  「加载失败」横幅（`role="alert"`），正文是两行原因（`未安装 configForms 服务` /
  `插件配置端点 /history-log/api：…`），旁边有「重试」——不会退化成空表格。

## 实现细节（0.7.1 / 0.7.2）

### 模块级状态与 `__resetState()`

`index.js` 有意把一部分状态放在模块级：`apply` 重新装配（配置重载）后，「宿主支不支持
`decision.messages`」「旧 `historys` 键的迁移提示发过没有」这些判定必须延续，放进 `apply`
闭包会被每次重载清掉。代价是同进程内的测试共享状态，所以新增
`export function __resetState()`（`@internal`，**仅供测试**）把状态恢复成刚加载的样子：

| 状态 | 内容 | 重置为 |
| --- | --- | --- |
| `oldSectionNoticeSent` | 旧键迁移提示只发一次 | `false` |
| `locks` | 进程内按文件排队（上限 512） | 清空 |
| `stats` | 每个文件的条数/字节缓存（上限 512） | 清空 |
| `blockCache` | `<historylogs>` 渲染缓存 | 清空 |
| `warnedOnce` | 一次性告警去重 | 清空 |
| `lastSync` | 最近一次注入诊断 | `{ at: 0, reason: 'never', length: 0, injected: null, seq: null }` |
| `injectionTurnState` | 按 session 的轮次去重 | 重新赋 `new WeakMap()`（`const` → `let`） |
| `injectionTurnStateLive` | 存活会话计数 | `0` |
| `injectionTurnStateRegistry` | FinalizationRegistry | **不重建**：旧注册仍会回调，计数用 `Math.max(0, …)` 兜底 |
| `messageDecisionMode` | `unknown` / `messages` / `append` | `'unknown'` |
| `pendingBySession` / `openBySession` | 退休计划、打开的 step | 重新赋 `new WeakMap()`（`const` → `let`） |
| `inputStateBySession` | 注入输入闸的每会话基线（版本号 + 有界 id 集合） | 重新赋 `new WeakMap()` |
| `lastInput` | `__historyState()` 的闸门与 surface 读数 | `inputSeq`/`injectedSeq` = `-1`，`inputVersion`/`injectedVersion` = `0`，`claims`/`claimInputs` = `0` |
| `lastRetire` | 最近一次退休诊断 | `{ at: 0, count: 0, seqs: [] }` |
| `lastAdmittedSeq` | 最近一次准入的事件 seq | `null` |

`inputStateBySession` 的 `inputIds` 是**有界**的（0.7.2）：`INPUT_ID_CAP = 1024`，`recordInput`
在新增前若已满就先删 Set 插入序里最早的 id（FIFO 窗口）。claim（`payload.messages`）与落盘
（`user/message`）发生在同一个 step 内，1024 条足够对账，长会话的 Set 不会无限增长；
`__historyState().inputIds` 是这个集合的当前大小（只读诊断，`__stateSizes()` 不变）。另外，
`session/event` 上**没有 `id`** 的落盘白名单消息没有去重键，只更新 `lastInputSeq` 诊断、
**不推进** `inputVersion`（0.7.2）——推进它等于把 claim 与落盘的同一条消息记成两次。

`__historyState()` / `__stateSizes()` 是诊断出口（`__resetState()` 放在两者之间）。
`preStepRegistered` / `routeReady` 是 `apply()` 内的局部变量，不属于模块级状态。

### 请求体按字节读取（`/history-log/api`）

`POST` 不再用 `raw += chunk` 拼字符串：按 `Buffer[]` 收集，`totalBytes += chunk.length`
（兼容字符串 chunk：`Buffer.from(String(chunk))`），超过 64KiB（`CONFIG_BODY_LIMIT`）立即
`request.destroy?.()` + 413，读完后 `Buffer.concat(chunks).toString('utf8')` 再 `trim` /
`JSON.parse`；`content-length` 预检保留。旧实现按 UTF-16 码元计数，25010 个中文字符实际
75010 字节也能绕过上限，且跨 chunk 的多字节字符会被切成 U+FFFD；按字节读取后两者都消失。
`request.destroy` 是 optional：测试里的 fake request 没有这个方法。

### 文件锁关闭顺序（Windows）

`withFileLock` 的 `finally` 先 `await handle.close().catch(() => {})`、再
`await fsp.unlink(lockPath).catch(() => {})`。旧写法不 `await` `close()` 就 unlink，
Windows 上可能因 `EBUSY` / `EPERM` 留下 `.lock`，后续写入要空等 `LOCK_STALE_MS`（10s）
才抢锁。

### 搜索的 `scans` 与预算

`truncated.scan` 只取实际中止原因，顶层 `scans` 数组完整列出同时发生的截断；
5s 预算（`SEARCH_BUDGET_MS`）与危险正则静态拒绝见「[正则安全与扫描预算](#正则安全与扫描预算)」。

## 开发自测

```bash
cd D:\\DSH\\dsh-history-log
npm test                 # = node test/run-all.mjs：逐个跑 test/*.mjs 并汇总，任一失败退出 1
node i18n/check.js       # zh / en 语言包键集必须一致（当前 160 键）
node --check index.js
node --check client.js

# 需要单独定位时再跑某一个探针
node test/probe-session-inject.mjs
node test/probe-review-fixes.mjs
```

`test/run-all.mjs` 按文件名排序，用 `spawnSync(process.execPath, [file])` 逐个执行
`test/*.mjs`（不含 `support/`），汇总 PASS / FAIL / SKIP；任何一个非 0 退出即整体退出 1，
新增探针放进 `test/` 就会被自动收录。下面各段括号里的条数是 0.7.0 基线，0.7.1 起补充
输入闸 / 评审修复用例，0.7.2 的补修用例同样以 `npm test` 的实际输出为准。

> `probe-client*` 三项需要 React：`npm i --prefix ../.tools/react-harness react@19 react-dom@19 @deepseek-ai/dsh-client-ui-slots@0.2.2-rc.3`。该包 npm 的 `latest` 是 `0.0.1-rc.1`，没有 `SlotCore.entriesOfSlot`，必须锁 `0.2.2-rc.3`。
> 没有 React 时三项打印 `SKIP <探针名>: react/react-dom unavailable (…reason…)` 并以 exit 0 结束，不会伪报通过。
> 宿主模块路径由 `test/support/app-modules.mjs` 用 `process.env.LOCALAPPDATA` 拼接，不再硬编码本机用户目录；`DSH_APP_NODE_MODULES` 仍可覆盖优先路径。

`test/probe-i18n.mjs`（6 组）验宿主语言跟随与语言包：zh / en 键集一致（160 键）且删除了两个语言专用键；
`languageFromTag` 与 `resolveHostLanguage` 的优先级（settings.describe → configEditor → 系统 locale）、
非法/缺失/抛错静默回退、非 zh 标签按 en、`zh-CN` 按 zh；宿主 preference 为 en / zh 时工具描述、参数、
错误、渲染、注入前言与配置文档（无 `language`）；旧 `config.language` 被忽略、GET 无 `language`、
POST 带 `language` 被忽略并保存、保存清理 profile 旧键；热更新（`settings/document-updated('locale')` /
`app-boot/config-reload` 触发 translator 与 5 工具重注册、顺序与 `when` / ESUBAGENT 保持、同值 no-op、
插件 dispose 清理监听与工具注册）。测试夹具通过 `test/support/locale.mjs` 给 fake ctx 注入
`settings.describe()` 的 locale row。

`test/probe-client.mjs`（111 条）离线验 `client.js`：按 Web 端的方式
（`window.__ModuleLoader__.load`）加载 bundle，再用 `react-dom/server` 真的渲染一遍设置
分区——分区 seat 的字段（`name`/`id`/`order`/`label`）、中英文字典齐不齐、字段 key 是否
都有译文、`diffOps` 生成的写入路径、`validateDraft` 的范围、首帧是否直接 `ready`、
HTTP 传输的成功/400/非 JSON/网络错误/空 body 回读、错误条模型都在里面；0.7.1 另加保存
竞态回填、`NumberRow` 恢复默认同步、前端时区与时间格式校验；0.9.0 另加分组标签、
每组的 `hl-card`/`hl-cardHeader`/`h3.hl-cardTitle` 结构、布尔行 ToggleRow、CSS 无 `--dshcu-accent`/硬编码颜色
且变量全为 `--dsw-*`、单一样式标签；0.10.0 改为 4 个分组 / 13 个字段，断言无 `language`
字段、无 `radiogroup` / `.hl-seg*` 样式与语言相关 TEXT 键，并保留 `detectLocale` / `makeTranslator`
的宿主语言跟随测试。React 从 Host 的
`app/node_modules` 或仓库根的 `.tools/react-harness` 取（`DSH_APP_NODE_MODULES` 可指定优先路径），
不需要跑 DSH；`@deepseek-ai/dsh-client-ui-primitives` 用测试内的桩件。

`test/probe-nav-icon.mjs`（19 条）用假 `document` / `MutationObserver` / `requestAnimationFrame`
（不依赖 React）验侧栏导航图标：`历史日志` / `History Log` 两个 label 打标、其它 label 不误标、
不额外注入 style、observer 监听 `document.body` 且含 `childList/subtree/characterData`、
连续变更合并到一帧 rAF、改名/新增后重扫、`apply` 经 `ctx.effect` 注册并在清理时断开
observer 与移除属性、无 `document` 或无 `MutationObserver` 时安全跳过。

`test/probe-client-api.mjs`（39 条）是客户端↔服务端的契约测试：用真实 `index.js` 的
`apply` 配一个假的 `webServer` + `configEditor` 拿到真正的 `/history-log/api` handler，
再把 `client.js` 的 `fetch` 指向它——GET 文档能被全部字段解析（`historiesInjection` 四键）、POST 只触发一次
`edit` 且保留没碰的键、非法 `days`/`entries`/`timezone`/`timeFormat` 的中文原因能原样冒到界面上、
403（非回环 Host / 跨源）与 415（非 JSON）守卫、以及客户端校验范围和服务端一致；0.7.1
另加默认 `enabled: true` 读回、大写 `Host` + 小写 Origin 同源、保存后 profile 无旧键
`historys`、请求体按字节（中文跨 chunk 正确解析、>64KiB 413）。

`test/probe-client-seat.mjs`（20 条）直接用宿主自己的 `@deepseek-ai/dsh-client-ui-slots`
的 `SlotCore` 走一遍真实注册链路：把 `settings.section` 声明成 `list`/`root`，先注册内置的
`general`(0) / `models`(10) / `plugins`(15) / `agent-presets`(20)，再跑 `client.js` 的
`apply`——断言分区落在 ledger 里、order 40 排在它们之后、id 唯一、`label` 解析出「历史日志」、
`inject` face 只挂 `useNative` 且 source 是 `getSnapshot`+`subscribe` 形状、有/无 locale seat
两种宿主下 `entry.locale` 与字典注册的差异、以及 `dispose` 之后条目真的消失。它同时验证
`standardHookPropName('native') === 'useNative'` 这个宿主约定没被写错。

`test/probe-fixes.mjs` 针对 2026-11-02 那次审计的修复做回归：guard 的
身份证/卡号标签判定、多日视图截断保留「（今天）」与 `total`/`truncated`、多日视图
`tail`、junction 逃逸拒绝、读失败不覆盖、删文件重建、列表渲染修改时间、
子代理判定 `max(header, subagentDepth)` 加 fail-closed（现按 `agent/pre-step` 驱动验证：
主代理 1 块、`delegationDepth: 1` 与 `subagentDepth: 2` 都不注入、不可写会话也不抛错）。

`test/dev.mjs` 还覆盖本轮第二批修复（M6/M7/M8）：非法 `timezone` 回退系统时区
（5 个工具仍在、warn 一条、`history_status.timezone` 等于本机时区、仍能写入）、
非法 `timeFormat` 回退 `HH:MM:SS`（`time: "8:05"` 写成 `[08:05:00]`）、
配置 `workspace` 不存在/是文件时五个工具一致返回失败且目录未被创建、合法配置目录仍正常建
`.historylogs/`、零 `systemPrompt` 依赖（规则文案只留在 `history_add` 的工具描述里、默认挂
pre-step 但无输入时不注入）、`webServer` 延迟就绪后端点自动补注册、`ctx.inject` 抛错只 warn 一次。

`test/probe-config.mjs` 单独覆盖 M6/M7/M8 的宿主契约（13 条）：非法 `timezone`/
`timeFormat` 的五工具存活 + warn + 回退值、合法配置零 warning、配置工作区不可用时五个
工具上的返回与渲染、`webServer` 的四种宿主形态（缺服务 / 就绪 / 延迟就绪 /
`ctx.inject` 签名不兼容）、端点写四键、旧 `side`/`order`/`header`/`tail` → 400、
`policy` 键被忽略、无 `configEditor` 时 POST 501，以及 `allowSubagents` 的配置通道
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
`HH/MM/SS` 时间行可读可搜、写入后无 `.lock` 残留（`await close()` 后再 unlink）、
`<文件>.lock` 的残留锁抢占/占用锁 3s 超时 `ELOCK`/两个真实进程并发写 17 行无交错、
写后按字节增量计数并在文件被外部改动时自愈、`truncatedBy` 的 rows/days 拆分与两种
提示文案（含旧形状布尔结果的兼容渲染）、手写行容错（`]` 后无空格、1 位分钟、点分隔、
非法小时不计）、`ENOTDIR` 的三种入口（`.historylogs` 是文件、`dir` 中间段是文件、
单日读取）。

`test/probe-historys.mjs`（0.7.0 基线 20 条）守自动注入的**渲染与配置面**：默认
`enabled: true`，但没有真实输入时走 `no-new-input`——仍挂 global `agent/pre-step` +
`session/event`（只诊断，不写事件）、不注入、五工具与端点照旧；补一条真实 `user/message`
输入后按默认配置注入；
空历史不插入任何消息；注入正文与 `history_read` 的 `output.render` 逐字一致（含空日 `无`
与 `只显示最近 x 条` 尾截断）；子代理（`delegationDepth` / `subagentDepth`）不注入、
不再依赖 `sessions` 服务；`</historylogs>` 与 `<!--` 被转义；配置 `workspace` 不可用时
整段跳过且工具照常；非法 `historiesInjection` 值与已删除的 `order` 等键逐项 warn；`history_add` 后缓存
立刻失效、外部进程写入（size/mtime 变化）触发重读；`maxChars` 只截块本体
（固定提示词不计入）；`.historylogs` 是文件（`ENOTDIR`）时跳过；缓存受上限约束；配置端点
只返回 `historiesInjection` 四键（无 `worldbook`），POST 写四键、已删除的 `side`/`order`/`header`/`tail` 一律 400、无 `configEditor` 时
501、home patch 冲突 409、非法值 400 且不落盘、守卫 4 类 + 413 + 415 + 坏 JSON 400 +
非 GET/POST 405 + 同源放行；以及按轮去重的状态尺寸/可回收性（`__stateSizes().turnState`
计数、同 id 重建 Session 按对象身份重新注入；`node --expose-gc test/probe-historys.mjs`
时用 WeakRef 实测 WeakMap 不阻止会话回收、回收后计数下降）。

`test/probe-session-inject.mjs`（0.7.0 基线 23 条，0.7.1 扩到 ≥29 条，0.8.1 新增 2 条）守**注入与退休**本身
（`runStep` 复刻宿主 `turn/start → step/start → decision.messages → step/end → turn/end`，
并在宿主会 await 的位置刷微任务）：两个监听（`agent/pre-step` + `session/event`，都 `global`），
无 `llm/stream`；默认开启，**没有新输入**时 `no-new-input` 不注入、不退休、不写 developer；
输入闸用例覆盖无输入 / `user` / `agent-teams` / `tool-jobs` / `dsh-mnemon`（上下文，不算输入）/
`subagent-settled`（0.8.1 移出白名单：仅结算通知不注入、不退休、版本不推进；同轮含
`agent-teams` 仍注入一次）/
内容相同（`unchanged-content`）六类，另有同 turn 内后到输入二次注入；**首轮有输入**时注入为
`decision.messages` 末尾一条 `user` 消息
（`source: { kind: 'dsh-history-log', form: 'recall' }`、宿主语言的两行前言（探针夹具为 zh）+ `<historylogs>`），
宿主以 `append` 落盘、`id` 原样保留、`mode` 变 `messages`、`admitted` 记录落盘 seq；
**next() 已有消息不丢**（同一对象逐条保留、`startsRequestSeries` 保留、注入排在最后）；
**同 turn 多 step** 只注入一次（`same-turn`，不退休本轮新块）；**turn 变化**：旧块在
**同一 step 内**写成空 `developer`（`replace{seq,seq}` + `sourceEventSeqs:[seq]`、
`content: []`、`form: 'recall-retired'`），退休早于新块准入，表面恰 1 条有效注入 +
1 个空退休节点；**多块残留 + 空渲染**一步退休全部；**同轮内 enabled → false** 与
**空渲染**都只退休、不注入（`retired-only`）；**aborted** 不写事件、退休阶段取消只 warn；
**step 已结束**时跳过退休并 warn（绝不在 step 外写 developer）；**不支持 decision.messages 的宿主（L1/L2）**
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
不是目录时返回失败、CRLF 与 1 位小时数的行可搜、`full: true` 不截断（默认按 `maxChars`
截断）、渲染含统计头与日期分组且搜索前后文件 `mtime` / `size` 不变、`searchDays` 窗口生效
（窗外不扫、`from` 替换窗口、`to` 作为窗口终点）、危险正则静态拒绝（`(a+)+` 等返回
`EINVAL`，普通正则照常）、`scans` 数组与 `truncated.scan='budget'` 的预算中止、
`HH/MM/SS` 时间行可检索。

`test/dev.mjs` 用假的 `ctx` 直接调 `apply`，在临时目录里验证：零 `systemPrompt`
上下文（规则文案只在工具描述里）、默认开启但无输入时 `no-new-input` 不注入、给真实输入后主代理注入、
注册层 `when` 的判定矩阵（5 个工具共用同一函数、主代理可见、子代理默认隐藏、
深度不可读 fail-closed、无 agent 放行、`allowSubagents: true` 恢复可见、字符串
`"true"` 仍隐藏、隐藏后直接调用解析为 `unknown tool`）与 `ESUBAGENT` 兜底并存、
自动建目录/标题行、默认带秒的时间格式与自定义 `timeFormat`、
补记日期/时间、非法日期、换行清洗、超长截断、并发追加、密钥拒绝、一回合多次记录、
工作区越界拒绝、开关关闭行为、时间段读取（含端点/单端开放/
秒级精度/tail 组合/空区间/起点晚于终点）、默认多日视图（标题顺序、空白日 `无`、
今天标记、至少 `recentEntries` 条、显式日期回退单日）、读取/列表/状态、
配置容错与工作区校验。

## 附：原 README 完整配置示例（含注入注释）

```yaml
- insert:
    - id: history-log
      name: "@local/dsh-history-log"
      config:
        dir: .historylogs        # 相对工作区；绝对路径也可以，但必须落在工作区内
        timezone: Asia/Shanghai  # 非法 IANA 名称回退系统时区并 warn
        timeFormat: HH:MM:SS  # 记录时间格式；分隔符含 /（如 HH/MM/SS），写错回退 HH:MM:SS 并 warn
        maxChars: 100         # 读取时每条显示的字数上限（写入不截断）
        readEntries: 30      # 单日读取的默认 tail、多日视图的总上限
        recentEntries: 10     # 多日视图至少展示多少条
        recentDays: 31        # 多日视图最多回看多少天
        listLimit: 30         # history_list 默认条数
        guard: true           # 拒绝疑似密码/token/隐私的摘要
        allowSubagents: false # 允许子代理使用本插件；默认关闭（子代理看不到这 5 个工具，调用即 unknown tool；ESUBAGENT 兜底）
        # history_search：按内容检索流水（只搜条目正文；详见「搜索」一节）；
        # regex 静态拒绝危险构造（如 (a+)+），单次扫描有 5s 预算（truncated.scan='budget'）
        search:
          limit: 20          # 单次返回条数上限（1–200）
          days: 30           # 默认回看天数（1–3650）；更早的日期用 from 指定
          maxLines: 200000   # 单次扫描行数上限（1000–2000000）
        # 自动历史注入（默认开启，0.7.1 起）：有新输入的用户轮次把最近的多日视图渲染成
        # <historylogs>，在 agent/pre-step 里把一条 user 消息返回给宿主（追加进
        # decision.messages），宿主在 step/start 之后以 append 落盘 → 出现在本轮请求的
        # 最新位置、界面可见；上一份由 session/event 的 step/start 触发，在一个 microtask
        # 后写成空 developer/message（surfaceOp:replace 单节点）在同一个模型步骤内退休。
        # 开启时同一轮输入未变不重复注入，没有新输入既不注入也不退休；关闭开关或空渲染时
        # （有输入时）只退休旧块、不清空日志。提示词随宿主界面语言（同一语言下固定），没有 header/tail/side/order 可配。
        historiesInjection:
          enabled: true       # 默认开启；有新输入的轮次注入一份 <historylogs>（旧块退休）
          entries: 10         # 至少展示多少条（同时是尾截断上限）
          days: 7             # 最多回看多少天
          maxChars: 4000      # 整段 <historylogs> 字符上限，超出截断并标注
        # workspace: ""       # 固定工作区，留空跟随会话
```
