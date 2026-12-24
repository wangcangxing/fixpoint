/**
 * Built-in clean-room Fixpoint C51 (`fp51`) compiler backend (`keil-ai-loop`).
 *
 * Pure Node ESM, zero external dependencies, zero external binaries required.
 * Implements the same adapter contract as `keil-core.mjs` / `keil-sdcc.mjs`.
 *
 * @module keil-fp51
 */
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { readProjectInfo } from './keil-core.mjs'
import { assemble } from './fp51/asm.mjs'
import { compileC51 } from './fp51/c51.mjs'

export const FP51_VERSION = '1.0.0'

/**
 * Inspect the built-in Fixpoint C51 compiler. Always available with zero external tools.
 * @returns {Promise<{fp51Path: string, source: string, version: string, tried: string[], status: string, available: boolean}>}
 */
export async function discoverFp51() {
  return {
    fp51Path: 'builtin:fp51',
    source: 'builtin',
    version: FP51_VERSION,
    tried: ['builtin:fp51'],
    status: 'ok',
    available: true,
  }
}

function extractUvprojMemoryAndDefines(text) {
  const tagSize = (parentTag) => {
    const block = new RegExp(`<${parentTag}>([\\s\\S]*?)</${parentTag}>`).exec(text)
    if (!block) return ''
    const size = /<Size>([^<]*)<\/Size>/.exec(block[1])
    return size ? size[1].trim() : ''
  }
  const defines = {}
  for (const match of text.matchAll(/<Define>([^<]*)<\/Define>/g)) {
    for (const part of match[1].split(/[;,\s]+/)) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const eq = trimmed.indexOf('=')
      if (eq === -1) defines[trimmed] = '1'
      else defines[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim()
    }
  }
  return {
    codeSize: tagSize('IRO'),
    iramSize: tagSize('IRA'),
    xramSize: tagSize('XRA'),
    defines,
  }
}

function normalizeDefines(defines) {
  if (!defines) return {}
  if (!Array.isArray(defines) && typeof defines === 'object') {
    return { ...defines }
  }
  const out = {}
  for (const item of Array.isArray(defines) ? defines : []) {
    const trimmed = String(item ?? '').trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq === -1) out[trimmed] = '1'
    else out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim()
  }
  return out
}

function normalizeDiagnostic(d, defaultFile) {
  const sev = String(d?.severity ?? 'error').toLowerCase()
  const severity = sev === 'warning' ? 'warning' : sev === 'fatal' || sev === 'fatal error' ? 'fatal error' : 'error'
  return {
    file: d?.file ?? defaultFile ?? null,
    line: Number.isFinite(d?.line) ? Number(d.line) : null,
    column: Number.isFinite(d?.column) ? Number(d.column) : null,
    severity,
    code: String(d?.code ?? (severity === 'warning' ? 'WFP51' : 'FP51')),
    message: String(d?.message ?? ''),
  }
}

function formatHex4(n) {
  return (n & 0xffff).toString(16).toUpperCase().padStart(4, '0')
}

function formatMap(outputName, result) {
  const lines = [`Fixpoint C51 Memory Map - ${outputName}`, '']
  const segments = Array.isArray(result.segments) ? result.segments : []
  let codeBytes = 0
  lines.push('CODE SEGMENTS:')
  for (const seg of segments) {
    const len = seg.bytes?.length ?? 0
    codeBytes += len
    const end = seg.addr + Math.max(0, len - 1)
    lines.push(`  0x${formatHex4(seg.addr)} - 0x${formatHex4(end)}  (${len} bytes)`)
  }
  if (segments.length === 0) lines.push('  (empty)')
  lines.push(`Total CODE: ${codeBytes} bytes`)
  if (result.stats) {
    const { dataBytes = 0, bitCount = 0, idataBytes = 0, xdataBytes = 0 } = result.stats
    lines.push(`Total DATA: ${dataBytes} bytes, BIT: ${bitCount} bits, IDATA: ${idataBytes} bytes, XDATA: ${xdataBytes} bytes`)
  }
  lines.push('')
  lines.push('SYMBOLS:')
  const entries = Object.entries(result.symbols ?? {}).sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
  for (const [name, addr] of entries) {
    lines.push(`  0x${formatHex4(addr)}  ${name}`)
  }
  return `${lines.join('\n')}\n`
}

function calcCodeBytes(segments) {
  let total = 0
  for (const seg of Array.isArray(segments) ? segments : []) {
    total += seg.bytes?.length ?? 0
  }
  return total
}

