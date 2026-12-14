/**
 * 0.7.1 评审修复回归探针（F1-F10 的端到端契约）。
 *
 *   node test/probe-review-fixes.mjs
 *
 * 与既有探针的分工：这里只守「评审修复点」本身——默认开启、ReDoS/预算、
 * POST 字节读取、Origin 大小写、旧键清理、时间格式 `/`、锁释放顺序、
 * 模块级状态重置、工程化入口；注入时序的细节在 probe-session-inject.mjs。
 *
 * DSH_HOME 指向空临时目录，结束时恢复并清掉全部临时工作区。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { __historyState, __resetState, __stateSizes, apply } from '../index.js'
import { candidateAppDirs } from './support/app-modules.mjs'
import { withHostLocale } from './support/locale.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const HOST = '127.0.0.1:43129'

const DSH_HOME = await mkdtemp(join(tmpdir(), 'history-review-home-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = DSH_HOME

/* --------------------------------------------------------------- fake host */

function fakeHost(root, options = {}) {
  const tools = new Map()
  const handlers = []
  const routes = []
  const warns = []
  const pending = []
  const session = options.session ?? { id: 'session-review', header: { cwd: root } }
  const services = { ...(options.services ?? {}) }
  if (services.sessions === undefined) {
    services.sessions = { get: (id) => (id === session.id ? session : null) }
  }
  if (services.webServer === undefined) {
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
        callback(Object.fromEntries(names.map((name) => [name, services[name]])))
      } else {
        pending.push({ names, callback })
      }
      return { dispose() {} }
    },
  }
  return { ctx, tools, handlers, routes, warns, session }
}

async function boot(config = {}, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'history-review-'))
  const host = fakeHost(root, options)
  withHostLocale(host.ctx, options.locale ?? 'zh')
  apply(host.ctx, config)
  return { root, ...host }
}

const exec = (session) => ({ agent: { id: 'agent-review', session } })
const call = (tools, name, args = {}) => tools.get(name).execute(args, exec({ id: 'session-review' }))

const passed = []
function ok(label) {
  passed.push(label)
  console.log('ok  ' + label)
}

/* ---------------------------------------------------------- HTTP 夹具 */

function makeRequest({ method = 'GET', url = '/history-log/api', headers = {}, body = '', chunks, destroy } = {}) {
  const list = chunks ?? (body === '' ? [] : [Buffer.from(body, 'utf8')])
  const request = {
    method,
    url,
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of list) yield chunk
    },
  }
  if (typeof destroy === 'function') request.destroy = destroy
  return request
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

const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())

/* ------------------------------- 1. F1：默认开启 + 文档/入口一致 --------- */

{
  __resetState()
  const { root, routes } = await boot({})
  assert.equal(routes.length, 1, '配置端点默认注册')
  const get = makeResponse()
  await routes[0].handler(makeRequest({ headers: { host: HOST } }), get)
  assert.equal(get.statusCode, 200, get.raw)
  assert.equal(get.json.historiesInjection.enabled, true, '0.7.1 默认开启注入')
  assert.equal(get.json.settings.historiesInjection.enabled, true, 'settings 副本同源')

  const packageJson = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(packageJson.version, '0.10.0', '目标版本必须是 0.10.0（读到的是本插件自己的 package.json）')
  assert.equal(packageJson.scripts?.test, 'node test/run-all.mjs', 'npm test 必须聚合全部探针')

  const clientSource = await readFile(join(ROOT, 'client.js'), 'utf8')
  const enabledField = /id: 'enabled',[\s\S]{0,400}?fallback: true/.exec(clientSource)
  assert.ok(enabledField, 'client.js 的 enabled 字段 fallback 必须是 true（面板默认开启）')
  await rm(root, { recursive: true, force: true })
  ok('F1：GET 读回默认 enabled:true，package.json=0.10.0 + npm test，client.js fallback:true')
}

/* ------------------------- 2. F2：ReDoS 拒绝与普通正则 --------------- */

