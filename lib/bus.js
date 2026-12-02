/**
 * Bus text parsing and member expansion, a faithful port of KiCad's
 * `NET_SETTINGS::ParseBusVector` / `ParseBusGroup`
 * (common/project/net_settings.cpp).
 *
 *  - `A[3..0]` / `A[0..3]` -> members `A0 A1 A2 A3` (ascending, bounds swapped,
 *    zero padding kept when a bound was written with a leading zero);
 *  - `NAME[1..8]` -> `NAME1 … NAME8`, no separator; the suffix may only contain
 *    `+`, `-`, `P`, `N` (plus closing formatting braces);
 *  - `{x y z}` -> `x y z`; `top{a_xyz}` -> `top.x top.y top.z`;
 *  - group members may be nested vectors/groups and quoted or backslash-escaped;
 *  - `MEMORY{A[15..0] RW}` is a *group* (the `[` is inside the member list), not
 *    a vector: a vector prefix may not contain an unescaped `{`;
 *  - a bus alias only expands *inside* a group, never as a bare label;
 *  - anything else (alphabetic ranges, `[n-m]`, a single index) is a plain net.
 *
 * Formatting markers (`^{}`, `_{}`, `~{}`) are preserved in prefixes; a `{`
 * preceded by `^`, `_` or `~` is treated as formatting, never as group braces.
 */

const DIGITS = /^\d+$/

function isSuperSubOverbar(char) {
  return char === '_' || char === '^' || char === '~'
}

function isDigit(char) {
  return char >= '0' && char <= '9'
}

/** True when the character at `pos` is escaped by an odd number of backslashes. */
function isEscaped(source, pos) {
  let backslashes = 0
  let index = pos
  while (index > 0 && source[index - 1] === '\\') {
    backslashes += 1
    index -= 1
  }
  return backslashes % 2 === 1
}

/**
 * Port of `ParseBusVector`: `prefix[begin..end]suffix`.
 * @returns {null | { prefix: string, suffix: string, members: string[] }}
 */
function parseVector(source) {
  const length = source.length
  let index = 0
  let prefix = ''
  let braceNesting = 0
  let fmtWrapsName = false
  let inQuotes = false
  let foundBracket = false

  for (; index < length; index += 1) {
    const char = source[index]
    if (char === '"' && !isEscaped(source, index)) {
      inQuotes = !inQuotes
      continue
    }
    if (inQuotes) {
      if (char === '\\' && index + 1 < length) {
        index += 1
        prefix += source[index]
      } else {
        prefix += char
      }
      continue
    }
    if (char === '{') {
      // Formatting marker (^{}, _{}, ~{}) belongs to the name; anything else
      // means this is a group bus, so the vector parse fails.
      if (index > 0 && isSuperSubOverbar(source[index - 1])) {
        braceNesting += 1
        prefix += '{'
        continue
      }
      return null
    }
    if (char === '}') {
      braceNesting -= 1
      prefix += '}'
      continue
    }
    if (char === '\\' && index + 1 < length && source[index + 1] === ' ') {
      index += 1
      prefix += ' '
      continue
    }
    if (char === ' ' || char === ']') return null
    if (char === '[') {
      if (braceNesting > 0) {
        const fmtStart = prefix.lastIndexOf('{')
        if (fmtStart > 0 && isSuperSubOverbar(prefix[fmtStart - 1])) {
          if (fmtStart === prefix.length - 1) {
            // '{' immediately precedes '[' (e.g. D_{[1..2]}): the formatting
            // decorates the range indices, not the name itself.
            prefix = prefix.slice(0, fmtStart - 1)
          } else {
            // Name characters exist between '{' and '[' (e.g. ~{BE[0..3]}).
            fmtWrapsName = true
          }
        }
      }
      foundBracket = true
      break
    }
    prefix += char
  }

  if (!foundBracket) return null
  index += 1 // '['

  if (index >= length) return null

  let beginText = ''
  let begin = null
  for (; index < length; index += 1) {
    if (source[index] === '.' && index + 1 < length && source[index + 1] === '.') {
      if (!beginText || !DIGITS.test(beginText)) return null
      begin = Number(beginText)
      index += 2
      break
    }
    if (!isDigit(source[index])) return null
    beginText += source[index]
  }
  if (begin === null) return null

  let width = beginText.length
  let padded = width > 1 && beginText[0] === '0'
  let endText = ''
  let end = null
  if (index >= length) return null
  for (; index < length; index += 1) {
    if (source[index] === ']') {
      if (!endText || !DIGITS.test(endText)) return null
      end = Number(endText)
      padded = padded || (endText.length > 1 && endText[0] === '0')
      width = Math.max(width, endText.length)
      index += 1
      break
    }
    if (!isDigit(source[index])) return null
    endText += source[index]
  }
  if (end === null) return null

  let suffix = ''
  for (; index < length; index += 1) {
    const char = source[index]
    if (char === '}') {
      braceNesting -= 1
      if (fmtWrapsName) suffix += char
    } else if (char === '+' || char === '-' || char === 'P' || char === 'N') {
      suffix += char
    } else {
      return null
    }
  }
  if (braceNesting !== 0) return null
  if (begin === end) return null
  const low = Math.min(begin, end)
  const high = Math.max(begin, end)
  // A bus vector such as DATA[0..1000000000] would allocate a billion names and
  // exhaust memory; refuse absurd ranges and leave the text as a plain label.
  const MAX_VECTOR_MEMBERS = 4096
  if (!Number.isFinite(low) || !Number.isFinite(high) || high - low > MAX_VECTOR_MEMBERS - 1) return null
  const members = []
  for (let value = low; value <= high; value += 1) {
    let digits = String(value)
    if (padded && digits.length < width) digits = digits.padStart(width, '0')
    members.push(`${prefix}${digits}${suffix}`)
  }
  return { prefix, suffix, members }
}

