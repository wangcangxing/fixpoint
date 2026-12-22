/**
 * Proteus SDF（ISIS Schematic Description Format）网表解析与分析。
 *
 * 纯 Node、零第三方依赖：解析 proteus-bridge 通过 Proteus "Tool > Netlist Compiler"
 * 导出的原生 SDF 网表（*PARTLIST / *NETLIST），给出器件/网络/引脚摘要与数据可支撑的
 * 问题清单（单节点/空网络、同网络重复节点、未接入任何网络的器件、MCU 引脚提取等）。
 *
 * 真实格式要点（见 keil-ide/verify/fixtures/proteus-lcd1602.sdf）：
 *   ISIS SCHEMATIC DESCRIPTION FORMAT 8.0
 *   =====================================
 *   Design:   xxx.pdsprj            （8 行头部元数据）
 *   ...
 *   *PROPERTIES,0
 *   *MODELDEFS,0
 *   *PARTLIST,<n>                   （随后 n 行：REF,LIB,VALUE,prop=val,...）
 *   *NETLIST,<m>                    （随后 m 个网络块：NETNAME[,CLASS=..] 网络头 + k 行节点）
 *   网络块节点行：REF,PINTYPE,PINNAME；网络标签/电源端子等单引脚伪器件只有 REF,PINTYPE 两列。
 *
 * 边界：SDF 的 *PARTLIST 不含器件引脚总数，因此不能判断“某器件少接了哪个引脚”，
 * 只能判断网表中实际出现的节点；“单节点网络”只表示该网络上没有其它节点。
 *
 * @module keil-netlist-analyze
 */

import fs from 'node:fs';

export const NETLIST_FORMAT = 'isis-sdf';

/** 拆一行 CSV 字段：尊重双引号（如 CONNECT="1,2"），并去掉字段外层引号。 */
function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '""';
        i += 1;
        continue;
      }
      inQuotes = !inQuotes;
      cur += ch;
      continue;
    }
    if (ch === ',' && !inQuotes) {
      out.push(stripQuotes(cur));
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(stripQuotes(cur));
  return out;
}

function stripQuotes(value) {
  let v = String(value == null ? '' : value).trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    v = v.slice(1, -1).replace(/""/g, '"');
  }
  return v;
}

/** 解析尾部的 key=value 属性（例如 CLASS=POWER、CONNECT="1,2"）。 */
function parseProps(tokens) {
  const props = {};
  for (const raw of tokens) {
    const token = String(raw == null ? '' : raw).trim();
    if (!token) continue;
    const eq = token.indexOf('=');
    if (eq < 0) {
      props[token] = true;
      continue;
    }
    const key = token.slice(0, eq).trim();
    if (!key) continue;
    props[key] = stripQuotes(token.slice(eq + 1));
  }
  return props;
}

const HEADER_KEY_MAP = {
  design: 'design',
  'doc. no.': 'docNo',
  'doc no.': 'docNo',
  docno: 'docNo',
  revision: 'revision',
  author: 'author',
  created: 'created',
  modified: 'modified',
};

function parseNonNegativeInt(text) {
  const t = String(text == null ? '' : text).trim();
  if (!/^\d+$/.test(t)) return null;
  return Number(t);
}

/**
 * 解析 Proteus 原生 ISIS SDF 网表文本。
 *
 * @param {string|Buffer} text SDF 文本（cp1252/ASCII 字节按 utf8 宽松解码）
 * @returns {{
 *   format: string, formatLine: string, version: string|null, meta: object,
 *   declared: { parts: number, nets: number },
 *   parts: Array<{ ref: string, device: string, value: string, props: object }>,
 *   nets: Array<{ name: string, nodeCount: number, props: object, nodes: Array<{ ref: string, pin: string|null, pinType: string }> }>,
 *   raw: string
 * }}
 * @throws {Error} 空文本、非 ISIS SDF、缺少 *PARTLIST/*NETLIST、段行数不符等
 */
