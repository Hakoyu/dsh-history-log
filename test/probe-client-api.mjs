// End-to-end contract test: the real /history-log/api handler from index.js
//
//   node test/probe-client-api.mjs
// (registered through a fake host webServer) answers the real client bundle's
// fetch calls. No browser, no DSH restart.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Plugin root, i.e. the directory that holds client.js / index.js. */
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
/** DSH Desktop ships React and the client UI packages here; override if yours differs. */
const APP = process.env.DSH_APP_NODE_MODULES
  ?? 'C:/Users/HKW/AppData/Local/Programs/DSH Desktop/resources/app/node_modules'
const appRequire = createRequire(join(APP, 'index.js'))
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
const React = appRequire('react')

// 本机 $DSH_HOME/WorldBook 真实存在，会让头尾被世界书接管：测试期间指向空目录。
const DSH_HOME = await mkdtemp(join(tmpdir(), 'hl-contract-home-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = DSH_HOME

const HEADER = '以下是本轮可供参考的重要信息：\n'
const TAIL = '\n参考信息结束。\n\n以下是用户本轮发言：\n'

const plugin = await import(pathToFileURL(join(ROOT, 'index.js')).href)

const lines = []
const check = (name, ok, detail) => {
  lines.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
  if (!ok) failures.push(name)
}
const failures = []

/* ------------------------------------------------ fake host + real handler */
const root = await mkdtemp(join(tmpdir(), 'hl-contract-'))
const routes = []
const warnings = []
const services = {}
let profileConfig = {
  historys: { enabled: false, order: 9000, entries: 10, days: 7, maxChars: 4000 },
  dir: '.historylogs',
  timezone: 'Asia/Shanghai',
  timeFormat: 'HH:MM:SS',
  maxChars: 100,
  policy: true,
  guard: true,
}
let edits = 0
services.configEditor = {
  entries: () => [{ options: { id: 'history-log', name: '@local/dsh-history-log', config: profileConfig } }],
  async edit(entry, update) {
    edits += 1
    profileConfig = update(entry.options.config)
    entry.options.config = profileConfig
  },
}
services.sessions = {
  get: (id) => (id === 'session-api' ? { id, header: { cwd: root } } : null),
}
// index.js 只在宿主提供 ctx.inject 时挂端点（没有 ctx.webServer 直读兜底）。
services.webServer = {
  register(definition) {
    routes.push(definition)
    return () => {}
  },
}
const ctx = {
  logger: { info() {}, warn: (m) => warnings.push(String(m)), error() {} },
  effect: (fn) => fn(),
  tools: { register: () => () => {} },
  workingDirectory: { async ensure() { return root }, get() { return root } },
  get: (name) => services[name],
  inject(names, callback) {
    const ready = Object.fromEntries(names.map((name) => [name, services[name]]))
    if (names.every((name) => services[name] !== undefined)) {
      callback(ready)
      return () => {}
    }
    return () => {}
  },
}
plugin.apply(ctx, {})
check('plugin registered one config route', routes.length === 1 && routes[0].path === '/history-log/api', String(routes[0]?.path))
const handler = routes[0]?.handler

/** Drive the real handler with node's http-ish request/response objects. */
async function serve({ method = 'GET', body, headers = {} } = {}) {
  const request = {
    method,
    headers: { host: '127.0.0.1:43129', ...headers },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body)
    },
  }
  const captured = { status: 0, headers: {}, body: '' }
  const response = {
    statusCode: 200,
    setHeader(name, value) { captured.headers[name.toLowerCase()] = value },
    end(chunk) { captured.status = this.statusCode; captured.body = chunk === undefined ? '' : String(chunk) },
  }
  await handler(request, response)
  if (captured.status === 0) captured.status = response.statusCode
  return captured
}

