/**
 * Safe static JSON discovery index subscription and one-click installation
 * for external skills, device libraries, and plugins.
 *
 * @module keil-discovery-index
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { installSkill } from './keil-skill-install.mjs'

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const VALID_KINDS = new Set(['skill', 'device', 'plugin'])
const DEVICE_NAME_RE = /^[A-Za-z0-9._-]+$/
const PLUGIN_FILE_RE = /^[a-z][a-z0-9-]*\.mjs$/

export const DEFAULT_INDEX_MAX_BYTES = 2 * 1024 * 1024
export const DEFAULT_ITEM_MAX_BYTES = 4 * 1024 * 1024

/**
 * Validate a remote discovery or artifact URL.
 * Allows only `http:` / `https:`, rejecting embedded credentials and `#`.
 */
export function validateDiscoveryUrl(raw) {
  const str = String(raw ?? '').trim()
  if (!str) {
    return { ok: false, error: 'URL 不能为空' }
  }
  if (str.includes('#')) {
    return { ok: false, error: 'URL 不允许包含 # 片段标识' }
  }
  let parsed
  try {
    parsed = new URL(str)
  } catch {
    return { ok: false, error: `无效的 URL: ${str}` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `不支持的协议 "${parsed.protocol}"（仅支持 http/https）` }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URL 中不允许包含用户名或密码凭据' }
  }
  if (parsed.hash) {
    return { ok: false, error: 'URL 不允许包含 # 片段标识' }
  }
  return { ok: true, url: parsed.href }
}

/**
 * Fetch bytes safely with `redirect: 'manual'`, per-hop URL validation, and a
 * strict streaming byte cap.
 */
export async function safeFetchBytes({
  url,
  fetchImpl = fetch,
  maxBytes = DEFAULT_INDEX_MAX_BYTES,
  maxRedirects = 5,
  signal,
} = {}) {
  const initial = validateDiscoveryUrl(url)
  if (!initial.ok) return { ok: false, error: initial.error }

  let currentUrl = initial.url
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    let response
    try {
      response = await fetchImpl(currentUrl, {
        redirect: 'manual',
        signal,
        headers: {
          accept: 'application/json, application/octet-stream, text/plain, */*',
        },
      })
    } catch (error) {
      return { ok: false, error: `请求失败 (${currentUrl}): ${error.message}` }
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel?.().catch(() => {})
      if (hop >= maxRedirects) {
        return { ok: false, error: `重定向次数过多 (>${maxRedirects})` }
      }
      const location = response.headers?.get?.('location')
      if (!location) {
        return { ok: false, error: `HTTP ${response.status} 重定向缺少 Location 头` }
      }
      if (String(location).includes('#')) {
        return { ok: false, error: '重定向目标包含不允许的 # 片段标识' }
      }
      let nextHref
      try {
        nextHref = new URL(location, currentUrl).href
      } catch {
        return { ok: false, error: `无效的重定向目标: ${location}` }
      }
      const nextCheck = validateDiscoveryUrl(nextHref)
      if (!nextCheck.ok) {
        return { ok: false, error: `重定向目标不安全: ${nextCheck.error}` }
      }
      currentUrl = nextCheck.url
      continue
    }

    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {})
      return { ok: false, status: response.status, error: `HTTP ${response.status}` }
    }

    const contentLengthHeader = response.headers?.get?.('content-length')
    const declaredLength = contentLengthHeader ? Number(contentLengthHeader) : NaN
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel?.().catch(() => {})
      return { ok: false, error: `响应体超过上限 (${declaredLength} > ${maxBytes} 字节)` }
    }

    let bytes
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader()
      const chunks = []
      let total = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue
          const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
          total += chunk.length
          if (total > maxBytes) {
            await reader.cancel().catch(() => {})
            return { ok: false, error: `响应体超过上限 (${maxBytes} 字节)` }
          }
          chunks.push(chunk)
        }
      } catch (error) {
        await reader.cancel().catch(() => {})
        return { ok: false, error: `读取响应流失败: ${error.message}` }
      }
      bytes = Buffer.concat(chunks)
    } else if (typeof response.arrayBuffer === 'function') {
      const buf = Buffer.from(await response.arrayBuffer())
      if (buf.length > maxBytes) {
        return { ok: false, error: `响应体超过上限 (${maxBytes} 字节)` }
      }
      bytes = buf
    } else {
      bytes = Buffer.alloc(0)
    }

    return {
      ok: true,
      bytes,
      url: currentUrl,
      status: response.status,
      contentType: response.headers?.get?.('content-type') ?? '',
    }
  }

  return { ok: false, error: `重定向次数过多 (>${maxRedirects})` }
}

