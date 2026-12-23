#!/usr/bin/env node
/**
 * keil-c51-mcp-server — a standard MCP server (stdio transport) exposing Keil C51
 * / uVision command-line build tools for 8051 projects.
 *
 * It shares every Keil-specific line of logic with the DSH native plugin through
 * `../keil-core.mjs`; the only difference is that processes are started with
 * `node:child_process` instead of DSH's subprocess service.
 *
 * Protocol: the official `@modelcontextprotocol/sdk`, i.e. the same implementation
 * the DSH MCP bridge depends on (`@modelcontextprotocol/sdk ^1.12.0`), so the wire
 * format is not hand-rolled.
 *
 * stdout carries protocol frames only; diagnostics go to stderr.
 *
 * @module keil-c51-mcp-server
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import {
  COLLECT_MAX_BYTES,
  buildProject,
  formatBuildResult,
  formatDoctor,
  inspectToolchain,
} from '../keil-core.mjs'
import { runBuildFlashPipeline } from '../keil-pipeline.mjs'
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
import { createSerialMonitor, getSerialStatus } from '../keil-serial-monitor.mjs'

const SERVER_NAME = 'keil-c51'
const SERVER_VERSION = '0.5.0'

/** Core `run` contract implemented over node:child_process (non-blocking). */
function run(argv, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd: opts.cwd ?? tmpdir(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      if (stdout.length < COLLECT_MAX_BYTES) stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < COLLECT_MAX_BYTES) stderr += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (exitCode, signal) => resolve({ exitCode, signal, stdout, stderr }))
    opts.signal?.addEventListener('abort', () => child.kill(), { once: true })
  })
}

/** Single serial monitor session shared by the serial_* tools. */
const serialMonitor = createSerialMonitor()

/** Return a value as a pretty-printed JSON text result. */
function jsonResult(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
}

/** Return an error text result with `isError: true`. */
function errorResult(toolName, error) {
  const message = error?.message || String(error)
  return { content: [{ type: 'text', text: `${toolName} failed: ${message}` }], isError: true }
}

/** Return a preformatted error text result. */
function failedResult(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

/** Compact summary of a pipeline report (keeps full detail in reportMarkdown). */
function summarizePipelineReport(report) {
  const summarizeStage = (stage) => {
    if (!stage || typeof stage !== 'object') return stage
    const out = { ok: Boolean(stage.ok) }
    if (stage.status) out.status = stage.status
    if (stage.reason) out.reason = stage.reason
    if (stage.cancelled) out.cancelled = true
    if (stage.error) out.error = stage.error
    if (stage.exitCode !== undefined && stage.exitCode !== null) out.exitCode = stage.exitCode
    return out
  }
  return {
    ok: Boolean(report?.ok),
    dryRun: Boolean(report?.dryRun),
    mode: String(report?.mode ?? ''),
    ...(report?.cancelled ? { cancelled: true } : {}),
    stages: Object.fromEntries(
      Object.entries(report?.stages ?? {}).map(([name, stage]) => [name, summarizeStage(stage)]),
    ),
  }
}

const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION })

server.registerTool(
  'keil_build',
  {
    title: 'Build a Keil C51 project',
    description:
      'Build, rebuild, or clean a Keil C51 (uVision) project from the command line and return structured diagnostics. ' +
      'Use it to compile an 8051 project and get exact file/line/error-code evidence, then fix the source and call it again. ' +
      'C51 reports errors as file(line): error C202: message with no column number. ' +
      'If a source file you edited never appears in the "translated:" line, it is not part of the project build.',
    inputSchema: {
      project: z.string().describe('Path to the Keil project file (.uvproj or .uvprojx). May contain spaces.'),
      mode: z
        .enum(['build', 'rebuild', 'clean'])
        .optional()
        .describe('build = UV4 -b (default, incremental), rebuild = UV4 -r, clean = UV4 -c.'),
      target: z.string().optional().describe("Optional target name passed to UV4 as -t. Omit to use the project's current target."),
    },
  },
  async ({ project, mode, target }) => {
    try {
      const value = await buildProject(run, { project, mode, target })
      return { content: [{ type: 'text', text: formatBuildResult(value) }] }
    } catch (error) {
      return { content: [{ type: 'text', text: `keil_build failed: ${error.message}` }], isError: true }
    }
  },
)