export function parseProteusNetlist(text) {
  let source;
  if (typeof text === 'string') source = text;
  else if (Buffer.isBuffer(text)) source = text.toString('utf8');
  else throw new Error('Proteus 网表必须是文本（string 或 Buffer）');

  source = source.replace(/^\uFEFF/, '');
  const lines = source.split(/\r?\n/).map((line) => line.replace(/[ \t]+$/, ''));
  let i = 0;
  const skipBlank = () => {
    while (i < lines.length && !lines[i].trim()) i += 1;
  };

  skipBlank();
  if (i >= lines.length) throw new Error('Proteus 网表内容为空');

  const firstLine = lines[i].trim();
  const headMatch = /^ISIS\s+SCHEMATIC\s+DESCRIPTION\s+FORMAT(?:\s+([0-9][0-9A-Za-z.]*))?\s*$/i.exec(firstLine);
  if (!headMatch) {
    throw new Error(`不是 ISIS SDF 网表：首行应为 "ISIS SCHEMATIC DESCRIPTION FORMAT <版本>"，实际为 "${firstLine.slice(0, 80)}"`);
  }
  const version = headMatch[1] || null;
  i += 1;

  skipBlank();
  if (i < lines.length && /^=+$/.test(lines[i].trim())) i += 1;

  // 头部元数据（Design/Doc. no./Revision/Author/Created/Modified），直到第一个 * 段头
  const meta = {};
  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line) {
      i += 1;
      continue;
    }
    if (line.startsWith('*')) break;
    const m = /^([^:]+):\s*(.*)$/.exec(line);
    if (m) {
      const rawKey = m[1].trim().toLowerCase().replace(/\s+/g, ' ');
      const key = HEADER_KEY_MAP[rawKey] || rawKey;
      meta[key] = m[2].trim();
    }
    i += 1;
  }

  const parts = [];
  const nets = [];
  let partsDeclared = null;
  let netsDeclared = null;
  let sawPartlist = false;
  let sawNetlist = false;

  while (i < lines.length) {
    skipBlank();
    if (i >= lines.length) break;
    const lineNo = i + 1;
    const line = lines[i].trim();
    if (!line.startsWith('*')) {
      throw new Error(`第 ${lineNo} 行: 期望以 * 开头的段头，实际为 "${line.slice(0, 80)}"`);
    }
    const sm = /^\*([A-Za-z][A-Za-z0-9_]*)\s*,\s*(\d+)\s*$/.exec(line);
    if (!sm) throw new Error(`第 ${lineNo} 行: 无法解析的段头 "${line.slice(0, 80)}"`);
    const section = sm[1].toUpperCase();
    const count = Number(sm[2]);
    const headerNo = lineNo;
    i += 1;

    if (section === 'PARTLIST') {
      if (sawPartlist) throw new Error(`第 ${headerNo} 行: 重复的 *PARTLIST 段`);
      sawPartlist = true;
      partsDeclared = count;
      let read = 0;
      while (read < count) {
        skipBlank();
        if (i >= lines.length || lines[i].trim().startsWith('*')) {
          throw new Error(`第 ${headerNo} 行: *PARTLIST 声明 ${count} 个器件，但只找到 ${read} 行`);
        }
        const ln = i + 1;
        const fields = splitCsvLine(lines[i].trim());
        if (fields.length < 2 || !fields[0]) {
          throw new Error(`第 ${ln} 行: 器件记录至少需要 ref,device 两列`);
        }
        const [ref, device, value = ''] = fields;
        parts.push({ ref, device, value, props: parseProps(fields.slice(3)) });
        i += 1;
        read += 1;
      }
      continue;
    }

    if (section === 'NETLIST') {
      if (sawNetlist) throw new Error(`第 ${headerNo} 行: 重复的 *NETLIST 段`);
      sawNetlist = true;
      netsDeclared = count;
      let read = 0;
      while (read < count) {
        skipBlank();
        if (i >= lines.length || lines[i].trim().startsWith('*')) {
          throw new Error(`第 ${headerNo} 行: *NETLIST 声明 ${count} 个网络，但只找到 ${read} 个`);
        }
        const netLineNo = i + 1;
        const hdr = splitCsvLine(lines[i].trim());
        if (hdr.length < 2 || !hdr[0]) {
          throw new Error(`第 ${netLineNo} 行: 网络头至少需要 name,nodecount 两列`);
        }
        const name = hdr[0];
        const nodeCount = parseNonNegativeInt(hdr[1]);
        if (nodeCount === null) {
          throw new Error(`第 ${netLineNo} 行: 网络 ${name} 的节点数不是非负整数（"${hdr[1]}"）`);
        }
        const netProps = parseProps(hdr.slice(2));
        i += 1;

        const nodes = [];
        while (nodes.length < nodeCount) {
          skipBlank();
          if (i >= lines.length || lines[i].trim().startsWith('*')) {
            throw new Error(`第 ${netLineNo} 行: 网络 ${name} 声明 ${nodeCount} 个节点，但只找到 ${nodes.length} 个`);
          }
          const ln = i + 1;
          const nf = splitCsvLine(lines[i].trim());
          if (nf.length < 2 || !nf[0] || !nf[1]) {
            throw new Error(`第 ${ln} 行: 节点记录至少需要 ref,pinType 两列`);
          }
          // 单引脚伪器件（网络标签/电源端子）只有 REF,PINTYPE 两列，PINNAME 缺省为 null
          nodes.push({ ref: nf[0], pin: nf.length >= 3 ? nf[2] : null, pinType: nf[1] });
          i += 1;
        }
        nets.push({ name, nodeCount, props: netProps, nodes });
        read += 1;
      }
      continue;
    }

    // 其它段（*PROPERTIES / *MODELDEFS / 未来扩展）：按声明行数跳过非空行
    let skipped = 0;
    while (skipped < count) {
      skipBlank();
      if (i >= lines.length || lines[i].trim().startsWith('*')) break;
      i += 1;
      skipped += 1;
    }
  }

  if (!sawPartlist) throw new Error('网表缺少 *PARTLIST 段');
  if (!sawNetlist) throw new Error('网表缺少 *NETLIST 段');

  return {
    format: NETLIST_FORMAT,
    formatLine: firstLine,
    version,
    meta,
    declared: { parts: partsDeclared, nets: netsDeclared },
    parts,
    nets,
    raw: source,
  };
}

