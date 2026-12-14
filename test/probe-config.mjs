/**
 * Probes for config tolerance, workspace validation and optional-service wiring.
 *
 *   node test/probe-config.mjs
 *
 * The fake host mirrors cordis semantics: `ctx.inject(services, callback)` only
 * runs its callback once every named service exists, and `deliver()` provides a
 * service later, the way a host starts plugins in order.
 *
 * `<historylogs>` 不经过 `systemPrompt`，头尾也不可配：本文件顺带守住「宿主即便还
 * 提供 systemPrompt，本插件也一次都不碰它」，以及配置端点读写
 * `historiesInjection.enabled/entries/days/maxChars`。
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { withHostLocale } from './support/locale.mjs'

const HOST = '127.0.0.1:43129'

// 隔离 DSH_HOME：测试期间指向空目录，避免读到本机 profile 状态，结束恢复。
const DSH_HOME = await mkdtemp(join(tmpdir(), 'history-config-home-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = DSH_HOME

function fakeHost(root, options = {}) {
  const tools = new Map()
  const handlers = []
  const routes = []
  const contexts = []
  const sections = []
  const warns = []
  const pending = []
  const session = { id: 'session-config', header: { cwd: root } }
  const services = {
    ...(options.services ?? {}),
    sessions: { get: (id) => (id === session.id ? session : null) },
  }
  if (options.webServer !== false) {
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
    logger: {
      info() {},
      warn: (message) => warns.push(String(message)),
      error() {},
    },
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
    on(name, handler, opts) {
      const entry = { name, handler, options: opts }
      handlers.push(entry)
      return () => {
        const index = handlers.indexOf(entry)
        if (index >= 0) handlers.splice(index, 1)
      }
    },
  }
  // 宿主仍提供 systemPrompt 时也一次都不碰：这里只记账，断言始终为空。
  if (options.systemPrompt !== false) {
    ctx.systemPrompt = {
      context(definition) {
        contexts.push(definition)
        return () => {}
      },
      section(definition) {
        sections.push(definition)
        return () => {}
      },
    }
  }
  if (options.inject === 'throw') {
    ctx.inject = () => {
      throw new Error('unsupported inject signature')
    }
  } else if (options.inject !== false) {
    ctx.inject = (names, callback) => {
      const ready = names.every((name) => services[name] !== undefined)
      if (ready && options.inject !== 'defer') {
        const resolved = {}
        for (const name of names) resolved[name] = services[name]
        callback(resolved)
      } else {
        pending.push({ names, callback })
      }
      return { dispose() {} }
    }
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
  return { ctx, tools, handlers, routes, contexts, sections, warns, pending, deliver, services }
}

const exec = { agent: { id: 'agent-config', session: 'session-config' } }
const TOOLS = ['history_add', 'history_read', 'history_list', 'history_status', 'history_search']

async function boot(options = {}, config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'history-config-'))
  const host = fakeHost(root, options)
  withHostLocale(host.ctx, options.locale ?? 'zh')
  apply(host.ctx, config)
  return { root, ...host }
}

async function call(tools, name, args = {}) {
  return tools.get(name).execute(args, exec)
}

const passed = []
function ok(label) {
  passed.push(label)
  console.log(`ok  ${label}`)
}

/* ------------------------------------------------ 非法 timezone / 格式 */
{
  const { root, tools, warns } = await boot({}, { timezone: 'Mars/Olympus' })
  assert.deepEqual([...tools.keys()].sort(), [...TOOLS].sort(), `五个工具仍应注册：${[...tools.keys()]}`)
  assert.equal(warns.filter((line) => line.includes('时区无效')).length, 1, warns.join(' | '))

  const status = await call(tools, 'history_status')
  assert.equal(status.ok, true, JSON.stringify(status))
  assert.notEqual(status.timezone, 'Mars/Olympus')
  assert.match(status.timezone, /^[A-Za-z_]+(\/[A-Za-z_+-]+)+$/, `应回退到 IANA 时区：${status.timezone}`)

  const added = await call(tools, 'history_add', { text: '时区非法也要能写' })
  assert.equal(added.ok, true, JSON.stringify(added))
  const content = await readFile(added.path, 'utf8')
  assert.match(content, /^# \d{4}-\d{2}-\d{2}\n\n\[\d{2}:\d{2}:\d{2}\] 时区非法也要能写\n$/)
  await rm(root, { recursive: true, force: true })
  ok(`M6 非法 timezone 回退系统时区并 warn（${status.timezone}），五个工具照常工作`)
}

{
  const { root, tools, warns } = await boot({}, { timeFormat: 'HH:MM:SS:SS' })
  assert.deepEqual([...tools.keys()].sort(), [...TOOLS].sort())
  assert.equal(warns.filter((line) => line.includes('timeFormat 无效')).length, 1, warns.join(' | '))
  const added = await call(tools, 'history_add', { text: '格式非法回退', time: '08:05:30' })
  assert.equal(added.ok, true, JSON.stringify(added))
  assert.match(added.line, /^\[08:05:30\] 格式非法回退$/, `应回退 HH:MM:SS：${added.line}`)
  await rm(root, { recursive: true, force: true })

  const onlyHour = await boot({}, { timeFormat: 'HH' })
  assert.deepEqual([...onlyHour.tools.keys()].sort(), [...TOOLS].sort())
  assert.equal(onlyHour.warns.filter((line) => line.includes('timeFormat 无效')).length, 1)
  await rm(onlyHour.root, { recursive: true, force: true })
  ok('M6 非法 timeFormat（HH:MM:SS:SS / HH）回退 HH:MM:SS 并 warn，不阻塞注册')
}

{
  const { root, warns } = await boot({}, { timezone: 'Asia/Tokyo', timeFormat: 'HH:mm' })
  assert.deepEqual(warns, [], `合法配置不该有 warning：${warns.join(' | ')}`)
  await rm(root, { recursive: true, force: true })
  ok('M6 合法配置零 warning（回退分支不会误触发）')
}

/* ---------------------------------------------------------------- 工作区 */
{
  // 配置指向不存在的目录（相对会话根）：五个工具一致 EWORKSPACE，且不建目录。
  const missingHost = await boot({}, { workspace: 'no-such-dir' })
  const missing = join(missingHost.root, 'no-such-dir')
  for (const name of TOOLS) {
    const value = await call(missingHost.tools, name, name === 'history_add' ? { text: '工作区不存在' } : {})
    assert.equal(value.ok, false, `${name} 应拒绝不存在的配置 workspace：${JSON.stringify(value)}`)
    assert.equal(value.code, 'EWORKSPACE', `${name} code 应为 EWORKSPACE：${JSON.stringify(value)}`)
    assert.match(value.error.message, /配置的工作区不存在/)
    const painted = missingHost.tools.get(name).output.render({}, value)[0].text
    assert.match(painted, new RegExp(`^${name} 失败（EWORKSPACE）：`), painted)
  }
  await assert.rejects(stat(join(missing, '.historylogs')), '拒绝时不能在错路径上建目录')
  await rm(missingHost.root, { recursive: true, force: true })

  // 配置指向一个普通文件
  const fileHost = await boot({}, { workspace: 'a-file' })
  await writeFile(join(fileHost.root, 'a-file'), 'x', 'utf8')
  const asFileValue = await call(fileHost.tools, 'history_add', { text: '工作区是文件' })
  assert.equal(asFileValue.ok, false)
  assert.equal(asFileValue.code, 'EWORKSPACE')
  assert.match(asFileValue.error.message, /不是目录/)
  await rm(fileHost.root, { recursive: true, force: true })

  // 配置为绝对路径且目录存在：照常写入
  const goodRoot = await mkdtemp(join(tmpdir(), 'history-config-good-'))
  const goodHost = fakeHost(goodRoot)
  const good = join(goodRoot, 'good')
  await mkdir(good, { recursive: true })
  withHostLocale(goodHost.ctx, 'zh')
  apply(goodHost.ctx, { workspace: good })
  const accepted = await call(goodHost.tools, 'history_add', { text: '工作区合法' })
  assert.equal(accepted.ok, true, JSON.stringify(accepted))
  assert.equal(accepted.workspace, good)
  await rm(goodRoot, { recursive: true, force: true })
  ok('M7 配置 workspace 不存在/是文件时五工具一致 EWORKSPACE 且不建目录；绝对路径配置照常写')
}

/* --------------------------- 只依赖 tools/workingDirectory 与可选 webServer */
{
  // 既没有 systemPrompt 也没有 ctx.inject：工具与监听照常，不炸、不 warn。
  const { root, tools, handlers, routes, contexts, sections, warns } = await boot(
    { systemPrompt: false, inject: false },
    { historiesInjection: { enabled: true } },
  )
  assert.deepEqual([...tools.keys()].sort(), [...TOOLS].sort(), '无 systemPrompt/inject 时五个工具仍要注册')
  assert.equal(handlers.filter((entry) => entry.name === 'agent/pre-step').length, 1,
    'agent/pre-step 监听不依赖 ctx.inject')
  assert.equal(handlers.filter((entry) => entry.name === 'session/event').length, 1,
    'session/event 监听也不依赖 ctx.inject')
  assert.equal(routes.length, 0, '没有 ctx.inject 就注册不了端点')
  assert.equal(contexts.length, 0)
  assert.equal(sections.length, 0)
  assert.ok(!warns.some((line) => line.includes('ctx.inject 不可用')), warns.join(' | '))
  const added = await call(tools, 'history_add', { text: '没有 systemPrompt 也能写' })
  assert.equal(added.ok, true, JSON.stringify(added))
  await rm(root, { recursive: true, force: true })
  ok('M8 无 systemPrompt / 无 ctx.inject：五个工具与 agent/pre-step 照常，端点静默缺席且不报错')
}

{
  // 宿主仍提供 systemPrompt：一次都不碰（context 与 section 都是空的）。
  const { root, tools, contexts, sections, handlers } = await boot({}, { historiesInjection: { enabled: true } })
  assert.deepEqual([...tools.keys()].sort(), [...TOOLS].sort())
  assert.equal(handlers.filter((entry) => entry.name === 'agent/pre-step').length, 1)
  assert.equal(contexts.length, 0, 'policy 已删除：不得再 systemPrompt.context')
  assert.equal(sections.length, 0, '<historylogs> 不再走 systemPrompt.section')
  await rm(root, { recursive: true, force: true })
  ok('M8 宿主提供 systemPrompt 时也不再使用（policy 与 section 均为零）')
}

{
  // webServer 延迟就绪：只挂一个可选依赖，就绪后补注册路由。
  const { root, tools, handlers, routes, pending, deliver } = await boot({ inject: 'defer' }, { historiesInjection: { enabled: true } })
  assert.deepEqual([...tools.keys()].sort(), [...TOOLS].sort())
  assert.equal(handlers.filter((entry) => entry.name === 'agent/pre-step').length, 1,
    'agent/pre-step 立即注册，不等服务')
  assert.equal(routes.length, 0)
  assert.equal(pending.length, 1, 'defer 时只剩 webServer 一个挂起回调')
  assert.deepEqual(pending[0].names, ['webServer'])
  deliver('webServer', {
    register(definition) {
      routes.push(definition)
      return () => {}
    },
  })
  assert.equal(pending.length, 0, 'webServer 就绪后回调应全部消化')
  assert.equal(routes.length, 1, '服务延迟就绪后应补注册配置端点')
  assert.equal(routes[0].path, '/history-log/api')
  await rm(root, { recursive: true, force: true })
  ok('M8 webServer 延迟就绪（defer）：挂起一个回调，就绪后补注册 /history-log/api')
}

{
  // ctx.inject 签名不兼容：warn 一次，工具与监听照常。
  const { root, tools, handlers, warns } = await boot({ inject: 'throw' }, { historiesInjection: { enabled: true } })
  assert.deepEqual([...tools.keys()].sort(), [...TOOLS].sort(), 'inject 抛错也要注册工具')
  assert.equal(handlers.filter((entry) => entry.name === 'agent/pre-step').length, 1,
    'inject 抛错不影响 agent/pre-step')
  assert.ok(warns.some((line) => line.includes('ctx.inject')), warns.join(' | '))
  assert.ok(warns.some((line) => line.includes('/history-log/api')), warns.join(' | '))
  await rm(root, { recursive: true, force: true })
  ok('M8 ctx.inject 签名不兼容：warn（含 ctx.inject 与端点路径）后继续，工具与 pre-step 监听不受影响')
}

/* --------------------- 端点：读写 historiesInjection 四键，旧键拒绝，policy 静默忽略 */

function makeRequest({ method = 'GET', headers = {}, body = '' } = {}) {
  const chunks = body === '' ? [] : [Buffer.from(body, 'utf8')]
  return {
    method,
    url: '/history-log/api',
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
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

function fakeEditor(config = {}) {
  const entry = { options: { id: 'history-log', name: '@local/dsh-history-log', config: { ...config } } }
  return {
    entry,
    entries: () => [entry],
    async edit(target, change) {
      const next = change(structuredClone(target.options.config ?? {}), {})
      target.options.config = next
      return next
    },
  }
}

{
  const editor = fakeEditor({
    dir: '.historylogs',
    historiesInjection: { enabled: true },
    historys: { enabled: false, entries: 4 },
  })
  const { root, routes } = await boot({ services: { configEditor: editor } }, {})
  assert.equal(routes.length, 1, '默认应注册配置端点')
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
  assert.deepEqual(post.json.historiesInjection, { enabled: true, entries: 12, days: 5, maxChars: 2000 })
  assert.equal(editor.entry.options.config.historiesInjection.entries, 12, '应落到 profile patch')
  assert.equal('historys' in editor.entry.options.config, false, '写入新键时必须删除残留的旧键 historys')

  // F4：Host 头大写不能把同源 Origin 误判成跨来源。
  const upperHost = makeResponse()
  await route.handler(
    makeRequest({ headers: { host: 'LOCALHOST:43129', origin: 'http://localhost:43129' } }),
    upperHost,
  )
  assert.equal(upperHost.statusCode, 200, upperHost.raw)
  const upperCross = makeResponse()
  await route.handler(
    makeRequest({ headers: { host: 'LOCALHOST:43129', origin: 'http://evil.example' } }),
    upperCross,
  )
  assert.equal(upperCross.statusCode, 403, '大写 Host 下的跨来源仍要拒绝')

  const get = makeResponse()
  await route.handler(makeRequest({ headers: { host: HOST } }), get)
  assert.equal(get.statusCode, 200)
  assert.deepEqual(
    Object.keys(get.json.historiesInjection).sort(),
    ['days', 'enabled', 'entries', 'maxChars'],
    'historiesInjection 文档只剩四个键',
  )

  // strict POST refuses side/order/header/tail by name.
  for (const removed of ['side', 'order', 'header', 'tail']) {
    const bad = makeResponse()
    await route.handler(
      makeRequest({
        method: 'POST',
        headers: { host: HOST, 'content-type': 'application/json' },
        body: JSON.stringify({ historiesInjection: { [removed]: 1 } }),
      }),
      bad,
    )
    assert.equal(bad.statusCode, 400, `${removed} 应被拒绝：${bad.raw}`)
    assert.match(bad.json.error, /未知配置项/)
  }

  const badNumber = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ historiesInjection: { entries: 0 } }),
    }),
    badNumber,
  )
  assert.equal(badNumber.statusCode, 400, badNumber.raw)
  assert.match(badNumber.json.error, /entries/)

  const ignored = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ policy: { text: '旧的策略配置' }, dir: '.notes' }),
    }),
    ignored,
  )
  assert.equal(ignored.statusCode, 200, ignored.raw)
  assert.equal(ignored.json.dir, '.notes', '同一请求里的合法键照常写入')
  assert.equal('policy' in ignored.json, false, 'policy 静默忽略且不回显')
  await rm(root, { recursive: true, force: true })
  ok('端点：写 enabled/entries/days/maxChars 后 GET 读回；旧 side/order/header/tail 400；policy 静默忽略')
}

