/**
 * dsh-history-log — server-side i18n.
 *
 * Two zero-dependency ESM bundles (`./zh.js`, `./en.js`) plus the helpers the
 * plugin needs at runtime:
 *
 *   - `resolveLanguage(language)` maps the configured `language` value
 *     ('auto' | 'zh' | 'en') to the bundle that is actually used. 'auto' follows
 *     the machine locale (`Intl.DateTimeFormat().resolvedOptions().locale`);
 *     anything starting with `zh` becomes 'zh', everything else 'en'.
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
 * The host only exposes a system locale to the server, never the UI language,
 * so the settings panel keeps following the host UI (see client.js) while this
 * translator follows the `language` config.
 */

import en from './en.js'
import zh from './zh.js'

/** The two server-side bundles, keyed by language id. */
export const bundles = { zh, en }

/** Values accepted by the `language` config key. */
export const LANGUAGES = ['auto', 'zh', 'en']

/** The documented default: English unless the user opted in. */
export const DEFAULT_LANGUAGE = 'en'

/** The bundle used when a key is missing from the selected language. */
const FALLBACK_LANGUAGE = 'en'

/**
 * Normalize a configured `language` value.
 * @param {unknown} value raw config value
 * @returns {'auto'|'zh'|'en'|null} the normalized value, or `null` when invalid
 *   (an absent value means the documented default, not an error)
 */
export function normalizeLanguage(value) {
  if (value === undefined) return DEFAULT_LANGUAGE
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return LANGUAGES.includes(text) ? text : null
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

/**
 * Resolve the bundle language that is actually used.
 * @param {unknown} language configured value ('auto' | 'zh' | 'en'; invalid
 *   values are handled by `readConfig`, here they behave like 'auto')
 * @param {string} [locale] test seam: override the system locale
 * @returns {'zh'|'en'}
 */
export function resolveLanguage(language, locale = undefined) {
  const normalized = typeof language === 'string' ? language.trim().toLowerCase() : ''
  if (normalized === 'zh' || normalized === 'en') return normalized
  const tag = locale === undefined ? systemLocale() : String(locale ?? '')
  return /^zh/i.test(tag) ? 'zh' : FALLBACK_LANGUAGE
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
 * @param {unknown} language configured value or a resolved 'zh' / 'en'
 * @param {{ warn?: (message: string) => void, locale?: string }} [options]
 *   `warn` receives one development-time message per key that is missing from
 *   the selected bundle (never called when both bundles have the key).
 * @returns {(key: string, params?: Record<string, unknown>) => string}
 */
export function createTranslator(language, { warn, locale } = {}) {
  const selected = resolveLanguage(language, locale)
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
