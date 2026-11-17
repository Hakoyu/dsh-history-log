// Offline smoke test for client.js
// Loads the bundle exactly the way the Web client does (window.__ModuleLoader__),
// then renders the settings section with react-dom/server so that a broken hook
// tree or a missing translation key fails here instead of in the Settings page.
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
const React = appRequire('react')
const { createElement } = React
const { renderToString } = appRequire('react-dom/server')

const PRIMITIVES = {
  Button: React.forwardRef(function Button(props, ref) {
    const { variant, size, icon, children, ...rest } = props
    return React.createElement('button', { ref, 'data-variant': variant, 'data-size': size, ...rest }, children)
  }),
  Input: React.forwardRef(function Input(props, ref) {
    return React.createElement('input', { ref, ...props })
  }),
  Switch: function Switch(props) {
    const { checked, onChange, label, ...rest } = props
    return React.createElement('button', { role: 'switch', 'aria-checked': String(checked === true), 'aria-label': label, onClick: () => onChange?.(!checked), ...rest })
  },
  Checkbox: () => null,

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

const required = []
const requireStub = (specifier) => {
  required.push(specifier)
  if (specifier === 'react') return React
  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return PRIMITIVES
  throw new Error(`client.js required an unexpected module: ${specifier}`)
}

// --- fake DOM, only what installStyles() touches -----------------------------
const appended = []
globalThis.document = {
  querySelector: () => null,
  createElement: () => ({ dataset: {}, textContent: '' }),
  head: { appendChild: (node) => appended.push(node) },
}

// --- load the bundle --------------------------------------------------------
let loaded = null
globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      loaded = spec
    },
  },
}
new Function('window', 'document', readFileSync(join(ROOT, 'client.js'), 'utf8'))(globalThis.window, globalThis.document)
if (loaded === null) throw new Error('client.js did not call window.__ModuleLoader__.load')
if (loaded.id !== '@local/dsh-history-log') throw new Error(`unexpected plugin id ${loaded.id}`)
const api = loaded.factory(requireStub)

const headers = []
const check = (name, ok, detail = '') => headers.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
const fail = []
function assert(name, ok, detail) {
  check(name, ok, detail)
  if (!ok) fail.push(name)
}

// --- 1. module shape --------------------------------------------------------
assert('exports.apply is a function', typeof api.apply === 'function')
assert('exports.inject === ["slots"]', JSON.stringify(api.inject) === '["slots"]')
assert('only react + primitives were required', JSON.stringify(required) === '["react","@deepseek-ai/dsh-client-ui-primitives"]', required.join(','))
assert('__test exposes pure helpers', typeof api.__test?.validateDraft === 'function' && typeof api.__test?.Section === 'function')

// --- 2. seat registration ---------------------------------------------------
const T = api.__test.TEXT
const en = (key, params) => api.__test.format(T[key] ?? key, params)
const zh = (key, params) => api.__test.format(key, params)

const localeFace = {
  register: (ns) => { localeFace.registered = ns; return () => {} },
  bind: () => en,
  getLocale: () => ({ active: 'en' }),
  subscribe: () => () => {},
}
const registrations = []
let injectedSlot = null
const ctx = {
  get(name) {
    if (name === 'locale') return localeFace
    if (name === 'configForms') return null
    return null
  },
  effect(fn) { const dispose = fn(); return () => dispose?.() },
  slots: {
    inject(key, callback) {
      injectedSlot = key
      callback()
      return () => {}
    },
    register(options, component) {
      registrations.push({ options, component })
      return () => {}
    },
  },
}

api.apply(ctx)
assert('one settings.section seat was registered', registrations.length === 1 && injectedSlot === 'settings.section')
const seat = registrations[0]?.options ?? {}
assert('seat id is history-log', seat.id === 'history-log', String(seat.id))
assert('seat order is 40', seat.order === 40, String(seat.order))
assert('seat declares a locale namespace', seat.locale === 'settings.historyLog', String(seat.locale))
assert('seat label resolves through the Host locale seat', seat.label?.() === 'History Log', seat.label?.())
assert('locale dictionary was registered with the Host', localeFace.registered === 'settings.historyLog')
assert('theme style tag was appended once', appended.length === 1 && /--dsw-alias-label-primary/.test(appended[0].textContent))

