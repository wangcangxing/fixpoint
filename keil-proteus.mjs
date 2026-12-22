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
import { spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { crc32 as zlibCrc32, deflateRawSync, inflateRawSync } from 'node:zlib'
import { makeNodeRunner, readRegSz } from './keil-core.mjs'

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
export function validateZipArchiveEntries(buf) {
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
    const totalEntries = buf.readUInt16LE(eocdOffset + 10)
    const cdSize = buf.readUInt32LE(eocdOffset + 12)
    const cdOffset = buf.readUInt32LE(eocdOffset + 16)
    if (cdOffset !== 0xffffffff && cdSize !== 0xffffffff) {
      if (cdOffset + cdSize > buf.length) {
        throw new Error('Zip Slip / corrupt ZIP: central directory out of bounds')
      }
      let cursor = cdOffset
      const end = cdOffset + cdSize
      let seen = 0
      while (cursor < end) {
        if (cursor + 46 > end || buf.readUInt32LE(cursor) !== 0x02014b50) {
          throw new Error('Zip Slip / corrupt ZIP: malformed central directory entry')
        }
        const nameLen = buf.readUInt16LE(cursor + 28)
        const extraLen = buf.readUInt16LE(cursor + 30)
        const commentLen = buf.readUInt16LE(cursor + 32)
        const localOffset = buf.readUInt32LE(cursor + 42)
        if (cursor + 46 + nameLen > end) {
          throw new Error('Zip Slip / corrupt ZIP: central directory entry name out of bounds')
        }
        const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
        assertSafeZipEntryName(name)
        if (localOffset !== 0xffffffff && localOffset + 30 <= buf.length && buf.readUInt32LE(localOffset) === 0x04034b50) {
          const localNameLen = buf.readUInt16LE(localOffset + 26)
          if (localOffset + 30 + localNameLen <= buf.length) {
            const localName = buf.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString('utf8')
            assertSafeZipEntryName(localName)
          }
        }
        cursor += 46 + nameLen + extraLen + commentLen
        seen += 1
      }
      if (totalEntries !== 0xffff && seen !== totalEntries) {
        throw new Error('Zip Slip / corrupt ZIP: central directory entry count mismatch')
      }
      return
    }
  }

  // Fallback: inspect Local File Headers (PK\x03\x04) when well-formed.
  let offset = 0
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const compMethod = buf.readUInt16LE(offset + 8)
    const compSize = buf.readUInt32LE(offset + 18)
    const nameLen = buf.readUInt16LE(offset + 26)
    const extraLen = buf.readUInt16LE(offset + 28)
    if (compMethod > 99 || nameLen === 0 || nameLen > 1024 || offset + 30 + nameLen > buf.length) {
      throw new Error('Zip Slip / corrupt ZIP: malformed local file header')
    }
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8')
    assertSafeZipEntryName(name)
    const nextOffset = offset + 30 + nameLen + extraLen + compSize
    if (nextOffset <= offset || nextOffset > buf.length) break
    offset = nextOffset
  }
}

