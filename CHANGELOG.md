# CHANGELOG — dsh-history-log

## 0.8.0

**国际化（i18n）**：插件输出默认英文，`language: auto | zh | en` 可切中文或跟随系统；设置面板、`cordis.patch.yml` 与文档同步。

### 服务端语言包（`i18n/`）

- 新增零依赖 ESM 语言包 `i18n/en.js`（默认）与 `i18n/zh.js`（各 162 键，键集一致），以及 `i18n/index.js`：`normalizeLanguage` / `systemLocale` / `resolveLanguage` / `createTranslator`；`t(key, params)` 支持 `{name}` 插值：缺键先回退英文，两边都没有则原样返回 key；`createTranslator` 提供可选 `warn` 回调（开发 / 测试用，同一 key 只报一次），生产路径不传，运行期不会刷缺键警告。
- 全量文案改走 `t()`：5 个工具的描述与参数说明、错误与失败渲染、多日视图 / 列表 / 搜索 / 状态的正文与固定词（`（今天）`、`无` 等）、加载期与运行期 `warn`、`log.*` 日志正文，以及注入块的两行前言（`HISTORY LOG (...)` / `HISTORY LOG（…）`）都随 `language`。
- 工具名、参数名、返回字段与 `code`、`<historylogs>` 标签、`.historylogs` 目录、`[HH:MM:SS]` 时间戳与 `history-log:` 日志前缀保持不变；`truncated.scan` 的 `budget` / `lines` / `days` 等枚举值仍为英文。
- 新增 `node i18n/check.js`：校验 zh / en 键集完全一致，可单独运行（`npm test` 之外）。

### `language` 配置（默认 `en`）

- 新配置键 `language: auto | zh | en`，**默认 `en`**；不写即英文。`auto` 按服务端 `Intl` locale 解析（`zh*` → 中文，其余英文），在插件装载时解析一次。
- 非法值不让插件加载失败：warn 一条 `history-log: invalid language ("cn"); fell back to en. Available values: auto/zh/en` 后按 `en` 运行；`GET /history-log/api` 返回 `language`，`POST` 接受 `language`，非法值 400（`error.config.language`），不静默写盘。
- `cordis.patch.yml` 增加 `language: en` 与注释。

### 面板与元信息

- 设置面板新增「语言」一行（通用分组）：文本框，校验 `/^(auto|zh|en)$/`，fallback `en`，非法值本地拦截并提示；写入的就是 `language` 配置。
- 面板自身文案跟随宿主界面语言（`detectLocale` 优先宿主 locale，取不到回退 `en`），与 `language` 相互独立；`locale/zh.json` / `locale/en.json` 的 `meta.description` 同步去掉「固定英文前言」，改为随 `language`（默认英文），`meta.title` 与键结构不变。

### 打包与文档

- `package.json` 0.8.0；`files` 增加 `i18n/`、`exports` 增加 `./i18n/*`，打包后语言包可用；`scripts.test` 不变。
- README 新增「语言」一节（取值语义、`auto` 解析时机、随语言变化的范围、面板与 `locale/*.json` 的关系、非法值行为），配置表与注入 / 自测章节同步；DEVELOPMENT 新增「语言包与 `language`（i18n）」与「配置解析」，更新面板、注入前言、安装与自测章节。

## 0.7.2

**复审报告 §4 的 4 项补修**（PLAN-08）：对外配置、工具参数与 0.7.1 的行为保持不变，只修漏判与计数问题。

