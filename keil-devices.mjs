/**
 * The Keil C51 device library ("器件库"), read from the user's own install.
 *
 * Measured facts (2026-10-17, C51 V9.57 / µVision 5.24.2.86):
 *   - The database is `UV4\UV4.cdb` (NOT `*.uv2`; an earlier note in this repo was
 *     wrong about that). Keil ships `UV4\UVCDB2XML.exe` to export it.
 *   - `UVCDB2XML.exe -f UV4.cdb -a C51 out.xml` yields 1703 C51 devices / 77
 *     vendors in ~0.1 s. Without `-a C51` it exports the ARM database instead
 *     (2831 devices), because this install's TOOLS.INI says `TOOL_VARIANT=mdk_lite`.
 *   - That XML carries name/vendor/header/description but NOT `DeviceId`, the
 *     `Cpu` memory string or `<OnChipMemories>` — and those are required to build
 *     (`UV4 -b` fails with `L228 RAMSIZE PARAMETER OUT OF RANGE` when IRA is 0).
 *   - The raw `.cdb` DOES carry them as `CPU` / `REGFILE` fields. The file is an
 *     undocumented node stream; `scanCdbFields()` below reads those two fields with
 *     a verified signature (length-prefixed key/value) instead of trusting the
 *     container layout. Coverage measured: 1693 of 1703 C51 devices (the other 10
 *     are "see XXX" placeholders). AT89C51/52/55 were checked against the values
 *     µVision itself wrote into the user's projects (DeviceId aside).
 *   - The exported XML is NOT well-formed: descriptions contain bare `&`
 *     (50 occurrences for C51). Everything here is regex-based on purpose.
 *   - The library is from 2017: STC / STC15 / N76E003 are absent. AT89C52 is the
 *     compatible choice for those parts.
 *
 * Verified end-to-end: a project generated from AT89C52's cdb values (Vendor
 * `Atmel`, `Cpu` from cdb, IROM 0x2000 / IRAM 0x100, no `<DeviceId>`) builds with
 * `0 Error(s), 0 Warning(s)`.
 *
 * @module keil-devices
 */
import { existsSync } from 'node:fs'
import { readFile, readdir, stat, unlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveUv4 } from './keil-core.mjs'
import { parseC51Text, resolveC51IncludeDir } from './keil-symbols.mjs'

export const BUILTIN_DEVICES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), 'devices')

/** Strip the `:id` suffix the exporter appends to vendor names (`Atmel:3`). */
const vendorName = (raw) => String(raw ?? '').replace(/:\d+$/, '').trim()

/** One `<device>` block, tolerant of attribute order and of a missing `core`. */
const DEVICE_RE = /<device\s+name="([^"]*)"([^>]*)>([\s\S]*?)<\/device>/g
const VENDOR_RE = /<vendor\s+name="([^"]+)">([\s\S]*?)<\/vendor>/g
const attr = (attrs, name) => (new RegExp(`${name}="([^"]*)"`).exec(attrs) ?? [])[1] ?? ''
const tag = (body, name) => (new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body) ?? [])[1] ?? ''

/**
 * Parse the XML the official converter produced. Deliberately not an XML parser:
 * the file is malformed (bare `&`), and regex keeps working.
 * @param {string} text
 * @returns {object[]} devices in document order
 */
export function parseDeviceXml(text) {
  const devices = []
  for (const vendorBlock of String(text).matchAll(VENDOR_RE)) {
    const vendor = vendorName(vendorBlock[1])
    const vendorId = (/(?::(\d+))$/.exec(vendorBlock[1]) ?? [])[1] ?? ''
    for (const match of vendorBlock[2].matchAll(DEVICE_RE)) {
      const body = match[3]
      devices.push({
        name: match[1].trim(),
        vendor,
        vendorId,
        core: attr(match[2], 'core'),
        family: attr(match[2], 'family') || 'C51',
        startup: tag(body, 'startup').trim(),
        system: tag(body, 'system').trim(),
        includeFile: tag(body, 'includeFile').trim(),
        includePath: tag(body, 'includePath').trim(),
        description: tag(body, 'description').trim(),
      })
    }
  }
  return devices
}

