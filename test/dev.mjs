/**
 * Self-test for @local/dsh-history-log — no DSH host needed.
 *
 *   node test/dev.mjs
 *
 * Builds a fake plugin context (tools.register + workingDirectory.ensure),
 * then exercises every tool against throwaway workspaces.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { withHostLocale } from './support/locale.mjs'

// 输出语言跟随宿主 locale 设置；本探针的断言写的是中文文案，因此夹具钉住 zh。
const applyZh = (ctx, config = {}) => {
  withHostLocale(ctx, 'zh')
  return apply(ctx, config)
}

function fakeHost(root, options = {}) {
  const tools = new Map()
  /** 注册第二参（`{ when }`）按工具名留存：注册层断言与宿主可见性模拟都靠它。 */
  const registrations = new Map()
  const contexts = []
  const handlers = []
  const sessions = new Map()
  const sessionsService = { get: (id) => sessions.get(id) ?? null }
  const warns = []
  const pending = []
  const ctx = {
    logger: {
      info() {},
      warn: (message) => warns.push(String(message)),
      error() {},
    },
    effect: (fn) => fn(),
    tools: {
      register(definition, registerOptions) {
        tools.set(definition.name, definition)
        registrations.set(definition.name, registerOptions)
        return () => {
          tools.delete(definition.name)
          registrations.delete(definition.name)
        }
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
    get(name) {
      if (name === 'sessions') return sessionsService
      return undefined
    },
  }
  // 注入入口：agent/pre-step 监听器 + session.append。
  if (options.on !== false) {
    ctx.on = (name, handler, onOptions) => {
      handlers.push({ name, handler, options: onOptions })
      return () => {}
    }
  }
  if (options.systemPrompt !== false) {
    ctx.systemPrompt = {
      context(definition) {
        contexts.push(definition)
        return () => {}
      },
    }
  }
  if (options.inject === 'throw') {
    // a host whose ctx.inject has a different signature
    ctx.inject = () => {
      throw new Error('unsupported inject signature')
    }
  } else if (options.inject) {
    // cordis semantics: the callback runs only once every service exists, and
    // the plugin body has already been applied either way.
    ctx.inject = (services, callback) => {
      const ready = services.every((service) => ctx[service] !== undefined)
      if (ready && options.inject !== 'defer') callback(ctx)
      else pending.push({ services, callback })
      return { dispose() {} }
    }
  }
  /** provide a service later, the way a host starts plugins in order */
  const deliver = (service, value) => {
    ctx[service] = value
    for (const item of pending.splice(0)) {
      if (item.services.every((name) => ctx[name] !== undefined)) item.callback(ctx)
      else pending.push(item)
    }
  }
  return { ctx, tools, registrations, contexts, handlers, sessions, sessionsService, warns, pending, deliver }
}

const exec = { agent: { id: 'agent-test', session: 'session-test' } }

/* 注册层 `when` 的判定矩阵：四种 agent 形状与 probe-subagent-access 保持一致。 */
const mainAgent = { id: 'agent-main', session: { header: { delegationDepth: 0 } } }
const childAgent = { id: 'agent-child', session: { header: { delegationDepth: 1 } } }
/** 后台 / 调度代理：没有 session header，只有 options.subagentDepth。 */
const backgroundAgent = { id: 'agent-background', options: { subagentDepth: 1 } }
/** 深度读不出来：读 header 的 getter 直接抛错 → Infinity → 按子代理隐藏。 */
const opaqueAgent = Object.defineProperty({ id: 'agent-opaque' }, 'session', {
  get() {
    throw new Error('session header unreadable')
  },
})

/** 模拟宿主每步的 admitted 集合：`when` 未通过的工具不进 schema 与描述。 */
function admittedTools(registrations, agent) {
  return [...registrations.entries()]
    .filter(([, registerOptions]) => registerOptions?.when({ agent }))
    .map(([name]) => name)
}

/** 模拟宿主 `resolve()`：未 admitted 的工具直接解析为 undefined（= unknown tool）。 */
function resolveDirectCall(registrations, tools, agent, name) {
  const registerOptions = registrations.get(name)
  if (registerOptions === undefined || !registerOptions.when({ agent })) return undefined
  return tools.get(name)
}

/** A session stand-in: surface nodes + append, as `agent/pre-step` uses it. */
function fakeSession(root, options = {}) {
  const events = []
  const nodes = []
  // The host writes the protected `system/message` head before the first user
  // turn, and pre-step injection requires it: a user message in front of that
  // head makes the log unloadable. `systemHead: false` models the race.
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
  return {
    id: options.id ?? 'session-test',
    header: { cwd: root, ...(options.delegationDepth ? { delegationDepth: options.delegationDepth } : {}) },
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
      return event
    },
  }
}

/**
 * 按真实宿主顺序跑一次 `agent/pre-step`：输入先 claim（只出现在
 * payload.messages），next() 的 decision.messages 带着它；返回插件块文本
 * （没有注入时为 ''）。`noDecisionMessages` 模拟不提供 messages 的 L1 宿主，
 * 此时输入只能先落盘、再经 session/event 对账（兼容路径）。
 */
