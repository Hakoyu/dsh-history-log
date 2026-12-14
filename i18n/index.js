/**
 * dsh-history-log — server-side i18n.
 *
 * Two zero-dependency ESM bundles (`./zh.js`, `./en.js`) plus the helpers the
 * plugin needs at runtime:
 *
 *   - `resolveHostLanguage(ctx)` resolves the bundle language from the DSH
 *     host settings: `settings.describe()` row `ns === 'locale'`
 *     (`value.preference`) first, then a `configEditor` entry for the locale
 *     plugin (`options.id === 'locale'` / `@deepseek-ai/dsh-client-locale`,
 *     `options.config.preference`), finally the machine locale from
 *     `systemLocale()` (`zh*` → 'zh', anything else → 'en'). Every read is
 *     optional and try/catch-guarded; a missing/invalid value falls back
 *     silently, never warns.
 *   - `languageFromTag(value)` maps one language tag to a shipped bundle:
 *     trimmed + lowercased, `zh`/`zh-*` → 'zh', any other non-empty string →
 *     'en' (the plugin only ships zh and en; ja/es/fr/... therefore use en),
 *     non-string/blank → null.
 *   - `createTranslator(language)` returns `t(key, params)`: `{name}`
 *     placeholders are filled from `params`; a key missing from the selected
 *     bundle falls back to the English bundle, and a key missing from both is
 *     returned as-is (with one development-time warning per key, never in
 *     production).
 *   - `missingKeys()` / `assertBundleKeys()` let the test script
 *     (`i18n/check.js`) prove that zh and en carry exactly the same key set.
 *
 * The bundle is deliberately *not* `locale/*.json`: that directory is the
 * host's plugin-meta contract (title/description), while these keys are
 * runtime strings for tools, errors and the injected block.
 *
 * The host settings panel and the plugin output both follow the DSH
 * interface language; there is no plugin-level language config (removed in
 * 0.10.0).
 */

import en from './en.js'
import zh from './zh.js'

/** The two server-side bundles, keyed by language id. */
export const bundles = { zh, en }

/** The bundle used when a key is missing from the selected language. */
const FALLBACK_LANGUAGE = 'en'

/**
 * Map a host language tag to the bundle this plugin ships.
 * @param {unknown} value raw host language tag
 * @returns {'zh'|'en'|null} `null` when the value is not a usable tag
 */
export function languageFromTag(value) {
  if (typeof value !== 'string') return null
  const tag = value.trim().toLowerCase()
  if (tag === '') return null
  return tag === 'zh' || tag.startsWith('zh-') ? 'zh' : FALLBACK_LANGUAGE
}

/**
 * The machine's own locale tag, as far as the server can see it. Never throws:
 * an environment without a usable Intl locale resolves to ''.
 * @returns {string}
 */
export function systemLocale() {
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale
    return typeof locale === 'string' ? locale : ''
  } catch {
    return ''
  }
}

/** Read the locale preference from the host `settings` service (optional). */
function preferenceFromSettings(ctx) {
  try {
    const settings = typeof ctx?.get === 'function' ? ctx.get('settings') : undefined
    const rows = settings?.describe?.({ redactSecrets: true })
    if (!Array.isArray(rows)) return null
    const row = rows.find((item) => item?.ns === 'locale')
    return languageFromTag(row?.value?.preference)
  } catch {
    return null
  }
}

/** Read the locale preference from the host `configEditor` service (optional). */
function preferenceFromConfigEditor(ctx) {
  try {
    const editor = typeof ctx?.get === 'function' ? ctx.get('configEditor') : undefined
    const rows = editor?.entries?.()
    if (!Array.isArray(rows)) return null
    const row = rows.find((item) => item?.options?.id === 'locale'
      || item?.options?.name === '@deepseek-ai/dsh-client-locale')
    return languageFromTag(row?.options?.config?.preference)
  } catch {
    return null
  }
}

/**
 * Resolve the language of the plugin output from the DSH host settings.
 *
 * Priority: `settings.describe()` locale preference → `configEditor` locale
 * entry → machine locale (`systemLocale()`). Only usable values participate;
 * any read error, missing service or invalid preference falls through
 * silently to the next source, and a system locale that itself yields no
 * usable tag ends at English.
 * @param {object} [ctx] plugin context (only optional `get` is touched)
 * @returns {'zh'|'en'}
 */
export function resolveHostLanguage(ctx) {
  return preferenceFromSettings(ctx)
    ?? preferenceFromConfigEditor(ctx)
    ?? languageFromTag(systemLocale())
    ?? FALLBACK_LANGUAGE
}

/**
 * Fill `{name}` placeholders; unknown placeholders stay untouched so text that
 * legitimately contains braces (e.g. `historiesInjection.{enabled,maxChars}`)
 * is never mangled.
 */
function interpolate(template, params) {
  if (params === null || typeof params !== 'object') return template
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name) => (
    Object.hasOwn(params, name) ? String(params[name]) : match
  ))
}

/**
 * Build the runtime translator.
 *
 * @param {unknown} language a resolved 'zh' / 'en' (or any language tag)
 * @param {{ warn?: (message: string) => void }} [options]
 *   `warn` receives one development-time message per key that is missing from
 *   the selected bundle (never called when both bundles have the key).
 * @returns {(key: string, params?: Record<string, unknown>) => string}
 */
export function createTranslator(language, { warn } = {}) {
  const selected = languageFromTag(language) ?? FALLBACK_LANGUAGE
  const bundle = bundles[selected] ?? bundles[FALLBACK_LANGUAGE]
  const fallback = bundles[FALLBACK_LANGUAGE]
  const reported = new Set()
  return function t(key, params) {
    let template = bundle[key]
    if (typeof template !== 'string') {
      template = fallback[key]
      if (typeof template !== 'string') {
        // Not in either bundle: the key itself is the least-surprising output.
        if (typeof warn === 'function' && !reported.has(key)) {
          reported.add(key)
          warn(`history-log: missing i18n key ${key}`)
        }
        return key
      }
      if (typeof warn === 'function' && !reported.has(key)) {
        reported.add(key)
        warn(`history-log: i18n key ${key} missing in ${selected}, using ${FALLBACK_LANGUAGE}`)
      }
    }
    return interpolate(template, params)
  }
}

/** Keys of one bundle, sorted (for checks and diagnostics). */
export function bundleKeys(language) {
  return Object.keys(bundles[language] ?? {}).sort()
}

/**
 * Key-set differences between the two bundles.
 * @returns {{ missingInZh: string[], missingInEn: string[] }}
 */
export function missingKeys() {
  const enKeys = new Set(bundleKeys('en'))
  const zhKeys = new Set(bundleKeys('zh'))
  return {
    missingInZh: [...enKeys].filter((key) => !zhKeys.has(key)),
    missingInEn: [...zhKeys].filter((key) => !enKeys.has(key)),
  }
}

/**
 * Throw when zh and en do not carry exactly the same keys (the test script and
 * any future CI entry point call this).
 * @throws {Error} with the sorted key differences in the message
 */
export function assertBundleKeys() {
  const { missingInZh, missingInEn } = missingKeys()
  if (missingInZh.length === 0 && missingInEn.length === 0) {
    return bundleKeys('en').length
  }
  throw new Error(
    'i18n key mismatch — missing in zh: '
    + JSON.stringify(missingInZh)
    + '; missing in en: '
    + JSON.stringify(missingInEn),
  )
}