server.registerTool(
  'keil_doctor',
  {
    title: 'Check the Keil C51 toolchain',
    description:
      'Report whether the Keil C51 toolchain is reachable: the resolved UV4.exe path and where it came from, ' +
      'the installed C51 package version and root, and the install paths that were tried. ' +
      'Run it when keil_build reports a missing toolchain.',
    inputSchema: {},
  },
  async () => {
    try {
      const value = await inspectToolchain(run)
      return { content: [{ type: 'text', text: formatDoctor(value) }] }
    } catch (error) {
      return { content: [{ type: 'text', text: `keil_doctor failed: ${error.message}` }], isError: true }
    }
  },
)

server.registerTool(
  'keil_pipeline_run',
  {
    title: 'Run the build -> verify -> flash -> simulation pipeline',
    description:
      'Inspect project -> optional UV4 build -> verify firmware artifact -> prepare/execute flash -> read-back verify -> optional Proteus simulation. ' +
      'SAFETY: dryRun defaults to true, which only previews the flash command and never writes hardware; pass dryRun:false explicitly to flash. ' +
      'By default mode is "c51", verify is true (auto-skipped on dry-run or modes without read support), simulate is true (skipped on dry-run unless explicitly true), proteusSeconds is 3. ' +
      'Returns a Markdown report followed by a single-line JSON summary (ok, dryRun, mode, per-stage status). Stage failures are reported in the text, not as protocol errors.',
    inputSchema: {
      project: z.string().optional().describe('Path to the Keil project file (.uvproj/.uvprojx).'),
      filePath: z.string().optional().describe('Optional explicit firmware path (.hex); defaults to the hex path derived from project.'),
      mode: z.string().optional().describe('Flasher mode (e.g. "c51", "stm32-swd"). Empty or omitted defaults to "c51".'),
      port: z.string().optional().describe('Serial/flash port (e.g. COM3).'),
      baud: z.number().optional().describe('Serial/flash baud rate.'),
      dryRun: z
        .boolean()
        .optional()
        .describe('Preview the flash command without touching hardware. Defaults to true; only false performs a real flash.'),
      skipBuild: z.boolean().optional().describe('Skip the UV4 build stage. Defaults to false.'),
      verify: z
        .boolean()
        .optional()
        .describe('After a real flash, read the chip back and compare with the artifact. Defaults to true; auto-skipped in dry-run or modes without read support.'),
      simulate: z
        .boolean()
        .optional()
        .describe('Run the Proteus simulation stage when proteus is provided. Defaults to true; dry-run skips it unless explicitly set to true.'),
      proteus: z.string().optional().describe('Optional Proteus project (.pdsprj) to simulate on an isolated hidden Proteus instance after build/flash.'),
      proteusSeconds: z
        .number()
        .min(0)
        .max(300)
        .optional()
        .describe('Proteus wall-clock simulation seconds (0..300). Defaults to 3; 0 = open + optional netlist only.'),
    },
  },
  async (args = {}) => {
    try {
      const dryRun = args.dryRun === undefined ? true : Boolean(args.dryRun)
      const mode = String(args.mode ?? '').trim() || 'c51'
      const parsedSeconds = Number(args.proteusSeconds)
      const proteusSeconds = Number.isFinite(parsedSeconds) ? Math.max(0, Math.min(300, parsedSeconds)) : 3
      const report = await runBuildFlashPipeline({
        project: args.project ?? '',
        filePath: args.filePath ?? '',
        mode,
        port: args.port ?? '',
        baud: args.baud,
        dryRun,
        skipBuild: args.skipBuild ?? false,
        verify: args.verify,
        simulate: args.simulate,
        proteus: args.proteus ?? '',
        proteusSeconds,
        run,
      })
      const markdown = String(report?.reportMarkdown ?? '').trimEnd()
      const summary = summarizePipelineReport(report)
      return { content: [{ type: 'text', text: `${markdown}\n\n${JSON.stringify(summary)}\n` }] }
    } catch (error) {
      return errorResult('keil_pipeline_run', error)
    }
  },
)

server.registerTool(
  'keil_proteus_status',
  {
    title: 'Check Proteus bridge availability',
    description:
      'Check whether the proteus-bridge repo is linked and report PDS.EXE / Python availability. ' +
      'Read-only: does not launch Proteus or modify any files. Call it before keil_proteus_inspect, keil_proteus_run, keil_proteus_build or keil_proteus_verify.',
    inputSchema: {},
  },
  async () => {
    try {
      const value = await discoverProteusBridge({ run })
      return jsonResult(value)
    } catch (error) {
      return errorResult('keil_proteus_status', error)
    }
  },
)