function makeProgramSize(result) {
  const code = calcCodeBytes(result.segments)
  const data = result.stats?.dataBytes ?? 0
  const xdata = result.stats?.xdataBytes ?? 0
  return `Program Size: data=${data}.0 xdata=${xdata} code=${code}`
}

/**
 * Build, rebuild, or clean a `.uvproj`/`.c`/`.asm`/`.a51` project (or explicit source list)
 * using the built-in clean-room Fixpoint C51 compiler & MCS-51 assembler.
 *
 * @param {Function} _run - unused subprocess seam (kept for adapter compatibility)
 * @param {object} [options]
 * @returns {Promise<object>}
 */
export async function buildWithFp51(_run, options = {}) {
  const {
    project = '',
    sources,
    mode = 'build',
    outputDir,
    outputName,
    target = '',
    includePaths,
    defines,
  } = options ?? {}

  let projInfo = null
  let projMeta = { codeSize: '', iramSize: '', xramSize: '', defines: {} }
  let singleFileMode = false

  if (project) {
    const info = await stat(project).catch(() => undefined)
    if (!info?.isFile()) {
      throw new Error(`project file not found: ${project}`)
    }
    if (/\.(c|asm|a51|s)$/i.test(project)) {
      singleFileMode = true
    } else {
      projInfo = await readProjectInfo(project)
      const rawXml = await readFile(project, 'utf8').catch(() => '')
      if (rawXml) projMeta = extractUvprojMemoryAndDefines(rawXml)
    }
  }

  const projectDir = projInfo?.projectDir || (project ? dirname(project) : process.cwd())
  const resolvedOutputDir = resolve(
    projectDir,
    outputDir || projInfo?.objectsDir || 'Objects',
  )
  const fallbackStem = singleFileMode
    ? basename(project).replace(/\.(c|asm|a51|s)$/i, '')
    : 'firmware'
  const resolvedOutputName = String(outputName || projInfo?.outputName || fallbackStem).trim() || 'firmware'
  const hexPath = join(resolvedOutputDir, `${resolvedOutputName}.hex`)
  const listingPath = join(resolvedOutputDir, `${resolvedOutputName}.lst`)
  const mapPath = join(resolvedOutputDir, `${resolvedOutputName}.map`)

  if (mode === 'clean') {
    await Promise.all([
      rm(hexPath, { force: true }).catch(() => undefined),
      rm(listingPath, { force: true }).catch(() => undefined),
      rm(mapPath, { force: true }).catch(() => undefined),
    ])
    return {
      exitCode: 0,
      status: 'ok',
      ok: true,
      compiler: 'fp51',
      project,
      mode: 'clean',
      target: target || projInfo?.targetName || '',
      outputDir: resolvedOutputDir,
      hexPath,
      listingPath,
      mapPath,
      fp51Path: 'builtin:fp51',
      fp51Source: 'builtin',
      fp51Version: FP51_VERSION,
      elapsedSec: 0,
      programSize: '',
      summary: 'FP51: clean completed',
      errorCount: 0,
      warningCount: 0,
      errors: [],
      warnings: [],
      translated: [],
      skipped: [],
      logAvailable: true,
      logPath: '',
      log: `[fp51] cleaned ${resolvedOutputName}.{hex,lst,map}`,
    }
  }

  const rawSourceList = Array.isArray(sources) && sources.length > 0
    ? sources
    : singleFileMode
      ? [project]
      : (projInfo?.declaredSources ?? [])

  const cSources = []
  const asmSources = []
  const skipped = []
  const logLines = []

  for (const entry of rawSourceList) {
    const rawPath = typeof entry === 'string' ? entry : (entry?.path || entry?.name || '')
    const trimmed = String(rawPath ?? '').trim()
    if (!trimmed) continue
    const absPath = isAbsolute(trimmed) ? trimmed : resolve(projectDir, trimmed)
    const fileType = typeof entry === 'object' ? String(entry?.fileType ?? '') : ''
    if (/\.c$/i.test(absPath) || fileType === '1') {
      cSources.push(absPath)
    } else if (/\.(a51|asm|s)$/i.test(absPath) || fileType === '2') {
      asmSources.push(absPath)
    }
  }

  const started = Date.now()
  const resolvedIncludes = (includePaths ?? projInfo?.includePaths ?? []).map((p) => (
    isAbsolute(p) ? p : resolve(projectDir, p)
  ))
  const resolvedDefines = { ...projMeta.defines, ...normalizeDefines(defines) }

  let compileResult = null
  const translated = []

  if (cSources.length > 0) {
    for (const asmFile of asmSources) {
      const label = basename(asmFile)
      if (/^startup\.(a51|asm|s)$/i.test(label)) {
        skipped.push(label)
        logLines.push(`[fp51] skipped Keil startup file: ${label}`)
      } else {
        skipped.push(label)
        logLines.push(`[fp51] skipped assembly file during C51 build: ${label}`)
      }
    }

    const units = []
    for (const srcPath of cSources) {
      const label = basename(srcPath)
      translated.push(label)
      logLines.push(`compiling ${label}...`)
      const text = await readFile(srcPath, 'utf8')
      units.push({ file: srcPath, source: text })
      const srcDir = dirname(srcPath)
      if (!resolvedIncludes.includes(srcDir)) resolvedIncludes.push(srcDir)
    }

    compileResult = compileC51(units[0].source, {
      file: units[0].file,
      units: units.length > 1 ? units : undefined,
      includeDirs: resolvedIncludes,
      defines: resolvedDefines,
    })
  } else if (asmSources.length > 0) {
    const asmPath = asmSources[0]
    for (const extra of asmSources.slice(1)) {
      skipped.push(basename(extra))
      logLines.push(`[fp51] skipped extra assembly file: ${basename(extra)}`)
    }
    const label = basename(asmPath)
    translated.push(label)
    logLines.push(`assembling ${label}...`)
    const asmText = await readFile(asmPath, 'utf8')
    compileResult = assemble(asmText, { file: asmPath })
  } else {
    const message = 'No C (.c) or assembly (.asm/.a51) source files to compile with FP51'
    logLines.push(`fp51: error FP51: ${message}`)
    return {
      exitCode: 2,
      status: 'errors',
      ok: false,
      compiler: 'fp51',
      project,
      mode,
      target: target || projInfo?.targetName || '',
      outputDir: resolvedOutputDir,
      hexPath,
      listingPath,
      mapPath,
      fp51Path: 'builtin:fp51',
      fp51Source: 'builtin',
      fp51Version: FP51_VERSION,
      elapsedSec: 0,
      programSize: '',
      summary: 'FP51: 1 Error(s), 0 Warning(s)',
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

  const errors = []
  const warnings = []
  for (const d of compileResult.diagnostics ?? []) {
    const norm = normalizeDiagnostic(d, translated[0] ?? null)
    if (norm.severity === 'warning') {
      warnings.push(norm)
      logLines.push(`${norm.file ?? ''}(${norm.line ?? 0}): warning ${norm.code}: ${norm.message}`)
    } else {
      errors.push(norm)
      logLines.push(`${norm.file ?? ''}(${norm.line ?? 0}): ${norm.severity} ${norm.code}: ${norm.message}`)
    }
  }

  const ok = Boolean(compileResult.ok) && errors.length === 0
  let programSize = ''
  if (ok) {
    await mkdir(resolvedOutputDir, { recursive: true })
    await writeFile(hexPath, compileResult.hex, 'utf8')
    await writeFile(listingPath, `${compileResult.listing ?? ''}\n`, 'utf8')
    await writeFile(mapPath, formatMap(resolvedOutputName, compileResult), 'utf8')
    programSize = makeProgramSize(compileResult)
    logLines.push(programSize)
  }

  const elapsedSec = Math.round((Date.now() - started) / 100) / 10
  const summary = `FP51: ${errors.length} Error(s), ${warnings.length} Warning(s)`
  logLines.push(summary)

  return {
    exitCode: ok ? 0 : 2,
    status: !ok ? 'errors' : warnings.length ? 'warnings' : 'ok',
    ok,
    compiler: 'fp51',
    project,
    mode,
    target: target || projInfo?.targetName || '',
    outputDir: resolvedOutputDir,
    hexPath,
    listingPath,
    mapPath,
    fp51Path: 'builtin:fp51',
    fp51Source: 'builtin',
    fp51Version: FP51_VERSION,
    elapsedSec,
    programSize,
    summary,
    errorCount: errors.length,
    warningCount: warnings.length,
    errors,
    warnings,
    translated,
    skipped,
    logAvailable: true,
    logPath: ok ? listingPath : '',
    log: logLines.join('\n'),
  }
}
