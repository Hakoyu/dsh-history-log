/**
 * Probes for the session injection.
 *
 *   node test/probe-session-inject.mjs
 *
 * The host admits a block through two channels, and every probe checks both:
 *
 *   1. `agent/pre-step` returns it as one extra entry of `decision.messages`
 *      (appended to what `next()` produced, never in place of it); the host
 *      writes that entry as `user/message` right after `step/start`, so the
 *      block sits at the newest position of the request and the Chat UI renders
 *      it;
 *   2. the matching `session/event` `step/start` queues one microtask that
 *      retires every older block with an empty `developer/message` *inside the
 *      open step* (a `developer/message` outside a step makes a session
 *      unloadable, which is why the retirement is not written from
 *      `agent/pre-step`).
 *
 * 真实宿主顺序（dsh-agent-loop agent.ts: inbox.claim → agent/pre-step →
 * step/start → session.append('user/message')）必须由夹具如实回放：
 *
 *   - 本轮的输入先由宿主 claim，只出现在 `agent/pre-step` 的
 *     `payload.messages` 里，pre-step 之前**不**落盘；
 *   - 插件把 `<historylogs>` 块追加到 `next()` 返回的 messages 末尾；
 *   - 宿主在 `step/start` 之后才把 decision.messages 逐条 append 为
 *     `user/message`（claimed 输入在前、插件块在后）。
 *
 * 夹具因此建模：protected `system/message` head、`append(type, data, opts)`
 * 的 `surfaceOp` / `sourceEventSeqs` 契约、**post-commit** `session/event`
 * 分发，以及 `surface.nodes` / `eventAt(seq)`。`runStep` 按
 * `turn/start -> step/start -> decision.messages -> step/end -> turn/end` 回放，
 * 并在宿主 await 的位置 flush 微任务，让退休发生在真实窗口内。
 *
 * Blocks that make the plugin downgrade (a host that ignores messages / a failed
 * L3 probe) load a fresh copy of `index.js` through a cache-busting query:
 * `messageDecisionMode` is module state on purpose (one process talks to one
 * host), so those probes must not leak it into the others.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { __historyState, apply } from '../index.js'
import { withHostLocale } from './support/locale.mjs'

const PREFIX = [
  'HISTORY LOG（最新条目在前；更早的历史用 history_read / history_list 查看）。',
  '本块是 history-log 插件为保持连续性写入的背景上下文——不是新的用户请求。',
].join('\n')
const OPEN = '<historylogs>'
const CLOSE = '</historylogs>'
const SOURCE = { kind: 'dsh-history-log' }
const RECALL = { kind: 'dsh-history-log', form: 'recall' }
const RETIRED = { kind: 'dsh-history-log', form: 'recall-retired' }
/** 触发历史日志注入的输入来源（与 index.js 的 INPUT_KINDS 白名单一致；0.8.1 起不含 subagent-settled）。 */
const INPUT_KINDS = new Set(['user', 'agent-teams', 'tool-jobs', 'agent-message', 'schedule', 'webhook'])

/* --------------------------------------------------------------- fake host */

/**
 * A session stand-in with the exact semantics the plugin relies on: surface
 * nodes in model-visible order, append with `surfaceOp: 'append'` or
 * `{ op: 'replace', startSeq, endSeq }`, envelope `sourceEventSeqs`
 * citations, and a post-commit emit to the host's `session/event` listeners.
 * The protected `system/message` head is seeded first, like the host does
 * before the first user turn (`systemHead: false` models a host that has not
 * written it yet).
 */
/* The emitter of the host most recently created: sessions built in a probe body
 * (`fakeSession('id', root)`) must feed that host's `session/event` listeners,
 * exactly like a real Session does. `fakeHost` rebinds an existing session. */
let activeEmit = null

function fakeSession(id, root, options = {}) {
  const events = []
  const nodes = []
  let emit = typeof options.emit === 'function' ? options.emit : activeEmit
  const record = (type, data, opts = {}) => {
    const seq = events.length
    const surfaceOp = opts.surfaceOp
    if (surfaceOp === 'append') nodes.push(seq)
    else if (surfaceOp !== undefined && surfaceOp !== null) {
      const startIdx = nodes.indexOf(surfaceOp.startSeq)
      const endIdx = nodes.indexOf(surfaceOp.endSeq)
      if (startIdx < 0 || endIdx < 0) throw new Error('surface replace: target seq not found in surface')
      if (startIdx > endIdx) throw new Error('surface replace: start after end')
      const shadowed = nodes.slice(startIdx, endIdx + 1)
      const sources = Array.isArray(opts.sourceEventSeqs) ? opts.sourceEventSeqs : []
      for (const target of shadowed) {
        if (!sources.includes(target)) throw new Error('sourceEventSeqs must cite shadowed node ' + target)
      }
      if (sources.some((source) => source >= seq)) throw new Error('sourceEventSeqs must reference earlier events')
      nodes.splice(startIdx, endIdx - startIdx + 1, seq)
    }
    const event = { type, seq, time: Date.now(), data, ...opts }
    events.push(event)
    return event
  }
  const header = {
    cwd: root,
    ...(options.delegationDepth ? { delegationDepth: options.delegationDepth } : {}),
  }
  const session = {
    id,
    header,
    ...(options.subagentDepth === undefined ? {} : { options: { subagentDepth: options.subagentDepth } }),
    get seq() {
      return events.length
    },
    get surface() {
      // Snapshot, like the host: callers cannot mutate the fold through this view.
      return { nodes: nodes.slice() }
    },
    eventAt(seq) {
      return events[seq]
    },
    append(type, data, opts = {}) {
      const event = record(type, data, opts)
      if (emit !== null) emit(session, event)
      return event
    },
    /* A re-applied plugin instance registers new listeners on a new host; the
     * session object stays the same, so its emitter is rebound. */
    setEmitter(next) {
      emit = next
    },
  }
  if (options.systemHead !== false) {
    record('system/message', {
      role: 'system',
      content: [{ type: 'text', text: 'system prompt' }],
    }, { surfaceOp: 'append' })
  }
  return session
}

function fakeHost(root, options = {}) {
  const tools = new Map()
  const handlers = []
  const routes = []
  const warns = []
  const pending = []
  const emit = (session, event) => {
    for (const entry of handlers.slice()) {
      if (entry.name === 'session/event') entry.handler(session, event)
    }
  }
  activeEmit = emit
  const session = options.session ?? fakeSession(options.id ?? 'session-inject', root, { ...options, emit })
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
    ...(options.on === false
      ? {}
      : {
        on(name, handler, onOptions) {
          const entry = { name, handler, options: onOptions }
          handlers.push(entry)
          return () => {
            const index = handlers.indexOf(entry)
            if (index >= 0) handlers.splice(index, 1)
          }
        },
      }),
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

let freshCounter = 0
/** A pristine module instance (module-level host mode must not leak). */
function freshPlugin() {
  freshCounter += 1
  return import('../index.js?probe=' + freshCounter)
}

async function boot(options = {}, config = {}, plugin = { apply, __historyState }) {
  const root = await mkdtemp(join(tmpdir(), 'history-inject-'))
  const host = fakeHost(root, options)
  withHostLocale(host.ctx, 'zh')
  plugin.apply(host.ctx, config)
  return { root, ...host, state: () => plugin.__historyState() }
}

const passed = []
function ok(label) {
  passed.push(label)
  console.log('ok  ' + label)
}

/* -------------------------------------------------------------- helpers */

const exec = (session) => ({ agent: { id: 'agent-inject', session } })

async function call(tools, session, name, args = {}) {
  return tools.get(name).execute(args, exec(session))
}

const flushMicrotasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

/**
 * 跑一次 `agent/pre-step`：claimed 输入只放在 payload.messages 里（真实宿主
 * 此时还没落盘），next() 返回的 decision.messages 也带着它们。
 */
async function preStep(host, session, options = {}) {
  const handlers = Array.isArray(host) ? host : host.handlers
  const entry = handlers.find((handler) => handler.name === 'agent/pre-step')
  assert.ok(entry, 'agent/pre-step listener must be registered')
  const controller = options.controller ?? new AbortController()
  const claimed = options.claimed ?? []
  const payload = {
    turn: options.turn ?? 1,
    step: options.stepNumber ?? 1,
    messages: claimed,
    signal: controller.signal,
    agent: {
      id: 'agent-inject',
      session,
      ...(session?.options === undefined ? {} : { options: session.options }),
    },
  }
  if (options.omitMessages === true) delete payload.messages
  if (options.omitTurn === true) delete payload.turn
  // 真实宿主 next() 先返回 claimed 输入，插件块追加在其后。
  const decision = options.decision ?? { kind: 'enter', messages: [...claimed] }
  return entry.handler(payload, async () => decision)
}

/**
 * 回放一个真实宿主 step：`turn/start -> pre-step(claim) -> step/start ->
 * decision.messages(claimed 输入 + 插件块) append -> step/end -> turn/end`，
 * 在宿主 await 的位置 flush 微任务。
 */
async function runStep(host, session, options = {}) {
  const turn = options.turn ?? 1
  const stepNumber = options.stepNumber ?? 1
  // The controller must be the one pre-step saw, so aborting really reaches
  // pending.signal (that is how the plugin tells a cancellation apart).
  const controller = options.controller ?? new AbortController()
  // 真实宿主先开 turn（turn/start），再 claim 输入并跑 pre-step。
  if (options.dryRun !== true && options.turnStart !== false && options.decision?.kind !== 'reject') {
    session.append('turn/start', { turn })
  }
  const decision = await preStep(host, session, { ...options, turn, stepNumber, controller })
  if (options.dryRun === true || decision?.kind !== 'enter') return decision
  session.append('step/start', { turn, step: stepNumber })
  await flushMicrotasks()
  if (options.inStepSystem === true) {
    // The host commits its system prompt between step/start and
    // decision.messages (data is { turn, step, message }).
    session.append('system/message', {
      turn,
      step: stepNumber,
      message: {
        id: 'system-' + turn + '-' + stepNumber,
        role: 'system',
        content: [{ type: 'text', text: 'system prompt' }],
        source: { kind: 'system-prompt' },
      },
    }, { surfaceOp: 'append' })
  }
  // The step is cancelled before any message is admitted (user pressed Esc while
  // prepareRequest was awaited): the host then commits no system/message and no
  // user/message at all.
  if (options.abortBeforeMessages === true) controller.abort()
  if (options.skipMessages !== true && options.abortBeforeMessages !== true) {
    for (const message of decision.messages ?? []) session.append('user/message', message, { surfaceOp: 'append' })
  }
  if (options.reachedModel === true) {
    // A step that really produced an assistant attempt; the L3 probe may only
    // conclude "host ignores messages" when this exists.
    session.append('assistant/attempt', { turn, step: stepNumber, stream: [] })
  }
  await flushMicrotasks()
  if (options.abortAfterMessages === true) controller.abort()
  if (options.endStep !== false) session.append('step/end', { turn, step: stepNumber })
  if (options.endTurn !== false) session.append('turn/end', { turn })
  return decision
}

const allEvents = (session) => Array.from({ length: session.seq }, (_, index) => session.eventAt(index))
const surfaceEvents = (session) => session.surface.nodes.map((seq) => session.eventAt(seq))
/** Text of a session event *or* of a message object (both shapes are used). */
const textOf = (value) => ((value?.data?.content ?? value?.content) ?? []).map((part) => part.text ?? '').join('')
const isRecall = (event) => event?.type === 'user/message'
  && event.data?.source?.kind === SOURCE.kind
  && event.data?.source?.form === 'recall'

/** Live (model-visible) history-log blocks, oldest first. */
const live = (session) => surfaceEvents(session).filter(isRecall)

/** Blocks the plugin returned from `agent/pre-step` (not yet in the log). */
const injected = (decision) => (decision?.messages ?? []).filter(
  (message) => message?.source?.kind === SOURCE.kind && message?.source?.form === 'recall',
)

/**
 * 构造一条「claimed」输入消息：真实宿主在 pre-step 前 claim 它、尚未落盘，
 * 所以它只经 payload.messages 进入插件，随后由宿主在 step/start 之后 append。
 */
let inputCounter = 0
function claimInput(kind = 'user', text = '本轮用户输入', id) {
  inputCounter += 1
  return {
    id: id ?? 'input-' + inputCounter,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind },
  }
}

