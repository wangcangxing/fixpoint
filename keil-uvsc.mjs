/**
 * Zero-dependency JSON-RPC 2.0 stdio MCP client for `vendor/keil-uvsc-mcp`.
 *
 * Exposes Keil µVision UVSOCK debug/simulator capabilities (connect in attach
 * or auto simulator mode, enter/exit debug, run control, breakpoints, register
 * & memory & variable R/W with C51 big-endian serialization) with injectable
 * `spawnImpl`, `resolveUv4Impl`, and `run` seams for pure-Node unit tests.
 *
 * @module keil-uvsc
 */

import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeNodeRunner, readProjectInfo, resolveUv4 } from './keil-core.mjs'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

const SAFE_VARIABLE_RE =
  /^[A-Za-z_][A-Za-z0-9_]*(?:(?:\.|->)[A-Za-z_][A-Za-z0-9_]*|\[(?:0[xX][0-9A-Fa-f]+|[0-9]+)\])*$/

const C51_TYPE_WIDTHS = new Map([
  ['VTT_bit', 1],
  ['VTT_char', 1],
  ['VTT_uchar', 1],
  ['VTT_short', 2],
  ['VTT_ushort', 2],
  ['VTT_int', 2],
  ['VTT_uint', 2],
  ['VTT_long', 4],
  ['VTT_ulong', 4],
  ['VTT_ptr', 4],
])

function isExistingFile(candidate) {
  if (!candidate || typeof candidate !== 'string') return false
  try {
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

/**
 * Discover `KeilUvscMcp.exe` across explicit path, env, packaged app, and repo vendor locations.
 * Never throws if the binary is absent.
 *
 * @param {string} [explicitPath]
 * @returns {{ found: boolean, exePath: string, source: string, tried: string[], error?: string }}
 */
export function discoverUvscMcp(explicitPath = '') {
  const candidates = []
  const push = (pathValue, source) => {
    const trimmed = String(pathValue ?? '').trim()
    if (!trimmed) return
    candidates.push([trimmed, source])
  }

  push(explicitPath, 'config')
  push(process.env.KEIL_UVSC_MCP_PATH, 'env:KEIL_UVSC_MCP_PATH')
  if (process.resourcesPath) {
    push(join(process.resourcesPath, 'bin', 'KeilUvscMcp.exe'), 'resources')
  }
  push(join(MODULE_DIR, 'bin', 'KeilUvscMcp.exe'), 'app-bin')
  push(join(MODULE_DIR, '..', 'vendor', 'keil-uvsc-mcp', 'bin', 'KeilUvscMcp.exe'), 'vendor-bin-parent')
  push(join(MODULE_DIR, 'vendor', 'keil-uvsc-mcp', 'bin', 'KeilUvscMcp.exe'), 'vendor-bin')
  push(join(MODULE_DIR, '..', 'vendor', 'keil-uvsc-mcp', 'release', 'KeilUvscMcp.exe'), 'vendor-release-parent')
  push(join(MODULE_DIR, '..', 'vendor', 'keil-uvsc-mcp', 'build', 'KeilUvscMcp.exe'), 'vendor-build-parent')

  const tried = []
  for (const [candidate, source] of candidates) {
    if (tried.includes(candidate)) continue
    tried.push(candidate)
    if (isExistingFile(candidate)) {
      return { found: true, exePath: candidate, source, tried }
    }
  }

  return {
    found: false,
    exePath: '',
    source: '',
    tried,
    error: `未找到 KeilUvscMcp.exe（已尝试: ${tried.join(', ')}）`,
  }
}

/**
 * Serialize an integer value in C51 big-endian byte order.
 *
 * @param {number|bigint|boolean|string} value
 * @param {number} size - 1, 2, or 4 bytes
 * @returns {number[]}
 */
export function serializeC51BigEndian(value, size) {
  if (size !== 1 && size !== 2 && size !== 4) {
    throw new Error(`Unsupported C51 variable size: ${size} (expected 1, 2, or 4)`)
  }
  let big
  if (typeof value === 'boolean') {
    big = value ? 1n : 0n
  } else if (typeof value === 'bigint') {
    big = value
  } else {
    const num = Number(value)
    if (!Number.isFinite(num) || !Number.isInteger(num)) {
      throw new Error(`Variable value must be a finite integer, got: ${value}`)
    }
    big = BigInt(num)
  }
  const bytes = new Array(size)
  for (let i = 0; i < size; i += 1) {
    const shift = BigInt((size - 1 - i) * 8)
    bytes[i] = Number((big >> shift) & 0xffn)
  }
  return bytes
}

function validateMemoryBytes(bytes) {
  if (!Array.isArray(bytes) || bytes.length < 1 || bytes.length > 256) {
    throw new Error('bytes must be an array of 1..256 integers (0..255)')
  }
  const out = new Array(bytes.length)
  for (let i = 0; i < bytes.length; i += 1) {
    const n = Number(bytes[i])
    if (!Number.isInteger(n) || n < 0 || n > 255) {
      throw new Error(`bytes[${i}] must be an integer in 0..255, got: ${bytes[i]}`)
    }
    out[i] = n
  }
  return out
}

function parseNumericPc(pc) {
  if (typeof pc === 'number') {
    return Number.isFinite(pc) && pc >= 0 ? Math.trunc(pc) : null
  }
  if (typeof pc !== 'string') return null
  let trimmed = pc.trim()
  if (!trimmed) return null
  if (/^C:/i.test(trimmed)) trimmed = trimmed.slice(2).trim()
  if (/^0x([0-9a-f]+)$/i.test(trimmed)) {
    return parseInt(trimmed.slice(2), 16)
  }
  const hexH = /^([0-9a-f]+)h$/i.exec(trimmed)
  if (hexH) {
    return parseInt(hexH[1], 16)
  }
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed)
  }
  return null
}

