#!/usr/bin/env node
/**
 * Unit tests for keil-netlist-analyze.mjs.
 *
 * Real fixture: keil-ide/verify/fixtures/proteus-lcd1602.sdf
 *   Exported by Proteus 8.11 (Tool > Netlist Compiler, SDF) from the sample project
 *   "8051 with LCD1602 LCD controller/LCD1602.pdsprj" via proteus-bridge CLI.
 *   Actual contents: 11 parts, 41 nets, 93 node entries, 23 single-node nets, MCU ref U1 (40 pin entries).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NETLIST_FORMAT,
  parseProteusNetlist,
  analyzeNetlist,
  analyzeNetlistFile,
  formatNetlistSummary,
} from '../../keil-netlist-analyze.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(HERE, 'fixtures', 'proteus-lcd1602.sdf');
const FIXTURE_TEXT = fs.readFileSync(FIXTURE_PATH, 'utf8');
const FIXTURE_BYTES = fs.statSync(FIXTURE_PATH).size;

const HEADER = [
  'ISIS SCHEMATIC DESCRIPTION FORMAT 8.0',
  '=====================================',
  'Design:   synthetic.pdsprj',
  'Doc. no.: <NONE>',
  'Revision: <NONE>',
  'Author:   <NONE>',
  'Created:  2026/1/1',
  'Modified: 2026/1/1',
  '',
  '*PROPERTIES,0',
  '',
  '*MODELDEFS,0',
  '',
];

/** Build a minimal SDF text in the real format: parts = PARTLIST lines, nets = [{ name, count, nodes }]. */
function buildSdf({ parts = [], nets = [], newline = '\n' } = {}) {
  const lines = [...HEADER];
  lines.push(`*PARTLIST,${parts.length}`);
  lines.push(...parts);
  lines.push('');
  lines.push(`*NETLIST,${nets.length}`);
  for (const net of nets) {
    const count = net.count === undefined ? net.nodes.length : net.count;
    lines.push(net.className ? `${net.name},${count},CLASS=${net.className}` : `${net.name},${count}`);
    lines.push(...(net.nodes || []));
    lines.push('');
  }
  return lines.join(newline);
}

const codesOf = (result) => (result.issues || []).map((it) => it.code);
const issuesByCode = (result, code) => (result.issues || []).filter((it) => it.code === code);