{
  const { root, tools } = await boot({})
  await call(tools, 'history_add', { text: 'ReDoS 用例 alpha 记录' })
  for (const pattern of ['(a+)+$', '(a*)*', '(a|a)+', '**']) {
    const value = await call(tools, 'history_search', { query: pattern, regex: true })
    assert.equal(value.ok, false, pattern + ' 应被拒绝：' + JSON.stringify(value))
    assert.equal(value.code, 'EINVAL')
    assert.match(value.error.message, /灾难性回溯|连续量词/)
  }
  const safe = await call(tools, 'history_search', { query: '(alpha|beta)', regex: true })
  assert.equal(safe.ok, true, JSON.stringify(safe))
  assert.equal(safe.totalHits, 1, '普通交替分组必须照常可用')
  await rm(root, { recursive: true, force: true })
  ok('F2：嵌套量词/交替重复/连续量词拒绝（EINVAL），普通交替分组照常命中')
}

/* ------------------- 3. F2：5s 预算与 lines 渲染提示 ------------------ */

{
  const host = await boot({ search: { maxLines: 1000 } })
  const dir = join(host.root, '.historylogs')
  await mkdir(dir, { recursive: true })
  const rows = ['# ' + today, '']
  for (let index = 0; index < 1100; index += 1) {
    rows.push('[10:' + String(index % 60).padStart(2, '0') + ':00] 扫描行数用例 ' + index)
  }
  await writeFile(join(dir, today + '.md'), rows.join('\n') + '\n', 'utf8')

  const linesValue = await call(host.tools, 'history_search', { query: '扫描行数用例' })
  assert.equal(linesValue.ok, true, JSON.stringify(linesValue))
  assert.equal(linesValue.truncated.scan, 'lines')
  assert.ok(linesValue.scans.includes('lines'), JSON.stringify(linesValue.scans))
  const linesText = host.tools.get('history_search').output.render({ query: '扫描行数用例' }, linesValue)[0].text
  assert.match(linesText, /已达到扫描行数上限 1000 行/)

  const realNow = Date.now
  let clock = 0
  try {
    Date.now = () => {
      clock += 6000
      return clock
    }
    const budget = await call(host.tools, 'history_search', { query: '扫描行数用例' })
    assert.equal(budget.ok, true, JSON.stringify(budget))
    assert.equal(budget.truncated.scan, 'budget')
    assert.ok(budget.scans.includes('budget'))
    const budgetText = host.tools.get('history_search').output.render({ query: '扫描行数用例' }, budget)[0].text
    assert.match(budgetText, /扫描超过 5 秒预算已提前停止/)
  } finally {
    Date.now = realNow
  }
  await rm(host.root, { recursive: true, force: true })
  ok('F2：scan=lines 与 budget 都写进 truncated.scan/scans，渲染分别提示行数上限与 5 秒预算')
}

/* --------------------- 4. F3：POST 请求体按字节读取 ------------------- */