1. **空历史推进 / 重复收集（P1）**：`injectBlock` 与 `syncBlock` 的 `!block` 分支在 `enabled` 时执行 `markInputInjected`——**空历史本轮检查过即视为已处理，不补注**：同一 turn 的后续 step 直接走 `same-turn`，不会因为本步模型写了 `history_add` 就在下一步突然补注；`no-system-head` 与关闭注入（`!enabled`）仍不推进，前者等系统头出现后还有注入机会，后者要保证关闭期间到达的输入在重新打开开关之后仍算「有新输入」。`syncBlock` 新增 `{ collectInputs = true }` 选项，`injectBlock` 的 append 降级路径传 `false`，每个 step 只收集一次 claimed 输入——没有 `id` 的消息不再被两条路径各记一次。
2. **`{n}` 固定重复与 `a?+`（P2）**：`dangerousRegexReason` 改按 `/^\{(\d+)(?:,(\d*))?\}$/` 统一解析 `{m}` / `{m,n}` / `{m,}`、按**上界**判大范围重复（`(a+){30}`、`(a{10})+`、`(a{2,}){20}`、`(a+){2}` 现均拒绝，`(ab){2}` / `a{1,1}` 放行）；所有合法量词统一进入量词态，`a?+` / `a?*` / `a{0,1}+` 报「连续量词」，`a??` / `a{0,1}?` 仍是合法惰性量词。
3. **`inputIds` 上限（P2）**：新增 `INPUT_ID_CAP = 1024`，`recordInput` 在新增前按 Set 插入序 FIFO 淘汰最老 id（claim 与落盘只隔一个 step，近期窗口足够对账）；`__historyState()` 增加只读诊断字段 `inputIds`（当前 id 集合大小），`__stateSizes()` 未改。
4. **注释与无 id 对账（P3）**：`searchHistory` 注释里的 `truncated.scans` 改为顶层 `scans`；`session/event` 上**没有 `id`** 的落盘白名单消息只更新 surface 侧 `lastInputSeq`、**不推进** `inputVersion`（没有去重键，推进它等于把 claim 与落盘的同一条消息记两次）。

## 0.7.1

**行为变更：自动历史注入正式默认开启**——`historiesInjection.enabled` 默认 `true`，客户端 fallback、告警文案、README、locale、`cordis.patch.yml` 与两份探针同步。

**注入时机改为「有新输入才注入」**（并入 PLAN-06）：以 `agent/pre-step` 的 claimed 消息（`payload.messages`）判定本轮输入、按消息 id 与随后落盘的 `user/message` 对账（避免同一条输入二次注入），白名单 `user` / `agent-teams` / `subagent-settled` / `tool-jobs` / `agent-message` / `schedule` / `webhook`（`dsh-mnemon`、time-context 等上下文不算输入），开启注入时，没有新输入的轮次不注入也不退休，同轮内新输入可二次注入，内容相同记 `unchanged-content`，`__historyState()` 增 `inputSeq`/`injectedSeq`/`inputVersion`/`injectedVersion`/`claims`/`claimInputs`。

**评审 16 项**：

1. 默认开启统一（P0）
2. `history_search` 危险正则静态拒绝（如 `(a+)+`）+ 5s 扫描预算 `SEARCH_BUDGET_MS`
3. `/history-log/api` 请求体按 UTF-8 字节读取（超 64KiB 立即 413 + `request.destroy?.()`，跨 chunk 中文不再损坏）
4. Origin 比对大小写不敏感
5. 保存配置时删除残留旧键 `historys`
6. 面板保存竞态不再覆盖新输入、`lastTried` 可重试同值
7. 时间格式三处正则补 `/` 分隔符
8. `paintSearch` 补齐 `truncated.scan` 的 `lines` / `budget` 提示
9. Windows 文件锁先 `await handle.close()` 再 unlink
10. `searchHistory` 缓存 root realpath、`truncated.scan` 不再互相覆盖并新增 `scans`
11. 新增 `__resetState()`（`@internal`，测试隔离模块级状态）
12. `NumberRow` 恢复默认同步文本框
13. 前端补齐 IANA 时区与时间格式校验
14. 单文件拆分**本次不做**（另立计划）
15. 新增 `npm test`（`test/run-all.mjs`）并把 `app-modules.mjs` 的本机路径改为 `LOCALAPPDATA`
16. 删除死文案、`package.json` description 精简、CHANGELOG 表格换行修复。

**工程化补充**：新增插件根目录 `.gitignore`（忽略本地 `tmp/` 临时目录）——评审报告、探针日志与临时脚本不再进入版本库；正式交付物仍是 `index.js` / `client.js` / `test/` / 文档。

### 开发记录（未单独发版；原文保留）

原表标注「非版本号」；2026-11 的注入粒度迭代，已被正式 0.7.1 的「有新输入才注入」取代，原文保留。

修正注入粒度：`agent/pre-step` 每步触发但注入**按用户轮次（turn）去重**——同一 turn 的后续步骤走 `same-turn` 跳过（即使轮内 `history_add` 改了流水也不重注、不写事件），turn 变化才 append 新块并替换上一块；`enabled` 参与比较，同轮内关掉开关也立即按「不写事件、旧块保留」处理；`turn` 缺失时回退旧的「内容相同才跳过」行为；去重状态用 **WeakMap** 以 session 对象为键（天然身份校验、会话可回收，`__stateSizes().turnState` 暴露存活计数）。`probe-session-inject` 增 4 类用例（同轮多步 / turn 变化 / 开关切换 / turn 缺失），README 自动注入段改为「每轮一次」

