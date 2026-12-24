/**
 * Clean-room Classic Schematic Editor & Live 8051 Circuit Simulator routes (`/api/schematic/*`).
 *
 * Drives the shared `SchematicSimulator` singleton (`../../keil-schematic.mjs`).
 * `.fpcir.json` save/open are strictly confined to the active project directory
 * via `resolveWorkspaceTarget` (`../../keil-workspace-tools.mjs`).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  SCHEMATIC_PARTS,
  SCHEMATIC_PRESETS,
  getSharedSchematicSim,
} from '../../keil-schematic.mjs'
import { resolveWorkspaceTarget } from '../../keil-workspace-tools.mjs'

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

function normalizeCircuitTarget(rawPath) {
  const s = String(rawPath ?? '').trim()
  if (!s) return ''
  return /\.fpcir\.json$/i.test(s) ? s : ''
}

function activeProjectDir(settings) {
  const project = String(settings?.project ?? '').trim()
  return project ? dirname(project) : ''
}

export async function handleSchematicRoute({
  req,
  res,
  url,
  settings,
  readBody,
  sendJson,
  sim = getSharedSchematicSim(),
}) {
  if (url.pathname === '/api/schematic/state') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    sendJson(res, 200, {
      ok: true,
      snapshot: sim.getSnapshot(),
      parts: SCHEMATIC_PARTS,
      presets: SCHEMATIC_PRESETS,
    })
    return true
  }

  if (url.pathname === '/api/schematic/circuit') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    try {
      if (typeof body.preset === 'string' && body.preset.trim()) {
        const snapshot = sim.loadPreset(body.preset.trim())
        sendJson(res, 200, { ok: true, snapshot })
        return true
      }
      if (body.circuit && typeof body.circuit === 'object' && !Array.isArray(body.circuit)) {
        const snapshot = sim.setCircuit(body.circuit)
        sendJson(res, 200, { ok: true, snapshot })
        return true
      }
      sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: '请提供 circuit 对象或 preset 名称' })
    } catch (error) {
      sendJson(res, 400, { ok: false, code: 'INVALID_CIRCUIT', error: error?.message || String(error) })
    }
    return true
  }

  if (url.pathname === '/api/schematic/compile-run') {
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

    try {
      if (typeof body.preset === 'string' && body.preset.trim()) {
        sim.loadPreset(body.preset.trim())
      } else if (body.circuit && typeof body.circuit === 'object' && !Array.isArray(body.circuit)) {
        sim.setCircuit(body.circuit)
      }
    } catch (error) {
      sendJson(res, 400, { ok: false, code: 'INVALID_CIRCUIT', error: error?.message || String(error) })
      return true
    }

    const loaded = sim.loadSource({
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

    const runResult = sim.run({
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

  if (url.pathname === '/api/schematic/run') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const runResult = sim.run({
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

  if (url.pathname === '/api/schematic/step') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const count = clampInt(body.count, 1, 1, 100_000)
    const stepResult = sim.step(count)
    sendJson(res, 200, {
      ok: true,
      steps: stepResult.steps,
      last: stepResult.last ?? null,
      snapshot: stepResult.snapshot,
    })
    return true
  }

  if (url.pathname === '/api/schematic/reset') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    sendJson(res, 200, { ok: true, snapshot: sim.reset() })
    return true
  }

  if (url.pathname === '/api/schematic/interact') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const id = String(body.id ?? '').trim()
    if (!id) {
      sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: '请提供元件 id' })
      return true
    }
    try {
      const snapshot = sim.interact(id, Boolean(body.active))
      sendJson(res, 200, { ok: true, snapshot })
    } catch (error) {
      sendJson(res, 400, { ok: false, code: 'INTERACT_ERROR', error: error?.message || String(error) })
    }
    return true
  }

  if (url.pathname === '/api/schematic/uart') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    if (body.clear) {
      sendJson(res, 200, { ok: true, snapshot: sim.clearUart() })
      return true
    }
    if (body.data === undefined || body.data === null) {
      sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: '请提供 data 字段或 clear: true' })
      return true
    }
    const data = Array.isArray(body.data) ? body.data : String(body.data)
    sendJson(res, 200, { ok: true, snapshot: sim.sendUart(data) })
    return true
  }

  if (url.pathname === '/api/schematic/save') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const projectDir = activeProjectDir(settings)
    const rawPath = String(body.path ?? '').trim()
    const safe = await resolveWorkspaceTarget({ projectDir, path: rawPath })
    if (!safe.ok) {
      sendJson(res, 403, { ok: false, code: safe.code || 'PATH_OUT_OF_BOUNDS', error: safe.error })
      return true
    }
    if (!normalizeCircuitTarget(rawPath)) {
      sendJson(res, 400, { ok: false, code: 'INVALID_EXTENSION', error: '原理图文件必须以 .fpcir.json 结尾' })
      return true
    }
    const circuit = body.circuit && typeof body.circuit === 'object' && !Array.isArray(body.circuit)
      ? body.circuit
      : sim.circuit
    try {
      await mkdir(dirname(safe.path), { recursive: true })
      const payload = `${JSON.stringify(circuit, null, 2)}\n`
      await writeFile(safe.path, payload, 'utf8')
      const snapshot = sim.setCircuit(circuit)
      sendJson(res, 200, {
        ok: true,
        path: safe.path,
        bytes: Buffer.byteLength(payload, 'utf8'),
        snapshot,
      })
    } catch (error) {
      sendJson(res, 400, { ok: false, code: 'SAVE_ERROR', error: error?.message || String(error) })
    }
    return true
  }

  if (url.pathname === '/api/schematic/open') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const projectDir = activeProjectDir(settings)
    const rawPath = String(body.path ?? '').trim()
    const safe = await resolveWorkspaceTarget({ projectDir, path: rawPath })
    if (!safe.ok) {
      sendJson(res, 403, { ok: false, code: safe.code || 'PATH_OUT_OF_BOUNDS', error: safe.error })
      return true
    }
    if (!normalizeCircuitTarget(rawPath)) {
      sendJson(res, 400, { ok: false, code: 'INVALID_EXTENSION', error: '原理图文件必须以 .fpcir.json 结尾' })
      return true
    }
    try {
      const text = await readFile(safe.path, 'utf8')
      const circuit = JSON.parse(text.replace(/^\uFEFF+/, ''))
      if (!circuit || typeof circuit !== 'object' || Array.isArray(circuit)) {
        throw new Error('原理图 JSON 根节点必须是对象')
      }
      const snapshot = sim.setCircuit(circuit)
      sendJson(res, 200, { ok: true, path: safe.path, circuit, snapshot })
    } catch (error) {
      const status = error?.code === 'ENOENT' ? 404 : 400
      sendJson(res, status, {
        ok: false,
        code: status === 404 ? 'NOT_FOUND' : 'OPEN_ERROR',
        error: error?.message || String(error),
      })
    }
    return true
  }

  return false
}