/**
 * Read the `CPU` and `REGFILE` fields out of `UV4.cdb`.
 *
 * The container is a stream of nodes; a device's fields follow its name record.
 * Rather than re-implement that layout, this scans for the key/value signature
 * (`05 <keylen:u16> <key> <vallen:u16> <value>`) and attributes each hit to the
 * most recent name record (`<kind:01|02> <strlen:u16> <string>`, whose length
 * field sits 2 bytes before the kind byte and equals strlen + 4).
 *
 * @param {Buffer} buffer - the raw .cdb
 * @returns {Map<string, {cpu?: string, regfile?: string}>} keyed by device name
 */
export function scanCdbFields(buffer) {
  const byName = new Map()
  const u16 = (at) => buffer[at] | (buffer[at + 1] << 8)
  const readable = (at, length) => {
    if (at < 0 || at + length > buffer.length) return false
    for (let index = at; index < at + length; index += 1) {
      const byte = buffer[index]
      if (byte < 0x20 || byte > 0x7e) return false
    }
    return true
  }
  const slice = (at, length) => buffer.toString('latin1', at, at + length)

  let current = null
  for (let index = 4; index < buffer.length - 1; index += 1) {
    if (buffer[index] === 0x01 || buffer[index] === 0x02) {
      const length = u16(index + 1)
      if (length > 0 && length < 80 && u16(index - 2) === length + 4 && readable(index + 3, length)) {
        const value = slice(index + 3, length)
        if (buffer[index] === 0x02) {
          current = value
          if (!byName.has(value)) byName.set(value, {})
        }
        index += 2 + length
        continue
      }
    }
    if (buffer[index] === 0x05) {
      const keyLength = u16(index + 1)
      if (keyLength > 0 && keyLength < 20 && readable(index + 3, keyLength)) {
        const key = slice(index + 3, keyLength)
        const valueLength = u16(index + 3 + keyLength)
        if (
          valueLength > 0 &&
          valueLength < 400 &&
          index + 5 + keyLength + valueLength <= buffer.length &&
          readable(index + 5 + keyLength, valueLength)
        ) {
          const value = slice(index + 5 + keyLength, valueLength)
          const record = current ? byName.get(current) : undefined
          if (record && key === 'CPU' && !record.cpu) record.cpu = value
          if (record && key === 'REGFILE' && !record.regfile) record.regfile = value
          index += 4 + keyLength + valueLength
          continue
        }
      }
    }
  }
  return byName
}

/** `IRAM(0-0x7F)` / `IRAM(0 - 0xFF)` -> `0x80` / `0x100`; undefined when absent. */
export function parseMemory(cpu, name) {
  const match = new RegExp(`${name}\\s*\\(\\s*(0x[0-9a-fA-F]+|\\d+)\\s*-\\s*(0x[0-9a-fA-F]+|\\d+)\\s*\\)`).exec(
    String(cpu ?? ''),
  )
  if (!match) return undefined
  const start = Number(match[1])
  const end = Number(match[2])
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined
  return `0x${(end - start + 1).toString(16)}`
}

/** `REGX51.H("Atmel")` -> `REGX51.H`. */
const registerFile = (raw) => String(raw ?? '').replace(/\(.*$/, '').trim()

/**
 * Where the database and its converter live, given the toolchain discovery.
 * @returns {Promise<{ok: boolean, uv4Dir?: string, cdb?: string, converter?: string, error?: string}>}
 */
export async function resolveDeviceDatabase(run) {
  const { uv4 } = await resolveUv4(run)
  if (!uv4) return { ok: false, error: '找不到 UV4.exe（先确认 Keil C51 已安装，或设置 KEIL_UV4_PATH）' }
  const uv4Dir = resolve(uv4, '..')
  const cdb = join(uv4Dir, 'UV4.cdb')
  const converter = join(uv4Dir, 'UVCDB2XML.exe')
  for (const [path, label] of [
    [cdb, 'UV4.cdb'],
    [converter, 'UVCDB2XML.exe'],
  ]) {
    const info = await stat(path).catch(() => undefined)
    if (!info?.isFile()) return { ok: false, error: `${label} 不在 ${uv4Dir}` }
  }
  return { ok: true, uv4Dir, cdb, converter }
}

/**
 * Convert the C51 part of the database to XML and parse it.
 * @param {Function} run - the injected process runner from keil-core.
 * @param {{cdb: string, converter: string}} db
 */
export async function exportDevices(run, db) {
  const output = join(tmpdir(), `keil-devices-${process.pid}-${Date.now().toString(36)}.xml`)
  try {
    const result = await run([db.converter, '-f', db.cdb, '-a', 'C51', output], { graceMs: 30000 })
    if (result.exitCode !== 0) {
      throw new Error(`UVCDB2XML 退出码 ${result.exitCode}: ${(result.stderr || result.stdout || '').trim().slice(0, 300)}`)
    }
    return parseDeviceXml(await readFile(output, 'utf8'))
  } finally {
    await unlink(output).catch(() => undefined)
  }
}

let cache = null
let cdbCache = null

function normalizeDirList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item ?? '').trim()).filter(Boolean)
  if (typeof value === 'string') {
    return value
      .split(delimiter)
      .map((item) => item.trim())
      .filter(Boolean)
  }
  return []
}

