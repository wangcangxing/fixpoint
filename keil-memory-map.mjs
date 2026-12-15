/**
 * C51 `.m51` Linker Memory Map & Footprint Analyzer (`keil-ai-loop`).
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { readProjectInfo } from './keil-core.mjs';

function regionStats(usedBytes, limitBytes) {
  const used = Math.max(0, Number(usedBytes) || 0);
  const limit = Math.max(1, Number(limitBytes) || 1);
  const pct = Number(((used / limit) * 100).toFixed(2));
  return {
    usedBytes: used,
    limitBytes: limit,
    utilizationPct: pct,
    overflow: used > limit,
  };
}

/**
 * Parse a Keil BL51 / LX51 `.m51` linker map file text.
 */
export function parseM51MemoryMap(
  m51Text,
  {
    ramLimitBytes = 128,
    idataLimitBytes = 256,
    xdataLimitBytes = 65536,
    codeLimitBytes = 65536,
  } = {},
) {
  const text = String(m51Text ?? '');
  const segmentCounts = { DATA: 0, IDATA: 0, XDATA: 0, CODE: 0 };
  const segmentBytes = { DATA: 0, IDATA: 0, XDATA: 0, CODE: 0 };

  // Parse BL51 link map rows, e.g.:
  //   CODE    0000H     0003H     ABSOLUTE
  //   DATA    0008H     000AH     UNIT         ?DT?MAIN
  const segRe = /^\s*(DATA|IDATA|XDATA|CODE)\s+[0-9A-Fa-f]+H\s+([0-9A-Fa-f]+)H\b/gm;
  let m;
  while ((m = segRe.exec(text)) !== null) {
    const space = m[1].toUpperCase();
    const len = parseInt(m[2], 16);
    segmentCounts[space] += 1;
    if (Number.isFinite(len)) segmentBytes[space] += len;
  }

  // Parse BL51 Program Size summary line if present:
  //   Program Size: data=15.0 xdata=0 code=328
  const progRe = /Program Size:\s*([^\r\n]+)/i.exec(text);
  let dataUsed = segmentBytes.DATA;
  let idataUsed = segmentBytes.IDATA;
  let xdataUsed = segmentBytes.XDATA;
  let codeUsed = segmentBytes.CODE;

  if (progRe) {
    const line = progRe[1];
    const pick = (key) => {
      const km = new RegExp(`\\b${key}=([0-9]+(?:\\.[0-9]+)?)`, 'i').exec(line);
      return km ? Math.ceil(Number(km[1])) : null;
    };
    const d = pick('data');
    const id = pick('idata');
    const x = pick('xdata');
    const c = pick('code');
    if (d !== null) dataUsed = d;
    if (id !== null) idataUsed = id;
    if (x !== null) xdataUsed = x;
    if (c !== null) codeUsed = c;
  }

  const spaces = {
    DATA: regionStats(dataUsed, ramLimitBytes),
    IDATA: regionStats(idataUsed, idataLimitBytes),
    XDATA: regionStats(xdataUsed, xdataLimitBytes),
    CODE: regionStats(codeUsed, codeLimitBytes),
  };

  const warnings = [];
  for (const [name, info] of Object.entries(spaces)) {
    if (info.overflow) {
      warnings.push(`${name} overflow: ${info.usedBytes}B > ${info.limitBytes}B (${info.utilizationPct}%)`);
    } else if (info.utilizationPct >= 85) {
      warnings.push(`${name} high utilization: ${info.usedBytes}B / ${info.limitBytes}B (${info.utilizationPct}%)`);
    }
  }

  return {
    ok: !Object.values(spaces).some((s) => s.overflow),
    spaces,
    segmentCounts,
    overflow: Object.values(spaces).some((s) => s.overflow),
    warnings,
  };
}

/**
 * Render memory map summary into Markdown.
 */
export function renderMemoryReportMarkdown(summary) {
  const lines = [
    '# C51 Memory Map Report',
    '',
    `- **Status**: ${summary.overflow ? 'OVERFLOW' : 'OK'}`,
    '',
    '| Region | Used (B) | Limit (B) | Utilization | Segments | Status |',
    '|---|---:|---:|---:|---:|:---:|',
  ];

  for (const [name, info] of Object.entries(summary.spaces || {})) {
    const segs = summary.segmentCounts?.[name] ?? 0;
    const status = info.overflow ? 'OVERFLOW' : info.utilizationPct >= 85 ? 'WARN' : 'OK';
    lines.push(`| ${name} | ${info.usedBytes} | ${info.limitBytes} | ${info.utilizationPct}% | ${segs} | ${status} |`);
  }

  if (summary.warnings?.length) {
    lines.push('', '## Warnings', '', ...summary.warnings.map((w) => `- ${w}`));
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Locate and analyze `.m51` (and optional `.hex` size) for a Keil `.uvproj` project.
 */
export async function analyzeProjectMemory(projectPath, opts = {}) {
  const info = await readProjectInfo(projectPath);
  const name = info.outputName || path.basename(projectPath, path.extname(projectPath));
  const candidates = [
    path.join(info.projectDir, 'Listings', `${name}.m51`),
    path.join(info.projectDir, 'Objects', `${name}.m51`),
    path.join(info.projectDir, `${name}.m51`),
  ];

  let m51Path = '';
  for (const c of candidates) {
    if (await stat(c).catch(() => null)) {
      m51Path = c;
      break;
    }
  }
  if (!m51Path) {
    return {
      ok: false,
      error: `未找到 .m51 链接映射文件（请先编译工程）`,
      project: info.project,
      candidates,
    };
  }

  const m51Text = await readFile(m51Path, 'utf8');
  const summary = parseM51MemoryMap(m51Text, opts);
  const hexStat = info.hexPath ? await stat(info.hexPath).catch(() => null) : null;

  return {
    ok: true,
    project: info.project,
    device: info.device,
    m51Path,
    hexPath: info.hexPath || '',
    hexBytes: hexStat ? hexStat.size : 0,
    summary,
    reportMarkdown: renderMemoryReportMarkdown(summary),
  };
}