test('real fixture: parseProteusNetlist reads header, parts (with quoted comma props), nets and pseudo nodes', () => {
  const parsed = parseProteusNetlist(FIXTURE_TEXT);

  assert.equal(parsed.format, NETLIST_FORMAT);
  assert.equal(parsed.format, 'isis-sdf');
  assert.equal(parsed.version, '8.0');
  assert.equal(parsed.meta.design, 'LCD1602.pdsprj');
  assert.equal(parsed.meta.docNo, '<NONE>');
  assert.equal(parsed.meta.created, '2012/6/21');
  assert.equal(parsed.meta.modified, '2013/10/3');
  assert.deepEqual(parsed.declared, { parts: 11, nets: 41 });

  // Real counts: 11 parts, 41 nets, 93 total node entries, 23 single-node nets.
  assert.equal(parsed.parts.length, 11);
  assert.equal(parsed.nets.length, 41);
  assert.equal(parsed.nets.reduce((sum, net) => sum + net.nodes.length, 0), 93);
  assert.equal(parsed.nets.filter((net) => net.nodes.length === 1).length, 23);
  for (const net of parsed.nets) {
    assert.equal(net.nodes.length, net.nodeCount, `net ${net.name} node count`);
  }

  const u1 = parsed.parts.find((p) => p.ref === 'U1');
  assert.equal(u1.device, 'AT89C51');
  assert.equal(u1.value, 'AT89C51');
  assert.equal(u1.props.PROGRAM, 'D:/program/keil-ai-loop/demo/Objects/led.hex');
  assert.equal(u1.props.CLOCK, '12000000');
  assert.equal(u1.props.PACKAGE, 'DIL40');

  // Quoted attribute containing a comma must survive CSV splitting.
  const r7 = parsed.parts.find((p) => p.ref === 'R7');
  assert.equal(r7.device, 'RES');
  assert.equal(r7.value, '220');
  assert.equal(r7.props.CONNECT, '1,2');
  assert.equal(r7.props.PACKAGE, 'RES40');

  const button = parsed.parts.find((p) => p.ref === 'BUTTON#000B');
  assert.equal(button.device, 'BUTTON');
  assert.equal(button.value, '');
  assert.equal(button.props['R(0)'], '100M');

  const c1 = parsed.parts.find((p) => p.ref === 'C1');
  assert.deepEqual(c1, { ref: 'C1', device: 'CAP', value: '30pF', props: { EID: '4', PACKAGE: 'CAP10' } });

  // Unnamed net #00000 -> XTAL2 / C1 pin 1 / X1 pin 2
  const xtal2 = parsed.nets.find((n) => n.name === '#00000');
  assert.deepEqual(xtal2.props, {});
  assert.deepEqual(xtal2.nodes, [
    { ref: 'U1', pin: 'XTAL2', pinType: 'OP' },
    { ref: 'C1', pin: '1', pinType: 'PS' },
    { ref: 'X1', pin: '2', pinType: 'PS' },
  ]);

  // Power nets carry CLASS=POWER; GND/VCC terminal nodes have two columns only -> pin: null, pinType kept.
  const gnd = parsed.nets.find((n) => n.name === 'GND');
  assert.equal(gnd.nodeCount, 7);
  assert.deepEqual(gnd.props, { CLASS: 'POWER' });
  assert.deepEqual(gnd.nodes[0], { ref: 'GND', pin: null, pinType: 'PR' });
  assert.ok(gnd.nodes.some((n) => n.ref === 'U1' && n.pin === 'GND' && n.pinType === 'PP'));
  assert.ok(gnd.nodes.some((n) => n.ref === 'LCD1' && n.pin === 'VSS' && n.pinType === 'PS'));

  const vcc = parsed.nets.find((n) => n.name === 'VCC/VDD');
  assert.equal(vcc.nodeCount, 8);
  assert.deepEqual(vcc.props, { CLASS: 'POWER' });
  assert.deepEqual(vcc.nodes[0], { ref: 'VCC', pin: null, pinType: 'PT' });
  assert.ok(vcc.nodes.some((n) => n.ref === 'U1' && n.pin === 'VCC' && n.pinType === 'PP'));
  assert.ok(vcc.nodes.some((n) => n.ref === 'U1' && n.pin === '$EA$' && n.pinType === 'IP'));

  // Net label pseudo part: two columns, pin null, pinType LBL.
  const d7 = parsed.nets.find((n) => n.name === 'D7');
  assert.deepEqual(d7.nodes, [
    { ref: 'D7', pin: null, pinType: 'LBL' },
    { ref: 'LCD1', pin: 'D7', pinType: 'PS' },
    { ref: 'RP1', pin: 'R8', pinType: 'PS' },
    { ref: 'U1', pin: 'P0.7/AD7', pinType: 'IO' },
  ]);

  // Buffer input decodes identically.
  assert.deepEqual(parseProteusNetlist(Buffer.from(FIXTURE_TEXT, 'utf8')).parts, parsed.parts);
});