async function injected(handlers, session, { noDecisionMessages = false } = {}) {
  const entry = handlers.find((item) => item.name === 'agent/pre-step')
  if (entry === undefined) return ''
  const claimed = []
  if (typeof session.append === 'function') {
    const message = {
      id: 'input-' + session.seq,
      role: 'user',
      content: [{ type: 'text', text: '本轮用户输入' }],
      source: { kind: 'user' },
    }
    if (noDecisionMessages) {
      const event = session.append('user/message', message, { surfaceOp: 'append' })
      handlers.find((item) => item.name === 'session/event')?.handler(session, event)
    } else {
      claimed.push(message)
    }
  }
  const controller = new AbortController()
  const payload = {
    turn: 1,
    step: 1,
    messages: claimed,
    signal: controller.signal,
    agent: {
      id: 'agent-test',
      session,
      ...(session?.options === undefined ? {} : { options: session.options }),
    },
  }
  if (noDecisionMessages) delete payload.messages
  const decision = await entry.handler(payload, async () => ({ kind: 'enter', messages: [...claimed] }))
  const message = (decision?.messages ?? [])
    .filter((candidate) => candidate?.source?.kind === 'dsh-history-log'
      && candidate?.source?.form === 'recall')
    .at(-1)
  if (message !== undefined) return message.content.map((part) => part.text ?? '').join('')
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : []
  const event = nodes
    .map((seq) => session.eventAt(seq))
    .filter((candidate) => candidate?.type === 'user/message'
      && candidate.data?.source?.kind === 'dsh-history-log'
      && candidate.data?.source?.form === 'recall')
    .at(-1)
  return event === undefined ? '' : event.data.content.map((part) => part.text ?? '').join('')
}

function todayInShanghai() {
  const parts = {}
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  for (const part of formatter.formatToParts(new Date())) {
    if (part.type !== 'literal') parts[part.type] = part.value
  }
  return `${parts.year}-${parts.month}-${parts.day}`
}

const root = await mkdtemp(join(tmpdir(), 'history-log-'))
const { ctx, tools, registrations, contexts, handlers } = fakeHost(root)
applyZh(ctx, {})

for (const wanted of ['history_add', 'history_read', 'history_list', 'history_search', 'history_status']) {
  assert.ok(tools.has(wanted), `missing tool ${wanted}`)
}
assert.deepEqual(
  [...tools.keys()],
  ['history_add', 'history_read', 'history_list', 'history_search', 'history_status'],
  'history_search registers between history_list and history_status',
)
console.log('registered:', [...tools.keys()].join(', '))

/* 0b. 注册层 when：5 个工具共用同一个判定，默认配置下子代理连 schema / 描述都不收 */
const ALL_TOOLS = ['history_add', 'history_read', 'history_list', 'history_search', 'history_status']
const toolWhen = registrations.get('history_add').when
assert.equal(typeof toolWhen, 'function', 'history_add 注册时应带 when')
for (const name of ALL_TOOLS) {
  assert.equal(typeof registrations.get(name)?.when, 'function', `${name} 注册时应带 when`)
  assert.equal(
    registrations.get(name).when,
    toolWhen,
    `${name} 的 when 应与 history_add 是同一个函数（同源判定，不复制第二套逻辑）`,
  )
}
assert.equal(toolWhen({ agent: mainAgent }), true, '主代理应始终可见')
assert.equal(toolWhen({ agent: childAgent }), false, '子代理 + 默认配置应不可见')
assert.equal(toolWhen({ agent: backgroundAgent }), false, '只有 options.subagentDepth 的子代理也应不可见')
assert.equal(toolWhen({ agent: opaqueAgent }), false, '深度不可读应 fail-closed（不可见）')
assert.equal(toolWhen({}), true, '无 agent 应放行（兼容既有测试的直接调用）')
assert.equal(toolWhen(), true, 'when 不带 context 也应放行')
assert.deepEqual(admittedTools(registrations, mainAgent), ALL_TOOLS, '主代理应看到全部 5 个工具')
assert.deepEqual(admittedTools(registrations, childAgent), [], '子代理默认配置下 5 个工具都不进 schema / 描述')
assert.equal(
  resolveDirectCall(registrations, tools, childAgent, 'history_add'),
  undefined,
  '未下发的工具直接调用应解析为 unknown tool（宿主语义）',
)
assert.equal(typeof resolveDirectCall(registrations, tools, mainAgent, 'history_add')?.execute, 'function')
console.log('when: 5 tools share one predicate; main visible / subagent hidden (unknown tool)')

/* 0c. 两层并存：when 负责隐藏，execute 的 ESUBAGENT 仍兜底（旧上下文 / 宿主不支持 when） */
{
  const denied = await tools.get('history_add').execute({ text: '子代理不该写进来' }, { agent: childAgent })
  assert.equal(denied.ok, false, `ESUBAGENT 兜底应仍生效：${JSON.stringify(denied)}`)
  assert.equal(denied.code, 'ESUBAGENT')
}