/* ------------------------------------------------------ load the real client */
const PRIMITIVES = {
  Button: (props) => React.createElement('button', props),
  Input: (props) => React.createElement('input', props),
  Switch: (props) => React.createElement('button', { role: 'switch', 'aria-checked': String(props.checked) }),

  // The select control opens a Menu; the stub keeps both states renderable so
  // the section renders without the Host bundle.
  Menu: function Menu(props) {
    if (props.open !== true) return props.anchor ?? null
    return React.createElement(
      'div',
      { 'data-menu': 'open' },
      props.anchor ?? null,
      ...(props.items ?? []).map((item) =>
        React.createElement('button', { key: item.id, 'data-menu-item': item.id, onClick: () => props.onSelect?.(item.id) }, item.label),
      ),
    )
  },
  IconChevronDownOutlineRegular: (props) => React.createElement('svg', { 'data-icon': 'chevron', ...props }),
}
const requireStub = (name) => {
  if (name === 'react') return React
  if (name === '@deepseek-ai/dsh-client-ui-primitives') return PRIMITIVES
  throw new Error(`unexpected module ${name}`)
}
globalThis.document = { querySelector: () => null, createElement: () => ({ dataset: {}, textContent: '' }), head: { appendChild() {} } }
let spec = null
globalThis.window = { __ModuleLoader__: { load: (next) => { spec = next } } }
new Function('window', readFileSync(join(ROOT, 'client.js'), 'utf8'))(globalThis.window, globalThis.document)
const client = spec.factory(requireStub)

// The client's fetch is pointed at the real handler.
let lastRequest = null
globalThis.fetch = async (url, init = {}) => {
  lastRequest = { url, init }
  const answer = await serve({
    method: init.method ?? 'GET',
    body: init.body,
    headers: init.headers ?? {},
  })
  return {
    ok: answer.status >= 200 && answer.status < 300,
    status: answer.status,
    text: async () => answer.body,
  }
}

/* ---------------------------------------------------------------- 1. GET read */
const read = await client.__test.httpRead()
const document = read.document
check('GET /history-log/api returns a document', document !== null && typeof document === 'object')
check('the document has the nested historys section', typeof document.historylogs === 'object', JSON.stringify(document.historylogs))
check('the document carries the flat fields', document.dir === '.historylogs' && document.timeFormat === 'HH:MM:SS' && document.guard === true)
check('the document has no policy block any more', !('policy' in document), Object.keys(document).join(','))
check('the document keeps the header/tail defaults', document.historylogs.header === HEADER && document.historylogs.tail === TAIL)
check('historys no longer carries order', !('order' in document.historylogs), Object.keys(document.historylogs).join(','))
check('the GET body envelope did not leak into the document', !('ok' in document) && !('settings' in document), Object.keys(document).join(','))
check('the world book metadata rides beside the document', read.worldbook?.present === false, JSON.stringify(read.worldbook))
const covered = client.__test.FIELDS.filter((field) => {
  const value = client.__test.fieldValue(document, field)
  return value !== undefined && value !== null
})
check('every editable field resolves out of the live document', covered.length === client.__test.FIELDS.length, `${covered.length}/${client.__test.FIELDS.length}`)

/* --------------------------------------------------------------- 2. POST write */
const draft = JSON.parse(JSON.stringify(document))
client.__test.writePath(draft, ['historys', 'enabled'], true)
client.__test.writePath(draft, ['historys', 'header'], 'H>\n')
client.__test.writePath(draft, ['timeFormat'], 'HH:MM')
const written = await client.__test.httpWrite(draft)
check('POST reached the profile editor exactly once', edits === 1, String(edits))
check('the write is reflected in the answer', written.historylogs.enabled === true && written.historylogs.header === 'H>\n', JSON.stringify(written.historylogs.header))
check('the time format was persisted', written.timeFormat === 'HH:MM')
check('untouched fields survived the merge', written.historylogs.entries === 10 && written.historylogs.tail === TAIL && written.dir === '.historylogs' && written.guard === true)
check('the POST asked for JSON', String(lastRequest.init.headers['content-type']) === 'application/json')