test('real fixture: analyzeNetlist summary, SINGLE_NODE_NET issues and MCU U1 pin extraction', () => {
  const textResult = analyzeNetlist(FIXTURE_TEXT);
  const parsed = parseProteusNetlist(FIXTURE_TEXT);
  const objectResult = analyzeNetlist(parsed);
  const bufferResult = analyzeNetlist(Buffer.from(FIXTURE_TEXT, 'utf8'));

  assert.equal(textResult.ok, true);
  assert.equal(textResult.format, 'isis-sdf');
  assert.deepEqual(textResult.summary, {
    parts: 11,
    nets: 41,
    pinCount: 93,
    singleNodeNets: 23,
    emptyNets: 0,
    duplicateNodes: 0,
    connectedParts: 11,
    terminalRefs: 14,
  });
  // Same numbers whether input is text, Buffer, or a parse result.
  assert.deepEqual(objectResult.summary, textResult.summary);
  assert.deepEqual(bufferResult.summary, textResult.summary);
  assert.equal(objectResult.issues.length, textResult.issues.length);
  assert.equal(textResult.parts.length, 11);
  assert.equal(textResult.nets.length, 41);

  // 23 single-node nets (all U1 pins) + 1 aggregate MCU info; nothing invented.
  assert.equal(textResult.issues.length, 24);
  assert.deepEqual(codesOf(textResult).reduce((acc, code) => ({ ...acc, [code]: (acc[code] || 0) + 1 }), {}), {
    SINGLE_NODE_NET: 23,
    MCU_UNCONNECTED_PINS: 1,
  });
  assert.equal(textResult.issues.some((it) => it.severity === 'error'), false);
  const single = issuesByCode(textResult, 'SINGLE_NODE_NET');
  assert.equal(single.length, 23);
  for (const issue of single) {
    assert.equal(issue.severity, 'warn');
    assert.ok(issue.message.includes(issue.details.net), `message names net ${issue.details.net}`);
    assert.equal(issue.details.nodeCount, 1);
    assert.equal(issue.details.ref, 'U1');
    assert.equal(typeof issue.details.pin, 'string');
  }
  assert.ok(single.some((it) => it.details.net === '#00002' && it.details.pin === 'ALE'));
  assert.ok(single.some((it) => it.details.net === '#00004' && it.details.pin === '$PSEN$'));
  assert.equal(issuesByCode(textResult, 'DUPLICATE_NODE').length, 0);
  assert.equal(issuesByCode(textResult, 'UNCONNECTED_PART').length, 0);
  assert.equal(issuesByCode(textResult, 'MCU_NOT_FOUND').length, 0);

  // MCU U1: 40 pin entries across 17 multi-node nets + 23 single-node nets.
  assert.equal(textResult.mcu.ref, 'U1');
  assert.equal(textResult.mcu.pins.length, 40);
  const mcuPin = (name) => textResult.mcu.pins.find((p) => p.pin === name);
  assert.deepEqual(mcuPin('XTAL2'), { pin: 'XTAL2', pinType: 'OP', net: '#00000' });
  assert.deepEqual(mcuPin('RST'), { pin: 'RST', pinType: 'IP', net: '#00005' });
  assert.deepEqual(mcuPin('P1.0'), { pin: 'P1.0', pinType: 'IO', net: '#00014' });
  assert.deepEqual(mcuPin('P0.7/AD7'), { pin: 'P0.7/AD7', pinType: 'IO', net: 'D7' });
  assert.deepEqual(mcuPin('P2.0/A8'), { pin: 'P2.0/A8', pinType: 'IO', net: 'RS' });
  assert.deepEqual(mcuPin('GND'), { pin: 'GND', pinType: 'PP', net: 'GND' });
  assert.deepEqual(mcuPin('VCC'), { pin: 'VCC', pinType: 'PP', net: 'VCC/VDD' });
  assert.deepEqual(mcuPin('$EA$'), { pin: '$EA$', pinType: 'IP', net: 'VCC/VDD' });

  const mcuDangling = issuesByCode(textResult, 'MCU_UNCONNECTED_PINS');
  assert.equal(mcuDangling.length, 1);
  assert.equal(mcuDangling[0].severity, 'info');
  assert.equal(mcuDangling[0].details.ref, 'U1');
  assert.equal(mcuDangling[0].details.count, 23);
  assert.equal(mcuDangling[0].details.pins.length, 23);
  assert.ok(mcuDangling[0].details.pins.some((p) => p.pin === 'ALE' && p.net === '#00002'));
  assert.ok(mcuDangling[0].message.includes('U1') && mcuDangling[0].message.includes('23'));
});