{
  // 没有 configEditor 时 GET 仍可用、POST 501（设置面板要能说清原因）。
  const { root, routes } = await boot({}, {})
  const get = makeResponse()
  await routes[0].handler(makeRequest({ headers: { host: HOST } }), get)
  assert.equal(get.statusCode, 200, get.raw)
  assert.equal(get.json.historiesInjection.enabled, true, '默认配置必须读回 enabled:true')
  assert.equal(get.json.historiesInjection.entries, 10, '无 configEditor 时用本进程 settings')
  assert.equal(get.json.historiesInjection.maxChars, 4000)

  const post = makeResponse()
  await routes[0].handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ dir: '.notes' }),
    }),
    post,
  )
  assert.equal(post.statusCode, 501, post.raw)
  assert.match(post.json.error, /configEditor/)
  await rm(root, { recursive: true, force: true })
  ok('端点：缺 configEditor 时 GET 照常、POST 501 并提示原因')
}

{
  // allowSubagents：GET 默认 false、POST 布尔值落盘并读回、非布尔 400 且不写。
  const editor = fakeEditor({ dir: '.historylogs' })
  const { root, routes } = await boot({ services: { configEditor: editor } }, {})
  assert.equal(routes.length, 1, '默认应注册配置端点')
  const route = routes[0]

  const get = makeResponse()
  await route.handler(makeRequest({ headers: { host: HOST } }), get)
  assert.equal(get.statusCode, 200, get.raw)
  assert.equal(get.json.allowSubagents, false, 'GET 必须带 allowSubagents，且默认 false')
  assert.equal(get.json.settings.allowSubagents, false, 'settings 副本同源')

  const saved = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ allowSubagents: true }),
    }),
    saved,
  )
  assert.equal(saved.statusCode, 200, saved.raw)
  assert.equal(saved.json.allowSubagents, true, 'POST true 后响应应回显 true')
  assert.equal(editor.entry.options.config.allowSubagents, true, '应落到 profile patch')
  const afterWrite = JSON.stringify(editor.entry.options.config)

  const badValues = ['yes', 'true', 1, null, []]
  for (const bad of badValues) {
    const refused = makeResponse()
    await route.handler(
      makeRequest({
        method: 'POST',
        headers: { host: HOST, 'content-type': 'application/json' },
        body: JSON.stringify({ allowSubagents: bad }),
      }),
      refused,
    )
    assert.equal(refused.statusCode, 400, `${JSON.stringify(bad)} 应 400：${refused.raw}`)
    assert.match(refused.json.error, /allowSubagents/, refused.raw)
    assert.equal(JSON.stringify(editor.entry.options.config), afterWrite, '400 不得写入 profile')
  }
  await rm(root, { recursive: true, force: true })
  ok('端点：allowSubagents 默认 false、POST true 落盘并读回；非布尔 5 种（"yes"/"true"/1/null/[]）一律 400 且不写')
}

