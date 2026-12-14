// Offline probe for the settings-nav icon DOM injection in client.js.
// Uses fake document / MutationObserver / rAF, so it needs neither React nor a browser.
//
//   node test/probe-nav-icon.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const source = readFileSync(join(ROOT, 'client.js'), 'utf8')
const MARKER = 'data-dsh-history-log-settings-nav'

const lines = []
const check = (name, ok, detail = '') => lines.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)

function loadClient(documentValue) {
  let spec = null
  const window = { __ModuleLoader__: { load(next) { spec = next } } }
  const requireStub = (name) => {
    if (name === 'react') {
      return {
        createElement: (...args) => args,
        useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
        useRef: (value) => ({ current: value }),
        useEffect: () => {},
      }
    }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return {}
    throw new Error(name)
  }
  new Function('window', 'document', source)(window, documentValue)
  if (spec === null) throw new Error('client.js did not register')
  return spec.factory(requireStub)
}

class FakeButton {
  constructor(text) {
    this.textContent = text
    this.attributes = new Map()
  }
  hasAttribute(name) { return this.attributes.has(name) }
  setAttribute(name, value) { this.attributes.set(name, String(value)) }
  removeAttribute(name) { this.attributes.delete(name) }
}

class FakeMutationObserver {
  constructor(callback) {
    this.callback = callback
    this.options = null
    this.target = null
    this.disconnected = false
  }
  observe(target, options) {
    this.target = target
    this.options = options
  }
  disconnect() { this.disconnected = true }
}

function installFakeObservers() {
  const state = { observers: [], frames: new Map(), nextFrame: 1, rafCalls: 0, cancelled: [] }
  globalThis.MutationObserver = class extends FakeMutationObserver {
    constructor(callback) {
      super(callback)
      state.observers.push(this)
    }
  }
  globalThis.requestAnimationFrame = (callback) => {
    const id = state.nextFrame++
    state.frames.set(id, callback)
    state.rafCalls += 1
    return id
  }
  globalThis.cancelAnimationFrame = (id) => {
    state.cancelled.push(id)
    state.frames.delete(id)
  }
  state.flush = () => {
    const entries = [...state.frames.entries()]
    state.frames.clear()
    for (const [, callback] of entries) callback()
  }
  return state
}

function makeDocument(marker) {
  const appended = []
  const buttons = [
    new FakeButton('历史日志'),
    new FakeButton('History Log'),
    new FakeButton('通用设置'),
    new FakeButton(' 电脑控制 '),
  ]
  const dialog = { querySelectorAll: (selector) => (selector === 'nav button' ? buttons : []) }
  const body = { tag: 'body' }
  const document = {
    body,
    querySelectorAll: (selector) => {
      if (selector === '[role="dialog"]') return [dialog]
      if (selector === '[' + marker + ']') return buttons.filter((button) => button.hasAttribute(marker))
      return []
    },
    querySelector: (selector) => {
      const match = /style\[data-plugin-css="([^"]+)"\]/.exec(selector)
      if (match === null) return null
      return appended.find((node) => node.dataset?.pluginCss === match[1]) ?? null
    },
    createElement: () => ({ dataset: {}, textContent: '' }),
    head: { appendChild: (node) => appended.push(node) },
  }
  return { document, buttons, dialog, body, appended }
}

