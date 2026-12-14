/**
 * dsh-history-log — turn-by-turn conversation history for a workspace.
 *
 * `history_add` appends one formatted summary per record and enforces the
 * format, the length, the workspace boundary and the secret guard; its tool
 * description carries the logging rule (at least once per user turn, and again
 * for each extra event — subagents do not get the tools by default).
 *
 * A turn may append several entries; the clock format is configurable
 * (`[HH:mm:ss]` by default); entries are length-capped on read.
 *
 * Files keep this shape:
 *
 *   <workspace>/.historylogs/<YYYY-MM-DD>.md
 *
 *   # 2026-11-02
 *
 *   [19:49:05] 用户要什么 + 结果
 *
 * The directory is resolved through the host's working-directory service
 * (`ctx.workingDirectory.ensure(agent, signal)`), so it follows the session
 * even after the user changes directory; the `workspace` config key overrides
 * it, and an empty config keeps following the session directory.
 *
 * No host packages are imported: only `node:fs`, `node:path`, `node:crypto`
 * and the local `./i18n` language packs (zero third-party dependencies).
 */

import {
  promises as fsp,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

import { createTranslator, resolveHostLanguage } from './i18n/index.js'

export const name = 'dsh-history-log'

/**
 * The host services this plugin cannot work without. `llm` is deliberately NOT
 * listed: the five tools are useful on their own, and the `<historylogs>` block
 * is appended to the session from an `agent/pre-step` listener (see `apply`),
 * which needs no service.
 */
export const inject = ['tools', 'workingDirectory']

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const FILE_RE = /^(\d{4}-\d{2}-\d{2})\.md$/
/* Read lines produced with any configured clock layout, and hand-edited
 * ones too: 1-2 digit hour, 1-2 digit minute/second, `: . - _ /`/space separators,
 * and any amount of whitespace (including none) after the closing bracket. */
const OLD_ENTRY_RE = /^\[(\d{1,2})[:.\-_ /](\d{1,2})(?:[:.\-_ /](\d{1,2}))?\]\s*(.+)$/
const CLOCK_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/
const TIME_FORMAT_RE = /^HH([:.\-_ /]+)MM(?:([:.\-_ /]+)SS)?$/i

const DEFAULTS = {
  workspace: '',
  dir: '.historylogs',
  timezone: 'Asia/Shanghai',
  timeFormat: 'HH:MM:SS',
  /* Read-side clip: a line longer than this is shown truncated with
   * `...(剩余 n 字)`. Writing is never shortened — the file keeps the whole
   * summary, and `history_read`'s `full:true` always returns all of it. */
  maxChars: 100,
  readEntries: 30,
  recentEntries: 10,
  recentDays: 31,
  listLimit: 30,
  /* `history_search`: how far one call may walk and how much it returns.
   * `searchLimit` caps the hits handed back (the real count is still reported),
   * `searchDays` is the default lookback, `searchMaxLines` bounds the total
   * number of file lines read so a huge log tree cannot stall a turn. */
  searchLimit: 20,
  searchDays: 30,
  searchMaxLines: 200000,
  guard: true,
  /* 子代理访问开关：默认 false 时注册层 `when` 把工具从子代理的 schema 与描述里隐藏
   * （调用即 unknown tool），`guarded.execute` 的 ESUBAGENT 只作宿主不支持 `when`
   * 时的兜底且不落盘；只有严格的 true 才放行，写坏的值（如字符串 "true"）按禁用处理。 */
  allowSubagents: false,
  /* 自动 `<historylogs>` 注入：默认开启（0.7.1 起，主人 2026-11-19 决定）。
   * 只有出现新的真实输入（见 INPUT_KINDS）时，才在该回合第一个 `agent/pre-step`
   * 注入一条插件消息；旧块在同一 step 里用空 `developer/message` 退休，
   * 表面上始终只有一份活块。`entries`/`days`/`maxChars` 决定渲染的多日视图，
   * 外围前言由 i18n 语言包生成（`inject.prefix`），随 DSH 宿主语言设置。
   * 关掉后只退休旧块、不再注入。 */
  historiesInjectionEnabled: true,
  historiesInjectionEntries: 10,
  historiesInjectionDays: 7,
  historiesInjectionMaxChars: 4000,
}

/** The section name; `<historylogs>` wrapper is the payload, the name is ours. */
const HISTORYS_OPEN = '<historylogs>'
const HISTORYS_CLOSE = '</historylogs>'
const HISTORIES_INJECTION_KEYS = ['enabled', 'entries', 'days', 'maxChars']

/**
 * Preamble of every injected block (mirrors mnemon's style: uppercase label, a
 * short parenthetical, then one sentence of framing). The text comes from the
 * `inject.prefix` bundle key, so it follows the DSH host language (en when
 * the host has no preference we can read); it stays fixed for a given
 * language, which keeps the prompt cache warm.
 */

/** `source.form` of a live block (also how `liveInjections` recognises it). */
const HISTORYLOG_FORM = 'recall'

/**
 * `source.form` of the empty `developer/message` that retires a superseded
 * block: it shadows the old node on the surface, derives no model message, and
 * is how a retired block stays recognisable in the append-only log.
 */
const HISTORYLOG_RETIRED_FORM = 'recall-retired'

/** Profile-patch entry id / package name, used to find our row in `configEditor`. */
const ENTRY_ID = 'history-log'
const PACKAGE_NAME = '@local/dsh-history-log'

/* ------------------------------------------------------------------ helpers */

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Compile the configurable clock format (`HH`/`mm`/`ss`, separators are
 * `: . - _ /` or a space). Seconds are optional; hours and minutes are not,
 * so a log line always carries a time that `history_read` can compare.
 * @returns {null | { text: string, hasSeconds: boolean, render: Function, entryRe: RegExp }}
 *   `null` when the format is unusable; `readConfig` then falls back to the
 *   default instead of failing the whole plugin.
 */
function compileTimeFormat(format) {
  const text = String(format ?? DEFAULTS.timeFormat).trim() || DEFAULTS.timeFormat
  const match = TIME_FORMAT_RE.exec(text)
  if (!match) return null
  const hourMinuteSeparator = match[1]
  const minuteSecondSeparator = match[2] ?? ''
  const body = `(?<hour>\\d{2})${escapeRegExp(hourMinuteSeparator)}(?<minute>\\d{2})`
    + (minuteSecondSeparator ? `${escapeRegExp(minuteSecondSeparator)}(?<second>\\d{2})` : '')
  return {
    text,
    hasSeconds: Boolean(minuteSecondSeparator),
    render(hour, minute, second) {
      const head = `${pad2(hour)}${hourMinuteSeparator}${pad2(minute)}`
      return minuteSecondSeparator ? `${head}${minuteSecondSeparator}${pad2(second)}` : head
    },
    entryRe: new RegExp(`^\\[${body}\\]\\s*(?<summary>.+)$`),
  }
}

/** @returns {null | Intl.DateTimeFormat} `null` for an unusable time zone. */
function makeZoneFormatter(zone) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
  } catch {
    return null
  }
}

/** The machine's own IANA zone, used when the configured one is unusable. */
function systemTimeZone() {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (typeof zone === 'string' && zone && makeZoneFormatter(zone) !== null) return zone
  } catch {
    /* fall through to UTC */
  }
  return 'UTC'
}

function describeConfigValue(value, t) {
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return t('value.array', { count: value.length })
  if (value !== null && typeof value === 'object') return t('value.object')
  return String(value)
}

/**
 * A numeric setting that must never break the plugin: a non-number falls back
 * to its default, an out-of-range number is clamped, and both are reported.
 */
function clampWarn(t, warnings, label, value, min, max, fallback) {
  if (value === undefined) return fallback
  const number = typeof value === 'string' && value.trim() === '' ? Number.NaN : Number(value)
  if (!Number.isFinite(number)) {
    warnings.push(t('warn.number.invalid', { label, value: describeConfigValue(value, t), fallback }))
    return fallback
  }
  const whole = Math.trunc(number)
  if (whole !== number) {
    warnings.push(t('warn.number.notInteger', { label, value: describeConfigValue(value, t), whole }))
  }
  if (whole < min || whole > max) {
    const fixed = Math.min(max, Math.max(min, whole))
    warnings.push(t('warn.number.outOfRange', { label, min, max, whole, fixed }))
    return fixed
  }
  return whole
}

/** One-shot flag: the old `historys` section notice is emitted once per process. */
let oldSectionNoticeSent = false

/**
 * `config.historiesInjection` — the automatic `<historylogs>` block.
 *
 * Shape (all optional; the plugin stays byte-compatible when omitted):
 *
 *   historiesInjection:
 *     enabled: true      # 默认开启（0.7.1 起；填 false 关闭注入）
 *     entries: 10        # 至少展示多少条
 *     days: 7            # 最多回看多少天
 *     maxChars: 4000     # 整段字符上限
 *
 * The flat `inject` / `injectMaxChars` keys are accepted as aliases and remapped
 * with one warning instead of being ignored; a leftover `injectOrder` key only
 * triggers that same warning.
 *
 * The section was renamed from `historys`: a config that still carries only the
 * old key is read as-is and gets one migration notice per process (see
 * `oldSectionNoticeSent`). The new key always wins when both are present.
 * @returns {{ historiesInjectionEnabled: boolean, historiesInjectionEntries: number, historiesInjectionDays: number, historiesInjectionMaxChars: number }}
 */
function readHistoriesInjection(config, warnings, t) {
  let source = {}
  let raw = config.historiesInjection
  if (raw === undefined && config.historys !== undefined) {
    // Compat read of the old section name: its value applies unchanged.
    raw = config.historys
    if (!oldSectionNoticeSent) {
      oldSectionNoticeSent = true
      warnings.push(t('warn.historysRenamed'))
    }
  }
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      warnings.push(
        t('warn.injection.notObject', {
          keys: HISTORIES_INJECTION_KEYS.join('/'),
          value: describeConfigValue(raw, t),
          default: DEFAULTS.historiesInjectionEnabled,
          state: t(DEFAULTS.historiesInjectionEnabled ? 'state.injectOn' : 'state.injectOff'),
        }),
      )
    } else {
      source = raw
      const unknown = Object.keys(raw).filter((key) => !HISTORIES_INJECTION_KEYS.includes(key))
      if (unknown.length > 0) {
        warnings.push(
          t('warn.injection.unknownKeys', {
            keys: unknown.join(t('list.separator')),
            allowed: HISTORIES_INJECTION_KEYS.join('/'),
          }),
        )
      }
    }
  } else if (
    config.inject !== undefined
    || config.injectOrder !== undefined
    || config.injectMaxChars !== undefined
  ) {
    source = { enabled: config.inject, maxChars: config.injectMaxChars }
    warnings.push(t('warn.injection.migratedFlat'))
  }

  let enabled = DEFAULTS.historiesInjectionEnabled
  if (source.enabled !== undefined) {
    if (typeof source.enabled === 'boolean') enabled = source.enabled
    else {
      warnings.push(
        t('warn.injection.enabledNotBoolean', {
          value: describeConfigValue(source.enabled, t),
          default: DEFAULTS.historiesInjectionEnabled,
          state: t(DEFAULTS.historiesInjectionEnabled ? 'state.injectOn' : 'state.injectOff'),
        }),
      )
    }
  }

  // `search.*` — history_search's scan budget, kept next to the other read-side
  // limits. A broken value degrades to the default with one warning instead of
  // stopping the plugin from loading.
  const search = config.search !== null && typeof config.search === 'object' && !Array.isArray(config.search)
    ? config.search
    : {}

  return {
    historiesInjectionEnabled: enabled,
    historiesInjectionEntries: clampWarn(t, warnings, 'historiesInjection.entries', source.entries, 1, 200, DEFAULTS.historiesInjectionEntries),
    // Days is stat'ed per assembly, so keep the window small: 90 is already
    // far beyond what a prompt section should carry.
    historiesInjectionDays: clampWarn(t, warnings, 'historiesInjection.days', source.days, 1, 90, DEFAULTS.historiesInjectionDays),
    historiesInjectionMaxChars: clampWarn(
      t,
      warnings,
      'historiesInjection.maxChars',
      source.maxChars,
      200,
      20000,
      DEFAULTS.historiesInjectionMaxChars,
    ),
    searchLimit: clampWarn(t, warnings, 'search.limit', search.limit, 1, 200, DEFAULTS.searchLimit),
    searchDays: clampWarn(t, warnings, 'search.days', search.days, 1, 3650, DEFAULTS.searchDays),
    searchMaxLines: clampWarn(
      t,
      warnings,
      'search.maxLines',
      search.maxLines,
      1000,
      2000000,
      DEFAULTS.searchMaxLines,
    ),
  }
}

/**
 * Normalize the patch config. A broken `timezone`/`timeFormat` must not stop
 * the plugin from loading: fall back to the system zone / `HH:MM:SS`, and
 * report each fallback through `settings.warnings` (logged by `apply`).
 * The output language follows the DSH host language (see
 * `resolveHostLanguage`); a legacy `config.language` is ignored silently.
 * @param {object} config raw plugin config
 * @param {object} [ctx] plugin context, used for the optional host services
 * @returns {object} the normalized settings, including `locale` (the bundle
 *   actually used, read-only diagnostics), the translator `t`, and the
 *   fallback notes in `warnings`
 */
function readConfig(config = {}, ctx = undefined) {
  // The host language is resolved before anything can warn, so the fallback
  // notes already speak the selected language; legacy `config.language` is
  // deliberately ignored (no warning, no effect).
  const locale = resolveHostLanguage(ctx)
  const t = createTranslator(locale)
  const warnings = []
  let timezone = String(config.timezone ?? DEFAULTS.timezone).trim() || DEFAULTS.timezone
  let formatter = makeZoneFormatter(timezone)
  if (formatter === null) {
    const fallback = systemTimeZone()
    warnings.push(t('warn.timezone', { zone: timezone, fallback }))
    timezone = fallback
    formatter = makeZoneFormatter(timezone)
  }
  let timeFormat = compileTimeFormat(config.timeFormat)
  if (timeFormat === null) {
    const received = String(config.timeFormat ?? '').trim() || t('value.empty')
    warnings.push(t('warn.timeFormat', { value: received, default: DEFAULTS.timeFormat }))
    timeFormat = compileTimeFormat(DEFAULTS.timeFormat)
  }
  return {
    workspace: typeof config.workspace === 'string' ? config.workspace.trim() : DEFAULTS.workspace,
    dir: String(config.dir ?? DEFAULTS.dir).trim() || DEFAULTS.dir,
    // `locale` is the bundle that is actually used (read-only diagnostics);
    // `t` is the translator bound to it and is replaced on host-language changes.
    locale,
    t,
    timezone,
    formatter,
    timeFormat,
    maxChars: clampInt(config.maxChars, 1, 4000, DEFAULTS.maxChars),
    readEntries: clampInt(config.readEntries, 1, 1000, DEFAULTS.readEntries),
    recentEntries: clampInt(config.recentEntries, 1, 200, DEFAULTS.recentEntries),
    recentDays: clampInt(config.recentDays, 1, 365, DEFAULTS.recentDays),
    listLimit: clampInt(config.listLimit, 1, 500, DEFAULTS.listLimit),
    guard: config.guard !== false,
    // Only a strict `true` opens the door; anything else ("true", 1, ...) keeps
    // subagents blocked, i.e. a broken config fails on the safe side.
    allowSubagents: config.allowSubagents === true,
    ...readHistoriesInjection(config, warnings, t),
    warnings,
  }
}

/** Current date and time in the configured zone. */
function nowInZone(settings) {
  const parts = {}
  for (const part of settings.formatter.formatToParts(new Date())) {
    if (part.type !== 'literal') parts[part.type] = part.value
  }
  // Some ICU builds report midnight as 24:00.
  const hour = parts.hour === '24' ? '00' : parts.hour
  const clock = {
    hour: Number(hour),
    minute: Number(parts.minute ?? '00'),
    second: Number(parts.second ?? '00'),
  }
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    clock,
    time: settings.timeFormat.render(clock.hour, clock.minute, clock.second),
  }
}

function checkDate(value, t) {
  const text = String(value ?? '').trim()
  if (!text) return null
  const match = DATE_RE.exec(text)
  if (!match) throw new Error(t('error.dateFormat', { value: text }))
  const stamp = new Date(`${text}T00:00:00Z`)
  if (Number.isNaN(stamp.getTime()) || stamp.toISOString().slice(0, 10) !== text) {
    throw new Error(t('error.dateNotExist', { value: text }))
  }
  return text
}

/**
 * Move a `YYYY-MM-DD` date by whole days (UTC arithmetic, no DST surprises).
 */
function shiftDate(date, days) {
  const stamp = new Date(`${date}T00:00:00Z`)
  stamp.setUTCDate(stamp.getUTCDate() + days)
  return stamp.toISOString().slice(0, 10)
}

/**
 * Parse `HH:mm` / `HH:mm:ss`. Returns the second since midnight for the start
 * and, for a minute-precision bound, the inclusive end of that minute.
 * @returns {null | { hour: number, minute: number, second: number, text: string, start: number, end: number, hasSeconds: boolean }}
 */
function parseClock(value, t) {
  const text = String(value ?? '').trim()
  if (!text) return null
  const match = CLOCK_RE.exec(text)
  if (!match) throw new Error(t('error.clockFormat', { value: text }))
  const hour = Number(match[1])
  const minute = Number(match[2])
  const second = match[3] === undefined ? null : Number(match[3])
  if (hour > 23 || minute > 59 || (second !== null && second > 59)) {
    throw new Error(t('error.clockNotExist', { value: text }))
  }
  const start = hour * 3600 + minute * 60 + (second ?? 0)
  return {
    hour,
    minute,
    second: second ?? 0,
    text: `${pad2(hour)}:${pad2(minute)}` + (second === null ? '' : `:${pad2(second)}`),
    start,
    end: second === null ? start + 59 : start,
    hasSeconds: second !== null,
  }
}

