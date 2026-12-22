/**
 * Proteus virtual simulation HTTP routes (`/api/proteus/*`).
 * Keeps `server.mjs` modular while exposing status, `.pdsprj`/XML inspection,
 * `.hex` firmware binding with backups, and friendly degradation when Proteus
 * is not installed locally.
 */
import { open, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  bindHexToProteusProject as defaultBindHexToProteusProject,
  discoverProteus as defaultDiscoverProteus,
  inspectProteusProject as defaultInspectProteusProject,
  launchProteusSimulation as defaultLaunchProteusSimulation,
  validateProteusZipFile as defaultValidateProteusZipFile,
} from '../../keil-proteus.mjs'
import {
  discoverProteusBridge as defaultDiscoverProteusBridge,
  inspectProteusViaBridge as defaultInspectProteusViaBridge,
  startProteusAuto as defaultStartProteusAuto,
} from '../../keil-proteus-bridge.mjs'

async function isZipHeader(filePath) {
  let handle
  try {
    handle = await open(filePath, 'r')
    const head = Buffer.alloc(4)
    const { bytesRead } = await handle.read(head, 0, 4, 0)
    return bytesRead === 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04
  } catch {
    return false
  } finally {
    await handle?.close?.().catch(() => {})
  }
}

async function readJsonBody(req, res, readBody, sendJson) {
  try {
    return await readBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, code: 'INVALID_JSON', error: error?.message || 'invalid JSON body' })
    return null
  }
}

function isSupportedProteusExt(filePath) {
  return /\.(pdsprj|xml)$/i.test(String(filePath ?? '').trim())
}

