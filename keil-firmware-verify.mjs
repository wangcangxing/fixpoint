/**
 * Read-back verification helpers for the build -> flash -> read-back -> compare pipeline.
 *
 * Pure Node, zero dependencies: parses the expected firmware (Intel HEX or raw BIN) into
 * address-tagged bytes, then compares them against the binary read back from the chip.
 *
 * @module keil-firmware-verify
 */

import fs from 'node:fs'

const DEFAULT_READ_BASE_BY_MODE = {
  'stm32-swd': 0x08000000,
  'stm32-isp': 0x08000000,
  esp: 0x0,
  avr: 0x0,
}

const hexAddr = (addr) => `0x${(addr >>> 0).toString(16).toUpperCase().padStart(8, '0')}`

/**
 * Parse Intel HEX text into an address -> byte map. Validates syntax and checksums.
 * Supports record types 00 (data), 01 (EOF), 02 (extended segment), 04 (extended linear).
 *
 * @param {string} text
 * @returns {Map<number, number>}
 */
export function parseIntelHexMap(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('Intel HEX 内容为空')
  }
  const map = new Map()
  let upperBase = 0
  let eofSeen = false
  const lines = text.split(/\r?\n/)
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx].trim()
    if (!line) continue
    const lineNo = idx + 1
    if (!line.startsWith(':')) {
      throw new Error(`Intel HEX 第 ${lineNo} 行缺少起始冒号 ':'`)
    }
    const body = line.slice(1)
    if (body.length < 10 || body.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(body)) {
      throw new Error(`Intel HEX 第 ${lineNo} 行格式无效`)
    }
    const bytes = []
    for (let i = 0; i < body.length; i += 2) {
      bytes.push(parseInt(body.slice(i, i + 2), 16))
    }
    const byteCount = bytes[0]
    if (bytes.length !== 5 + byteCount) {
      throw new Error(`Intel HEX 第 ${lineNo} 行字节长度与 LL=${byteCount} 不匹配`)
    }
    const sum = bytes.reduce((acc, b) => (acc + b) & 0xff, 0)
    if (sum !== 0) {
      throw new Error(`Intel HEX 第 ${lineNo} 行校验和错误`)
    }
    const addr16 = (bytes[1] << 8) | bytes[2]
    const recordType = bytes[3]
    const data = bytes.slice(4, 4 + byteCount)
    if (recordType === 0x00) {
      for (let i = 0; i < data.length; i += 1) {
        map.set(((upperBase + addr16 + i) >>> 0), data[i])
      }
    } else if (recordType === 0x01) {
      eofSeen = true
      break
    } else if (recordType === 0x02) {
      if (byteCount !== 2) throw new Error(`Intel HEX 第 ${lineNo} 行 02 记录长度必须为 2`)
      upperBase = (((data[0] << 8) | data[1]) << 4) >>> 0
    } else if (recordType === 0x04) {
      if (byteCount !== 2) throw new Error(`Intel HEX 第 ${lineNo} 行 04 记录长度必须为 2`)
      upperBase = (((data[0] << 8) | data[1]) << 16) >>> 0
    }
  }
  if (!eofSeen) {
    throw new Error('Intel HEX 缺少有效的 EOF (01) 结束记录')
  }
  return map
}

/**
 * Load an expected firmware artifact (.hex or raw .bin) for later comparison.
 *
 * @param {string} filePath
 * @returns {{ filePath: string, format: 'hex'|'bin', bytes: Map<number, number>|Buffer, totalBytes: number, minAddr: number|null, maxAddr: number|null }}
 */
export function loadExpectedFirmware(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`固件文件不存在: ${filePath || '(empty)'}`)
  }
  if (/\.hex$/i.test(filePath)) {
    const map = parseIntelHexMap(fs.readFileSync(filePath, 'utf8'))
    let minAddr = null
    let maxAddr = null
    for (const addr of map.keys()) {
      if (minAddr === null || addr < minAddr) minAddr = addr
      if (maxAddr === null || addr > maxAddr) maxAddr = addr
    }
    return {
      filePath,
      format: 'hex',
      bytes: map,
      totalBytes: map.size,
      minAddr,
      maxAddr,
    }
  }
  const buf = fs.readFileSync(filePath)
  return {
    filePath,
    format: 'bin',
    bytes: buf,
    totalBytes: buf.length,
    minAddr: null,
    maxAddr: null,
  }
}