function normalizeHexSize(value) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? `0x${Math.floor(value).toString(16)}` : ''
  }
  const raw = String(value).trim()
  if (!raw) return ''
  const parsed = /^0x/i.test(raw) ? Number.parseInt(raw, 16) : Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? `0x${Math.floor(parsed).toString(16)}` : raw
}

function synthesizeCpuString({ iramSize, xramSize, iromSize, clock = 24000000 }) {
  const parts = []
  const addRange = (label, sizeStr) => {
    const norm = normalizeHexSize(sizeStr)
    if (!norm) return
    const bytes = Number(norm)
    if (!Number.isFinite(bytes) || bytes <= 0) return
    parts.push(`${label}(0-0x${(bytes - 1).toString(16).toUpperCase()})`)
  }
  addRange('IRAM', iramSize)
  addRange('XRAM', xramSize)
  addRange('IROM', iromSize)
  if (parts.length && Number.isFinite(Number(clock)) && Number(clock) > 0) {
    parts.push(`CLOCK(${Math.floor(Number(clock))})`)
  }
  return parts.join(' ')
}

/**
 * Synthesize valid C51 `sfr` / `sbit` header declarations from a device's `sfrs` array.
 * Output is directly compatible with `keil-sfr-lookup.mjs` and `keil-symbols.mjs`.
 * @param {Array<object>} sfrs
 * @returns {string}
 */
export function synthesizeHeaderText(sfrs) {
  if (!Array.isArray(sfrs) || sfrs.length === 0) return ''
  const lines = []
  for (const item of sfrs) {
    if (!item || typeof item !== 'object') continue
    const name = String(item.name ?? '').trim()
    if (!name) continue
    const kind = String(item.kind ?? 'sfr').trim().toLowerCase()
    if (kind === 'sbit') {
      const base = String(item.base ?? '').trim()
      const bit = Number(item.bit)
      if (base && Number.isInteger(bit) && bit >= 0 && bit <= 7) {
        lines.push(`sbit ${name} = ${base}^${bit};`)
      } else if (item.address) {
        lines.push(`sbit ${name} = ${String(item.address).trim()}^0;`)
      }
      continue
    }
    const addr = String(item.address ?? '').trim()
    if (addr) lines.push(`sfr ${name} = ${addr};`)
  }
  return lines.length ? `${lines.join('\n')}\n` : ''
}

function getDeviceSynthesizedHeader(device) {
  if (!device || typeof device !== 'object') return ''
  if (typeof device.headerText === 'string' && device.headerText.trim()) return device.headerText
  if (Array.isArray(device.sfrs) && device.sfrs.length > 0) return synthesizeHeaderText(device.sfrs)
  return ''
}

