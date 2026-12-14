#!/usr/bin/env node
/** Unit tests for public/i18n.js using a minimal DOM stub and node:vm. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'public', 'i18n.js'), 'utf8')

class ClassList {
  constructor() {
    this.values = new Set()
  }

  contains(name) {
    return this.values.has(name)
  }

  toggle(name, force) {
    const enabled = force ?? !this.values.has(name)
    if (enabled) this.values.add(name)
    else this.values.delete(name)
    return enabled
  }
}

class Node {
  constructor(nodeType, tagName, ownerDocument) {
    this.nodeType = nodeType
    this.tagName = tagName ? String(tagName).toUpperCase() : undefined
    this.ownerDocument = ownerDocument
    this.parentNode = null
    this.childNodes = []
    this.attributes = new Map()
    this.classList = new ClassList()
    this.nodeValue = ''
    this._innerHTML = ''
  }

  get parentElement() {
    return this.parentNode?.nodeType === 1 ? this.parentNode : null
  }

  appendChild(child) {
    child.parentNode = this
    this.childNodes.push(child)
    this._innerHTML = ''
    return child
  }

  append(...children) {
    for (const child of children) this.appendChild(child)
  }

  hasAttribute(name) {
    return this.attributes.has(name)
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value))
  }

  matches(selector) {
    if (this.nodeType !== 1) return false
    return selector.split(',').some((part) => {
      const value = part.trim()
      if (value.startsWith('[') && value.endsWith(']')) {
        return this.hasAttribute(value.slice(1, -1))
      }
      return this.tagName === value.toUpperCase()
    })
  }

  closest(selector) {
    for (let node = this; node; node = node.parentNode) {
      if (node.matches?.(selector)) return node
    }
    return null
  }

  querySelectorAll(selector) {
    const found = []
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (child.matches(selector)) found.push(child)
        visit(child)
      }
    }
    visit(this)
    return found
  }

  get innerHTML() {
    return this._innerHTML
  }

  set innerHTML(value) {
    this._innerHTML = String(value)
    this.childNodes = []
  }
}

function createDocument() {
  const document = {
    documentElement: null,
    body: null,
    createElement(tagName) {
      return new Node(1, tagName, document)
    },
    createTextNode(text) {
      const node = new Node(3, undefined, document)
      node.nodeValue = String(text)
      return node
    },
    createTreeWalker(root, whatToFollow) {
      assert.equal(whatToFollow, 4, 'i18n must walk text nodes only')
      const nodes = []
      const visit = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType === 3) nodes.push(child)
          visit(child)
        }
      }
      visit(root)
      let index = 0
      return {
        nextNode() {
          return nodes[index++] ?? null
        },
      }
    },
  }
  document.documentElement = document.createElement('html')
  document.body = document.createElement('body')
  document.documentElement.appendChild(document.body)
  return document
}

function loadI18n(document) {
  const context = vm.createContext(document ? { document } : {})
  vm.runInContext(source, context, { filename: 'public/i18n.js' })
  return context.FixpointI18n
}

test('中文原样返回，并且 t 与 translate 行为一致', () => {
  const i18n = loadI18n()
  assert.equal(i18n.language, 'zh')
  assert.equal(i18n.translate('品牌'), '品牌')
  assert.equal(i18n.t('编译'), '编译')
})

test('英文使用词典翻译，并忽略用于查找的空白差异', () => {
  const i18n = loadI18n()
  assert.equal(i18n.apply('en'), 'en')
  assert.equal(i18n.translate('品牌'), 'Brand')
  assert.equal(i18n.t('编译'), 'Build')
  assert.equal(i18n.translate(' \n 编译\t '), 'Build')
})

test('占位符插值保留未提供的占位符', () => {
  const i18n = loadI18n()
  assert.equal(
    i18n.translate('旧版本已备份到: {path}', { path: 'D:\\work\\main.c' }),
    '旧版本已备份到: D:\\work\\main.c',
  )
  i18n.apply('en')
  assert.equal(
    i18n.translate('来源: {source}', { source: 'settings' }),
    'Source: settings',
  )
  assert.equal(
    i18n.translate('\n旧版本已备份到: {path}', { path: 'D:\\work\\main.c' }),
    'Previous version backed up to: D:\\work\\main.c',
  )
  assert.equal(
    i18n.translate('{errors} 错误 / {warnings} 警告', { errors: 0 }),
    '0 errors / {warnings} warnings',
  )
})

test('未知文本在英文模式下回落为原文本', () => {
  const i18n = loadI18n()
  i18n.apply('en')
  assert.equal(i18n.translate('尚未收录的界面文案'), '尚未收录的界面文案')
  assert.equal(i18n.translate('  尚未收录的界面文案  '), '  尚未收录的界面文案  ')
})

test('语言值归一化为 en 或 zh，并同步文档语言与样式类', () => {
  const document = createDocument()
  const i18n = loadI18n(document)

  for (const value of ['EN', 'en-US', 'fr', '', null, 42]) {
    assert.equal(i18n.apply(value), 'zh')
    assert.equal(i18n.language, 'zh')
    assert.equal(document.documentElement.lang, 'zh-CN')
    assert.equal(document.body.classList.contains('lang-zh'), true)
    assert.equal(document.body.classList.contains('lang-en'), false)
  }

  assert.equal(i18n.apply('en'), 'en')
  assert.equal(document.documentElement.lang, 'en')
  assert.equal(document.body.classList.contains('lang-en'), true)
  assert.equal(document.body.classList.contains('lang-zh'), false)
})

test('静态 DOM 快照只翻译原始节点，不翻译后来插入的模型或用户文本', () => {
  const document = createDocument()
  const { body } = document
  const pane = document.createElement('div')
  const staticBuild = document.createTextNode('编译')
  const staticBrand = document.createElement('button')
  staticBrand.setAttribute('title', '工程')
  staticBrand.appendChild(document.createTextNode('品牌'))
  pane.append(staticBuild, staticBrand)
  body.appendChild(pane)

  const i18n = loadI18n(document)
  const dynamicModel = document.createTextNode('工程')
  const dynamicUser = document.createElement('span')
  dynamicUser.appendChild(document.createTextNode('发送'))
  pane.append(dynamicModel, dynamicUser)

  i18n.apply('en')
  assert.equal(staticBuild.nodeValue, 'Build')
  assert.equal(staticBrand.childNodes[0].nodeValue, 'Brand')
  assert.equal(staticBrand.getAttribute('title'), 'Project')
  assert.equal(dynamicModel.nodeValue, '工程')
  assert.equal(dynamicUser.childNodes[0].nodeValue, '发送')

  i18n.apply('zh')
  assert.equal(staticBuild.nodeValue, '编译')
  assert.equal(staticBrand.childNodes[0].nodeValue, '品牌')
  assert.equal(staticBrand.getAttribute('title'), '工程')
  assert.equal(dynamicModel.nodeValue, '工程')
  assert.equal(dynamicUser.childNodes[0].nodeValue, '发送')
})

test('data-i18n-html 仅作用于快照中带标记的节点', () => {
  const document = createDocument()
  const { body } = document
  const marked = document.createElement('section')
  marked.setAttribute('data-i18n-html', 'new-project-help')
  marked.innerHTML = '<code>原始标记内容</code>'
  const unmarked = document.createElement('section')
  unmarked.innerHTML = '<code>原始标记内容</code>'
  const unknown = document.createElement('section')
  unknown.setAttribute('data-i18n-html', 'not-in-dictionary')
  unknown.innerHTML = '<b>保持原样</b>'
  body.append(marked, unmarked, unknown)

  const i18n = loadI18n(document)
  const lateMarked = document.createElement('section')
  lateMarked.setAttribute('data-i18n-html', 'new-project-help')
  lateMarked.innerHTML = '<code>后来插入</code>'
  body.appendChild(lateMarked)

  i18n.apply('en')
  assert.equal(marked.innerHTML, i18n.EN['new-project-help'])
  assert.equal(unmarked.innerHTML, '<code>原始标记内容</code>')
  assert.equal(unknown.innerHTML, '<b>保持原样</b>')
  assert.equal(lateMarked.innerHTML, '<code>后来插入</code>')

  i18n.apply('zh')
  assert.equal(marked.innerHTML, '<code>原始标记内容</code>')
  assert.equal(unmarked.innerHTML, '<code>原始标记内容</code>')
  assert.equal(unknown.innerHTML, '<b>保持原样</b>')
})