// --- 3. Host locale dict keeps the Chinese keys -----------------------------
const zhDict = {}; const enDict = {}
// the bundle registers {zh: identity, en: TEXT}; grab them through a throwaway face
api.apply({
  ...ctx,
  get: (name) => (name === 'locale' ? { register: (ns, dict) => { Object.assign(zhDict, dict.zh); Object.assign(enDict, dict.en); return () => {} }, bind: () => zh, getLocale: () => ({ active: 'zh' }) } : null),
  slots: { inject: (k, cb) => { cb(); return () => {} }, register: () => () => {} },
})
assert('zh dictionary returns the Chinese source text', zhDict['启用自动注入'] === '启用自动注入')
assert('en dictionary translates every Chinese key', Object.keys(enDict).length === Object.keys(zhDict).length && enDict['启用自动注入'] === 'Enable automatic injection')
const missing = api.__test.FIELDS.filter((f) => !(f.label in zhDict) || !(f.hint in zhDict)).map((f) => f.label)
assert('every field label + hint is translated', missing.length === 0, missing.join('|'))

// --- 4. pure helpers --------------------------------------------------------
const HEADER = '以下是本轮可供参考的重要信息：\n'
const TAIL = '\n参考信息结束。\n\n以下是用户本轮发言：\n'
const readyDocument = {
  historys: { enabled: true, side: 'after', header: HEADER, tail: TAIL, entries: 12, days: 7, maxChars: 4000 },
  maxChars: 100,
  dir: '.historylogs',
  timeFormat: 'HH:MM:SS',
  timezone: 'Asia/Shanghai',
  guard: true,
}
/** 按 id 取字段，避免用下标绑定（FIELDS 已随 order 的删除而增删）。 */
const fieldById = (id) => api.__test.FIELDS.find((field) => field.id === id)
const ops = api.__test.diffOps(readyDocument, { ...readyDocument, historys: { ...readyDocument.historylogs, enabled: false, entries: 20 } })
assert('diffOps emits one op per changed leaf', ops.length === 2, JSON.stringify(ops))
assert('diffOps uses the nested historys path', JSON.stringify(ops[0].path) === '["historys","enabled"]', JSON.stringify(ops[0].path))
assert('diffOps writes no op for unchanged leaves', !ops.some((op) => op.path[0] === 'timezone'))

assert('validateDraft accepts the defaults', api.__test.validateDraft(readyDocument, zh) === null)
assert('validateDraft rejects an out-of-range days', /回看天数/.test(api.__test.validateDraft({ ...readyDocument, historys: { ...readyDocument.historylogs, days: 500 } }, zh) ?? ''))
assert('validateDraft accepts an empty header (头尾是可选的)', api.__test.validateDraft({ ...readyDocument, historys: { ...readyDocument.historylogs, header: '', tail: '' } }, zh) === null)
assert('validateDraft rejects a non-string header', /头提示词/.test(api.__test.validateDraft({ ...readyDocument, historys: { ...readyDocument.historylogs, header: 5 } }, zh) ?? ''))
assert('validateDraft rejects a blank dir', /流水目录/.test(api.__test.validateDraft({ ...readyDocument, dir: '  ' }, zh) ?? ''))
assert('validateDraft rejects a non-integer entries', /注入条数/.test(api.__test.validateDraft({ ...readyDocument, historys: { ...readyDocument.historylogs, entries: 'ten' } }, zh) ?? ''))
assert('validateDraft rejects an unknown side', /顺序/.test(api.__test.validateDraft({ ...readyDocument, historys: { ...readyDocument.historylogs, side: 'middle' } }, zh) ?? ''))