/**
 * Parse a numeric address ("0x08000000" / "0x8000000" / decimal). Returns fallback when empty.
 */
export function parseAddress(value, fallback = 0) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback
  const text = String(value).trim()
  const n = /^0x[0-9a-f]+$/i.test(text) ? Number.parseInt(text, 16) : Number(text)
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`无效地址: ${value}`)
  }
  return n >>> 0
}

/**
 * Decide the read-back base address + length that covers the expected firmware.
 *
 * @param {{ mode: string, address?: string, expected: { format: string, totalBytes: number, minAddr: number|null, maxAddr: number|null } }} params
 * @returns {{ baseAddress: number, baseAddressHex: string, length: number }}
 */
export function suggestReadRange({ mode, address, expected }) {
  const modeDefault = DEFAULT_READ_BASE_BY_MODE[mode] ?? 0
  const explicit = address !== undefined && address !== null && String(address).trim() !== ''
  if (expected.format === 'hex') {
    if (expected.totalBytes === 0 || expected.minAddr === null || expected.maxAddr === null) {
      throw new Error('Intel HEX 中没有数据记录，无法比对')
    }
    const baseAddress = explicit ? parseAddress(address, expected.minAddr) : expected.minAddr
    if (expected.maxAddr < baseAddress) {
      throw new Error(`HEX 地址范围 (${hexAddr(expected.minAddr)}..${hexAddr(expected.maxAddr)}) 与读取基址 ${hexAddr(baseAddress)} 不重叠`)
    }
    return {
      baseAddress,
      baseAddressHex: hexAddr(baseAddress),
      length: expected.maxAddr - baseAddress + 1,
    }
  }
  const baseAddress = explicit ? parseAddress(address, modeDefault) : modeDefault
  return {
    baseAddress,
    baseAddressHex: hexAddr(baseAddress),
    length: expected.totalBytes,
  }
}

/**
 * Compare the chip read-back binary against the expected firmware bytes.
 *
 * @param {{ expected: object, readBuffer: Buffer|Uint8Array, readBaseAddress: number, expectedBaseAddress?: number }} params
 * @returns {{ ok: boolean, expectedBytes: number, comparedBytes: number, matchedBytes: number, mismatchedBytes: number, missingBytes: number, firstMismatch: { address: string, expected: number, actual: number|null }|null }}
 */
export function compareReadback({ expected, readBuffer, readBaseAddress, expectedBaseAddress = 0 }) {
  const read = Buffer.isBuffer(readBuffer) ? readBuffer : Buffer.from(readBuffer ?? [])
  const base = Number(readBaseAddress) >>> 0
  let expectedBytes = 0
  let matchedBytes = 0
  let mismatchedBytes = 0
  let missingBytes = 0
  let firstMismatch = null

  const checkByte = (addr, want) => {
    expectedBytes += 1
    const offset = addr - base
    if (offset < 0 || offset >= read.length) {
      missingBytes += 1
      if (!firstMismatch) firstMismatch = { address: hexAddr(addr), expected: want, actual: null }
      return
    }
    const actual = read[offset]
    if (actual === want) {
      matchedBytes += 1
    } else {
      mismatchedBytes += 1
      if (!firstMismatch) firstMismatch = { address: hexAddr(addr), expected: want, actual }
    }
  }

  if (expected?.format === 'hex' && expected.bytes instanceof Map) {
    for (const [addr, want] of expected.bytes) checkByte(addr >>> 0, want)
  } else {
    const buf = Buffer.isBuffer(expected?.bytes) ? expected.bytes : Buffer.from(expected?.bytes ?? [])
    for (let i = 0; i < buf.length; i += 1) checkByte((expectedBaseAddress + i) >>> 0, buf[i])
  }

  return {
    ok: expectedBytes > 0 && mismatchedBytes === 0 && missingBytes === 0,
    expectedBytes,
    comparedBytes: matchedBytes + mismatchedBytes,
    matchedBytes,
    mismatchedBytes,
    missingBytes,
    firstMismatch,
  }
}