// --- 1. direct installNavIcon behaviour -------------------------------------
{
  const env = makeDocument(MARKER)
  const api = loadClient(env.document)
  const test = api.__test
  check('the marker and both labels are exported', test.NAV_ICON_MARKER === MARKER && test.NAV_ICON_LABELS.join('|') === '历史日志|History Log')
  const observers = installFakeObservers()
  const dispose = test.installNavIcon()
  const [zhButton, enButton, otherButton, spacedButton] = env.buttons
  check('the Chinese label row is marked', zhButton.hasAttribute(MARKER))
  check('the English label row is marked', enButton.hasAttribute(MARKER))
  check('unrelated or padded labels stay unmarked', !otherButton.hasAttribute(MARKER) && !spacedButton.hasAttribute(MARKER))
  check('installNavIcon injects no extra style tag', env.appended.length === 0, String(env.appended.length))
  check('the observer watches document.body with childList/subtree/characterData', observers.observers.length === 1 && observers.observers[0].target === env.body && observers.observers[0].options?.childList === true && observers.observers[0].options?.subtree === true && observers.observers[0].options?.characterData === true)
  const observer = observers.observers[0]
  observer.callback()
  observer.callback()
  check('mutation bursts coalesce into one animation frame', observers.rafCalls === 1 && observers.frames.size === 1, String(observers.rafCalls))
  env.buttons[0].textContent = '通用设置'
  const added = new FakeButton('History Log')
  env.buttons.push(added)
  observers.flush()
  check('a re-sync removes the marker from a renamed row', !zhButton.hasAttribute(MARKER))
  check('a re-sync marks a newly added matching row', added.hasAttribute(MARKER) && enButton.hasAttribute(MARKER))
  observer.callback()
  check('a later mutation schedules another frame', observers.frames.size === 1)
  dispose()
  check('dispose disconnects the observer and cancels the pending frame', observer.disconnected && observers.frames.size === 0 && observers.cancelled.length === 1)
  check('dispose removes every marker attribute', env.buttons.every((button) => !button.hasAttribute(MARKER)))
}

// --- 2. apply hooks the installer through ctx.effect ------------------------
{
  const env = makeDocument(MARKER)
  const api = loadClient(env.document)
  const observers = installFakeObservers()
  const effectLabels = []
  const disposers = []
  const ctx = {
    get: () => null,
    effect: (fn, label) => {
      effectLabels.push(label)
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    slots: { inject: (key, callback) => { callback(); return () => {} }, register: () => () => {} },
  }
  api.apply(ctx)
  check('apply registers the nav icon effect', effectLabels.some((label) => String(label).includes('nav icon')), effectLabels.join(','))
  check('apply still appends exactly one style tag', env.appended.length === 1 && env.appended[0].textContent.includes('[data-dsh-history-log-settings-nav]::before'), String(env.appended.length))
  check('apply marks both matching nav rows', env.buttons[0].hasAttribute(MARKER) && env.buttons[1].hasAttribute(MARKER))
  for (const dispose of disposers) dispose()
  check('disposing the effects removes the markers and disconnects the observer', env.buttons.every((button) => !button.hasAttribute(MARKER)) && observers.observers.every((observer) => observer.disconnected))
}

// --- 3. safe skips without a document or MutationObserver -------------------
{
  const api = loadClient(undefined)
  let dispose = null
  let threw = false
  try {
    dispose = api.__test.installNavIcon()
  } catch {
    threw = true
  }
  check('installNavIcon skips safely when document is undefined', threw === false && typeof dispose === 'function')
  if (typeof dispose === 'function') dispose()
}

{
  const env = makeDocument(MARKER)
  const api = loadClient(env.document)
  const observers = installFakeObservers()
  delete globalThis.MutationObserver
  let threw = false
  let dispose = null
  try {
    dispose = api.__test.installNavIcon()
  } catch {
    threw = true
  }
  check('installNavIcon still syncs when MutationObserver is unavailable', threw === false && env.buttons[0].hasAttribute(MARKER) && env.buttons[1].hasAttribute(MARKER) && observers.observers.length === 0)
  if (typeof dispose === 'function') dispose()
  check('its disposer still clears markers without an observer', env.buttons.every((button) => !button.hasAttribute(MARKER)))
}

// --- report -----------------------------------------------------------------
const failed = lines.filter((line) => line.startsWith('FAIL'))
console.log(lines.join('\n'))
console.log(`\n${lines.length - failed.length}/${lines.length} checks passed`)
if (failed.length > 0) {
  console.error(`\nFAILED:\n${failed.join('\n')}`)
  process.exit(1)
}
