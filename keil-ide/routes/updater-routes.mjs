/**
 * Auto-updater HTTP routes (`keil-updater.mjs` singleton owned by `server.mjs`).
 */

async function readJsonBody(req, res, readBody, sendJson) {
  try {
    return await readBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error?.message || 'invalid JSON body' })
    return null
  }
}

export async function handleUpdaterRoute({ req, res, url, settings, saveSettings, updaterManager, readBody, sendJson }) {
  if (url.pathname === '/api/updater/status') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    if (!updaterManager) {
      sendJson(res, 503, { ok: false, error: 'updater manager is not initialized' })
      return true
    }
    const snapshot = updaterManager.getStatus()
    sendJson(res, 200, {
      ok: true,
      ...snapshot,
      config: settings?.updater ?? snapshot.config,
    })
    return true
  }

  if (url.pathname === '/api/updater/check') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    if (!updaterManager) {
      sendJson(res, 503, { ok: false, error: 'updater manager is not initialized' })
      return true
    }
    const result = await updaterManager.checkForUpdates()
    sendJson(res, 200, result)
    return true
  }

  if (url.pathname === '/api/updater/config') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    if (!updaterManager) {
      sendJson(res, 503, { ok: false, error: 'updater manager is not initialized' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const patch =
      body &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      body.updater !== undefined &&
      body.enabled === undefined &&
      body.autoDownload === undefined &&
      body.channel === undefined &&
      body.feedUrl === undefined
        ? body.updater
        : body

    const configured = updaterManager.configure(patch)
    if (!configured.ok) {
      sendJson(res, 400, {
        ok: false,
        error: configured.error,
        config: configured.config,
      })
      return true
    }

    const saved = await saveSettings({ updater: configured.config })
    sendJson(res, 200, {
      ok: true,
      updater: saved?.updater ?? configured.config,
      config: configured.config,
      status: configured.status,
    })
    return true
  }

  return false
}
