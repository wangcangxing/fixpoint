/**
 * Built-in Fixpoint plugins: each existing engine capability exposed through the
 * DSH/Cordis-style plugin contract (name / description / inject / Config / apply).
 *
 * Tool names `keil_build` and `keil_doctor` match the sibling DSH native plugin
 * (`dsh-plugin-keil`) and MCP server, so all three surfaces describe the same two
 * tools. The remaining tools wrap the devtools engines (lint, memory map, timer /
 * baud calculator, SFR lookup, build→flash pipeline).
 *
 * JSON-Schema note (learned from @deepseek-ai/dsh-tools): property `type` is always
 * one string — never `["string", "null"]`. Optional fields are simply omitted from
 * `required` and use `""` / `-1` sentinels where a value is needed.
 */
import { isAbsolute, resolve } from 'node:path'
import { buildProject, inspectToolchain, makeNodeRunner, readProjectInfo } from './keil-core.mjs'
import { lintC51Source } from './keil-sfr-lint.mjs'
import { analyzeProjectMemory } from './keil-memory-map.mjs'
import { calcTimer0Reload, calcUart1Reload } from './keil-timer-calc.mjs'
import { CORE_8051_HEADER, lookupSfr, parseSfrHeader } from './keil-sfr-lookup.mjs'
import { loadDeviceLibrary, readDeviceHeader } from './keil-devices.mjs'
import { resolvePipelineFlasherDir, runBuildFlashPipeline } from './keil-pipeline.mjs'
import { comparePipelineRuns } from './keil-pipeline-history.mjs'
import { patchWorkspaceFile, readWorkspaceFile, writeWorkspaceFile } from './keil-workspace-tools.mjs'
import { searchProjectFiles } from './keil-search.mjs'
import { createUvscClient, discoverUvscMcp } from './keil-uvsc.mjs'
import { getSharedVirtualBoard } from './keil-vboard.mjs'
import { SCHEMATIC_PARTS, SCHEMATIC_PRESETS, getSharedSchematicSim } from './keil-schematic.mjs'

const BUILD_CONFIG = {
  uv4Path: {
    type: 'string',
    default: '',
    description: 'Optional explicit UV4.exe path; empty = auto-discover (KEIL_UV4_PATH, registry, common roots).',
  },
}

const buildPlugin = {
  name: 'keil-build',
  description: 'Keil C51 / uVision command-line build and toolchain inspection.',
  inject: ['tools'],
  Config: BUILD_CONFIG,
  apply(ctx, config) {
    const run = makeNodeRunner()
    ctx.tools.register({
      name: 'keil_build',
      description: 'Build, rebuild or clean a Keil C51 .uvproj project with UV4 and return structured diagnostics.',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Path to the .uvproj / .uvprojx file.' },
          mode: {
            type: 'string',
            enum: ['build', 'rebuild', 'clean'],
            default: 'build',
            description: 'UV4 operation: build (-b), rebuild (-r) or clean (-c).',
          },
        },
        required: ['project'],
        additionalProperties: false,
      },
      execute: async (args) => buildProject(run, {
        project: args.project,
        mode: args.mode,
        uv4Path: config.uv4Path || undefined,
      }),
    })

    ctx.tools.register({
      name: 'keil_doctor',
      description: 'Report how UV4.exe was resolved (path, source, tried candidates) and the C51 version.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => inspectToolchain(run, config.uv4Path || undefined),
    })
  },
}

const lintPlugin = {
  name: 'keil-c51-lint',
  description: 'Static checks for common 8051 / Keil C51 hardware and memory pitfalls.',
  inject: ['tools'],
  Config: {
    maxDiagnostics: {
      type: 'integer',
      default: 50,
      min: 1,
      max: 500,
      description: 'Maximum number of diagnostics returned per call.',
    },
  },
  apply(ctx, config) {
    ctx.tools.register({
      name: 'keil_lint_c51',
      description: 'Lint C51 source for UART/P3 pin conflicts, EA without ISR, invalid register banks and oversized DATA arrays.',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: 'C51 source text to lint.' },
          filePath: { type: 'string', default: '', description: 'Optional path echoed back in the result.' },
        },
        required: ['source'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const result = lintC51Source(args.source, args.filePath)
        const limit = config.maxDiagnostics ?? 50
        const diagnostics = result.diagnostics.slice(0, limit)
        return {
          ...result,
          diagnostics,
          totalDiagnostics: result.diagnostics.length,
          truncated: result.diagnostics.length > diagnostics.length,
        }
      },
    })
  },
}

const memoryPlugin = {
  name: 'keil-memory-map',
  description: 'Parse the BL51/LX51 .m51 linker map and report DATA / IDATA / XDATA / CODE usage.',
  inject: ['tools'],
  Config: {
    ramLimitBytes: { type: 'integer', default: 128, min: 1, description: 'DATA RAM budget in bytes.' },
    idataLimitBytes: { type: 'integer', default: 256, min: 1, description: 'IDATA budget in bytes.' },
    xdataLimitBytes: { type: 'integer', default: 65536, min: 1, description: 'XDATA budget in bytes.' },
    codeLimitBytes: { type: 'integer', default: 65536, min: 1, description: 'CODE budget in bytes.' },
  },
  apply(ctx, config) {
    ctx.tools.register({
      name: 'keil_memory_map',
      description: 'Analyze a compiled Keil C51 project .m51 map file and return per-region memory usage and warnings.',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Path to the .uvproj file whose .m51 should be analyzed.' },
        },
        required: ['project'],
        additionalProperties: false,
      },
      execute: async (args) => analyzeProjectMemory(args.project, {
        ramLimitBytes: config.ramLimitBytes,
        idataLimitBytes: config.idataLimitBytes,
        xdataLimitBytes: config.xdataLimitBytes,
        codeLimitBytes: config.codeLimitBytes,
      }),
    })
  },
}

