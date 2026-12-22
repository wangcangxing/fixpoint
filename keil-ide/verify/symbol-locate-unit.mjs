#!/usr/bin/env node
/**
 * Unit tests for keil-symbol-locate.mjs (address -> BL51 linker-map symbol).
 *
 * Run: node --test keil-ide/verify/symbol-locate-unit.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  annotateAddressesForProject,
  findLinkerMapFile,
  formatSymbolLocation,
  locateAddress,
  parseSymbolAddressTable,
} from '../../keil-symbol-locate.mjs';

/**
 * Synthetic map in real BL51 layout. Lines must be indented and separated by
 * whitespace because parseLinkerMap's line regex requires `^\s+` and `\s+`.
 * Includes SEGMENT / LINE# decoys and all memory-space letters.
 */
const SYNTH_MAP = [
  'BL51 BANKED LINKER/LOCATER V6.22.2.0',
  '',
  'SYMBOL TABLE OF MODULE:  .\\Objects\\app (?C_STARTUP)',
  '',
  '  VALUE           TYPE          NAME',
  '  ----------------------------------',
  '  -------         MODULE        ?C_STARTUP',
  '  C:0020H         PUBLIC        ?C_STARTUP',
  '  C:0038H         SYMBOL        STARTUP1',
  '  D:0090H         PUBLIC        P1',
  '  X:1234H         PUBLIC        xbuf',
  '  B:0090H.0       PUBLIC        LED',
  '  N:0080H         SYMBOL        IDATALEN',
  '  C:0100H         PUBLIC        _main',
  '  C:0104H         LINE#         27',
  '  C:0115H         LINE#         31',
  '  C:0150H         SEGMENT       ?PR?MAIN?MAIN',
  '  C:0200H         PUBLIC        _delay',
  '  C:0240H         PUBLIC        apply_config',
  '',
].join('\r\n');

const REAL_MAP = fileURLToPath(new URL('./fixtures/demo-led.m51', import.meta.url));

test('parseSymbolAddressTable: parses real-formatted map, skips bit symbols in spaces, keeps system flags', () => {
  const table = parseSymbolAddressTable(SYNTH_MAP);
  assert.equal(table.symbolCount, 8); // 5 CODE + 1 DATA + 1 XDATA + 1 NUMBER
  assert.equal(table.bitCount, 1);
  assert.equal(table.totalCount, 9);
  assert.deepEqual(table.spaces.CODE.map((symbol) => symbol.name), ['C_STARTUP', 'STARTUP1', 'main', 'delay', 'apply_config']);
  assert.equal(table.spaces.BIT, undefined);
  assert.deepEqual(Object.keys(table.spaces).sort(), ['CODE', 'DATA', 'NUMBER', 'XDATA']);

  const startup = table.spaces.CODE[0];
  assert.equal(startup.rawName, '?C_STARTUP');
  assert.equal(startup.system, true);
  const led = table.symbols.find((symbol) => symbol.name === 'LED');
  assert.equal(led.bit, true);
  assert.equal(led.numericAddress, null);
  assert.equal(led.space, 'BIT');
  assert.equal(led.address, '0090.0');

  // Robust against non-string / garbage input.
  assert.equal(parseSymbolAddressTable('').symbolCount, 0);
  assert.equal(parseSymbolAddressTable(null).symbolCount, 0);
  assert.equal(parseSymbolAddressTable('not a linker map\n???').symbolCount, 0);
});

