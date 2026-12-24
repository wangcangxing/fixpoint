#!/usr/bin/env node
/**
 * Unit tests for fp51 clean-room C51 frontend:
 * - fp51/headers.mjs (`BUILTIN_HEADERS`, `getBuiltinHeader`)
 * - fp51/c51-preproc.mjs (`preprocessC51`)
 * - fp51/c51-parser.mjs (`parseC51`)
 *
 * Pure Node ESM, zero external dependencies.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUILTIN_HEADERS, getBuiltinHeader } from '../../fp51/headers.mjs'
import { preprocessC51 } from '../../fp51/c51-preproc.mjs'
import { parseC51 } from '../../fp51/c51-parser.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEMO_MAIN_C = path.resolve(HERE, '../../demo/main.c')

function compileFrontend(source, opts = {}) {
  const prep = preprocessC51(source, opts)
  assert.equal(prep.ok, true, `preprocess failed: ${JSON.stringify(prep.diagnostics)}`)
  const parsed = parseC51(prep.source, { file: opts.file || '<test>', lineMap: prep.lineMap })
  return { prep, parsed }
}

test('headers: built-in headers exist and match case-insensitively', () => {
  for (const name of ['reg51.h', 'reg52.h', '8051.h', 'stc89c52.h', 'intrins.h']) {
    assert.equal(typeof BUILTIN_HEADERS[name], 'string')
    assert.equal(getBuiltinHeader(name), BUILTIN_HEADERS[name])
    assert.equal(getBuiltinHeader(`<${name.toUpperCase()}>`), BUILTIN_HEADERS[name])
    assert.equal(getBuiltinHeader(`"${name.toUpperCase()}"`), BUILTIN_HEADERS[name])
  }
  assert.equal(getBuiltinHeader('does_not_exist.h'), null)

  // Verify key SFR/sbit declarations parse cleanly for every built-in header
  for (const name of Object.keys(BUILTIN_HEADERS)) {
    const { parsed } = compileFrontend(`#include <${name}>\n`)
    assert.equal(parsed.ok, true, `${name} failed to parse: ${JSON.stringify(parsed.diagnostics)}`)
  }
  const r52 = compileFrontend('#include <REG52.H>\n').parsed.ast.body
  assert.ok(r52.some((n) => n.type === 'SfrDecl' && n.name === 'T2CON' && n.address === 0xc8))
  assert.ok(r52.some((n) => n.type === 'SbitDecl' && n.name === 'TR2' && n.base === 'T2CON' && n.bit === 2 && n.address === 0xca))

  const intr = compileFrontend('#include <intrins.h>\n').parsed.ast.body
  for (const fn of ['_nop_', '_crol_', '_cror_']) {
    assert.ok(intr.some((n) => n.type === 'FunctionDecl' && n.name === fn && n.body === null))
  }
})

test('demo/main.c: preprocesses and parses cleanly with accurate lineMap and AST', () => {
  const src = fs.readFileSync(DEMO_MAIN_C, 'utf8')
  const { prep, parsed } = compileFrontend(src, { file: DEMO_MAIN_C })
  assert.equal(parsed.ok, true, JSON.stringify(parsed.diagnostics))
  assert.equal(prep.source.split('\n').length, prep.lineMap.length)

  // AST must be plain JSON-serializable
  const roundTripped = JSON.parse(JSON.stringify(parsed.ast))
  assert.equal(roundTripped.type, 'Program')

  const body = roundTripped.body
  assert.ok(body.some((n) => n.type === 'SfrDecl' && n.name === 'P1' && n.address === 0x90))
  assert.ok(body.some((n) => n.type === 'SbitDecl' && n.name === 'EA' && n.base === 'IE' && n.bit === 7 && n.address === 0xaf))

  const structDecl = body.find((n) => n.type === 'StructDecl' && n.name === 'LedConfig')
  assert.ok(structDecl)
  assert.deepEqual(
    structDecl.members.map((m) => [m.name, m.memberType.name, m.memberType.unsigned]),
    [
      ['mode', 'char', true],
      ['period', 'int', true],
    ],
  )
  assert.equal(structDecl.loc.file, DEMO_MAIN_C)
  assert.equal(structDecl.loc.line, 9)

  const cfgDecl = body.find((n) => n.type === 'VarDecl' && n.name === 'cfg')
  assert.ok(cfgDecl)
  assert.equal(cfgDecl.varType.kind, 'struct')
  assert.equal(cfgDecl.varType.name, 'LedConfig')

  const delayFn = body.find((n) => n.type === 'FunctionDecl' && n.name === 'delay')
  assert.ok(delayFn)
  assert.equal(delayFn.params.length, 1)
  assert.equal(delayFn.params[0].name, 't')
  assert.equal(delayFn.body.body[0].type, 'WhileStmt')
  assert.equal(delayFn.body.body[0].test.operator, '--')
  assert.equal(delayFn.body.body[0].test.prefix, false)
  assert.equal(delayFn.body.body[0].body.type, 'EmptyStmt')

  const applyFn = body.find((n) => n.type === 'FunctionDecl' && n.name === 'apply_config')
  assert.ok(applyFn)
  const assign = applyFn.body.body[0].expression
  assert.equal(assign.type, 'AssignExpr')
  assert.equal(assign.right.type, 'MemberExpr')
  assert.equal(assign.right.property, 'mode')
  assert.equal(assign.right.arrow, false)

  const mainFn = body.find((n) => n.type === 'FunctionDecl' && n.name === 'main')
  assert.ok(mainFn)
  assert.equal(mainFn.loc.line, 26)
})

test('preprocessor: comments, continuations, 1:1 line preservation, macros, and recursion guard', () => {
  const src = [
    '// single line comment',
    '/* multi-line',
    '   comment */',
    '#define VAL 0x55',
    '#define ADD(a, b) ((a) + (b))',
    '#define LONG_SUM(x, y) \\',
    '  ADD(x, y)',
    '#define SELF SELF + 1',
    '#define PING PONG',
    '#define PONG PING',
    'const char *s = "/* not a comment */ // VAL";',
    'unsigned char a = VAL;',
    'unsigned char b = LONG_SUM(ADD(1, 2), 3);',
    'int c = SELF;',
    'int d = PING;',
  ].join('\n')

  const prep = preprocessC51(src, { file: 'macro.c' })
  assert.equal(prep.ok, true, JSON.stringify(prep.diagnostics))
  const lines = prep.source.split('\n')
  assert.equal(lines.length, src.split('\n').length)
  assert.equal(prep.lineMap[11].line, 12)
  assert.equal(lines[10].trim(), 'const char *s = "/* not a comment */ // VAL";')
  assert.equal(lines[11].trim(), 'unsigned char a = 0x55;')
  assert.equal(lines[12].trim(), 'unsigned char b = ((((1) + (2))) + (3));')
  assert.equal(lines[13].trim(), 'int c = SELF + 1;')
  assert.equal(lines[14].trim(), 'int d = PING;')
})

