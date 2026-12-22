/**
 * Project file operations (R3) and Target Options (R5) HTTP routes.
 * Extracted from `server.mjs` to keep the host modular.
 */
import {
  addFileToGroup,
  deleteProjectFile,
  normalizeProjectKey,
  readTargetOptions,
  removeFileFromGroup,
  renameProjectFile,
  writeTargetOptions,
} from '../../keil-project-ops.mjs'

const VALID_COMPILER_BACKENDS = new Set(['keil', 'sdcc', 'auto'])

async function readJsonBody(req, res, readBody, sendJson) {
  try {
    return await readBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, code: 'INVALID_JSON', error: error?.message || 'invalid JSON body' })
    return null
  }
}

function errorStatusFor(result) {
  if (Number.isInteger(result?.status)) return result.status
  switch (result?.code) {
    case 'PATH_OUT_OF_BOUNDS':
    case 'PROTECTED_FILE':
      return 403
    case 'NOT_FOUND':
    case 'ENOENT':
      return 404
    case 'ALREADY_EXISTS':
    case 'EEXIST':
      return 409
    default:
      return 400
  }
}

export async function handleProjectRoute({ req, res, url, settings, saveSettings, readBody, sendJson }) {
  if (url.pathname === '/api/project/file/rename') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true
    const project = String(body.project ?? '').trim() || String(settings?.project ?? '').trim()
    const result = await renameProjectFile({
      project,
      path: body.path,
      newName: body.newName,
      backup: settings?.backup,
    })
    sendJson(res, result.ok ? 200 : errorStatusFor(result), result)
    return true
  }

  if (url.pathname === '/api/project/file/delete') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true
    const project = String(body.project ?? '').trim() || String(settings?.project ?? '').trim()
    const result = await deleteProjectFile({
      project,
      path: body.path,
      removeFromProject: body.removeFromProject !== false,
      backup: settings?.backup,
    })
    sendJson(res, result.ok ? 200 : errorStatusFor(result), result)
    return true
  }

  if (url.pathname === '/api/project/group/add-file') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true
    const project = String(body.project ?? '').trim() || String(settings?.project ?? '').trim()
    const result = await addFileToGroup({
      project,
      path: body.path ?? body.name,
      groupName: body.groupName ?? body.group ?? '',
      backup: settings?.backup,
    })
    sendJson(res, result.ok ? 200 : errorStatusFor(result), result)
    return true
  }

  if (url.pathname === '/api/project/group/remove-file') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return true
    }
    const body = await readJsonBody(req, res, readBody, sendJson)
    if (!body) return true
    const project = String(body.project ?? '').trim() || String(settings?.project ?? '').trim()
    const result = await removeFileFromGroup({
      project,
      path: body.path ?? body.name,
      groupName: body.groupName ?? body.group ?? '',
      backup: settings?.backup,
    })
    sendJson(res, result.ok ? 200 : errorStatusFor(result), result)
    return true
  }

  if (url.pathname === '/api/project/target-options') {
    if (req.method === 'GET') {
      const project = String(url.searchParams.get('project') ?? '').trim() || String(settings?.project ?? '').trim()
      if (!project) {
        sendJson(res, 400, { ok: false, code: 'INVALID_ARGS', error: 'no project selected' })
        return true
      }
      const result = await readTargetOptions(project, {
        projectCompilers: settings?.projectCompilers ?? {},
        globalCompiler: settings?.compiler?.backend ?? 'keil',
      })
      sendJson(res, result.ok ? 200 : errorStatusFor(result), result)
      return true
    }

    if (req.method === 'POST') {
      const body = await readJsonBody(req, res, readBody, sendJson)
      if (!body) return true
      const project = String(body.project ?? '').trim() || String(settings?.project ?? '').trim()
      if (!project) {
        sendJson(res, 400, { ok: false, code: 'INVALID_ARGS', error: 'no project selected' })
        return true
      }

      let normalizedBackend
      if (body.compilerBackend !== undefined) {
        const raw = String(body.compilerBackend ?? '').trim().toLowerCase()
        if (!VALID_COMPILER_BACKENDS.has(raw)) {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_ARGS',
            error: 'compilerBackend 必须是 keil、sdcc 或 auto',
          })
          return true
        }
        normalizedBackend = raw
      }

      const xmlPatch = {}
      if (body.xtalMHz !== undefined) xmlPatch.xtalMHz = body.xtalMHz
      if (body.memoryModel !== undefined) xmlPatch.memoryModel = body.memoryModel
      if (body.optimizeLevel !== undefined) xmlPatch.optimizeLevel = body.optimizeLevel
      if (body.createHexFile !== undefined) xmlPatch.createHexFile = body.createHexFile

      let writeBackup = ''
      if (Object.keys(xmlPatch).length > 0) {
        const writeRes = await writeTargetOptions(project, xmlPatch, { backup: settings?.backup })
        if (!writeRes.ok) {
          sendJson(res, errorStatusFor(writeRes), writeRes)
          return true
        }
        writeBackup = writeRes.backup ?? ''
      } else {
        const readCheck = await readTargetOptions(project, {
          projectCompilers: settings?.projectCompilers ?? {},
          globalCompiler: settings?.compiler?.backend ?? 'keil',
        })
        if (!readCheck.ok) {
          sendJson(res, errorStatusFor(readCheck), readCheck)
          return true
        }
      }

      let projectCompilers = settings?.projectCompilers ?? {}
      if (normalizedBackend !== undefined) {
        const key = normalizeProjectKey(project)
        if (typeof saveSettings === 'function') {
          const saved = await saveSettings((latest) => ({
            projectCompilers: {
              ...((latest?.projectCompilers && typeof latest.projectCompilers === 'object') ? latest.projectCompilers : {}),
              [key]: normalizedBackend,
            },
          }))
          projectCompilers = saved?.projectCompilers ?? { ...projectCompilers, [key]: normalizedBackend }
        } else {
          projectCompilers = { ...projectCompilers, [key]: normalizedBackend }
        }
      }

      const finalOptions = await readTargetOptions(project, {
        projectCompilers,
        globalCompiler: settings?.compiler?.backend ?? 'keil',
      })
      sendJson(res, finalOptions.ok ? 200 : errorStatusFor(finalOptions), {
        ...finalOptions,
        ...(writeBackup ? { backup: writeBackup } : {}),
      })
      return true
    }

    sendJson(res, 405, { error: 'method not allowed' })
    return true
  }

  return false
}