/**
 * Parse BL51 `.m51` linker map `MODULE` / `ENDMOD` / `C:<HEX>H LINE# <N>` entries.
 *
 * @param {string} m51Text
 * @returns {Array<{ module: string, address: number, line: number }>}
 */
export function parseM51LineTable(m51Text) {
  const entries = []
  let currentModule = ''
  for (const raw of String(m51Text ?? '').split(/\r?\n/)) {
    const modMatch = /^\s*-*\s*MODULE\s+(\S+)/i.exec(raw)
    if (modMatch) {
      currentModule = modMatch[1].trim()
      continue
    }
    if (/^\s*-*\s*ENDMOD\b/i.test(raw)) {
      currentModule = ''
      continue
    }
    const lineMatch = /^\s*C:([0-9A-Fa-f]+)H\s+LINE#\s+(\d+)\b/i.exec(raw)
    if (lineMatch) {
      entries.push({
        module: currentModule,
        address: parseInt(lineMatch[1], 16),
        line: Number(lineMatch[2]),
      })
    }
  }
  return entries
}

/**
 * Resolve a numeric or hex C51 PC value to `{ file, line, module, address }`
 * using the project's `.m51` linker line table and `declaredSources`.
 * Returns `null` cleanly when `.m51` or matching source is absent.
 *
 * @param {object} options
 * @param {number|string} options.pc
 * @param {string} options.project
 * @param {Function} [options.readProjectInfoImpl]
 * @returns {Promise<{ file: string, line: number, module: string, address: number } | null>}
 */