function normalizeJsonDevice(raw, { source, jsonPath, defaults = {} }) {
  if (!raw || typeof raw !== 'object') return null
  const name = String(raw.name ?? '').trim()
  if (!name) return null
  const rawCpu = String(raw.cpu ?? '').trim()
  const iramSize = normalizeHexSize(raw.iramSize) || parseMemory(rawCpu, 'IRAM') || ''
  const iromSize = normalizeHexSize(raw.iromSize) || parseMemory(rawCpu, 'IROM') || ''
  const xramSize = normalizeHexSize(raw.xramSize) || parseMemory(rawCpu, 'XRAM') || '0x0'
  const cpu = rawCpu || synthesizeCpuString({ iramSize, xramSize, iromSize, clock: raw.clock })
  const includeFile = String(raw.includeFile ?? raw.registerFile ?? defaults.includeFile ?? '').trim()
  const registerFileName = String(raw.registerFile ?? includeFile).trim()
  const sfrs = Array.isArray(raw.sfrs)
    ? raw.sfrs
        .filter((s) => s && typeof s === 'object' && String(s.name ?? '').trim())
        .map((s) => ({
          kind: String(s.kind ?? 'sfr').trim().toLowerCase() === 'sbit' ? 'sbit' : 'sfr',
          name: String(s.name).trim(),
          address: String(s.address ?? '').trim(),
          ...(s.base !== undefined ? { base: String(s.base).trim() } : {}),
          ...(s.bit !== undefined ? { bit: Number(s.bit) } : {}),
        }))
    : []
  const headerText =
    typeof raw.headerText === 'string' && raw.headerText.trim()
      ? raw.headerText
      : synthesizeHeaderText(sfrs)
  const hasMemory = raw.hasMemory !== undefined ? Boolean(raw.hasMemory) : Boolean(iramSize)
  const hasRom =
    raw.hasRom !== undefined
      ? Boolean(raw.hasRom)
      : Boolean(iromSize && iromSize !== '0x0')

  return {
    name,
    vendor: String(raw.vendor ?? defaults.vendor ?? '').trim() || 'Generic',
    vendorId: String(raw.vendorId ?? '').trim(),
    core: String(raw.core ?? defaults.core ?? '').trim() || '8051',
    family: String(raw.family ?? defaults.family ?? '').trim() || 'C51',
    startup: String(raw.startup ?? '').trim(),
    system: String(raw.system ?? '').trim(),
    includeFile,
    includePath: String(raw.includePath ?? defaults.includePath ?? '').trim(),
    description: String(raw.description ?? '').trim(),
    cpu,
    registerFile: registerFileName,
    iromSize,
    iramSize,
    xramSize,
    hasMemory,
    hasRom,
    sfrs,
    headerText,
    source,
    jsonPath,
  }
}

/**
 * Walk up from `start` to the nearest ancestor holding `.git` (matching
 * `findProjectRoot` semantics in `keil-skills.mjs` without adding an import).
 */
function findGitProjectRoot(start, maxWalk = 8) {
  let current = resolve(String(start))
  for (let depth = 0; depth <= maxWalk; depth += 1) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return resolve(String(start))
}

/**
 * Resolve all JSON device directories in precedence order (lowest to highest):
 *   1. Built-in `devices/`
 *   2. User `~/.keil-ai/devices/`
 *   3. `process.env.KEIL_DEVICES_DIR`
 *   4. Project `<gitRoot>/.keil-ide/devices/` (if inside a `.git` repo) & `<projectDir>/.keil-ide/devices/`
 *   5. `options.customDirs`
 */
export function resolveJsonDeviceDirs(options = {}) {
  const userHome = String(options.userHome ?? '').trim() || homedir()
  const builtinDir = String(options.builtinDir ?? '').trim() || BUILTIN_DEVICES_DIR
  const candidates = [
    { dir: builtinDir, source: 'builtin-json' },
    { dir: join(userHome, '.keil-ai', 'devices'), source: 'user-json' },
  ]
  for (const envDir of normalizeDirList(process.env.KEIL_DEVICES_DIR ?? '')) {
    candidates.push({ dir: envDir, source: 'env-json' })
  }
  if (options.projectDir) {
    const absProjectDir = resolve(String(options.projectDir))
    const gitRoot = findGitProjectRoot(absProjectDir)
    if (gitRoot && gitRoot !== absProjectDir) {
      candidates.push({ dir: join(gitRoot, '.keil-ide', 'devices'), source: 'project-json' })
    }
    candidates.push({ dir: join(absProjectDir, '.keil-ide', 'devices'), source: 'project-json' })
  }
  for (const customDir of normalizeDirList(options.customDirs)) {
    candidates.push({ dir: customDir, source: 'custom-json' })
  }

  // Deduplicate by resolved path, keeping the highest-precedence entry.
  const byResolved = new Map()
  for (const entry of candidates) {
    const abs = resolve(entry.dir)
    const key = process.platform === 'win32' ? abs.toLowerCase() : abs
    if (byResolved.has(key)) byResolved.delete(key)
    byResolved.set(key, { dir: abs, source: entry.source })
  }
  return [...byResolved.values()]
}

