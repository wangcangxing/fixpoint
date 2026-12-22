/**
 * Zero-dependency optional auto-updater wrapper around `electron-updater`.
 *
 * Uses a lazy `loader = () => import('electron-updater')` so missing
 * `electron-updater` in `node_modules` or unpackaged dev/test runs never crash
 * startup and never issue real network requests.
 *
 * @module keil-updater
 */

export const DEFAULT_UPDATER_CONFIG = Object.freeze({
  enabled: false,
  autoDownload: false,
  channel: 'latest',
  feedUrl: '',
})

const CHANNEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/

const UPDATER_EVENTS = [
  'checking-for-update',
  'update-available',
  'update-not-available',
  'download-progress',
  'update-downloaded',
  'error',
]

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeChannel(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || !CHANNEL_RE.test(trimmed)) return null
  return trimmed
}

function normalizeReleaseNotes(notes) {
  if (notes == null) return null
  if (typeof notes === 'string') {
    const trimmed = notes.trim()
    return trimmed || null
  }
  if (Array.isArray(notes)) {
    const parts = notes
      .map((entry) => {
        if (typeof entry === 'string') return entry.trim()
        if (isPlainObject(entry)) {
          const ver = typeof entry.version === 'string' ? entry.version.trim() : ''
          const note = typeof entry.note === 'string' ? entry.note.trim() : ''
          return [ver, note].filter(Boolean).join(': ')
        }
        return ''
      })
      .filter(Boolean)
    return parts.length > 0 ? parts.join('\n\n') : null
  }
  return null
}

function compareSemver(a, b) {
  const parse = (ver) => {
    const cleaned = String(ver ?? '').trim().replace(/^v/i, '')
    const [core, pre = ''] = cleaned.split('-', 2)
    const parts = core.split('.').map((part) => {
      const num = Number.parseInt(part, 10)
      return Number.isFinite(num) ? num : 0
    })
    return {
      major: parts[0] ?? 0,
      minor: parts[1] ?? 0,
      patch: parts[2] ?? 0,
      pre,
    }
  }
  const va = parse(a)
  const vb = parse(b)
  for (const key of ['major', 'minor', 'patch']) {
    if (va[key] > vb[key]) return 1
    if (va[key] < vb[key]) return -1
  }
  if (va.pre === vb.pre) return 0
  if (!va.pre && vb.pre) return 1
  if (va.pre && !vb.pre) return -1
  return va.pre.localeCompare(vb.pre)
}

/**
 * Validate an updater feed URL.
 * Allows empty string `''` (default publisher config) or safe `http:`/`https:`
 * URLs with no embedded credentials and no `#` fragment.
 *
 * @param {unknown} raw
 * @returns {{ ok: true, url: string } | { ok: false, error: string }}
 */
export function validateUpdaterFeedUrl(raw) {
  if (raw == null) return { ok: true, url: '' }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Updater feedUrl must be a string' }
  }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, url: '' }
  if (trimmed.includes('#')) {
    return { ok: false, error: 'Updater feedUrl must not contain a # fragment' }
  }
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: 'Invalid updater feedUrl' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Updater feedUrl must use http: or https:' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Updater feedUrl must not contain embedded credentials' }
  }
  if (parsed.hash !== '') {
    return { ok: false, error: 'Updater feedUrl must not contain a # fragment' }
  }
  return { ok: true, url: parsed.href }
}

/**
 * Create a stateful auto-updater manager with lazy optional `electron-updater`
 * loading and full mockability for unit tests.
 */
