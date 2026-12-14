/**
 * Probes for the low-severity round: L1 cache caps, L2 cross-process lock,
 * L3 incremental entry count, L4 `truncated` split, L5 lenient line parsing,
 * L6 `ENOTDIR` reporting.
 *
 *   node test/probe-low.mjs
 *
 * Every workspace is a throwaway temp dir; the two-process probe writes a
 * helper script next to it. Nothing outside the temp dirs is touched.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { __stateSizes, apply } from '../index.js'
import { withHostLocale } from './support/locale.mjs'

function fakeHost(root) {
  const tools = new Map()
  const contexts = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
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
    systemPrompt: {
      context(definition) {
        contexts.push(definition)
        return () => {}
      },
    },
  }
  return { ctx, tools, contexts }
}

const exec = { agent: { id: 'agent-low', session: 'session-low' } }

async function boot(config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'history-low-'))
  const { ctx, tools } = fakeHost(root)
  withHostLocale(ctx, 'zh')
  apply(ctx, { timezone: 'Asia/Shanghai', timeFormat: 'HH:MM:SS', ...config })
  return { root, tools }
}

async function call(tools, name, args = {}) {
  return tools.get(name).execute(args, exec)
}

function todayInShanghai() {
  const parts = {}
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  for (const part of formatter.formatToParts(new Date())) {
    if (part.type !== 'literal') parts[part.type] = part.value
  }
  return `${parts.year}-${parts.month}-${parts.day}`
}

function shift(date, days) {
  const stamp = new Date(`${date}T00:00:00Z`)
  stamp.setUTCDate(stamp.getUTCDate() + days)
  return stamp.toISOString().slice(0, 10)
}

const passed = []
function ok(label) {
  passed.push(label)
  console.log(`ok  ${label}`)
}

const INDEX_URL = new URL('../index.js', import.meta.url).href
const today = todayInShanghai()

/* ------------------------------------------------------------------ L1 caps */
{
  const { root, tools } = await boot()
  const dir = join(root, '.historylogs')
  await mkdir(dir, { recursive: true })
  // 500 day files, listed once (each read warms the count cache)…
  for (let index = 0; index < 500; index += 1) {
    const date = shift('2025-01-01', index)
    await writeFile(join(dir, `${date}.md`), `# ${date}\n\n[08:00:00] 预置 ${index}\n`, 'utf8')
  }
  await call(tools, 'history_list', { limit: 500 })
  const afterList = __stateSizes()
  assert.ok(afterList.stats >= 400, `stats 应被写入：${JSON.stringify(afterList)}`)
  // …then 20 more distinct days through the write path must not grow it further.
  for (let index = 0; index < 20; index += 1) {
    const date = shift('2026-10-01', index)
    const value = await call(tools, 'history_add', { text: `第 ${index} 条`, date, time: '09:00' })
    assert.equal(value.ok, true, JSON.stringify(value))
  }
  const sizes = __stateSizes()
  assert.equal('recent' in sizes, false, '去重缓存已删除，__stateSizes 不再报告 recent')
  assert.equal(sizes.cap, 512)
  assert.ok(sizes.stats <= sizes.cap, `stats 超上限：${JSON.stringify(sizes)}`)
  assert.equal(sizes.stats, sizes.cap, `stats 应淘汰到恰好 512：${JSON.stringify(sizes)}`)
  assert.equal(sizes.locks, 0, `空闲后 locks 应清空：${JSON.stringify(sizes)}`)
  await rm(root, { recursive: true, force: true })
  ok(`L1 两个 Map 都有 512 上限且空闲即清：${JSON.stringify(sizes)}`)
}

