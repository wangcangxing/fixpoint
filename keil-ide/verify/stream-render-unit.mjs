#!/usr/bin/env node
/**
 * Checks two streaming/rendering rules on the REAL functions from public/app.js,
 * against a minimal DOM stub (same trick as verify/md-unit.mjs — no browser needed).
 *
 *  1. renderInline() must never turn model output into a `javascript:` / `data:` /
 *     `vbscript:` link: those are actions, not text, and the model does not get to
 *     pick them. Only http(s)/mailto become <a>.
 *  2. createStreamRenderer() must be append-only for the finished prefix: every
 *     node it already appended has to still be the same node on the next frame (that
 *     is what stops long answers from crawling and clears the user's selection), and
 *     the incremental DOM has to say exactly what a whole-text render says.
 *
 * Usage: node keil-ide/verify/stream-render-unit.mjs
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { splitStreamBlocks } from '../public/stream-blocks.mjs'

const here = dirname(fileURLToPath(import.meta.url))

class Node {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase()
    this.childNodes = []
    this.style = {}
    this._text = ''
  }
  appendChild(child) {
    this.childNodes.push(child)
    return child
  }
  append(...children) {
    for (const child of children) this.childNodes.push(child)
  }
  get parentNode() {
    return this._parent ?? null
  }
  set textContent(value) {
    this._text = String(value)
    for (const child of this.childNodes) child._parent = null
    this.childNodes = []
  }
  get textContent() {
    if (this.childNodes.length === 0) return this._text
    return this.childNodes.map((child) => child.textContent).join('')
  }
}
// Keep `_parent` in sync the way the app relies on ("is this host still in bodyEl?")
// — the real DOM sets parentNode from append()/appendChild(); the stub must too,
// otherwise createStreamRenderer would look like it rebuilds its hosts every frame.
const patchParent = () => {
  const appendChild = Node.prototype.appendChild
  Node.prototype.appendChild = function patched(child) {
    child._parent = this
    return appendChild.call(this, child)
  }
  const append = Node.prototype.append
  Node.prototype.append = function patchedAppend(...children) {
    for (const child of children) {
      child._parent = this
      append.call(this, child)
    }
  }
}
patchParent()

globalThis.document = {
  createElement: (tag) => new Node(tag),
  createTextNode: (text) => {
    const node = new Node('#text')
    node._text = String(text)
    return node
  },
  createDocumentFragment: () => new Node('#fragment'),
}
globalThis.state = { monaco: null }
globalThis.window = globalThis
globalThis.__streamBlocks = { splitStreamBlocks }

const source = readFileSync(join(here, '..', 'public', 'app.js'), 'utf8')

function pickFunction(name) {
  const at = source.indexOf(`\nfunction ${name}(`)
  if (at < 0) throw new Error(`app.js 里找不到 ${name}()`)
  const end = source.indexOf('\n}', at)
  if (end < 0) throw new Error(`${name}() 找不到函数结尾`)
  return source.slice(at + 1, end + 2)
}

const start = source.indexOf('/* ---------- tiny Markdown renderer')
const incremental = source.indexOf('function createStreamRenderer')
const afterCreate = source.indexOf('\n/** Show which AI backend the panel will use. */')
if (start < 0 || incremental < 0 || afterCreate < 0) {
  console.error('无法从 app.js 里定位渲染器代码块')
  process.exit(1)
}
const rendererSource = source.slice(start, source.indexOf('function appendMessage'))
const streamSource = source.slice(incremental, afterCreate)
const factory = new Function(
  `const t = (text) => text;\n${pickFunction('splitFileMarker')}\n${rendererSource}\n${streamSource}; return { renderMarkdown, renderInline, createStreamRenderer }`,
)
const { renderMarkdown, renderInline, createStreamRenderer } = factory()

let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      ${detail}`}`)
}

/** Inline-render one line and hand back the nodes it produced. */
const inline = (text) => {
  const host = document.createElement('p')
  renderInline(host, text)
  return host.childNodes
}
const anchors = (nodes) => nodes.filter((n) => n.tagName === 'A')

/* ---------------- 1. link protocol ---------------- */