/* 0d. allowSubagents: true 时子代理恢复可见；配置只认严格 true */
{
  const openRoot = await mkdtemp(join(tmpdir(), 'history-log-when-open-'))
  const open = fakeHost(openRoot)
  applyZh(open.ctx, { allowSubagents: true })
  const openWhen = open.registrations.get('history_add').when
  for (const name of ALL_TOOLS) {
    assert.equal(open.registrations.get(name).when, openWhen, `${name} 应共用同一个 when`)
  }
  assert.equal(openWhen({ agent: childAgent }), true, 'allowSubagents:true 时子代理恢复可见')
  assert.equal(openWhen({ agent: opaqueAgent }), true, '严格 true 短路：深度不可读也放行')
  assert.deepEqual(admittedTools(open.registrations, childAgent), ALL_TOOLS)

  const looseRoot = await mkdtemp(join(tmpdir(), 'history-log-when-loose-'))
  const loose = fakeHost(looseRoot)
  applyZh(loose.ctx, { allowSubagents: 'true' })
  assert.equal(
    loose.registrations.get('history_add').when({ agent: childAgent }),
    false,
    '字符串 "true" 仍按禁用处理（保持 fail-safe）',
  )
}
console.log('when: allowSubagents:true restores subagent visibility; string "true" stays hidden')

/* 0a. no tool declares a `workspace` parameter; status takes no args */
for (const tool of ['history_add', 'history_read', 'history_list', 'history_search', 'history_status']) {
  const properties = tools.get(tool).parameters?.properties ?? {}
  assert.equal(Object.hasOwn(properties, 'workspace'), false, `${tool} 不得再声明 workspace 参数`)
}
assert.deepEqual(tools.get('history_status').parameters, { type: 'object', properties: {} })
console.log('schema: 5 tools declare no workspace parameter')

/* 0. the skill rules ship in the history_add description; nothing touches systemPrompt */
assert.equal(contexts.length, 0, '默认不再向 systemPrompt 注册任何上下文')
assert.deepEqual(handlers.map((item) => item.name), ['agent/pre-step', 'session/event', 'settings/document-updated', 'app-boot/config-reload'],
  '默认开启也挂 pre-step（有新输入才注入）+ session/event（退休旧块）+ 宿主语言跟随监听')
assert.equal(handlers[0].options?.global, true)
const addDescription = tools.get('history_add').description ?? ''
assert.match(addDescription, /history_add|每个用户回合至少调用一次/)
assert.match(addDescription, /尽量 ≤100 字/)
assert.match(addDescription, /不要记录/)
console.log('policy: no systemPrompt context; rules live in the history_add description')

const today = todayInShanghai()
const todayFile = join(root, '.historylogs', `${today}.md`)

/* 1. status before anything exists */
let value = await tools.get('history_status').execute({}, exec)
assert.equal(value.ok, true)
assert.equal(value.dirExists, false)
assert.equal(value.exists, false)
console.log('status(before):', value.relativePath)

/* 2. first add — directory, title line, clock, whitespace folding */
value = await tools.get('history_add').execute({
  text: '  第一回合：\n用户问   插件结构  ',
}, exec)
assert.equal(value.ok, true, JSON.stringify(value))
assert.equal(value.created, true)
assert.equal(value.entries, 1)
assert.match(value.line, /^\[\d{2}:\d{2}:\d{2}\] 第一回合： 用户问 插件结构$/)
let content = await readFile(todayFile, 'utf8')
assert.ok(content.startsWith(`# ${today}\n\n`), 'title line missing')
assert.ok(content.includes(`\n${value.line}\n`), 'entry missing')
console.log('add(first):', value.line)

/* 3. a duplicated [HH:mm] prefix is stripped, second entry appended */
value = await tools.get('history_add').execute({ text: '[09:05] 带时间戳前缀' }, exec)
assert.equal(value.entries, 2)
assert.match(value.line, /^\[\d{2}:\d{2}:\d{2}\] 带时间戳前缀$/)

/* 4. backfill another date requires an explicit time */
value = await tools.get('history_add').execute({ text: '补记', date: '2026-01-02' }, exec)
assert.equal(value.ok, false)
assert.match(value.error.message, /补记其它日期时请同时给出 time/)
console.log('add(no time) rejected:', value.error.message)

/* 5. backfill with time normalizes 8:05 -> 08:05 */
value = await tools.get('history_add').execute({ text: '补记', date: '2026-01-02', time: '8:05' }, exec)
assert.equal(value.ok, true)
assert.equal(value.line, '[08:05:00] 补记')
assert.equal(value.relativePath, '.historylogs/2026-01-02.md')
assert.equal(value.created, true)
content = await readFile(value.path, 'utf8')
assert.ok(content.startsWith('# 2026-01-02\n\n'))

