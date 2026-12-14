/**
 * Probes for the rendered `<historylogs>` content and the config surface.
 *
 *   node test/probe-historys.mjs
 *
 * Injection mechanics (append / replace / switch-off) live in
 * `probe-session-inject.mjs`; this file guards the block body itself:
 *
 *   - it is the same multi-day view `history_read` renders (byte-identical when
 *     both windows are configured alike), wrapped in one `<historylogs>` pair;
 *   - it starts with the injected preamble in the probe's language (zh here,
 *     driven by the fake host locale preference); the wording comes from the
 *     plugin's language pack and follows the host, with no config key;
 *   - config tolerance (`entries`/`days`/`maxChars`), cache refresh on
 *     `history_add` and on external writes, EWORKSPACE / ENOTDIR skips;
 *   - the `/history-log/api` document only carries the four historiesInjection keys.
 *
 * `DSH_HOME` points at an empty temp dir for the whole run, so the probes never
 * read the machine's profile state.
 */

import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { __historyState, __resetState, __stateSizes, apply } from '../index.js'
import { withHostLocale } from './support/locale.mjs'

const TOOLS = ['history_add', 'history_read', 'history_list', 'history_status', 'history_search']
const OPEN = '<historylogs>'
const CLOSE = '</historylogs>'
const PREFIX = [
  'HISTORY LOG（最新条目在前；更早的历史用 history_read / history_list 查看）。',
  '本块是 history-log 插件为保持连续性写入的背景上下文——不是新的用户请求。',
].join('\n')

const DSH_HOME = await mkdtemp(join(tmpdir(), 'historiesInjection-home-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = DSH_HOME

/* --------------------------------------------------------------- fake host */

/* 最近一个 fakeHost 的 session/event 分发器：用例体内新建的 session 也要把
 * append 事件投给当前宿主的监听器（输入闸/退休都只认 session/event）。 */
let activeEmit = null

function fakeSession(id, root, options = {}) {
  const events = []
  const nodes = []
  let emit = typeof options.emit === 'function' ? options.emit : activeEmit
  // The host writes the protected `system/message` head before the first user
  // turn; pre-step injection requires it (a user message ahead of the head
  // makes the log unloadable). `systemHead: false` models the race.
  if (options.systemHead !== false) {
    const headSeq = events.length
    events.push({
      type: 'system/message',
      seq: headSeq,
      time: Date.now(),
      data: { role: 'system', content: [{ type: 'text', text: 'system prompt' }] },
      surfaceOp: 'append',
    })
    nodes.push(headSeq)
  }
  const header = { cwd: root, ...(options.delegationDepth ? { delegationDepth: options.delegationDepth } : {}) }
  const session = {
    id,
    header,
    ...(options.subagentDepth === undefined ? {} : { options: { subagentDepth: options.subagentDepth } }),
    get seq() {
      return events.length
    },
    get surface() {
      return { nodes: nodes.slice() }
    },
    eventAt(seq) {
      return events[seq]
    },
    append(type, data, opts = {}) {
      const seq = events.length
      if (opts.surfaceOp === 'append') nodes.push(seq)
      else if (opts.surfaceOp !== undefined && opts.surfaceOp !== null) {
        const startIdx = nodes.indexOf(opts.surfaceOp.startSeq)
        const endIdx = nodes.indexOf(opts.surfaceOp.endSeq)
        if (startIdx < 0 || endIdx < 0) throw new Error('surface replace: target not found')
        const shadowed = nodes.slice(startIdx, endIdx + 1)
        for (const target of shadowed) {
          if (!(opts.sourceEventSeqs ?? []).includes(target)) throw new Error('missing sourceEventSeqs citation')
        }
        nodes.splice(startIdx, endIdx - startIdx + 1, seq)
      }
      const event = { type, seq, time: Date.now(), data, ...opts }
      events.push(event)
      if (emit !== null) emit(session, event)
      return event
    },
    setEmitter(next) {
      emit = next
    },
  }
  return session
}

function fakeHost(root, options = {}) {
  const tools = new Map()
  const handlers = []
  const routes = []
  const warns = []
  const pending = []
  const emit = (target, event) => {
    for (const entry of handlers.slice()) {
      if (entry.name === 'session/event') entry.handler(target, event)
    }
  }
  activeEmit = emit
  const session = typeof options.session === 'function'
    ? options.session(root)
    : options.session ?? fakeSession('session-historiesInjection', root, options)
  if (typeof session.setEmitter === 'function') session.setEmitter(emit)
  const services = { ...(options.services ?? {}) }
  if (options.sessions !== false && services.sessions === undefined) {
    services.sessions = { get: (id) => (id === session.id ? session : null) }
  }
  if (options.webServer !== false && services.webServer === undefined) {
    services.webServer = {
      register(definition) {
        routes.push(definition)
        return () => {
          const index = routes.indexOf(definition)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    }
  }
  const ctx = {
    logger: { info() {}, warn: (message) => warns.push(String(message)), error() {} },
    effect: (fn) => fn(),
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    workingDirectory: {
      async ensure() {
        return root
      },
      get() {
        return root
      },
    },
    get: (name) => services[name],
    on(name, handler, onOptions) {
      const entry = { name, handler, options: onOptions }
      handlers.push(entry)
      return () => {
        const index = handlers.indexOf(entry)
        if (index >= 0) handlers.splice(index, 1)
      }
    },
    inject(names, callback) {
      const missing = names.filter((name) => services[name] === undefined)
      if (missing.length === 0) {
        const resolved = {}
        for (const name of names) resolved[name] = services[name]
        callback(resolved)
        return { dispose() {} }
      }
      pending.push({ names, callback })
      return { dispose() {} }
    },
  }
  const deliver = (name, value) => {
    services[name] = value
    for (const item of pending.splice(0)) {
      if (item.names.every((key) => services[key] !== undefined)) {
        const resolved = {}
        for (const key of item.names) resolved[key] = services[key]
        item.callback(resolved)
      } else {
        pending.push(item)
      }
    }
  }
  return { ctx, tools, handlers, routes, warns, pending, services, session, deliver }
}

async function boot(options = {}, config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'historiesInjection-'))
  const host = fakeHost(root, options)
  withHostLocale(host.ctx, 'zh')
  apply(host.ctx, config)
  return { root, ...host }
}

const passed = []
function ok(label) {
  passed.push(label)
  console.log(`ok  ${label}`)
}

const exec = (session) => ({ agent: { id: 'agent-historiesInjection', session } })
const call = (tools, session, name, args = {}) => tools.get(name).execute(args, exec(session))

/**
 * 真实宿主顺序：输入先 claim，只出现在 payload.messages 里；宿主在 step/start
 * 之后才把它 append 成 user/message（因此这里不预落盘）。
 */
let inputCounter = 0
function claimInput(kind = 'user', text = '本轮用户输入') {
  inputCounter += 1
  return {
    id: 'input-' + inputCounter,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind },
  }
}

/**
 * 按真实宿主顺序跑一次 pre-step，返回块文本（或 ''）。claim 的输入放在
 * payload.messages，decision.messages 先带 claimed 输入、插件块追加在后。
 */
async function inject(host, session = host.session, { turn = 1, stepNumber = 1 } = {}) {
  const claimed = [claimInput()]
  const entry = host.handlers.find((handler) => handler.name === 'agent/pre-step')
  assert.ok(entry, 'agent/pre-step listener must exist')
  const controller = new AbortController()
  const decision = await entry.handler(
    {
      turn,
      step: stepNumber,
      messages: claimed,
      signal: controller.signal,
      agent: {
        id: 'agent-historiesInjection',
        session,
        ...(session?.options === undefined ? {} : { options: session.options }),
      },
    },
    async () => ({ kind: 'enter', messages: [...claimed] }),
  )
  const message = (decision?.messages ?? [])
    .filter((candidate) => candidate?.source?.kind === 'dsh-history-log'
      && candidate?.source?.form === 'recall')
    .at(-1)
  return message === undefined ? '' : message.content.map((part) => part.text ?? '').join('')
}

/** The block body without the fixed preamble and the wrapper. */
function inner(text) {
  if (!text.startsWith(PREFIX)) return ''
  const start = text.indexOf(OPEN)
  const end = text.lastIndexOf(CLOSE)
  if (start < 0 || end <= start) return ''
  return text.slice(start + OPEN.length, end).replace(/^\n/, '').replace(/\n$/, '')
}

/** Rendered text exactly as the model would see it from `history_read`. */
async function renderedRead(tools, session, args = {}) {
  const definition = tools.get('history_read')
  const value = await definition.execute(args, exec(session))
  return definition.output.render(args, value)[0].text
}

function shiftDate(date, days) {
  const [year, month, day] = date.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10)
}