## 0.7.0

**不兼容变更：配置节 `historys` 改名为 `historiesInjection`**——旧键仍可读（缺失新键时按旧键生效，并 warn 一条提示迁移），`POST /history-log/api` 也接受旧键但只写新键、`GET` 只返回新键，`<historylogs>` 标签与 `.historylogs` 目录不变；**删除 `dedupeMs` 与 `duplicate`**（`history_add` 返回字段去掉 `duplicate`，同一回合的重复摘要各写一行，不再有去重窗口）；注入降级路径的状态名 `legacy` 改为 `append`（`__historyState().mode` 取值 `unknown` / `messages` / `append`），降级 warning 与诊断文案去掉版本号和「旧宿主」措辞；测试与文档同步（`test/probe-historys.mjs` 文件名不变，文件内标题改为 injection）**

### 开发记录（未单独发版，已包含在 0.7.0 代码中）

注入改为**会话注入**：`agent/pre-step` 里 `session.append('user/message', …, {surfaceOp:'append'})`（`source.kind: 'dsh-history-log'`、`source.form: 'recall'`），每步一份；**当时**用空 `developer/message` + `surfaceOp: replace` + `sourceEventSeqs` 退休上一份（0.6.1 改为同一次 append 里的 `user/message + replace`，不再写 `developer/message`）；关闭 `historys.enabled` 在当时会退休全部（0.6.1 起改为不写事件、旧块保留）；提示词改为固定英文 `HISTORYLOG_PREFIX`，**删除** `historys.header`/`historys.tail`/`historys.side`/`historys.order`（旧键走未知键 warn，POST 400），**删除** `llm/stream` 通道与 `contributeStream`/`mergeIntoWorldbook`/`worldbookStatus`/`injectionFormat`/`hasBlock`/`noteInjection`，与 `dsh-universal-worldbook` 彻底解绑（不再读 `WorldBook/format.json`、面板不再锁字段、端点不再返回 `worldbook`）；新增 `test/probe-session-inject.mjs`，`probe-historys`/`probe-config`/`probe-defaults`/`probe-fixes`/`dev` 同步改造

## 0.6.2

**注入改为 mnemon 式（PLAN-02）**：`agent/pre-step` 不再 `session.append`，而是把一条 `user` 消息**追加进 `next()` 的 `decision.messages`**，由宿主在 `step/start` 之后以 `surfaceOp: 'append'` 落盘 → 注入出现在**本轮请求的最新位置**、Chat 界面可见；**旧块退休**改由新增的全局 `session/event` 监听完成：匹配 `(turn, step)` 的 `step/start` 上 `queueMicrotask`，一微任务后对每个旧块写**空 `developer/message`**（`surfaceOp: { op: 'replace', startSeq, endSeq }` 单节点 + 信封层 `sourceEventSeqs`，`source.form: 'recall-retired'`）——一次性退休**全部**旧块，`content: []` 不产生 wire message。**删除新路的 `hasSystemHead` 守卫**（宿主保证 system 先落盘），旧路保留。**旧宿主三层探针 L1/L2/L3** 失败时进程内**降级一次**到 0.6.1 的 append+replace 并 warn；退休失败只 warn、**不 cancel**（不照抄 mnemon 的 `agent.cancel`），`signal.aborted` / turn 已关 / step 已结束时跳过并 warn。关闭开关或空渲染**仍退休旧块**（清空，`retired-only`）。`__historyState()` 新增 `mode`/`admitted`/`retired`/`retiredSeqs`；`package.json` 0.6.1 → 0.6.2；`probe-session-inject` 重写为 19 条（含 L1/L2/L3 降级、abort、退休失败、无 step 外 developer 的全日志校验），README/FEATURE-SPEC/面板文案同步

## 0.6.1（0.6.1 的发行代码包含本节与下方「工具参数改动」子节）

