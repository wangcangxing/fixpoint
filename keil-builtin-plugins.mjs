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
import { buildProject, inspectToolchain, makeNodeRunner } from './keil-core.mjs'
import { lintC51Source } from './keil-sfr-lint.mjs'
import { analyzeProjectMemory } from './keil-memory-map.mjs'
import { calcTimer0Reload, calcUart1Reload } from './keil-timer-calc.mjs'
import { CORE_8051_HEADER, lookupSfr, parseSfrHeader } from './keil-sfr-lookup.mjs'
import { loadDeviceLibrary, readDeviceHeader } from './keil-devices.mjs'
import { resolvePipelineFlasherDir, runBuildFlashPipeline } from './keil-pipeline.mjs'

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
  },
  apply(ctx, config) {
    ctx.tools.register({
      name: 'keil_pipeline_run',
      description: 'Inspect project → build → verify hex artifact → flash (dry-run by default), returning a JSON + Markdown report.',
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
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        const mode = String(args.mode ?? '').trim() || config.defaultMode || 'c51'
        const dryRun = args.dryRun === undefined ? config.defaultDryRun !== false : args.dryRun
        return runBuildFlashPipeline({
          project: args.project,
          filePath: args.filePath,
          mode,
          port: args.port,
          baud: args.baud,
          dryRun,
          skipBuild: args.skipBuild,
          overrideDir: config.universalDir || resolvePipelineFlasherDir(),
          run: makeNodeRunner(),
        })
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
]

export default BUILTIN_PLUGINS
