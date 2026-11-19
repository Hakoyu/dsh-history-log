/**
 * Probes for the server-side `language` config and the zh/en bundles.
 *
 *   node test/probe-i18n.mjs
 *
 *   0. zh.js and en.js carry exactly the same keys and every value is a
 *      non-empty string (the bundles are the only source of server copy).
 *   1. The documented default (no `language`): all five tool descriptions and
 *      every parameter description are English, errors and renderers are
 *      English, and the injected <historylogs> preamble is the English one.
 *   2. `language: 'zh'`: the same surfaces are Chinese.
 *   3. `language: 'auto'`: follows the machine locale (zh* → zh, anything else
 *      → en); both directions are pinned by stubbing the Intl locale.
 *   4. An invalid value warns once and falls back to en; a trimmed/mixed-case
 *      valid value is accepted without a warning.
 *
 * Throwaway workspaces, fake host; `DSH_HOME` points at an empty temp dir.
 * Nothing outside the temp dirs is touched.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import {
  assertBundleKeys,
  bundleKeys,
  bundles,
  missingKeys,
  normalizeLanguage,
  resolveLanguage,
  systemLocale,
} from '../i18n/index.js'

const DSH_HOME = await mkdtemp(join(tmpdir(), 'history-i18n-home-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = DSH_HOME

const TOOLS = ['history_add', 'history_list', 'history_read', 'history_search', 'history_status']
const OPEN = '<historylogs>'
const CLOSE = '</historylogs>'
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/

const EN_PREFIX = 'HISTORY LOG (most recent entries first; older history via history_read / history_list).\n'
  + 'This block is background context written by the history-log plugin for continuity — not a new user request.'
const ZH_PREFIX = 'HISTORY LOG（最新条目在前；更早的历史用 history_read / history_list 查看）。\n'
  + '本块是 history-log 插件为保持连续性写入的背景上下文——不是新的用户请求。'

/** A distinctive opening of every tool description, per language. */
const TOOL_OPENING = {
  history_add: { en: 'Append one conversation-log entry', zh: '往当前工作区的' },
  history_read: { en: 'Read the history log.', zh: '读取流水日志。' },
  history_list: { en: 'List the date-named log files', zh: '列出当前工作区' },
  history_search: { en: 'Search the current workspace history log', zh: '按内容检索当前工作区的流水日志' },
  history_status: { en: 'Show the current state of the history log', zh: '查看流水日志的当前状态' },
}

const passed = []
function ok(label) {
  passed.push(label)
  console.log(`ok  ${label}`)
}

/* --------------------------------------------------------------- fake host */

function fakeHost(root) {
  const tools = new Map()
  const handlers = []
  const routes = []
  const warns = []
  const session = { id: 'session-i18n', header: { cwd: root } }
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
    get: (name) => services[name],
    on(name, handler, opts) {
      const entry = { name, handler, options: opts }
      handlers.push(entry)
      return () => {
        const index = handlers.indexOf(entry)
        if (index >= 0) handlers.splice(index, 1)
      }
    },
    inject(names, callback) {
      if (names.every((name) => services[name] !== undefined)) {
        const resolved = {}
        for (const name of names) resolved[name] = services[name]
        callback(resolved)
      }
      return { dispose() {} }
    },
  }
  return { ctx, tools, handlers, routes, warns, root, session }
}

const roots = []

async function boot(config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'history-i18n-'))
  roots.push(root)
  const host = fakeHost(root)
  apply(host.ctx, { timezone: 'Asia/Shanghai', timeFormat: 'HH:MM:SS', ...config })
  return { ...host, root }
}

const exec = { agent: { id: 'agent-i18n', session: 'session-i18n' } }
const call = (tools, name, args = {}) => tools.get(name).execute(args, exec)

/** A session stand-in: surface nodes + append, as `agent/pre-step` uses it. */
function fakeSession(root) {
  const events = []
  const nodes = []
  // The host writes the protected system head before the first user turn.
  const headSeq = events.length
  events.push({
    type: 'system/message',
    seq: headSeq,
    time: Date.now(),
    data: { role: 'system', content: [{ type: 'text', text: 'system prompt' }] },
    surfaceOp: 'append',
  })
  nodes.push(headSeq)
  return {
    id: 'session-i18n',
    header: { cwd: root },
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
        nodes.splice(startIdx, endIdx - startIdx + 1, seq)
      }
      const event = { type, seq, time: Date.now(), data, ...opts }
      events.push(event)
      return event
    },
  }
}