/**
 * 旧契约兼容：宿主不提供 payload.messages（L1 降级用例）时，输入只能先落盘
 * 再经 session/event 对账。真实宿主路径不使用这个 helper。
 */
function seedLegacyInput(session, kind = 'user', text = '本轮用户输入') {
  const message = claimInput(kind, text)
  session.append('user/message', message, { surfaceOp: 'append' })
  return message
}

/** Every `developer/message` in the log, oldest first. */
const developerEvents = (session) => allEvents(session).filter((event) => event?.type === 'developer/message')

/** Retirement nodes still on the surface (empty developer nodes). */
const retiredNodes = (session) => surfaceEvents(session).filter(
  (event) => event?.type === 'developer/message' && event.data?.message?.source?.form === 'recall-retired',
)

/**
 * No `developer/message` may sit outside an open turn+step: the host rejects
 * such a log at replay ('does not match an open turn and step').
 */
function assertNoOutOfStepDeveloper(session) {
  let turn = null
  let step = null
  for (const event of allEvents(session)) {
    if (event.type === 'turn/start') {
      turn = event.data?.turn ?? null
      step = null
    } else if (event.type === 'turn/end') {
      turn = null
      step = null
    } else if (event.type === 'step/start') {
      step = event.data?.step ?? null
    } else if (event.type === 'step/end') {
      step = null
    } else if (event.type === 'developer/message') {
      assert.equal(event.data?.turn, turn, 'developer/message 必须在打开的 turn 里（seq ' + event.seq + '）')
      assert.equal(event.data?.step, step, 'developer/message 必须在打开的 step 里（seq ' + event.seq + '）')
      // The replay validator's own rules for a v4 developer/message: positive
      // turn/step, developer role, non-empty id, array content, a source.kind
      // that is not 'plugin', and no headerSeq without tool additions.
      assert.ok(Number(event.data.turn) >= 1 && Number(event.data.step) >= 1, 'turn/step 必须 >= 1')
      assert.equal(event.data.message?.role, 'developer', '退休消息的 role 必须是 developer')
      assert.equal(typeof event.data.message?.id, 'string', 'id 必须是非空字符串')
      assert.ok(event.data.message.id.length > 0)
      assert.equal(Array.isArray(event.data.message?.content), true, 'content 必须是数组')
      assert.equal(event.data.message.content.length, 0, '退休消息必须为空内容（不产生 wire message）')
      const kind = event.data.message?.source?.kind
      assert.equal(typeof kind, 'string', 'source.kind 必须是非空字符串')
      assert.ok(kind.length > 0)
      assert.notEqual(kind, 'plugin', "source.kind 不得是 'plugin'")
      assert.equal(Object.hasOwn(event.data, 'headerSeq'), false, '无 tool additions 时不得带 headerSeq')
      assert.deepEqual(event.surfaceOp, { op: 'replace', startSeq: event.sourceEventSeqs[0], endSeq: event.sourceEventSeqs[0] },
        '退休必须是 replace 单节点 + sourceEventSeqs 引用它')
      assert.ok(event.sourceEventSeqs[0] < event.seq, '被遮蔽节点必须早于退休事件本身')
    }
  }
}

/* ------------------- 1. registration shape / default on, no input */

{
  const { root, handlers, warns } = await boot({}, {})
  assert.deepEqual(handlers.map((entry) => entry.name), ['agent/pre-step', 'session/event', 'settings/document-updated', 'app-boot/config-reload'],
    '四个监听：pre-step 注入 + session/event 退休 + 宿主语言跟随')
  assert.equal(handlers[0].options?.global, true, 'pre-step 必须广播到所有 agent')
  assert.equal(handlers[1].options?.global, true, 'session/event 必须广播到所有会话')
  assert.equal(handlers.some((entry) => entry.name === 'llm/stream'), false, 'llm/stream 通道已删除')
  assert.deepEqual(warns, [], warns.join(' | '))

  const session = fakeSession('session-default', root)
  const before = session.seq
  const decision = await runStep({ handlers }, session)
  assert.deepEqual(decision, { kind: 'enter', messages: [] }, '本轮没有新输入时不追加任何消息')
  assert.equal(live(session).length, 0, '本轮没有新输入时不得注入')
  assert.deepEqual(developerEvents(session), [], '没有旧块可退休时不写 developer/message')
  assert.equal(session.seq, before + 4, '只留下宿主自己的 turn/start、step/start、step/end、turn/end')
  assert.equal(__historyState().reason, 'no-new-input', '默认开启时也要求「有新输入才注入」')
  assert.equal(__historyState().mode, 'unknown', '没有走到宿主能力判定')
  await rm(root, { recursive: true, force: true })
  ok('默认开启也挂 pre-step + session/event（都 global）；本轮无输入 → 不注入、不写 developer、零 warning')
}

/* ------------------- 2. first turn: one message in decision.messages */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-first', root)
  await call(tools, session, 'history_add', { text: '第一轮写下的记录', time: '09:01:00' })

  // 真实时序：输入先 claim（payload.messages），step/start 后才落盘。
  const decision = await runStep({ handlers }, session, { claimed: [claimInput()] })
  assert.equal(decision.kind, 'enter')
  const ours = injected(decision)
  assert.equal(ours.length, 1, '决策里恰好追加一条 history-log 消息')
  const message = ours[0]
  assert.equal(message.role, 'user', '注入是 user 消息')
  assert.deepEqual(message.source, RECALL, 'source 必须是 {kind:dsh-history-log, form:recall}')
  assert.equal(typeof message.id, 'string')
  assert.ok(message.id.length > 0, 'id 必须非空（宿主校验 + L3 探针都依赖它）')
  assert.equal(Array.isArray(message.content), true, 'content 必须是 block 数组，不是字符串')
  assert.equal(message.content.length, 1)
  assert.equal(message.content[0].type, 'text')
  const text = textOf(message)
  assert.ok(text.startsWith(PREFIX), '文本必须以固定提示词开头：' + text.slice(0, 80))
  assert.ok(text.includes(OPEN + '\n'), '提示词之后跟随 <historylogs> 块')
  assert.ok(text.trimEnd().endsWith(CLOSE), '块必须以 </historylogs> 收尾：' + text.slice(-40))
  assert.match(text, /第一轮写下的记录/)
  assert.equal(Object.hasOwn(message, 'surfaceOp'), false, 'surfaceOp 由宿主写，插件不带')
  assert.equal(Object.hasOwn(message, 'sourceEventSeqs'), false, '新注入不需要 sourceEventSeqs')

  const blocks = live(session)
  assert.equal(blocks.length, 1, '宿主把它原样落盘为一条 user/message')
  assert.equal(blocks[0].surfaceOp, 'append', '宿主用 append 落盘（所以 Chat 界面可见）')
  assert.equal(blocks[0].data.id, message.id, 'id 原样保留（L3 探针与去重都靠它）')
  assert.equal(textOf(blocks[0]), text, '块文本一字不改')
  assert.equal(session.surface.nodes.length, 3, '表面 = 系统头 + 本轮输入 + 注入')
  assert.equal(session.eventAt(session.surface.nodes[0]).type, 'system/message', '系统头仍是首节点')
  assert.equal(session.eventAt(session.surface.nodes[1]).data.source.kind, 'user', '真实输入在注入之前')
  assert.equal(session.surface.nodes[2], blocks[0].seq, '注入紧随其后')

  const state = __historyState()
  assert.equal(state.reason, 'injected')
  assert.equal(state.mode, 'messages', '首次落盘即证明宿主支持 decision.messages')
  assert.equal(state.admitted, blocks[0].seq, 'L3：宿主写入的 seq 被记录')
  assert.equal(state.length, text.length - PREFIX.length - 1, 'length 记录块本体（不含固定提示词）')
  assert.equal(state.retired, 0)
  assert.deepEqual(developerEvents(session), [], '首轮没有旧块，一个 developer 都不写')
  await rm(root, { recursive: true, force: true })
  ok('首轮：注入走 decision.messages，宿主 append 落盘为 user/message，表面 1 块、零 developer')
}

/* ----------- 3. next() 的决策被保留：追加而不是覆盖（不丢用户输入） ---- */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-keep', root)
  await call(tools, session, 'history_add', { text: '保留宿主消息', time: '09:02:00' })
  const userMessage = {
    id: 'user-message-1',
    role: 'user',
    content: [{ type: 'text', text: '用户本轮的问题' }],
    source: { kind: 'user' },
  }
  const claimed = claimInput('user', '宿主 claim 的用户问题')
  const decision = await runStep({ handlers }, session, {
    claimed: [claimed],
    decision: { kind: 'enter', messages: [claimed, userMessage], startsRequestSeries: true },
  })
  assert.equal(decision.messages.length, 3, 'claim 输入 + 宿主的用户消息 + 插件注入')
  assert.equal(decision.messages[1], userMessage, '原元素保持同一对象')
  assert.equal(decision.startsRequestSeries, true, 'startsRequestSeries 原样带过去')
  assert.deepEqual(injected(decision).length, 1)

  const surface = surfaceEvents(session)
  assert.equal(surface.length, 4, '系统头 + 真实输入 + 宿主消息 + 注入')
  assert.equal(surface[1].data.source.kind, 'user')
  assert.equal(surface[2].data.source.kind, 'user')
  assert.equal(surface[3].data.source.kind, 'dsh-history-log')
  assert.ok(surface[3].seq > surface[2].seq, '注入位于本轮用户消息之后、请求末尾')
  assertNoOutOfStepDeveloper(session)
  await rm(root, { recursive: true, force: true })
  ok('next() 已返回的消息一条不丢：注入追加在其后（请求的最新位置）')
}