/* --------------------------------------------------- L2 lock file 与跨进程 */
{
  const { root, tools } = await boot()
  await mkdir(join(root, '.historylogs'), { recursive: true })
  const file = join(root, '.historylogs', `${today}.md`)
  const lockPath = `${file}.lock`

  // (a) a stale lock (crashed writer) is stolen instead of deadlocking
  await writeFile(lockPath, '', 'utf8')
  const old = new Date(Date.now() - 20_000)
  await utimes(lockPath, old, old)
  let value = await call(tools, 'history_add', { text: '残留锁应被抢走' })
  assert.equal(value.ok, true, JSON.stringify(value))
  await assert.rejects(stat(lockPath), '写完必须删掉锁文件')

  // (b) a live lock held by another process ends in ELOCK after the timeout
  await writeFile(lockPath, '', 'utf8')
  const started = Date.now()
  value = await call(tools, 'history_add', { text: '锁被占用时应超时' })
  const waited = Date.now() - started
  assert.equal(value.ok, false, JSON.stringify(value))
  assert.equal(value.code, 'ELOCK')
  assert.match(value.error.message, /等待日志锁超时/)
  assert.ok(waited >= 2900 && waited < 5000, `超时应约 3s，实际 ${waited}ms`)
  await rm(lockPath, { force: true })

  // (c) two real processes appending the same day: no interleaving, no loss
  const writer = join(tmpdir(), `history-lock-writer-${process.pid}.mjs`)
  await writeFile(writer, `const [url, root, tag, count] = process.argv.slice(2)
const { apply } = await import(url)
const tools = new Map()
const ctx = {
  logger: { info() {}, warn() {}, error() {} },
  effect: (fn) => fn(),
  tools: { register(definition) { tools.set(definition.name, definition); return () => {} } },
  workingDirectory: { async ensure() { return root }, get() { return root } },
  systemPrompt: { context() { return () => {} } },
  get: (name) => (name === 'settings' ? { describe: () => [{ ns: 'locale', value: { preference: 'zh' } }] } : undefined),
}
apply(ctx, {})
const exec = { agent: { id: 'child', session: 'child' } }
for (let index = 1; index <= Number(count); index += 1) {
  const value = await tools.get('history_add').execute({ text: tag + '-' + index }, exec)
  if (!value.ok) {
    console.error('child failed', JSON.stringify(value))
    process.exit(1)
  }
}
`, 'utf8')
  const runChild = (tag) => new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [writer, INDEX_URL, root, tag, '8'], { stdio: 'inherit' })
    child.on('error', rejectPromise)
    child.on('exit', (code) => (code === 0 ? resolvePromise() : rejectPromise(new Error(`${tag} exit ${code}`))))
  })
  await Promise.all([runChild('甲'), runChild('乙')])
  await rm(writer, { force: true })

  const content = await readFile(file, 'utf8')
  const lines = content.split(/\r?\n/).filter((line) => line.startsWith('['))
  assert.equal(lines.length, 17, `两进程各写 8 条 + 本地 1 条应得 17 行，实际 ${lines.length}`)
  const body = (line) => line.slice(line.indexOf(']') + 1).trim()
  const wellFormed = (line) => body(line).startsWith('甲-') || body(line).startsWith('乙-')
  assert.equal(lines.filter((line) => wellFormed(line)).length, 16, '存在交错或损坏行')
  assert.equal(lines.filter((line) => body(line).startsWith('甲-')).length, 8)
  assert.equal(lines.filter((line) => body(line).startsWith('乙-')).length, 8)
  assert.equal(lines.filter((line) => line.includes('残留锁应被抢走')).length, 1)
  await assert.rejects(stat(lockPath), '并发写完成后不得留下 .lock（先 close 再 unlink）')
  await rm(root, { recursive: true, force: true })
  ok(`L2 <file>.lock：残留锁被抢、占用锁 3s 后 ELOCK、两进程 17 行无交错`)
}

/* ------------------------------------------------------ L3 增量计数与自愈 */
{
  const { root, tools } = await boot()
  for (let index = 1; index <= 3; index += 1) {
    const value = await call(tools, 'history_add', { text: `增量 ${index}` })
    assert.equal(value.entries, index, `第 ${index} 条应报告 ${index}：${JSON.stringify(value)}`)
  }
  const file = join(root, '.historylogs', `${today}.md`)
  await appendFile(file, '[23:30:00] 外部追加的一行\n', 'utf8')
  const value = await call(tools, 'history_add', { text: '外部改动后自愈' })
  assert.equal(value.entries, 5, `外部追加后应重读并重新计数：${JSON.stringify(value)}`)
  assert.ok(__stateSizes().stats > 0)
  await rm(root, { recursive: true, force: true })
  ok('L3 写后按字节增量计数，文件被外部改动时自动回退全量重读')
}

/* ------------------------------------------------------- L4 truncated 拆分 */
{
  const { root, tools } = await boot({ readEntries: 20, recentEntries: 10, recentDays: 3 })
  for (let index = 1; index <= 25; index += 1) {
    await call(tools, 'history_add', { text: `今天第 ${index} 条` })
  }
  // four older days with a file each, more than recentDays: 3
  for (const day of [shift(today, -1), shift(today, -2), shift(today, -3), shift(today, -4)]) {
    await call(tools, 'history_add', { text: '旧记录', date: day, time: '09:00' })
  }
  const view = await call(tools, 'history_read')
  assert.equal(view.mode, 'recent')
  assert.equal(view.truncated, true, 'truncated 必须仍是布尔（兼容旧调用方）')
  assert.deepEqual(view.truncatedBy, { rows: true, days: true }, JSON.stringify(view.truncatedBy))
  const painted = tools.get('history_read').output.render({}, view)[0].text
  assert.match(painted, /只显示最近 20 条/)
  assert.match(painted, /只显示最近 \d+ 天/)

  const rowsOnly = await call(tools, 'history_read', { tail: 2 })
  assert.deepEqual(rowsOnly.truncatedBy, { rows: true, days: true })

  const single = await call(tools, 'history_read', { date: today, tail: 5 })
  assert.equal(single.truncated, true)
  assert.deepEqual(single.truncatedBy, { rows: true, days: false })
  const singleText = tools.get('history_read').output.render({}, single)[0].text
  assert.match(singleText, /只显示最后 5\/25 条/)

  const full = await call(tools, 'history_read', { date: today, tail: 100 })
  assert.equal(full.truncated, false)
  assert.deepEqual(full.truncatedBy, { rows: false, days: false })

  // an old-shaped result (boolean only) still renders the rows note
  const oldShape = tools.get('history_read').output.render({}, {
    ok: true,
    exists: true,
    relativePath: '.historylogs/x.md',
    date: today,
    entries: 9,
    matched: 9,
    returned: 3,
    truncated: true,
    from: null,
    to: null,
    content: '三条',
  })[0].text
  assert.match(oldShape, /只显示最后 3\/9 条/)
  await rm(root, { recursive: true, force: true })
  ok('L4 truncated 保持布尔兼容，truncatedBy 区分 rows/days，提示文案分开给')
}

