#!/usr/bin/env node
/**
 * keil-ide v0.1 host — one Node process serving the single-window UI plus a small
 * JSON API over the shared Keil engine (`../keil-core.mjs`).
 *
 * Why this shape: the goal is "AI and the editor in ONE window" with the user's
 * own Keil install doing the compiling (BYOK). µVision cannot host an AI panel
 * (it has no plugin SDK), so the window is ours — but every Keil-specific step
 * stays in the shared core, which the DSH plugin and the MCP server also use.
 *
 * Layers:
 *   UI (public/, Monaco)  ->  this host (HTTP/JSON)  ->  keil-core.mjs  ->  UV4.exe
 *   AI panel              ->  POST /api/chat  ->  `dsh --profile headless` (one-shot agent)
 *
 * Deliberate v0.1 limits (see README): no packaging, no installer, no flashing,
 * no Proteus, no multi-project workspace.
 */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, readFileSync } from 'node:fs'
import { mkdir, copyFile, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildProject,
  inspectToolchain,
  makeNodeRunner,
  readProjectInfo,
} from '../keil-core.mjs'
import { compileProject, inspectAllCompilers } from '../keil-compiler.mjs'
import { buildSymbolIndex, resolveC51IncludeDir } from '../keil-symbols.mjs'
import {
  deviceBrief,
  deviceProjectFields,
  findMentionedDevices,
  headerSfrNames,
  loadDeviceLibrary,
  readDeviceHeader,
} from '../keil-devices.mjs'
import { DEFAULT_STOPS, CompletionLruCache, decideMultiline, postprocessCompletion, truncateByTokens } from '../keil-completion.mjs'
import { shouldDisableCompletion } from '../keil-completion-ignore.mjs'
import { clearLicenseFile, getMachineId, readLicenseFile, verifyLicense, writeLicenseFile } from '../keil-license.mjs'
import { completionPlans, isRetryableStatus, parseCompletionPayload, requestBodyForPlan } from '../keil-fim.mjs'
import {
  findProjectRoot,
  isModelInvocable,
  isUserInvocable,
  listSkills as listSkillsRegistry,
  loadSkill,
  renderSkillBlock,
} from '../keil-skills.mjs'
import { DEFAULT_PRICING, TokenMeter } from '../keil-tokens.mjs'
import { composeUserContent, pickAutoSkill } from '../keil-skill-inject.mjs'
import { handleFlashRoute } from './routes/flash-routes.mjs'
import { handleDeviceRoute } from './routes/device-routes.mjs'
import { handleSkillsRoute } from './routes/skills-routes.mjs'
import { handlePluginsRoute } from './routes/plugins-routes.mjs'
import { handleDebugRoute } from './routes/debug-routes.mjs'
import { handleSerialRoute } from './routes/serial-routes.mjs'
import { handleDiscoveryRoute } from './routes/discovery-routes.mjs'
import { handleUpdaterRoute } from './routes/updater-routes.mjs'
import { handleSearchRoute } from './routes/search-routes.mjs'
import { handleProjectRoute } from './routes/project-routes.mjs'
import { handleProteusRoute } from './routes/proteus-routes.mjs'
import { handleVboardRoute } from './routes/vboard-routes.mjs'
import { handleSchematicRoute } from './routes/schematic-routes.mjs'
import { handleLogsRoute } from './routes/logs-routes.mjs'
import { handleNetnodeRoute } from './routes/netnode-routes.mjs'
import { getSharedLogger } from '../keil-logger.mjs'
import { normalizeProjectKey, readTargetOptions } from '../keil-project-ops.mjs'
import { createPluginHost, loadExternalPlugins } from '../keil-plugin-host.mjs'
import { BUILTIN_PLUGINS } from '../keil-builtin-plugins.mjs'
import { DEFAULT_DEVICE, c51ProjectXml, parseWorkspace, starterSource, workspaceXml } from '../keil-project.mjs'
import { createChatHistoryStore } from '../keil-chat-history.mjs'
import { createSettingsStore } from '../keil-settings-store.mjs'
import {
  createCredentialsStore,
  defaultCredentialsPath,
  migrateAndLoadCredentials,
  saveCredentialsPatch,
} from '../keil-credentials.mjs'
import { validateDiscoveryUrl } from '../keil-discovery-index.mjs'
import { createUvscClient } from '../keil-uvsc.mjs'
import { createSerialMonitor, getSerialStatus } from '../keil-serial-monitor.mjs'
import { captureSerialWindow } from '../keil-serial-capture.mjs'
import { createPipelineHistory } from '../keil-pipeline-history.mjs'
import { discoverProteus } from '../keil-proteus.mjs'
import {
  buildProteusSchematicViaBridge,
  discoverProteusBridge,
  exportProteusDesignViaBridge,
  inspectProteusViaBridge,
  libraryProteusViaBridge,
  startProteusAuto,
  validateProteusDesignViaBridge,
  verifyProteusSchematicViaBridge,
} from '../keil-proteus-bridge.mjs'
import { createUpdaterManager, validateUpdaterFeedUrl } from '../keil-updater.mjs'
import { runAgent } from '../keil-agent.mjs'
import { buildCompletionContext } from '../keil-completion-context.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const APP_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
    return String(pkg?.version ?? '0.2.8')
  } catch {
    return '0.2.8'
  }
})()
const PUBLIC_DIR = join(here, 'public')
const MONACO_DIR = join(here, 'node_modules', 'monaco-editor', 'min', 'vs')
// A packaged app cannot write into its own asar, so the desktop shell points this
// at the user's data folder (see electron-main.mjs).
const SETTINGS_PATH = process.env.KEIL_IDE_SETTINGS || join(here, 'settings.json')
const CREDENTIALS_PATH = defaultCredentialsPath(SETTINGS_PATH)
const LICENSE_PATH = process.env.KEIL_IDE_LICENSE || join(dirname(SETTINGS_PATH), 'license.lic')
const PORT = Number(process.env.KEIL_IDE_PORT ?? 4870)
const HOST = '127.0.0.1'
const MAX_BODY = 24 * 1024 * 1024
const CHAT_TIMEOUT_MS = Number(process.env.KEIL_IDE_CHAT_TIMEOUT ?? 300000)
/** Inline completion must fail fast: a late ghost text is worse than none. */
const COMPLETE_TIMEOUT_MS = Number(process.env.KEIL_IDE_INLINE_TIMEOUT ?? 8000)
const COMPLETE_CACHE_TTL_MS = 60_000
const COMPLETE_CACHE_MAX = 200
const COMPLETE_CONTEXT_CHARS = 1200

/** Chat history lives beside settings, never inside the user's Keil project. */
const historyStores = new Map()
function historyStoreFor(project) {
  const key = project ? resolve(project) : '__default__'
  if (!historyStores.has(key)) {
    const id = createHash('sha256').update(key).digest('hex').slice(0, 24)
    const file = join(dirname(SETTINGS_PATH), 'chat-history', `${id}.json`)
    historyStores.set(key, createChatHistoryStore({ file, maxMessages: 100, maxChars: 200000 }))
  }
  return historyStores.get(key)
}

/**
 * Files the user explicitly opened through the dialog. They may be read AND written
 * for this session even when they sit outside the project — a deliberate, per-file
 * widening driven by the user's own choice (same philosophy as the backup folder).
 */
const sessionFiles = new Set()

/**
 * Preset prompts are EXTERNAL on purpose (the user asked for "外挂、可修改"):
 * they merge from four places, later ones overriding earlier ones BY NAME, so a
 * user can both add new presets and override a bundled one.
 *
 *   bundled  <app>/prompts.json            (seed, ships with the app)
 *   user     %APPDATA%\<product>\prompts.json   (dev: ~/.keil-ai/prompts.json)
 *   project  <project>/.keil-ide/prompts.json
 *   custom   settings.prompts.file
 */
function userPromptsPath() {
  const dir = process.env.KEIL_IDE_SETTINGS ? dirname(SETTINGS_PATH) : join(homedir(), '.keil-ai')
  return join(dir, 'prompts.json')
}

function promptSources(projectDir, promptConfig = {}) {
  const list = [{ path: join(here, 'prompts.json'), from: 'bundled' }]
  list.push({ path: userPromptsPath(), from: 'user' })
  if (projectDir) list.push({ path: join(projectDir, '.keil-ide', 'prompts.json'), from: 'project' })
  // NOTE: `settings` is a local of handleApi, so module-level helpers must be given
  // it explicitly — assuming it is global is exactly the trap that broke the skills
  // endpoints earlier ("settings is not defined").
  const custom = String(promptConfig.file ?? '').trim()
  if (custom) list.push({ path: resolve(custom), from: 'custom' })
  return list
}

/**
 * Read the preset files.
 *
 * Semantics (per the user's spec): the BUNDLED file is a FALLBACK ONLY. It is used
 * exactly when the user has configured no presets, or when their file is broken.
 * The moment any external layer (user / project / custom) yields a valid preset,
 * the bundled ones are not shown at all — merged by name across the external
 * layers, later ones winning.
 */
async function loadPrompts(projectDir, promptConfig = {}) {
  const sources = promptSources(projectDir, promptConfig)
  const read = async (source) => {
    const raw = await readFile(source.path, 'utf8').catch(() => undefined)
    if (raw === undefined) return { source, exists: false, presets: [], error: '' }
    try {
      const json = JSON.parse(raw)
      const presets = (Array.isArray(json.presets) ? json.presets : [])
        .map((entry) => ({
          name: String(entry?.name ?? '').trim(),
          description: String(entry?.description ?? '').trim(),
          text: String(entry?.text ?? '').trim(),
          from: source.from,
          path: source.path,
        }))
        .filter((entry) => entry.name && entry.text)
      return { source, exists: true, presets, error: '' }
    } catch (error) {
      return { source, exists: true, presets: [], error: error.message }
    }
  }

  const merged = new Map()
  const files = []
  const problems = []
  for (const source of sources.filter((entry) => entry.from !== 'bundled')) {
    const result = await read(source)
    for (const preset of result.presets) merged.set(preset.name, preset)
    if (result.error) problems.push(`${source.path}: ${result.error}`)
    files.push({ ...source, exists: result.exists, count: result.presets.length, error: result.error })
  }

  const bundled = sources.find((entry) => entry.from === 'bundled')
  let usedBundled = false
  let bundledReason = ''
  if (merged.size === 0) {
    usedBundled = true
    bundledReason = problems.length
      ? `你的预设文件读不出来（${problems[0]}），暂时用内置的`
      : '你还没有配置预设，先用内置的'
    const result = await read(bundled)
    for (const preset of result.presets) merged.set(preset.name, preset)
    files.unshift({ ...bundled, exists: result.exists, count: result.presets.length, error: result.error, used: true })
  } else {
    files.unshift({ ...bundled, exists: true, count: 0, error: '', used: false })
  }

  return { ok: true, prompts: [...merged.values()], files, problems, usedBundled, bundledReason }
}

const run = makeNodeRunner()

/**
 * Token metering, one isolated fold per surface (DSH's "Token 计量" keeps folds
 * per session; chat and FIM completion are two different surfaces here).
 */
const chatMeter = new TokenMeter()
const completeMeter = new TokenMeter()

// At most one flash at a time: Windows serial ports are exclusive (a second
// process opening the same COM fails with EBUSY), so a concurrent stcgal would
// corrupt both sessions. The UI consumes one SSE stream and cancels via
// /api/flash/cancel; `done` always clears this handle, including on error.
let activeFlash = null

// At most one build at a time. Two UV4.exe runs pointed at the same Objects/
// directory race each other and can emit an unpredictable hex (a double-tap of
// F7 used to do exactly that). Unlike flashing, a second build must not be
// rejected — the user expects two quick presses to queue up and both finish —
// so every build (single and each member of a batch) waits its turn on this
// promise chain. `buildWaiters` counts requests currently queued or running so a
// caller can tell the UI it had to wait (`queued: true`).
let buildGate = Promise.resolve()
let buildWaiters = 0
const buildProgress = { current: null, last: null }

/**
 * Serialise a build behind every build already queued or running. Resolves with
 * `{ result, queued }`: `result` is the promise of `fn()` (rejections pass
 * through untouched), `queued` is true when another build held the gate when we
 * arrived. The chain is advanced by a settle-only handler, so a failed build can
 * never wedge the queue — the next one still runs.
 */
function withBuildGate(fn, meta = {}) {
  const queued = buildWaiters > 0
  buildWaiters += 1
  const tracked = async () => {
    const current = {
      kind: meta.kind === 'workspace' ? 'workspace' : 'project',
      project: String(meta.project ?? ''),
      rebuild: meta.rebuild === true,
      startedAt: new Date().toISOString(),
    }
    buildProgress.current = current
    let ok = false
    try {
      const value = await fn()
      ok = true
      return value
    } finally {
      buildProgress.last = {
        kind: current.kind,
        project: current.project,
        ok,
        finishedAt: new Date().toISOString(),
      }
      // Finish accounting in the same synchronous block as the status update.
      // Otherwise a queued build can briefly see `active=false, queued=1`, and a
      // newly arriving build can be misclassified as not queued.
      buildWaiters = Math.max(0, buildWaiters - 1)
      buildProgress.current = null
    }
  }
  const result = buildGate.then(tracked, tracked)
  buildGate = result.then(() => undefined, () => undefined)
  return { result, queued }
}

/**
 * First-run seed. Deliberately machine-independent: an earlier version seeded the
 * author's own `E:\单片机\作业2\C program.uvproj`, so EVERY other install opened a
 * file that does not exist there ("未找到文件 …作业2"). No path may be baked in.
 */
const DEFAULT_SETTINGS = {
  project: '',
  recent: [],
  // Interface language and theme. Kept separate from AI/model settings so switching
  // them does not rewrite provider configuration or conversation content.
  ui: { language: 'zh', theme: 'dark' },
  splash: { enabled: true, style: 'circuit', title: 'Fixpoint', subtitle: '正在启动…', durationMs: 700, accentColor: '' },
  background: { mode: 'particles', image: '', glassOpacity: 0.72, gridOpacity: 0.1, imageDim: 0.35, imageBlur: 0 },
  // Proteus virtual simulation bridge (proteus-bridge CLI); empty paths = auto-discover.
  proteus: { pdsPath: '', bridgeDir: '' },
  // DSH/Cordis-style plugin host: built-in tools can be disabled, their declared
  // Config fields overridden, and external .mjs plugins loaded only when opted in.
  plugins: { disabled: [], config: {}, loadExternal: false, dirs: [] },
  // Multi-project workspace (`.uvmpw`); empty = single-project mode.
  workspace: '',
  recentWorkspaces: [],
  // AI backend. mode 'openai' speaks to ANY OpenAI-compatible endpoint
  // (DeepSeek / Ollama / vLLM / LM Studio / one-api / …); mode 'dsh' shells out to
  // `dsh --profile headless`. The apiKey is never returned to the browser.
  ai: {
    // DeepSeek's documented OpenAI-compatible values (docs: 首次调用 API).
    mode: 'openai',
    baseURL: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    apiKey: '',
    temperature: 0.2,
    // NO output-token cap by default (0 = don't send `max_tokens`, let the provider
    // use its own limit). A small cap is what made thinking models come back empty:
    // the chain of thought ate the whole budget before any answer was written.
    // Runaway protection is the CHARACTER limit below instead, which is visible and
    // predictable regardless of how the provider counts reasoning tokens.
    maxTokens: 0,
    // Force-stop a streamed answer once thinking + answer exceed this many characters
    // (0 = unlimited). Counts both fields on purpose: a runaway chain of thought is
    // exactly what an unbounded request must not be allowed to do.
    maxOutputChars: 20000,
    stream: true,
    // Inline (ghost text) completion. It fires on typing, so the budget matters:
    // small maxTokens, a real stop sequence, debounce, cancel-on-type, and a cache.
    // `url` defaults to `${baseURL}/completions`; DeepSeek's FIM endpoint is
    // https://api.deepseek.com/beta/completions, so set it explicitly there.
    inline: {
      enabled: true,
      maxTokens: 96,
      maxPromptTokens: 2048,
      // Stream and return what exists after this deadline (Continue's
      // "show whatever we have at X ms"). 0 = wait for the full answer.
      partialMs: 350,
      debounceMs: 300,
      minPrefixChars: 3,
      url: '',
      // Which wire protocol to use. `auto` = try the FIM /completions endpoint
      // first (DeepSeek needs its /beta path), then fall back to /chat/completions
      // for backends that have no FIM endpoint. See ../keil-fim.mjs.
      apiStyle: 'auto',
      // Chat fallback must suppress thinking models, otherwise `content` is empty
      // and the whole answer hides in `reasoning_content`.
      disableThinking: true,
      stop: ['\n\n', '```'],
      disableInFiles: [],
    },
  },
  // Editor preferences: pushed into Monaco right after saving.
  editor: {
    fontSize: 13,
    wordWrap: 'off',
    minimap: false,
    tabSize: 4,
  },
  // Skills: extra directories, the description budget. `sharedDsh: true` is an
  // explicit opt-in to also scan another agent's roots; the IDE ships isolated.
  // `autoInject: true` = pick a `modelInvocable` skill from the message text and
  // prepend it to the user turn silently (the composer keeps the user's words).
  skills: {
    dirs: [],
    descriptionMaxLength: 500,
    sharedDsh: false,
    autoInject: true,
  },
  // Static JSON discovery index subscriptions for external skills, device packs, and plugins.
  discovery: {
    indexes: [],
  },
  // Compiler backend selection (`keil` | `sdcc` | `fp51` | `auto`) + SDCC options.
  compiler: {
    backend: 'keil',
    sdccPath: '',
    model: 'small',
  },
  // Per-project compiler backend overrides (`{ [normalizeProjectKey(project)]: 'keil' | 'sdcc' | 'fp51' | 'auto' }`).
  projectCompilers: {},
  // Auto-updater preferences (`electron-updater` wrapper).
  updater: {
    enabled: false,
    autoDownload: false,
    channel: 'latest',
    feedUrl: '',
  },
  // Backups before every write. `dir` empty = "<project>/.backups". The backup
  // folder is its OWN write root: it may deliberately live outside the project.
  backup: {
    enabled: true,
    dir: '',
  },
  // Preset prompts: `file` points at an extra (external) preset file.
  prompts: {
    file: '',
  },
  // STC ISP flashing through the user's own stcgal. `python` empty = auto-discover
  // (KEIL_PYTHON → known roots → PATH). Nothing flashes by itself: only the
  // explicit 烧录 button reaches /api/flash/start.
  flash: {
    python: '',
    port: '',
    baud: 115200,
    protocol: 'auto',
    autoreset: false,
  },
  // Follow files changed by another editor (or by git) while this window is open.
  sync: {
    enabled: true,
    intervalMs: 2000,
  },
}

const settingsStore = createSettingsStore({ file: SETTINGS_PATH, defaults: DEFAULT_SETTINGS })
const credentialsStore = createCredentialsStore({ file: CREDENTIALS_PATH })

let settingsTail = Promise.resolve()
function enqueueSettings(operation) {
  const result = settingsTail.then(operation, operation)
  settingsTail = result.then(() => undefined, () => undefined)
  return result
}

const uvscClient = createUvscClient()
const serialMonitor = createSerialMonitor()
const pipelineHistory = createPipelineHistory({
  dir: process.env.KEIL_IDE_SETTINGS ? join(dirname(SETTINGS_PATH), 'pipeline-runs') : undefined,
})
let updaterManager = createUpdaterManager({
  currentVersion: APP_VERSION,
  isPackaged: false,
  config: DEFAULT_SETTINGS.updater,
})
let latestSettings = structuredClone(DEFAULT_SETTINGS)

export function initUpdater({ isPackaged = false, currentVersion = APP_VERSION } = {}) {
  try {
    updaterManager?.dispose?.()
  } catch {
    // best-effort teardown
  }
  updaterManager = createUpdaterManager({
    currentVersion: currentVersion || APP_VERSION,
    isPackaged: Boolean(isPackaged),
    config: latestSettings?.updater ?? DEFAULT_SETTINGS.updater,
  })
  return updaterManager
}

export function disposeUpdater() {
  try {
    updaterManager?.dispose?.()
  } catch {
    // best-effort teardown
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  // `.mjs` is loaded by the page as `<script type="module">`, and module scripts
  // force a MIME check — `application/octet-stream` makes the browser refuse to
  // run them. Keep the same type as `.js`.
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
}

/**
 * Read settings, creating the file from the defaults on first use.
 *
 * Paths in it are machine-specific: published builds used to seed the author's own
 * project, so a fresh install on someone else's PC tried to open a file that is not
 * there. A missing project is dropped in memory (and stale `recent` entries are
 * hidden) but the file is NOT rewritten here — an unplugged network drive must not
 * erase the user's history on a read. The next real save persists the cleaned list.
 */
const kCleanedProjectMeta = Symbol('cleanedProjectMeta')

class SettingsHttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function normalizeDisableInFiles(raw) {
  if (Array.isArray(raw)) {
    return raw.map((entry) => String(entry ?? '').trim()).filter(Boolean)
  }
  if (typeof raw === 'string') {
    return raw.split(/\r?\n|,/).map((entry) => entry.trim()).filter(Boolean)
  }
  return []
}

function normalizeCompilerSettings(raw, base = DEFAULT_SETTINGS.compiler) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const def = base && typeof base === 'object' ? base : DEFAULT_SETTINGS.compiler
  const backendRaw = String(src.backend ?? def.backend ?? 'keil').trim().toLowerCase()
  const modelRaw = String(src.model ?? def.model ?? 'small').trim().toLowerCase()
  return {
    backend: ['keil', 'sdcc', 'fp51', 'auto'].includes(backendRaw) ? backendRaw : 'keil',
    sdccPath: typeof src.sdccPath === 'string' ? src.sdccPath.trim() : String(def.sdccPath ?? ''),
    model: ['small', 'medium', 'large', 'huge'].includes(modelRaw) ? modelRaw : 'small',
  }
}

