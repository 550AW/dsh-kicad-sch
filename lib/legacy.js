/**
 * Reader for KiCad's legacy text formats: `.sch` (EESchema Schematic, written by
 * KiCad 4/5 and by altium2kicad) plus the companion `.lib` symbol libraries.
 *
 * Legacy schematics store coordinates in mils (1/1000 inch) and carry no pin
 * geometry, so pins are resolved from the library cache (`<project>-cache.lib`
 * or any `.lib` next to the schematic). Component placement uses the explicit
 * 2x2 orientation matrix stored with every symbol, which is the same convention
 * as the modern format's transform.
 */

import { buildNets, nameNet } from './connect.js'
import { finishModel, netNodes } from './model.js'

const MIL = 0.0254

/** Cheap sniff for the legacy format. */
export function looksLikeLegacySch(text) {
  return /EESchema Schematic File Version/.test(text.slice(0, 4000))
}

/**
 * @param {string} text schematic contents
 * @param {object} context
 * @param {string} [context.file]
 * @param {{ get: (libId: string) => object | undefined }} [context.libs]
 */
export function parseLegacySch(text, context = {}) {
  const lines = text.split(/\r\n|\n|\r/)
  const components = []
  const sites = []
  const wires = []
  const junctions = []
  const noConnects = []
  const labels = []
  const subSheets = []
  const problems = []
  const header = { libs: [] }
  let titleBlock
  let version = 0
  let paper

  let i = 0
  while (i < lines.length) {
    const raw = lines[i]
    const line = raw.trimEnd()
    const trimmed = line.trim()
    if (trimmed === '') { i += 1; continue }

    if (i === 0 && /EESchema Schematic File Version/.test(trimmed)) {
      version = Number((/Version\s+(\d+)/.exec(trimmed) ?? [])[1] ?? 0)
      i += 1
      continue
    }
    if (trimmed.startsWith('LIBS:')) {
      header.libs.push(trimmed.slice(5).trim())
      i += 1
      continue
    }
    if (trimmed.startsWith('$Descr')) {
      paper = trimmed.split(/\s+/)[1]
      i += 1
      continue
    }
    if (trimmed === '$EndDescr') { i += 1; continue }
    if (trimmed === '$Comp') {
      const result = readComponent(lines, i)
      components.push(result.component)
      sites.push(...result.sites)
      problems.push(...result.problems)
      i = result.next
      continue
    }
    if (trimmed === '$Sheet') {
      const result = readSheet(lines, i)
      subSheets.push(result.sheet)
      sites.push(...result.sites)
      i = result.next
      continue
    }
    if (trimmed === '$Bitmap') {
      while (i < lines.length && lines[i].trim() !== '$EndBitmap') i += 1
      i += 1
      continue
    }
    if (/^Wire\s+(Wire|Bus)\s+(Line|Wire)$/.test(trimmed)) {
      const kind = /Bus/.test(trimmed) ? 'bus' : 'wire'
      const coords = (lines[i + 1] ?? '').trim().split(/\s+/).map(Number)
      if (coords.length >= 4 && coords.every(Number.isFinite)) {
        wires.push({
          x1: round4(coords[0] * MIL), y1: round4(coords[1] * MIL),
          x2: round4(coords[2] * MIL), y2: round4(coords[3] * MIL),
          kind,
        })
      }
      i += 2
      continue
    }
    if (/^Entry\s+Bus\s+Bus$/.test(trimmed) || /^Entry\s+Wire\s+Line$/.test(trimmed)) {
      const coords = (lines[i + 1] ?? '').trim().split(/\s+/).map(Number)
      if (coords.length >= 4 && coords.every(Number.isFinite)) {
        wires.push({
          x1: round4(coords[0] * MIL), y1: round4(coords[1] * MIL),
          x2: round4(coords[2] * MIL), y2: round4(coords[3] * MIL),
          kind: 'entry',
        })
      }
      i += 2
      continue
    }
    if (/^Wire\s+Notes\s+Line$/.test(trimmed) || /^Wire\s+Notes\s+Arc$/.test(trimmed)) {
      i += 2
      continue
    }
    if (trimmed.startsWith('Connection ')) {
      const tokens = trimmed.split(/\s+/)
      junctions.push({ x: round4(Number(tokens[2]) * MIL), y: round4(Number(tokens[3]) * MIL) })
      sites.push({ kind: 'junction', span: 'any', x: Number(tokens[2]) * MIL, y: Number(tokens[3]) * MIL })
      i += 1
      continue
    }
    if (trimmed.startsWith('NoConn ')) {
      const tokens = trimmed.split(/\s+/)
      noConnects.push({ x: round4(Number(tokens[2]) * MIL), y: round4(Number(tokens[3]) * MIL) })
      sites.push({ kind: 'noconnect', span: 'any', x: Number(tokens[2]) * MIL, y: Number(tokens[3]) * MIL })
      i += 1
      continue
    }
    const labelMatch = /^Text\s+(Label|GLabel|HLabel|Notes)\s+(.*)$/.exec(trimmed)
    if (labelMatch) {
      const kindName = labelMatch[1]
      const tokens = labelMatch[2].trim().split(/\s+/)
      const x = Number(tokens[0]) * MIL
      const y = Number(tokens[1]) * MIL
      const value = (lines[i + 1] ?? '').trim()
      if (kindName !== 'Notes') {
        const kind = kindName === 'GLabel' ? 'global' : kindName === 'HLabel' ? 'hierarchical' : 'local'
        labels.push({ kind, name: value, at: { x: round4(x), y: round4(y) } })
        sites.push({ kind, span: 'any', name: value, x, y })
      } else {
        labels.push({ kind: 'text', name: value, at: { x: round4(x), y: round4(y) } })
      }
      i += 2
      continue
    }
    if (trimmed.startsWith('Title ') || trimmed.startsWith('Date ') || trimmed.startsWith('Rev ')
      || trimmed.startsWith('Comp ') || trimmed.startsWith('Comment')) {
      titleBlock = titleBlock ?? {}
      const key = trimmed.split(/\s+/)[0]
      const value = unquote(trimmed.slice(key.length).trim())
      if (key === 'Comp') titleBlock.company = value
      else if (key.startsWith('Comment')) {
        titleBlock.comment = titleBlock.comment ?? []
        titleBlock.comment.push(value)
      } else titleBlock[key.toLowerCase()] = value
      i += 1
      continue
    }
    i += 1
  }

  const libs = context.libs ?? { get: () => undefined }
  for (const component of components) {
    const lib = libs.get(component.libId)
    if (!lib) {
      problems.push({
        severity: 'warning',
        code: 'lib-symbol-not-loaded',
        message: `${component.ref || '?'} uses "${component.libId}", whose library symbol was not found; its pins are unknown`,
        refs: [component.ref].filter(Boolean),
      })
      continue
    }
    component.libSymbol = lib.name
    component.power = lib.power === true || /^#/.test(component.ref)
    const transform = component.matrix
    const origin = component.at
    if (component.power) {
      const powerName = (component.value || lib.name || '').replace(/^~$/, '').trim()
      const pins = lib.pins.filter((pin) => pin.unit === 0 || pin.unit === component.unit)
      // Older libraries gave a power symbol's hidden pin a name of its own
      // (e.g. `+3V3` carrying a hidden `VCC` pin); that name wins, exactly as
      // in the modern reader.
      const legacyPins = pins.filter((pin) => pin.hidden && pin.type === 'power_in'
        && pin.name && pin.name !== '~' && pin.name !== powerName)
      for (const pin of pins) {
        if (pin.type !== 'power_in') continue
        const point = place(transform, origin, pin.x, pin.y)
        if (legacyPins.length === 0) {
          sites.push({
            kind: 'power', span: 'endpoint', name: powerName,
            hidden: pin.hidden, x: point.x, y: point.y, ref: component.ref,
          })
        } else if (legacyPins.includes(pin)) {
          sites.push({ kind: 'power_pin', span: 'any', name: pin.name, x: point.x, y: point.y })
        }
      }
    } else {
      for (const pin of lib.pins) {
        if (pin.unit !== 0 && pin.unit !== component.unit) continue
        if (pin.convert !== 0 && pin.convert !== component.convert) continue
        const point = place(transform, origin, pin.x, pin.y)
        const body = place(transform, origin,
          pin.x + pin.length * Math.cos((pin.angle * Math.PI) / 180),
          pin.y + pin.length * Math.sin((pin.angle * Math.PI) / 180))
        component.pins.push({
          number: pin.number,
          name: pin.name === '~' ? '' : pin.name,
          type: pin.type,
          unit: pin.unit,
          hidden: pin.hidden,
          at: { x: round4(point.x), y: round4(point.y) },
          body: { x: round4(body.x), y: round4(body.y) },
        })
        sites.push({
          kind: 'pin',
          span: pin.hidden && pin.type === 'no_connect' ? 'any' : 'endpoint',
          x: point.x,
          y: point.y,
          ref: component.ref,
          number: pin.number,
          name: pin.name === '~' ? '' : pin.name,
          type: pin.type,
          hidden: pin.hidden,
          body,
        })
        if (pin.hidden && pin.type === 'power_in' && pin.name && pin.name !== '~') {
          sites.push({ kind: 'power_pin', span: 'any', name: pin.name, x: point.x, y: point.y })
        }
      }
    }
    if (lib.graphics?.length) component.graphics = lib.graphics
    // altium2kicad names the cached library symbol after the Altium footprint and
    // leaves field 2 empty; surface that name so BOMs stay useful.
    if (!component.footprint && component.libId && !component.libId.includes(':')
      && /[0-9_-]/.test(component.libId)) {
      component.footprint = component.libId
      component.footprintFromSymbolName = true
    }
  }

  for (const component of components) {
    component.transform = component.matrix
    delete component.matrix
  }

  const mode = context.mode === 'lenient' ? 'lenient' : 'kicad'
  const connectivity = buildNets({ wires, sites, mode })
  const sheetPinNets = []
  const hierNets = []
  const nets = connectivity.nets
    .map((net, netIndex) => {
      const naming = nameNet(net)
      for (const site of net.sites) {
        if (site.kind === 'sheetpin') {
          sheetPinNets.push({ sheet: site.sheet, pin: site.name, net: naming.name, id: netIndex })
        } else if (site.kind === 'hierarchical') {
          hierNets.push({ name: site.name, net: naming.name, id: netIndex })
        }
      }
      return {
        id: netIndex,
        name: naming.name,
        kind: naming.kind,
        priority: naming.priority,
        auto: naming.auto,
        aliases: naming.aliases,
        aliasKinds: naming.aliasKinds,
        conflict: naming.conflict,
        noConnects: net.markers.length,
        nodes: netNodes(net.pins),
        pointCount: net.wires.length,
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))

  const netOfPin = new Map()
  for (const net of nets) {
    for (const node of net.nodes) netOfPin.set(`${node.ref}\u0000${node.pin}`, net.name)
  }
  for (const component of components) {
    for (const pin of component.pins ?? []) {
      pin.net = netOfPin.get(`${component.ref}\u0000${pin.number}`) ?? null
    }
  }
  const sheetPinNet = new Map(sheetPinNets.map((entry) => [`${entry.sheet}\u0000${entry.pin}`, entry.net]))
  for (const sheet of subSheets) {
    for (const pin of sheet.pins) pin.net = sheetPinNet.get(`${sheet.name}\u0000${pin.name}`) ?? null
  }

  return finishModel({
    format: 'legacy_sch',
    file: context.file,
    version,
    generator: 'EESchema (legacy text)',
    paper,
    titleBlock,
    units: 'mm',
    libraries: header.libs,
    components,
    nets,
    wires,
    junctions,
    noConnects,
    labels,
    subSheets,
    problems,
    danglingWires: connectivity.danglingWires,
    midWireAttachments: connectivity.midWireAttachments,
    connectivityMode: mode,
    sheetPinNets,
    hierNets,
  })
}

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------

function readComponent(lines, start) {
  const component = {
    ref: '',
    value: '',
    footprint: '',
    libId: '',
    unit: 1,
    convert: 1,
    at: { x: 0, y: 0 },
    matrix: { x1: 1, y1: 0, x2: 0, y2: -1 },
    properties: {},
    pins: [],
  }
  const problems = []
  const sites = []
  let i = start + 1
  let fieldId = -1
  while (i < lines.length) {
    const trimmed = lines[i].trim()
    if (trimmed === '$EndComp') { i += 1; break }
    if (trimmed.startsWith('L ')) {
      const match = /^L\s+(\S+)\s+(.*)$/.exec(trimmed)
      if (match) {
        component.libId = match[1]
        component.ref = match[2].trim()
      }
    } else if (trimmed.startsWith('U ')) {
      const tokens = trimmed.split(/\s+/)
      component.unit = Number(tokens[1]) || 1
      component.convert = Number(tokens[2]) || 1
    } else if (trimmed.startsWith('P ')) {
      const tokens = trimmed.split(/\s+/)
      component.at = { x: Number(tokens[1]) * MIL, y: Number(tokens[2]) * MIL }
    } else if (/^F\s+\d+\s/.test(trimmed)) {
      const tokens = tokenize(trimmed)
      fieldId = Number(tokens[1])
      const value = tokens[2] ?? ''
      const field = {
        id: fieldId,
        text: value,
        orient: tokens[3],
        x: Number(tokens[4]) * MIL,
        y: Number(tokens[5]) * MIL,
      }
      if (fieldId === 0) component.ref = value || component.ref
      else if (fieldId === 1) component.value = value
      else if (fieldId === 2) component.footprint = value
      else component.properties[`Field${fieldId}`] = value
      component.properties[fieldId === 0 ? 'Reference' : fieldId === 1 ? 'Value' : fieldId === 2 ? 'Footprint' : fieldId === 3 ? 'Datasheet' : `Field${fieldId}`] = value
      component.fieldPositions = component.fieldPositions ?? {}
      const positionName = fieldId === 0 ? 'Reference' : fieldId === 1 ? 'Value' : fieldId === 2 ? 'Footprint' : fieldId === 3 ? 'Datasheet' : `Field${fieldId}`
      component.fieldPositions[positionName] = { x: field.x, y: field.y, angle: field.orient === 'V' ? 90 : 0 }
    } else if (trimmed.startsWith('AR ')) {
      const refMatch = /Ref="([^"]*)"/.exec(trimmed)
      if (refMatch && refMatch[1] && /^#/.test(refMatch[1]) === /^#/.test(component.ref)) component.ref = refMatch[1]
    } else if (/^[\d-]+\s+[\d-]+\s+[\d-]+\s+[\d-]+$/.test(trimmed)) {
      const tokens = trimmed.split(/\s+/).map(Number)
      if (tokens.length === 4) {
        component.matrix = { x1: tokens[0], y1: tokens[1], x2: tokens[2], y2: tokens[3] }
      }
    }
    i += 1
  }
  if (!component.ref) {
    problems.push({
      severity: 'warning',
      code: 'component-without-reference',
      message: `symbol ${component.libId || '(unknown)'} has no reference designator`,
    })
  }
  return { component, sites, problems, next: i }
}