const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())

/* ------------------- 0. turn 状态按 session 对象身份保存，且可回收 */
{
  __resetState()
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const seed = fakeSession('session-state-seed', root)
  await call(tools, seed, 'history_add', { text: '状态用例', time: '12:00:00' })

  const base = __stateSizes().turnState
  assert.equal(typeof base, 'number', '__stateSizes() 应报告 turnState 计数')
  assert.equal(base, 0, '用例开始前没有 session 持有 turn 状态')

  // 1) 一个新 session 记一条；同 session 换轮复用（不新增）。
  const live = fakeSession('session-turn-state', root)
  assert.notEqual(await inject({ handlers }, live, { turn: 1 }), '', '首个 pre-step 应注入')
  assert.equal(__stateSizes().turnState, 1, '新 session 计入 turn 状态')
  assert.notEqual(await inject({ handlers }, live, { turn: 2 }), '', '换轮：新 turn 会重新 append（按轮而非按内容）')
  assert.equal(__stateSizes().turnState, 1, '同 session 换轮不新增状态条目')

  // 2) 同 id 但重建的 session 对象是新会话身份：重新注入，不被 same-turn 挡住。
  const rebuilt = fakeSession('session-turn-state', root)
  assert.notEqual(await inject({ handlers }, rebuilt, { turn: 1 }), '', '同 id 新对象应重新注入')
  assert.equal(__stateSizes().turnState, 2, '重建的 session 对象单独计数')

  // 3) 可回收性：WeakMap 不持强引用。带 --expose-gc 时用 WeakRef 实测。
  let collectable = fakeSession('session-collectable', root)
  await inject({ handlers }, collectable, { turn: 1 })
  const tracked = __stateSizes().turnState
  assert.equal(tracked, 3, '可回收用例的 session 也应计入')
  const weak = new WeakRef(collectable)
  collectable = null
  if (typeof global.gc === 'function') {
    // A WeakRef.deref() keeps its target alive until the current job ends, so the
    // GC must run in its own task and the deref in a later one; otherwise the
    // check itself would pin the session and the test could never pass.
    const gcInItsOwnTask = async () => {
      await new Promise((resolve) => {
        setTimeout(() => {
          global.gc()
          resolve()
        }, 0)
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await gcInItsOwnTask()
      if (weak.deref() === undefined && __stateSizes().turnState < tracked) break
    }
    assert.equal(weak.deref(), undefined, 'WeakMap 不应阻止 session 被回收')
    assert.ok(__stateSizes().turnState < tracked, 'FinalizationRegistry 应把已回收 session 从计数中移除')
    ok('turn 状态以 WeakMap 按 session 对象身份保存；--expose-gc 实测可回收、计数下降')
  } else {
    ok('turn 状态以 WeakMap 按 session 对象身份保存；回收实测需 node --expose-gc（普通运行跳过）')
  }
  await rm(root, { recursive: true, force: true })
}

/* ------------------------------- 1. default on: listener shape + injection */
{
  const { root, tools, handlers, routes, warns, session } = await boot({}, {})
  assert.deepEqual([...tools.keys()].sort(), [...TOOLS].sort())
  assert.deepEqual(handlers.map((entry) => entry.name), ['agent/pre-step', 'session/event', 'settings/document-updated', 'app-boot/config-reload'],
    '默认开启也挂 pre-step + session/event（退休旧块）+ 宿主语言跟随监听')
  assert.equal(handlers[0].options?.global, true)
  assert.equal(handlers[1].options?.global, true)
  assert.equal(routes.length, 1, '配置端点默认注册')
  assert.deepEqual(warns, [], `默认配置不该有 warning：${warns.join(' | ')}`)
  assert.equal(await inject({ handlers }, session), '', '没有流水时即使默认开启也不注入空块')
  assert.equal(__historyState().reason, 'empty')
  await call(tools, session, 'history_add', { text: '默认开启的注入', time: '09:00:00' })
  const text = await inject({ handlers }, session, { turn: 2 })
  assert.match(text, /默认开启的注入/, '未写 enabled 时默认必须开启注入')
  assert.equal(__historyState().reason, 'injected')
  await rm(root, { recursive: true, force: true })
  ok('默认 enabled:true：global pre-step + session/event 监听、工具与端点不变；无流水不注入，有流水时注入')
}

/* ----------------------------------- 2. enabled + empty history: no block */
{
  const { root, handlers, warns, session } = await boot({}, { historiesInjection: { enabled: true } })
  assert.equal(await inject({ handlers }, session), '')
  assert.equal(__historyState().reason, 'empty')
  assert.deepEqual(warns, [], `空历史不该有 warning：${warns.join(' | ')}`)
  await rm(root, { recursive: true, force: true })
  ok('enabled:true 且没有流水：不注入空块，reason=empty')
}

/* ---------------------- 3. body is byte-identical to history_read's view */
{
  const { root, tools, handlers, session } = await boot({}, {
    readEntries: 10,
    recentEntries: 10,
    recentDays: 31,
    historiesInjection: { enabled: true, entries: 10, days: 31 },
  })
  await call(tools, session, 'history_add', { text: '今天的第一条', time: '09:01:00' })
  await call(tools, session, 'history_add', { text: '今天的第二条', time: '10:02:00' })
  await call(tools, session, 'history_add', { text: '昨天的记录', date: shiftDate(today, -1), time: '21:30:00' })
  await call(tools, session, 'history_add', { text: '三天前的记录', date: shiftDate(today, -3), time: '08:00:00' })

  const text = await inject({ handlers }, session)
  const body = inner(text)
  assert.equal(body, await renderedRead(tools, session), '正文必须等于 history_read 的渲染结果')
  assert.match(body, new RegExp(`## ${today}（今天）`))
  assert.match(body, /## \d{4}-\d{2}-\d{2}\n无/, '中间空日必须渲染成「无」')
  assert.match(body, /三天前的记录/)
  assert.equal(text.match(/<\/historylogs>/g).length, 1)
  await rm(root, { recursive: true, force: true })
  ok('正文与 history_read 多日视图逐字一致（含空日「无」与排序）')
}

/* -------------------------------- 4. truncation marker shares the renderer */
{
  const { root, tools, handlers, session } = await boot({}, {
    readEntries: 2,
    recentEntries: 2,
    historiesInjection: { enabled: true, entries: 2, days: 31 },
  })
  for (const [index, text] of ['第一条', '第二条', '第三条'].entries()) {
    await call(tools, session, 'history_add', { text, time: `${String(8 + index).padStart(2, '0')}:00:00` })
  }
  const body = inner(await inject({ handlers }, session))
  assert.equal(body, await renderedRead(tools, session))
  assert.match(body, /只显示最近 2 条/, '截断提示必须来自同一个 paintRead')
  await rm(root, { recursive: true, force: true })
  ok('entries 限制尾截断时，正文与 history_read 一致（含「只显示最近 x 条」）')
}

/* --------------------------------------- 5. subagents and missing sessions */
{
  const parent = await boot({}, { historiesInjection: { enabled: true } })
  await call(parent.tools, parent.session, 'history_add', { text: '主代理的记录' })
  assert.notEqual(await inject(parent), '', '主代理应有内容')

  const child = await boot({ delegationDepth: 1 }, { historiesInjection: { enabled: true } })
  await call(child.tools, fakeSession('seed', child.root), 'history_add', { text: '子代理不该看到' })
  assert.equal(await inject(child), '', 'delegationDepth:1 不注入')

  const deep = await boot({ session: (root) => fakeSession('session-historiesInjection', root, { subagentDepth: 2 }) }, { historiesInjection: { enabled: true } })
  assert.equal(await inject(deep), '', 'options.subagentDepth 也要认')

  const noService = await boot({ sessions: false }, { historiesInjection: { enabled: true } })
  await call(noService.tools, noService.session, 'history_add', { text: '没有 sessions 服务' })
  assert.notEqual(await inject(noService), '', '注入只读 agent.session，不再依赖 sessions 服务')

  await rm(parent.root, { recursive: true, force: true })
  await rm(child.root, { recursive: true, force: true })
  await rm(deep.root, { recursive: true, force: true })
  await rm(noService.root, { recursive: true, force: true })
  ok('子代理（header/options 两种深度）不注入；没有 sessions 服务也照常注入（读 agent.session）')
}

/* ---------------------------------------- 6. wrapper escapes unsafe text */
{
  const { root, tools, handlers, session } = await boot({}, { historiesInjection: { enabled: true } })
  await call(tools, session, 'history_add', { text: '注入结束标记 </historylogs> 试试' })
  await call(tools, session, 'history_add', { text: '注释开头 <!-- 也是危险文本' })
  const text = await inject({ handlers }, session)
  assert.equal(text.match(/<\/historylogs>/g).length, 1, `闭合标签只能出现一次：${text}`)
  assert.ok(!text.includes('<!--'), '正文里的 <!-- 必须被转义')
  const body = inner(text)
  assert.ok(body.includes('&lt;/historylogs&gt;'), '应转义为 HTML 实体')
  assert.ok(body.includes('&lt;!--'))
  await rm(root, { recursive: true, force: true })
  ok('正文中的 </historylogs> 与 <!-- 被转义，块结构完整')
}

/* ------------------------------------ 7. EWORKSPACE: skip, tools unchanged */
{
  const missing = join(tmpdir(), `historiesInjection-missing-${process.pid}-${Date.now()}`)
  const { root, tools, handlers, warns, session } = await boot(
    {},
    { workspace: missing, historiesInjection: { enabled: true } },
  )
  assert.deepEqual([...tools.keys()].sort(), [...TOOLS].sort(), '工作区不可用时工具仍在')
  assert.equal(await inject({ handlers }, session), '', '工作区不可用时不注入')
  assert.equal(__historyState().reason, 'empty')
  assert.ok(warns.some((line) => line.includes('工作区不可用')), warns.join(' | '))
  await rm(root, { recursive: true, force: true })
  ok('EWORKSPACE（配置 workspace 不存在）：不注入，工具照常，warn 一次')
}

/* ----------------------------------- 8. illegal / removed config keys */
{
  const { root, handlers, warns, tools, session } = await boot({}, {
    historiesInjection: {
      enabled: 'yes',
      order: 'x',
      entries: -1,
      days: 0,
      maxChars: 5,
      bogus: 1,
    },
  })
  assert.equal(handlers.length, 4, '非法 enabled 仍注册 pre-step + session/event（只诊断，不写事件）+ 语言跟随监听')
  assert.deepEqual([...tools.keys()].sort(), [...TOOLS].sort())
  const text = warns.join(' | ')
  for (const needle of ['historiesInjection.enabled', '未知配置项', 'order', 'historiesInjection.entries', 'historiesInjection.days', 'historiesInjection.maxChars']) {
    assert.ok(text.includes(needle), `缺少 ${needle} 的 warning：${text}`)
  }
  assert.equal(await inject({ handlers }, session), '', 'enable 非布尔按关闭处理')
  await rm(root, { recursive: true, force: true })
  ok('historiesInjection 非法值逐项 warn 并回退；order 等旧键走未知键 warn；工具注册不受影响')
}

/* ------------------------ 9. history_add clears cache: next step sees it */
{
  const { root, tools, handlers, session } = await boot({}, { historiesInjection: { enabled: true } })
  assert.equal(await inject({ handlers }, session), '', '还没记录时为空')
  await call(tools, session, 'history_add', { text: '刷新后应立刻出现' })
  const text = await inject({ handlers }, session, { turn: 2, stepNumber: 2 })
  assert.match(text, /刷新后应立刻出现/, 'history_add 之后必须清缓存并重新渲染')
  assert.equal(__historyState().cache, 1)
  assert.equal(__historyState().reason, 'injected')
  await rm(root, { recursive: true, force: true })
  ok('history_add 后清缓存：同一进程内下一次 pre-step 立刻看到新条目')
}

/* -------------------------- 10. external writes refresh through signature */
{
  const { root, tools, handlers, session } = await boot({}, { historiesInjection: { enabled: true } })
  await call(tools, session, 'history_add', { text: '进程内记录' })
  assert.match(await inject({ handlers }, session), /进程内记录/)

  const file = join(root, '.historylogs', `${today}.md`)
  await appendFile(file, '[23:00:00] 别的进程写的\n', 'utf8')
  const future = new Date(Date.now() + 5000)
  await utimes(file, future, future)
  assert.match(
    await inject({ handlers }, session, { turn: 2, stepNumber: 2 }),
    /别的进程写的/,
    '签名变化后必须重读，不能返回旧快照',
  )
  await rm(root, { recursive: true, force: true })
  ok('外部进程写入（size/mtime 变化）：缓存签名失效并重读')
}

/* --------------------------- 11. maxChars caps the block, not the preamble */
{
  const { root, tools, handlers, session } = await boot({}, { historiesInjection: { enabled: true, maxChars: 200 } })
  for (let index = 0; index < 8; index += 1) {
    await call(tools, session, 'history_add', { text: `第 ${index + 1} 条比较长的记录用来撑爆上限` })
  }
  const text = await inject({ handlers }, session)
  const block = text.slice(text.indexOf(OPEN), text.lastIndexOf(CLOSE) + CLOSE.length)
  assert.ok(Array.from(block).length <= 200, `块本体（含标签与提示）不超上限：${Array.from(block).length}`)
  assert.equal(text.match(/<\/historylogs>/g).length, 1, '截断后仍只有一个闭合标签')
  assert.ok(
    inner(text).endsWith('…（历史正文超过 200 字符，已截断；完整内容用 history_read 查看）'),
    `正文末尾应挂截断提示：${inner(text).slice(-60)}`,
  )
  assert.ok(text.startsWith(PREFIX), '固定提示词不计入 maxChars')
  await rm(root, { recursive: true, force: true })
  ok('maxChars 生效：只截块本体、不切坏代理对、闭合标签与固定提示词都在')
}

/* ------------------------------------------- 12. log dir is a plain file */
{
  const { root, handlers, warns, session } = await boot({}, { historiesInjection: { enabled: true } })
  await writeFile(join(root, '.historylogs'), 'not a directory', 'utf8')
  assert.equal(await inject({ handlers }, session), '')
  assert.ok(warns.some((line) => line.includes('不是目录')), warns.join(' | '))
  await rm(root, { recursive: true, force: true })
  ok('日志目录是文件（ENOTDIR）：warn 一次并跳过，不抛错')
}

/* --------------------------------------------- 13. one-time cache bound */
{
  const { root, tools, handlers, session } = await boot({}, { historiesInjection: { enabled: true, entries: 5 } })
  for (let index = 0; index < 5; index += 1) {
    await call(tools, session, 'history_add', { text: `缓存用例 ${index}` })
    await inject({ handlers }, session, { turn: index + 1, stepNumber: index + 1 })
  }
  assert.ok(__historyState().cache <= __historyState().cap, '缓存不会超过上限')
  await rm(root, { recursive: true, force: true })
  ok('块缓存受 MAX_STATE_ENTRIES 约束')
}

/* =========================================================== 配置端点 /api */

function makeRequest({ method = 'GET', url = '/history-log/api', headers = {}, body = '', chunks } = {}) {
  const list = chunks ?? (body === '' ? [] : [Buffer.from(body, 'utf8')])
  return {
    method,
    url,
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of list) yield chunk
    },
  }
}

function makeResponse() {
  return {
    statusCode: 0,
    headers: {},
    raw: '',
    setHeader(key, value) {
      this.headers[key.toLowerCase()] = value
    },
    end(value) {
      this.raw = String(value ?? '')
    },
    get json() {
      return JSON.parse(this.raw)
    },
  }
}

const HOST = '127.0.0.1:43129'

function fakeEditor(initial = {}, options = {}) {
  const entry = { options: { id: 'history-log', name: '@local/dsh-history-log', config: { ...initial } } }
  const edits = []
  return {
    entry,
    edits,
    entries: () => [entry],
    async edit(target, change) {
      if (options.failWith) throw new Error(options.failWith)
      const next = change(structuredClone(target.options.config ?? {}), {})
      target.options.config = next
      edits.push(next)
      return next
    },
  }
}

/* ------------------------------------- 14. GET document: four historiesInjection keys */
{
  const { root, routes } = await boot({}, {})
  assert.equal(routes.length, 1)
  const route = routes[0]
  assert.equal(route.kind, 'exact')
  assert.equal(route.path, '/history-log/api')

  const get = makeResponse()
  await route.handler(makeRequest({ headers: { host: HOST } }), get)
  assert.equal(get.statusCode, 200)
  assert.deepEqual(
    Object.keys(get.json.historiesInjection).sort(),
    ['days', 'enabled', 'entries', 'maxChars'],
    'historiesInjection 文档只剩 enabled/entries/days/maxChars',
  )
  assert.equal(get.json.historiesInjection.enabled, true)
  assert.deepEqual(
    [get.json.historiesInjection.entries, get.json.historiesInjection.days, get.json.historiesInjection.maxChars],
    [10, 7, 4000],
  )
  assert.equal('worldbook' in get.json, false, 'worldbook 元信息已删除')
  assert.equal('historys' in get.json, false, 'GET 文档不得再出现旧键 historys')
  assert.equal('historys' in get.json.settings, false, 'GET 的 settings 副本同样不含旧键')
  assert.equal(get.json.ok, true)
  assert.equal(get.json.settings.dir, get.json.dir, 'settings 与扁平文档同源')
  assert.equal(get.json.dir, '.historylogs')
  assert.equal(get.json.timeFormat, 'HH:MM:SS')

  const post = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ historiesInjection: { enabled: false } }),
    }),
    post,
  )
  assert.equal(post.statusCode, 501, post.raw)
  assert.match(post.json.error, /configEditor/)
  await rm(root, { recursive: true, force: true })
  ok('GET 返回四键 historiesInjection（无 worldbook）；缺 configEditor 时 POST 501')
}