{
  // 缺 configEditor：GET 照常带 allowSubagents:false、POST 501；yaml 写坏成 "true" 仍按禁用。
  const { root, routes } = await boot({}, {})
  const get = makeResponse()
  await routes[0].handler(makeRequest({ headers: { host: HOST } }), get)
  assert.equal(get.statusCode, 200, get.raw)
  assert.equal(get.json.allowSubagents, false, '无 configEditor 时用本进程 settings')

  const post = makeResponse()
  await routes[0].handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ allowSubagents: true }),
    }),
    post,
  )
  assert.equal(post.statusCode, 501, post.raw)
  assert.match(post.json.error, /configEditor/)
  await rm(root, { recursive: true, force: true })

  // 配置写坏（字符串 "true"）时 readConfig 只认严格 true：GET 仍是 false。
  const broken = await boot({}, { allowSubagents: 'true' })
  const brokenGet = makeResponse()
  await broken.routes[0].handler(makeRequest({ headers: { host: HOST } }), brokenGet)
  assert.equal(brokenGet.statusCode, 200, brokenGet.raw)
  assert.equal(brokenGet.json.allowSubagents, false, '字符串 "true" 必须按禁用处理')
  await rm(broken.root, { recursive: true, force: true })
  ok('端点：缺 configEditor 时 GET 带 allowSubagents:false、POST 501；yaml 写坏成字符串 "true" 仍读回 false')
}

