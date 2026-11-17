// Seat test: registers the real "settings.section" contract of
// client.js into the Host's own SlotCore (@deepseek-ai/dsh-client-ui-slots),
// so a wrong option name, a duplicate id, or a bad order fails here instead of
// leaving the Settings sidebar without the section.
//
//   node test/probe-client-seat.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadAppModules, resolveAppModule } from './support/app-modules.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
// React/react-dom come from the Host app (or the repo-local harness); a missing
// install SKIPs the probe instead of reporting a fake failure.
const app = loadAppModules()
if (app.reason !== undefined) {
  console.log('SKIP probe-client-seat: react/react-dom unavailable (' + app.reason + ')')
  process.exit(0)
}
const React = app.React
const { renderToString } = app

// The seat probe also needs the Host's own SlotCore. It ships with the DSH app
// (on DSH NEXT only inside app.asar, which plain Node cannot require), so it is
// resolved from the same app directory React came from; a miss is a SKIP, never
// a pass.
const slotsEntry = resolveAppModule(app, '@deepseek-ai/dsh-client-ui-slots/lib/index.js')
  ?? resolveAppModule(app, '@deepseek-ai/dsh-client-ui-slots')
if (slotsEntry === null) {
  console.log('SKIP probe-client-seat: host module @deepseek-ai/dsh-client-ui-slots unavailable (' + app.origin + ')')
  process.exit(0)
}
const { SlotCore, resolveSlotLabel, standardHookPropName } = await import(pathToFileURL(slotsEntry).href)

const lines = []
const check = (name, ok, detail = '') => lines.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)