function readSheet(lines, start) {
  const sheet = { name: '', file: '', at: { x: 0, y: 0 }, size: { w: 0, h: 0 }, pins: [] }
  const sites = []
  let i = start + 1
  while (i < lines.length) {
    const trimmed = lines[i].trim()
    if (trimmed === '$EndSheet') { i += 1; break }
    if (trimmed.startsWith('S ')) {
      const tokens = trimmed.split(/\s+/).map(Number)
      sheet.at = { x: round4(tokens[1] * MIL), y: round4(tokens[2] * MIL) }
      sheet.size = { w: round4(tokens[3] * MIL), h: round4(tokens[4] * MIL) }
    } else if (trimmed.startsWith('F0 ')) {
      sheet.name = tokenize(trimmed)[1] ?? ''
    } else if (trimmed.startsWith('F1 ')) {
      sheet.file = tokenize(trimmed)[1] ?? ''
    } else if (/^F2\s/.test(trimmed)) {
      const tokens = tokenize(trimmed)
      const x = Number(tokens[4]) * MIL
      const y = Number(tokens[5]) * MIL
      const pin = { name: tokens[1] ?? '', type: tokens[2] ?? '', at: { x: round4(x), y: round4(y) } }
      sheet.pins.push(pin)
      sites.push({ kind: 'sheetpin', span: 'any', name: pin.name, x, y, sheet: sheet.name })
    }
    i += 1
  }
  return { sheet, sites, next: i }
}