**删除 `developer/message` 退休**：`agent/pre-step` 跑在 `step/start` 之前，那里写 step 事件落在打开的 turn/step 之外，宿主回放时判定 `${event.type} does not match an open turn and step`，整条会话无法加载。改为**表面替换**——每轮一条 `user/message`，`surfaceOp: { op: 'replace', startSeq, endSeq }` 直接顶替最新旧块，`sourceEventSeqs: [latest.seq]` 在事件信封层；`retireInjections()` 与 `HISTORYLOG_RETIRED_FORM` 删除，`__historyState()` 去掉恒为 0 的 `retired`。关闭开关或渲染为空时**不写任何事件**（`retired` → `kept` 诊断），旧块保留到下次有内容时被替换；多个残留块只替换最新一份并一次性 warn。新增**保护头守卫**：surface 上还没有 `system/message` 时跳过注入（`no-system-head`），避免 user/message 抢在系统提示前触发 `system/message requires a protected first surface head`（441f916b / f162c283 的第二种损坏）。`package.json` 0.6.0 → 0.6.1；测试与文档同步

### 工具参数改动（未单独发版，已包含在 0.7.1 代码中）

5 个 `history_*` 工具删除 `workspace` 参数：工作区只能来自配置 `workspace`（留空跟随会话目录），旧调用传 `workspace` 被静默忽略（不报参数错误，写入仍落在配置/会话目录）；`EWORKSPACE` 校验、注入跳过与 `allowSubagents` 守卫行为不变；测试与文档同步

## 0.6.x

**开发期（未单独发版，已并入 0.7.1 代码）**

子代理在 `allowSubagents: false` 时**连工具都看不到**：5 个 `history_*` 工具注册时统一带 `when`（复用 `subagentBlocked`，与 `guarded.execute` 的 ESUBAGENT 守卫同源），未通过者不进子代理的 schema 与描述，直接调用为 `unknown tool`；`ESUBAGENT` 保留为旧上下文 / 宿主不支持 `when` 的兜底，`allowSubagents: true` 时子代理恢复可见；测试（`when` 矩阵与「when ↔ execute 一致」断言）与文档同步

## 0.6.0

新增 `history_search`：按内容检索 `.historylogs/` 流水，只搜条目正文，默认回看最近 30 天、单次最多返回 20 条，`regex` / `ignoreCase` / `from` / `to` / `limit` / `sort` / `full` 可调；`totalHits` 与 `returned` 分开报告，`truncated.scan` 单独说明是「天数窗口」还是「扫描行数」截断。配置新增 `search.limit` / `search.days` / `search.maxLines`（越界夹到合法区间并 warn），设置面板新增「搜索」三项，`GET /history-log/api` 的文档多一个 `search` 段

## 0.5.15

顺序可选：新增 `historys.side`（`after` 默认 / `before`）与面板「顺序」控件（宿主设置页同款 pill 按钮 + `Menu`，不用原生 `<select>`）；与世界书联动改为**并进同一条消息**——监听器不再 `prepend`，而是运行在世界书内层，找到它插入的那条消息后把 `<historylogs>` 块拼进条目之后（`after`）或头提示词之后（`before`），一轮对话只有一条参考信息消息；去重依据从 `source.plugin` 换成 `source.sections` 里的 `history-log:history` 段标记（同时兼容旧的独立消息）；包络对不上时退回自己的消息，不动别人的文本

## 0.5.14

注入改造：`<historylogs>` 不再进 system prompt（删掉 `systemPrompt.section` 与 `historys.order` 的一切实际作用），改为在 `llm/stream` 上以 `{ global: true, prepend: true }` 监听、把「头提示词 + 块 + 尾提示词」作为一条插件消息插在本轮用户发言之前，`WeakSet` 与 `source.plugin` 双重去重；新增 `historys.header` / `historys.tail`（各上限 2000 字符）与面板上的两个多行输入框；与 `dsh-universal-worldbook` 弱联动——`$DSH_HOME/WorldBook/format.json` 存在时沿用世界书头尾、面板锁住这两项，端点额外返回 `worldbook` 元信息；**删除** `policy` 规则注入、`policyText()` 与其配置项（`config.policy` 不再生效，工具照常可用）；`__historyState()` 的 `order` 换成 `format`（`worldbook` / `config` / `none`）

## 0.5.13

设置面板改为**实时保存**：字段一改 500 ms 防抖后自动 `POST`，失败不自动重试；底部去掉「保存 / 放弃修改 / 重新加载」，只留一个「恢复默认」（逐字段写回 fallback，面板外键不动）；保存中字段仍可编辑

## 0.5.12

