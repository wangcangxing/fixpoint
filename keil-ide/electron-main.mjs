/**
 * Electron shell for 8051 Studio — one window, no browser chrome.
 *
 * The Node HTTP host (`server.mjs`) runs inside this same process; the window
 * only points at it. Every compiler-specific step still lives in
 * `../keil-core.mjs`, so the shell stays replaceable (this file is the entire
 * desktop layer).
 *
 * Run:  node_modules\electron\dist\electron.exe .      (or: pnpm start)
 * Dev:  pnpm dev        ->  plain browser at http://127.0.0.1:4870/
 */
import { app, BrowserWindow, nativeTheme, shell } from 'electron'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { safeExternalUrl } from './external-url.mjs'
import { getSharedLogger } from '../keil-logger.mjs'

const logger = getSharedLogger()

process.on('uncaughtException', (err) => {
  logger.error('main', `Uncaught exception: ${err?.message || err}`, err?.stack || String(err))
})
process.on('unhandledRejection', (reason) => {
  const detail = reason instanceof Error ? (reason.stack || reason.message) : String(reason)
  logger.error('main', `Unhandled rejection: ${reason?.message || reason}`, detail)
})

logger.info('main', 'Fixpoint desktop starting', `electron ${process.versions.electron || ''}`)

const here = dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.KEIL_IDE_PORT ?? 4870)
process.env.KEIL_IDE_PORT = String(PORT)
const URL_BASE = `http://127.0.0.1:${PORT}/`

// Only ONE Fixpoint may run at a time. Two of them fight over the HTTP port and the
// second one used to die with a raw "Uncaught Exception: listen EADDRINUSE" dialog.
// The lock must be taken BEFORE the host is imported, otherwise the server would
// already have tried to bind the port.
if (!app.requestSingleInstanceLock()) {
  process.exit(0)
}
app.on('second-instance', () => {
  const [win] = BrowserWindow.getAllWindows()
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.focus()
})

// Windows draws the NATIVE title bar from the app's theme preference. Without
// this the frame stays light while the page is dark — the page screenshot never
// showed it, but the user sees a white bar above a dark window.
nativeTheme.themeSource = 'dark'

// A packaged app lives inside a read-only asar archive, so the settings file must
// go to the user's data folder instead. This has to happen BEFORE the host module
// is imported, because the host resolves the path once at load time.
if (app.isPackaged) {
  process.env.KEIL_IDE_SETTINGS = join(app.getPath('userData'), 'settings.json')
}

// Start the HTTP host in this process (top-level await so the window never races it).
const host = await import('./server.mjs')
await Promise.resolve(
  host.initUpdater?.({
    isPackaged: app.isPackaged,
    currentVersion: app.getVersion?.(),
  }),
).catch((error) => {
  process.stderr.write(`8051 Studio: updater init failed: ${error?.message ?? error}\n`)
})

/** Wait until the host answers, so the window never shows a connection error. */
async function waitForHost(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const response = await fetch(`${URL_BASE}api/health`)
      if (response.ok) return true
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

/** Create the single application window. */
function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#1b1d21',
    title: 'Fixpoint · Powered by wangcangxing',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  })
  if (app.isPackaged) {
    win.webContents.on('devtools-opened', () => win.webContents.closeDevTools())
  }
  win.once('ready-to-show', () => win.show())
  win.loadURL(URL_BASE)
  // Only ordinary web/mail links leave the app. Dangerous schemes never reach
  // the OS shell, and every popup remains denied inside the application window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    const safe = safeExternalUrl(url)
    if (safe) shell.openExternal(safe).catch(() => {})
    return { action: 'deny' }
  })
  // A link with target=_self must not replace the trusted local UI with a
  // remote origin (or a file: document). Popups above remain external.
  win.webContents.on('will-navigate', (event, url) => {
    if (url === URL_BASE) return
    event.preventDefault()
    const safe = safeExternalUrl(url)
    if (safe) shell.openExternal(safe).catch(() => {})
  })
  win.webContents.on('will-attach-webview', (event) => event.preventDefault())
  win.webContents.on('render-process-gone', (_event, details) => {
    logger.error('main', `Renderer process gone: ${details?.reason || 'unknown'}`, details)
  })
  win.webContents.on('console-message', (event, levelOrDetails, message, line, sourceId) => {
    // Support both Electron 37+ details object and legacy positional arguments.
    let level
    let msg
    let src
    let lineNo
    if (levelOrDetails && typeof levelOrDetails === 'object') {
      level = levelOrDetails.level
      msg = levelOrDetails.message
      src = levelOrDetails.sourceId
      lineNo = levelOrDetails.lineNumber
    } else if (event && typeof event === 'object' && event.message !== undefined) {
      level = event.level
      msg = event.message
      src = event.sourceId
      lineNo = event.lineNumber
    } else {
      level = levelOrDetails
      msg = message
      src = sourceId
      lineNo = line
    }
    const norm = typeof level === 'string'
      ? (level === 'error' ? 'error' : level === 'warning' || level === 'warn' ? 'warn' : '')
      : (level === 3 ? 'error' : level === 2 ? 'warn' : '')
    if (!norm) return
    const loc = src ? `${src}:${lineNo ?? 0}` : ''
    logger.log(norm, 'renderer', String(msg || ''), loc)
  })
  return win
}

app.whenReady().then(async () => {
  const ready = await waitForHost()
  if (!ready) {
    process.stderr.write(`8051 Studio: host did not answer on ${URL_BASE}\n`)
  }
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  app.quit()
})

// Close the in-process HTTP host once. Without this, an open SSE/keep-alive socket
// can linger until Electron force-kills the process; the second before-quit passes
// through after `quitting` is set, so there is no quit loop.
let quitting = false
app.on('before-quit', (event) => {
  if (quitting) return
  event.preventDefault()
  quitting = true
  Promise.resolve(host.disposeUpdater?.())
    .catch((error) => process.stderr.write(`8051 Studio: updater dispose failed: ${error?.message ?? error}\n`))
    .then(() => host.closeServer?.())
    .catch((error) => process.stderr.write(`8051 Studio: host close failed: ${error?.message ?? error}\n`))
    .finally(() => app.quit())
})