assert('fieldValue falls back for a missing nested field', api.__test.fieldValue({}, fieldById('header')) === HEADER, String(api.__test.fieldValue({}, fieldById('header'))))
assert('fieldValue keeps an empty string when the field is empty', api.__test.fieldValue({ historys: { header: '' } }, fieldById('header')) === '')
assert('fieldValue reads a nested boolean', api.__test.fieldValue(readyDocument, fieldById('enabled')) === true)
assert('fieldValue reads a flat string', api.__test.fieldValue(readyDocument, fieldById('timeFormat')) === 'HH:MM:SS')
assert('FIELDS has no order row and keeps header/tail', !api.__test.FIELDS.some((field) => field.id === 'order') && api.__test.FIELDS.some((field) => field.id === 'header') && api.__test.FIELDS.some((field) => field.id === 'tail'))

// --- 5. render: native Host form already decodable ---------------------------
const formValue = {
  historys: { enabled: true, header: HEADER, tail: TAIL, entries: 10, days: 7, maxChars: 4000 },
  maxChars: 100,
  dir: '.historylogs',
  timeFormat: 'HH:MM:SS',
  timezone: 'Asia/Shanghai',
  guard: false,
}
const nativeForm = {
  getSnapshot: () => ({ status: 'ready', value: formValue, writable: true, revision: 3 }),
  subscribe: () => () => {},
  mutate: async () => true,
}
const useNative = (selector) => selector(nativeForm.getSnapshot())

const section = api.__test.Section
const html = renderToString(createElement(section, { t: zh, useNative, form: nativeForm, resolveForm: () => nativeForm }))
for (const text of ['历史日志', '自动历史注入', '启用自动注入', '头提示词', '尾提示词', '流水读取', '时区', '恢复默认', '配置来源', '宿主设置服务']) {
  assert(`render contains “${text}”`, html.includes(text))
}
assert('render hides the loading spinner once the Host form is ready', !html.includes('加载中…'))
assert('render shows no error banner on the happy path', !html.includes('hl-banner'))
assert('render marks the guard switch off', /aria-checked="false"/.test(html))
assert('render paints numbers from the Host document', html.includes('value="10"'))
assert('render paints the header/tail text areas', html.includes(HEADER) && html.includes(TAIL))
// 顺序控件跟宿主设置页一致：pill 按钮 + Menu，而不是原生 <select>（原生下拉会走系统弹窗，套不上主题）。
assert('render draws the placement control as a Host menu button', html.includes('hl-selectBtn') && !html.includes('<select'), html.slice(0, 0))
assert('the placement button shows the current option', html.includes('世界书之后'))
assert('the only footer action is 恢复默认 (no Save button)', html.includes('恢复默认') && !/>保存</.test(html) && !html.includes('放弃修改') && !html.includes('重新加载'))
// 一个 class 属性可能带多个类名（如 textarea 的「hl-input hl-textarea」），要拆开看。
const usedClasses = [...new Set((html.match(/class="([^"]+)"/g) ?? [])
  .map((raw) => raw.slice(7, -1))
  .flatMap((value) => value.split(/\s+/))
  .filter((name) => name.startsWith('hl-')))]
const missingClasses = usedClasses.filter((name) => !appended[0].textContent.includes(`.${name}{`))
assert('every class used in the tree is declared in the stylesheet', missingClasses.length === 0, missingClasses.join(','))

// --- 6. render: no Host form and no endpoint yet -> visible failure ----------
const httpFailing = renderToString(createElement(section, { t: zh, useNative: (selector) => selector({ status: 'unavailable' }) }))
assert('render without any channel still paints the heading', httpFailing.includes('历史日志'))
assert('render without any channel starts in the loading state', httpFailing.includes('加载中…'))

// --- 7. an English render uses the overlay table ----------------------------
const htmlEn = renderToString(createElement(section, { t: en, useNative, form: nativeForm, resolveForm: () => nativeForm }))
assert('English render translates the heading', htmlEn.includes('History Log') && !htmlEn.includes('自动历史注入'))
assert('English render keeps the numbers', htmlEn.includes('value="10"'))