/* --------------------------------------------------- L5 手写行容错计数 */
{
  const { root, tools } = await boot()
  const dir = join(root, '.historylogs')
  await mkdir(dir, { recursive: true })
  const day = '2026-04-05'
  await writeFile(join(dir, `${day}.md`), [
    `# ${day}`,
    '',
    '[09:00]无空格行',
    '[9:2] 一位分钟',
    '[09:01]  双空格行',
    '[20:41:07] 标准格式',
    '[20.41.07] 点分隔',
    '[20/41/07] 斜杠分隔',
    '[99:00] 非法小时',
    '随便一行没有时间',
    '',
  ].join('\n'), 'utf8')

  const all = await call(tools, 'history_read', { date: day })
  assert.equal(all.entries, 6, `应计入 6 条（含无空格/一位分钟/双空格/点分隔/斜杠分隔）：${all.entries}`)
  assert.equal(all.returned, 6)

  const narrow = await call(tools, 'history_read', { date: day, from: '09:02', to: '09:02' })
  assert.equal(narrow.matched, 1, `一位分钟条目也要能按区间筛到：${JSON.stringify(narrow.content)}`)
  assert.equal(narrow.content, '[9:2] 一位分钟')

  // `[20:41:07]`、`[20.41.07]` 与 `[20/41/07]` 是同一时刻，三条都必须命中。
  const dotted = await call(tools, 'history_read', { date: day, from: '20:41:07', to: '20:41:07' })
  assert.equal(dotted.matched, 3)
  await rm(root, { recursive: true, force: true })
  ok('L5 `]` 后无空格、1 位分钟/小时、点/斜杠分隔都能计数并参与区间筛选')
}

/* ----------------------------------------------------- L6 ENOTDIR 明确报错 */
{
  const { root, tools } = await boot()
  // `.historylogs` exists as a plain file
  await writeFile(join(root, '.historylogs'), 'not a directory', 'utf8')
  const listed = await call(tools, 'history_list')
  assert.equal(listed.ok, false, JSON.stringify(listed))
  assert.equal(listed.code, 'ENOTDIR')
  assert.match(listed.error.message, /是文件，不是目录/)
  const painted = tools.get('history_list').output.render({}, listed)[0].text
  assert.match(painted, /history_list 失败（ENOTDIR）/)

  const read = await call(tools, 'history_read', { date: today })
  assert.equal(read.ok, false, JSON.stringify(read))
  assert.equal(read.code, 'ENOTDIR')
  assert.match(read.error.message, /是文件，不是目录/)
  assert.doesNotMatch(read.error.message, /必须在工作区内/, '不应再报误导性的「越界」')

  const added = await call(tools, 'history_add', { text: '目录是文件时写不进去' })
  assert.equal(added.ok, false, JSON.stringify(added))
  assert.equal(added.code, 'ENOTDIR')

  const status = await call(tools, 'history_status')
  assert.equal(status.ok, false, JSON.stringify(status))
  assert.equal(status.code, 'ENOTDIR')
  assert.match(tools.get('history_status').output.render({}, status)[0].text, /history_status 失败（ENOTDIR）/)

  // a file used as an intermediate segment of `dir`
  await rm(join(root, '.historylogs'), { force: true })
  await writeFile(join(root, 'logs'), 'a file', 'utf8')
  const nested = await call(tools, 'history_status')
  assert.equal(nested.ok, true)
  await rm(root, { recursive: true, force: true })

  const second = await boot({ dir: 'logs/nested' })
  await writeFile(join(second.root, 'logs'), 'a file', 'utf8')
  const blocked = await call(second.tools, 'history_add', { text: '中间段是文件' })
  assert.equal(blocked.ok, false, JSON.stringify(blocked))
  assert.equal(blocked.code, 'ENOTDIR')
  assert.match(blocked.error.message, /logs.nested 的某一段是文件，不是目录/)
  await rm(second.root, { recursive: true, force: true })
  ok('L6 `.historylogs`/中间段是文件时返回 ENOTDIR 与明确文案，不再伪装成「不存在」或「越界」')
}

console.log(`\n${passed.length} low probes passed`)