test('preprocessor: #if, #elif, #else, #ifdef, #ifndef, #undef, defined(), short-circuit, and defines option', () => {
  const src = [
    '#define VER 2',
    '#define ZERO 0',
    '#ifdef VER',
    'int has_ver = 1;',
    '#endif',
    '#undef VER',
    '#ifndef VER',
    'int dropped = 1;',
    '#endif',
    '#if defined(EXT_FLAG) && EXT_FLAG == 3',
    'int ext = 3;',
    '#elif 0 && (1 / ZERO)',
    'int bad_div = 1;',
    '#elif (0x10 >> 2) == 4 && (1 | 2) == 3 && !(0)',
    'int expr_ok = 1;',
    '#else',
    'int fallback = 1;',
    '#endif',
    '#if defined(UNDEF_X) && (10 / UNDEF_X > 2)',
    'int never = 1;',
    '#endif',
  ].join('\n')

  const prep = preprocessC51(src, { defines: { EXT_FLAG: 3, DISABLED: false } })
  assert.equal(prep.ok, true, JSON.stringify(prep.diagnostics))
  assert.match(prep.source, /int has_ver = 1;/)
  assert.match(prep.source, /int dropped = 1;/)
  assert.match(prep.source, /int ext = 3;/)
  assert.doesNotMatch(prep.source, /int expr_ok = 1;/)
  assert.doesNotMatch(prep.source, /int bad_div = 1;/)
  assert.doesNotMatch(prep.source, /int never = 1;/)

  // Also check #elif branch runs when EXT_FLAG is absent
  const prep2 = preprocessC51(src, { defines: {} })
  assert.equal(prep2.ok, true, JSON.stringify(prep2.diagnostics))
  assert.doesNotMatch(prep2.source, /int ext = 3;/)
  assert.match(prep2.source, /int expr_ok = 1;/)
})

