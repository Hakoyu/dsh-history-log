// Resolve the Host-side modules a client probe needs (React, react-dom/server).
//
// The probes used to hard-code the DSH Desktop app directory, which disappears
// whenever the desktop build is replaced (e.g. DSH Desktop -> DSH NEXT, whose
// node_modules only exist inside app.asar and cannot be required by plain Node).
// This helper probes the known places in a fixed order and never throws: a miss
// is reported as `reason`, so the caller can print
//   SKIP <probe>: react/react-dom unavailable (<reason>)
// and exit 0 instead of pretending to pass.
//
// Search order:
//   1. $DSH_APP_NODE_MODULES                         (explicit override)
//   2. <plugin>/../.tools/react-harness/node_modules (repo-local harness)
//   3. %LOCALAPPDATA%/Programs/DSH Desktop/resources/app/node_modules
//      (older DSH Desktop layout; kept last so an old install still works)
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Plugin root: the directory that holds client.js / index.js / test/. */
export const PLUGIN_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

/** The older DSH Desktop app node_modules (absent on newer installs). */
export const LEGACY_APP_NODE_MODULES = (() => {
  const localAppData = String(process.env.LOCALAPPDATA ?? '').trim()
  if (!localAppData) return ''
  return join(localAppData, 'Programs', 'DSH Desktop', 'resources', 'app', 'node_modules')
})()

/** Every directory the loader may probe, in order, without duplicates. */
export function candidateAppDirs() {
  const dirs = []
  const fromEnv = String(process.env.DSH_APP_NODE_MODULES ?? '').trim()
  if (fromEnv) dirs.push(fromEnv)
  dirs.push(resolve(PLUGIN_ROOT, '..', '.tools', 'react-harness', 'node_modules'))
  // 空串表示本机没有旧安装：不要探测一个不存在的相对路径。
  if (LEGACY_APP_NODE_MODULES) dirs.push(LEGACY_APP_NODE_MODULES)
  return [...new Set(dirs)]
}

/**
 * Load React + react-dom/server from the first working candidate.
 * @returns {{ appRequire: NodeRequire, React: object, renderToString: Function, origin: string }}
 *          on success, or `{ reason: string }` when every candidate failed.
 */
export function loadAppModules() {
  const tried = []
  for (const dir of candidateAppDirs()) {
    try {
      const appRequire = createRequire(join(dir, 'index.js'))
      const React = appRequire('react')
      const server = appRequire('react-dom/server')
      if (typeof React?.createElement !== 'function') throw new Error('react has no createElement')
      if (typeof server?.renderToString !== 'function') throw new Error('react-dom/server has no renderToString')
      return { appRequire, React, renderToString: server.renderToString, origin: dir }
    } catch (error) {
      // One line per candidate: the SKIP banner must stay readable.
      tried.push(dir + ': ' + String(error?.message ?? error).split('\n')[0])
    }
  }
  return { reason: tried.join(' | ') }
}

/**
 * Resolve one more Host package (e.g. @deepseek-ai/dsh-client-ui-slots) from
 * the app node_modules that served React. Returns the package path or null.
 */
export function resolveAppModule(app, specifier) {
  try {
    return app.appRequire.resolve(specifier)
  } catch {
    return null
  }
}
