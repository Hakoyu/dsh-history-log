/**
 * Fix verification: secret guard, truncation view, symlink escape, read-failure
 * handling, rebuild race, subagent access.
 *
 *   node test/probe-fixes.mjs
 *
 * Uses throwaway workspaces and a fake host; nothing outside the temp dirs
 * is touched.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { withHostLocale } from './support/locale.mjs'

function fakeHost(root) {
  const tools = new Map()
  const handlers = []
  const sessions = new Map()
  // 可变的服务对象：测试里可以替换 get 来模拟宿主抛错。
  const sessionsService = { get: (id) => sessions.get(id) ?? null }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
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
    on(name, handler, options) {
      handlers.push({ name, handler, options })
      return () => {}
    },
    get(name) {
      if (name === 'sessions') return sessionsService
      return null
    },
  }
  return { ctx, tools, handlers, sessions, sessionsService }
}

const exec = { agent: { id: 'agent-probe', session: 'session-probe' } }

async function boot(config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'history-probe-'))
  const host = fakeHost(root)
  withHostLocale(host.ctx, 'zh')
  apply(host.ctx, { timezone: 'Asia/Shanghai', timeFormat: 'HH:MM:SS', ...config })
  return { root, ...host }
}

async function call(tools, name, args) {
  return tools.get(name).execute(args, exec)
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

const passed = []
function ok(label) {
  passed.push(label)
  console.log(`ok  ${label}`)
}

/* -------------------------------------------------------- 秘密串守卫（guard） */
{
  const { root, tools } = await boot()
  const noisy = [
    '订单号 1234567890123456 已发货',
    'snowflake 1234567890123456789 已入库',
    '追踪号 202601020304050607 已提交',
  ]
  for (const text of noisy) {
    const value = await call(tools, 'history_add', { text })
    assert.equal(value.ok, true, `${text} 不应被 guard 拒绝：${JSON.stringify(value)}`)
  }
  const secrets = [
    '身份证 11010519491231002X',
    '卡号 6222021234567890',
    '110105194912310021',
  ]
  for (const text of secrets) {
    const value = await call(tools, 'history_add', { text })
    assert.equal(value.ok, false, `${text} 应被 guard 拒绝`)
  }
  await rm(root, { recursive: true, force: true })
  ok('H2 guard 只拦带标签/结构合法的身份证与卡号，放行订单号与 snowflake')
}

/* ------------------------------------------------------------- 截断视图 / 多日 tail */
{
  const { root, tools } = await boot({ readEntries: 20, recentEntries: 10 })
  for (let index = 1; index <= 25; index += 1) {
    await call(tools, 'history_add', { text: `第 ${index} 条记录` })
  }
  const view = await call(tools, 'history_read', {})
  assert.equal(view.mode, 'recent')
  assert.equal(view.total, 25, 'total 应报告全部条数')
  assert.equal(view.entries, 20, '应只显示 readEntries 条')
  assert.equal(view.truncated, true, 'truncated 标志缺失')
  assert.match(view.content, /（今天）/, '今天的标题被吞掉了')
  assert.equal(view.content.split('\n').filter((line) => line.startsWith('## ')).length, 1)

  const painted = tools.get('history_read').output.render({}, view)
  assert.match(painted[0].text, /只显示最近 20 条/)

  const tiny = await call(tools, 'history_read', { tail: 1 })
  assert.equal(tiny.entries, 1, 'tail 在多日视图里应生效')
  assert.equal(tiny.truncated, true)
  await rm(root, { recursive: true, force: true })
  ok('H1 截断保留日期标题与「（今天）」，M4 tail 在多日视图生效')
}