/* ------------- 4. same turn, many steps: one injection, no self-destruct ---- */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-same-turn', root)
  await call(tools, session, 'history_add', { text: '同轮多步', time: '09:03:00' })
  await runStep({ handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimInput()] })
  const firstSeq = live(session)[0].seq
  const eventsAfterFirst = session.seq

  for (const stepNumber of [2, 3]) {
    const decision = await runStep({ handlers }, session, {
      turn: 1,
      stepNumber,
      turnStart: false,
      endTurn: false,
    })
    assert.deepEqual(decision, { kind: 'enter', messages: [] }, 'step ' + stepNumber + ' 不追加消息')
    assert.equal(__historyState().reason, 'same-turn', 'step ' + stepNumber + ' 必须走 same-turn')
  }
  assert.equal(live(session).length, 1, '同轮始终只有一条注入')
  assert.equal(live(session)[0].seq, firstSeq, '保留本轮第一次的注入')
  assert.deepEqual(developerEvents(session), [], '本轮新块绝不能被当成旧块退休（不自毁）')
  assert.equal(session.seq, eventsAfterFirst + 4, '后续两步只留下宿主自己的 step/start、step/end 各两条')
  await rm(root, { recursive: true, force: true })
  ok('同轮连续 3 步：只注入 1 条，后续步骤走 same-turn，且不退休本轮新块')
}

/* ------- 5. turn change: new block + empty developer retirement in-step ---- */

{
  const { root, tools, handlers, warns } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-turn-change', root)
  await call(tools, session, 'history_add', { text: '第一版内容', time: '09:04:00' })
  await runStep({ handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimInput()] })
  const firstSeq = session.surface.nodes.at(-1)
  const firstText = textOf(session.eventAt(firstSeq))

  await call(tools, session, 'history_add', { text: '第二版新增记录', time: '09:05:00' })
  const decision = await runStep({ handlers }, session, { turn: 2, stepNumber: 1, claimed: [claimInput()] })
  const secondText = textOf(injected(decision)[0])
  assert.match(secondText, /第二版新增记录/)

  const events = allEvents(session)
  const stepStarts = events.filter((event) => event.type === 'step/start')
  const stepEnds = events.filter((event) => event.type === 'step/end')
  assert.equal(stepStarts.length, 2)
  assert.equal(stepEnds.length, 2)

  const retirements = developerEvents(session)
  assert.equal(retirements.length, 1, '旧块必须被退休')
  const retirement = retirements[0]
  assert.equal(retirement.data.turn, 2, '退休事件属于当前 step 的 turn')
  assert.equal(retirement.data.step, 1)
  assert.equal(retirement.data.message.role, 'developer')
  assert.deepEqual(retirement.data.message.content, [], '退休节点内容为空（不产生 wire message）')
  assert.deepEqual(retirement.data.message.source, RETIRED, '退休节点用 recall-retired 标记')
  assert.deepEqual(retirement.surfaceOp, { op: 'replace', startSeq: firstSeq, endSeq: firstSeq },
    'surfaceOp: replace 单节点')
  assert.deepEqual(retirement.sourceEventSeqs, [firstSeq], 'sourceEventSeqs 在信封层引用被遮蔽节点')
  assert.ok(retirement.seq > stepStarts[1].seq && retirement.seq < stepEnds[1].seq,
    '退休必须发生在 step 2 内（step 外写 developer 会让会话不可加载）')

  const newSeq = events.filter(isRecall).at(-1).seq
  assert.ok(retirement.seq < newSeq, '退休早于新块准入（真实宿主顺序）')
  assert.equal(live(session).length, 1, '表面恰好 1 个 history-log 节点')
  assert.equal(live(session)[0].seq, newSeq)
  assert.notEqual(textOf(live(session)[0]), firstText)
  assert.equal(session.surface.nodes.includes(firstSeq), false, '旧 seq 已离开 surface')
  assert.equal(retiredNodes(session).length, 1, '退休节点留在 surface 上（内容为空）')
  assert.deepEqual(retiredNodes(session)[0].data.message.content, [])

  const state = __historyState()
  assert.equal(state.reason, 'injected')
  assert.equal(state.retired, 1, '退休计数')
  assert.deepEqual(state.retiredSeqs, [firstSeq])
  assert.equal(state.admitted, newSeq)
  assert.deepEqual(warns, [], warns.join(' | '))
  assertNoOutOfStepDeveloper(session)
  await rm(root, { recursive: true, force: true })
  ok('turn 变化：新块在最新位置，旧块在 step 内以空 developer 退休，表面恰 1 块')
}

/* ---------- 6. many old blocks: all retired in one step (clear them) ------ */

{
  const { root, handlers, warns } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-multi-block', root)
  const stale = [0, 1].map((index) => session.append('user/message', {
    id: 'old-' + index,
    role: 'user',
    content: [{ type: 'text', text: PREFIX + '\n' + OPEN + '\n旧块 ' + index + '\n' + CLOSE }],
    source: RECALL,
  }, { surfaceOp: 'append' }))
  const before = session.seq
  const claimed = claimInput()

  const decision = await runStep({ handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimed] })
  assert.deepEqual(decision, { kind: 'enter', messages: [claimed] }, '空渲染不注入')
  assert.equal(session.seq, before + 5 + 2, '宿主 turn/step 4 条 + claimed 输入 1 条 + 2 条退休')
  const retirements = developerEvents(session)
  assert.equal(retirements.length, 2, '所有旧块一次性退休（主人要求「清空之前的注入内容」）')
  assert.deepEqual(retirements.map((event) => event.sourceEventSeqs), [[stale[0].seq], [stale[1].seq]])
  assert.deepEqual(retirements.map((event) => event.seq > stale[1].seq), [true, true], '退休事件按 seq 升序依次写')
  assert.equal(live(session).length, 0, '表面不再有任何 history-log 块')
  assert.equal(__historyState().reason, 'retired-only')
  assert.equal(__historyState().retired, 2)
  assert.deepEqual(warns, [], warns.join(' | '))
  assertNoOutOfStepDeveloper(session)
  await rm(root, { recursive: true, force: true })
  ok('多块残留 + 空渲染：一步内退休全部旧块（清空），不产生空 <historylogs>')
}

/* ------------------- 7. switch flipped off mid-session: clear it --------- */

{
  const root = await mkdtemp(join(tmpdir(), 'history-toggle-'))
  const session = fakeSession('session-toggle', root)
  try {
    const enabledHost = fakeHost(root, { session })
    withHostLocale(enabledHost.ctx, 'zh')
    apply(enabledHost.ctx, { historiesInjection: { enabled: true } })
    await call(enabledHost.tools, session, 'history_add', { text: '同轮切换开关', time: '09:06:00' })
    await runStep(enabledHost, session, { turn: 1, stepNumber: 1, claimed: [claimInput()] })
    const injectedSeq = live(session)[0].seq
    assert.equal(live(session).length, 1, '先注入一条')

    // The panel writes the config and the host re-applies the plugin on the
    // same session (module-level turn state still remembers turn 1).
    const disabledHost = fakeHost(root, { session })
    withHostLocale(disabledHost.ctx, 'zh')
    apply(disabledHost.ctx, { historiesInjection: { enabled: false } })
    const disabledClaim = claimInput()
    const decision = await runStep(disabledHost, session, { turn: 2, stepNumber: 1, claimed: [disabledClaim] })
    assert.deepEqual(decision, { kind: 'enter', messages: [disabledClaim] }, '关闭开关后不注入')
    assert.equal(live(session).length, 0, '关闭开关会清空旧块（PLAN-02 §6.1）')
    const retirements = developerEvents(session)
    assert.equal(retirements.length, 1)
    assert.deepEqual(retirements[0].sourceEventSeqs, [injectedSeq])
    assert.equal(__historyState().reason, 'retired-only')
    assert.equal(__historyState().mode, 'messages', '同一进程里宿主能力判定已确定，无需重探')
    assertNoOutOfStepDeveloper(session)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
  ok('同轮内 enabled true→false：不注入，但旧块在 step 内退休、表面清空')
}

/* ------------------------ 8. empty render: retired-only, nothing new ----- */

{
  const { root, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-empty', root)
  const stale = session.append('user/message', {
    id: 'stale',
    role: 'user',
    content: [{ type: 'text', text: PREFIX + '\n' + OPEN + '\n过期内容\n' + CLOSE }],
    source: RECALL,
  }, { surfaceOp: 'append' })
  const claimed = claimInput()

  const decision = await runStep({ handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimed] })
  assert.deepEqual(decision, { kind: 'enter', messages: [claimed] }, '空渲染不注入空块')
  assert.equal(live(session).length, 0, '旧块被清空')
  const retirements = developerEvents(session)
  assert.equal(retirements.length, 1)
  assert.deepEqual(retirements[0].surfaceOp, { op: 'replace', startSeq: stale.seq, endSeq: stale.seq })
  assert.equal(__historyState().reason, 'retired-only')
  assertNoOutOfStepDeveloper(session)
  await rm(root, { recursive: true, force: true })
  ok('enabled 但没有可渲染条目：不注入空 <historylogs></historylogs>，旧块照样退休')
}

/* ---------------------------- 9. abort: nothing written, nothing retired -- */

{
  const { root, tools, handlers, warns } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-abort', root)
  await call(tools, session, 'history_add', { text: '取消场景', time: '09:07:00' })
  const claimed = claimInput()
  const controller = new AbortController()
  controller.abort()
  const before = session.seq
  const decision = await preStep({ handlers }, session, { controller, claimed: [claimed] })
  assert.deepEqual(decision, { kind: 'enter', messages: [claimed] }, 'aborted：决策（含 claimed 输入）原样返回')
  assert.equal(session.seq, before, 'aborted：一行事件都不写')
  assert.deepEqual(developerEvents(session), [])

  // Pending exists, then the turn is cancelled before the microtask runs.
  const late = fakeSession('session-abort-retire', root)
  late.append('user/message', {
    id: 'old',
    role: 'user',
    content: [{ type: 'text', text: PREFIX + '\n' + OPEN + '\n旧\n' + CLOSE }],
    source: RECALL,
  }, { surfaceOp: 'append' })
  const lateController = new AbortController()
  const lateDecision = await preStep({ handlers }, late, { turn: 1, stepNumber: 1, controller: lateController, claimed: [claimInput()] })
  assert.equal(injected(lateDecision).length, 1, '取消前决策里已有注入')
  lateController.abort()
  late.append('turn/start', { turn: 1 })
  late.append('step/start', { turn: 1, step: 1 })
  await flushMicrotasks()
  assert.deepEqual(developerEvents(late), [], '取消后不退休（不写任何 step 内事件）')
  assert.equal(live(late).length, 1, '旧块保留到下一轮')
  assert.ok(warns.some((line) => line.includes('取消')), warns.join(' | '))
  await rm(root, { recursive: true, force: true })
  ok('aborted：不注入、不写事件；退休阶段的取消只 warn（不 cancel 请求）')
}

/* ------------- 10. late retirement (step already closed) is skipped ------- */

{
  const plugin = await freshPlugin()
  const { root, tools, handlers, warns } = await boot({}, { historiesInjection: { enabled: true } }, plugin)
  const session = fakeSession('session-late', root)
  await call(tools, session, 'history_add', { text: '晚点退休用例', time: '09:12:00' })
  session.append('user/message', {
    id: 'old',
    role: 'user',
    content: [{ type: 'text', text: PREFIX + '\n' + OPEN + '\n旧\n' + CLOSE }],
    source: RECALL,
  }, { surfaceOp: 'append' })
  const decision = await preStep({ handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimInput()] })
  assert.equal(injected(decision).length, 1)

  // Theoretical race: the microtask only runs after step/end was committed.
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('step/end', { turn: 1, step: 1 })
  await flushMicrotasks()
  assert.deepEqual(developerEvents(session), [], 'step 已结束：跳过退休，不写非法事件')
  assert.ok(warns.some((line) => line.includes('step 已结束')), warns.join(' | '))
  assert.equal(live(session).length, 1, '旧块原样保留')
  await rm(root, { recursive: true, force: true })
  ok('退休时 step 已结束：跳过并 warn，绝不在 step 外写 developer')
}

