// Offline smoke test for client.js
// Loads the bundle exactly the way the Web client does (window.__ModuleLoader__),
// then renders the settings section with react-dom/server so that a broken hook
// tree or a missing translation key fails here instead of in the Settings page.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadAppModules } from './support/app-modules.mjs'

/** Plugin root, i.e. the directory that holds client.js / index.js. */
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
// React/react-dom come from the Host app (or the repo-local harness); a missing
// install SKIPs the probe instead of reporting a fake failure.
const app = loadAppModules()
if (app.reason !== undefined) {
  console.log('SKIP probe-client: react/react-dom unavailable (' + app.reason + ')')
  process.exit(0)
}
const React = app.React
const { createElement } = React
const { renderToString } = app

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

// --- fake DOM, only what installStyles() / installNavIcon() touch -------------
const appended = []
globalThis.document = {
  activeElement: null,
  querySelector: (selector) => {
    const match = /style\[data-plugin-css="([^"]+)"\]/.exec(selector)
    if (match === null) return null
    return appended.find((node) => node.dataset?.pluginCss === match[1]) ?? null
  },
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
const css = appended[0].textContent

// --- 3. Host locale dict keeps the Chinese keys -----------------------------
const zhDict = {}; const enDict = {}
// the bundle registers {zh: identity, en: TEXT}; grab them through a throwaway face
api.apply({
  ...ctx,
  get: (name) => (name === 'locale' ? { register: (ns, dict) => { Object.assign(zhDict, dict.zh); Object.assign(enDict, dict.en); return () => {} }, bind: () => zh, getLocale: () => ({ active: 'zh' }) } : null),
  slots: { inject: (k, cb) => { cb(); return () => {} }, register: () => () => {} },
})
assert('applying twice still leaves exactly one style tag', appended.length === 1)
assert('zh dictionary returns the Chinese source text', zhDict['启用自动注入'] === '启用自动注入')
assert('en dictionary translates every Chinese key', Object.keys(enDict).length === Object.keys(zhDict).length && enDict['启用自动注入'] === 'Enable automatic injection')
const missing = api.__test.FIELDS.filter((f) => !(f.label in zhDict) || !(f.hint in zhDict)).map((f) => f.label)
assert('every field label + hint is translated', missing.length === 0, missing.join('|'))

// --- 4. pure helpers --------------------------------------------------------
const readyDocument = {
  historiesInjection: { enabled: true, entries: 12, days: 7, maxChars: 4000 },
  maxChars: 100,
  dir: '.historylogs',
  timeFormat: 'HH:MM:SS',
  timezone: 'Asia/Shanghai',
  guard: true,
}
/** 按 id 取字段，避免用下标绑定（FIELDS 的增删不改变取法）。 */
const fieldById = (id) => api.__test.FIELDS.find((field) => field.id === id)
const ops = api.__test.diffOps(readyDocument, { ...readyDocument, historiesInjection: { ...readyDocument.historiesInjection, enabled: false, entries: 20 } })
assert('diffOps emits one op per changed leaf', ops.length === 2, JSON.stringify(ops))
assert('diffOps uses the nested historiesInjection path', JSON.stringify(ops[0].path) === '["historiesInjection","enabled"]', JSON.stringify(ops[0].path))
assert('diffOps writes no op for unchanged leaves', !ops.some((op) => op.path[0] === 'timezone'))

assert('validateDraft accepts the defaults', api.__test.validateDraft(readyDocument, zh) === null)
assert('validateDraft rejects an out-of-range days', /回看天数/.test(api.__test.validateDraft({ ...readyDocument, historiesInjection: { ...readyDocument.historiesInjection, days: 500 } }, zh) ?? ''))
assert('validateDraft rejects a blank dir', /流水目录/.test(api.__test.validateDraft({ ...readyDocument, dir: '  ' }, zh) ?? ''))
assert('validateDraft rejects a blank timeFormat', /时间格式/.test(api.__test.validateDraft({ ...readyDocument, timeFormat: '' }, zh) ?? ''))
assert('validateDraft rejects a non-string timeFormat', /时间格式/.test(api.__test.validateDraft({ ...readyDocument, timeFormat: 5 }, zh) ?? ''))
assert('validateDraft rejects a non-integer entries', /注入条数/.test(api.__test.validateDraft({ ...readyDocument, historiesInjection: { ...readyDocument.historiesInjection, entries: 'ten' } }, zh) ?? ''))
assert('validateDraft ignores keys the form no longer edits', api.__test.validateDraft({ ...readyDocument, historiesInjection: { ...readyDocument.historiesInjection, side: 'middle' } }, zh) === null, String(api.__test.validateDraft({ ...readyDocument, historiesInjection: { ...readyDocument.historiesInjection, side: 'middle' } }, zh)))
assert('validateDraft ignores a legacy language key from an old document', api.__test.validateDraft({ ...readyDocument, language: 'cn' }, zh) === null && api.__test.validateDraft({ ...readyDocument, language: 'auto' }, zh) === null)