server.registerTool(
  'keil_proteus_inspect',
  {
    title: 'Inspect a Proteus project offline',
    description:
      'Read a real Proteus .pdsprj (ZIP) offline: metadata, firmware projects, MCUs, clock and firmware path. ' +
      'Read-only: does not launch Proteus or modify files. Returns JSON; failures are marked isError with an error message.',
    inputSchema: {
      project: z.string().describe('Path to the .pdsprj Proteus project.'),
    },
  },
  async ({ project }) => {
    try {
      const value = await inspectProteusViaBridge({ project, run })
      if (value?.ok === false) {
        const failed = value.error ? value : { ...value, error: 'Proteus inspect failed' }
        return failedResult(JSON.stringify(failed, null, 2))
      }
      return jsonResult(value)
    } catch (error) {
      return errorResult('keil_proteus_inspect', error)
    }
  },
)

server.registerTool(
  'keil_proteus_build',
  {
    title: 'Compile a circuit design JSON into a Proteus project',
    description:
      'Compile a circuit design JSON (schema proteus811.design.v1: parts / nets / terminals) into a real .pdsprj offline: ' +
      'auto-placement from real symbol outlines + A* routing (wire/trunk/label), byte-level project write. ' +
      'Does not launch Proteus. Side effect: writes the output .pdsprj. Returns counts and a per-net routing report.',
    inputSchema: {
      design: z.string().describe('Path to the design JSON (schema proteus811.design.v1).'),
      out: z.string().optional().describe('Output .pdsprj path (default: same name as the design with .pdsprj).'),
      template: z.string().optional().describe('Optional blank .pdsprj template.'),
      title: z.string().optional().describe('Optional project title.'),
      labelFallback: z.boolean().optional().describe('Allow net-label fallback when routing fails (default true).'),
      exe: z.string().optional().describe('Optional explicit PDS.EXE path.'),
    },
  },
  async ({ design, out, template, title, labelFallback, exe } = {}) => {
    try {
      const value = await buildProteusSchematicViaBridge({
        design,
        out,
        template,
        title,
        labelFallback,
        exe,
        run,
      })
      if (value?.ok === false) return failedResult(JSON.stringify(value, null, 2))
      return jsonResult(value)
    } catch (error) {
      return errorResult('keil_proteus_build', error)
    }
  },
)

server.registerTool(
  'keil_proteus_verify',
  {
    title: 'Verify a Proteus project against its design netlist',
    description:
      'Open a project copy in an isolated hidden Proteus instance, export the native SDF netlist and compare connectivity ' +
      'with the design JSON (parts, per-net pin closure, short/open). Never touches the user desktop or original project. ' +
      'Side effects: launches a real hidden Proteus process. A connectivity mismatch returns isError with the full comparison JSON.',
    inputSchema: {
      project: z.string().describe('Path to the .pdsprj to verify.'),
      design: z.string().describe('Path to the design JSON that produced it.'),
      template: z.string().optional().describe('Optional design template (must match the one used at build time).'),
      workdir: z.string().optional().describe('Optional private working directory for the project copy.'),
      exe: z.string().optional().describe('Optional explicit PDS.EXE path.'),
    },
  },
  async ({ project, design, template, workdir, exe } = {}) => {
    try {
      const value = await verifyProteusSchematicViaBridge({
        project,
        design,
        template,
        workdir,
        exe,
        run,
      })
      if (value?.ok === false && value.comparison) {
        return failedResult(JSON.stringify(value, null, 2))
      }
      if (value?.ok === false) {
        const failed = value.error ? value : { ...value, error: 'Proteus verify failed' }
        return failedResult(JSON.stringify(failed, null, 2))
      }
      return jsonResult(value)
    } catch (error) {
      return errorResult('keil_proteus_verify', error)
    }
  },
)

server.registerTool(
  'keil_proteus_read_schematic',
  {
    title: 'Read an existing Proteus schematic directly (reverse conversion)',
    description:
      'Read an existing .pdsprj directly offline: reverse-convert it into a buildable design JSON (schema proteus811.design.v1: ' +
      'parts / nets / terminals) plus layout reference. Read-only: does not launch Proteus or modify the project. ' +
      'If the sheet cannot be decoded offline, the result is isError with code=PROJECT_UNREADABLE, fallback="image" and an ' +
      'instruction to switch to image understanding (ask the user for a Proteus schematic screenshot or analyze an attached image).',
    inputSchema: {
      project: z.string().describe('Path to the existing .pdsprj project to read.'),
    },
  },
  async ({ project } = {}) => {
    try {
      const value = await exportProteusDesignViaBridge({ project, run })
      if (value?.ok === false) return failedResult(JSON.stringify(value, null, 2))
      return jsonResult(value)
    } catch (error) {
      return errorResult('keil_proteus_read_schematic', error)
    }
  },
)