// --- 8. HTTP transport: success, Host error text, non-JSON ------------------
const responses = {
  ok: () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, settings: { historys: { enabled: true }, dir: '.historylogs' } }) }),
  wrapped: () => ({ ok: true, status: 200, text: async () => JSON.stringify({ value: { dir: '.logs' } }) }),
  hostError: () => ({ ok: false, status: 400, text: async () => JSON.stringify({ ok: false, error: '注入顺序必须是整数' }) }),
  notJson: () => ({ ok: true, status: 200, text: async () => '<html>proxy error</html>' }),
  empty: () => ({ ok: true, status: 204, text: async () => '' }),
  worldbook: () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, settings: { dir: '.historylogs', historys: { enabled: true } }, worldbook: { present: true, header: 'H>', tail: '<T' } }) }),
}
let seen = null
const call = async (kind, method = 'GET') => {
  globalThis.fetch = async (url, init) => {
    seen = { url, init }
    if (kind === 'network') throw new TypeError('Failed to fetch')
    return responses[kind]()
  }
  return method === 'GET' ? api.__test.httpRead() : api.__test.httpWrite({ dir: '.logs' })
}

const readDoc = await call('ok')
assert('httpRead hits the plugin endpoint', seen.url === '/history-log/api')
assert('httpRead asks for JSON and no cache', seen.init.headers.accept === 'application/json' && seen.init.cache === 'no-store')
assert('httpRead unwraps {settings}', readDoc.document.historylogs.enabled === true && readDoc.document.dir === '.historylogs')
assert('httpRead reports no world book when the Host omits it', readDoc.worldbook === null, JSON.stringify(readDoc.worldbook))
const readWb = await call('worldbook')
assert('httpRead carries worldbook metadata beside the document', readWb.worldbook?.present === true && readWb.worldbook.header === 'H>' && readWb.document.dir === '.historylogs')
assert('httpRead also accepts {value}', (await call('wrapped')).document.dir === '.logs')
assert('httpRead sends same-origin credentials', seen.init.credentials === 'same-origin')

let hostError = null
try { await call('hostError') } catch (error) { hostError = error.message }
assert('a Host 400 surfaces its own message', hostError === '注入顺序必须是整数', String(hostError))

let notJson = null
try { await call('notJson') } catch (error) { notJson = error.message }
assert('a non-JSON answer fails loudly', /返回的不是 JSON（HTTP 200）/.test(notJson ?? ''), String(notJson))

let network = null
try { await call('network') } catch (error) { network = error.message }
assert('a network failure keeps the transport message', network === 'Failed to fetch', String(network))

const writeInit = async () => { await call('ok', 'POST'); return seen.init }
const init = await writeInit()
assert('httpWrite posts JSON to the same path', init.method === 'POST' && init.headers['content-type'] === 'application/json')
assert('httpWrite sends the whole draft document', JSON.parse(init.body).dir === '.logs')
globalThis.fetch = async (url, init) => (init.method === 'POST' ? responses.empty() : responses.ok())
const afterEmptyPost = await api.__test.httpWrite({ dir: '.logs' })
assert('httpWrite falls back to a fresh read on an empty body', afterEmptyPost.dir === '.historylogs' && afterEmptyPost.historylogs.enabled === true)

// --- 9. the failure banner model --------------------------------------------
assert('no banner without an error', api.__test.bannerFor({ phase: 'ready', error: null }, zh) === null)
assert('a read failure is titled 加载失败', api.__test.bannerFor({ phase: 'error', error: 'x' }, zh).title === '加载失败')
const saveBanner = api.__test.bannerFor({ phase: 'ready', error: '保存失败：宿主拒绝' }, zh)
assert('a write failure is titled 保存失败', saveBanner.title === '保存失败')
assert('a write failure keeps the transport text', saveBanner.body === '保存失败：宿主拒绝')
assert('the banner title is translated', api.__test.bannerFor({ phase: 'error', error: 'x' }, en).title === 'Could not load')

// --- report -----------------------------------------------------------------
const failed = headers.filter((line) => line.startsWith('FAIL'))
console.log(headers.join('\n'))
console.log(`\n${headers.length - failed.length}/${headers.length} checks passed`)
if (failed.length > 0) {
  console.error(`\nFAILED:\n${failed.join('\n')}`)
  process.exit(1)
}