/* ------------------------------------------------------------------- 软链逃逸 */
{
  const { root, tools } = await boot()
  const outside = await mkdtemp(join(tmpdir(), 'history-outside-'))
  try {
    await symlink(outside, join(root, '.historylogs'), 'junction')
    const value = await call(tools, 'history_add', { text: '试图写到工作区之外' })
    assert.equal(value.ok, false, '软链指向外部目录时应拒绝写入')
    assert.match(value.error.message, /必须在工作区内/)
    let leaked = true
    try {
      await stat(join(outside, `${todayInShanghai()}.md`))
    } catch {
      leaked = false
    }
    assert.equal(leaked, false, '不应在外部目录落盘')
  } finally {
    await rm(outside, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
  ok('H3 junction 指向外部目录时拒绝写入，且不在外部落盘')
}

/* --------------------------------------------------------------- 读失败不覆盖 */
{
  const { root, tools } = await boot()
  const date = todayInShanghai()
  const dir = join(root, '.historylogs')
  const file = join(dir, `${date}.md`)
  await mkdir(file, { recursive: true }) // EISDIR: 读会失败但不是"文件不存在"
  const value = await call(tools, 'history_add', { text: '不应把目录当成缺失文件' })
  assert.equal(value.ok, false, '读失败时应报错而不是覆盖写标题')
  assert.equal((await stat(file)).isDirectory(), true, '目录必须保持原样')
  await rm(root, { recursive: true, force: true })
  ok('M2 读失败（EISDIR）时报错且不覆盖，不再把任意异常当 ENOENT')
}

/* --------------------------------------------------------- 重建竞态 + 列表 */
{
  const { root, tools } = await boot()
  const first = await call(tools, 'history_add', { text: '重建用例的摘要' })
  assert.equal(first.ok, true)
  assert.equal(first.created, true, '首次写入应建文件并写标题行')

  await unlink(join(root, '.historylogs', `${todayInShanghai()}.md`))
  const second = await call(tools, 'history_add', { text: '重建用例的摘要' })
  assert.equal(second.ok, true)
  assert.equal(second.created, true, '文件已删除时重建应写标题行')
  const content = await readFile(join(root, '.historylogs', `${todayInShanghai()}.md`), 'utf8')
  assert.match(content, /重建用例的摘要/)

  const list = await call(tools, 'history_list', {})
  const paintedList = tools.get('history_list').output.render({}, list)
  assert.match(paintedList[0].text, /改于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}/, 'M5 应渲染修改时间')
  await rm(root, { recursive: true, force: true })
  ok('M1 删除文件后重建写标题行且不吞已删文件，M5 列表渲染修改时间')
}

/* --------------------------------------------------------------------- 子代理 */
{
  // 注入走 agent/pre-step：子代理判定只能通过会话表面观察。
  const { root, tools, handlers } = await boot({ historiesInjection: { enabled: true } })
  await call(tools, 'history_add', { text: 'M3 子代理判定用例' })
  const entry = handlers.find((candidate) => candidate.name === 'agent/pre-step')
  assert.ok(entry, '启用后应注册 agent/pre-step 监听')
  assert.equal(entry.options?.global, true, '监听必须是全局的')

  /** A minimal session surface: append + eventAt, like the host's Session. */
  const fakeSession = (options = {}) => {
    const events = []
    const nodes = []
    // The host's protected `system/message` head, required before an injection.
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
      id: options.id ?? 'session-m3',
      header: { cwd: root, ...(options.delegationDepth ? { delegationDepth: options.delegationDepth } : {}) },
      ...(options.subagentDepth === undefined ? {} : { options: { subagentDepth: options.subagentDepth } }),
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
          nodes.splice(startIdx, endIdx - startIdx + 1, seq)
        }
        const event = { type, seq, time: Date.now(), data, ...opts }
        events.push(event)
        return event
      },
    }
  }

  /**
   * 按真实宿主顺序跑一步 pre-step（输入先 claim），返回本插件追加的消息
   * （从 decision.messages 读；兜底通道另看 session 表面）。
   */
  let inputCounter = 0
  const injectOnce = async (session) => {
    const claimed = typeof session.append === 'function'
      ? [{
        id: 'input-' + (++inputCounter),
        role: 'user',
        content: [{ type: 'text', text: '本轮用户输入' }],
        source: { kind: 'user' },
      }]
      : []
    const controller = new AbortController()
    const decision = await entry.handler(
      {
        turn: 1,
        step: 1,
        messages: claimed,
        signal: controller.signal,
        agent: {
          id: 'agent-probe',
          session,
          ...(session?.options === undefined ? {} : { options: session.options }),
        },
      },
      async () => ({ kind: 'enter', messages: [...claimed] }),
    )
    const fromDecision = (decision?.messages ?? []).filter(
      (message) => message?.source?.kind === 'dsh-history-log' && message?.source?.form === 'recall',
    )
    if (fromDecision.length > 0) return fromDecision
    return session.surface.nodes
      .map((seq) => session.eventAt(seq))
      .filter((message) => message?.type === 'user/message'
        && message.data?.source?.kind === 'dsh-history-log'
        && message.data?.source?.form === 'recall')
  }

  const main = await injectOnce(fakeSession({ header: { cwd: root } }))
  assert.equal(main.length, 1, '主代理应收到 <historylogs> 注入')
  const mainText = main[0].content.map((part) => part.text ?? '').join('')
  assert.match(mainText, /<historylogs>/, '注入文本应带块标签')

  const child = await injectOnce(fakeSession({ delegationDepth: 1 }))
  assert.equal(child.length, 0, 'delegationDepth:1 的子代理必须屏蔽')

  const background = await injectOnce(fakeSession({ subagentDepth: 2 }))
  assert.equal(background.length, 0, 'options.subagentDepth:2 的后台代理必须屏蔽')

  // 没有 surface/append 的会话：不注入，也不抛错。
  const broken = { id: 'session-m3', header: { cwd: root } }
  const controller = new AbortController()
  const decision = await entry.handler(
    { turn: 1, step: 1, messages: [], signal: controller.signal, agent: { id: 'agent-probe', session: broken } },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.deepEqual(decision, { kind: 'enter', messages: [] }, '不可写会话也必须把决策原样返回')

  await rm(root, { recursive: true, force: true })
  ok('M3 子代理判定：delegationDepth>0 与 subagentDepth>0 都屏蔽，主代理照常注入')
}

console.log(`\n${passed.length} fix probes passed`)