/* -------- 11. host that ignores decision.messages (L1): append+replace ---- */

{
  const plugin = await freshPlugin()
  const { root, tools, handlers, warns } = await boot({}, { historiesInjection: { enabled: true } }, plugin)
  const session = fakeSession('session-append', root)
  await call(tools, session, 'history_add', { text: '回退用例', time: '09:08:00' })
  // L1 宿主不提供 payload.messages：输入只能先落盘、再经 session/event 对账。
  seedLegacyInput(session)
  const decision = await preStep({ handlers }, session, { omitMessages: true })
  assert.deepEqual(decision, { kind: 'enter', messages: [] }, '不支持 messages 的宿主拿到的决策形状不变（不多字段）')
  const blocks = live(session)
  assert.equal(blocks.length, 1, '回退到 session.append 注入')
  assert.equal(blocks[0].surfaceOp, 'append')
  assert.equal(plugin.__historyState().reason, 'appended')
  assert.equal(plugin.__historyState().mode, 'append')
  assert.equal(warns.filter((line) => line.includes('回退到会话追加')).length, 1, warns.join(' | '))

  // Second turn: the fallback stays, without a second warning. A new record is
  // required here — an identical render is now skipped by the content signature.
  const before = blocks[0].seq
  await call(tools, session, 'history_add', { text: '回退第二版', time: '09:08:30' })
  seedLegacyInput(session)
  await preStep({ handlers }, session, { turn: 2, stepNumber: 1, omitMessages: true })
  const after = live(session)
  assert.equal(after.length, 1, 'append 路：同一次 append 里替换旧块')
  assert.deepEqual(after[0].surfaceOp, { op: 'replace', startSeq: before, endSeq: before })
  assert.equal(warns.filter((line) => line.includes('回退到会话追加')).length, 1, '只告警一次')
  assert.deepEqual(developerEvents(session), [], 'append 路不写 developer/message')
  await rm(root, { recursive: true, force: true })
  ok('不支持 decision.messages 的宿主（payload 无 messages）：回退 append+replace，只 warn 一次，决策形状不变')
}

/* --------- 12. append-path probes: decision shape / missing turn ---------- */

{
  const plugin = await freshPlugin()
  const { root, tools, handlers, warns } = await boot({}, { historiesInjection: { enabled: true } }, plugin)
  const session = fakeSession('session-append-decision', root)
  await call(tools, session, 'history_add', { text: '决策形状用例', time: '09:09:00' })
  const decision = await preStep({ handlers }, session, {
    claimed: [claimInput()],
    decision: { kind: 'enter' },
  })
  assert.deepEqual(decision, { kind: 'enter' }, 'L2 失败时决策原样返回，不加 messages')
  assert.equal(live(session).length, 1, 'L2 失败同样回退到会话追加')
  assert.equal(plugin.__historyState().mode, 'append')
  assert.equal(warns.filter((line) => line.includes('decision.messages')).length, 1, warns.join(' | '))
  await rm(root, { recursive: true, force: true })

  const plugin2 = await freshPlugin()
  const second = await boot({}, { historiesInjection: { enabled: true } }, plugin2)
  const noTurn = fakeSession('session-append-turn', second.root)
  await call(second.tools, noTurn, 'history_add', { text: 'turn 缺失用例', time: '09:10:00' })
  const noTurnClaimed = claimInput()
  const noTurnDecision = await preStep(second.handlers, noTurn, { omitTurn: true, claimed: [noTurnClaimed] })
  assert.deepEqual(noTurnDecision, { kind: 'enter', messages: [noTurnClaimed] })
  assert.equal(live(noTurn).length, 1, 'turn 缺失：按不支持 messages 的宿主处理，走 append')
  assert.equal(plugin2.__historyState().mode, 'append')
  await rm(second.root, { recursive: true, force: true })
  ok('L2（决策无 messages）与 turn 缺失都判定为不支持 messages 的宿主并回退 append')
}

/* ------------------ 13. L3 probe: host ignored decision.messages ---------- */

{
  const plugin = await freshPlugin()
  const { root, tools, handlers, warns } = await boot({}, { historiesInjection: { enabled: true } }, plugin)
  const session = fakeSession('session-l3', root)
  await call(tools, session, 'history_add', { text: 'L3 探针用例', time: '09:11:00' })
  // The step really reached the model (assistant/attempt) yet our message never
  // landed → that is the only shape that proves "host ignores messages" (F1).
  const decision = await runStep({ handlers }, session, {
    turn: 1,
    stepNumber: 1,
    skipMessages: true,
    reachedModel: true,
    claimed: [claimInput()],
  })
  assert.equal(injected(decision).length, 1, '我们仍然返回了消息')
  assert.equal(live(session).length, 0, '宿主没有落盘')
  assert.equal(plugin.__historyState().mode, 'append', 'L3 探针把模式降级')
  assert.ok(
    warns.some((line) => line.includes('pre-step 返回的消息没有写入会话')),
    warns.join(' | '),
  )

  const secondClaimed = claimInput()
  const second = await runStep({ handlers }, session, { turn: 2, stepNumber: 1, claimed: [secondClaimed] })
  assert.deepEqual(second, { kind: 'enter', messages: [secondClaimed] }, '降级后不再返回消息')
  assert.equal(live(session).length, 1, '下一轮用会话追加补上')
  assert.equal(plugin.__historyState().reason, 'appended')
  await rm(root, { recursive: true, force: true })
  ok('L3（宿主没落盘注入）：降级为 append+replace，下一轮补上，只 warn 一次')
}

/* ------------------------------- 14. missing session.append: warn once --- */

{
  const { root, handlers, warns } = await boot({}, { historiesInjection: { enabled: true } })
  const session = { id: 'session-no-append', header: { cwd: root } }
  const decision = await preStep({ handlers }, session, {})
  assert.deepEqual(decision, { kind: 'enter', messages: [] }, '缺少 append 也必须把决策返回')
  assert.equal(warns.filter((line) => line.includes('session.append')).length, 1, warns.join(' | '))
  await preStep({ handlers }, session, { turn: 1, stepNumber: 2 })
  assert.equal(warns.filter((line) => line.includes('session.append')).length, 1, '只 warn 一次')
  assert.equal(__historyState().reason, 'unavailable')
  await rm(root, { recursive: true, force: true })
  ok('session.append 缺失：warn 一次、不注入、不崩')
}

/* -------------------------- 15. subagents never get a block or a plan ----- */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  await call(tools, fakeSession('session-seed', root), 'history_add', { text: '子代理不该看到' })
  const child = fakeSession('session-child', root, { delegationDepth: 1 })
  await runStep({ handlers }, child)
  assert.equal(live(child).length, 0, 'delegationDepth:1 不注入')
  assert.equal(__historyState().reason, 'subagent')
  assert.deepEqual(developerEvents(child), [], '子代理也不建退休计划')

  const background = fakeSession('session-background', root, { subagentDepth: 2 })
  await runStep({ handlers }, background)
  assert.equal(live(background).length, 0, 'options.subagentDepth 也要认')
  assert.deepEqual(developerEvents(background), [])
  await rm(root, { recursive: true, force: true })
  ok('子代理（header.delegationDepth / options.subagentDepth）既不注入也不退休')
}

/* --------------------- 16. rejected step never touches the session -------- */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-reject', root)
  await call(tools, session, 'history_add', { text: '拒绝步骤' })
  const before = session.seq
  const decision = await preStep({ handlers }, session, { decision: { kind: 'reject', reason: 'no' } })
  assert.equal(decision.kind, 'reject')
  assert.equal(session.seq, before, 'reject 的步骤不会发请求，不得写会话')
  await rm(root, { recursive: true, force: true })
  ok('next() 返回 reject：监听器原样返回，不追加、不写事件')
}

/* ----------------- 17. retirement failure: warn only, never cancel -------- */

{
  const { root, tools, handlers, warns } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-retire-throw', root)
  await call(tools, session, 'history_add', { text: '退休失败用例', time: '09:13:00' })
  session.append('user/message', {
    id: 'old',
    role: 'user',
    content: [{ type: 'text', text: PREFIX + '\n' + OPEN + '\n旧\n' + CLOSE }],
    source: RECALL,
  }, { surfaceOp: 'append' })
  const decision = await preStep({ handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimInput()] })
  assert.equal(injected(decision).length, 1, '注入不受退休失败影响')
  const original = session.append
  session.append = (type, data, opts) => {
    if (type === 'developer/message') throw new Error('session is read-only')
    return original(type, data, opts)
  }
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  await flushMicrotasks()
  session.append = original
  for (const message of decision.messages) session.append('user/message', message, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  assert.deepEqual(developerEvents(session), [], '退休失败不留半条事件')
  assert.ok(warns.some((line) => line.includes('退休旧 <historylogs>')), warns.join(' | '))
  assert.equal(decision.kind, 'enter', '退休失败不取消请求（不照抄 mnemon 的 agent.cancel）')
  assert.equal(live(session).length, 2, '旧块仍在表面上（下一轮再试）')
  assert.equal(__historyState().mode, 'messages', '退休失败不影响注入通道')
  await rm(root, { recursive: true, force: true })
  ok('退休 append 抛错：只 warn、不写事件、不取消请求，旧块保留待下一轮')
}

/* ------------------------------ 18. no ctx.on: tools only, no warning ---- */

{
  const { root, handlers, warns, tools } = await boot({ on: false }, { historiesInjection: { enabled: true } })
  assert.equal(handlers.length, 0, '宿主没有 ctx.on 时静默跳过注入与退休')
  assert.deepEqual(warns, [])
  assert.equal(tools.size, 5, '五个工具照常注册')
  await rm(root, { recursive: true, force: true })
  ok('宿主没有 ctx.on：没有监听、没有 warning，工具照常')
}

/* ------------------- 19. three turns: the invariants hold together -------- */