const VALID_COMPILER_BACKENDS = new Set(['keil', 'sdcc', 'fp51', 'auto'])
function normalizeProjectCompilers(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [rawKey, rawBackend] of Object.entries(raw)) {
    const key = normalizeProjectKey(rawKey)
    const backend = String(rawBackend ?? '').trim().toLowerCase()
    if (key && VALID_COMPILER_BACKENDS.has(backend)) {
      out[key] = backend
    }
  }
  return out
}

function normalizeDiscoverySettings(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const rawIndexes = Array.isArray(src.indexes) ? src.indexes : []
  const indexes = []
  for (const entry of rawIndexes) {
    if (typeof entry === 'string') {
      const check = validateDiscoveryUrl(entry)
      if (check.ok) indexes.push({ name: '', url: check.url, enabled: true })
    } else if (entry && typeof entry === 'object') {
      const check = validateDiscoveryUrl(entry.url)
      if (check.ok) {
        indexes.push({
          name: String(entry.name ?? '').trim(),
          url: check.url,
          enabled: entry.enabled !== false,
        })
      }
    }
  }
  return { indexes }
}

function normalizeUpdaterSettings(raw, base = DEFAULT_SETTINGS.updater) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const def = base && typeof base === 'object' ? base : DEFAULT_SETTINGS.updater
  const feedCheck = validateUpdaterFeedUrl(src.feedUrl !== undefined ? src.feedUrl : def.feedUrl)
  const channelRaw = typeof src.channel === 'string' ? src.channel.trim() : String(def.channel ?? 'latest')
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : def.enabled === true,
    autoDownload: typeof src.autoDownload === 'boolean' ? src.autoDownload : def.autoDownload === true,
    channel: /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(channelRaw) ? channelRaw : 'latest',
    feedUrl: feedCheck.ok ? feedCheck.url : '',
  }
}

const BG_MODES = new Set(['particles', 'grid', 'solid', 'image'])
const clampNum = (v, min, max, fallback) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}
function normalizeBackground(raw, base = DEFAULT_SETTINGS.background) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const def = base && typeof base === 'object' ? base : DEFAULT_SETTINGS.background
  const mode = BG_MODES.has(src.mode) ? src.mode : (BG_MODES.has(def.mode) ? def.mode : 'particles')
  const imgRaw = src.image !== undefined ? src.image : def.image
  const image = typeof imgRaw === 'string' && imgRaw.length <= 8 * 1024 * 1024 && (imgRaw === '' || /^data:image\/[a-z0-9.+-]+;base64,/i.test(imgRaw))
    ? imgRaw
    : ''
  return {
    mode,
    image,
    glassOpacity: Number(clampNum(src.glassOpacity ?? def.glassOpacity, 0.4, 0.95, 0.72).toFixed(2)),
    gridOpacity: Number(clampNum(src.gridOpacity ?? def.gridOpacity, 0, 0.25, 0.1).toFixed(2)),
    imageDim: Number(clampNum(src.imageDim ?? def.imageDim, 0, 0.85, 0.35).toFixed(2)),
    imageBlur: Math.round(clampNum(src.imageBlur ?? def.imageBlur, 0, 24, 0)),
  }
}

const SPLASH_STYLES = new Set(['circuit', 'pulse', 'minimal'])
function normalizeSplash(raw, base = DEFAULT_SETTINGS.splash) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const def = base && typeof base === 'object' ? base : DEFAULT_SETTINGS.splash
  const style = SPLASH_STYLES.has(src.style) ? src.style : (SPLASH_STYLES.has(def.style) ? def.style : 'circuit')
  const titleRaw = src.title !== undefined ? src.title : def.title
  const subRaw = src.subtitle !== undefined ? src.subtitle : def.subtitle
  const accentRaw = src.accentColor !== undefined ? src.accentColor : def.accentColor
  const accentStr = String(accentRaw ?? '').trim()
  return {
    enabled: src.enabled !== undefined ? src.enabled !== false : def.enabled !== false,
    style,
    title: String(titleRaw ?? 'Fixpoint').trim().slice(0, 40) || 'Fixpoint',
    subtitle: String(subRaw ?? '正在启动…').trim().slice(0, 80) || '正在启动…',
    durationMs: Math.round(clampNum(src.durationMs ?? def.durationMs, 0, 3000, 700)),
    accentColor: /^#[0-9a-f]{6}$/i.test(accentStr) ? accentStr : '',
  }
}

function normalizeSettingsShape(rawSettings) {
  let settings = rawSettings
  if (settings.ui?.language !== 'en' && settings.ui?.language !== 'zh') {
    settings = { ...settings, ui: { ...(settings.ui ?? {}), language: 'zh' } }
  }
  if (settings.ui?.theme !== 'light' && settings.ui?.theme !== 'dark') {
    settings = { ...settings, ui: { ...(settings.ui ?? {}), theme: 'dark' } }
  }
  settings = {
    ...settings,
    splash: normalizeSplash(settings.splash),
    background: normalizeBackground(settings.background),
    discovery: normalizeDiscoverySettings(settings.discovery),
    compiler: normalizeCompilerSettings(settings.compiler),
    projectCompilers: normalizeProjectCompilers(settings.projectCompilers),
    updater: normalizeUpdaterSettings(settings.updater),
    ai: {
      ...(settings.ai ?? {}),
      inline: {
        ...(settings.ai?.inline ?? {}),
        disableInFiles: normalizeDisableInFiles(settings.ai?.inline?.disableInFiles),
      },
    },
  }
  if (!settings.plugins || typeof settings.plugins !== 'object' || Array.isArray(settings.plugins)) {
    settings = { ...settings, plugins: structuredClone(DEFAULT_SETTINGS.plugins) }
  } else {
    const raw = settings.plugins
    settings = {
      ...settings,
      plugins: {
        ...raw,
        disabled: Array.isArray(raw.disabled) ? raw.disabled.filter((name) => typeof name === 'string') : [],
        config: raw.config && typeof raw.config === 'object' && !Array.isArray(raw.config) ? raw.config : {},
        loadExternal: raw.loadExternal === true,
        dirs: Array.isArray(raw.dirs) ? raw.dirs.filter((dir) => typeof dir === 'string') : [],
      },
    }
  }
  return settings
}

/**
 * Read settings, creating the file from the defaults on first use.
 *
 * Paths in it are machine-specific: published builds used to seed the author's own
 * project, so a fresh install on someone else's PC tried to open a file that is not
 * there. A missing project is dropped in memory (and stale `recent` entries are
 * hidden) but the file is NOT rewritten here — an unplugged network drive must not
 * erase the user's history on a read. The next real save persists the cleaned list.
 */
async function loadSettings() {
  let { settings } = await migrateAndLoadCredentials({
    settingsStore,
    credentialsStore,
    enqueue: enqueueSettings,
  })
  const exists = async (value) => Boolean(value) && Boolean(await statOrNull(String(value)))
  let projectDropped = false
  let droppedProject = ''
  let recentDropped = false
  const droppedRecent = new Set()
  if (settings.project && !(await exists(settings.project))) {
    droppedProject = settings.project
    settings = { ...settings, project: '' }
    projectDropped = true
  }
  if (Array.isArray(settings.recent)) {
    const kept = []
    for (const entry of settings.recent) {
      if (await exists(entry)) kept.push(entry)
      else droppedRecent.add(entry)
    }
    if (kept.length !== settings.recent.length) {
      settings = { ...settings, recent: kept }
      recentDropped = true
    }
  }
  settings = normalizeSettingsShape(settings)
  Object.defineProperty(settings, kCleanedProjectMeta, {
    value: { projectDropped, droppedProject, recentDropped, droppedRecent },
    enumerable: false,
  })
  latestSettings = settings
  updaterManager.configure(settings.updater)
  return settings
}

/* ---------- plugin host (lazy, rebuilt when settings.plugins changes) ---------- */

let pluginHost = null
let pluginHostKey = ''

/** Build (or reuse) the plugin host for the current settings.plugins snapshot. */
async function getPluginHost(settings) {
  if (settings) latestSettings = settings
  const cfg = settings?.plugins ?? {}
  const key = JSON.stringify({
    disabled: cfg.disabled ?? [],
    config: cfg.config ?? {},
    loadExternal: cfg.loadExternal === true,
    dirs: cfg.dirs ?? [],
  })
  if (pluginHost && pluginHostKey === key) return pluginHost
  if (pluginHost) {
    try { pluginHost.dispose() } catch { /* best-effort teardown */ }
    pluginHost = null
  }
  let external = { entries: [], failures: [] }
  if (cfg.loadExternal === true) {
    // Opt-in only: user plugins live under ~/.keil-ai/plugins (plus configured dirs).
    // Project folders are never auto-scanned — opening a .uvproj must not execute JS.
    const dirs = [join(homedir(), '.keil-ai', 'plugins'), ...(cfg.dirs ?? [])]
    external = await loadExternalPlugins({ dirs })
  }
  pluginHost = createPluginHost({
    plugins: [...BUILTIN_PLUGINS, ...external.entries],
    config: cfg.config ?? {},
    disabled: cfg.disabled ?? [],
    services: {
      workspace: {
        getContext: async () => {
          const current = latestSettings ?? {}
          const project = String(current.project ?? '').trim()
          const backup =
            current.backup && typeof current.backup === 'object'
              ? { enabled: current.backup.enabled !== false, dir: String(current.backup.dir ?? '').trim() }
              : { enabled: true, dir: '' }
          if (!project) return { project: '', projectDir: '', readRoots: [], backup }
          const info = await readProjectInfo(project).catch(() => undefined)
          const projectDir = info?.projectDir || dirname(project)
          const roots = info ? await readRoots(info).catch(() => [projectDir]) : [projectDir]
          return { project, projectDir, readRoots: roots, backup }
        },
      },
      debug: {
        getClient: () => uvscClient,
      },
      serial: {
        capture: async (opts = {}) => captureSerialWindow({ monitor: serialMonitor, ...opts }),
        status: async () => {
          const status = await getSerialStatus({ run, session: serialMonitor })
          return {
            ...status,
            busyFlash: Boolean(activeFlash),
            canOpen: !activeFlash && !status.connected,
          }
        },
        open: async ({ port, baudRate } = {}) => {
          if (activeFlash) {
            throw new Error('已有烧录任务在运行，请先等待完成或取消后再打开串口监控')
          }
          const snap = await serialMonitor.open({ port, baudRate: baudRate ?? 115200 })
          return { ok: true, connected: snap.connected, port: snap.port, baudRate: snap.baudRate }
        },
        close: async () => {
          const snap = await serialMonitor.close()
          return { ok: true, connected: snap.connected, port: snap.port, baudRate: snap.baudRate }
        },
        send: async ({ text, appendNewline } = {}) =>
          serialMonitor.send({ text, appendNewline }),
        read: async ({ limit = 100, sinceTs = 0, waitMs = 0 } = {}) => {
          const numericLimit = Number(limit)
          const max = Math.max(1, Math.min(500, Number.isFinite(numericLimit) ? Math.trunc(numericLimit) : 100))
          const numericSince = Number(sinceTs)
          const since = Number.isFinite(numericSince) ? numericSince : 0
          const numericWait = Number(waitMs)
          const wait = Math.max(0, Math.min(5000, Number.isFinite(numericWait) ? Math.trunc(numericWait) : 0))
          const deadline = Date.now() + wait
          const fresh = () =>
            (serialMonitor.getSnapshot?.()?.lines ?? []).filter((line) => line.ts > since)
          let matched = fresh()
          while (matched.length === 0 && Date.now() < deadline) {
            await new Promise((resolveWait) => setTimeout(resolveWait, 50))
            matched = fresh()
          }
          const snap = serialMonitor.getSnapshot?.() ?? { connected: false, port: '', baudRate: 115200, lines: [] }
          const picked = matched.slice(-max).map((line) => ({ ts: line.ts, source: line.source, text: line.text }))
          return {
            ok: true,
            connected: Boolean(snap.connected),
            port: snap.port || '',
            baudRate: snap.baudRate || 115200,
            total: matched.length,
            returned: picked.length,
            lines: picked,
            lastTs: picked.length ? picked[picked.length - 1].ts : since,
          }
        },
      },
      history: {
        save: (report, meta = {}) => pipelineHistory.saveRun(report, meta),
        list: (opts = {}) => pipelineHistory.listRuns(opts),
        get: (id) => pipelineHistory.getRun(id),
      },
      proteus: {
        status: async () => {
          const cfg = latestSettings?.proteus ?? {}
          const bridge = await discoverProteusBridge({
            overrideDir: cfg.bridgeDir ?? '',
            explicitPdsPath: cfg.pdsPath ?? '',
          })
          const probe = await discoverProteus({ explicitPath: cfg.pdsPath ?? '', checkRunning: false }).catch(() => null)
          return {
            ok: true,
            linked: Boolean(bridge.linked),
            root: bridge.root || '',
            cliPath: bridge.cliPath || '',
            hasMcp: Boolean(bridge.hasMcp),
            pdsAvailable: Boolean(probe?.available ?? bridge.pdsAvailable),
            pdsPath: probe?.pdsPath || bridge.pdsPath || '',
            python: bridge.python || '',
            friendlyMessage: probe?.friendlyMessage || bridge.error || '',
          }
        },
        inspect: async ({ project } = {}) => {
          const cfg = latestSettings?.proteus ?? {}
          const clean = String(project ?? '').trim()
          if (!clean) return { ok: false, code: 'INVALID_INPUT', error: '需要提供 project（.pdsprj 路径）' }
          return inspectProteusViaBridge({ overrideDir: cfg.bridgeDir ?? '', project: clean })
        },
        build: async ({ design, out, template, labelFallback, title, exe } = {}) => {
          const cfg = latestSettings?.proteus ?? {}
          const clean = String(design ?? '').trim()
          if (!clean) return { ok: false, code: 'INVALID_INPUT', error: '需要提供 design（设计 JSON 路径）' }
          return buildProteusSchematicViaBridge({
            overrideDir: cfg.bridgeDir ?? '',
            design: clean,
            out: out ? String(out).trim() : undefined,
            template: template ? String(template).trim() : undefined,
            labelFallback: labelFallback === undefined ? true : Boolean(labelFallback),
            title: title ? String(title).trim() : undefined,
            exe: exe ? String(exe).trim() : undefined,
          })
        },
        verify: async ({ project, design, template, workdir, exe } = {}) => {
          const cfg = latestSettings?.proteus ?? {}
          const cleanProject = String(project ?? '').trim()
          const cleanDesign = String(design ?? '').trim()
          if (!cleanProject) return { ok: false, code: 'INVALID_INPUT', error: '需要提供 project（.pdsprj 路径）' }
          if (!cleanDesign) return { ok: false, code: 'INVALID_INPUT', error: '需要提供 design（设计 JSON 路径）' }
          return verifyProteusSchematicViaBridge({
            overrideDir: cfg.bridgeDir ?? '',
            project: cleanProject,
            design: cleanDesign,
            template: template ? String(template).trim() : undefined,
            workdir: workdir ? String(workdir).trim() : undefined,
            exe: exe ? String(exe).trim() : undefined,
          })
        },
        designValidate: async ({ design, exe } = {}) => {
          const cfg = latestSettings?.proteus ?? {}
          const clean = String(design ?? '').trim()
          if (!clean) return { ok: false, code: 'INVALID_INPUT', error: '需要提供 design（设计 JSON 路径）' }
          return validateProteusDesignViaBridge({
            overrideDir: cfg.bridgeDir ?? '',
            design: clean,
            exe: exe ? String(exe).trim() : undefined,
          })
        },
        library: async ({ action, query, device, library, limit, exe } = {}) => {
          const cfg = latestSettings?.proteus ?? {}
          return libraryProteusViaBridge({
            overrideDir: cfg.bridgeDir ?? '',
            action,
            query,
            device,
            library,
            limit,
            exe: exe ? String(exe).trim() : undefined,
          })
        },
        readSchematic: async ({ project, out, viaProteus } = {}) => {
          const cfg = latestSettings?.proteus ?? {}
          const clean = String(project ?? '').trim()
          if (!clean) return { ok: false, code: 'INVALID_INPUT', error: '需要提供 project（.pdsprj 路径）' }
          return exportProteusDesignViaBridge({
            overrideDir: cfg.bridgeDir ?? '',
            project: clean,
            out: out ? String(out).trim() : undefined,
            viaProteus: Boolean(viaProteus),
          })
        },
        run: async ({ project, firmware, mcu, seconds, log, netlist, screenshot, workdir, exe } = {}) => {
          const cfg = latestSettings?.proteus ?? {}
          const clean = String(project ?? '').trim()
          if (!clean) return { ok: false, code: 'INVALID_INPUT', error: '需要提供 project（.pdsprj 路径）' }
          const numericSeconds = Number(seconds)
          const safeSeconds = Number.isFinite(numericSeconds) && numericSeconds >= 0
            ? Math.min(numericSeconds, 300)
            : 3
          let firmwarePath = String(firmware ?? '').trim()
          if (!firmwarePath) {
            const current = String(latestSettings?.project ?? '').trim()
            const info = current ? await readProjectInfo(current).catch(() => null) : null
            firmwarePath = info?.hexPath ? String(info.hexPath) : ''
          }
          const task = startProteusAuto({
            overrideDir: cfg.bridgeDir ?? '',
            project: clean,
            seconds: safeSeconds,
            log: log === undefined ? safeSeconds > 0 : Boolean(log),
            firmware: firmwarePath || undefined,
            mcu: mcu || undefined,
            netlist: netlist || undefined,
            screenshot: screenshot || undefined,
            workdir: workdir || undefined,
            exe: exe || undefined,
          })
          const outcome = await task.done
          if (!outcome.ok) {
            return {
              ok: false,
              code: outcome.code || (outcome.cancelled ? 'CANCELLED' : 'PROTEUS_RUN_FAILED'),
              error: outcome.error || 'Proteus 仿真失败',
              exitCode: outcome.exitCode ?? null,
            }
          }
          return { ok: true, ...outcome.result }
        },
      },
    },
    loadFailures: external.failures,
  })
  pluginHostKey = key
  return pluginHost
}

/** Persist settings inside one queued read/merge/atomic-rename operation.
 * Accepts either a patch object or `(latestSettings) => patch` evaluated under the lock.
 * Credential fields route to `.credentials.json` and are stripped from `settings.json` on disk. */
async function saveSettings(patchOrFn) {
  const saved = await saveCredentialsPatch({
    patch:
      typeof patchOrFn === 'function'
        ? (latest) => patchOrFn(normalizeSettingsShape(latest))
        : patchOrFn,
    settingsStore,
    credentialsStore,
    enqueue: enqueueSettings,
  })
  const normalized = normalizeSettingsShape(saved)
  latestSettings = normalized
  if (normalized?.updater && typeof normalized.updater === 'object') {
    updaterManager.configure(normalized.updater)
  }
  return normalized
}

/** Resolve a path and refuse anything outside the project directory. */
function insideProject(projectDir, target) {
  const resolved = resolve(target)
  const root = resolve(projectDir)
  return resolved === root || resolved.startsWith(root + sep) ? resolved : undefined
}

/** stat() with a null result instead of a throw. */
async function statOrNull(path) {
  try {
    return await stat(path)
  } catch {
    return null
  }
}

/** Hex artefact facts for the toolbar chip. */
async function hexInfo(info) {
  if (!info.hexPath) return { exists: false, path: '', bytes: 0, mtime: '' }
  const s = await statOrNull(info.hexPath)
  return {
    exists: Boolean(s),
    path: info.hexPath,
    bytes: s ? s.size : 0,
    mtime: s ? s.mtime.toISOString() : '',
    enabled: info.createHexFile,
  }
}

/** On-disk sources vs project-declared sources — catches orphan files. */
async function sourceInventory(info) {
  const entries = await readdir(info.projectDir, { withFileTypes: true }).catch(() => [])
  const onDisk = entries
    .filter((entry) => entry.isFile() && /\.(c|a51|asm|h)$/i.test(entry.name))
    .map((entry) => entry.name)
  const declared = new Set(info.declaredSources.map((source) => source.name.toLowerCase()))
  return {
    declared: info.declaredSources.map((source) => source.name),
    onDisk,
    // A .c/.a51 on disk that the project never declares is never compiled.
    orphans: onDisk.filter((name) => /\.(c|a51|asm)$/i.test(name) && !declared.has(name.toLowerCase())),
    headers: onDisk.filter((name) => /\.h$/i.test(name)),
  }
}

/** Compose the one-shot agent prompt with the facts the engine already knows. */
function agentPrompt({ prompt, project, toolchain }) {
  return [
    '[角色] 你是 8051 单片机开发助手，工作在本机用户的工程上。',
    `[工程] ${project || '(未选择)'}`,
    toolchain && toolchain.uv4Path ? `[工具链] 编译器=${toolchain.uv4Path} (${toolchain.uv4Source})，版本=${toolchain.c51Version}` : '',
    '[已核实的编译器约束] 诊断行形如 main.c(14): error C202: ...，**没有列号**；源文件必须是**无 BOM** 的 UTF-8/GBK，带 BOM 会报 C100 unprintable character 并淹没真错误；工程只编译它声明的文件，同目录下未声明的 .c 不会参与构建；8051 地址空间编码为 0xSSSS_AAAA（CODE=0xFF00、XDATA=0x0100）。',
    '[要求] 直接回答问题；不要编造未验证的 API。若给出代码修改，请用一个 ```c 代码块给出**完整的修改后文件内容**，并在块前写一行 `FILE: <绝对路径>`。',
    '---',
    prompt,
  ]
    .filter(Boolean)
    .join('\n')
}

