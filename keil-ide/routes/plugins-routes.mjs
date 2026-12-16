/**
 * Plugin host HTTP routes: list plugins / tools and call a registered tool.
 *
 * The host injects `host` (a keil-plugin-host instance) so this module has no
 * engine imports and works unchanged in the packaged layout.
 */
export async function handlePluginsRoute({ req, res, url, host, readBody, sendJson }) {
  if (url.pathname === '/api/plugins') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const plugins = host.listPlugins()
    const tools = host.listTools()
    sendJson(res, 200, {
      ok: true,
      apiVersion: host.apiVersion,
      counts: {
        plugins: plugins.length,
        active: plugins.filter((plugin) => plugin.status === 'active').length,
        tools: tools.length,
      },
      plugins,
      tools,
    })
    return true
  }

  if (url.pathname === '/api/tools') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const plugin = String(url.searchParams.get('plugin') ?? '').trim()
    const tools = host.listTools({ plugin })
    sendJson(res, 200, { ok: true, count: tools.length, tools })
    return true
  }

  if (url.pathname === '/api/tools/call') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readBody(req)
    const name = String(body.name ?? '').trim()
    if (!name) {
      sendJson(res, 400, { ok: false, error: 'name is required' })
      return true
    }
    try {
      const result = await host.callTool(name, body.args ?? {})
      sendJson(res, 200, { ok: true, name, result })
    } catch (error) {
      const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500
      sendJson(res, status, {
        ok: false,
        name,
        code: error?.code || 'TOOL_ERROR',
        error: error?.message || String(error),
      })
    }
    return true
  }

  return false
}
