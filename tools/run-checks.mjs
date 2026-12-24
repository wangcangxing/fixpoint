#!/usr/bin/env node
/**
 * 分层检查入口 —— 一条命令跑完「不需要 Keil 工具链、不需要 Electron」的所有回归。
 *
 *   node tools/run-checks.mjs               # 三层全跑
 *   node tools/run-checks.mjs --only=syntax # 只跑语法层（syntax|unit|static）
 *
 * 层级：
 *   1. 语法层    所有项目自有 .mjs 过一遍 node --check        失败 => 整体失败
 *   2. 单元层    keil-ide/verify/*-unit.mjs 纯 Node 断言脚本  失败 => 整体失败
 *   3. 静态约定层 index.html 的 loader/script/CSP、redactSettings、div 平衡
 *                只报 warning，不阻断（这些是历史坑点的哨兵，不是编译验证）
 *
 * 零依赖、只用 Node 标准库。真实编译验证需要本机 Keil（uv4.exe），不在本脚本范围。
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 遍历时整体跳过的目录名（历史产物、第三方代码、Keil 中间文件）。 */
const SKIP_DIR_NAMES = new Set([
  'node_modules',
  'build',
  'vendor',
  'Objects',
  'Listings',
  '.git',
  '.backups',
  'dist',
])

const UNIT_TIMEOUT_MS = 60_000
const CHECK_TIMEOUT_MS = 30_000

// ---------------------------------------------------------------- 输出工具

const results = { passed: 0, failed: 0, warnings: 0 }

const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/')

function pass(msg, note) {
  results.passed += 1
  console.log(`  ✓ ${msg}${note ? `  —  ${note}` : ''}`)
}

function fail(msg, note) {
  results.failed += 1
  console.log(`  ✗ ${msg}`)
  if (note) console.log(indent(note, '      '))
}

function warn(msg, note) {
  results.warnings += 1
  console.log(`  ⚠ ${msg}${note ? `  —  ${note}` : ''}`)
}

const indent = (text, pad) =>
  String(text)
    .split(/\r?\n/)
    .map((line) => pad + line)
    .join('\n')

const group = (title) => console.log(`\n${title}`)

// ---------------------------------------------------------------- 文件遍历

/**
 * 递归收集 dir 下的 .mjs 文件；跳过 SKIP_DIR_NAMES。
 * @param {string} dir
 * @param {{recursive?: boolean}} [opts]
 * @returns {string[]} 绝对路径
 */
function collectMjs(dir, { recursive = true } = {}) {
  const out = []
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!recursive) continue
      if (SKIP_DIR_NAMES.has(entry.name)) continue
      out.push(...collectMjs(full, { recursive }))
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      out.push(full)
    }
  }
  return out
}

// ---------------------------------------------------------------- 第 1 层：语法

function runSyntaxLayer() {
  group('语法层  node --check（项目自有 .mjs）')

  const files = [
    ...collectMjs(ROOT, { recursive: false }), // 根目录 *.mjs
    ...collectMjs(path.join(ROOT, 'fp51')),
    ...collectMjs(path.join(ROOT, 'tools')),
    ...collectMjs(path.join(ROOT, 'keil-ide')),
  ]

  if (files.length === 0) {
    warn('未发现任何 .mjs 文件', '扫描范围：./*.mjs、tools/**、keil-ide/**')
    return
  }

  const broken = []
  for (const file of files) {
    const res = spawnSync(process.execPath, ['--check', file], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: CHECK_TIMEOUT_MS,
    })
    if (res.error?.code === 'ETIMEDOUT') {
      broken.push([file, `node --check 超时（>${CHECK_TIMEOUT_MS}ms）`])
    } else if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || res.error?.message || '').trim()
      broken.push([file, detail || `退出码 ${res.status}`])
    }
  }

  if (broken.length === 0) {
    pass(`${files.length} 个 .mjs 全部通过`, '跳过 node_modules/build/vendor/demo 产物目录')
    return
  }
  pass(`${files.length - broken.length}/${files.length} 个 .mjs 通过`)
  for (const [file, detail] of broken) fail(`${rel(file)} 语法错误`, detail)
}

// ---------------------------------------------------------------- 第 2 层：单元