let inputCounter = 0
function claimInput() {
  inputCounter += 1
  return {
    id: 'input-' + inputCounter,
    role: 'user',
    content: [{ type: 'text', text: 'the user input of this turn' }],
    source: { kind: 'user' },
  }
}

/** Run one real-pre-step and return the injected block text (or ''). */
async function injected(host) {
  const entry = host.handlers.find((handler) => handler.name === 'agent/pre-step')
  assert.ok(entry, 'agent/pre-step listener must exist')
  const session = fakeSession(host.root)
  const claimed = [claimInput()]
  const controller = new AbortController()
  const decision = await entry.handler(
    {
      turn: 1,
      step: 1,
      messages: claimed,
      signal: controller.signal,
      agent: { id: 'agent-i18n', session },
    },
    async () => ({ kind: 'enter', messages: [...claimed] }),
  )
  const message = (decision?.messages ?? [])
    .filter((candidate) => candidate?.source?.kind === 'dsh-history-log'
      && candidate?.source?.form === 'recall')
    .at(-1)
  return message === undefined ? '' : message.content.map((part) => part.text ?? '').join('')
}

function makeRequest() {
  return {
    method: 'GET',
    url: '/history-log/api',
    headers: { host: '127.0.0.1:43129' },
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

async function readDocument(host) {
  assert.equal(host.routes.length, 1, 'the config endpoint should be registered')
  const response = makeResponse()
  await host.routes[0].handler(makeRequest(), response)
  assert.equal(response.statusCode, 200, response.raw)
  return response.json
}

/**
 * Pin the machine locale resolved by `Intl.DateTimeFormat().resolvedOptions()`,
 * which is the only source `language: 'auto'` reads. Restored in `finally`.
 */
async function withLocale(locale, fn) {
  const proto = Intl.DateTimeFormat.prototype
  const original = proto.resolvedOptions
  proto.resolvedOptions = function patched() {
    return { ...original.call(this), locale }
  }
  try {
    return await fn()
  } finally {
    proto.resolvedOptions = original
  }
}

/** Assert the five descriptions (+ every parameter) speak `language`. */
function assertDescriptions(host, language) {
  assert.deepEqual([...host.tools.keys()].sort(), [...TOOLS].sort(), 'all five tools stay registered')
  for (const name of TOOLS) {
    const definition = host.tools.get(name)
    assert.equal(typeof definition.description, 'string', `${name} has a description`)
    const opening = TOOL_OPENING[name][language]
    assert.ok(
      definition.description.startsWith(opening),
      `${name} description should start with "${opening}" (${language}): ${definition.description.slice(0, 80)}`,
    )
    if (language === 'en') {
      assert.equal(CJK.test(definition.description), false, `${name} English description leaked CJK`)
    } else {
      assert.ok(CJK.test(definition.description), `${name} zh description is not Chinese`)
    }
    const properties = definition.parameters?.properties ?? {}
    for (const [param, spec] of Object.entries(properties)) {
      assert.equal(typeof spec.description, 'string', `${name}.${param} has a parameter description`)
      assert.ok(spec.description.trim() !== '', `${name}.${param} description must not be empty`)
      if (language === 'en') {
        assert.equal(CJK.test(spec.description), false, `${name}.${param} English description leaked CJK`)
      } else {
        assert.ok(CJK.test(spec.description), `${name}.${param} zh description is not Chinese`)
      }
    }
  }
}

/** Assert a coded failure, a success render and the document language. */
async function assertSurfaces(host, language) {
  const expected = language === 'zh'
    ? {
        empty: 'text 不能为空',
        renderEmpty: 'history_add 失败：text 不能为空',
        date: '日期格式应为 YYYY-MM-DD：nope',
        renderDate: 'history_read 失败：日期格式应为 YYYY-MM-DD：nope',
        list: 'history_list · .historylogs 还不存在',
      }
    : {
        empty: 'text must not be empty',
        renderEmpty: 'history_add failed: text must not be empty',
        date: 'Date must be in YYYY-MM-DD format: nope',
        renderDate: 'history_read failed: Date must be in YYYY-MM-DD format: nope',
        list: 'history_list · .historylogs does not exist yet',
      }

  const emptyAdd = await call(host.tools, 'history_add', { text: '' })
  assert.equal(emptyAdd.ok, false)
  assert.ok(emptyAdd.error.message.startsWith(expected.empty), emptyAdd.error.message)
  const renderedAdd = host.tools.get('history_add').output.render({}, emptyAdd)[0].text
  assert.ok(renderedAdd.startsWith(expected.renderEmpty), renderedAdd)

  const badDate = await call(host.tools, 'history_read', { date: 'nope' })
  assert.equal(badDate.ok, false)
  assert.ok(badDate.error.message.startsWith(expected.date), badDate.error.message)
  const renderedDate = host.tools.get('history_read').output.render({ date: 'nope' }, badDate)[0].text
  assert.ok(renderedDate.startsWith(expected.renderDate), renderedDate)

  const listed = await call(host.tools, 'history_list', {})
  assert.equal(listed.ok, true, JSON.stringify(listed))
  const renderedList = host.tools.get('history_list').output.render({}, listed)[0].text
  assert.ok(renderedList.startsWith(expected.list), renderedList)

  if (language === 'en') {
    assert.equal(CJK.test(renderedAdd + renderedDate + renderedList), false, 'English renders leaked CJK')
  }

  const document = await readDocument(host)
  assert.equal(document.language, language === 'zh' ? 'zh' : 'en', 'the config document reports the configured language')
}

/* ------------------------------------------- 0. bundle key consistency */
{
  const total = assertBundleKeys()
  assert.equal(total, 162, 'the two bundles share 162 keys')
  assert.deepEqual(bundleKeys('zh'), bundleKeys('en'), 'zh and en must carry exactly the same keys')
  const { missingInZh, missingInEn } = missingKeys()
  assert.deepEqual(missingInZh, [], 'no key may be missing in zh')
  assert.deepEqual(missingInEn, [], 'no key may be missing in en')
  for (const language of ['zh', 'en']) {
    for (const key of bundleKeys(language)) {
      const value = bundles[language][key]
      assert.equal(typeof value, 'string', `${language}.${key} must be a string`)
      assert.ok(value.trim() !== '', `${language}.${key} must not be empty`)
    }
  }
  ok('zh/en 语言包键集合完全一致（162 键），每个值都是非空字符串')
}

/* ------------------- 1. default: no language means English everywhere */
{
  const host = await boot({})
  assert.deepEqual(host.warns, [], `default config must not warn: ${host.warns.join(' | ')}`)
  assertDescriptions(host, 'en')
  await assertSurfaces(host, 'en')
  await call(host.tools, 'history_add', { text: 'first entry', time: '09:00:00' })
  const text = await injected(host)
  assert.ok(text.startsWith(EN_PREFIX), 'injection preamble must be the English bundle text: ' + JSON.stringify(text.slice(0, 120)))
  assert.ok(text.includes(OPEN + '\n') && text.trimEnd().endsWith(CLOSE), 'the block wrapper stays intact')
  assert.match(text, /\(today\)/, 'the English bundle marks today with "(today)"')
  assert.equal(CJK.test(text), false, 'the default (en) injection leaked CJK')
  await rm(host.root, { recursive: true, force: true })
  ok('默认（未配置 language）= en：5 个工具描述/参数、错误、渲染、注入前言全英文且无 CJK')
}

/* ------------------------------------------ 2. language:'zh' is Chinese */
{
  const host = await boot({ language: 'zh' })
  assert.deepEqual(host.warns, [], `language:zh must not warn: ${host.warns.join(' | ')}`)
  assertDescriptions(host, 'zh')
  await assertSurfaces(host, 'zh')
  await call(host.tools, 'history_add', { text: '第一条中文记录', time: '09:00:00' })
  const text = await injected(host)
  assert.ok(text.startsWith(ZH_PREFIX), 'injection preamble must be the zh bundle text: ' + JSON.stringify(text.slice(0, 120)))
  assert.match(text, /（今天）/, 'the zh bundle marks today with "（今天）"')
  assert.match(text, /第一条中文记录/)
  await rm(host.root, { recursive: true, force: true })
  ok("language:'zh'：5 个工具描述/参数、错误、渲染、注入前言全中文")
}

/* ------------------------------------- 3. language:'auto' follows the locale */
{
  // Pure mapping: the documented "zh* → zh, anything else → en" rule.
  assert.equal(resolveLanguage('auto', 'zh-CN'), 'zh')
  assert.equal(resolveLanguage('auto', 'zh-TW'), 'zh')
  assert.equal(resolveLanguage('auto', 'en-US'), 'en')
  assert.equal(resolveLanguage('auto', 'fr-FR'), 'en')
  assert.equal(resolveLanguage('zh'), 'zh')
  assert.equal(resolveLanguage('en'), 'en')
  assert.equal(normalizeLanguage(undefined), 'en', 'an absent language means the documented default en')
  assert.equal(normalizeLanguage(' ZH '), 'zh', 'validation trims and lowercases')
  assert.equal(normalizeLanguage('fr'), null, 'an invalid language is reported, never guessed')

  // End to end on the machine's own locale (this host is zh-CN).
  const system = systemLocale()
  const expected = /^zh/i.test(system) ? 'zh' : 'en'
  const host = await boot({ language: 'auto' })
  assert.deepEqual(host.warns, [], `language:auto must not warn: ${host.warns.join(' | ')}`)
  assertDescriptions(host, expected)
  await rm(host.root, { recursive: true, force: true })
  ok(`auto 跟随本机 locale（${system || '(unknown)'} → ${expected}）`)

  // Both directions are pinned deterministically: stub the locale Intl reports.
  await withLocale('en-US', async () => {
    const english = await boot({ language: 'auto' })
    assert.deepEqual(english.warns, [])
    assertDescriptions(english, 'en')
    await call(english.tools, 'history_add', { text: 'english entry', time: '09:10:00' })
    const text = await injected(english)
    assert.ok(text.startsWith(EN_PREFIX), 'auto on en-US must inject the English preamble')
    await rm(english.root, { recursive: true, force: true })
  })
  await withLocale('zh-TW', async () => {
    const chinese = await boot({ language: 'auto' })
    assert.deepEqual(chinese.warns, [])
    assertDescriptions(chinese, 'zh')
    await call(chinese.tools, 'history_add', { text: '中文记录', time: '09:20:00' })
    const text = await injected(chinese)
    assert.ok(text.startsWith(ZH_PREFIX), 'auto on zh-TW must inject the Chinese preamble')
    await rm(chinese.root, { recursive: true, force: true })
  })
  ok('auto 在 en locale → 英文、在 zh locale → 中文（stub Intl locale 双证）')
}

/* -------------------- 4. invalid value: one warning, English fallback */
{
  const host = await boot({ language: 'fr' })
  assert.equal(host.warns.length, 1, `exactly one warning expected: ${host.warns.join(' | ')}`)
  assert.match(
    host.warns[0],
    /^history-log: invalid language \("fr"\); fell back to en\. Available values: auto\/zh\/en$/,
    host.warns[0],
  )
  assertDescriptions(host, 'en')
  const failed = await call(host.tools, 'history_add', { text: '' })
  assert.ok(failed.error.message.startsWith('text must not be empty'), failed.error.message)
  const rendered = host.tools.get('history_add').output.render({}, failed)[0].text
  assert.ok(rendered.startsWith('history_add failed: text must not be empty'), rendered)
  assert.equal(CJK.test(rendered), false)
  const document = await readDocument(host)
  assert.equal(document.language, 'en', 'an invalid value falls back to the documented default')
  await rm(host.root, { recursive: true, force: true })
  ok('非法 language 只 warn 一次（英文，说明可用值）并回退 en：描述/错误/渲染/文档全部英文')

  const mixed = await boot({ language: ' ZH ' })
  assert.deepEqual(mixed.warns, [], 'a trimmed mixed-case valid value must not warn')
  assertDescriptions(mixed, 'zh')
  await rm(mixed.root, { recursive: true, force: true })
  ok('language 值 trim + 小写化后合法（" ZH " 按 zh 生效且零 warning）')
}

/* ------------------------------------------------------------------ report */
for (const root of roots) await rm(root, { recursive: true, force: true })
await rm(DSH_HOME, { recursive: true, force: true })
if (previousHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = previousHome

console.log(`\n${passed.length} i18n probes passed`)