/* ---------- AI backends: OpenAI-compatible (default) and DSH headless ---------- */

/**
 * The measured C51 facts every model should start from, so answers are grounded
 * in this workspace's evidence instead of guesses.
 */
const C51_SYSTEM_PROMPT = [
  '你是 8051 单片机开发助手，运行在用户的本地 IDE 里，编译由用户本机安装的编译器完成。',
  '已核实的约束（必须遵守，不要编造 API）：',
  '- 编译器诊断行形如 main.c(14): error C202: xxx —— **没有列号**。',
  '- 源文件必须无 BOM：带 BOM 会被报成 C100 unprintable character 并淹没真错误。',
  '- 工程只编译它声明的文件；同目录下未加入工程的 .c 不会参与构建。',
  '- 8051 地址空间编码为 0xSSSS_AAAA：CODE=0xFF00、XDATA=0x0100。',
  '- 常用 SFR 由 <reg51.h> 提供（P0~P3、TMOD、TH0/TL0、SCON、IE、IP…）；sbit 只能定义在 SFR 的位上。',
  '- 带 [当前器件] / [器件库] 标签的 ROM/RAM/头文件/SFR 来自本机 Keil 器件库，以此为准；库里没有的型号（如 STC 系列）不要编造参数，说明不确定并建议兼容型号（如 AT89C52）。',
  '原理图读取：已有 .pdsprj 优先调用 keil_proteus_read_schematic 直接离线读取结构（parts/nets/terminals）；若结果 fallback="image"（或 code="PROJECT_UNREADABLE"），必须明确告诉用户「工程无法离线读取，已转向图片理解」，并请用户把 Proteus 原理图截图粘贴/拖入聊天，或直接分析消息中已附的原理图图片；不要猜测被遮挡/缺失的连接。',
  '原理图结构化后备（需审批）：若 keil_proteus_read_schematic 离线读取失败且用户需要可编辑的结构化网表，先征得用户同意再调用 keil_proteus_read_schematic_via_sdf——它会启动隔离隐藏 Proteus 导出原生 SDF 网表并返回仅连通性的设计 JSON（source="sdf-netlist"，无坐标/封装，可能缺 library/模型信息，layout 为 null）；若用户不同意，或该工具仍失败并返回 fallback="image"，继续走截图图片理解路径（请用户粘贴/拖入 Proteus 原理图截图），不要猜测连接。',
  '回答要求：简洁、可执行；给出代码修改时用一个 ```c 代码块输出**完整文件内容**，并在代码块**外面**、紧挨代码块上一行写 `FILE: <绝对路径>`——**绝对不要把 `FILE:` 写进代码块里面**（它会被当成代码写进文件）。',
].join('\n')

/**
 * The skill registry proper lives in ../keil-skills.mjs (ranked roots, kebab-case
 * names, bundle + flat shapes, invocation policy, fresh-body loading). This host
 * only supplies the roots it knows: the project (walking up to the nearest `.git`
 * like DSH does), any configured extra directories, the user level, and the
 * skills shipped next to the app.
 *
 * `skillConfig` is passed in explicitly: the settings object is a local of
 * `handleApi`, not a module-level binding.
 */
async function listSkills(projectDir, skillConfig = {}) {
  const extra = String(process.env.KEIL_IDE_SKILL_DIRS ?? '')
    .split(/[;:]/)
    .map((part) => part.trim())
    .filter(Boolean)
  return listSkillsRegistry({
    projectRoot: projectDir ? await findProjectRoot(projectDir) : '',
    bundledDir: join(here, 'skills'),
    customDirs: [...(skillConfig.dirs ?? []), ...extra],
    descriptionMaxLength: skillConfig.descriptionMaxLength ?? 500,
    // Default OFF: this IDE keeps its own skill table (see keil-skill-install.mjs
    // for the explicit install step).
    includeSharedRoots: skillConfig.sharedDsh === true,
  })
}

/**
 * Resolve the skill for ONE chat turn, and say where it goes: the caller splices
 * `block` into the head of the user message (never the system prompt, never the
 * composer — see ../keil-skill-inject.mjs for why).
 *
 * Two sources, one result:
 *   - `requested` (the picker, or a `/skill-name` the UI already stripped) wins,
 *     and its invocation policy is enforced here (403 for the wrong surface);
 *   - otherwise, with `autoInject` on, the best-scoring `modelInvocable` skill.
 *
 * An auto-pick whose file went stale is dropped silently: a background guess must
 * never turn a normal question into an error.
 */
async function resolveChatSkill({ requested, surface = 'user', prompt, projectDir, skillConfig = {}, autoInject = true }) {
  const registry = await listSkills(projectDir, skillConfig)
  const wanted = String(requested ?? '').trim().toLowerCase()
  let candidate = null
  let auto = false

  if (wanted) {
    const summary = registry.skills.find((item) => item.name.toLowerCase() === wanted)
    if (!summary) return { error: `找不到技能: ${requested}`, code: 404 }
    const allowed = surface === 'model' ? isModelInvocable(summary) : isUserInvocable(summary)
    if (!allowed) {
      return { error: `技能 ${summary.name} 不允许由${surface === 'model' ? '模型' : '用户'}调用`, code: 403 }
    }
    candidate = summary
  } else if (autoInject !== false) {
    const picked = pickAutoSkill(registry.skills, prompt)
    if (picked) {
      candidate = picked.skill
      auto = true
    }
  }
  if (!candidate) return { block: '', name: '', auto: false }

  // Fresh body every time, revalidated against the candidate taken from the catalog.
  const loaded = await loadSkill(candidate.name, { candidate })
  if (loaded.error) {
    if (auto) return { block: '', name: '', auto: false }
    return { error: loaded.error, code: loaded.code ?? 500 }
  }
  return { block: renderSkillBlock(loaded.skill), name: loaded.skill.name, auto }
}

/** How many model entries the settings dialog may keep (it is a dropdown, not a DB). */
const MAX_MODELS = 20

/** Reasoning-effort ids: opaque catalogue ids, like the reference adapter's. */
const MODEL_EFFORTS = new Set(['off', 'low', 'high', 'max'])

/** A positive integer, or 0 for "not declared". */
function sizeOrZero(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.min(1_000_000_000, Math.floor(number)) : 0
}

/**
 * One model entry with every field present.
 *
 * The reference adapter's catalogue carries capabilities next to the connection:
 * context window, output cap, reasoning effort, whether the model thinks and
 * whether it takes images. Only the parts chat/completions can express are sent
 * upstream (`reasoning_effort`, `max_tokens`); the rest is advisory metadata, and
 * the UI says so instead of pretending.
 */
function modelDefaults(raw = {}) {
  return {
    id: String(raw.id ?? '').trim().slice(0, 64),
    label: String(raw.label ?? '').trim().slice(0, 80),
    mode: raw.mode === 'dsh' ? 'dsh' : 'openai',
    baseURL: String(raw.baseURL ?? '').trim().slice(0, 300),
    model: String(raw.model ?? '').trim().slice(0, 200),
    apiKey: String(raw.apiKey ?? ''),
    contextWindow: sizeOrZero(raw.contextWindow),
    maxOutputTokens: sizeOrZero(raw.maxOutputTokens),
    reasoningEffort: MODEL_EFFORTS.has(raw.reasoningEffort) ? raw.reasoningEffort : 'off',
    thinking: raw.thinking === true,
    supportsImages: raw.supportsImages === true,
  }
}

/**
 * The configured model entries.
 *
 * `models` is the multi-model shape: one entry per provider/model, each carrying
 * its own connection (mode / baseURL / model / apiKey) and catalogue metadata.
 * Settings files written before this feature have only the single `ai` config, so
 * it is exposed as one synthetic entry with id `default` — nothing has to be
 * rewritten on disk just to open the dialog, and the first save persists the list.
 */
function modelEntries(settings) {
  const list = (Array.isArray(settings.models) ? settings.models : []).filter((entry) => entry && typeof entry === 'object')
  if (list.length) return list.map(modelDefaults)
  const ai = settings.ai ?? {}
  return [modelDefaults({ id: 'default', mode: ai.mode, baseURL: ai.baseURL, model: ai.model, apiKey: ai.apiKey })]
}

/** The entry chat and completion run on. */
function activeModel(settings) {
  const list = modelEntries(settings)
  const wanted = String(settings.activeModelId ?? '')
  return list.find((entry) => entry.id === wanted) ?? list[0]
}

/**
 * Validate a submitted model list.
 *
 * An omitted or blank key keeps the stored one: the browser never receives keys
 * (they are redacted on read), so it cannot echo them back. Ids are de-duplicated
 * because the page generates them, and the list is capped by MAX_MODELS.
 */
function cleanModels(submitted, current) {
  const byId = new Map(current.map((entry) => [entry.id, entry]))
  const seen = new Set()
  const list = []
  for (const raw of submitted) {
    if (list.length >= MAX_MODELS) break
    if (!raw || typeof raw !== 'object') continue
    const id = String(raw.id ?? '').trim().slice(0, 64)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const previous = byId.get(id) ?? {}
    const typed = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
    // A blank key means "leave the stored one alone", exactly like `ai.apiKey`.
    list.push(modelDefaults({ ...raw, id, apiKey: typed || previous.apiKey }))
  }
  return list
}

/**
 * `reasoning_effort` for an OpenAI-compatible body.
 *
 * The reference adapter exposes off / low / high / max. chat/completions only
 * knows low / medium / high, so `max` goes out as `high` and `off` sends nothing
 * (this protocol has no way to force thinking off). The dialog states both.
 */
function reasoningEffortField(effort) {
  const mapped = { low: 'low', high: 'high', max: 'high' }[String(effort ?? '')]
  return mapped ? { reasoning_effort: mapped } : {}
}

/**
 * The output-token cap to send: the model's own limit wins, then the global one.
 * 0 means "send nothing" — the provider's default (usually the model maximum).
 */
function outputCap(ai) {
  if (Number(ai.maxOutputTokens) > 0) return Number(ai.maxOutputTokens)
  if (Number(ai.maxTokens) > 0) return Number(ai.maxTokens)
  return 0
}

/** Types accepted as inline images. SVG is refused on purpose: it can carry script. */
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const MAX_IMAGES = 4
const MAX_IMAGE_BYTES = 5 * 1024 * 1024

/** Magic-byte check — a `.png` name with JPEG bytes is refused, not forwarded. */
function looksLikeImage(buffer, mime) {
  if (buffer.length < 12) return false
  if (mime === 'image/png') return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
  if (mime === 'image/jpeg') return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
  if (mime === 'image/gif') return buffer.toString('ascii', 0, 6) === 'GIF87a' || buffer.toString('ascii', 0, 6) === 'GIF89a'
  if (mime === 'image/webp') return buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP'
  return false
}

/**
 * Attach inline images to the last user message as OpenAI `image_url` parts.
 *
 * Mirrors the reference adapter where this protocol allows it: a text descriptor
 * before every image (so the model can refer to "图片 2" and knows the exact size
 * and type we sent), a per-image byte budget, and magic-byte validation instead of
 * trusting the browser's mime string. Returns an error sentence for a 400, or ''.
 */