/**
 * Discover all `.json` device files across configured directories with stat metadata.
 */
export async function discoverJsonDeviceFiles(options = {}) {
  const dirs = resolveJsonDeviceDirs(options)
  const files = []
  for (const { dir, source } of dirs) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    const jsonNames = entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.json'))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b))
    for (const name of jsonNames) {
      const filePath = join(dir, name)
      const info = await stat(filePath).catch(() => undefined)
      if (!info?.isFile()) continue
      files.push({
        path: filePath,
        source,
        mtimeMs: info.mtimeMs,
        size: info.size,
      })
    }
  }
  return files
}

async function readJsonDeviceFile(fileMeta) {
  const raw = await readFile(fileMeta.path, 'utf8')
  const parsed = JSON.parse(raw)
  let list = []
  let defaults = {}
  if (Array.isArray(parsed)) {
    list = parsed
  } else if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed.devices)) {
      list = parsed.devices
      defaults = {
        vendor: parsed.vendor,
        family: parsed.family,
        core: parsed.core,
        includeFile: parsed.includeFile,
        includePath: parsed.includePath,
      }
    } else if (parsed.name) {
      list = [parsed]
    }
  }
  return list
    .map((entry) => normalizeJsonDevice(entry, { source: fileMeta.source, jsonPath: fileMeta.path, defaults }))
    .filter(Boolean)
}

/**
 * Load (and cache) the C51 device library, merging Keil `UV4.cdb` (when present)
 * with built-in and extensible JSON device definitions (`devices/*.json`,
 * `~/.keil-ai/devices/*.json`, `<projectDir>/.keil-ide/devices/*.json`,
 * `KEIL_DEVICES_DIR`, and `options.customDirs`).
 *
 * When `UV4.cdb` is absent, returns `{ ok: true, dbPath: 'builtin-json', ... }`
 * from the JSON device packs instead of failing.
 *
 * @param {Function} run
 * @param {{force?: boolean, projectDir?: string, customDirs?: string|string[], userHome?: string, builtinDir?: string, skipCdb?: boolean, resolveDatabase?: Function}} [options]
 * @returns {Promise<object>} `{ ok, devices, vendors, byName, dbPath, exportedAt, jsonFiles, warnings?, error? }`
 */
