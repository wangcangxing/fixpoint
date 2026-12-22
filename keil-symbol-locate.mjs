/**
 * Locate Keil C51 linker-map symbols for addresses (typically the first
 * mismatching byte from a chip read-back verification).
 *
 * The BL51 linker writes a map (`<OutputName>.m51`, sometimes `.map`) into the
 * project's listing directory; its SYMBOL TABLE section is parsed by
 * `parseLinkerMap` in `keil-symbols.mjs` (which also demangles `_main` ->
 * `main` and `?PR?FOO?MOD` -> `foo`). This module only adds the address-range
 * lookup on top of that parse: for a target byte address, find the nearest
 * symbol whose start address is <= target in the requested memory space.
 *
 * Design constraints:
 *   - Pure Node ESM, no third-party dependencies, no hardware access.
 *   - Synchronous file discovery/reading so the module can be called from both
 *     sync report code and async pipeline steps (`await` on a plain value works).
 *   - Never throws for missing/invalid map files: callers get `usable: false`
 *     plus a `reason` and per-address `found: false` entries instead.
 *   - Bit symbols (`B:0090H.0`, address like `0090.0`) never participate in
 *     byte-address matching or range sizes; system symbols stay in the table
 *     (flagged `system`) so a lookup is never shifted by filtering them out.
 *
 * @module keil-symbol-locate
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { parseLinkerMap } from './keil-symbols.mjs'

/** BL51 memory-space letters -> names used on parser symbols. */
const SPACE_LETTERS = {
  C: 'CODE',
  D: 'DATA',
  I: 'IDATA',
  X: 'XDATA',
  B: 'BIT',
  N: 'NUMBER',
}

/** `C:0123H LINE# 30` records (only C51 CODE lines carry them in practice). */
const LINE_RECORD_RE = /^[ \t]+([CDIXBN]):([0-9A-Fa-f]{4,8})H?[ \t]+LINE#[ \t]+(\d+)[ \t]*\r?$/gm

/** Normalize a space name or BL51 letter (`C`, `code`, `CODE`) to its canonical name. */
function normalizeSpace(space) {
  const text = String(space ?? 'CODE').trim().toUpperCase()
  if (!text) return 'CODE'
  return SPACE_LETTERS[text] ?? text
}

/**
 * Parse an address to a non-negative integer.
 * Numbers are taken as-is; strings are hexadecimal and may be written as
 * `0x0123`, `0123`, `0123H`, `C:0123H` (the formats maps/logs/CLI dumps use).
 */
function toByteAddress(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) return null
    return Math.trunc(value)
  }
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null
    return Number(value)
  }
  if (typeof value !== 'string') return null
  let text = value.trim()
  if (!text) return null
  // Optional BL51 memory-space prefix, e.g. `C:0123H`.
  text = text.replace(/^[CDIXBNcdixbn][ \t]*:[ \t]*/, '')
  // `0x` prefix and/or `H` suffix; accept either order around the digits.
  if (/^0[xX]/.test(text)) text = text.slice(2)
  if (/[hH]$/.test(text)) text = text.slice(0, -1)
  if (!/^[0-9A-Fa-f]+$/.test(text)) return null
  const parsed = Number.parseInt(text, 16)
  return Number.isSafeInteger(parsed) ? parsed : null
}

/** Canonical 8-digit uppercase hex address, e.g. `0x00001234`. */
function formatAddressHex(value) {
  return `0x${Math.trunc(value).toString(16).toUpperCase().padStart(8, '0')}`
}

/** Short uppercase hex offset used in `main+0x12`. */
function formatOffsetHex(offset) {
  return `0x${Math.trunc(offset).toString(16).toUpperCase()}`
}

/** Higher rank = preferred when several symbols share one address. */
function symbolRank(entry) {
  const isPublic = typeof entry.detail === 'string' && /\bPUBLIC$/.test(entry.detail) ? 1 : 0
  const nonSystem = entry.system ? 0 : 1
  return isPublic * 2 + nonSystem
}

