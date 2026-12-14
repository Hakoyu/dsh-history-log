/**
 * 子代理访问开关（`allowSubagents`，默认 false）的离线探针。
 *
 *   node test/probe-subagent-access.mjs
 *
 * 矩阵：5 个工具 × 主代理 / 子代理 × 默认与 `allowSubagents: true`，外加「子代理只带
 * options.subagentDepth」「深度不可读（fail-closed）」「exec.agent 缺失」「配置写成
 * 字符串 "true" 仍按禁用」以及拒绝时的渲染文本与磁盘零写入。
 *
 * 两层同源：注册层 `when`（复用 `subagentBlocked`）让宿主在子代理侧把 5 个工具从
 * schema 与描述里隐藏（未 admitted → 直接调用即 `unknown tool`）；`guarded.execute`
 * 的 ESUBAGENT 仍作兜底（宿主不支持 `when` 时），与插件既有失败形态一致，
 * 不抛错、不落盘。本探针额外对「agent × 配置」矩阵断言 `when` 结论与 execute 守卫
 * 结论逐项一致。
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { withHostLocale } from './support/locale.mjs'

const TOOLS = ['history_add', 'history_read', 'history_list', 'history_search', 'history_status']
const CALLS = {
  history_add: { text: '子代理不该写进来' },
  history_read: {},
  history_list: {},
  history_search: { query: '子代理' },
  history_status: {},
}

/**
 * The same fake host shape `dev.mjs` uses: `tools.register` + a
 * `workingDirectory` that always answers the throwaway root. No `ctx.on` /
 * `ctx.inject` on purpose — this probe is about tool calls only.
 */
