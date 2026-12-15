#!/usr/bin/env node
/** Unit tests for keil-memory-map.mjs (.m51 parser, overflow warnings, Markdown, project lookup). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeProjectMemory,
  parseM51MemoryMap,
  renderMemoryReportMarkdown,
} from '../../keil-memory-map.mjs';

const SAMPLE_M51 = `
BL51 BANKED LINKER/LOCATER V6.22.2.0
LINK MAP OF MODULE:  .\\Objects\\led (MAIN)

            TYPE    BASE      LENGTH    RELOCATION   SEGMENT NAME
            -----------------------------------------------------
            * * * * * * *   D A T A   M E M O R Y   * * * * * * *
            REG     0000H     0008H     ABSOLUTE     "REG BANK 0"
            DATA    0008H     0012H     UNIT         ?DT?MAIN
            IDATA   001AH     0010H     UNIT         ?STACK

            * * * * * * *   C O D E   M E M O R Y   * * * * * * *
            CODE    0000H     0003H     ABSOLUTE     
            CODE    0003H     0145H     UNIT         ?C_C51STARTUP

Program Size: data=26.0 xdata=128 code=328
`;

test('parseM51MemoryMap: parses BL51 segments and Program Size accurately', () => {
  const summary = parseM51MemoryMap(SAMPLE_M51);
  assert.equal(summary.ok, true);
  assert.equal(summary.overflow, false);
  assert.equal(summary.spaces.DATA.usedBytes, 26);
  assert.equal(summary.spaces.IDATA.usedBytes, 16);
  assert.equal(summary.spaces.XDATA.usedBytes, 128);
  assert.equal(summary.spaces.CODE.usedBytes, 328);
  assert.equal(summary.segmentCounts.DATA, 1);
  assert.equal(summary.segmentCounts.IDATA, 1);
  assert.equal(summary.segmentCounts.CODE, 2);
});

test('parseM51MemoryMap & renderMemoryReportMarkdown: detects overflow and high utilization', () => {
  const overflowM51 = `
            CODE    0000H     0200H     UNIT
Program Size: data=140.0 xdata=0 code=60000
`;
  const summary = parseM51MemoryMap(overflowM51);
  assert.equal(summary.ok, false);
  assert.equal(summary.overflow, true);
  assert.equal(summary.spaces.DATA.overflow, true);
  assert.ok(summary.warnings.some((w) => w.includes('DATA overflow')));
  assert.ok(summary.warnings.some((w) => w.includes('CODE high utilization')));

  const md = renderMemoryReportMarkdown(summary);
  assert.match(md, /# C51 Memory Map Report/);
  assert.match(md, /OVERFLOW/);
  assert.match(md, /WARN/);
});

test('analyzeProjectMemory: reads Listings/<output>.m51 from temp Keil project', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keil-m51-'));
  try {
    await mkdir(join(dir, 'Listings'), { recursive: true });
    await writeFile(join(dir, 'Listings', 'demo.m51'), SAMPLE_M51, 'utf8');
    const uvproj = join(dir, 'demo.uvproj');
    await writeFile(
      uvproj,
      '<Project><Targets><Target><TargetName>Target 1</TargetName><TargetOption><TargetCommonOption><Device>AT89C51</Device><OutputName>demo</OutputName><CreateHexFile>1</CreateHexFile></TargetCommonOption></TargetOption></Target></Targets></Project>',
      'utf8',
    );
    const res = await analyzeProjectMemory(uvproj);
    assert.equal(res.ok, true);
    assert.equal(res.device, 'AT89C51');
    assert.equal(res.summary.spaces.DATA.usedBytes, 26);
    assert.match(res.reportMarkdown, /C51 Memory Map Report/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