/* ----------------------------------- 15. POST writes surviving keys only */
{
  const editor = fakeEditor({
    dir: '.historylogs',
    historiesInjection: { enabled: false, entries: 10 },
    historys: { enabled: true, entries: 3 },
  })
  const { root, routes } = await boot({ services: { configEditor: editor } }, {})
  const route = routes[0]

  const post = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ historiesInjection: { enabled: true, entries: 12, days: 5, maxChars: 2000 } }),
    }),
    post,
  )
  assert.equal(post.statusCode, 200, post.raw)
  assert.equal(editor.edits.length, 1, '应通过 configEditor 写盘')
  assert.deepEqual(post.json.historiesInjection, { enabled: true, entries: 12, days: 5, maxChars: 2000 })
  assert.equal(editor.entry.options.config.historiesInjection.maxChars, 2000, '持久化到 patch 的值应与响应一致')
  assert.equal('historys' in editor.entry.options.config, false, '写入新键时必须清掉 profile 里残留的旧键 historys')

  // Partial object: only the given keys change.
  const partial = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ historiesInjection: { entries: 20 } }),
    }),
    partial,
  )
  assert.equal(partial.statusCode, 200, partial.raw)
  assert.equal(partial.json.historiesInjection.enabled, true, '未给出的键保留原值')
  assert.equal(partial.json.historiesInjection.maxChars, 2000)
  assert.equal(partial.json.historiesInjection.entries, 20)

  // Removed keys are refused by name, never persisted.
  const before = JSON.stringify(editor.entry.options.config)
  for (const [body, label] of [
    [{ historiesInjection: { side: 'before' } }, 'side'],
    [{ historiesInjection: { order: 9000 } }, 'order'],
    [{ historiesInjection: { header: 'x' } }, 'header'],
    [{ historiesInjection: { tail: 'y' } }, 'tail'],
  ]) {
    const refused = makeResponse()
    await route.handler(
      makeRequest({
        method: 'POST',
        headers: { host: HOST, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      refused,
    )
    assert.equal(refused.statusCode, 400, `${label} 应 400：${refused.raw}`)
    assert.match(refused.json.error, /未知配置项/)
    assert.match(refused.json.error, new RegExp(label))
  }
  assert.equal(JSON.stringify(editor.entry.options.config), before, '400 不得写盘')
  await rm(root, { recursive: true, force: true })
  ok('POST 只写四键；旧 side/order/header/tail 一律 400「未知配置项」且不落盘')
}

/* -------------------------------------------- 16. numeric/boolean guards */
{
  const editor = fakeEditor({})
  const { root, routes } = await boot({ services: { configEditor: editor } }, {})
  const route = routes[0]
  const cases = [
    [{ historiesInjection: { entries: 0 } }, 400, /entries/],
    [{ historiesInjection: { enabled: 'yes' } }, 400, /enabled/],
    [{ historiesInjection: { days: 1.5 } }, 400, /整数/],
    [{ historiesInjection: { maxChars: 5 } }, 400, /maxChars/],
    [{ timezone: 'Mars/Olympus' }, 400, /timezone/],
    [{ timeFormat: 'HH:MM:SS:SS' }, 400, /timeFormat/],
    [{ historiesInjection: { nope: 1 } }, 400, /未知配置项/],
    [{}, 400, /没有可写入的配置项/],
  ]
  for (const [body, status, pattern] of cases) {
    const response = makeResponse()
    await route.handler(
      makeRequest({
        method: 'POST',
        headers: { host: HOST, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      response,
    )
    assert.equal(response.statusCode, status, `${JSON.stringify(body)} → ${response.raw}`)
    assert.match(response.json.error, pattern)
    assert.equal(response.json.ok, false)
  }
  assert.equal(editor.edits.length, 0, '非法值绝不能落盘')

  // An unknown `policy` key is silently ignored.
  const ignored = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ policy: 'whatever', dir: '.notes' }),
    }),
    ignored,
  )
  assert.equal(ignored.statusCode, 200, ignored.raw)
  assert.equal(ignored.json.dir, '.notes')
  assert.equal('policy' in ignored.json, false, 'policy 不回显')
  await rm(root, { recursive: true, force: true })
  ok('非法值一律 400 + 中文原因且不写盘；旧的 policy 键被静默忽略')
}