function fakeHost(root) {
  const tools = new Map()
  /** 注册第二参（`{ when }`）：注册层可见性与 execute 守卫的同源断言都靠它。 */
  const registrations = new Map()
  const warns = []
  const ctx = {
    logger: {
      info() {},
      warn: (message) => warns.push(String(message)),
      error() {},
    },
    effect: (fn) => fn(),
    tools: {
      register(definition, registerOptions) {
        tools.set(definition.name, definition)
        registrations.set(definition.name, registerOptions)
        return () => {
          tools.delete(definition.name)
          registrations.delete(definition.name)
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
    get() {
      return undefined
    },
  }
  return { ctx, tools, registrations, warns }
}

async function boot(config = {}, { workspace = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'history-subagent-'))
  const host = fakeHost(root)
  // 用例 6 没有 exec.agent，插件拿不到 workingDirectory 时会退到 process.cwd()；
  // 把本 host 自己的临时目录写进配置，断言仍在同一套 fake host 里完成。
  withHostLocale(host.ctx, 'zh')
  apply(host.ctx, { ...(workspace ? { ...config, workspace: root } : config) })
  // 注册层仍注册 5 个工具（隐藏由宿主按 `when` 过滤，插件不跳过注册），顺序也不变。
  assert.deepEqual([...host.tools.keys()], TOOLS, `5 个工具都应注册且顺序不变：${[...host.tools.keys()]}`)
  const when = host.registrations.get(TOOLS[0]).when
  assert.equal(typeof when, 'function', `${TOOLS[0]} 注册时应带 when`)
  for (const name of TOOLS) {
    assert.equal(typeof host.tools.get(name).execute, 'function', `${name}.execute 应存在`)
    assert.equal(typeof host.tools.get(name).output?.render, 'function', `${name}.output.render 应存在`)
    assert.equal(typeof host.registrations.get(name)?.when, 'function', `${name} 注册时应带 when`)
    assert.equal(host.registrations.get(name).when, when, `${name} 的 when 应与 ${TOOLS[0]} 共用同一函数（同源判定）`)
  }
  return { root, ...host }
}

const execOf = (agent) => ({ agent })
const mainExec = execOf({
  id: 'agent-main',
  session: { id: 'session-main', header: { delegationDepth: 0 } },
})
/** 普通子代理 / AgentTeams 成员 / workflow 子代理：header 里带深度。 */
const childExec = execOf({
  id: 'agent-child',
  session: { id: 'session-child', header: { delegationDepth: 1 } },
})
/** 后台 / 调度代理：没有 session header，只有 options.subagentDepth。 */
const backgroundExec = execOf({ id: 'agent-background', options: { subagentDepth: 1 } })
/** 深度读不出来：读 header 的 getter 直接抛错 → Infinity → 按子代理拒绝。 */
const opaqueExec = execOf(
  Object.defineProperty({ id: 'agent-opaque' }, 'session', {
    get() {
      throw new Error('session header unreadable')
    },
  }),
)

async function call(host, name, exec, args = CALLS[name]) {
  return host.tools.get(name).execute(args, exec)
}

/** 默认配置下的拒绝形态：结构、文案、渲染文本三件事一起守住。 */
function assertDenied(host, name, value) {
  assert.equal(value.ok, false, `${name} 应失败：${JSON.stringify(value)}`)
  assert.equal(value.code, 'ESUBAGENT', `${name} code 应为 ESUBAGENT：${JSON.stringify(value)}`)
  assert.deepEqual(
    Object.keys(value).sort(),
    ['code', 'error', 'ok'],
    `${name} 失败形态应与 toFailure 一致（ok/code/error）：${JSON.stringify(value)}`,
  )
  const message = value.error?.message ?? ''
  assert.match(message, /本部署已禁用子代理使用 history-log（allowSubagents: false）/, message)
  assert.match(message, /流水只由主代理记录/, message)
  assert.ok(message.includes(`请勿再调用 ${name} 等 history_* 工具`), `文案应点名工具与引导：${message}`)
  const painted = host.tools.get(name).output.render({}, value)
  assert.equal(painted.length, 1, `${name} 渲染应只有一段文本`)
  assert.match(
    painted[0].text,
    new RegExp(`^${name} 失败（ESUBAGENT）：本部署已禁用子代理使用 history-log`),
    painted[0].text,
  )
}

/** 拒绝时整棵工作区都不得有变化（不建 `.historylogs`、不写任何文件）。 */
async function assertNoLogWrite(host, label) {
  await assert.rejects(
    stat(join(host.root, '.historylogs')),
    (error) => error?.code === 'ENOENT',
    `${label}：拒绝时不得创建 .historylogs 目录`,
  )
  assert.deepEqual(await readdir(host.root), [], `${label}：拒绝时工作区不得出现任何新文件`)
}

/** 放行时的正常结果：5 个工具全部可用，且写入真的落盘。 */
async function assertAllAllowed(host, exec, label) {
  // 注册层先放行，execute 才可能成功（两层同源的第一步）。
  for (const name of TOOLS) {
    const when = host.registrations.get(name)?.when
    assert.equal(typeof when, 'function', `${label}：${name} 应有注册层 when`)
    assert.equal(when({ agent: exec.agent }), true, `${label}：${name} 的 when 应放行`)
  }
  const added = await call(host, 'history_add', exec)
  assert.equal(added.ok, true, `${label}：history_add 应成功：${JSON.stringify(added)}`)
  assert.match(await readFile(added.path, 'utf8'), /\[(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\] 子代理不该写进来/)
  assert.match(host.tools.get('history_add').output.render({}, added)[0].text, /^history_add · /)
  assert.doesNotMatch(host.tools.get('history_add').output.render({}, added)[0].text, /失败/)

  const read = await call(host, 'history_read', exec)
  assert.equal(read.ok, true, `${label}：history_read 应成功：${JSON.stringify(read)}`)
  assert.match(read.content, /子代理不该写进来/)

  const list = await call(host, 'history_list', exec)
  assert.equal(list.ok, true, `${label}：history_list 应成功：${JSON.stringify(list)}`)
  assert.equal(list.total, 1, `${label}：history_list 应看到 1 天`)
  assert.match(host.tools.get('history_list').output.render({}, list)[0].text, /^history_list · 共 1 天/)

  const search = await call(host, 'history_search', exec)
  assert.equal(search.ok, true, `${label}：history_search 应成功：${JSON.stringify(search)}`)
  assert.ok(search.totalHits >= 1, `${label}：history_search 至少命中 1 条：${JSON.stringify(search)}`)

  const status = await call(host, 'history_status', exec)
  assert.equal(status.ok, true, `${label}：history_status 应成功：${JSON.stringify(status)}`)
  assert.equal(status.exists, true, `${label}：今天文件应已存在`)
  assert.equal(status.entries, 1, `${label}：今天文件应有 1 条`)
}

/**
 * 同源断言：注册层 `when({ agent })` 与 execute 守卫必须给出一致结论。
 * when=false → execute 必须是 ESUBAGENT（兜底）；when=true → execute 不得以
 * ESUBAGENT 拒绝。`when` 本身不得抛错、必须返回布尔。
 * @returns {boolean} when 的结论
 */
function assertWhenMatchesExecute(host, name, exec, value) {
  const when = host.registrations.get(name)?.when
  assert.equal(typeof when, 'function', `${name} 应有注册层 when`)
  let visible
  assert.doesNotThrow(() => { visible = when({ agent: exec.agent }) }, `${name} 的 when 不应抛错`)
  assert.equal(typeof visible, 'boolean', `${name} 的 when 应返回布尔：${JSON.stringify(visible)}`)
  if (visible) {
    assert.notEqual(
      value?.code,
      'ESUBAGENT',
      `${name}: when=true 时 execute 不应再返回 ESUBAGENT：${JSON.stringify(value)}`,
    )
  } else {
    assert.equal(
      value?.code,
      'ESUBAGENT',
      `${name}: when=false 时 execute 应由 ESUBAGENT 兜底：${JSON.stringify(value)}`,
    )
  }
  return visible
}

/** 模拟宿主语义：when=false 的工具不在 admitted 集合，直接调用解析为 undefined（unknown tool）。 */
function directCallResolves(host, agent, name) {
  const when = host.registrations.get(name)?.when
  return when !== undefined && when({ agent }) ? host.tools.get(name) : undefined
}

const passed = []
function ok(label) {
  passed.push(label)
  console.log(`ok  ${label}`)
}

/* ------------------------- 1. 默认配置：子代理调 5 个工具全部拒绝且不落盘 */
{
  const host = await boot()
  for (const name of TOOLS) {
    const value = await call(host, name, childExec)
    assertDenied(host, name, value)
    assertWhenMatchesExecute(host, name, childExec, value)
  }
  await assertNoLogWrite(host, '默认配置 + delegationDepth:1 子代理')
  await rm(host.root, { recursive: true, force: true })
  ok('默认配置：子代理（header.delegationDepth:1）调 5 个工具均 ok:false / ESUBAGENT，文案含禁用原因与「请勿再调用」，磁盘零写入')
}

/* ------------------------------------ 2. 默认配置：主代理行为与改动前一致 */
{
  const host = await boot()
  await assertAllAllowed(host, mainExec, '默认配置 + 主代理')
  await rm(host.root, { recursive: true, force: true })
  ok('默认配置：主代理（delegationDepth:0）5 个工具全部正常（写入 / 读取 / 列表 / 搜索 / 状态）')
}

/* ----------------------------- 3. allowSubagents: true：子代理恢复可用 */
{
  const host = await boot({ allowSubagents: true })
  await assertAllAllowed(host, childExec, 'allowSubagents:true + 子代理')
  // 开关是严格 true 就短路：深度不可读的 agent 也放行（不再走 fail-closed）。
  const opaque = await call(host, 'history_add', opaqueExec, { text: '子代理不该写进来' })
  assert.equal(opaque.ok, true, `allowSubagents:true 时深度不可读也应放行：${JSON.stringify(opaque)}`)
  assertWhenMatchesExecute(host, 'history_add', opaqueExec, opaque)
  // 主代理当然也照旧。
  const main = await call(host, 'history_add', mainExec, { text: '子代理不该写进来' })
  assert.equal(main.ok, true, JSON.stringify(main))
  assertWhenMatchesExecute(host, 'history_add', mainExec, main)
  await rm(host.root, { recursive: true, force: true })
  ok('allowSubagents:true：子代理与主代理 5 个工具全部可用（含深度不可读的 agent），与改动前一致')
}

/* --------------------- 4. 默认配置：options.subagentDepth 子代理也被拒绝 */
{
  const host = await boot()
  for (const name of TOOLS) {
    const value = await call(host, name, backgroundExec)
    assertDenied(host, name, value)
    assertWhenMatchesExecute(host, name, backgroundExec, value)
  }
  await assertNoLogWrite(host, '默认配置 + options.subagentDepth:1 子代理')
  await rm(host.root, { recursive: true, force: true })
  ok('默认配置：没有 session header、只有 options.subagentDepth:1 的后台/调度代理调 5 个工具同样被拒，磁盘零写入')
}

/* ------------------------------- 5. 默认配置：深度不可读 → fail-closed */
{
  const host = await boot()
  for (const name of TOOLS) {
    const value = await call(host, name, opaqueExec)
    assertDenied(host, name, value)
    assertWhenMatchesExecute(host, name, opaqueExec, value)
  }
  await assertNoLogWrite(host, '默认配置 + 深度不可读')
  await rm(host.root, { recursive: true, force: true })
  ok('默认配置：header 读取抛错（深度不可读 = Infinity）时 5 个工具全部拒绝（fail-closed），磁盘零写入')
}

/* ------------------- 6. exec.agent 缺失：放行（与既有测试 / 直接调用兼容） */
{
  const host = await boot({}, { workspace: true })
  // 没有 agent（无 exec / exec 空对象）时注册层与守卫都放行；when 也必须容错不抛。
  for (const name of TOOLS) {
    const when = host.registrations.get(name).when
    assert.equal(when({}), true, `${name}: 无 agent 时 when 应放行`)
    assert.equal(when(), true, `${name}: when 不带 context 时应放行`)
    assert.equal(typeof directCallResolves(host, undefined, name)?.execute, 'function')
  }
  // 没有 exec.agent 时插件不会走 workingDirectory，这里用配置 workspace 把落盘固定在临时目录。
  const bare = await host.tools.get('history_add').execute({ text: '子代理不该写进来' })
  assert.equal(bare.ok, true, `package 直接调用（无 exec）应放行：${JSON.stringify(bare)}`)
  const emptyExec = await host.tools.get('history_status').execute({}, {})
  assert.equal(emptyExec.ok, true, `exec 里没有 agent 时应放行：${JSON.stringify(emptyExec)}`)
  const noExecSearch = await host.tools.get('history_search').execute({ query: '子代理' })
  assert.equal(noExecSearch.ok, true, JSON.stringify(noExecSearch))
  assert.match(await readFile(bare.path, 'utf8'), /子代理不该写进来/)
  await rm(host.root, { recursive: true, force: true })
  ok('exec.agent 缺失（无 exec / exec 为空对象）时放行，与插件既有测试的直接调用兼容')
}

/* ------------- 7. 配置写成字符串 "true" / 1：仍按禁用处理（只认严格 true） */
{
  for (const broken of ['true', 1, 'yes']) {
    const host = await boot({ allowSubagents: broken })
    for (const name of TOOLS) {
      const value = await call(host, name, childExec)
      assertDenied(host, name, value)
      assertWhenMatchesExecute(host, name, childExec, value)
    }
    await assertNoLogWrite(host, `allowSubagents:${JSON.stringify(broken)}`)
    await rm(host.root, { recursive: true, force: true })
  }
  ok('allowSubagents 写成 "true" / 1 / "yes" 时按禁用处理（readConfig 只认严格 true）')
}

/* --------- 8. 注册层 when ↔ execute 守卫：agent × 配置矩阵逐项一致 + 可见集合 */
{
  const configs = [
    ['默认配置', {}],
    ['allowSubagents:true', { allowSubagents: true }],
    ['allowSubagents:"true"', { allowSubagents: 'true' }],
  ]
  const agents = [
    ['主代理 delegationDepth:0', mainExec],
    ['子代理 delegationDepth:1', childExec],
    ['后台代理 options.subagentDepth:1', backgroundExec],
    ['深度不可读 fail-closed', opaqueExec],
  ]
  const visibleToolsFor = (host, exec) =>
    TOOLS.filter((name) => host.registrations.get(name).when({ agent: exec.agent }))
  for (const [label, config] of configs) {
    const host = await boot(config)
    // 5 个工具注册时拿到的是同一个函数：注册层没有为某个工具复制第二套判定。
    assert.equal(
      new Set(TOOLS.map((name) => host.registrations.get(name).when)).size,
      1,
      `${label}：5 个工具应共用同一个 when`,
    )
    const toolsAreOpen = config.allowSubagents === true
    for (const [agentLabel, exec] of agents) {
      for (const name of TOOLS) {
        const value = await call(host, name, exec)
        const visible = assertWhenMatchesExecute(host, name, exec, value)
        // 宿主语义：when=false → 不在 admitted 集合 → 直接调用解析为 undefined（unknown tool）。
        assert.equal(
          Boolean(directCallResolves(host, exec.agent, name)),
          visible,
          `${label} / ${agentLabel} / ${name}：宿主解析（unknown tool）应与 when 一致`,
        )
      }
      const expected = exec === mainExec || toolsAreOpen ? TOOLS : []
      assert.deepEqual(
        visibleToolsFor(host, exec),
        expected,
        `${label} / ${agentLabel}：下发给模型可见的工具集合不对`,
      )
    }
    await rm(host.root, { recursive: true, force: true })
  }
  ok('注册层 when：3 种配置 × 4 种 agent 与 execute 守卫逐项一致，schema/描述可见集合与 unknown tool 语义正确')
}

console.log(`\n${passed.length} subagent-access probes passed`)