/* 6. impossible dates are rejected */
value = await tools.get('history_add').execute({ text: 'x', date: '2026-02-30', time: '10:00' }, exec)
assert.equal(value.ok, false)
assert.match(value.error.message, /日期不存在/)

/* 7. empty text is rejected */
value = await tools.get('history_add').execute({ text: '  \n  ' }, exec)
assert.equal(value.ok, false)
assert.match(value.error.message, /text 不能为空/)

/* 8. read today, and tail truncation */
value = await tools.get('history_read').execute({ date: today }, exec)
assert.equal(value.ok, true)
assert.equal(value.exists, true)
assert.equal(value.entries, 2)
assert.equal(value.truncated, false)
assert.equal(value.content.split('\n').length, 2)
console.log('read(today):', value.relativePath, `${value.entries} 条`)

value = await tools.get('history_read').execute({ date: today, tail: 1 }, exec)
assert.equal(value.returned, 1)
assert.equal(value.truncated, true)

/* 9. read a day without a file does not create it */
value = await tools.get('history_read').execute({ date: '1999-01-01' }, exec)
assert.equal(value.ok, true)
assert.equal(value.exists, false)

/* 10. list: two days, descending */
value = await tools.get('history_list').execute({}, exec)
assert.equal(value.ok, true)
assert.equal(value.total, 2)
assert.deepEqual(value.files.map((file) => file.date), [today, '2026-01-02'])
console.log('list:', value.files.map((file) => `${file.date}(${file.entries})`).join(' '))

/* 11. status reflects the entries of today */
value = await tools.get('history_status').execute({}, exec)
assert.equal(value.exists, true)
assert.equal(value.entries, 2)

/* 12. twenty parallel adds cannot interleave */
await Promise.all(
  Array.from({ length: 20 }, (_, index) => tools.get('history_add').execute({ text: `并发 ${index}` }, exec)),
)
value = await tools.get('history_read').execute({ date: today, tail: 100 }, exec)
assert.equal(value.entries, 22)
const lines = value.content.split('\n')
assert.equal(lines.length, 22)
assert.ok(lines.every((line) => /^\[\d{2}:\d{2}:\d{2}\] /.test(line)), 'interleaved or malformed line')
console.log('parallel: 22 条，全部单行')

/* 13. writing keeps the whole line; maxChars only clips it when read */
const otherRoot = await mkdtemp(join(tmpdir(), 'history-log-short-'))
const short = fakeHost(otherRoot)
applyZh(short.ctx, { maxChars: 10 })
value = await short.tools.get('history_add').execute({ text: '0123456789ABCDEF' }, exec)
assert.equal(value.ok, true)
assert.equal(value.line, `[${value.time}] 0123456789ABCDEF`, 'history_add 不得截断')
assert.equal(value.truncated, false)

const clipped = await short.tools.get('history_read').execute({ date: value.date }, exec)
assert.equal(clipped.content, `[${value.time}] 0123456789...(剩余 6 字)`)
const full = await short.tools.get('history_read').execute({ date: value.date, full: true }, exec)
assert.equal(full.content, `[${value.time}] 0123456789ABCDEF`, 'full:true 必须给全文')
const recentFull = await short.tools.get('history_read').execute({ full: true }, exec)
assert.equal(recentFull.content, `## ${value.date}（今天）
[${value.time}] 0123456789ABCDEF`)
console.log('maxChars: 写全长、读时截断、full 取全文')

/* 14. a configured relative workspace resolves under the session root */
{
  await mkdir(join(root, 'sub'))
  const subHost = fakeHost(root)
  applyZh(subHost.ctx, { workspace: 'sub' })
  value = await subHost.tools.get('history_add').execute({ text: '子目录' }, exec)
  assert.equal(value.ok, true, JSON.stringify(value))
  assert.equal(value.workspace, join(root, 'sub'))
  assert.equal(value.relativePath, '.historylogs/' + value.date + '.md')
  assert.ok(value.path.startsWith(join(root, 'sub')))
}

/* 14b. an extra `workspace` argument is ignored: the session directory wins */
{
  const otherRoot = await mkdtemp(join(tmpdir(), 'history-log-ignored-'))
  value = await tools.get('history_add').execute({ text: '旧调用传参被忽略', workspace: otherRoot }, exec)
  assert.equal(value.ok, true, JSON.stringify(value))
  assert.equal(value.workspace, root, '传 workspace 参数必须被忽略，工作区仍是会话目录')
  assert.ok(value.path.startsWith(root), value.path)
  await assert.rejects(stat(join(otherRoot, '.historylogs')), '传入的 workspace 不该被写入')
  console.log('workspace argument ignored: wrote under the session dir')
}

/* 15. an invalid timezone falls back to the system zone instead of failing */
{
  const tzRoot = await mkdtemp(join(tmpdir(), 'history-log-tz-'))
  const tz = fakeHost(tzRoot)
  applyZh(tz.ctx, { timezone: 'Mars/Olympus' })
  assert.equal(tz.tools.size, 5, 'plugin must still load')
  assert.equal(tz.warns.length, 1)
  assert.match(tz.warns[0], /时区无效/)
  const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const status = await tz.tools.get('history_status').execute({}, exec)
  assert.equal(status.ok, true)
  assert.equal(status.timezone, systemZone)
  const wrote = await tz.tools.get('history_add').execute({ text: '回退时区也能写' }, exec)
  assert.equal(wrote.ok, true, JSON.stringify(wrote))
  console.log('timezone fallback:', systemZone, '/', wrote.line)
}

