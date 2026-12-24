/**
 * Headless Netnode bridge HTTP routes (`/api/netnode/*`).
 * Never launches Electron or any GUI window; gracefully reports `linked: false` / `503`
 * when sibling Netnode is not installed.
 */
import {
  compileRunInNetnode as defaultCompileRunInNetnode,
  discoverNetnode as defaultDiscoverNetnode,
  runHexInNetnode as defaultRunHexInNetnode,
} from '../../keil-netnode-bridge.mjs'

async function readJsonBody(req, res, readBody, sendJson) {
  try {
    return (await readBody(req)) ?? {}
  } catch (error) {
    sendJson(res, 400, { ok: false, code: 'INVALID_JSON', error: error?.message || 'invalid JSON body' })
    return null
  }
}

export async function handleNetnodeRoute({
  req,
  res,
  url,
  settings,
  readBody,
  sendJson,
  discoverNetnode = defaultDiscoverNetnode,
  runHexInNetnode = defaultRunHexInNetnode,
  compileRunInNetnode = defaultCompileRunInNetnode,
}) {
  const overrideDir = String(settings?.netnode?.dir ?? '').trim()

  if (url.pathname === '/api/netnode/status') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    sendJson(res, 200, { ok: true, ...discoverNetnode(overrideDir) })
    return true
  }

  if (url.pathname === '/api/netnode/run') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const hexPath = String(body.hexPath ?? '').trim()
    if (!hexPath) {
      sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: 'hexPath is required' })
      return true
    }
    const result = await runHexInNetnode({
      hexPath,
      preset: body.preset,
      cycles: body.cycles,
      netnodeDir: body.netnodeDir ? String(body.netnodeDir).trim() : overrideDir,
    })
    const status = result.code === 'NETNODE_UNAVAILABLE' ? 503 : 200
    sendJson(res, status, result)
    return true
  }

  if (url.pathname === '/api/netnode/compile-run') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const sourcePath = String(body.sourcePath ?? '').trim()
    if (!sourcePath) {
      sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: 'sourcePath is required' })
      return true
    }
    const result = await compileRunInNetnode({
      sourcePath,
      preset: body.preset,
      cycles: body.cycles,
      language: body.language,
      netnodeDir: body.netnodeDir ? String(body.netnodeDir).trim() : overrideDir,
    })
    const status = result.code === 'NETNODE_UNAVAILABLE' ? 503 : 200
    sendJson(res, status, result)
    return true
  }

  return false
}