/**
 * One line: no newlines, no duplicated `[HH:mm]` prefix. Length is *not*
 * bounded here — the file keeps what the writer wrote; `history_read` decides
 * how much of it to show (and `full:true` shows all of it).
 */
function cleanSummary(text, t) {
  let value = String(text ?? '')
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  value = value.replace(/^\[\d{1,2}[:.\-_ /]\d{1,2}(?:[:.\-_ /]\d{1,2})?\]\s*/, '')
  if (!value) throw new Error(t('error.textEmpty'))
  return value
}

/**
 * Reading is where a long line gets shortened: the file keeps the full text,
 * every view shows at most `settings.maxChars` characters followed by how many
 * are left. `history_read` with `full:true` skips this.
 */
function renderRow(settings, row, full) {
  if (full) return row.line
  const summary = row.entry?.summary ?? ''
  const chars = Array.from(summary)
  const limit = settings.maxChars
  if (chars.length <= limit) return row.line
  const at = row.line.lastIndexOf(summary)
  const head = at >= 0 ? row.line.slice(0, at) : ''
  return `${head}${chars.slice(0, limit).join('')}${settings.t('render.remaining', { count: chars.length - limit })}`
}

/**
 * Forbids passwords, tokens, cookies and identity numbers in a log
 * line. Only reject a separator followed by an actual secret-looking value,
 * so ordinary prose such as "排查 token 刷新" still passes.
 */
const SECRET_PATTERNS = [
  /(密码|口令|密钥|令牌|password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key)\s*[:：=]\s*['"`]?[A-Za-z0-9!@#$%^&*_+=./~-]{6,}/i,
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i,
  /* Identity and card numbers are only secrets when a label points at them:
   * a bare 16-19 digit run is normally a snowflake id, an order number or a
   * timestamp, and rejecting those makes the model drop key figures. The
   * structural 18-digit rule below still catches real ID numbers. */
  /(身份证|证件号|证件号码|id\s*card|identity\s*(?:card|number))\D{0,12}\d{17}[\dXx]/i,
  /(银行卡|卡号|信用卡|借记卡|储蓄卡|bank\s*card|card\s*number|credit\s*card)\D{0,12}\d{12,19}/i,
  /\b\d{6}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/,
]

function looksSensitive(summary) {
  return SECRET_PATTERNS.some((pattern) => pattern.test(summary))
}

/**
 * Resolve a path through its deepest existing ancestor, so a junction or a
 * symlink placed inside the workspace cannot redirect the real write target.
 * A path segment that is a plain file (`ENOTDIR`) is reported as such: walking
 * further up would end at the drive root and surface a misleading
 * "outside the workspace" error.
 */
async function realTarget(target, t) {
  let current = resolve(target)
  const missing = []
  for (;;) {
    try {
      const real = await fsp.realpath(current)
      return missing.length > 0 ? join(real, ...missing.reverse()) : real
    } catch (error) {
      if (error?.code === 'ENOTDIR') {
        throw codedError('ENOTDIR', t('error.ENOTDIR.segment', { path: current }))
      }
      if (error?.code !== 'ENOENT') throw error
      const parent = dirname(current)
      if (parent === current) return resolve(target)
      missing.push(basename(current))
      current = parent
    }
  }
}

/**
 * Forbids writing outside the workspace; enforced per call on the real
 * (link-resolved) path, not only on the lexical one.
 */
async function assertInside(root, target, t, labelKey, realRoot) {
  const resolvedRoot = realRoot ?? await realTarget(root, t)
  const real = await realTarget(target, t)
  const rel = relative(resolvedRoot, real)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(t('error.outsideWorkspace', { label: t(labelKey), target }))
  }
}

/**
 * Parse one log line, accepting the configured format first and then any layout
 * with 1-2 digit fields and `: . - _`/space separators (HH:mm or HH:mm:ss).
 * @returns {null | { hour: number, minute: number, second: number, seconds: number, summary: string }}
 */
function parseEntry(settings, line) {
  const custom = settings.timeFormat.entryRe.exec(line)
  if (custom?.groups) {
    const hour = Number(custom.groups.hour)
    const minute = Number(custom.groups.minute)
    const second = Number(custom.groups.second ?? 0)
    if (hour <= 23 && minute <= 59 && second <= 59) {
      return { hour, minute, second, seconds: hour * 3600 + minute * 60 + second, summary: custom.groups.summary }
    }
  }
  const old = OLD_ENTRY_RE.exec(line)
  if (!old) return null
  const hour = Number(old[1])
  const minute = Number(old[2])
  const second = old[3] === undefined ? 0 : Number(old[3])
  if (hour > 23 || minute > 59 || second > 59) return null
  return { hour, minute, second, seconds: hour * 3600 + minute * 60 + second, summary: old[4] }
}

function countEntries(settings, content) {
  let count = 0
  for (const line of content.split(/\r?\n/)) {
    if (parseEntry(settings, line)) count += 1
  }
  return count
}

function displayPath(settings, root, file) {
  const tail = relative(root, file).replace(/\\/g, '/')
  return tail.startsWith('..') ? file : tail
}

/* ------------------------------------------------------------------- state */

/**
 * Module-level bookkeeping (`locks`, `stats`) is keyed by log file,
 * so a long-lived process that touches many workspaces would grow forever.
 * Cap every cache and evict the oldest key (Map keeps insertion order, so the
 * first key is the least recently written).
 */
const MAX_STATE_ENTRIES = 512

function setBounded(map, key, value) {
  if (map.has(key)) map.delete(key) // re-insert so recency order stays honest
  map.set(key, value)
  while (map.size > MAX_STATE_ENTRIES) {
    const oldest = map.keys().next().value
    map.delete(oldest)
  }
}

/** Serialize writes per file so two parallel turns cannot interleave. */
const locks = new Map()
function withLock(key, run) {
  const previous = locks.get(key) ?? Promise.resolve()
  const next = previous.then(run, run)
  // Keep the chain alive after a failure, but never swallow the caller's error.
  const chain = next.catch(() => {})
  setBounded(locks, key, chain)
  // Drop the queue entry once it is idle *and* still the newest link, so the
  // map never keeps one promise per file the process has ever written.
  chain.then(() => {
    if (locks.get(key) === chain) locks.delete(key)
  })
  return next
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const LOCK_RETRY_MS = 50
const LOCK_TIMEOUT_MS = 3000
const LOCK_STALE_MS = 10_000

/**
 * Serialize across processes as well: an in-process chain cannot stop a second
 * DSH window (or a scheduled agent) from interleaving its own append. The lock
 * is an atomically created `<file>.lock`; a lock older than `LOCK_STALE_MS` is
 * assumed to be left behind by a crashed writer and is stolen once.
 */
async function withFileLock(file, run, t) {
  const lockPath = `${file}.lock`
  const started = Date.now()
  let handle = null
  let steals = 0
  for (;;) {
    try {
      handle = await fsp.open(lockPath, 'wx')
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const info = await fsp.stat(lockPath).catch(() => null)
      if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS && steals < 2) {
        steals += 1
        await fsp.unlink(lockPath).catch(() => {})
        continue
      }
      if (Date.now() - started >= LOCK_TIMEOUT_MS) {
        throw codedError(
          'ELOCK',
          t('error.ELOCK', { ms: LOCK_TIMEOUT_MS, path: lockPath }),
        )
      }
      await sleep(LOCK_RETRY_MS)
    }
  }
  try {
    return await run()
  } finally {
    // Windows 上句柄未释放时 unlink 会报 EBUSY/EPERM，.lock 残留会让后续写入
    // 空等 LOCK_STALE_MS，所以必须先等 close 完成再删锁文件。
    await handle.close().catch(() => {})
    await fsp.unlink(lockPath).catch(() => {})
  }
}

/**
 * Entry count per log file, with the byte size it was computed at. A write only
 * bumps the count when the file grew by exactly the bytes it appended, so an
 * external edit falls back to a full re-read instead of a wrong number.
 */
const stats = new Map()

/* -------------------------------------------------------------- workspace */

/** An error whose `code` is surfaced verbatim in the tool result. */
function codedError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * A configured workspace must already exist as a directory: a typo
 * (`workspace: "wakspace"`) must fail visibly instead of silently creating a
 * second log tree somewhere else. An empty config follows the session
 * directory.
 */
async function assertWorkspaceDir(target, t) {
  let info
  try {
    info = await fsp.stat(target)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw codedError('EWORKSPACE', t('error.EWORKSPACE.missing', { target }))
    }
    throw codedError('EWORKSPACE', t('error.EWORKSPACE.access', { target, reason: error?.message ?? error }))
  }
  if (!info.isDirectory()) throw codedError('EWORKSPACE', t('error.EWORKSPACE.notDir', { target }))
  return target
}

/**
 * The workspace comes from the config only: a configured path (absolute, or
 * relative to the session directory) is validated; an empty config follows the
 * session directory.
 */
async function workspaceRoot(ctx, settings, exec) {
  const configured = settings.workspace
  if (!configured) return fallbackRoot(ctx, exec)
  const target = isAbsolute(configured)
    ? resolve(configured)
    : resolve(await fallbackRoot(ctx, exec), configured)
  return assertWorkspaceDir(target, settings.t)
}

async function fallbackRoot(ctx, exec) {
  const agent = exec?.agent
  if (agent && ctx.workingDirectory) {
    try {
      const root = await ctx.workingDirectory.ensure(agent, exec?.signal)
      if (typeof root === 'string' && root) return root
    } catch {
      /* the session directory may be gone; try the committed value below */
    }
    try {
      const committed = ctx.workingDirectory.get(agent.session)
      if (typeof committed === 'string' && committed) return committed
    } catch {
      /* no projection yet */
    }
  }
  if (process.env.DSH_WORKSPACE) return resolve(process.env.DSH_WORKSPACE)
  return process.cwd()
}

function logDir(settings, root) {
  return isAbsolute(settings.dir) ? settings.dir : join(root, settings.dir)
}

function logFile(settings, root, date) {
  return join(logDir(settings, root), `${date}.md`)
}

/**
 * What sits at the log directory path: a directory, a plain file, or nothing.
 * Windows reports `ENOENT` for `file/child` instead of `ENOTDIR`, so a failed
 * read is not enough to tell "no log dir yet" from "the log dir is a file".
 */
async function logDirKind(dir) {
  try {
    const info = await fsp.stat(dir)
    return info.isDirectory() ? 'dir' : 'file'
  } catch (error) {
    if (error?.code === 'ENOENT') return 'missing'
    throw error
  }
}

function fileNotDir(dir, t) {
  return codedError('ENOTDIR', t('error.ENOTDIR.dirIsFile', { dir }))
}

/**
 * Recount after an append. With a warm cache this is one `stat` (O(1)) instead
 * of reading the whole day back; a cold or stale cache re-reads the day.
 */
async function countAfterAppend(settings, file, addedBytes, created) {
  const info = await fsp.stat(file).catch(() => null)
  const size = info?.size
  if (created) {
    if (size !== undefined) setBounded(stats, file, { size, entries: 1 })
    return 1
  }
  const cached = stats.get(file)
  if (cached !== undefined && size !== undefined && size - addedBytes === cached.size) {
    const entries = cached.entries + 1
    setBounded(stats, file, { size, entries })
    return entries
  }
  const content = await fsp.readFile(file, 'utf8')
  const entries = countEntries(settings, content)
  setBounded(stats, file, { size: size ?? Buffer.byteLength(content, 'utf8'), entries })
  return entries
}

/* ---------------------------------------------------------------- actions */

async function addHistory(ctx, settings, args, exec) {
  const root = await workspaceRoot(ctx, settings, exec)
  const today = nowInZone(settings)
  const date = checkDate(args.date, settings.t) ?? today.date
  const asked = parseClock(args.time, settings.t)
  const parts = asked ?? (date === today.date ? today.clock : null)
  if (parts === null) throw new Error(settings.t('error.backfillTime'))
  const clock = settings.timeFormat.render(parts.hour, parts.minute, parts.second)
  const summary = cleanSummary(args.text, settings.t)
  if (settings.guard && looksSensitive(summary)) {
    throw new Error(settings.t('error.sensitive'))
  }
  const dir = logDir(settings, root)
  const file = logFile(settings, root, date)
  await assertInside(root, dir, settings.t, 'label.logDir')
  await assertInside(root, file, settings.t, 'label.logFile')
  if (await logDirKind(dir) === 'file') throw fileNotDir(dir, settings.t)
  const line = `[${clock}] ${summary}`

  // Two locks: the in-process chain serializes parallel turns of this app, the
  // `<file>.lock` serializes other processes writing the same day.
  return withLock(file, async () => {
    try {
      await fsp.mkdir(dir, { recursive: true })
    } catch (error) {
      // A segment of `dir` is a file: report it instead of a raw EEXIST/ENOENT.
      if (['ENOTDIR', 'EEXIST', 'ENOENT'].includes(error?.code)) {
        throw codedError('ENOTDIR', settings.t('error.ENOTDIR.segment', { path: dir }))
      }
      throw error
    }
    return withFileLock(file, async () => {
      let created = false
      try {
        await fsp.readFile(file, 'utf8')
      } catch (error) {
        // Only a genuinely missing file may be created: EBUSY/EACCES/EISDIR must
        // never be mistaken for "no file yet", or the heading write would truncate
        // an existing day.
        if (error?.code !== 'ENOENT') throw error
        try {
          await fsp.writeFile(file, `# ${date}\n\n`, { encoding: 'utf8', flag: 'wx' })
          created = true
        } catch (createError) {
          if (createError?.code !== 'EEXIST') throw createError
        }
      }
      const appended = `${line}\n`
      const addedBytes = Buffer.byteLength(appended, 'utf8')
      await fsp.appendFile(file, appended, 'utf8')
      const entries = await countAfterAppend(settings, file, addedBytes, created)
      // This process just wrote a line: never let the prompt show the view it
      // cached one assembly ago. Other processes are caught by the signature.
      blockCache.clear()
      return {
        ok: true,
        workspace: root,
        path: file,
        relativePath: displayPath(settings, root, file),
        date,
        time: clock,
        line,
        created,
        entries,
        truncated: false,
        truncatedBy: { text: false },
      }
    }, settings.t)
  })
}

/**
 * Shape an already-read multi-day view: tail budget, truncation flags, date
 * headings. Pure — no I/O and no clock — so `history_read` and the automatic
 * `<historylogs>` section go through *one* formatter and cannot drift apart.
 * @param {object} settings
 * @param {{ root: string, dir: string, today: { date: string }, dates: string[],
 *   days: Array<{ date: string, rows: Array<{ line: string, entry: object }> }>,
 *   walked: number, total: number, tailBudget: number }} input
 */
function shapeRecentView(settings, { root, dir, today, dates, days, walked, total, tailBudget, full = false }) {
  // `tail` behaves the same here as in a single-day read: at most that many
  // entries, taken from the newest end, across day boundaries.
  let shown = days
  if (total > tailBudget) {
    const kept = []
    let budget = tailBudget
    for (let index = days.length - 1; index >= 0; index -= 1) {
      if (budget <= 0) break
      const day = days[index]
      const rows = day.rows.slice(-budget)
      budget -= rows.length
      // Keep the date heading even when the day's entries fell outside the
      // budget, so `（今天）` never drops out of the view.
      kept.unshift({ date: day.date, rows })
    }
    shown = kept
  }

  const shownEntries = shown.reduce((sum, day) => sum + day.rows.length, 0)
  // `dates.length` counts the days that actually have a file (today may have
  // none), so it is the honest denominator for "x/y 天".
  const daysAvailable = Math.max(dates.length, walked)
  const truncatedBy = { rows: shownEntries < total, days: shown.length < daysAvailable }

  const blocks = shown.map((day) => {
    const label = day.date === today.date ? settings.t('inject.today', { date: day.date }) : day.date
    // A day can lose entries to the tail budget while its heading survives, so
    // say how many are missing under that heading; the `history_read` note only
    // covers the grand total.
    const original = days.find((candidate) => candidate.date === day.date)
    const hidden = original === undefined ? 0 : original.rows.length - day.rows.length
    const lines = []
    if (hidden > 0) lines.push(settings.t('inject.moreEntries', { count: hidden }))
    if (day.rows.length > 0) lines.push(...day.rows.map((row) => renderRow(settings, row, full)))
    else if (hidden === 0) lines.push(settings.t('render.none'))
    return [`## ${label}`, ...lines].join('\n')
  })
  return {
    ok: true,
    mode: 'recent',
    workspace: root,
    dir,
    relativeDir: displayPath(settings, root, dir),
    start: shown[0]?.date ?? today.date,
    end: today.date,
    days: shown.map((day) => ({ date: day.date, entries: day.rows.length })),
    entries: shownEntries,
    total,
    tail: tailBudget,
    // `truncated` stays a boolean (rows || days) so an existing caller keeps
    // working; `truncatedBy` says which of the two actually happened.
    truncated: truncatedBy.rows || truncatedBy.days,
    truncatedBy,
    daysShown: shown.length,
    daysAvailable,
    content: blocks.join('\n'),
  }
}

/**
 * Default view: group the newest days by date (oldest day first) until at
 * least `recentEntries` entries are shown, or history runs out. Days in
 * between stay visible even when empty; an empty day renders as `无`.
 */
