/**
 * Proteus (`.pdsprj` / XML) project inspection, `.hex` firmware binding,
 * local `PDS.EXE` discovery, and simulation launch helpers for Fixpoint.
 *
 * Adapted from `d:\program\proteus-bridge` with async FS operations,
 * Zip Slip containment validation, pre-write backups, and injectable seams
 * (`run`, `spawnImpl`, `unzipImpl`, `zipImpl`) for pure-Node unit tests.
 *
 * @module keil-proteus
 */
import { execFile, spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { makeNodeRunner, readRegSz } from './keil-core.mjs'

const execFileAsync = promisify(execFile)

const PROTEUS_REG_KEYS = [
  'HKLM\\SOFTWARE\\WOW6432Node\\Labcenter Electronics\\Proteus 8 Professional',
  'HKLM\\SOFTWARE\\Labcenter Electronics\\Proteus 8 Professional',
  'HKCU\\SOFTWARE\\Labcenter Electronics\\Proteus 8 Professional',
]

export const PROTEUS_FALLBACKS = [
  'C:\\Program Files\\Labcenter Electronics\\Proteus 8 Professional\\BIN\\PDS.EXE',
  'C:\\Program Files (x86)\\Labcenter Electronics\\Proteus 8 Professional\\BIN\\PDS.EXE',
  'E:\\qrs\\software\\Proteus 8 Professional\\BIN\\PDS.EXE',
]

function escapeXmlAttr(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function unescapeXml(value) {
  return String(value)
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

function parseAttr(tagText, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i')
  const m = tagText.match(re)
  return m ? unescapeXml(m[2] ?? m[3] ?? '') : ''
}

function isZipBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04
}

function isPathWithin(root, candidate) {
  const ci = process.platform === 'win32' || /^[A-Za-z]:/.test(root) || /^[A-Za-z]:/.test(candidate)
  const normRoot = ci ? root.toLowerCase() : root
  const normCandidate = ci ? candidate.toLowerCase() : candidate
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`
  return normCandidate === normRoot || normCandidate.startsWith(prefix)
}

function assertSafeZipEntryName(entryName) {
  const name = String(entryName ?? '')
  if (!name || name.includes('\0')) {
    throw new Error(`Zip Slip detected: invalid empty/null ZIP entry`)
  }
  const normalized = name.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`Zip Slip detected: absolute ZIP entry "${name}"`)
  }
  const segments = normalized.split('/')
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`Zip Slip detected: path traversal in ZIP entry "${name}"`)
  }
}

/**
 * Inspect ZIP central directory / local file headers (when present) to catch
 * Zip Slip traversal entries before extraction.
 */
function validateZipArchiveEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 30) return

  // Prefer Central Directory via EOCD (PK\x05\x06) when present.
  const minEocd = Math.max(0, buf.length - 65557)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= minEocd; i -= 1) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset !== -1) {
    const cdSize = buf.readUInt32LE(eocdOffset + 12)
    const cdOffset = buf.readUInt32LE(eocdOffset + 16)
    let cursor = cdOffset
    const end = Math.min(buf.length, cdOffset + cdSize)
    while (cursor + 46 <= end) {
      if (buf.readUInt32LE(cursor) !== 0x02014b50) break
      const nameLen = buf.readUInt16LE(cursor + 28)
      const extraLen = buf.readUInt16LE(cursor + 30)
      const commentLen = buf.readUInt16LE(cursor + 32)
      if (cursor + 46 + nameLen > buf.length) break
      const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
      assertSafeZipEntryName(name)
      cursor += 46 + nameLen + extraLen + commentLen
    }
    return
  }

  // Fallback: inspect Local File Headers (PK\x03\x04) when well-formed.
  let offset = 0
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const compMethod = buf.readUInt16LE(offset + 8)
    const compSize = buf.readUInt32LE(offset + 18)
    const nameLen = buf.readUInt16LE(offset + 26)
    const extraLen = buf.readUInt16LE(offset + 28)
    if (compMethod > 99 || nameLen === 0 || nameLen > 1024 || offset + 30 + nameLen > buf.length) {
      break
    }
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8')
    assertSafeZipEntryName(name)
    const nextOffset = offset + 30 + nameLen + extraLen + compSize
    if (nextOffset <= offset || nextOffset > buf.length) break
    offset = nextOffset
  }
}

async function collectXmlFilesSafe(extractDir) {
  const rootResolved = resolve(extractDir)
  const rootReal = await realpath(rootResolved)
  const xmlFiles = []

  async function walk(dir, depth) {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      assertSafeZipEntryName(entry.name)
      const full = resolve(dir, entry.name)
      if (!isPathWithin(rootResolved, full)) {
        throw new Error(`Zip Slip detected: "${entry.name}" escapes extraction directory`)
      }
      const realFull = await realpath(full)
      if (!isPathWithin(rootReal, realFull)) {
        throw new Error(`Zip Slip detected: symlink "${entry.name}" escapes extraction directory`)
      }
      if (entry.isDirectory()) {
        await walk(full, depth + 1)
      } else if (entry.isFile() && /\.xml$/i.test(entry.name)) {
        const rel = full.slice(rootResolved.length).replace(/^[\\/]+/, '').replace(/\\/g, '/')
        xmlFiles.push({ path: full, rel, name: entry.name, depth })
      }
    }
  }

  await walk(rootResolved, 0)
  return xmlFiles
}

function selectPreferredXmlEntry(xmlFiles) {
  if (!xmlFiles.length) return null
  const sorted = [...xmlFiles].sort((a, b) => {
    const aIsProj = a.name.toUpperCase() === 'PROJECT.XML' ? 0 : 1
    const bIsProj = b.name.toUpperCase() === 'PROJECT.XML' ? 0 : 1
    if (aIsProj !== bIsProj) return aIsProj - bIsProj
    if (a.depth !== b.depth) return a.depth - b.depth
    return a.rel.localeCompare(b.rel)
  })
  return sorted[0]
}

function quotePsSingle(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

async function defaultUnzipImpl({ zipPath, extractDir, projectFile }) {
  await copyFile(projectFile, zipPath)
  await mkdir(extractDir, { recursive: true })
  const cmd = `Expand-Archive -LiteralPath ${quotePsSingle(zipPath)} -DestinationPath ${quotePsSingle(extractDir)} -Force`
  await execFileAsync('powershell', ['-NoProfile', '-Command', cmd], {
    windowsHide: true,
    timeout: 15000,
  })
}

async function defaultZipImpl({ extractDir, zipPath }) {
  const cmd = `Compress-Archive -Path (Join-Path ${quotePsSingle(extractDir)} '*') -DestinationPath ${quotePsSingle(zipPath)} -Force`
  await execFileAsync('powershell', ['-NoProfile', '-Command', cmd], {
    windowsHide: true,
    timeout: 15000,
  })
}

async function createPreWriteBackup(targetFile, existingBuffer, backup = { enabled: true, dir: '' }, projectDir = '') {
  if (!existingBuffer || backup?.enabled === false) return ''
  const baseDir = projectDir ? resolve(String(projectDir)) : dirname(resolve(targetFile))
  const backupDir = backup?.dir ? resolve(String(backup.dir)) : join(baseDir, '.backups')
  await mkdir(backupDir, { recursive: true })
  const base = basename(targetFile)
  let backupPath = join(backupDir, `${Date.now()}-${base}`)
  let suffix = 1
  while (await stat(backupPath).then(() => true, () => false)) {
    backupPath = join(backupDir, `${Date.now()}-${suffix}-${base}`)
    suffix += 1
  }
  await writeFile(backupPath, existingBuffer)
  return backupPath
}

/**
 * Parse Proteus project XML text to extract MCU components, clock frequency,
 * bound PROGRAM/HEX firmware path, and top-level properties.
 *
 * @param {string} xmlText
 * @returns {{ mcus: Array<{ ref: string, name: string, clock: string|null, firmware: string|null }>, clock: string|null, firmware: string|null, properties: Record<string, string> }}
 */
export function parseProteusProjectXml(xmlText) {
  if (typeof xmlText !== 'string' || !xmlText.trim()) {
    throw new Error('XML 内容为空')
  }

  const properties = {}
  const propTagRe = /<PROPERTY\b([^>]*)(?:\/>|>([\s\S]*?)<\/PROPERTY>)/gi
  for (const m of xmlText.matchAll(propTagRe)) {
    const attrs = m[1] || ''
    const name = parseAttr(attrs, 'NAME').toUpperCase()
    const val = parseAttr(attrs, 'VALUE') || unescapeXml((m[2] || '').trim())
    if (name && val) properties[name] = val
  }

  const progTag = xmlText.match(/<(PROGRAM|HEX)\b[^>]*>([\s\S]*?)<\/\1>/i)
  if (progTag && progTag[2]?.trim()) {
    properties[progTag[1].toUpperCase()] = unescapeXml(progTag[2].trim())
  }

  const mcus = []
  const compRe = /<(COMPONENT|MCU|DEVICE)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/gi
  for (const m of xmlText.matchAll(compRe)) {
    const attrs = m[2] || ''
    const body = m[3] || ''
    const ref = parseAttr(attrs, 'REF') || parseAttr(attrs, 'ID') || 'U?'
    const name = parseAttr(attrs, 'NAME') || parseAttr(attrs, 'PART') || parseAttr(attrs, 'DEVICE') || 'UNKNOWN'

    let clock = parseAttr(attrs, 'CLOCK') || null
    let firmware = parseAttr(attrs, 'PROGRAM') || parseAttr(attrs, 'HEX') || null

    if (body) {
      for (const pm of body.matchAll(propTagRe)) {
        const pName = parseAttr(pm[1] || '', 'NAME').toUpperCase()
        const pVal = parseAttr(pm[1] || '', 'VALUE') || unescapeXml((pm[2] || '').trim())
        if ((pName === 'CLOCK' || pName === 'FREQUENCY') && pVal) clock = pVal
        if ((pName === 'PROGRAM' || pName === 'HEX') && pVal) firmware = pVal
      }

      const bodyProg = body.match(/<(PROGRAM|HEX)\b[^>]*>([\s\S]*?)<\/\1>/i)
      if (bodyProg && bodyProg[2]?.trim()) {
        firmware = unescapeXml(bodyProg[2].trim())
      }
    }

    const isMcu = /AT89|STC|STM32|ATMEGA|PIC|ESP|8051|CORTEX|MCU/i.test(name) || Boolean(firmware) || Boolean(clock)
    if (isMcu) {
      mcus.push({ ref, name, clock, firmware })
    }
  }

  const clock = mcus.find((c) => c.clock)?.clock || properties.CLOCK || properties.FREQUENCY || null
  const firmware = mcus.find((c) => c.firmware)?.firmware || properties.PROGRAM || properties.HEX || null

  return { mcus, clock, firmware, properties }
}

/**
 * Safely update or inject a `.hex` firmware path into Proteus project XML.
 *
 * @param {string} xmlText
 * @param {string} hexPath
 * @returns {string}
 */
export function bindHexToProjectXml(xmlText, hexPath) {
  if (typeof xmlText !== 'string' || !xmlText.trim()) {
    throw new Error('XML 内容为空')
  }
  const cleanHex = String(hexPath || '').trim()
  if (!/\.hex$/i.test(cleanHex)) {
    throw new Error(`固件文件必须为 .hex 格式: ${cleanHex || '(empty)'}`)
  }

  const escaped = escapeXmlAttr(cleanHex)
  const propAttrRe = /(<PROPERTY\b[^>]*\bNAME\s*=\s*["'](?:PROGRAM|HEX)["'][^>]*\bVALUE\s*=\s*)(["'])[^"']*\2/i
  if (propAttrRe.test(xmlText)) {
    return xmlText.replace(propAttrRe, `$1"${escaped}"`)
  }

  const propAttrRevRe = /(<PROPERTY\b[^>]*\bVALUE\s*=\s*)(["'])[^"']*\2([^>]*\bNAME\s*=\s*["'](?:PROGRAM|HEX)["'][^>]*)/i
  if (propAttrRevRe.test(xmlText)) {
    return xmlText.replace(propAttrRevRe, `$1"${escaped}"$3`)
  }

  const tagRe = /(<(PROGRAM|HEX)\b[^>]*>)[\s\S]*?(<\/\2>)/i
  if (tagRe.test(xmlText)) {
    return xmlText.replace(tagRe, `$1${escaped}$3`)
  }

  const injection = `<PROPERTY NAME="PROGRAM" VALUE="${escaped}"/>`
  if (/<\/COMPONENT>/i.test(xmlText)) {
    return xmlText.replace(/<\/COMPONENT>/i, `  ${injection}\n</COMPONENT>`)
  }
  if (/<\/PROPERTIES>/i.test(xmlText)) {
    return xmlText.replace(/<\/PROPERTIES>/i, `  ${injection}\n</PROPERTIES>`)
  }
  if (/<\/PROJECT>/i.test(xmlText)) {
    return xmlText.replace(/<\/PROJECT>/i, `  ${injection}\n</PROJECT>`)
  }
  return `${xmlText.trimEnd()}\n${injection}\n`
}

/**
 * Inspect a `.pdsprj` (ZIP container or plain XML) or `.xml` Proteus project file.
 *
 * @param {string} filePath
 * @param {{ unzipImpl?: Function }} [options]
 * @returns {Promise<object>}
 */
export async function inspectProteusProject(filePath, { unzipImpl = defaultUnzipImpl } = {}) {
  const cleanPath = String(filePath ?? '').trim()
  const st = cleanPath ? await stat(cleanPath).catch(() => null) : null
  if (!st || !st.isFile()) {
    const err = new Error(`工程文件不存在: ${cleanPath || '(empty)'}`)
    err.code = 'NOT_FOUND'
    throw err
  }

  const buf = await readFile(cleanPath)
  const isZip = isZipBuffer(buf)

  let xmlText = ''
  let xmlEntry = ''
  if (isZip) {
    validateZipArchiveEntries(buf)
    const tmpDir = await mkdtemp(join(tmpdir(), 'fixpoint-pdsprj-'))
    try {
      const zipPath = join(tmpDir, 'project.zip')
      const extractDir = join(tmpDir, 'out')
      await mkdir(extractDir, { recursive: true })
      await unzipImpl({ zipPath, extractDir, projectFile: cleanPath })
      const xmlFiles = await collectXmlFilesSafe(extractDir)
      const chosen = selectPreferredXmlEntry(xmlFiles)
      if (!chosen) {
        throw new Error('ZIP 容器内未找到 XML 工程描述文件')
      }
      xmlEntry = chosen.rel
      xmlText = await readFile(chosen.path, 'utf8')
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
  } else {
    xmlText = buf.toString('utf8')
  }

  return {
    ok: true,
    filePath: cleanPath,
    format: isZip ? 'pdsprj-zip' : 'xml',
    ...(xmlEntry ? { xmlEntry } : {}),
    ...parseProteusProjectXml(xmlText),
  }
}

/**
 * Bind a `.hex` firmware path into a Proteus `.pdsprj` (ZIP or plain XML) project,
 * creating a pre-write backup unless `dryRun` is true or backups are disabled.
 *
 * @param {object} options
 * @returns {Promise<object>}
 */
export async function bindHexToProteusProject({
  projectFile,
  hexPath,
  dryRun = false,
  backup = { enabled: true, dir: '' },
  projectDir = '',
  unzipImpl = defaultUnzipImpl,
  zipImpl = defaultZipImpl,
} = {}) {
  const cleanProject = String(projectFile ?? '').trim()
  const st = cleanProject ? await stat(cleanProject).catch(() => null) : null
  if (!st || !st.isFile()) {
    const err = new Error(`工程文件不存在: ${cleanProject || '(empty)'}`)
    err.code = 'NOT_FOUND'
    throw err
  }

  const cleanHex = String(hexPath ?? '').trim()
  if (!/\.hex$/i.test(cleanHex)) {
    throw new Error(`固件文件必须为 .hex 格式: ${cleanHex || '(empty)'}`)
  }

  const existingBuffer = await readFile(cleanProject)
  const isZip = isZipBuffer(existingBuffer)
  let updatedXml = ''
  let xmlEntry = ''
  let backupPath = ''

  if (isZip) {
    validateZipArchiveEntries(existingBuffer)
    const tmpDir = await mkdtemp(join(tmpdir(), 'fixpoint-pdsprj-bind-'))
    try {
      const zipPath = join(tmpDir, 'project.zip')
      const extractDir = join(tmpDir, 'out')
      await mkdir(extractDir, { recursive: true })
      await unzipImpl({ zipPath, extractDir, projectFile: cleanProject })
      const xmlFiles = await collectXmlFilesSafe(extractDir)
      const chosen = selectPreferredXmlEntry(xmlFiles)
      if (!chosen) {
        throw new Error('ZIP 容器内未找到 XML 工程描述文件')
      }
      xmlEntry = chosen.rel
      const originalXml = await readFile(chosen.path, 'utf8')
      updatedXml = bindHexToProjectXml(originalXml, cleanHex)

      if (!dryRun) {
        backupPath = await createPreWriteBackup(cleanProject, existingBuffer, backup, projectDir)
        await writeFile(chosen.path, updatedXml, 'utf8')
        const repackedZip = join(tmpDir, 'repacked.zip')
        await zipImpl({ extractDir, zipPath: repackedZip, projectFile: cleanProject })
        const repackedExists = await stat(repackedZip).then((s) => s.isFile(), () => false)
        if (repackedExists) {
          await copyFile(repackedZip, cleanProject)
        }
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
  } else {
    const originalXml = existingBuffer.toString('utf8')
    updatedXml = bindHexToProjectXml(originalXml, cleanHex)
    if (!dryRun) {
      backupPath = await createPreWriteBackup(cleanProject, existingBuffer, backup, projectDir)
      await writeFile(cleanProject, updatedXml, 'utf8')
    }
  }

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    projectFile: cleanProject,
    format: isZip ? 'pdsprj-zip' : 'xml',
    ...(xmlEntry ? { xmlEntry } : {}),
    hexPath: cleanHex,
    backup: backupPath,
    xmlBytes: Buffer.byteLength(updatedXml, 'utf8'),
    ...parseProteusProjectXml(updatedXml),
  }
}

function normalizeRegPdsCandidate(regValue) {
  const val = String(regValue ?? '').trim()
  if (!val) return ''
  if (/pds\.exe$/i.test(val)) return val
  if (/[\\/]bin$/i.test(val)) return join(val, 'PDS.EXE')
  return join(val, 'BIN', 'PDS.EXE')
}

/**
 * Safely probe for local Proteus (`PDS.EXE`) without ever throwing when absent.
 *
 * @param {object} [options]
 * @returns {Promise<{ available: boolean, running: boolean, pdsPath: string, source: string, tried: string[], friendlyMessage: string }>}
 */
export async function discoverProteus({ explicitPath = '', run = makeNodeRunner(), checkRunning = true } = {}) {
  const candidates = []
  const push = (value, source) => {
    const trimmed = String(value ?? '').trim()
    if (!trimmed) return
    candidates.push([trimmed, source])
  }

  push(explicitPath, 'config')
  push(process.env.PROTEUS_PDS_PATH, 'env:PROTEUS_PDS_PATH')

  if (typeof run === 'function') {
    for (const key of PROTEUS_REG_KEYS) {
      for (const valueName of ['BIN', 'InstallDir', 'Path', '']) {
        try {
          const val = await readRegSz(run, key, valueName)
          const pdsCandidate = normalizeRegPdsCandidate(val)
          if (pdsCandidate) push(pdsCandidate, 'registry')
        } catch {
          // Best-effort registry probe; never fail discovery.
        }
      }
    }
  }

  for (const fallback of PROTEUS_FALLBACKS) {
    push(fallback, 'fallback')
  }

  const tried = []
  let pdsPath = ''
  let source = ''
  for (const [candidate, candSource] of candidates) {
    if (tried.includes(candidate)) continue
    tried.push(candidate)
    try {
      const info = await stat(candidate)
      if (info.isFile()) {
        pdsPath = candidate
        source = candSource
        break
      }
    } catch {
      // continue probing
    }
  }

  let running = false
  if (checkRunning && typeof run === 'function' && (process.platform === 'win32' || pdsPath)) {
    try {
      const out = await run(['tasklist', '/FI', 'IMAGENAME eq PDS.EXE', '/FO', 'CSV', '/NH'], { graceMs: 2000 })
      const text = `${out?.stdout ?? ''}\n${out?.stderr ?? ''}`
      if (/pds\.exe/i.test(text)) running = true
    } catch {
      // Non-fatal if tasklist is unavailable or blocked.
    }
  }

  const available = Boolean(pdsPath)
  const friendlyMessage = available
    ? running
      ? `Proteus (${basename(pdsPath)}) 正在运行`
      : `已检测到本地 Proteus (${pdsPath})`
    : `未检测到本地 Proteus (PDS.EXE)；您仍可离线检查和绑定 .pdsprj/.hex 文件，启动图形仿真需本机安装 Proteus 8`

  return {
    available,
    running,
    pdsPath,
    source,
    tried,
    friendlyMessage,
  }
}

/**
 * Launch Proteus (`PDS.EXE`), optionally opening a `.pdsprj` project file.
 * Distinguishes missing Proteus (`PROTEUS_UNAVAILABLE`), missing non-empty
 * `pdsprjPath` (`NOT_FOUND`), and empty `pdsprjPath` (bare `PDS.EXE` launch).
 *
 * @param {object} [options]
 * @returns {Promise<object>}
 */
export async function launchProteusSimulation({
  pdsprjPath = '',
  explicitPdsPath = '',
  run = makeNodeRunner(),
  spawnImpl = spawn,
} = {}) {
  const probe = await discoverProteus({ explicitPath: explicitPdsPath, run, checkRunning: false })
  if (!probe.available) {
    return {
      ok: false,
      code: 'PROTEUS_UNAVAILABLE',
      error: probe.friendlyMessage,
      friendlyMessage: probe.friendlyMessage,
      tried: probe.tried,
    }
  }

  const targetProject = String(pdsprjPath ?? '').trim()
  if (targetProject !== '') {
    const st = await stat(targetProject).catch(() => null)
    if (!st || !st.isFile()) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        error: `Proteus 工程文件不存在: ${targetProject}`,
      }
    }
  }

  const args = targetProject ? [targetProject] : []
  try {
    const child = spawnImpl(probe.pdsPath, args, {
      detached: true,
      windowsHide: false,
      stdio: 'ignore',
    })
    child?.unref?.()
    return {
      ok: true,
      pdsPath: probe.pdsPath,
      pdsprjPath: targetProject,
      pid: child?.pid ?? null,
    }
  } catch (err) {
    return {
      ok: false,
      code: 'LAUNCH_FAILED',
      error: `启动 Proteus 失败: ${err?.message || String(err)}`,
    }
  }
}