const timerPlugin = {
  name: 'keil-timer-calc',
  description: '8051 Timer0 reload and UART1 baud-rate calculator with generated C initialization code.',
  inject: ['tools'],
  Config: {
    defaultTimerFoscMHz: {
      type: 'number',
      default: 12,
      min: 0.1,
      max: 200,
      description: 'Default oscillator frequency (MHz) for Timer0 calculations.',
    },
    defaultUartFoscMHz: {
      type: 'number',
      default: 11.0592,
      min: 0.1,
      max: 200,
      description: 'Default oscillator frequency (MHz) for UART1 baud calculations.',
    },
  },
  apply(ctx, config) {
    ctx.tools.register({
      name: 'keil_timer_calc',
      description: 'Calculate 8051 Timer0 reload values or UART1 (Timer1 mode 2) TH1 reload for a baud rate.',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['timer0', 'uart1'],
            default: 'timer0',
            description: 'Calculation target.',
          },
          foscMHz: { type: 'number', description: 'Oscillator frequency in MHz; defaults to the plugin config.' },
          periodUs: { type: 'number', description: 'Timer0 period in microseconds (default 1000).' },
          mode: { type: 'integer', description: 'Timer0 mode: 1 (16-bit) or 2 (8-bit auto-reload).' },
          baud: { type: 'number', description: 'UART1 target baud rate (default 9600).' },
          smod: { type: 'integer', description: 'UART1 SMOD: 0 (default) or 1.' },
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        if (args.kind === 'uart1') {
          return {
            ok: true,
            kind: 'uart1',
            ...calcUart1Reload({
              foscMHz: args.foscMHz ?? config.defaultUartFoscMHz,
              baud: args.baud ?? 9600,
              smod: args.smod ? 1 : 0,
            }),
          }
        }
        return {
          ok: true,
          kind: 'timer0',
          ...calcTimer0Reload({
            foscMHz: args.foscMHz ?? config.defaultTimerFoscMHz,
            periodUs: args.periodUs ?? 1000,
            mode: args.mode ?? 1,
          }),
        }
      },
    })
  },
}

const sfrPlugin = {
  name: 'keil-sfr-lookup',
  description: 'Lookup 8051 SFR / sbit registers in the core table or a device header.',
  inject: ['tools'],
  Config: {
    defaultDevice: {
      type: 'string',
      default: '',
      description: 'Optional device name used when the call omits `device`.',
    },
    maxMatches: {
      type: 'integer',
      default: 60,
      min: 1,
      max: 500,
      description: 'Maximum number of matching registers returned.',
    },
  },
  apply(ctx, config) {
    ctx.tools.register({
      name: 'keil_sfr_lookup',
      description: 'Search 8051 SFR and sbit declarations by name substring or hex address (e.g. TMOD or 0x89).',
      parameters: {
        type: 'object',
        properties: {
          q: { type: 'string', default: '', description: 'Register name substring or hex address; empty lists all.' },
          device: { type: 'string', default: '', description: 'Optional device whose Keil header should be searched.' },
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        const run = makeNodeRunner()
        const deviceName = String(args.device ?? '').trim() || config.defaultDevice || ''
        let headerText = CORE_8051_HEADER
        let source = 'core-8051'
        if (deviceName) {
          const library = await loadDeviceLibrary(run)
          const device = library.ok ? library.byName.get(deviceName) : null
          if (device) {
            const read = await readDeviceHeader(run, device)
            if (read.ok && read.text) {
              headerText = read.text
              source = read.path
            }
          }
        }
        const entries = parseSfrHeader(headerText)
        const all = lookupSfr(entries, args.q)
        const matches = all.slice(0, config.maxMatches ?? 60)
        return {
          ok: true,
          source,
          query: args.q,
          total: entries.length,
          count: all.length,
          matches,
          truncated: all.length > matches.length,
        }
      },
    })
  },
}

const pipelinePlugin = {
  name: 'keil-pipeline',
  description: 'Closed-loop build → artifact verify → flash pipeline.',
  inject: ['tools'],
  Config: {
    defaultMode: {
      type: 'string',
      default: 'c51',
      description: 'Default flasher mode (c51, stm32-swd, stm32-isp, esp, wch, avr…).',
    },
    defaultDryRun: {
      type: 'boolean',
      default: true,
      description: 'When true, only preview the flash command (no hardware writes).',
    },
    universalDir: {
      type: 'string',
      default: '',
      description: 'Optional universal-flasher installation directory; empty = auto-discover.',
    },
    proteusDir: {
      type: 'string',
      default: '',
      description: 'Optional proteus-bridge directory; empty = auto-discover.',
    },
  },
  apply(ctx, config) {
    ctx.tools.register({
      name: 'keil_pipeline_run',
      description: 'Inspect project → build → verify hex artifact → flash → optional serial capture → read-back verify chip memory (with linker-map symbol location) → optional Proteus simulation + netlist analysis (dry-run by default), returning a JSON + Markdown report.',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', default: '', description: 'Path to the .uvproj project.' },
          filePath: { type: 'string', default: '', description: 'Optional explicit firmware path.' },
          mode: { type: 'string', default: '', description: 'Flasher mode; empty = plugin defaultMode.' },
          port: { type: 'string', default: '', description: 'Serial port (e.g. COM3).' },
          baud: { type: 'number', description: 'Serial/flash baud rate.' },
          dryRun: { type: 'boolean', description: 'Override the plugin defaultDryRun value.' },
          skipBuild: { type: 'boolean', default: false, description: 'Skip the UV4 build stage.' },
          verify: {
            type: 'boolean',
            default: true,
            description: 'After a real flash, read the chip back and compare with the artifact (auto-skipped for modes without read support or in dry-run).',
          },
          serialCapture: {
            type: 'boolean',
            default: false,
            description: 'After a real flash, open the serial port, capture the boot log window, then close it (skipped in dry-run).',
          },
          serialPort: {
            type: 'string',
            default: '',
            description: 'Serial port for the capture window (e.g. COM5); empty = the flash port.',
          },
          serialBaud: { type: 'number', description: 'Serial capture baud rate (default: baud or 115200).' },
          serialDurationMs: {
            type: 'number',
            default: 1500,
            min: 0,
            max: 60000,
            description: 'Serial capture window in milliseconds.',
          },
          serialMaxLines: {
            type: 'integer',
            default: 200,
            min: 1,
            max: 2000,
            description: 'Maximum serial lines kept in the report.',
          },
          proteus: { type: 'string', default: '', description: 'Optional .pdsprj project to simulate on an isolated hidden Proteus instance after build/flash.' },
          proteusSeconds: { type: 'number', default: 3, min: 0, max: 300, description: 'Proteus wall-clock simulation seconds (0 = open + optional netlist only).' },
          simulate: { type: 'boolean', default: true, description: 'Run the Proteus simulation stage when proteus is provided.' },
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        const mode = String(args.mode ?? '').trim() || config.defaultMode || 'c51'
        const dryRun = args.dryRun === undefined ? config.defaultDryRun !== false : args.dryRun
        const report = await runBuildFlashPipeline({
          project: args.project,
          filePath: args.filePath,
          mode,
          port: args.port,
          baud: args.baud,
          dryRun,
          skipBuild: args.skipBuild,
          verify: args.verify,
          serialCapture: args.serialCapture,
          serialPort: args.serialPort,
          serialBaud: args.serialBaud,
          serialDurationMs: args.serialDurationMs,
          serialMaxLines: args.serialMaxLines,
          serialCaptureRunner:
            typeof ctx.serial?.capture === 'function' ? (opts) => ctx.serial.capture(opts) : undefined,
          proteus: args.proteus,
          proteusSeconds: args.proteusSeconds,
          simulate: args.simulate,
          overrideDir: config.universalDir || resolvePipelineFlasherDir(),
          proteusDir: config.proteusDir || '',
          run: makeNodeRunner(),
        })
        if (typeof ctx.history?.save === 'function') {
          const saved = await ctx.history
            .save(report, {
              project: String(args.project ?? '').trim(),
              port: String(args.port ?? '').trim(),
            })
            .catch(() => null)
          if (saved?.id) report.runId = saved.id
        }
        return report
      },
    })

    ctx.tools.register({
      name: 'keil_pipeline_history',
      description: 'List, fetch or compare saved pipeline runs (build → flash → verify → simulate history persisted under ~/.keil-ai/pipeline-runs).',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'get', 'compare'],
            default: 'list',
            description: 'list = newest summaries; get = full run by id; compare = diff two summaries by idA/idB.',
          },
          id: { type: 'string', default: '', description: 'Run id for action=get.' },
          idA: { type: 'string', default: '', description: 'Older run id for action=compare.' },
          idB: { type: 'string', default: '', description: 'Newer run id for action=compare.' },
          limit: { type: 'integer', default: 20, min: 1, max: 200, description: 'Maximum runs returned by action=list.' },
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        const history = ctx.history
        if (!history || typeof history.list !== 'function') {
          return { ok: false, code: 'HISTORY_UNAVAILABLE', error: '流水线历史服务未初始化' }
        }
        const action = String(args.action ?? 'list')
        try {
          if (action === 'get') {
            const run = await history.get(String(args.id ?? ''))
            return run ? { ok: true, run } : { ok: false, code: 'RUN_NOT_FOUND', error: `未找到运行记录: ${args.id}` }
          }
          if (action === 'compare') {
            const a = await history.get(String(args.idA ?? ''))
            const b = await history.get(String(args.idB ?? ''))
            if (!a || !b) {
              return { ok: false, code: 'RUN_NOT_FOUND', error: 'compare 需要两条存在的运行记录 idA / idB' }
            }
            const diff = comparePipelineRuns(a, b)
            return { ok: true, identical: diff.ok === true, changes: diff.changes || [] }
          }
          const runs = await history.list({ limit: Number(args.limit) || 20 })
          return { ok: true, count: runs.length, runs }
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
    })
  },
}

