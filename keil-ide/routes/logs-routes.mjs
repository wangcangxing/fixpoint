/**
 * Runtime & error logging HTTP routes (`/api/logs*`).
 * Backed by the shared JSONL rotating ring-buffer logger (`../../keil-logger.mjs`).
 */
import { getSharedLogger } from '../../keil-logger.mjs'

async function readJsonBody(req, res, readBody, sendJson) {
  try {
    return (await readBody(req)) ?? {}
  } catch (error) {
    sendJson(res, 400, { ok: false, code: 'INVALID_JSON', error: error?.message || 'invalid JSON body' })
    return null
  }
}

export async function handleLogsRoute({
  req,
  res,
  url,
  readBody,
  sendJson,
  logger = getSharedLogger(),
}) {
  if (url.pathname === '/api/logs') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const level = url.searchParams.get('level') || ''
    const source = url.searchParams.get('source') || ''
    const limit = url.searchParams.get('limit')
    sendJson(res, 200, {
      ok: true,
      logPath: logger.getLogPath(),
      counts: logger.counts(),
      entries: logger.list({ level, source, limit }),
    })
    return true
  }

  if (url.pathname === '/api/logs/client') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const message = String(body.message ?? '').trim()
    if (!message) {
      sendJson(res, 400, { ok: false, code: 'INVALID_INPUT', error: 'message is required' })
      return true
    }
    const entry = logger.log(body.level || 'info', body.source || 'renderer', message, body.detail ?? '')
    sendJson(res, 200, { ok: true, entry, counts: logger.counts() })
    return true
  }

  if (url.pathname === '/api/logs/clear') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return true
    }
    sendJson(res, 200, { ok: true, counts: logger.clear() })
    return true
  }

  return false
}