function runUnitLayer() {
  group('单元层  keil-ide/verify/*-unit.mjs（纯 Node 断言，无需 Electron/Keil）')

  const verifyDir = path.join(ROOT, 'keil-ide', 'verify')
  let scripts = []
  try {
    scripts = fs
      .readdirSync(verifyDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('-unit.mjs'))
      .map((e) => path.join(verifyDir, e.name))
      .sort()
  } catch {
    scripts = []
  }

  if (scripts.length === 0) {
    warn('未发现单元脚本', `扫描 ${rel(verifyDir)}/*-unit.mjs 为空——这是合法状态，不算失败`)
    return
  }

  for (const script of scripts) {
    const started = Date.now()
    const res = spawnSync(process.execPath, [script], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: UNIT_TIMEOUT_MS,
      env: { ...process.env, NO_COLOR: '1' },
    })
    const ms = Date.now() - started
    const name = `${rel(script)}  (${ms}ms)`

    if (res.error?.code === 'ETIMEDOUT') {
      fail(name, `超时（>${UNIT_TIMEOUT_MS / 1000}s）`)
      continue
    }
    if (res.status !== 0) {
      const lines = `${res.stdout || ''}\n${res.stderr || ''}`.trim().split(/\r?\n/)
      // 先保留失败标题/错误行（只看尾部 25 行会丢掉真正的 not ok 与 error），再附尾部上下文。
      const signal = lines
        .filter((line) => /^\s*not ok\s|\berror:\s|AssertionError|ERR_TEST_FAILURE/.test(line))
        .slice(0, 12)
      const tail = lines.slice(-25)
      const detail = [...new Set([...signal, ...tail])].join('\n')
      fail(name, detail || `退出码 ${res.status}（无输出）`)
      continue
    }
    pass(name)
  }
}

// ---------------------------------------------------------------- 第 3 层：静态约定

function readText(relPath) {
  try {
    return fs.readFileSync(path.join(ROOT, relPath), 'utf8')
  } catch {
    return null
  }
}

/** 四个历史坑点哨兵。全部只报 warning。 */
function runStaticLayer() {
  group('静态约定层  历史坑点哨兵（warning 不阻断）')

  const indexPath = 'keil-ide/public/index.html'
  const serverPath = 'keil-ide/server.mjs'
  const html = readText(indexPath)

  // 1) 编辑器入口引用：误删过一次，编辑器整块空白
  if (html === null) {
    warn(`${indexPath} 不存在`, '无法检查 /vs/loader.js 与 /app.js 引用')
  } else {
    const missing = ['/vs/loader.js', '/app.js'].filter((ref) => !html.includes(ref))
    if (missing.length === 0) {
      pass('index.html 仍引用 /vs/loader.js 与 /app.js', '漏一个就会整块白屏')
    } else {
      warn(`index.html 缺少 ${missing.join(' / ')} 引用`, '历史上误删过一次，编辑器会整块空白')
    }
  }

  // 2) CSP worker-src：缺了 Monaco 的 worker 会被浏览器拦掉
  if (html === null) {
    warn('CSP 检查跳过', `${indexPath} 不存在`)
  } else if (html.includes("worker-src 'self' blob:")) {
    pass("index.html CSP 含 worker-src 'self' blob:", 'Monaco worker 依赖 blob:')
  } else {
    warn("index.html CSP 缺少 worker-src 'self' blob:", 'Monaco 的 worker 会被 CSP 拦掉')
  }

  // 3) 密钥脱敏守门人
  const server = readText(serverPath)
  if (server === null) {
    warn(`${serverPath} 不存在`, '无法检查 redactSettings')
  } else if (/\bredactSettings\s*[=(]/.test(server)) {
    pass(`${serverPath} 仍有 redactSettings`, 'AI 设置里的密钥靠它脱敏')
  } else {
    warn(`${serverPath} 找不到 redactSettings`, '密钥可能未经脱敏就吐给前端')
  }

  // 4) div 开闭平衡：编辑 HTML 时吃掉闭合标签的坑
  if (html === null) {
    warn('div 平衡检查跳过', `${indexPath} 不存在`)
  } else {
    const open = (html.match(/<div\b/gi) || []).length
    const close = (html.match(/<\/div\s*>/gi) || []).length
    if (open === close) {
      pass(`index.html 的 div 开闭平衡 (${open}/${close})`)
    } else {
      warn(`index.html 的 div 不匹配（<div ${open} 个，</div> ${close} 个）`, '编辑 HTML 吃掉闭合标签的旧坑')
    }
  }
}

// ---------------------------------------------------------------- 入口

const LAYERS = { syntax: runSyntaxLayer, unit: runUnitLayer, static: runStaticLayer }
const LAYER_NAMES = Object.keys(LAYERS)

function parseOnly(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    let value = null
    if (arg.startsWith('--only=')) value = arg.slice('--only='.length)
    else if (arg === '--only') value = argv[i + 1] ?? ''
    if (value === null) continue
    if (!LAYER_NAMES.includes(value)) {
      console.error(`未知的层 "${value}"，可选：${LAYER_NAMES.join(' | ')}`)
      process.exit(2)
    }
    return value
  }
  return null
}

function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('用法：node tools/run-checks.mjs [--only=syntax|unit|static]')
    return
  }

  const only = parseOnly(argv)
  const selected = only ? [only] : LAYER_NAMES

  console.log(`Fixpoint 分层检查  (node ${process.version}, ${process.platform})`)
  for (const name of selected) LAYERS[name]()

  const total = results.passed + results.failed
  console.log(`\n${results.passed} passed, ${results.failed} failed, ${results.warnings} warnings`)
  console.log(
    results.failed === 0
      ? `全部检查通过${results.warnings ? `（${results.warnings} 条 warning 需人工确认）` : ''}`
      : `${results.failed} 项失败（共 ${total} 项检查）`,
  )
  process.exitCode = results.failed === 0 ? 0 : 1
}

main()
