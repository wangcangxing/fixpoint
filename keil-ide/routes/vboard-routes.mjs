/**
 * Built-in clean-room Virtual 8051 Development Board HTTP routes (`/api/vboard/*`).
 *
 * Drives the shared `VirtualBoard` singleton (`../../keil-vboard.mjs`) with zero
 * external hardware or vendor binaries required.
 */
import { getSharedVirtualBoard } from '../../keil-vboard.mjs'

async function readJsonBody(req, res, readBody, sendJson) {
  try {
    return (await readBody(req)) ?? {}
  } catch (error) {
    sendJson(res, 400, { ok: false, code: 'INVALID_JSON', error: error?.message || 'invalid JSON body' })
    return null
  }
}

function clampInt(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

function parseBreakpoints(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .map((v) => (typeof v === 'string' && /^0x[0-9a-f]+$/i.test(v.trim()) ? Number.parseInt(v.trim(), 16) : Number(v)))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff)
}

export async function handleVboardRoute({
  req,
  res,
  url,
  readBody,
  sendJson,
  board = getSharedVirtualBoard(),
}) {
  if (url.pathname === '/api/vboard/state') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    sendJson(res, 200, { ok: true, snapshot: board.getSnapshot() })
    return true
  }

  if (url.pathname === '/api/vboard/load') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    if (typeof body.hex === 'string' && body.hex.trim()) {
      const result = board.loadHex(body.hex, {
        meta: body.meta ?? null,
        lineMap: Array.isArray(body.lineMap) ? body.lineMap : [],
      })
      sendJson(res, 200, {
        ok: Boolean(result.ok),
        diagnostics: result.diagnostics ?? [],
        snapshot: result.snapshot,
      })
      return true
    }

    if (typeof body.source !== 'string') {
      sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: '请提供 source 或 hex 字段' })
      return true
    }

    const result = board.loadSource({
      source: body.source,
      language: typeof body.language === 'string' ? body.language : 'c51',
      file: typeof body.file === 'string' && body.file.trim() ? body.file.trim() : 'main.c',
      options: body.options && typeof body.options === 'object' ? body.options : {},
    })
    sendJson(res, 200, {
      ok: Boolean(result.ok),
      diagnostics: result.diagnostics ?? [],
      stats: result.stats ?? null,
      lineMap: result.lineMap ?? [],
      snapshot: result.snapshot,
    })
    return true
  }

  if (url.pathname === '/api/vboard/compile-run') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    if (typeof body.source !== 'string') {
      sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: '请提供 source 字段' })
      return true
    }

    const loaded = board.loadSource({
      source: body.source,
      language: typeof body.language === 'string' ? body.language : 'c51',
      file: typeof body.file === 'string' && body.file.trim() ? body.file.trim() : 'main.c',
      options: body.options && typeof body.options === 'object' ? body.options : {},
    })
    if (!loaded.ok) {
      sendJson(res, 200, {
        ok: false,
        phase: 'compile',
        diagnostics: loaded.diagnostics ?? [],
        stats: loaded.stats ?? null,
        lineMap: loaded.lineMap ?? [],
        snapshot: loaded.snapshot,
      })
      return true
    }

    const runResult = board.run({
      maxCycles: clampInt(body.maxCycles, 50_000, 1, 5_000_000),
      maxSteps: clampInt(body.maxSteps, 50_000, 1, 5_000_000),
      breakpoints: parseBreakpoints(body.breakpoints),
      stopOnHaltLoop: body.stopOnHaltLoop !== undefined ? Boolean(body.stopOnHaltLoop) : true,
    })
    sendJson(res, 200, {
      ok: true,
      phase: 'run',
      diagnostics: loaded.diagnostics ?? [],
      stats: loaded.stats ?? null,
      lineMap: loaded.lineMap ?? [],
      run: {
        reason: runResult.reason,
        steps: runResult.steps,
        cycles: runResult.cycles,
        pc: runResult.pc,
      },
      snapshot: runResult.snapshot,
    })
    return true
  }

  if (url.pathname === '/api/vboard/run') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const runResult = board.run({
      maxCycles: clampInt(body.maxCycles, 50_000, 1, 5_000_000),
      maxSteps: clampInt(body.maxSteps, 50_000, 1, 5_000_000),
      breakpoints: parseBreakpoints(body.breakpoints),
      stopOnHaltLoop: body.stopOnHaltLoop !== undefined ? Boolean(body.stopOnHaltLoop) : true,
    })
    sendJson(res, 200, {
      ok: true,
      run: {
        reason: runResult.reason,
        steps: runResult.steps,
        cycles: runResult.cycles,
        pc: runResult.pc,
      },
      snapshot: runResult.snapshot,
    })
    return true
  }

  if (url.pathname === '/api/vboard/step') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const count = clampInt(body.count, 1, 1, 100_000)
    const stepResult = board.step(count)
    sendJson(res, 200, {
      ok: true,
      steps: stepResult.steps,
      last: stepResult.last ?? null,
      snapshot: stepResult.snapshot,
    })
    return true
  }

  if (url.pathname === '/api/vboard/reset') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    sendJson(res, 200, { ok: true, snapshot: board.reset() })
    return true
  }

  if (url.pathname === '/api/vboard/key') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const index = Number(body.index)
    if (!Number.isInteger(index) || index < 0 || index > 3) {
      sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: 'index 必须是 0..3 的整数' })
      return true
    }
    try {
      const snapshot = board.setKey(index, Boolean(body.pressed))
      sendJson(res, 200, { ok: true, snapshot })
    } catch (error) {
      sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: error?.message || String(error) })
    }
    return true
  }

  if (url.pathname === '/api/vboard/uart') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    if (body.clear) {
      sendJson(res, 200, { ok: true, snapshot: board.clearUart() })
      return true
    }
    if (body.data === undefined || body.data === null) {
      sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: '请提供 data 字段或 clear: true' })
      return true
    }
    const data = Array.isArray(body.data) ? body.data : String(body.data)
    sendJson(res, 200, { ok: true, snapshot: board.sendUart(data) })
    return true
  }

  return false
}