server.registerTool(
  'keil_proteus_read_schematic_via_sdf',
  {
    title: 'Read a Proteus schematic via isolated-Proteus SDF fallback',
    description:
      'Structured fallback when keil_proteus_read_schematic cannot decode the .pdsprj offline: launches an isolated hidden Proteus ' +
      'instance (project copy, never touches the user desktop or original project), exports the native SDF netlist and converts it ' +
      'into a connectivity-only design JSON (schema proteus811.design.v1: parts / nets / terminals) with source="sdf-netlist", ' +
      'layout=null (no coordinates/layout or wiring style) and possibly missing library/model info; warnings are returned. ' +
      'Side effects: launches a real hidden Proteus process. If the SDF fallback also fails, the result is isError with ' +
      'fallback="image" and an instruction to switch to image understanding (ask the user for a schematic screenshot or analyze an attached image).',
    inputSchema: {
      project: z.string().describe('Path to the existing .pdsprj project to read.'),
    },
  },
  async ({ project } = {}) => {
    try {
      const value = await exportProteusDesignViaBridge({ project, viaProteus: true, run })
      if (value?.ok === false) return failedResult(JSON.stringify(value, null, 2))
      return jsonResult(value)
    } catch (error) {
      return errorResult('keil_proteus_read_schematic_via_sdf', error)
    }
  },
)

server.registerTool(
  'keil_proteus_design_validate',
  {
    title: 'Validate a circuit design JSON offline',
    description:
      'Validate a design JSON (schema proteus811.design.v1): unknown refs, isolated pins, one pin on multiple nets, duplicate net names. ' +
      'Read-only: does not launch Proteus or write files.',
    inputSchema: {
      design: z.string().describe('Path to the design JSON.'),
      exe: z.string().optional().describe('Optional explicit PDS.EXE path (only to locate the device library).'),
    },
  },
  async ({ design, exe } = {}) => {
    try {
      const value = await validateProteusDesignViaBridge({ design, exe, run })
      if (value?.ok === false) return failedResult(JSON.stringify(value, null, 2))
      return jsonResult(value)
    } catch (error) {
      return errorResult('keil_proteus_design_validate', error)
    }
  },
)

server.registerTool(
  'keil_proteus_library',
  {
    title: 'Query the local Proteus device catalogue',
    description:
      'Read the installed Proteus device catalogue offline (read-only): action=search finds devices by keyword; ' +
      'action=pins reads the real pin names of a device. Use it before writing a design JSON so pins are not guessed.',
    inputSchema: {
      action: z.enum(['search', 'pins']).describe('search = find devices by keyword; pins = read real pin names of one device.'),
      query: z.string().optional().describe('action=search: keyword to search for.'),
      device: z.string().optional().describe('action=pins: device name.'),
      library: z.string().optional().describe('Optional library name when a device exists in several libraries.'),
      limit: z.number().min(1).max(200).optional().describe('action=search: maximum results (default 40).'),
      exe: z.string().optional().describe('Optional explicit PDS.EXE path.'),
    },
  },
  async ({ action, query, device, library, limit, exe } = {}) => {
    try {
      const value = await libraryProteusViaBridge({ action, query, device, library, limit, exe, run })
      if (value?.ok === false) return failedResult(JSON.stringify(value, null, 2))
      return jsonResult(value)
    } catch (error) {
      return errorResult('keil_proteus_library', error)
    }
  },
)

