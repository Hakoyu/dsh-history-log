# CHANGELOG — dsh-history-log

本文件从 README.md 拆出（原 README 第 435–477 行），**历史原文未改写、未删行**。
`package.json` 的 `version` 是唯一权威；文中提到的 `AUDIT.md` / `FEATURE-SPEC.md` 等属于
当时的审计与规格记录，已不随本包提供。

版本史（`package.json` 的 `version` 是唯一权威，README 与 `AUDIT.md` 的「当前版本」都
跟着它走）。下表**只有第一行是本版**；标「未单独发版」的行是这批实现的开发过程记录，
代码已经包含在本版里，**不代表还有未实现的版本**。历史行里的「本版」指该行所属的版本
（0.6.2 起标注为「上一版」），不代表当前版本：

| 版本 | 内容 |
| --- | --- |
| **0.7.0（本版，= `package.json` 的 version）** | **不兼容变更：配置节 `historys` 改名为 `historiesInjection`**——旧键仍可读（缺失新键时按旧键生效，并 warn 一条提示迁移），`POST /history-log/api` 也接受旧键但只写新键、`GET` 只返回新键，`<historylogs>` 标签与 `.historylogs` 目录不变；**删除 `dedupeMs` 与 `duplicate`**（`history_add` 返回字段去掉 `duplicate`，同一回合的重复摘要各写一行，不再有去重窗口）；注入降级路径的状态名 `legacy` 改为 `append`（`__historyState().mode` 取值 `unknown` / `messages` / `append`），降级 warning 与诊断文案去掉版本号和「旧宿主」措辞；测试与文档同步（`test/probe-historys.mjs` 文件名不变，文件内标题改为 injection）** |
| **0.6.2（上一版）** | **注入改为 mnemon 式（PLAN-02）**：`agent/pre-step` 不再 `session.append`，而是把一条 `user` 消息**追加进 `next()` 的 `decision.messages`**，由宿主在 `step/start` 之后以 `surfaceOp: 'append'` 落盘 → 注入出现在**本轮请求的最新位置**、Chat 界面可见；**旧块退休**改由新增的全局 `session/event` 监听完成：匹配 `(turn, step)` 的 `step/start` 上 `queueMicrotask`，一微任务后对每个旧块写**空 `developer/message`**（`surfaceOp: { op: 'replace', startSeq, endSeq }` 单节点 + 信封层 `sourceEventSeqs`，`source.form: 'recall-retired'`）——一次性退休**全部**旧块，`content: []` 不产生 wire message。**删除新路的 `hasSystemHead` 守卫**（宿主保证 system 先落盘），旧路保留。**旧宿主三层探针 L1/L2/L3** 失败时进程内**降级一次**到 0.6.1 的 append+replace 并 warn；退休失败只 warn、**不 cancel**（不照抄 mnemon 的 `agent.cancel`），`signal.aborted` / turn 已关 / step 已结束时跳过并 warn。关闭开关或空渲染**仍退休旧块**（清空，`retired-only`）。`__historyState()` 新增 `mode`/`admitted`/`retired`/`retiredSeqs`；`package.json` 0.6.1 → 0.6.2；`probe-session-inject` 重写为 19 条（含 L1/L2/L3 降级、abort、退休失败、无 step 外 developer 的全日志校验），README/FEATURE-SPEC/面板文案同步 || 0.6.1（= 上一版；本行 + 下方 4 行「未单独发版」的改动共同构成本版代码） | **删除 `developer/message` 退休**：`agent/pre-step` 跑在 `step/start` 之前，那里写 step 事件落在打开的 turn/step 之外，宿主回放时判定 `${event.type} does not match an open turn and step`，整条会话无法加载。改为**表面替换**——每轮一条 `user/message`，`surfaceOp: { op: 'replace', startSeq, endSeq }` 直接顶替最新旧块，`sourceEventSeqs: [latest.seq]` 在事件信封层；`retireInjections()` 与 `HISTORYLOG_RETIRED_FORM` 删除，`__historyState()` 去掉恒为 0 的 `retired`。关闭开关或渲染为空时**不写任何事件**（`retired` → `kept` 诊断），旧块保留到下次有内容时被替换；多个残留块只替换最新一份并一次性 warn。新增**保护头守卫**：surface 上还没有 `system/message` 时跳过注入（`no-system-head`），避免 user/message 抢在系统提示前触发 `system/message requires a protected first surface head`（441f916b / f162c283 的第二种损坏）。`package.json` 0.6.0 → 0.6.1；测试与文档同步 |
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