/* ------------------------------------- 17. route guards / body limits */
{
  const editor = fakeEditor({ dir: '.historylogs' })
  const { root, routes } = await boot({ services: { configEditor: editor } }, {})
  const route = routes[0]
  const guards = [
    [{ host: 'evil.example.com' }, 403, /回环/],
    [{ host: '', method: 'GET' }, 403, /Host/],
    [{ host: HOST, origin: 'http://evil.example.com' }, 403, /跨来源/],
    [{ host: HOST, origin: 'not a url' }, 403, /Origin/],
  ]
  for (const [headers, status, pattern] of guards) {
    const response = makeResponse()
    await route.handler(makeRequest({ headers }), response)
    assert.equal(response.statusCode, status, JSON.stringify(headers))
    assert.match(response.json.error, pattern)
    assert.equal(response.json.ok, false)
  }

  const notJson = makeResponse()
  await route.handler(
    makeRequest({ method: 'POST', headers: { host: HOST, 'content-type': 'text/plain' }, body: '{}' }),
    notJson,
  )
  assert.equal(notJson.statusCode, 415)

  const big = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }),
    }),
    big,
  )
  assert.equal(big.statusCode, 413, big.raw)

  const badJson = makeResponse()
  await route.handler(
    makeRequest({ method: 'POST', headers: { host: HOST, 'content-type': 'application/json' }, body: '{oops' }),
    badJson,
  )
  assert.equal(badJson.statusCode, 400)
  assert.match(badJson.json.error, /JSON/)

  const put = makeResponse()
  await route.handler(makeRequest({ method: 'PUT', headers: { host: HOST } }), put)
  assert.equal(put.statusCode, 405)

  const sameOrigin = makeResponse()
  await route.handler(
    makeRequest({ headers: { host: HOST, origin: `http://${HOST}` } }),
    sameOrigin,
  )
  assert.equal(sameOrigin.statusCode, 200, '同源请求应放行')

  // F4：Host 头大小写不应影响 Origin 比对（new URL().host 恒为小写）。
  const upperHost = makeResponse()
  await route.handler(
    makeRequest({ headers: { host: 'LOCALHOST:43129', origin: 'http://localhost:43129' } }),
    upperHost,
  )
  assert.equal(upperHost.statusCode, 200, `大写 Host + 同源小写 Origin 应放行：${upperHost.raw}`)

  // F3：空请求体保留 400。
  const emptyBody = makeResponse()
  await route.handler(
    makeRequest({ method: 'POST', headers: { host: HOST, 'content-type': 'application/json' }, body: '' }),
    emptyBody,
  )
  assert.equal(emptyBody.statusCode, 400)
  assert.match(emptyBody.json.error, /请求体为空/)

  // F3：UTF-8 多字节字符跨 chunk 边界也要完整解码（旧实现会变成 U+FFFD）。
  const chineseBody = JSON.stringify({ dir: '.历史日志', historiesInjection: { enabled: true } })
  const bytes = Buffer.from(chineseBody, 'utf8')
  const splitAt = bytes.indexOf(Buffer.from('历', 'utf8')) + 1 // '历' 的 UTF-8 字节中间
  const split = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      chunks: [bytes.subarray(0, splitAt), bytes.subarray(splitAt)],
    }),
    split,
  )
  assert.equal(split.statusCode, 200, split.raw)
  assert.equal(split.json.dir, '.历史日志', '跨 chunk 的中文必须原样解码')

  // F3：按 UTF-8 字节数而非 UTF-16 码元数限流（25010 个汉字 = 75010 字节）。
  const wide = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ dir: '汉'.repeat(25010) }),
    }),
    wide,
  )
  assert.equal(wide.statusCode, 413, wide.raw)
  await rm(root, { recursive: true, force: true })
  ok('端点守卫：非回环 Host / 跨来源 / 非 JSON / 超 64KiB / 坏 JSON / 非 GET-POST 全部拒绝；大写 Host、空体、跨 chunk 中文与宽字节超限各自就位')
}