{
  // probe-client.mjs 要靠宿主 app/node_modules 里的 React 才跑得起来；这里做同等
  // 目标的静态检查：新字段必须在「安全与访问」组里、布尔且 fallback:false，
  // label/hint 也都写进了 TEXT（中文字典即键）。
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const field = /id: 'allowSubagents',[\s\S]{0,400}?\n      \},/.exec(source)?.[0] ?? ''
  assert.notEqual(field, '', 'client.js 的 FIELDS 里应有 allowSubagents 字段')
  assert.match(field, /group: 'access'/, field)
  assert.match(field, /path: \['allowSubagents'\]/, field)
  assert.match(field, /kind: 'boolean'/, field)
  assert.match(field, /fallback: false/, field)
  const guard = /id: 'guard',[\s\S]{0,200}?\n      \},/.exec(source)?.[0] ?? ''
  assert.notEqual(guard, '', 'client.js 的 FIELDS 里应有 guard 字段')
  assert.match(guard, /group: 'access'/, guard)
  assert.match(guard, /path: \['guard'\]/, guard)
  assert.match(guard, /kind: 'boolean'/, guard)
  const label = /label: '([^']+)'/.exec(field)?.[1]
  const hint = /hint: '([^']+)'/.exec(field)?.[1]
  assert.equal(label, '允许子代理使用', `label 文案：${label}`)
  assert.ok(hint !== undefined && hint.includes('ESUBAGENT'), `hint 应说明 ESUBAGENT：${hint}`)
  for (const text of [label, hint]) {
    assert.ok(source.includes(`      '${text}': '`), `TEXT 缺少译文键：${text}`)
    assert.ok(source.split(`'${text}'`).length - 1 >= 2, `label/hint 应同时出现在 FIELDS 与 TEXT：${text}`)
  }
  ok('client.js 静态检查：guard / allowSubagents 在「安全与访问」组（boolean / fallback:false），label+hint 均进 TEXT 中英表')
}

await rm(DSH_HOME, { recursive: true, force: true })
if (previousHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = previousHome

console.log(`\n${passed.length} config probes passed`)