export async function resolvePcToSource({ pc, project, readProjectInfoImpl = readProjectInfo } = {}) {
  const pcNum = parseNumericPc(pc)
  if (pcNum === null || !Number.isFinite(pcNum) || pcNum < 0) return null

  const projPath = String(project ?? '').trim()
  if (!projPath) return null

  const info = await readProjectInfoImpl(projPath).catch(() => null)
  if (!info || !info.projectDir) return null

  const outName = info.outputName || basename(projPath, extname(projPath))
  const candidates = [
    join(info.projectDir, 'Listings', `${outName}.m51`),
    join(info.projectDir, 'Objects', `${outName}.m51`),
    join(info.projectDir, `${outName}.m51`),
  ]

  let m51Text = ''
  let foundM51 = false
  for (const candidate of candidates) {
    try {
      const st = await stat(candidate)
      if (st.isFile()) {
        m51Text = await readFile(candidate, 'utf8')
        foundM51 = true
        break
      }
    } catch {
      // try next candidate
    }
  }
  if (!foundM51) return null

  const table = parseM51LineTable(m51Text)
  if (table.length === 0) return null

  const pcOffset = pcNum > 0xffff ? pcNum & 0xffff : pcNum
  let matched = null
  const exact = table.filter((entry) => entry.address === pcOffset)
  if (exact.length > 0) {
    matched = exact.reduce((best, cur) => (cur.line >= best.line ? cur : best), exact[0])
  } else {
    let bestAddr = -1
    for (const entry of table) {
      if (entry.address <= pcOffset && entry.address > bestAddr) {
        bestAddr = entry.address
      }
    }
    if (bestAddr >= 0) {
      const atAddr = table.filter((entry) => entry.address === bestAddr)
      matched = atAddr.reduce((best, cur) => (cur.line >= best.line ? cur : best), atAddr[0])
    }
  }
  if (!matched) return null

  const modUpper = String(matched.module ?? '').trim().toUpperCase()
  const sources = Array.isArray(info.declaredSources) ? info.declaredSources : []
  let mappedFile = ''

  if (modUpper === '?C_STARTUP') {
    const startup = sources.find((src) => {
      const rawPath = String(src?.path || src?.name || '').replace(/\\/g, sep)
      return basename(rawPath).toUpperCase() === 'STARTUP.A51'
    })
    if (startup) {
      const relOrAbs = String(startup.path || startup.name).replace(/\\/g, sep)
      mappedFile = resolve(info.projectDir, relOrAbs)
    } else {
      const diskStartup = join(info.projectDir, 'STARTUP.A51')
      if (await stat(diskStartup).then((s) => s.isFile(), () => false)) {
        mappedFile = diskStartup
      }
    }
  } else if (modUpper) {
    const found = sources.find((src) => {
      const rawPath = String(src?.path || src?.name || '').trim().replace(/\\/g, sep)
      if (!rawPath) return false
      const base = basename(rawPath)
      const stem = basename(base, extname(base)).toUpperCase()
      return stem === modUpper
    })
    if (found) {
      const relOrAbs = String(found.path || found.name).replace(/\\/g, sep)
      mappedFile = resolve(info.projectDir, relOrAbs)
    }
  }

  if (!mappedFile) return null
  return {
    file: mappedFile,
    line: matched.line,
    module: matched.module,
    address: matched.address,
  }
}

function parseEvaluatedAddress(exprRes) {
  if (!exprRes || exprRes.status_ok === false) {
    throw new Error(exprRes?.uvsc_error || '无法解析变量地址')
  }
  const raw = exprRes.value ?? exprRes.display
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return `0x${Math.trunc(raw).toString(16).toUpperCase()}`
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (/^0x[0-9a-f]+$/i.test(trimmed)) return trimmed
    if (/^\d+$/.test(trimmed)) return `0x${Number(trimmed).toString(16).toUpperCase()}`
  }
  throw new Error(`无效的变量地址结果: ${String(raw)}`)
}

function extractToolPayload(result) {
  if (!result || typeof result !== 'object') {
    throw new Error('MCP tool returned empty response')
  }
  let data = result.structuredContent
  if (data === undefined && Array.isArray(result.content)) {
    const textEntry = result.content.find((item) => item && item.type === 'text' && typeof item.text === 'string')
    if (textEntry) {
      try {
        data = JSON.parse(textEntry.text)
      } catch {
        data = { text: textEntry.text }
      }
    }
  }
  if (result.isError) {
    const msg =
      (data && typeof data === 'object' && data.error) ||
      (typeof data === 'string' ? data : '') ||
      'UVSC MCP tool call failed'
    throw new Error(String(msg))
  }
  return data ?? {}
}

/**
 * Create a lazy JSON-RPC 2.0 stdio client for `KeilUvscMcp.exe`.
 *
 * @param {object} [options]
 * @param {string} [options.exePath]
 * @param {Function} [options.spawnImpl]
 * @param {Function} [options.resolveUv4Impl]
 * @param {Function} [options.run]
 * @param {number} [options.requestTimeoutMs]
 */