server.registerTool(
  'keil_proteus_run',
  {
    title: 'Simulate a Proteus project on an isolated instance',
    description:
      'Simulate on an isolated hidden Proteus instance (project copy; never touches the user desktop or original project): ' +
      'optionally bind firmware (.hex), run N wall-clock seconds, return Simulation Log lines and optional errors/warnings. ' +
      'project must exist on disk; if firmware is provided it must also exist. Defaults: seconds=3 (0..300, 0 = open + netlist only), mcu="U1". ' +
      'Side effects: launches a real hidden Proteus process when the bridge and PDS.EXE are available.',
    inputSchema: {
      project: z.string().describe('Path to the .pdsprj Proteus project.'),
      firmware: z.string().optional().describe('Optional firmware path (.hex) to bind before simulation; if provided it must exist on disk.'),
      seconds: z
        .number()
        .min(0)
        .max(300)
        .optional()
        .describe('Wall-clock seconds to run the simulation (0..300). Defaults to 3; 0 = just open + optional netlist.'),
      mcu: z.string().optional().describe('MCU reference designator for firmware binding. Defaults to "U1".'),
      exe: z.string().optional().describe('Optional explicit PDS.EXE path.'),
    },
  },
  async ({ project, firmware, seconds, mcu, exe } = {}) => {
    try {
      const cleanProject = String(project ?? '').trim()
      if (!cleanProject || !existsSync(cleanProject)) {
        return failedResult(
          `keil_proteus_run: Proteus 工程不存在: ${cleanProject || '(未提供 project)'}`,
        )
      }
      const cleanFirmware = String(firmware ?? '').trim()
      if (cleanFirmware && !existsSync(cleanFirmware)) {
        return failedResult(`keil_proteus_run: 固件文件不存在: ${cleanFirmware}`)
      }
      const parsedSeconds = Number(seconds)
      const cleanSeconds = Number.isFinite(parsedSeconds) ? Math.max(0, Math.min(300, parsedSeconds)) : 3
      const cleanMcu = String(mcu ?? '').trim() || 'U1'
      const cleanExe = String(exe ?? '').trim()

      const task = startProteusAuto({
        project: cleanProject,
        firmware: cleanFirmware || undefined,
        seconds: cleanSeconds,
        mcu: cleanMcu,
        exe: cleanExe || undefined,
        log: true,
        netlist: undefined,
      })
      const outcome = await task.done
      const result = outcome?.result && typeof outcome.result === 'object' ? outcome.result : {}
      const rawFirmware = result.firmware && typeof result.firmware === 'object' ? result.firmware : null
      const firmwareSummary = rawFirmware
        ? {
            ref: rawFirmware.ref || cleanMcu,
            property: rawFirmware.property || 'PROGRAM',
            path: rawFirmware.path || cleanFirmware || '',
            applied: rawFirmware.applied === true,
            in_netlist:
              rawFirmware.in_netlist === true ? true : rawFirmware.in_netlist === false ? false : null,
          }
        : null
      const firmwareBad = Boolean(
        firmwareSummary && (firmwareSummary.applied === false || firmwareSummary.in_netlist === false),
      )
      const simulation = result.simulation && typeof result.simulation === 'object' ? result.simulation : null
      const simStartedBad = cleanSeconds > 0 && simulation?.started !== true
      const errors = Array.isArray(result.errors) ? result.errors : []
      const warnings = Array.isArray(result.warnings) ? result.warnings : []
      const logLines = Array.isArray(result.log?.lines) ? result.log.lines : []
      const log = result.log
        ? {
            count: Number.isFinite(result.log.count) ? result.log.count : logLines.length,
            preview: logLines.slice(0, 20),
          }
        : null
      const ok =
        outcome?.ok === true &&
        !outcome?.cancelled &&
        result.ok !== false &&
        !firmwareBad &&
        !simStartedBad

      const errorParts = []
      if (outcome?.cancelled) errorParts.push('cancelled')
      if (outcome?.error) errorParts.push(String(outcome.error))
      if (result.ok === false && result.error) errorParts.push(String(result.error))
      if (firmwareBad) {
        errorParts.push(
          firmwareSummary.in_netlist === false ? '固件绑定后网表回读不一致' : '固件绑定失败',
        )
      }
      if (simStartedBad) errorParts.push('Proteus 仿真未启动')
      for (const item of errors) {
        errorParts.push(typeof item === 'string' ? item : JSON.stringify(item))
      }
      const error = ok ? '' : errorParts.filter(Boolean).join('; ') || 'Proteus simulation failed'

      const summary = {
        ok,
        project: cleanProject,
        seconds: cleanSeconds,
        mcu: cleanMcu,
        exitCode: outcome?.exitCode ?? result.exit_code ?? null,
        firmware: firmwareSummary,
        simulation,
        log,
        errors,
        warnings,
        ...(ok ? {} : { error }),
      }
      if (!ok) return failedResult(JSON.stringify(summary, null, 2))
      return jsonResult(summary)
    } catch (error) {
      return errorResult('keil_proteus_run', error)
    }
  },
)

