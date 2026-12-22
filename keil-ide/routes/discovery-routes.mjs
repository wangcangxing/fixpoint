/**
 * Static JSON discovery index catalog & one-click installation HTTP routes.
 * Delegates URL safety, redirect validation, sha256 checks, and target writes
 * to `keil-discovery-index.mjs`.
 */
import { homedir } from 'node:os'
import { findProjectRoot } from '../../keil-skills.mjs'
import { fetchDiscoveryIndex, installDiscoveryItem, validateDiscoveryUrl } from '../../keil-discovery-index.mjs'

async function readJsonBody(req, res, readBody, sendJson) {
  try {
    return await readBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error?.message || 'invalid JSON body' })
    return null
  }
}

export async function handleDiscoveryRoute({ req, res, url, settings, readBody, sendJson, readProjectInfo }) {
  if (url.pathname === '/api/discovery/catalog') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }

    const explicitUrl = String(url.searchParams.get('url') ?? '').trim()
    if (explicitUrl) {
      const check = validateDiscoveryUrl(explicitUrl)
      if (!check.ok) {
        sendJson(res, 400, { ok: false, error: check.error })
        return true
      }
      const fetched = await fetchDiscoveryIndex({ url: check.url })
      if (!fetched.ok) {
        sendJson(res, 502, {
          ok: false,
          url: check.url,
          error: fetched.error,
          items: [],
          skipped: [],
          indexes: [{ url: check.url, ok: false, error: fetched.error }],
          errors: [{ url: check.url, error: fetched.error }],
        })
        return true
      }
      const items = fetched.items.map((item) => ({
        ...item,
        indexUrl: fetched.url,
        indexName: fetched.name,
      }))
      sendJson(res, 200, {
        ok: true,
        url: fetched.url,
        name: fetched.name,
        items,
        skipped: fetched.skipped,
        indexes: [
          {
            url: fetched.url,
            name: fetched.name,
            ok: true,
            count: items.length,
            skipped: fetched.skipped.length,
          },
        ],
        errors: [],
        total: items.length,
      })
      return true
    }

    const rawIndexes = Array.isArray(settings?.discovery?.indexes) ? settings.discovery.indexes : []
    const enabledEntries = rawIndexes
      .map((entry) => (typeof entry === 'string' ? { url: entry, enabled: true, name: '' } : entry))
      .filter((entry) => entry && typeof entry === 'object' && entry.enabled !== false && String(entry.url ?? '').trim())

    const results = await Promise.all(
      enabledEntries.map(async (entry) => {
        const rawUrl = String(entry.url ?? '').trim()
        const entryName = String(entry.name ?? '').trim()
        const check = validateDiscoveryUrl(rawUrl)
        if (!check.ok) {
          return {
            ok: false,
            url: rawUrl,
            name: entryName,
            error: check.error,
            items: [],
            skipped: [],
          }
        }
        const fetched = await fetchDiscoveryIndex({ url: check.url })
        if (!fetched.ok) {
          return {
            ok: false,
            url: check.url,
            name: entryName,
            error: fetched.error,
            items: [],
            skipped: [],
          }
        }
        return {
          ok: true,
          url: fetched.url,
          name: fetched.name || entryName,
          items: fetched.items,
          skipped: fetched.skipped,
        }
      }),
    )

    const items = []
    const indexes = []
    const errors = []
    for (const entry of results) {
      if (entry.ok) {
        for (const item of entry.items) {
          items.push({ ...item, indexUrl: entry.url, indexName: entry.name })
        }
        indexes.push({
          url: entry.url,
          name: entry.name,
          ok: true,
          count: entry.items.length,
          skipped: entry.skipped.length,
        })
      } else {
        indexes.push({
          url: entry.url,
          name: entry.name,
          ok: false,
          error: entry.error,
        })
        errors.push({ url: entry.url, error: entry.error })
      }
    }

    sendJson(res, 200, {
      ok: true,
      items,
      indexes,
      errors,
      total: items.length,
    })
    return true
  }

  if (url.pathname === '/api/discovery/install') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true

    const item = body.item
    const scope = body.scope === 'project' ? 'project' : 'user'
    const project = body.project || settings?.project || ''
    const info = project ? await readProjectInfo(project).catch(() => undefined) : undefined
    const projectRoot = info?.projectDir ? await findProjectRoot(info.projectDir) : ''

    const kind = String(item?.kind ?? '').trim().toLowerCase()
    if (scope === 'project' && !projectRoot && (kind === 'skill' || kind === 'device')) {
      sendJson(res, 400, { ok: false, error: '安装到工程范围需要先选择一个工程' })
      return true
    }

    const result = await installDiscoveryItem({
      item,
      scope,
      projectRoot,
      userHome: homedir(),
      force: body.force === true,
    })
    sendJson(res, result.ok ? 200 : result.code ?? 400, result)
    return true
  }

  return false
}