export function createUvscClient({
  exePath = '',
  spawnImpl = spawn,
  resolveUv4Impl = resolveUv4,
  run = makeNodeRunner(),
  requestTimeoutMs = 15000,
} = {}) {
  let child = null
  let startPromise = null
  let closing = false
  let nextId = 1
  let stdoutBuffer = ''
  let connected = false
  let connectionMode = ''
  let connectionPort = 0
  let currentProject = ''
  const pending = new Map()
  const breakpoints = new Map()

  const rejectAllPending = (error) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer)
      pending.delete(id)
      entry.reject(error)
    }
  }

  const cleanupChildState = (error) => {
    child = null
    startPromise = null
    stdoutBuffer = ''
    connected = false
    rejectAllPending(error)
  }

  const handleStdoutLine = (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      return
    }
    if (!msg || msg.id === undefined || msg.id === null) return
    const entry = pending.get(msg.id)
    if (!entry) return
    clearTimeout(entry.timer)
    pending.delete(msg.id)
    if (msg.error) {
      const errMsg = msg.error.message || JSON.stringify(msg.error)
      entry.reject(new Error(errMsg))
      return
    }
    entry.resolve(msg.result)
  }

  const sendRaw = (payload) => {
    if (!child || !child.stdin) {
      throw new Error('UVSC MCP process is not running')
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8')
  }

  const notify = (method, params = {}) => {
    sendRaw({ jsonrpc: '2.0', method, params })
  }

  const request = (method, params = {}, timeoutMs = requestTimeoutMs) => {
    if (!child || !child.stdin) {
      return Promise.reject(new Error('UVSC MCP process is not running'))
    }
    const id = nextId
    nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`UVSC MCP request "${method}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      try {
        sendRaw({ jsonrpc: '2.0', id, method, params })
      } catch (err) {
        clearTimeout(timer)
        pending.delete(id)
        reject(err)
      }
    })
  }

  const ensureStarted = async () => {
    if (closing) throw new Error('UVSC client is closed')
    if (startPromise) return startPromise

    startPromise = (async () => {
      let resolvedPath = String(exePath ?? '').trim()
      if (!resolvedPath) {
        const probe = discoverUvscMcp()
        if (!probe.found) {
          throw new Error(probe.error || 'KeilUvscMcp.exe not found')
        }
        resolvedPath = probe.exePath
      }

      const proc = spawnImpl(resolvedPath, [], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      child = proc
      stdoutBuffer = ''

      proc.stdout?.on('data', (chunk) => {
        stdoutBuffer += chunk.toString('utf8')
        const lines = stdoutBuffer.split(/\r?\n/)
        stdoutBuffer = lines.pop() ?? ''
        for (const line of lines) handleStdoutLine(line)
      })
      proc.stderr?.on('data', () => {
        // Ignore diagnostic stderr chunks so pipe never blocks.
      })
      proc.on('error', (err) => {
        cleanupChildState(new Error(`UVSC MCP process error: ${err.message}`))
      })
      proc.on('close', (code) => {
        if (stdoutBuffer.trim()) handleStdoutLine(stdoutBuffer)
        cleanupChildState(new Error(`UVSC MCP process exited (code ${code})`))
      })

      await request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'fixpoint-keil-uvsc', version: '0.2.8' },
      })
      notify('notifications/initialized', {})
    })().catch((err) => {
      startPromise = null
      if (child) {
        try {
          child.kill()
        } catch {
          // ignore
        }
        child = null
      }
      throw err
    })

    return startPromise
  }

  const callTool = async (name, args = {}) => {
    await ensureStarted()
    const result = await request('tools/call', { name, arguments: args })
    return extractToolPayload(result)
  }

  const resolveKeilPath = async (explicitKeilPath) => {
    const trimmed = String(explicitKeilPath ?? '').trim()
    if (trimmed) return trimmed
    try {
      const resolved = await resolveUv4Impl(run)
      return resolved?.uv4 ? String(resolved.uv4) : ''
    } catch {
      return ''
    }
  }

  const connectImpl = async (toolName, { mode = 'attach', port = 4823, keilPath = '', projectFile = '' } = {}) => {
    const normalizedMode = String(mode || 'attach').trim().toLowerCase()
    const resolvedKeilPath = await resolveKeilPath(keilPath)
    const args = {
      mode: normalizedMode,
      port: Number(port) || 4823,
    }
    if (resolvedKeilPath) args.keil_path = resolvedKeilPath
    if (projectFile) args.project_file = String(projectFile)

    const res = await callTool(toolName, args)
    connected = true
    connectionMode = res.mode || normalizedMode
    connectionPort = res.port ?? args.port
    currentProject = res.project_file || projectFile || currentProject
    if (toolName === 'keil_reconnect' || res.state === 'connected') {
      breakpoints.clear()
    }
    return res
  }

  const close = async () => {
    closing = true
    const runningChild = child
    if (runningChild && connected) {
      try {
        await request('tools/call', { name: 'keil_disconnect', arguments: {} }, 1500)
      } catch {
        // best-effort disconnect
      }
    }
    connected = false
    breakpoints.clear()
    rejectAllPending(new Error('UVSC client closed'))
    if (runningChild) {
      try {
        runningChild.stdin?.end()
      } catch {
        // ignore
      }
      try {
        runningChild.kill()
      } catch {
        // ignore
      }
    }
    child = null
    startPromise = null
    closing = false
  }

  return {
    getSnapshot() {
      return {
        started: Boolean(child),
        connected,
        mode: connectionMode,
        port: connectionPort,
        projectFile: currentProject,
        breakpoints: Array.from(breakpoints.values()),
      }
    },

    async listTools() {
      await ensureStarted()
      return request('tools/list', {})
    },

    getInfo() {
      return callTool('keil_uvsc_info', {})
    },

    connect(opts = {}) {
      return connectImpl('keil_connect', opts)
    },

    reconnect(opts = {}) {
      return connectImpl('keil_reconnect', opts)
    },

    async disconnect() {
      const res = await callTool('keil_disconnect', {})
      connected = false
      breakpoints.clear()
      return res
    },

    async loadProject({ projectFile } = {}) {
      if (!projectFile || typeof projectFile !== 'string') {
        throw new Error('projectFile is required')
      }
      const res = await callTool('keil_load_project', { project_file: projectFile })
      currentProject = res.project_file || projectFile
      return res
    },

    showWindow() {
      return callTool('keil_show_window', {})
    },

    enterDebug() {
      return callTool('keil_enter_debug', {})
    },

    exitDebug() {
      return callTool('keil_exit_debug', {})
    },

    getStatus() {
      return callTool('keil_get_status', {})
    },

    run() {
      return callTool('keil_run', {})
    },

    stop() {
      return callTool('keil_stop', {})
    },

    reset() {
      return callTool('keil_reset', {})
    },

    stepInstruction() {
      return callTool('keil_step_instruction', {})
    },

    stepOver() {
      return callTool('keil_step_over', {})
    },

    async setBreakpoint({ expression, file, line } = {}) {
      const cleanFile = typeof file === 'string' ? file.trim() : ''
      const lineNum = Number(line)
      const hasValidLine = Number.isInteger(lineNum) && lineNum > 0
      let resolvedExpr = typeof expression === 'string' ? expression.trim() : ''
      if (!resolvedExpr && cleanFile && hasValidLine) {
        resolvedExpr = `${basename(cleanFile)}\\${lineNum}`
      }
      if (!resolvedExpr) {
        throw new Error('breakpoint expression is required')
      }
      const res = await callTool('keil_set_breakpoint', { expression: resolvedExpr })
      const tickMark = Number(res.tick_mark)
      if (Number.isFinite(tickMark)) {
        const entry = {
          tickMark,
          expression: res.expression || resolvedExpr,
          address: res.address || '',
        }
        if (cleanFile) entry.file = cleanFile
        if (hasValidLine) entry.line = lineNum
        breakpoints.set(tickMark, entry)
      }
      return res
    },

    async clearBreakpoint({ tickMark } = {}) {
      const tick = Number(tickMark)
      if (!Number.isInteger(tick)) {
        throw new Error('tickMark must be an integer')
      }
      const res = await callTool('keil_clear_breakpoint', { tick_mark: tick })
      breakpoints.delete(tick)
      return res
    },

    listBreakpoints() {
      return Array.from(breakpoints.values())
    },

    readVariable({ variable } = {}) {
      if (!variable || typeof variable !== 'string' || !variable.trim()) {
        throw new Error('variable is required')
      }
      return callTool('keil_read_variable', { variable: variable.trim() })
    },

    readVariables({ variables } = {}) {
      if (!Array.isArray(variables) || variables.length === 0) {
        throw new Error('variables must be a non-empty array')
      }
      return callTool('keil_read_variables', { variables })
    },

    evalExpression({ expression, leadingSpace = false } = {}) {
      if (!expression || typeof expression !== 'string' || !expression.trim()) {
        throw new Error('expression is required')
      }
      return callTool('keil_eval_expression', {
        expression: expression.trim(),
        leading_space: Boolean(leadingSpace),
      })
    },

    readMemory({ address, length } = {}) {
      const len = Number(length)
      if (!Number.isInteger(len) || len < 1 || len > 256) {
        throw new Error('length must be an integer in 1..256')
      }
      if (address === undefined || address === null || String(address).trim() === '') {
        throw new Error('address is required')
      }
      return callTool('keil_read_memory', { address: String(address).trim(), length: len })
    },

    writeMemory({ address, bytes } = {}) {
      if (address === undefined || address === null || String(address).trim() === '') {
        throw new Error('address is required')
      }
      const validatedBytes = validateMemoryBytes(bytes)
      return callTool('keil_write_memory', { address: String(address).trim(), bytes: validatedBytes })
    },

    readRegisters() {
      return callTool('keil_read_registers', {})
    },

    async readRegister({ register } = {}) {
      const name = String(register ?? '').trim()
      if (!name) {
        throw new Error('register is required')
      }
      let regList = null
      try {
        regList = await this.readRegisters()
      } catch {
        regList = null
      }
      const match = Array.isArray(regList?.registers)
        ? regList.registers.find((item) => String(item?.name ?? '').toUpperCase() === name.toUpperCase())
        : null
      if (match) {
        return {
          found: true,
          source: 'registers',
          register: match.name,
          value: match.value,
          index: match.index,
          group: match.group,
          item: match.item,
          is_pc: match.is_pc,
          can_change: match.can_change,
        }
      }
      const exprRes = await this.evalExpression({ expression: name })
      if (exprRes && exprRes.status_ok !== false) {
        return {
          found: true,
          source: 'eval_expression',
          register: name,
          value: exprRes.display ?? String(exprRes.value ?? ''),
          raw: exprRes,
        }
      }
      throw new Error(exprRes?.uvsc_error || `unknown register: ${name}`)
    },

    writeRegister({ register, value } = {}) {
      const name = String(register ?? '').trim()
      if (!name) {
        throw new Error('register is required')
      }
      if (value === undefined || value === null || String(value).trim() === '') {
        throw new Error('value is required')
      }
      return callTool('keil_write_register', {
        register: name,
        value: String(value).trim(),
      })
    },

    async writeVariable({ variable, bytes, value, size, address } = {}) {
      const varName = String(variable ?? '').trim()
      const explicitAddr = String(address ?? '').trim()
      if (!explicitAddr) {
        if (!varName || !SAFE_VARIABLE_RE.test(varName)) {
          throw new Error('valid variable identifier is required when address is omitted')
        }
      }

      let targetAddress = explicitAddr
      if (!targetAddress) {
        const addrExpr = await this.evalExpression({ expression: `&${varName}` })
        targetAddress = parseEvaluatedAddress(addrExpr)
      }

      let writeBytes
      if (bytes !== undefined && bytes !== null) {
        writeBytes = validateMemoryBytes(bytes)
      } else if (value !== undefined && value !== null && value !== '') {
        let byteWidth = size !== undefined && size !== null ? Number(size) : undefined
        if (byteWidth !== undefined) {
          if (byteWidth !== 1 && byteWidth !== 2 && byteWidth !== 4) {
            throw new Error(`Invalid size: ${size}; expected 1, 2, or 4`)
          }
        } else {
          if (!varName) {
            throw new Error('size or variable name is required when writing numeric value')
          }
          const varInfo = await this.readVariable({ variable: varName })
          byteWidth = C51_TYPE_WIDTHS.get(varInfo?.value_type)
          if (!byteWidth) {
            throw new Error(`Unsupported variable type for writeVariable: ${varInfo?.value_type || 'unknown'}`)
          }
        }
        writeBytes = serializeC51BigEndian(value, byteWidth)
      } else {
        throw new Error('either bytes or numeric value is required')
      }

      const writeRes = await this.writeMemory({ address: targetAddress, bytes: writeBytes })
      return {
        ...writeRes,
        variable: varName || null,
        address: targetAddress,
        bytes: writeBytes,
      }
    },

    close,
    dispose: close,
  }
}