test('preprocessor: quoted #include from includeDirs and error diagnostics', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp51-inc-'))
  try {
    fs.writeFileSync(path.join(tmpDir, 'mydefs.h'), '#define MAGIC 42\n')
    const prep = preprocessC51('#include "mydefs.h"\nunsigned char x = MAGIC;\n', {
      file: 'app.c',
      includeDirs: [tmpDir],
    })
    assert.equal(prep.ok, true, JSON.stringify(prep.diagnostics))
    assert.match(prep.source, /unsigned char x = 42;/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  const bad = preprocessC51('#include <missing_hdr.h>\n#ifdef OPEN_ONLY\nint x;\n#endif\n#endif\n')
  assert.equal(bad.ok, false)
  assert.ok(bad.diagnostics.some((d) => /Header not found/.test(d.message)))
  assert.ok(bad.diagnostics.some((d) => /#endif without matching #if/.test(d.message)))
})

test('parser: C51 extensions, structs, pointers, arrays, typedefs, ISR attrs, switch/case, and expressions', () => {
  const src = `
    #include <reg51.h>
    #include <intrins.h>

    typedef unsigned char u8;
    typedef struct {
      u8 len;
      unsigned int val;
    } Packet;

    sbit LED = P1^0;
    sbit FLAG = 0x90;
    bit busy = 0;

    static u8 xdata buf[16];
    const u8 code msg[] = "OK" "!";
    u8 code *pstr = msg;
    Packet pkt = { 2, 0x1234 };
    Packet *ppkt = &pkt;
    volatile unsigned int tick = 0;

    void isr_t0(void) interrupt 1 using 2 {
      tick++;
      LED = !LED;
      _nop_();
    }

    u8 calc(u8 x, u8 y) reentrant {
      u8 res = 0;
      u8 i;
      int raw = (int)x - (int)y;
      unsigned int sz = sizeof(Packet);
      res = (x > y) ? (x << 1) : (y >> 1);
      res += (u8)(sz & 0xFF);
      res ^= ~0x0F;
      res |= 0b00000101;
      res = _crol_(res, 1);
      for (i = 0; i < 4; i++) {
        buf[i] = res + i;
      }
      do {
        if (i == 0) continue;
        i--;
      } while (i > 0);
      switch (x) {
        case 0:
          res = 10;
          break;
        case 1:
        case 2:
          res = 20;
          break;
        default:
          res = (u8)(ppkt->val & 0xFF);
          break;
      }
      if (raw < 0 && ppkt->len != 0 || !busy) {
        *pstr;
      }
      return res;
    }
  `

  const { parsed } = compileFrontend(src, { file: 'ext.c' })
  assert.equal(parsed.ok, true, JSON.stringify(parsed.diagnostics))
  const body = parsed.ast.body

  const led = body.find((n) => n.type === 'SbitDecl' && n.name === 'LED')
  assert.equal(led.base, 'P1')
  assert.equal(led.bit, 0)
  assert.equal(led.address, 0x90)

  const flag = body.find((n) => n.type === 'SbitDecl' && n.name === 'FLAG')
  assert.equal(flag.address, 0x90)

  const busy = body.find((n) => n.type === 'VarDecl' && n.name === 'busy')
  assert.equal(busy.varType.name, 'bit')

  const buf = body.find((n) => n.type === 'VarDecl' && n.name === 'buf')
  assert.equal(buf.storage, 'static')
  assert.equal(buf.memory, 'xdata')
  assert.equal(buf.varType.kind, 'array')
  assert.equal(buf.varType.length.value, 16)

  const msg = body.find((n) => n.type === 'VarDecl' && n.name === 'msg')
  assert.equal(msg.memory, 'code')
  assert.equal(msg.init.type, 'StringLiteral')
  assert.equal(msg.init.value, 'OK!')

  const pstr = body.find((n) => n.type === 'VarDecl' && n.name === 'pstr')
  assert.equal(pstr.memory, null)
  assert.equal(pstr.varType.kind, 'pointer')
  assert.equal(pstr.varType.to.memory, 'code')

  const isr = body.find((n) => n.type === 'FunctionDecl' && n.name === 'isr_t0')
  assert.equal(isr.interrupt, 1)
  assert.equal(isr.using, 2)
  assert.equal(isr.reentrant, false)

  const calc = body.find((n) => n.type === 'FunctionDecl' && n.name === 'calc')
  assert.equal(calc.reentrant, true)
  const stmts = calc.body.body
  assert.ok(stmts.some((s) => s.type === 'ForStmt'))
  assert.ok(stmts.some((s) => s.type === 'DoWhileStmt'))
  const sw = stmts.find((s) => s.type === 'SwitchStmt')
  assert.equal(sw.cases.length, 4)
  assert.equal(sw.cases[3].test, null)
  assert.ok(stmts.some((s) => s.type === 'ReturnStmt'))
  // Verify binary literal 0b00000101 parsed to 5
  const orStmt = stmts.find(
    (s) => s.type === 'ExprStmt' && s.expression.type === 'AssignExpr' && s.expression.operator === '|=',
  )
  assert.equal(orStmt.expression.right.base, 2)
  assert.equal(orStmt.expression.right.value, 5)
  // Verify arrow member access ppkt->val
  const defCase = sw.cases[3]
  const castArg = defCase.consequent[0].expression.right.argument
  assert.equal(castArg.left.type, 'MemberExpr')
  assert.equal(castArg.left.arrow, true)
  assert.equal(castArg.left.property, 'val')
})

test('parser: operator precedence and syntax error diagnostics', () => {
  const { parsed } = compileFrontend('int x = 1 + 2 * 3 == 7 && 4 < 5 || 0;\n')
  assert.equal(parsed.ok, true, JSON.stringify(parsed.diagnostics))
  const init = parsed.ast.body[0].init
  assert.equal(init.type, 'BinaryExpr')
  assert.equal(init.operator, '||')
  assert.equal(init.left.operator, '&&')
  assert.equal(init.left.left.operator, '==')
  assert.equal(init.left.left.left.operator, '+')
  assert.equal(init.left.left.left.right.operator, '*')

  const bad = parseC51('void f(void) { int a = ; P1 = 1 }\n', { file: 'bad.c' })
  assert.equal(bad.ok, false)
  assert.ok(bad.diagnostics.length >= 2)
  assert.equal(bad.diagnostics[0].file, 'bad.c')
  assert.equal(bad.diagnostics[0].severity, 'error')
})
