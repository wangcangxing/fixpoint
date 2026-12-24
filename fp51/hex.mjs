/**
 * Clean-room Intel HEX encoder and decoder.
 * Supports record types: 00 (data), 01 (EOF), 02 (extended segment), 04 (extended linear).
 * Zero external dependencies.
 *
 * @module fp51/hex
 */

const hexByte = (n) => (n & 0xff).toString(16).toUpperCase().padStart(2, '0')
const hexWord = (n) => (n & 0xffff).toString(16).toUpperCase().padStart(4, '0')

function formatRecord(addr16, type, data) {
  const len = data.length & 0xff
  const hi = (addr16 >> 8) & 0xff
  const lo = addr16 & 0xff
  let sum = len + hi + lo + (type & 0xff)
  let payload = ''
  for (let i = 0; i < len; i += 1) {
    const b = data[i] & 0xff
    sum += b
    payload += hexByte(b)
  }
  const cksum = (-sum) & 0xff
  return `:${hexByte(len)}${hexWord(addr16)}${hexByte(type)}${payload}${hexByte(cksum)}`
}

/**
 * Merge adjacent/overlapping byte segments sorted by address.
 * @param {Array<{ addr: number, bytes: Uint8Array | number[] }>} rawSegments
 * @returns {Array<{ addr: number, bytes: Uint8Array }>}
 */
function normalizeSegments(rawSegments) {
  const filtered = rawSegments
    .filter((s) => s && s.bytes && s.bytes.length > 0)
    .map((s) => ({
      addr: Number(s.addr) >>> 0,
      bytes: s.bytes instanceof Uint8Array ? s.bytes : Uint8Array.from(s.bytes),
    }))
    .sort((a, b) => a.addr - b.addr)

  if (filtered.length === 0) return []

  const merged = []
  let curAddr = filtered[0].addr
  let curBytes = Array.from(filtered[0].bytes)

  for (let i = 1; i < filtered.length; i += 1) {
    const seg = filtered[i]
    const curEnd = curAddr + curBytes.length
    if (seg.addr <= curEnd) {
      const startOff = seg.addr - curAddr
      for (let j = 0; j < seg.bytes.length; j += 1) {
        if (startOff + j < curBytes.length) curBytes[startOff + j] = seg.bytes[j]
        else curBytes.push(seg.bytes[j])
      }
    } else {
      merged.push({ addr: curAddr, bytes: Uint8Array.from(curBytes) })
      curAddr = seg.addr
      curBytes = Array.from(seg.bytes)
    }
  }
  merged.push({ addr: curAddr, bytes: Uint8Array.from(curBytes) })
  return merged
}

/**
 * Encode one or more binary segments into Intel HEX format.
 *
 * @param {Uint8Array | number[] | Array<{ addr: number, bytes: Uint8Array | number[] }>} input
 * @param {{ recordBytes?: number, baseAddr?: number }} [options]
 * @returns {string}
 */
export function encodeIntelHex(input, options = {}) {
  const recordBytes = Math.max(1, Math.min(255, Number(options.recordBytes ?? 16)))
  let segments
  if (input instanceof Uint8Array || (Array.isArray(input) && (input.length === 0 || typeof input[0] === 'number'))) {
    segments = normalizeSegments([{ addr: Number(options.baseAddr ?? 0) >>> 0, bytes: input }])
  } else if (Array.isArray(input)) {
    segments = normalizeSegments(input)
  } else {
    throw new TypeError('encodeIntelHex expects a byte array/Uint8Array or segment array')
  }

  const lines = []
  let currentUpper = 0

  for (const seg of segments) {
    let offset = 0
    while (offset < seg.bytes.length) {
      const absAddr = seg.addr + offset
      const upper = (absAddr >>> 16) & 0xffff
      if (upper !== currentUpper) {
        currentUpper = upper
        lines.push(formatRecord(0, 0x04, [(upper >> 8) & 0xff, upper & 0xff]))
      }
      const low = absAddr & 0xffff
      // Do not cross a 64 KiB boundary in a single data record
      const roomInBank = 0x10000 - low
      const chunkLen = Math.min(recordBytes, seg.bytes.length - offset, roomInBank)
      lines.push(formatRecord(low, 0x00, seg.bytes.subarray(offset, offset + chunkLen)))
      offset += chunkLen
    }
  }

  lines.push(':00000001FF')
  return `${lines.join('\n')}\n`
}