test('synthetic netlist: SINGLE_NODE_NET (1 and 0 nodes), DUPLICATE_NODE, UNCONNECTED_PART and dangling MCU pin', () => {
  const sdf = buildSdf({
    parts: [
      'U1,AT89C51,AT89C51,EID=1,PACKAGE=DIL40',
      'R1,RES,1k,EID=2',
      'R2,RES,1k,EID=3',
      'U9,AT89C51,AT89C51,EID=9',
    ],
    nets: [
      { name: '#00001', nodes: ['U1,IO,P1.0'] },
      { name: 'N1', nodes: ['U1,IO,P1.1', 'R1,PS,1'] },
      { name: 'N2', nodes: ['U1,IO,P1.2', 'U1,IO,P1.2'] },
      { name: 'N3', nodes: [] },
      { name: 'N4', nodes: ['U1,IO,P1.3', 'R1,PS,2', 'R1,PS,2'] },
    ],
  });

  const result = analyzeNetlist(sdf);
  assert.equal(result.ok, true);
  assert.equal(result.format, 'isis-sdf');
  assert.deepEqual(result.summary, {
    parts: 4,
    nets: 5,
    pinCount: 8,
    singleNodeNets: 1,
    emptyNets: 1,
    duplicateNodes: 2,
    connectedParts: 2,
    terminalRefs: 0,
  });

  const single = issuesByCode(result, 'SINGLE_NODE_NET');
  assert.equal(single.length, 2);
  for (const issue of single) assert.equal(issue.severity, 'warn');
  assert.deepEqual(single[0], {
    severity: 'warn',
    code: 'SINGLE_NODE_NET',
    message: '网络 #00001 只有 1 个节点（U1:P1.0），未连接到其它节点',
    details: { net: '#00001', nodeCount: 1, ref: 'U1', pin: 'P1.0', pinType: 'IO' },
  });
  assert.deepEqual(single[1], {
    severity: 'warn',
    code: 'SINGLE_NODE_NET',
    message: '网络 N3 没有节点',
    details: { net: 'N3', nodeCount: 0 },
  });

  const dups = issuesByCode(result, 'DUPLICATE_NODE');
  assert.equal(dups.length, 2);
  for (const issue of dups) assert.equal(issue.severity, 'warn');
  assert.deepEqual(dups[0].details, { net: 'N2', ref: 'U1', pin: 'P1.2', pinType: 'IO', count: 2 });
  assert.equal(dups[0].message, '网络 N2 中节点 U1:P1.2 重复出现 2 次');
  assert.deepEqual(dups[1].details, { net: 'N4', ref: 'R1', pin: '2', pinType: 'PS', count: 2 });

  const unconnected = issuesByCode(result, 'UNCONNECTED_PART');
  assert.equal(unconnected.length, 2);
  assert.deepEqual(unconnected.map((it) => it.details.ref), ['R2', 'U9']);
  for (const issue of unconnected) assert.equal(issue.severity, 'warn');
  assert.equal(unconnected[0].message, '器件 R2（RES 1k）未出现在任何网络中');

  // MCU U1: P1.0 is dangling (single-node net); duplicated P1.2 appears twice in mcu.pins.
  assert.equal(result.mcu.ref, 'U1');
  assert.equal(result.mcu.pins.length, 5);
  assert.deepEqual(result.mcu.pins.map((p) => p.pin), ['P1.0', 'P1.1', 'P1.2', 'P1.2', 'P1.3']);
  const mcuDangling = issuesByCode(result, 'MCU_UNCONNECTED_PINS');
  assert.equal(mcuDangling.length, 1);
  assert.equal(mcuDangling[0].severity, 'info');
  assert.equal(mcuDangling[0].details.count, 1);
  assert.deepEqual(mcuDangling[0].details.pins, [{ pin: 'P1.0', pinType: 'IO', net: '#00001' }]);

  // LF-only text is accepted as well (real fixture is CRLF).
  assert.ok(sdf.includes('\n') && !sdf.includes('\r\n'));
});

test('MCU handling: MCU_NOT_FOUND info, disabled extraction, and part present without net nodes', () => {
  // Real fixture but asking for a ref that does not exist.
  const missing = analyzeNetlist(FIXTURE_TEXT, { mcuRef: 'U7' });
  assert.equal(missing.ok, true);
  assert.equal(missing.mcu, null);
  const notFound = issuesByCode(missing, 'MCU_NOT_FOUND');
  assert.equal(notFound.length, 1);
  assert.equal(notFound[0].severity, 'info');
  assert.equal(notFound[0].details.ref, 'U7');
  assert.ok(notFound[0].message.includes('U7'));
  assert.equal(issuesByCode(missing, 'MCU_UNCONNECTED_PINS').length, 0);
  assert.equal(issuesByCode(missing, 'SINGLE_NODE_NET').length, 23);

  // mcuRef null disables MCU extraction without emitting MCU_NOT_FOUND.
  const disabled = analyzeNetlist(FIXTURE_TEXT, { mcuRef: null });
  assert.equal(disabled.ok, true);
  assert.equal(disabled.mcu, null);
  assert.equal(codesOf(disabled).includes('MCU_NOT_FOUND'), false);
  assert.equal(codesOf(disabled).includes('MCU_UNCONNECTED_PINS'), false);
  assert.equal(disabled.issues.length, 23);

  // Synthetic: U9 exists in *PARTLIST but has no nodes -> mcu { ref, pins: [] }, UNCONNECTED_PART still reported.
  const sdf = buildSdf({
    parts: ['U1,AT89C51,AT89C51,EID=1', 'R1,RES,1k,EID=2', 'U9,AT89C51,AT89C51,EID=9'],
    nets: [{ name: 'N1', nodes: ['U1,IO,P1.0', 'R1,PS,1'] }],
  });
  const bare = analyzeNetlist(sdf, { mcuRef: 'U9' });
  assert.equal(bare.ok, true);
  assert.deepEqual(bare.mcu, { ref: 'U9', pins: [] });
  assert.equal(issuesByCode(bare, 'MCU_NOT_FOUND').length, 0);
  assert.equal(issuesByCode(bare, 'MCU_UNCONNECTED_PINS').length, 0);
  assert.deepEqual(issuesByCode(bare, 'UNCONNECTED_PART').map((it) => it.details.ref), ['U9']);
  // Default option is still mcuRef 'U1'.
  assert.equal(analyzeNetlist(sdf).mcu.ref, 'U1');
});