assert('fieldValue falls back for a missing nested field', api.__test.fieldValue({}, fieldById('dir')) === '.historylogs', String(api.__test.fieldValue({}, fieldById('dir'))))
assert('fieldValue keeps an empty string when the field is empty', api.__test.fieldValue({ dir: '' }, fieldById('dir')) === '')
assert('fieldValue reads a nested boolean', api.__test.fieldValue(readyDocument, fieldById('enabled')) === true)
assert('fieldValue reads a flat string', api.__test.fieldValue(readyDocument, fieldById('timeFormat')) === 'HH:MM:SS')
assert('FIELDS has 13 rows and no header/tail/order/side/language row', api.__test.FIELDS.length === 13 && !api.__test.FIELDS.some((field) => ['header', 'tail', 'order', 'side', 'language'].includes(field.id)), api.__test.FIELDS.map((field) => field.id).join(','))
assert('GROUPS lists the four UI groups in order', JSON.stringify(api.__test.GROUPS.map((group) => group.id)) === '["inject","read","access","search"]', api.__test.GROUPS.map((group) => group.id).join(','))
assert('security fields live in the access group', fieldById('guard')?.group === 'access' && fieldById('allowSubagents')?.group === 'access')
assert('no language field or group remains', fieldById('language') === undefined && !api.__test.GROUPS.some((group) => group.id === 'general'))
for (const key of ['通用', '语言', '自动', '中文', 'English', '只能是 auto / zh / en', '三种选择：auto 跟随系统语言（zh* 为中文，其余为英文），zh 固定中文，en 固定英文；只影响插件自身的输出（工具描述、注入前言、错误与渲染），本面板跟随宿主界面语言。']) {
  assert(`TEXT no longer carries the language key ${JSON.stringify(key.slice(0, 12))}`, !(key in T), key.slice(0, 20))
}

