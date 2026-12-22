/**
 * UVSOCK debug & simulator HTTP routes (`KeilUvscMcp.exe` bridge).
 * Keeps `server.mjs` modular while exposing debug session, run control,
 * breakpoints, and variable/register/memory R/W with structured error codes.
 */
import { basename } from 'node:path'
import {
  discoverUvscMcp as defaultDiscoverUvscMcp,
  resolvePcToSource as defaultResolvePcToSource,
} from '../../keil-uvsc.mjs'

const CONTROL_ACTIONS = new Set(['run', 'stop', 'reset', 'stepInstruction', 'stepOver'])
const READ_KINDS = new Set(['variable', 'variables', 'register', 'registers', 'memory', 'expression'])
const WRITE_KINDS = new Set(['variable', 'register', 'memory'])

function classifyDebugError(error) {
  const message = error?.message || String(error || 'UVSC debug error')
  if (
    /KeilUvscMcp\.exe|not found|未找到|not initialized|is not running|client is closed|ENOENT/i.test(message)
  ) {
    return { status: 503, code: 'UVSC_UNAVAILABLE', error: message }
  }
  if (
    /required|must be|invalid|unsupported|valid variable identifier|0\.\.255|either bytes or numeric value|Invalid size/i.test(
      message,
    )
  ) {
    return { status: 400, code: 'INVALID_INPUT', error: message }
  }
  return { status: 502, code: 'UVSC_ERROR', error: message }
}

async function readJsonBody(req, res, readBody, sendJson) {
  try {
    return await readBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, code: 'INVALID_JSON', error: error?.message || 'invalid JSON body' })
    return null
  }
}

function parsePcNumber(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : null
  }
  if (typeof raw !== 'string') return null
  let trimmed = raw.trim()
  if (!trimmed) return null
  if (/^C:/i.test(trimmed)) trimmed = trimmed.slice(2).trim()
  if (/^0x([0-9a-f]+)$/i.test(trimmed)) return parseInt(trimmed.slice(2), 16)
  const hexH = /^([0-9a-f]+)h$/i.exec(trimmed)
  if (hexH) return parseInt(hexH[1], 16)
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  return null
}

function formatPcHex(pcNum) {
  if (pcNum === null || !Number.isFinite(pcNum) || pcNum < 0) return ''
  const hex = Math.trunc(pcNum).toString(16).toUpperCase()
  return `0x${hex.length < 4 ? hex.padStart(4, '0') : hex}`
}

async function queryClientPc(uvscClient) {
  if (!uvscClient) return null
  if (typeof uvscClient.readRegister === 'function') {
    try {
      const reg = await uvscClient.readRegister({ register: 'PC' })
      const parsed = parsePcNumber(reg?.value ?? reg?.display)
      if (parsed !== null) return parsed
    } catch {
      // fall through to evalExpression
    }
  }
  if (typeof uvscClient.evalExpression === 'function') {
    try {
      const expr = await uvscClient.evalExpression({ expression: 'PC' })
      const parsed = parsePcNumber(expr?.value ?? expr?.display)
      if (parsed !== null) return parsed
    } catch {
      // best-effort
    }
  }
  return null
}