test('parseProteusNetlist / analyzeNetlist reject empty and malformed input', () => {
  assert.throws(() => parseProteusNetlist(''), /内容为空/);
  assert.throws(() => parseProteusNetlist(' \r\n\t\r\n '), /内容为空/);
  assert.throws(() => parseProteusNetlist('hello world'), /不是 ISIS SDF 网表/);
  assert.throws(() => parseProteusNetlist(null), /必须是文本/);
  assert.throws(() => parseProteusNetlist(42), /必须是文本/);

  const headerOnly = [...HEADER, '*PARTLIST,0', ''].join('\r\n');
  assert.throws(() => parseProteusNetlist(headerOnly), /缺少 \*NETLIST/);
  const noPartlist = [...HEADER, '*NETLIST,0', ''].join('\r\n');
  assert.throws(() => parseProteusNetlist(noPartlist), /缺少 \*PARTLIST/);

  // Declared part count larger than actual lines before next section.
  const shortParts = [...HEADER, '*PARTLIST,3', 'R1,RES,1k', 'R2,RES,1k', '', '*NETLIST,0', ''].join('\r\n');
  assert.throws(() => parseProteusNetlist(shortParts), /声明 3 个器件，但只找到 2 行/);

  // Declared node count larger than actual lines.
  const shortNodes = buildSdf({
    parts: ['U1,AT89C51,AT89C51'],
    nets: [{ name: 'N1', count: 3, nodes: ['U1,IO,P1.0', 'U1,IO,P1.1'] }],
  });
  assert.throws(() => parseProteusNetlist(shortNodes), /网络 N1 声明 3 个节点，但只找到 2 个/);

  // Non-numeric node count.
  const badCount = [...HEADER, '*PARTLIST,0', '', '*NETLIST,1', 'N1,x', ''].join('\r\n');
  assert.throws(() => parseProteusNetlist(badCount), /节点数不是非负整数/);

  // Unexpected trailing junk after the declared tables.
  const junk = buildSdf({ parts: ['R1,RES,1k'], nets: [] }) + '\ngarbage line\n';
  assert.throws(() => parseProteusNetlist(junk), /期望以 \* 开头的段头/);

  // analyzeNetlist never throws on bad input; it returns { ok:false, error }.
  for (const bad of ['', 'not a netlist', headerOnly, null, undefined, 123]) {
    const result = analyzeNetlist(bad);
    assert.equal(result.ok, false);
    assert.equal(typeof result.error, 'string');
    assert.ok(result.error.length > 0);
  }
  assert.match(analyzeNetlist('').error, /内容为空/);
  assert.match(analyzeNetlist('not a netlist').error, /不是 ISIS SDF 网表/);
});

