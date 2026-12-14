/**
 * Probes for `history_search`.
 *
 *   node test/probe-search.mjs
 *
 * `history_search` answers "where did we write about X": it walks the date
 * files under `.historylogs/`, matches only the entry bodies `parseEntry` knows
 * (the `# date` heading and hand-written prose never match) and reports both
 * the honest count (`totalHits`) and the limited view (`returned` +
 * `truncated`). The scan window is `searchDays` wide unless the caller passes
 * an explicit `from` — the same advice the truncation hint gives.
 *
 * `DSH_HOME` points at an empty temp dir for the whole run, so the probes never
 * read the machine's profile state; it is restored and every temp workspace
 * removed at the end, whether the probes passed or not.
 */

import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { withHostLocale } from './support/locale.mjs'

const DSH_HOME = await mkdtemp(join(tmpdir(), 'history-search-home-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = DSH_HOME

/** Every temp workspace, so the `finally` can clean up after a failed assertion. */
const roots = []
const passed = []

function ok(label) {
  passed.push(label)
  console.log(`ok  ${label}`)
}

function fakeHost(root) {
  const tools = new Map()
  const warns = []
  const ctx = {
    logger: {
      info() {},
      warn: (message) => warns.push(String(message)),
      error() {},
    },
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
  }
  return { ctx, tools, warns }
}

async function boot(config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'history-search-'))
  roots.push(root)
  const host = fakeHost(root)
  withHostLocale(host.ctx, 'zh')
  apply(host.ctx, config)
  return { root, ...host }
}

const exec = { agent: { id: 'agent-search', session: 'session-search' } }

async function search(tools, args = {}) {
  return tools.get('history_search').execute(args, exec)
}

/** What the model actually reads, produced by `paintSearch`. */
function painted(tools, args, value) {
  return tools.get('history_search').output.render(args, value)[0].text
}

/** `<root>/.historylogs/<date>.md`: a `# date` heading, a blank line, the entries. */
async function seedDay(root, date, entries, { crlf = false } = {}) {
  const lines = [`# ${date}`, '', ...entries]
  const eol = crlf ? '\r\n' : '\n'
  await mkdir(join(root, '.historylogs'), { recursive: true })
  await writeFile(join(root, '.historylogs', `${date}.md`), lines.join(eol) + eol, 'utf8')
}

/** `{ name, size, mtimeMs }` for every file in the log dir, to prove read-only. */
async function snapshot(dir) {
  const rows = []
  for (const name of (await readdir(dir)).sort()) {
    const info = await stat(join(dir, name))
    rows.push({ name, size: info.size, mtimeMs: info.mtimeMs })
  }
  return rows
}

function shiftDate(date, days) {
  const [year, month, day] = date.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10)
}

/** Today in the plugin's default zone (`Asia/Shanghai`), the scan's anchor. */
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())