test('locateAddress: nearest preceding CODE symbol, offset, size and next symbol', () => {
  const table = parseSymbolAddressTable(SYNTH_MAP);

  const inside = locateAddress(table, '0x0112');
  assert.equal(inside.found, true);
  assert.equal(inside.address, '0x00000112');
  assert.equal(inside.symbol, 'main');
  assert.equal(inside.rawName, '_main');
  assert.equal(inside.space, 'CODE');
  assert.equal(inside.offset, 0x12);
  assert.equal(inside.offsetHex, '0x12');
  assert.equal(inside.detail, 'CODE:0100 PUBLIC');
  assert.equal(inside.nextSymbol, 'delay');
  assert.equal(inside.size, 0x100);
  assert.equal(inside.line, 27);
  assert.equal(inside.lineAddress, '0x00000104');
  assert.equal(formatSymbolLocation(inside), 'main+0x12');

  // Exact start addresses land on that symbol with offset 0.
  const atMain = locateAddress(table, 0x0100);
  assert.equal(atMain.found, true);
  assert.equal(atMain.symbol, 'main');
  assert.equal(atMain.offset, 0);
  assert.equal(atMain.offsetHex, '0x0');
  assert.equal(atMain.size, 0x100);
  assert.equal(formatSymbolLocation(atMain), 'main+0x0');

  const atDelay = locateAddress(table, '0x0200');
  assert.equal(atDelay.found, true);
  assert.equal(atDelay.symbol, 'delay');
  assert.equal(atDelay.offset, 0);
  assert.equal(atDelay.nextSymbol, 'apply_config');
  assert.equal(atDelay.size, 0x40);

  const last = locateAddress(table, '0x0245');
  assert.equal(last.found, true);
  assert.equal(last.symbol, 'apply_config');
  assert.equal(last.offset, 5);
  assert.equal(last.offsetHex, '0x5');
  assert.equal(last.nextSymbol, null);
  assert.equal(last.size, null);
  assert.equal(last.detail, 'CODE:0240 PUBLIC');

  // Line lookup picks the nearest preceding LINE# record.
  assert.equal(locateAddress(table, '0x0104').line, 27);
  assert.equal(locateAddress(table, '0x0114').line, 27);
  assert.equal(locateAddress(table, '0x0115').line, 31);
});

test('locateAddress: target before first symbol, empty space, and separated memory spaces', () => {
  const table = parseSymbolAddressTable(SYNTH_MAP);

  // Before first CODE symbol (0x0020): not found, target address preserved.
  const before = locateAddress(table, '0x0000');
  assert.equal(before.found, false);
  assert.equal(before.address, '0x00000000');
  assert.equal(before.symbol, null);
  assert.equal(before.offset, null);
  assert.equal(before.offsetHex, null);
  assert.equal(before.size, null);
  assert.equal(before.nextSymbol, 'C_STARTUP');
  assert.equal(formatSymbolLocation(before), '0x00000000 (no symbol)');

  // System symbol remains locatable (not filtered out) and does not shadow main.
  const system = locateAddress(table, '0x0025');
  assert.equal(system.found, true);
  assert.equal(system.symbol, 'C_STARTUP');
  assert.equal(system.offset, 5);
  assert.equal(system.nextSymbol, 'STARTUP1');
  assert.equal(system.size, 0x18);
  assert.equal(table.spaces.CODE[0].system, true);

  // CODE query at 0x0090 must not pick DATA P1 nor BIT LED; it lands on STARTUP1.
  const codeAtData = locateAddress(table, '0x0090');
  assert.equal(codeAtData.found, true);
  assert.equal(codeAtData.symbol, 'STARTUP1');
  assert.equal(codeAtData.offset, 0x58);
  assert.equal(codeAtData.nextSymbol, 'main');
  assert.equal(codeAtData.size, 0xc8);

  // Explicit spaces only match their own symbols.
  const data = locateAddress(table, '0x0095', { space: 'DATA' });
  assert.equal(data.found, true);
  assert.equal(data.symbol, 'P1');
  assert.equal(data.space, 'DATA');
  assert.equal(data.offset, 5);
  assert.equal(data.nextSymbol, null);
  assert.equal(data.size, null);

  const xdata = locateAddress(table, '0x1234', { space: 'XDATA' });
  assert.equal(xdata.found, true);
  assert.equal(xdata.symbol, 'xbuf');
  assert.equal(xdata.offset, 0);

  // Space alias `C` behaves like CODE; BIT has no byte-address table.
  assert.deepEqual(locateAddress(table, '0x0112', { space: 'C' }), locateAddress(table, '0x0112'));
  const bit = locateAddress(table, '0x0090', { space: 'BIT' });
  assert.equal(bit.found, false);
  assert.equal(bit.symbol, null);

  // Unknown space / missing table never throws.
  assert.equal(locateAddress(table, 0x10, { space: 'BOGUS' }).found, false);
  assert.equal(locateAddress(null, 0x10).found, false);
  assert.equal(locateAddress(table, 'zzzz').found, false);
  assert.equal(locateAddress(table, -1).address, null);
});