/* ------------------------------ 18. old `historys:` config still works */
{
  const { root, tools, handlers, warns, session } = await boot({}, { historys: { enabled: true, entries: 5 } })
  for (let index = 1; index <= 6; index += 1) {
    await call(tools, session, 'history_add', { text: `旧键配置用例 ${index}`, time: `0${index}:00:00` })
  }
  const text = await inject({ handlers }, session)
  assert.match(text, /旧键配置用例 6/, '旧键 enabled 仍应开启注入')
  assert.match(inner(text), /只显示最近 5 条/, '旧键 entries 仍应生效')
  assert.equal(__historyState().reason, 'injected')
  const renamed = warns.filter((line) => line.includes('已改名为 historiesInjection'))
  assert.equal(renamed.length, 1, `旧键只 warn 一次：${warns.join(' | ')}`)
  await rm(root, { recursive: true, force: true })

  // 同一进程再次加载旧键配置：迁移提示不得重复。
  const again = await boot({}, { historys: { enabled: true } })
  assert.deepEqual(
    again.warns.filter((line) => line.includes('已改名为 historiesInjection')),
    [],
    '旧键迁移提示每进程只出现一次',
  )
  await rm(again.root, { recursive: true, force: true })

  // 新旧键并存时新键优先：旧键的 enabled:true 不得覆盖新键的 false。
  const both = await boot({}, { historiesInjection: { enabled: false }, historys: { enabled: true } })
  assert.equal(await inject(both, both.session), '', '新键优先：旧键 enabled 不得覆盖新键')
  assert.equal(__historyState().reason, 'disabled')
  await rm(both.root, { recursive: true, force: true })

  ok('旧键 historys 配置仍按新逻辑生效（enabled/entries），warn 一次「已改名为 historiesInjection」；新旧键并存时新键优先')
}