{
  const editor = fakeEditor({ dir: '.historylogs' })
  const { root, routes } = await boot({}, { services: { configEditor: editor } })
  const route = routes[0]

  // 多字节字符跨 chunk：必须完整解码，不能出现 U+FFFD。
  const body = JSON.stringify({ dir: '.历史日志' })
  const bytes = Buffer.from(body, 'utf8')
  const cut = bytes.indexOf(Buffer.from('历', 'utf8')) + 1
  const split = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      chunks: [bytes.subarray(0, cut), bytes.subarray(cut)],
    }),
    split,
  )
  assert.equal(split.statusCode, 200, split.raw)
  assert.equal(split.json.dir, '.历史日志')
  assert.doesNotMatch(split.raw, /\uFFFD/, '跨 chunk 解码不得产生替换字符')

  // 字符串 chunk（非 Buffer）也要兼容。
  const stringChunk = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      chunks: ['{"dir":".串块"}'],
    }),
    stringChunk,
  )
  assert.equal(stringChunk.statusCode, 200, stringChunk.raw)
  assert.equal(stringChunk.json.dir, '.串块')

  // 70KiB ASCII：无 content-length，靠流式字节计数拦截；destroy 存在时调用它。
  let destroyed = 0
  const big = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }),
      destroy: () => { destroyed += 1 },
    }),
    big,
  )
  assert.equal(big.statusCode, 413, big.raw)
  assert.equal(destroyed, 1, '超限时应销毁请求流（可选调用）')

  // 没有 destroy() 的假 request 也必须正常返回 413，不能抛错。
  const noDestroy = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }),
    }),
    noDestroy,
  )
  assert.equal(noDestroy.statusCode, 413)

  // 75KB 汉字（25010 个）：按字节数必须 413，而不能按 UTF-16 码元数放行。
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

  // content-length 预检仍然生效（小 body 也不读流）。
  const declared = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json', 'content-length': '70000' },
      body: '{}',
    }),
    declared,
  )
  assert.equal(declared.statusCode, 413, declared.raw)

  // 空请求体保留 400。
  const empty = makeResponse()
  await route.handler(
    makeRequest({ method: 'POST', headers: { host: HOST, 'content-type': 'application/json' }, body: '' }),
    empty,
  )
  assert.equal(empty.statusCode, 400)
  assert.match(empty.json.error, /请求体为空/)
  await rm(root, { recursive: true, force: true })
  ok('F3：跨 chunk 中文/字符串 chunk 正确解码；70KiB 与 content-length 超限 413（destroy 可选）；空体 400')
}

/* ----------------------- 5. F4：Origin 大小写与跨源 ------------------ */

{
  const { root, routes } = await boot({})
  const route = routes[0]
  for (const [headers, status, label] of [
    [{ host: 'LOCALHOST:43129', origin: 'http://localhost:43129' }, 200, '大写 Host + 同源小写 Origin'],
    [{ host: 'localhost:43129', origin: 'http://LOCALHOST:43129' }, 200, '大写 Origin 主机名'],
    [{ host: 'LOCALHOST:43129', origin: 'http://evil.example' }, 403, '大写 Host 下的跨源'],
    [{ host: HOST, origin: 'not a url' }, 403, '非法 Origin'],
  ]) {
    const response = makeResponse()
    await route.handler(makeRequest({ headers }), response)
    assert.equal(response.statusCode, status, label + '：' + response.raw)
  }
  await rm(root, { recursive: true, force: true })
  ok('F4：Origin 比对大小写不敏感（大写 Host/Origin 同源放行），跨源与非法 Origin 仍 403')
}

/* ---------------------- 6. F5：保存时清掉旧键 historys ---------------- */

{
  const editor = fakeEditor({
    dir: '.historylogs',
    historys: { enabled: true, entries: 4, days: 3 },
  })
  const { root, routes } = await boot({}, { services: { configEditor: editor } })
  const route = routes[0]
  const post = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ historiesInjection: { enabled: false, entries: 9 } }),
    }),
    post,
  )
  assert.equal(post.statusCode, 200, post.raw)
  assert.equal('historys' in editor.entry.options.config, false, 'profile 里不得残留旧键 historys')
  assert.equal(editor.entry.options.config.historiesInjection.entries, 9)
  assert.equal('historys' in post.json, false, '响应只含新键')

  // 旧键作为输入仍兼容：映射到新键后写盘，profile 里依旧不出现旧键。
  const legacyPost = makeResponse()
  await route.handler(
    makeRequest({
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ historys: { entries: 11 } }),
    }),
    legacyPost,
  )
  assert.equal(legacyPost.statusCode, 200, legacyPost.raw)
  assert.equal(legacyPost.json.historiesInjection.entries, 11)
  assert.equal('historys' in editor.entry.options.config, false)

  const get = makeResponse()
  await route.handler(makeRequest({ headers: { host: HOST } }), get)
  assert.equal(get.statusCode, 200)
  assert.equal('historys' in get.json, false)
  assert.equal('historys' in get.json.settings, false)
  await rm(root, { recursive: true, force: true })
  ok('F5：POST 新键/旧键都只落 historiesInjection，profile 与响应里旧键 historys 全部清除')
}