function sameDirPath(left, right) {
  if (!left || !right) return false
  const a = resolve(String(left))
  const b = resolve(String(right))
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

async function resolveWorkspaceContext(ctx, config, args = {}) {
  const live = (typeof ctx.workspace?.getContext === 'function' ? await ctx.workspace.getContext() : null) || {}
  const explicitDir = String(args.projectDir ?? '').trim()
  const explicitProject = String(args.project ?? '').trim()

  let projectDir = ''
  let readRoots = []

  if (explicitDir) {
    projectDir = explicitDir
    if (sameDirPath(explicitDir, live.projectDir) && Array.isArray(live.readRoots)) {
      readRoots = live.readRoots
    }
  } else if (explicitProject) {
    let info
    try {
      info = await readProjectInfo(explicitProject)
    } catch (error) {
      return {
        ok: false,
        code: 'PROJECT_READ_ERROR',
        error: `无法读取工程文件 ${explicitProject}: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    projectDir = info.projectDir
    const includes = (info.includePaths ?? []).map((part) => (isAbsolute(part) ? part : resolve(info.projectDir, part)))
    const liveRoots = sameDirPath(info.projectDir, live.projectDir) && Array.isArray(live.readRoots) ? live.readRoots : []
    readRoots = [...new Set([...liveRoots, ...includes])]
  } else {
    projectDir = String(live.projectDir ?? '').trim()
    readRoots = Array.isArray(live.readRoots) ? live.readRoots : []
    if (!projectDir && live.project) {
      try {
        const info = await readProjectInfo(String(live.project).trim())
        projectDir = info.projectDir
        if (readRoots.length === 0) {
          readRoots = (info.includePaths ?? []).map((part) => (isAbsolute(part) ? part : resolve(info.projectDir, part)))
        }
      } catch {
        // Ignore stale live.project; keil-workspace-tools will report missing projectDir.
      }
    }
  }

  const backup = live.backup && typeof live.backup === 'object'
    ? { enabled: live.backup.enabled !== false, dir: String(live.backup.dir ?? '').trim() }
    : { enabled: config.backupEnabled !== false, dir: String(config.backupDir ?? '').trim() }

  return { ok: true, projectDir, readRoots, backup }
}

const workspacePlugin = {
  name: 'keil-workspace',
  description: 'Workspace-scoped file read, write and atomic patch tools with path-containment guards and pre-write backups.',
  inject: ['tools'],
  Config: {
    backupEnabled: {
      type: 'boolean',
      default: true,
      description: 'Create pre-write backups before overwriting or patching existing files.',
    },
    backupDir: {
      type: 'string',
      default: '',
      description: 'Optional backup folder; empty = <projectDir>/.backups.',
    },
  },
  apply(ctx, config) {
    ctx.tools.register({
      name: 'keil_read_file',
      description: 'Read a UTF-8 file inside the active project directory or allowed read roots.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to projectDir (or absolute path inside project/readRoots).' },
          project: { type: 'string', default: '', description: 'Optional .uvproj path when workspace service is absent.' },
          projectDir: { type: 'string', default: '', description: 'Optional project directory override.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const ws = await resolveWorkspaceContext(ctx, config, args)
        if (!ws.ok) return ws
        return readWorkspaceFile({
          projectDir: ws.projectDir,
          path: args.path,
          readRoots: ws.readRoots,
        })
      },
    })

    ctx.tools.register({
      name: 'keil_write_file',
      description: 'Write UTF-8 text (BOM-free) to a file inside the project directory, creating a pre-write backup first if the file exists.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Target file path relative to projectDir (or absolute path inside projectDir).' },
          text: { type: 'string', description: 'Complete UTF-8 file content to write.' },
          project: { type: 'string', default: '', description: 'Optional .uvproj path when workspace service is absent.' },
          projectDir: { type: 'string', default: '', description: 'Optional project directory override.' },
        },
        required: ['path', 'text'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const ws = await resolveWorkspaceContext(ctx, config, args)
        if (!ws.ok) return ws
        return writeWorkspaceFile({
          projectDir: ws.projectDir,
          path: args.path,
          text: args.text,
          backup: ws.backup,
        })
      },
    })

    ctx.tools.register({
      name: 'keil_patch_file',
      description: 'Atomically validate and apply edits (oldText/newText or startLine/endLine) to an existing file inside the project directory with a pre-write backup.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Target file path relative to projectDir (or absolute path inside projectDir).' },
          edits: {
            type: 'array',
            description: 'Ordered list of edits ({ oldText, newText, replaceAll? } or { startLine, endLine, newText }).',
            items: {
              type: 'object',
              properties: {
                oldText: { type: 'string', description: 'Exact text snippet to replace.' },
                newText: { type: 'string', description: 'Replacement text.' },
                replaceAll: { type: 'boolean', description: 'Replace every occurrence of oldText when true.' },
                startLine: { type: 'integer', min: 1, description: '1-based start line for line-range replacement.' },
                endLine: { type: 'integer', min: 1, description: '1-based end line (inclusive) for line-range replacement.' },
              },
              additionalProperties: false,
            },
          },
          project: { type: 'string', default: '', description: 'Optional .uvproj path when workspace service is absent.' },
          projectDir: { type: 'string', default: '', description: 'Optional project directory override.' },
        },
        required: ['path', 'edits'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const ws = await resolveWorkspaceContext(ctx, config, args)
        if (!ws.ok) return ws
        return patchWorkspaceFile({
          projectDir: ws.projectDir,
          path: args.path,
          edits: args.edits,
          backup: ws.backup,
        })
      },
    })

    ctx.tools.register({
      name: 'keil_grep',
      description: 'Read-only search across project source files (.c, .h, .a51, .s, .asm, .inc) by keyword or regular expression.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search keyword or regular expression.' },
          isRegex: { type: 'boolean', default: false, description: 'Treat query as a regular expression when true.' },
          caseSensitive: { type: 'boolean', default: false, description: 'Match case sensitively when true.' },
          wholeWord: { type: 'boolean', default: false, description: 'Match whole words only when true.' },
          maxMatches: { type: 'integer', default: 100, min: 1, max: 500, description: 'Maximum matches to return (1..500).' },
          project: { type: 'string', default: '', description: 'Optional .uvproj path when workspace service is absent.' },
          projectDir: { type: 'string', default: '', description: 'Optional project directory override.' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const ws = await resolveWorkspaceContext(ctx, config, args)
        if (!ws.ok) return ws
        return searchProjectFiles({
          projectDir: ws.projectDir,
          query: args.query,
          isRegex: args.isRegex,
          caseSensitive: args.caseSensitive,
          wholeWord: args.wholeWord,
          maxMatches: args.maxMatches,
        })
      },
    })
  },
}

const debugPlugin = {
  name: 'keil-debug',
  description: 'Keil µVision UVSOCK hardware/simulator debug control (connect, session, step/run, breakpoints, registers, memory, variables).',
  inject: ['tools'],
  Config: {
    exePath: {
      type: 'string',
      default: '',
      description: 'Optional explicit path to KeilUvscMcp.exe; empty = auto-discover.',
    },
  },
  apply(ctx, config) {
    let ownedClient = null
    ctx.effect(() => {
      if (ownedClient) {
        const client = ownedClient
        ownedClient = null
        Promise.resolve(client.dispose?.() ?? client.close?.()).catch(() => {})
      }
    })

    const getClient = () => {
      const injected = ctx.debug?.getClient?.()
      if (injected) return injected
      if (!ownedClient) {
        ownedClient = createUvscClient({ exePath: config.exePath || '' })
      }
      return ownedClient
    }

    ctx.tools.register({
      name: 'keil_debug_status',
      description: 'Inspect UVSOCK MCP bridge availability, connection state, breakpoints, and live target execution status when connected.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        const discovery = discoverUvscMcp(config.exePath || '')
        const client = getClient()
        const snapshot = client.getSnapshot?.() ?? {
          started: false,
          connected: false,
          mode: '',
          port: 0,
          projectFile: '',
          breakpoints: [],
        }
        const breakpoints = typeof client.listBreakpoints === 'function'
          ? await Promise.resolve(client.listBreakpoints())
          : (snapshot.breakpoints ?? [])
        let executionStatus = null
        let statusError = ''
        if (snapshot.connected && typeof client.getStatus === 'function') {
          try {
            executionStatus = await client.getStatus()
          } catch (error) {
            statusError = error instanceof Error ? error.message : String(error)
          }
        }
        return {
          ok: true,
          discovery,
          available: discovery.found,
          connected: Boolean(snapshot.connected),
          started: Boolean(snapshot.started),
          mode: snapshot.mode || '',
          port: snapshot.port || 0,
          projectFile: snapshot.projectFile || '',
          breakpoints,
          executionStatus,
          ...(statusError ? { statusError } : {}),
        }
      },
    })

    ctx.tools.register({
      name: 'keil_debug_read',
      description: 'Read a debug variable, multiple variables, register/SFR, all core registers, memory bytes, or evaluate a µVision expression.',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['variable', 'variables', 'register', 'registers', 'memory', 'expression'],
            description: 'Target item type to inspect.',
          },
          variable: { type: 'string', default: '', description: 'C variable name (when kind is "variable").' },
          variables: {
            type: 'array',
            items: { type: 'string' },
            description: 'List of C variable names (when kind is "variables").',
          },
          register: { type: 'string', default: '', description: 'Register or SFR name (when kind is "register").' },
          address: { type: 'string', default: '', description: 'Hex/space-prefixed address, e.g. 0x010000 (when kind is "memory").' },
          length: { type: 'integer', default: 16, min: 1, max: 256, description: 'Number of bytes 1..256 (when kind is "memory").' },
          expression: { type: 'string', default: '', description: 'µVision expression to evaluate (when kind is "expression").' },
        },
        required: ['kind'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const client = getClient()
        let res
        if (args.kind === 'variable') res = await client.readVariable({ variable: args.variable })
        else if (args.kind === 'variables') res = await client.readVariables({ variables: args.variables })
        else if (args.kind === 'register') res = await client.readRegister({ register: args.register })
        else if (args.kind === 'registers') res = await client.readRegisters()
        else if (args.kind === 'memory') res = await client.readMemory({ address: args.address, length: args.length })
        else if (args.kind === 'expression') res = await client.evalExpression({ expression: args.expression })
        return res && typeof res === 'object' && !Array.isArray(res)
          ? { ok: true, ...res, kind: args.kind }
          : { ok: true, kind: args.kind, result: res }
      },
    })

    ctx.tools.register({
      name: 'keil_debug_connect',
      description: 'Connect, disconnect, or reconnect to Keil µVision UVSOCK (attach mode on port 4823 or auto simulator mode).',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['connect', 'disconnect', 'reconnect'],
            default: 'connect',
            description: 'Connection action.',
          },
          mode: {
            type: 'string',
            enum: ['attach', 'auto'],
            default: 'attach',
            description: 'Attach to running Keil or auto-launch simulator.',
          },
          port: { type: 'integer', default: 4823, min: 1, max: 65535, description: 'UVSOCK TCP port.' },
          keilPath: { type: 'string', default: '', description: 'Optional UV4.exe path; empty = auto-resolve.' },
          projectFile: { type: 'string', default: '', description: 'Optional .uvproj path (used for auto simulator mode).' },
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        const client = getClient()
        let res
        if (args.action === 'disconnect') {
          res = await client.disconnect()
        } else if (args.action === 'reconnect') {
          res = await client.reconnect({
            mode: args.mode,
            port: args.port,
            keilPath: args.keilPath,
            projectFile: args.projectFile,
          })
        } else {
          res = await client.connect({
            mode: args.mode,
            port: args.port,
            keilPath: args.keilPath,
            projectFile: args.projectFile,
          })
        }
        return res && typeof res === 'object' && !Array.isArray(res)
          ? { ok: true, ...res, action: args.action }
          : { ok: true, action: args.action, result: res }
      },
    })

    ctx.tools.register({
      name: 'keil_debug_session',
      description: 'Enter or exit Keil µVision debug / simulator mode.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['enter', 'exit'], description: 'Enter or exit debug mode.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const client = getClient()
        const res = args.action === 'exit' ? await client.exitDebug() : await client.enterDebug()
        return res && typeof res === 'object' && !Array.isArray(res)
          ? { ok: true, ...res, action: args.action }
          : { ok: true, action: args.action, result: res }
      },
    })

    ctx.tools.register({
      name: 'keil_debug_control',
      description: 'Control target execution: run, stop, reset, stepInstruction, or stepOver.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['run', 'stop', 'reset', 'stepInstruction', 'stepOver'],
            description: 'Execution control command.',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const client = getClient()
        let res
        if (args.action === 'run') res = await client.run()
        else if (args.action === 'stop') res = await client.stop()
        else if (args.action === 'reset') res = await client.reset()
        else if (args.action === 'stepInstruction') res = await client.stepInstruction()
        else if (args.action === 'stepOver') res = await client.stepOver()
        return res && typeof res === 'object' && !Array.isArray(res)
          ? { ok: true, ...res, action: args.action }
          : { ok: true, action: args.action, result: res }
      },
    })

    ctx.tools.register({
      name: 'keil_debug_breakpoint',
      description: 'Set, clear, or list Keil µVision debug breakpoints.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['set', 'clear', 'list'], description: 'Breakpoint action.' },
          expression: { type: 'string', default: '', description: 'Breakpoint location expression (for "set").' },
          tickMark: { type: 'integer', default: -1, description: 'Breakpoint tickMark ID (for "clear").' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const client = getClient()
        if (args.action === 'list') {
          const breakpoints = await Promise.resolve(client.listBreakpoints())
          return { ok: true, action: 'list', breakpoints }
        }
        if (args.action === 'clear') {
          if (args.tickMark < 0) throw new Error('tickMark is required when action is "clear"')
          const res = await client.clearBreakpoint({ tickMark: args.tickMark })
          return res && typeof res === 'object' && !Array.isArray(res)
            ? { ok: true, ...res, action: 'clear' }
            : { ok: true, action: 'clear', result: res }
        }
        const res = await client.setBreakpoint({ expression: args.expression })
        return res && typeof res === 'object' && !Array.isArray(res)
          ? { ok: true, ...res, action: 'set' }
          : { ok: true, action: 'set', result: res }
      },
    })

    ctx.tools.register({
      name: 'keil_debug_write',
      description: 'Write a value to a CPU register, memory address, or C variable during debug.',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['register', 'memory', 'variable'], description: 'Write target type.' },
          register: { type: 'string', default: '', description: 'Register name (when kind is "register").' },
          value: { type: 'string', default: '', description: 'Decimal or hex value string (for register or variable).' },
          address: { type: 'string', default: '', description: 'Memory address (required for memory, optional override for variable).' },
          bytes: {
            type: 'array',
            items: { type: 'integer', min: 0, max: 255 },
            description: 'Byte array 0..255 (1..256 bytes) for memory or variable write.',
          },
          variable: { type: 'string', default: '', description: 'C variable name (when kind is "variable").' },
          size: { type: 'integer', default: 0, min: 0, max: 4, description: 'Optional byte width (1, 2, or 4) for variable numeric write; 0 = auto-detect.' },
        },
        required: ['kind'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const client = getClient()
        let res
        if (args.kind === 'register') {
          res = await client.writeRegister({ register: args.register, value: args.value })
        } else if (args.kind === 'memory') {
          res = await client.writeMemory({ address: args.address, bytes: args.bytes })
        } else if (args.kind === 'variable') {
          res = await client.writeVariable({
            variable: args.variable,
            bytes: args.bytes,
            value: args.value,
            size: args.size > 0 ? args.size : undefined,
            address: args.address,
          })
        }
        return res && typeof res === 'object' && !Array.isArray(res)
          ? { ok: true, ...res, kind: args.kind }
          : { ok: true, kind: args.kind, result: res }
      },
    })
  },
}

const serialPlugin = {
  name: 'keil-serial',
  description: 'Serial monitor (open/read/send/close/status) so the AI loop can observe UART output after flashing and feed it back into the next fix.',
  inject: ['tools'],
  Config: {},
  apply(ctx) {
    const unavailable = () => ({ ok: false, code: 'SERIAL_UNAVAILABLE', error: '串口服务未初始化' })
    const guard = (fn) => async (args) => {
      const serial = ctx.serial
      if (!serial || typeof serial[fn] !== 'function') return unavailable()
      try {
        return await serial[fn](args ?? {})
      } catch (error) {
        return { ok: false, error: error?.message || String(error) }
      }
    }

    ctx.tools.register({
      name: 'keil_serial_status',
      description: 'Inspect serial ports and the current serial monitor connection state (read-only).',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: guard('status'),
    })

    ctx.tools.register({
      name: 'keil_serial_open',
      description: 'Open the serial monitor on a COM port (blocks while a flash task is running).',
      parameters: {
        type: 'object',
        properties: {
          port: { type: 'string', description: 'Serial port name (COM1..COM255).' },
          baudRate: { type: 'number', default: 115200, description: 'Baud rate (300..921600).' },
        },
        required: ['port'],
        additionalProperties: false,
      },
      execute: guard('open'),
    })

    ctx.tools.register({
      name: 'keil_serial_read',
      description: 'Read recent serial monitor output from the board. Use sinceTs (from the previous result lastTs) to fetch only new lines; waitMs waits for fresh output (e.g. boot log after reset).',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'integer', default: 100, min: 1, max: 500, description: 'Maximum number of most-recent lines to return.' },
          sinceTs: { type: 'number', default: 0, description: 'Only return lines with ts > sinceTs (epoch ms).' },
          waitMs: { type: 'integer', default: 0, min: 0, max: 5000, description: 'Wait up to this many ms for new lines before returning.' },
        },
        additionalProperties: false,
      },
      execute: guard('read'),
    })

    ctx.tools.register({
      name: 'keil_serial_send',
      description: 'Send text to the board through the serial monitor.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Text to send.' },
          appendNewline: { type: 'boolean', default: true, description: 'Append a newline (default true).' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      execute: guard('send'),
    })

    ctx.tools.register({
      name: 'keil_serial_close',
      description: 'Close the serial monitor and release the COM port.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: guard('close'),
    })
  },
}

const proteusPlugin = {
  name: 'keil-proteus',
  description: 'Proteus virtual simulation and schematic compiler (proteus-bridge): offline .pdsprj inspection, isolated-instance simulation with firmware binding and SDF netlist feedback, design JSON -> auto-placed/A*-routed .pdsprj build and SDF connectivity verify, direct offline schematic reading, an approval-gated isolated-Proteus SDF netlist fallback (connectivity-only design JSON), and explicit image-understanding fallback.',
  inject: ['tools'],
  Config: {},
  apply(ctx) {
    const unavailable = () => ({ ok: false, code: 'PROTEUS_UNAVAILABLE', error: 'Proteus 服务未初始化' })
    const guard = (fn) => async (args) => {
      const proteus = ctx.proteus
      if (!proteus || typeof proteus[fn] !== 'function') return unavailable()
      try {
        return await proteus[fn](args ?? {})
      } catch (error) {
        return { ok: false, error: error?.message || String(error) }
      }
    }

    ctx.tools.register({
      name: 'keil_proteus_status',
      description: 'Check whether the proteus-bridge repo is linked, local PDS.EXE / Python availability (read-only).',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: guard('status'),
    })

    ctx.tools.register({
      name: 'keil_proteus_inspect',
      description: 'Read a real Proteus .pdsprj (ZIP) offline: metadata, firmware projects, MCUs, clock and firmware path. Does not launch Proteus or modify files (read-only).',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Path to the .pdsprj Proteus project.' },
        },
        required: ['project'],
        additionalProperties: false,
      },
      execute: guard('inspect'),
    })

    ctx.tools.register({
      name: 'keil_proteus_run',
      description: 'Simulate on an isolated hidden Proteus instance (project copy, never touches the user desktop or original project): optionally bind firmware (.hex; defaults to the current Keil project hex), run N wall-clock seconds, return Simulation Log lines and optional SDF netlist/screenshot. Requires user approval.',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Path to the .pdsprj Proteus project.' },
          firmware: { type: 'string', default: '', description: 'Firmware path (.hex); empty = current Keil project hex.' },
          mcu: { type: 'string', default: 'U1', description: 'MCU reference designator for firmware binding.' },
          seconds: { type: 'number', default: 3, min: 0, max: 300, description: 'Wall-clock seconds to run the simulation (0 = just open + optional netlist).' },
          log: { type: 'boolean', default: true, description: 'Read the native Simulation Log (requires seconds > 0).' },
          netlist: { type: 'string', default: '', description: 'Optional path to export the native SDF netlist (.sdf).' },
          screenshot: { type: 'string', default: '', description: 'Optional path for a main-window PNG screenshot.' },
          workdir: { type: 'string', default: '', description: 'Optional private work directory for the project copy.' },
          exe: { type: 'string', default: '', description: 'Optional explicit PDS.EXE path.' },
        },
        required: ['project'],
        additionalProperties: false,
      },
      execute: guard('run'),
    })

    ctx.tools.register({
      name: 'keil_proteus_design_validate',
      description: 'Validate a circuit design JSON offline (schema proteus811.design.v1: parts / nets / terminals): unknown refs, isolated pins, one pin on multiple nets, duplicate net names. Read-only: does not launch Proteus or write files.',
      parameters: {
        type: 'object',
        properties: {
          design: { type: 'string', description: 'Path to the design JSON (schema proteus811.design.v1).' },
          exe: { type: 'string', description: 'Optional explicit PDS.EXE path (only used to locate the device library).' },
        },
        required: ['design'],
        additionalProperties: false,
      },
      execute: guard('designValidate'),
    })

    ctx.tools.register({
      name: 'keil_proteus_library',
      description: 'Query the locally installed Proteus device catalogue offline (read-only): action=search finds devices by keyword (name + library); action=pins reads the real pin names of a device — use it before writing a design JSON so pin numbers/names are not guessed.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['search', 'pins'], description: 'search = find devices by keyword; pins = read real pin names of one device.' },
          query: { type: 'string', description: 'action=search: keyword to search for.' },
          device: { type: 'string', description: 'action=pins: device name (e.g. RES, BUTTON, 80C51).' },
          library: { type: 'string', description: 'Optional library name when the same device exists in several libraries.' },
          limit: { type: 'number', minimum: 1, maximum: 200, description: 'action=search: maximum results (default 40).' },
          exe: { type: 'string', description: 'Optional explicit PDS.EXE path (only used to locate the device library).' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      execute: guard('library'),
    })

    ctx.tools.register({
      name: 'keil_proteus_build',
      description: 'Compile a circuit design JSON (schema proteus811.design.v1) into a real Proteus .pdsprj offline: auto-placement from real symbol outlines + A* routing (wire/trunk/label), byte-level project write. Does not launch Proteus or change the installation; returns counts and a per-net routing report (style/length/bends). Requires user approval because it writes a project file.',
      parameters: {
        type: 'object',
        properties: {
          design: { type: 'string', description: 'Path to the design JSON (schema proteus811.design.v1).' },
          out: { type: 'string', description: 'Output .pdsprj path (default: same name as the design with .pdsprj).' },
          template: { type: 'string', description: 'Optional blank .pdsprj template (default: a sample shipped with local Proteus).' },
          title: { type: 'string', description: 'Optional project title (default: design title).' },
          labelFallback: { type: 'boolean', default: true, description: 'Allow falling back to net labels when routing fails (default true); false = fail strictly.' },
          exe: { type: 'string', description: 'Optional explicit PDS.EXE path (used to locate DATA/LIBRARY and sample template).' },
        },
        required: ['design'],
        additionalProperties: false,
      },
      execute: guard('build'),
    })

    ctx.tools.register({
      name: 'keil_proteus_verify',
      description: 'Verify a built .pdsprj with the real Proteus engine on an isolated hidden instance (project copy; never touches the user desktop or original project): export native SDF netlist and compare connectivity against the design JSON (parts, per-net pin closure, short/open). Returns ok + comparison summary/failures. Requires user approval because it launches Proteus.',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Path to the .pdsprj to verify.' },
          design: { type: 'string', description: 'Path to the design JSON that produced it.' },
          template: { type: 'string', description: 'Optional design template (must match the one used at build time).' },
          workdir: { type: 'string', description: 'Optional private working directory for the project copy.' },
          exe: { type: 'string', description: 'Optional explicit PDS.EXE path.' },
        },
        required: ['project', 'design'],
        additionalProperties: false,
      },
      execute: guard('verify'),
    })

    ctx.tools.register({
      name: 'keil_proteus_read_schematic',
      description: 'Read an existing .pdsprj schematic directly (offline reverse conversion to buildable design JSON: parts / nets / terminals, plus layout positions). Read-only: does not launch Proteus or modify the project. If the sheet cannot be decoded offline, the result explicitly carries fallback:"image" + an instruction to switch to image understanding (ask the user for a Proteus schematic screenshot pasted into chat, or analyze an attached schematic image) — never guess connections.',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Path to the existing .pdsprj project to read.' },
        },
        required: ['project'],
        additionalProperties: false,
      },
      execute: guard('readSchematic'),
    })

    ctx.tools.register({
      name: 'keil_proteus_read_schematic_via_sdf',
      description: 'Structured fallback when keil_proteus_read_schematic cannot decode the .pdsprj offline: launches an isolated hidden Proteus instance (project copy, never touches the user desktop or original project), exports the native SDF netlist and converts it into a connectivity-only design JSON (source:"sdf-netlist", layout:null — no coordinates/layout, wiring style or package info; libraries/models may be missing, warnings are returned). Requires user approval because it launches Proteus. If the SDF fallback also fails, the result carries fallback:"image" + an instruction to switch to image understanding (ask the user for a Proteus schematic screenshot pasted into chat, or analyze an attached schematic image) — never guess connections.',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Path to the existing .pdsprj project to read.' },
        },
        required: ['project'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const proteus = ctx.proteus
        if (!proteus || typeof proteus.readSchematic !== 'function') return unavailable()
        try {
          return await proteus.readSchematic({ ...(args ?? {}), viaProteus: true })
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
    })
  },
}

const vboardPlugin = {
  name: 'keil-vboard',
  description: 'Built-in clean-room 8051 Virtual Development Board (LEDs, keys, 7-seg, HD44780 LCD1602, UART, waveform, CPU registers).',
  inject: ['tools'],
  Config: {},
  apply(ctx) {
    const getBoard = () => (typeof ctx.vboard?.getBoard === 'function' ? ctx.vboard.getBoard() : getSharedVirtualBoard())

    ctx.tools.register({
      name: 'vboard_load',
      description: 'Compile and load C51/ASM source or load Intel HEX firmware onto the built-in virtual 8051 board.',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', default: '', description: 'C51 or MCS-51 assembly source text.' },
          language: { type: 'string', enum: ['c51', 'c', 'asm', 'a51'], default: 'c51', description: 'Source language.' },
          file: { type: 'string', default: 'main.c', description: 'Virtual filename for diagnostics.' },
          hex: { type: 'string', default: '', description: 'Optional Intel HEX text (takes precedence over source).' },
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        const board = getBoard()
        if (args.hex && String(args.hex).trim()) {
          const res = board.loadHex(String(args.hex))
          return { ok: Boolean(res.ok), diagnostics: res.diagnostics ?? [], snapshot: res.snapshot }
        }
        const res = board.loadSource({
          source: String(args.source ?? ''),
          language: args.language || 'c51',
          file: args.file || 'main.c',
        })
        return {
          ok: Boolean(res.ok),
          diagnostics: res.diagnostics ?? [],
          stats: res.stats ?? null,
          lineMap: res.lineMap ?? [],
          snapshot: res.snapshot,
        }
      },
    })

    ctx.tools.register({
      name: 'vboard_run',
      description: 'Run the virtual 8051 board until hitting a breakpoint, halt loop, step limit, or cycle limit.',
      parameters: {
        type: 'object',
        properties: {
          maxCycles: { type: 'integer', default: 50000, min: 1, max: 5000000, description: 'Maximum machine cycles to execute.' },
          maxSteps: { type: 'integer', default: 50000, min: 1, max: 5000000, description: 'Maximum instructions to execute.' },
          breakpoints: {
            type: 'array',
            items: { type: 'integer' },
            description: 'Optional list of CODE addresses (0..65535) to break on.',
          },
          stopOnHaltLoop: { type: 'boolean', default: true, description: 'Stop immediately when reaching SJMP $.' },
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        const res = getBoard().run({
          maxCycles: args.maxCycles ?? 50000,
          maxSteps: args.maxSteps ?? 50000,
          breakpoints: Array.isArray(args.breakpoints) ? args.breakpoints : [],
          stopOnHaltLoop: args.stopOnHaltLoop !== false,
        })
        return { ok: true, reason: res.reason, steps: res.steps, cycles: res.cycles, pc: res.pc, snapshot: res.snapshot }
      },
    })

    ctx.tools.register({
      name: 'vboard_step',
      description: 'Single-step the virtual 8051 CPU by `count` instructions.',
      parameters: {
        type: 'object',
        properties: {
          count: { type: 'integer', default: 1, min: 1, max: 100000, description: 'Number of instructions to step.' },
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        const res = getBoard().step(args.count ?? 1)
        return { ok: true, steps: res.steps, last: res.last ?? null, snapshot: res.snapshot }
      },
    })

    ctx.tools.register({
      name: 'vboard_state',
      description: 'Read the full virtual 8051 board snapshot (CPU registers, ports, LEDs, keys, 7-seg, LCD1602, UART, waveform).',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => ({ ok: true, snapshot: getBoard().getSnapshot() }),
    })

    ctx.tools.register({
      name: 'vboard_press_key',
      description: 'Press or release one tactile key (K0..K3) on the virtual 8051 board.',
      parameters: {
        type: 'object',
        properties: {
          index: { type: 'integer', min: 0, max: 3, description: 'Key index 0..3.' },
          pressed: { type: 'boolean', description: 'true to press (active-low), false to release.' },
        },
        required: ['index', 'pressed'],
        additionalProperties: false,
      },
      execute: async (args) => ({ ok: true, snapshot: getBoard().setKey(args.index, Boolean(args.pressed)) }),
    })

    ctx.tools.register({
      name: 'vboard_send_uart',
      description: 'Inject UART RX bytes/text into the virtual 8051 board (or clear UART buffers).',
      parameters: {
        type: 'object',
        properties: {
          data: { type: 'string', default: '', description: 'Text to send to UART RX (SBUF).' },
          clear: { type: 'boolean', default: false, description: 'When true, clear TX/RX UART buffers instead of sending.' },
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        const board = getBoard()
        const snapshot = args.clear ? board.clearUart() : board.sendUart(String(args.data ?? ''))
        return { ok: true, snapshot }
      },
    })

    ctx.tools.register({
      name: 'vboard_read_lcd',
      description: 'Read the current HD44780 LCD1602 display lines, cursor position, and flags from the virtual 8051 board.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        const snap = getBoard().getSnapshot()
        return { ok: true, lcd1602: snap.lcd1602 }
      },
    })
  },
}

const schematicPlugin = {
  name: 'keil-schematic',
  description: 'Clean-room classic Proteus-style 8051 schematic editor & 6-state netlist simulator with live ERC.',
  inject: ['tools'],
  Config: {},
  apply(ctx) {
    const getSim = () => (typeof ctx.schematic?.getSim === 'function' ? ctx.schematic.getSim() : getSharedSchematicSim())

    ctx.tools.register({
      name: 'schematic_get',
      description: 'Get the current schematic circuit snapshot, available parts (12), and built-in presets (3).',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => ({
        ok: true,
        snapshot: getSim().getSnapshot(),
        parts: SCHEMATIC_PARTS,
        presets: SCHEMATIC_PRESETS,
      }),
    })

    ctx.tools.register({
      name: 'schematic_set',
      description: 'Replace the active schematic with a built-in preset (blink, button_led, lcd1602_demo) or a .fpcir.json circuit object.',
      parameters: {
        type: 'object',
        properties: {
          preset: { type: 'string', default: '', description: 'Preset name: blink, button_led, or lcd1602_demo.' },
          circuit: { type: 'object', description: 'Optional .fpcir.json circuit object (used when preset is empty).' },
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        const sim = getSim()
        try {
          if (args.preset && String(args.preset).trim()) {
            return { ok: true, snapshot: sim.loadPreset(String(args.preset).trim()) }
          }
          if (args.circuit && typeof args.circuit === 'object' && !Array.isArray(args.circuit)) {
            return { ok: true, snapshot: sim.setCircuit(args.circuit) }
          }
          return { ok: false, code: 'INVALID_INPUT', error: 'Provide preset name or circuit object.' }
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
    })

    ctx.tools.register({
      name: 'schematic_add_wire',
      description: 'Connect two schematic component pins with a new wire and recompute netlist levels + ERC.',
      parameters: {
        type: 'object',
        properties: {
          fromComp: { type: 'string', description: 'Source component id (e.g. U1).' },
          fromPin: { type: 'string', description: 'Source pin name (e.g. P1.0).' },
          toComp: { type: 'string', description: 'Target component id (e.g. D1).' },
          toPin: { type: 'string', description: 'Target pin name (e.g. K).' },
          points: {
            type: 'array',
            items: { type: 'object' },
            description: 'Optional orthogonal waypoint array [{ x, y }].',
          },
        },
        required: ['fromComp', 'fromPin', 'toComp', 'toPin'],
        additionalProperties: false,
      },
      execute: async (args) => {
        try {
          const snapshot = getSim().addWire(
            { comp: String(args.fromComp), pin: String(args.fromPin) },
            { comp: String(args.toComp), pin: String(args.toPin) },
            Array.isArray(args.points) ? args.points : [],
          )
          return { ok: true, snapshot }
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
    })

    ctx.tools.register({
      name: 'schematic_compile_run',
      description: 'Compile C51 or ASM source with fp51, optionally load a preset circuit, and run the 8051 schematic simulation.',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: 'C51 or MCS-51 assembly source text.' },
          language: { type: 'string', enum: ['c51', 'c', 'asm', 'a51'], default: 'c51', description: 'Source language.' },
          file: { type: 'string', default: 'main.c', description: 'Virtual filename for diagnostics.' },
          preset: { type: 'string', default: '', description: 'Optional preset to load before running.' },
          maxCycles: { type: 'integer', default: 50000, min: 1, max: 5000000, description: 'Maximum machine cycles.' },
          maxSteps: { type: 'integer', default: 50000, min: 1, max: 5000000, description: 'Maximum instructions.' },
          stopOnHaltLoop: { type: 'boolean', default: true, description: 'Stop immediately at SJMP $.' },
        },
        required: ['source'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const sim = getSim()
        try {
          if (args.preset && String(args.preset).trim()) {
            sim.loadPreset(String(args.preset).trim())
          }
          const loaded = sim.loadSource({
            source: String(args.source ?? ''),
            language: args.language || 'c51',
            file: args.file || 'main.c',
          })
          if (!loaded.ok) {
            return { ok: false, phase: 'compile', diagnostics: loaded.diagnostics ?? [], snapshot: loaded.snapshot }
          }
          const run = sim.run({
            maxCycles: args.maxCycles ?? 50000,
            maxSteps: args.maxSteps ?? 50000,
            stopOnHaltLoop: args.stopOnHaltLoop !== false,
          })
          return {
            ok: true,
            phase: 'run',
            diagnostics: loaded.diagnostics ?? [],
            run: { reason: run.reason, steps: run.steps, cycles: run.cycles, pc: run.pc },
            snapshot: run.snapshot,
          }
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
    })

    ctx.tools.register({
      name: 'schematic_interact',
      description: 'Press/release a BUTTON or toggle a SWITCH in the active schematic simulation.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Component id (e.g. K0 or SW1).' },
          active: { type: 'boolean', description: 'true = closed/pressed, false = open/released.' },
        },
        required: ['id', 'active'],
        additionalProperties: false,
      },
      execute: async (args) => {
        try {
          return { ok: true, snapshot: getSim().interact(String(args.id), Boolean(args.active)) }
        } catch (error) {
          return { ok: false, error: error?.message || String(error) }
        }
      },
    })

    ctx.tools.register({
      name: 'schematic_erc',
      description: 'Run electrical rules check (ERC) on the active schematic and return all errors and warnings.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => {
        const snap = getSim().getSnapshot()
        const erc = Array.isArray(snap.erc) ? snap.erc : []
        return { ok: true, count: erc.length, erc }
      },
    })
  },
}

export const BUILTIN_PLUGINS = [
  buildPlugin,
  lintPlugin,
  memoryPlugin,
  timerPlugin,
  sfrPlugin,
  pipelinePlugin,
  workspacePlugin,
  debugPlugin,
  serialPlugin,
  proteusPlugin,
  vboardPlugin,
  schematicPlugin,
]

export default BUILTIN_PLUGINS