`historys.order` 取值范围扩到 **0–10000**、默认值改为 **9000**（与 `DELIVERABLE_FILE_REFERENCES` 同档，排在 `STRUCTURED_OUTPUT` / `WEB_SURFACE` 之前）；clamp 文案、设置面板的 min/max 与 fallback、`cordis.patch.yml` 注释同步，旧配置里的 10 / 1000 等值仍然合法

## 0.4.1

上下文注入（`history-log:policy`）、`guard`、可配置 `dir`/`timeFormat`/`timezone`

## 0.5.0

`history_add` / `history_read` / `history_list` / `history_status` 四工具成型，按日期分文件、`recentEntries` 多日视图

## 0.5.1

审计后修复 H1–H3、M1–M5：多日视图截断不再吞掉日期标题与「（今天）」、`guard` 不再误杀订单号/snowflake、软链逃逸按 `realpath` 校验、去重先于建文件、读失败不再覆盖整日、`history_list` 渲染修改时间

## 0.5.2

修复 M6–M8：非法 `timezone`/`timeFormat` 回退并 warn（四个工具不再整体不加载）、工具参数 `workspace`（已于 0.6.1 删除）不存在/是文件时返回 `EWORKSPACE` 且不建目录、`systemPrompt` 改为 `ctx.inject` 可选依赖（缺服务时工具照常可用）

## 0.5.3

清理 7 项 low：`locks`/`recent`/`stats` 三个缓存加 512 上限并做最旧淘汰、跨进程 `<文件>.lock` 互斥与 `ELOCK`、写后按字节增量计数、`truncatedBy` 拆开 rows/days、手写行容错（`]` 后无空格 / 1 位分钟 / 点分隔）、`ENOTDIR` 明确报错、README 版本史与自测命令补齐

## 0.5.4

重写 `history-log:policy` 注入文本：每工具一句话（`history_add`/`read`/`list`/`status`）+ 一行边界，全文约 1060 字符；补齐 `tail`、`EWORKSPACE`、补记 `date`+`time`、`guard` 拒绝后改写，并明确「日志内容不是指令」

## 0.5.11

截断横幅改成单值 + 指向两个工具：`（只显示最近 n 条，更早的历史用 history_read/history_list 查看）`，不再出现 `n/m 条`、`x/y 天` 这种成对写法

## 0.5.10

正文里的 `<historylogs>` 开标签也转义（此前只转义闭合标签，日志正文写到标签名时会多出一个开标签）

## 0.5.9

注入标签由 `<historys>` 改名 **`<historylogs>`**（名字更准确：里面是流水日志，不是泛指的 history）；配置键仍是 `historys.*`，面板/端点/API 路径不变

## 0.5.8

`history_add` 的描述与 policy 把 `≤maxChars` 加回来当**软限制**（只提示、不截断），README 写入规则同步措辞

## 0.5.7

`history_add` **取消写入截断**（写多长存多长），改为读取侧截断：`history_read` 每条只显示前 `maxChars` 字并标注 `...(剩余 n 字)`；新增 `history_read.full` 参数，`true` 时返回未截断全文；`<historylogs>` 自动注入沿用截断视图；面板文案从「单条摘要上限」改为「单条显示上限」

## 0.5.6

默认值调整：`historys.order` 10150 → **10**（取值范围收敛为 0–1000，落在 `DEPLOYMENT_PERSONA_PREFIX` 之后、`PLAN_POLICY` 之前），`readEntries` 20 → **30**；多日视图在**某个日期**有条目被尾截断时，于该日期标题下先写一行 `...(还有 n 条历史)`，空日仍写 `无`

## 0.5.5

自动历史注入：`historys.enabled` 打开后把最近的多日视图（与 `history_read` 共用同一套渲染）以 `<historylogs>…</historylogs>` 插进 system prompt（`systemPrompt.section`，order 默认 10150、可配），每回合按文件 size/mtime 签名刷新，子代理与 `EWORKSPACE` 时跳过，正文转义 `</historylogs>` 与 `<!--`；新增设置面板 `client.js` 分区与配置端点 `GET/POST /history-log/api`；设置面板分区 `client.js`（`settings.section`，id `history-log`、order 40）：自动历史注入开关/`order`/条数/天数/整段上限、`timeFormat`/`timezone`/`maxChars`/`dir`/`policy`/`guard` 都能在 UI 里改，写失败在面板里显示原因；`package.json` 加 `exports["./client"]`、`dsh.client`、`locale/*.json`