function nodeKey(node) {
  const id = node && node.pin != null ? node.pin : (node ? node.pinType : '');
  return `${node && node.ref != null ? node.ref : ''}\u0000${id == null ? '' : id}`;
}

function nodeLabel(node) {
  if (node.pin != null && node.pin !== '') return `${node.ref}:${node.pin}`;
  return `${node.ref}(${node.pinType || '?'})`;
}

function isParsedNetlist(value) {
  return Boolean(value) && typeof value === 'object' && !Buffer.isBuffer(value)
    && Array.isArray(value.parts) && Array.isArray(value.nets);
}

/**
 * 解析并分析 Proteus 网表。
 *
 * @param {string|Buffer|object} input SDF 文本 / Buffer，或 parseProteusNetlist 的返回值
 * @param {{ mcuRef?: string|null }} [options] mcuRef 默认 'U1'；传 null/'' 可关闭 MCU 提取
 * @returns {{
 *   ok: true, format: string, meta: object,
 *   parts: Array<object>, nets: Array<object>,
 *   summary: { parts: number, nets: number, pinCount: number, singleNodeNets: number, emptyNets: number, duplicateNodes: number, connectedParts: number, terminalRefs: number },
 *   issues: Array<{ severity: 'error'|'warn'|'info', code: string, message: string, details?: object }>,
 *   mcu: { ref: string, pins: Array<{ pin: string|null, pinType: string|null, net: string }> } | null
 * } | { ok: false, error: string }}
 */