async function main() {
  /* 0. 注册形状：五个工具，history_search 在 history_list 与 history_status 之间 */
  const world = await boot({})
  assert.deepEqual(
    [...world.tools.keys()],
    ['history_add', 'history_read', 'history_list', 'history_search', 'history_status'],
    `注册顺序：${[...world.tools.keys()]}`,
  )
  assert.deepEqual(world.warns, [], `默认配置不该有 warning：${world.warns.join(' | ')}`)

  const dayA = shiftDate(today, -2)
  const dayB = shiftDate(today, -1)
  const dayC = today
  // dayA: 3 条；最后一行是手写备注，标题行与它都不该进搜索结果。
  await seedDay(world.root, dayA, [
    '[10:00:00] 部署 Alpha 服务到测试环境',
    '[10:05:30] 修复 login 回归，补充单元测试',
    '[10:10:00] beta 第一天',
    `手写备注：${dayA} 的发布会改到周五`,
  ])
  // dayB 用 CRLF 写，且有一条 1 位小时数（[9:05]）——兼容正则要认出来。
  await seedDay(world.root, dayB, [
    '[9:05] 用户问 插件结构',
    '[11:00:00] beta 第二天 一条',
    '[11:01:00] beta 第二天 二条',
    '[11:02:00] beta 第二天 三条',
  ], { crlf: true })
  // dayC: 今天的 1 条，让默认窗口有 3 天。
  await seedDay(world.root, dayC, ['[20:00:00] 今天的关键词 gamma'])

  /* 1. 关键字命中：摘要、日期、行号、时间与 content 分组 */
  {
    const value = await search(world.tools, { query: 'alpha' })
    assert.equal(value.ok, true, JSON.stringify(value))
    assert.equal(value.mode, 'keyword')
    assert.equal(value.regex, false)
    assert.equal(value.ignoreCase, true)
    assert.equal(value.query, 'alpha')
    assert.equal(value.totalHits, 1)
    assert.equal(value.returned, 1)
    assert.deepEqual(value.truncated, { rows: false, scan: null })
    assert.equal(value.relativeDir, '.historylogs')
    const [hit] = value.hits
    assert.equal(hit.date, dayA)
    assert.equal(hit.line, 3, 'line 是日期文件里的 1-based 行号')
    assert.equal(hit.summary, '部署 Alpha 服务到测试环境')
    assert.equal(hit.hour, 10)
    assert.equal(hit.minute, 0)
    assert.equal(hit.second, 0)
    assert.equal(value.content, `## ${dayA}\n[10:00:00] 部署 Alpha 服务到测试环境`)
    ok('1. 关键字命中：summary/日期/行号/时间齐全，content 按日期分组')
  }

  /* 2. ignoreCase：默认忽略大小写，false 时大小写不符不命中 */
  {
    const insensitive = await search(world.tools, { query: 'ALPHA' })
    assert.equal(insensitive.totalHits, 1, '默认 ignoreCase:true 应命中')
    const sensitive = await search(world.tools, { query: 'ALPHA', ignoreCase: false })
    assert.equal(sensitive.ok, true, JSON.stringify(sensitive))
    assert.equal(sensitive.ignoreCase, false)
    assert.equal(sensitive.totalHits, 0, 'ignoreCase:false 时大小写必须一致')
    assert.deepEqual(sensitive.hits, [])
    const exact = await search(world.tools, { query: 'Alpha', ignoreCase: false })
    assert.equal(exact.totalHits, 1)
    ok('2. ignoreCase 默认忽略大小写；false 时大小写不符不命中')
  }

  /* 3. regex:true：按正则解释 query，仍受 ignoreCase 影响 */
  {
    const value = await search(world.tools, { query: '部署\\s+Alpha', regex: true })
    assert.equal(value.ok, true, JSON.stringify(value))
    assert.equal(value.mode, 'regex')
    assert.equal(value.regex, true)
    assert.equal(value.totalHits, 1)
    const insensitive = await search(world.tools, { query: 'alpha\\s+服务', regex: true })
    assert.equal(insensitive.totalHits, 1, 'regex 默认也忽略大小写')
    const sensitive = await search(world.tools, { query: 'alpha\\s+服务', regex: true, ignoreCase: false })
    assert.equal(sensitive.totalHits, 0, 'regex + ignoreCase:false 必须区分大小写')
    ok('3. regex:true 按正则匹配，且仍受 ignoreCase 影响')
  }

  /* 4. 非法正则 / 空 query / 超长 query → ok:false + EINVAL */
  {
    const bad = await search(world.tools, { query: '(', regex: true })
    assert.equal(bad.ok, false)
    assert.equal(bad.code, 'EINVAL')
    assert.match(bad.error.message, /正则表达式无效/)
    assert.match(painted(world.tools, { query: '(', regex: true }, bad), /^history_search 失败（EINVAL）：正则表达式无效/)
    const empty = await search(world.tools, { query: '   ' })
    assert.equal(empty.ok, false)
    assert.equal(empty.code, 'EINVAL', '空 query 直接拒绝')
    assert.match(empty.error.message, /query 不能为空/)
    const long = await search(world.tools, { query: 'x'.repeat(201) })
    assert.equal(long.ok, false)
    assert.equal(long.code, 'EINVAL', 'query 上限 200 字')
    assert.match(long.error.message, /query 过长（201 字）/)
    ok('4. 非法正则 / 空 query / 超长 query → ok:false + EINVAL')
  }

  /* 4b. ReDoS：明显灾难性回溯的写法直接拒绝，普通分组/交替/字符类/转义不受影响。
   * R1 回归：量词藏在更深一层括号（((a+))+ / (((a+)))+ / ((a+))+$）也必须拒绝；
   * (foo|bar)?、[+*]、a\+b 等安全写法必须放行。 */
  {
    for (const pattern of [
      '(a+)+$',
      '(a*)*',
      '(a|a)+',
      '**',
      'a**',
      '(a{2,})+',
      '((a+))+',
      '(((a+)))+',
      '((a+))+$',
    ]) {
      const value = await search(world.tools, { query: pattern, regex: true })
      assert.equal(value.ok, false, `${pattern} 应被拒绝`)
      assert.equal(value.code, 'EINVAL', JSON.stringify(value))
      assert.match(value.error.message, /灾难性回溯|连续量词/)
      assert.match(
        painted(world.tools, { query: pattern, regex: true }, value),
        /^history_search 失败（EINVAL）：/,
      )
    }
    const alternation = await search(world.tools, { query: '(beta|Alpha)', regex: true })
    assert.equal(alternation.ok, true, JSON.stringify(alternation))
    assert.equal(alternation.totalHits, 5, '普通交替分组不应被误伤（Alpha 1 + beta 4）')
    const optionalGroup = await search(world.tools, { query: '(foo|bar)?alpha', regex: true })
    assert.equal(optionalGroup.ok, true, '(foo|bar)? 只匹配一次，必须放行')
    const plainOptional = await search(world.tools, { query: '(foo|bar)?', regex: true })
    assert.equal(plainOptional.ok, true, '(foo|bar)? 是可选的普通分组，必须放行')
    // 安全写法里 a\+b 需要真实命中，单独种一条含字面量 a+b 的记录。
    const safeHost = await boot({})
    await seedDay(safeHost.root, today, ['[20:01:00] 安全转义 a+b 示例'])
    for (const pattern of ['[+*]', '\\+', 'a+?']) {
      const value = await search(world.tools, { query: pattern, regex: true })
      assert.equal(value.ok, true, pattern + ' 不属于危险构造，不应误伤：' + JSON.stringify(value))
    }
    const literalPlus = await search(safeHost.tools, { query: 'a\\+b', regex: true })
    assert.equal(literalPlus.ok, true, JSON.stringify(literalPlus))
    assert.equal(literalPlus.totalHits, 1, 'a\\+b 必须正常匹配字面量 a+b')
    assert.ok(literalPlus.content.includes('a+b'), literalPlus.content)
    ok('4b. ReDoS：嵌套量词/交替重复/连续量词/深层包装组拒绝；可选分组、[+*]、a\\+b、惰性量词照常')
  }

  /* 5. from/to：只扫窗口内的日期文件，计数也只算窗口内 */
  {
    const value = await search(world.tools, { query: 'beta', from: dayB, to: dayB })
    assert.equal(value.ok, true, JSON.stringify(value))
    assert.equal(value.from, dayB)
    assert.equal(value.to, dayB)
    assert.equal(value.daysScanned, 1, '只扫 from..to 内的日期文件')
    assert.equal(value.entriesScanned, 4, '被扫文件的全部条目都计数，不只命中')
    assert.equal(value.daysMatched, 1)
    assert.equal(value.totalHits, 3)
    assert.ok(value.hits.every((hit) => hit.date === dayB), JSON.stringify(value.hits))
    const openEnded = await search(world.tools, { query: 'beta', from: dayB })
    assert.equal(openEnded.totalHits, 3, '只给 from 时扫它之后（含今天）')
    assert.equal(openEnded.daysScanned, 2)
    ok('5. from/to 过滤：daysScanned/entriesScanned/totalHits 只算窗口内')
  }

  /* 6. 日期先后颠倒、非法日期 → EINVAL */
  {
    const inverted = await search(world.tools, { query: 'beta', from: dayC, to: dayA })
    assert.equal(inverted.ok, false)
    assert.equal(inverted.code, 'EINVAL')
    assert.match(inverted.error.message, /起点不能晚于终点/)
    const impossible = await search(world.tools, { query: 'beta', from: '2026-02-30' })
    assert.equal(impossible.ok, false)
    assert.equal(impossible.code, 'EINVAL')
    assert.match(impossible.error.message, /日期不存在/)
    const malformed = await search(world.tools, { query: 'beta', to: '2026/11/04' })
    assert.equal(malformed.code, 'EINVAL')
    assert.match(malformed.error.message, /日期格式应为 YYYY-MM-DD/)
    ok('6. from 晚于 to / 日期不存在 / 格式错误 → EINVAL')
  }

  /* 7. limit 截断：totalHits 是真实命中数，returned 才受 limit 影响 */
  {
    const value = await search(world.tools, { query: 'beta', limit: 2 })
    assert.equal(value.ok, true, JSON.stringify(value))
    assert.equal(value.totalHits, 4, 'totalHits 是扫描范围内的真实命中数')
    assert.equal(value.returned, 2)
    assert.equal(value.hits.length, 2)
    assert.deepEqual(value.truncated, { rows: true, scan: null })
    assert.equal(value.daysMatched, 2)
    assert.deepEqual(
      value.hits.map((hit) => hit.summary),
      ['beta 第二天 三条', 'beta 第二天 二条'],
      '默认从最新一端取',
    )
    assert.equal(value.content.split('\n').length, 3, 'content 只含 ## date + 两条命中')
    const bad = await search(world.tools, { query: 'beta', limit: 0 })
    assert.equal(bad.ok, false)
    assert.equal(bad.code, 'EINVAL')
    assert.match(bad.error.message, /limit 应为 1–200/)
    ok('7. limit 截断：returned=2/totalHits=4、truncated.rows=true，取最新一端')
  }

  /* 8. sort:'oldest'：日期与组内时间都正序 */
  {
    const value = await search(world.tools, { query: 'beta', sort: 'oldest', limit: 200 })
    assert.equal(value.ok, true, JSON.stringify(value))
    assert.equal(value.returned, 4)
    assert.deepEqual(value.hits.map((hit) => `${hit.date} ${hit.summary}`), [
      `${dayA} beta 第一天`,
      `${dayB} beta 第二天 一条`,
      `${dayB} beta 第二天 二条`,
      `${dayB} beta 第二天 三条`,
    ])
    assert.ok(
      value.content.indexOf(`## ${dayA}`) < value.content.indexOf(`## ${dayB}`),
      `content 分组也要正序：${value.content}`,
    )
    ok("8. sort:'oldest'：日期与组内时间都正序，content 分组同序")
  }

  /* 8b. 截断提示跟着排序方向走：oldest 说「最早」，newest 说「最新」 */
  {
    const oldArgs = { query: 'beta', sort: 'oldest', limit: 2 }
    const oldValue = await search(world.tools, oldArgs)
    assert.equal(oldValue.sort, 'oldest')
    assert.match(painted(world.tools, oldArgs, oldValue), /只显示最早 2\/4 条/)
    const newArgs = { query: 'beta', limit: 2 }
    const newValue = await search(world.tools, newArgs)
    assert.equal(newValue.sort, 'newest')
    assert.match(painted(world.tools, newArgs, newValue), /只显示最新 2\/4 条/)
    ok('8b. 截断提示随 sort 方向：最早 / 最新')
  }

  /* 9. 只搜条目正文：`# 日期` 标题与手写行不参与匹配 */
  {
    const dated = await search(world.tools, { query: dayA })
    assert.equal(dated.ok, true)
    assert.equal(dated.totalHits, 0, '标题行 "# 日期" 不参与匹配')
    const prose = await search(world.tools, { query: '发布会' })
    assert.equal(prose.totalHits, 0, '手写行不参与匹配')
    const handwritten = await search(world.tools, { query: '手写备注' })
    assert.equal(handwritten.totalHits, 0)
    assert.equal(handwritten.content, '')
    ok('9. 只搜条目正文：`# 日期` 标题与手写行搜不到')
  }

  /* 10. 无命中：空 hits、空 content，渲染写「没有找到」 */
  {
    const value = await search(world.tools, { query: 'zzz-没有这个关键词' })
    assert.equal(value.ok, true, JSON.stringify(value))
    assert.equal(value.totalHits, 0)
    assert.equal(value.returned, 0)
    assert.deepEqual(value.hits, [])
    assert.equal(value.content, '')
    assert.deepEqual(value.truncated, { rows: false, scan: null })
    assert.equal(value.daysScanned, 3, '没命中也要报告扫了多少天')
    assert.equal(
      painted(world.tools, { query: 'zzz-没有这个关键词' }, value),
      'history_search · 没有找到「zzz-没有这个关键词」（扫描 3 天 · 8 条记录）',
    )
    ok('10. 无命中：hits=[]、content 为空，渲染写「没有找到」')
  }

  /* 11. .historylogs 不存在：0 命中而不是报错，也不创建目录 */
  {
    const bare = await boot({})
    const value = await search(bare.tools, { query: 'anything' })
    assert.equal(value.ok, true, JSON.stringify(value))
    assert.equal(value.totalHits, 0)
    assert.equal(value.daysScanned, 0)
    assert.equal(value.entriesScanned, 0)
    assert.equal(value.content, '')
    await assert.rejects(stat(join(bare.root, '.historylogs')), { code: 'ENOENT' }, '搜索不得创建日志目录')
    ok('11. .historylogs 不存在：返回 0 命中而不是报错，也不创建目录')
  }

  /* 12. .historylogs 是文件：ok:false + ENOTDIR */
  {
    const blocked = await boot({})
    await writeFile(join(blocked.root, '.historylogs'), 'not a directory', 'utf8')
    const value = await search(blocked.tools, { query: 'x' })
    assert.equal(value.ok, false)
    assert.equal(value.code, 'ENOTDIR')
    assert.match(value.error.message, /是文件，不是目录/)
    assert.match(painted(blocked.tools, { query: 'x' }, value), /^history_search 失败（ENOTDIR）/)
    ok('12. .historylogs 是文件 → ok:false + ENOTDIR')
  }

  /* 13. 配置 workspace 越界：不存在 / 不是目录 → EWORKSPACE；日志目录跑出工作区被拒 */
  {
    const outsideHost = await boot({ workspace: 'missing-workspace' })
    const outside = await search(outsideHost.tools, { query: 'beta' })
    assert.equal(outside.ok, false)
    assert.equal(outside.code, 'EWORKSPACE')
    assert.match(outside.error.message, /配置的工作区不存在/)
    await assert.rejects(stat(join(outsideHost.root, 'missing-workspace')), '拒绝时不能在错路径上建目录')

    const notDir = await boot({ workspace: 'a-file' })
    await writeFile(join(notDir.root, 'a-file'), 'x', 'utf8')
    const fileWorkspace = await search(notDir.tools, { query: 'beta' })
    assert.equal(fileWorkspace.ok, false)
    assert.equal(fileWorkspace.code, 'EWORKSPACE', '配置 workspace 指向文件同样是 EWORKSPACE')
    assert.match(fileWorkspace.error.message, /工作区不是目录/)

    const escape = await boot({ dir: '../history-search-escape' })
    const escaped = await search(escape.tools, { query: 'beta' })
    assert.equal(escaped.ok, false, '日志目录跑出工作区必须拒绝')
    assert.match(escaped.error.message, /必须在工作区内/)
    ok('13. 配置 workspace 不存在/不是目录 → EWORKSPACE；日志目录越界被拒')
  }

  /* 14. CRLF 行与 1 位小时数（[9:05]）都能搜到 */
  {
    const value = await search(world.tools, { query: '插件结构' })
    assert.equal(value.ok, true, JSON.stringify(value))
    assert.equal(value.totalHits, 1, 'CRLF 文件里的条目也要能搜到')
    const [hit] = value.hits
    assert.equal(hit.date, dayB)
    assert.equal(hit.line, 3)
    assert.equal(hit.hour, 9, '1 位小时数由兼容正则认出')
    assert.equal(hit.minute, 5)
    assert.equal(hit.second, 0)
    assert.equal(hit.summary, '用户问 插件结构')
    assert.ok(!/[\r\n]/.test(hit.summary), JSON.stringify(hit.summary))
    assert.ok(value.content.includes('[9:05] 用户问 插件结构'), value.content)
    assert.ok(!value.content.includes('\r'), 'content 里不该残留 \\r')
    ok('14. CRLF 行与 1 位小时数 [9:05] 都能搜到，摘要不带 \\r')
  }

  /* 15. full:true 不截断；默认按 maxChars 截断成「...(剩余 n 字)」 */
  {
    const clipped = await boot({ maxChars: 12 })
    const summary = '这是一条很长很长的摘要用来验证默认截断行为是否正确'
    const chars = Array.from(summary)
    assert.ok(chars.length > 12)
    await seedDay(clipped.root, today, [`[12:00:00] ${summary}`])
    const file = join(clipped.root, '.historylogs', `${today}.md`)
    const raw = await readFile(file, 'utf8')

    const value = await search(clipped.tools, { query: '很长很长' })
    assert.equal(value.ok, true, JSON.stringify(value))
    assert.equal(value.totalHits, 1)
    assert.equal(value.hits[0].summary, summary, 'hits 里的 summary 保持完整，截断只发生在展示层')
    const expected = `[12:00:00] ${chars.slice(0, 12).join('')}...(剩余 ${chars.length - 12} 字)`
    assert.ok(value.content.includes(expected), `默认应按 maxChars=12 截断：${value.content}`)
    assert.match(value.content, /\.\.\.\(剩余 \d+ 字\)/)

    const full = await search(clipped.tools, { query: '很长很长', full: true })
    assert.ok(full.content.includes(`[12:00:00] ${summary}`), 'full:true 不截断')
    assert.ok(!full.content.includes('...(剩余'), full.content)
    assert.equal(await readFile(file, 'utf8'), raw, '搜索不写文件')
    ok('15. full:true 返回全文；默认按 maxChars 截断成「...(剩余 n 字)」')
  }

  /* 16. paintSearch：统计头 + `## 日期` 分组；搜索前后文件 mtime/size 不变 */
  {
    const dir = join(world.root, '.historylogs')
    const before = await snapshot(dir)
    const clipped = await search(world.tools, { query: 'beta', limit: 3 })
    const clippedText = painted(world.tools, { query: 'beta', limit: 3 }, clipped)
    assert.equal(
      clippedText.split('\n')[0],
      'history_search · "beta" · 命中 4 条（扫描 3 天 · 8 条记录）',
      clippedText,
    )
    assert.ok(clippedText.includes('只显示最新 3/4 条，缩小 from/to 或加大 limit'), clippedText)
    assert.ok(clippedText.includes(`## ${dayB}`), `有命中的日期要有 ## 分组：${clippedText}`)

    const all = await search(world.tools, { query: 'beta' })
    const allText = painted(world.tools, { query: 'beta' }, all)
    assert.ok(allText.includes(`## ${dayA}`) && allText.includes(`## ${dayB}`), allText)
    assert.ok(allText.indexOf(`## ${dayB}`) < allText.indexOf(`## ${dayA}`), '默认日期倒序')
    assert.deepEqual(await snapshot(dir), before, '搜索前后被扫文件的 mtime/size 必须不变')
    ok('16. paintSearch 含统计头 + 「## 日期」分组；搜索只读（mtime/size 不变）')
  }

  /* 17. searchDays：默认窗口外不扫（scan=days），from 替换窗口，to 是窗口终点，计数正确 */
  {
    const narrow = await boot({ search: { days: 2 } })
    const d0 = today
    const d1 = shiftDate(today, -1)
    const d2 = shiftDate(today, -2)
    const d6 = shiftDate(today, -6)
    await seedDay(narrow.root, d0, ['[08:00:00] 窗口关键词 今天一', '[09:00:00] 窗口关键词 今天二'])
    await seedDay(narrow.root, d1, ['[07:00:00] 窗口关键词 昨天'])
    await seedDay(narrow.root, d2, ['[06:30:00] 窗口关键词 前天'])
    await seedDay(narrow.root, d6, ['[06:00:00] 窗口关键词 六天前'])

    const value = await search(narrow.tools, { query: '窗口关键词' })
    assert.equal(value.ok, true, JSON.stringify(value))
    assert.equal(value.totalHits, 3, '更早的日期不在默认 2 天窗口内')
    assert.equal(value.daysScanned, 2)
    assert.equal(value.daysMatched, 2)
    assert.equal(value.entriesScanned, 3, '只数被扫文件的条目')
    assert.deepEqual(value.truncated, { rows: false, scan: 'days' })
    assert.deepEqual(value.hits.map((hit) => hit.date), [d0, d0, d1])
    assert.match(
      painted(narrow.tools, { query: '窗口关键词' }, value),
      /只扫了最近 2 天，更早的用 from 指定/,
    )

    const older = await search(narrow.tools, { query: '窗口关键词', from: d6 })
    assert.equal(older.ok, true, JSON.stringify(older))
    assert.equal(older.totalHits, 5, '显式 from 替换默认窗口，更早的日期也要扫')
    assert.equal(older.daysScanned, 4)
    assert.equal(older.entriesScanned, 5)
    assert.deepEqual(older.truncated, { rows: false, scan: null })
    assert.deepEqual(older.hits.map((hit) => hit.date), [d0, d0, d1, d2, d6])
    assert.ok(!painted(narrow.tools, { query: '窗口关键词', from: d6 }, older).includes('只扫了最近'))

    const anchored = await search(narrow.tools, { query: '窗口关键词', to: d1 })
    assert.equal(anchored.daysScanned, 2, 'to 是窗口终点：从 to 往回 searchDays 天 = [d1-1, d1]')
    assert.equal(anchored.totalHits, 2, '今天不在 to 的窗口里')
    assert.deepEqual(anchored.hits.map((hit) => hit.date), [d1, d2])
    assert.equal(anchored.truncated.scan, 'days')
    ok('17. searchDays 生效：窗外不扫（scan=days）、from 替换窗口、to 是窗口终点、计数正确')
  }

  /* 18. 扫描中止：lines / budget 与 days 共存，paintSearch 给明确提示 */
  {
    const host = await boot({ search: { days: 2, maxLines: 1000 } })
    await seedDay(host.root, shiftDate(today, -5), ['[09:00:00] 窗口外老记录'])
    const rows = []
    for (let index = 0; index < 1100; index += 1) {
      rows.push('[10:' + String(index % 60).padStart(2, '0') + ':00] 行数用例 ' + index)
    }
    await seedDay(host.root, today, rows)

    const value = await search(host.tools, { query: '行数用例' })
    assert.equal(value.ok, true, JSON.stringify(value))
    assert.equal(value.truncated.scan, 'lines', '实际中止原因优先于天数窗口')
    assert.deepEqual(value.scans, ['days', 'lines'], JSON.stringify(value.scans))
    const text = painted(host.tools, { query: '行数用例' }, value)
    assert.match(text, /已达到扫描行数上限 1000 行，请缩小日期范围或调大 search\.maxLines/)

    // budget：伪造时钟，让第一次预算检查就超过 5s
    const realNow = Date.now
    let fakeClock = 0
    try {
      Date.now = () => {
        fakeClock += 6000
        return fakeClock
      }
      const budget = await search(host.tools, { query: '行数用例' })
      assert.equal(budget.ok, true, JSON.stringify(budget))
      assert.equal(budget.truncated.scan, 'budget')
      assert.deepEqual(budget.scans, ['days', 'budget'], JSON.stringify(budget.scans))
      assert.match(
        painted(host.tools, { query: '行数用例' }, budget),
        /扫描超过 5 秒预算已提前停止，请缩小日期范围或改用关键词/,
      )
      // 0 命中时也要带上扫描被截断的提示，否则调用方会误以为查全了。
      const none = await search(host.tools, { query: '绝不存在的关键词' })
      assert.equal(none.totalHits, 0)
      assert.equal(none.truncated.scan, 'budget')
      assert.match(
        painted(host.tools, { query: '绝不存在的关键词' }, none),
        /没有找到「绝不存在的关键词」.*扫描超过 5 秒预算已提前停止/,
      )
    } finally {
      Date.now = realNow
    }
    await rm(host.root, { recursive: true, force: true })
    ok('18. 扫描中止：lines/budget 写进 truncated.scan 与 scans（可与 days 共存），渲染给出对应提示')
  }

  /* 19. 时间格式支持 `/` 分隔符（写入与旧行解析） */
  {
    const host = await boot({ timeFormat: 'HH/MM/SS' })
    const added = await host.tools.get('history_add').execute({ text: '斜杠时间格式', time: '09:30:00' }, exec)
    assert.equal(added.ok, true, JSON.stringify(added))
    assert.match(added.line, /^\[09\/30\/00\] 斜杠时间格式$/, added.line)
    const value = await search(host.tools, { query: '斜杠时间格式' })
    assert.equal(value.totalHits, 1, JSON.stringify(value))
    assert.equal(value.hits[0].hour, 9)
    assert.equal(value.hits[0].minute, 30)
    assert.equal(value.hits[0].second, 0)

    const dayFile = join(host.root, '.historylogs', today + '.md')
    await appendFile(dayFile, '[9/30/00] 手写斜杠行\n', 'utf8')
    const handwritten = await search(host.tools, { query: '手写斜杠行' })
    assert.equal(handwritten.totalHits, 1, '手写 [9/30/00] 也要能解析')
    assert.equal(handwritten.hits[0].hour, 9)
    await rm(host.root, { recursive: true, force: true })
    ok('19. 时间格式 `/` 分隔符：history_add 写出 [09/30/00]，读取/检索也识别 [9/30/00]')
  }

  /* 20. {n} 量词与连续量词：固定重复/嵌套重复拒绝，{1}/{0,1}/惰性量词放行 */
  {
    // 只认带逗号的 {m,n} 是漏洞：固定次数 {m}、无上界 {m,} 同样是「分组整体重复」，
    // (a+){30} / (a{2,}){20} / (a{10})+ / (a+){2} 都要按嵌套量词拒绝。
    for (const pattern of ['(a+){30}$', '(a{2,}){20}$', '(a{10})+', '(a+){2}']) {
      const value = await search(world.tools, { query: pattern, regex: true })
      assert.equal(value.ok, false, `${pattern} 必须被拒绝：${JSON.stringify(value)}`)
      assert.equal(value.code, 'EINVAL', JSON.stringify(value))
      assert.match(value.error.message, /分组内已含量词/, pattern + ' 应报嵌套量词：' + value.error.message)
      assert.match(
        painted(world.tools, { query: pattern, regex: true }, value),
        /^history_search 失败（EINVAL）：/,
      )
    }
    // 合法的 ? / {0,1} 也是量词态：紧随其后的 + / * 是连续量词（a?+、a?* 必拒）。
    for (const pattern of ['a?+', 'a?*']) {
      const value = await search(world.tools, { query: pattern, regex: true })
      assert.equal(value.ok, false, `${pattern} 必须被拒绝：${JSON.stringify(value)}`)
      assert.equal(value.code, 'EINVAL', JSON.stringify(value))
      assert.match(value.error.message, /连续量词/, pattern + ' 应报连续量词：' + value.error.message)
    }
    // 安全对照：普通分组整体 {2}、恰好 1 次 {1,1}、惰性 ? 都必须照常放行。
    for (const pattern of ['((ab)){2}', 'a{1,1}', 'a??', 'a{0,1}?']) {
      const value = await search(world.tools, { query: pattern, regex: true })
      assert.equal(value.ok, true, `${pattern} 不是危险构造，不应误伤：${JSON.stringify(value)}`)
      assert.equal(value.mode, 'regex', JSON.stringify(value))
    }
    ok('20. {n}：固定/嵌套重复 EINVAL，a?+/a?* 连续量词；((ab)){2}/a{1,1}/a??/a{0,1}? 放行')
  }
}

try {
  await main()
  console.log(`\n${passed.length} search probes passed`)
} finally {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  await rm(DSH_HOME, { recursive: true, force: true })
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
}