/* ------------------------------------------------------ 3. rejected writes */
let rejection = null
const bad = JSON.parse(JSON.stringify(document))
client.__test.writePath(bad, ['historys', 'days'], 500)
try {
  await client.__test.httpWrite(bad)
} catch (error) {
  rejection = error.message
}
check('an out-of-range days is refused with a readable reason', /historys\.days/.test(rejection ?? ''), String(rejection))
check('a refused write did not touch the profile', edits === 1, String(edits))

let wrapRejection = null
const badWrap = JSON.parse(JSON.stringify(document))
client.__test.writePath(badWrap, ['historys', 'header'], 5)
try {
  await client.__test.httpWrite(badWrap)
} catch (error) {
  wrapRejection = error.message
}
check('a non-string header is refused with a readable reason', /historys\.header/.test(wrapRejection ?? ''), String(wrapRejection))
check('the refused header write did not touch the profile', edits === 1, String(edits))

let zoneRejection = null
const badZone = JSON.parse(JSON.stringify(document))
client.__test.writePath(badZone, ['timezone'], 'Mars/Olympus')
try {
  await client.__test.httpWrite(badZone)
} catch (error) {
  zoneRejection = error.message
}
check('a bad time zone is refused with a readable reason', /timezone/.test(zoneRejection ?? ''), String(zoneRejection))

let formatRejection = null
const badFormat = JSON.parse(JSON.stringify(document))
client.__test.writePath(badFormat, ['timeFormat'], 'YYYY')
try {
  await client.__test.httpWrite(badFormat)
} catch (error) {
  formatRejection = error.message
}
check('a bad clock format is refused with a readable reason', /timeFormat/.test(formatRejection ?? ''), String(formatRejection))

/* ------------------------------------------------------ 4. browser-side guard */
const foreign = await serve({ headers: { host: 'evil.example:80' } })
check('a non-loopback Host is rejected', foreign.status === 403, String(foreign.status))
const crossOrigin = await serve({ headers: { origin: 'http://evil.example' } })
check('a cross-origin POST is rejected', crossOrigin.status === 403, String(crossOrigin.status))
const plainPost = await serve({ method: 'POST', body: JSON.stringify(document), headers: { 'content-type': 'text/plain' } })
check('a non-JSON POST is rejected', plainPost.status === 415, String(plainPost.status))

/* --------------------------------------------------- 5. the client validates
   the same ranges the Host does, so the UI catches them before the round trip */
const ranges = Object.fromEntries(client.__test.FIELDS.map((field) => [
  field.path.join('.'),
  field.kind === 'number' ? [field.min, field.max] : field.kind,
]))
check('historys.header is a text row', ranges['historys.header'] === 'text', JSON.stringify(ranges['historys.header']))
check('historys.tail is a text row', ranges['historys.tail'] === 'text', JSON.stringify(ranges['historys.tail']))
check('maxChars range matches the Host', JSON.stringify(ranges.maxChars) === '[1,4000]', JSON.stringify(ranges.maxChars))
check('historys.entries range matches the Host', JSON.stringify(ranges['historys.entries']) === '[1,200]', JSON.stringify(ranges['historys.entries']))
check('historys.days range matches the Host', JSON.stringify(ranges['historys.days']) === '[1,90]', JSON.stringify(ranges['historys.days']))
check('historys.maxChars range matches the Host', JSON.stringify(ranges['historys.maxChars']) === '[200,20000]', JSON.stringify(ranges['historys.maxChars']))
check('the client has no order row to send', !('historys.order' in ranges), Object.keys(ranges).join(','))
check('the client refuses the days the Host would refuse', client.__test.validateDraft(bad, (key) => key) !== null)
check('the client accepts the document it just read', client.__test.validateDraft(document, (key) => key) === null)

/* ------------------------------------------------------------------ report */
// 还原宿主环境，避免把测试的临时 DSH_HOME 留给同进程的后续工作。
if (previousHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = previousHome
console.log(lines.join('\n'))
const failed = lines.filter((line) => line.startsWith('FAIL'))
console.log(`\n${lines.length - failed.length}/${lines.length} checks passed`)
if (failed.length > 0) {
  console.error(`\nFAILED:\n${failed.join('\n')}`)
  process.exit(1)
}