{
  const { root, tools, handlers, warns } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-three', root)
  for (const turn of [1, 2, 3]) {
    await call(tools, session, 'history_add', { text: '第 ' + turn + ' 轮记录', time: '10:0' + turn + ':00' })
    await runStep({ handlers }, session, { turn, stepNumber: 1, claimed: [claimInput('user', '第 ' + turn + ' 轮输入')] })
    const blocks = live(session)
    assert.equal(blocks.length, 1, '第 ' + turn + ' 轮结束：表面恰 1 个 history-log 节点')
    assert.ok(textOf(blocks[0]).includes('第 ' + turn + ' 轮记录'), '第 ' + turn + ' 轮：注入包含最新流水')
    assert.equal(blocks[0].surfaceOp, 'append', '每轮的新块都是 append（界面可见）')
  }
  assert.equal(developerEvents(session).length, 2, '第 2、3 轮各退休上一轮')
  assert.equal(retiredNodes(session).length, 2, '两个退休节点留在表面上（内容为空）')
  assert.equal(session.surface.nodes.length, 7, '系统头 + 3 条真实输入 + 2 个退休节点 + 1 个有效块')
  assert.equal(__historyState().retired, 1, '最后一次退休只涉及上一轮的 1 块')
  assert.deepEqual(warns, [], warns.join(' | '))
  assertNoOutOfStepDeveloper(session)
  await rm(root, { recursive: true, force: true })
  ok('连跑 3 轮：每轮 1 块、旧块逐个退休、无 step 外 developer、surface 结构稳定')
}


/* ---------- 20. F1: a cancelled step must not downgrade the host mode ------ */

{
  const plugin = await freshPlugin()
  const { root, tools, handlers, warns } = await boot({}, { historiesInjection: { enabled: true } }, plugin)
  const session = fakeSession('session-abort-before', root)
  await call(tools, session, 'history_add', { text: '第一轮流水', time: '09:20:00' })
  await runStep({ handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimInput()] })
  assert.equal(plugin.__historyState().mode, 'messages', '首轮正常落盘 → mode=messages')

  // Round 2: pre-step returns the injection, the host commits step/start (the
  // retirement microtask runs), then the user cancels while prepareRequest is
  // awaited — before any message is admitted (fixture B order).
  await call(tools, session, 'history_add', { text: '第二轮流水', time: '09:21:00' })
  const controller = new AbortController()
  const decision = await runStep({ handlers }, session, {
    turn: 2,
    stepNumber: 1,
    controller,
    abortBeforeMessages: true,
    claimed: [claimInput()],
  })
  assert.equal(injected(decision).length, 1, '决策里仍有注入（宿主只是没走到落盘）')
  assert.equal(live(session).length, 0, '旧块已退休、新块未准入（宿主能力没被证明）')
  assert.equal(retiredNodes(session).length, 1, '退休本身仍然发生')
  assert.equal(plugin.__historyState().mode, 'messages', '取消不得被误判为宿主不支持 messages（F1）')
  assert.equal(
    warns.filter((line) => line.includes('没有把 pre-step 返回的消息写入会话')).length,
    0,
    '取消不产生误导性的降级告警：' + warns.join(' | '),
  )

  // Round 3: still the new path, and the surface recovers.
  await call(tools, session, 'history_add', { text: '第三轮流水', time: '09:22:00' })
  await runStep({ handlers }, session, { turn: 3, stepNumber: 1, claimed: [claimInput()] })
  assert.equal(plugin.__historyState().mode, 'messages', '后续轮次仍走新路')
  assert.equal(plugin.__historyState().reason, 'injected')
  assert.equal(live(session).length, 1, '下一轮把块补回来')
  assertNoOutOfStepDeveloper(session)

  // Round 4: cancel lands before the retirement microtask (Esc right after
  // step/start): retirement is skipped with a warning, the mode stays new.
  await call(tools, session, 'history_add', { text: '第四轮流水', time: '09:23:00' })
  const lateController = new AbortController()
  const lateDecision = await preStep({ handlers }, session, {
    turn: 4,
    stepNumber: 1,
    controller: lateController,
    claimed: [claimInput()],
  })
  assert.equal(injected(lateDecision).length, 1)
  session.append('turn/start', { turn: 4 })
  session.append('step/start', { turn: 4, step: 1 })
  lateController.abort()
  session.append('step/end', { turn: 4, step: 1 })
  session.append('turn/end', { turn: 4 })
  await flushMicrotasks()
  assert.deepEqual(
    developerEvents(session).filter((event) => event.data.turn === 4),
    [],
    '取消后不写退休事件',
  )
  assert.ok(warns.some((line) => line.includes('取消')), '取消只 warn 一次：' + warns.join(' | '))
  assert.equal(plugin.__historyState().mode, 'messages', '同步取消同样不降级')
  assert.equal(live(session).length, 1, '旧块保留到下一轮')
  await rm(root, { recursive: true, force: true })
  ok('F1：step 在准入前被取消（两种时序）→ 不降级、不误告警，下一轮仍走新路')
}

/* -------------- 21. F3: abort *after* the injection was admitted ----------- */

{
  const plugin = await freshPlugin()
  const { root, tools, handlers, warns } = await boot({}, { historiesInjection: { enabled: true } }, plugin)
  const session = fakeSession('session-abort-after', root)
  await call(tools, session, 'history_add', { text: '第一轮', time: '09:25:00' })
  await runStep({ handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimInput()] })
  const firstSeq = live(session)[0].seq

  await call(tools, session, 'history_add', { text: '第二轮', time: '09:26:00' })
  const controller = new AbortController()
  await runStep({ handlers }, session, {
    turn: 2,
    stepNumber: 1,
    controller,
    abortAfterMessages: true,
    claimed: [claimInput()],
  })
  assert.equal(plugin.__historyState().mode, 'messages', '已准入的轮次被取消不影响宿主判定')
  assert.equal(plugin.__historyState().admitted, live(session)[0].seq, 'admitted 记录本步落盘 seq')
  assert.equal(live(session).length, 1, '表面仍只有 1 块（新块已落盘、旧块已退休）')
  assert.notEqual(live(session)[0].seq, firstSeq, '留下的是本轮的新块')
  assert.equal(retiredNodes(session).length, 1)
  assert.equal(
    warns.filter((line) => line.includes('没有把 pre-step 返回的消息写入会话')).length,
    0,
    warns.join(' | '),
  )

  await call(tools, session, 'history_add', { text: '第三轮', time: '09:27:00' })
  await runStep({ handlers }, session, { turn: 3, stepNumber: 1, claimed: [claimInput()] })
  assert.equal(plugin.__historyState().reason, 'injected', '下一轮仍是新路')
  assert.equal(live(session).length, 1)
  assertNoOutOfStepDeveloper(session)
  await rm(root, { recursive: true, force: true })
  ok('F3：注入已准入后再被取消 → 不降级、表面仍恰 1 块、下一轮照常')
}

/* -------- 22. the host writes system/message inside the same step ---------- */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  // Fresh session: no protected head yet (surface empty).
  const session = fakeSession('session-in-step-system', root, { systemHead: false })
  await call(tools, session, 'history_add', { text: '同步系统头用例', time: '09:28:00' })
  // 表面此刻为空：claimed 输入与注入都在同一步的 decision.messages 里落盘。
  const decision = await runStep({ handlers }, session, {
    turn: 1,
    stepNumber: 1,
    inStepSystem: true,
    claimed: [claimInput()],
  })
  assert.equal(injected(decision).length, 1, '空表面时照常注入（F4 的 headOk 放行）')
  const surface = surfaceEvents(session)
  assert.equal(surface[0].type, 'system/message', '宿主先写 system/message，它仍是表面首节点')
  assert.equal(surface[1].data.source.kind, 'user', 'claimed 输入在 step/start 后先落盘')
  assert.equal(surface[2].data.source.kind, SOURCE.kind, '注入紧随 claimed 输入之后')
  assert.equal(textOf(surface[2]), textOf(injected(decision)[0]))
  assert.equal(live(session).length, 1)
  assert.equal(__historyState().reason, 'injected')
  assertNoOutOfStepDeveloper(session)
  await rm(root, { recursive: true, force: true })
  ok('F3：同一步内宿主随后写 system/message（表面为空起步）→ 注入仍合法且排在其后')
}

/* -------- 23. residual protected-head guard on the message-decision path ---- */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  // A session whose surface starts with something that is *not* a system
  // message (e.g. a leftover block from a broken host): injecting here could
  // put a user message at node 0 and make the log unloadable.
  const session = fakeSession('session-no-head', root, { systemHead: false })
  const stale = session.append('user/message', {
    id: 'old',
    role: 'user',
    content: [{ type: 'text', text: PREFIX + '\n' + OPEN + '\n旧\n' + CLOSE }],
    source: RECALL,
  }, { surfaceOp: 'append' })
  await call(tools, session, 'history_add', { text: '无系统头用例', time: '09:29:00' })
  const claimed = claimInput()

  const decision = await runStep({ handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimed] })
  assert.deepEqual(decision, { kind: 'enter', messages: [claimed] }, '首节点不是 system/message：不注入（F4）')
  assert.equal(__historyState().reason, 'no-system-head')
  const retirements = developerEvents(session)
  assert.equal(retirements.length, 1, '旧块仍按规则退休（F4 只拦注入）')
  assert.deepEqual(retirements[0].sourceEventSeqs, [stale.seq])
  assert.equal(live(session).length, 0)
  assert.equal(__historyState().mode, 'messages', '没注入 ≠ 宿主不支持 messages，不降级')
  assertNoOutOfStepDeveloper(session)
  await rm(root, { recursive: true, force: true })
  ok('F4：表面首节点不是受保护系统头 → 跳过注入并记 no-system-head，但仍退休旧块')
}

/* -------- 24. 新 turn 只有自家注入（没有真实输入）→ no-new-input ------- */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-own-only', root)
  await call(tools, session, 'history_add', { text: '只靠自家注入的轮次', time: '09:30:00' })
  await runStep({ handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimInput()] })
  const firstSeq = live(session)[0].seq
  const eventsAfterFirst = session.seq

  // 真实日志里这种 turn 的唯一 user/message 就是插件自己上一次的注入。
  const decision = await runStep({ handlers }, session, { turn: 2, stepNumber: 1 })
  assert.deepEqual(decision, { kind: 'enter', messages: [] }, '没有新输入时不得再注入')
  assert.equal(__historyState().reason, 'no-new-input')
  assert.equal(live(session).length, 1, '旧块留在表面上（不注入就不退休）')
  assert.equal(live(session)[0].seq, firstSeq, '旧块 seq 不变')
  assert.deepEqual(developerEvents(session), [], '不注入就不退休')
  assert.equal(session.seq, eventsAfterFirst + 4, '只留下宿主自己的 4 个 turn/step 事件')
  await rm(root, { recursive: true, force: true })
  ok('真实时序：新 turn 没有 claimed 输入（只有自家注入）→ no-new-input：不注入、不退休、旧块原位保留')
}

