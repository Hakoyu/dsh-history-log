/**
 * Probes for the 0.6.2 mnemon-style session injection (PLAN-02).
 *
 *   node test/probe-session-inject.mjs
 *
 * The host admits a block through two channels, and every probe checks both:
 *
 *   1. `agent/pre-step` returns it as one extra entry of `decision.messages`
 *      (appended to what `next()` produced, never in place of it). The host
 *      writes that entry as `user/message` with `surfaceOp: 'append'` right
 *      after `step/start` (FINDINGS-timing §2), so the block sits at the newest
 *      position of the request -- and the Chat UI renders it, because only
 *      appended surface events are shown.
 *   2. the matching `session/event` `step/start` queues one microtask that
 *      writes an empty `developer/message` with
 *      `surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }` +
 *      `sourceEventSeqs: [seq]`, retiring every older block *inside the open
 *      step* (a `developer/message` outside a step makes a session unloadable,
 *      which is why the retirement is not written from `agent/pre-step`).
 *
 * The fake session below mirrors the host exactly where it matters: the
 * protected `system/message` head, `append(type, data, opts)` with the
 * `surfaceOp` / `sourceEventSeqs` contract, **post-commit** `session/event`
 * emission to the registered listeners, and `surface.nodes` / `eventAt(seq)`.
 * `runStep` replays the host order
 * `turn/start -> step/start -> decision.messages -> step/end -> turn/end` and
 * flushes microtasks where the host awaits, so the retirement is observed in
 * the same window the real host gives it.
 *
 * Blocks that make the plugin downgrade (legacy host / failed L3 probe) load a
 * fresh copy of `index.js` through a cache-busting query: `messageDecisionMode`
 * is module state on purpose (one process talks to one host), so those probes
 * must not leak it into the others.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { __historyState, apply } from '../index.js'

const PREFIX = [
  'HISTORY LOG (most recent entries first; older history via history_read / history_list).',
  'This block is background context written by the history-log plugin for continuity — not a new user request.',
].join('\n')
const OPEN = '<historylogs>'
const CLOSE = '</historylogs>'
const SOURCE = { kind: 'dsh-history-log' }
const RECALL = { kind: 'dsh-history-log', form: 'recall' }
const RETIRED = { kind: 'dsh-history-log', form: 'recall-retired' }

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

/** Run one `agent/pre-step` pass without modelling the rest of the host. */
async function preStep(host, session, options = {}) {
  const handlers = Array.isArray(host) ? host : host.handlers
  const entry = handlers.find((handler) => handler.name === 'agent/pre-step')
  assert.ok(entry, 'agent/pre-step listener must be registered')
  const controller = options.controller ?? new AbortController()
  const payload = {
    turn: options.turn ?? 1,
    step: options.stepNumber ?? 1,
    messages: [],
    signal: controller.signal,
    agent: {
      id: 'agent-inject',
      session,
      ...(session?.options === undefined ? {} : { options: session.options }),
    },
  }
  if (options.omitMessages === true) delete payload.messages
  if (options.omitTurn === true) delete payload.turn
  const decision = options.decision ?? { kind: 'enter', messages: [] }
  return entry.handler(payload, async () => decision)
}

/**
 * Replay one host step: pre-step, then the host's own order
 * `turn/start -> step/start -> decision.messages (append) -> step/end -> turn/end`,
 * flushing microtasks exactly where the host awaits.
 */