async function recentHistory(ctx, settings, args, exec) {
  const root = await workspaceRoot(ctx, settings, exec)
  const today = nowInZone(settings)
  const dir = logDir(settings, root)
  await assertInside(root, dir, settings.t, 'label.logDir')

  let names = []
  try {
    names = await fsp.readdir(dir)
  } catch (error) {
    if (error?.code === 'ENOTDIR') {
      throw codedError('ENOTDIR', settings.t('error.ENOTDIR.dirIsFile', { dir }))
    }
    if (error?.code !== 'ENOENT') throw error
    /* no log directory yet: today is shown empty */
  }
  const dates = names
    .filter((entry) => FILE_RE.test(entry))
    .map((entry) => FILE_RE.exec(entry)[1])
    .sort()
  const earliest = dates.length > 0 ? dates[0] : null

  const days = []
  let total = 0
  let walked = 0
  let cursor = today.date
  for (let index = 0; index < settings.recentDays; index += 1) {
    const file = logFile(settings, root, cursor)
    const rows = []
    try {
      const content = await fsp.readFile(file, 'utf8')
      for (const line of content.split(/\r?\n/)) {
        const entry = parseEntry(settings, line)
        if (entry) rows.push({ line, entry })
      }
      setBounded(stats, file, { size: Buffer.byteLength(content, 'utf8'), entries: rows.length })
    } catch {
      /* a day without a file */
    }
    days.push({ date: cursor, rows })
    walked += 1
    total += rows.length
    if (total >= settings.recentEntries) break
    if (earliest === null || cursor <= earliest) break
    cursor = shiftDate(cursor, -1)
  }

  days.reverse() // oldest -> newest
  const askedTail = Number(args.tail)
  const tailBudget = Number.isFinite(askedTail)
    ? Math.min(1000, Math.max(1, Math.trunc(askedTail)))
    : settings.readEntries
  return shapeRecentView(settings, {
    root,
    dir,
    today,
    dates,
    days,
    walked,
    total,
    tailBudget,
    full: args.full === true,
  })
}

async function readHistory(ctx, settings, args, exec) {
  const root = await workspaceRoot(ctx, settings, exec)
  const today = nowInZone(settings)
  const askedDate = checkDate(args.date, settings.t)
  const from = parseClock(args.from, settings.t)
  const to = parseClock(args.to, settings.t)
  if (askedDate === null && from === null && to === null) {
    return recentHistory(ctx, settings, args, exec)
  }
  const date = askedDate ?? today.date
  const tail = clampInt(args.tail, 1, 1000, settings.readEntries)
  if (from !== null && to !== null && from.start > to.start) {
    throw new Error(settings.t('error.rangeOrder', { from: from.text, to: to.text }))
  }
  const ranged = from !== null || to !== null
  const fromText = from?.text ?? null
  const toText = to?.text ?? null
  const dir = logDir(settings, root)
  const file = logFile(settings, root, date)
  await assertInside(root, dir, settings.t, 'label.logDir')
  await assertInside(root, file, settings.t, 'label.logFile')

  if (await logDirKind(dir) === 'file') throw fileNotDir(dir, settings.t)
  let content = null
  try {
    content = await fsp.readFile(file, 'utf8')
  } catch (error) {
    // A day that is not there yet is normal; anything else (a date that is a
    // directory, a permission problem) must not be reported as "还没有记录".
    if (error?.code !== 'ENOENT') {
      throw codedError(
        error?.code ?? 'EIO',
        settings.t('error.readFailed', {
          path: displayPath(settings, root, file),
          reason: error?.message ?? error,
        }),
      )
    }
    return {
      ok: true,
      workspace: root,
      path: file,
      relativePath: displayPath(settings, root, file),
      date,
      exists: false,
      entries: 0,
      matched: 0,
      returned: 0,
      truncated: false,
      truncatedBy: { rows: false, days: false },
      from: fromText,
      to: toText,
      content: '',
    }
  }
  const rows = []
  for (const line of content.split(/\r?\n/)) {
    const entry = parseEntry(settings, line)
    if (entry) rows.push({ line, entry })
  }
  const matchedRows = ranged
    ? rows.filter(({ entry }) => (
      (from === null || entry.seconds >= from.start) &&
      (to === null || entry.seconds <= to.end)
    ))
    : rows
  const picked = matchedRows.slice(-tail)
  const rowsCut = picked.length < matchedRows.length
  return {
    ok: true,
    workspace: root,
    path: file,
    relativePath: displayPath(settings, root, file),
    date,
    exists: true,
    entries: rows.length,
    matched: matchedRows.length,
    returned: picked.length,
    // A single-day read can only lose rows to `tail`, never days.
    truncated: rowsCut,
    truncatedBy: { rows: rowsCut, days: false },
    from: fromText,
    to: toText,
    content: picked.map((row) => renderRow(settings, row, args.full === true)).join('\n'),
  }
}

async function listHistory(ctx, settings, args, exec) {
  const root = await workspaceRoot(ctx, settings, exec)
  const dir = logDir(settings, root)
  await assertInside(root, dir, settings.t, 'label.logDir')
  const limit = clampInt(args.limit, 1, 500, settings.listLimit)
  let names
  try {
    names = await fsp.readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOTDIR') {
      throw codedError('ENOTDIR', settings.t('error.ENOTDIR.dirIsFile', { dir }))
    }
    if (error?.code !== 'ENOENT') throw error
    return {
      ok: true,
      workspace: root,
      dir,
      relativeDir: displayPath(settings, root, dir),
      dirExists: false,
      total: 0,
      files: [],
    }
  }
  const dates = names
    .filter((entry) => entry.isFile() && FILE_RE.test(entry.name))
    .map((entry) => FILE_RE.exec(entry.name)[1])
    .sort((left, right) => right.localeCompare(left))

  const files = []
  for (const date of dates.slice(0, limit)) {
    const file = join(dir, `${date}.md`)
    try {
      const [content, info] = await Promise.all([fsp.readFile(file, 'utf8'), fsp.stat(file)])
      const entries = countEntries(settings, content)
      // Listing already paid for a full read + stat: warm the count cache so the
      // next append can bump the number instead of re-reading the day.
      setBounded(stats, file, { size: info.size, entries })
      files.push({
        date,
        path: file,
        relativePath: displayPath(settings, root, file),
        entries,
        bytes: info.size,
        modified: info.mtime.toISOString(),
      })
    } catch {
      /* a file vanished while listing; skip it */
    }
  }
  return {
    ok: true,
    workspace: root,
    dir,
    relativeDir: displayPath(settings, root, dir),
    dirExists: true,
    total: dates.length,
    files,
  }
}

/**
 * `limit` is an explicit user intent, unlike the config values `history_read`
 * silently clamps: out-of-range input is reported so the caller can retry with
 * a number that will actually be honoured.
 */
function searchLimitArg(value, fallback, t) {
  if (value === undefined || value === null) return fallback
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
    throw codedError('EINVAL', t('error.EINVAL.searchLimit', { value: describeConfigValue(value, t) }))
  }
  return parsed
}

/** 扫描耗时预算：超过就让 history_search 提前停下并标记 truncated.scan='budget'。 */
const SEARCH_BUDGET_MS = 5000

/**
 * 静态拒绝明显会导致灾难性回溯的正则写法（零依赖，只看结构，不做完整分析）：
 *
 *   1. 分组内部已含「可重复量词」或交替，分组整体又跟一个可重复量词
 *      —— (a+)+、(a*)*、(a|a)+、(a|ab){2,} 这类嵌套重复；分组闭合时会把
 *      这两个标记向父组传播，所以 ((a+))+、(((a+)))+、((a+))+$ 这类「量词
 *      藏在更深一层括号」的包装组也会被拒绝，而 ((ab))+ 这种组内没有任何
 *      量词/交替的包装组不受影响（等价 (ab)+）；
 *   2. 连续量词 —— **、*+、++ 等本身就是笔误的写法。
 *
 * (foo|bar)? 这类只匹配一次的分组、[+*] 字符类、\+ 转义都不会被误伤；
 * 真正非法的正则仍由 new RegExp 报错兜底。这里是第一道防线：扫描预算只能
 * 在行与行之间检查，单次 RegExp.test 无法被中断（见 searchHistory）。
 * @returns {string|null} 拒绝原因；null 表示可以交给 RegExp 编译
 */
function dangerousRegexReason(pattern, t) {
  const groups = []
  let atom = null // 最近一个原子：只有刚闭合的分组值得记录
  let quantified = false // 上一个 token 是量词（用于发现连续量词）
  let lazy = false // 上一个量词已带惰性修饰 ?
  let inClass = false
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]
    if (char === '\\') {
      index += 1 // 转义字符不是量词、也不参与分组结构
      atom = null
      quantified = false
      lazy = false
      continue
    }
    if (inClass) {
      if (char === ']') inClass = false
      continue
    }
    if (char === '[') {
      inClass = true
      atom = null
      quantified = false
      lazy = false
      continue
    }
    if (char === '(') {
      groups.push({ repeat: false, alternation: false })
      atom = null
      quantified = false
      lazy = false
      continue
    }
    if (char === ')') {
      const group = groups.pop() ?? { repeat: false, alternation: false }
      // 分组闭合时把「组内已有量词/交替」的标记向父组传播：这样外层量词检查的是
      // 整棵子树，而不是只看直接父组。((a+))+、(((a+)))+、((a|a))+ 因此会被拒；
      // ((ab))+ 的子组没有量词/交替，标记为假，仍是安全的 (ab)+。
      const parent = groups[groups.length - 1]
      if (parent !== undefined) {
        if (group.repeat) parent.repeat = true
        if (group.alternation) parent.alternation = true
      }
      atom = group
      quantified = false
      lazy = false
      continue
    }
    if (char === '|') {
      if (groups.length > 0) groups[groups.length - 1].alternation = true
      atom = null
      quantified = false
      lazy = false
      continue
    }
    if (char === '*' || char === '+' || char === '?' || char === '{') {
      let body = char
      let repeat = char === '*' || char === '+'
      if (char === '{') {
        const match = /^\{\d+(?:,\d*)?\}/.exec(pattern.slice(index))
        if (match === null) {
          // 不是量词的 { 按普通原子处理，交给 RegExp 自己判断合法性。
          atom = null
          quantified = false
          lazy = false
          continue
        }
        body = match[0]
        index += body.length - 1
        // {m} / {m,n} / {m,} 都是量词，统一按「上界」判断是否大范围重复：
        // {m} 的上界就是 m，{m,n} 取 n，{m,} 没有上界（Infinity）。此前只认
        // 带逗号的 {m,n}，(a+){30}、(a{10})+ 这类固定重复因此绕过了检查。
        const bounds = /^\{(\d+)(?:,(\d*))?\}$/.exec(body)
        let upper = 1
        if (bounds !== null) {
          if (bounds[2] === undefined) upper = Number(bounds[1])
          else if (bounds[2] === '') upper = Infinity
          else upper = Number(bounds[2])
        }
        repeat = upper === Infinity || upper >= 2
      }
      if (quantified) {
        if (char === '?' && lazy === false) {
          // a+? 是合法的惰性量词，a?? 同理，都不算连续量词。
          lazy = true
          continue
        }
        return t('error.regex.consecutive', {
          token: JSON.stringify(pattern.slice(Math.max(0, index - 1), index + 1)),
        })
      }
      if (repeat && atom !== null && (atom.repeat || atom.alternation)) {
        return t('error.regex.nested', { quantifier: JSON.stringify(body) })
      }
      // 合法量词（含 ?、{1}、{0,1} 这类只匹配 0/1 次的）一律进入「量词态」：
      // 紧随其后的 + / * / {m,n} 因此是连续量词（a?+、a?*、a{0,1}+ 都拒），而
      // 单个 ? 仍然只是惰性修饰（a??、a{0,1}? 合法）。只有大范围重复才把标记
      // 传播给所在分组，供外层量词做嵌套检查。
      if (repeat && groups.length > 0) groups[groups.length - 1].repeat = true
      quantified = true
      lazy = false
      atom = null
      continue
    }
    atom = null
    quantified = false
    lazy = false
  }
  return null
}

/**
 * Search the *body* of the logged entries by content (substring or regex).
 * `history_read` answers "what happened that day"; this answers "where did we
 * write about X". Only lines `parseEntry` recognizes take part: the `# date`
 * heading and hand-written prose are not search results.
 *
 * 扫描范围：从 `to`（缺省为今天）往前最多 `searchDays` 个自然日——显式 `from`
 * 表示“再往前找”，会替换这个窗口；同时限制读取的文件总行数 `searchMaxLines`
 * 与总耗时 `SEARCH_BUDGET_MS`。三种中止原因都写进 `truncated.scan`（实际中止
 * 原因）与顶层 `scans`（可多项共存），不静默截断：`totalHits` 只是扫描
 * 范围内的命中数。
 *
 * 预算只在「行与行之间」（每 512 行一次）以及每个文件读完后检查：单次
 * `RegExp.test` 是同步调用、无法中途打断，因此灾难性回溯首先由静态的
 * `dangerousRegexReason` 拒绝兜底，预算只限制整个扫描读取的时间上限。
 */
async function searchHistory(ctx, settings, args, exec) {
  const root = await workspaceRoot(ctx, settings, exec)
  const query = typeof args.query === 'string' ? args.query.trim() : ''
  if (!query) {
    throw codedError('EINVAL', settings.t('error.EINVAL.queryEmpty'))
  }
  const queryLength = Array.from(query).length
  if (queryLength > 200) {
    throw codedError('EINVAL', settings.t('error.EINVAL.queryTooLong', { count: queryLength }))
  }
  const regex = args.regex === true
  const ignoreCase = args.ignoreCase !== false
  const dateArg = (value, label) => {
    try {
      return checkDate(value, settings.t)
    } catch (error) {
      throw codedError('EINVAL', settings.t('error.EINVAL.invalidArg', {
        label,
        reason: error?.message ?? error,
      }))
    }
  }
  const from = dateArg(args.from, 'from')
  const to = dateArg(args.to, 'to')
  if (from !== null && to !== null && from > to) {
    throw codedError('EINVAL', settings.t('error.EINVAL.dateRange', { from, to }))
  }
  const limit = searchLimitArg(args.limit, settings.searchLimit, settings.t)
  // `newest` (default) scans from the newest day down; `oldest` reverses both
  // the scan and the rendered groups.
  const oldest = args.sort === 'oldest'
  const full = args.full === true

  let match
  if (regex) {
    // 先做静态危险构造检查：JS 正则没有超时，`(a+)+` 这类模式足以卡死事件循环。
    const danger = dangerousRegexReason(query, settings.t)
    if (danger !== null) {
      throw codedError(
        'EINVAL',
        settings.t('error.EINVAL.regexDanger', { query, reason: danger }),
      )
    }
    let pattern
    try {
      pattern = new RegExp(query, ignoreCase ? 'i' : '')
    } catch (error) {
      // The raw engine message is the only thing that says *why* it is invalid.
      throw codedError('EINVAL', settings.t('error.EINVAL.regexInvalid', {
        query,
        reason: error?.message ?? error,
      }))
    }
    match = (text) => pattern.test(text)
  } else if (ignoreCase) {
    const needle = query.toLowerCase()
    match = (text) => text.toLowerCase().includes(needle)
  } else {
    match = (text) => text.includes(query)
  }

  const today = nowInZone(settings).date
  const dir = logDir(settings, root)
  // 根目录的真实路径只解析一次：日期文件逐个 realpath 是大范围检索的主要开销。
  const rootReal = await realTarget(root, settings.t)
  await assertInside(root, dir, settings.t, 'label.logDir', rootReal)

  let names = []
  try {
    names = await fsp.readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOTDIR') {
      throw codedError('ENOTDIR', settings.t('error.ENOTDIR.dirIsFile', { dir }))
    }
    if (error?.code !== 'ENOENT') throw error
    /* no log directory yet: an empty result, not an error */
  }
  const allDates = names
    .filter((entry) => entry.isFile() && FILE_RE.test(entry.name))
    .map((entry) => FILE_RE.exec(entry.name)[1])
    .sort()

  // Default window: the newest `searchDays` calendar days, ending at `to` when
  // the caller narrowed the upper bound. An explicit `from` is the caller saying
  // "go further back" — exactly what the truncation hint recommends — so it
  // replaces the window instead of being clipped by it.
  const anchor = to ?? today
  const cutoff = from ?? shiftDate(anchor, -(settings.searchDays - 1))
  const wanted = allDates.filter((date) => date >= cutoff && (to === null || date <= to))
  const daysCut = from === null && allDates.some((date) => date < cutoff && (to === null || date <= to))

  /* Today may have no file; `daysScanned` counts files that actually existed. */
  const scanDates = oldest ? wanted : [...wanted].reverse()
  const hits = []
  let daysScanned = 0
  let entriesScanned = 0
  let linesRead = 0
  const started = Date.now()
  let aborted = null // 真正让扫描停下的原因：'lines' | 'budget'
  for (const date of scanDates) {
    const file = logFile(settings, root, date)
    // 日期文件名由 FILE_RE 约束，目录也做过真实路径校验：非软链文件不必再
    // 逐文件两次 realpath；软链仍走 assertInside（并复用已解析的 rootReal）。
    const info = await fsp.lstat(file).catch(() => null)
    if (info?.isSymbolicLink()) await assertInside(root, file, settings.t, 'label.logFile', rootReal)
    let content
    try {
      content = await fsp.readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') continue // the day vanished while searching
      throw codedError(
        error?.code ?? 'EIO',
        settings.t('error.readFailed', {
          path: displayPath(settings, root, file),
          reason: error?.message ?? error,
        }),
      )
    }
    const lines = content.split(/\r?\n/)
    daysScanned += 1
    linesRead += lines.length
    for (let index = 0; index < lines.length; index += 1) {
      // 每 512 行查一次预算，避免每行都读时钟；命中后立即中止。
      if ((index & 511) === 511 && Date.now() - started > SEARCH_BUDGET_MS) {
        aborted = 'budget'
        break
      }
      const entry = parseEntry(settings, lines[index])
      if (!entry) continue
      entriesScanned += 1
      if (!match(entry.summary)) continue
      hits.push({
        date,
        // 1-based line number inside the day file, so a hit can be located.
        line: index + 1,
        hour: entry.hour,
        minute: entry.minute,
        second: entry.second,
        seconds: entry.seconds,
        summary: entry.summary,
        text: lines[index],
      })
    }
    if (aborted !== null) break
    if (Date.now() - started > SEARCH_BUDGET_MS) {
      aborted = 'budget'
      break
    }
    // `>` rather than `>=`: the file being read already counts as scanned.
    if (linesRead > settings.searchMaxLines) {
      aborted = 'lines'
      break
    }
  }
  const scans = []
  if (daysCut) scans.push('days')
  if (aborted === 'lines') scans.push('lines')
  if (aborted === 'budget') scans.push('budget')
  // 兼容旧字段 `truncated.scan`：取实际中止原因，没有中止时才是天数窗口。
  const scan = aborted ?? (daysCut ? 'days' : null)

  // One order drives both the slice and the rendering: newest-first keeps the
  // newest `limit` hits, oldest-first keeps the oldest ones.
  const direction = oldest ? 1 : -1
  hits.sort((left, right) => {
    if (left.date !== right.date) {
      return (left.date < right.date ? -1 : 1) * direction
    }
    return (left.seconds - right.seconds) * direction
  })

  const totalHits = hits.length
  const returned = hits.slice(0, limit)
  const daysMatched = new Set(hits.map((hit) => hit.date)).size

  const groups = []
  for (const hit of returned) {
    let group = groups[groups.length - 1]
    if (group === undefined || group.date !== hit.date) {
      group = { date: hit.date, rows: [] }
      groups.push(group)
    }
    group.rows.push(renderRow(settings, { line: hit.text, entry: { summary: hit.summary } }, full))
  }
  const content = groups
    .map((group) => [`## ${group.date}`, ...group.rows].join('\n'))
    .join('\n')

  return {
    ok: true,
    query,
    mode: regex ? 'regex' : 'keyword',
    sort: oldest ? 'oldest' : 'newest',
    regex,
    ignoreCase,
    workspace: root,
    dir,
    relativeDir: displayPath(settings, root, dir),
    from,
    to,
    daysScanned,
    daysMatched,
    entriesScanned,
    hits: returned.map(({ date, line, hour, minute, second, summary }) => ({
      date, line, hour, minute, second, summary,
    })),
    totalHits,
    returned: returned.length,
    truncated: { rows: returned.length < totalHits, scan },
    scans,
    content,
  }
}