function collectRawEntries(parsed) {
  if (Array.isArray(parsed)) {
    return parsed.map((entry) => ({ entry, fallbackKind: '' }))
  }
  if (!parsed || typeof parsed !== 'object') return []

  const list = []
  if (Array.isArray(parsed.items)) {
    for (const entry of parsed.items) list.push({ entry, fallbackKind: '' })
  }
  if (Array.isArray(parsed.entries)) {
    for (const entry of parsed.entries) list.push({ entry, fallbackKind: '' })
  }
  if (Array.isArray(parsed.skills)) {
    for (const entry of parsed.skills) list.push({ entry, fallbackKind: 'skill' })
  }
  if (Array.isArray(parsed.devices)) {
    for (const entry of parsed.devices) list.push({ entry, fallbackKind: 'device' })
  }
  if (Array.isArray(parsed.plugins)) {
    for (const entry of parsed.plugins) list.push({ entry, fallbackKind: 'plugin' })
  }
  return list
}

/**
 * Fetch and normalize a static JSON discovery index.
 */
export async function fetchDiscoveryIndex({
  url,
  fetchImpl = fetch,
  maxBytes = DEFAULT_INDEX_MAX_BYTES,
  maxRedirects = 5,
  signal,
} = {}) {
  const fetched = await safeFetchBytes({ url, fetchImpl, maxBytes, maxRedirects, signal })
  if (!fetched.ok) return fetched

  let parsed
  try {
    parsed = JSON.parse(fetched.bytes.toString('utf8'))
  } catch (error) {
    return { ok: false, error: `索引 JSON 解析失败: ${error.message}` }
  }

  const rawEntries = collectRawEntries(parsed)
  const items = []
  const skipped = []

  for (const { entry, fallbackKind } of rawEntries) {
    if (!entry || typeof entry !== 'object') {
      skipped.push({ reason: 'invalid-entry' })
      continue
    }
    const kind = String(entry.kind ?? fallbackKind).trim().toLowerCase()
    if (!VALID_KINDS.has(kind)) {
      skipped.push({ id: String(entry.id ?? ''), reason: `unsupported-kind:${kind}` })
      continue
    }
    const id = String(entry.id ?? entry.name ?? '').trim()
    const name = String(entry.name ?? entry.id ?? '').trim()
    if (!id || !name) {
      skipped.push({ id, reason: 'missing-id-or-name' })
      continue
    }
    const urlCheck = validateDiscoveryUrl(entry.url)
    if (!urlCheck.ok) {
      skipped.push({ id, reason: urlCheck.error })
      continue
    }
    const sha256 = String(entry.sha256 ?? '').trim().toLowerCase()
    if (sha256 && !/^[0-9a-f]{64}$/.test(sha256)) {
      skipped.push({ id, reason: 'invalid-sha256' })
      continue
    }
    items.push({
      id,
      kind,
      name,
      version: String(entry.version ?? '').trim(),
      description: String(entry.description ?? '').trim(),
      url: urlCheck.url,
      sha256,
    })
  }

  return {
    ok: true,
    url: fetched.url,
    name: String(parsed?.name ?? '').trim(),
    items,
    skipped,
  }
}

function inferSkillExtension(resolvedUrl, bytes) {
  let pathExt = ''
  try {
    pathExt = extname(new URL(resolvedUrl).pathname).toLowerCase()
  } catch {
    pathExt = ''
  }
  const isZipMagic =
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04

  if (pathExt === '.zip' || (pathExt !== '.md' && pathExt !== '.prompt' && isZipMagic)) {
    return '.zip'
  }
  if (pathExt === '.prompt') return '.prompt'
  if (pathExt === '.md') return '.md'
  return isZipMagic ? '.zip' : '.md'
}

function isValidDeviceEntry(entry) {
  return Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry) && typeof entry.name === 'string' && entry.name.trim() !== ''
}

function isValidDevicePayload(parsed) {
  if (Array.isArray(parsed)) {
    return parsed.length > 0 && parsed.every(isValidDeviceEntry)
  }
  if (!parsed || typeof parsed !== 'object') return false
  if (Array.isArray(parsed.devices)) {
    return parsed.devices.length > 0 && parsed.devices.every(isValidDeviceEntry)
  }
  return isValidDeviceEntry(parsed)
}

/**
 * Download, optionally verify sha256, and install one discovery item
 * (`skill`, `device`, or `plugin`).
 */