export function analyzeNetlist(input, options = {}) {
  const { mcuRef = 'U1' } = options || {};
  let parsed;
  try {
    parsed = isParsedNetlist(input) ? input : parseProteusNetlist(input);
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }

  const parts = Array.isArray(parsed.parts) ? parsed.parts : [];
  const nets = Array.isArray(parsed.nets) ? parsed.nets : [];
  const format = parsed.format || NETLIST_FORMAT;
  const partRefs = new Set(parts.map((p) => p && p.ref).filter(Boolean));
  const connectedRefs = new Set();
  const issues = [];

  let pinCount = 0;
  let singleNodeNets = 0;
  let emptyNets = 0;
  let duplicateNodes = 0;

  for (const net of nets) {
    const nodes = Array.isArray(net.nodes) ? net.nodes : [];
    const netName = net.name != null ? String(net.name) : '';
    pinCount += nodes.length;
    for (const node of nodes) {
      if (node && node.ref != null) connectedRefs.add(node.ref);
    }

    if (nodes.length === 0) {
      emptyNets += 1;
      issues.push({
        severity: 'warn',
        code: 'SINGLE_NODE_NET',
        message: `网络 ${netName} 没有节点`,
        details: { net: netName, nodeCount: 0 },
      });
    } else if (nodes.length === 1) {
      singleNodeNets += 1;
      const only = nodes[0];
      issues.push({
        severity: 'warn',
        code: 'SINGLE_NODE_NET',
        message: `网络 ${netName} 只有 1 个节点（${nodeLabel(only)}），未连接到其它节点`,
        details: { net: netName, nodeCount: 1, ref: only.ref, pin: only.pin == null ? null : only.pin, pinType: only.pinType == null ? null : only.pinType },
      });
    }

    // 同一网络内重复节点（按 ref + pin；无 pin 名的端子按 ref + pinType）
    const seen = new Map();
    for (const node of nodes) {
      const key = nodeKey(node);
      if (!seen.has(key)) seen.set(key, { node, count: 0 });
      seen.get(key).count += 1;
    }
    for (const { node, count } of seen.values()) {
      if (count <= 1) continue;
      duplicateNodes += count - 1;
      issues.push({
        severity: 'warn',
        code: 'DUPLICATE_NODE',
        message: `网络 ${netName} 中节点 ${nodeLabel(node)} 重复出现 ${count} 次`,
        details: { net: netName, ref: node.ref, pin: node.pin == null ? null : node.pin, pinType: node.pinType == null ? null : node.pinType, count },
      });
    }
  }

  // *PARTLIST 中存在、但未出现在任何网络节点中的器件
  const reportedParts = new Set();
  for (const part of parts) {
    if (!part || !part.ref || reportedParts.has(part.ref)) continue;
    if (connectedRefs.has(part.ref)) continue;
    reportedParts.add(part.ref);
    const desc = [part.device, part.value].filter(Boolean).join(' ');
    issues.push({
      severity: 'warn',
      code: 'UNCONNECTED_PART',
      message: `器件 ${part.ref}${desc ? `（${desc}）` : ''}未出现在任何网络中`,
      details: { ref: part.ref, device: part.device || null, value: part.value == null ? null : part.value },
    });
  }

  // MCU 引脚提取
  let mcu = null;
  const wantMcu = typeof mcuRef === 'string' ? mcuRef.trim() : '';
  if (wantMcu) {
    const pins = [];
    const dangling = [];
    for (const net of nets) {
      const nodes = Array.isArray(net.nodes) ? net.nodes : [];
      const netName = net.name != null ? String(net.name) : '';
      for (const node of nodes) {
        if (!node || node.ref !== wantMcu) continue;
        const entry = {
          pin: node.pin != null ? node.pin : (node.pinType != null ? node.pinType : null),
          pinType: node.pinType != null ? node.pinType : null,
          net: netName,
        };
        pins.push(entry);
        if (nodes.length <= 1) dangling.push(entry);
      }
    }
    const partHit = parts.some((p) => p && p.ref === wantMcu);
    if (!partHit && pins.length === 0) {
      issues.push({
        severity: 'info',
        code: 'MCU_NOT_FOUND',
        message: `网表中未找到 MCU 器件 ${wantMcu}`,
        details: { ref: wantMcu },
      });
      mcu = null;
    } else {
      mcu = { ref: wantMcu, pins };
      if (dangling.length) {
        const names = dangling.map((p) => (p.pin == null ? '?' : p.pin));
        const preview = names.slice(0, 16).join(', ') + (names.length > 16 ? ` 等 ${names.length} 个` : '');
        issues.push({
          severity: 'info',
          code: 'MCU_UNCONNECTED_PINS',
          message: `${wantMcu} 有 ${dangling.length} 个引脚所在网络只有该引脚自己：${preview}`,
          details: { ref: wantMcu, count: dangling.length, pins: dangling },
        });
      }
    }
  }

  const terminalRefs = [...connectedRefs].filter((ref) => !partRefs.has(ref));
  const summary = {
    parts: parts.length,
    nets: nets.length,
    pinCount,
    singleNodeNets,
    emptyNets,
    duplicateNodes,
    connectedParts: parts.filter((p) => p && connectedRefs.has(p.ref)).length,
    terminalRefs: terminalRefs.length,
  };

  return {
    ok: true,
    format,
    meta: parsed.meta && typeof parsed.meta === 'object' ? parsed.meta : {},
    parts,
    nets,
    summary,
    issues,
    mcu,
  };
}