/* ----------------------- 7. F7：时间格式支持 / 分隔符 ---------------- */

{
  const { root, tools, routes } = await boot({ timeFormat: 'HH/MM/SS' })
  const added = await call(tools, 'history_add', { text: '斜杠格式写入', time: '09:30:00' })
  assert.equal(added.ok, true, JSON.stringify(added))
  assert.match(added.line, /^\[09\/30\/00\] 斜杠格式写入$/, added.line)
  const read = await call(tools, 'history_read', { date: today })
  assert.equal(read.ok, true, JSON.stringify(read))
  assert.ok(read.content.includes('[09/30/00] 斜杠格式写入'), read.content)
  const found = await call(tools, 'history_search', { query: '斜杠格式写入' })
  assert.equal(found.totalHits, 1)

  const get = makeResponse()
  await routes[0].handler(makeRequest({ headers: { host: HOST } }), get)
  assert.equal(get.json.timeFormat, 'HH/MM/SS', '合法格式原样读回，不被回退')

  const invalid = await boot({ timeFormat: 'YYYY' })
  assert.ok(invalid.warns.some((line) => line.includes('timeFormat 无效')), invalid.warns.join(' | '))
  const fallback = await call(invalid.tools, 'history_add', { text: '非法格式回退', time: '08:05:30' })
  assert.match(fallback.line, /^\[08:05:30\] 非法格式回退$/)
  await rm(root, { recursive: true, force: true })
  await rm(invalid.root, { recursive: true, force: true })
  ok('F7：HH/MM/SS 写入 [09/30/00] 并可读可搜；非法格式仍回退 HH:MM:SS 并 warn')
}

/* --------------------- 8. F8：并发写后 .lock 不残留 ------------------- */

{
  const { root, tools } = await boot({})
  const writes = []
  for (let index = 0; index < 12; index += 1) {
    writes.push(call(tools, 'history_add', { text: '并发锁用例 ' + index, time: '10:00:00' }))
  }
  const results = await Promise.all(writes)
  assert.equal(results.every((value) => value.ok === true), true, JSON.stringify(results))
  const dayFile = join(root, '.historylogs', today + '.md')
  const content = await readFile(dayFile, 'utf8')
  assert.equal(content.split(/\r?\n/).filter((line) => line.startsWith('[')).length, 12)
  await assert.rejects(stat(dayFile + '.lock'), '所有写完成后 .lock 必须已删除（先 close 再 unlink）')
  await rm(root, { recursive: true, force: true })
  ok('F8：12 个并发 history_add 全部成功、12 行无丢失，写完后 .lock 立即不存在')
}

/* ------------------- 9. F9：__resetState 恢复初始状态 ----------------- */

{
  __resetState()
  const sizes = __stateSizes()
  assert.deepEqual(sizes, { locks: 0, stats: 0, cap: 512, turnState: 0 })
  const state = __historyState()
  assert.equal(state.mode, 'unknown')
  assert.equal(state.reason, 'never')
  assert.equal(state.retired, 0)
  assert.deepEqual(state.retiredSeqs, [])
  assert.equal(state.retiredAt, 0)
  assert.equal(state.cache, 0)
  assert.equal(state.warned, 0)
  assert.equal(state.length, 0)
  assert.equal(state.injected, null)
  assert.equal(state.seq, null)
  assert.equal(state.at, 0)
  assert.equal(state.admitted, null)
  assert.equal(state.inputSeq, -1)
  assert.equal(state.injectedSeq, -1)
  // 连续两次调用必须幂等（WeakMap 重建不会抛错）。
  __resetState()
  assert.equal(__historyState().mode, 'unknown')
  await rm(await mkdtemp(join(tmpdir(), 'history-review-noop-')), { recursive: true, force: true })
  ok('F9：__resetState 两次调用后 mode=unknown / reason=never / 计数与输入基线归零')
}

