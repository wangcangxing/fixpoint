#!/usr/bin/env node
/** Unit tests for keil-firmware-verify.mjs (Intel HEX parsing, read range, byte compare). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareReadback, parseIntelHexMap, parseAddress, suggestReadRange } from '../../keil-firmware-verify.mjs';

function ihexRecord(type, addr16, data) {
  const bytes = [data.length, (addr16 >> 8) & 0xff, addr16 & 0xff, type, ...data];
  const sum = bytes.reduce((acc, b) => (acc + b) & 0xff, 0);
  bytes.push((0x100 - sum) & 0xff);
  return ':' + bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join('');
}

test('parseIntelHexMap: parses extended linear address + data records into an address map', () => {
  const text = [
    ihexRecord(0x04, 0, [0x08, 0x00]),
    ihexRecord(0x00, 0x0000, [0x11, 0x22, 0x33]),
    ihexRecord(0x00, 0x0010, [0xaa, 0xbb]),
    ':00000001FF',
    '',
  ].join('\n');
  const map = parseIntelHexMap(text);
  assert.equal(map.size, 5);
  assert.equal(map.get(0x08000000), 0x11);
  assert.equal(map.get(0x08000001), 0x22);
  assert.equal(map.get(0x08000002), 0x33);
  assert.equal(map.get(0x08000010), 0xaa);
  assert.equal(map.get(0x08000011), 0xbb);
});

test('parseIntelHexMap: rejects bad checksum, malformed record, and missing EOF', () => {
  assert.throws(() => parseIntelHexMap(':0300000011223344\n:00000001FF\n'), /校验和错误/);
  assert.throws(() => parseIntelHexMap('not-a-hex-line\n:00000001FF\n'), /起始冒号/);
  assert.throws(() => parseIntelHexMap(`${ihexRecord(0x00, 0x0000, [0x11, 0x22, 0x33])}\n`), /EOF/);
  assert.throws(() => parseIntelHexMap(''), /内容为空/);
});

test('suggestReadRange: derives base+length from HEX min/max and honours explicit address', () => {
  const hexMap = parseIntelHexMap([
    ihexRecord(0x04, 0, [0x08, 0x00]),
    ihexRecord(0x00, 0x0000, [0x01, 0x02, 0x03, 0x04]),
    ':00000001FF',
    '',
  ].join('\n'));
  const expected = { format: 'hex', bytes: hexMap, totalBytes: hexMap.size, minAddr: 0x08000000, maxAddr: 0x08000003 };
  const range = suggestReadRange({ mode: 'stm32-swd', expected });
  assert.equal(range.baseAddress, 0x08000000);
  assert.equal(range.baseAddressHex, '0x08000000');
  assert.equal(range.length, 4);

  const override = suggestReadRange({ mode: 'stm32-swd', address: '0x08000000', expected });
  assert.equal(override.baseAddress, 0x08000000);

  // 0x0 default for ESP raw BIN
  const bin = { format: 'bin', bytes: Buffer.from([1, 2, 3]), totalBytes: 3, minAddr: null, maxAddr: null };
  const espRange = suggestReadRange({ mode: 'esp', expected: bin });
  assert.equal(espRange.baseAddress, 0x0);
  assert.equal(espRange.length, 3);

  // STM32 BIN defaults to flash base 0x08000000
  const swdRange = suggestReadRange({ mode: 'stm32-swd', expected: bin });
  assert.equal(swdRange.baseAddress, 0x08000000);
  assert.equal(swdRange.length, 3);

  assert.equal(parseAddress('0x08000000'), 0x08000000);
  assert.equal(parseAddress('', 7), 7);
  assert.throws(() => parseAddress('xyz'), /无效地址/);
});

test('compareReadback: identical HEX read-back passes with exact byte counts', () => {
  const hexMap = parseIntelHexMap([
    ihexRecord(0x04, 0, [0x08, 0x00]),
    ihexRecord(0x00, 0x0000, [0x11, 0x22, 0x33, 0x44]),
    ':00000001FF',
    '',
  ].join('\n'));
  const expected = { format: 'hex', bytes: hexMap, totalBytes: hexMap.size, minAddr: 0x08000000, maxAddr: 0x08000003 };
  const res = compareReadback({
    expected,
    readBuffer: Buffer.from([0x11, 0x22, 0x33, 0x44, 0xff]),
    readBaseAddress: 0x08000000,
  });
  assert.equal(res.ok, true);
  assert.equal(res.expectedBytes, 4);
  assert.equal(res.comparedBytes, 4);
  assert.equal(res.matchedBytes, 4);
  assert.equal(res.mismatchedBytes, 0);
  assert.equal(res.missingBytes, 0);
  assert.equal(res.firstMismatch, null);
});

test('compareReadback: reports mismatch address/values and missing bytes', () => {
  const hexMap = parseIntelHexMap([
    ihexRecord(0x04, 0, [0x08, 0x00]),
    ihexRecord(0x00, 0x0000, [0x11, 0x22, 0x33]),
    ':00000001FF',
    '',
  ].join('\n'));
  const expected = { format: 'hex', bytes: hexMap, totalBytes: hexMap.size, minAddr: 0x08000000, maxAddr: 0x08000002 };

  const mismatch = compareReadback({
    expected,
    readBuffer: Buffer.from([0x11, 0x99, 0x33]),
    readBaseAddress: 0x08000000,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.mismatchedBytes, 1);
  assert.equal(mismatch.firstMismatch.address, '0x08000001');
  assert.equal(mismatch.firstMismatch.expected, 0x22);
  assert.equal(mismatch.firstMismatch.actual, 0x99);

  const missing = compareReadback({
    expected,
    readBuffer: Buffer.from([0x11]),
    readBaseAddress: 0x08000000,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.missingBytes, 2);
  assert.equal(missing.firstMismatch.address, '0x08000001');
  assert.equal(missing.firstMismatch.actual, null);
});

test('compareReadback: BIN expected is located at expectedBaseAddress', () => {
  const expected = { format: 'bin', bytes: Buffer.from([0xde, 0xad, 0xbe, 0xef]), totalBytes: 4, minAddr: null, maxAddr: null };
  const ok = compareReadback({
    expected,
    readBuffer: Buffer.from([0x00, 0xde, 0xad, 0xbe, 0xef]),
    readBaseAddress: 0x08000000,
    expectedBaseAddress: 0x08000001,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.matchedBytes, 4);

  const shifted = compareReadback({
    expected,
    readBuffer: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
    readBaseAddress: 0x08000000,
    expectedBaseAddress: 0x08000001,
  });
  assert.equal(shifted.ok, false);
  assert.equal(shifted.missingBytes, 1);
  assert.equal(shifted.mismatchedBytes, 3);
});