export function createUpdaterManager({
  currentVersion = '0.0.0',
  isPackaged = false,
  config = {},
  loader,
  validateUrl = validateUpdaterFeedUrl,
} = {}) {
  const loaderOverridden = typeof loader === 'function'
  const resolveLoader = loaderOverridden ? loader : () => import('electron-updater')

  const initialFeed = validateUrl(isPlainObject(config) ? config.feedUrl : '')
  const initialChannel = isPlainObject(config) ? normalizeChannel(config.channel) : null

  const state = {
    status: 'idle',
    available: false,
    currentVersion: String(currentVersion || '0.0.0'),
    latestVersion: null,
    releaseNotes: null,
    progress: null,
    lastCheckedAt: null,
    error: null,
    config: {
      enabled: isPlainObject(config) && typeof config.enabled === 'boolean'
        ? config.enabled
        : DEFAULT_UPDATER_CONFIG.enabled,
      autoDownload: isPlainObject(config) && typeof config.autoDownload === 'boolean'
        ? config.autoDownload
        : DEFAULT_UPDATER_CONFIG.autoDownload,
      channel: initialChannel ?? DEFAULT_UPDATER_CONFIG.channel,
      feedUrl: initialFeed.ok ? initialFeed.url : DEFAULT_UPDATER_CONFIG.feedUrl,
    },
  }

  let autoUpdater = null
  let wiredHandlers = null
  let activeCheck = null
  const listeners = new Set()

  function getStatus() {
    return structuredClone(state)
  }

  function emitStatus() {
    const snapshot = getStatus()
    for (const listener of listeners) {
      try {
        listener(snapshot)
      } catch {
        // Ignore subscriber errors so updater state transitions never fail.
      }
    }
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  function applyConfigToAutoUpdater(target) {
    if (!target) return
    try {
      target.autoDownload = Boolean(state.config.autoDownload)
    } catch {
      // Ignore read-only mock properties.
    }
    try {
      target.channel = state.config.channel
    } catch {
      // Ignore read-only mock properties.
    }
    if (state.config.feedUrl && typeof target.setFeedURL === 'function') {
      target.setFeedURL({
        provider: 'generic',
        url: state.config.feedUrl,
        channel: state.config.channel,
      })
    }
  }

  function unwireAutoUpdater() {
    if (!autoUpdater || !wiredHandlers) return
    const off = typeof autoUpdater.off === 'function'
      ? autoUpdater.off.bind(autoUpdater)
      : typeof autoUpdater.removeListener === 'function'
        ? autoUpdater.removeListener.bind(autoUpdater)
        : null
    if (off) {
      for (const eventName of UPDATER_EVENTS) {
        if (wiredHandlers[eventName]) off(eventName, wiredHandlers[eventName])
      }
    }
    wiredHandlers = null
  }

  function wireAutoUpdater(target) {
    if (autoUpdater === target && wiredHandlers) return
    unwireAutoUpdater()
    autoUpdater = target
    if (!target || typeof target.on !== 'function') return

    const handlers = {
      'checking-for-update': () => {
        state.status = 'checking'
        state.error = null
        emitStatus()
      },
      'update-available': (info) => {
        state.status = 'available'
        state.available = true
        state.latestVersion = info?.version ? String(info.version) : state.latestVersion
        state.releaseNotes = normalizeReleaseNotes(info?.releaseNotes)
        state.error = null
        state.lastCheckedAt = new Date().toISOString()
        emitStatus()
      },
      'update-not-available': (info) => {
        state.status = 'not-available'
        state.available = false
        state.latestVersion = info?.version ? String(info.version) : state.currentVersion
        state.releaseNotes = null
        state.progress = null
        state.error = null
        state.lastCheckedAt = new Date().toISOString()
        emitStatus()
      },
      'download-progress': (progressObj) => {
        state.status = 'downloading'
        state.progress = {
          percent: Number(progressObj?.percent ?? 0),
          transferred: Number(progressObj?.transferred ?? 0),
          total: Number(progressObj?.total ?? 0),
          bytesPerSecond: Number(progressObj?.bytesPerSecond ?? 0),
        }
        emitStatus()
      },
      'update-downloaded': (info) => {
        state.status = 'downloaded'
        state.available = true
        state.latestVersion = info?.version ? String(info.version) : state.latestVersion
        if (info?.releaseNotes !== undefined) {
          state.releaseNotes = normalizeReleaseNotes(info.releaseNotes)
        }
        state.progress = {
          transferred: state.progress?.total ?? state.progress?.transferred ?? 0,
          total: state.progress?.total ?? 0,
          bytesPerSecond: state.progress?.bytesPerSecond ?? 0,
          percent: 100,
        }
        state.error = null
        emitStatus()
      },
      error: (err) => {
        state.status = 'error'
        state.error = err instanceof Error ? err.message : String(err ?? 'Unknown updater error')
        emitStatus()
      },
    }

    for (const eventName of UPDATER_EVENTS) {
      target.on(eventName, handlers[eventName])
    }
    wiredHandlers = handlers
  }

  function unavailableResult(message = 'Auto-updater is unavailable in this environment') {
    state.status = 'unavailable'
    state.available = false
    state.error = null
    emitStatus()
    return {
      ok: false,
      available: false,
      status: 'unavailable',
      reason: 'updater-unavailable',
      message,
    }
  }

  async function ensureAutoUpdater() {
    if (!isPackaged && !loaderOverridden) {
      return {
        ok: false,
        message: 'Auto-updater is only active in packaged builds',
      }
    }
    if (autoUpdater) return { ok: true, autoUpdater }
    let mod
    try {
      mod = await resolveLoader()
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err ?? '')
      return {
        ok: false,
        message: detail
          ? `electron-updater is unavailable: ${detail}`
          : 'electron-updater is unavailable',
      }
    }
    const candidate = mod?.autoUpdater
      ?? mod?.default?.autoUpdater
      ?? (typeof mod?.checkForUpdates === 'function' ? mod : null)
    if (!candidate || typeof candidate.checkForUpdates !== 'function') {
      return {
        ok: false,
        message: 'electron-updater did not provide a valid autoUpdater instance',
      }
    }
    wireAutoUpdater(candidate)
    return { ok: true, autoUpdater: candidate }
  }

  function configure(patch = {}) {
    if (!isPlainObject(patch)) {
      return {
        ok: false,
        error: 'Updater config must be an object',
        config: structuredClone(state.config),
      }
    }

    const next = { ...state.config }

    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') {
        return {
          ok: false,
          error: 'Updater enabled flag must be a boolean',
          config: structuredClone(state.config),
        }
      }
      next.enabled = patch.enabled
    }

    if (patch.autoDownload !== undefined) {
      if (typeof patch.autoDownload !== 'boolean') {
        return {
          ok: false,
          error: 'Updater autoDownload flag must be a boolean',
          config: structuredClone(state.config),
        }
      }
      next.autoDownload = patch.autoDownload
    }

    if (patch.channel !== undefined) {
      const validChannel = normalizeChannel(patch.channel)
      if (!validChannel) {
        return {
          ok: false,
          error: 'Updater channel must be a non-empty alphanumeric identifier',
          config: structuredClone(state.config),
        }
      }
      next.channel = validChannel
    }

    if (patch.feedUrl !== undefined) {
      const urlCheck = validateUrl(patch.feedUrl)
      if (!urlCheck.ok) {
        return {
          ok: false,
          error: urlCheck.error,
          config: structuredClone(state.config),
        }
      }
      next.feedUrl = urlCheck.url
    }

    state.config = next
    applyConfigToAutoUpdater(autoUpdater)
    emitStatus()

    return {
      ok: true,
      config: structuredClone(state.config),
      status: getStatus(),
    }
  }

  async function runCheckForUpdates() {
    const loaded = await ensureAutoUpdater()
    if (!loaded.ok) {
      return unavailableResult(loaded.message)
    }

    const target = loaded.autoUpdater
    try {
      applyConfigToAutoUpdater(target)
      state.status = 'checking'
      state.error = null
      emitStatus()

      const checkResult = await target.checkForUpdates()
      state.lastCheckedAt = state.lastCheckedAt || new Date().toISOString()

      if (state.status === 'checking') {
        const info = checkResult?.updateInfo
        if (info?.version) {
          const isNewer = compareSemver(info.version, state.currentVersion) > 0
          state.latestVersion = String(info.version)
          if (isNewer) {
            state.status = 'available'
            state.available = true
            state.releaseNotes = normalizeReleaseNotes(info.releaseNotes)
          } else {
            state.status = 'not-available'
            state.available = false
            state.releaseNotes = null
            state.progress = null
          }
        } else {
          state.status = 'not-available'
          state.available = false
          state.latestVersion = state.currentVersion
          state.releaseNotes = null
          state.progress = null
        }
        emitStatus()
      }

      if (state.status === 'error') {
        return {
          ok: false,
          ...getStatus(),
          message: state.error,
        }
      }

      return {
        ok: true,
        ...getStatus(),
      }
    } catch (err) {
      state.status = 'error'
      state.available = false
      state.error = err instanceof Error ? err.message : String(err ?? 'Update check failed')
      state.lastCheckedAt = new Date().toISOString()
      emitStatus()
      return {
        ok: false,
        ...getStatus(),
        message: state.error,
      }
    }
  }

  async function checkForUpdates() {
    if (activeCheck) return activeCheck
    activeCheck = runCheckForUpdates().finally(() => {
      activeCheck = null
    })
    return activeCheck
  }

  async function downloadUpdate() {
    const loaded = await ensureAutoUpdater()
    if (!loaded.ok) {
      return unavailableResult(loaded.message)
    }
    if (state.status !== 'available' && state.status !== 'downloading') {
      return {
        ok: false,
        status: state.status,
        reason: 'no-update-available',
        message: 'No available update to download',
      }
    }
    const target = loaded.autoUpdater
    if (typeof target.downloadUpdate !== 'function') {
      return {
        ok: false,
        status: 'error',
        reason: 'unsupported',
        message: 'autoUpdater.downloadUpdate is not available',
      }
    }
    try {
      await target.downloadUpdate()
      return {
        ok: state.status !== 'error',
        ...getStatus(),
        ...(state.status === 'error' ? { message: state.error } : {}),
      }
    } catch (err) {
      state.status = 'error'
      state.error = err instanceof Error ? err.message : String(err ?? 'Update download failed')
      emitStatus()
      return {
        ok: false,
        ...getStatus(),
        message: state.error,
      }
    }
  }

  function quitAndInstall(isSilent = false, isForceRunAfter = true) {
    if ((!isPackaged && !loaderOverridden) || !autoUpdater) {
      return {
        ok: false,
        status: 'unavailable',
        reason: 'updater-unavailable',
        message: 'Auto-updater is unavailable in this environment',
      }
    }
    if (state.status !== 'downloaded') {
      return {
        ok: false,
        status: state.status,
        reason: 'not-downloaded',
        message: 'No downloaded update is ready to install',
      }
    }
    if (typeof autoUpdater.quitAndInstall !== 'function') {
      return {
        ok: false,
        status: 'error',
        reason: 'unsupported',
        message: 'autoUpdater.quitAndInstall is not available',
      }
    }
    try {
      autoUpdater.quitAndInstall(Boolean(isSilent), Boolean(isForceRunAfter))
      return {
        ok: true,
        status: state.status,
      }
    } catch (err) {
      state.status = 'error'
      state.error = err instanceof Error ? err.message : String(err ?? 'Failed to quit and install')
      emitStatus()
      return {
        ok: false,
        status: 'error',
        error: state.error,
        message: state.error,
      }
    }
  }

  function dispose() {
    unwireAutoUpdater()
    autoUpdater = null
    listeners.clear()
  }

  return {
    getStatus,
    configure,
    checkForUpdates,
    downloadUpdate,
    quitAndInstall,
    subscribe,
    dispose,
  }
}