server.registerTool(
  'keil_serial_status',
  {
    title: 'Inspect serial ports and monitor state',
    description:
      'Inspect available serial ports and the current serial monitor connection state. ' +
      'Read-only: does not open any COM port. Returns JSON including ports, connected, port, baudRate and friendlyMessage.',
    inputSchema: {},
  },
  async () => {
    try {
      const value = await getSerialStatus({ run, session: serialMonitor })
      return jsonResult(value)
    } catch (error) {
      return errorResult('keil_serial_status', error)
    }
  },
)

server.registerTool(
  'keil_serial_open',
  {
    title: 'Open the serial monitor',
    description:
      'Open the serial monitor on a COM port through a PowerShell/.NET SerialPort child process. ' +
      'Side effects: really opens the COM port and may fail if it is missing or already in use. ' +
      'port must be COM1..COM255; baudRate defaults to 115200 (300..921600).',
    inputSchema: {
      port: z.string().describe('Serial port name (COM1..COM255).'),
      baudRate: z.number().int().min(300).max(921600).optional().describe('Baud rate (300..921600). Defaults to 115200.'),
    },
  },
  async ({ port, baudRate }) => {
    try {
      const snap = await serialMonitor.open({ port, baudRate: baudRate ?? 115200 })
      return jsonResult({
        ok: true,
        connected: Boolean(snap.connected),
        port: snap.port,
        baudRate: snap.baudRate,
      })
    } catch (error) {
      return errorResult('keil_serial_open', error)
    }
  },
)

server.registerTool(
  'keil_serial_read',
  {
    title: 'Read serial monitor output',
    description:
      'Read recent serial monitor output from the board. Use sinceTs (from the previous result lastTs) to fetch only new lines; ' +
      'waitMs waits up to that many ms for fresh output (e.g. boot log after reset). ' +
      'Defaults: limit=100 (1..500), sinceTs=0, waitMs=0 (0..5000). Read-only; does not open a port.',
    inputSchema: {
      limit: z.number().int().min(1).max(500).optional().describe('Maximum number of most-recent lines to return (1..500). Defaults to 100.'),
      sinceTs: z.number().optional().describe('Only return lines with ts > sinceTs (epoch ms). Defaults to 0.'),
      waitMs: z.number().int().min(0).max(5000).optional().describe('Wait up to this many ms for new lines before returning (0..5000). Defaults to 0.'),
    },
  },
  async ({ limit, sinceTs, waitMs } = {}) => {
    try {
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
      const snap = serialMonitor.getSnapshot?.() ?? {
        connected: false,
        port: '',
        baudRate: 115200,
        lines: [],
      }
      const picked = matched.slice(-max).map((line) => ({ ts: line.ts, source: line.source, text: line.text }))
      return jsonResult({
        ok: true,
        connected: Boolean(snap.connected),
        port: snap.port || '',
        baudRate: snap.baudRate || 115200,
        total: matched.length,
        returned: picked.length,
        lines: picked,
        lastTs: picked.length ? picked[picked.length - 1].ts : since,
      })
    } catch (error) {
      return errorResult('keil_serial_read', error)
    }
  },
)

server.registerTool(
  'keil_serial_send',
  {
    title: 'Send text to the serial port',
    description:
      'Send text to the board through the open serial monitor. ' +
      'appendNewline defaults to true. Requires an open port opened by keil_serial_open; returns an error if not connected.',
    inputSchema: {
      text: z.string().describe('Text to send.'),
      appendNewline: z.boolean().optional().describe('Append a newline. Defaults to true.'),
    },
  },
  async ({ text, appendNewline }) => {
    try {
      const sent = serialMonitor.send({
        text,
        appendNewline: appendNewline === undefined ? true : Boolean(appendNewline),
      })
      return jsonResult(sent)
    } catch (error) {
      return errorResult('keil_serial_send', error)
    }
  },
)

server.registerTool(
  'keil_serial_close',
  {
    title: 'Close the serial monitor',
    description:
      'Close the serial monitor and release the COM port. Safe to call even when no port is open. ' +
      'Returns the monitor state after closing.',
    inputSchema: {},
  },
  async () => {
    try {
      const snap = await serialMonitor.close()
      return jsonResult({
        ok: true,
        connected: Boolean(snap.connected),
        port: snap.port,
        baudRate: snap.baudRate,
      })
    } catch (error) {
      return errorResult('keil_serial_close', error)
    }
  },
)

const transport = new StdioServerTransport()
await server.connect(transport)
process.stderr.write(`${SERVER_NAME} ${SERVER_VERSION} ready on stdio (${fileURLToPath(import.meta.url)})\n`)