test('analyzeNetlistFile: reads the real fixture and reports missing files as ok:false', () => {
  const result = analyzeNetlistFile(FIXTURE_PATH);
  assert.equal(result.ok, true);
  assert.equal(result.filePath, FIXTURE_PATH);
  assert.equal(result.bytes, FIXTURE_BYTES);
  assert.equal(FIXTURE_BYTES, 2712);
  assert.deepEqual(result.summary, {
    parts: 11,
    nets: 41,
    pinCount: 93,
    singleNodeNets: 23,
    emptyNets: 0,
    duplicateNodes: 0,
    connectedParts: 11,
    terminalRefs: 14,
  });
  assert.equal(result.issues.length, 24);
  assert.equal(result.mcu.ref, 'U1');
  assert.equal(result.mcu.pins.length, 40);
  assert.equal(formatNetlistSummary(result).includes('文件:'), true);

  // Options are forwarded (MCU ref override).
  const otherMcu = analyzeNetlistFile(FIXTURE_PATH, { mcuRef: 'U7' });
  assert.equal(otherMcu.ok, true);
  assert.equal(otherMcu.mcu, null);
  assert.equal(issuesByCode(otherMcu, 'MCU_NOT_FOUND').length, 1);

  const missingPath = path.join(HERE, 'fixtures', 'does-not-exist-9f3a.sdf');
  const missing = analyzeNetlistFile(missingPath);
  assert.equal(missing.ok, false);
  assert.equal(missing.filePath, missingPath);
  assert.match(missing.error, /读取网表文件失败/);
  assert.equal(missing.summary, undefined);
  assert.equal(missing.issues, undefined);

  const blankPath = analyzeNetlistFile('');
  assert.equal(blankPath.ok, false);
  assert.match(blankPath.error, /读取网表文件失败/);

  // Reading a directory (a real path that is not a readable text file) also fails cleanly.
  const dirResult = analyzeNetlistFile(path.dirname(FIXTURE_PATH));
  assert.equal(dirResult.ok, false);
  assert.equal(typeof dirResult.error, 'string');
});

test('formatNetlistSummary: renders multi-line report for real/synthetic results and failure text', () => {
  const result = analyzeNetlistFile(FIXTURE_PATH);
  const text = formatNetlistSummary(result);
  const lines = text.split('\n');
  assert.ok(lines.length > 5, 'multi-line output');
  assert.match(lines[0], /Proteus 网表分析（isis-sdf）: 11 器件，41 网络，93 引脚节点，24 个问题（error 0 \/ warn 23 \/ info 1）/);
  assert.ok(text.includes(`文件: ${FIXTURE_PATH}（2712 字节）`));
  assert.ok(text.includes('结构提示: 单节点网络 23，网络标签/电源端子 14'));
  assert.ok(text.includes('MCU U1: 40 个引脚出现在网表中（其中 23 个引脚所在网络只有它自己）'));
  // 10 issue lines shown, the rest collapsed to a remainder line.
  const issueLines = lines.filter((l) => l.startsWith('  - ['));
  assert.equal(issueLines.length, 10);
  assert.ok(issueLines[0].includes('[warn] SINGLE_NODE_NET: 网络 #00002 只有 1 个节点（U1:ALE）'));
  assert.ok(text.includes('  - ... 其余 14 条'));

  // Synthetic result exposes UNCONNECTED_PART / DUPLICATE_NODE / MCU_NOT_FOUND text too.
  const synthetic = analyzeNetlist(buildSdf({
    parts: ['U1,AT89C51,AT89C51', 'R1,RES,1k', 'R2,RES,1k'],
    nets: [
      { name: 'N1', nodes: ['U1,IO,P1.0', 'R1,PS,1'] },
      { name: 'N2', nodes: ['U1,IO,P1.1', 'U1,IO,P1.1'] },
    ],
  }), { mcuRef: 'U7' });
  const syntheticText = formatNetlistSummary(synthetic);
  assert.ok(syntheticText.includes('MCU: 未找到（U7）'));
  assert.ok(syntheticText.includes('DUPLICATE_NODE'));
  assert.ok(syntheticText.includes('UNCONNECTED_PART'));
  assert.ok(syntheticText.includes('重复节点 1'));
  assert.ok(syntheticText.includes('MCU_NOT_FOUND'));

  // Clean synthetic netlist (no issues) -> explicit no-issue line.
  const clean = analyzeNetlist(buildSdf({
    parts: ['U1,AT89C51,AT89C51', 'R1,RES,1k'],
    nets: [{ name: 'N1', nodes: ['U1,IO,P1.0', 'R1,PS,1'] }],
  }));
  assert.equal(clean.issues.length, 0);
  const cleanText = formatNetlistSummary(clean);
  assert.ok(cleanText.includes('问题: 未发现单节点网络、重复节点或未连接器件'));
  assert.ok(!cleanText.includes('问题列表:'));

  // Failure / missing analysis results are rendered without throwing.
  const failed = formatNetlistSummary(analyzeNetlist(''));
  assert.equal(failed, 'Proteus 网表分析不可用: Proteus 网表内容为空');
  assert.equal(formatNetlistSummary(null), '（无网表分析结果）');
  assert.equal(formatNetlistSummary(undefined), '（无网表分析结果）');
  const partial = formatNetlistSummary({ ok: true });
  assert.ok(partial.includes('0 器件，0 网络，0 引脚节点，0 个问题'), 'tolerates partial objects');
});