/* 16. secrets are refused, ordinary prose mentioning a token is not */
value = await tools.get('history_add').execute({ text: '配置 password: hunter2xyz' }, exec)
assert.equal(value.ok, false)
assert.match(value.error.message, /疑似包含密码/)
value = await tools.get('history_add').execute({ text: '排查 token 刷新失败的原因' }, exec)
assert.equal(value.ok, true)
console.log('guard:', 'password rejected / token prose accepted')

/* 17. multiple records in one turn: identical summaries both land by default */
const before = (await tools.get('history_read').execute({ date: today, tail: 1000 }, exec)).entries
value = await tools.get('history_add').execute({ text: '同一回合的第一次记录' }, exec)
value = await tools.get('history_add').execute({ text: '同一回合的第二次记录' }, exec)
assert.equal((await tools.get('history_read').execute({ date: today, tail: 1000 }, exec)).entries, before + 2)
assert.equal('duplicate' in value, false, 'history_add 不再返回 duplicate 字段（去重已删除）')
console.log('multi-record: two adds in one turn both written')

/* 18. an absolute dir outside the workspace is refused */
const escape = fakeHost(root)
applyZh(escape.ctx, { dir: '/tmp/outside-log' })
value = await escape.tools.get('history_add').execute({ text: '越界' }, exec)
assert.equal(value.ok, false)
assert.match(value.error.message, /必须在工作区内/)
console.log('containment:', value.error.message)

/* 19. switches: historiesInjection.enabled:false still registers the listener (writing nothing), guard:false accepts a secret */
const off = fakeHost(root)
applyZh(off.ctx, { historiesInjection: { enabled: false }, guard: false })
assert.deepEqual(off.handlers.map((item) => item.name), ['agent/pre-step', 'session/event', 'settings/document-updated', 'app-boot/config-reload'],
  '关闭注入也要挂 pre-step（只诊断，不写事件）+ session/event（退休旧块）+ 宿主语言跟随监听')
assert.equal(off.contexts.length, 0)
value = await off.tools.get('history_add').execute({ text: '配置 password: hunter2xyz' }, exec)
assert.equal(value.ok, true)
console.log('switches: injection off / guard off ok')

/* 20. history_read slices an inclusive HH:mm range */
const day = '2026-03-04'
for (const [time, text] of [['08:00', '早上第一条'], ['12:30', '中午'], ['18:45', '傍晚']]) {
  value = await tools.get('history_add').execute({ text, date: day, time }, exec)
  assert.equal(value.ok, true)
}
value = await tools.get('history_read').execute({ date: day, from: '12:00', to: '13:00' }, exec)
assert.equal(value.entries, 3)
assert.equal(value.matched, 1)
assert.equal(value.returned, 1)
assert.equal(value.from, '12:00')
assert.equal(value.to, '13:00')
assert.equal(value.content, '[12:30:00] 中午')
console.log('read(range):', value.content)

/* 21. open-ended ranges normalize the clock and trim inside the range */
value = await tools.get('history_read').execute({ date: day, from: '12:00' }, exec)
assert.equal(value.matched, 2)
assert.equal(value.returned, 2)

value = await tools.get('history_read').execute({ date: day, to: '9:00' }, exec)
assert.equal(value.matched, 1)
assert.equal(value.from, null)
assert.equal(value.to, '09:00')

value = await tools.get('history_read').execute({ date: day, from: '08:00', tail: 1 }, exec)
assert.equal(value.matched, 3)
assert.equal(value.returned, 1)
assert.equal(value.truncated, true)
assert.equal(value.content, '[18:45:00] 傍晚')
console.log('read(range open/tail):', 'matched', value.matched, 'returned', value.returned)

/* 22. an empty range answers cleanly; inverted or impossible ranges are rejected */
value = await tools.get('history_read').execute({ date: day, from: '13:00', to: '13:30' }, exec)
assert.equal(value.ok, true)
assert.equal(value.matched, 0)
assert.equal(value.content, '')

value = await tools.get('history_read').execute({ date: day, from: '13:00', to: '12:00' }, exec)
assert.equal(value.ok, false)
assert.match(value.error.message, /起点不能晚于终点/)

value = await tools.get('history_read').execute({ date: day, from: '25:00' }, exec)
assert.equal(value.ok, false)
assert.match(value.error.message, /时间不存在/)
console.log('read(range errors): ok')

