#!/usr/bin/env node
/**
 * i18n key-set check: zh and en must carry exactly the same keys.
 *
 *   node i18n/check.js
 *
 * Exits 0 and prints the shared key count when the bundles match; exits 1 with
 * the sorted differences otherwise. Zero dependencies, no test/ directory
 * needed — this is the script the plugin's own test suite can shell out to.
 */

import { assertBundleKeys, bundleKeys, missingKeys } from './index.js'

const { missingInZh, missingInEn } = missingKeys()
if (missingInZh.length > 0 || missingInEn.length > 0) {
  console.error('i18n key mismatch')
  if (missingInZh.length > 0) console.error('  missing in zh: ' + missingInZh.join(', '))
  if (missingInEn.length > 0) console.error('  missing in en: ' + missingInEn.join(', '))
  process.exit(1)
}

const total = assertBundleKeys()
console.log('i18n keys match: ' + total + ' keys (zh = en)')
console.log('sample zh/en: ' + bundleKeys('en')[0])