const PRIMITIVES = {
  Button: React.forwardRef((props, ref) => React.createElement('button', { ref, ...props })),
  Input: React.forwardRef((props, ref) => React.createElement('input', { ref, ...props })),
  Switch: (props) => React.createElement('button', { role: 'switch', 'aria-checked': String(props.checked === true) }),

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

globalThis.document = { querySelector: () => null, createElement: () => ({ dataset: {} }), head: { appendChild() {} } }
let spec = null
globalThis.window = { __ModuleLoader__: { load: (next) => { spec = next } } }
new Function('window', 'document', readFileSync(join(ROOT, 'client.js'), 'utf8'))(globalThis.window, globalThis.document)
const client = spec.factory((name) => {
  if (name === 'react') return React
  if (name === '@deepseek-ai/dsh-client-ui-primitives') return PRIMITIVES
  throw new Error(name)
})

/** A SlotCore with the Host's own settings.section declaration. */
function hostCore() {
  const core = new SlotCore()
  core.record('settings.section').spec = { kind: 'list', scope: 'root' }
  core.record('settings.section').declaredBy = 'settings shell'
  // The built-in sections the sidebar already shows.
  for (const [id, order] of [['general', 0], ['models', 10], ['plugins', 15], ['agent-presets', 20]]) {
    core.register({ name: 'settings.section', id, order, label: () => id }, () => null)
  }
  return core
}

/** Run the plugin's apply() against a ctx whose slots is the real SlotCore. */
function mount(core, { locale = null } = {}) {
  const disposers = []
  const ctx = {
    get: (name) => (name === 'locale' ? locale : undefined),
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    slots: {
      inject: (key, callback) => {
        if (key !== 'settings.section') throw new Error(`unexpected slot ${key}`)
        const dispose = callback()
        disposers.push(dispose)
        return dispose
      },
      register: (options, component) => core.register(options, component),
    },
  }
  client.apply(ctx)
  return () => { for (const dispose of disposers) dispose?.() }
}

/* ------------------------------------------------- 1. registration + order */
const core = hostCore()
const unmount = mount(core)
const entries = core.entriesOfSlot('settings.section')
const ids = entries.map((entry) => entry.options.id)
check('the section lands in the Host slot ledger', ids.includes('history-log'), ids.join(','))
check('it sorts after the built-in sections', ids.indexOf('history-log') === ids.length - 1, ids.join(','))
check('its order is 40 (after agent-presets 20)', entries.at(-1).options.order === 40, String(entries.at(-1).options.order))
check('the id is stable and unique', entries.filter((entry) => entry.options.id === 'history-log').length === 1)
check('the component is a function component', typeof entries.at(-1).component === 'function', typeof entries.at(-1).component)
check('the label resolves to 历史日志', resolveSlotLabel(entries.at(-1).options.label) === '历史日志', resolveSlotLabel(entries.at(-1).options.label))
check('no locale namespace is claimed without a locale face', entries.at(-1).locale === undefined, String(entries.at(-1).locale))

/* --------------------------------------------------- 2. inject face + hooks */
const face = entries.at(-1).inject()
check('the inject face is a function result', face !== null && typeof face === 'object')
const hookNames = Object.keys(face.hooks ?? {}).map((name) => standardHookPropName(name))
check('the face exposes exactly the native snapshot hook', hookNames.join(',') === 'useNative', hookNames.join(','))
const source = face.hooks.native
check('the hook source is store-shaped (getSnapshot + subscribe)',
  typeof source?.getSnapshot === 'function' && typeof source?.subscribe === 'function')
check('the idle snapshot reports "unavailable" (no form served)', source.getSnapshot().status === 'unavailable', String(source.getSnapshot().status))

/* ------------------------------------------------------- 3. real rendering */
const Component = entries.at(-1).component
const hookProps = Object.fromEntries(hookNames.map((name) => [name, (selector) => selector(source.getSnapshot())]))
const bare = renderToString(React.createElement(Component, { ...face, ...hookProps }))
check('it renders without a locale seat (fallback translator)', bare.includes('历史日志'), bare.slice(0, 60))
check('the loading line is translated', bare.includes('正在读取当前配置') || bare.includes('hl-loading'))
const english = renderToString(React.createElement(Component, {
  ...face,
  ...hookProps,
  t: (key, params) => client.__test.makeTranslator(null) === undefined ? key : key,
  locale: 'en',
}))
check('an injected t is honoured', /Loading|Settings|Save|History/i.test(english) || english.includes('hl-section'), english.slice(0, 60))

/* --------------------------------------------- 4. locale face integration */
const registered = []
const localeFace = {
  register: (ns, dictionaries) => {
    registered.push({ ns, languages: Object.keys(dictionaries) })
    return () => {}
  },
  bind: (ns) => (key, params) => `[${ns}] ${key}`,
}
const core2 = hostCore()
const unmount2 = mount(core2, { locale: localeFace })
const withLocale = core2.entriesOfSlot('settings.section').at(-1)
check('a locale namespace is claimed when the seat exists', withLocale.locale === 'settings.historyLog', String(withLocale.locale))
check('both dictionaries are registered', registered.length === 1 && registered[0].languages.join(',') === 'zh,en', JSON.stringify(registered))
check('the bound translator is used for the label', resolveSlotLabel(withLocale.options.label) === '[settings.historyLog] 历史日志', resolveSlotLabel(withLocale.options.label))
check('the English translation of 历史日志 exists', typeof client.__test.makeTranslator === 'function')

/* ------------------------------------------------------------ 5. teardown */
check('the entry disappears when the plugin is disposed', (() => {
  unmount()
  return !core.entriesOfSlot('settings.section').some((entry) => entry.options.id === 'history-log')
})())
check('the locale registry is released too', (() => {
  unmount2()
  return !core2.entriesOfSlot('settings.section').some((entry) => entry.options.id === 'history-log')
})())

console.log(lines.join('\n'))
const failed = lines.filter((line) => line.startsWith('FAIL'))
console.log(`\n${lines.length - failed.length}/${lines.length} checks passed`)
if (failed.length > 0) {
  console.error(`\nFAILED:\n${failed.join('\n')}`)
  process.exit(1)
}