async function statusHistory(ctx, settings, args, exec) {
  const root = await workspaceRoot(ctx, settings, exec)
  const today = nowInZone(settings)
  const dir = logDir(settings, root)
  const file = logFile(settings, root, today.date)
  await assertInside(root, dir, settings.t, 'label.logDir')
  await assertInside(root, file, settings.t, 'label.logFile')
  const kind = await logDirKind(dir)
  if (kind === 'file') throw fileNotDir(dir, settings.t)
  let dirExists = kind === 'dir'
  let exists = false
  let entries = 0
  try {
    const content = await fsp.readFile(file, 'utf8')
    exists = true
    entries = countEntries(settings, content)
  } catch {
    exists = false
  }
  return {
    ok: true,
    workspace: root,
    dir,
    relativeDir: displayPath(settings, root, dir),
    dirExists,
    timezone: settings.timezone,
    date: today.date,
    time: today.time,
    path: file,
    relativePath: displayPath(settings, root, file),
    exists,
    entries,
  }
}

/* ------------------------------------------------------------ delegation */

/**
 * How deep an agent sits in the delegation tree. The host's own
 * `delegationDepthOf` takes `max(session.header.delegationDepth,
 * agent.options.subagentDepth)` — background and scheduled agents carry no
 * session header, so the second half is not redundant — hence the same max here.
 * An unreadable value counts as "subagent": failing closed keeps internal turns
 * out of the log. The `agent/pre-step` payload carries a full agent, so both
 * halves apply; `historiesInjection` injection is skipped for subagents for the
 * same reason (a child session gets no `<historylogs>` block).
 */
function subagentDepth(agent) {
  if (agent === null || agent === undefined) return 0
  const read = (get) => {
    try {
      const value = Number(get())
      return Number.isFinite(value) && value > 0 ? value : 0
    } catch {
      return null
    }
  }
  const header = read(() => agent.session?.header?.delegationDepth ?? 0)
  const options = read(() => agent.options?.subagentDepth ?? 0)
  if (header === null || options === null) return Number.POSITIVE_INFINITY
  return Math.max(header, options)
}

/**
 * Whether this call must be refused: a subagent while `allowSubagents` is off.
 * The toggle defaults to off, so only a strict `true` lets subagents through.
 * An unreadable depth is `Infinity` (see `subagentDepth`), hence refused too —
 * fail closed. A missing `exec.agent` reads as depth 0 and is allowed: real
 * hosts always pass an agent, and the existing tests call the tools bare.
 * @param {object|null|undefined} agent `exec.agent` of the tool call
 * @param {object} settings normalized config (`readConfig`)
 * @returns {boolean} true when the call must return `ESUBAGENT`
 */
function subagentBlocked(agent, settings) {
  if (settings.allowSubagents === true) return false
  return subagentDepth(agent) > 0
}

/**
 * The refusal handed back by every guarded tool. Same shape as `toFailure`'s
 * result (`{ ok: false, code, error: { message } }`), so each tool's own
 * `paint*` renders it as `history_add 失败（ESUBAGENT）：…` and the model reads
 * both the reason and the instruction to stop calling. Never thrown: the tool
 * stays visible and callable, it just says no.
 * @param {string} toolName the tool that was called, e.g. `history_add`
 */
function subagentDenied(toolName, t) {
  return {
    ok: false,
    code: 'ESUBAGENT',
    error: { message: t('error.ESUBAGENT', { tool: toolName }) },
  }
}

/* ---------------------------------------------------- automatic `<historylogs>` */

/**
 * The block is built from synchronous filesystem reads and cached here:
 * `agent/pre-step` must finish before the host builds the request, so the build
 * stays allocation-light and free of extra awaits.
 *
 * Cache key: workspace + log dir + today + window + cap. The cached value
 * carries a *signature* (readdir listing + `size:mtimeMs` per candidate day
 * file); a mismatch re-reads the days, `history_add` clears the cache so this
 * process never shows its own stale write, and no TTL is involved — unchanged
 * files are never re-read, changed ones are read immediately.
 */
const blockCache = new Map()
const warnedOnce = new Set()

/**
 * 诊断（`test/probe-*.mjs` 与日志行共用）：最近一次注入处理做了什么。`reason`：
 *
 *   - message-decision 路径：`injected`（块随 `decision.messages` 进入本步）|
 *     `retired-only`（没有可注入内容，正在退休旧块）| `empty` | `disabled`；
 *   - 共用：`same-turn` | `no-new-input`（没有新输入，闸门直接跳过）|
 *     `unchanged-content`（渲染结果与现有活块相同，跳过并推进输入基线）|
 *     `subagent` | `unavailable` | `error`；
 *   - append 路径：`appended` | `kept` | `no-system-head`。
 *
 * `injected`/`seq` 保存与该次处理相关的序列号；`at` 是处理时刻。
 */
const lastSync = { at: 0, reason: 'never', length: 0, injected: null, seq: null }

/**
 * Turn-level dedupe state, keyed by the live Session **object** (WeakMap):
 * object identity is the session identity, so a rebuilt Session that happens to
 * reuse an id gets fresh state, and a dropped session is collectable without any
 * `session/disposed` bookkeeping or a bounded-eviction sweep. Module scope on
 * purpose — a config edit disposes and re-applies the plugin, and the new
 * instance must still know that the current user turn was already served (or
 * that the switch flipped mid-turn). `__resetState()` 会重新赋一个新的 WeakMap。
 */
let injectionTurnState = new WeakMap()

/**
 * Diagnostics only: how many live sessions currently hold turn state. The
 * FinalizationRegistry callback prunes the count once a session is collected,
 * which makes `__stateSizes().turnState` an observable reclaimability signal for
 * the probes (`WeakMap` itself intentionally exposes no size).
 */
let injectionTurnStateLive = 0
const injectionTurnStateRegistry = typeof FinalizationRegistry === 'function'
  ? new FinalizationRegistry(() => {
    injectionTurnStateLive = Math.max(0, injectionTurnStateLive - 1)
  })
  : null

/**
 * How the host accepts our injection — decided by behaviour, never by a version
 * string:
 *
 *   - `unknown` until the first pass proves one way or the other;
 *   - `messages` — the host honours `PreStepDecision.messages` and writes them
 *     as `user/message` (`surfaceOp: 'append'`) right after `step/start`;
 *   - `append` (the fallback mode) — it does not (no `messages` on the
 *     payload/decision, or the message never reaches the log), so the append
 *     path takes over: `session.append` + `surfaceOp: replace`, with the
 *     `hasSystemHead` guard.
 *
 * Module scope for the same reason as `injectionTurnState`: a re-applied
 * instance (config edit) must agree about the host it runs on.
 */
let messageDecisionMode = 'unknown'

/**
 * Retirement plan of the current turn, keyed by the live Session object.
 *
 * `agent/pre-step` only *prepares* it (the step is not open yet, so a
 * `developer/message` written there would be rejected at replay); the
 * `session/event` listener commits it one microtask after the matching
 * `step/start`. Shape:
 *
 *   `{ turn, step, signal, stale: number[], retireQueued, admitted, injectedId }`
 */
let pendingBySession = new WeakMap() // __resetState() 会重建

/**
 * Open turn/step per Session, maintained incrementally from `session/event`.
 * The host requires step-scoped events to match an open `(turn, step)` exactly,
 * so retirement reads it instead of guessing.
 */
let openBySession = new WeakMap() // __resetState() 会重建

/** Diagnostics: the last retirement batch (block count + the seqs it shadowed). */
const lastRetire = { at: 0, count: 0, seqs: [] }

/** Diagnostics: seq the host wrote our injected message at (`null` until seen). */
let lastAdmittedSeq = null

/**
 * 注入输入闸的每会话基线，keyed by the live Session object（与 `injectionTurnState`
 * 同一套对象身份语义）。
 *
 * 真实宿主顺序是 claim → `agent/pre-step` → `step/start` → append `user/message`
 * （dsh-agent-loop/src/agent.ts），所以「本轮有没有新输入」必须以 pre-step 拿到的
 * `payload.messages`（claimed 批次）为主依据；`session/event` 只做 id 级对账与
 * surface 侧诊断，不再单独推进闸门。
 *
 *   - `inputVersion`：累计观察到的不同输入 id 数（claimed 或落盘都算，id 去重）。
 *   - `injectedVersion`：已经注入（或确认无需重复注入）到的 `inputVersion`。
 *   - `inputIds`：已计数的消息 id 集合（上限 INPUT_ID_CAP，FIFO 淘汰），保证 claim
 *     与随后落盘的同一条消息只算一次。
 *   - `lastClaimKey` / `lastClaimCount`：最近一次 pre-step 的 claimed 指纹与条数（诊断）。
 *   - `lastInputSeq` / `injectedInputSeq`：surface 侧诊断（落盘输入事件的 seq）。
 *
 * 初始版本都是 0 / -1：插件刚 apply / 会话刚恢复时没有观察到任何输入，第一次
 * 注入要等真正的输入出现（PLAN-07 §9 D3）。
 */
let inputStateBySession = new WeakMap() // __resetState() 会重建

/** 诊断：最后处理过的会话的输入基线读数（WeakMap 不可枚举，只能这样暴露）。 */
const lastInput = {
  inputSeq: -1,
  injectedSeq: -1,
  inputVersion: 0,
  injectedVersion: 0,
  inputIds: 0,
  claims: 0,
  claimInputs: 0,
}

/**
 * 输入白名单：只有这些 `source.kind` 的 `user/message` 才算「有新输入」。
 * 来源是本机真实会话日志实测（EVIDENCE-07 §1.5/§1.7）：`agent-teams` / `tool-jobs`
 * 等第三方插件 kind 只在真实日志里可见，不能只按第一方声明写。
 * 0.8.1 起 `subagent-settled`（后台/子代理结算通知）不再算新输入：AgentTeams 成员
 * 结束时宿主先发 `agent-teams`，随后后台子代理结算又发 `subagent-settled` 通知；
 * 后者只开启模型 step，不应触发历史日志注入（仅含它的 turn 走 `no-new-input`）。
 * 明确排除：`dsh-history-log`（自己的注入）、`dsh-mnemon`（上下文 recall，
 * 注意不是 `mnemon`）、`time-context` / `runtime-context` / `agent-instructions` /
 * `skill-catalog` / `spine-checkpoint` / `ptc-mode` / `dsh-rewind` /
 * `model-selection` / `compact-checkpoint`、`subagent-settled`（结算通知）。
 */
const INPUT_KINDS = new Set([
  'user', // 人类提问（user-rpc 也落在 kind:'user'）
  'agent-teams', // 队友消息
  'tool-jobs', // 后台任务通知
  'agent-message', // 其它 agent 的 relay
  'schedule', // 定时任务触发
  'webhook',
])

/**
 * `inputIds` 只保留最近的输入 id：claim（pre-step 的 payload.messages）与落盘
 * （session/event 的 user/message）发生在同一个 step 内，间隔极短，1024 条的
 * FIFO 窗口足够对账；不设上限会让长会话的 Set 无限增长。
 */
const INPUT_ID_CAP = 1024

/** 把状态同步到模块级诊断快照（__historyState 只能读取「最后处理过的会话」）。 */
function syncInputSnapshot(state) {
  lastInput.inputSeq = state.lastInputSeq
  lastInput.injectedSeq = state.injectedInputSeq
  lastInput.inputVersion = state.inputVersion
  lastInput.injectedVersion = state.injectedVersion
  lastInput.claims = state.lastClaimCount
  lastInput.claimInputs = state.lastClaimInputs
  lastInput.inputIds = state.inputIds.size
}

/**
 * 读取（必要时创建）一个会话的输入基线。`session.seq` 只在记录落盘事件时作
 * seq 缺省的兜底，不参与初始基线。
 */
function inputStateOf(session) {
  let state = inputStateBySession.get(session)
  if (state === undefined) {
    state = {
      inputVersion: 0,
      injectedVersion: 0,
      inputIds: new Set(),
      lastClaimKey: '',
      lastClaimCount: 0,
      lastClaimInputs: 0,
      lastInputSeq: -1,
      injectedInputSeq: -1,
    }
    inputStateBySession.set(session, state)
  }
  syncInputSnapshot(state)
  return state
}

/** 记录一条输入（claimed 消息或落盘的 user/message）：同一 id 只算一次。 */
function recordInput(state, { id, kind }) {
  if (typeof kind !== 'string' || !INPUT_KINDS.has(kind)) return false
  if (typeof id === 'string' && id) {
    if (state.inputIds.has(id)) return false
    // 到上限先删「最早插入」的 id（Set 保持插入序，按 FIFO 淘汰）：窗口外的老 id
    // 若再次出现会重新计数，但 claim 与落盘只隔一个 step，对账永远落在窗口内。
    if (state.inputIds.size >= INPUT_ID_CAP) {
      const oldest = state.inputIds.values().next()
      if (oldest.done !== true) state.inputIds.delete(oldest.value)
    }
    state.inputIds.add(id)
  }
  state.inputVersion += 1
  return true
}

/**
 * 从 pre-step 的 `payload.messages`（真实宿主的 claimed 批次）收集本轮输入。
 * 返回新增的输入条数；同一个 id 在随后落盘时不会再次推进版本。
 */
function collectClaimedInputs(state, messages) {
  if (!Array.isArray(messages)) {
    state.lastClaimKey = ''
    state.lastClaimCount = 0
    state.lastClaimInputs = 0
    syncInputSnapshot(state)
    return 0
  }
  const fingerprint = []
  let added = 0
  for (const message of messages) {
    const id = typeof message?.id === 'string' ? message.id : ''
    const kind = message?.source?.kind
    fingerprint.push(id + ':' + String(kind ?? ''))
    if (recordInput(state, { id, kind })) added += 1
  }
  state.lastClaimKey = fingerprint.join('|')
  state.lastClaimCount = messages.length
  state.lastClaimInputs = added
  syncInputSnapshot(state)
  return added
}

/** 注入成功（或内容签名相同、无需重复注入）后推进输入基线。 */
function markInputInjected(state) {
  state.injectedVersion = state.inputVersion
  state.injectedInputSeq = state.lastInputSeq
  syncInputSnapshot(state)
}

function noteSync(reason, length, extra = {}) {
  lastSync.at = Date.now()
  lastSync.reason = reason
  lastSync.length = length
  lastSync.injected = extra.injected ?? null
  lastSync.seq = extra.seq ?? null
}

/** Warn once per distinct problem: a broken workspace must not log per step. */
function warnOnce(warn, key, message) {
  if (typeof warn !== 'function') return
  if (warnedOnce.has(key)) return
  if (warnedOnce.size >= 64) warnedOnce.clear()
  warnedOnce.add(key)
  warn(message)
}

