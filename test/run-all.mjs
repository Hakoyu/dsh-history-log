#!/usr/bin/env node
/**
 * 统一测试入口：按文件名顺序逐个跑 test/ 下的探针脚本。
 *
 *   node test/run-all.mjs        # 或 npm test
 *
 * 每个探针都是独立进程（模块级状态、DSH_HOME 与临时目录互不影响），
 * 只有全部退出码为 0 时本脚本才返回 0；任一失败即返回 1，方便 CI 直接使用。
 * 探针自己的 SKIP（如 React 不可用）仍由探针打印并以 0 退出。
 */
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const testDir = dirname(fileURLToPath(import.meta.url))
const probes = readdirSync(testDir)
  .filter((name) => name.endsWith('.mjs') && name !== 'run-all.mjs')
  .sort()

if (probes.length === 0) {
  console.error('run-all: test/ 下没有可执行的探针')
  process.exit(1)
}

const results = []
for (const probe of probes) {
  const startedAt = Date.now()
  console.log('\n===== ' + probe + ' =====')
  const run = spawnSync(process.execPath, [join(testDir, probe)], { stdio: 'inherit' })
  const elapsed = Date.now() - startedAt
  if (run.error) console.error('run-all: 启动失败：' + String(run.error.message ?? run.error))
  const passed = run.status === 0
  results.push({ probe, passed, elapsed })
  console.log((passed ? 'PASS  ' : 'FAIL  ') + probe + '  (' + elapsed + 'ms)')
}

const failed = results.filter((item) => !item.passed)
console.log('\n----------------------------------------')
for (const item of results) {
  console.log((item.passed ? 'PASS  ' : 'FAIL  ') + item.probe + '  (' + item.elapsed + 'ms)')
}
console.log(String(results.length - failed.length) + '/' + results.length + ' 个探针通过')
if (failed.length > 0) {
  console.error('失败的探针：' + failed.map((item) => item.probe).join(', '))
  process.exit(1)
}
