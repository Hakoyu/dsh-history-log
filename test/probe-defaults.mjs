/**
 * Probes for the current defaults:
 *
 *   1. `historiesInjection` 配置文档只有 enabled/entries/days/maxChars 四个键。
 *   2. `agent/pre-step` 监听始终注册（关闭注入时只诊断、不写事件），但没有
 *      `llm/stream` 监听。
 *   3. `readEntries` defaults to 30.
 *   4. A day whose entries were cut by the tail budget carries
 *      `...(还有 n 条历史)` right under its date heading.
 *
 *   node test/probe-defaults.mjs
 *
 * Throwaway workspaces, fake host; nothing outside the temp dirs is touched.
 * `DSH_HOME` 指向空临时目录，保证测试不读本机的 profile 状态。
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { withHostLocale } from './support/locale.mjs'

const OPEN = '<historylogs>'
const CLOSE = '</historylogs>'
const HOST = '127.0.0.1:43129'

// 隔离 DSH_HOME：测试期间指向空目录，避免读到本机 profile 状态，结束恢复。
const DSH_HOME = await mkdtemp(join(tmpdir(), 'history-defaults-home-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = DSH_HOME

function fakeHost(root) {
  const tools = new Map()
  const handlers = []
  const routes = []
  const warns = []
  const pending = []
  const session = { id: 'session-defaults', header: { cwd: root } }
  const services = {
    sessions: { get: (id) => (id === session.id ? session : null) },
    webServer: {
      register(definition) {
        routes.push(definition)
        return () => {
          const index = routes.indexOf(definition)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    },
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
    get: (serviceName) => services[serviceName],
    on(name, handler, opts) {
      const entry = { name, handler, options: opts }
      handlers.push(entry)
      return () => {
        const index = handlers.indexOf(entry)
        if (index >= 0) handlers.splice(index, 1)
      }
    },
    inject(names, callback) {
      if (names.every((serviceName) => services[serviceName] !== undefined)) {
        const resolved = {}
        for (const serviceName of names) resolved[serviceName] = services[serviceName]
        callback(resolved)
      } else {
        pending.push({ names, callback })
      }
      return { dispose() {} }
    },
  }
  return { ctx, tools, handlers, routes, warns, pending }
}

async function boot(config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'history-defaults-'))
  const host = fakeHost(root)
  withHostLocale(host.ctx, 'zh')
  apply(host.ctx, { timezone: 'Asia/Shanghai', timeFormat: 'HH:MM:SS', ...config })
  return { root, ...host }
}

const exec = { agent: { id: 'agent-defaults', session: 'session-defaults' } }
const call = (tools, name, args = {}) => tools.get(name).execute(args, exec)

/** A session stand-in: surface nodes + append, as `agent/pre-step` uses it. */
function fakeSession(root, options = {}) {
  const events = []
  const nodes = []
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
  return {
    id: options.id ?? 'session-defaults',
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

/** 真实宿主顺序：输入先 claim（payload.messages），step/start 之后才落盘。 */
let inputCounter = 0
function claimInput(kind = 'user') {
  inputCounter += 1
  return {
    id: 'input-' + inputCounter,
    role: 'user',
    content: [{ type: 'text', text: '本轮用户输入' }],
    source: { kind },
  }
}

/**
 * 按真实宿主顺序跑一次 `agent/pre-step`，返回块文本（或 ''）。
 * 输入只在 payload.messages（claimed）里，decision.messages 先带 claimed 输入、
 * 插件块追加在后。
 */
async function inject(host) {
  const entry = host.handlers.find((handler) => handler.name === 'agent/pre-step')
  if (entry === undefined) return ''
  const session = fakeSession(host.root)
  const claimed = [claimInput()]
  const controller = new AbortController()
  const decision = await entry.handler(
    {
      turn: 1,
      step: 1,
      messages: claimed,
      signal: controller.signal,
      agent: {
        id: 'agent-defaults',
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

/** 剥掉 `<historylogs>` 包装，得到与 history_read 同形的正文。 */
function inner(text) {
  const start = text.indexOf(OPEN)
  const end = text.lastIndexOf(CLOSE)
  if (start < 0 || end <= start) return ''
  return text.slice(start + OPEN.length, end).replace(/^\n/, '').replace(/\n$/, '')
}

function makeRequest() {
  return {
    method: 'GET',
    url: '/history-log/api',
    headers: { host: HOST },
    async *[Symbol.asyncIterator]() {},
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

/** Write `count` entries into `<root>/.historylogs/<date>.md`, oldest first. */
async function seed(root, date, count) {
  const lines = ['# ' + date, '']
  for (let index = 0; index < count; index += 1) {
    const minute = String(10 + Math.floor(index / 60)).padStart(2, '0')
    const second = String(index % 60).padStart(2, '0')
    lines.push(`[${minute}:${second}:00] 第 ${index + 1} 条`)
  }
  await mkdir(join(root, '.historylogs'), { recursive: true })
  await writeFile(join(root, '.historylogs', `${date}.md`), `${lines.join('\n')}\n`, 'utf8')
}

function todayInShanghai() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date())
}

function ok(message) {
  console.log(`ok  ${message}`)
}

/* ------------------------- 1. 文档默认值：historiesInjection 只有四键，默认值就位 */
{
  const { root, tools, routes } = await boot({})
  assert.equal(routes.length, 1, '配置端点应注册')
  const response = makeResponse()
  await routes[0].handler(makeRequest(), response)
  assert.equal(response.statusCode, 200, response.raw)
  const document = response.json

  assert.deepEqual(
    Object.keys(document.historiesInjection).sort(),
    ['days', 'enabled', 'entries', 'maxChars'],
    'historiesInjection 文档只剩 4 个键',
  )
  for (const removed of ['order', 'side', 'header', 'tail']) {
    assert.equal(removed in document.historiesInjection, false, `${removed} 已从文档移除`)
  }
  assert.equal('policy' in document, false, 'policy 已整体删除')
  assert.equal(document.historiesInjection.enabled, true, '0.7.1 起默认开启注入')
  assert.equal(document.historiesInjection.entries, 10)
  assert.equal(document.historiesInjection.days, 7)
  assert.equal(document.historiesInjection.maxChars, 4000)
  // GET 同时给出扁平文档与 settings 副本，二者同源。
  assert.equal(document.ok, true)
  assert.equal(document.settings.historiesInjection.entries, 10)

  const today = todayInShanghai()
  await seed(root, today, 40)
  const read = await call(tools, 'history_read')
  assert.equal(read.ok, true)
  assert.equal(read.tail, 30, 'readEntries 默认应为 30')
  assert.equal(read.entries, 30, '默认应返回 30 条')
  assert.equal(read.total, 40)
  const painted = tools.get('history_read').output.render({}, read)
  const text = painted[0].text
  assert.ok(text.includes('只显示最近 30 条'), text.slice(0, 160))
  assert.ok(read.content.includes('...(还有 10 条历史)'), read.content.slice(0, 400))
  await rm(root, { recursive: true, force: true })
  ok('配置文档：historiesInjection 四键、无 order/side/header/tail/policy；readEntries=30')
}

/* ------------------------------ 2. 监听注册：默认开、显式配置后也只挂一个 */
{
  const off = await boot({})
  assert.deepEqual(
    [...off.tools.keys()].sort(),
    ['history_add', 'history_list', 'history_read', 'history_search', 'history_status'],
    '默认仍注册五个工具',
  )
  assert.deepEqual(off.handlers.map((entry) => entry.name), ['agent/pre-step', 'session/event', 'settings/document-updated', 'app-boot/config-reload'],
    '默认配置也挂 pre-step + session/event（注入与退休）+ 宿主语言跟随监听')
  assert.equal(off.handlers[0].options?.global, true, '必须 global')
  assert.equal(off.handlers[1].options?.global, true, '必须 global')
  assert.deepEqual(off.warns, [], `默认配置不该有 warning：${off.warns.join(' | ')}`)
  await rm(off.root, { recursive: true, force: true })

  const on = await boot({ historiesInjection: { enabled: true } })
  assert.deepEqual(on.handlers.map((entry) => entry.name), ['agent/pre-step', 'session/event', 'settings/document-updated', 'app-boot/config-reload'],
    '开启后仍是这四个监听（注入/退休 + 语言跟随）')
  assert.equal(on.handlers[0].options?.global, true, '必须 global')
  assert.equal(on.handlers[1].options?.global, true, '必须 global')
  assert.equal(on.handlers.some((handler) => handler.name === 'llm/stream'), false, '没有 llm/stream 监听')
  await rm(on.root, { recursive: true, force: true })
  ok('默认开启也挂 global pre-step + session/event；显式 enabled:true 只有这两个，且没有 llm/stream')
}

/* ------------------------- 3. 只有被截断的那一天才会出现「还有 n 条历史」 */
{
  const host = await boot({
    readEntries: 20,
    historiesInjection: { enabled: true, entries: 20, days: 7 },
  })
  const { root, tools } = host
  const today = todayInShanghai()
  const yesterday = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(Date.now() - 24 * 60 * 60 * 1000))
  await seed(root, yesterday, 3)
  await seed(root, today, 25)

  const read = await call(tools, 'history_read', { tail: 20 })
  const lines = read.content.split('\n')
  const todayHeading = lines.findIndex((line) => line.includes(today))
  assert.ok(todayHeading >= 0, lines.join('\n').slice(0, 200))
  assert.equal(lines[todayHeading + 1], '...(还有 5 条历史)', lines.slice(todayHeading, todayHeading + 3).join(' | '))

  // 昨天整天的条目都被预算挤掉、标题保留：不该写「无」，要写缺了多少条。
  const yesterdayHeading = lines.findIndex((line) => line.includes(yesterday))
  if (yesterdayHeading >= 0) {
    assert.equal(lines[yesterdayHeading + 1], '...(还有 3 条历史)')
  }

  // 自动注入段落与 history_read 共用渲染，逐字一致（去掉头尾与标签后）。
  const body = inner(await inject(host))
  assert.ok(body.includes('...(还有 5 条历史)'), body.slice(0, 300))
  await rm(root, { recursive: true, force: true })
  ok('被截断的日期标题下出现「...(还有 n 条历史)」，自动注入同形')
}

/* ------------- 4. 写入不截断；截断只发生在读取，full:true 拿全文 ---------- */
{
  const host = await boot({ maxChars: 100, historiesInjection: { enabled: true, entries: 10 } })
  const { root, tools } = host
  const long = `${'甲'.repeat(100)}${'乙'.repeat(50)}`
  const added = await call(tools, 'history_add', { text: long })
  assert.equal(added.ok, true)
  assert.equal(added.truncated, false, 'history_add 不得报告截断')
  assert.equal(added.line, `[${added.time}] ${long}`, '写入必须是完整原文')

  const clipped = await call(tools, 'history_read')
  assert.ok(clipped.content.includes('...(剩余 50 字)'), clipped.content.slice(0, 160))
  assert.ok(!clipped.content.includes('乙'), '超出 maxChars 的正文不应出现在默认视图里')

  const full = await call(tools, 'history_read', { full: true })
  assert.ok(full.content.includes(long), 'full:true 必须返回完整正文')
  assert.ok(!full.content.includes('剩余'), 'full:true 不该出现截断标注')

  // 自动注入沿用默认（截断）视图，免得一段长记录撑爆提示词预算。
  const body = inner(await inject(host))
  assert.ok(body.includes('...(剩余 50 字)'), body.slice(0, 240))
  assert.ok(!body.includes('乙'), '注入同样是截断视图')
  await rm(root, { recursive: true, force: true })
  ok('写入完整、读取截断 “…(剩余 n 字)”、full:true 全文、注入走截断视图')
}

await rm(DSH_HOME, { recursive: true, force: true })
if (previousHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = previousHome

console.log('\n4 defaults probes passed')