/* 23. timeFormat is configurable; HH:mm drops seconds from a supplied clock */
const fmtRoot = await mkdtemp(join(tmpdir(), 'history-log-format-'))
const fmt = fakeHost(fmtRoot)
applyZh(fmt.ctx, { timeFormat: 'HH:mm' })
value = await fmt.tools.get('history_add').execute({ text: '格式一', time: '8:05' }, exec)
assert.equal(value.line, '[08:05] 格式一')
value = await fmt.tools.get('history_add').execute({ text: '格式二', time: '8:05:30' }, exec)
assert.equal(value.line, '[08:05] 格式二')
value = await fmt.tools.get('history_read').execute({ date: today }, exec)
assert.equal(value.entries, 2)
for (const bad of ['HH:MM:SS:SS', 'HH']) {
  const fallbackRoot = await mkdtemp(join(tmpdir(), 'history-log-fmt-bad-'))
  const fallback = fakeHost(fallbackRoot)
  applyZh(fallback.ctx, { timeFormat: bad })
  assert.equal(fallback.tools.size, 5, 'plugin must still load')
  assert.equal(fallback.warns.length, 1)
  assert.match(fallback.warns[0], /timeFormat 无效/)
  const written = await fallback.tools.get('history_add').execute({ text: '回退格式', time: '8:05' }, exec)
  assert.equal(written.line, '[08:05:00] 回退格式')
}
console.log('timeFormat: HH:mm works, invalid formats fall back to HH:MM:SS')

/* 24. second-level ranges are precise; a minute bound includes its whole minute */
const precise = '2026-03-05'
for (const [time, text] of [['12:30:00', '整分'], ['12:30:45', '半分钟']]) {
  value = await tools.get('history_add').execute({ text, date: precise, time }, exec)
  assert.equal(value.ok, true)
}
value = await tools.get('history_read').execute({ date: precise, from: '12:30:01', to: '12:30:44' }, exec)
assert.equal(value.matched, 0)
value = await tools.get('history_read').execute({ date: precise, from: '12:30:31' }, exec)
assert.equal(value.matched, 1)
assert.equal(value.content, '[12:30:45] 半分钟')
value = await tools.get('history_read').execute({ date: precise, from: '12:00', to: '12:30' }, exec)
assert.equal(value.matched, 2) // the minute bound is inclusive
console.log('second range: precise filtering ok')

/* 25. default read is a recent multi-day view: headings, empty day = 无 */
function shift(date, days) {
  const stamp = new Date(`${date}T00:00:00Z`)
  stamp.setUTCDate(stamp.getUTCDate() + days)
  return stamp.toISOString().slice(0, 10)
}
const recentRoot = await mkdtemp(join(tmpdir(), 'history-log-recent-'))
const recent = fakeHost(recentRoot)
applyZh(recent.ctx, { recentEntries: 10 })
const d1 = shift(today, -3)
const d2 = shift(today, -2)
const d3 = shift(today, -1)
for (const [date, time, text] of [
  [d1, '09:00', '大前天第一条'], [d1, '10:00', '大前天第二条'],
  [d2, '11:00', '前天第一条'], [d2, '12:00', '前天第二条'],
  [d3, '13:00', '昨天第一条'], [d3, '14:00', '昨天第二条'], [d3, '15:00', '昨天第三条'],
]) {
  value = await recent.tools.get('history_add').execute({ text, date, time }, exec)
  assert.equal(value.ok, true, JSON.stringify(value))
}
value = await recent.tools.get('history_read').execute({}, exec)
assert.equal(value.mode, 'recent')
assert.equal(value.entries, 7)
assert.equal(value.days.length, 4)
assert.equal(value.start, d1)
assert.equal(value.end, today)
assert.ok(value.content.startsWith(`## ${d1}\n[09:00:00] 大前天第一条`))
assert.ok(value.content.includes(`## ${d2}\n`))
assert.ok(value.content.includes(`## ${d3}\n`))
assert.ok(value.content.endsWith(`## ${today}（今天）\n无`), value.content)
const order = [d1, d2, d3, today].map((day) => value.content.indexOf(`## ${day}`))
assert.deepEqual(order, [...order].sort((a, b) => a - b), 'days must be oldest -> newest')
console.log('recent: 4 headings, empty today = 无, entries', value.entries)

/* 26. the walk stops once at least recentEntries entries are collected */
const stopRoot = await mkdtemp(join(tmpdir(), 'history-log-stop-'))
const stop = fakeHost(stopRoot)
applyZh(stop.ctx, { recentEntries: 10 })
for (const [date, time, text] of [
  [d2, '09:00', '前天一'], [d2, '10:00', '前天二'], [d2, '11:00', '前天三'],
  [d2, '12:00', '前四'], [d2, '13:00', '前五'],
  [d3, '09:00', '昨天一'], [d3, '10:00', '昨天二'], [d3, '11:00', '昨天三'],
  [d3, '12:00', '昨天四'], [d3, '13:00', '昨天五'],
]) {
  await stop.tools.get('history_add').execute({ text, date, time }, exec)
}
value = await stop.tools.get('history_read').execute({}, exec)
assert.equal(value.entries, 10)
assert.equal(value.days.length, 3) // today(empty), yesterday, day-before
assert.equal(value.start, d2)
assert.ok(value.content.endsWith(`## ${today}（今天）\n无`))
console.log('recent stop: exactly 10 entries over 3 headings')

