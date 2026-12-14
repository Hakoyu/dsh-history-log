// dsh-history-log — Web UI half: the "历史日志" section of the DSH settings panel.
//
// One seat (`settings.section`) adds the sidebar row whose body edits this
// plugin's config: the automatic `<historylogs>` injection, the clock format
// and the read-back range of `history_read`. The plugin output follows the
// DSH host language; there is no language config (removed in 0.10.0).
//
// Reads/writes use the Host settings service when it serves a decoded namespace
// of this plugin (writes go through `form.mutate(...)`, so the Host keeps
// validation and persistence), else this plugin's own `GET|POST /history-log/api`
// — the channel that also works for a namespace-free (cordis.patch.yml) install.
// A failed read or save is always shown, never swallowed.
//
// No build step: React is the seeded `react` plus
// `@deepseek-ai/dsh-client-ui-primitives`, controls are drawn with
// React.createElement, styling uses only --dsw-alias-* (plus --dsw-radius-*)
// theme tokens, and the copy table is keyed by the Chinese source text with an
// English overlay.
window.__ModuleLoader__.load({
  id: '@local/dsh-history-log',
  factory(require) {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = React.createElement
    const identity = (value) => value

    const Input = primitives.Input
    const Switch = primitives.Switch
    const Button = primitives.Button

    const API_PATH = '/history-log/api'
    const SECTION_ID = 'history-log'
    // Third-party sections start after every built-in row
    // (account -10 / general 0 / models 10 / plugins 15 / agent-presets 20).
    const SECTION_ORDER = 40
    const LOCALE_NS = 'settings.historyLog'
    // Host plugin entry ids a settings registration may use for this package.
    const FORM_NAMESPACES = ['@local/dsh-history-log', 'dsh-history-log', 'history-log']

    /* ------------------------------------------------------------- i18n */

    // The Chinese source text IS the key (see prompt-manager): a missed
    // translation shows Chinese instead of a raw key, and renaming a key is a
    // single-site edit. `ZH` is derived as the identity map so the locale
    // service's zh fallback chain keeps returning the Chinese原文.
    const TEXT = {
      '历史日志': 'History Log',
      '把 .historylogs 流水注入到本轮请求的最新位置，并控制 history_read 的读取范围。': 'Injects the .historylogs log at the newest position of the current request and controls what history_read returns.',

      '自动历史注入': 'Automatic history injection',
      '启用自动注入': 'Enable automatic injection',
      '默认开启。每个用户轮次（turn）把最近的流水渲染成 <historylogs> 段，作为一条 user 消息注入到本轮请求的最新位置（宿主以 append 落盘，界面可见「上下文注入」）；上一份在同一个模型步骤内以空 developer 节点退休（replace 旧节点，不留旧内容、不占上下文）；同一轮输入未变时不重复注入；关闭开关或没有可渲染内容时不注入，但会把旧块退休清空；子代理不注入。': 'On by default: for each user turn the recent entries are rendered as one <historylogs> user message at the newest position of the request for the current turn (the host appends it, so the UI shows a context injection); the previous block is retired inside the same model step as an empty developer node (replace, no stale content and no wire message); no repeat injection while the turn input is unchanged; disabling injection or an empty render injects nothing but still retires the old block; subagents are skipped.',
      '注入条数': 'Entries per injection',
      '至少展示多少条流水，1–200。': 'How many entries to show at minimum, 1–200.',
      '回看天数': 'Look-back days',
      '最多往前回看多少天，1–90。': 'How many days back to read, 1–90.',
      '注入字符上限': 'Injection length limit',
      '整段 <historylogs> 的字符上限，200–20000。': 'Character limit for the whole <historylogs> block, 200–20000.',

      '流水读取': 'Records and reading',
      '安全与访问': 'Security and access',
      '单条显示上限': 'Read display limit',
      'history_read 每条显示前多少字（多出的写成 “…(剩余 n 字)”）；写入不截断，full:true 返回全文。': 'How many characters per line history_read shows (the rest becomes “…(剩余 n 字)”); writes are never truncated and full:true returns the whole text.',
      '流水目录': 'Log directory',
      '相对工作区的目录名，默认 .historylogs。': 'Directory relative to the workspace; defaults to .historylogs.',
      '时间格式': 'Time format',
      '每行行首的时间格式，例如 HH:MM:SS 或 HH:MM。': 'Clock format at the start of each line, e.g. HH:MM:SS or HH:MM.',
      '时区': 'Time zone',
      'IANA 时区名，例如 Asia/Shanghai；无效时回退系统时区。': 'IANA zone name such as Asia/Shanghai; an invalid value falls back to the system zone.',
      '隐私守卫': 'Privacy guard',
      'history_add 会拒绝疑似密码 / 密钥 / token / 身份证 / 卡号的摘要。': 'history_add rejects summaries that look like passwords, keys, tokens, ID numbers, or card numbers.',
      '允许子代理使用': 'Allow subagents',
      '默认关闭：子代理调用 history_add / history_read / history_list / history_search / history_status 都会失败（ESUBAGENT）；打开后恢复，子代理可正常读写流水。': 'Off by default: a subagent calling history_add / history_read / history_list / history_search / history_status fails with ESUBAGENT; turn it on to let subagents read and write the log again.',

      '搜索': 'Search',
      '每次返回上限': 'Results per search',
      'history_search 一次最多返回多少条结果。': 'How many results one history_search call returns at most.',
      '最多回看天数': 'Search look-back days',
      '搜索默认往回扫多少天，更早的日期需要传 from。': 'How many days back a search scans by default; pass from for anything older.',
      '扫描行数上限': 'Scan line limit',
      '单次搜索最多扫多少行，超出会提前停止并提示。': 'How many log lines one search may scan; past that it stops early and says so.',

      '保存中…': 'Saving…',
      '已保存': 'Saved',
      '恢复默认': 'Restore defaults',
      '已恢复默认': 'Defaults restored',
      '加载中…': 'Loading…',
      '加载失败': 'Could not load',
      '保存失败': 'Could not save',
      '重试': 'Retry',
      '需要 {min}–{max} 的整数': 'Needs an integer in {min}–{max}',
      '这一项请填写内容': 'This field needs a value',
      '时间格式无效（只支持 HH/MM/SS 三个占位，分隔符可用 : . - _ / 或空格）': 'Invalid clock format (only HH/MM/SS placeholders; separators may be : . - _ / or a space)',
      '不是合法的 IANA 时区名（例如 Asia/Shanghai）': 'Not a valid IANA time zone name (e.g. Asia/Shanghai)',
      '配置来源：{source}': 'Source: {source}',
      '宿主设置服务': 'Host settings service',
      '插件配置端点': 'Plugin config endpoint',
      '尚未就绪（{status}）': 'Not ready ({status})',
      '未安装 configForms 服务': 'No configForms service in this build',
      '宿主拒绝了这次写入（字段可能不可同步，或设置文档在别处被改动过）。': 'The Host refused the write (the field may not be syncable, or the settings document changed elsewhere).',
      '这一段是插件设置，改动会即时写入 Profile，无需手动保存。': 'These settings are written to the Profile as you change them; there is no Save button.',
    }
    const EN = TEXT
    const ZH = Object.fromEntries(Object.keys(TEXT).map((key) => [key, key]))

    const normalizeLocale = (value) => {
      const tag = String(value ?? '').trim().toLowerCase()
      if (!tag) return ''
      return tag.startsWith('zh') ? 'zh' : 'en'
    }

    /** Read the Host language at call time: the authoritative, synchronously
     *  readable source, with <html lang> and navigator as documented fallbacks. */
    function detectLocale(localeFace) {
      try {
        const active = localeFace?.getLocale?.()?.active ?? localeFace?.getSnapshot?.()?.active
        const tag = normalizeLocale(active)
        if (tag) return tag
      } catch {
        /* fall through */
      }
      try {
        const tag = normalizeLocale(document?.documentElement?.lang)
        if (tag) return tag
      } catch {
        /* fall through */
      }
      try {
        const tag = normalizeLocale(globalThis.navigator?.language)
        if (tag) return tag
      } catch {
        /* fall through */
      }
      // 默认 en：宿主界面语言不可得时回退英文（PLAN-09）。
      return 'en'
    }

    function format(template, params) {
      if (!params) return template
      return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
    }

    /** Chinese-keyed translator over a live language read; never cached. */
    function makeTranslator(localeFace) {
      return (key, params) => {
        const text = detectLocale(localeFace) === 'zh' ? key : EN[key] ?? key
        return format(text, params)
      }
    }

    /* ------------------------------------------------------------ styles */

    // Settings-sidebar icon: the shell only has built-in icons, so the row is
    // marked by its label and the glyph is drawn as a currentColor mask
    // (Lucide history). The CSS lives in the single plugin style tag below.
    const NAV_ICON_MARKER = 'data-dsh-history-log-settings-nav'
    const NAV_ICON_LABELS = ['历史日志', 'History Log']
    const NAV_ICON_SVG = "%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8'/%3E%3Cpath d='M3 3v5h5'/%3E%3Cpath d='M12 7v5l4 2'/%3E%3C/svg%3E"

    const CSS = [
      '.hl-section{display:flex;flex-direction:column;gap:18px;max-width:880px;padding-bottom:40px;color:var(--dsw-alias-label-primary)}',
      '.hl-heading{margin:0;font-size:21px;font-weight:650;line-height:1.35;letter-spacing:-0.01em}',
      '.hl-intro{margin:6px 0 0;font-size:13px;line-height:1.65;color:var(--dsw-alias-label-secondary)}',
      '.hl-card{display:grid;gap:14px;padding:18px 20px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-2);transition:border-color .15s ease}',
      '.hl-card:hover{border-color:var(--dsw-alias-border-l3)}',
      '.hl-cardHeader{display:flex;align-items:center;justify-content:space-between;gap:10px}',
      '.hl-cardTitle{margin:0;font-size:15px;font-weight:600;line-height:1.4;letter-spacing:-0.01em}',
      '.hl-row{display:grid;grid-template-columns:minmax(0,1fr) 236px;gap:16px;align-items:center;padding:8px 10px;margin:0 -10px;border-radius:10px;transition:background .15s ease}',
      '.hl-row:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.hl-rowToggle{display:flex;align-items:center;justify-content:space-between;gap:16px}',
      '.hl-rowToggle .hl-rowText{flex:1 1 auto;min-width:0}',
      '.hl-rowToggle .hl-control{flex:0 0 auto}',
      '.hl-rowText{min-width:0}',
      '.hl-label{font-size:13px;font-weight:500;line-height:1.45}',
      '.hl-hint{margin-top:3px;font-size:12px;line-height:1.55;font-weight:400;color:var(--dsw-alias-label-tertiary)}',
      '.hl-control{display:flex;flex-direction:column;align-items:stretch;gap:4px;min-width:0}',
      '.hl-controlEnd{align-items:flex-end}',
      '.hl-controlWide{display:flex;flex-direction:column;align-items:stretch;gap:4px;min-width:0}',
      '.hl-input{width:100%;box-sizing:border-box;font-size:13px;border-radius:var(--dsw-radius-md);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);padding:8px 11px;transition:border-color .15s ease,box-shadow .15s ease}',
      // The Host Input atom wraps <input> in a span and gives that span our className,
      // so the wrapper gets the reference frame here and the inner field is reset.
      '.hl-row .hl-input{display:flex;align-items:center;width:100%;height:auto;box-sizing:border-box;font-size:13px;border-radius:var(--dsw-radius-md);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);padding:8px 11px}',
      '.hl-input:hover{border-color:var(--dsw-alias-border-l3)}',
      '.hl-input:focus-within{border-color:var(--dsw-alias-label-secondary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-label-primary) 18%,transparent)}',
      '.hl-input:focus{border-color:var(--dsw-alias-label-secondary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-label-primary) 18%,transparent);outline:none}',
      '.hl-input input{min-width:0;width:100%;padding:0;border:0;outline:none;background:transparent;font-size:13px;line-height:1.4;color:var(--dsw-alias-label-primary)}',
      '.hl-invalid{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}',
      '.hl-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:2px}',
      '.hl-status{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);animation:hl-fade .18s ease}',
      '.hl-status[data-tone="success"]{color:var(--dsw-alias-state-success-primary)}',
      '.hl-status[data-tone="error"]{color:var(--dsw-alias-state-error-primary)}',
      '.hl-banner{display:flex;flex-direction:column;gap:6px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-2);padding:16px 18px}',
      '.hl-bannerTitle{font-size:14px;font-weight:600;line-height:20px;color:var(--dsw-alias-state-error-primary)}',
      '.hl-bannerBody{margin:0;font-size:13px;line-height:1.55;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;overflow-wrap:anywhere}',
      '.hl-bannerActions{display:flex;gap:8px;padding-top:2px}',
      '.hl-source{margin:0;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-tertiary)}',
      '.hl-loading{margin:0;font-size:13px;line-height:1.65;color:var(--dsw-alias-label-tertiary)}',
      '@keyframes hl-fade{from{opacity:0}to{opacity:1}}',
      '[' + NAV_ICON_MARKER + ']>svg:first-child,[' + NAV_ICON_MARKER + ']>span[aria-hidden="true"]:first-child{display:none!important}',
      '[' + NAV_ICON_MARKER + ']{position:relative}',
      '[' + NAV_ICON_MARKER + ']::before{content:"";display:inline-block;flex:none;width:16px;height:16px;background:currentColor;-webkit-mask:url("data:image/svg+xml,' + NAV_ICON_SVG + '") center / contain no-repeat;mask:url("data:image/svg+xml,' + NAV_ICON_SVG + '") center / contain no-repeat}',
    ].join('')

    const STYLE_TAG_ID = '@local/dsh-history-log/settings-section.css'

    function installStyles() {
      if (typeof document === 'undefined') return
      if (document.querySelector(`style[data-plugin-css="${STYLE_TAG_ID}"]`) !== null) return
      const tag = document.createElement('style')
      tag.dataset.plugin = '@local/dsh-history-log'
      tag.dataset.pluginCss = STYLE_TAG_ID
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    /* ------------------------------------------------------------- model */

    // 与 index.js 的 TIME_FORMAT_RE 等价（分隔符字符类包含 `/`）：HH、MM 必填，SS 可选。
    const TIME_FORMAT_RE = /^HH([:.\-_ \/]+)MM(?:([:.\-_ \/]+)SS)?$/i

    /** IANA 时区名是否可用：Intl 构造失败（RangeError）即无效，与后端判定一致。 */
    function isValidTimeZone(zone) {
      try {
        new Intl.DateTimeFormat(undefined, { timeZone: zone })
        return true
      } catch {
        return false
      }
    }

    // One row per editable setting. `path` is resolved inside the config
    // document the Host/channel returns, so the shape stays the plugin's
    // (`historiesInjection.*` is the nested section config; the rest is flat).
    const FIELDS = [
      {
        id: 'enabled',
        group: 'inject',
        path: ['historiesInjection', 'enabled'],
        kind: 'boolean',
        fallback: true,
        label: '启用自动注入',
        hint: '默认开启。每个用户轮次（turn）把最近的流水渲染成 <historylogs> 段，作为一条 user 消息注入到本轮请求的最新位置（宿主以 append 落盘，界面可见「上下文注入」）；上一份在同一个模型步骤内以空 developer 节点退休（replace 旧节点，不留旧内容、不占上下文）；同一轮输入未变时不重复注入；关闭开关或没有可渲染内容时不注入，但会把旧块退休清空；子代理不注入。',
      },
      {
        id: 'entries',
        group: 'inject',
        path: ['historiesInjection', 'entries'],
        kind: 'number',
        fallback: 10,
        min: 1,
        max: 200,
        label: '注入条数',
        hint: '至少展示多少条流水，1–200。',
      },
      {
        id: 'days',
        group: 'inject',
        path: ['historiesInjection', 'days'],
        kind: 'number',
        fallback: 7,
        min: 1,
        max: 90,
        label: '回看天数',
        hint: '最多往前回看多少天，1–90。',
      },
      {
        id: 'injectMaxChars',
        group: 'inject',
        path: ['historiesInjection', 'maxChars'],
        kind: 'number',
        fallback: 4000,
        min: 200,
        max: 20000,
        label: '注入字符上限',
        hint: '整段 <historylogs> 的字符上限，200–20000。',
      },
      {
        id: 'maxChars',
        group: 'read',
        path: ['maxChars'],
        kind: 'number',
        fallback: 100,
        min: 1,
        max: 4000,
        label: '单条显示上限',
        hint: 'history_read 每条显示前多少字（多出的写成 “…(剩余 n 字)”）；写入不截断，full:true 返回全文。',
      },
      {
        id: 'dir',
        group: 'read',
        path: ['dir'],
        kind: 'text',
        fallback: '.historylogs',
        wide: true,
        label: '流水目录',
        hint: '相对工作区的目录名，默认 .historylogs。',
      },
      {
        id: 'timeFormat',
        group: 'read',
        path: ['timeFormat'],
        kind: 'text',
        fallback: 'HH:MM:SS',
        // 与后端一致的格式校验；失败时用 invalidHint 这个 TEXT 键报错。
        pattern: TIME_FORMAT_RE,
        invalidHint: '时间格式无效（只支持 HH/MM/SS 三个占位，分隔符可用 : . - _ / 或空格）',
        label: '时间格式',
        hint: '每行行首的时间格式，例如 HH:MM:SS 或 HH:MM。',
      },
      {
        id: 'timezone',
        group: 'read',
        path: ['timezone'],
        kind: 'text',
        fallback: 'Asia/Shanghai',
        wide: true,
        // Intl 能否解析这个 IANA 时区名；失败时用 invalidHint 这个 TEXT 键报错。
        check: isValidTimeZone,
        invalidHint: '不是合法的 IANA 时区名（例如 Asia/Shanghai）',
        label: '时区',
        hint: 'IANA 时区名，例如 Asia/Shanghai；无效时回退系统时区。',
      },
      {
        id: 'guard',
        group: 'access',
        path: ['guard'],
        kind: 'boolean',
        fallback: true,
        label: '隐私守卫',
        hint: 'history_add 会拒绝疑似密码 / 密钥 / token / 身份证 / 卡号的摘要。',
      },
      {
        id: 'allowSubagents',
        group: 'access',
        path: ['allowSubagents'],
        kind: 'boolean',
        fallback: false,
        label: '允许子代理使用',
        hint: '默认关闭：子代理调用 history_add / history_read / history_list / history_search / history_status 都会失败（ESUBAGENT）；打开后恢复，子代理可正常读写流水。',
      },
      {
        id: 'searchLimit',
        group: 'search',
        path: ['search', 'limit'],
        kind: 'number',
        fallback: 20,
        min: 1,
        max: 200,
        label: '每次返回上限',
        hint: 'history_search 一次最多返回多少条结果。',
      },
      {
        id: 'searchDays',
        group: 'search',
        path: ['search', 'days'],
        kind: 'number',
        fallback: 30,
        min: 1,
        max: 3650,
        label: '最多回看天数',
        hint: '搜索默认往回扫多少天，更早的日期需要传 from。',
      },
      {
        id: 'searchMaxLines',
        group: 'search',
        path: ['search', 'maxLines'],
        kind: 'number',
        fallback: 200000,
        min: 1000,
        max: 2000000,
        label: '扫描行数上限',
        hint: '单次搜索最多扫多少行，超出会提前停止并提示。',
      },
    ]

    const GROUPS = [
      { id: 'inject', label: '自动历史注入' },
      { id: 'read', label: '流水读取' },
      { id: 'access', label: '安全与访问' },
      { id: 'search', label: '搜索' },
    ]

    const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

    const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

    function readPath(document, path) {
      let node = document
      for (const key of path) {
        if (!isPlainObject(node)) return undefined
        node = node[key]
      }
      return node
    }

    function writePath(document, path, value) {
      let node = document
      for (let index = 0; index < path.length - 1; index += 1) {
        const key = path[index]
        if (!isPlainObject(node[key])) node[key] = {}
        node = node[key]
      }
      node[path[path.length - 1]] = value
    }

    function flatten(document, prefix = [], out = []) {
      if (isPlainObject(document)) {
        for (const [key, value] of Object.entries(document)) flatten(value, [...prefix, key], out)
      } else if (typeof document !== 'string' && typeof document !== 'boolean' && typeof document !== 'number') {
        // Arrays, nulls and anything else the form never edits stay untouched.
      } else {
        out.push({ path: prefix, value: document })
      }
      return out
    }

    /** Field ops for one atomic Host mutation: only scalar leaves that changed. */
    function diffOps(previous, next) {
      const before = new Map(flatten(previous).map((leaf) => [leaf.path.join('\u0000'), leaf.value]))
      const ops = []
      for (const leaf of flatten(next)) {
        const key = leaf.path.join('\u0000')
        if (!before.has(key) || before.get(key) !== leaf.value) {
          ops.push({ op: 'set', path: leaf.path, value: leaf.value })
        }
      }
      return ops
    }

    function fieldValue(document, field) {
      const value = readPath(document, field.path)
      // 布尔项缺失时按 fallback 绘制，与 resetDefaults / allDefault 的口径一致。
      if (field.kind === 'boolean') return typeof value === 'boolean' ? value : field.fallback === true
      if (field.kind === 'number') {
        const number = Number(value)
        return Number.isFinite(number) ? Math.trunc(number) : field.fallback
      }
      return typeof value === 'string' ? value : String(value ?? field.fallback)
    }

    /** First local problem in the draft, or `null` when every row is sane. */
    function validateDraft(document, t) {
      for (const field of FIELDS) {
        const saved = readPath(document, field.path)
        // A document may lack a row the panel knows (form not migrated yet): the
        // panel paints the fallback there (see fieldValue), so validate the value
        // the user actually sees instead of rejecting an absent key.
        const value = saved === undefined ? field.fallback : saved
        if (field.kind === 'number') {
          const number = Number(value)
          if (!Number.isFinite(number) || !Number.isInteger(number) || number < field.min || number > field.max) {
            return `${t(field.label)}：${t('需要 {min}–{max} 的整数', { min: field.min, max: field.max })}`
          }
        } else if (field.kind === 'text') {
          if (typeof value !== 'string' || value.trim() === '') {
            return `${t(field.label)}：${t('这一项请填写内容')}`
          }
          // 与后端 readConfigPatch 一致：先 trim，再按字段自带的规则校验。
          const trimmed = value.trim()
          const patternOk = field.pattern === undefined || field.pattern.test(trimmed)
          const checkOk = typeof field.check !== 'function' || field.check(trimmed) === true
          if (!patternOk || !checkOk) return `${t(field.label)}：${t(field.invalidHint)}`
        }
      }
      return null
    }

    /* --------------------------------------------------------- transports */

    function messageOf(error) {
      if (error instanceof Error && error.message) return error.message
      const text = String(error ?? '').trim()
      return text || 'unknown error'
    }

    function unwrapDocument(json) {
      if (json === null || json === undefined) return null
      if (!isPlainObject(json)) throw new Error('响应不是 JSON 对象')
      if (json.ok === false) throw new Error(errorTextOf(json, 200))
      for (const key of ['settings', 'value', 'config', 'data']) {
        if (isPlainObject(json[key])) return json[key]
      }
      return json
    }

    function errorTextOf(json, status) {
      if (isPlainObject(json)) {
        for (const key of ['error', 'message', 'detail', 'reason']) {
          const value = json[key]
          if (typeof value === 'string' && value.trim() !== '') return value.trim()
          if (isPlainObject(value) && typeof value.message === 'string' && value.message.trim() !== '') {
            return value.message.trim()
          }
        }
      }
      return `HTTP ${status}`
    }

    async function parseBody(response) {
      const text = await response.text()
      if (text.trim() === '') return null
      try {
        return JSON.parse(text)
      } catch {
        throw new Error(`返回的不是 JSON（HTTP ${response.status}）`)
      }
    }

    async function request(method, body) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = controller === null ? null : setTimeout(() => controller.abort(), 10000)
      try {
        const response = await fetch(API_PATH, {
          method,
          credentials: 'same-origin',
          cache: 'no-store',
          headers: body === undefined
            ? { accept: 'application/json' }
            : { accept: 'application/json', 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller === null ? undefined : controller.signal,
        })
        const json = await parseBody(response)
        if (!response.ok) throw new Error(errorTextOf(json, response.status))
        return json
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') throw new Error('请求超时')
        throw error
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
    }

    async function httpRead() {
      const json = await request('GET')
      const document = unwrapDocument(json)
      if (!isPlainObject(document)) throw new Error('配置端点没有返回对象')
      return document
    }

    async function httpWrite(document) {
      const json = await request('POST', document)
      const written = unwrapDocument(json)
      if (isPlainObject(written)) return written
      // 204 / empty body: read the Host's own normalized answer back.
      const replayed = await httpRead()
      return replayed
    }

    /* --------------------------------------------------------- component */

    const IDLE_SNAPSHOT = Object.freeze({
      status: 'unavailable',
      value: undefined,
      writable: false,
      revision: undefined,
    })
    const IDLE_SOURCE = { getSnapshot: () => IDLE_SNAPSHOT, subscribe: () => () => {} }

    /** Stand-in for the injected `useNative` hook when no form exists. */
    function useIdle(selector) {
      const [snapshot] = React.useState(IDLE_SNAPSHOT)
      return selector(snapshot)
    }

    const INITIAL = Object.freeze({
      phase: 'loading',
      draft: null,
      saved: null,
      source: null,
      error: null,
      notice: null,
      busy: false,
    })

    /** First paint: show an already decodable Host document straight away
     *  instead of flashing a spinner; everything else starts as `loading`. */
    function initialState(form) {
      let snapshot = null
      try {
        snapshot = form === null ? null : form.getSnapshot()
      } catch {
        snapshot = null
      }
      if (snapshot !== null && snapshot.status === 'ready' && isPlainObject(snapshot.value)) {
        const document = clone(snapshot.value)
        return {
          phase: 'ready',
          draft: document,
          saved: clone(document),
          source: 'native',
          error: null,
          notice: null,
          busy: false,
        }
      }
      return INITIAL
    }

    function statusText(snapshot, t) {
      const status = snapshot?.status ?? 'unavailable'
      if (status === 'unavailable') return t('尚未就绪（{status}）', { status: 'unavailable' })
      if (status === 'ready') return status
      return t('尚未就绪（{status}）', { status })
    }

    /** The always-visible failure banner: a read failure and a write failure
     *  get different titles, and the Host/transport text is never dropped. */
    function bannerFor(state, t) {
      const error = state.error
      if (typeof error !== 'string' || error === '') return null
      return {
        title: state.phase === 'error' ? t('加载失败') : t('保存失败'),
        body: error,
      }
    }

    /** 保存成功后的回填：请求发起后草稿若已被用户继续编辑，就只更新 saved/notice，
     *  草稿保持用户输入、交给下一轮防抖继续保存，不覆盖请求飞行期间的改动。 */
    function mergeSavedDocument(previous, document, requestSnapshot, source, notice) {
      const draftUntouched = JSON.stringify(previous.draft) === requestSnapshot
      return {
        ...previous,
        phase: 'ready',
        draft: draftUntouched ? clone(document) : previous.draft,
        saved: clone(document),
        source,
        error: null,
        notice,
        busy: false,
      }
    }

    function FieldRow(props) {
      const { field, value, disabled, t, onCommit, resetEpoch } = props
      const wide = field.wide === true
      const controlClass = wide ? 'hl-controlWide' : 'hl-control'
      const label = t(field.label)
      const hint = t(field.hint)

      if (field.kind === 'boolean') {
        return h(
          'div',
          { className: 'hl-row hl-rowToggle' },
          h('div', { className: 'hl-rowText' }, h('div', { className: 'hl-label' }, label), h('div', { className: 'hl-hint' }, hint)),
          h(
            'div',
            { className: 'hl-control hl-controlEnd' },
            h(Switch, { checked: value === true, label, disabled, onChange: (next) => onCommit(next) }),
          ),
        )
      }

      if (field.kind === 'number') {
        return h(NumberRow, { field, value, disabled, t, onCommit, label, hint, controlClass, resetEpoch })
      }

      const control = h(Input, {
        className: 'hl-input',
        value,
        disabled,
        'aria-label': label,
        spellCheck: false,
        onChange: (event) => onCommit(event.target.value),
      })

      return h(
        'div',
        { className: 'hl-row' },
        h('div', { className: 'hl-rowText' }, h('div', { className: 'hl-label' }, label), h('div', { className: 'hl-hint' }, hint)),
        h('div', { className: controlClass }, control),
      )
    }

    /** NumberRow 何时把显示文本刷回值：值变了，或「恢复默认」把重置代次推高了。 */
    function shouldSyncNumberText(last, value, resetEpoch) {
      return last.value !== value || last.resetEpoch !== resetEpoch
    }

    function NumberRow({ field, value, disabled, t, onCommit, label, hint, controlClass, resetEpoch }) {
      const [text, setText] = React.useState(() => String(value))
      // 记住上次同步的（值，重置代次）：恢复默认时值可能没变，也要把非法输入刷回默认值。
      const last = React.useRef({ value, resetEpoch })
      React.useEffect(() => {
        if (!shouldSyncNumberText(last.current, value, resetEpoch)) return
        last.current = { value, resetEpoch }
        setText(String(value))
      }, [value, resetEpoch])

      const parse = (raw) => {
        const trimmed = String(raw).trim()
        if (trimmed === '') return { ok: false }
        const number = Number(trimmed)
        if (!Number.isFinite(number) || !Number.isInteger(number)) return { ok: false }
        if (number < field.min || number > field.max) return { ok: false }
        return { ok: true, value: number }
      }
      const parsed = parse(text)

      return h(
        'div',
        { className: 'hl-row' },
        h('div', { className: 'hl-rowText' }, h('div', { className: 'hl-label' }, label), h('div', { className: 'hl-hint' }, hint)),
        h(
          'div',
          { className: controlClass },
          h(Input, {
            className: 'hl-input',
            value: text,
            disabled,
            inputMode: 'numeric',
            'aria-label': label,
            'aria-invalid': parsed.ok ? undefined : 'true',
            onChange: (event) => {
              const raw = event.target.value
              setText(raw)
              const next = parse(raw)
              if (next.ok) onCommit(next.value)
            },
            onBlur: () => {
              if (!parse(text).ok) setText(String(value))
            },
          }),
          parsed.ok ? null : h('div', { className: 'hl-invalid' }, t('需要 {min}–{max} 的整数', { min: field.min, max: field.max })),
        ),
      )
    }

    function HistoryLogSection(props) {
      // `t` arrives from the Host locale seat when the section declares a
      // locale namespace; the fallback keeps the section usable without it.
      const t = typeof props.t === 'function' ? props.t : makeTranslator(null)
      const useNative = typeof props.useNative === 'function' ? props.useNative : useIdle
      const nativeSnapshot = useNative(identity)

      const propsRef = React.useRef(props)
      propsRef.current = props

      const nativeForm = () => {
        const resolver = propsRef.current.resolveForm
        if (typeof resolver === 'function') {
          try {
            const resolved = resolver()
            if (resolved !== null && resolved !== undefined) return resolved
          } catch {
            /* fall through to the captured form */
          }
        }
        return propsRef.current.form ?? null
      }

      const [state, setState] = React.useState(() => initialState(nativeForm()))
      // 恢复默认的代次：递增即驱动 NumberRow 刷新显示文本（值没变也要刷）。
      const [resetEpoch, setResetEpoch] = React.useState(0)
      const alive = React.useRef(true)
      const autoRetried = React.useRef(false)
      /** 最近一次已尝试保存的草稿快照：同一个值不自动重试，用户改动或恢复默认后清空。 */
      const lastTried = React.useRef(null)

      /** Commit a state transition, unless the section unmounted meanwhile. */
      const settle = (produce) => {
        if (!alive.current) return
        setState(produce)
      }

      const load = async () => {
        setState((previous) => ({ ...previous, phase: 'loading', error: null, busy: true }))
        const failures = []
        const form = nativeForm()
        const snapshot = form === null ? null : form.getSnapshot()
        if (snapshot !== null && snapshot.status === 'ready' && isPlainObject(snapshot.value)) {
          const document = clone(snapshot.value)
          settle(() => ({
            phase: 'ready',
            draft: document,
            saved: clone(document),
            source: 'native',
            error: null,
            notice: null,
            busy: false,
          }))
          return
        }
        if (snapshot !== null) failures.push(`${t('宿主设置服务')}：${statusText(snapshot, t)}`)
        else failures.push(t('未安装 configForms 服务'))
        try {
          const document = await httpRead()
          settle(() => ({
            phase: 'ready',
            draft: clone(document),
            saved: clone(document),
            source: 'http',
            error: null,
            notice: null,
            busy: false,
          }))
        } catch (error) {
          failures.push(`${t('插件配置端点')} ${API_PATH}：${messageOf(error)}`)
          settle(() => ({
            phase: 'error',
            draft: null,
            saved: null,
            source: null,
            error: failures.join('\n'),
            notice: null,
            busy: false,
          }))
        }
      }

      // First mount reads the Host's current document.
      React.useEffect(() => {
        alive.current = true
        load()
        return () => { alive.current = false }
      }, [])

      // A settings registration can appear after boot; retry once when the
      // native form becomes decodable instead of leaving a stale error.
      React.useEffect(() => {
        if (autoRetried.current) return
        if (state.phase !== 'error') return
        if (nativeSnapshot.status !== 'ready') return
        autoRetried.current = true
        load()
      }, [nativeSnapshot.status, state.phase])

      React.useEffect(() => {
        if (state.notice === null) return undefined
        const timer = setTimeout(() => {
          setState((previous) => (previous.notice === state.notice ? { ...previous, notice: null } : previous))
        }, 4000)
        return () => clearTimeout(timer)
      }, [state.notice])

      const setField = (field, value) => {
        // 用户改动即视为一次新的尝试：失败过的同一个值也要能再次保存。
        lastTried.current = null
        setState((previous) => {
          if (!isPlainObject(previous.draft)) return previous
          const draft = clone(previous.draft)
          writePath(draft, field.path, value)
          return { ...previous, draft, error: null, notice: null }
        })
      }

      const save = async () => {
        const current = state
        if (!isPlainObject(current.draft) || current.busy) return
        const problem = validateDraft(current.draft, t)
        if (problem !== null) {
          setState((previous) => ({ ...previous, error: problem, notice: null }))
          return
        }
        // 请求期间用户仍可继续输入：记下发起时的草稿快照，回填时据此判断要不要覆盖 draft。
        const requestSnapshot = JSON.stringify(current.draft)
        setState((previous) => ({ ...previous, busy: true, error: null, notice: null }))
        try {
          let document
          let source = current.source
          if (current.source === 'native') {
            const form = nativeForm()
            if (form === null) throw new Error(t('未安装 configForms 服务'))
            const ops = diffOps(current.saved ?? {}, current.draft)
            if (ops.length > 0) {
              const accepted = await form.mutate(ops)
              if (accepted !== true) throw new Error(t('宿主拒绝了这次写入（字段可能不可同步，或设置文档在别处被改动过）。'))
            }
            const snapshot = form.getSnapshot()
            document = snapshot.status === 'ready' && isPlainObject(snapshot.value) ? clone(snapshot.value) : clone(current.draft)
            source = 'native'
          } else {
            document = await httpWrite(current.draft)
            source = 'http'
          }
          const allDefault = FIELDS.every((field) => JSON.stringify(readPath(document, field.path)) === JSON.stringify(field.fallback))
          // 请求期间的新输入优先：只更新 saved/notice，草稿留给下一轮防抖继续保存。
          settle((previous) => mergeSavedDocument(previous, document, requestSnapshot, source, t(allDefault ? '已恢复默认' : '已保存')))
        } catch (error) {
          settle((previous) => ({
            ...previous,
            busy: false,
            error: `${t('保存失败')}：${messageOf(error)}`,
            notice: null,
          }))
        }
      }

      /** 恢复默认：只重置面板暴露的字段，面板之外的项保持原值。 */
      const resetDefaults = () => {
        // 恢复默认也是一次新尝试；代次加一让 NumberRow 把非法输入文本刷回默认值。
        lastTried.current = null
        setResetEpoch((epoch) => epoch + 1)
        setState((previous) => {
          if (!isPlainObject(previous.draft)) return previous
          const draft = clone(previous.draft)
          for (const field of FIELDS) writePath(draft, field.path, field.fallback)
          return { ...previous, draft, error: null, notice: t('已恢复默认') }
        })
      }

      const dirty = state.phase === 'ready'
        && isPlainObject(state.draft)
        && JSON.stringify(state.draft) !== JSON.stringify(state.saved)

      /** 改动即保存：停下输入 500ms 就写入 Profile。写失败不自动重试，
       *  等下一次改动再试，避免在同一个错误上反复打端点。 */
      React.useEffect(() => {
        if (!dirty || state.busy) return undefined
        const snapshot = JSON.stringify(state.draft)
        if (snapshot === lastTried.current) return undefined
        const timer = setTimeout(() => {
          lastTried.current = snapshot
          save()
        }, 500)
        return () => clearTimeout(timer)
      }, [state.draft, state.busy, dirty])

      const sourceLabel = state.source === 'native' ? t('宿主设置服务') : state.source === 'http' ? `${t('插件配置端点')} ${API_PATH}` : ''

      const children = [
        h('h2', { className: 'hl-heading', key: 'heading' }, t('历史日志')),
        h('p', { className: 'hl-intro', key: 'intro' }, t('把 .historylogs 流水注入到本轮请求的最新位置，并控制 history_read 的读取范围。')),
      ]

      if (state.error !== null) {
        const banner = bannerFor(state, t)
        children.push(
          h(
            'div',
            { className: 'hl-banner', key: 'error', role: 'alert' },
            h('div', { className: 'hl-bannerTitle' }, banner.title),
            h('p', { className: 'hl-bannerBody' }, banner.body),
            h(
              'div',
              { className: 'hl-bannerActions' },
              h(Button, { variant: 'outline', size: 'sm', onClick: () => { load() } }, t('重试')),
            ),
          ),
        )
      }

      if (state.phase === 'loading') {
        children.push(h('p', { className: 'hl-loading', key: 'loading' }, t('加载中…')))
      } else if (state.phase === 'ready' && isPlainObject(state.draft)) {
        const document = state.draft
        for (const group of GROUPS) {
          const rows = FIELDS.filter((field) => field.group === group.id)
          if (rows.length === 0) continue
          children.push(
            h(
              'section',
              { className: 'hl-card', key: `group-${group.id}` },
              h('div', { className: 'hl-cardHeader' }, h('h3', { className: 'hl-cardTitle' }, t(group.label))),
              ...rows.map((field) => h(FieldRow, {
                key: field.id,
                field,
                value: fieldValue(document, field),
                t,
                onCommit: (next) => setField(field, next),
                resetEpoch,
              })),
            ),
          )
        }
        children.push(
          h(
            'div',
            { className: 'hl-actions', key: 'actions' },
            h(Button, { variant: 'outline', size: 'md', disabled: state.busy, onClick: () => { resetDefaults() } }, t('恢复默认')),
            h(
              'span',
              {
                className: 'hl-status',
                'data-tone': state.notice !== null ? 'success' : undefined,
              },
              state.busy ? t('保存中…') : (state.notice ?? ''),
            ),
          ),
          h(
            'p',
            { className: 'hl-source', key: 'source' },
            `${t('配置来源：{source}', { source: sourceLabel })} · ${t('这一段是插件设置，改动会即时写入 Profile，无需手动保存。')}`,
          ),
        )
      }

      return h('div', { className: 'hl-section' }, ...children)
    }

    /* ------------------------------------------------------------- apply */

    /** Mark the settings-nav row whose label is ours so the CSS mask can draw the icon. */
    function installNavIcon() {
      if (typeof document === 'undefined' || document === null) return () => {}
      let disposed = false
      let frame = 0
      let observer = null
      const sync = () => {
        frame = 0
        if (disposed) return
        if (typeof document.querySelectorAll !== 'function') return
        const dialogs = document.querySelectorAll('[role="dialog"]')
        if (!dialogs || dialogs.length === 0) return
        for (const dialog of dialogs) {
          if (dialog === null || dialog === undefined || typeof dialog.querySelectorAll !== 'function') continue
          const buttons = dialog.querySelectorAll('nav button')
          if (!buttons) continue
          for (const button of buttons) {
            if (button === null || button === undefined) continue
            const text = typeof button.textContent === 'string' ? button.textContent.trim() : ''
            const mine = NAV_ICON_LABELS.includes(text)
            const marked = typeof button.hasAttribute === 'function' && button.hasAttribute(NAV_ICON_MARKER)
            if (mine && !marked && typeof button.setAttribute === 'function') button.setAttribute(NAV_ICON_MARKER, '')
            else if (!mine && marked && typeof button.removeAttribute === 'function') button.removeAttribute(NAV_ICON_MARKER)
          }
        }
      }
      const schedule = () => {
        if (disposed || frame !== 0) return
        if (typeof requestAnimationFrame === 'function') {
          frame = requestAnimationFrame(() => { frame = 0; sync() })
        } else {
          sync()
        }
      }
      sync()
      if (typeof MutationObserver === 'function' && typeof document.body === 'object' && document.body !== null) {
        try {
          observer = new MutationObserver(schedule)
          observer.observe(document.body, { childList: true, subtree: true, characterData: true })
        } catch {
          observer = null
        }
      }
      return () => {
        disposed = true
        if (frame !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
        frame = 0
        if (observer !== null && typeof observer.disconnect === 'function') observer.disconnect()
        observer = null
        if (typeof document.querySelectorAll === 'function') {
          const marked = document.querySelectorAll('[' + NAV_ICON_MARKER + ']')
          if (marked) {
            for (const element of marked) {
              if (element !== null && element !== undefined && typeof element.removeAttribute === 'function') element.removeAttribute(NAV_ICON_MARKER)
            }
          }
        }
      }
    }

    const inject = ['slots']

    function pickForm(forms) {
      const names = []
      try {
        const mirror = typeof forms.describe === 'function' ? forms.describe() : null
        const snapshot = mirror !== null && typeof mirror.getSnapshot === 'function' ? mirror.getSnapshot() : null
        const view = snapshot !== null && isPlainObject(snapshot.view) ? snapshot.view : null
        const served = view !== null && Array.isArray(view.namespaces) ? view.namespaces : []
        for (const entry of served) {
          const ns = isPlainObject(entry) ? entry.ns : undefined
          if (typeof ns === 'string' && /history/i.test(ns) && !names.includes(ns)) names.push(ns)
        }
      } catch {
        /* a mirror that is not readable yet just means "native not served" */
      }
      for (const ns of FORM_NAMESPACES) if (!names.includes(ns)) names.push(ns)
      for (const ns of names) {
        try {
          const form = forms.get(ns)
          if (form !== null && form !== undefined && typeof form.getSnapshot === 'function' && form.getSnapshot().status === 'ready') {
            return form
          }
        } catch {
          /* an unknown namespace stays unavailable: try the next candidate */
        }
      }
      return null
    }

    function apply(ctx) {
      installStyles()
      ctx.effect(() => installNavIcon(), 'history-log settings: nav icon')
      const localeFace = ctx.get('locale') ?? null
      const standalone = makeTranslator(localeFace)

      if (localeFace !== null && typeof localeFace.register === 'function') {
        ctx.effect(() => localeFace.register(LOCALE_NS, { zh: ZH, en: EN }), 'history-log settings: locale')
      }

      const forms = ctx.get('configForms') ?? null
      const formsUsable = forms !== null && typeof forms.get === 'function'
      const initialForm = formsUsable ? pickForm(forms) : null
      const resolveForm = () => (formsUsable ? pickForm(forms) : null)

      const t = localeFace !== null && typeof localeFace.bind === 'function' ? localeFace.bind(LOCALE_NS) : standalone

      const face = () => ({
        form: initialForm,
        resolveForm,
        hooks: { native: initialForm ?? IDLE_SOURCE },
      })

      const options = {
        name: 'settings.section',
        id: SECTION_ID,
        order: SECTION_ORDER,
        label: () => t('历史日志'),
        inject: face,
      }
      // A locale seat only exists when the locale plugin is composed; declaring
      // the namespace without a face installed makes the renderer throw.
      if (localeFace !== null && typeof localeFace.bind === 'function') options.locale = LOCALE_NS

      ctx.slots.inject('settings.section', () => ctx.slots.register(options, HistoryLogSection))
    }

    exports.apply = apply
    exports.inject = inject
    // Pure helpers + the component, for `node` smoke tests of this bundle
    // (the browser never reads this). Frozen: a test cannot reshape the UI.
    exports.__test = Object.freeze({
      FIELDS,
      GROUPS,
      TEXT,
      installNavIcon,
      NAV_ICON_MARKER,
      NAV_ICON_LABELS,
      Section: HistoryLogSection,
      fieldValue,
      validateDraft,
      mergeSavedDocument,
      isValidTimeZone,
      shouldSyncNumberText,
      TIME_FORMAT_RE,
      bannerFor,
      request,
      httpRead,
      httpWrite,
      diffOps,
      writePath,
      readPath,
      format,
      makeTranslator,
      detectLocale,
      initialState,
    })
    return module.exports
  },
})