/**
 * 读取并分析网表文件。读文件失败或解析失败都返回 `{ ok:false, error }`，不抛异常。
 *
 * @param {string} filePath
 * @param {{ mcuRef?: string|null }} [options]
 * @returns {object} analyzeNetlist 的结果（附带 filePath；成功时附带 bytes）
 */
export function analyzeNetlistFile(filePath, options = {}) {
  const shownPath = typeof filePath === 'string' ? filePath : String(filePath == null ? '' : filePath);
  let buffer;
  try {
    if (typeof filePath !== 'string' || !filePath.trim()) throw new Error('未提供网表文件路径');
    buffer = fs.readFileSync(filePath);
  } catch (err) {
    const detail = err && err.message ? err.message : String(err);
    return { ok: false, error: `读取网表文件失败: ${detail}`, filePath: shownPath };
  }
  const result = analyzeNetlist(buffer.toString('utf8'), options);
  return { ...result, filePath: shownPath, bytes: buffer.length };
}

/**
 * 把 analyzeNetlist / analyzeNetlistFile 的结果格式化为多行文本（可直接嵌入 Markdown）。
 *
 * @param {object|null|undefined} analysis
 * @returns {string}
 */
export function formatNetlistSummary(analysis) {
  if (!analysis || typeof analysis !== 'object') return '（无网表分析结果）';
  if (analysis.ok === false) return `Proteus 网表分析不可用: ${analysis.error || '未知错误'}`;
  if (analysis.ok !== true) return '（无网表分析结果）';

  const s = analysis.summary || {};
  const issues = Array.isArray(analysis.issues) ? analysis.issues : [];
  const bySeverity = { error: 0, warn: 0, info: 0 };
  for (const issue of issues) {
    if (issue && Object.prototype.hasOwnProperty.call(bySeverity, issue.severity)) bySeverity[issue.severity] += 1;
  }

  const lines = [];
  lines.push(
    `Proteus 网表分析（${analysis.format || NETLIST_FORMAT}）: ${s.parts ?? 0} 器件，${s.nets ?? 0} 网络，${s.pinCount ?? 0} 引脚节点，`
    + `${issues.length} 个问题（error ${bySeverity.error} / warn ${bySeverity.warn} / info ${bySeverity.info}）`,
  );
  if (analysis.filePath) lines.push(`文件: ${analysis.filePath}${Number.isFinite(analysis.bytes) ? `（${analysis.bytes} 字节）` : ''}`);

  const extra = [];
  if (s.singleNodeNets) extra.push(`单节点网络 ${s.singleNodeNets}`);
  if (s.emptyNets) extra.push(`空网络 ${s.emptyNets}`);
  if (s.duplicateNodes) extra.push(`重复节点 ${s.duplicateNodes}`);
  if (s.terminalRefs) extra.push(`网络标签/电源端子 ${s.terminalRefs}`);
  if (extra.length) lines.push(`结构提示: ${extra.join('，')}`);

  if (analysis.mcu) {
    const pins = Array.isArray(analysis.mcu.pins) ? analysis.mcu.pins : [];
    const mcuDangling = issues
      .filter((it) => it && it.code === 'MCU_UNCONNECTED_PINS' && it.details && it.details.ref === analysis.mcu.ref)
      .reduce((max, it) => Math.max(max, Number(it.details.count) || 0), 0);
    lines.push(`MCU ${analysis.mcu.ref}: ${pins.length} 个引脚出现在网表中${mcuDangling ? `（其中 ${mcuDangling} 个引脚所在网络只有它自己）` : ''}`);
  } else if (issues.some((it) => it && it.code === 'MCU_NOT_FOUND')) {
    const nf = issues.find((it) => it && it.code === 'MCU_NOT_FOUND');
    lines.push(`MCU: 未找到（${nf.details && nf.details.ref ? nf.details.ref : '未知 ref'}）`);
  }

  if (!issues.length) {
    lines.push('问题: 未发现单节点网络、重复节点或未连接器件');
  } else {
    lines.push('问题列表:');
    for (const issue of issues.slice(0, 10)) {
      lines.push(`  - [${issue.severity}] ${issue.code}: ${issue.message}`);
    }
    if (issues.length > 10) lines.push(`  - ... 其余 ${issues.length - 10} 条`);
  }
  return lines.join('\n');
}

export default {
  NETLIST_FORMAT,
  parseProteusNetlist,
  analyzeNetlist,
  analyzeNetlistFile,
  formatNetlistSummary,
};