/* 27. an explicit date keeps the single-day shape (no ## headings) */
value = await stop.tools.get('history_read').execute({ date: d3 }, exec)
assert.equal(value.exists, true)
assert.equal(value.entries, 5)
assert.ok(!value.content.includes('## '))
console.log('explicit date: single-day shape kept')

/* 28. M7: a configured workspace that does not exist is refused, not created */
{
  const wsRoot = await mkdtemp(join(tmpdir(), 'history-log-ws-'))
  const missingHost = fakeHost(wsRoot)
  applyZh(missingHost.ctx, { workspace: 'missing' })
  value = await missingHost.tools.get('history_add').execute({ text: '不该落盘' }, exec)
  assert.equal(value.ok, false)
  assert.equal(value.code, 'EWORKSPACE')
  assert.match(value.error.message, /配置的工作区不存在/)
  await assert.rejects(stat(join(wsRoot, 'missing')), 'the workspace must not be created')
  for (const tool of ['history_read', 'history_list', 'history_status']) {
    const refused = await missingHost.tools.get(tool).execute({}, exec)
    assert.equal(refused.ok, false, tool)
    assert.equal(refused.code, 'EWORKSPACE', tool)
  }
  await writeFile(join(wsRoot, 'a-file'), 'x')
  const fileHost = fakeHost(wsRoot)
  applyZh(fileHost.ctx, { workspace: 'a-file' })
  const notDir = await fileHost.tools.get('history_status').execute({}, exec)
  assert.equal(notDir.ok, false)
  assert.equal(notDir.code, 'EWORKSPACE')
  assert.match(notDir.error.message, /不是目录/)
  await mkdir(join(wsRoot, 'real'))
  const realHost = fakeHost(wsRoot)
  applyZh(realHost.ctx, { workspace: 'real' })
  value = await realHost.tools.get('history_add').execute({ text: '合法配置工作区' }, exec)
  assert.equal(value.ok, true, JSON.stringify(value))
  assert.equal(value.workspace, join(wsRoot, 'real'))
  assert.equal(value.relativePath, '.historylogs/' + value.date + '.md')
  const rendered = realHost.tools.get('history_add').output.render({}, {
    ok: false,
    code: 'EWORKSPACE',
    error: { message: '配置的工作区不存在：missing' },
  })
  assert.match(rendered[0].text, /history_add 失败（EWORKSPACE）/)
  console.log('workspace: configured missing refused with EWORKSPACE, nothing created')
}

/* 29. a host with no optional service at all keeps the five tools and warns nothing */
{
  const bareRoot = await mkdtemp(join(tmpdir(), 'history-log-bare-'))
  const bare = fakeHost(bareRoot, { systemPrompt: false, on: false })
  applyZh(bare.ctx, { historiesInjection: { enabled: true } })
  assert.equal(bare.tools.size, 5)
  assert.equal(bare.contexts.length, 0, 'systemPrompt 一次都不该被碰')
  assert.equal(bare.handlers.length, 0, '宿主没有 ctx.on 时静默跳过注入')
  assert.equal(bare.warns.length, 0, '没有可选服务不是错误')
  value = await bare.tools.get('history_add').execute({ text: '没有可选服务也能写' }, exec)
  assert.equal(value.ok, true, JSON.stringify(value))
  console.log('bare host: tools ok, no listener, no warning')
}

/* 30. the pre-step listener appends one <historylogs> block for the main agent only */
{
  const promptRoot = await mkdtemp(join(tmpdir(), 'history-log-prompt-'))
  const withPrompt = fakeHost(promptRoot, {})
  applyZh(withPrompt.ctx, { historiesInjection: { enabled: true } })
  assert.equal(withPrompt.tools.size, 5)
  assert.equal(withPrompt.contexts.length, 0, '即使宿主提供 systemPrompt，也不再注册上下文')
  assert.deepEqual(withPrompt.handlers.map((item) => item.name), ['agent/pre-step', 'session/event', 'settings/document-updated', 'app-boot/config-reload'],
    '启用后：注入监听 + 退休监听各一个 + 宿主语言跟随监听')
  assert.equal(withPrompt.handlers[0].options?.global, true)
  assert.equal(withPrompt.handlers[1].options?.global, true)
  assert.equal(await injected(withPrompt.handlers, { id: 'bad' }), '', '会话不可写时不注入也不抛错')

  value = await withPrompt.tools.get('history_add').execute({ text: '主代理应看到这条历史' }, exec)
  assert.equal(value.ok, true, JSON.stringify(value))
  const main = fakeSession(promptRoot)
  let text = await injected(withPrompt.handlers, main)
  assert.match(text, /<historylogs>/, '主代理应收 <historylogs> 块')
  assert.match(text, /主代理应看到这条历史/)
  assert.match(text, /^HISTORY LOG（最新条目在前/, '文本以固定提示词开头')
  // The message-decision path needs no system-head guard — the host writes its
  // protected prompt between step/start and decision.messages.
  assert.match(
    await injected(withPrompt.handlers, fakeSession(promptRoot, { systemHead: false })),
    /<historylogs>/,
    '新路：不再需要 hasSystemHead 守卫（宿主保证 system 先落盘）',
  )
  assert.equal(
    await injected(withPrompt.handlers, fakeSession(promptRoot, { delegationDepth: 1 })),
    '',
    'delegationDepth:1 的子代理必须屏蔽',
  )
  // The append path keeps the guard: it appends from pre-step, i.e. before
  // step/start, and a user message ahead of the protected head makes the log
  // unloadable. (Runs last: the downgrade is per process on purpose.)
  assert.equal(
    await injected(withPrompt.handlers, fakeSession(promptRoot, { systemHead: false }), { noDecisionMessages: true }),
    '',
    '不支持 decision.messages 的宿主（append 路）仍保留 hasSystemHead 守卫',
  )
  console.log('pre-step: main agent gets one block, subagent gets none')
}