/**
 * Port of `ParseBusGroup`: `prefix{member member ...}`.
 * @returns {null | { prefix: string, members: string[] }}
 */
function parseGroupText(source) {
  const length = source.length
  let index = 0
  let prefix = ''
  let braceNesting = 0
  let inQuotes = false

  for (; index < length; index += 1) {
    const char = source[index]
    if (char === '"' && !isEscaped(source, index)) {
      inQuotes = !inQuotes
      continue
    }
    if (inQuotes) {
      if (char === '\\' && index + 1 < length) {
        index += 1
        prefix += source[index]
      } else {
        prefix += char
      }
      continue
    }
    if (char === '{') {
      if (index > 0 && isSuperSubOverbar(source[index - 1])) {
        braceNesting += 1
        prefix += '{'
        continue
      }
      break
    }
    if (char === '}') {
      braceNesting -= 1
      prefix += '}'
      continue
    }
    if (char === '\\' && index + 1 < length && source[index + 1] === ' ') {
      index += 1
      prefix += ' '
      continue
    }
    // Unescaped space, '[' or ']' in a bus group prefix is not allowed.
    if (char === ' ' || char === '[' || char === ']') return null
    prefix += char
  }

  if (braceNesting !== 0) return null
  if (index >= length) return null // no opening brace -> not a group
  index += 1 // '{'
  if (index >= length) return null

  // Scan members, splitting on unescaped spaces/commas. Quoted strings and
  // backslash-escaped spaces keep their spaces inside the member name.
  const members = []
  let current = ''
  braceNesting = 0
  inQuotes = false
  for (; index < length; index += 1) {
    const char = source[index]
    if (char === '"' && !isEscaped(source, index)) {
      inQuotes = !inQuotes
      continue
    }
    if (inQuotes) {
      if (char === '\\' && index + 1 < length) {
        index += 1
        current += source[index]
      } else {
        current += char
      }
      continue
    }
    if (char === '{') {
      if (index > 0 && isSuperSubOverbar(source[index - 1])) {
        braceNesting += 1
        current += '{'
        continue
      }
      return null
    }
    if (char === '}') {
      if (braceNesting > 0) {
        braceNesting -= 1
        current += '}'
        continue
      }
      if (current) members.push(current)
      return { prefix, members }
    }
    if (char === '\\' && index + 1 < length && source[index + 1] === ' ') {
      index += 1
      current += ' '
      continue
    }
    if (char === ' ' || char === ',') {
      if (current) members.push(current)
      current = ''
      continue
    }
    current += char
  }
  return null
}

/**
 * Expand a bus label text into its bus members.
 *
 * Mirrors `SCH_CONNECTION::ConfigureFromLabel`: try a vector first, then a
 * group, otherwise the text is a plain net. Group members may themselves be
 * vectors/groups (nested one level at a time) or bus alias names; the resulting
 * members are flattened to leaf nets, which is what connectivity matches on
 * (KiCad matches `Name(true)`, i.e. prefix + local name + suffix).
 *
 * @param {string} text label text
 * @param {Map<string, string[]>} aliases `(bus_alias ...)` member strings by name
 * @returns {null | { type: 'vector'|'group', prefix: string, suffix: string, members: Array<{ full: string, local: string, index: number }> }}
 */
export function parseBusText(text, aliases = new Map()) {
  const source = String(text ?? '').trim()
  if (!source) return null

  const vector = parseVector(source)
  if (vector) {
    return {
      type: 'vector',
      prefix: vector.prefix,
      suffix: vector.suffix,
      members: vector.members.map((full, index) => ({ full, local: full, index })),
    }
  }

  const group = parseGroupText(source)
  if (!group) return null
  const { prefix } = group
  const members = []
  for (const token of group.members) {
    const expanded = expandGroupMember(token, prefix, aliases)
    for (const member of expanded) {
      members.push({
        full: prefix ? `${prefix}.${member.full}` : member.full,
        local: member.full,
        index: members.length,
      })
    }
  }
  return { type: 'group', prefix, suffix: '', members }
}

/**
 * Expand one group member. A member may be a bus alias (expanded once, as KiCad
 * does in `ConfigureFromLabel`), a nested vector/group, or a plain net.
 */
function expandGroupMember(token, prefix, aliases) {
  const name = String(token ?? '')
  if (!name) return []
  const alias = aliases.get(name)
  if (alias !== undefined) {
    const expanded = []
    for (const entry of alias) {
      const parsed = parseBusText(entry, new Map())
      if (parsed) for (const member of parsed.members) expanded.push({ full: member.full })
      else expanded.push({ full: String(entry) })
    }
    return expanded
  }
  const parsed = parseBusText(name, new Map())
  if (parsed) return parsed.members.map((member) => ({ full: member.full }))
  return [{ full: name }]
}