test('locateAddress: numeric and hex-string address forms are equivalent', () => {
  const table = parseSymbolAddressTable(SYNTH_MAP);
  const canonical = locateAddress(table, 0x0112);
  for (const input of ['0x0112', '0x112', '0112', '112', '0112H', 'C:0112H', 'c:0112']) {
    const located = locateAddress(table, input);
    assert.deepEqual(located, canonical, `input ${input}`);
    assert.equal(located.address, '0x00000112');
    assert.equal(located.symbol, 'main');
    assert.equal(located.offsetHex, '0x12');
  }
  assert.equal(locateAddress(table, '0x0200').address, '0x00000200');
  assert.equal(locateAddress(table, '0X0200H').symbol, 'delay');
  assert.equal(locateAddress(table, 0x0200).symbol, 'delay');
});

test('locateAddress / parseSymbolAddressTable: verified against the real BL51 map fixture', () => {
  assert.ok(existsSync(REAL_MAP), `missing fixture ${REAL_MAP}`);
  const text = readFileSync(REAL_MAP, 'utf8');
  const table = parseSymbolAddressTable(text);
  assert.ok(table.symbolCount > 0);
  assert.ok(table.spaces.CODE.some((symbol) => symbol.name === 'main'));
  assert.ok(table.spaces.CODE.some((symbol) => symbol.name === 'delay'));
  assert.ok(table.spaces.DATA.some((symbol) => symbol.name === 'P1'));

  // 0x0005 is inside main (0x0003..0x0043): main + 2.
  const inMain = locateAddress(table, 0x0005);
  assert.equal(inMain.found, true);
  assert.equal(inMain.symbol, 'main');
  assert.equal(inMain.offset, 2);
  assert.equal(inMain.offsetHex, '0x2');
  assert.equal(inMain.nextSymbol, 'STARTUP1');
  assert.equal(inMain.size, 0x0038 - 0x0003);
  assert.equal(inMain.line, 30); // LINE# 30 at C:0003H is the last line starting there
  assert.equal(inMain.lineAddress, '0x00000003');
  assert.equal(formatSymbolLocation(inMain), 'main+0x2');

  // Exact start of _delay (0x0044) and inside apply_config.
  const delayStart = locateAddress(table, 0x0044);
  assert.equal(delayStart.symbol, 'delay');
  assert.equal(delayStart.offset, 0);
  assert.equal(delayStart.nextSymbol, 'apply_config');
  assert.equal(delayStart.size, 0x000b);

  // CODE query at 0x0090 must not see DATA P1/cfg.
  const codeAtData = locateAddress(table, 0x0090);
  assert.equal(codeAtData.symbol, 'apply_config');
  assert.equal(codeAtData.offset, 0x41);
  assert.equal(codeAtData.nextSymbol, null);
  assert.equal(codeAtData.size, null);

  // DATA query at 0x0090 resolves P1 with next DATA symbol at 0x00A0.
  const dataP1 = locateAddress(table, 0x0090, { space: 'DATA' });
  assert.equal(dataP1.symbol, 'P1');
  assert.equal(dataP1.offset, 0);
  assert.equal(dataP1.nextSymbol, 'PPAGE_SFR');
  assert.equal(dataP1.size, 0x10);
});