// ---------------------------------------------------------------------------
// Legacy library files
// ---------------------------------------------------------------------------

/**
 * Index a set of `.lib` files by library key, symbol name, and alias.
 * @param {Array<{ name: string, text: string }>} files library contents
 */
export function buildLibIndex(files) {
  const bySymbol = new Map()
  const byLibrary = new Map()
  const lookup = new Map()

  for (const file of files) {
    const key = file.name.replace(/\.lib$/i, '')
    for (const symbol of parseLegacyLib(file.text)) {
      const names = [symbol.name, ...(symbol.aliases ?? [])]
      byLibrary.set(`${key}:${symbol.name}`, symbol)
      bySymbol.set(symbol.name, symbol)
      for (const alias of names) {
        lookup.set(`${key}:${alias}`, symbol)
        if (!lookup.has(alias)) lookup.set(alias, symbol)
      }
    }
  }

  return {
    get(libId) {
      if (!libId) return undefined
      const direct = lookup.get(libId)
      if (direct) return direct
      const afterColon = libId.includes(':') ? libId.slice(libId.indexOf(':') + 1) : libId
      return lookup.get(afterColon)
    },
    bySymbol,
    byLibrary,
  }
}

/** Parse the DEF blocks of one legacy `.lib` file. */
export function parseLegacyLib(text) {
  const lines = text.split(/\r\n|\n|\r/)
  const symbols = []
  let current
  let inDraw = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('DEF ')) {
      const tokens = trimmed.split(/\s+/)
      current = {
        name: tokens[1] ?? '',
        reference: tokens[2] ?? '',
        power: (tokens[tokens.length - 1] ?? '') === 'P',
        aliases: [],
        pins: [],
        graphics: [],
      }
      inDraw = false
      continue
    }
    if (!current) continue
    if (trimmed.startsWith('ALIAS ')) {
      current.aliases.push(...trimmed.slice(6).trim().split(/\s+/))
      continue
    }
    if (trimmed.startsWith('F1 ')) {
      current.value = tokenize(trimmed)[1] ?? ''
      continue
    }
    if (trimmed === 'DRAW') { inDraw = true; continue }
    if (trimmed === 'ENDDRAW') { inDraw = false; continue }
    if (trimmed === 'ENDDEF') { symbols.push(current); current = undefined; continue }
    if (!inDraw) continue

    if (trimmed.startsWith('X ')) {
      const pin = readLibPin(trimmed)
      if (pin) current.pins.push(pin)
      continue
    }
    if (trimmed.startsWith('S ')) {
      // S x1 y1 x2 y2 unit convert width fill
      const tokens = trimmed.split(/\s+/)
      current.graphics.push({
        type: 'rect',
        unit: Number(tokens[5]) || 0,
        x1: (Number(tokens[1]) || 0) * MIL, y1: (Number(tokens[2]) || 0) * MIL,
        x2: (Number(tokens[3]) || 0) * MIL, y2: (Number(tokens[4]) || 0) * MIL,
        fill: (tokens[8] ?? 'N') !== 'N',
      })
      continue
    }
    if (trimmed.startsWith('P ')) {
      // P point_count unit convert width x1 y1 ... xn yn [fill]
      const tokens = trimmed.split(/\s+/)
      const count = Number(tokens[1]) || 0
      const unit = Number(tokens[2]) || 0
      const points = []
      for (let index = 0; index < count; index += 1) {
        points.push({
          x: (Number(tokens[5 + index * 2]) || 0) * MIL,
          y: (Number(tokens[6 + index * 2]) || 0) * MIL,
        })
      }
      current.graphics.push({
        type: 'polyline',
        unit,
        points,
        fill: (tokens[5 + count * 2] ?? 'N') !== 'N',
      })
      continue
    }
    if (trimmed.startsWith('C ')) {
      // C center_x center_y radius unit convert width fill
      const tokens = trimmed.split(/\s+/)
      current.graphics.push({
        type: 'circle',
        unit: Number(tokens[5]) || 0,
        cx: (Number(tokens[1]) || 0) * MIL,
        cy: (Number(tokens[2]) || 0) * MIL,
        r: (Number(tokens[3]) || 0) * MIL,
        fill: (tokens[8] ?? 'N') !== 'N',
      })
      continue
    }
  }
  return symbols
}
const PIN_TYPE = {
  I: 'input', O: 'output', B: 'bidirectional', T: 'tri_state', P: 'passive',
  N: 'no_connect', U: 'unspecified', W: 'power_in', w: 'power_out',
}