/* ------------------- 10. F10：app-modules 与 run-all 工程化 ----------- */

{
  const support = await readFile(join(ROOT, 'test', 'support', 'app-modules.mjs'), 'utf8')
  assert.doesNotMatch(support, /C:\/Users\/HKW/, '不得再硬编码本机用户目录')
  assert.match(support, /LOCALAPPDATA/, '旧安装路径应由 LOCALAPPDATA 动态拼接')
  const dirs = candidateAppDirs()
  assert.ok(
    dirs.some((dir) => dir.replace(/\\/g, '/').endsWith('.tools/react-harness/node_modules')),
    '候选路径应包含仓库内 react-harness：' + dirs.join(' | '),
  )
  const runAll = await readFile(join(ROOT, 'test', 'run-all.mjs'), 'utf8')
  assert.match(runAll, /spawnSync/, 'run-all 必须逐个子进程运行探针')
  assert.match(runAll, /readdirSync/, 'run-all 必须从 test/ 自动发现探针')
  // R7：断言必须能真的失败——npm test 指向统一探针入口，改坏这一行本用例必须报错。
  const packageJson = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(
    packageJson.scripts?.test,
    'node test/run-all.mjs',
    'package.json.scripts.test 必须指向 test/run-all.mjs（npm test 统一入口）',
  )
  ok('F10：app-modules 不再硬编码用户目录（LOCALAPPDATA + react-harness），run-all 自动发现并逐进程执行，npm test 指向统一入口')
}

/* ---------------- 11. F6：client.js 竞态/重置/校验接线 ------------------ */

{
  const clientSource = await readFile(join(ROOT, 'client.js'), 'utf8')
  assert.match(clientSource, /function mergeSavedDocument/, '保存回填必须走竞态合并函数')
  assert.match(
    clientSource,
    /JSON\.stringify\(previous\.draft\) === requestSnapshot/,
    '回填前必须比较请求发起时的草稿快照',
  )
  assert.match(clientSource, /function shouldSyncNumberText/, 'NumberRow 必须按值/代次判断是否同步')
  assert.match(clientSource, /lastTried\.current = null/, 'setField/resetDefaults 必须清空 lastTried')
  assert.match(clientSource, /setResetEpoch\(\(epoch\) => epoch \+ 1\)/, '恢复默认必须推进 resetEpoch')
  assert.match(clientSource, /function isValidTimeZone/, '前端必须本地校验 IANA 时区')
  assert.match(clientSource, /TIME_FORMAT_RE/, '前端必须本地校验时间格式')
  ok('F6：client.js 含保存竞态回填、lastTried 复位、NumberRow resetEpoch、时区/时间格式校验')
}

/* ---------- 12. PLAN-08 F3：输入 id 集合有上限（逐步 claim 1100 个不同 id） ---------- */