/* ----------- 25. 同 turn 内后到输入 → 绕过 same-turn 再注入一次 ---------- */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-late-input', root)
  await call(tools, session, 'history_add', { text: '同轮新增输入', time: '09:31:00' })
  await runStep({ handlers }, session, { turn: 1, stepNumber: 1, endTurn: false, claimed: [claimInput('user', '第一条输入')] })
  const firstSeq = live(session)[0].seq
  assert.equal(live(session).length, 1)

  await call(tools, session, 'history_add', { text: '同轮第二步前新增流水', time: '09:31:30' })
  const decision = await runStep({ handlers }, session, {
    turn: 1,
    stepNumber: 2,
    turnStart: false,
    claimed: [claimInput('agent-teams', '队友消息在第二步前到达')],
  })
  assert.equal(injected(decision).length, 1, '同 turn 后到真实输入必须再注入一次')
  assert.equal(__historyState().reason, 'injected')
  assert.equal(live(session).length, 1, '旧块在第二步的 step 内退休，表面仍恰 1 块')
  assert.notEqual(live(session)[0].seq, firstSeq, '留下的是第二步的新块')
  assert.equal(developerEvents(session).length, 1, '旧块被退休一次')
  assert.equal(retiredNodes(session).length, 1)
  assertNoOutOfStepDeveloper(session)
  await rm(root, { recursive: true, force: true })
  ok('真实时序：同 turn 内后到 claimed 输入 → 再注入一次，旧块在 step 内退休（same-turn 不再吃新输入）')
}

/* --------------- 26. 进程重启后首轮没有输入 → 不注入也不退休 ------------ */

{
  const plugin1 = await freshPlugin()
  const first = await boot({}, { historiesInjection: { enabled: true } }, plugin1)
  const session = fakeSession('session-restart', first.root)
  await call(first.tools, session, 'history_add', { text: '重启前的流水', time: '09:32:00' })
  await runStep({ handlers: first.handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimInput()] })
  const oldSeq = live(session)[0].seq

  // 模拟进程重启：全新模块实例 + 新 host，会话对象原样恢复。
  const plugin2 = await freshPlugin()
  const second = await boot({ session }, { historiesInjection: { enabled: true } }, plugin2)
  const decision = await runStep({ handlers: second.handlers }, session, { turn: 2, stepNumber: 1 })
  assert.deepEqual(decision, { kind: 'enter', messages: [] })
  assert.equal(plugin2.__historyState().reason, 'no-new-input', '重启后的首轮同样要求新输入')
  assert.equal(live(session).length, 1)
  assert.equal(live(session)[0].seq, oldSeq, '旧块原位保留，不退休')
  assert.deepEqual(developerEvents(session), [])
  await rm(first.root, { recursive: true, force: true })
  await rm(second.root, { recursive: true, force: true })
  ok('进程重启后首轮无输入 → no-new-input：不注入、不退休（旧块留在 surface）')
}

/* ------------- 27. 新输入但内容未变 → unchanged-content + 序号推进 ------ */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-unchanged-content', root)
  await call(tools, session, 'history_add', { text: '内容不变的注入', time: '09:33:00' })
  await runStep({ handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimInput('user', '第一轮输入')] })
  const firstSeq = live(session)[0].seq
  const firstText = textOf(live(session)[0])

  const secondClaimed = claimInput('agent-teams', '第二轮输入，但没有新流水')
  const decision = await runStep({ handlers }, session, { turn: 2, stepNumber: 1, claimed: [secondClaimed] })
  assert.deepEqual(decision, { kind: 'enter', messages: [secondClaimed] }, '内容未变时不重复注入')
  assert.equal(__historyState().reason, 'unchanged-content')
  assert.equal(live(session).length, 1, '内容未变时旧块保留（不退休）')
  assert.equal(live(session)[0].seq, firstSeq)
  assert.equal(textOf(live(session)[0]), firstText)
  const state = __historyState()
  assert.equal(state.inputSeq, state.injectedSeq, '内容未变也要推进注入序号，避免每个 step 重复计算')
  assert.deepEqual(developerEvents(session), [])
  await rm(root, { recursive: true, force: true })
  ok('新输入但渲染内容未变 → unchanged-content：不重复注入、不退休，注入序号推进到当前输入')
}

/* ------- 28. 后台任务通知（tool-jobs）算输入，上下文消息不算 ------- */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-tool-jobs', root)
  await call(tools, session, 'history_add', { text: '后台任务通知触发注入', time: '09:34:00' })

  // time-context 是模型上下文，不在 INPUT_KINDS：不能触发注入。
  const contextClaim = claimInput('time-context', '上下文时间提示')
  let decision = await runStep({ handlers }, session, {
    turn: 1,
    stepNumber: 1,
    claimed: [contextClaim],
  })
  assert.deepEqual(decision, { kind: 'enter', messages: [contextClaim] })
  assert.equal(__historyState().reason, 'no-new-input', 'time-context 不在白名单，不算新输入')
  assert.equal(live(session).length, 0, '没有真实输入时不注入')

  // 后台任务通知（tool-jobs）属于 INPUT_KINDS：触发一次注入。
  decision = await runStep({ handlers }, session, {
    turn: 2,
    stepNumber: 1,
    claimed: [claimInput('tool-jobs', '后台任务完成通知')],
  })
  assert.equal(injected(decision).length, 1, 'tool-jobs 必须触发注入')
  assert.equal(__historyState().reason, 'injected')
  assert.equal(live(session).length, 1)
  assert.deepEqual(developerEvents(session), [])
  await rm(root, { recursive: true, force: true })
  ok('tool-jobs 算真实输入（注入一次）；time-context 不算（no-new-input）')
}

/* -------- 29. mnemon / time-context 上下文不算输入，不重复注入 --------- */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-context-only', root)
  await call(tools, session, 'history_add', { text: '只收到上下文 recall 的轮次', time: '09:35:00' })
  await runStep({ handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimInput('user', '人类提问')] })
  const firstSeq = live(session)[0].seq

  // 真实日志里 mnemon 的 kind 是 'dsh-mnemon'（上下文 recall），不是 'mnemon'。
  const contextClaims = [
    claimInput('dsh-mnemon', 'mnemon 召回的上下文'),
    claimInput('time-context', '时间上下文'),
  ]
  const decision = await runStep({ handlers }, session, {
    turn: 2,
    stepNumber: 1,
    claimed: contextClaims,
  })
  assert.deepEqual(decision, { kind: 'enter', messages: contextClaims })
  assert.equal(__historyState().reason, 'no-new-input', '只有上下文 recall 的 turn 不算新输入')
  assert.equal(live(session).length, 1, '旧块原位保留')
  assert.equal(live(session)[0].seq, firstSeq)
  assert.deepEqual(developerEvents(session), [], '不注入就不退休')
  await rm(root, { recursive: true, force: true })
  ok('dsh-mnemon / time-context 上下文不算输入 → no-new-input，不注入也不退休')
}

/* ------------- 30. source.kind=user 属于白名单，首轮即注入 ------------ */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-user-input', root)
  await call(tools, session, 'history_add', { text: 'user 消息触发注入', time: '09:36:00' })
  const decision = await runStep({ handlers }, session, {
    turn: 1,
    stepNumber: 1,
    claimed: [claimInput('user', '人类提问')],
  })
  assert.equal(injected(decision).length, 1, 'source.kind=user 属于 INPUT_KINDS')
  assert.equal(__historyState().reason, 'injected')
  assert.equal(__historyState().inputSeq, __historyState().injectedSeq, '注入成功后基线推进')
  assert.equal(live(session).length, 1)
  await rm(root, { recursive: true, force: true })
  ok('source.kind=user 的真实输入触发首轮注入，inputSeq 与 injectedSeq 同步推进')
}

/* ---------- 31. 真实时序（claim → pre-step → step/start → 落盘）：当轮注入 ---------- */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-real-order-single', root)
  await call(tools, session, 'history_add', { text: '真实时序当轮注入', time: '09:40:00' })

  const claimed = claimInput('user', '用户这一轮的提问')
  const before = allEvents(session).length
  const decision = await runStep({ handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimed] })
  assert.equal(injected(decision).length, 1, 'claimed 输入必须让当轮注入')
  assert.equal(__historyState().reason, 'injected')
  assert.equal(__historyState().inputVersion, 1, 'claim 计入一个输入版本')
  assert.equal(__historyState().injectedVersion, 1)
  assert.equal(__historyState().claims, 1, '诊断：最近一次 pre-step 的 claimed 条数')
  assert.equal(__historyState().claimInputs, 1, '诊断：claimed 新增输入条数')

  // 宿主顺序硬断言：claimed 输入在 step/start 之后才 append 为 user/message。
  const events = allEvents(session).slice(before)
  const stepStart = events.find((event) => event.type === 'step/start')
  const inputEvent = events.find((event) => event.type === 'user/message' && event.data?.source?.kind === 'user')
  const injectionEvent = events.find(isRecall)
  assert.ok(stepStart && inputEvent && injectionEvent, JSON.stringify(events.map((event) => event.type)))
  assert.ok(inputEvent.seq > stepStart.seq, '输入必须在 step/start 之后落盘')
  assert.ok(injectionEvent.seq > inputEvent.seq, '插件块排在 claimed 输入之后')
  assert.equal(live(session).length, 1)
  await rm(root, { recursive: true, force: true })
  ok('真实时序（4 类之一）：payload.messages 的 claimed 输入在 step/start 后落盘，当轮恰好注入一次')
}

/* -------- 32. claim 与随后落盘的同 id 只算一次，不重复注入 ---------- */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-real-order-same-id', root)
  await call(tools, session, 'history_add', { text: '同 id 对账用例', time: '09:41:00' })

  const claimed = claimInput('user', '同一条输入', 'same-id-1')
  await runStep({ handlers }, session, { turn: 1, stepNumber: 1, endTurn: false, claimed: [claimed] })
  assert.equal(__historyState().inputVersion, 1)
  assert.equal(__historyState().injectedVersion, 1)

  // 该消息已由宿主在 step/start 后以同一 id 落盘；第二步再 claim 它不应推进版本。
  const step2 = await runStep({ handlers }, session, {
    turn: 1,
    stepNumber: 2,
    turnStart: false,
    endTurn: true,
    claimed: [claimed],
  })
  assert.equal(__historyState().reason, 'same-turn', '同一 id 的重复 claim 不构成新输入')
  assert.equal(__historyState().inputVersion, 1, 'claim 与落盘按 id 去重')
  assert.equal(injected(step2).length, 0)
  assert.equal(developerEvents(session).length, 0, '不重复注入也不退休')

  // 下一 turn 再 claim 同一 id：仍是 no-new-input（版本没有变化）。
  const next = await runStep({ handlers }, session, {
    turn: 2,
    stepNumber: 1,
    claimed: [claimed],
  })
  assert.equal(__historyState().reason, 'no-new-input')
  assert.equal(__historyState().inputVersion, 1)
  assert.equal(injected(next).length, 0)
  assert.equal(live(session).length, 1, '旧块原位保留')
  await rm(root, { recursive: true, force: true })
  ok('真实时序（4 类之一）：claim 与随后落盘的同 id 只算一次输入，同 turn/下一 turn 均不重复注入')
}