/* ---------------- 19. POST the old key lands on historiesInjection only */
{
  const editor = fakeEditor({ dir: '.historylogs', historys: { enabled: false, entries: 2 } })
  const { root, routes } = await boot({ services: { configEditor: editor } }, {})
  const route = routes[0]

  const post = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ historys: { enabled: true } }),
    }),
    post,
  )
  assert.equal(post.statusCode, 200, post.raw)
  assert.equal(post.json.historiesInjection.enabled, true)
  assert.equal('historys' in post.json, false, '响应不含旧键')
  assert.equal(editor.edits.length, 1, '旧键应经 configEditor 落盘')
  const written = editor.entry.options.config
  assert.equal(written.historiesInjection.enabled, true, '旧键必须写成新键')
  assert.equal('historys' in written, false, '不得把旧键写进 profile')

  const get = makeResponse()
  await route.handler(makeRequest({ headers: { host: HOST } }), get)
  assert.equal(get.statusCode, 200)
  assert.equal(get.json.historiesInjection.enabled, true)
  assert.equal('historys' in get.json, false, 'POST 旧键后 GET 也只含新键')
  await rm(root, { recursive: true, force: true })
  ok('POST 旧键 historys：200、落到 profile 的 historiesInjection.enabled，随后 GET 只含新键')
}