for (const bad of [
  '[点这里](javascript:alert(1))',
  '[点这里](JavaScript:alert(1))',
  '[data](data:text/html;base64,PHNjcmlwdD4=)',
  '[vbs](vbscript:msgbox)',
  '[file](file:///C:/Windows/System32/calc.exe)',
  '[rel](/api/file?path=x)',
]) {
  const nodes = inline(bad)
  const links = anchors(nodes)
  const text = nodes.map((n) => n.textContent).join('')
  // The label may be followed by a stray ")" — the inline token regex stops at the
  // first ")", which predates this fix. What matters: no <a>, and none of the
  // dangerous scheme leaks into clickable/visible-as-a-link output.
  check(
    `拒绝 ${bad}`,
    links.length === 0 && /javascript|data:|vbscript|file:/.test(text) === false,
    `got anchors=${links.length} href=${links[0]?.href ?? '-'} text=${JSON.stringify(text)}`,
  )
}

for (const good of ['[官方文档](https://example.com/a)', '[写信](mailto:a@b.c)', 'https://example.com/x']) {
  const links = anchors(inline(good))
  const wanted = good.startsWith('[') ? /\((.+)\)$/.exec(good)[1] : good
  check(`允许 ${good}`, links.length === 1 && links[0].href === wanted, `got ${JSON.stringify(links.map((l) => l.href))}`)
}

/* ---------------- 2. incremental streaming renderer ---------------- */

const ANSWER = [
  '## 定时器初值',
  '',
  '把延时换成定时器中断，初值这样算。',
  '',
  '```c',
  'void T0_ISR(void) interrupt 1',
  '{',
  '  TH0 = 0xFC;',
  '',
  '  TL0 = 0x18;',
  '}',
  '```',
  '',
  '- 第一点',
  '- 第二点',
  '',
  '结束语。',
].join('\n')

const bodyEl = document.createElement('div')
bodyEl.className = 'md'
const box = { bodyEl, setBody: (value) => { bodyEl.textContent = ''; bodyEl.appendChild(renderMarkdown(value)) } }
const renderStreaming = createStreamRenderer(box)

let previousStableNodes = []
let appended = 0
let identityBroken = 0
let textMismatch = 0
for (let cut = 0; cut <= ANSWER.length; cut += 7) {
  const full = ANSWER.slice(0, cut)
  renderStreaming(full)
  const stableHost = bodyEl.childNodes.find((n) => n.className === 'md-stable')
  const tailHost = bodyEl.childNodes.find((n) => n.className === 'md-tail')
  if (!stableHost || !tailHost) {
    identityBroken += 1
    break
  }
  // Append-only: everything rendered before must still be the SAME node.
  for (let i = 0; i < previousStableNodes.length; i += 1) {
    if (stableHost.childNodes[i] !== previousStableNodes[i]) identityBroken += 1
  }
  appended += stableHost.childNodes.length - previousStableNodes.length
  previousStableNodes = stableHost.childNodes.slice()
  if (bodyEl.textContent !== renderMarkdown(full).textContent) textMismatch += 1
}

check('稳定区只追加、不重建（节点身份保持不变）', identityBroken === 0, `identityBroken=${identityBroken}`)
check('流式渲染结果 = 全量渲染结果（不丢字/不重复）', textMismatch === 0, `mismatch frames=${textMismatch}`)
check('稳定区确实被复用了若干块', appended > 2, `appended stable blocks=${appended}`)

// The `done` frame re-renders whole text through setBody: the two hosts must go away
// and the final DOM must match a plain full render.
box.setBody(ANSWER)
check(
  '最终 setBody 覆盖掉 md-stable/md-tail',
  bodyEl.childNodes.every((n) => n.className !== 'md-stable' && n.className !== 'md-tail'),
  `left=${bodyEl.childNodes.map((n) => n.className || n.tagName).join(',')}`,
)
check('最终文本与全量渲染一致', bodyEl.textContent === renderMarkdown(ANSWER).textContent)

// A rewritten prefix (server's final text differs) must restart, not append.
renderStreaming('完全不同的开头\n\n新的段落\n\n尾巴')
check('前缀被改写时重置稳定区', bodyEl.textContent.includes('完全不同的开头') && !bodyEl.textContent.includes('定时器初值'), bodyEl.textContent.slice(0, 80))

// No splitter module (it failed to load) -> falls back to whole-text setBody.
delete globalThis.__streamBlocks
bodyEl.textContent = ''
renderStreaming(ANSWER)
check('缺少 stream-blocks.mjs 时回退到全量渲染', bodyEl.textContent === renderMarkdown(ANSWER).textContent)

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`)
process.exitCode = failed === 0 ? 0 : 1
