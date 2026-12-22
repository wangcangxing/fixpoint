/**
 * Project-wide search & replace HTTP routes extracted from `server.mjs`.
 */
import { replaceInProjectFiles, searchProjectFiles } from '../../keil-search.mjs'

function parseBoolParam(value, fallback = false) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase()
    if (trimmed === 'true' || trimmed === '1' || trimmed === 'yes') return true
    if (trimmed === 'false' || trimmed === '0' || trimmed === 'no' || trimmed === '') return false
  }
  return fallback
}

function errorStatusForCode(code) {
  if (code === 'PATH_OUT_OF_BOUNDS') return 403
  if (code === 'ENOENT' || code === 'NOT_FOUND') return 404
  return 400
}

async function readJsonBody(req, res, readBody, sendJson) {
  try {
    return await readBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, code: 'INVALID_JSON', error: error?.message || 'invalid JSON body' })
    return null
  }
}

export async function handleSearchRoute({ req, res, url, settings, readBody, sendJson }) {
  if (url.pathname === '/api/search') {
    if (req.method !== 'GET' && req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }

    let params
    if (req.method === 'POST') {
      const body = await readJsonBody(req, res, readBody, sendJson)
      if (!body) return true
      params = body
    } else {
      const sp = url.searchParams
      params = {
        project: sp.get('project') ?? '',
        projectDir: sp.get('projectDir') ?? '',
        query: sp.get('query') ?? sp.get('q') ?? '',
        isRegex: sp.get('isRegex') ?? sp.get('regex'),
        caseSensitive: sp.get('caseSensitive') ?? sp.get('case'),
        wholeWord: sp.get('wholeWord') ?? sp.get('whole'),
        extensions: sp.get('extensions') ?? undefined,
        maxMatches: sp.get('maxMatches') ?? undefined,
        maxFiles: sp.get('maxFiles') ?? undefined,
      }
    }

    const project = String(params.project ?? '').trim() || String(settings?.project ?? '').trim()
    const projectDir = String(params.projectDir ?? '').trim()
    const query = params.query ?? params.q ?? ''
    const result = await searchProjectFiles({
      projectDir,
      project,
      query,
      isRegex: parseBoolParam(params.isRegex ?? params.regex, false),
      caseSensitive: parseBoolParam(params.caseSensitive ?? params.case, false),
      wholeWord: parseBoolParam(params.wholeWord ?? params.whole, false),
      extensions: params.extensions,
      maxMatches: params.maxMatches,
      maxFiles: params.maxFiles,
    })

    if (!result.ok) {
      sendJson(res, errorStatusForCode(result.code), result)
      return true
    }
    sendJson(res, 200, result)
    return true
  }

  if (url.pathname === '/api/search/replace') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }

    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const project = String(body.project ?? '').trim() || String(settings?.project ?? '').trim()
    const projectDir = String(body.projectDir ?? '').trim()
    const backup =
      settings?.backup && typeof settings.backup === 'object'
        ? { enabled: settings.backup.enabled !== false, dir: String(settings.backup.dir ?? '').trim() }
        : { enabled: true, dir: '' }

    const result = await replaceInProjectFiles({
      projectDir,
      project,
      query: body.query ?? body.q ?? '',
      replaceText: body.replaceText,
      isRegex: parseBoolParam(body.isRegex ?? body.regex, false),
      caseSensitive: parseBoolParam(body.caseSensitive ?? body.case, false),
      wholeWord: parseBoolParam(body.wholeWord ?? body.whole, false),
      files: body.files,
      extensions: body.extensions,
      backup,
    })

    if (!result.ok) {
      sendJson(res, errorStatusForCode(result.code), result)
      return true
    }
    sendJson(res, 200, result)
    return true
  }

  return false
}