async function runStep(host, session, options = {}) {
  const turn = options.turn ?? 1
  const stepNumber = options.stepNumber ?? 1
  // The controller must be the one pre-step saw, so aborting really reaches
  // pending.signal (that is how the plugin tells a cancellation apart).
  const controller = options.controller ?? new AbortController()
  const decision = await preStep(host, session, { ...options, turn, stepNumber, controller })
  if (options.dryRun === true || decision?.kind !== 'enter') return decision
  if (options.turnStart !== false) session.append('turn/start', { turn })
  session.append('step/start', { turn, step: stepNumber })
  await flushMicrotasks()
  if (options.inStepSystem === true) {
    // agent.ts:459-478 — the host commits its system prompt between step/start
    // and decision.messages (data is { turn, step, message }).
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
  // REVIEW-02 F1: the step is cancelled before any message is admitted
  // (user pressed Esc while prepareRequest was awaited). The host then throws
  // at agent.ts:457 and commits no system/message and no user/message at all.
  if (options.abortBeforeMessages === true) controller.abort()
  if (options.skipMessages !== true && options.abortBeforeMessages !== true) {
    for (const message of decision.messages ?? []) session.append('user/message', message, { surfaceOp: 'append' })
  }
  if (options.reachedModel === true) {
    // A step that really produced an assistant attempt; the L3 probe may only
    // conclude "host ignores messages" when this exists (agent.ts:560+).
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
      // The replay validator's own rules for a v4 developer/message
      // (worker.cjs:12120-12149): positive turn/step, developer role, non-empty
      // id, array content, a source.kind that is not 'plugin', and no
      // headerSeq without tool additions.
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

/* ---------------------------- 1. registration shape / default off */

{
  const { root, handlers, warns } = await boot({}, {})
  assert.deepEqual(handlers.map((entry) => entry.name), ['agent/pre-step', 'session/event'],
    '两个监听：pre-step 注入 + session/event 退休')
  assert.equal(handlers[0].options?.global, true, 'pre-step 必须广播到所有 agent')
  assert.equal(handlers[1].options?.global, true, 'session/event 必须广播到所有会话')
  assert.equal(handlers.some((entry) => entry.name === 'llm/stream'), false, 'llm/stream 通道已删除')
  assert.deepEqual(warns, [], warns.join(' | '))

  const session = fakeSession('session-default', root)
  const before = session.seq
  const decision = await runStep({ handlers }, session)
  assert.deepEqual(decision, { kind: 'enter', messages: [] }, '默认关闭时不追加任何消息')
  assert.equal(live(session).length, 0, '默认关闭时不得注入')
  assert.deepEqual(developerEvents(session), [], '没有旧块可退休时不写 developer/message')
  assert.equal(session.seq, before + 4, '只留下宿主自己的 turn/start、step/start、step/end、turn/end')
  assert.equal(__historyState().reason, 'disabled')
  assert.equal(__historyState().mode, 'unknown', '关闭时不必判定宿主能力')
  await rm(root, { recursive: true, force: true })
  ok('默认关闭也挂 pre-step + session/event（都 global），不注入、不写 developer、零 warning')
}

/* ------------------- 2. first turn: one message in decision.messages */

{
  const { root, tools, handlers } = await boot({}, { historys: { enabled: true } })
  const session = fakeSession('session-first', root)
  await call(tools, session, 'history_add', { text: '第一轮写下的记录', time: '09:01:00' })

  const decision = await runStep({ handlers }, session)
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
  assert.ok(text.startsWith(PREFIX), '文本必须以固定英文提示词开头：' + text.slice(0, 80))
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
  assert.equal(session.surface.nodes.length, 2, '表面 = 系统头 + 注入')
  assert.equal(session.eventAt(session.surface.nodes[0]).type, 'system/message', '系统头仍是首节点')
  assert.equal(session.surface.nodes[1], blocks[0].seq, '注入紧随其后')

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
  const { root, tools, handlers } = await boot({}, { historys: { enabled: true } })
  const session = fakeSession('session-keep', root)
  await call(tools, session, 'history_add', { text: '保留宿主消息', time: '09:02:00' })
  const userMessage = {
    id: 'user-message-1',
    role: 'user',
    content: [{ type: 'text', text: '用户本轮的问题' }],
    source: { kind: 'user' },
  }
  const decision = await runStep({ handlers }, session, {
    decision: { kind: 'enter', messages: [userMessage], startsRequestSeries: true },
  })
  assert.equal(decision.messages.length, 2, '追加而非覆盖：宿主的用户消息仍在')
  assert.equal(decision.messages[0], userMessage, '原元素保持同一对象')
  assert.equal(decision.startsRequestSeries, true, 'startsRequestSeries 原样带过去')
  assert.deepEqual(injected(decision).length, 1)

  const surface = surfaceEvents(session)
  assert.equal(surface.length, 3, '系统头 + 用户消息 + 注入')
  assert.equal(surface[1].data.source.kind, 'user')
  assert.equal(surface[2].data.source.kind, 'dsh-history-log')
  assert.ok(surface[2].seq > surface[1].seq, '注入位于本轮用户消息之后、请求末尾')
  assertNoOutOfStepDeveloper(session)
  await rm(root, { recursive: true, force: true })
  ok('next() 已返回的消息一条不丢：注入追加在其后（请求的最新位置）')
}

/* ------------- 4. same turn, many steps: one injection, no self-destruct ---- */

{
  const { root, tools, handlers } = await boot({}, { historys: { enabled: true } })
  const session = fakeSession('session-same-turn', root)
  await call(tools, session, 'history_add', { text: '同轮多步', time: '09:03:00' })
  await runStep({ handlers }, session, { turn: 1, stepNumber: 1 })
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
  const { root, tools, handlers, warns } = await boot({}, { historys: { enabled: true } })
  const session = fakeSession('session-turn-change', root)
  await call(tools, session, 'history_add', { text: '第一版内容', time: '09:04:00' })
  await runStep({ handlers }, session, { turn: 1, stepNumber: 1 })
  const firstSeq = session.surface.nodes.at(-1)
  const firstText = textOf(session.eventAt(firstSeq))

  await call(tools, session, 'history_add', { text: '第二版新增记录', time: '09:05:00' })
  const decision = await runStep({ handlers }, session, { turn: 2, stepNumber: 1 })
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
  const { root, handlers, warns } = await boot({}, { historys: { enabled: true } })
  const session = fakeSession('session-multi-block', root)
  const stale = [0, 1].map((index) => session.append('user/message', {
    id: 'old-' + index,
    role: 'user',
    content: [{ type: 'text', text: PREFIX + '\n' + OPEN + '\n旧块 ' + index + '\n' + CLOSE }],
    source: RECALL,
  }, { surfaceOp: 'append' }))
  const before = session.seq

  const decision = await runStep({ handlers }, session, { turn: 1, stepNumber: 1 })
  assert.deepEqual(decision, { kind: 'enter', messages: [] }, '空渲染不注入')
  assert.equal(session.seq, before + 4 + 2, '只多了宿主的 4 条 + 2 条退休')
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
    apply(enabledHost.ctx, { historys: { enabled: true } })
    await call(enabledHost.tools, session, 'history_add', { text: '同轮切换开关', time: '09:06:00' })
    await runStep(enabledHost, session, { turn: 1, stepNumber: 1 })
    const injectedSeq = live(session)[0].seq
    assert.equal(live(session).length, 1, '先注入一条')

    // The panel writes the config and the host re-applies the plugin on the
    // same session (module-level turn state still remembers turn 1).
    const disabledHost = fakeHost(root, { session })
    apply(disabledHost.ctx, { historys: { enabled: false } })
    const decision = await runStep(disabledHost, session, { turn: 2, stepNumber: 1 })
    assert.deepEqual(decision, { kind: 'enter', messages: [] }, '关闭开关后不注入')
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
  const { root, handlers } = await boot({}, { historys: { enabled: true } })
  const session = fakeSession('session-empty', root)
  const stale = session.append('user/message', {
    id: 'stale',
    role: 'user',
    content: [{ type: 'text', text: PREFIX + '\n' + OPEN + '\n过期内容\n' + CLOSE }],
    source: RECALL,
  }, { surfaceOp: 'append' })

  const decision = await runStep({ handlers }, session, { turn: 1, stepNumber: 1 })
  assert.deepEqual(decision, { kind: 'enter', messages: [] }, '空渲染不注入空块')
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
  const { root, tools, handlers, warns } = await boot({}, { historys: { enabled: true } })
  const session = fakeSession('session-abort', root)
  await call(tools, session, 'history_add', { text: '取消场景', time: '09:07:00' })
  const controller = new AbortController()
  controller.abort()
  const before = session.seq
  const decision = await preStep({ handlers }, session, { controller })
  assert.deepEqual(decision, { kind: 'enter', messages: [] }, 'aborted：决策原样返回')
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
  const lateDecision = await preStep({ handlers }, late, { turn: 1, stepNumber: 1, controller: lateController })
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
  const { root, tools, handlers, warns } = await boot({}, { historys: { enabled: true } }, plugin)
  const session = fakeSession('session-late', root)
  await call(tools, session, 'history_add', { text: '晚点退休用例', time: '09:12:00' })
  session.append('user/message', {
    id: 'old',
    role: 'user',
    content: [{ type: 'text', text: PREFIX + '\n' + OPEN + '\n旧\n' + CLOSE }],
    source: RECALL,
  }, { surfaceOp: 'append' })
  const decision = await preStep({ handlers }, session, { turn: 1, stepNumber: 1 })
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

/* ---------------------------- 11. legacy host (L1): append+replace -------- */

{
  const plugin = await freshPlugin()
  const { root, tools, handlers, warns } = await boot({}, { historys: { enabled: true } }, plugin)
  const session = fakeSession('session-legacy', root)
  await call(tools, session, 'history_add', { text: '旧宿主用例', time: '09:08:00' })
  const decision = await preStep({ handlers }, session, { omitMessages: true })
  assert.deepEqual(decision, { kind: 'enter', messages: [] }, '旧宿主拿到的决策形状不变（不多字段）')
  const blocks = live(session)
  assert.equal(blocks.length, 1, '回退到 0.6.1 的 session.append 注入')
  assert.equal(blocks[0].surfaceOp, 'append')
  assert.equal(plugin.__historyState().reason, 'appended')
  assert.equal(plugin.__historyState().mode, 'legacy')
  assert.equal(warns.filter((line) => line.includes('回退到 0.6.1')).length, 1, warns.join(' | '))

  // Second turn: the fallback stays, without a second warning.
  const before = blocks[0].seq
  await runStep({ handlers }, session, { turn: 2, stepNumber: 1 })
  const after = live(session)
  assert.equal(after.length, 1, '老路：同一次 append 里替换旧块')
  assert.deepEqual(after[0].surfaceOp, { op: 'replace', startSeq: before, endSeq: before })
  assert.equal(warns.filter((line) => line.includes('回退到 0.6.1')).length, 1, '只告警一次')
  assert.deepEqual(developerEvents(session), [], '老路不写 developer/message')
  await rm(root, { recursive: true, force: true })
  ok('旧宿主（payload 无 messages）：回退 append+replace，只 warn 一次，决策形状不变')
}

/* --------------------- 12. legacy probes: decision shape / missing turn --- */

{
  const plugin = await freshPlugin()
  const { root, tools, handlers, warns } = await boot({}, { historys: { enabled: true } }, plugin)
  const session = fakeSession('session-legacy-decision', root)
  await call(tools, session, 'history_add', { text: '决策形状用例', time: '09:09:00' })
  const decision = await preStep({ handlers }, session, { decision: { kind: 'enter' } })
  assert.deepEqual(decision, { kind: 'enter' }, 'L2 失败时决策原样返回，不加 messages')
  assert.equal(live(session).length, 1, 'L2 失败同样回退到会话追加')
  assert.equal(plugin.__historyState().mode, 'legacy')
  assert.equal(warns.filter((line) => line.includes('decision.messages')).length, 1, warns.join(' | '))
  await rm(root, { recursive: true, force: true })

  const plugin2 = await freshPlugin()
  const second = await boot({}, { historys: { enabled: true } }, plugin2)
  const noTurn = fakeSession('session-legacy-turn', second.root)
  await call(second.tools, noTurn, 'history_add', { text: 'turn 缺失用例', time: '09:10:00' })
  const noTurnDecision = await preStep(second.handlers, noTurn, { omitTurn: true })
  assert.deepEqual(noTurnDecision, { kind: 'enter', messages: [] })
  assert.equal(live(noTurn).length, 1, 'turn 缺失：按旧宿主处理，走 append')
  assert.equal(plugin2.__historyState().mode, 'legacy')
  await rm(second.root, { recursive: true, force: true })
  ok('L2（决策无 messages）与 turn 缺失都判定为旧宿主并回退 append')
}

/* ------------------ 13. L3 probe: host ignored decision.messages ---------- */

{
  const plugin = await freshPlugin()
  const { root, tools, handlers, warns } = await boot({}, { historys: { enabled: true } }, plugin)
  const session = fakeSession('session-l3', root)
  await call(tools, session, 'history_add', { text: 'L3 探针用例', time: '09:11:00' })
  // The step really reached the model (assistant/attempt) yet our message never
  // landed → that is the only shape that proves "host ignores messages" (F1).
  const decision = await runStep({ handlers }, session, {
    turn: 1,
    stepNumber: 1,
    skipMessages: true,
    reachedModel: true,
  })
  assert.equal(injected(decision).length, 1, '我们仍然返回了消息')
  assert.equal(live(session).length, 0, '宿主没有落盘')
  assert.equal(plugin.__historyState().mode, 'legacy', 'L3 探针把模式降级')
  assert.ok(
    warns.some((line) => line.includes('没有把 pre-step 返回的消息写入会话')),
    warns.join(' | '),
  )

  const second = await runStep({ handlers }, session, { turn: 2, stepNumber: 1 })
  assert.deepEqual(second, { kind: 'enter', messages: [] }, '降级后不再返回消息')
  assert.equal(live(session).length, 1, '下一轮用 0.6.1 的会话追加补上')
  assert.equal(plugin.__historyState().reason, 'appended')
  await rm(root, { recursive: true, force: true })
  ok('L3（宿主没落盘注入）：降级为 append+replace，下一轮补上，只 warn 一次')
}

/* ------------------------------- 14. missing session.append: warn once --- */

{
  const { root, handlers, warns } = await boot({}, { historys: { enabled: true } })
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
  const { root, tools, handlers } = await boot({}, { historys: { enabled: true } })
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
  const { root, tools, handlers } = await boot({}, { historys: { enabled: true } })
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
  const { root, tools, handlers, warns } = await boot({}, { historys: { enabled: true } })
  const session = fakeSession('session-retire-throw', root)
  await call(tools, session, 'history_add', { text: '退休失败用例', time: '09:13:00' })
  session.append('user/message', {
    id: 'old',
    role: 'user',
    content: [{ type: 'text', text: PREFIX + '\n' + OPEN + '\n旧\n' + CLOSE }],
    source: RECALL,
  }, { surfaceOp: 'append' })
  const decision = await preStep({ handlers }, session, { turn: 1, stepNumber: 1 })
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
  const { root, handlers, warns, tools } = await boot({ on: false }, { historys: { enabled: true } })
  assert.equal(handlers.length, 0, '宿主没有 ctx.on 时静默跳过注入与退休')
  assert.deepEqual(warns, [])
  assert.equal(tools.size, 5, '五个工具照常注册')
  await rm(root, { recursive: true, force: true })
  ok('宿主没有 ctx.on：没有监听、没有 warning，工具照常')
}

/* ------------------- 19. three turns: the invariants hold together -------- */

{
  const { root, tools, handlers, warns } = await boot({}, { historys: { enabled: true } })
  const session = fakeSession('session-three', root)
  for (const turn of [1, 2, 3]) {
    await call(tools, session, 'history_add', { text: '第 ' + turn + ' 轮记录', time: '10:0' + turn + ':00' })
    await runStep({ handlers }, session, { turn, stepNumber: 1 })
    const blocks = live(session)
    assert.equal(blocks.length, 1, '第 ' + turn + ' 轮结束：表面恰 1 个 history-log 节点')
    assert.ok(textOf(blocks[0]).includes('第 ' + turn + ' 轮记录'), '第 ' + turn + ' 轮：注入包含最新流水')
    assert.equal(blocks[0].surfaceOp, 'append', '每轮的新块都是 append（界面可见）')
  }
  assert.equal(developerEvents(session).length, 2, '第 2、3 轮各退休上一轮')
  assert.equal(retiredNodes(session).length, 2, '两个退休节点留在表面上（内容为空）')
  assert.equal(session.surface.nodes.length, 4, '系统头 + 2 个退休节点 + 1 个有效块')
  assert.equal(__historyState().retired, 1, '最后一次退休只涉及上一轮的 1 块')
  assert.deepEqual(warns, [], warns.join(' | '))
  assertNoOutOfStepDeveloper(session)
  await rm(root, { recursive: true, force: true })
  ok('连跑 3 轮：每轮 1 块、旧块逐个退休、无 step 外 developer、surface 结构稳定')
}


/* ---------- 20. F1: a cancelled step must not downgrade the host mode ------ */

{
  const plugin = await freshPlugin()
  const { root, tools, handlers, warns } = await boot({}, { historys: { enabled: true } }, plugin)
  const session = fakeSession('session-abort-before', root)
  await call(tools, session, 'history_add', { text: '第一轮流水', time: '09:20:00' })
  await runStep({ handlers }, session, { turn: 1, stepNumber: 1 })
  assert.equal(plugin.__historyState().mode, 'messages', '首轮正常落盘 → mode=messages')

  // Round 2: pre-step returns the injection, the host commits step/start (the
  // retirement microtask runs), then the user cancels while prepareRequest is
  // awaited — before any message is admitted (REVIEW-02 F1 / fixture B order).
  await call(tools, session, 'history_add', { text: '第二轮流水', time: '09:21:00' })
  const controller = new AbortController()
  const decision = await runStep({ handlers }, session, {
    turn: 2,
    stepNumber: 1,
    controller,
    abortBeforeMessages: true,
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
  await runStep({ handlers }, session, { turn: 3, stepNumber: 1 })
  assert.equal(plugin.__historyState().mode, 'messages', '后续轮次仍走新路')
  assert.equal(plugin.__historyState().reason, 'injected')
  assert.equal(live(session).length, 1, '下一轮把块补回来')
  assertNoOutOfStepDeveloper(session)

  // Round 4: cancel lands before the retirement microtask (Esc right after
  // step/start): retirement is skipped with a warning, the mode stays new.
  const lateController = new AbortController()
  const lateDecision = await preStep({ handlers }, session, { turn: 4, stepNumber: 1, controller: lateController })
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
  const { root, tools, handlers, warns } = await boot({}, { historys: { enabled: true } }, plugin)
  const session = fakeSession('session-abort-after', root)
  await call(tools, session, 'history_add', { text: '第一轮', time: '09:25:00' })
  await runStep({ handlers }, session, { turn: 1, stepNumber: 1 })
  const firstSeq = live(session)[0].seq

  await call(tools, session, 'history_add', { text: '第二轮', time: '09:26:00' })
  const controller = new AbortController()
  await runStep({ handlers }, session, {
    turn: 2,
    stepNumber: 1,
    controller,
    abortAfterMessages: true,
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
  await runStep({ handlers }, session, { turn: 3, stepNumber: 1 })
  assert.equal(plugin.__historyState().reason, 'injected', '下一轮仍是新路')
  assert.equal(live(session).length, 1)
  assertNoOutOfStepDeveloper(session)
  await rm(root, { recursive: true, force: true })
  ok('F3：注入已准入后再被取消 → 不降级、表面仍恰 1 块、下一轮照常')
}

/* ------- 22. F3: the host writes system/message inside the same step ------- */

{
  const { root, tools, handlers } = await boot({}, { historys: { enabled: true } })
  // Fresh session: no protected head yet (surface empty).
  const session = fakeSession('session-in-step-system', root, { systemHead: false })
  await call(tools, session, 'history_add', { text: '同步系统头用例', time: '09:28:00' })
  const decision = await runStep({ handlers }, session, {
    turn: 1,
    stepNumber: 1,
    inStepSystem: true,
  })
  assert.equal(injected(decision).length, 1, '空表面时照常注入（F4 的 headOk 放行）')
  const surface = surfaceEvents(session)
  assert.equal(surface[0].type, 'system/message', '宿主先写 system/message，它仍是表面首节点')
  assert.equal(surface[1].data.source.kind, SOURCE.kind, '注入紧随系统提示之后')
  assert.equal(textOf(surface[1]), textOf(injected(decision)[0]))
  assert.equal(live(session).length, 1)
  assert.equal(__historyState().reason, 'injected')
  assertNoOutOfStepDeveloper(session)
  await rm(root, { recursive: true, force: true })
  ok('F3：同一步内宿主随后写 system/message（表面为空起步）→ 注入仍合法且排在其后')
}

/* --------------- 23. F4: residual protected-head guard on the new path ---- */

{
  const { root, tools, handlers } = await boot({}, { historys: { enabled: true } })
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

  const decision = await runStep({ handlers }, session, { turn: 1, stepNumber: 1 })
  assert.deepEqual(decision, { kind: 'enter', messages: [] }, '首节点不是 system/message：不注入（F4）')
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

console.log('\n' + passed.length + ' session-inject probes passed')