function insideRoot(root, target) {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Symlink/junction-safe containment; a missing target has nothing to leak. */
function realInside(root, target) {
  let realRoot
  try {
    realRoot = realpathSync(root)
  } catch {
    return false
  }
  let realTarget
  try {
    realTarget = realpathSync(target)
  } catch (error) {
    return error?.code === 'ENOENT'
  }
  return insideRoot(realRoot, realTarget)
}

/**
 * Synchronous workspace root: `ctx.workingDirectory.get(session)` reads the
 * committed projection (no await), which is what the host offers at this point.
 * Falls back to `DSH_WORKSPACE` and then the process directory while the
 * projection is not committed yet. A configured `workspace` is applied by
 * `syncWorkspaceRoot`, which validates it and can skip the section.
 */
function committedRoot(ctx, agent) {
  try {
    const root = ctx?.workingDirectory?.get?.(agent?.session)
    if (typeof root === 'string' && root) return resolve(root)
  } catch {
    /* the projection is not committed yet */
  }
  if (process.env.DSH_WORKSPACE) return resolve(process.env.DSH_WORKSPACE)
  return process.cwd()
}

function syncWorkspaceRoot(ctx, settings, agent, warn) {
  const base = typeof settings.workspace === 'string' ? settings.workspace.trim() : ''
  if (!base) return committedRoot(ctx, agent)
  const target = isAbsolute(base) ? resolve(base) : resolve(committedRoot(ctx, agent), base)
  try {
    if (statSync(target).isDirectory()) return target
    warnOnce(warn, `workspace-file:${target}`, settings.t('warn.workspaceNotDir', { target }))
  } catch (error) {
    warnOnce(
      warn,
      `workspace-missing:${target}`,
      settings.t('warn.workspaceUnavailable', {
        target,
        reason: error?.code ?? error?.message ?? error,
      }),
    )
  }
  return null
}

/**
 * The two sequences that could close our wrapper or open a comment. Everything
 * else is left verbatim so the body stays byte-identical to `history_read`.
 */
function sanitizeHistoryBody(body) {
  return String(body)
    .replace(/<\/historylogs>/gi, '&lt;/historylogs&gt;')
    .replace(/<historylogs>/gi, '&lt;historylogs&gt;')
    .replace(/<!--/g, '&lt;!--')
}

/** One day's rows, or `null` when the file is missing or unreadable (normal, not an error). */
function readDayRowsSync(settings, file) {
  let content
  try {
    content = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const rows = []
  for (const line of content.split(/\r?\n/)) {
    const entry = parseEntry(settings, line)
    if (entry) rows.push({ line, entry })
  }
  return rows
}

function wrapHistoryBlock(body, cap, view, t) {
  // Nothing logged anywhere in the window: no empty `<historylogs></historylogs>`.
  if (!view || view.entries === 0 || !body) return ''
  const text = `${HISTORYS_OPEN}\n${sanitizeHistoryBody(body)}\n${HISTORYS_CLOSE}`
  const chars = Array.from(text)
  if (chars.length <= cap) return text
  const tail = `\n${t('inject.truncated', { cap })}\n${HISTORYS_CLOSE}`
  const tailChars = Array.from(tail)
  const head = chars.slice(0, Math.max(0, cap - tailChars.length)).join('')
  return `${head}${tail}`
}

/**
 * Build the section payload for one assembly. Mirrors `recentHistory`'s walk
 * (same stop conditions, same `shapeRecentView` + `paintRead`), so with
 * `historiesInjection.entries`/`days` equal to `readEntries`/`recentEntries` the
 * body is byte-identical to `history_read`'s rendered multi-day view.
 */
function historyBlockSync(ctx, settings, agent, warn) {
  const root = syncWorkspaceRoot(ctx, settings, agent, warn)
  if (!root) return ''
  const today = nowInZone(settings)
  const dir = logDir(settings, root)
  if (!insideRoot(root, dir)) {
    warnOnce(warn, 'dir-outside', settings.t('warn.dirOutside', { dir }))
    return ''
  }

  let names
  try {
    names = readdirSync(dir)
  } catch (error) {
    if (error?.code === 'ENOENT') names = []
    else if (error?.code === 'ENOTDIR') {
      warnOnce(warn, 'dir-file', settings.t('warn.dirIsFile', { dir }))
      return ''
    } else {
      throw error
    }
  }
  if (names.length > 0 && !realInside(root, dir)) {
    warnOnce(warn, 'dir-link', settings.t('warn.dirLink', { dir }))
    return ''
  }

  const dates = names
    .filter((entry) => FILE_RE.test(entry))
    .map((entry) => FILE_RE.exec(entry)[1])
    .sort()

  const key = [
    root,
    dir,
    today.date,
    settings.historiesInjectionEntries,
    settings.historiesInjectionDays,
    settings.historiesInjectionMaxChars,
    settings.timeFormat.text,
  ].join('|')
  const window = Array.from({ length: settings.historiesInjectionDays }, (_, index) => shiftDate(today.date, -index))
  const signature = [
    dates.join(','),
    ...window.map((date) => {
      try {
        const info = statSync(logFile(settings, root, date))
        return `${date}:${info.size}:${info.mtimeMs}`
      } catch {
        return `${date}:-`
      }
    }),
  ].join('|')
  const cached = blockCache.get(key)
  if (cached !== undefined && cached.signature === signature) return cached.text

  const earliest = dates.length > 0 ? dates[0] : null
  const days = []
  let total = 0
  let walked = 0
  let cursor = today.date
  for (let index = 0; index < settings.historiesInjectionDays; index += 1) {
    const rows = readDayRowsSync(settings, logFile(settings, root, cursor)) ?? []
    days.push({ date: cursor, rows })
    walked += 1
    total += rows.length
    if (total >= settings.historiesInjectionEntries) break
    if (earliest === null || cursor <= earliest) break
    cursor = shiftDate(cursor, -1)
  }
  days.reverse() // oldest -> newest

  const view = shapeRecentView(settings, {
    root,
    dir,
    today,
    dates,
    days,
    walked,
    total,
    tailBudget: settings.historiesInjectionEntries,
  })
  const text = wrapHistoryBlock(
    paintRead(view, settings)[0]?.text ?? '',
    settings.historiesInjectionMaxChars,
    view,
    settings.t,
  )
  setBounded(blockCache, key, { signature, text })
  return text
}

/* ------------------------------------- session injection (`agent/pre-step`) */

/**
 * Plain text of one history-log injection event, or `null` when the event is
 * not one. Only `user/message` events whose source is ours and whose form is
 * `recall` count, so a surface node written by anything else never looks like a
 * live block.
 * @param {object|undefined} event `session.eventAt(seq)`
 * @returns {string|null}
 */
function injectionText(event) {
  if (event?.type !== 'user/message') return null
  const data = event.data
  const source = data?.source
  if (source === null || typeof source !== 'object') return null
  if (source.kind !== name || source.form !== HISTORYLOG_FORM) return null
  const parts = data.content
  if (typeof parts === 'string') return parts
  if (!Array.isArray(parts)) return null
  let text = ''
  for (const part of parts) {
    if (part?.type !== 'text' || typeof part.text !== 'string') return null
    text += part.text
  }
  return text
}

/**
 * The injections the model can currently see, oldest first.
 *
 * Reads `session.surface.nodes` (mnemon does the same) instead of the event
 * list: the log is append-only, so blocks replaced earlier stay in it forever,
 * while the surface is the exact ordered view a request is derived from.
 * @returns {{ seq: number, text: string }[]}
 */
function liveInjections(session) {
  const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : []
  const live = []
  for (const seq of nodes) {
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      event = undefined
    }
    const text = injectionText(event)
    if (text !== null) live.push({ seq, text })
  }
  return live
}

/**
 * Residual protected-head guard for the message-decision path.
 *
 * The host writes `system/message` between `step/start` and the messages it
 * admits, so an injection cannot normally precede it. The remaining way to break
 * that order is a step that commits no system message at all: our message would
 * then become surface node 0 and the system prompt written later would be
 * rejected at replay (`system/message requires a protected first surface head`).
 * So inject only when the surface is still empty (a fresh session — the host is
 * about to write the head) or when its **first** node already is the system
 * prompt. Skipping the injection still retires the old blocks: retirement is
 * legal either way.
 *
 * Unlike `hasSystemHead` this looks at node 0 only, which is exactly what the
 * host's rule constrains.
 * @returns {boolean}
 */
function surfaceHeadOk(session) {
  const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : []
  if (nodes.length === 0) return true
  let first
  try {
    first = session.eventAt(nodes[0])
  } catch {
    first = undefined
  }
  return first?.type === 'system/message'
}

/**
 * Whether the surface already carries the host's protected system head.
 *
 * The message-decision path does not need it, because the host writes
 * `system/message` between `step/start` and the messages it admits. Kept for
 * `syncBlock`, where a `session.append` from `agent/pre-step` can still land in
 * front of the head and make the log unloadable.
 *
 * The host accepts a `system/message` only as the **first** surface node: while
 * the surface is non-empty and no protected head exists it throws
 * `system/message requires a protected first surface head` and the session is
 * rejected at replay. A `user/message` appended before the system prompt is
 * therefore enough to make a session unloadable, and `agent/pre-step` can run
 * before the host has appended that prompt. So an injection waits for the head:
 * the first turn of a fresh session has no history worth showing yet, and the
 * block follows on the next turn.
 * @returns {boolean}
 */
function hasSystemHead(session) {
  const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : []
  for (const seq of nodes) {
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      event = undefined
    }
    if (event?.type === 'system/message') return true
  }
  return false
}

/* ------------------------------------ message-decision injection */

/**
 * The open turn/step this process has seen for a session.
 *
 * `session/event` maintains `openBySession` incrementally; the backward scan
 * is only a fallback for a session whose `turn/start` predates this plugin
 * instance (a re-applied config, a resumed session).
 * @returns {{ turn: number|null, step: number|null }|undefined} `undefined`
 *   when no turn is open (the host requires step events inside one).
 */
function openPositionOf(session) {
  const tracked = openBySession.get(session)
  if (tracked !== undefined) return tracked
  let tail = -1
  try {
    tail = Number(session?.seq) - 1
  } catch {
    return undefined
  }
  for (let seq = tail; seq >= 0; seq -= 1) {
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      event = undefined
    }
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'turn/end') return undefined
    if (event.type === 'turn/start') return { turn: event.data?.turn ?? null, step: null }
    if (event.type === 'step/start') return { turn: event.data?.turn ?? null, step: event.data?.step ?? null }
    if (event.type === 'step/end') return { turn: event.data?.turn ?? null, step: null }
  }
  return undefined
}

function noteRetire(count, seqs) {
  lastRetire.at = Date.now()
  lastRetire.count = count
  lastRetire.seqs = seqs
}

/**
 * Retire every block `pending.stale` names, inside the step that just opened.
 *
 * Runs from a `queueMicrotask` queued by `onSessionEvent`, never synchronously:
 * `Session.commit` keeps `entry.appending = true` while `session/event`
 * listeners run, and a second append there throws
 * `session append cannot reenter while another append is being published`.
 * One microtask later the step is open (the host has not built its request
 * yet), which is exactly what `developer/message` requires.
 *
 * An empty-content `developer/message` is a public representation that derives
 * no model message (surface.ts: "empty content ... produces none"), so the old
 * block leaves the surface without polluting the prompt. A failure is logged
 * and retried on the next turn — the request is never cancelled (mnemon's
 * `agent.cancel` is deliberately not copied).
 */
function retireBlocks(session, pending, warn, t) {
  try {
    if (pending.signal?.aborted === true) {
      warnOnce(warn, 'retire-aborted', t('warn.retireAborted'))
      return
    }
    const open = openPositionOf(session)
    if (open === undefined || open.turn !== pending.turn || open.step !== pending.step) {
      warnOnce(warn, `retire-closed:${pending.turn}:${pending.step}`, t('warn.retireClosed'))
      return
    }
    const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : []
    const visible = new Set(nodes)
    const seqs = []
    for (const seq of pending.stale) {
      // Compaction / rewind may already have replaced the node: re-check the
      // live surface before citing it (mnemon does the same).
      if (!visible.has(seq)) continue
      try {
        session.append('developer/message', {
          turn: pending.turn,
          step: pending.step,
          message: {
            id: randomUUID(),
            role: 'developer',
            content: [],
            source: { kind: name, form: HISTORYLOG_RETIRED_FORM },
          },
        }, {
          surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
          sourceEventSeqs: [seq],
        })
        seqs.push(seq)
      } catch (error) {
        warnOnce(
          warn,
          `retire:${seq}:${error?.code ?? error?.message ?? error}`,
          t('warn.retireFailed', { seq, reason: error?.message ?? error }),
        )
      }
    }
    if (seqs.length > 0) noteRetire(seqs.length, seqs)
  } catch (error) {
    warnOnce(
      warn,
      `retire-outer:${error?.code ?? error?.message ?? error}`,
      t('warn.retireError', { reason: error?.message ?? error }),
    )
  }
}

/**
 * The plugin's single `session/event` listener.
 *
 * Two jobs, both O(1) for sessions that hold no pending plan:
 *
 *   1. track the open `(turn, step)` of every session (needed by retirement);
 *   2. commit the retirement prepared by the matching `agent/pre-step` pass:
 *      the matching `step/start` queues one microtask, and `user/message` /
 *      `step/end` double as the L3 probe (did the host really write our
 *      message?) and as the cleanup point.
 *
 * Post-commit semantics matter: this runs after the event is in the log and
 * folded into the surface, so `session.surface.nodes` already reflects it.
 * Must stay synchronous — the emit mode does not await listeners.
 */
function onSessionEvent(session, event, warn, t) {
  if (session === null || typeof session !== 'object') return
  if (event === null || typeof event !== 'object') return
  // Our own retirement writes must never re-enter the planner.
  if (event.type === 'developer/message') return
  const turn = typeof event.data?.turn === 'number' ? event.data.turn : undefined
  const step = typeof event.data?.step === 'number' ? event.data.step : undefined

  switch (event.type) {
    case 'turn/start':
      openBySession.set(session, { turn: turn ?? null, step: null })
      break
    case 'step/start': {
      const open = openBySession.get(session)
      if (open === undefined) openBySession.set(session, { turn: turn ?? null, step: step ?? null })
      else {
        open.turn = turn ?? open.turn
        open.step = step ?? null
      }
      break
    }
    case 'step/end': {
      const open = openBySession.get(session)
      if (open !== undefined && (turn === undefined || open.turn === turn)) open.step = null
      break
    }
    case 'turn/end':
      openBySession.delete(session)
      break
    default:
      break
  }

  const pending = pendingBySession.get(session)

  // 记录「新输入」：只有白名单来源的用户消息才算（见 INPUT_KINDS）；自己注入的
  // 块（source.kind 是插件名 / 命中 pending.injectedId）与上下文类消息一律不计。
  // 没有退休计划的会话也要执行，否则它们永远攒不到输入基线。
  if (event.type === 'user/message') {
    const data = event.data
    const kind = data?.source?.kind
    const own = kind === name
      || (pending !== undefined && pending.injectedId !== undefined && data?.id === pending.injectedId)
    if (!own && typeof kind === 'string' && INPUT_KINDS.has(kind)) {
      const state = inputStateOf(session)
      const seq = typeof event.seq === 'number'
        ? event.seq
        : (typeof session.seq === 'number' ? session.seq - 1 : state.lastInputSeq)
      const id = typeof data?.id === 'string' ? data.id : ''
      if (id === '') {
        // 没有 id 的落盘消息无法与 pre-step 的 claim 对账：recordInput 没有去重键，
        // 每见到一次就推进一个版本，等于把 claim 与落盘的同一条消息记成两次。
        // 真实宿主与 L1 降级夹具的落盘输入消息都带 id，因此这里只更新 surface 侧
        // seq 诊断，不推进 inputVersion。
        if (seq > state.lastInputSeq) state.lastInputSeq = seq
        syncInputSnapshot(state)
      } else {
        // 与 pre-step 的 claim 按 id 对账：claim 已计入的 id 不再推进版本，只补上
        // surface 侧 seq 诊断；若该版本已注入，injectedSeq 同步跟进。
        const added = recordInput(state, { id, kind })
        if (seq > state.lastInputSeq) state.lastInputSeq = seq
        if (!added && state.injectedVersion >= state.inputVersion) {
          state.injectedInputSeq = state.lastInputSeq
        }
        syncInputSnapshot(state)
      }
    }
  }

  if (pending === undefined) return

  if (event.type === 'step/start'
    && pending.retireQueued !== true
    && pending.turn === turn
    && pending.step === step) {
    pending.retireQueued = true
    if (pending.stale.length > 0) {
      // Not a style choice: appending here would throw (see retireBlocks).
      queueMicrotask(() => retireBlocks(session, pending, warn, t))
    }
  }

  // An assistant event with this step's coordinates proves the step really
  // reached the model. A step that is cancelled (Esc) or whose prepareRequest
  // throws never gets here, so an unadmitted injection in such a step says
  // nothing about host support. (`request/header` is *not* usable as a signal:
  // the host writes it only for the first request or when the header changes.)
  if ((event.type === 'assistant/attempt' || event.type === 'assistant/message')
    && pending.turn === turn
    && (step === undefined || pending.step === step)) {
    pending.reachedModel = true
  }

  const admitted = event.type === 'user/message'
    && pending.injectedId !== undefined
    && event.data?.id === pending.injectedId
  if (admitted) {
    pending.admitted = true
    // Diagnostics only: the host's event carries its seq on most builds; fall
    // back to the log length so a host that omits it still reports a number.
    lastAdmittedSeq = typeof event.seq === 'number'
      ? event.seq
      : (typeof session.seq === 'number' ? session.seq - 1 : null)
    if (messageDecisionMode === 'unknown') messageDecisionMode = 'messages'
    return
  }

  if (event.type === 'step/end' && pending.turn === turn && pending.step === step) {
    // Downgrade only on positive evidence that the host ignored our message:
    // the step must have reached the model (an assistant event exists), must
    // not have been cancelled, and must not have admitted the injection. A
    // cancelled step or a failed prepareRequest is not host incapability, so it
    // warns nothing and keeps the new path.
    if (pending.injectedId !== undefined
      && pending.admitted !== true
      && pending.signal?.aborted !== true
      && pending.reachedModel === true) {
      messageDecisionMode = 'append'
      warnOnce(warn, 'message-decision-ignored', t('warn.messageDecisionIgnored'))
    }
    pendingBySession.delete(session)
    return
  }

  if (event.type === 'turn/end' && (turn === undefined || pending.turn === turn)) {
    pendingBySession.delete(session)
  }
}

