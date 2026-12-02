/**
 * Minimal S-expression reader for KiCad files.
 *
 * Parsed form: every list becomes an array whose first element is the keyword
 * string (`'wire'`, `'symbol'`, ...). Bare atoms become numbers when they look
 * like numbers, quoted atoms always stay strings, and strings are unescaped.
 */

/**
 * Parse one or more top-level S-expressions.
 * @param {string} text file contents
 * @returns {any[]} top-level lists
 */
export function parseSexpr(text) {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const root = []
  const stack = []
  let cur = root
  let i = 0
  const n = src.length

  while (i < n) {
    const code = src.charCodeAt(i)
    if (code === 32 || code === 9 || code === 10 || code === 13) { i += 1; continue }
    if (code === 40) { // (
      const node = []
      cur.push(node)
      stack.push(cur)
      cur = node
      i += 1
      continue
    }
    if (code === 41) { // )
      if (stack.length === 0) throw new Error(`unbalanced ')' at offset ${i}`)
      cur = stack.pop()
      i += 1
      continue
    }
    if (code === 34) { // "
      i += 1
      let value = ''
      while (i < n) {
        const ch = src[i]
        if (ch === '\\') {
          const next = src[i + 1]
          value += next === 'n' ? '\n' : next === 't' ? '\t' : next === 'r' ? '\r' : next
          i += 2
          continue
        }
        if (ch === '"') { i += 1; break }
        value += ch
        i += 1
      }
      cur.push(value)
      continue
    }
    let j = i
    while (j < n) {
      const c = src.charCodeAt(j)
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 40 || c === 41 || c === 34) break
      j += 1
    }
    const atom = src.slice(i, j)
    i = j
    cur.push(isNumeric(atom) ? Number(atom) : atom)
  }

  if (stack.length !== 0) throw new Error(`unbalanced '(' at end of input (${stack.length} open)`)
  return root
}

const NUMBER_RE = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/

function isNumeric(atom) {
  return atom !== '' && NUMBER_RE.test(atom)
}

// ---------------------------------------------------------------------------
// Node accessors
// ---------------------------------------------------------------------------

/** True when the value is a parsed list. */
export const isList = (value) => Array.isArray(value)

/** Keyword of a list node, or undefined. */
export function head(node) {
  return Array.isArray(node) && typeof node[0] === 'string' ? node[0] : undefined
}

/** First direct child list called `name`. */
export function child(node, name) {
  if (!Array.isArray(node)) return undefined
  for (let i = 1; i < node.length; i += 1) {
    const candidate = node[i]
    if (Array.isArray(candidate) && candidate[0] === name) return candidate
  }
  return undefined
}

/** Every direct child list called `name`. */
export function children(node, name) {
  const out = []
  if (!Array.isArray(node)) return out
  for (let i = 1; i < node.length; i += 1) {
    const candidate = node[i]
    if (Array.isArray(candidate) && candidate[0] === name) out.push(candidate)
  }
  return out
}

/** True when a direct child list called `name` exists. */
export function has(node, name) {
  return child(node, name) !== undefined
}

/** Bare atoms of a node, including its keyword. */
export function atoms(node) {
  if (!Array.isArray(node)) return []
  return node.filter((value) => !Array.isArray(value))
}

/** Atom at position `index` rendered as a string. */
export function strAt(node, index, fallback) {
  const value = Array.isArray(node) ? node[index] : undefined
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return fallback
}

/** Atom at position `index` rendered as a finite number. */
export function numAt(node, index, fallback) {
  const value = Array.isArray(node) ? node[index] : undefined
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value !== '' && Number.isFinite(Number(value))) return Number(value)
  return fallback
}

/** `(at x y [angle])` / `(xy x y)` as `{x, y, angle}`. */
export function position(node, fallback = { x: 0, y: 0, angle: 0 }) {
  if (!Array.isArray(node)) return { ...fallback }
  return {
    x: numAt(node, 1, fallback.x),
    y: numAt(node, 2, fallback.y),
    angle: numAt(node, 3, fallback.angle ?? 0),
  }
}

/** True when an `effects` block hides the item (`hide` atom or `(hide yes)`). */
export function isHidden(node) {
  if (!Array.isArray(node)) return false
  const effects = child(node, 'effects')
  const scope = effects ?? node
  if (scope.includes('hide')) return true
  const hide = child(scope, 'hide')
  if (hide) {
    const value = hide[1]
    return value === true || value === 'yes' || value === undefined
  }
  return false
}
