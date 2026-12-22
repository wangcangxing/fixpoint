/**
 * Open-source SDCC (`mcs51`) 8051 compiler backend (`keil-ai-loop`).
 *
 * Pure Node ESM, zero external dependencies. Uses the same injected `run(argv, opts)`
 * subprocess seam as `keil-core.mjs` so unit tests run cleanly without SDCC installed.
 *
 * @module keil-sdcc
 */
import { copyFile, mkdir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { readProjectInfo } from './keil-core.mjs'

export const SDCC_FALLBACKS = [
  'C:\\Program Files\\SDCC\\bin\\sdcc.exe',
  'C:\\Program Files (x86)\\SDCC\\bin\\sdcc.exe',
  'C:\\SDCC\\bin\\sdcc.exe',
  'D:\\SDCC\\bin\\sdcc.exe',
]

const VALID_MODELS = new Set(['small', 'medium', 'large', 'huge'])

/**
 * Parse hex (`0x100`, `0x2000`) or decimal (`256`, `8192`) memory size into
 * a positive integer byte count, or `null` when absent/invalid/non-positive.
 * @param {string|number|undefined|null} value
 * @returns {number|null}
 */
export function parseMemorySizeBytes(value) {
  if (value === undefined || value === null || value === '') return null
  let num
  if (typeof value === 'number') {
    num = value
  } else {
    const raw = String(value).trim()
    if (!raw) return null
    if (/^0x[0-9a-f]+$/i.test(raw)) {
      num = Number.parseInt(raw, 16)
    } else if (/^\d+$/.test(raw)) {
      num = Number.parseInt(raw, 10)
    } else {
      return null
    }
  }
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

/**
 * Discover `sdcc` executable and query `sdcc --version`.
 * Search order: `configured` -> `KEIL_SDCC_PATH` -> `where.exe sdcc` -> `SDCC_FALLBACKS`.
 * Never throws when SDCC is absent.
 *
 * @param {Function} run
 * @param {string} [configured]
 * @param {AbortSignal} [signal]
 * @returns {Promise<{sdccPath: string, source: string, version: string, tried: string[], status: string}>}
 */
export async function discoverSdcc(run, configured = '', signal) {
  const candidates = []
  const explicit = String(configured ?? '').trim()
  if (explicit) candidates.push([explicit, 'config'])
  const envPath = String(process.env.KEIL_SDCC_PATH ?? '').trim()
  if (envPath) candidates.push([envPath, 'env:KEIL_SDCC_PATH'])

  if (typeof run === 'function') {
    const locator = process.platform === 'win32' ? 'where.exe' : 'which'
    try {
      const res = await run([locator, 'sdcc'], { graceMs: 2000, signal })
      if (res?.exitCode === 0 && res.stdout) {
        for (const line of String(res.stdout).split(/\r?\n/)) {
          const trimmed = line.trim()
          if (trimmed) candidates.push([trimmed, 'path'])
        }
      }
    } catch {
      // Blocked/unavailable locator or no sdcc on PATH: continue to fallbacks.
    }
  }

  for (const fallback of SDCC_FALLBACKS) {
    candidates.push([fallback, 'fallback'])
  }

  const tried = []
  const seen = new Set()
  let sdccPath = ''
  let source = ''
  for (const [candidate, candidateSource] of candidates) {
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    tried.push(candidate)
    const info = await stat(candidate).catch(() => undefined)
    if (info?.isFile()) {
      sdccPath = candidate
      source = candidateSource
      break
    }
  }

  let version = ''
  if (sdccPath && typeof run === 'function') {
    try {
      const verRes = await run([sdccPath, '--version'], { graceMs: 3000, signal })
      const text = `${verRes?.stdout ?? ''}\n${verRes?.stderr ?? ''}`.trim()
      const firstLine = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? ''
      const semver = /\b(\d+\.\d+\.\d+(?:-[\w.]+)?)\b/.exec(firstLine)
      version = semver ? semver[1] : firstLine
    } catch {
      version = ''
    }
  }

  return {
    sdccPath,
    source,
    version,
    tried,
    status: sdccPath ? 'ok' : 'sdcc-not-found',
  }
}

/**
 * Construct SDCC `mcs51` CLI arguments.
 *
 * @param {object} [options]
 * @returns {string[]}
 */
export function buildSdccArgs({
  sources = [],
  outputDir = '',
  outputName = 'firmware',
  model = 'small',
  iramSize,
  xramSize,
  codeSize,
  defines = [],
  includePaths = [],
  extraFlags = [],
  compileOnly = false,
  outputFile = '',
} = {}) {
  const normModel = VALID_MODELS.has(String(model ?? '').trim().toLowerCase())
    ? String(model).trim().toLowerCase()
    : 'small'
  const args = ['-mmcs51', `--model-${normModel}`]

  if (compileOnly) {
    args.push('-c')
  } else {
    const iramBytes = parseMemorySizeBytes(iramSize)
    if (iramBytes) args.push('--iram-size', String(iramBytes))
    const xramBytes = parseMemorySizeBytes(xramSize)
    if (xramBytes) args.push('--xram-size', String(xramBytes))
    const codeBytes = parseMemorySizeBytes(codeSize)
    if (codeBytes) args.push('--code-size', String(codeBytes))
  }

  for (const inc of Array.isArray(includePaths) ? includePaths : []) {
    const trimmed = String(inc ?? '').trim()
    if (trimmed) args.push('-I', trimmed)
  }

  for (const def of Array.isArray(defines) ? defines : []) {
    const trimmed = String(def ?? '').trim()
    if (trimmed) args.push('-D', trimmed)
  }

  for (const flag of Array.isArray(extraFlags) ? extraFlags : []) {
    const trimmed = String(flag ?? '').trim()
    if (trimmed) args.push(trimmed)
  }

  const outTarget = String(outputFile ?? '').trim()
  if (outTarget) {
    args.push('-o', outTarget)
  } else if (!compileOnly) {
    const name = String(outputName ?? '').trim() || 'firmware'
    const ihx = name.toLowerCase().endsWith('.ihx') ? name : `${name}.ihx`
    args.push('-o', outputDir ? join(outputDir, ihx) : ihx)
  }

  for (const src of Array.isArray(sources) ? sources : []) {
    const trimmed = String(src ?? '').trim()
    if (trimmed) args.push(trimmed)
  }

  return args
}

const SDCC_DIAG_RE = /^(?<file>.+?):(?<line>\d+)(?::(?<col>\d+))?:\s*(?<sev>syntax error|fatal error|error|warning)\s*(?<code>\d*)\s*:\s*(?<message>.*)$/i
const ASLINK_DIAG_RE = /^\?(?<tool>ASlink|ASxxxx)-(?<sev>Warning|Error)-(?<message>.*)$/i
const SDCC_TRANSLATED_RE = /^compiling\s+(?<file>.+?)\.{3}$/i

/**
 * Parse SDCC and ASxxxx/ASlink diagnostics into normalized `keil-core.mjs`-compatible records.
 *
 * @param {string} log
 * @returns {{ errors: object[], warnings: object[], translated: string[] }}
 */
export function parseSdccLog(log) {
  const errors = []
  const warnings = []
  const translated = []

  for (const raw of String(log ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue

    const tr = SDCC_TRANSLATED_RE.exec(line)
    if (tr) {
      translated.push(tr.groups.file.trim())
      continue
    }

    const diag = SDCC_DIAG_RE.exec(line)
    if (diag) {
      const sevRaw = diag.groups.sev.toLowerCase()
      const severity = sevRaw === 'warning' ? 'warning' : sevRaw === 'fatal error' ? 'fatal error' : 'error'
      const rawCode = diag.groups.code ? diag.groups.code.trim() : ''
      const entry = {
        file: diag.groups.file.trim(),
        line: Number(diag.groups.line),
        column: diag.groups.col ? Number(diag.groups.col) : null,
        severity,
        code: rawCode || (sevRaw === 'syntax error' ? 'SYNTAX' : 'SDCC'),
        message: diag.groups.message.trim(),
      }
      ;(severity === 'warning' ? warnings : errors).push(entry)
      continue
    }

    const link = ASLINK_DIAG_RE.exec(line)
    if (link) {
      const severity = link.groups.sev.toLowerCase() === 'warning' ? 'warning' : 'error'
      const entry = {
        file: null,
        line: null,
        column: null,
        severity,
        code: link.groups.tool,
        message: link.groups.message.trim(),
      }
      ;(severity === 'warning' ? warnings : errors).push(entry)
    }
  }

  return { errors, warnings, translated }
}

function extractUvprojMemoryAndDefines(text) {
  const tagSize = (parentTag) => {
    const block = new RegExp(`<${parentTag}>([\\s\\S]*?)</${parentTag}>`).exec(text)
    if (!block) return ''
    const size = /<Size>([^<]*)<\/Size>/.exec(block[1])
    return size ? size[1].trim() : ''
  }
  const defines = []
  for (const match of text.matchAll(/<Define>([^<]*)<\/Define>/g)) {
    for (const part of match[1].split(/[;,\s]+/)) {
      const trimmed = part.trim()
      if (trimmed) defines.push(trimmed)
    }
  }
  return {
    codeSize: tagSize('IRO'),
    iramSize: tagSize('IRA'),
    xramSize: tagSize('XRA'),
    defines,
  }
}

/**
 * Compile a project (or explicit source list) using SDCC `mcs51`.
 * Automatically skips Keil-only `.a51` / `.asm` / `.s` startup files, maps
 * `.ihx` output to `.hex`, and returns a `buildProject`-compatible result.
 *
 * @param {Function} run
 * @param {object} [options]
 * @returns {Promise<object>}
 */
export async function buildWithSdcc(run, options = {}) {
  const {
    project = '',
    sources,
    outputDir,
    outputName,
    target = '',
    sdccPath,
    model = 'small',
    iramSize,
    xramSize,
    codeSize,
    includePaths,
    defines,
    extraFlags = [],
    signal,
  } = options ?? {}

  const sdcc = await discoverSdcc(run, sdccPath, signal)
  if (!sdcc.sdccPath) {
    throw new Error(
      `SDCC not found. Tried: ${sdcc.tried.join(', ')}. Set KEIL_SDCC_PATH or settings.compiler.sdccPath.`,
    )
  }

  let projInfo = null
  let projMeta = { codeSize: '', iramSize: '', xramSize: '', defines: [] }
  if (project) {
    const info = await stat(project).catch(() => undefined)
    if (!info?.isFile()) {
      throw new Error(`project file not found: ${project}`)
    }
    projInfo = await readProjectInfo(project)
    const rawXml = await readFile(project, 'utf8').catch(() => '')
    if (rawXml) projMeta = extractUvprojMemoryAndDefines(rawXml)
  }

  const projectDir = projInfo?.projectDir || (project ? dirname(project) : process.cwd())
  const resolvedOutputDir = resolve(
    projectDir,
    outputDir || projInfo?.objectsDir || 'Objects',
  )
  const resolvedOutputName = String(outputName || projInfo?.outputName || 'firmware').trim() || 'firmware'
  const resolvedIncludes = includePaths ?? projInfo?.includePaths ?? []
  const resolvedDefines = defines ?? projMeta.defines
  const resolvedIram = iramSize ?? projMeta.iramSize
  const resolvedXram = xramSize ?? projMeta.xramSize
  const resolvedCode = codeSize ?? projMeta.codeSize

  const rawSourceList = Array.isArray(sources) && sources.length > 0
    ? sources
    : (projInfo?.declaredSources ?? [])

  const cSources = []
  const skipped = []
  const logLines = []

  for (const entry of rawSourceList) {
    const rawPath = typeof entry === 'string' ? entry : (entry?.path || entry?.name || '')
    const trimmed = String(rawPath ?? '').trim()
    if (!trimmed) continue
    const absPath = isAbsolute(trimmed) ? trimmed : resolve(projectDir, trimmed)
    const fileType = typeof entry === 'object' ? String(entry?.fileType ?? '') : ''
    if (/\.(a51|asm|s)$/i.test(absPath) || fileType === '2') {
      const label = basename(absPath)
      skipped.push(label)
      logLines.push(`[sdcc] skipped Keil assembly file: ${label}`)
      continue
    }
    if (/\.c$/i.test(absPath) || fileType === '1') {
      cSources.push(absPath)
    }
  }

  const ihxPath = join(resolvedOutputDir, `${resolvedOutputName}.ihx`)
  const hexPath = join(resolvedOutputDir, `${resolvedOutputName}.hex`)

  if (cSources.length === 0) {
    const message = 'No C (.c) source files to compile with SDCC'
    logLines.push(`sdcc: error 0: ${message}`)
    return {
      exitCode: 2,
      status: 'errors',
      ok: false,
      compiler: 'sdcc',
      project,
      mode: 'build',
      target: target || projInfo?.targetName || '',
      outputDir: resolvedOutputDir,
      ihxPath,
      hexPath,
      sdccPath: sdcc.sdccPath,
      sdccSource: sdcc.source,
      sdccVersion: sdcc.version,
      elapsedSec: 0,
      programSize: '',
      summary: 'SDCC: 1 Error(s), 0 Warning(s)',
      errorCount: 1,
      warningCount: 0,
      errors: [{ file: null, line: null, column: null, severity: 'error', code: 'NO_SOURCES', message }],
      warnings: [],
      translated: [],
      skipped,
      logAvailable: true,
      logPath: '',
      log: logLines.join('\n'),
    }
  }

  await mkdir(resolvedOutputDir, { recursive: true })
  const started = Date.now()
  let finalExitCode = 0

  if (cSources.length === 1) {
    logLines.push(`compiling ${basename(cSources[0])}...`)
    const args = buildSdccArgs({
      sources: cSources,
      outputDir: resolvedOutputDir,
      outputName: resolvedOutputName,
      model,
      iramSize: resolvedIram,
      xramSize: resolvedXram,
      codeSize: resolvedCode,
      defines: resolvedDefines,
      includePaths: resolvedIncludes.map((p) => (isAbsolute(p) ? p : resolve(projectDir, p))),
      extraFlags,
    })
    const res = await run([sdcc.sdccPath, ...args], { cwd: projectDir, graceMs: 30000, signal })
    finalExitCode = res.exitCode ?? 1
    if (res.stdout) logLines.push(res.stdout.trimEnd())
    if (res.stderr) logLines.push(res.stderr.trimEnd())
  } else {
    const relFiles = []
    const absIncludes = resolvedIncludes.map((p) => (isAbsolute(p) ? p : resolve(projectDir, p)))
    for (let index = 0; index < cSources.length; index += 1) {
      const src = cSources[index]
      const stem = basename(src, '.c').replace(/\.C$/, '')
      const relFile = join(resolvedOutputDir, `${stem}_${index}.rel`)
      logLines.push(`compiling ${basename(src)}...`)
      const compileArgs = buildSdccArgs({
        sources: [src],
        model,
        defines: resolvedDefines,
        includePaths: absIncludes,
        extraFlags,
        compileOnly: true,
        outputFile: relFile,
      })
      const res = await run([sdcc.sdccPath, ...compileArgs], { cwd: projectDir, graceMs: 30000, signal })
      if (res.stdout) logLines.push(res.stdout.trimEnd())
      if (res.stderr) logLines.push(res.stderr.trimEnd())
      if ((res.exitCode ?? 1) !== 0) {
        finalExitCode = res.exitCode ?? 1
        break
      }
      relFiles.push(relFile)
    }

    if (finalExitCode === 0) {
      logLines.push(`linking ${resolvedOutputName}.ihx...`)
      const linkArgs = buildSdccArgs({
        sources: relFiles,
        outputDir: resolvedOutputDir,
        outputName: resolvedOutputName,
        model,
        iramSize: resolvedIram,
        xramSize: resolvedXram,
        codeSize: resolvedCode,
        extraFlags,
      })
      const linkRes = await run([sdcc.sdccPath, ...linkArgs], { cwd: projectDir, graceMs: 30000, signal })
      finalExitCode = linkRes.exitCode ?? 1
      if (linkRes.stdout) logLines.push(linkRes.stdout.trimEnd())
      if (linkRes.stderr) logLines.push(linkRes.stderr.trimEnd())
    }
  }

  if (finalExitCode === 0) {
    const ihxInfo = await stat(ihxPath).catch(() => undefined)
    if (ihxInfo?.isFile() && ihxPath !== hexPath) {
      await copyFile(ihxPath, hexPath)
    }
  }

  const elapsedSec = Math.round((Date.now() - started) / 100) / 10
  const log = logLines.filter(Boolean).join('\n')
  const parsed = parseSdccLog(log)

  return {
    exitCode: finalExitCode,
    status: finalExitCode !== 0 ? 'errors' : parsed.warnings.length ? 'warnings' : 'ok',
    ok: finalExitCode === 0,
    compiler: 'sdcc',
    project,
    mode: 'build',
    target: target || projInfo?.targetName || '',
    outputDir: resolvedOutputDir,
    ihxPath,
    hexPath,
    sdccPath: sdcc.sdccPath,
    sdccSource: sdcc.source,
    sdccVersion: sdcc.version,
    elapsedSec,
    programSize: '',
    summary: `SDCC: ${parsed.errors.length} Error(s), ${parsed.warnings.length} Warning(s)`,
    errorCount: parsed.errors.length,
    warningCount: parsed.warnings.length,
    errors: parsed.errors,
    warnings: parsed.warnings,
    translated: parsed.translated,
    skipped,
    logAvailable: true,
    logPath: '',
    log,
  }
}