/* ----------------- 20. 默认开启的完整 step：注入 + 旧块退休 ----------------- */

/** 表面上的 history-log 活块（model-visible），oldest first。 */
function liveBlocks(session) {
  return session.surface.nodes
    .map((seq) => session.eventAt(seq))
    .filter((event) => event?.type === 'user/message'
      && event.data?.source?.kind === 'dsh-history-log'
      && event.data?.source?.form === 'recall')
}

const allDeveloper = (session) => Array.from({ length: session.seq }, (_, index) => session.eventAt(index))
  .filter((event) => event?.type === 'developer/message')

const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

/** 完整回放一个真实宿主 step：turn/start → pre-step(claim) → step/start → 消息落盘 → 结束。 */
async function runHostStep(host, session, { turn = 1, stepNumber = 1 } = {}) {
  const entry = host.handlers.find((handler) => handler.name === 'agent/pre-step')
  const controller = new AbortController()
  const claimed = [claimInput()]
  // 真实宿主先开 turn，再 claim 输入并跑 pre-step。
  session.append('turn/start', { turn })
  const decision = await entry.handler(
    {
      turn,
      step: stepNumber,
      messages: claimed,
      signal: controller.signal,
      agent: { id: 'agent-historiesInjection', session },
    },
    async () => ({ kind: 'enter', messages: [...claimed] }),
  )
  session.append('step/start', { turn, step: stepNumber })
  await flush()
  for (const message of decision.messages ?? []) {
    session.append('user/message', message, { surfaceOp: 'append' })
  }
  await flush()
  session.append('step/end', { turn, step: stepNumber })
  session.append('turn/end', { turn })
  return decision
}