/**
 * One `agent/pre-step` pass: inject the block into the step's message list and
 * plan the retirement of the blocks it supersedes.
 *
 * `decision.messages` can only *add* a message (the host writes every entry with
 * `surfaceOp: 'append'`, in order, after `step/start`), so "clear the previous
 * block" needs a step-scoped event — the empty `developer/message` that
 * `retireBlocks` writes one microtask later. Both happen inside the same step, so
 * the surface ends up with exactly one live `<historylogs>` node at the newest
 * position.
 *
 * Rules:
 *
 *   1. subagent → untouched (and no plan is recorded);
 *   2. no `session.append` → one warning, nothing written (retirement needs it);
 *   3. 同 `turn` + 同 `enabled` + 没有新输入 → `same-turn`；开启注入但本 turn
 *      还没有任何新的真实输入（INPUT_KINDS）→ `no-new-input`，不建 pending、
 *      不退休、不写事件；
 *   4. switch off / empty render → inject nothing but still retire every old
 *      block (`retired-only`): switching injection off **clears** the surface;
 *   5. the `system/message` head is the host's business: it writes the prompt
 *      between `step/start` and `decision.messages`, so only `surfaceHeadOk()`
 *      remains (surface empty or node 0 already the system prompt); the append
 *      path keeps `hasSystemHead`;
 *   6. a new turn → append one message to `decision.messages`, never a new
 *      array and never a replacement of what `next()` returned (the turn's own
 *      user message lives there);
 *   7. the host must honour `messages` (L1/L2 probes); if it does not, warn
 *      once and run `syncBlock` — the append+replace path — from then on.
 *
 * Retirement idempotence: the plan is built only on the single pass per turn
 * that `injectionTurnState` lets through, and that pass runs *before*
 * `step/start`, i.e. before this turn's own message exists — so on the normal
 * path `stale` names blocks of earlier turns only. **Exception:** flipping
 * `historiesInjection.enabled` mid-turn re-evaluates the pass (`enabled`
 * participates in the dedupe), and then the block injected earlier in the same
 * turn *is* in
 * `stale` and gets retired — that is the intended "switch off clears the
 * surface" behaviour, not self-destruction.
 *
 * @param {object} ctx plugin context (workspace projection)
 * @param {object} settings normalized config
 * @param {object} payload `agent/pre-step` payload
 * @param {object} decision what `next()` returned
 * @param {Function} warn logger.warn, or undefined
 * @returns {object} the decision to hand back to the host
 */

function injectBlock(ctx, settings, payload, decision, warn) {
  const agent = payload?.agent
  if (subagentDepth(agent) > 0) {
    noteSync('subagent', 0)
    return decision
  }
  const session = agent?.session
  if (session === null || typeof session !== 'object' || typeof session.append !== 'function') {
    noteSync('unavailable', 0)
    warnOnce(warn, 'no-session-append', settings.t('warn.noSessionAppend'))
    return decision
  }

  // 真实宿主的本轮输入只存在于 pre-step 的 payload.messages（claim 之后、落盘之前）：
  // 先记账，闸门与 L1/L2 降级路径都以它为准；session/event 之后按 id 对账。
  const input = inputStateOf(session)
  collectClaimedInputs(input, payload?.messages)

  const appendFallback = () => {
    // 本函数上面已经 claim 过本轮输入；这里必须关掉 syncBlock 的再次收集，
    // 否则没有 id 的 claimed 消息会在同一个 step 里被记成两次输入。
    syncBlock(ctx, settings, agent, payload, warn, { collectInputs: false })
    return decision
  }

  if (messageDecisionMode === 'append') return appendFallback()

  const turn = payload?.turn
  const step = payload?.step
  // L1 (payload) + L2 (decision) probes. Both must be arrays: a host that
  // ignores `messages` would read `decision.messages.length` on the object we
  // return and fail the whole turn, so the shape is decided *before* it goes
  // back — never by returning first and observing later.
  if (!Array.isArray(payload?.messages)
    || !Array.isArray(decision.messages)
    || typeof turn !== 'number'
    || typeof step !== 'number') {
    messageDecisionMode = 'append'
    warnOnce(warn, 'append-host', settings.t('warn.appendHost'))
    return appendFallback()
  }

  const enabled = settings.historiesInjectionEnabled === true
  // 输入闸（PLAN-06 并入）：同 turn 快路径只在「没有新输入」时直接返回；有新输入
  // （steer / 队友消息 …）就继续往下，允许同 turn 再注入一次。版本号按消息 id
  // 累计，claim 与随后落盘的同一条输入只算一次。
  const hasNewInput = input.inputVersion > input.injectedVersion
  const previous = injectionTurnState.get(session)
  if (previous !== undefined && previous.turn === turn && previous.enabled === enabled
    && (!enabled || !hasNewInput)) {
    noteSync('same-turn', 0)
    return decision
  }
  // 开启注入时没有新输入 → 不创建 pending、不退休、不写任何事件（旧块留在表面上）。
  // 关闭注入时保持原语义（same-turn → 退休旧块）。
  if (enabled && !hasNewInput) {
    noteSync('no-new-input', 0)
    return decision
  }
  // Recorded before the work below: one attempt per turn, even when it fails.
  if (!injectionTurnState.has(session)) {
    injectionTurnStateLive += 1
    injectionTurnStateRegistry?.register(session, 0)
  }
  injectionTurnState.set(session, { turn, enabled })

  // Every block on the surface right now belongs to an earlier turn: this
  // turn's own message cannot exist yet (pre-step runs before step/start).
  const live = liveInjections(session)
  const block = enabled ? historyBlockSync(ctx, settings, agent, warn) : ''
  // 内容签名（第二道闸）：渲染文本与最新活块完全一致时不必再注入，避免每个 turn
  // 都写一份内容相同的块；推进输入基线，后续 step 不再反复重算。
  if (block) {
    const text = `${settings.t('inject.prefix')}\n${block}`
    const latest = live.at(-1)
    if (latest !== undefined && latest.text === text) {
      markInputInjected(input)
      noteSync('unchanged-content', block.length, { seq: latest.seq })
      return decision
    }
  }
  const stale = live.map((entry) => entry.seq)
  const pending = {
    turn,
    step,
    signal: payload.signal,
    stale,
    retireQueued: false,
    admitted: false,
    reachedModel: false,
    injectedId: undefined,
  }
  pendingBySession.set(session, pending)
  lastAdmittedSeq = null

  if (!block) {
    // 空历史（或关闭注入）的语义：本步已经检查过，按「检查过即视为已处理」推进
    // 输入基线，同一 turn 的后续 step 因此直接走 same-turn，不会因为本步模型写了
    // history_add 就在下一步突然补注。关闭注入（!enabled）时不推进：关闭期间到达
    // 的输入要在重新打开开关之后仍被判为「有新输入」。
    if (enabled) markInputInjected(input)
    // Nothing to inject this pass — but the old blocks still have to go:
    // switching injection off clears the surface instead of keeping a stale
    // copy around.
    noteSync(
      stale.length > 0 ? 'retired-only' : enabled ? 'empty' : 'disabled',
      0,
      { seq: stale.at(-1) ?? null },
    )
    return decision
  }

  if (!surfaceHeadOk(session)) {
    // Node 0 of the surface is not the host's protected system head, so a user
    // message injected now could make the log unloadable. The prepared `stale`
    // plan still runs (retirement is legal in this state).
    noteSync('no-system-head', block.length, { seq: stale.at(-1) ?? null })
    return decision
  }

  const text = `${settings.t('inject.prefix')}\n${block}`
  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: name, form: HISTORYLOG_FORM },
  }
  pending.injectedId = message.id
  markInputInjected(input)
  noteSync('injected', block.length)
  return { ...decision, messages: [...decision.messages, message] }
}

/**
 * Append fallback: keep exactly one `<historylogs>` block on the session surface
 * with `session.append` + `surfaceOp: replace`.
 *
 * Only reached when the host does not honour `decision.messages` (`injectBlock`
 * L1/L2 probes, or a global downgrade after the L3 probe saw the message never
 * land). Everything below still applies verbatim on that path, including the
 * `hasSystemHead` guard, because this write happens *before* `step/start` and can
 * therefore race the host's system prompt.
 *
 * Called from the global `agent/pre-step` listener after the rest of the chain
 * ran and only for `enter` decisions. The host fires that event once per model
 * step, but the block is wanted **once per user turn**, so the rules are:
 *
 * `injectBlock` 在进入本函数前已经收集过本轮 claimed 输入（`payload.messages`），
 * 所以它的 appendFallback 传 `collectInputs: false`：同一个 step 里只收集一次，
 * 没有 id 的消息才不会被重复计数；直接调用（没有 pre-step 记账）时默认仍会收集。
 *
 *   1. subagent (`delegationDepth`/`subagentDepth` > 0) → untouched;
 *   2. no `session.append` → one warning, no injection, never a fallback to
 *      request rewriting;
 *   3. 同 `turn` + 同 `enabled` + 没有新输入 → `same-turn`；开启注入但本 turn
 *      还没有任何新的真实输入（见 `INPUT_KINDS`）→ `no-new-input`，不写事件；
 *   4. `historiesInjection.enabled: false` or an empty render → **write nothing**
 *      (`disabled` / `empty`), and keep whatever block is already on the surface
 *      (`kept`): switching injection off must never touch the log again. The
 *      stale block disappears at the next pass that has content, because that
 *      append replaces it;
 *   5. no `system/message` on the surface yet → `no-system-head`, nothing
 *      written: a user message ahead of the protected system head makes the
 *      session unloadable (see `hasSystemHead`);
 *   6. 有新 `turn` 且渲染文本与最新活块不同 → append 一条新 `user/message`
 *      (`source.form: 'recall'`)，`surfaceOp` **替换**最新块，表面上始终只有
 *      一份有效注入；文本完全相同时走内容签名（`unchanged-content`）跳过，
 *      并推进输入基线，避免每个 turn 都写一份重复块；
 *   7. `turn` 缺失（宿主没传）→ 没有 turn 去重，但仍受输入闸与内容签名约束。
 *
 * This path writes **no step-scoped event**: `agent/pre-step` runs before
 * `step/start` and the host requires a `developer/message` inside an open step,
 * so a retirement attempted here would reject the session at replay. Blocks are
 * therefore replaced one per turn (newest first) and never deleted; on the
 * message-decision path `retireBlocks` does the clearing inside the step
 * instead. Replacing the old node *in the same append* also means a throwing
 * append cannot lose the only visible block: the old one simply stays.
 */
function syncBlock(ctx, settings, agent, payload, warn, { collectInputs = true } = {}) {
  if (subagentDepth(agent) > 0) {
    noteSync('subagent', 0)
    return
  }
  const session = agent?.session
  if (session === null || typeof session !== 'object' || typeof session.append !== 'function') {
    noteSync('unavailable', 0)
    warnOnce(warn, 'no-session-append', settings.t('warn.noSessionAppend'))
    return
  }

  // 每个用户轮次只要一份注入，而不是每个模型 step 一份：`agent/pre-step` 每个
  // step 都会触发（工具批次后还会再来一次），但块只需要一轮一份。`enabled` 参与
  // 比较，所以同轮内切换开关会立即生效（按规则 4 变成「什么都不写」）。宿主不传
  // `turn` 时跳过 turn 去重，但下面的输入闸与内容签名仍然生效。
  const turn = payload?.turn
  const enabled = settings.historiesInjectionEnabled === true
  // 输入闸（与 injectBlock 同一套判据）：有新输入才允许写；同 turn 快路径也必须
  // 先看输入版本，否则同 turn 内后到的输入永远拿不到注入。从 injectBlock 的
  // appendFallback 进来时那边已经收集过本轮 claimed 输入（collectInputs:false）；
  // 直接调用本函数（没有 pre-step 记账）时才自己收集，保证有 claimed 输入可用。
  // 只有收集一次才不会把没有 id 的消息重复计数（id 去重对它无效）。
  const input = inputStateOf(session)
  if (collectInputs) collectClaimedInputs(input, payload?.messages)
  const hasNewInput = input.inputVersion > input.injectedVersion
  if (turn !== undefined) {
    const previous = injectionTurnState.get(session)
    if (previous !== undefined && previous.turn === turn && previous.enabled === enabled
      && (!enabled || !hasNewInput)) {
      noteSync('same-turn', 0)
      return
    }
    if (!injectionTurnState.has(session)) {
      injectionTurnStateLive += 1
      injectionTurnStateRegistry?.register(session, 0)
    }
    injectionTurnState.set(session, { turn, enabled })
  }
  if (enabled && !hasNewInput) {
    // 没有新输入：不写事件、不创建 pending、不动表面。
    noteSync('no-new-input', 0)
    return
  }

  const existing = liveInjections(session)
  const block = enabled ? historyBlockSync(ctx, settings, agent, warn) : ''

  if (!block) {
    // 与 injectBlock 同一语义：本轮已经检查过（空渲染也算「已处理」），推进输入
    // 基线，后续 step 因此走 same-turn / no-new-input；关闭注入时不推进。
    if (enabled) markInputInjected(input)
    // Nothing to inject this pass, so nothing is written — a switch-off (or an
    // empty render) must never append a retirement event again. An existing
    // block stays on the surface until a later pass with content replaces it.
    noteSync(
      existing.length > 0 ? 'kept' : settings.historiesInjectionEnabled ? 'empty' : 'disabled',
      0,
      { seq: existing.at(-1)?.seq ?? null },
    )
    return
  }

  if (!hasSystemHead(session)) {
    // The host's system prompt is not on the surface yet: injecting now would
    // put a user message in front of the protected head and make the log
    // unloadable. Skip without writing; a later turn injects normally.
    noteSync('no-system-head', block.length)
    return
  }

  const text = `${settings.t('inject.prefix')}\n${block}`
  const latest = existing.at(-1)
  // 内容签名（第二道闸）：渲染结果与最新活块完全一致时跳过写入并推进输入基线。
  if (latest !== undefined && latest.text === text) {
    markInputInjected(input)
    noteSync('unchanged-content', block.length, { seq: latest.seq })
    return
  }

  if (existing.length > 1) {
    // Only the newest block is replaced, the older ones stay on the surface
    // untouched, and the user hears about it once.
    warnOnce(
      warn,
      `multi-block:${session.id ?? 'session'}`,
      settings.t('warn.multiBlock', { count: existing.length }),
    )
  }

  // `sourceEventSeqs` lives on the event envelope (not in `data`) and must cite
  // every node the replacement shadows — here exactly the newest block.
  const options = latest === undefined
    ? { surfaceOp: 'append' }
    : {
      surfaceOp: { op: 'replace', startSeq: latest.seq, endSeq: latest.seq },
      sourceEventSeqs: [latest.seq],
    }
  let event
  try {
    event = session.append('user/message', {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: name, form: HISTORYLOG_FORM },
    }, options)
  } catch (error) {
    noteSync('error', 0)
    warnOnce(
      warn,
      `append:${error?.code ?? error?.message ?? error}`,
      settings.t('warn.appendFailed', { reason: error?.message ?? error }),
    )
    return
  }
  markInputInjected(input)
  noteSync('appended', block.length, { injected: event?.seq ?? null })
}

/* --------------------------------------------- settings panel endpoint (/api) */

/**
 * `GET/POST /history-log/api` — the DSH settings panel reads the live config
 * here and writes edits back through the profile patch.
 *
 * GET returns the flat document (`historiesInjection` object plus top-level
 * keys) merged with `{ ok: true, settings }`, whose `settings` is that same
 * document, so the
 * panel never has to know plugin internals: GET → edit fields → POST the whole
 * document back.
 */
const CONFIG_ROUTE = '/history-log/api'
const CONFIG_BODY_LIMIT = 64 * 1024

function configDocument(settings) {
  return {
    historiesInjection: {
      enabled: settings.historiesInjectionEnabled,
      entries: settings.historiesInjectionEntries,
      days: settings.historiesInjectionDays,
      maxChars: settings.historiesInjectionMaxChars,
    },
    workspace: settings.workspace,
    dir: settings.dir,
    timezone: settings.timezone,
    timeFormat: settings.timeFormat.text,
    maxChars: settings.maxChars,
    readEntries: settings.readEntries,
    recentEntries: settings.recentEntries,
    recentDays: settings.recentDays,
    listLimit: settings.listLimit,
    search: {
      limit: settings.searchLimit,
      days: settings.searchDays,
      maxLines: settings.searchMaxLines,
    },
    guard: settings.guard,
    allowSubagents: settings.allowSubagents,
  }
}

/**
 * Strict validation for the panel write path: unlike `readConfig`, a bad value
 * is an error the user must see, never a silent fallback.
 * @returns {object} only the keys the request actually carried
 */
