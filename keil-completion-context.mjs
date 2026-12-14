/**
 * Compact, deterministic symbol context for inline completion.
 *
 * The symbol index remains the single source of truth (keil-symbols.mjs); this
 * module only ranks and formats existing records. It performs no I/O and never
 * includes file bodies, settings, credentials, or image data.
 *
 * @module keil-completion-context
 */

const IDENTIFIER_RE = /[A-Za-z_]\w*/g
const KIND_LABEL = {
  sfr: 'sfr',
  sfr16: 'sfr16',
  sbit: 'sbit',
  macro: 'define',
  typedef: 'typedef',
  struct: 'struct',
  function: 'function',
  variable: 'variable',
  linker: 'symbol',
}

function positiveInteger(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}

function identifiers(text) {
  return String(text ?? '').match(IDENTIFIER_RE) ?? []
}

function cleanText(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).replace(/\s+/g, ' ').trim() : ''
}

function formatSymbol(symbol) {
  const name = cleanText(symbol?.name)
  if (!name) return ''
  const kind = KIND_LABEL[symbol.kind] ?? (cleanText(symbol.kind) || 'symbol')
  const rawAddress = cleanText(symbol.address)
  const address = rawAddress ? ` @ ${rawAddress}` : ''
  const cleanType = cleanText(symbol.type)
  const type = cleanType ? ` ${cleanType}` : ''
  if (symbol.kind === 'function') {
    const params = Array.isArray(symbol.params) ? symbol.params.map(cleanText).filter(Boolean) : []
    return `${name}(${params.join(', ')})${cleanType ? ` -> ${cleanType}` : ''}`
  }
  if (symbol.kind === 'macro') {
    const params = Array.isArray(symbol.params) ? symbol.params.map(cleanText).filter(Boolean) : []
    const cleanDetail = cleanText(symbol.detail)
    const detail = cleanDetail ? ` = ${cleanDetail}` : ''
    return `${name}${params.length ? `(${params.join(', ')})` : ''}${detail}`
  }
  if (symbol.kind === 'struct' && Array.isArray(symbol.members) && symbol.members.length) {
    const members = symbol.members.slice(0, 6).map((member) => cleanText(member?.name)).filter(Boolean)
    return `${name} { ${members.join(', ')}${symbol.members.length > 6 ? ', …' : ''} }`
  }
  const cleanDetail = cleanText(symbol.detail)
  const detail = cleanDetail && symbol.kind !== 'linker' ? ` ${cleanDetail}` : ''
  return `${kind} ${name}${type}${address}${detail}`
}

/**
 * Select relevant declarations around the cursor.
 *
 * @param {{prefix?:string,suffix?:string,symbols?:unknown,maxChars?:number,maxItems?:number}} options
 * @returns {string} compact lines, bounded by both limits
 */
export function buildCompletionContext({ prefix = '', suffix = '', symbols, maxChars = 1200, maxItems = 24 } = {}) {
  const charBudget = positiveInteger(maxChars, 1200)
  const itemBudget = positiveInteger(maxItems, 24)
  if (!charBudget || !itemBudget || !Array.isArray(symbols) || !symbols.length) return ''

  const before = identifiers(prefix)
  const after = identifiers(suffix)
  const nearby = new Set([...before.slice(-24), ...after.slice(0, 12)])
  const seen = new Set()
  const ranked = []

  for (let index = 0; index < symbols.length; index += 1) {
    const symbol = symbols[index]
    const name = cleanText(symbol?.name)
    if (!name || seen.has(name)) continue
    seen.add(name)
    let score = symbol.from === 'source' ? 40 : symbol.from === 'header' ? 20 : 0
    if (symbol.kind === 'sfr' || symbol.kind === 'sfr16' || symbol.kind === 'sbit') score += 8
    if (nearby.has(name)) score += 100
    // Names mentioned in the nearby code are strong signals; partial identifiers
    // help when the cursor is in the middle of a word.
    for (const token of nearby) {
      if (token !== name && (name.startsWith(token) || token.startsWith(name))) score += 12
    }
    ranked.push({ symbol, name, score, index })
  }

  ranked.sort((left, right) => right.score - left.score || left.name.localeCompare(right.name) || left.index - right.index)
  const lines = []
  let used = 0
  for (const entry of ranked) {
    if (lines.length >= itemBudget) break
    const line = formatSymbol(entry.symbol)
    if (!line) continue
    const addition = line.length + (lines.length ? 1 : 0)
    if (used + addition > charBudget) continue
    lines.push(line)
    used += addition
  }
  return lines.join('\n')
}