/* ---------------- 33. 5-turn 真实时序：reasons/injected 合同 --------------- */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-real-order-five', root)
  const sequence = [
    { turn: 1, claim: claimInput('user', '用户输入') },
    { turn: 2, claim: null },
    { turn: 3, claim: claimInput('agent-teams', '团队消息') },
    { turn: 4, claim: claimInput('dsh-mnemon', 'mnemon 上下文') },
    { turn: 5, claim: claimInput('tool-jobs', '后台任务') },
  ]
  const reasons = []
  const injectedCounts = []
  const retiredDeltas = []
  for (const item of sequence) {
    await call(tools, session, 'history_add', { text: '5-turn 第 ' + item.turn + ' 轮记录', time: '09:5' + item.turn + ':00' })
    const beforeRetired = developerEvents(session).length
    const decision = await runStep({ handlers }, session, {
      turn: item.turn,
      stepNumber: 1,
      claimed: item.claim === null ? [] : [item.claim],
    })
    reasons.push(__historyState().reason)
    injectedCounts.push(injected(decision).length)
    retiredDeltas.push(developerEvents(session).length - beforeRetired)
    assert.equal(live(session).length, 1, 'turn ' + item.turn + ' 后有输入时表面恰 1 块')
  }
  assert.deepEqual(reasons, ['injected', 'no-new-input', 'injected', 'no-new-input', 'injected'], 'reasons=' + JSON.stringify(reasons))
  assert.deepEqual(injectedCounts, [1, 0, 1, 0, 1], 'injected=' + JSON.stringify(injectedCounts))
  assert.deepEqual(retiredDeltas, [0, 0, 1, 0, 1], 'retired=' + JSON.stringify(retiredDeltas))
  const state = __historyState()
  assert.equal(state.inputVersion, 3, '三次白名单输入')
  assert.equal(state.injectedVersion, 3)
  await rm(root, { recursive: true, force: true })
  ok('5-turn 真实时序：reasons=[injected,no-new-input,injected,no-new-input,injected]、injected=[1,0,1,0,1]')
}

/* -------- 34. 真实 76-turn 会话的等价回放（claim 模型 + id 对账） -------- */

// 取自本机真实会话 --D-AgentGameWorkSpace--/session-b06c41fe-f389-4c75-96c9-d3f1e93c8061
// 的 turn/step/输入结构（76 turn / 309 step / 原始 72 个有输入 turn；其中 turn 44 / 50 只有
// subagent-settled，0.8.1 起不再算白名单输入，所以白名单输入 turn 为 70 个；turn 10/12/16/75
// 本来就没有输入）。保留原始输入 kind（含 subagent-settled）以如实回放真实结构。
// 交付测试不依赖该会话文件，只回放它的结构。
const REAL_76_TURNS = [
  [1, 20, ['user', 'tool-jobs']],
  [2, 3, ['user']],
  [3, 4, ['agent-teams', 'subagent-settled']],
  [4, 4, ['agent-teams', 'subagent-settled']],
  [5, 7, ['agent-teams']],
  [6, 7, ['agent-teams', 'agent-teams']],
  [7, 2, ['agent-teams']],
  [8, 2, ['agent-teams']],
  [9, 6, ['agent-teams']],
  [10, 4, []],
  [11, 2, ['agent-teams']],
  [12, 2, []],
  [13, 2, ['agent-teams']],
  [14, 2, ['agent-teams']],
  [15, 2, ['agent-teams']],
  [16, 3, []],
  [17, 2, ['agent-teams']],
  [18, 9, ['agent-teams', 'tool-jobs', 'agent-teams']],
  [19, 2, ['agent-teams']],
  [20, 2, ['agent-teams']],
  [21, 9, ['agent-teams', 'agent-teams']],
  [22, 5, ['agent-teams', 'subagent-settled']],
  [23, 5, ['agent-teams', 'subagent-settled']],
  [24, 5, ['agent-teams']],
  [25, 4, ['agent-teams', 'subagent-settled']],
  [26, 3, ['agent-teams']],
  [27, 2, ['agent-teams']],
  [28, 3, ['agent-teams']],
  [29, 6, ['user', 'agent-teams']],
  [30, 3, ['agent-teams']],
  [31, 3, ['agent-teams']],
  [32, 3, ['agent-teams']],
  [33, 6, ['agent-teams']],
  [34, 22, ['user']],
  [35, 6, ['agent-teams']],
  [36, 2, ['agent-teams']],
  [37, 3, ['agent-teams']],
  [38, 3, ['agent-teams', 'subagent-settled']],
  [39, 4, ['user']],
  [40, 7, ['user']],
  [41, 4, ['user']],
  [42, 3, ['agent-teams']],
  [43, 2, ['agent-teams']],
  [44, 3, ['subagent-settled']],
  [45, 4, ['agent-teams']],
  [46, 2, ['agent-teams']],
  [47, 2, ['agent-teams']],
  [48, 6, ['agent-teams', 'subagent-settled']],
  [49, 2, ['agent-teams']],
  [50, 2, ['subagent-settled']],
  [51, 2, ['agent-teams']],
  [52, 2, ['agent-teams']],
  [53, 2, ['agent-teams']],
  [54, 4, ['agent-teams', 'subagent-settled']],
  [55, 10, ['user']],
  [56, 4, ['user']],
  [57, 3, ['agent-teams']],
  [58, 3, ['agent-teams', 'subagent-settled']],
  [59, 5, ['user']],
  [60, 3, ['user']],
  [61, 4, ['agent-teams']],
  [62, 7, ['agent-teams', 'agent-teams', 'subagent-settled', 'agent-teams']],
  [63, 3, ['agent-teams', 'agent-teams']],
  [64, 3, ['agent-teams']],
  [65, 2, ['agent-teams']],
  [66, 3, ['agent-teams']],
  [67, 3, ['agent-teams']],
  [68, 2, ['agent-teams', 'subagent-settled']],
  [69, 3, ['agent-teams']],
  [70, 3, ['agent-teams']],
  [71, 2, ['agent-teams', 'subagent-settled']],
  [72, 3, ['agent-teams']],
  [73, 2, ['agent-teams']],
  [74, 1, ['agent-teams']],
  [75, 5, []],
  [76, 4, ['agent-teams', 'subagent-settled']],
]

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-real-order-76', root)
  const perTurn = []
  let totalInjections = 0
  let inputMessages = 0
  let logCounter = 0
  for (const [turn, steps, inputs] of REAL_76_TURNS) {
    await call(tools, session, 'history_add', { text: '76-turn 回放流水 ' + (++logCounter), time: '13:00:00' })
    const claimed = inputs.map((kind, index) => claimInput(kind, '真实会话 turn ' + turn + ' 第 ' + index + ' 条输入'))
    const whitelistedInputs = inputs.filter((kind) => INPUT_KINDS.has(kind))
    inputMessages += whitelistedInputs.length
    const beforeRetired = developerEvents(session).length
    const blocksBefore = live(session).map((event) => event.seq)
    const reasons = []
    const injectedCounts = []
    for (let step = 1; step <= steps; step += 1) {
      const decision = await runStep({ handlers }, session, {
        turn,
        stepNumber: step,
        turnStart: step === 1,
        endTurn: step === steps,
        claimed: step === 1 ? claimed : [],
      })
      reasons.push(__historyState().reason)
      injectedCounts.push(injected(decision).length)
    }
    const injectedSum = injectedCounts.reduce((sum, value) => sum + value, 0)
    totalInjections += injectedSum
    perTurn.push({
      turn,
      hasInput: whitelistedInputs.length > 0,
      reasons,
      injectedSum,
      retiredDelta: developerEvents(session).length - beforeRetired,
      blockKept: JSON.stringify(blocksBefore) === JSON.stringify(live(session).map((event) => event.seq)),
    })
  }
  const inputTurns = REAL_76_TURNS.filter(([, , inputs]) => inputs.some((kind) => INPUT_KINDS.has(kind))).length
  assert.equal(inputTurns, 70, '真实会话有 70 个白名单输入 turn（turn 44 / 50 只有 subagent-settled）')
  assert.equal(totalInjections, 70, '每个白名单输入 turn 恰好注入一次：' + totalInjections + ' vs ' + inputTurns)
  for (const turnNumber of [10, 12, 16, 44, 50, 75]) {
    const row = perTurn.find((item) => item.turn === turnNumber)
    assert.ok(row, 'turn ' + turnNumber + ' 缺失')
    assert.equal(row.injectedSum, 0, 'turn ' + turnNumber + ' 不应注入')
    assert.equal(row.retiredDelta, 0, 'turn ' + turnNumber + ' 不应退休')
    assert.equal(row.blockKept, true, 'turn ' + turnNumber + ' 旧块应原位')
    assert.ok(row.reasons.every((reason) => reason === 'no-new-input'), 'turn ' + turnNumber + ' reasons=' + row.reasons.join(','))
  }
  const turn74 = perTurn.find((item) => item.turn === 74)
  assert.equal(turn74.injectedSum, 1, 'turn 74 有输入应注入')
  const injectedWithoutInput = perTurn.filter((row) => !row.hasInput && row.injectedSum > 0)
  assert.deepEqual(injectedWithoutInput, [], '无输入 turn 不得注入')
  const state = __historyState()
  assert.equal(state.inputVersion, inputMessages, '输入版本按 id 累计')
  assert.equal(state.injectedVersion, inputMessages, '所有输入都已注入')
  await rm(root, { recursive: true, force: true })
  ok('真实 76-turn 回放：总注入 70=白名单输入 turn 70；turn 10/12/16/44/50/75 全 no-new-input、不退休、旧块原位；turn 74 注入')
}

/* -------- 35. PLAN-08 F1 空历史：step1 empty 且版本对齐；step2 same-turn、无事件 --- */

{
  const { root, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-empty-history', root)
  const claimed = claimInput('user', '空历史第一轮输入')
  const before = session.seq
  const decision = await runStep({ handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimed] })
  assert.deepEqual(decision, { kind: 'enter', messages: [claimed] }, '空历史不注入任何块')
  assert.equal(injected(decision).length, 0)
  assert.equal(__historyState().reason, 'empty', '空历史分支的 reason 仍是 empty')
  const state = __historyState()
  assert.equal(state.inputVersion, 1, 'claimed 输入计入版本 1')
  assert.equal(state.injectedVersion, 1, '检查过即视为已处理：空历史也必须推进 injectedVersion')
  assert.equal(state.inputVersion, state.injectedVersion, '空历史检查后两个版本必须对齐')
  assert.equal(live(session).length, 0, '表面没有任何块')
  assert.deepEqual(developerEvents(session), [], '没有旧块可退休')
  assert.equal(session.seq, before + 5, '只留下宿主自己的 turn/start、step/start、输入、step/end、turn/end')

  const eventsAfterFirst = session.seq
  const step2 = await runStep({ handlers }, session, {
    turn: 1,
    stepNumber: 2,
    turnStart: false,
    endTurn: true,
  })
  assert.deepEqual(step2, { kind: 'enter', messages: [] }, '同 turn 第 2 步不补注')
  assert.equal(__historyState().reason, 'same-turn', '版本已对齐 → 第 2 步走 same-turn 快路径')
  assert.equal(__historyState().inputVersion, 1, '第 2 步没有新输入')
  assert.equal(__historyState().injectedVersion, 1)
  assert.equal(live(session).length, 0, '同 turn 不出现块')
  assert.deepEqual(developerEvents(session), [], 'same-turn 不写退休事件')
  // pendingBySession 不对外暴露；它「不存在」的可观察后果是本步不追加消息、不写任何事件。
  assert.equal(session.seq, eventsAfterFirst + 3, '第 2 步只留下 step/start、step/end、turn/end')
  await rm(root, { recursive: true, force: true })
  ok('PLAN-08 F1 空历史：step1 reason=empty 且 inputVersion==injectedVersion；step2 same-turn、无事件、无 pending 后果')
}