function readConfigPatch(input, t) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(t('error.config.bodyNotObject'))
  }
  const number = (value, label, min, max) => {
    const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
    if (typeof parsed !== 'number' || !Number.isFinite(parsed)) {
      throw new Error(t('error.config.number', { label, value: describeConfigValue(value, t) }))
    }
    if (!Number.isInteger(parsed)) {
      throw new Error(t('error.config.integer', { label, value: describeConfigValue(value, t) }))
    }
    if (parsed < min || parsed > max) {
      throw new Error(t('error.config.range', { label, min, max, value: parsed }))
    }
    return parsed
  }
  const bool = (value, label) => {
    if (typeof value !== 'boolean') {
      throw new Error(t('error.config.boolean', { label, value: describeConfigValue(value, t) }))
    }
    return value
  }
  const text = (value, label, allowEmpty = false) => {
    if (typeof value !== 'string') {
      throw new Error(t('error.config.string', { label, value: describeConfigValue(value, t) }))
    }
    const trimmed = value.trim()
    if (!trimmed && !allowEmpty) throw new Error(t('error.config.empty', { label }))
    return trimmed
  }
  const patch = {}
  if (Object.hasOwn(input, 'workspace')) patch.workspace = text(input.workspace, 'workspace', true)
  if (Object.hasOwn(input, 'dir')) patch.dir = text(input.dir, 'dir')
  // A legacy `language` key is ignored like any other unknown top-level key
  // (not validated, not saved); the output follows the host language now.
  if (Object.hasOwn(input, 'timezone')) {
    const zone = text(input.timezone, 'timezone')
    if (makeZoneFormatter(zone) === null) {
      throw new Error(t('error.config.timezone', { zone }))
    }
    patch.timezone = zone
  }
  if (Object.hasOwn(input, 'timeFormat')) {
    const format = text(input.timeFormat, 'timeFormat')
    if (compileTimeFormat(format) === null) {
      throw new Error(t('error.config.timeFormat', { format }))
    }
    patch.timeFormat = format
  }
  if (Object.hasOwn(input, 'maxChars')) patch.maxChars = number(input.maxChars, 'maxChars', 1, 4000)
  if (Object.hasOwn(input, 'readEntries')) patch.readEntries = number(input.readEntries, 'readEntries', 1, 1000)
  if (Object.hasOwn(input, 'recentEntries')) {
    patch.recentEntries = number(input.recentEntries, 'recentEntries', 1, 200)
  }
  if (Object.hasOwn(input, 'recentDays')) patch.recentDays = number(input.recentDays, 'recentDays', 1, 365)
  if (Object.hasOwn(input, 'listLimit')) patch.listLimit = number(input.listLimit, 'listLimit', 1, 500)
  if (Object.hasOwn(input, 'guard')) patch.guard = bool(input.guard, 'guard')
  if (Object.hasOwn(input, 'allowSubagents')) {
    patch.allowSubagents = bool(input.allowSubagents, 'allowSubagents')
  }
  if (Object.hasOwn(input, 'search')) {
    const raw = input.search
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(t('error.config.searchObject'))
    }
    const unknown = Object.keys(raw).filter((key) => !['limit', 'days', 'maxLines'].includes(key))
    if (unknown.length > 0) {
      throw new Error(t('error.config.unknownKeys', {
        section: 'search',
        keys: unknown.join(t('list.separator')),
      }))
    }
    const search = {}
    if (Object.hasOwn(raw, 'limit')) search.limit = number(raw.limit, 'search.limit', 1, 200)
    if (Object.hasOwn(raw, 'days')) search.days = number(raw.days, 'search.days', 1, 3650)
    if (Object.hasOwn(raw, 'maxLines')) {
      search.maxLines = number(raw.maxLines, 'search.maxLines', 1000, 2_000_000)
    }
    patch.search = search
  }
  if (Object.hasOwn(input, 'historiesInjection') || Object.hasOwn(input, 'historys')) {
    // The new section name wins; the old `historys` key is accepted as input
    // only and mapped onto the new key below, so it is never written back.
    const raw = Object.hasOwn(input, 'historiesInjection') ? input.historiesInjection : input.historys
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(t('error.config.historiesObject'))
    }
    // A `historiesInjection` object carrying `side`/`order`/`header`/`tail`
    // lands in `unknown` and is refused by name instead of being silently
    // persisted.
    const unknown = Object.keys(raw).filter((key) => !HISTORIES_INJECTION_KEYS.includes(key))
    if (unknown.length > 0) {
      throw new Error(t('error.config.unknownKeys', {
        section: 'historiesInjection',
        keys: unknown.join(t('list.separator')),
      }))
    }
    const historiesInjection = {}
    if (Object.hasOwn(raw, 'enabled')) historiesInjection.enabled = bool(raw.enabled, 'historiesInjection.enabled')
    if (Object.hasOwn(raw, 'entries')) historiesInjection.entries = number(raw.entries, 'historiesInjection.entries', 1, 200)
    if (Object.hasOwn(raw, 'days')) historiesInjection.days = number(raw.days, 'historiesInjection.days', 1, 90)
    if (Object.hasOwn(raw, 'maxChars')) historiesInjection.maxChars = number(raw.maxChars, 'historiesInjection.maxChars', 200, 20_000)
    patch.historiesInjection = historiesInjection
  }
  return patch
}

/**
 * Browser-facing guard: this route lives on the host's own server, which has no
 * auth of its own, so anything that can reach the port can rewrite the config.
 * Same four rules as `@vertixara/dsh-prompt-manager` (the installed reference):
 * loopback Host (DNS rebinding), same-origin when Origin is present, JSON only
 * for POST (simple requests cannot set it, so no preflight bypass), bounded body.
 */
function configRequestRejection(request, t) {
  const hostHeader = String(request.headers?.host ?? '').trim().toLowerCase()
  if (!hostHeader) return { status: 403, error: t('error.http.hostHeader') }
  const hostName = hostHeader.replace(/:\d+$/, '')
  if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostName)) {
    return { status: 403, error: t('error.http.loopbackOnly') }
  }
  const origin = request.headers?.origin
  if (typeof origin === 'string' && origin) {
    let originHost = ''
    try {
      originHost = new URL(origin).host
    } catch {
      return { status: 403, error: t('error.http.originFormat') }
    }
    // `new URL(origin).host` 的主机名恒为小写，hostHeader 已在上面规范化；
    // 直接比原始 Host 头会把大写 Host（如 LOCALHOST:1234）误报成跨源。
    if (originHost.toLowerCase() !== hostHeader) {
      return { status: 403, error: t('error.http.crossOrigin') }
    }
  }
  if (request.method === 'POST') {
    const type = String(request.headers?.['content-type'] ?? '').toLowerCase()
    if (!type.startsWith('application/json')) {
      return { status: 415, error: t('error.http.contentType') }
    }
    const length = Number(request.headers?.['content-length'] ?? 0)
    if (Number.isFinite(length) && length > CONFIG_BODY_LIMIT) {
      return { status: 413, error: t('error.http.tooLarge') }
    }
  }
  return null
}

/**
 * Locate our own profile entry in `configEditor`. The id comes from the
 * profile patch (`history-log`), the name from `package.json`; either matches.
 */
function configEntryOf(ctx) {
  let editor
  try {
    editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined
  } catch {
    editor = undefined
  }
  if (!editor || typeof editor.entries !== 'function' || typeof editor.edit !== 'function') {
    return { editor: null, entry: null }
  }
  let entry = null
  try {
    const rows = editor.entries()
    entry = rows.find((row) => row?.options?.id === ENTRY_ID
      || row?.options?.name === PACKAGE_NAME)
    entry ??= rows.find((row) => String(row?.options?.name ?? '').endsWith('dsh-history-log'))
  } catch {
    entry = null
  }
  return { editor, entry }
}

/**
 * Build the settings-panel handler. GET returns the live config document, POST
 * shallow-merges one back through `configEditor` (the profile patch), so a save
 * survives restarts and re-applies this plugin's config.
 */
function createConfigHandler(ctx, settings, log) {
  return async function configHandler(request, response) {
    const send = (status, value) => {
      try {
        response.statusCode = status
        response.setHeader('content-type', 'application/json; charset=utf-8')
        response.setHeader('cache-control', 'no-store')
        response.end(JSON.stringify(value))
      } catch {
        /* the socket is already gone; nothing left to tell */
      }
    }
    const t = settings.t
    try {
      const rejection = configRequestRejection(request, t)
      if (rejection) return send(rejection.status, { ok: false, error: rejection.error })
      const liveSettings = () => {
        const { entry } = configEntryOf(ctx)
        if (!entry) return settings
        try {
          return readConfig(entry.options?.config ?? {}, ctx)
        } catch {
          return settings
        }
      }
      if (request.method === 'GET') {
        const document = configDocument(liveSettings())
        // Both shapes in one body: a flat document, and `{ok, settings}`.
        return send(200, { ...document, ok: true, settings: document })
      }
      if (request.method !== 'POST') return send(405, { ok: false, error: t('error.http.method') })

      // 按 UTF-8 字节计数并收集原始 Buffer：既不能让一个中文字符按 3 字节绕过
      // 64KiB 上限，也不能把跨 chunk 的多字节字符解码成 U+FFFD。
      const chunks = []
      let totalBytes = 0
      let tooLarge = false
      try {
        for await (const chunk of request) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
          totalBytes += buffer.length
          // A chunked body carries no content-length, so bound the stream too.
          if (totalBytes > CONFIG_BODY_LIMIT) {
            tooLarge = true
            // 提前结束迭代：Node 会销毁可读流，这里再显式 destroy 一次（夹具可能没有）。
            break
          }
          chunks.push(buffer)
        }
      } catch (error) {
        // 中止读取时清理阶段的错误不能盖掉 413 响应；其它读错误照常抛出。
        if (!tooLarge) throw error
      }
      if (tooLarge) {
        try {
          request.destroy?.()
        } catch {
          /* 测试夹具与旧宿主可能没有 destroy */
        }
        return send(413, { ok: false, error: t('error.http.tooLarge') })
      }
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw.trim()) return send(400, { ok: false, error: t('error.http.emptyBody') })
      let input
      try {
        input = JSON.parse(raw)
      } catch {
        return send(400, { ok: false, error: t('error.http.badJson') })
      }
      let patch
      try {
        patch = readConfigPatch(input, t)
      } catch (error) {
        return send(400, { ok: false, error: error?.message ?? String(error) })
      }
      if (Object.keys(patch).length === 0) {
        return send(400, { ok: false, error: t('error.http.noPatch') })
      }

      const { editor, entry } = configEntryOf(ctx)
      if (!editor || !entry) {
        return send(501, { ok: false, error: t('error.http.noEditor') })
      }
      let written = null
      try {
        await editor.edit(entry, (current) => {
          const next = { ...current, ...patch }
          // `historiesInjection`/`search` are one unit each: a partial object
          // keeps the keys it omits instead of dropping them from the profile.
          if (patch.historiesInjection) {
            next.historiesInjection = {
              ...(current?.historiesInjection ?? {}),
              ...patch.historiesInjection,
            }
            // 新键一旦落盘，旧的 historys 就只是历史残留：删掉它，避免 panel
            // 每次读回都看到已经迁移过的旧配置。
            delete next.historys
          }
          if (patch.search) next.search = { ...(current?.search ?? {}), ...patch.search }
          // 0.10.0 起输出跟随 DSH 宿主语言：旧配置里的 language 键不再生效，
          // 下次保存任意设置时顺手从 profile 里清掉（不在 apply 时改 profile）。
          delete next.language
          written = next
          return next
        })
      } catch (error) {
        const message = String(error?.message ?? error)
        const status = /not volatile|overridden by a home patch|overlay/i.test(message) ? 409 : 400
        return send(status, { ok: false, error: t('error.http.writeFailed', { reason: message }) })
      }
      const document = configDocument(readConfig(written ?? {}, ctx))
      return send(200, { ...document, ok: true, settings: document })
    } catch (error) {
      log.warn?.(t('warn.configRouteError', { reason: error?.message ?? error }))
      send(500, { ok: false, error: t('error.http.internal', { reason: error?.message ?? error }) })
    }
  }
}


/* ----------------------------------------------------------------- render */

/**
 * Shape a thrown error as a tool result. `code` (e.g. `ENOTDIR`) is copied
 * to the top level so callers can branch on it without parsing the message.
 */
function toFailure(error) {
  const result = { ok: false, error: { message: error instanceof Error ? error.message : String(error) } }
  if (typeof error?.code === 'string' && error.code) result.code = error.code
  return result
}

function failure(value, label, t) {
  const code = typeof value?.code === 'string' && value.code ? value.code : ''
  const message = value?.error?.message ?? t('render.unknownError')
  const text = code
    ? t('render.failure', { tool: label, code, message })
    : t('render.failureNoCode', { tool: label, message })
  return [{ type: 'text', text }]
}

/**
 * Truncation flags in a uniform shape: `truncated` is a boolean (rows || days)
 * and `truncatedBy` says which half actually got cut; both result shapes are
 * accepted here.
 */
function truncationOf(value) {
  const detail = value?.truncatedBy
  const oldShape = value?.truncated === true
  return {
    text: typeof detail?.text === 'boolean' ? detail.text : oldShape,
    rows: typeof detail?.rows === 'boolean' ? detail.rows : oldShape,
    days: detail?.days === true,
  }
}

function paintAdd(value, settings) {
  const t = settings.t
  if (value.ok === false) return failure(value, 'history_add', t)
  const created = value.created ? t('render.add.created') : ''
  const cut = truncationOf(value).text ? t('render.add.cut') : ''
  return [{
    type: 'text',
    text: t('render.add.line', {
      path: value.relativePath,
      line: value.line,
      created,
      cut,
      count: value.entries,
    }),
  }]
}

function paintRead(value, settings) {
  const t = settings.t
  if (value.ok === false) return failure(value, 'history_read', t)
  if (value.mode === 'recent') {
    if (!value.content) {
      return [{ type: 'text', text: t('render.read.emptyRecent', { date: value.end }) }]
    }
    // Two independent reasons for an incomplete view, two independent notes.
    const cut = truncationOf(value)
    const notes = []
    if (cut.rows) notes.push(t('render.read.noteRows', { count: value.entries }))
    if (cut.days) notes.push(t('render.read.noteDays', { days: value.daysShown ?? '?' }))
    const head = notes.length > 0
      ? t('render.read.notesHead', { notes: notes.join(t('list.semicolon')) })
      : ''
    return [{ type: 'text', text: `${head}${value.content}` }]
  }
  if (!value.exists) {
    return [{
      type: 'text',
      text: t('render.read.missing', { date: value.date, path: value.relativePath }),
    }]
  }
  const ranged = value.from !== null || value.to !== null
  if (ranged && value.matched === 0) {
    return [{
      type: 'text',
      text: t('render.read.noMatch', {
        path: value.relativePath,
        range: rangeLabel(value),
        count: value.entries,
      }),
    }]
  }
  const head = truncationOf(value).rows
    ? t('render.read.truncated', { returned: value.returned, matched: value.matched })
    : ''
  const scope = ranged
    ? t('render.read.scope', { range: rangeLabel(value), count: value.matched })
    : ''
  return [{
    type: 'text',
    text: t('render.read.body', {
      path: value.relativePath,
      count: value.entries,
      scope,
      head,
      content: value.content,
    }),
  }]
}

function rangeLabel(value) {
  const from = value.from ?? '00:00'
  const to = value.to ?? '23:59'
  return `${from}–${to}`
}

function paintList(value, settings) {
  const t = settings.t
  if (value.ok === false) return failure(value, 'history_list', t)
  if (!value.dirExists) {
    return [{ type: 'text', text: t('render.list.missing', { dir: value.relativeDir }) }]
  }
  if (!value.files.length) {
    return [{ type: 'text', text: t('render.list.empty', { dir: value.relativeDir }) }]
  }
  const body = value.files
    .map((file) => t('render.list.row', {
      date: file.date,
      entries: file.entries,
      bytes: file.bytes,
      modified: stamp(file.modified, t),
    }))
    .join('\n')
  return [{ type: 'text', text: t('render.list.title', { total: value.total, body }) }]
}

/**
 * Render a search result. The first line always carries the honest count
 * (`totalHits`, not the limited `returned`); the second line, when present,
 * says why the view is incomplete. `settings` is only read for the configured
 * day window, so the hint names the number the user can actually change.
 */
function paintSearch(value, settings) {
  const t = settings.t
  if (value.ok === false) return failure(value, 'history_search', t)
  const stats = t('render.search.stats', {
    days: value.daysScanned,
    entries: value.entriesScanned,
  })
  const notes = []
  if (value.truncated?.rows) {
    const end = t(value.sort === 'oldest' ? 'render.search.oldest' : 'render.search.newest')
    notes.push(t('render.search.rowsNote', {
      end,
      returned: value.returned,
      total: value.totalHits,
    }))
  }
  // `scans` 是 0.7.1 起的完整中止原因列表；旧结果只有 `truncated.scan`，一并兼容。
  const scans = Array.isArray(value.scans)
    ? value.scans
    : (typeof value.truncated?.scan === 'string' ? [value.truncated.scan] : [])
  if (scans.includes('days')) {
    notes.push(t('render.search.daysNote', { days: settings?.searchDays ?? 30 }))
  }
  if (scans.includes('lines')) {
    notes.push(t('render.search.linesNote', { max: settings?.searchMaxLines ?? 200000 }))
  }
  if (scans.includes('budget')) {
    notes.push(t('render.search.budgetNote', { seconds: SEARCH_BUDGET_MS / 1000 }))
  }
  const tail = notes.length > 0
    ? t('render.parens', { text: notes.join(t('list.semicolon')) })
    : ''
  if (value.totalHits === 0) {
    // 0 命中也要说清楚扫描是否被截断（预算/行数/天数），否则调用方会误以为查全了。
    return [{
      type: 'text',
      text: t('render.search.none', { query: value.query, stats, tail }),
    }]
  }
  const lines = [t('render.search.title', { query: value.query, total: value.totalHits, stats })]
  if (tail) lines.push(tail)
  if (value.content) lines.push(value.content)
  return [{ type: 'text', text: lines.join('\n') }]
}

/** `2026-11-02T23:01:54.000Z` -> `2026-11-02 23:01` (UTC, as recorded). */
function stamp(iso, t) {
  if (typeof iso !== 'string') return t('render.unknownTime')
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso)
  return match ? `${match[1]} ${match[2]}` : iso
}