export async function installDiscoveryItem({
  item,
  scope = 'user',
  projectRoot = '',
  userHome = homedir(),
  fetchImpl = fetch,
  maxBytes = DEFAULT_ITEM_MAX_BYTES,
  maxRedirects = 5,
  force = false,
  signal,
} = {}) {
  if (!item || typeof item !== 'object') {
    return { ok: false, code: 400, error: '缺少要安装的项目描述 (item)' }
  }
  const kind = String(item.kind ?? '').trim().toLowerCase()
  if (!VALID_KINDS.has(kind)) {
    return { ok: false, code: 400, error: `不支持的安装类型: ${kind || '(空)'}` }
  }
  const urlCheck = validateDiscoveryUrl(item.url)
  if (!urlCheck.ok) {
    return { ok: false, code: 400, error: urlCheck.error }
  }

  const fetched = await safeFetchBytes({
    url: urlCheck.url,
    fetchImpl,
    maxBytes,
    maxRedirects,
    signal,
  })
  if (!fetched.ok) {
    return { ok: false, code: fetched.status || 502, error: fetched.error }
  }

  const expectedSha = String(item.sha256 ?? '').trim().toLowerCase()
  if (expectedSha) {
    if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
      return { ok: false, code: 400, error: 'sha256 格式无效（需要 64 位十六进制）' }
    }
    const actualSha = createHash('sha256').update(fetched.bytes).digest('hex').toLowerCase()
    if (actualSha !== expectedSha) {
      return { ok: false, code: 400, error: `sha256 校验失败（期望 ${expectedSha}，实际 ${actualSha}）` }
    }
  }

  if (kind === 'skill') {
    let targetDir
    if (scope === 'project') {
      if (!projectRoot) return { ok: false, code: 400, error: '安装到工程目录需要提供 projectRoot' }
      targetDir = join(resolve(projectRoot), '.keil-ide', 'skills')
    } else {
      targetDir = join(resolve(userHome), '.keil-ai', 'skills')
    }
    const ext = inferSkillExtension(fetched.url, fetched.bytes)
    const rawBase = String(item.id || item.name || 'skill')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'skill'
    const tempDir = await mkdtemp(join(tmpdir(), 'keil-discovery-skill-'))
    const tempFile = join(tempDir, `${rawBase}${ext}`)
    try {
      await writeFile(tempFile, fetched.bytes)
      const installed = await installSkill({
        source: tempFile,
        targetDir,
        scope,
        force,
      })
      return { ...installed, kind: 'skill', id: String(item.id ?? installed.name ?? '') }
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  if (kind === 'device') {
    let parsed
    try {
      parsed = JSON.parse(fetched.bytes.toString('utf8'))
    } catch (error) {
      return { ok: false, code: 400, error: `器件包 JSON 解析失败: ${error.message}` }
    }
    if (!isValidDevicePayload(parsed)) {
      return { ok: false, code: 400, error: '无效的器件定义 JSON（需要包含 name 的器件对象或器件数组）' }
    }
    const safeName = String(item.id || item.name || '').trim().replace(/\.json$/i, '')
    if (!safeName || safeName === '.' || safeName === '..' || !DEVICE_NAME_RE.test(safeName)) {
      return { ok: false, code: 400, error: `非法的器件包文件名: ${safeName || '(空)'}` }
    }
    if (scope === 'project' && !projectRoot) {
      return { ok: false, code: 400, error: '安装到工程目录需要提供 projectRoot' }
    }
    const devicesDir =
      scope === 'project' && projectRoot
        ? join(resolve(projectRoot), '.keil-ide', 'devices')
        : join(resolve(userHome), '.keil-ai', 'devices')
    const targetPath = join(devicesDir, `${safeName}.json`)
    await mkdir(devicesDir, { recursive: true })
    await writeFile(targetPath, fetched.bytes)
    return {
      ok: true,
      kind: 'device',
      id: String(item.id ?? safeName),
      name: safeName,
      scope: scope === 'project' ? 'project' : 'user',
      path: targetPath,
      bytes: fetched.bytes.length,
    }
  }

  // kind === 'plugin'
  const rawPlugin = String(item.id || item.name || '').trim()
  const pluginFile = rawPlugin.toLowerCase().endsWith('.mjs') ? rawPlugin : `${rawPlugin}.mjs`
  if (!PLUGIN_FILE_RE.test(pluginFile)) {
    return {
      ok: false,
      code: 400,
      error: `非法的插件文件名 "${pluginFile}"（仅允许 ^[a-z][a-z0-9-]*\\.mjs$）`,
    }
  }
  if (fetched.bytes.length === 0) {
    return { ok: false, code: 400, error: '插件文件内容为空' }
  }
  const pluginsDir = join(resolve(userHome), '.keil-ai', 'plugins')
  const targetPath = join(pluginsDir, pluginFile)
  await mkdir(pluginsDir, { recursive: true })
  await writeFile(targetPath, fetched.bytes)
  return {
    ok: true,
    kind: 'plugin',
    id: String(item.id ?? pluginFile.replace(/\.mjs$/i, '')),
    name: pluginFile.replace(/\.mjs$/i, ''),
    scope: 'user',
    path: targetPath,
    bytes: fetched.bytes.length,
  }
}