function attachImages(messages, images) {
  if (!Array.isArray(images) || !images.length) return ''
  if (images.length > MAX_IMAGES) return `一次最多 ${MAX_IMAGES} 张图片`
  const prepared = []
  for (const [index, image] of images.entries()) {
    const mime = String(image?.mime ?? '').toLowerCase()
    if (!IMAGE_TYPES.has(mime)) return `第 ${index + 1} 张图片类型不支持: ${mime || '(空)'}`
    const buffer = Buffer.from(String(image?.data ?? ''), 'base64')
    if (!buffer.length) return `第 ${index + 1} 张图片是空的`
    if (buffer.length > MAX_IMAGE_BYTES) return `第 ${index + 1} 张图片超过 5 MB`
    if (!looksLikeImage(buffer, mime)) return `第 ${index + 1} 张图片内容与类型不符`
    prepared.push({
      mime,
      bytes: buffer.length,
      width: Number(image.width) || 0,
      height: Number(image.height) || 0,
      name: String(image.name ?? '').slice(0, 80),
      data: buffer.toString('base64'),
    })
  }
  const parts = []
  prepared.forEach((image, index) => {
    const size = image.width && image.height ? `${image.width}×${image.height}` : '尺寸未知'
    parts.push({
      type: 'text',
      text: `图片 ${index + 1}${image.name ? `：${image.name}` : ''}（${size}，${image.mime}，约 ${Math.round(image.bytes / 1024)} KB）`,
    })
    parts.push({ type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.data}` } })
  })
  const user = messages[messages.length - 1]
  user.content = [{ type: 'text', text: user.content }, ...parts]
  return ''
}

/**
 * Effective AI config (environment overrides win over settings.json).
 *
 * The ACTIVE model entry owns the connection; temperature / maxTokens / stream
 * and the inline-completion role stay global (one answer style, one tab model).
 * `aiPatch` is the dialog's unsaved edit and wins over the stored entry, which is
 * what makes "获取模型列表" and "测试连接" work before the user presses save.
 */
function effectiveAi(settings, aiPatch = {}) {
  const ai = settings.ai ?? {}
  const active = activeModel(settings) ?? {}
  const merged = {
    ...ai,
    mode: active.mode ?? ai.mode,
    baseURL: active.baseURL ?? ai.baseURL,
    model: active.model ?? ai.model,
    apiKey: active.apiKey ?? ai.apiKey,
    contextWindow: active.contextWindow ?? 0,
    maxOutputTokens: active.maxOutputTokens ?? 0,
    reasoningEffort: active.reasoningEffort ?? 'off',
    thinking: active.thinking === true,
    supportsImages: active.supportsImages === true,
    ...aiPatch,
  }
  const inline = ai.inline ?? {}
  return {
    mode: process.env.KEIL_IDE_AI_MODE ?? merged.mode ?? 'openai',
    baseURL: String(process.env.KEIL_IDE_AI_BASEURL ?? merged.baseURL ?? 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
    model: String(process.env.KEIL_IDE_AI_MODEL ?? merged.model ?? 'deepseek-chat'),
    apiKey: String(process.env.KEIL_IDE_AI_KEY ?? merged.apiKey ?? ''),
    temperature: typeof ai.temperature === 'number' ? ai.temperature : 0.2,
    // 0 = do not send `max_tokens` at all (provider default / model maximum).
    maxTokens: Number.isInteger(merged.maxTokens) ? merged.maxTokens : 0,
    // Character guard for the streamed answer (thinking + text), 0 = off.
    // A settings file written before this field existed must get the DEFAULT guard,
    // not 0: missing means "never configured", explicit 0 means "unlimited".
    maxOutputChars:
      merged.maxOutputChars === undefined || merged.maxOutputChars === null
        ? DEFAULT_SETTINGS.ai.maxOutputChars
        : sizeOrZero(merged.maxOutputChars),
    contextWindow: sizeOrZero(merged.contextWindow),
    maxOutputTokens: sizeOrZero(merged.maxOutputTokens),
    reasoningEffort: MODEL_EFFORTS.has(merged.reasoningEffort) ? merged.reasoningEffort : 'off',
    thinking: merged.thinking === true,
    supportsImages: merged.supportsImages === true,
    stream: ai.stream !== false,
    inline: {
      enabled: process.env.KEIL_IDE_INLINE === '0' ? false : inline.enabled !== false,
      // Autocomplete is a SEPARATE model role (Continue's central idea): chat can
      // use a big/slow model while completion uses a small/fast one — e.g. keep
      // DeepSeek for chat and point this at a local Ollama for instant tab text.
      // Empty values fall back to the chat configuration.
      baseURL: String(process.env.KEIL_IDE_INLINE_BASEURL ?? inline.baseURL ?? '').replace(/\/+$/, ''),
      model: String(process.env.KEIL_IDE_INLINE_MODEL ?? inline.model ?? ''),
      apiKey: String(process.env.KEIL_IDE_INLINE_KEY ?? inline.apiKey ?? ''),
      maxTokens: Number(process.env.KEIL_IDE_INLINE_TOKENS ?? inline.maxTokens ?? 96),
      maxPromptTokens: Number(inline.maxPromptTokens ?? 2048),
      /** >0 = stream and hand back what we have after this many ms (0 = wait). */
      partialMs: Number(process.env.KEIL_IDE_INLINE_PARTIAL_MS ?? inline.partialMs ?? 350),
      multiline: ['auto', 'always', 'never'].includes(inline.multiline) ? inline.multiline : 'auto',
      debounceMs: Number(inline.debounceMs ?? 300),
      minPrefixChars: Number(inline.minPrefixChars ?? 3),
      url: String(process.env.KEIL_IDE_INLINE_URL ?? inline.url ?? ''),
      apiStyle: process.env.KEIL_IDE_INLINE_STYLE ?? (['auto', 'fim', 'chat'].includes(inline.apiStyle) ? inline.apiStyle : 'auto'),
      disableThinking: inline.disableThinking !== false,
      stop: Array.isArray(inline.stop) ? inline.stop : DEFAULT_STOPS,
      disableInFiles: normalizeDisableInFiles(inline.disableInFiles),
    },
  }
}

/** Never hand the key back to the browser; only report whether one is set. */
function redactSettings(settings) {
  const ai = effectiveAi(settings)
  return {
    ...settings,
    // `...settings` would spread the raw list (keys included), so it is replaced.
    // EVERY entry may hold its own key: redact all of them, not just the active one.
    models: modelEntries(settings).map((entry) => ({
      id: entry.id,
      label: entry.label ?? '',
      mode: entry.mode ?? 'openai',
      baseURL: entry.baseURL ?? '',
      model: entry.model ?? '',
      contextWindow: entry.contextWindow ?? 0,
      maxOutputTokens: entry.maxOutputTokens ?? 0,
      reasoningEffort: entry.reasoningEffort ?? 'off',
      thinking: entry.thinking === true,
      supportsImages: entry.supportsImages === true,
      apiKeySet: Boolean(entry.apiKey),
      apiKeyHint: entry.apiKey ? `****${entry.apiKey.slice(-4)}` : '',
    })),
    activeModelId: activeModel(settings).id,
    ai: {
      mode: ai.mode,
      baseURL: ai.baseURL,
      model: ai.model,
      temperature: ai.temperature,
      maxTokens: ai.maxTokens,
      maxOutputChars: ai.maxOutputChars,
      stream: ai.stream,
      // The inline role may carry its own key: strip it like the chat key.
      // (JSON.stringify drops `undefined`, so no key can reach the browser.)
      inline: { ...ai.inline, apiKey: undefined },
      apiKeySet: Boolean(ai.apiKey),
      apiKeyHint: ai.apiKey ? `****${ai.apiKey.slice(-4)}` : '',
      inlineApiKeySet: Boolean(ai.inline.apiKey),
      inlineApiKeyHint: ai.inline.apiKey ? `****${ai.inline.apiKey.slice(-4)}` : '',
    },
  }
}

/** A compact project brief so the model writes code for the right device/target. */
async function projectContext(project) {
  if (!project) return ''
  const info = await readProjectInfo(project).catch(() => undefined)
  if (!info) return `[工程] ${project}（无法解析）`
  const sources = await sourceInventory(info).catch(() => undefined)
  const index = await symbolsFor(project).catch(() => undefined)
  const sfrNames = index?.symbols?.filter((symbol) => symbol.kind === 'sfr' || symbol.kind === 'sbit').map((symbol) => symbol.name) ?? []
  return [
    '[工程]',
    `路径: ${info.project}`,
    `器件: ${info.device}  目标: ${info.targetName}  输出: ${info.outputName}  生成HEX: ${info.createHexFile ? '是' : '否'}`,
    sources ? `声明源文件: ${sources.declared.join(', ') || '(无)'}` : '',
    sources?.orphans?.length ? `⚠ 未加入工程（不会被编译）: ${sources.orphans.join(', ')}` : '',
    index ? `头文件: ${index.headers.join(', ') || '(无)'}` : '',
    sfrNames.length ? `可用 SFR/位: ${sfrNames.join(', ')}` : '',
    index?.symbols?.length
      ? `工程符号: ${index.symbols.filter((symbol) => !symbol.system && symbol.from !== 'header').map((symbol) => symbol.name).slice(0, 40).join(', ')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n')
}

/**
 * Device facts for the AI: the project's own device plus any device the user
 * names in the prompt. Everything here comes from the local Keil library — the
 * model is told to treat it as the source of truth instead of recalling specs.
 */
const sfrCache = new Map()
async function sfrForDevice(device) {
  if (sfrCache.has(device.name)) return sfrCache.get(device.name)
  const read = await readDeviceHeader(run, device).catch(() => ({ ok: false }))
  const names = read.ok ? headerSfrNames(read.text) : []
  sfrCache.set(device.name, names)
  return names
}

async function deviceLibraryContext(project, prompt) {
  const library = await loadDeviceLibrary(run).catch(() => undefined)
  if (!library?.ok) return ''
  const blocks = []
  const info = project ? await readProjectInfo(project).catch(() => undefined) : undefined
  const current = info?.device ? library.byName.get(info.device) : undefined
  if (current) {
    const sfr = await sfrForDevice(current)
    blocks.push(`[当前器件] ${deviceBrief(current, { sfr: sfr.slice(0, 32) })}`)
  }
  for (const device of findMentionedDevices(prompt, library.devices, { limit: 2 })) {
    if (device.name === current?.name) continue
    const sfr = await sfrForDevice(device)
    blocks.push(`[器件库] ${deviceBrief(device, { sfr: sfr.slice(0, 20) })}`)
  }
  return blocks.join('\n\n')
}

/**
 * Symbol index for one project, cached until the project file, its sources or the
 * linker map change (so completion does not re-parse on every keystroke).
 */
const symbolCache = new Map()
const symbolInflight = new Map()
async function symbolStamp(files) {
  const parts = []
  for (const file of [...new Set(files)]) {
    const fileStat = await statOrNull(file)
    parts.push(`${file}:${fileStat ? fileStat.mtimeMs : 0}:${fileStat ? fileStat.size : 0}`)
  }
  return parts.join('|')
}
function symbolBaseFiles(info) {
  return [
    info.project,
    ...info.declaredSources.map((source) =>
      source.path ? resolve(info.projectDir, source.path) : join(info.projectDir, source.name),
    ),
    join(info.projectDir, 'Listings', `${info.outputName}.m51`),
  ]
}
async function symbolsFor(project) {
  const info = await readProjectInfo(project).catch(() => undefined)
  if (!info) return { error: `无法读取工程: ${project}` }
  const baseFiles = symbolBaseFiles(info)
  const baseKey = await symbolStamp(baseFiles)
  const cached = symbolCache.get(project)
  if (cached) {
    const key = await symbolStamp([...baseFiles, ...cached.dependencies])
    if (cached.key === key) return { ...cached.index, cached: true }
  }
  const running = symbolInflight.get(project)
  if (running?.baseKey === baseKey) {
    const index = await running.promise
    return { ...index, cached: true, deduped: true }
  }
  const pending = (async () => {
    const include = await resolveC51IncludeDir(run)
    const { dependencyFiles, ...index } = await buildSymbolIndex(project, { c51IncludeDir: include.dir })
    const key = await symbolStamp([...baseFiles, ...dependencyFiles])
    symbolCache.set(project, { key, index, dependencies: dependencyFiles })
    return index
  })()
  symbolInflight.set(project, { baseKey, promise: pending })
  try {
    return { ...(await pending), cached: false }
  } finally {
    if (symbolInflight.get(project)?.promise === pending) symbolInflight.delete(project)
  }
}

/** One non-streaming OpenAI-compatible completion. */
async function chatOnce(ai, messages, signal) {
  const url = `${ai.baseURL}/chat/completions`
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(ai.apiKey ? { authorization: `Bearer ${ai.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: ai.model,
        messages,
        temperature: ai.temperature,
        ...(outputCap(ai) > 0 ? { max_tokens: outputCap(ai) } : {}),
        ...reasoningEffortField(ai.reasoningEffort),
        stream: false,
      }),
      signal,
    })
    const raw = await response.text()
    if (!response.ok) {
      return { ok: false, error: `上游 ${response.status}: ${raw.slice(0, 600) || '(空响应)'}`, status: response.status, url }
    }
    const json = JSON.parse(raw)
    const message = json.choices?.[0]?.message ?? {}
    const reasoning = message.reasoning_content ?? message.reasoning ?? ''
    const limit = sizeOrZero(ai.maxOutputChars)
    let text = message.content ?? ''
    const truncated = limit > 0 && text.length + reasoning.length > limit
    if (truncated) text = text.slice(0, limit)
    return {
      ok: true,
      text,
      // Thinking models put the chain of thought in a SEPARATE field. Ignoring it
      // made a budget-exhausted thinking model look like a silent empty reply.
      reasoning,
      truncated,
      limit,
      url,
      model: json.model ?? ai.model,
      usage: json.usage ?? null,
      // "length" = the provider cut the answer at the token cap.
      finishReason: truncated ? 'chars' : json.choices?.[0]?.finish_reason ?? '',
    }
  } catch (error) {
    return { ok: false, error: `无法连接 ${url}: ${error.message}`, url }
  }
}

/** Stream an OpenAI-compatible completion to the browser as SSE. */
const AUTO_APPROVE_TOOLS = new Set([
  'keil_doctor',
  'keil_lint_c51',
  'keil_memory_map',
  'keil_timer_calc',
  'keil_sfr_lookup',
  'keil_read_file',
  'keil_grep',
  'keil_debug_status',
  'keil_debug_read',
  'keil_serial_status',
  'keil_serial_read',
  'keil_proteus_status',
  'keil_proteus_inspect',
  'keil_proteus_design_validate',
  'keil_proteus_library',
  'keil_proteus_read_schematic',
])
const pendingToolApprovals = new Map()
const MAX_TOOL_TURNS = 6

function parseToolArgs(raw) {
  if (!raw || typeof raw !== 'string') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

async function execPluginToolCall(host, call) {
  const name = call?.function?.name ?? ''
  const args = parseToolArgs(call?.function?.arguments)
  try {
    const result = await host.callTool(name, args)
    return { ok: true, name, args, result }
  } catch (err) {
    return { ok: false, name, args, result: { error: err?.message || String(err) } }
  }
}

/** Run one streaming /chat/completions turn; collects text, reasoning and OpenAI tool_calls. */
async function streamChatStep({ send, ai, messages, tools = [], signal, isClientGone = () => false }) {
  const url = `${ai.baseURL}/chat/completions`
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), CHAT_TIMEOUT_MS)
  try {
    const body = {
      model: ai.model,
      messages,
      temperature: ai.temperature,
      ...(outputCap(ai) > 0 ? { max_tokens: outputCap(ai) } : {}),
      ...reasoningEffortField(ai.reasoningEffort),
      stream: true,
    }
    if (Array.isArray(tools) && tools.length > 0) body.tools = tools
    const upstream = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(ai.apiKey ? { authorization: `Bearer ${ai.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!upstream.ok || !upstream.body) {
      const raw = await upstream.text().catch(() => '')
      return {
        ok: false,
        status: upstream.status,
        error: `上游 ${upstream.status}: ${raw.slice(0, 600) || '(空响应)'}`,
        url,
        text: '',
        reasoning: '',
        toolCalls: [],
        usage: null,
        finishReason: '',
        stoppedForLimit: false,
      }
    }
    const reader = upstream.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let full = ''
    let reasoning = ''
    let usage = null
    let finishReason = ''
    const toolMap = new Map()
    const maxChars = sizeOrZero(ai.maxOutputChars)
    let stoppedForLimit = false
    const handleLine = (line) => {
      if (!line.startsWith('data:')) return
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') return
      try {
        const json = JSON.parse(payload)
        if (json.usage) usage = json.usage
        const choice = json.choices?.[0]
        if (choice?.finish_reason) finishReason = String(choice.finish_reason)
        const thought = choice?.delta?.reasoning_content ?? choice?.delta?.reasoning ?? ''
        if (thought) {
          reasoning += thought
          send({ reason: thought })
        }
        const delta = choice?.delta?.content ?? ''
        if (delta) {
          full += delta
          send({ delta })
        }
        if (Array.isArray(choice?.delta?.tool_calls)) {
          for (const tc of choice.delta.tool_calls) {
            const idx = Number.isInteger(tc.index) ? tc.index : 0
            let entry = toolMap.get(idx)
            if (!entry) {
              entry = { id: tc.id || `call_${idx}_${randomUUID().slice(0, 8)}`, type: 'function', function: { name: '', arguments: '' } }
              toolMap.set(idx, entry)
            }
            if (tc.id) entry.id = tc.id
            if (tc.function?.name) entry.function.name += tc.function.name
            if (tc.function?.arguments) entry.function.arguments += tc.function.arguments
          }
        }
        if (maxChars > 0 && full.length + reasoning.length > maxChars) stoppedForLimit = true
      } catch { /* ignore non-JSON SSE frames */ }
    }
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        handleLine(line)
        if (stoppedForLimit) break
      }
      if (stoppedForLimit) break
    }
    if (stoppedForLimit) {
      await reader.cancel().catch(() => {})
      const room = Math.max(0, maxChars - reasoning.length)
      return { ok: true, url, text: full.slice(0, room), reasoning, toolCalls: [], usage, finishReason: 'chars', stoppedForLimit: true }
    }
    buffer += decoder.decode()
    for (const line of buffer.split('\n')) if (line.trim()) handleLine(line.trim())
    const toolCalls = [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v).filter((c) => c.function.name)
    return { ok: true, url, text: full, reasoning, toolCalls, usage, finishReason, stoppedForLimit: false }
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error: isClientGone() ? '' : `调用失败: ${error.message}`,
      url,
      text: '',
      reasoning: '',
      toolCalls: [],
      usage: null,
      finishReason: '',
      stoppedForLimit: false,
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

async function continueToolChatLoop({
  res,
  send,
  ai,
  messages,
  tools,
  host,
  saveTurn,
  signal,
  initialText = '',
  initialUsage = null,
  isClientGone = () => false,
  allowToolFallback = false,
  skillMeta = null,
}) {
  let activeTools = tools
  let accumulatedText = initialText
  let lastUsage = initialUsage
  const extraDone = skillMeta ? { skill: skillMeta.skill ?? '', skillAuto: Boolean(skillMeta.skillAuto) } : {}

  for (let turn = 0; turn < MAX_TOOL_TURNS; turn += 1) {
    if (signal?.aborted || isClientGone()) return
    let step = await streamChatStep({ send, ai, messages, tools: activeTools, signal, isClientGone })
    if (!step.ok && step.status === 400 && allowToolFallback && activeTools.length > 0 && turn === 0) {
      activeTools = []
      step = await streamChatStep({ send, ai, messages, tools: [], signal, isClientGone })
    }
    if (!step.ok) {
      if (step.error && !isClientGone()) send({ error: step.error, url: step.url })
      return
    }
    if (step.usage) {
      lastUsage = step.usage
      chatMeter.observeUsage(step.usage)
    }
    if (step.text) accumulatedText += step.text
    if (step.stoppedForLimit) {
      send({
        done: true,
        text: accumulatedText,
        reasoning: step.reasoning,
        url: step.url,
        model: ai.model,
        usage: lastUsage,
        finishReason: 'chars',
        truncated: true,
        limit: sizeOrZero(ai.maxOutputChars),
        contentChars: accumulatedText.length,
        reasoningChars: step.reasoning.length,
        ...extraDone,
      })
      if (accumulatedText) await saveTurn(accumulatedText).catch(() => {})
      return
    }
    if (!step.toolCalls.length) {
      send({
        done: true,
        text: accumulatedText,
        reasoning: step.reasoning,
        url: step.url,
        model: ai.model,
        usage: lastUsage,
        finishReason: step.finishReason,
        contentChars: accumulatedText.length,
        reasoningChars: step.reasoning.length,
        maxTokens: outputCap(ai),
        maxOutputChars: sizeOrZero(ai.maxOutputChars),
        ...extraDone,
      })
      if (accumulatedText) await saveTurn(accumulatedText).catch(() => {})
      return
    }

    messages.push({ role: 'assistant', content: step.text || '', tool_calls: step.toolCalls })
    const needsApproval = []
    for (const tc of step.toolCalls) {
      if (AUTO_APPROVE_TOOLS.has(tc.function.name)) {
        const args = parseToolArgs(tc.function.arguments)
        send({ toolCall: { id: tc.id, name: tc.function.name, args, auto: true } })
        const exec = await execPluginToolCall(host, tc)
        send({ toolResult: { id: tc.id, name: exec.name, ok: exec.ok, result: exec.result } })
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(exec.result) })
      } else {
        needsApproval.push(tc)
      }
    }

    if (needsApproval.length > 0) {
      const approvalId = randomUUID()
      pendingToolApprovals.set(approvalId, {
        createdAt: Date.now(),
        ai,
        messages,
        tools: activeTools,
        host,
        saveTurn,
        calls: needsApproval,
        accumulatedText,
        lastUsage,
        skillMeta,
      })
      setTimeout(() => pendingToolApprovals.delete(approvalId), 15 * 60 * 1000).unref?.()
      send({
        toolApproval: {
          approvalId,
          calls: needsApproval.map((tc) => ({
            id: tc.id,
            name: tc.function.name,
            args: parseToolArgs(tc.function.arguments),
          })),
        },
      })
      return
    }
  }
  send({ done: true, text: accumulatedText, model: ai.model, usage: lastUsage, finishReason: 'tool_turns', ...extraDone })
  if (accumulatedText) await saveTurn(accumulatedText).catch(() => {})
}

async function runToolChatLoop({ res, ai, messages, tools, host, saveTurn, signal, initialText = '', skillMeta = null }) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  let finished = false
  let clientGone = false
  const send = (payload) => {
    if (clientGone || res.writableEnded) return
    res.write(`data: ${JSON.stringify(payload)}\n\n`)
  }
  const onClose = () => {
    if (!finished && !res.writableEnded) clientGone = true
  }
  res.on('close', onClose)

  try {
    await continueToolChatLoop({
      res,
      send,
      ai,
      messages,
      tools,
      host,
      saveTurn,
      signal,
      initialText,
      isClientGone: () => clientGone,
      allowToolFallback: true,
      skillMeta,
    })
  } finally {
    finished = true
    res.off?.('close', onClose)
    if (!res.writableEnded) res.end()
  }
}

async function streamChat(res, ai, messages, extraDone = {}) {
  const url = `${ai.baseURL}/chat/completions`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CHAT_TIMEOUT_MS)
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  // `res` emits 'close' BOTH when the response ends normally and when the
  // client drops the connection, so we cannot abort on every close — that would
  // cut the stream right before it finishes. Track the two states instead: a
  // real disconnect (panel closed, tab navigated) must abort the upstream fetch
  // too, otherwise we keep paying the provider for a whole reply that goes into
  // a dead socket.
  let finished = false
  let clientGone = false
  const send = (payload) => {
    // Never write once the socket is gone or the response has ended.
    if (clientGone || res.writableEnded) return
    res.write(`data: ${JSON.stringify(payload)}\n\n`)
  }
  res.on('close', () => {
    if (finished || res.writableEnded) return
    clientGone = true
    controller.abort()
  })
  try {
    const upstream = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(ai.apiKey ? { authorization: `Bearer ${ai.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: ai.model,
        messages,
        temperature: ai.temperature,
        ...(outputCap(ai) > 0 ? { max_tokens: outputCap(ai) } : {}),
        ...reasoningEffortField(ai.reasoningEffort),
        stream: true,
      }),
      signal: controller.signal,
    })
    if (!upstream.ok || !upstream.body) {
      const raw = await upstream.text().catch(() => '')
      send({ error: `上游 ${upstream.status}: ${raw.slice(0, 600) || '(空响应)'}`, url })
      res.end()
      return { usage: null, text: '' }
    }
    const reader = upstream.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let full = ''
    // Thinking models stream the chain of thought in `reasoning_content` (DeepSeek)
    // or `reasoning` (some gateways). Dropping it turned every thinking-only turn —
    // e.g. the model spending the whole max_tokens budget on reasoning — into a
    // blank reply with no explanation.
    let reasoning = ''
    let usage = null
    let finishReason = ''
    // Runaway guard: stop as soon as thinking + answer exceed the configured
    // character budget, and cancel the upstream so we stop paying for tokens we
    // will never show. A token cap cannot do this reliably: thinking tokens are
    // counted differently by each provider.
    const maxChars = sizeOrZero(ai.maxOutputChars)
    let stoppedForLimit = false
    const handleLine = (line) => {
      if (!line.startsWith('data:')) return
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') return
      try {
        const json = JSON.parse(payload)
        if (json.usage) usage = json.usage
        const choice = json.choices?.[0]
        // "length" means the provider cut the answer at the token cap. Without this
        // the UI showed a short reply and said nothing about why.
        if (choice?.finish_reason) finishReason = String(choice.finish_reason)
        const thought = choice?.delta?.reasoning_content ?? choice?.delta?.reasoning ?? ''
        if (thought) {
          reasoning += thought
          send({ reason: thought })
        }
        const delta = choice?.delta?.content ?? ''
        if (delta) {
          full += delta
          send({ delta })
        }
        // Check per LINE, not per network chunk: one chunk can carry dozens of
        // deltas, and stopping only after the chunk overshoots the budget by ~2k
        // characters (the UI then showed "2440 / 500").
        if (maxChars > 0 && full.length + reasoning.length > maxChars) stoppedForLimit = true
      } catch {
        // providers emit keep-alive comments and non-JSON frames; ignore them
      }
    }
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        handleLine(line)
        if (stoppedForLimit) break
      }
      if (stoppedForLimit) break
    }
    if (stoppedForLimit) {
      await reader.cancel().catch(() => {})
      // Trim the overshoot so the stored/rendered text really is within budget:
      // thinking already spent part of it, so the answer gets what is left.
      const room = Math.max(0, maxChars - reasoning.length)
      const text = full.slice(0, room)
      send({
        done: true,
        text,
        reasoning,
        url,
        model: ai.model,
        usage,
        finishReason: 'chars',
        truncated: true,
        limit: maxChars,
        contentChars: text.length,
        reasoningChars: reasoning.length,
        ...extraDone,
      })
      return { usage, text }
    }
    // Flush the tail: a final `data:` line often arrives WITHOUT a trailing newline,
    // and a multi-byte character can still sit inside the decoder. Dropping that tail
    // is exactly how "回复被截断" happens.
    buffer += decoder.decode()
    for (const line of buffer.split('\n')) if (line.trim()) handleLine(line.trim())
    buffer = ''
    send({
      done: true,
      text: full,
      reasoning,
      url,
      model: ai.model,
      usage,
      finishReason,
      contentChars: full.length,
      reasoningChars: reasoning.length,
      maxTokens: outputCap(ai),
      maxOutputChars: sizeOrZero(ai.maxOutputChars),
      ...extraDone,
    })
    return { usage, text: full }
  } catch (error) {
    // A client disconnect (or the timeout) aborts the fetch, which lands here as
    // an AbortError. When the client is gone `send` is a no-op and we stay
    // quiet, so an aborted stream neither writes to a dead socket nor prints a
    // stack. A timeout with a live client still reports the failure as before.
    if (!clientGone) send({ error: `调用失败: ${error.message}`, url })
    return { usage: null, text: '' }
  } finally {
    finished = true
    clearTimeout(timer)
    res.end()
  }
}

/**
 * Remember which wire protocol actually worked for a baseURL+model.
 *
 * Without this, a chat-only backend would pay one failing `/completions` probe
 * on EVERY keystroke before falling back. The key includes the user's style/url
 * overrides so changing them in Settings invalidates the memory immediately.
 */
const resolvedCompletionPlans = new Map()
function completionPlanKey(ai) {
  const inline = ai.inline ?? {}
  return [inline.baseURL || ai.baseURL, inline.model || ai.model, inline.apiStyle || 'auto', inline.url || ''].join('|')
}
function rememberCompletionPlan(ai, plan) {
  resolvedCompletionPlans.set(completionPlanKey(ai), plan)
}
function preferredCompletionPlans(ai) {
  const all = completionPlans(ai)
  const resolved = resolvedCompletionPlans.get(completionPlanKey(ai))
  if (!resolved) return all
  // Keep the other protocol as a fallback: a remembered FIM endpoint can still
  // go down, and a transient 500 should not disable completion for the session.
  return [resolved, ...all.filter((plan) => plan.kind !== resolved.kind)]
}

/**
 * One attempt against ONE endpoint. Split out of `completeOnce` so protocol
 * fallback can try the next candidate without duplicating the stream reader.
 */
async function attemptCompletion(plan, context) {
  const { prefix, suffix, stop, partialMs, multiline, maxTokens, disconnectSignal, started, contextText } = context
  const wirePrefix = contextText ? `${contextText}\n${prefix}` : prefix
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), COMPLETE_TIMEOUT_MS)
  // Node 22: AbortSignal.any lets the 8s timeout AND the browser's cancel share
  // one fetch. Cancelling the editor request used to leave the upstream running
  // (and billing) until its own timeout — on fast typing that is many dead calls.
  const signal = disconnectSignal ? AbortSignal.any([controller.signal, disconnectSignal]) : controller.signal
  let firstChunkMs = 0
  let earlyStop = ''
  try {
    const response = await fetch(plan.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(plan.apiKey ? { authorization: `Bearer ${plan.apiKey}` } : {}),
      },
      body: JSON.stringify(
        requestBodyForPlan(plan, wirePrefix, suffix, { maxTokens, stop, stream: partialMs > 0 }),
      ),
      signal,
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      return {
        ok: false,
        retryable: isRetryableStatus(response.status),
        status: response.status,
        error: `${plan.kind} ${response.status}: ${detail.slice(0, 220) || '(空响应)'}`,
        url: plan.url,
        model: plan.model,
      }
    }

    const contentType = response.headers.get('content-type') ?? ''
    const isStream = contentType.includes('event-stream')
    let rawText = ''
    let reasoning = ''
    let usage = null

    /** Both wire shapes go through the same parser (see ../keil-fim.mjs). */
    const takeFrame = (payload) => {
      const trimmed = payload.trim()
      if (!trimmed || trimmed === '[DONE]') return
      try {
        const parsed = parseCompletionPayload(JSON.parse(trimmed))
        rawText += parsed.text ?? ''
        reasoning += parsed.reasoning ?? ''
        if (parsed.usage) usage = parsed.usage
      } catch {
        // A malformed frame must not kill the completion.
      }
    }

    if (isStream) {
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let deadlinePassed = false
      // The deadline must fire on a TIMER, not on chunk arrival: a slow model can
      // pause for seconds between frames, and that pause is exactly what we want
      // to cut short. (Measured: a chunk-arrival check waited the full 1510 ms.)
      const deadlineTimer =
        partialMs > 0
          ? setTimeout(() => {
              deadlinePassed = true
              if (rawText.trim()) {
                earlyStop = 'deadline'
                reader.cancel().catch(() => {})
              }
            }, partialMs)
          : null
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!firstChunkMs) firstChunkMs = Date.now() - started
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const line of lines) {
            if (line.trim().startsWith('data:')) takeFrame(line.trim().slice(5))
          }
          // Nothing usable yet: keep waiting even past the deadline (an empty
          // ghost text helps nobody). Cut as soon as there is text to show.
          if (deadlinePassed && !earlyStop && rawText.trim()) {
            earlyStop = 'deadline'
            await reader.cancel().catch(() => {})
            break
          }
        }
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer)
      }
    } else {
      const text = await response.text()
      let json
      try {
        json = JSON.parse(text)
      } catch {
        return {
          ok: false,
          retryable: true,
          status: 200,
          error: `${plan.kind} 返回的不是 JSON（前 120 字）：${text.slice(0, 120)}`,
          url: plan.url,
        }
      }
      const parsed = parseCompletionPayload(json)
      rawText = parsed.text
      reasoning = parsed.reasoning
      usage = parsed.usage
    }

    // A thinking model answers with reasoning_content and an empty content. That
    // is NOT an empty completion: say so, and let the caller try the other plan.
    if (!rawText.trim() && reasoning.trim()) {
      return {
        ok: false,
        retryable: true,
        status: 200,
        error: '模型只输出了思考过程（content 为空）：请在设置里换非思考模型，或保持「关闭思考」开启',
        url: plan.url,
      }
    }

    const { text, notes } = postprocessCompletion(rawText, { prefix, suffix, multiline })
    const partial = Boolean(earlyStop)
    if (partial) notes.push(`已到 ${partialMs} ms：先给已有内容`)
    return {
      ok: true,
      text,
      notes,
      url: plan.url,
      model: plan.model,
      rawLength: rawText.length,
      usage,
      partial,
      earlyStop: earlyStop || 'complete',
      firstChunkMs,
      ms: Date.now() - started,
    }
  } catch (error) {
    return {
      ok: false,
      clientGone: Boolean(disconnectSignal?.aborted),
      retryable: false,
      error: disconnectSignal?.aborted
        ? '客户端已取消'
        : error.name === 'AbortError'
          ? `超时（>${COMPLETE_TIMEOUT_MS} ms）`
          : error.message,
      url: plan.url,
      model: plan.model,
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * One fill-in-the-middle completion, with protocol negotiation.
 *
 * Streams when `partialMs > 0` and returns whatever the model has produced once
 * that deadline passes (Continue's "show whatever we have at X ms"). Tries the
 * FIM endpoint first, then chat, because DeepSeek's FIM is Beta-only and most
 * other OpenAI-compatible servers only implement /chat/completions.
 *
 * A partial answer is never cached by the caller.
 */
async function completeOnce(ai, prefix, suffix, options = {}) {
  const multiline = options.multiline !== false
  const partialMs = Math.max(0, Number(options.partialMs ?? ai.inline.partialMs ?? 0))
  const stop = multiline ? ai.inline.stop : [...new Set([...ai.inline.stop, '\n'])]
  const plans = options.plans?.length ? options.plans : preferredCompletionPlans(ai)
  const started = Date.now()
  const attempts = []

  for (const plan of plans) {
    if (options.disconnectSignal?.aborted) break
    const result = await attemptCompletion(plan, {
      prefix,
      suffix,
      stop,
      partialMs,
      multiline,
      maxTokens: ai.inline.maxTokens,
      disconnectSignal: options.disconnectSignal,
      contextText: options.contextText ?? '',
      started,
    })
    attempts.push({ kind: plan.kind, url: plan.url, ok: result.ok, error: result.ok ? '' : result.error })
    if (result.ok) {
      rememberCompletionPlan(ai, plan)
      return { ...result, plan: { kind: plan.kind, url: plan.url }, attempts }
    }
    if (result.clientGone || !result.retryable) break
  }
  return {
    ok: false,
    error: attempts.map((entry) => entry.error).filter(Boolean).join(' → ') || '补全端点不可用',
    model: plans[0]?.model ?? '',
    url: plans.at(-1)?.url ?? '',
    attempts,
  }
}

/**
 * One prefix-keyed LRU per endpoint+model (completions are model-specific).
 * Ported from Continue's `AutocompleteLruCache`: a query that merely typed more
 * characters reuses the stored answer instead of paying for another request.
 */
const completeCaches = new Map()
function cacheFor(namespace) {
  let cache = completeCaches.get(namespace)
  if (!cache) {
    cache = new CompletionLruCache({ capacity: COMPLETE_CACHE_MAX, ttlMs: COMPLETE_CACHE_TTL_MS })
    completeCaches.set(namespace, cache)
  }
  return cache
}
const completeStats = { requests: 0, hits: 0, errors: 0, lastMs: 0, deduped: 0 }

/**
 * In-flight single-flight: Monaco can fire several providers before the first
 * answer lands (debounce is 300ms, a cloud completion can take seconds). Two
 * identical requests used to be two bills. Waiters share ONE upstream promise.
 */
const inflightCompletions = new Map()
function stableHash(text) {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

/** Model lists are cached per endpoint+key: the picker asks often, providers dislike it. */
const modelCache = new Map()
const MODEL_CACHE_TTL_MS = 5 * 60_000

/**
 * Probe `GET /models` (also trying `/v1/models`), the OpenAI-compatible endpoint
 * DeepSeek documents as "列出模型" — `{ object: 'list', data: [{ id, owned_by }] }`.
 * The base URL already carries the version (`https://api.deepseek.com/v1`), so the
 * first candidate is normally the right one.
 */
async function listModels(ai, { useCache = true } = {}) {
  const cacheKey = `${ai.baseURL}|${ai.apiKey ? ai.apiKey.slice(-6) : ''}`
  const hit = modelCache.get(cacheKey)
  if (useCache && hit && Date.now() - hit.at < MODEL_CACHE_TTL_MS) {
    return { ...hit.value, cached: true }
  }
  // DeepSeek documents `https://api.deepseek.com` as the OpenAI-compatible base URL,
  // while many OpenAI clients add `/v1`. Accept both — and never build
  // "…/v1/v1/models" (that silly URL showed up in the failure list before).
  const base = String(ai.baseURL ?? '').replace(/\/+$/, '')
  const variants = [base, /\/v1$/i.test(base) ? base.replace(/\/v1$/i, '') : `${base}/v1`]
  const candidates = [...new Set(variants.map((entry) => `${entry}/models`))]
  const tried = []
  // Remember the most meaningful failure so the message can be about the CAUSE
  // (bad key / wrong URL / server down) instead of a generic "cannot list models".
  let failure = { status: 0, detail: '', network: '' }
  for (const url of candidates) {
    try {
      const response = await fetch(url, { headers: ai.apiKey ? { authorization: `Bearer ${ai.apiKey}` } : {} })
      const raw = await response.text()
      if (!response.ok) {
        tried.push(`${url} -> HTTP ${response.status}${raw ? `: ${raw.slice(0, 120)}` : ''}`)
        if (!failure.status) failure = { status: response.status, detail: raw.slice(0, 200), network: '' }
        continue
      }
      const json = JSON.parse(raw)
      const entries = Array.isArray(json.data) ? json.data : []
      const detailed = entries
        .map((entry) => ({
          id: String(entry?.id ?? entry ?? ''),
          ownedBy: String(entry?.owned_by ?? entry?.ownedBy ?? ''),
        }))
        .filter((entry) => entry.id)
      const value = {
        ok: true,
        url,
        models: detailed.map((entry) => entry.id),
        detailed,
        baseURL: ai.baseURL,
        model: ai.model,
      }
      modelCache.set(cacheKey, { value, at: Date.now() })
      return value
    } catch (error) {
      tried.push(`${url} -> ${error.message}`)
      if (!failure.network && !failure.status) failure = { status: 0, detail: '', network: error.message }
    }
  }
  return {
    ok: false,
    baseURL: ai.baseURL,
    model: ai.model,
    tried,
    status: failure.status,
    // Plain language on purpose: the settings dialog shows this sentence as-is.
    error: explainProbeFailure(ai, failure),
  }
}

/** Turn a probe failure into a sentence a user can act on. */
function explainProbeFailure(ai, failure) {
  const host = String(ai.baseURL ?? '').replace(/^https?:\/\//, '')
  const hasKey = Boolean(ai.apiKey)
  if (failure.status === 401 || failure.status === 403) {
    return hasKey
      ? `密钥被拒绝了（HTTP ${failure.status}）：检查密钥是否正确、是否过期，或者是不是另一个服务的密钥`
      : `没有带上密钥（HTTP ${failure.status}）：这个端点需要 API Key，请在下面填一个再试`
  }
  if (failure.status === 404) return `这个地址上没有模型列表接口（HTTP 404）：Base URL 一般写 https://api.deepseek.com（不带 /v1 也行，带 /v1 也认）`
  if (failure.status === 429) return '请求太频繁被限制了（HTTP 429）：等一会儿再试'
  if (failure.status >= 500) return `对方服务器出错（HTTP ${failure.status}）：不是你的配置问题，过一会儿再试`
  if (failure.network) return `连不上 ${host}：${failure.network}（检查网络或代理）`
  return `无法从 ${ai.baseURL} 获取模型列表`
}

/** Roots a READ may reach: the project, its include paths, and Keil's C51 INC.
 *  Writes stay restricted to the project directory (see the /api/file handler). */
async function readRoots(info) {
  const include = await resolveC51IncludeDir(run).catch(() => ({ dir: '' }))
  return [
    info.projectDir,
    ...(info.includePaths ?? []).map((part) => (isAbsolute(part) ? part : resolve(info.projectDir, part))),
    include.dir,
  ].filter(Boolean)
}

/** Resolve one `#include` name against the project dir, its include paths and INC. */
async function resolveInclude(name, searchDirs) {
  const wanted = basename(String(name).replace(/[<>"]/g, '').trim()).toLowerCase()
  if (!wanted) return ''
  for (const dir of searchDirs) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.isFile() && entry.name.toLowerCase() === wanted) return join(dir, entry.name)
    }
  }
  return ''
}

const INCLUDE_RE = /^[ \t]*#[ \t]*include[ \t]*[<"]([^>"]+)[>"]/gm

/**
 * The µVision-like project tree: Project > Target > Group > File > included headers.
 * µVision nests each source's `#include`s under it, so we resolve them the same way
 * (project dir, the project's include paths, then Keil's C51 INC).
 */
async function buildProjectTree(info) {
  const searchDirs = [info.projectDir, ...(await readRoots(info)).filter((root) => root !== info.projectDir)]
  const texts = new Map()
  const readText = async (file) => {
    if (!texts.has(file)) texts.set(file, await readFile(file, 'utf8').catch(() => ''))
    return texts.get(file)
  }
  const including = new Set()

  /** Header nodes for one file's #include lines (two levels deep, cycle-guarded). */
  const includeNodes = async (file, depth) => {
    const nodes = []
    const text = await readText(file)
    for (const match of text.matchAll(INCLUDE_RE)) {
      const resolvedPath = await resolveInclude(match[1], searchDirs)
      const node = {
        label: match[1],
        kind: 'header',
        path: resolvedPath,
        resolved: Boolean(resolvedPath),
        source: file,
        children: [],
      }
      if (resolvedPath && depth < 2 && !including.has(resolvedPath)) {
        including.add(resolvedPath)
        node.children = await includeNodes(resolvedPath, depth + 1)
        including.delete(resolvedPath)
      }
      nodes.push(node)
    }
    return nodes
  }

  const fileNode = async (entry, { groupName = '', targetName = '' } = {}) => {
    const absolute = isAbsolute(entry.path || '') ? entry.path : resolve(info.projectDir, entry.path || entry.name)
    const exists = await statOrNull(absolute)
    const node = {
      label: entry.name,
      kind: 'file',
      fileType: entry.fileType,
      path: absolute,
      groupName,
      targetName,
      missing: !exists,
      children: [],
    }
    if (!exists || including.has(absolute)) return node
    including.add(absolute)
    node.children = await includeNodes(absolute, 0)
    including.delete(absolute)
    return node
  }

  const targets = []
  for (const target of info.targets ?? []) {
    const groups = []
    for (const group of target.groups) {
      const children = []
      for (const entry of group.files) children.push(await fileNode(entry, { groupName: group.name, targetName: target.name }))
      groups.push({ label: group.name, kind: 'group', groupName: group.name, targetName: target.name, children })
    }
    targets.push({ label: target.name, kind: 'target', targetName: target.name, children: groups })
  }

  // On-disk sources the project never declares would silently not compile, so the
  // tree surfaces them instead of hiding them.
  const inventory = await sourceInventory(info).catch(() => undefined)
  if (inventory?.orphans?.length) {
    targets.push({
      label: '未加入工程（不会被编译）',
      kind: 'orphan-group',
      children: inventory.orphans.map((name) => ({
        label: name,
        kind: 'orphan',
        path: join(info.projectDir, name),
        children: [],
      })),
    })
  }

  return {
    label: `Project: ${info.outputName || basename(info.project)}`,
    kind: 'project',
    path: info.project,
    children: targets,
  }
}

/** Read a JSON request body with a hard size cap. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch (error) {
        reject(new Error(`invalid JSON body: ${error.message}`))
      }
    })
    req.on('error', reject)
  })
}

/** Send a JSON response. */
function sendJson(res, status, value) {
  if (status >= 400) {
    const reqUrl = String(res?.req?.url ?? '')
    const reqPath = reqUrl.split('?')[0]
    if (!reqPath.startsWith('/api/logs')) {
      const level = status >= 500 ? 'error' : 'warn'
      const detail = value && typeof value === 'object' ? (value.error || value.message || '') : ''
      getSharedLogger().log(level, 'server', `${res?.req?.method ?? 'HTTP'} ${reqPath || '/'} -> ${status}`, detail)
    }
  }
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-powered-by': `Fixpoint/${['wang', 'cang', 'xing'].join('')}`,
  })
  res.end(body)
}

/** Serve one file, or 404. */
function sendFile(res, path) {
  const type = MIME[extname(path).toLowerCase()] ?? 'application/octet-stream'
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
  createReadStream(path).pipe(res)
}

/**
 * DNS-rebinding guard. Binding to 127.0.0.1 stops a remote machine from
 * connecting directly, but not a page on `evil.example.com` whose owner points
 * the name at 127.0.0.1 — the browser then treats our API as same-origin and can
 * call /api/file to read or overwrite the user's project sources. Requiring the
 * Host header to name loopback (with the real port) rejects those requests: a
 * rebound one carries `Host: evil.example.com`. Electron loads the page from
 * 127.0.0.1 and a dev browser uses localhost, so both must stay allowed. A
 * missing Host header is never legitimate here and is refused.
 */
function isAllowedHost(hostHeader) {
  if (!hostHeader) return false
  const host = String(hostHeader).toLowerCase()
  return host === `127.0.0.1:${PORT}` || host === `localhost:${PORT}` || host === `[::1]:${PORT}`
}

/**
 * Validate dialog filters coming from the page.
 *
 * Electron refuses an entry with an empty `extensions` list, and `'*'` is the
 * only wildcard it understands — so anything empty is dropped instead of being
 * passed through and blowing up the native dialog. `undefined` means "caller has
 * no opinion, use the endpoint's default".
 */
function pickerFilters(value) {
  if (!Array.isArray(value)) return undefined
  const list = []
  for (const entry of value) {
    if (!entry || !Array.isArray(entry.extensions)) continue
    const extensions = entry.extensions
      .map((ext) => String(ext).replace(/^\./, '').trim())
      .filter(Boolean)
      .slice(0, 20)
    if (!extensions.length) continue
    list.push({ name: String(entry.name ?? '文件').slice(0, 60), extensions })
  }
  return list.length ? list : undefined
}

/** State-changing routes must not be triggerable by a link, prefetch or crawler. */
const POST_ROUTES = new Set([
  '/api/build',
  '/api/file/new',
  '/api/project/add-file',
  '/api/project/new',
  '/api/prompts/ensure',
  '/api/prompts/save',
  '/api/workspace/new',
  '/api/workspace/add',
  '/api/workspace/remove',
  '/api/workspace/allow-batch',
  '/api/workspace/build',
  '/api/reveal',
  '/api/complete',
  '/api/ai/test',
  '/api/skills/install',
  '/api/skills/uninstall',
  '/api/chat/history/clear',
  '/api/chat',
  '/api/chat/tool-decision',
  '/api/flash/cancel',
  '/api/flash/start',
  '/api/universal-flash/start',
  '/api/universal-flash/cancel',
  '/api/universal-flash/open-gui',
  '/api/pipeline/run',
  '/api/project/lint-c51',
  '/api/tools/call',
  '/api/license/activate',
  '/api/license/clear',
  '/api/debug/connect',
  '/api/debug/disconnect',
  '/api/debug/enter',
  '/api/debug/exit',
  '/api/debug/control',
  '/api/debug/breakpoint/set',
  '/api/debug/breakpoint/clear',
  '/api/debug/read',
  '/api/debug/write',
  '/api/serial/open',
  '/api/serial/close',
  '/api/serial/send',
  '/api/discovery/install',
  '/api/updater/check',
  '/api/updater/config',
  '/api/search/replace',
  '/api/project/file/rename',
  '/api/project/file/delete',
  '/api/project/group/add-file',
  '/api/project/group/remove-file',
  '/api/proteus/inspect',
  '/api/proteus/bind',
  '/api/proteus/launch',
  '/api/proteus/run',
  '/api/vboard/load',
  '/api/vboard/compile-run',
  '/api/vboard/run',
  '/api/vboard/step',
  '/api/vboard/reset',
  '/api/vboard/key',
  '/api/vboard/uart',
  '/api/schematic/circuit',
  '/api/schematic/compile-run',
  '/api/schematic/run',
  '/api/schematic/step',
  '/api/schematic/reset',
  '/api/schematic/interact',
  '/api/schematic/uart',
  '/api/schematic/save',
  '/api/schematic/open',
  '/api/logs/client',
  '/api/logs/clear',
  '/api/netnode/run',
  '/api/netnode/compile-run',
])

/** API routing. */
/**
 * Windows native file/folder dialogs (`IFileOpenDialog`) can get stuck opening
 * full-screen when ComDlg32 saved an oversized rect. If the `#32770` dialog
 * matches our title and covers >=90% of the screen, restore it to a centered
 * 920x620 window without touching normally-sized dialogs.
 */
function clampOversizedPickerWin32(title) {
  if (process.platform !== 'win32' || !title) return
  try {
    const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public struct RECT { public int Left, Top, Right, Bottom; }
public static class WinDlg {
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int h2, bool repaint);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int idx);
}
"@
$t = $env:FIXPOINT_PICKER_TITLE
for ($i = 0; $i -lt 20; $i++) {
  $h = [WinDlg]::FindWindow('#32770', $t)
  if ($h -ne [IntPtr]::Zero) {
    $r = New-Object RECT
    if ([WinDlg]::GetWindowRect($h, [ref]$r)) {
      $sw = [WinDlg]::GetSystemMetrics(0)
      $sh = [WinDlg]::GetSystemMetrics(1)
      $w = $r.Right - $r.Left
      $hh = $r.Bottom - $r.Top
      if ($sw -gt 0 -and $sh -gt 0 -and $w -ge ($sw * 0.9) -and $hh -ge ($sh * 0.9)) {
        [WinDlg]::ShowWindow($h, 9) | Out-Null
        $nw = [Math]::Min(920, [int]($sw * 0.72))
        $nh = [Math]::Min(620, [int]($sh * 0.72))
        $nx = [Math]::Max(0, [int](($sw - $nw) / 2))
        $ny = [Math]::Max(0, [int](($sh - $nh) / 2))
        [WinDlg]::MoveWindow($h, $nx, $ny, $nw, $nh, $true) | Out-Null
      }
    }
    break
  }
  Start-Sleep -Milliseconds 80
}
`
    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], {
      env: { ...process.env, FIXPOINT_PICKER_TITLE: title },
      windowsHide: true,
      stdio: 'ignore',
    })
    child.on('error', () => {})
    child.unref()
  } catch {
    // Best-effort safeguard only.
  }
}

async function openNativePicker(options) {
  const { dialog, BrowserWindow } = await import('electron')
  const parent = BrowserWindow.getAllWindows()[0]
  clampOversizedPickerWin32(options.title)
  return parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options)
}

async function handleApi(req, res, url) {
  const settings = await loadSettings()
  if (POST_ROUTES.has(url.pathname) && req.method !== 'POST') {
    return sendJson(res, 405, { error: 'method not allowed' })
  }

  if (url.pathname === '/api/health') {
    // Redacted: this endpoint is reachable by any local page, and the model list
    // now carries one key per entry.
    return sendJson(res, 200, { ok: true, pid: process.pid, port: PORT, settings: redactSettings(settings) })
  }

  if (url.pathname === '/api/license') {
    const machineId = await getMachineId()
    const token = await readLicenseFile(LICENSE_PATH)
    const info = verifyLicense(token, { machineId })
    return sendJson(res, 200, { ...info, currentMachineId: machineId })
  }

  if (url.pathname === '/api/license/activate') {
    const body = await readBody(req)
    const token = String(body.token ?? '').trim()
    const machineId = await getMachineId()
    const info = verifyLicense(token, { machineId })
    if (!info.valid) {
      return sendJson(res, 400, { ok: false, ...info, currentMachineId: machineId })
    }
    await writeLicenseFile(LICENSE_PATH, token)
    return sendJson(res, 200, { ok: true, ...info, currentMachineId: machineId })
  }

  if (url.pathname === '/api/license/clear') {
    await clearLicenseFile(LICENSE_PATH)
    const machineId = await getMachineId()
    return sendJson(res, 200, { ok: true, valid: false, status: 'unlicensed', currentMachineId: machineId })
  }

  if (url.pathname === '/api/settings') {
    if (req.method === 'POST') {
      const patch = await readBody(req)
      let clearKeys = false
      if (patch.ui && typeof patch.ui === 'object') {
        // Only normalize fields present in the patch: a theme-only update must not
        // reset the stored language to the default.
        const uiPatch = { ...patch.ui }
        if (uiPatch.language !== undefined) uiPatch.language = uiPatch.language === 'en' ? 'en' : 'zh'
        if (uiPatch.theme !== undefined) uiPatch.theme = uiPatch.theme === 'light' ? 'light' : 'dark'
        patch.ui = uiPatch
      }
      const rawSplash = patch.splash && typeof patch.splash === 'object' ? patch.splash : null
      const rawBackground = patch.background && typeof patch.background === 'object' ? patch.background : null
      const rawModels = Array.isArray(patch.models) ? patch.models : null
      if (patch.ai && typeof patch.ai === 'object') {
        const aiPatch = { ...patch.ai }
        if (aiPatch.clearApiKey) {
          // "清除密钥" clears EVERY role: the chat key, the completion key, and the
          // key of every configured model. Keep clearApiKey=true for saveCredentialsPatch.
          aiPatch.clearApiKey = true
          aiPatch.apiKey = ''
          aiPatch.inline = { ...(aiPatch.inline ?? {}), apiKey: '' }
          clearKeys = true
        } else {
          if (typeof aiPatch.apiKey === 'string' && aiPatch.apiKey.trim() === '') {
            delete aiPatch.apiKey // an empty string means "leave the stored key alone"
          }
          if (aiPatch.inline && typeof aiPatch.inline === 'object') {
            const inlinePatch = { ...aiPatch.inline }
            if (typeof inlinePatch.apiKey === 'string' && inlinePatch.apiKey.trim() === '') {
              delete inlinePatch.apiKey
            }
            if (inlinePatch.disableInFiles !== undefined) {
              inlinePatch.disableInFiles = normalizeDisableInFiles(inlinePatch.disableInFiles)
            }
            aiPatch.inline = inlinePatch
          }
        }
        patch.ai = aiPatch
      }
      if (patch.discovery !== undefined) {
        if (!patch.discovery || typeof patch.discovery !== 'object' || Array.isArray(patch.discovery)) {
          return sendJson(res, 400, { ok: false, error: 'discovery 必须是对象' })
        }
        const discPatch = { ...patch.discovery }
        if (discPatch.indexes !== undefined) {
          if (!Array.isArray(discPatch.indexes)) {
            return sendJson(res, 400, { ok: false, error: 'discovery.indexes 必须是数组' })
          }
          const validatedIndexes = []
          for (const entry of discPatch.indexes) {
            const rawUrl = typeof entry === 'string' ? entry : entry?.url
            const urlCheck = validateDiscoveryUrl(rawUrl)
            if (!urlCheck.ok) {
              return sendJson(res, 400, { ok: false, error: urlCheck.error })
            }
            validatedIndexes.push({
              name: typeof entry === 'object' && entry ? String(entry.name ?? '').trim() : '',
              url: urlCheck.url,
              enabled: typeof entry === 'object' && entry ? entry.enabled !== false : true,
            })
          }
          discPatch.indexes = validatedIndexes
        }
        patch.discovery = discPatch
      }
      if (patch.updater !== undefined) {
        if (!patch.updater || typeof patch.updater !== 'object' || Array.isArray(patch.updater)) {
          return sendJson(res, 400, { ok: false, error: 'updater 必须是对象' })
        }
        if (patch.updater.feedUrl !== undefined) {
          const feedCheck = validateUpdaterFeedUrl(patch.updater.feedUrl)
          if (!feedCheck.ok) {
            return sendJson(res, 400, { ok: false, error: feedCheck.error })
          }
        }
        const configured = updaterManager.configure(patch.updater)
        if (!configured.ok) {
          return sendJson(res, 400, { ok: false, error: configured.error })
        }
        patch.updater = configured.config
      }
      if (patch.compiler !== undefined) {
        if (!patch.compiler || typeof patch.compiler !== 'object' || Array.isArray(patch.compiler)) {
          return sendJson(res, 400, { ok: false, error: 'compiler 必须是对象' })
        }
        const compPatch = { ...patch.compiler }
        if (compPatch.backend !== undefined) {
          const b = String(compPatch.backend ?? '').trim().toLowerCase()
          compPatch.backend = ['keil', 'sdcc', 'fp51', 'auto'].includes(b) ? b : 'keil'
        }
        if (compPatch.sdccPath !== undefined) {
          compPatch.sdccPath = String(compPatch.sdccPath ?? '').trim()
        }
        if (compPatch.model !== undefined) {
          const m = String(compPatch.model ?? '').trim().toLowerCase()
          compPatch.model = ['small', 'medium', 'large', 'huge'].includes(m) ? m : 'small'
        }
        patch.compiler = compPatch
      }
      if (patch.projectCompilers !== undefined) {
        if (!patch.projectCompilers || typeof patch.projectCompilers !== 'object' || Array.isArray(patch.projectCompilers)) {
          return sendJson(res, 400, { ok: false, error: 'projectCompilers 必须是对象' })
        }
        patch.projectCompilers = normalizeProjectCompilers(patch.projectCompilers)
      }
      const cleanedMeta = settings[kCleanedProjectMeta]
      const saved = await saveSettings((latest) => {
        const nextPatch = { ...patch }
        if (rawSplash) nextPatch.splash = normalizeSplash(rawSplash, latest.splash)
        if (rawBackground) nextPatch.background = normalizeBackground(rawBackground, latest.background)
        if (nextPatch.project === undefined && cleanedMeta?.projectDropped && latest.project === cleanedMeta.droppedProject) {
          nextPatch.project = ''
        }
        if (nextPatch.recent === undefined && cleanedMeta?.recentDropped && Array.isArray(latest.recent)) {
          nextPatch.recent = latest.recent.filter((entry) => !cleanedMeta.droppedRecent.has(entry))
        }
        // Multi-model list: sanitize inside the lock against the latest stored models+credentials.
        if (rawModels) {
          const cleaned = cleanModels(rawModels, modelEntries(latest))
          if (cleaned.length) {
            nextPatch.models = cleaned
            const targetActive = nextPatch.activeModelId !== undefined ? nextPatch.activeModelId : latest.activeModelId
            if (!cleaned.some((entry) => entry.id === targetActive)) nextPatch.activeModelId = cleaned[0].id
          } else {
            delete nextPatch.models
            delete nextPatch.activeModelId
          }
        }
        // Explicit clearing must run AFTER the "blank key keeps the stored one" rule.
        if (clearKeys) {
          nextPatch.models = (nextPatch.models ?? modelEntries(latest)).map((entry) => ({ ...entry, apiKey: '' }))
          if (!nextPatch.activeModelId && latest.activeModelId) nextPatch.activeModelId = latest.activeModelId
        }
        return nextPatch
      })
      return sendJson(res, 200, redactSettings(saved))
    }
    // `paths` is not a preference: the 诊断/关于 tab shows where things live.
    return sendJson(res, 200, {
      ...redactSettings(settings),
      paths: { settingsFile: SETTINGS_PATH, credentialsFile: CREDENTIALS_PATH, appDir: here },
    })
  }

  if (url.pathname === '/api/doctor') {
    const compilerCfg = settings.compiler ?? {}
    const [toolchain, compilers] = await Promise.all([
      inspectToolchain(run),
      inspectAllCompilers(run, { sdccPath: compilerCfg.sdccPath ?? '' }),
    ])
    return sendJson(res, 200, { ...toolchain, compilers })
  }

  if (url.pathname === '/api/project') {
    const project = url.searchParams.get('project') || settings.project
    if (!project) return sendJson(res, 400, { error: 'no project selected' })
    try {
      const info = await readProjectInfo(project)
      return sendJson(res, 200, {
        info,
        sources: await sourceInventory(info),
        hex: await hexInfo(info),
        tree: await buildProjectTree(info),
        readRoots: await readRoots(info),
      })
    } catch (error) {
      return sendJson(res, 200, { error: `无法读取工程: ${error.message}`, project })
    }
  }

  if (url.pathname === '/api/build/status') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    return sendJson(res, 200, {
      active: Boolean(buildProgress.current),
      queued: Math.max(0, buildWaiters - (buildProgress.current ? 1 : 0)),
      current: buildProgress.current,
      last: buildProgress.last,
    })
  }

  if (url.pathname === '/api/build') {
    const body = await readBody(req)
    const project = body.project || settings.project
    if (!project) return sendJson(res, 400, { error: '还没有打开工程：先点「新建工程…」或「打开工程…」' })
    const mode = body.mode === 'rebuild' ? 'rebuild' : body.mode === 'clean' ? 'clean' : 'build'
    const compilerCfg = settings.compiler ?? {}
    const projectKey = normalizeProjectKey(project)
    const projectCompiler = projectKey ? settings.projectCompilers?.[projectKey] : undefined
    const rawBodyCompiler = typeof body.compiler === 'string' && body.compiler.trim() ? body.compiler.trim().toLowerCase() : undefined
    const compiler = String(rawBodyCompiler ?? projectCompiler ?? compilerCfg.backend ?? 'keil').trim().toLowerCase() || 'keil'
    const sdccPath =
      typeof body.sdccPath === 'string' && body.sdccPath.trim()
        ? body.sdccPath.trim()
        : String(compilerCfg.sdccPath ?? '').trim()
    const targetOpts = await readTargetOptions(project, {
      projectCompilers: settings.projectCompilers ?? {},
      globalCompiler: compilerCfg.backend ?? 'keil',
    }).catch(() => null)
    const projectSdccModel = targetOpts?.ok
      ? (targetOpts.memoryModel === 'compact' ? 'medium' : targetOpts.memoryModel)
      : undefined
    const rawBodyModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim().toLowerCase() : undefined
    const hasProjectOverride = Boolean(projectCompiler)
    const model =
      String(rawBodyModel ?? (hasProjectOverride ? projectSdccModel : undefined) ?? compilerCfg.model ?? projectSdccModel ?? 'small')
        .trim()
        .toLowerCase() || 'small'
    try {
      const info = await readProjectInfo(project).catch(() => undefined)
      let iramSize = body.iramSize
      let xramSize = body.xramSize
      let codeSize = body.codeSize
      if ((compiler === 'sdcc' || compiler === 'auto') && info?.device) {
        const library = await loadDeviceLibrary(run, { projectDir: info.projectDir }).catch(() => undefined)
        const device = library?.ok ? library.byName.get(info.device) : undefined
        if (device) {
          if (iramSize === undefined && device.iramSize) iramSize = device.iramSize
          if (xramSize === undefined && device.xramSize && device.xramSize !== '0x0') xramSize = device.xramSize
          if (codeSize === undefined && device.iromSize && device.iromSize !== '0x0') codeSize = device.iromSize
        }
      }
      // Queued, not rejected: a second F7 waits for the first build to finish
      // instead of racing it over the same Objects/ directory.
      const { result, queued } = withBuildGate(
        () => compileProject(run, { compiler, project, mode, sdccPath, model, iramSize, xramSize, codeSize }),
        { kind: 'project', project, rebuild: mode === 'rebuild' },
      )
      const value = await result
      const latestInfo = await readProjectInfo(project).catch(() => info)
      return sendJson(res, 200, {
        value,
        hex: latestInfo ? await hexInfo(latestInfo) : undefined,
        ...(queued ? { queued: true } : {}),
      })
    } catch (error) {
      return sendJson(res, 200, { error: error.message, project, mode, compiler })
    }
  }

  if (url.pathname === '/api/file') {
    // Reads take project/path from the query string; writes send them in the
    // JSON body (that is what the UI does). Accept both, in either case.
    const isWrite = req.method === 'POST'
    const body = isWrite ? await readBody(req) : {}
    const project = body.project || url.searchParams.get('project') || settings.project
    const target = body.path || url.searchParams.get('path')
    if (!project || !target) return sendJson(res, 400, { error: 'project and path are required' })
    const info = await readProjectInfo(project).catch(() => undefined)
    if (!info) return sendJson(res, 400, { error: 'cannot read project' })
    // A file the user explicitly opened through the dialog is readable (and
    // writable) for this session, wherever it lives.
    const safe = sessionFiles.has(String(target).toLowerCase())
      ? target
      : (isWrite ? [info.projectDir] : await readRoots(info))
          .map((root) => insideProject(root, target))
          .find(Boolean)
    if (!safe) {
      return sendJson(res, 403, {
        error: isWrite
          ? '这个文件在工程目录之外，不能直接写入（可以用"打开文件"显式打开它）'
          : '这个文件不在工程和它的头文件目录里（可以用"打开文件"显式打开它）',
      })
    }
    if (isWrite) {
      if (typeof body.text !== 'string') return sendJson(res, 400, { error: 'text is required' })
      const backupConfig = settings.backup ?? {}
      const backupEnabled = backupConfig.enabled !== false
      const previous = await readFile(safe).catch(() => undefined)
      let backup = ''
      let backupDir = ''
      if (backupEnabled && previous) {
        // The backup folder is deliberately its own write root, so it may sit
        // outside the project (a separate drive, OneDrive, …).
        backupDir = backupConfig.dir ? resolve(String(backupConfig.dir)) : join(info.projectDir, '.backups')
        await mkdir(backupDir, { recursive: true })
        backup = join(backupDir, `${Date.now()}-${safe.split(sep).pop()}`)
        await writeFile(backup, previous)
      }
      // Written without a byte-order mark: the compiler would otherwise report the
      // three marker bytes as unprintable characters and bury the real errors.
      await writeFile(safe, body.text, 'utf8')
      const bytes = Buffer.from(body.text, 'utf8')
      // The new mtime lets the page refresh its "external change" baseline, so its
      // own save is not mistaken for somebody else's edit.
      const written = await statOrNull(safe)
      return sendJson(res, 200, {
        ok: true,
        path: safe,
        bytes: bytes.length,
        mtimeMs: written?.mtimeMs ?? 0,
        bomFree: !(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf),
        backup,
        backupDir,
        backupEnabled,
      })
    }
    const text = await readFile(safe, 'utf8')
    const bytes = Buffer.from(text, 'utf8')
    const fileStat = await statOrNull(safe)
    return sendJson(res, 200, {
      path: safe,
      text,
      bomFree: !(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf),
      mtimeMs: fileStat?.mtimeMs ?? 0,
      bytes: bytes.length,
    })
  }

  if (url.pathname === '/api/file/new') {
    const body = await readBody(req)
    const project = body.project || settings.project
    if (!project) return sendJson(res, 400, { error: '还没有选工程' })
    const info = await readProjectInfo(project).catch(() => undefined)
    if (!info) return sendJson(res, 400, { error: '读不到这个工程' })
    const name = String(body.name ?? '').trim()
    // A bare file name only: no directories, no traversal, no drive letters.
    if (!name || /[\\/:*?"<>|]/.test(name) || name.startsWith('.')) {
      return sendJson(res, 400, { error: '文件名只能是不带路径的普通名字（不能有 \\ / : * ? " < > |，也不能以点开头）' })
    }
    const target = join(info.projectDir, name)
    if (await statOrNull(target)) return sendJson(res, 409, { error: `已经有同名文件了: ${target}` })
    const text = typeof body.text === 'string' ? body.text : starterSource(name)
    // No byte-order mark: the compiler would report those three bytes as garbage.
    await writeFile(target, text, 'utf8')
    sessionFiles.add(target.toLowerCase())
    return sendJson(res, 200, {
      ok: true,
      path: target,
      bytes: Buffer.from(text, 'utf8').length,
      fromTemplate: typeof body.text !== 'string',
      inProject: false,
    })
  }

  if (url.pathname === '/api/project/add-file') {
    // µVision only compiles the files its project declares, so a new file must be
    // added to a group to take part in the build. The project XML is backed up first.
    const body = await readBody(req)
    const project = body.project || settings.project
    const info = await readProjectInfo(project).catch(() => undefined)
    if (!info) return sendJson(res, 400, { error: '读不到这个工程' })
    const name = String(body.name ?? '').trim()
    if (!name || /[\\/]/.test(name)) return sendJson(res, 400, { error: '只能加入不带路径的文件名' })
    const target = join(info.projectDir, name)
    if (!(await statOrNull(target))) return sendJson(res, 404, { error: `文件不存在: ${target}` })
    if ((info.declaredSources ?? []).some((source) => String(source.name ?? '').toLowerCase() === name.toLowerCase())) {
      return sendJson(res, 409, { error: `工程里已经声明了 ${name}` })
    }
    const xmlText = await readFile(info.project, 'utf8')
    const openTag = '<Files>'
    const at = xmlText.indexOf(openTag)
    if (at < 0) return sendJson(res, 400, { error: '工程文件里找不到 <Files> 组，什么都没有改' })
    const escaped = name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    // µVision's file types: 1 = C source, 2 = assembler, 5 = text (headers, .inc…).
    // Getting this wrong makes µVision treat a header as a C file to compile.
    const fileType = /\.(c)$/i.test(name) ? 1 : /\.(a51|s)$/i.test(name) ? 2 : 5
    const entry = [
      '            <File>',
      `              <FileName>${escaped}</FileName>`,
      `              <FileType>${fileType}</FileType>`,
      `              <FilePath>.\\${escaped}</FilePath>`,
      '            </File>',
    ].join('\n')
    const backupConfig = settings.backup ?? {}
    let backup = ''
    if (backupConfig.enabled !== false) {
      const backupDir = backupConfig.dir ? resolve(String(backupConfig.dir)) : join(info.projectDir, '.backups')
      await mkdir(backupDir, { recursive: true })
      backup = join(backupDir, `${Date.now()}-${basename(info.project)}`)
      await writeFile(backup, xmlText)
    }
    const updated = `${xmlText.slice(0, at + openTag.length)}\n${entry}${xmlText.slice(at + openTag.length)}`
    await writeFile(info.project, updated, 'utf8')
    return sendJson(res, 200, { ok: true, project: info.project, added: name, backup })
  }

  if (url.pathname === '/api/project/new') {
    const body = await readBody(req)
    const dir = String(body.dir ?? '').trim()
    const name = String(body.name ?? '').trim()
    if (!dir) return sendJson(res, 400, { error: '请先选择工程文件夹' })
    if (!name || /[\\/:*?"<>|]/.test(name)) return sendJson(res, 400, { error: '工程名不能含 \\ / : * ? " < > |' })
    const targetDir = resolve(dir)
    await mkdir(targetDir, { recursive: true })
    const projectPath = join(targetDir, `${name}.uvproj`)
    if (await statOrNull(projectPath)) return sendJson(res, 409, { error: `这个文件夹里已经有 ${name}.uvproj 了` })
    const requested = body.device && typeof body.device === 'object' ? body.device : {}
    const device = { ...DEFAULT_DEVICE, ...requested }
    // A device picked from the library already carries cpu/memory. When the caller
    // only sent a name (free-form input, older clients), resolve it here so the
    // target is never silently built with AT89C51's memory map.
    let memorySource = requested.cpu ? 'request' : 'default'
    let libraryNote = ''
    if (!requested.cpu) {
      const library = await loadDeviceLibrary(run).catch(() => undefined)
      const found = library?.ok ? library.byName.get(device.device) : undefined
      if (found?.hasMemory) {
        Object.assign(device, deviceProjectFields(found))
        memorySource = 'library'
      } else if (found) {
        libraryNote = `器件库里的 ${device.device} 没有可用的 RAM 配置，已沿用默认值`
      } else {
        libraryNote = `器件库里没有 ${device.device}（库停在 2017 年），已沿用默认 AT89C51 的内存配置，请在 µVision 里核对`
      }
    }
    const files = []
    // STARTUP.A51 is COPIED FROM THE USER'S INSTALL (BYOK) — nothing is bundled.
    // The compiler's own LIB folder sits next to the INC folder we already resolve.
    const include = await resolveC51IncludeDir(run).catch(() => ({ dir: '' }))
    const startupSource = include.dir ? join(dirname(include.dir), 'LIB', 'STARTUP.A51') : ''
    let startupCopied = ''
    if (startupSource && (await statOrNull(startupSource))) {
      startupCopied = join(targetDir, 'STARTUP.A51')
      if (await statOrNull(startupCopied)) {
        // Keep the existing file: the user may have edited it.
        startupCopied = join(targetDir, 'STARTUP.A51')
      } else {
        await copyFile(startupSource, startupCopied)
      }
      files.push({ name: 'STARTUP.A51', fileType: 2 })
    }
    const mainPath = join(targetDir, 'main.c')
    if (!(await statOrNull(mainPath))) await writeFile(mainPath, starterSource('main.c', { withMain: true }), 'utf8')
    files.push({ name: 'main.c', fileType: 1 })
    await writeFile(projectPath, c51ProjectXml({ outputName: name, device, files }), 'utf8')
    return sendJson(res, 200, {
      ok: true,
      project: projectPath,
      dir: targetDir,
      device,
      memorySource,
      libraryNote,
      library: files.map((entry) => entry.name),
      startup: startupCopied,
      startupSource,
    })
  }

  if (url.pathname === '/api/pick-file' || url.pathname === '/api/pick-project' || url.pathname === '/api/pick-workspace') {
    const wantsProject = url.pathname === '/api/pick-project'
    const wantsWorkspace = url.pathname === '/api/pick-workspace'
    const body = req.method === 'POST' ? await readBody(req) : {}
    // An explicit path is accepted so the flow can be driven by tests (and later by
    // drag & drop); otherwise the desktop shell opens a native dialog.
    let chosen = String(body.path ?? '').trim()
    // Same three complaints /api/pick-folder got, fixed the same way: the title was
    // hardcoded, there was no start folder (Windows reopened wherever it last was),
    // and the dialog had no parent window. Callers may also narrow the file types,
    // which is what the skill installer needs (.md/.prompt/.zip, not every source).
    const title = String(body.title ?? '').trim() || (wantsProject ? '打开工程' : wantsWorkspace ? '打开工作区' : '打开文件')
    const wantedStart = String(body.defaultPath ?? '').trim()
    const defaultPath = wantedStart && (await statOrNull(wantedStart)) ? wantedStart : ''
    const filters =
      pickerFilters(body.filters) ??
      (wantsWorkspace
        ? [{ name: '工作区文件', extensions: ['uvmpw'] }]
        : wantsProject
          ? [{ name: '工程文件', extensions: ['uvproj', 'uvprojx', 'uv2'] }]
          : [{ name: '源文件', extensions: ['c', 'h', 'a51', 's', 'inc', 'txt', 'md', 'uvproj'] }, { name: '全部文件', extensions: ['*'] }])
    if (body.dryRun === true) {
      // Lets the tests assert the dialog's decisions without opening a window.
      return sendJson(res, 200, {
        ok: true,
        dryRun: true,
        title,
        defaultPath,
        filters,
        parented: Boolean(process.versions.electron),
      })
    }
    if (!chosen) {
      if (!process.versions.electron) {
        return sendJson(res, 501, { error: '当前不是桌面应用模式，请直接填写文件路径' })
      }
      try {
        const options = { title, properties: ['openFile'], filters }
        if (defaultPath) options.defaultPath = defaultPath
        const result = await openNativePicker(options)
        if (result.canceled) return sendJson(res, 200, { ok: false, canceled: true })
        chosen = result.filePaths?.[0] ?? ''
      } catch (error) {
        return sendJson(res, 500, { error: `打不开选择框: ${error.message}` })
      }
    }
    if (!chosen) return sendJson(res, 400, { error: '没有选择文件' })
    const fileStat = await statOrNull(chosen)
    if (!fileStat) return sendJson(res, 404, { error: `文件不存在: ${chosen}` })
    if (fileStat.isDirectory()) return sendJson(res, 400, { error: '这是一个文件夹，请用"选择文件夹"' })
    if (wantsProject) {
      // Remember it, so it shows up in the project dropdown next time.
      const saved = await saveSettings((latest) => ({
        project: chosen,
        recent: [...new Set([chosen, ...(latest.recent ?? [])])].slice(0, 12),
      }))
      settings.project = saved.project
      settings.recent = saved.recent
      return sendJson(res, 200, { ok: true, project: chosen, bytes: fileStat.size, recent: saved.recent })
    }
    if (wantsWorkspace) {
      const saved = await saveSettings((latest) => ({
        workspace: chosen,
        recentWorkspaces: [...new Set([chosen, ...(latest.recentWorkspaces ?? [])])].slice(0, 12),
      }))
      settings.workspace = saved.workspace
      settings.recentWorkspaces = saved.recentWorkspaces
      return sendJson(res, 200, { ok: true, workspace: chosen, bytes: fileStat.size, recentWorkspaces: saved.recentWorkspaces })
    }
    sessionFiles.add(chosen.toLowerCase())
    return sendJson(res, 200, { ok: true, path: chosen, bytes: fileStat.size })
  }

  if (url.pathname === '/api/sync') {
    // Cheap mtime stamps for: the file open in the editor, every source the project
    // declares, and the hex artefact — enough for the page to notice that another
    // editor wrote a file while this window stayed open.
    const project = url.searchParams.get('project') || settings.project
    if (!project) return sendJson(res, 400, { error: 'project is required' })
    const info = await readProjectInfo(project).catch(() => undefined)
    if (!info) return sendJson(res, 400, { error: 'cannot read project' })
    const stamp = async (file) => {
      const fileStat = await statOrNull(file)
      return fileStat ? { mtimeMs: fileStat.mtimeMs, size: fileStat.size } : { mtimeMs: 0, size: 0 }
    }
    const wanted = url.searchParams.get('path')
    const sources = []
    for (const declared of info.declaredSources) {
      const file = isAbsolute(declared.path || '') ? declared.path : join(info.projectDir, declared.path || declared.name)
      sources.push({ name: declared.name, path: file, ...(await stamp(file)) })
    }
    return sendJson(res, 200, {
      ok: true,
      project: info.project,
      file: wanted ? { path: wanted, ...(await stamp(wanted)) } : null,
      sources,
      hex: info.hexPath ? { path: info.hexPath, ...(await stamp(info.hexPath)) } : null,
      enabled: (settings.sync ?? {}).enabled !== false,
      intervalMs: Number(settings.sync?.intervalMs ?? 2000),
    })
  }

  if (url.pathname === '/api/pick-folder') {
    const body = req.method === 'POST' ? await readBody(req) : {}
    // Three separate complaints came from this one endpoint:
    //   * the title was hardcoded ("选择备份文件夹") even for 新建工程 / 新建工作区;
    //   * no `defaultPath`, so Windows reopened wherever the picker last was
    //     (the user landed in Downloads);
    //   * no parent window, so the dialog came up detached and unresizable.
    const title = String(body.title ?? '选择文件夹').trim() || '选择文件夹'
    const wanted = String(body.defaultPath ?? '').trim()
    const defaultPath = wanted && (await statOrNull(wanted)) ? wanted : ''
    if (body.dryRun === true) {
      // Lets the tests assert the decision without opening a window.
      return sendJson(res, 200, {
        ok: true,
        dryRun: true,
        title,
        defaultPath,
        parented: Boolean(process.versions.electron),
      })
    }
    // Only the desktop shell can open a native folder picker; in browser/dev mode
    // the UI simply lets the user type the path.
    if (!process.versions.electron) {
      return sendJson(res, 501, { error: '当前不是桌面应用模式，请直接填写文件夹路径' })
    }
    try {
      const options = { title, properties: ['openDirectory', 'createDirectory'] }
      if (defaultPath) options.defaultPath = defaultPath
      const result = await openNativePicker(options)
      return sendJson(res, 200, { ok: !result.canceled, path: result.filePaths?.[0] ?? '', title })
    } catch (error) {
      return sendJson(res, 500, { error: `无法打开文件夹选择框: ${error.message}` })
    }
  }

  if (url.pathname === '/api/prompts') {
    const project = url.searchParams.get('project') || settings.project
    const info = project ? await readProjectInfo(project).catch(() => undefined) : undefined
    return sendJson(res, 200, await loadPrompts(info?.projectDir, settings.prompts))
  }

  if (url.pathname === '/api/prompts/ensure') {
    // One click in the settings makes the presets editable: copy the bundled seed
    // to the user-level file (never overwriting an existing one).
    const target = userPromptsPath()
    if (await statOrNull(target)) {
      return sendJson(res, 200, { ok: true, path: target, created: false })
    }
    const seed = await readFile(join(here, 'prompts.json'), 'utf8').catch(() => '{\n  "presets": []\n}\n')
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, seed, 'utf8')
    return sendJson(res, 200, { ok: true, path: target, created: true })
  }

  if (url.pathname === '/api/prompts/source') {
    // The raw JSON of ONE source, so the settings dialog can edit it in place.
    const which = url.searchParams.get('which') || 'user'
    const project = url.searchParams.get('project') || settings.project
    const info = project ? await readProjectInfo(project).catch(() => undefined) : undefined
    const source = promptSources(info?.projectDir, settings.prompts).find((entry) => entry.from === which)
    if (!source) return sendJson(res, 404, { error: `没有这个预设来源: ${which}` })
    const exists = Boolean(await statOrNull(source.path))
    const text = exists ? await readFile(source.path, 'utf8') : ''
    return sendJson(res, 200, { ok: true, which, path: source.path, exists, text })
  }

  if (url.pathname === '/api/prompts/save') {
    const body = await readBody(req)
    const which = String(body.which ?? 'user')
    const project = body.project || settings.project
    const info = project ? await readProjectInfo(project).catch(() => undefined) : undefined
    // Only the known preset sources may be written — never an arbitrary path.
    const source = promptSources(info?.projectDir, settings.prompts).find((entry) => entry.from === which)
    if (!source) return sendJson(res, 404, { error: `没有这个预设来源: ${which}` })
    const text = String(body.text ?? '')
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      return sendJson(res, 400, { error: `JSON 格式不对：${error.message}` })
    }
    if (!Array.isArray(parsed?.presets)) return sendJson(res, 400, { error: '顶层需要 { "presets": [ … ] }' })
    for (const entry of parsed.presets) {
      if (!String(entry?.name ?? '').trim() || !String(entry?.text ?? '').trim()) {
        return sendJson(res, 400, { error: '每条预设都要有 name（名字）和 text（内容）' })
      }
    }
    await mkdir(dirname(source.path), { recursive: true })
    await writeFile(source.path, text, 'utf8')
    return sendJson(res, 200, { ok: true, path: source.path, which, count: parsed.presets.length })
  }

  if (url.pathname === '/api/workspace') {
    const file = url.searchParams.get('file') || settings.workspace || ''
    if (!file) return sendJson(res, 200, { ok: true, workspace: '', name: '', projects: [] })
    const workspaceFile = resolve(file)
    const text = await readFile(workspaceFile, 'utf8').catch(() => undefined)
    if (text === undefined) return sendJson(res, 404, { error: `读不到工作区文件: ${workspaceFile}` })
    const parsed = parseWorkspace(text)
    const workspaceDir = dirname(workspaceFile)
    const projects = []
    for (const member of parsed.projects) {
      const absPath = isAbsolute(member.pathAndName) ? member.pathAndName : resolve(workspaceDir, member.pathAndName)
      const info = await readProjectInfo(absPath).catch(() => undefined)
      projects.push({
        ...member,
        absPath,
        exists: Boolean(await statOrNull(absPath)),
        name: info?.outputName || basename(absPath).replace(/\.uvproj$/i, ''),
        device: info?.device ?? '',
        // Reported so the UI can offer the one-click "let µVision batch-build it too".
        selectedForBatchBuild: info?.selectedForBatchBuild === true,
        isCurrent: settings.project ? resolve(settings.project).toLowerCase() === absPath.toLowerCase() : false,
      })
    }
    return sendJson(res, 200, { ok: true, workspace: workspaceFile, name: parsed.name || basename(workspaceFile), dir: workspaceDir, projects })
  }

  if (url.pathname === '/api/workspace/new' || url.pathname === '/api/workspace/add' || url.pathname === '/api/workspace/remove') {
    const body = await readBody(req)
    const isNew = url.pathname.endsWith('/new')
    let workspaceFile = ''
    let text = ''
    if (isNew) {
      const dir = String(body.dir ?? '').trim()
      const name = String(body.name ?? '').trim()
      if (!dir) return sendJson(res, 400, { error: '请先选择工作区文件夹' })
      if (!name || /[\\/:*?"<>|]/.test(name)) return sendJson(res, 400, { error: '工作区名不能含 \\ / : * ? " < > |' })
      const targetDir = resolve(dir)
      await mkdir(targetDir, { recursive: true })
      workspaceFile = join(targetDir, `${name}.uvmpw`)
      if (await statOrNull(workspaceFile)) return sendJson(res, 409, { error: `这个文件夹里已经有 ${name}.uvmpw 了` })
    } else {
      workspaceFile = resolve(String(body.file ?? settings.workspace ?? ''))
      if (!workspaceFile) return sendJson(res, 400, { error: '还没有打开工作区' })
      text = await readFile(workspaceFile, 'utf8').catch(() => undefined)
      if (text === undefined) return sendJson(res, 404, { error: `读不到工作区文件: ${workspaceFile}` })
    }
    const parsed = parseWorkspace(text)
    const workspaceDir = dirname(workspaceFile)
    const members = [...parsed.projects]
    if (!isNew) {
      const project = resolve(String(body.project ?? ''))
      if (!project) return sendJson(res, 400, { error: '缺少 project' })
      if (url.pathname.endsWith('/add')) {
        if (!(await statOrNull(project))) return sendJson(res, 404, { error: `工程不存在: ${project}` })
        if (members.some((member) => resolve(workspaceDir, member.pathAndName).toLowerCase() === project.toLowerCase())) {
          return sendJson(res, 409, { error: '这个工程已经在工作区里了' })
        }
        // Relative when it sits under the workspace folder, absolute otherwise.
        const relative = project.toLowerCase().startsWith(workspaceDir.toLowerCase())
        members.push({ pathAndName: relative ? `.\\${project.slice(workspaceDir.length + 1)}` : project, active: true, expanded: true, batchBuild: true })
      } else {
        const before = members.length
        const kept = members.filter((member) => resolve(workspaceDir, member.pathAndName).toLowerCase() !== project.toLowerCase())
        if (kept.length === before) return sendJson(res, 404, { error: '工作区里没有这个工程' })
        members.length = 0
        members.push(...kept)
      }
    } else if (Array.isArray(body.projects)) {
      for (const entry of body.projects) {
        const project = resolve(String(entry))
        if (!(await statOrNull(project))) continue
        const relative = project.toLowerCase().startsWith(dirname(workspaceFile).toLowerCase())
        members.push({ pathAndName: relative ? `.\\${project.slice(dirname(workspaceFile).length + 1)}` : project, active: true, expanded: true, batchBuild: true })
      }
    }
    // An existing file is backed up before it is rewritten (same switch as sources).
    let backup = ''
    if (!isNew && (settings.backup ?? {}).enabled !== false) {
      const backupConfig = settings.backup ?? {}
      const backupDir = backupConfig.dir ? resolve(String(backupConfig.dir)) : join(dirname(workspaceFile), '.backups')
      await mkdir(backupDir, { recursive: true })
      backup = join(backupDir, `${Date.now()}-${basename(workspaceFile)}`)
      await writeFile(backup, text)
    }
    const name = parsed.name || basename(workspaceFile).replace(/\.uvmpw$/i, '')
    await writeFile(workspaceFile, workspaceXml({ name, projects: members }), 'utf8')
    if (isNew) {
      const saved = await saveSettings((latest) => ({
        workspace: workspaceFile,
        recentWorkspaces: [...new Set([workspaceFile, ...(latest.recentWorkspaces ?? [])])].slice(0, 12),
      }))
      settings.workspace = saved.workspace
      settings.recentWorkspaces = saved.recentWorkspaces
    }
    return sendJson(res, 200, { ok: true, workspace: workspaceFile, name, backup, projects: members.length })
  }

  if (url.pathname === '/api/workspace/allow-batch') {
    // µVision's own Batch Build skips a target whose <SelectedForBatchBuild> is 0
    // (measured: "skipped", no hex). Setting it is a change to the user's project
    // file, so it is an explicit action and the file is backed up first.
    const body = await readBody(req)
    const file = resolve(String(body.file ?? settings.workspace ?? ''))
    if (!file) return sendJson(res, 400, { error: '还没有打开工作区' })
    const text = await readFile(file, 'utf8').catch(() => undefined)
    if (text === undefined) return sendJson(res, 404, { error: `读不到工作区文件: ${file}` })
    const parsed = parseWorkspace(text)
    const workspaceDir = dirname(file)
    const backupConfig = settings.backup ?? {}
    const changed = []
    for (const member of parsed.projects) {
      const project = isAbsolute(member.pathAndName) ? member.pathAndName : resolve(workspaceDir, member.pathAndName)
      const xmlText = await readFile(project, 'utf8').catch(() => undefined)
      if (xmlText === undefined) continue
      if (!/<SelectedForBatchBuild>0<\/SelectedForBatchBuild>/.test(xmlText)) continue
      if (backupConfig.enabled !== false) {
        const backupDir = backupConfig.dir ? resolve(String(backupConfig.dir)) : join(dirname(project), '.backups')
        await mkdir(backupDir, { recursive: true })
        await writeFile(join(backupDir, `${Date.now()}-${basename(project)}`), xmlText)
      }
      await writeFile(project, xmlText.replace(/<SelectedForBatchBuild>0<\/SelectedForBatchBuild>/, '<SelectedForBatchBuild>1</SelectedForBatchBuild>'), 'utf8')
      changed.push(project)
    }
    return sendJson(res, 200, { ok: true, changed, count: changed.length })
  }

  if (url.pathname === '/api/workspace/build') {
    // Batch build: every member whose NodeIsCheckedInBatchBuild is set, in order.
    const body = await readBody(req)
    const file = resolve(String(body.file ?? settings.workspace ?? ''))
    if (!file) return sendJson(res, 400, { error: '还没有打开工作区' })
    const text = await readFile(file, 'utf8').catch(() => undefined)
    if (text === undefined) return sendJson(res, 404, { error: `读不到工作区文件: ${file}` })
    const parsed = parseWorkspace(text)
    const workspaceDir = dirname(file)
    const results = []
    // The loop already awaits one member at a time; wrapping the whole batch in
    // the same gate keeps it from interleaving with a manual /api/build on a
    // member (they can share header/output dirs, so the same Objects/ race
    // applies). Still sequential — never parallel.
    await withBuildGate(async () => {
      for (const member of parsed.projects) {
        const project = isAbsolute(member.pathAndName) ? member.pathAndName : resolve(workspaceDir, member.pathAndName)
        if (!member.batchBuild) {
          results.push({ project, name: basename(project), skipped: true, reason: '未勾选"参与批量编译"' })
          continue
        }
        if (!(await statOrNull(project))) {
          results.push({ project, name: basename(project), skipped: true, reason: '文件不存在' })
          continue
        }
        try {
          const value = await buildProject(run, { project, mode: body.mode === 'rebuild' ? 'rebuild' : 'build' })
          const info = await readProjectInfo(project).catch(() => undefined)
          results.push({
            project,
            name: info?.outputName || basename(project),
            status: value.status,
            exitCode: value.exitCode,
            errors: value.errorCount ?? 0,
            warnings: value.warningCount ?? 0,
            hex: info ? await hexInfo(info) : undefined,
          })
        } catch (error) {
          results.push({ project, name: basename(project), status: 'error', error: error.message })
        }
      }
    }, { kind: 'workspace', project: file, rebuild: body.mode === 'rebuild' }).result
    return sendJson(res, 200, {
      ok: true,
      workspace: file,
      name: parsed.name,
      results,
      failed: results.filter((entry) => !entry.skipped && entry.status !== 'ok').length,
    })
  }

  if (url.pathname === '/api/reveal') {
    const body = req.method === 'POST' ? await readBody(req) : {}
    const fallback = (await readProjectInfo(settings.project).catch(() => undefined))?.objectsDir
    let target = String(body.path || fallback || '').trim()
    if (!target) return sendJson(res, 400, { error: '没有可打开的路径（工程和 hex 都没有）' })
    // A missing path is the common case (the hex is not generated yet) and Explorer
    // reacts to it by opening 文档, so walk up to the nearest existing ancestor.
    let fileStat = await statOrNull(target)
    while (!fileStat) {
      const parent = dirname(target)
      if (!parent || parent === target) return sendJson(res, 404, { error: `路径不存在: ${target}` })
      target = parent
      fileStat = await statOrNull(target)
    }
    const isDirectory = fileStat.isDirectory()
    // Only the path may be quoted — never the switch. `windowsVerbatimArguments` is
    // required because Node would otherwise wrap the whole "/select,<path>" token in
    // quotes, Explorer would not recognise the switch and would open 文档 instead.
    // (Surfaced by `C program.hex`: the space is what triggers Node's auto-quoting.)
    const quote = (value) => (/\s/.test(value) ? `"${value.replace(/\\+$/, '')}"` : value)
    const argv = isDirectory ? [quote(target)] : [`/select,${quote(target)}`]
    // `dryRun` reports the decision without opening a window (used by the tests, so
    // verifying this does not spray Explorer windows over the user's desktop).
    const dryRun = body.dryRun === true
    if (!dryRun) {
      spawn('explorer.exe', argv, { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref()
    }
    return sendJson(res, 200, { ok: true, revealed: target, kind: isDirectory ? 'directory' : 'file', argv, dryRun })
  }

  if (url.pathname === '/api/symbols') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const project = url.searchParams.get('project') || settings.project
    if (!project) return sendJson(res, 400, { error: 'no project selected' })
    return sendJson(res, 200, await symbolsFor(project))
  }

  if (url.pathname === '/api/complete') {
    // The editor aborts this fetch as soon as the user types another character.
    // Propagate that to the UPSTREAM call, otherwise every cancelled keystroke
    // keeps a cloud request running (and charging) until its own 8s timeout.
    const disconnect = new AbortController()
    let clientGone = false
    res.on('close', () => {
      if (res.writableEnded) return // normal completion, not a cancellation
      clientGone = true
      disconnect.abort()
    })
    const reply = (status, value) => (clientGone ? undefined : sendJson(res, status, value))

    // A cancelled keystroke can abort the body upload too; that is not an error
    // worth a 500 (and writing one to a dead socket throws).
    const body = await readBody(req).catch(() => ({}))
    const ai = effectiveAi(settings)
    if (ai.mode !== 'openai') {
      return reply(200, { ok: false, error: `ai.mode=${ai.mode} 不支持行内补全`, items: [] })
    }
    if (!ai.inline.enabled) return reply(200, { ok: false, error: '行内补全已关闭', items: [] })
    const project = body.project || settings.project
    const filePath = String(body.filePath ?? '').trim()
    const projectInfo = project ? await readProjectInfo(project).catch(() => undefined) : undefined
    const projectDir = projectInfo?.projectDir || (project ? dirname(resolve(project)) : '')
    if (filePath) {
      let ignoreText = ''
      const ignoreDirs = []
      if (projectDir) {
        ignoreDirs.push(projectDir)
        const rootDir = await findProjectRoot(projectDir).catch(() => '')
        if (rootDir && resolve(rootDir) !== resolve(projectDir)) ignoreDirs.push(rootDir)
      } else if (isAbsolute(filePath)) {
        const rootDir = await findProjectRoot(dirname(filePath)).catch(() => '')
        if (rootDir) ignoreDirs.push(rootDir)
      }
      for (const dir of ignoreDirs) {
        const rawIgnore = await readFile(join(dir, '.continueignore'), 'utf8').catch(() => null)
        if (typeof rawIgnore === 'string') {
          ignoreText = rawIgnore
          break
        }
      }
      const ignoreCheck = shouldDisableCompletion({
        filePath,
        projectDir,
        ignoreText,
        disableInFiles: ai.inline.disableInFiles,
      })
      if (ignoreCheck.disabled) {
        return reply(200, { ok: true, text: '', items: [], disabled: true, reason: ignoreCheck.reason })
      }
    }
    const prefix = String(body.prefix ?? '')
    const suffix = String(body.suffix ?? '')
    if (prefix.trim().length < ai.inline.minPrefixChars) return reply(200, { ok: true, text: '', items: [] })
    // Context budget in tokens (roughly 4 chars per token): three quarters before
    // the cursor, one quarter after — code ahead matters for FIM, but less.
    const budget = Number.isInteger(body.maxPromptTokens) ? body.maxPromptTokens : ai.inline.maxPromptTokens
    const clippedPrefix = truncateByTokens(prefix, Math.max(64, budget - Math.floor(budget / 4)), true)
    const clippedSuffix = truncateByTokens(suffix, Math.max(32, Math.floor(budget / 4)), false)
    // The multi-line decision lives in keil-completion.mjs (unit-tested), not in
    // the browser: it needs the current line both before and after the cursor.
    const multilineMode = typeof body.multilineMode === 'string' ? body.multilineMode : ai.inline.multiline
    const lineBefore = clippedPrefix.text.split('\n').pop() ?? ''
    const lineAfter = clippedSuffix.text.split('\n')[0] ?? ''
    const multiline =
      body.multiline === undefined
        ? decideMultiline(multilineMode, { lineBefore, lineAfter })
        : Boolean(body.multiline)

    const contextText = project
      ? buildCompletionContext({
          prefix: clippedPrefix.text,
          suffix: clippedSuffix.text,
          symbols: (await symbolsFor(project).catch(() => null))?.symbols,
          maxChars: COMPLETE_CONTEXT_CHARS,
        })
      : ''

    // Include the project in the namespace: two different projects can contain
    // an identical 400-char prefix, and a cached answer from the other file is
    // worse than no cache at all.
    const namespace = [
      project || '',
      ai.inline.baseURL || ai.baseURL,
      ai.inline.model || ai.model,
      ai.inline.apiStyle || 'auto',
      ai.inline.url || '',
      ai.inline.maxTokens ?? '',
      JSON.stringify(ai.inline.stop ?? []),
      stableHash(contextText),
    ].join('|')
    const cache = cacheFor(namespace)
    const displayUrl = (resolvedCompletionPlans.get(completionPlanKey(ai)) ?? completionPlans(ai)[0]).url
    const partialMs = Number.isInteger(body.partialMs) ? body.partialMs : ai.inline.partialMs
    // FIM answers depend on code after the cursor too. Keep prefix-extension
    // reuse, but never reuse an answer across a different suffix or mode.
    const cacheContext = stableHash([
      clippedSuffix.text,
      multiline ? 'm' : 's',
      partialMs,
    ].join('\n'))
    const hit = cache.get(clippedPrefix.text, { context: cacheContext })
    if (hit) {
      completeStats.hits += 1
      return reply(200, {
        ok: true,
        text: hit.text,
        cached: true,
        reusedShift: hit.shift,
        ms: 0,
        multiline,
        model: ai.inline.model || ai.model,
        url: displayUrl,
        stats: completeStats,
        cache: cache.stats,
      })
    }

    // One shared upstream call per identical (prefix, suffix, mode) triple.
    const dedupeKey = [
      namespace,
      stableHash(clippedPrefix.text),
      stableHash(clippedSuffix.text),
      multiline ? 'm' : 's',
      partialMs,
    ].join('|')
    let shared = inflightCompletions.get(dedupeKey)
    const owner = !shared
    if (!shared) {
      shared = (async () => {
        completeStats.requests += 1
        // Token metering for the completion surface (prefix/suffix are what FIM pays for).
        completeMeter.pricing = Array.isArray(ai.pricing) ? ai.pricing : DEFAULT_PRICING
        completeMeter.observeSurface(
          { model: ai.inline.model || ai.model, baseURL: ai.inline.baseURL || ai.baseURL },
          [
            { role: 'prompt', content: contextText ? `${contextText}\n${clippedPrefix.text}` : clippedPrefix.text },
            { role: 'suffix', content: clippedSuffix.text },
          ],
        )
        const started = Date.now()
        const result = await completeOnce(ai, clippedPrefix.text, clippedSuffix.text, {
          multiline,
          partialMs,
          contextText,
          disconnectSignal: disconnect.signal,
        })
        if (result.usage) completeMeter.observeUsage(result.usage)
        const ms = Date.now() - started
        completeStats.lastMs = ms
        if (!result.ok) completeStats.errors += 1
        // A PARTIAL answer must never be cached: it would poison later hits with a
        // truncated completion for the same prefix.
        else if (!result.partial) cache.put(clippedPrefix.text, result.text, cacheContext)
        return { result, ms }
      })().finally(() => inflightCompletions.delete(dedupeKey))
      inflightCompletions.set(dedupeKey, shared)
    }
    if (!owner) completeStats.deduped += 1
    const { result, ms } = await shared
    return reply(200, {
      ...result,
      cached: false,
      deduped: !owner,
      ms,
      truncated: clippedPrefix.truncated || clippedSuffix.truncated,
      multiline,
      stats: completeStats,
      cache: cache.stats,
    })
  }

  if (url.pathname === '/api/models') {
    // The picker may test UNSAVED credentials, so an `ai` patch wins over settings
    // (environment overrides still win over both, as everywhere else).
    const body = req.method === 'POST' ? await readBody(req) : {}
    const patch = body.ai && typeof body.ai === 'object' ? body.ai : {}
    const merged = effectiveAi(settings, patch)
    const result = await listModels(
      { baseURL: String(merged.baseURL ?? '').replace(/\/+$/, ''), apiKey: merged.apiKey, model: merged.model },
      { useCache: body.refresh !== true },
    )
    return sendJson(res, 200, { ...result, mode: merged.mode })
  }

  if (url.pathname === '/api/models/select' && req.method === 'POST') {
    // Chat-side picker: switch the active model and/or its reasoning level inside
    // the settings/credentials lock so concurrent settings saves never get clobbered.
    const body = await readBody(req)
    const id = String(body.id ?? '').trim()
    const effort = body.reasoningEffort
    if (effort !== undefined && !MODEL_EFFORTS.has(effort)) {
      return sendJson(res, 400, { error: `推理等级只能是 off / low / high / max，收到 ${JSON.stringify(effort)}` })
    }
    try {
      const saved = await saveSettings((latest) => {
        const list = modelEntries(latest)
        if (!list.some((entry) => entry.id === id)) {
          throw new SettingsHttpError(404, `没有这个模型: ${id || '(空)'}`)
        }
        const next = list.map((entry) =>
          entry.id === id && effort !== undefined ? { ...entry, reasoningEffort: effort } : entry,
        )
        return { models: next, activeModelId: id }
      })
      return sendJson(res, 200, { ok: true, ...redactSettings(saved) })
    } catch (error) {
      if (error instanceof SettingsHttpError) {
        return sendJson(res, error.status, { error: error.message })
      }
      throw error
    }
  }

  if (url.pathname === '/api/ai/test') {
    // The dialog may test UNSAVED credentials, so the request's `ai` patch must win
    // over the saved settings — exactly like /api/models. Ignoring it here made
    // "test connection" fail with 401 while "fetch model list" succeeded, because
    // only the latter saw the key the user had just typed.
    const body = req.method === 'POST' ? await readBody(req) : {}
    const patch = body.ai && typeof body.ai === 'object' ? body.ai : {}
    const ai = effectiveAi(settings, patch)
    if (ai.mode !== 'openai') {
      return sendJson(res, 200, { ok: false, mode: ai.mode, error: `当前 ai.mode=${ai.mode}，不是 openai` })
    }
    const result = await listModels({ ...ai, baseURL: String(ai.baseURL ?? '').replace(/\/+$/, '') })
    if (result.ok) return sendJson(res, 200, { ...result, mode: 'openai', usedKey: Boolean(ai.apiKey) })
    // A failed live probe may still have a cached list from an earlier success: say
    // so instead of contradicting what the dropdown shows.
    const stale = modelCache.get(`${String(ai.baseURL ?? '').replace(/\/+$/, '')}|${ai.apiKey ? ai.apiKey.slice(-6) : ''}`)
    return sendJson(res, 200, {
      ...result,
      mode: 'openai',
      usedKey: Boolean(ai.apiKey),
      cachedModels: stale?.value?.models ?? [],
      cachedAt: stale ? new Date(stale.at).toISOString() : '',
    })
  }

  if (url.pathname === '/api/tokens') {
    return sendJson(res, 200, {
      chat: chatMeter.measure(),
      complete: completeMeter.measure(),
      breakdown: { chat: chatMeter.breakdown(), complete: completeMeter.breakdown() },
    })
  }

  if (url.pathname === '/api/tokens/reset' && req.method === 'POST') {
    chatMeter.reset()
    completeMeter.reset()
    return sendJson(res, 200, { ok: true })
  }

  if (await handlePluginsRoute({ req, res, url, host: await getPluginHost(settings), readBody, sendJson })) return

  if (await handleSkillsRoute({ req, res, url, settings, readBody, sendJson, readProjectInfo, listSkills })) return

  if (await handleDeviceRoute({ req, res, url, run, settings, readProjectInfo, readBody, sendJson })) return

  if (await handleDebugRoute({ req, res, url, settings, uvscClient, readProjectInfo, readBody, sendJson })) return

  if (await handleSearchRoute({ req, res, url, settings, readBody, sendJson })) return

  if (await handleProjectRoute({ req, res, url, settings, saveSettings, readBody, sendJson })) return

  if (await handleProteusRoute({ req, res, url, settings, readProjectInfo, readBody, sendJson })) return

  if (await handleVboardRoute({ req, res, url, readBody, sendJson })) return

  if (await handleSchematicRoute({ req, res, url, settings, readBody, sendJson })) return

  if (await handleLogsRoute({ req, res, url, readBody, sendJson })) return

  if (await handleNetnodeRoute({ req, res, url, settings, readBody, sendJson })) return

  if (await handleSerialRoute({
    req,
    res,
    url,
    run,
    serialMonitor,
    getActiveFlash: () => activeFlash,
    readBody,
    sendJson,
  })) return

  if (await handleDiscoveryRoute({ req, res, url, settings, readBody, sendJson, readProjectInfo })) return

  if (await handleUpdaterRoute({ req, res, url, settings, saveSettings, updaterManager, readBody, sendJson })) return

  if (url.pathname === '/api/chat/history') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
    const project = url.searchParams.get('project') || settings.project
    const messages = await historyStoreFor(project).load()
    return sendJson(res, 200, { ok: true, project: project || '', messages })
  }

  if (url.pathname === '/api/chat/history/clear') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
    const body = await readBody(req)
    const project = body.project || settings.project
    await historyStoreFor(project).clear()
    return sendJson(res, 200, { ok: true })
  }

  if (url.pathname === '/api/chat') {
    const body = await readBody(req)
    const disconnect = new AbortController()
    let clientGone = false
    res.on('close', () => {
      if (res.writableEnded) return
      clientGone = true
      disconnect.abort()
    })
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
    if (!prompt) return sendJson(res, 400, { error: 'prompt is required' })
    const project = body.project || settings.project
    const ai = effectiveAi(settings)
    const info = project ? await readProjectInfo(project).catch(() => undefined) : undefined
    const skillConfig = settings.skills ?? {}
    const history = await historyStoreFor(project).load()
    const saveTurn = async (text) => {
      if (!text) return
      // One queued read/modify/write: simultaneous completed turns are appended
      // in completion order instead of losing one another between load/save.
      await historyStoreFor(project).append([
        { role: 'user', content: prompt },
        { role: 'assistant', content: text },
      ])
    }

    // SILENT INJECTION: the skill is resolved here, on the server, and rides at the
    // head of the USER turn. The browser sends only what the user typed, so the
    // composer and the transcript never contain skill text or a skill marker.
    const skill = await resolveChatSkill({
      requested: body.skill,
      surface: body.skillInvocation === 'model' ? 'model' : 'user',
      prompt,
      projectDir: info?.projectDir,
      skillConfig,
      autoInject: skillConfig.autoInject !== false,
    })
    if (skill.error) return sendJson(res, skill.code ?? 500, { error: skill.error })

    if (ai.mode === 'dsh') {
      const toolchain = await inspectToolchain(run).catch(() => undefined)
      const prior = history.length
        ? `[对话历史]\n${history.map((message) => `${message.role === 'user' ? '用户' : '助手'}：${message.content}`).join('\n')}`
        : ''
      const script = process.env.KEIL_IDE_DSH ?? join(process.env.LOCALAPPDATA ?? 'C:\\Windows', 'deepseek-harness', 'bin', 'dsh.ps1')
      const result = await runAgent({
        script,
        prompt: agentPrompt({ prompt: composeUserContent({ skillBlock: skill.block, prompt: [prior, prompt].filter(Boolean).join('\n\n') }), project, toolchain }),
        cwd: info?.projectDir ?? here,
        timeoutMs: CHAT_TIMEOUT_MS,
        signal: disconnect.signal,
      })
      if (clientGone) return
      if (result.ok && result.text) await saveTurn(result.text).catch(() => {})
      return sendJson(res, 200, { ...result, skill: skill.name, skillAuto: skill.auto })
    }

    const context = [await projectContext(project), await deviceLibraryContext(project, prompt)]
      .filter(Boolean)
      .join('\n\n')
    const messages = [
      { role: 'system', content: C51_SYSTEM_PROMPT },
      ...history,
      { role: 'user', content: composeUserContent({ skillBlock: skill.block, context, prompt }) },
    ]
    // Inline images (base64 data URLs on the OpenAI-compatible `image_url` part).
    // The reference adapter's rules are kept where this protocol allows them:
    // a byte budget, magic-byte validation, and a text descriptor before each image.
    const imageError = attachImages(messages, body.images)
    if (imageError) return sendJson(res, 400, { error: imageError })
    // The UI asks for text/event-stream to render tokens as they arrive; plain
    // callers (no Accept header) get one JSON response instead.
    // Token metering: price the surface being sent, then anchor on the provider's
    // own usage numbers once they arrive (baseline 'usage' vs 'estimated').
    chatMeter.pricing = Array.isArray(ai.pricing) ? ai.pricing : DEFAULT_PRICING
    chatMeter.observeSurface(
      { model: ai.model, baseURL: ai.baseURL, temperature: ai.temperature, maxTokens: ai.maxTokens },
      messages,
    )
    // The UI asks for text/event-stream to render tokens as they arrive; plain
    // callers (no Accept header) get one JSON response instead.
    const wantsStream = String(req.headers.accept ?? '').includes('text/event-stream') && ai.stream
    const skillMeta = { skill: skill.name, skillAuto: skill.auto }
    if (wantsStream) {
      if (body.useTools) {
        const host = await getPluginHost(settings)
        const tools = host.listTools().map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        }))
        if (tools.length > 0) {
          await runToolChatLoop({ res, ai, messages, tools, host, saveTurn, signal: disconnect.signal, skillMeta })
          return
        }
      }
      const outcome = await streamChat(res, ai, messages, skillMeta)
      if (outcome?.usage) chatMeter.observeUsage(outcome.usage)
      if (outcome?.text) await saveTurn(outcome.text).catch(() => {})
      return
    }
    const result = await chatOnce(ai, messages, disconnect.signal)
    if (clientGone) return
    if (result.usage) chatMeter.observeUsage(result.usage)
    if (result.ok && result.text) await saveTurn(result.text).catch(() => {})
    return sendJson(res, 200, { ...result, mode: 'openai', skill: skill.name, skillAuto: skill.auto })
  }

  if (url.pathname === '/api/chat/tool-decision') {
    const body = await readBody(req)
    const approvalId = String(body.approvalId ?? '').trim()
    const decision = body.decision === 'approve' ? 'approve' : 'deny'
    const pending = pendingToolApprovals.get(approvalId)
    if (!pending) return sendJson(res, 404, { error: '审批请求已过期或不存在' })
    pendingToolApprovals.delete(approvalId)

    const disconnect = new AbortController()
    let finished = false
    let clientGone = false
    const onClose = () => {
      if (!finished && !res.writableEnded) {
        clientGone = true
        disconnect.abort()
      }
    }
    res.on('close', onClose)
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    const send = (payload) => {
      if (!clientGone && !res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`)
    }
    try {
      for (const tc of pending.calls) {
        const args = parseToolArgs(tc.function.arguments)
        send({ toolCall: { id: tc.id, name: tc.function.name, args, auto: false } })
        if (decision === 'approve') {
          const exec = await execPluginToolCall(pending.host, tc)
          send({ toolResult: { id: tc.id, name: exec.name, ok: exec.ok, result: exec.result } })
          pending.messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(exec.result) })
        } else {
          const denied = { ok: false, denied: true, error: '用户拒绝执行该工具' }
          send({ toolResult: { id: tc.id, name: tc.function.name, ok: false, result: denied } })
          pending.messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(denied) })
        }
      }
      // Continue the agent loop using the same deduplicated loop and open SSE stream.
      await continueToolChatLoop({
        res,
        send,
        ai: pending.ai,
        messages: pending.messages,
        tools: pending.tools,
        host: pending.host,
        saveTurn: pending.saveTurn,
        signal: disconnect.signal,
        initialText: pending.accumulatedText || '',
        initialUsage: pending.lastUsage ?? null,
        isClientGone: () => clientGone,
        allowToolFallback: false,
        skillMeta: pending.skillMeta ?? null,
      })
    } finally {
      finished = true
      res.off?.('close', onClose)
      if (!res.writableEnded) res.end()
    }
    return
  }

  /* ---------- STC ISP & Universal MCU Flasher routes ---------- */
  const flashHandled = await handleFlashRoute({
    req,
    res,
    url,
    settings,
    saveSettings,
    run,
    readBody,
    sendJson,
    readProjectInfo,
    statOrNull,
    getActiveFlash: () => activeFlash,
    setActiveFlash: (next) => { activeFlash = next },
    serialMonitor,
    pipelineHistory,
  })
  if (flashHandled) return

  return sendJson(res, 404, { error: `unknown api route: ${url.pathname}` })
}