test('findLinkerMapFile: discovers Listings/*.m51, Objects/*.map, root maps, and returns "" when absent', () => {
  const root = mkdtempSync(join(tmpdir(), 'keil-sym-'));
  try {
    // Listings\led.m51 via .uvproj hints.
    const projA = join(root, 'projA');
    mkdirSync(join(projA, 'Listings'), { recursive: true });
    mkdirSync(join(projA, 'Objects'), { recursive: true });
    writeFileSync(join(projA, 'led.uvproj'), [
      '<Project><Target><OutputName>led</OutputName>',
      '<ListingPath>.\\Listings\\</ListingPath><OutputDirectory>.\\Objects\\</OutputDirectory>',
      '</Target></Project>',
    ].join(''));
    writeFileSync(join(projA, 'Listings', 'led.m51'), SYNTH_MAP);
    assert.equal(findLinkerMapFile({ project: join(projA, 'led.uvproj') }), resolve(projA, 'Listings', 'led.m51'));

    // Objects\app.map, output name inferred from project filename when OutputName absent.
    const projB = join(root, 'projB');
    mkdirSync(join(projB, 'Objects'), { recursive: true });
    writeFileSync(join(projB, 'app.uvproj'), '<Project></Project>');
    writeFileSync(join(projB, 'Objects', 'app.map'), SYNTH_MAP);
    assert.equal(findLinkerMapFile({ project: join(projB, 'app.uvproj') }), resolve(projB, 'Objects', 'app.map'));

    // Map directly in project dir, no hints available.
    const projC = join(root, 'projC');
    mkdirSync(projC);
    writeFileSync(join(projC, 'bare.map'), SYNTH_MAP);
    assert.equal(findLinkerMapFile({ projectDir: projC }), resolve(projC, 'bare.map'));

    // Explicit outputName prefers its exact .m51 over another map in Listings.
    const projD = join(root, 'projD');
    mkdirSync(join(projD, 'Listings'), { recursive: true });
    mkdirSync(join(projD, 'Objects'), { recursive: true });
    writeFileSync(join(projD, 'Listings', 'aaa.m51'), SYNTH_MAP);
    writeFileSync(join(projD, 'Listings', 'app.m51'), SYNTH_MAP);
    writeFileSync(join(projD, 'Objects', 'app.map'), SYNTH_MAP);
    assert.equal(findLinkerMapFile({ projectDir: projD, outputName: 'app' }), resolve(projD, 'Listings', 'app.m51'));

    // Generic discovery without outputName picks a map from the search dirs.
    const projE = join(root, 'projE');
    mkdirSync(join(projE, 'Listings'), { recursive: true });
    writeFileSync(join(projE, 'Listings', 'whatever.map'), SYNTH_MAP);
    assert.equal(findLinkerMapFile({ projectDir: projE }), resolve(projE, 'Listings', 'whatever.map'));

    // The tracked real BL51 map fixture resolves through a project layout.
    const projF = join(root, 'projF');
    mkdirSync(join(projF, 'Listings'), { recursive: true });
    writeFileSync(
      join(projF, 'led.uvproj'),
      '<Project><Target><OutputName>led</OutputName><ListingPath>.\\Listings\\</ListingPath><OutputDirectory>.\\Objects\\</OutputDirectory></Target></Project>',
    );
    writeFileSync(join(projF, 'Listings', 'led.m51'), readFileSync(REAL_MAP, 'utf8'));
    assert.equal(findLinkerMapFile({ project: join(projF, 'led.uvproj') }), resolve(projF, 'Listings', 'led.m51'));

    // Missing directory / empty directory / no args: '' and never throws.
    const empty = join(root, 'empty');
    mkdirSync(empty);
    assert.equal(findLinkerMapFile({ projectDir: empty }), '');
    assert.equal(findLinkerMapFile({ projectDir: join(root, 'nope') }), '');
    assert.equal(findLinkerMapFile({}), '');
    assert.equal(findLinkerMapFile(), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('annotateAddressesForProject: mapText success maps every address and formats locations', () => {
  const result = annotateAddressesForProject({
    mapText: SYNTH_MAP,
    addresses: ['0x0112', 0x0200, '0x50'],
    space: 'CODE',
  });
  assert.equal(result.usable, true);
  assert.equal(result.mapFile, '');
  assert.equal(result.symbolCount, 8);
  assert.equal(result.reason, undefined);
  assert.equal(result.locations.length, 3);

  const [first, second, third] = result.locations;
  assert.equal(first.address, 0x0112);
  assert.equal(first.addressHex, '0x00000112');
  assert.equal(first.found, true);
  assert.equal(first.symbol, 'main');
  assert.equal(first.rawName, '_main');
  assert.equal(first.space, 'CODE');
  assert.equal(first.offset, 0x12);
  assert.equal(first.offsetHex, '0x12');
  assert.equal(first.detail, 'CODE:0100 PUBLIC');
  assert.equal(first.nextSymbol, 'delay');
  assert.equal(first.size, 0x100);
  assert.equal(formatSymbolLocation(first), 'main+0x12');

  assert.equal(second.address, 0x0200);
  assert.equal(second.addressHex, '0x00000200');
  assert.equal(second.symbol, 'delay');
  assert.equal(second.offset, 0);
  assert.equal(second.nextSymbol, 'apply_config');
  assert.equal(second.size, 0x40);
  assert.equal(formatSymbolLocation(second), 'delay+0x0');

  assert.equal(third.symbol, 'STARTUP1');
  assert.equal(third.offset, 0x18);
  assert.equal(third.found, true);

  // Empty address list: usable follows the map, locations is [].
  const empty = annotateAddressesForProject({ mapText: SYNTH_MAP, addresses: [] });
  assert.equal(empty.usable, true);
  assert.deepEqual(empty.locations, []);
  assert.equal(empty.symbolCount, 8);
});

test('annotateAddressesForProject: real BL51 map fixture via project discovery', () => {
  const root = mkdtempSync(join(tmpdir(), 'keil-sym-real-'));
  try {
    const projDir = join(root, 'proj');
    mkdirSync(join(projDir, 'Listings'), { recursive: true });
    const projFile = join(projDir, 'led.uvproj');
    const mapPath = join(projDir, 'Listings', 'led.m51');
    writeFileSync(projFile, '<Project><Target><OutputName>led</OutputName><ListingPath>.\\Listings\\</ListingPath><OutputDirectory>.\\Objects\\</OutputDirectory></Target></Project>');
    writeFileSync(mapPath, readFileSync(REAL_MAP, 'utf8'));

    const result = annotateAddressesForProject({
      project: projFile,
      addresses: [0x0005, '0x0045', '0x0090'],
    });
    assert.equal(result.usable, true);
    assert.equal(result.mapFile, resolve(mapPath));
    assert.ok(result.symbolCount > 0);
    assert.equal(result.reason, undefined);

    const [inMain, inDelay, codeAtData] = result.locations;
    assert.equal(inMain.address, 5);
    assert.equal(inMain.addressHex, '0x00000005');
    assert.equal(inMain.found, true);
    assert.equal(inMain.symbol, 'main');
    assert.equal(inMain.rawName, 'main');
    assert.equal(inMain.offset, 2);
    assert.equal(inMain.offsetHex, '0x2');
    assert.equal(inMain.detail, 'CODE:0003 PUBLIC');
    assert.equal(inMain.nextSymbol, 'STARTUP1');
    assert.equal(inMain.size, 0x0038 - 0x0003);
    assert.equal(formatSymbolLocation(inMain), 'main+0x2');

    assert.equal(inDelay.symbol, 'delay');
    assert.equal(inDelay.offset, 1);
    assert.equal(inDelay.offsetHex, '0x1');
    assert.equal(inDelay.nextSymbol, 'apply_config');
    assert.equal(inDelay.size, 0x000b);
    assert.equal(formatSymbolLocation(inDelay), 'delay+0x1');

    assert.equal(codeAtData.symbol, 'apply_config');
    assert.equal(codeAtData.offset, 0x41);

    const data = annotateAddressesForProject({
      project: projFile,
      addresses: ['0x0090'],
      space: 'DATA',
    });
    assert.equal(data.usable, true);
    assert.equal(data.locations[0].symbol, 'P1');
    assert.equal(data.locations[0].space, 'DATA');
    assert.equal(data.locations[0].nextSymbol, 'PPAGE_SFR');
    assert.equal(data.locations[0].size, 0x10);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('annotateAddressesForProject: explicit mapFile (absolute and relative) works; missing mapFile is unusable not fatal', () => {
  const root = mkdtempSync(join(tmpdir(), 'keil-sym-'));
  try {
    const projDir = join(root, 'proj');
    mkdirSync(join(projDir, 'Listings'), { recursive: true });
    const mapPath = join(projDir, 'Listings', 'out.m51');
    writeFileSync(mapPath, SYNTH_MAP);

    const absolute = annotateAddressesForProject({
      mapFile: mapPath,
      addresses: ['0x0105'],
    });
    assert.equal(absolute.usable, true);
    assert.equal(absolute.mapFile, resolve(mapPath));
    assert.equal(absolute.locations[0].symbol, 'main');
    assert.equal(absolute.locations[0].offset, 5);

    const relative = annotateAddressesForProject({
      projectDir: projDir,
      mapFile: join('Listings', 'out.m51'),
      addresses: [0x0105],
    });
    assert.equal(relative.usable, true);
    assert.equal(relative.mapFile, resolve(mapPath));
    assert.equal(relative.locations[0].symbol, 'main');

    // Explicitly provided but nonexistent mapFile -> usable:false + reason.
    const missingFile = join(projDir, 'nope.m51');
    const missing = annotateAddressesForProject({
      mapFile: missingFile,
      addresses: ['0x0105'],
    });
    assert.equal(missing.usable, false);
    assert.equal(missing.mapFile, resolve(missingFile));
    assert.ok(missing.reason);
    assert.equal(missing.symbolCount, 0);
    assert.equal(missing.locations[0].found, false);
    assert.equal(missing.locations[0].addressHex, '0x00000105');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('annotateAddressesForProject: missing map / invalid mapText / invalid addresses never throw', () => {
  const root = mkdtempSync(join(tmpdir(), 'keil-sym-'));
  try {
    const projDir = join(root, 'noproj');
    mkdirSync(projDir);

    // No map at all.
    const none = annotateAddressesForProject({ projectDir: projDir, addresses: ['0x0112'] });
    assert.equal(none.usable, false);
    assert.equal(none.mapFile, '');
    assert.equal(none.symbolCount, 0);
    assert.ok(none.reason);
    assert.equal(none.locations.length, 1);
    assert.equal(none.locations[0].address, 0x0112);
    assert.equal(none.locations[0].addressHex, '0x00000112');
    assert.equal(none.locations[0].found, false);
    assert.equal(none.locations[0].symbol, null);
    assert.equal(formatSymbolLocation(none.locations[0]), '0x00000112 (no symbol)');

    // Empty addresses + missing map: still unusable, locations [].
    const noneEmpty = annotateAddressesForProject({ projectDir: projDir, addresses: [] });
    assert.equal(noneEmpty.usable, false);
    assert.ok(noneEmpty.reason);
    assert.deepEqual(noneEmpty.locations, []);

    // Garbage map text parses to zero symbols -> unusable with reason.
    const garbage = annotateAddressesForProject({
      mapText: 'not a linker map\n???\n  C:ZZZZ nonsense',
      addresses: ['0x0112'],
    });
    assert.equal(garbage.usable, false);
    assert.ok(garbage.reason);
    assert.equal(garbage.symbolCount, 0);
    assert.equal(garbage.locations[0].found, false);

    // Whitespace-only mapText / non-string mapText never throw.
    assert.equal(annotateAddressesForProject({ mapText: '   \n', addresses: [] }).usable, false);
    assert.equal(annotateAddressesForProject({ mapText: 123, projectDir: projDir, addresses: [1] }).usable, false);
    assert.doesNotThrow(() => annotateAddressesForProject({ projectDir: projDir, addresses: ['xyz', ''] }));

    // Invalid addresses are reported as not found without throwing.
    const bad = annotateAddressesForProject({ mapText: SYNTH_MAP, addresses: ['xyz', ''] });
    assert.equal(bad.usable, true);
    assert.equal(bad.locations.length, 2);
    for (const location of bad.locations) {
      assert.equal(location.address, null);
      assert.equal(location.addressHex, '');
      assert.equal(location.found, false);
      assert.equal(location.error, '无效地址');
      assert.equal(formatSymbolLocation(location), '0x00000000 (no symbol)');
    }

    assert.equal(formatSymbolLocation(null), '0x00000000 (no symbol)');
    assert.equal(formatSymbolLocation({ found: false, address: '0x00001234' }), '0x00001234 (no symbol)');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('annotateAddressesForProject: auto finds map produced next to a temp project', () => {
  const root = mkdtempSync(join(tmpdir(), 'keil-sym-'));
  try {
    const projDir = join(root, 'auto');
    mkdirSync(join(projDir, 'Listings'), { recursive: true });
    mkdirSync(join(projDir, 'Objects'), { recursive: true });
    const projectFile = join(projDir, 'demo.uvproj');
    const mapPath = join(projDir, 'Listings', 'demo.m51');
    writeFileSync(projectFile, [
      '<Project><Target><OutputName>demo</OutputName>',
      '<ListingPath>.\\Listings\\</ListingPath><OutputDirectory>.\\Objects\\</OutputDirectory>',
      '</Target></Project>',
    ].join(''));
    writeFileSync(mapPath, SYNTH_MAP);

    const viaProject = annotateAddressesForProject({
      project: projectFile,
      addresses: ['0x0112', 0x0200],
    });
    assert.equal(viaProject.usable, true);
    assert.equal(viaProject.mapFile, resolve(mapPath));
    assert.equal(viaProject.locations[0].symbol, 'main');
    assert.equal(viaProject.locations[0].offset, 0x12);
    assert.equal(viaProject.locations[1].symbol, 'delay');

    const viaDir = annotateAddressesForProject({
      projectDir: projDir,
      outputName: 'demo',
      addresses: ['0x0112'],
    });
    assert.equal(viaDir.usable, true);
    assert.equal(viaDir.mapFile, resolve(mapPath));
    assert.equal(viaDir.locations[0].symbol, 'main');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
