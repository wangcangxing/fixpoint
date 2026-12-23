#!/usr/bin/env node
/**
 * Cross-implementation handshake test for keil-c51-mcp-server.
 *
 * The verifier is a real MCP *client* (the official SDK, the same one the DSH MCP
 * bridge depends on) talking to our server over real stdio pipes: initialize,
 * tools/list, tools/call. It therefore checks the wire behaviour, not just our
 * own functions.
 *
 * Usage:
 *   node verify/handshake.mjs [project.uvproj]
 */
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const here = dirname(fileURLToPath(import.meta.url))
const serverPath = join(here, '..', 'server.mjs')
const project = process.argv[2]
let failures = 0

const EXPECTED_TOOLS = [
  'keil_build',
  'keil_doctor',
  'keil_pipeline_run',
  'keil_proteus_build',
  'keil_proteus_design_validate',
  'keil_proteus_inspect',
  'keil_proteus_library',
  'keil_proteus_read_schematic',
  'keil_proteus_read_schematic_via_sdf',
  'keil_proteus_run',
  'keil_proteus_status',
  'keil_proteus_verify',
  'keil_serial_close',
  'keil_serial_open',
  'keil_serial_read',
  'keil_serial_send',
  'keil_serial_status',
]

/** Record one assertion result. */
function check(label, ok, detail = '') {
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  ${detail}` : ''}`)
}

/** Join text content blocks of a tools/call result. */
function textOf(result) {
  return (result?.content ?? []).map((block) => block.text ?? '').join('\n')
}

/** Join text content blocks and parse them as JSON (null when not valid JSON). */
function parseJsonText(result) {
  const text = textOf(result)
  try {
    return { text, value: JSON.parse(text) }
  } catch {
    return { text, value: null }
  }
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  stderr: 'inherit',
})
const client = new Client({ name: 'keil-c51-verify', version: '0.2.0' })

await client.connect(transport)
console.log(`connected; server = ${JSON.stringify(client.getServerVersion())}`)

const list = await client.listTools()
const names = list.tools.map((tool) => tool.name).sort()
check(
  'tools/list returns all 17 tools',
  names.join(',') === EXPECTED_TOOLS.join(','),
  names.join(','),
)

const buildTool = list.tools.find((tool) => tool.name === 'keil_build')
const schema = buildTool?.inputSchema ?? {}
check(
  'keil_build inputSchema declares project/mode/target',
  Boolean(schema.properties?.project && schema.properties?.mode && schema.properties?.target),
  JSON.stringify(Object.keys(schema.properties ?? {})),
)
check('keil_build inputSchema requires project', JSON.stringify(schema.required) === '["project"]', JSON.stringify(schema.required))

const proteusBuildTool = list.tools.find((tool) => tool.name === 'keil_proteus_build')
const proteusVerifyTool = list.tools.find((tool) => tool.name === 'keil_proteus_verify')
const proteusLibraryTool = list.tools.find((tool) => tool.name === 'keil_proteus_library')
const proteusReadTool = list.tools.find((tool) => tool.name === 'keil_proteus_read_schematic')
const proteusReadViaSdfTool = list.tools.find((tool) => tool.name === 'keil_proteus_read_schematic_via_sdf')
check(
  'proteus build/verify/read tools declare their required schemas',
  JSON.stringify(proteusBuildTool?.inputSchema?.required) === '["design"]' &&
    JSON.stringify(proteusVerifyTool?.inputSchema?.required) === '["project","design"]' &&
    JSON.stringify(proteusLibraryTool?.inputSchema?.required) === '["action"]' &&
    JSON.stringify(proteusReadTool?.inputSchema?.required) === '["project"]' &&
    JSON.stringify(proteusReadViaSdfTool?.inputSchema?.required) === '["project"]',
  JSON.stringify({
    build: proteusBuildTool?.inputSchema?.required,
    verify: proteusVerifyTool?.inputSchema?.required,
    library: proteusLibraryTool?.inputSchema?.required,
    read: proteusReadTool?.inputSchema?.required,
    readViaSdf: proteusReadViaSdfTool?.inputSchema?.required,
  }),
)