// --- 5. render: native Host form already decodable ---------------------------
const formValue = {
  historiesInjection: { enabled: true, entries: 10, days: 7, maxChars: 4000 },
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
for (const text of ['历史日志', '自动历史注入', '启用自动注入', '流水读取', '安全与访问', '搜索', '时区', '恢复默认', '配置来源', '宿主设置服务']) {
  assert(`render contains “${text}”`, html.includes(text))
}
assert('render hides the loading spinner once the Host form is ready', !html.includes('加载中…'))
assert('render shows no error banner on the happy path', !html.includes('hl-banner'))
assert('render marks the guard switch off', /aria-checked="false"/.test(html))
assert('render paints numbers from the Host document', html.includes('value="10"'))
assert('render paints the text inputs with the Host values', html.includes('value=".historylogs"') && html.includes('value="HH:MM:SS"'))
// 顺序控件跟宿主设置页一致：pill 按钮 + Menu，而不是原生 <select>（原生下拉会走系统弹窗，套不上主题）。
assert('render draws every settings group', ['自动历史注入', '流水读取', '安全与访问', '搜索'].every((label) => html.includes(label)) && !html.includes('通用'))
assert('render draws one hl-card per group', (html.match(/class="hl-card"/g) ?? []).length === 4, String((html.match(/class="hl-card"/g) ?? []).length))
assert('every card has a header and an h3 title', (html.match(/class="hl-cardHeader"/g) ?? []).length === 4 && (html.match(/<h3 class="hl-cardTitle">/g) ?? []).length === 4)
assert('render no longer uses the legacy group classes', !html.includes('hl-group') && !html.includes('hl-groupTitle'))
assert('boolean rows use the toggle layout', html.includes('hl-row hl-rowToggle'))
assert('render has no segmented radiogroup or segment classes', !html.includes('radiogroup') && !html.includes('role="radio"') && !html.includes('hl-seg') && !html.includes('>语言<'))
assert('render uses no native <select> (Host menu styling only)', !html.includes('<select'))
assert('the only footer action is 恢复默认 (no Save button)', html.includes('恢复默认') && !/>保存</.test(html) && !html.includes('放弃修改') && !html.includes('重新加载'))
// 一个 class 属性可能带多个类名（如 textarea 的「hl-input hl-textarea」），要拆开看。
const usedClasses = [...new Set((html.match(/class="([^"]+)"/g) ?? [])
  .map((raw) => raw.slice(7, -1))
  .flatMap((value) => value.split(/\s+/))
  .filter((name) => name.startsWith('hl-')))]
const missingClasses = usedClasses.filter((name) => !appended[0].textContent.includes(`.${name}{`))
assert('every class used in the tree is declared in the stylesheet', missingClasses.length === 0, missingClasses.join(','))
assert('styles contain the reference page/card/toggle rules', ['max-width:880px', 'padding-bottom:40px', 'font-size:21px', 'font-weight:650', '.hl-card{', '.hl-cardHeader{', '.hl-cardTitle{', '.hl-rowToggle{'].every((needle) => css.includes(needle)))
assert('segment styles are gone (no .hl-seg* rules)', !css.includes('.hl-seg'), (css.match(/\.hl-seg[^,{]*/g) ?? []).join(','))
assert('styles add no legacy group rules', !css.includes('.hl-group{') && !css.includes('.hl-groupTitle{'))
assert('styles never use the reference plugin private accent variables', !css.includes('--dshcu-'))
const hardCodedColors = css.match(/#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla)\(/g) ?? []
assert('styles use no hard-coded colors', hardCodedColors.length === 0, hardCodedColors.join(','))
const cssVars = [...css.matchAll(/var\((--[a-zA-Z0-9-]+)/g)].map((match) => match[1])
assert('every CSS variable is a Host --dsw-* token', cssVars.length > 0 && cssVars.every((name) => name.startsWith('--dsw-')), cssVars.filter((name) => !name.startsWith('--dsw-')).join(','))
assert('the single style tag carries the nav icon mask rules', css.includes('[data-dsh-history-log-settings-nav]::before') && css.includes('mask:url("data:image/svg+xml,'))

assert('segmentStep and LanguageRow are no longer exported', api.__test.segmentStep === undefined && api.__test.LanguageRow === undefined)

// --- 5c. panel locale helpers still follow the Host locale face --------------
assert('detectLocale follows the Host locale face (en / zh)', api.__test.detectLocale({ getLocale: () => ({ active: 'en' }) }) === 'en' && api.__test.detectLocale({ getLocale: () => ({ active: 'zh-CN' }) }) === 'zh')
assert('detectLocale falls back through <html lang>', (() => {
  const previous = globalThis.document.documentElement
  globalThis.document.documentElement = { lang: 'zh-CN' }
  try {
    return api.__test.detectLocale({}) === 'zh' && api.__test.detectLocale(null) === 'zh'
  } finally {
    if (previous === undefined) delete globalThis.document.documentElement
    else globalThis.document.documentElement = previous
  }
})())
assert('makeTranslator translates through the live Host language', api.__test.makeTranslator({ getLocale: () => ({ active: 'en' }) })('历史日志') === 'History Log' && api.__test.makeTranslator({ getLocale: () => ({ active: 'zh' }) })('历史日志') === '历史日志')

// --- 6. render: no Host form and no endpoint yet -> visible failure ----------
const httpFailing = renderToString(createElement(section, { t: zh, useNative: (selector) => selector({ status: 'unavailable' }) }))
assert('render without any channel still paints the heading', httpFailing.includes('历史日志'))
assert('render without any channel starts in the loading state', httpFailing.includes('加载中…'))

// --- 7. an English render uses the overlay table ----------------------------
const htmlEn = renderToString(createElement(section, { t: en, useNative, form: nativeForm, resolveForm: () => nativeForm }))
assert('English render translates the heading', htmlEn.includes('History Log') && !htmlEn.includes('自动历史注入'))
assert('English render keeps the numbers', htmlEn.includes('value="10"'))
assert('English render translates the four group labels', ['Automatic history injection', 'Records and reading', 'Security and access', 'Search'].every((label) => htmlEn.includes(label)) && !htmlEn.includes('General'))
assert('English render has no language control', !htmlEn.includes('radiogroup') && !htmlEn.includes('hl-seg') && !htmlEn.includes('Language<') && !htmlEn.includes('Three choices'))
assert('English render still paints all 13 fields', api.__test.FIELDS.every((field) => htmlEn.includes(en(field.label))))
const legacyLanguageForm = {
  getSnapshot: () => ({ status: 'ready', value: { ...formValue, language: 'zh' }, writable: true, revision: 3 }),
  subscribe: () => () => {},
  mutate: async () => true,
}
const htmlLegacy = renderToString(createElement(section, {
  t: zh,
  useNative: (selector) => selector(legacyLanguageForm.getSnapshot()),
  form: legacyLanguageForm,
  resolveForm: () => legacyLanguageForm,
}))
assert('a legacy language value in the Host document paints no language control and breaks nothing', !htmlLegacy.includes('radiogroup') && htmlLegacy.includes('自动历史注入') && htmlLegacy.includes('value="10"'))

// --- 8. HTTP transport: success, Host error text, non-JSON ------------------
const responses = {
  ok: () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, settings: { historiesInjection: { enabled: true }, dir: '.historylogs' } }) }),
  wrapped: () => ({ ok: true, status: 200, text: async () => JSON.stringify({ value: { dir: '.logs' } }) }),
  hostError: () => ({ ok: false, status: 400, text: async () => JSON.stringify({ ok: false, error: '注入顺序必须是整数' }) }),
  notJson: () => ({ ok: true, status: 200, text: async () => '<html>proxy error</html>' }),
  empty: () => ({ ok: true, status: 204, text: async () => '' }),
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
assert('httpRead unwraps {settings}', readDoc.historiesInjection.enabled === true && readDoc.dir === '.historylogs')
assert('httpRead also accepts {value}', (await call('wrapped')).dir === '.logs')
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
assert('httpWrite falls back to a fresh read on an empty body', afterEmptyPost.dir === '.historylogs' && afterEmptyPost.historiesInjection.enabled === true)

// --- 9. the failure banner model --------------------------------------------
assert('no banner without an error', api.__test.bannerFor({ phase: 'ready', error: null }, zh) === null)
assert('a read failure is titled 加载失败', api.__test.bannerFor({ phase: 'error', error: 'x' }, zh).title === '加载失败')
const saveBanner = api.__test.bannerFor({ phase: 'ready', error: '保存失败：宿主拒绝' }, zh)
assert('a write failure is titled 保存失败', saveBanner.title === '保存失败')
assert('a write failure keeps the transport text', saveBanner.body === '保存失败：宿主拒绝')
assert('the banner title is translated', api.__test.bannerFor({ phase: 'error', error: 'x' }, en).title === 'Could not load')

// --- 10. 0.7.1 F6：保存竞态、NumberRow 重置与前端校验 -----------------------
const docA = { ...readyDocument, historiesInjection: { ...readyDocument.historiesInjection, entries: 12 } }
const docB = { ...readyDocument, historiesInjection: { ...readyDocument.historiesInjection, entries: 20 } }
const snapshotA = JSON.stringify(docA)
const clean = api.__test.mergeSavedDocument(
  { phase: 'ready', draft: docA, saved: docA, source: 'http', error: null, notice: null, busy: true },
  docB, snapshotA, 'http', '已保存',
)
assert('save 回填：草稿未变时整体采用服务端文档', JSON.stringify(clean.draft) === JSON.stringify(docB) && JSON.stringify(clean.saved) === JSON.stringify(docB) && clean.busy === false, JSON.stringify(clean.draft))
const editedDuringFlight = { ...docA, dir: '.user-edited' }
const raced = api.__test.mergeSavedDocument(
  { phase: 'ready', draft: editedDuringFlight, saved: docA, source: 'http', error: null, notice: null, busy: true },
  docB, snapshotA, 'http', '已保存',
)
assert('save 竞态：请求期间的新输入不被覆盖', raced.draft.dir === '.user-edited', JSON.stringify(raced.draft))
assert('save 竞态：saved 仍更新为服务端文档', raced.saved.historiesInjection.entries === 20)
assert('save 竞态：busy 复位且给出保存提示', raced.busy === false && raced.notice === '已保存')

const lastNumber = { value: 10, resetEpoch: 0 }
assert('NumberRow：值未变且代次未变 → 不同步', api.__test.shouldSyncNumberText(lastNumber, 10, 0) === false)
assert('NumberRow：值变化 → 同步', api.__test.shouldSyncNumberText(lastNumber, 12, 0) === true)
assert('NumberRow：恢复默认代次递增（值不变）→ 同步', api.__test.shouldSyncNumberText(lastNumber, 10, 1) === true)

assert('前端校验：非法时间格式在本地被拒', /时间格式/.test(api.__test.validateDraft({ ...readyDocument, timeFormat: 'YYYY' }, zh) ?? ''))
assert('前端校验：非法 IANA 时区在本地被拒', /时区/.test(api.__test.validateDraft({ ...readyDocument, timezone: 'Mars/Olympus' }, zh) ?? ''))
assert('前端校验：合法默认文档通过', api.__test.validateDraft(readyDocument, zh) === null)
const enabledField = api.__test.FIELDS.find((field) => field.id === 'enabled')
assert('F1：注入开关 fallback 为 true（默认开启）', enabledField?.fallback === true, String(enabledField?.fallback))

// --- report -----------------------------------------------------------------
const failed = headers.filter((line) => line.startsWith('FAIL'))
console.log(headers.join('\n'))
console.log(`\n${headers.length - failed.length}/${headers.length} checks passed`)
if (failed.length > 0) {
  console.error(`\nFAILED:\n${failed.join('\n')}`)
  process.exit(1)
}
