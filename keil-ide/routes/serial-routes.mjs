/**
 * Lightweight serial monitor HTTP & SSE routes.
 * Enforces mutual exclusion against active flash/pipeline tasks via `getActiveFlash`.
 */
import { getSerialStatus } from '../../keil-serial-monitor.mjs'

async function readJsonBody(req, res, readBody, sendJson) {
  try {
    return await readBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error?.message || 'invalid JSON body' })
    return null
  }
}

export async function handleSerialRoute({ req, res, url, run, serialMonitor, getActiveFlash, readBody, sendJson }) {
  if (url.pathname === '/api/serial/status') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const status = await getSerialStatus({ run, session: serialMonitor })
    sendJson(res, 200, { ...status, busyFlash: Boolean(getActiveFlash?.()) })
    return true
  }

  if (url.pathname === '/api/serial/open') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    if (getActiveFlash?.()) {
      sendJson(res, 409, { ok: false, error: '已有烧录任务在运行，请先等待完成或取消后再打开串口监控' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true
    if (!serialMonitor) {
      sendJson(res, 503, { ok: false, error: '串口监控模块未初始化' })
      return true
    }
    try {
      const snapshot = await serialMonitor.open({
        port: body.port,
        baudRate: body.baudRate ?? 115200,
      })
      sendJson(res, 200, { ok: true, ...snapshot, snapshot })
    } catch (error) {
      const msg = error?.message || String(error)
      const status = /已处于打开状态/.test(msg) ? 409 : 400
      sendJson(res, status, { ok: false, error: msg })
    }
    return true
  }

  if (url.pathname === '/api/serial/close') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    if (!serialMonitor) {
      sendJson(res, 503, { ok: false, error: '串口监控模块未初始化' })
      return true
    }
    const snapshot = await serialMonitor.close()
    sendJson(res, 200, { ok: true, ...snapshot, snapshot })
    return true
  }

  if (url.pathname === '/api/serial/send') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true
    if (!serialMonitor) {
      sendJson(res, 503, { ok: false, error: '串口监控模块未初始化' })
      return true
    }
    const snap = serialMonitor.getSnapshot?.()
    if (!snap?.connected) {
      sendJson(res, 400, { ok: false, error: '串口未连接' })
      return true
    }
    if (typeof body.text !== 'string') {
      sendJson(res, 400, { ok: false, error: '发送内容必须是字符串' })
      return true
    }
    const appendNewline = body.appendNewline === undefined ? true : Boolean(body.appendNewline)
    if (body.text === '' && !appendNewline) {
      sendJson(res, 400, { ok: false, error: '发送内容不能为空' })
      return true
    }
    try {
      const result = serialMonitor.send({ text: body.text, appendNewline })
      sendJson(res, 200, result)
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error?.message || String(error) })
    }
    return true
  }

  if (url.pathname === '/api/serial/stream') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    if (!serialMonitor) {
      sendJson(res, 503, { ok: false, error: '串口监控模块未初始化' })
      return true
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })

    let closed = false
    const sendFrame = (payload) => {
      if (!closed && !res.writableEnded && !res.destroyed) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`)
      }
    }

    const initial = serialMonitor.getSnapshot()
    sendFrame({ type: 'snapshot', ...initial, snapshot: initial })

    const unsubscribe = serialMonitor.subscribe((event) => {
      if (!event || typeof event !== 'object') return
      if (event.type === 'line' || event.type === 'status' || event.type === 'error') {
        sendFrame(event)
      }
    })

    const cleanup = () => {
      if (closed) return
      closed = true
      unsubscribe()
    }
    res.on('close', cleanup)
    req.on('close', cleanup)
    return true
  }

  return false
}