{
  const session = {
    id: 'session-review-input-cap',
    header: {},
    seq: 1,
    append() {
      throw new Error('空历史用例不应写 session.append')
    },
  }
  const { root, handlers } = await boot({ historiesInjection: { enabled: true } }, { session })
  const preStep = handlers.find((entry) => entry.name === 'agent/pre-step')?.handler
  assert.ok(preStep, 'pre-step 监听必须存在')
  const stepOnce = async (turn, id) => {
    const claimed = [{
      id,
      role: 'user',
      content: [{ type: 'text', text: '输入 ' + id }],
      source: { kind: 'user' },
    }]
    return preStep(
      {
        turn,
        step: 1,
        messages: claimed,
        signal: new AbortController().signal,
        agent: { id: 'agent-review', session },
      },
      async () => ({ kind: 'enter', messages: [...claimed] }),
    )
  }
  // 逐步 claim（每步 1 个新 id）符合真实宿主形态：claim 与随后落盘的同一条消息都落在 FIFO 窗口内。
  for (let index = 0; index < 1100; index += 1) {
    const decision = await stepOnce(index + 1, 'cap-' + index)
    assert.equal(decision.messages.length, 1, '空历史不注入，决策里只有 claimed 输入')
  }
  let state = __historyState()
  assert.equal(state.inputVersion, 1100, '1100 个不同 id 各计 1 次')
  assert.equal(state.injectedVersion, 1100, '空历史检查后版本对齐')
  assert.ok(state.inputIds <= 1024, 'inputIds.size 必须 <= 1024：' + state.inputIds)
  assert.equal(state.inputIds, 1024, 'inputIds 只保留最近 1024 个 id（FIFO）')

  // 最新 id 仍在窗口内：再次 claim 不推进版本（真去重）。
  await stepOnce(5000, 'cap-1099')
  state = __historyState()
  assert.equal(state.inputVersion, 1100, '最新 id 必须仍被去重')
  assert.equal(state.inputIds, 1024, '重复 id 不增加集合大小')
  assert.equal(state.reason, 'no-new-input')

  // 最老 id 已被 FIFO 淘汰：再次出现会重新计数（证明淘汰发生在最老端，而非随机删除或整体清空）。
  await stepOnce(5001, 'cap-0')
  state = __historyState()
  assert.equal(state.inputVersion, 1101, '被淘汰的最老 id 再出现会重新计数')
  assert.equal(state.inputIds, 1024, '集合大小仍被限制在 1024')
  await rm(root, { recursive: true, force: true })
  ok('PLAN-08 F3：逐步 claim 1100 个 id 后 inputIds=1024（FIFO）；最新 id 去重、最老 id 已淘汰重计')
}

/* -------- 13. PLAN-08 F4：无 id 的落盘白名单消息只更新 seq、不推进输入版本 ---------- */

{
  const { root, handlers } = await boot({ historiesInjection: { enabled: true } })
  const session = { id: 'session-review-persisted-no-id', header: { cwd: root }, seq: 1 }
  const onSessionEvent = handlers.find((entry) => entry.name === 'session/event')?.handler
  assert.ok(onSessionEvent, 'session/event 监听必须存在')
  const persisted = (seq, data) => onSessionEvent(session, { type: 'user/message', seq, data })

  persisted(4, {
    role: 'user',
    content: [{ type: 'text', text: '没有 id 的落盘输入' }],
    source: { kind: 'user' },
  })
  let state = __historyState()
  assert.equal(state.inputVersion, 0, '无 id 消息没有去重键，不能推进 inputVersion（否则 claim+落盘会算两次）')
  assert.equal(state.injectedVersion, 0)
  assert.equal(state.inputIds, 0)
  assert.equal(state.inputSeq, 4, 'surface 侧的 seq 诊断仍要更新')

  // 正对照：同一条路径上带 id 的消息仍然计数，并且同 id 再落盘只算一次。
  persisted(5, {
    id: 'persisted-1',
    role: 'user',
    content: [{ type: 'text', text: '带 id 的落盘输入' }],
    source: { kind: 'user' },
  })
  state = __historyState()
  assert.equal(state.inputVersion, 1, '带 id 的白名单消息照常计数')
  assert.equal(state.inputSeq, 5)
  assert.equal(state.inputIds, 1)
  persisted(6, {
    id: 'persisted-1',
    role: 'user',
    content: [{ type: 'text', text: '同一 id 再次落盘' }],
    source: { kind: 'user' },
  })
  state = __historyState()
  assert.equal(state.inputVersion, 1, '同一 id 落盘两次只算一次')
  assert.equal(state.inputSeq, 6, 'seq 诊断仍推进到最新事件')
  await rm(root, { recursive: true, force: true })
  ok('PLAN-08 F4：无 id 的落盘白名单消息只更新 inputSeq、不推进 inputVersion；带 id 仍按 id 去重')
}

await rm(DSH_HOME, { recursive: true, force: true })
if (previousHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = previousHome

console.log('\n' + passed.length + ' review-fixes probes passed')