export async function validateProteusZipFile(filePath) {
  const buf = await readFile(filePath)
  if (isZipBuffer(buf)) {
    validateZipArchiveEntries(buf)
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

let crcLookupTable = null

function crc32(buf) {
  if (typeof zlibCrc32 === 'function') return zlibCrc32(buf) >>> 0
  if (!crcLookupTable) {
    crcLookupTable = new Uint32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcLookupTable[n] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) crc = crcLookupTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function findZipEocdOffset(buf) {
  const minEocd = Math.max(0, buf.length - 65557)
  for (let i = buf.length - 22; i >= minEocd; i -= 1) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) return i
  }
  return -1
}

/**
 * Extract a ZIP buffer into `extractDir` using only Node's zlib. Supports stored
 * and deflate entries; rejects encrypted / ZIP64 / escaping entry names.
 */
async function extractZipBuffer(buf, extractDir) {
  const eocdOffset = findZipEocdOffset(buf)
  if (eocdOffset === -1) throw new Error('ZIP 容器缺少中央目录 (EOCD)')
  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff) throw new Error('不支持 ZIP64 压缩包')
  if (cdOffset + cdSize > buf.length) throw new Error('ZIP 中央目录越界')

  const rootResolved = resolve(extractDir)
  await mkdir(rootResolved, { recursive: true })

  let cursor = cdOffset
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('ZIP 中央目录项损坏')
    }
    const flags = buf.readUInt16LE(cursor + 8)
    const method = buf.readUInt16LE(cursor + 10)
    const expectedCrc = buf.readUInt32LE(cursor + 16)
    const compSize = buf.readUInt32LE(cursor + 20)
    const uncompSize = buf.readUInt32LE(cursor + 24)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const localOffset = buf.readUInt32LE(cursor + 42)
    if (cursor + 46 + nameLen > buf.length) throw new Error('ZIP 中央目录项越界')
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    assertSafeZipEntryName(name)
    if (flags & 0x0001) throw new Error(`不支持加密的 ZIP 条目 "${name}"`)
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('不支持 ZIP64 压缩包')
    }

    const normalized = name.replace(/\\/g, '/')
    const target = resolve(rootResolved, normalized)
    if (!isPathWithin(rootResolved, target)) {
      throw new Error(`Zip Slip detected: "${name}" escapes extraction directory`)
    }
    cursor += 46 + nameLen + extraLen + commentLen

    if (normalized.endsWith('/')) {
      await mkdir(target, { recursive: true })
      continue
    }
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`ZIP 本地文件头损坏: "${name}"`)
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > buf.length) throw new Error(`ZIP 条目数据越界: "${name}"`)
    const raw = buf.subarray(dataStart, dataEnd)
    let data
    if (method === 0) data = Buffer.from(raw)
    else if (method === 8) data = inflateRawSync(raw)
    else throw new Error(`不支持的 ZIP 压缩方式 ${method}: "${name}"`)
    if (data.length !== uncompSize) throw new Error(`ZIP 条目大小不符: "${name}"`)
    if (crc32(data) !== expectedCrc) throw new Error(`ZIP 条目 CRC 校验失败: "${name}"`)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, data)
  }
}

async function defaultUnzipImpl({ extractDir, projectFile }) {
  const buf = await readFile(projectFile)
  await extractZipBuffer(buf, extractDir)
}

async function collectFilesForZip(rootDir, relDir = '', out = []) {
  const dir = relDir ? join(rootDir, relDir) : rootDir
  const entries = await readdir(dir, { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      await collectFilesForZip(rootDir, rel, out)
    } else if (entry.isFile()) {
      out.push({ full: join(dir, entry.name), name: rel })
    }
  }
  return out
}

async function defaultZipImpl({ extractDir, zipPath }) {
  const files = await collectFilesForZip(extractDir)
  const chunks = []
  const central = []
  let offset = 0
  for (const file of files) {
    const data = await readFile(file.full)
    const nameBuf = Buffer.from(file.name, 'utf8')
    const deflated = deflateRawSync(data)
    const useDeflate = deflated.length < data.length
    const body = useDeflate ? deflated : data
    const method = useDeflate ? 8 : 0
    const crc = crc32(data)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x21, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, nameBuf, body)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0x21, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(body.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, nameBuf)
    offset += 30 + nameBuf.length + body.length
  }
  const centralBuf = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  const out = Buffer.concat([...chunks, centralBuf, eocd])
  await writeFile(zipPath, out)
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
    return xmlText.replace(propAttrRe, (_m, prefix) => `${prefix}"${escaped}"`)
  }

  const propAttrRevRe = /(<PROPERTY\b[^>]*\bVALUE\s*=\s*)(["'])[^"']*\2([^>]*\bNAME\s*=\s*["'](?:PROGRAM|HEX)["'][^>]*)/i
  if (propAttrRevRe.test(xmlText)) {
    return xmlText.replace(propAttrRevRe, (_m, prefix, _quote, suffix) => `${prefix}"${escaped}"${suffix}`)
  }

  const tagRe = /(<(PROGRAM|HEX)\b[^>]*>)[\s\S]*?(<\/\2>)/i
  if (tagRe.test(xmlText)) {
    return xmlText.replace(tagRe, (_m, open, _tag, close) => `${open}${escaped}${close}`)
  }

  const injection = `<PROPERTY NAME="PROGRAM" VALUE="${escaped}"/>`
  if (/<\/COMPONENT>/i.test(xmlText)) {
    return xmlText.replace(/<\/COMPONENT>/i, (closeTag) => `  ${injection}\n${closeTag}`)
  }
  if (/<\/PROPERTIES>/i.test(xmlText)) {
    return xmlText.replace(/<\/PROPERTIES>/i, (closeTag) => `  ${injection}\n${closeTag}`)
  }
  if (/<\/PROJECT>/i.test(xmlText)) {
    return xmlText.replace(/<\/PROJECT>/i, (closeTag) => `  ${injection}\n${closeTag}`)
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