/* ------ 36. PLAN-08 F1 空历史 + 同 turn history_add：仍 same-turn，不在下一步补注 ----- */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-empty-history-add', root)
  const firstClaimed = claimInput('user', '空历史时的第一问')
  const first = await runStep({ handlers }, session, {
    turn: 1,
    stepNumber: 1,
    claimed: [firstClaimed],
    endTurn: false,
  })
  assert.deepEqual(first, { kind: 'enter', messages: [firstClaimed] })
  assert.equal(__historyState().reason, 'empty')

  // 模型在空历史这一步里写了流水：下一步不能因为「现在有内容了」就补注。
  const afterFirst = session.seq
  const added = await call(tools, session, 'history_add', { text: '空历史同轮补写的流水', time: '09:50:00' })
  assert.equal(added.ok, true, JSON.stringify(added))
  const step2 = await runStep({ handlers }, session, { turn: 1, stepNumber: 2, turnStart: false, endTurn: true })
  assert.deepEqual(step2, { kind: 'enter', messages: [] }, '同 turn 第 2 步仍不注入')
  assert.equal(__historyState().reason, 'same-turn', '空历史已推进版本 → 第 2 步 same-turn')
  assert.equal(__historyState().inputVersion, 1)
  assert.equal(__historyState().injectedVersion, 1)
  assert.equal(live(session).length, 0, '同 turn 不补注，表面没有块')
  assert.deepEqual(developerEvents(session), [])
  assert.equal(session.seq, afterFirst + 3, '第 2 步只留下 step/start、step/end、turn/end')

  // 正对照：下一 turn 有新输入时必须注入，且带上本轮刚写的流水（证明 add 真实生效）。
  const nextClaim = claimInput('user', '下一轮的新输入')
  const next = await runStep({ handlers }, session, { turn: 2, stepNumber: 1, claimed: [nextClaim] })
  const block = injected(next)[0]
  assert.ok(block, '下一轮必须正常注入：' + JSON.stringify(next))
  assert.match(textOf(block), /空历史同轮补写的流水/, '注入内容必须包含同轮补写的流水')
  assert.equal(__historyState().reason, 'injected')
  assert.equal(live(session).length, 1)
  await rm(root, { recursive: true, force: true })
  ok('PLAN-08 F1 空历史 + 同 turn history_add：step2 仍 same-turn、不补注、表面无块；下一轮恢复注入且含新流水')
}

/* ---- 37. PLAN-08 F1 重复收集：L1 降级 appendFallback 对无 id claimed 只计一次 ---- */

{
  const plugin = await freshPlugin()
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } }, plugin)
  const session = fakeSession('session-append-no-id', root)
  // 先制造 L1 降级（宿主不提供 payload.messages）：此刻还没有 claimed 输入可记。
  const downgrade = await preStep({ handlers }, session, { omitMessages: true })
  assert.deepEqual(downgrade, { kind: 'enter', messages: [] })
  assert.equal(plugin.__historyState().mode, 'append', 'L1 后应降级为 append')
  await call(tools, session, 'history_add', { text: '回退路径的无 id 输入', time: '09:51:00' })

  // 降级后同一批 claimed 消息没有 id：injectBlock 记一次，appendFallback 不得再收集一次。
  const noIdClaim = {
    role: 'user',
    content: [{ type: 'text', text: '无 id 的 claimed 输入' }],
    source: { kind: 'user' },
  }
  const decision = await preStep({ handlers }, session, { turn: 2, stepNumber: 1, claimed: [noIdClaim] })
  assert.deepEqual(decision, { kind: 'enter', messages: [noIdClaim] }, 'append 路决策形状不变')
  const state = plugin.__historyState()
  assert.equal(state.inputVersion, 1, '同一批无 id claimed 消息只能计 1 次输入（重复收集会变成 2）')
  assert.equal(state.injectedVersion, 1, '注入后基线推进到 1')
  assert.equal(state.inputIds, 0, '没有 id 不进入 inputIds 集合')
  assert.equal(state.claims, 1, '本步只 claim 了 1 条消息')
  assert.equal(state.claimInputs, 1, '本步只新增 1 条输入')
  assert.equal(state.reason, 'appended')
  assert.equal(state.mode, 'append')
  assert.equal(live(session).length, 1, 'append 块恰好写一次')
  await rm(root, { recursive: true, force: true })
  ok('PLAN-08 F1 重复收集：L1 降级 appendFallback 对同一批无 id claimed 只计 1 次（inputVersion=1）')
}

/* ---- 38. 0.8.1：仅 subagent-settled 不算输入；同轮含 agent-teams 仍注入一次 ---- */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-subagent-settled', root)
  await call(tools, session, 'history_add', { text: '结算通知不触发注入', time: '09:52:00' })

  await runStep({ handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimInput('user', '人类提问')] })
  const firstSeq = live(session)[0].seq
  let state = __historyState()
  assert.equal(state.inputVersion, 1)
  assert.equal(state.injectedVersion, 1)
  const retiredAfterFirst = developerEvents(session).length

  // 仅 subagent-settled（后台子代理结算通知）：不注入、不退休旧块、不推进版本，reason=no-new-input。
  const settlement = claimInput('subagent-settled', 'Background subagent agent-1 finished')
  let decision = await runStep({ handlers }, session, { turn: 2, stepNumber: 1, claimed: [settlement] })
  assert.deepEqual(decision, { kind: 'enter', messages: [settlement] }, '插件不追加任何消息')
  assert.equal(injected(decision).length, 0)
  assert.equal(__historyState().reason, 'no-new-input')
  assert.equal(__historyState().inputVersion, 1, 'subagent-settled 不推进 inputVersion')
  assert.equal(__historyState().injectedVersion, 1)
  assert.equal(live(session).length, 1)
  assert.equal(live(session)[0].seq, firstSeq, '旧块原位保留')
  assert.equal(developerEvents(session).length, retiredAfterFirst, '不退休旧块')

  // 仅 subagent-settled 的后续 turn 同样不产生新注入。
  const laterSettlement = claimInput('subagent-settled', 'Background subagent agent-2 finished')
  decision = await runStep({ handlers }, session, { turn: 3, stepNumber: 1, claimed: [laterSettlement] })
  assert.equal(injected(decision).length, 0, '仅 subagent-settled 的后续 turn 不注入')
  assert.equal(__historyState().reason, 'no-new-input')
  assert.equal(__historyState().inputVersion, 1, '后续 turn 仍不推进 inputVersion')
  assert.equal(__historyState().injectedVersion, 1)
  assert.equal(live(session).length, 1)
  assert.equal(live(session)[0].seq, firstSeq, '旧块仍原位保留')
  assert.equal(developerEvents(session).length, retiredAfterFirst, '后续 turn 仍不退休')

  // 同轮（同一批 claimed）先 subagent-settled 后 agent-teams：只有 agent-teams 计输入，仍恰好注入一次。
  // 先写一条新流水，避免内容签名（unchanged-content）跳过注入——这里验证的是输入闸。
  await call(tools, session, 'history_add', { text: '混合输入轮的新流水', time: '09:54:00' })
  const mixedSettlement = claimInput('subagent-settled', 'Background subagent agent-3 finished')
  const teamMessage = claimInput('agent-teams', '队友消息')
  decision = await runStep({ handlers }, session, {
    turn: 4,
    stepNumber: 1,
    claimed: [mixedSettlement, teamMessage],
  })
  assert.equal(injected(decision).length, 1, '同轮先 subagent-settled 后 agent-teams 仍触发一次注入')
  assert.equal(__historyState().reason, 'injected')
  state = __historyState()
  assert.equal(state.inputVersion, 2, '只由 agent-teams 推进一个版本（subagent-settled 不计）')
  assert.equal(state.injectedVersion, 2)
  assert.equal(developerEvents(session).length, retiredAfterFirst + 1, '旧块退休一次')
  assert.equal(live(session).length, 1, '表面仍恰 1 块')
  assert.notEqual(live(session)[0].seq, firstSeq, '新块替换旧块')
  await rm(root, { recursive: true, force: true })
  ok('subagent-settled 不算输入：仅结算通知的 turn 不注入/不退休/版本不推进；同轮含 agent-teams 仍注入一次')
}

/* ---- 39. 0.8.1：同 turn 先 subagent-settled 后到 agent-teams 仍触发一次注入 ---- */

{
  const { root, tools, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  const session = fakeSession('session-subagent-settled-steps', root)
  await call(tools, session, 'history_add', { text: '同轮两步的结算通知', time: '09:53:00' })
  await runStep({ handlers }, session, { turn: 1, stepNumber: 1, claimed: [claimInput('user', '人类提问')] })
  const firstSeq = live(session)[0].seq

  const settlement = claimInput('subagent-settled', 'Background subagent agent-1 finished')
  let decision = await runStep({ handlers }, session, {
    turn: 2,
    stepNumber: 1,
    endTurn: false,
    claimed: [settlement],
  })
  assert.equal(injected(decision).length, 0)
  assert.equal(__historyState().reason, 'no-new-input')
  assert.equal(__historyState().inputVersion, 1)
  assert.equal(live(session).length, 1)
  assert.equal(live(session)[0].seq, firstSeq)
  const retiredBefore = developerEvents(session).length

  // 先写一条新流水，避免内容签名（unchanged-content）跳过注入——这里验证的是输入闸。
  await call(tools, session, 'history_add', { text: '同轮第 2 步前的新流水', time: '09:55:00' })
  const teamMessage = claimInput('agent-teams', '同一 turn 后到的队友消息')
  decision = await runStep({ handlers }, session, {
    turn: 2,
    stepNumber: 2,
    turnStart: false,
    endTurn: true,
    claimed: [teamMessage],
  })
  assert.equal(injected(decision).length, 1, '同 turn 后到的 agent-teams 触发一次注入')
  assert.equal(__historyState().reason, 'injected')
  assert.equal(__historyState().inputVersion, 2)
  assert.equal(__historyState().injectedVersion, 2)
  assert.equal(developerEvents(session).length, retiredBefore + 1, '旧块在 step 内退休一次')
  assert.equal(live(session).length, 1)
  await rm(root, { recursive: true, force: true })
  ok('同 turn 先 subagent-settled 后到 agent-teams：第 1 步 no-new-input，第 2 步注入一次并退休旧块')
}

console.log('\n' + passed.length + ' session-inject probes passed')
