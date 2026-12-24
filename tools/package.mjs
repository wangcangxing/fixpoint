#!/usr/bin/env node
/**
 * Stage a self-contained copy of 8051 Studio for packaging.
 *
 * Why staging is needed at all: `server.mjs` imports the shared engine modules as
 * `../keil-*.mjs`, which live ONE LEVEL ABOVE the app folder. A packager only
 * bundles the app folder, so a naive package would start and immediately die with
 * ERR_MODULE_NOT_FOUND. The staging step flattens those modules in and rewrites
 * the import specifiers in the COPY — the working dev layout is never touched.
 *
 * Usage: node tools/package.mjs
 */
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const appDir = join(root, 'keil-ide')
const stage = join(root, 'build', 'app')

const ENGINES = [
  'keil-core.mjs',
  'keil-devices.mjs',
  'keil-symbols.mjs',
  'keil-completion.mjs',
  // FIM 协议协商（端点/请求体/解析）。漏了它，打包版 server.mjs 会在 import
  // 时抛 ERR_MODULE_NOT_FOUND——上一个成员 keil-flash.mjs 正是这样炸的。
  'keil-fim.mjs',
  'keil-chat-history.mjs',
  'keil-settings-store.mjs',
  'keil-agent.mjs',
  'keil-completion-context.mjs',
  'keil-skills.mjs',
  'keil-skill-inject.mjs',
  'keil-flash.mjs',
  'keil-universal-flasher.mjs',
  'keil-pipeline.mjs',
  'keil-firmware-verify.mjs',
  'keil-symbol-locate.mjs',
  'keil-serial-capture.mjs',
  'keil-netlist-analyze.mjs',
  'keil-pipeline-history.mjs',
  'keil-pipeline-loop.mjs',
  'keil-memory-map.mjs',
  'keil-sfr-lint.mjs',
  'keil-sfr-lookup.mjs',
  'keil-timer-calc.mjs',
  'keil-tokens.mjs',
  'keil-skill-install.mjs',
  'keil-project.mjs',
  'keil-plugin-host.mjs',
  'keil-builtin-plugins.mjs',
  'keil-license.mjs',
  'keil-uvsc.mjs',
  'keil-serial-monitor.mjs',
  'keil-workspace-tools.mjs',
  'keil-credentials.mjs',
  'keil-discovery-index.mjs',
  'keil-completion-ignore.mjs',
  'keil-compiler.mjs',
  'keil-sdcc.mjs',
  'keil-fp51.mjs',
  'keil-vboard.mjs',
  'keil-schematic.mjs',
  'keil-logger.mjs',
  'keil-netnode-bridge.mjs',
  'keil-updater.mjs',
  'keil-search.mjs',
  'keil-project-ops.mjs',
  'keil-proteus.mjs',
  'keil-proteus-bridge.mjs',
]

await rm(stage, { recursive: true, force: true })
await mkdir(stage, { recursive: true })

for (const entry of ['electron-main.mjs', 'external-url.mjs', 'server.mjs', 'routes', 'public', 'skills', 'prompts.json']) {
  await cp(join(appDir, entry), join(stage, entry), { recursive: true })
}
for (const name of ENGINES) {
  await cp(join(root, name), join(stage, name))
}

const devicesSource = join(root, 'devices')
let copiedDevices = false
if (await stat(devicesSource).catch(() => null)) {
  await cp(devicesSource, join(stage, 'devices'), { recursive: true })
  copiedDevices = true
}

const fp51Source = join(root, 'fp51')
let copiedFp51 = false
if (await stat(fp51Source).catch(() => null)) {
  await cp(fp51Source, join(stage, 'fp51'), { recursive: true })
  copiedFp51 = true
}

const uvscMcpSource = join(root, 'vendor', 'keil-uvsc-mcp', 'bin', 'KeilUvscMcp.exe')
let copiedUvscMcp = false
if ((await stat(uvscMcpSource).catch(() => null))?.isFile()) {
  await mkdir(join(stage, 'bin'), { recursive: true })
  await cp(uvscMcpSource, join(stage, 'bin', 'KeilUvscMcp.exe'))
  copiedUvscMcp = true
}

// Rewrite `../keil-x.mjs` → `./keil-x.mjs` in the staged copy only.
const serverPath = join(stage, 'server.mjs')
const before = await readFile(serverPath, 'utf8')
const after = before.replace(/from '\.\.\/(keil-[\w-]+\.mjs)'/g, "from './$1'")
const rewrites = (before.match(/from '\.\.\/keil-[\w-]+\.mjs'/g) ?? []).length
await writeFile(serverPath, after, 'utf8')
if (rewrites === 0) {
  console.error('no ../keil-*.mjs imports were rewritten — check the import style')
  process.exit(1)
}

// Rewrite `../../keil-x.mjs` → `../keil-x.mjs` inside staged `routes/`.
const stagedRoutesDir = join(stage, 'routes')
for (const file of await readdir(stagedRoutesDir)) {
  if (!file.endsWith('.mjs')) continue
  const routePath = join(stagedRoutesDir, file)
  const routesBefore = await readFile(routePath, 'utf8')
  const routesAfter = routesBefore.replace(/from '\.\.\/\.\.\/(keil-[\w-]+\.mjs)'/g, "from '../$1'")
  if (routesAfter !== routesBefore) await writeFile(routePath, routesAfter, 'utf8')
}

// Monaco is served from node_modules at runtime, so only `min` needs to travel.
const monacoSource = join(appDir, 'node_modules', 'monaco-editor', 'min')
if (!(await stat(monacoSource).catch(() => null))) {
  console.error(`missing ${monacoSource}`)
  process.exit(1)
}
await mkdir(join(stage, 'node_modules', 'monaco-editor'), { recursive: true })
await cp(monacoSource, join(stage, 'node_modules', 'monaco-editor', 'min'), { recursive: true })

// The manifest the packager reads: no scripts, no devDependencies.
const pkg = JSON.parse(await readFile(join(appDir, 'package.json'), 'utf8'))
delete pkg.scripts
delete pkg.devDependencies
delete pkg.private
pkg.main = 'electron-main.mjs'
await writeFile(join(stage, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')

console.log(
  JSON.stringify(
    {
      stage,
      rewroteImports: rewrites,
      engines: ENGINES.length,
      copiedDevices,
      copiedFp51,
      copiedUvscMcp,
      productName: pkg.productName ?? pkg.name,
    },
    null,
    2,
  ),
)
