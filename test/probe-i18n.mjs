/**
 * Probes for the host-language follow (0.10.0) and the zh/en bundles.
 *
 *   node test/probe-i18n.mjs
 *
 *   0. zh.js and en.js carry exactly the same 160 keys, every value is a
 *      non-empty string, and the removed language-only keys are gone.
 *   1. Host language resolver: settings.describe locale preference first,
 *      configEditor locale entry second, system locale fallback; tag mapping
 *      zh/zh-* -> zh, any other language -> en; invalid/missing/throws fall
 *      through silently.
 *   2. Host preference en: tools, errors, renderers and the injected preamble
 *      are English; host preference zh: the same surfaces are Chinese; the
 *      config document carries no language key.
 *   3. Legacy `language` config is ignored without a warning; POSTed language
 *      is ignored; saving removes the old profile key.
 *   4. Hot update: settings/document-updated('locale') and
 *      app-boot/config-reload switch the translator, renderers, injected
 *      preamble, config handler messages and re-register all five tools (with
 *      when/guarded access control intact); same-language events are no-ops;
 *      plugin dispose removes the listeners and tool registrations.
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
  languageFromTag,
  missingKeys,
  resolveHostLanguage,
  systemLocale,
} from '../i18n/index.js'

const DSH_HOME = await mkdtemp(join(tmpdir(), 'history-i18n-home-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = DSH_HOME

const TOOLS = ['history_add', 'history_list', 'history_read', 'history_search', 'history_status']
const TOOL_ORDER = ['history_add', 'history_read', 'history_list', 'history_search', 'history_status']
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

function makeEditor(initial) {
  let config = { ...initial }
  const edits = []
  return {
    entries: () => [{ options: { id: 'history-log', name: '@local/dsh-history-log', config } }],
    async edit(entry, update) {
      const next = update(entry.options.config)
      config = next
      entry.options.config = next
      edits.push(next)
      return next
    },
    get config() {
      return config
    },
    edits,
  }
}

function fakeHost(root, options = {}) {
  const tools = new Map()
  const registrationLog = []
  const handlers = []
  const routes = []
  const warns = []
  const effectCleanups = []
  const session = { id: 'session-i18n', header: { cwd: root } }
  const state = {
    preference: Object.hasOwn(options, 'preference') ? options.preference : 'zh',
  }
  const settings = {
    describe(describeOptions) {
      if (describeOptions?.redactSecrets !== true) throw new Error('settings.describe expects { redactSecrets: true }')
      const value = state.preference === undefined ? {} : { preference: state.preference }
      return [{ ns: 'locale', value }]
    },
  }
  const services = {
    sessions: { get: (id) => (id === session.id ? session : null) },
    settings,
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
  if (options.configEditor !== undefined) services.configEditor = options.configEditor
  const ctx = {
    logger: { info() {}, warn: (message) => warns.push(String(message)), error() {} },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effectCleanups.push(dispose)
      return dispose
    },
    tools: {
      register(definition, registerOptions) {
        tools.set(definition.name, definition)
        const record = { name: definition.name, when: registerOptions?.when, alive: true }
        registrationLog.push(record)
        return () => {
          if (!record.alive) return
          record.alive = false
          if (tools.get(definition.name) === definition) tools.delete(definition.name)
        }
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
  const host = {
    ctx, tools, registrationLog, handlers, routes, warns, root, session, state,
    emit(name, ...args) {
      for (const entry of handlers.slice()) {
        if (entry.name === name) entry.handler(...args)
      }
    },
    setPreference(next) {
      state.preference = next
    },
    dispose() {
      for (const dispose of effectCleanups.splice(0).reverse()) {
        try {
          dispose()
        } catch {
          /* keep disposing the rest */
        }
      }
    },
  }
  return host
}

const roots = []

async function boot(config = {}, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'history-i18n-'))
  roots.push(root)
  const host = fakeHost(root, options)
  apply(host.ctx, { timezone: 'Asia/Shanghai', timeFormat: 'HH:MM:SS', ...config })
  return { ...host, root }
}