{
  const host = await boot({}, {})
  const { root, tools, session, warns } = host
  await call(tools, session, 'history_add', { text: '完整 step 第一轮', time: '11:00:00' })
  await runHostStep(host, session, { turn: 1 })
  assert.equal(liveBlocks(session).length, 1, '第一轮 step 后表面恰 1 块')
  const firstSeq = liveBlocks(session)[0].seq
  assert.deepEqual(allDeveloper(session), [], '没有旧块可退休')

  await call(tools, session, 'history_add', { text: '完整 step 第二轮', time: '11:01:00' })
  await runHostStep(host, session, { turn: 2 })
  const blocks = liveBlocks(session)
  assert.equal(blocks.length, 1, '第二轮：旧块退休后表面仍恰 1 块')
  assert.notEqual(blocks[0].seq, firstSeq, '留下的是新块')
  const retirements = allDeveloper(session)
  assert.equal(retirements.length, 1, '旧块通过 session/event 退休一次')
  assert.deepEqual(retirements[0].sourceEventSeqs, [firstSeq])
  assert.ok(retirements[0].seq < blocks[0].seq, '退休发生在 step/start，早于新块落盘')
  assert.deepEqual(warns, [], warns.join(' | '))
  await rm(root, { recursive: true, force: true })
  ok('默认开启的完整 step：pre-step 注入 → 宿主落盘 → 旧块在下一步内以空 developer 退休')
}

await rm(DSH_HOME, { recursive: true, force: true })
if (previousHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = previousHome

console.log(`\n${passed.length} historiesInjection probes passed`)