export async function handleDebugRoute({
  req,
  res,
  url,
  settings,
  uvscClient,
  readBody,
  sendJson,
  readProjectInfo,
  discoverUvscMcp = defaultDiscoverUvscMcp,
  resolvePcToSource = defaultResolvePcToSource,
}) {
  if (url.pathname === '/api/debug/status') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }

    let mcp
    try {
      mcp = discoverUvscMcp(settings?.debug?.uvscMcpPath ?? '')
    } catch (error) {
      mcp = { found: false, exePath: '', source: '', tried: [], error: error?.message || String(error) }
    }

    const snapshot = uvscClient?.getSnapshot?.() ?? {
      started: false,
      connected: false,
      mode: '',
      port: 0,
      projectFile: '',
      breakpoints: [],
    }

    let execution = null
    let statusError = ''
    if (uvscClient && snapshot.connected) {
      try {
        execution = await uvscClient.getStatus()
      } catch (error) {
        statusError = error?.message || String(error)
      }
    }

    let friendlyMessage = '调试器已连接'
    if (!mcp.found) {
      friendlyMessage = mcp.error || '未找到 KeilUvscMcp.exe，请检查安装或路径配置'
    } else if (!uvscClient) {
      friendlyMessage = '调试客户端未初始化'
    } else if (!snapshot.connected) {
      friendlyMessage = '调试器未连接；可选择 attach（连接已打开的 µVision）或 auto（自动启动仿真器）'
    } else if (statusError) {
      friendlyMessage = statusError
    }

    sendJson(res, 200, {
      ok: true,
      available: Boolean(mcp.found && uvscClient),
      mcp,
      connected: Boolean(snapshot.connected),
      snapshot,
      breakpoints: snapshot.breakpoints ?? uvscClient?.listBreakpoints?.() ?? [],
      execution,
      ...(statusError ? { statusError } : {}),
      friendlyMessage,
    })
    return true
  }

  if (url.pathname === '/api/debug/pc') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const snapshot = uvscClient?.getSnapshot?.() ?? { connected: false, projectFile: '' }
    if (!uvscClient || !snapshot.connected) {
      sendJson(res, 200, { ok: true, connected: false, pc: null, pcHex: '', location: null })
      return true
    }

    const project = String(url.searchParams.get('project') ?? settings?.project ?? snapshot.projectFile ?? '').trim()
    const pc = await queryClientPc(uvscClient)
    const pcHex = formatPcHex(pc)
    let location = null
    if (pc !== null && project) {
      location = await resolvePcToSource({
        pc,
        project,
        ...(typeof readProjectInfo === 'function' ? { readProjectInfoImpl: readProjectInfo } : {}),
      }).catch(() => null)
    }

    sendJson(res, 200, {
      ok: true,
      connected: true,
      pc,
      pcHex,
      location,
    })
    return true
  }

  if (url.pathname === '/api/debug/connect') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true
    if (!uvscClient) {
      sendJson(res, 503, { ok: false, code: 'UVSC_UNAVAILABLE', error: '调试客户端未初始化' })
      return true
    }

    const mode = String(body.mode ?? 'attach').trim().toLowerCase()
    if (mode !== 'attach' && mode !== 'auto') {
      sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: 'mode must be "attach" or "auto"' })
      return true
    }
    const port = body.port === undefined || body.port === null || body.port === '' ? 4823 : Number(body.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: 'port must be an integer in 1..65535' })
      return true
    }

    const keilPath = typeof body.keilPath === 'string' ? body.keilPath.trim() : ''
    const projectFile =
      typeof body.projectFile === 'string'
        ? body.projectFile.trim()
        : mode === 'auto'
          ? String(settings?.project ?? '').trim()
          : ''

    try {
      const result =
        body.reconnect === true
          ? await uvscClient.reconnect({ mode, port, keilPath, projectFile })
          : await uvscClient.connect({ mode, port, keilPath, projectFile })
      sendJson(res, 200, {
        ...result,
        ok: true,
        result,
        snapshot: uvscClient.getSnapshot(),
      })
    } catch (error) {
      const info = classifyDebugError(error)
      sendJson(res, info.status, { ok: false, code: info.code, error: info.error })
    }
    return true
  }

  if (url.pathname === '/api/debug/disconnect') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true
    if (!uvscClient) {
      sendJson(res, 503, { ok: false, code: 'UVSC_UNAVAILABLE', error: '调试客户端未初始化' })
      return true
    }
    try {
      const result = await uvscClient.disconnect()
      if (body.closeClient === true || body.close === true) {
        await uvscClient.close()
      }
      sendJson(res, 200, {
        ...result,
        ok: true,
        result,
        snapshot: uvscClient.getSnapshot(),
      })
    } catch (error) {
      const info = classifyDebugError(error)
      sendJson(res, info.status, { ok: false, code: info.code, error: info.error })
    }
    return true
  }

  if (url.pathname === '/api/debug/enter') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    if (!uvscClient) {
      sendJson(res, 503, { ok: false, code: 'UVSC_UNAVAILABLE', error: '调试客户端未初始化' })
      return true
    }
    try {
      const result = await uvscClient.enterDebug()
      sendJson(res, 200, { ...result, ok: true, result, snapshot: uvscClient.getSnapshot() })
    } catch (error) {
      const info = classifyDebugError(error)
      sendJson(res, info.status, { ok: false, code: info.code, error: info.error })
    }
    return true
  }

  if (url.pathname === '/api/debug/exit') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    if (!uvscClient) {
      sendJson(res, 503, { ok: false, code: 'UVSC_UNAVAILABLE', error: '调试客户端未初始化' })
      return true
    }
    try {
      const result = await uvscClient.exitDebug()
      sendJson(res, 200, { ...result, ok: true, result, snapshot: uvscClient.getSnapshot() })
    } catch (error) {
      const info = classifyDebugError(error)
      sendJson(res, info.status, { ok: false, code: info.code, error: info.error })
    }
    return true
  }

  if (url.pathname === '/api/debug/control') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true
    if (!uvscClient) {
      sendJson(res, 503, { ok: false, code: 'UVSC_UNAVAILABLE', error: '调试客户端未初始化' })
      return true
    }
    const action = String(body.action ?? '').trim()
    if (!CONTROL_ACTIONS.has(action)) {
      sendJson(res, 400, {
        ok: false,
        code: 'INVALID_INPUT',
        error: 'action must be one of: run, stop, reset, stepInstruction, stepOver',
      })
      return true
    }
    try {
      const result = await uvscClient[action]()
      const snapshot = uvscClient.getSnapshot()
      const stopped =
        result?.execution_state === 'stopped' ||
        (result?.execution_state !== 'running' &&
          (action === 'stop' || action === 'reset' || action === 'stepInstruction' || action === 'stepOver'))

      let extraPc = {}
      if (stopped) {
        const project = String(body.project ?? settings?.project ?? snapshot?.projectFile ?? '').trim()
        let pc = parsePcNumber(result?.pc)
        if (pc === null) {
          pc = await queryClientPc(uvscClient)
        }
        const pcHex = formatPcHex(pc)
        let pcLocation = null
        if (result?.file && Number.isInteger(Number(result?.line)) && Number(result.line) > 0) {
          pcLocation = {
            file: String(result.file),
            line: Number(result.line),
            ...(result.module ? { module: String(result.module) } : {}),
            ...(pc !== null ? { address: pc > 0xffff ? pc & 0xffff : pc } : {}),
          }
        } else if (pc !== null && project) {
          pcLocation = await resolvePcToSource({
            pc,
            project,
            ...(typeof readProjectInfo === 'function' ? { readProjectInfoImpl: readProjectInfo } : {}),
          }).catch(() => null)
        }
        extraPc = {
          ...(pc !== null ? { pc, pcHex } : {}),
          pcLocation,
        }
      }

      sendJson(res, 200, { ...result, ok: true, action, result, snapshot, ...extraPc })
    } catch (error) {
      const info = classifyDebugError(error)
      sendJson(res, info.status, { ok: false, code: info.code, error: info.error })
    }
    return true
  }

  if (url.pathname === '/api/debug/breakpoint/set') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true
    if (!uvscClient) {
      sendJson(res, 503, { ok: false, code: 'UVSC_UNAVAILABLE', error: '调试客户端未初始化' })
      return true
    }
    const file = typeof body.file === 'string' ? body.file.trim() : ''
    const hasLine = body.line !== undefined && body.line !== null && body.line !== ''
    const line = hasLine ? Number(body.line) : undefined
    if (hasLine && (!Number.isInteger(line) || line <= 0)) {
      sendJson(res, 400, {
        ok: false,
        code: 'INVALID_INPUT',
        error: 'breakpoint line must be a positive integer',
      })
      return true
    }

    let expression = typeof body.expression === 'string' ? body.expression.trim() : ''
    if (!expression && file && line) {
      expression = `${basename(file)}\\${line}`
    }
    if (!expression) {
      sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: 'breakpoint expression is required' })
      return true
    }
    try {
      const result = await uvscClient.setBreakpoint({
        expression,
        ...(file ? { file } : {}),
        ...(line ? { line } : {}),
      })
      sendJson(res, 200, {
        ...result,
        ok: true,
        result,
        breakpoints: uvscClient.listBreakpoints(),
      })
    } catch (error) {
      const info = classifyDebugError(error)
      sendJson(res, info.status, { ok: false, code: info.code, error: info.error })
    }
    return true
  }

  if (url.pathname === '/api/debug/breakpoint/clear') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true
    if (!uvscClient) {
      sendJson(res, 503, { ok: false, code: 'UVSC_UNAVAILABLE', error: '调试客户端未初始化' })
      return true
    }
    const rawTick = body.tickMark !== undefined ? body.tickMark : body.tick_mark
    if (rawTick === undefined || rawTick === null || rawTick === '' || !Number.isInteger(Number(rawTick))) {
      sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: 'tickMark must be an integer' })
      return true
    }
    try {
      const result = await uvscClient.clearBreakpoint({ tickMark: Number(rawTick) })
      sendJson(res, 200, {
        ...result,
        ok: true,
        result,
        breakpoints: uvscClient.listBreakpoints(),
      })
    } catch (error) {
      const info = classifyDebugError(error)
      sendJson(res, info.status, { ok: false, code: info.code, error: info.error })
    }
    return true
  }

  if (url.pathname === '/api/debug/read') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true
    if (!uvscClient) {
      sendJson(res, 503, { ok: false, code: 'UVSC_UNAVAILABLE', error: '调试客户端未初始化' })
      return true
    }
    const kind = String(body.kind ?? '').trim()
    if (!READ_KINDS.has(kind)) {
      sendJson(res, 400, {
        ok: false,
        code: 'INVALID_INPUT',
        error: 'kind must be one of: variable, variables, register, registers, memory, expression',
      })
      return true
    }
    try {
      let result
      if (kind === 'variable') {
        result = await uvscClient.readVariable({ variable: body.variable })
      } else if (kind === 'variables') {
        result = await uvscClient.readVariables({ variables: body.variables })
      } else if (kind === 'register') {
        result = await uvscClient.readRegister({ register: body.register })
      } else if (kind === 'registers') {
        result = await uvscClient.readRegisters()
      } else if (kind === 'memory') {
        result = await uvscClient.readMemory({ address: body.address, length: body.length })
      } else {
        result = await uvscClient.evalExpression({
          expression: body.expression,
          leadingSpace: Boolean(body.leadingSpace),
        })
      }
      const spread = result && typeof result === 'object' && !Array.isArray(result) ? result : {}
      sendJson(res, 200, { ...spread, ok: true, kind, result })
    } catch (error) {
      const info = classifyDebugError(error)
      sendJson(res, info.status, { ok: false, code: info.code, error: info.error })
    }
    return true
  }

  if (url.pathname === '/api/debug/write') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true
    if (!uvscClient) {
      sendJson(res, 503, { ok: false, code: 'UVSC_UNAVAILABLE', error: '调试客户端未初始化' })
      return true
    }
    const kind = String(body.kind ?? '').trim()
    if (!WRITE_KINDS.has(kind)) {
      sendJson(res, 400, {
        ok: false,
        code: 'INVALID_INPUT',
        error: 'kind must be one of: variable, register, memory',
      })
      return true
    }
    try {
      let result
      if (kind === 'variable') {
        result = await uvscClient.writeVariable({
          variable: body.variable,
          bytes: body.bytes,
          value: body.value,
          size: body.size,
          address: body.address,
        })
      } else if (kind === 'register') {
        result = await uvscClient.writeRegister({ register: body.register, value: body.value })
      } else {
        result = await uvscClient.writeMemory({ address: body.address, bytes: body.bytes })
      }
      const spread = result && typeof result === 'object' && !Array.isArray(result) ? result : {}
      sendJson(res, 200, { ...spread, ok: true, kind, result })
    } catch (error) {
      const info = classifyDebugError(error)
      sendJson(res, info.status, { ok: false, code: info.code, error: info.error })
    }
    return true
  }

  return false
}