const exec = { agent: { id: 'agent-i18n', session: 'session-i18n' } }
const same = (tools, name, args = {}, execContext = exec) => tools.get(name).execute(args, execContext)

/** A session stand-in: surface nodes + append, as `agent/pre-step` uses it. */
function fakeSession(root) {
  const events = []
  const nodes = []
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

function makeRequest({ method = 'GET', headers = {}, body = undefined } = {}) {
  return {
    method,
    url: '/history-log/api',
    headers: { host: '127.0.0.1:43129', ...headers },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body, 'utf8')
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

async function request(host, options = {}) {
  assert.equal(host.routes.length, 1, 'the config endpoint should be registered')
  const response = makeResponse()
  await host.routes[0].handler(makeRequest(options), response)
  response.status = response.statusCode
  return response
}

async function readDocument(host) {
  const response = await request(host)
  assert.equal(response.status, 200, response.raw)
  return response.json
}

/**
 * Pin the machine locale resolved by `Intl.DateTimeFormat().resolvedOptions()`,
 * the last fallback of the host language resolver. Restored in `finally`.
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

/** Assert a coded failure, a success render and the document (no language key). */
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

  const emptyAdd = await same(host.tools, 'history_add', { text: '' })
  assert.equal(emptyAdd.ok, false)
  assert.ok(emptyAdd.error.message.startsWith(expected.empty), emptyAdd.error.message)
  const renderedAdd = host.tools.get('history_add').output.render({}, emptyAdd)[0].text
  assert.ok(renderedAdd.startsWith(expected.renderEmpty), renderedAdd)

  const badDate = await same(host.tools, 'history_read', { date: 'nope' })
  assert.equal(badDate.ok, false)
  assert.ok(badDate.error.message.startsWith(expected.date), badDate.error.message)
  const renderedDate = host.tools.get('history_read').output.render({ date: 'nope' }, badDate)[0].text
  assert.ok(renderedDate.startsWith(expected.renderDate), renderedDate)

  const listed = await same(host.tools, 'history_list', {})
  assert.equal(listed.ok, true, JSON.stringify(listed))
  const renderedList = host.tools.get('history_list').output.render({}, listed)[0].text
  assert.ok(renderedList.startsWith(expected.list), renderedList)

  if (language === 'en') {
    assert.equal(CJK.test(renderedAdd + renderedDate + renderedList), false, 'English renders leaked CJK')
  }

  const document = await readDocument(host)
  assert.equal('language' in document, false, 'the config document no longer reports a language')
  assert.equal('language' in document.settings, false, 'the settings copy no longer reports a language')
}

/* ------------------------------------------- 0. bundle key consistency */
{
  const total = assertBundleKeys()
  assert.equal(total, 160, 'the two bundles share 160 keys')
  assert.deepEqual(bundleKeys('zh'), bundleKeys('en'), 'zh and en must carry exactly the same keys')
  const { missingInZh, missingInEn } = missingKeys()
  assert.deepEqual(missingInZh, [], 'no key may be missing in zh')
  assert.deepEqual(missingInEn, [], 'no key may be missing in en')
  for (const language of ['zh', 'en']) {
    assert.equal(Object.hasOwn(bundles[language], 'warn.language'), false, `${language} drops warn.language`)
    assert.equal(Object.hasOwn(bundles[language], 'error.config.language'), false, `${language} drops error.config.language`)
    for (const key of bundleKeys(language)) {
      const value = bundles[language][key]
      assert.equal(typeof value, 'string', `${language}.${key} must be a string`)
      assert.ok(value.trim() !== '', `${language}.${key} must not be empty`)
    }
  }
  ok('zh/en 语言包键集合完全一致（160 键），语言专用键已删除，每个值都是非空字符串')
}

/* ------------------------------------------------ 1. host language resolver */
{
  // Tag mapping: trim + lowercase; zh / zh-* -> zh; every other tag -> en.
  assert.equal(languageFromTag('zh'), 'zh')
  assert.equal(languageFromTag(' ZH '), 'zh')
  assert.equal(languageFromTag('zh-CN'), 'zh')
  assert.equal(languageFromTag('zh-TW'), 'zh')
  assert.equal(languageFromTag('zh-Hans-CN'), 'zh')
  assert.equal(languageFromTag('en'), 'en')
  assert.equal(languageFromTag('EN-us'), 'en')
  for (const other of ['ja', 'ja-JP', 'es', 'fr', 'de', 'ru', 'pt-BR']) {
    assert.equal(languageFromTag(other), 'en', `${other} maps to en (only zh/en bundles ship)`)
  }
  assert.equal(languageFromTag(undefined), null)
  assert.equal(languageFromTag(null), null)
  assert.equal(languageFromTag(123), null)
  assert.equal(languageFromTag({}), null)
  assert.equal(languageFromTag('   '), null)

  const ctxWith = (services = {}) => ({ get: (name) => services[name] })
  const settingsOf = (preference) => ({
    describe: (options) => {
      assert.equal(options?.redactSecrets, true, 'describe must ask for redacted secrets')
      return [{ ns: 'locale', value: preference === undefined ? {} : { preference } }]
    },
  })
  const editorOf = (preference, matchBy = 'id') => ({
    entries: () => [{
      options: matchBy === 'id'
        ? { id: 'locale', name: 'some-other-name', config: { preference } }
        : { id: 'other', name: '@deepseek-ai/dsh-client-locale', config: { preference } },
    }],
  })

  // Priority: settings.describe wins over configEditor and the system locale.
  await withLocale('en-US', async () => {
    const ctx = ctxWith({ settings: settingsOf('zh'), configEditor: editorOf('en') })
    assert.equal(resolveHostLanguage(ctx), 'zh', 'settings preference beats configEditor/system')
  })
  // configEditor is the second source when settings has no locale row/preference.
  for (const matchBy of ['id', 'name']) {
    const ctx = ctxWith({ settings: settingsOf(undefined), configEditor: editorOf('zh', matchBy) })
    assert.equal(resolveHostLanguage(ctx), 'zh', `configEditor matched by ${matchBy}`)
  }
  assert.equal(
    resolveHostLanguage(ctxWith({ settings: { describe: () => [] }, configEditor: editorOf('zh') })),
    'zh',
    'a settings list without the locale row falls through to configEditor',
  )
  // A settings read error falls through silently to configEditor, never throws.
  assert.equal(
    resolveHostLanguage(ctxWith({
      settings: { describe: () => { throw new Error('settings unavailable') } },
      configEditor: editorOf('zh'),
    })),
    'zh',
    'a throwing settings.describe falls through to configEditor',
  )
  await withLocale('zh-CN', async () => {
    assert.equal(
      resolveHostLanguage(ctxWith({
        configEditor: { entries: () => { throw new Error('editor unavailable') } },
      })),
      'zh',
      'a throwing configEditor falls through to the system locale',
    )
  })
  // Invalid preferences (non-string / blank) are skipped, silently.
  for (const invalid of [123, true, {}, '', '   ', null]) {
    assert.equal(
      resolveHostLanguage(ctxWith({ settings: settingsOf(invalid), configEditor: editorOf('zh') })),
      'zh',
      `invalid preference ${JSON.stringify(invalid)} falls through to configEditor`,
    )
  }
  // Non-zh languages sit at the settings level and map to en (no further fallback).
  await withLocale('zh-CN', async () => {
    assert.equal(
      resolveHostLanguage(ctxWith({ settings: settingsOf('ja'), configEditor: editorOf('zh') })),
      'en',
      'ja preference maps to en instead of falling back to zh',
    )
    assert.equal(
      resolveHostLanguage(ctxWith({ settings: settingsOf('zh-CN') })),
      'zh',
      'zh-CN preference maps to zh',
    )
  })
  // No services at all (or no ctx): fall back to the system locale.
  await withLocale('zh-CN', async () => {
    assert.equal(resolveHostLanguage(ctxWith({})), 'zh', 'system zh-CN -> zh')
    assert.equal(resolveHostLanguage(undefined), 'zh', 'no ctx -> system zh-CN -> zh')
  })
  await withLocale('en-US', async () => {
    assert.equal(resolveHostLanguage(ctxWith({})), 'en', 'system en-US -> en')
  })
  await withLocale('de-DE', async () => {
    assert.equal(resolveHostLanguage(ctxWith({})), 'en', 'system de-DE -> en')
  })
  await withLocale('', async () => {
    assert.equal(resolveHostLanguage(ctxWith({})), 'en', 'an unreadable system locale ends at en')
  })
  assert.equal(typeof systemLocale(), 'string')
  ok('宿主语言解析：settings → configEditor → 系统回退；非法/异常静默；zh* → zh 其余 → en')
}

/* ------------------- 2. host preference en: English everywhere, no language key */
{
  const host = await boot({}, { preference: 'en' })
  assert.deepEqual(host.warns, [], `en host must not warn: ${host.warns.join(' | ')}`)
  assertDescriptions(host, 'en')
  await assertSurfaces(host, 'en')
  await same(host.tools, 'history_add', { text: 'first entry', time: '09:00:00' })
  const text = await injected(host)
  assert.ok(text.startsWith(EN_PREFIX), 'injection preamble must be the English bundle text: ' + JSON.stringify(text.slice(0, 120)))
  assert.ok(text.includes(OPEN + '\n') && text.trimEnd().endsWith(CLOSE), 'the block wrapper stays intact')
  assert.match(text, /\(today\)/, 'the English bundle marks today with "(today)"')
  assert.equal(CJK.test(text), false, 'the en injection leaked CJK')
  ok('宿主 preference=en：5 个工具描述/参数、错误、渲染、注入前言全英文且无 CJK；文档无 language')
}

/* ------------------------------------------ 3. host preference zh is Chinese */
{
  const host = await boot({}, { preference: 'zh' })
  assert.deepEqual(host.warns, [], `zh host must not warn: ${host.warns.join(' | ')}`)
  assertDescriptions(host, 'zh')
  await assertSurfaces(host, 'zh')
  await same(host.tools, 'history_add', { text: '第一条中文记录', time: '09:00:00' })
  const text = await injected(host)
  assert.ok(text.startsWith(ZH_PREFIX), 'injection preamble must be the zh bundle text: ' + JSON.stringify(text.slice(0, 120)))
  assert.match(text, /（今天）/, 'the zh bundle marks today with "（今天）"')
  assert.match(text, /第一条中文记录/)
  ok('宿主 preference=zh：5 个工具描述/参数、错误、渲染、注入前言全中文；文档无 language')
}

/* ------------------- 4. legacy language config and API compatibility */
{
  const legacyProfile = {
    language: 'en',
    historiesInjection: { enabled: true, entries: 10, days: 7, maxChars: 4000 },
    dir: '.historylogs',
    timezone: 'Asia/Shanghai',
    timeFormat: 'HH:MM:SS',
    maxChars: 100,
    readEntries: 30,
    recentEntries: 10,
    recentDays: 31,
    listLimit: 30,
    search: { limit: 20, days: 30, maxLines: 200000 },
    guard: true,
    allowSubagents: false,
  }
  const editor = makeEditor(legacyProfile)
  const host = await boot({ language: 'fr' }, { preference: 'zh', configEditor: editor })
  assert.deepEqual(host.warns, [], `legacy config.language must not warn: ${host.warns.join(' | ')}`)
  assertDescriptions(host, 'zh')
  const document = await readDocument(host)
  assert.equal('language' in document, false, 'GET omits language even when the profile carries it')
  assert.equal('language' in document.settings, false, 'GET settings copy omits language')
  assert.equal(document.dir, '.historylogs')

  // Old client POSTs the whole document including language: ignored, saved, cleaned.
  const posted = await request(host, {
    method: 'POST',
    headers: { host: '127.0.0.1:43129', 'content-type': 'application/json' },
    body: JSON.stringify({ ...document, dir: '.logs', language: 'fr' }),
  })
  assert.equal(posted.status, 200, posted.raw)
  assert.equal(posted.json.dir, '.logs')
  assert.equal('language' in posted.json, false, 'a POSTed language is not echoed back')
  assert.equal(editor.edits.length, 1, 'the write happened')
  assert.equal(editor.edits[0].dir, '.logs')
  assert.equal('language' in editor.edits[0], false, 'saving deletes the old language key from the profile')
  assert.equal('language' in editor.config, false, 'the live profile no longer carries language')

  // A POST carrying only language has no writable key: ignored, no language error.
  const onlyLegacy = await request(host, {
    method: 'POST',
    headers: { host: '127.0.0.1:43129', 'content-type': 'application/json' },
    body: JSON.stringify({ language: 'fr' }),
  })
  assert.equal(onlyLegacy.status, 400, onlyLegacy.raw)
  assert.equal(onlyLegacy.json.error, '请求体里没有可写入的配置项', onlyLegacy.raw)
  assert.equal(editor.edits.length, 1, 'an ignored language-only POST writes nothing')

  // Legacy language: zh with an en host must still speak English, no warning.
  const english = await boot({ language: 'zh' }, { preference: 'en' })
  assert.deepEqual(english.warns, [], 'a valid legacy language must not warn either')
  assertDescriptions(english, 'en')
  const englishSurfaces = await same(english.tools, 'history_add', { text: '' })
  assert.ok(englishSurfaces.error.message.startsWith('text must not be empty'), englishSurfaces.error.message)
  ok('旧 language 配置被静默忽略；GET 无 language；POST 带 language 被忽略并保存；保存清理 profile 旧键')
}

/* ------------------- 5. hot update: translator, tools, injection, handler */
{
  const editor = makeEditor({
    historiesInjection: { enabled: true, entries: 10, days: 7, maxChars: 4000 },
    dir: '.historylogs',
    timezone: 'Asia/Shanghai',
    timeFormat: 'HH:MM:SS',
    maxChars: 100,
    readEntries: 30,
    recentEntries: 10,
    recentDays: 31,
    listLimit: 30,
    search: { limit: 20, days: 30, maxLines: 200000 },
    guard: true,
    allowSubagents: false,
  })
  const host = await boot({}, { preference: 'zh', configEditor: editor })
  assert.deepEqual(host.warns, [], host.warns.join(' | '))
  assert.equal(host.registrationLog.length, 5, 'five tools registered at apply')
  assert.deepEqual([...host.tools.keys()], TOOL_ORDER, 'tool registration order')
  assert.ok(host.handlers.some((entry) => entry.name === 'settings/document-updated'), 'locale listener')
  assert.ok(host.handlers.some((entry) => entry.name === 'app-boot/config-reload'), 'config-reload listener')
  assertDescriptions(host, 'zh')
  const initialWhen = host.registrationLog[0].when
  assert.equal(typeof initialWhen, 'function')
  for (const record of host.registrationLog) assert.equal(record.when, initialWhen, 'all tools share one when')

  // Events with an unchanged language (or another namespace) are no-ops.
  host.emit('settings/document-updated', 'theme', 2)
  assert.equal(host.registrationLog.length, 5, 'another namespace does not touch tools')
  host.emit('settings/document-updated', 'locale', 3)
  assert.equal(host.registrationLog.length, 5, 'same language is a no-op')
  host.emit('app-boot/config-reload')
  assert.equal(host.registrationLog.length, 5, 'config-reload with the same language is a no-op')
  assertDescriptions(host, 'zh')

  // Change the host preference and fire the settings event: switch to en.
  host.setPreference('en')
  host.emit('settings/document-updated', 'theme', 4)
  assert.equal(host.registrationLog.length, 5, 'still a no-op while the locale namespace is untouched')
  assertDescriptions(host, 'zh')
  host.emit('settings/document-updated', 'locale', 5)
  assert.equal(host.registrationLog.length, 10, 'five tools disposed and re-registered once')
  assert.equal(host.tools.size, 5, 'still exactly five live tools')
  assert.deepEqual([...host.tools.keys()], TOOL_ORDER, 'registration order preserved after refresh')
  assertDescriptions(host, 'en')
  await assertSurfaces(host, 'en')
  const newWhen = host.registrationLog[5].when
  assert.equal(typeof newWhen, 'function')
  for (const record of host.registrationLog.slice(5)) {
    assert.equal(record.when, newWhen, 'the re-registered tools share one when')
  }
  assert.equal(newWhen({ agent: { id: 'main', session: { id: 's', header: { delegationDepth: 0 } } } }), true, 'when admits the main agent')
  assert.equal(newWhen({ agent: { id: 'child', session: { id: 's', header: { delegationDepth: 1 } } } }), false, 'when hides the tools from subagents')

  // The guarded execute uses the new language for subagent denial too.
  const childExec = { agent: { id: 'child', session: { id: 'child', header: { delegationDepth: 1 } } } }
  const denied = await same(host.tools, 'history_add', { text: '子代理调用' }, childExec)
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'ESUBAGENT')
  assert.ok(denied.error.message.startsWith('Subagents are not allowed to use history-log'), denied.error.message)
  assert.equal(CJK.test(denied.error.message), false, 'English denial leaked CJK')

  // Rendering and injection follow the switched translator.
  const emptyAdd = await same(host.tools, 'history_add', { text: '' })
  const rendered = host.tools.get('history_add').output.render({}, emptyAdd)[0].text
  assert.ok(rendered.startsWith('history_add failed: text must not be empty'), rendered)
  await same(host.tools, 'history_add', { text: 'after switch', time: '09:30:00' })
  const injectionEn = await injected(host)
  assert.ok(injectionEn.startsWith(EN_PREFIX), 'injection follows the hot switched language')
  assert.equal(CJK.test(injectionEn), false, 'English injection leaked CJK')

  // The config handler uses the current translator (no stale cross-request t).
  const badPost = await request(host, {
    method: 'POST',
    headers: { host: '127.0.0.1:43129', 'content-type': 'application/json' },
    body: JSON.stringify({ dir: '   ' }),
  })
  assert.equal(badPost.status, 400, badPost.raw)
  assert.equal(badPost.json.error, 'dir must not be empty', badPost.raw)

  // switch back to zh through the settings event.
  host.setPreference('zh')
  host.emit('settings/document-updated', 'locale', 6)
  assert.equal(host.registrationLog.length, 15, 'switching back re-registers the five tools again')
  assertDescriptions(host, 'zh')
  assert.deepEqual([...host.tools.keys()], TOOL_ORDER, 'order preserved when switching back')
  const emptyZh = await same(host.tools, 'history_add', { text: '' })
  assert.ok(emptyZh.error.message.startsWith('text 不能为空'), emptyZh.error.message)
  await same(host.tools, 'history_add', { text: '切回中文', time: '09:40:00' })
  assert.ok((await injected(host)).startsWith(ZH_PREFIX), 'injection follows the switch back to zh')

  // app-boot/config-reload is the fallback path (e.g. settings event unavailable).
  host.setPreference('en')
  host.emit('app-boot/config-reload')
  assert.equal(host.registrationLog.length, 20, 'config-reload also re-registers the tools')
  assertDescriptions(host, 'en')
  assert.equal(host.registrationLog.filter((record) => record.alive).length, 5, 'only the newest five stay alive')

  // Plugin unload: tools and language listeners are cleaned up together.
  host.dispose()
  assert.equal(host.tools.size, 0, 'dispose removes all five tool registrations')
  assert.equal(host.registrationLog.some((record) => record.alive), false, 'no live registration remains')
  assert.equal(host.handlers.some((entry) => entry.name === 'settings/document-updated'), false, 'locale listener removed on dispose')
  assert.equal(host.handlers.some((entry) => entry.name === 'app-boot/config-reload'), false, 'config-reload listener removed on dispose')
  host.setPreference('zh')
  host.emit('settings/document-updated', 'locale', 7)
  assert.equal(host.registrationLog.length, 20, 'events after dispose do nothing')
  assert.equal(host.tools.size, 0, 'no tool comes back after dispose')
  ok('热更新：事件切换 translator/渲染/注入/配置文案，5 工具同顺序重注册且 when/ESUBAGENT 保持；同值 no-op；dispose 清理监听与注册')
}

/* ------------------------------------------------------------------ report */
for (const root of roots) await rm(root, { recursive: true, force: true })
await rm(DSH_HOME, { recursive: true, force: true })
if (previousHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = previousHome

console.log(`\n${passed.length} i18n probes passed`)