const doctor = await client.callTool({ name: 'keil_doctor', arguments: {} })
const doctorText = (doctor.content ?? []).map((block) => block.text ?? '').join('\n')
console.log(`--- keil_doctor ---\n${doctorText}`)
check('keil_doctor resolves UV4.exe', /UV4\.exe: .*UV4\.exe/.test(doctorText))
check('keil_doctor reports a C51 version', /version: V?\d/.test(doctorText))

const proteusStatus = await client.callTool({ name: 'keil_proteus_status', arguments: {} })
const proteusStatusParsed = parseJsonText(proteusStatus)
console.log(`--- keil_proteus_status ---\n${proteusStatusParsed.text}`)
check(
  'keil_proteus_status returns JSON with a linked field',
  proteusStatus.isError !== true && Boolean(proteusStatusParsed.value) && typeof proteusStatusParsed.value.linked === 'boolean',
  `isError=${proteusStatus.isError}`,
)

const serialStatus = await client.callTool({ name: 'keil_serial_status', arguments: {} })
const serialStatusParsed = parseJsonText(serialStatus)
console.log(`--- keil_serial_status ---\n${serialStatusParsed.text}`)
check(
  'keil_serial_status returns JSON with ports/friendlyMessage',
  serialStatus.isError !== true &&
    Boolean(serialStatusParsed.value) &&
    (Array.isArray(serialStatusParsed.value.ports) || typeof serialStatusParsed.value.friendlyMessage === 'string'),
  `isError=${serialStatus.isError}`,
)

const serialRead = await client.callTool({ name: 'keil_serial_read', arguments: { limit: 5, waitMs: 0 } })
const serialReadParsed = parseJsonText(serialRead)
console.log(`--- keil_serial_read (without hardware) ---\n${serialReadParsed.text}`)
check(
  'keil_serial_read returns ok JSON without hardware',
  serialRead.isError !== true &&
    Boolean(serialReadParsed.value) &&
    serialReadParsed.value.ok === true &&
    Array.isArray(serialReadParsed.value.lines),
  `isError=${serialRead.isError}`,
)

const pipeline = await client.callTool({
  name: 'keil_pipeline_run',
  arguments: {
    filePath: 'C:/nonexistent-keil-test.hex',
    mode: 'c51',
    dryRun: true,
    skipBuild: true,
    verify: false,
    simulate: false,
  },
})
const pipelineText = textOf(pipeline)
console.log(`--- keil_pipeline_run (dry-run, nonexistent file) ---\n${pipelineText}`)
check(
  'keil_pipeline_run returns a report as text (not a protocol error)',
  pipeline.isError !== true && /Build -> Flash -> Verify Pipeline Report/.test(pipelineText),
  `isError=${pipeline.isError}`,
)
const summaryLine = pipelineText
  .trim()
  .split(/\r?\n/)
  .filter((line) => line.trim().startsWith('{') && line.includes('"ok"'))
  .pop()
let pipelineSummary = null
try {
  pipelineSummary = JSON.parse(summaryLine)
} catch {
  pipelineSummary = null
}
check(
  'keil_pipeline_run ends with a JSON summary (ok, dryRun, stages)',
  Boolean(
    pipelineSummary &&
      typeof pipelineSummary.ok === 'boolean' &&
      pipelineSummary.dryRun === true &&
      pipelineSummary.stages &&
      typeof pipelineSummary.stages === 'object',
  ),
  summaryLine ?? '(no JSON summary line)',
)

if (project) {
  const build = await client.callTool({ name: 'keil_build', arguments: { project } })
  const buildText = (build.content ?? []).map((block) => block.text ?? '').join('\n')
  console.log(`--- keil_build ${project} ---\n${buildText}`)
  check('keil_build returns a build result', /Keil C51 build ->/.test(buildText))
  check('keil_build reports ERRORLEVEL', /ERRORLEVEL \d/.test(buildText))
}

const bad = await client.callTool({ name: 'keil_build', arguments: { project: 'Z:\\definitely\\missing.uvproj' } })
const badText = (bad.content ?? []).map((block) => block.text ?? '').join('\n')
console.log(`--- keil_build (invalid project) ---\n${badText}`)
check('a failing build reports isError', bad.isError === true, `isError=${bad.isError}`)
check(
  'a missing project reports the real cause, not a bare spawn ENOENT',
  /project file not found/.test(badText),
  badText.trim().split('\n')[0],
)

await client.close()
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