/** Index of the last entry sharing `list[index].numericAddress` (ties are sorted preferred-last). */
function lastIndexOfAddress(list, index) {
  let i = index
  while (i + 1 < list.length && list[i + 1].numericAddress === list[i].numericAddress) i += 1
  return i
}

/** Binary search: last index whose numericAddress <= target, or -1. */
function floorIndex(list, target) {
  let low = 0
  let high = list.length - 1
  let found = -1
  while (low <= high) {
    const middle = (low + high) >> 1
    if (list[middle].numericAddress <= target) {
      found = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return found
}

function safeReadText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function safeStat(file) {
  try {
    return statSync(file)
  } catch {
    return null
  }
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

/** Read `<OutputName>`, `<ListingPath>`, `<OutputDirectory>` hints from a .uvproj. */
function readProjectHints(project) {
  const hints = { projectDir: '', outputName: '', listingPath: '', outputDir: '' }
  if (!project) return hints
  const resolved = resolve(String(project))
  const info = safeStat(resolved)
  if (info?.isDirectory()) {
    hints.projectDir = resolved
    return hints
  }
  hints.projectDir = dirname(resolved)
  hints.outputName = basename(resolved, extname(resolved))
  const text = safeReadText(resolved)
  if (!text) return hints
  const outputMatch = /<OutputName>\s*([^<]*?)\s*<\/OutputName>/i.exec(text)
  if (outputMatch?.[1]) hints.outputName = outputMatch[1]
  const listingMatch = /<ListingPath>\s*([^<]*?)\s*<\/ListingPath>/i.exec(text)
  if (listingMatch?.[1]) hints.listingPath = listingMatch[1]
  const directoryMatch = /<OutputDirectory>\s*([^<]*?)\s*<\/OutputDirectory>/i.exec(text)
  if (directoryMatch?.[1]) hints.outputDir = directoryMatch[1]
  return hints
}

function cleanOutputName(value) {
  let name = String(value ?? '').trim()
  if (!name) return ''
  name = name.replace(/^.*[\\/]/, '')
  name = name.replace(/\.(?:m51|map)$/i, '')
  return name
}

/**
 * Find the BL51 linker map for a project.
 *
 * Search strategy (first hit wins, all returned paths absolute):
 *   1. `<OutputName>.m51`, then `<OutputName>.map` in listing dir -> project
 *      dir -> output dir (from the .uvproj hints, defaulting to `Listings`,
 *      the project dir itself, and `Objects`).
 *   2. Any `.m51` (newest mtime first, then path order), then any `.map`, in
 *      the same directories.
 *
 * @param {{ project?: string, projectDir?: string, outputName?: string }} [options]
 * @returns {string} Absolute map path, or '' when none exists. Never throws.
 */
export function findLinkerMapFile(options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  try {
    const hints = readProjectHints(opts.project)
    const projectDir = opts.projectDir
      ? resolve(String(opts.projectDir))
      : hints.projectDir
    if (!projectDir) return ''
    const hintBase = hints.projectDir || projectDir

    const dirs = []
    const addDir = (candidate) => {
      if (!candidate) return
      const absolute = resolve(candidate)
      if (!dirs.includes(absolute)) dirs.push(absolute)
    }
    addDir(hints.listingPath ? resolve(hintBase, hints.listingPath) : join(projectDir, 'Listings'))
    addDir(projectDir)
    addDir(hints.outputDir ? resolve(hintBase, hints.outputDir) : join(projectDir, 'Objects'))

    const scanned = dirs.map((dir) => ({
      dir,
      names: safeReaddir(dir)
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name),
    }))

    const outputName = cleanOutputName(opts.outputName) || cleanOutputName(hints.outputName)
    if (outputName) {
      for (const extension of ['.m51', '.map']) {
        const wanted = `${outputName}${extension}`.toLowerCase()
        for (const { dir, names } of scanned) {
          const hit = names.find((name) => name.toLowerCase() === wanted)
          if (hit) return join(dir, hit)
        }
      }
    }

    for (const extension of ['.m51', '.map']) {
      const candidates = []
      for (const { dir, names } of scanned) {
        for (const name of names) {
          if (!name.toLowerCase().endsWith(extension)) continue
          const full = join(dir, name)
          const info = safeStat(full)
          candidates.push({ full, mtime: info?.mtimeMs ?? 0 })
        }
      }
      if (candidates.length) {
        candidates.sort((a, b) => b.mtime - a.mtime || a.full.localeCompare(b.full))
        return candidates[0].full
      }
    }
    return ''
  } catch {
    return ''
  }
}

/**
 * Build a lookup table from linker-map text.
 *
 * @param {string} mapText Raw `.m51` / `.map` contents.
 * @returns {{
 *   symbolCount: number,
 *   totalCount: number,
 *   bitCount: number,
 *   spaces: Record<string, Array<object>>,
 *   symbols: Array<object>,
 *   lines: Record<string, Array<{ numericAddress: number, line: number, order: number }>>
 * }} `spaces` holds byte-address symbols sorted by address (ties: PUBLIC
 *    preferred, then non-system, both last). Bit symbols are kept in `symbols`
 *    with `numericAddress: null` and `bit: true`, never in `spaces`.
 */
export function parseSymbolAddressTable(mapText) {
  const text = typeof mapText === 'string' ? mapText : ''
  let parsed = []
  if (text.trim()) {
    try {
      parsed = parseLinkerMap(text)
    } catch {
      parsed = []
    }
  }

  const bySpace = new Map()
  const entries = []
  const seen = new Set()
  let bitCount = 0
  let byteCount = 0

  for (const symbol of parsed) {
    const rawAddress = typeof symbol.address === 'string' ? symbol.address : ''
    const isBit = rawAddress.includes('.') || symbol.space === 'BIT'
    const numericAddress = isBit ? null : toByteAddress(rawAddress)
    if (!isBit && numericAddress === null) continue
    const space = normalizeSpace(symbol.space)
    const key = `${space}|${rawAddress}|${symbol.rawName}`
    if (seen.has(key)) continue
    seen.add(key)

    const entry = { ...symbol, space, numericAddress, bit: isBit }
    entries.push(entry)
    if (isBit) {
      bitCount += 1
      continue
    }
    byteCount += 1
    let list = bySpace.get(space)
    if (!list) {
      list = []
      bySpace.set(space, list)
    }
    list.push(entry)
  }

  for (const list of bySpace.values()) {
    list.sort((a, b) =>
      a.numericAddress - b.numericAddress
      || symbolRank(a) - symbolRank(b)
      || (a.rawName < b.rawName ? -1 : a.rawName > b.rawName ? 1 : 0))
  }

  // Optional LINE# records: nearest preceding record gives the source line
  // being executed for a CODE address. Kept per space and in file order.
  const lines = {}
  if (text) {
    let order = 0
    for (const match of text.matchAll(LINE_RECORD_RE)) {
      const space = normalizeSpace(SPACE_LETTERS[match[1]])
      const numericAddress = toByteAddress(match[2])
      const line = Number.parseInt(match[3], 10)
      if (numericAddress === null || !Number.isFinite(line)) continue
      if (space === 'BIT' || space === 'NUMBER') continue
      if (!lines[space]) lines[space] = []
      lines[space].push({ numericAddress, line, order: order++ })
    }
    for (const records of Object.values(lines)) {
      records.sort((a, b) => a.numericAddress - b.numericAddress || a.order - b.order)
    }
  }

  return {
    symbolCount: byteCount,
    totalCount: entries.length,
    bitCount,
    spaces: Object.fromEntries(bySpace),
    symbols: entries,
    lines,
  }
}

/**
 * Find the nearest symbol at or before `numericAddress` in one memory space.
 *
 * @param {ReturnType<typeof parseSymbolAddressTable>} table
 * @param {number|string} numericAddress Number, or hex string (`0x0123`, `0123`, `C:0123H`).
 * @param {{ space?: string }} [options] Memory space, default `CODE` (`C` alias accepted).
 * @returns {{
 *   found: boolean,
 *   address: string|null,
 *   symbol: string|null,
 *   rawName: string|null,
 *   space: string,
 *   offset: number|null,
 *   offsetHex: string|null,
 *   detail: string|null,
 *   nextSymbol: string|null,
 *   size: number|null,
 *   line: number|null,
 *   lineAddress: string|null
 * }} `address` is always the formatted target (8-digit hex, `0x00001234`).
 *    `found` is false when the target precedes the first symbol in the space or
 *    the space is empty; `symbol`/`offset` are then null. `size` is the gap to
 *    the next distinct symbol in the same space (null when none). Bit symbols
 *    never match. `line`/`lineAddress` come from the nearest preceding LINE#
 *    record in the same space (null when the map has none).
 */
export function locateAddress(table, numericAddress, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const space = normalizeSpace(opts.space ?? 'CODE')
  const target = toByteAddress(numericAddress)
  const blank = (addressHex) => ({
    found: false,
    address: addressHex,
    symbol: null,
    rawName: null,
    space,
    offset: null,
    offsetHex: null,
    detail: null,
    nextSymbol: null,
    size: null,
    line: null,
    lineAddress: null,
  })
  if (target === null) return blank(null)
  const addressHex = formatAddressHex(target)
  const list = table?.spaces?.[space]
  if (!Array.isArray(list) || list.length === 0) return blank(addressHex)

  const index = floorIndex(list, target)
  if (index < 0) {
    // Target is before the first symbol: still report the next symbol name.
    const first = list[lastIndexOfAddress(list, 0)]
    return { ...blank(addressHex), nextSymbol: first ? first.name : null }
  }

  const entry = list[index]
  const offset = target - entry.numericAddress
  let nextStart = index + 1
  while (nextStart < list.length && list[nextStart].numericAddress === entry.numericAddress) nextStart += 1
  const next = nextStart < list.length ? list[lastIndexOfAddress(list, nextStart)] : null
  const size = next ? next.numericAddress - entry.numericAddress : null

  let lineInfo = null
  const records = table?.lines?.[space]
  if (Array.isArray(records) && records.length) {
    const lineIndex = floorIndex(records, target)
    if (lineIndex >= 0) lineInfo = records[lineIndex]
  }

  return {
    found: true,
    address: addressHex,
    symbol: entry.name,
    rawName: entry.rawName,
    space,
    offset,
    offsetHex: formatOffsetHex(offset),
    detail: entry.detail,
    nextSymbol: next ? next.name : null,
    size,
    line: lineInfo ? lineInfo.line : null,
    lineAddress: lineInfo ? formatAddressHex(lineInfo.numericAddress) : null,
  }
}

/**
 * Format a locate/annotate result as a short human-readable string:
 *   `main+0x12` at 0x00000135, `0x00001234 (no symbol)` when nothing matches.
 *
 * @param {object} loc Result of `locateAddress` (or a location entry from
 *   `annotateAddressesForProject`).
 * @returns {string}
 */
export function formatSymbolLocation(loc) {
  if (!loc || typeof loc !== 'object') return '0x00000000 (no symbol)'
  const address = typeof loc.address === 'string'
    ? loc.address
    : typeof loc.address === 'number'
      ? formatAddressHex(loc.address)
      : typeof loc.addressHex === 'string'
        ? loc.addressHex
        : ''
  if (loc.found && loc.symbol) {
    let offsetHex = loc.offsetHex
    if (typeof offsetHex !== 'string') {
      const offset = typeof loc.offset === 'number' ? loc.offset : toByteAddress(loc.offset ?? 0) ?? 0
      offsetHex = formatOffsetHex(offset)
    }
    return `${loc.symbol}+${offsetHex}`
  }
  return `${address || '0x00000000'} (no symbol)`
}

/**
 * Annotate verification addresses with linker-map symbols for one project.
 *
 * Map source priority: `mapText` (non-blank) > `mapFile` > auto discovery via
 * `findLinkerMapFile`. When no usable map exists, returns `usable: false`, a
 * `reason`, and per-address entries with `found: false` (never throws).
 *
 * @param {{
 *   project?: string,
 *   projectDir?: string,
 *   outputName?: string,
 *   addresses?: Array<number|string>,
 *   mapFile?: string,
 *   mapText?: string,
 *   space?: string
 * }} [options]
 * @returns {{
 *   usable: boolean,
 *   mapFile: string,
 *   symbolCount: number,
 *   reason?: string,
 *   locations: Array<{
 *     address: number|null,
 *     addressHex: string,
 *     found: boolean,
 *     symbol: string|null,
 *     rawName: string|null,
 *     space: string|null,
 *     offset: number|null,
 *     offsetHex: string|null,
 *     detail: string|null,
 *     nextSymbol: string|null,
 *     size: number|null,
 *     line: number|null,
 *     lineAddress: string|null,
 *     error?: string
 *   }>
 * }} `locations` has one entry per input address in input order. Unparseable
 *    input addresses get `address: null`, `found: false` and an `error`.
 */
export function annotateAddressesForProject(options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const space = normalizeSpace(opts.space ?? 'CODE')
  const addresses = Array.isArray(opts.addresses) ? opts.addresses : []

  let projectDir = ''
  try {
    if (opts.projectDir) projectDir = resolve(String(opts.projectDir))
    else if (opts.project) projectDir = readProjectHints(opts.project).projectDir
  } catch {
    projectDir = ''
  }

  let mapFile = ''
  let mapText = ''
  let reason = ''

  if (typeof opts.mapText === 'string' && opts.mapText.trim()) {
    mapText = opts.mapText
    if (opts.mapFile) mapFile = resolveMapInput(opts.mapFile, projectDir)
  } else if (opts.mapFile) {
    mapFile = resolveMapInput(opts.mapFile, projectDir)
    const info = safeStat(mapFile)
    if (!info || !info.isFile()) {
      reason = `映射文件不存在: ${mapFile}`
    } else {
      try {
        mapText = readFileSync(mapFile, 'utf8')
      } catch (error) {
        reason = `无法读取映射文件: ${error?.message ?? String(error)}`
      }
    }
  } else {
    try {
      mapFile = findLinkerMapFile({
        project: opts.project,
        projectDir: opts.projectDir,
        outputName: opts.outputName,
      })
    } catch {
      mapFile = ''
    }
    if (!mapFile) {
      reason = '未找到链接映射文件 (.m51 / .map)'
    } else {
      try {
        mapText = readFileSync(mapFile, 'utf8')
      } catch (error) {
        reason = `无法读取映射文件: ${error?.message ?? String(error)}`
      }
    }
  }

  const table = parseSymbolAddressTable(mapText)
  let usable = true
  if (reason) {
    usable = false
  } else if (!mapText.trim()) {
    usable = false
    reason = '映射文件内容为空'
  } else if (table.symbolCount === 0) {
    usable = false
    reason = '映射文件中没有可用的字节地址符号'
  }

  const locations = addresses.map((raw) => {
    const parsed = toByteAddress(raw)
    if (parsed === null) {
      return {
        address: null,
        addressHex: '',
        found: false,
        symbol: null,
        rawName: null,
        space: null,
        offset: null,
        offsetHex: null,
        detail: null,
        nextSymbol: null,
        size: null,
        line: null,
        lineAddress: null,
        error: '无效地址',
      }
    }
    const located = locateAddress(table, parsed, { space })
    return {
      address: parsed,
      addressHex: located.address,
      found: located.found,
      symbol: located.symbol,
      rawName: located.rawName,
      space: located.space,
      offset: located.offset,
      offsetHex: located.offsetHex,
      detail: located.detail,
      nextSymbol: located.nextSymbol,
      size: located.size,
      line: located.line,
      lineAddress: located.lineAddress,
    }
  })

  const result = {
    usable,
    mapFile,
    symbolCount: table.symbolCount,
    locations,
  }
  if (!usable && reason) result.reason = reason
  return result
}

function resolveMapInput(mapFile, projectDir) {
  const raw = String(mapFile ?? '').trim()
  if (!raw) return ''
  if (isAbsolute(raw)) return resolve(raw)
  return projectDir ? resolve(projectDir, raw) : resolve(raw)
}