const PIN_ANGLE = { R: 0, U: 90, L: 180, D: 270, r: 0, u: 90, l: 180, d: 270 }

function readLibPin(line) {
  const tokens = tokenize(line)
  // X name number posx posy length orientation Snum Snam unit convert etype shape
  if (tokens.length < 12) return null
  return {
    name: tokens[1] ?? '~',
    number: tokens[2] ?? '',
    x: (Number(tokens[3]) || 0) * MIL,
    y: (Number(tokens[4]) || 0) * MIL,
    length: (Number(tokens[5]) || 0) * MIL,
    angle: PIN_ANGLE[tokens[6]] ?? 0,
    unit: Number(tokens[9]) || 0,
    convert: Number(tokens[10]) || 1,
    type: PIN_TYPE[tokens[11]] ?? 'unspecified',
    hidden: (tokens[12] ?? '').startsWith('N'),
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Split a legacy line into tokens, keeping double-quoted text together. */
export function tokenize(line) {
  const tokens = []
  let current = ''
  let quoted = false
  let started = false
  for (const char of line) {
    if (char === '"') {
      quoted = !quoted
      started = true
      continue
    }
    if (!quoted && /\s/.test(char)) {
      if (started) { tokens.push(current); current = ''; started = false }
      continue
    }
    started = true
    current += char
  }
  if (started) tokens.push(current)
  return tokens
}

function place(transform, origin, x, y) {
  return {
    x: origin.x + transform.x1 * x + transform.y1 * y,
    y: origin.y + transform.x2 * x + transform.y2 * y,
  }
}

function unquote(text) {
  const trimmed = text.trim()
  if (trimmed.startsWith('"')) {
    const end = trimmed.lastIndexOf('"')
    if (end > 0) return trimmed.slice(1, end)
  }
  return trimmed
}

function round4(value) {
  return Math.round(Number(value) * 10000) / 10000
}