const server = createServer(async (req, res) => {
  // Run the Host check before ANY route — static files included — so a rebound
  // origin cannot reach /api/file or /api/build. The reply is deliberately
  // generic: it leaks nothing about the port or the received header.
  if (!isAllowedHost(req.headers.host)) {
    return sendJson(res, 403, { error: '非法的 Host 头：本机接口只接受回环地址' })
  }
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`)
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url)
    if (url.pathname === '/' || url.pathname === '/index.html') return sendFile(res, join(PUBLIC_DIR, 'index.html'))
    if (url.pathname.startsWith('/vs/')) {
      const target = join(MONACO_DIR, url.pathname.slice('/vs/'.length))
      const safe = insideProject(MONACO_DIR, target)
      if (!safe) return sendJson(res, 403, { error: 'forbidden' })
      if (!(await statOrNull(safe))) return sendJson(res, 404, { error: 'not found' })
      return sendFile(res, safe)
    }
    const safe = insideProject(PUBLIC_DIR, join(PUBLIC_DIR, url.pathname))
    if (!safe || !(await statOrNull(safe))) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      return res.end('not found')
    }
    return sendFile(res, safe)
  } catch (error) {
    getSharedLogger().error('server', `Unhandled error on ${req.method} ${req.url}`, error?.stack || error?.message || String(error))
    return sendJson(res, 500, { error: error.message })
  }
})

server.on('error', async (error) => {
  if (error.code !== 'EADDRINUSE') throw error
  // Two copies used to fight over the port and the second one died with a raw
  // "Uncaught Exception: listen EADDRINUSE" dialog. The desktop shell now takes a
  // single-instance lock, and this is the human-readable fallback.
  const message = [
    `端口 ${PORT} 已被占用，可能是已经有一个 Fixpoint 在运行。`,
    '',
    '请先关掉那一个；或者设一个别的端口再启动（环境变量 KEIL_IDE_PORT）。',
  ].join('\n')
  process.stderr.write(`Fixpoint: ${message.replace(/\n+/g, ' ')}\n`)
  try {
    const { dialog } = await import('electron')
    dialog.showErrorBox('Fixpoint 无法启动', message)
  } catch {
    // Plain-node mode: the stderr line above is the whole message.
  }
  process.exit(1)
})

server.listen(PORT, HOST, () => {
  getSharedLogger().info('server', 'Fixpoint server started', `http://${HOST}:${PORT}/ (pid ${process.pid})`)
  process.stdout.write(`Fixpoint v0.1 (Powered by wangcangxing)  http://${HOST}:${PORT}/  (pid ${process.pid})\n`)
})

let closePromise = null
/** Graceful in-process shutdown for Electron; plain CLI users never call it. */
export function closeServer() {
  if (closePromise) return closePromise
  getSharedLogger().info('server', 'Fixpoint server stopped', `http://${HOST}:${PORT}/`)
  closePromise = (async () => {
    await Promise.allSettled([
      Promise.resolve(serialMonitor?.close?.()),
      Promise.resolve(uvscClient?.close?.()),
      Promise.resolve(disposeUpdater()),
    ])
    await new Promise((resolve) => {
      try {
        server.close(() => resolve())
        // An SSE response can otherwise keep the event loop alive after Quit.
        server.closeAllConnections?.()
      } catch {
        resolve()
      }
    })
  })()
  return closePromise
}