export async function handleProteusRoute({
  req,
  res,
  url,
  settings,
  readProjectInfo,
  readBody,
  sendJson,
  discoverProteus = defaultDiscoverProteus,
  inspectProteusProject = defaultInspectProteusProject,
  bindHexToProteusProject = defaultBindHexToProteusProject,
  launchProteusSimulation = defaultLaunchProteusSimulation,
  discoverProteusBridge = defaultDiscoverProteusBridge,
  inspectProteusViaBridge = defaultInspectProteusViaBridge,
  startProteusAuto = defaultStartProteusAuto,
  validateZipFile = defaultValidateProteusZipFile,
}) {
  if (url.pathname === '/api/proteus/status') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }

    let probe
    try {
      probe = await discoverProteus({ explicitPath: settings?.proteus?.pdsPath ?? '' })
    } catch (error) {
      probe = {
        available: false,
        running: false,
        pdsPath: '',
        source: '',
        tried: [],
        friendlyMessage: error?.message || '未检测到本地 Proteus (PDS.EXE)',
      }
    }

    let bridge = { linked: false, root: '', cliPath: '', pdsAvailable: false, python: '' }
    try {
      bridge = await discoverProteusBridge({
        overrideDir: settings?.proteus?.bridgeDir ?? '',
        explicitPdsPath: settings?.proteus?.pdsPath ?? '',
      })
    } catch {
      // Keep status available even if bridge discovery fails.
    }

    const project = String(settings?.project ?? '').trim()
    const info = project && typeof readProjectInfo === 'function' ? await readProjectInfo(project).catch(() => null) : null
    const hexPath = info?.hexPath ? String(info.hexPath) : ''
    const hexExists = hexPath ? Boolean(await stat(hexPath).then((s) => s.isFile(), () => false)) : false

    sendJson(res, 200, {
      ok: true,
      available: Boolean(probe.available),
      running: Boolean(probe.running),
      pdsPath: probe.pdsPath || '',
      source: probe.source || '',
      tried: Array.isArray(probe.tried) ? probe.tried : [],
      friendlyMessage: probe.friendlyMessage || '',
      hexPath,
      hexExists,
      bridge: {
        linked: Boolean(bridge.linked),
        root: bridge.root || '',
        cliPath: bridge.cliPath || '',
        pdsAvailable: Boolean(bridge.pdsAvailable),
        python: bridge.python || '',
      },
    })
    return true
  }

  if (url.pathname === '/api/proteus/inspect') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const filePath = String(body.filePath ?? body.projectFile ?? '').trim()
    if (!filePath || !isSupportedProteusExt(filePath)) {
      sendJson(res, 400, {
        ok: false,
        code: 'INVALID_INPUT',
        error: '请提供有效的 .pdsprj 或 .xml Proteus 工程文件路径',
      })
      return true
    }

    const fileStat = await stat(filePath).catch(() => null)
    if (!fileStat || !fileStat.isFile()) {
      sendJson(res, 404, {
        ok: false,
        code: 'NOT_FOUND',
        error: `Proteus 工程文件不存在: ${filePath}`,
      })
      return true
    }

    // Real ZIP `.pdsprj` projects are parsed by `proteus-bridge inspect` (PROJECT.XML metadata,
    // FIRMWARE.XML, ROOT.DSN MCU scan). Legacy XML projects keep the local parser.
    if (/\.pdsprj$/i.test(filePath) && (await isZipHeader(filePath))) {
      try {
        await validateZipFile(filePath)
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          code: 'ZIP_SLIP',
          error: err?.message || String(err),
        })
        return true
      }

      const bridgeResult = await inspectProteusViaBridge({
        overrideDir: settings?.proteus?.bridgeDir ?? '',
        project: filePath,
      })
      if (bridgeResult.ok) {
        sendJson(res, 200, { ...bridgeResult, source: 'proteus-bridge' })
        return true
      }
      if (bridgeResult.code !== 'BRIDGE_UNAVAILABLE') {
        sendJson(res, bridgeResult.code === 'NOT_FOUND' ? 404 : 400, {
          ok: false,
          code: bridgeResult.code || 'INSPECT_FAILED',
          error: bridgeResult.error || 'Proteus 工程解析失败',
        })
        return true
      }
    }

    try {
      const info = await inspectProteusProject(filePath)
      sendJson(res, 200, { ...info, ok: true })
    } catch (error) {
      const status = error?.code === 'NOT_FOUND' || error?.code === 'ENOENT' ? 404 : 400
      sendJson(res, status, {
        ok: false,
        code: status === 404 ? 'NOT_FOUND' : 'INSPECT_ERROR',
        error: error?.message || String(error),
      })
    }
    return true
  }

  if (url.pathname === '/api/proteus/bind') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const filePath = String(body.filePath ?? body.projectFile ?? '').trim()
    if (!filePath || !isSupportedProteusExt(filePath)) {
      sendJson(res, 400, {
        ok: false,
        code: 'INVALID_INPUT',
        error: '请提供有效的 .pdsprj 或 .xml Proteus 工程文件路径',
      })
      return true
    }

    const fileStat = await stat(filePath).catch(() => null)
    if (!fileStat || !fileStat.isFile()) {
      sendJson(res, 404, {
        ok: false,
        code: 'NOT_FOUND',
        error: `Proteus 工程文件不存在: ${filePath}`,
      })
      return true
    }

    const project = String(settings?.project ?? '').trim()
    const info = project && typeof readProjectInfo === 'function' ? await readProjectInfo(project).catch(() => null) : null
    const hexPath = String(body.hexPath ?? '').trim() || (info?.hexPath ? String(info.hexPath) : '')
    if (!hexPath || !/\.hex$/i.test(hexPath)) {
      sendJson(res, 400, {
        ok: false,
        code: 'INVALID_INPUT',
        error: '请提供有效的 .hex 固件路径（当前 Keil 工程也未生成 hex）',
      })
      return true
    }

    const backup =
      settings?.backup && typeof settings.backup === 'object'
        ? { enabled: settings.backup.enabled !== false, dir: String(settings.backup.dir ?? '').trim() }
        : { enabled: true, dir: '' }
    const projectDir = info?.projectDir || (project ? dirname(project) : '')

    try {
      const result = await bindHexToProteusProject({
        projectFile: filePath,
        hexPath,
        dryRun: Boolean(body.dryRun),
        backup,
        projectDir,
      })
      sendJson(res, 200, { ...result, ok: true })
    } catch (error) {
      const status = error?.code === 'NOT_FOUND' || error?.code === 'ENOENT' ? 404 : 400
      sendJson(res, status, {
        ok: false,
        code: status === 404 ? 'NOT_FOUND' : 'BIND_ERROR',
        error: error?.message || String(error),
      })
    }
    return true
  }

  if (url.pathname === '/api/proteus/launch') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const filePath = String(body.filePath ?? body.pdsprjPath ?? '').trim()
    if (filePath !== '') {
      if (!isSupportedProteusExt(filePath)) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_INPUT',
          error: '请提供有效的 .pdsprj 或 .xml Proteus 工程文件路径',
        })
        return true
      }
      const fileStat = await stat(filePath).catch(() => null)
      if (!fileStat || !fileStat.isFile()) {
        sendJson(res, 404, {
          ok: false,
          code: 'NOT_FOUND',
          error: `Proteus 工程文件不存在: ${filePath}`,
        })
        return true
      }
    }

    const result = await launchProteusSimulation({
      pdsprjPath: filePath,
      explicitPdsPath: settings?.proteus?.pdsPath ?? '',
    })

    if (!result.ok) {
      const status =
        result.code === 'PROTEUS_UNAVAILABLE'
          ? 503
          : result.code === 'NOT_FOUND'
            ? 404
            : 400
      sendJson(res, status, {
        ok: false,
        code: result.code || 'PROTEUS_ERROR',
        error: result.friendlyMessage || result.error || '无法启动 Proteus',
        ...(result.friendlyMessage ? { friendlyMessage: result.friendlyMessage } : {}),
      })
      return true
    }

    sendJson(res, 200, { ...result, ok: true })
    return true
  }

  if (url.pathname === '/api/proteus/run') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const filePath = String(body.filePath ?? body.project ?? '').trim()
    if (!filePath || !/\.pdsprj$/i.test(filePath)) {
      sendJson(res, 400, {
        ok: false,
        code: 'INVALID_INPUT',
        error: '请提供有效的 .pdsprj Proteus 工程文件路径（仿真仅支持真实 ZIP 工程）',
      })
      return true
    }
    const fileStat = await stat(filePath).catch(() => null)
    if (!fileStat || !fileStat.isFile()) {
      sendJson(res, 404, {
        ok: false,
        code: 'NOT_FOUND',
        error: `Proteus 工程文件不存在: ${filePath}`,
      })
      return true
    }
    if (!(await isZipHeader(filePath))) {
      sendJson(res, 400, {
        ok: false,
        code: 'INVALID_PROJECT',
        error: '不是有效的 .pdsprj 工程（缺少 ZIP 头 PK\\x03\\x04）',
      })
      return true
    }
    try {
      await validateZipFile(filePath)
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        code: 'ZIP_SLIP',
        error: err?.message || String(err),
      })
      return true
    }

    const project = String(settings?.project ?? '').trim()
    const info = project && typeof readProjectInfo === 'function' ? await readProjectInfo(project).catch(() => null) : null
    let hexPath = String(body.hexPath ?? body.firmware ?? '').trim() || (info?.hexPath ? String(info.hexPath) : '')
    if (hexPath) {
      if (!/\.hex$/i.test(hexPath)) {
        sendJson(res, 400, {
          ok: false,
          code: 'INVALID_INPUT',
          error: '固件文件必须为 .hex 格式',
        })
        return true
      }
      const hexStat = await stat(hexPath).catch(() => null)
      if (!hexStat || !hexStat.isFile()) {
        sendJson(res, 400, {
          ok: false,
          code: 'FIRMWARE_NOT_FOUND',
          error: `固件文件不存在: ${hexPath}`,
        })
        return true
      }
    }

    const rawSeconds = body.seconds === undefined || body.seconds === null || body.seconds === ''
      ? 3
      : Number(body.seconds)
    if (!Number.isFinite(rawSeconds) || rawSeconds < 0) {
      sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: 'seconds 必须是非负数字' })
      return true
    }
    const seconds = Math.min(rawSeconds, 300)
    const log = body.log === undefined ? seconds > 0 : Boolean(body.log)
    const netlist = body.netlist ? String(body.netlist).trim() : ''
    const screenshot = body.screenshot ? String(body.screenshot).trim() : ''
    const mcu = body.mcu ? String(body.mcu).trim() : ''
    const workdir = body.workdir ? String(body.workdir).trim() : ''
    const exe = body.exe ? String(body.exe).trim() : ''

    const task = startProteusAuto({
      overrideDir: body.overrideDir ? String(body.overrideDir).trim() : (settings?.proteus?.bridgeDir ?? ''),
      project: filePath,
      seconds,
      log,
      netlist: netlist || undefined,
      screenshot: screenshot || undefined,
      firmware: hexPath || undefined,
      mcu: mcu || undefined,
      workdir: workdir || undefined,
      exe: exe || undefined,
    })
    const outcome = await task.done
    if (!outcome.ok) {
      const status = outcome.code === 'BRIDGE_UNAVAILABLE' ? 503 : 400
      sendJson(res, status, {
        ok: false,
        code: outcome.code || 'PROTEUS_RUN_FAILED',
        error: outcome.error || 'Proteus 仿真失败',
        exitCode: outcome.exitCode ?? null,
      })
      return true
    }
    sendJson(res, 200, { ...outcome.result, ok: true })
    return true
  }

  return false
}