/* 31. a delayed webServer still gets the config route */
{
  const lateRoot = await mkdtemp(join(tmpdir(), 'history-log-late-'))
  const late = fakeHost(lateRoot, { systemPrompt: false, inject: 'defer' })
  applyZh(late.ctx, {})
  assert.equal(late.tools.size, 5)
  assert.equal(late.contexts.length, 0)
  // 只有 webServer 是可选服务；它没就绪时路由挂起，工具与监听不受影响。
  assert.equal(late.pending.length, 1)
  const lateRoutes = []
  late.deliver('webServer', {
    register(definition) {
      lateRoutes.push(definition)
      return () => {}
    },
  })
  assert.equal(late.pending.length, 0)
  assert.equal(lateRoutes.length, 1, 'webServer 就绪后应补注册配置端点')
  assert.equal(lateRoutes[0].path, '/history-log/api')
  console.log('inject: deferred webServer attaches the config route')
}

/* 32. a host whose ctx.inject throws still registers tools and the listener */
{
  const oddRoot = await mkdtemp(join(tmpdir(), 'history-log-odd-inject-'))
  const odd = fakeHost(oddRoot, { systemPrompt: false, inject: 'throw' })
  applyZh(odd.ctx, { historiesInjection: { enabled: true } })
  assert.equal(odd.tools.size, 5)
  assert.equal(odd.contexts.length, 0)
  assert.equal(odd.handlers.filter((item) => item.name === 'agent/pre-step').length, 1,
    '注入监听不依赖 ctx.inject')
  assert.match(odd.warns[0], /ctx\.inject\('webServer'\) 不可用/)
  assert.match(odd.warns[0], /\/history-log\/api/)
  console.log('inject: throwing ctx.inject warns, tools and listener survive')
}

/* 33. history_search: 只搜条目正文，标题行与手写行不参与，且只读 */
{
  const searchRoot = await mkdtemp(join(tmpdir(), 'history-log-search-'))
  const searchHost = fakeHost(searchRoot)
  applyZh(searchHost.ctx, {})
  assert.equal(searchHost.tools.size, 5)
  const searchDay = todayInShanghai()
  const searchFile = join(searchRoot, '.historylogs', `${searchDay}.md`)
  await mkdir(join(searchRoot, '.historylogs'), { recursive: true })
  await writeFile(
    searchFile,
    `# ${searchDay}\n\n[10:00:00] 搜索结果：插件新增 history_search\n[10:01:00] 另一条记录\n手写补充：这段不该被搜到\n`,
    'utf8',
  )
  const beforeStat = await stat(searchFile)
  value = await searchHost.tools.get('history_search').execute({ query: 'history_search' }, exec)
  assert.equal(value.ok, true, JSON.stringify(value))
  assert.equal(value.totalHits, 1)
  assert.equal(value.hits[0].summary, '搜索结果：插件新增 history_search')
  assert.equal(value.hits[0].line, 3)
  assert.equal(
    searchHost.tools.get('history_search').output.render({ query: 'history_search' }, value)[0].text.split('\n')[0],
    'history_search · "history_search" · 命中 1 条（扫描 1 天 · 2 条记录）',
  )
  const headingOnly = await searchHost.tools.get('history_search').execute({ query: `# ${searchDay}` }, exec)
  assert.equal(headingOnly.totalHits, 0, 'the # date heading never matches')
  const proseOnly = await searchHost.tools.get('history_search').execute({ query: '这段不该被搜到' }, exec)
  assert.equal(proseOnly.totalHits, 0, 'hand-written prose never matches')
  const afterStat = await stat(searchFile)
  assert.equal(afterStat.size, beforeStat.size, 'search must not write')
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, 'search must not touch mtime')
  console.log('search: keyword hit, heading/prose ignored, file untouched')
}

console.log('\nall history-log self-tests passed')
console.log('today file:\n' + (await readFile(todayFile, 'utf8')))