/**
 * Decode an Intel HEX string into segments and a flat `Uint8Array` image
 * covering `[0, maxAddr]` (or sparse segments for callers needing exact bounds).
 *
 * @param {string} text
 * @returns {{ bytes: Uint8Array, minAddr: number, maxAddr: number, totalBytes: number, segments: Array<{ addr: number, bytes: Uint8Array }> }}
 */
export function decodeIntelHex(text) {
  if (typeof text !== 'string') {
    throw new TypeError('decodeIntelHex expects a string')
  }
  const lines = text.split(/\r?\n/)
  let baseAddr = 0
  let sawEof = false
  /** @type {Array<{ addr: number, bytes: number[] }>} */
  const rawRecords = []
  let totalBytes = 0
  let minAddr = Infinity
  let maxAddr = -1

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1
    const line = lines[i].trim()
    if (!line) continue
    if (!line.startsWith(':')) {
      throw new Error(`Invalid Intel HEX line ${lineNo}: missing leading ':'`)
    }
    const hexBody = line.slice(1)
    if (hexBody.length < 10 || hexBody.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hexBody)) {
      throw new Error(`Invalid Intel HEX line ${lineNo}: malformed hex record`)
    }

    const byteCount = parseInt(hexBody.slice(0, 2), 16)
    const expectedLen = (byteCount + 5) * 2
    if (hexBody.length !== expectedLen) {
      throw new Error(`Invalid Intel HEX line ${lineNo}: length mismatch (expected ${byteCount} data bytes)`)
    }

    let sum = 0
    for (let j = 0; j < hexBody.length; j += 2) {
      sum += parseInt(hexBody.slice(j, j + 2), 16)
    }
    if ((sum & 0xff) !== 0) {
      throw new Error(`Invalid Intel HEX line ${lineNo}: checksum mismatch`)
    }

    const addr16 = parseInt(hexBody.slice(2, 6), 16)
    const type = parseInt(hexBody.slice(6, 8), 16)
    const data = []
    for (let j = 0; j < byteCount; j += 1) {
      data.push(parseInt(hexBody.slice(8 + j * 2, 10 + j * 2), 16))
    }

    if (type === 0x00) {
      const absAddr = baseAddr + addr16
      if (data.length > 0) {
        rawRecords.push({ addr: absAddr, bytes: data })
        totalBytes += data.length
        if (absAddr < minAddr) minAddr = absAddr
        const endAddr = absAddr + data.length - 1
        if (endAddr > maxAddr) maxAddr = endAddr
      }
    } else if (type === 0x01) {
      sawEof = true
      break
    } else if (type === 0x02) {
      if (data.length !== 2) throw new Error(`Invalid Intel HEX line ${lineNo}: type 02 requires 2 bytes`)
      baseAddr = ((data[0] << 8) | data[1]) << 4
    } else if (type === 0x04) {
      if (data.length !== 2) throw new Error(`Invalid Intel HEX line ${lineNo}: type 04 requires 2 bytes`)
      baseAddr = ((data[0] << 8) | data[1]) * 0x10000
    } else if (type === 0x03 || type === 0x05) {
      // Start segment / start linear address records are ignored for flat ROM images.
    } else {
      throw new Error(`Invalid Intel HEX line ${lineNo}: unsupported record type 0x${hexByte(type)}`)
    }
  }

  if (!sawEof) {
    throw new Error('Invalid Intel HEX: missing EOF record (:00000001FF)')
  }

  const segments = normalizeSegments(rawRecords)
  if (segments.length === 0) {
    return { bytes: new Uint8Array(0), minAddr: 0, maxAddr: -1, totalBytes: 0, segments: [] }
  }
  totalBytes = segments.reduce((n, seg) => n + seg.bytes.length, 0)

  const flat = new Uint8Array(maxAddr + 1)
  flat.fill(0xff)
  for (const seg of segments) {
    flat.set(seg.bytes, seg.addr)
  }

  return { bytes: flat, minAddr, maxAddr, totalBytes, segments }
}