function paintStatus(value, settings) {
  const t = settings.t
  if (value.ok === false) return failure(value, 'history_status', t)
  const dir = value.dirExists ? t('render.status.dirExists') : t('render.status.dirMissing')
  const today = value.exists
    ? t('render.status.todayEntries', { count: value.entries })
    : t('render.status.todayEmpty')
  return [{
    type: 'text',
    text: t('render.status.line', {
      workspace: value.workspace,
      dir,
      date: value.date,
      time: value.time,
      timezone: value.timezone,
      today,
      path: value.relativePath,
    }),
  }]
}

/* ----------------------------------------------------------------- tools */

export function apply(ctx, config = {}) {
  const log = typeof ctx.logger === 'function' ? ctx.logger(name) : (ctx.logger ?? console)
  const settings = readConfig(config, ctx)
  // A broken config degrades to the defaults instead of killing the plugin;
  // the caller still gets told, once per fallback.
  for (const warning of settings.warnings) {
    if (typeof log?.warn === 'function') log.warn(warning)
    else console.warn(warning)
  }
  let preStepRegistered = false
  let routeReady = false

  const TOOL_COUNT = 5
  const buildTools = () => [
    {
      name: 'history_add',
      description: settings.t('tool.history_add.description', {
        dir: settings.dir,
        maxChars: settings.maxChars,
        timeFormat: settings.timeFormat.text,
      }),
      parameters: {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description: settings.t('tool.history_add.param.text', { maxChars: settings.maxChars }),
          },
          date: { type: 'string', description: settings.t('tool.history_add.param.date') },
          time: { type: 'string', description: settings.t('tool.history_add.param.time') },
        },
        required: ['text'],
      },
      output: { schema: { type: 'object', additionalProperties: true }, render: (args, value) => paintAdd(value, settings) },
      async execute(args = {}, exec) {
        try {
          return await addHistory(ctx, settings, args, exec)
        } catch (error) {
          return toFailure(error)
        }
      },
    },
    {
      name: 'history_read',
      description: settings.t('tool.history_read.description', {
        recentEntries: settings.recentEntries,
        recentDays: settings.recentDays,
        maxChars: settings.maxChars,
      }),
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: settings.t('tool.history_read.param.date') },
          tail: {
            type: 'number',
            description: settings.t('tool.history_read.param.tail', { readEntries: settings.readEntries }),
          },
          from: { type: 'string', description: settings.t('tool.history_read.param.from') },
          to: { type: 'string', description: settings.t('tool.history_read.param.to') },
          full: {
            type: 'boolean',
            description: settings.t('tool.history_read.param.full', { maxChars: settings.maxChars }),
          },
        },
      },
      output: { schema: { type: 'object', additionalProperties: true }, render: (args, value) => paintRead(value, settings) },
      async execute(args = {}, exec) {
        try {
          return await readHistory(ctx, settings, args, exec)
        } catch (error) {
          return toFailure(error)
        }
      },
    },
    {
      name: 'history_list',
      description: settings.t('tool.history_list.description', { dir: settings.dir }),
      parameters: {
        type: 'object',
        properties: {
          limit: {
            type: 'number',
            description: settings.t('tool.history_list.param.limit', { listLimit: settings.listLimit }),
          },
        },
      },
      output: { schema: { type: 'object', additionalProperties: true }, render: (args, value) => paintList(value, settings) },
      async execute(args = {}, exec) {
        try {
          return await listHistory(ctx, settings, args, exec)
        } catch (error) {
          return toFailure(error)
        }
      },
    },
    {
      name: 'history_search',
      description: settings.t('tool.history_search.description', {
        dir: settings.dir,
        searchLimit: settings.searchLimit,
        maxChars: settings.maxChars,
        searchDays: settings.searchDays,
      }),
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: settings.t('tool.history_search.param.query') },
          regex: { type: 'boolean', description: settings.t('tool.history_search.param.regex') },
          ignoreCase: { type: 'boolean', description: settings.t('tool.history_search.param.ignoreCase') },
          from: { type: 'string', description: settings.t('tool.history_search.param.from') },
          to: { type: 'string', description: settings.t('tool.history_search.param.to') },
          limit: {
            type: 'number',
            description: settings.t('tool.history_search.param.limit', { searchLimit: settings.searchLimit }),
          },
          sort: {
            type: 'string',
            enum: ['newest', 'oldest'],
            description: settings.t('tool.history_search.param.sort'),
          },
          full: {
            type: 'boolean',
            description: settings.t('tool.history_search.param.full', { maxChars: settings.maxChars }),
          },
        },
        required: ['query'],
      },
      output: { schema: { type: 'object', additionalProperties: true }, render: (args, value) => paintSearch(value, settings) },
      async execute(args = {}, exec) {
        try {
          return await searchHistory(ctx, settings, args, exec)
        } catch (error) {
          return toFailure(error)
        }
      },
    },
    {
      name: 'history_status',
      description: settings.t('tool.history_status.description', { dir: settings.dir }),
      parameters: {
        type: 'object',
        properties: {},
      },
      output: { schema: { type: 'object', additionalProperties: true }, render: (args, value) => paintStatus(value, settings) },
      async execute(args = {}, exec) {
        try {
          return await statusHistory(ctx, settings, args, exec)
        } catch (error) {
          return toFailure(error)
        }
      },
    },
  ]

  // 子代理访问控制分两层，判定同源：
  // 1) 注册层的 `when`（下面传给 `ctx.tools.register`）：宿主按 `when` 过滤每个
  //    模型步骤的 admitted 集合，未通过的工具**连 schema 与描述都不下发**；子代理
  //    直接调用（没有 step toolSet）则是 `unknown tool`。
  // 2) `guarded.execute` 里的 ESUBAGENT：旧上下文里残留的调用、以及宿主不支持
  //    `when` 时退化回“看得见但拒绝”，仍然拿到明确原因且不落盘。
  // 两层都调用同一个 `subagentBlocked(agent, settings)`，不复制第二套规则，避免漂移。
  const toolWhen = (context) => !subagentBlocked(context?.agent, settings)

  /** Disposers of the five currently registered tools (rebuilt on language changes). */
  const toolDisposers = []
  const disposeTools = () => {
    for (const dispose of toolDisposers.splice(0)) {
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        /* the host already dropped the registration */
      }
    }
  }
  const registerTools = () => {
    for (const definition of buildTools()) {
      const execute = definition.execute
      const guarded = {
        ...definition,
        async execute(args = {}, exec) {
          if (subagentBlocked(exec?.agent, settings)) return subagentDenied(definition.name, settings.t)
          return execute(args, exec)
        },
      }
      const dispose = ctx.tools.register(guarded, { when: toolWhen })
      if (typeof dispose === 'function') toolDisposers.push(dispose)
    }
  }
  // One effect owns the whole tool set: a hot language switch disposes and
  // re-registers the five tools (new description/parameter strings) while the
  // plugin stays loaded, and plugin unload still disposes whatever is current
  // (the effect's cleanup calls disposeTools, which is empty after an unload).
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      registerTools()
      return disposeTools
    }, 'dsh-history-log: tools')
  } else {
    registerTools()
  }

  /**
   * Re-read the DSH host language and switch the runtime translator and the
   * five tool definitions when it changed. The same language is a no-op, so
   * both host events can fire freely without churn.
   */
  const refreshLanguage = () => {
    const next = resolveHostLanguage(ctx)
    if (next === settings.locale) return false
    settings.locale = next
    settings.t = createTranslator(next)
    disposeTools()
    registerTools()
    return true
  }

  /**
   * Inject / retire the `<historylogs>` block from the host's step boundary.
   *
   * `agent/pre-step` runs before every model request and its payload carries the
   * live `agent` (host `agentEvents` fuses the subject into the payload). The
   * listener appends one `user` message to `next()`'s decision, so the host
   * writes it **at the newest position of the request** (after `step/start`, in
   * `decision.messages` order, as `surfaceOp: 'append'`); `retireBlocks` then
   * clears the older blocks inside the step. `syncBlock` keeps the append+replace
   * path as the fallback for hosts that do not honour `decision.messages`.
   *
   * The listener is registered `global: true`: it must see every agent's step,
   * not only the plugin's own scope. It is registered even while injection is
   * disabled: switching the block off then only retires what is on the surface,
   * and never leaves an old block behind.
   *
   * The handler runs after the rest of the chain (`next`) and only for `enter`
   * decisions: a rejected step never reaches a request, so it must not touch the
   * session. Errors are contained — a broken log must never block a turn.
   */
  const contributePreStep = () => {
    if (typeof ctx.on !== 'function') return false
    const warn = log.warn?.bind(log)
    const handler = async (payload, next) => {
      const decision = await next()
      if (decision?.kind !== 'enter' || payload?.signal?.aborted === true) return decision
      try {
        return injectBlock(ctx, settings, payload, decision, warn)
      } catch (error) {
        noteSync('error', 0)
        warnOnce(
          warn,
          `pre-step:${error?.code ?? error?.message ?? error}`,
          settings.t('warn.preStepError', { reason: error?.message ?? error }),
        )
        return decision
      }
    }
    try {
      // `global: true` matches the host's event filter: a plugin-root listener
      // registered without it is still visible to agent scopes today, but the
      // explicit flag is the documented contract (other installed plugins
      // register their cross-agent listeners the same way) and stays correct if
      // the host ever stops treating root registrations as global by default.
      ctx.on('agent/pre-step', handler, { global: true })
      return true
    } catch (error) {
      log.warn?.(settings.t('warn.registerPreStep', { reason: error?.message ?? error }))
      return false
    }
  }

  /**
   * The retirement half: a single global `session/event` listener.
   *
   * It sees every session's committed events (`{ global: true }`), tracks the
   * open `(turn, step)` and, for the step that matches the plan `injectBlock`
   * just prepared, queues the empty-developer retirement one microtask later.
   * Without this listener an old block would stay on the surface forever, so a
   * registration failure is reported (the injection half still works).
   */
  const contributeSessionEvents = () => {
    if (typeof ctx.on !== 'function') return false
    const warn = log.warn?.bind(log)
    const handler = (session, event) => {
      try {
        onSessionEvent(session, event, warn, settings.t)
      } catch (error) {
        warnOnce(
          warn,
          `session-event:${error?.code ?? error?.message ?? error}`,
          settings.t('warn.sessionEventError', { reason: error?.message ?? error }),
        )
      }
    }
    try {
      ctx.on('session/event', handler, { global: true })
      return true
    } catch (error) {
      log.warn?.(settings.t('warn.registerSessionEvent', { reason: error?.message ?? error }))
      return false
    }
  }

  /**
   * The settings panel's endpoint. `webServer` is optional: without it the
   * plugin keeps working and the panel shows its own "no endpoint" state.
   */
  const contributeConfigRoute = (webServer) => {
    if (!webServer || typeof webServer.register !== 'function') return false
    const handler = createConfigHandler(ctx, settings, log)
    const register = () => webServer.register({ kind: 'exact', path: CONFIG_ROUTE, handler })
    try {
      if (typeof ctx.effect === 'function') {
        ctx.effect(
          () => {
            const dispose = register()
            return () => {
              try {
                dispose?.()
              } catch {
                /* the host already dropped the route */
              }
            }
          },
          `dsh-history-log: ${CONFIG_ROUTE} route`,
        )
      } else {
        register()
      }
      return true
    } catch (error) {
      log.warn?.(settings.t('warn.registerRoute', {
        route: CONFIG_ROUTE,
        reason: error?.message ?? error,
      }))
      return false
    }
  }

  // No `systemPrompt` dependency and no request rewriting: the block rides the
  // step's own message list (`agent/pre-step` → `decision.messages`), and the
  // retirement rides `session/event` → `queueMicrotask` → `developer/message`.
  /**
   * Follow host language changes (0.10.0): `settings/document-updated` for the
   * `locale` namespace, plus `app-boot/config-reload` as the fallback for hosts
   * that reconcile profile patches without/ before the settings event. Both
   * only re-read the preference via `refreshLanguage()`, which no-ops when the
   * language is unchanged. Listeners are owned by one effect so plugin unload
   * removes them together with the tools.
   */
  const contributeLanguageFollow = () => {
    if (typeof ctx.on !== 'function' || typeof ctx.effect !== 'function') return false
    try {
      ctx.effect(() => {
        const stops = []
        const listen = (event, handler) => {
          try {
            const stop = ctx.on(event, handler)
            if (typeof stop === 'function') stops.push(stop)
          } catch {
            /* an older host may not know one of the events */
          }
        }
        listen('settings/document-updated', (namespace) => {
          if (namespace === 'locale') refreshLanguage()
        })
        listen('app-boot/config-reload', () => {
          refreshLanguage()
        })
        return () => {
          for (const stop of stops.splice(0)) {
            try {
              stop()
            } catch {
              /* the host already dropped the listener */
            }
          }
        }
      }, 'dsh-history-log: language follow')
      return true
    } catch {
      return false
    }
  }

  preStepRegistered = contributePreStep()
  const retireRegistered = contributeSessionEvents()
  contributeLanguageFollow()

  // `webServer` is an optional service. A bare `ctx.webServer` read throws
  // ("cannot get property without inject") on cordis, so the optional-dependency
  // fiber below is the only safe path — a host without `ctx.inject` simply has
  // no endpoint, and the info line says so.
  if (!routeReady && typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], (inner) => {
        contributeConfigRoute(inner.webServer)
      })
      routeReady = true
    } catch (error) {
      log.warn?.(settings.t('warn.injectWebServer', {
        route: CONFIG_ROUTE,
        reason: error?.message ?? error,
      }))
    }
  }

  const routeNote = routeReady ? '' : settings.t('log.note.route')
  const historyNote = !preStepRegistered
    ? settings.t('log.note.preStepFailed')
    : !retireRegistered
      ? settings.t('log.note.retireFailed')
      : settings.historiesInjectionEnabled
        ? settings.t('log.note.injectOn')
        : settings.t('log.note.injectOff')
  log.info?.(
    settings.t('log.registered', {
      count: TOOL_COUNT,
      dir: settings.dir,
      format: settings.timeFormat.text,
      timezone: settings.timezone,
    })
    + historyNote
    + routeNote,
  )
}

/**
 * Cache sizes for `test/probe-low.mjs` (L1: the caches must stay bounded) and
 * the live turn-state count for `test/probe-historys.mjs` (WeakMap keys are not
 * observable, so a FinalizationRegistry-maintained counter reports how many
 * sessions still hold state; it shrinks after GC).
 * Read-only diagnostic hook; the host never calls it.
 * @internal
 */
export function __stateSizes() {
  return {
    locks: locks.size,
    stats: stats.size,
    cap: MAX_STATE_ENTRIES,
    turnState: injectionTurnStateLive,
  }
}

/**
 * 重置全部模块级状态（仅测试用）。
 *
 * 模块级状态是本插件的有意设计：配置修改会 dispose 并重新 apply，新实例必须
 * 延续宿主能力判定（messageDecisionMode）与当前 turn 的注入状态。测试需要在
 * 同一个模块实例里隔离用例时，调用这里把状态恢复到刚加载的形态。
 *
 * injectionTurnStateRegistry **不重建**：旧注册仍会回调已废弃的计数，重建反而
 * 制造第二套计数源；现有的 Math.max(0, …) 已能兜底。3 个 WeakMap 与
 * inputStateBySession 直接换新实例（旧 key 自然可回收）。
 * @internal
 */
export function __resetState() {
  oldSectionNoticeSent = false
  locks.clear()
  stats.clear()
  blockCache.clear()
  warnedOnce.clear()
  lastSync.at = 0
  lastSync.reason = 'never'
  lastSync.length = 0
  lastSync.injected = null
  lastSync.seq = null
  injectionTurnState = new WeakMap()
  injectionTurnStateLive = 0
  messageDecisionMode = 'unknown'
  pendingBySession = new WeakMap()
  openBySession = new WeakMap()
  inputStateBySession = new WeakMap()
  lastInput.inputSeq = -1
  lastInput.injectedSeq = -1
  lastInput.inputVersion = 0
  lastInput.injectedVersion = 0
  lastInput.inputIds = 0
  lastInput.claims = 0
  lastInput.claimInputs = 0
  lastRetire.at = 0
  lastRetire.count = 0
  lastRetire.seqs = []
  lastAdmittedSeq = null
}

/**
 * `<historylogs>` diagnostics for `test/probe-session-inject.mjs` /
 * `test/probe-historys.mjs` (same contract as
 * `__stateSizes`: read-only, never called by the host).
 * @internal
 */
export function __historyState() {
  return {
    cache: blockCache.size,
    cap: MAX_STATE_ENTRIES,
    warned: warnedOnce.size,
    reason: lastSync.reason,
    length: lastSync.length,
    injected: lastSync.injected,
    seq: lastSync.seq,
    at: lastSync.at,
    /* Which host behaviour was detected, the seq the host wrote our message at,
     * and the last retirement batch. */
    mode: messageDecisionMode,
    admitted: lastAdmittedSeq,
    retired: lastRetire.count,
    retiredSeqs: lastRetire.seqs.slice(),
    retiredAt: lastRetire.at,
    /* 注入输入闸的读数：per-session WeakMap 无法枚举，这里只给「最后处理过的
     * 会话」的基线，取舍与上面的 admitted 相同。闸门按 inputVersion/injectedVersion
     * 判定（claim 发生在 append 之前，没有 surface seq）；inputSeq/injectedSeq 是
     * surface 侧诊断（落盘输入事件的 seq）。 */
    inputSeq: lastInput.inputSeq,
    injectedSeq: lastInput.injectedSeq,
    inputVersion: lastInput.inputVersion,
    injectedVersion: lastInput.injectedVersion,
    /* inputIds：已计数输入 id 集合的当前大小，受 INPUT_ID_CAP 限制（诊断用）。 */
    inputIds: lastInput.inputIds,
    claims: lastInput.claims,
    claimInputs: lastInput.claimInputs,
  }
}