export async function loadDeviceLibrary(run, options = {}) {
  const resolveDb = typeof options.resolveDatabase === 'function' ? options.resolveDatabase : resolveDeviceDatabase
  let db = { ok: false }
  let cdbInfo
  if (!options.skipCdb) {
    db = await resolveDb(run).catch(() => ({ ok: false }))
    if (db.ok && db.cdb) {
      cdbInfo = await stat(db.cdb).catch(() => undefined)
      if (!cdbInfo?.isFile()) db = { ok: false }
    }
  }

  const cdbStamp = db.ok && cdbInfo ? `${db.cdb}|${cdbInfo.mtimeMs}|${cdbInfo.size}` : 'no-cdb'
  const jsonFiles = await discoverJsonDeviceFiles(options)
  const absProjectDir = options.projectDir ? resolve(String(options.projectDir)) : ''
  const gitRoot = absProjectDir ? findGitProjectRoot(absProjectDir) : ''
  const key = JSON.stringify({
    cdbStamp,
    projectDir: absProjectDir,
    gitRoot,
    envDir: String(process.env.KEIL_DEVICES_DIR ?? ''),
    userHome: String(options.userHome ?? ''),
    builtinDir: String(options.builtinDir ?? BUILTIN_DEVICES_DIR),
    customDirs: normalizeDirList(options.customDirs).map((d) => resolve(d)),
    json: jsonFiles.map((f) => [f.path, f.mtimeMs, f.size]),
  })

  if (!options.force && cache && cache.key === key) return cache.value

  const warnings = []
  let cdbEntries = []
  let cdbLoaded = false
  if (db.ok && cdbInfo) {
    if (!options.force && cdbCache && cdbCache.key === cdbStamp) {
      cdbEntries = cdbCache.entries
      cdbLoaded = true
    } else {
      try {
        const devices = await exportDevices(run, db)
        const cdbFields = scanCdbFields(await readFile(db.cdb))
        cdbEntries = devices.map((device) => {
          const fields = cdbFields.get(device.name) ?? {}
          const cpu = fields.cpu ?? ''
          const header = device.includeFile || registerFile(fields.regfile)
          return {
            ...device,
            cpu,
            registerFile: registerFile(fields.regfile) || header,
            iromSize: parseMemory(cpu, 'IROM') ?? '',
            iramSize: parseMemory(cpu, 'IRAM') ?? '',
            xramSize: parseMemory(cpu, 'XRAM') ?? '0x0',
            // The linker's fatal check is RAMSIZE (`L228`), so RAM is what a project
            // needs; 268 real C51 parts (external-ROM designs) legitimately have no
            // IROM, and `IRO 0x0` builds (measured).
            hasMemory: Boolean(parseMemory(cpu, 'IRAM')),
            hasRom: Boolean(parseMemory(cpu, 'IROM')),
            source: 'uv4-cdb',
          }
        })
        cdbCache = { key: cdbStamp, entries: cdbEntries }
        cdbLoaded = true
      } catch (error) {
        warnings.push(`UV4.cdb 器件库读取失败，已回退到 JSON 器件库: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  const byName = new Map()
  for (const entry of cdbEntries) {
    // Names are unique across the C51 set (measured), but keep the first anyway.
    if (!byName.has(entry.name)) byName.set(entry.name, entry)
  }

  let jsonLoadedCount = 0
  for (const fileMeta of jsonFiles) {
    try {
      const entries = await readJsonDeviceFile(fileMeta)
      for (const entry of entries) {
        byName.set(entry.name, entry)
        jsonLoadedCount += 1
      }
    } catch (error) {
      warnings.push(`${fileMeta.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (!cdbLoaded && byName.size === 0 && warnings.length > 0) {
    return {
      ok: false,
      error: `器件库读取失败: ${warnings[0]}`,
      devices: [],
      vendors: [],
      byName: new Map(),
    }
  }

  const counts = new Map()
  for (const device of byName.values()) counts.set(device.vendor, (counts.get(device.vendor) ?? 0) + 1)
  const vendors = [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((left, right) => left.name.localeCompare(right.name))

  const value = {
    ok: true,
    dbPath: cdbLoaded ? db.cdb : 'builtin-json',
    uv4Dir: cdbLoaded ? db.uv4Dir : '',
    exportedAt: new Date().toISOString(),
    devices: [...byName.values()],
    vendors,
    byName,
    jsonFiles: jsonFiles.map((f) => f.path),
    jsonDeviceCount: jsonLoadedCount,
    ...(warnings.length ? { warnings } : {}),
  }
  cache = { key, value }
  return value
}

/**
 * The subset `keil-project.mjs` needs to write a correct `<TargetOption>`.
 * `deviceId` is intentionally absent: the exporter does not provide it and
 * `UV4 -b` builds without it (measured).
 */
export function deviceProjectFields(device) {
  return {
    device: device.name,
    vendor: device.vendor,
    cpu: device.cpu,
    // The exporter does not expose µVision's numeric DeviceId. Emitting the
    // default's 2976 here would be a lie about a different chip, and the XML
    // generator omits the tag when it is empty (UV4 -b builds without it).
    deviceId: '',
    registerFile: device.registerFile || device.includeFile,
    // 0x0 is explicit, not a guess: µVision accepts it (measured) and it is the
    // honest value for the external-ROM parts that have no on-chip IROM.
    iromSize: device.iromSize || '0x0',
    iramSize: device.iramSize,
    xramSize: device.xramSize || '0x0',
  }
}

/**
 * Read one device's header (SFR definitions) from the user's C51 install,
 * or return the synthesized headerText from JSON device definitions when C51
 * `INC` is unavailable or `device.source !== 'uv4-cdb'`.
 * @returns {Promise<{ok: boolean, path?: string, text?: string, source?: string, error?: string}>}
 */
export async function readDeviceHeader(run, device, { maxBytes = 256 * 1024 } = {}) {
  const synth = getDeviceSynthesizedHeader(device)
  if (device?.source && device.source !== 'uv4-cdb' && synth) {
    return {
      ok: true,
      path: device.jsonPath || device.includeFile || `${device.name}.h`,
      text: synth,
      source: device.source,
    }
  }
  if (!device?.includeFile) {
    if (synth) {
      return {
        ok: true,
        path: device.jsonPath || `${device.name}.h`,
        text: synth,
        source: device.source || 'json-fallback',
      }
    }
    return { ok: false, error: '该器件没有头文件字段' }
  }
  const include = await resolveC51IncludeDir(run)
  if (!include.dir) {
    if (synth) {
      return {
        ok: true,
        path: device.jsonPath || device.includeFile || `${device.name}.h`,
        text: synth,
        source: device.source || 'json-fallback',
      }
    }
    return { ok: false, error: '找不到 C51\\INC 目录' }
  }
  const relative = join(device.includePath || '', device.includeFile)
  const target = resolve(include.dir, relative)
  const root = resolve(include.dir)
  if (target !== root && !target.startsWith(root + sep)) {
    return { ok: false, error: '头文件路径越界（已拒绝）' }
  }
  const info = await stat(target).catch(() => undefined)
  if (!info?.isFile()) {
    if (synth) {
      return {
        ok: true,
        path: device.jsonPath || device.includeFile || `${device.name}.h`,
        text: synth,
        source: device.source || 'json-fallback',
      }
    }
    return { ok: false, path: target, error: `头文件不存在: ${target}` }
  }
  if (info.size > maxBytes) return { ok: false, path: target, error: `头文件过大（${info.size} 字节）` }
  return { ok: true, path: target, text: await readFile(target, 'utf8'), source: 'uv4-cdb' }
}

/** SFR / sbit names declared by a device header (for prompts, not for editing). */
export function headerSfrNames(text) {
  const parsed = parseC51Text(String(text ?? ''), { file: '', from: 'header' })
  return parsed.symbols
    .filter((symbol) => symbol.kind === 'sfr' || symbol.kind === 'sbit')
    .map((symbol) => symbol.name)
}

/** A compact one-device description for the AI prompt. */
export function deviceBrief(device, { sfr = [], maxDescription = 600 } = {}) {
  const memory = device.hasMemory
    ? `ROM ${device.hasRom ? device.iromSize : '无（外部程序存储器）'} / RAM ${device.iramSize}`
    : 'ROM/RAM 未取到'
  const description = String(device.description ?? '').replace(/\s+/g, ' ').slice(0, maxDescription)
  return [
    `${device.name}（${device.vendor}，${device.family}）— ${memory}`,
    device.includeFile ? `头文件: ${device.includeFile}${device.includePath ? `（${device.includePath}）` : ''}` : '',
    description ? `描述: ${description}` : '',
    sfr.length ? `SFR/位: ${sfr.slice(0, 40).join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

/**
 * Device names mentioned by the user in a prompt. Word-boundary matched so that
 * `AT89C51` does not fire inside `AT89C51RC2`, and capped so a long prompt cannot
 * pull in dozens of devices.
 * @returns {object[]} up to `limit` devices
 */
export function findMentionedDevices(prompt, devices, { limit = 3 } = {}) {
  const text = String(prompt ?? '').toLowerCase()
  if (!text) return []
  const hits = []
  for (const device of devices) {
    const needle = device.name.toLowerCase()
    if (needle.length < 4) continue
    let from = text.indexOf(needle)
    while (from !== -1) {
      const before = text[from - 1] ?? ''
      const after = text[from + needle.length] ?? ''
      if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) {
        hits.push({ device, at: from })
        break
      }
      from = text.indexOf(needle, from + 1)
    }
  }
  // Prompt order, not library order: "AT89C52 和 AT89C51RC2" should list AT89C52 first.
  return hits
    .sort((left, right) => left.at - right.at)
    .slice(0, limit)
    .map((hit) => hit.device)
}
