/**
 * Reader for modern KiCad `.kicad_sch` files (S-expression, KiCad 6+).
 *
 * Produces the shared schematic model consumed by the report and drawing code:
 * components with resolved pin positions, wires, labels, sub-sheets, and the
 * net grouping derived from geometry.
 */

import { child, children, has, isHidden, numAt, parseSexpr, position, strAt } from './sexpr.js'
import { placePoint, symbolTransform } from './geometry.js'
import { buildNets, nameNet } from './connect.js'
import { finishModel, netNodes } from './model.js'
import { parseBusText } from './bus.js'
import { busSubgraphs, busTouchesPoint } from './bus-graph.js'

/** Cheap sniff for the modern format. */
export function looksLikeModernKiCadSch(text) {
  const head = text.slice(0, 4000)
  return /\(\s*kicad_sch\b/.test(head)
}

/**
 * @param {string} text file contents
 * @param {{ file?: string, mode?: 'kicad'|'lenient' }} [context]
 * @returns {object} schematic model
 */
export function parseKiCadSch(text, context = {}) {
  const roots = parseSexpr(text)
  const root = roots.find((node) => Array.isArray(node) && node[0] === 'kicad_sch')
  if (!root) throw new Error('not a .kicad_sch file: no (kicad_sch ...) root')

  const version = numAt(child(root, 'version'), 1, 0)
  const rootUuid = strAt(child(root, 'uuid'), 1, '')
  const promotedLabels = context.promotedLabels instanceof Set ? context.promotedLabels : undefined
  // KiCad 6.0-era files keep per-path references in a root-level block instead
  // of per-symbol `instances`; both forms are read.
  const symbolInstances = []
  const instancesNode = child(root, 'symbol_instances')
  if (instancesNode) {
    for (const pathNode of children(instancesNode, 'path')) {
      symbolInstances.push({
        path: strAt(pathNode, 1, ''),
        reference: strAt(child(pathNode, 'reference'), 1, ''),
        unit: numAt(child(pathNode, 'unit'), 1, 1),
      })
    }
  }
  const generatorNode = child(root, 'generator') ?? child(root, 'host')
  const generator = generatorNode ? generatorNode.slice(1).map(String).join(' ') : ''

  const libSymbols = readLibSymbols(root)
  const components = []
  const sites = []
  const pinUnions = []
  const problems = []

  // ---- placed symbols -----------------------------------------------------
  for (const node of children(root, 'symbol')) {
    const libId = strAt(child(node, 'lib_id'), 1, '')
    // Alternate / derived symbol chosen inside the library.
    const alternate = strAt(child(node, 'lib_name'), 1, '')
    const at = position(child(node, 'at'), { x: 0, y: 0, angle: 0 })
    const mirrorNode = child(node, 'mirror')
    const mirror = mirrorNode ? strAt(mirrorNode, 1) : undefined
    const unit = numAt(child(node, 'unit'), 1, 1)
    const convert = numAt(child(node, 'convert'), 1, 1)

    const properties = readProperties(node)
    const fieldPositions = readFieldPositions(node)
    const instances = readInstances(node)
    const reference = pickReference(properties, instances)
    const value = properties.Value ?? ''
    const footprint = properties.Footprint ?? ''
    const lib = (alternate && libSymbols.get(alternate)) || resolveLibSymbol(libSymbols, libId)
    // A multi-unit symbol can be placed as a different unit on another sheet
    // instance; the design loader re-parses the page with these overrides.
    const componentUuid = strAt(child(node, 'uuid'), 1, '')
    const override = componentUuid && context.overrides instanceof Map
      ? context.overrides.get(componentUuid)
      : undefined
    const effectiveUnit = override?.unit ?? unit
    const effectiveReference = override?.reference ?? reference
    if (override?.reference) {
      properties.Reference = override.reference
    }

    const component = {
      ref: effectiveReference,
      value,
      footprint,
      libId,
      unit: effectiveUnit,
      at: { x: round4(at.x), y: round4(at.y), angle: at.angle },
      mirror: mirror ?? null,
      dnp: truthy(child(node, 'dnp')?.[1]),
      inBom: child(node, 'in_bom') ? truthy(child(node, 'in_bom')[1]) : true,
      onBoard: child(node, 'on_board') ? truthy(child(node, 'on_board')[1]) : true,
      power: Boolean(lib?.power),
      uuid: strAt(child(node, 'uuid'), 1, ''),
      instances,
      properties,
      pins: [],
    }

    // KiCad 6.0-era files store this symbol's per-path references in the root
    // `symbol_instances` block; fold the matching entries into `instances`.
    if (symbolInstances.length > 0 && component.uuid) {
      const suffix = `/${component.uuid}`
      for (const entry of symbolInstances) {
        if (!entry.path.endsWith(suffix)) continue
        const prefix = entry.path.slice(0, -suffix.length)
        if (!component.instances.some((existing) => existing.path === prefix)) {
          component.instances.push({ path: prefix, reference: entry.reference, unit: entry.unit })
        }
      }
    }

    if (alternate) component.libAltName = alternate

    if (!lib) {
      problems.push({
        severity: 'error',
        code: 'unresolved-lib-symbol',
        message: `${reference || '?'} references "${libId}", which is missing from lib_symbols`,
        refs: [reference].filter(Boolean),
      })
    } else {
      if (lib.extends) component.libExtends = lib.extends
      const transform = symbolTransform(at.angle, mirror)
      if (component.power) {
        // A power symbol names the net it touches; it is not a netlist node.
        const powerName = (value || lib.value || '').trim() || reference.replace(/^#/, '')
        // PWR_FLAG is an ERC marker, not a net name: it must never drive a rail.
        if (/^PWR_FLAG$/i.test(powerName) || /^#FLG/i.test(reference)) continue
        const unitPins = pinsForUnit(lib, effectiveUnit, convert)
        // Legacy libraries kept a hidden power pin whose name differs from the
        // symbol value; KiCad then uses that pin name as the global net name.
        const legacyPins = unitPins.filter((pin) => pin.hidden && pin.type === 'power_in'
          && pin.name && pin.name !== '~' && pin.name !== powerName)
        for (const pin of unitPins) {
          const point = placePoint(transform, at, pin.x, pin.y)
          if (legacyPins.length === 0) {
            sites.push({ kind: 'power', span: 'endpoint', name: powerName, x: point.x, y: point.y, ref: effectiveReference })
          } else if (legacyPins.includes(pin)) {
            sites.push({ kind: 'power_pin', span: 'any', name: pin.name, x: point.x, y: point.y })
          }
        }
      } else {
        for (const pin of pinsForUnit(lib, effectiveUnit, convert)) {
          const point = placePoint(transform, at, pin.x, pin.y)
          const body = pinBodyPoint(pin, transform, at)
          component.pins.push({
            number: pin.number,
            name: pin.name,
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
            ref: effectiveReference,
            number: pin.number,
            name: pin.name,
            type: pin.type,
            hidden: pin.hidden,
            body,
            component,
          })
          // A hidden power-input pin on an ordinary symbol is a global net
          // named after the pin, the classic 74xx / legacy-library behaviour.
          if (pin.hidden && pin.type === 'power_in' && pin.name && pin.name !== '~') {
            sites.push({ kind: 'power_pin', span: 'any', name: pin.name, x: point.x, y: point.y })
          }
        }
      }
      const jumperGroups = lib.jumperPinGroups ?? readJumperGroups(node)
      if (jumperGroups.length > 0) component.jumperGroups = jumperGroups
      if (lib.duplicatePinNumbersAreJumpers || has(node, 'duplicate_pin_numbers_are_jumpers')) {
        component.duplicatePinNumbersAreJumpers = true
      }
    }

    if (lib?.graphics?.length) component.graphics = lib.graphics
    components.push(component)
  }

  // ---- jumpers: pins sharing an internal connection ----------------------
  buildJumperUnions(components, sites, pinUnions)

  // ---- wires, junctions, markers, labels --------------------------------
  const wires = []
  for (const node of children(root, 'wire')) wires.push(readPolyline(node, 'wire'))
  for (const node of children(root, 'bus')) wires.push(readPolyline(node, 'bus'))
  for (const node of children(root, 'bus_entry')) wires.push(readBusEntry(node))

  const junctions = []
  for (const node of children(root, 'junction')) {
    const at = position(child(node, 'at'))
    junctions.push({ x: round4(at.x), y: round4(at.y) })
    sites.push({ kind: 'junction', span: 'any', x: at.x, y: at.y })
  }

  const noConnects = []
  for (const node of children(root, 'no_connect')) {
    const at = position(child(node, 'at'))
    noConnects.push({ x: round4(at.x), y: round4(at.y) })
    sites.push({ kind: 'noconnect', span: 'any', x: at.x, y: at.y })
  }

  const labels = []
  const labelSpecs = [
    ['label', 'local'],
    ['global_label', 'global'],
    ['hierarchical_label', 'hierarchical'],
    ['text', 'text'],
  ]
  for (const [nodeName, kind] of labelSpecs) {
    for (const node of children(root, nodeName)) {
      const at = position(child(node, 'at'))
      const name = strAt(node, 1, '')
      const promoted = kind === 'local' && promotedLabels !== undefined && promotedLabels.has(name)
      labels.push({ kind, name, promoted: promoted || undefined, at: { x: round4(at.x), y: round4(at.y), angle: at.angle } })
      if (kind !== 'text') {
        sites.push({ kind: promoted ? 'global' : kind, span: 'any', name, x: at.x, y: at.y })
      }
    }
  }

  // ---- hierarchical sheets ----------------------------------------------
  const subSheets = []
  const sheetPinBuses = []
  for (const node of children(root, 'sheet')) {
    const at = position(child(node, 'at'))
    const size = child(node, 'size')
    const properties = readProperties(node)
    const sheet = {
      name: properties.Sheetname ?? properties['Sheet name'] ?? '',
      file: properties.Sheetfile ?? properties['Sheet file'] ?? '',
      uuid: strAt(child(node, 'uuid'), 1, ''),
      at: { x: round4(at.x), y: round4(at.y) },
      size: { w: round4(numAt(size, 1, 0)), h: round4(numAt(size, 2, 0)) },
      page: readSheetPage(node),
      pins: [],
    }
    for (const pinNode of children(node, 'pin')) {
      const pinAt = position(child(pinNode, 'at'))
      const pin = {
        name: strAt(pinNode, 1, ''),
        type: strAt(pinNode, 2, ''),
        at: { x: round4(pinAt.x), y: round4(pinAt.y), angle: pinAt.angle },
      }
      sheet.pins.push(pin)
      sites.push({ kind: 'sheetpin', span: 'any', name: pin.name, x: pinAt.x, y: pinAt.y, sheet: sheet.name })
    }
    subSheets.push(sheet)
  }

  // ---- buses -------------------------------------------------------------
  // A label or sheet pin lying on a bus line is a bus driver; its text expands
  // into member names. Wire nets join a member purely by name, never by the
  // bus entry geometry (KiCad types bus entries as nets and never propagates
  // them into the bus).
  const busAliases = new Map(Object.entries(context.busAliases ?? {}))
  for (const aliasNode of children(root, 'bus_alias')) {
    const name = strAt(aliasNode, 1, '')
    const memberNode = child(aliasNode, 'members')
    const members = (memberNode ? memberNode.slice(1) : aliasNode.slice(2))
      .filter((value) => typeof value === 'string')
    if (name) busAliases.set(name, members)
  }
  const buses = []
  const busSegments = wires.filter((wire) => wire.kind === 'bus')
  if (busSegments.length > 0) {
    const groups = busSubgraphs(busSegments, junctions)
    for (const group of groups) {
      const texts = []
      for (const [labelIndex, label] of labels.entries()) {
        if (label.kind === 'text') continue
        if (!busTouchesPoint(group, label.at.x, label.at.y)) continue
        texts.push({ text: label.name, kind: label.kind, priority: priorityForKind(label.kind) })
        label.busId = group.id
        void labelIndex
      }
      for (const sheet of subSheets) {
        for (const pin of sheet.pins) {
          if (!busTouchesPoint(group, pin.at.x, pin.at.y)) continue
          texts.push({ text: pin.name, kind: 'sheetpin', priority: 2, sheet: sheet.name })
          sheetPinBuses.push({ sheet: sheet.name, pin: pin.name, busId: group.id })
        }
      }
      if (texts.length === 0) continue
      texts.sort((a, b) => (b.priority - a.priority) || a.text.localeCompare(b.text))
      let driver
      for (const candidate of texts) {
        if (candidate.kind === 'text') continue
        const expanded = parseBusText(candidate.text, busAliases)
        if (expanded) { driver = { text: candidate.text, expansion: expanded, priority: candidate.priority }; break }
      }
      if (!driver) continue
      buses.push({
        id: group.id,
        texts,
        driver: driver.text,
        priority: driver.priority,
        type: driver.expansion.type,
        members: driver.expansion.members,
      })
    }
  }

  // ---- connectivity ------------------------------------------------------
  const mode = context.mode === 'lenient' ? 'lenient' : 'kicad'
  const connectivity = buildNets({ wires, sites, pinUnions, mode })
  const sheetPinNets = []
  const hierNets = []
  const nets = connectivity.nets
    .map((net, netIndex) => {
      // A label lying on a bus line names the bus member it spells out. Every
      // bus the net touches matters: a net bridging two buses is named after
      // the bus declared last (KiCad renames members in that order).
      const busMembers = resolveBusMembers(net.sites, buses)
      const written = nameNet(net, { sheetPrefix: '/' })
      // A global label or hidden global power pin outranks the bus itself, so
      // KiCad lets that driver rename the member; the net then carries the
      // driver's pathless name (e.g. "A0" instead of "/A0").
      const chosen = busMembers.length > 0 ? busMembers[busMembers.length - 1] : undefined
      const upgraded = chosen !== undefined && (written.priority ?? 0) >= 6
      const naming = upgraded
        ? written
        : chosen
          ? { name: `/${chosen.full}`, kind: 'bus', priority: chosen.priority ?? 4, auto: false, aliases: [`/${chosen.full}`] }
          : written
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
        busMember: chosen,
        busMembers,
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
    for (const pin of component.pins) {
      pin.net = netOfPin.get(`${component.ref}\u0000${pin.number}`) ?? null
    }
  }
  const sheetPinNet = new Map(sheetPinNets.map((entry) => [`${entry.sheet}\u0000${entry.pin}`, entry.net]))
  for (const sheet of subSheets) {
    for (const pin of sheet.pins) {
      pin.net = sheetPinNet.get(`${sheet.name}\u0000${pin.name}`) ?? null
    }
  }

  return finishModel({
    format: 'kicad_sch',
    file: context.file,
    version,
    generator,
    uuid: rootUuid,
    symbolInstances,
    paper: strAt(child(root, 'paper'), 1, ''),
    titleBlock: readTitleBlock(root),
    units: 'mm',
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
    buses,
    sheetPinBuses,
    busAliases: [...busAliases.keys()],
    busAliasMembers: Object.fromEntries(busAliases),
    extra: { libraryCount: libSymbols.size },
  })
}

// ---------------------------------------------------------------------------
// Library symbols
// ---------------------------------------------------------------------------

function resolveBusMembers(sites, buses) {
  const matches = []
  const seen = new Set()
  for (const site of sites ?? []) {
    if (site.kind !== 'local' && site.kind !== 'global' && site.kind !== 'hierarchical') continue
    const text = String(site.name ?? '')
    if (!text) continue
    for (const bus of buses) {
      // Members are matched by their full name only: a bare local label does
      // not reach a group member whose name is prefixed (MEMORY{A0 RW} needs
      // the MEMORY.A0 spelling).
      const index = bus.members.findIndex((member) => member.full === text)
      if (index < 0) continue
      const key = `${bus.id}:${index}`
      if (seen.has(key)) continue
      seen.add(key)
      matches.push({ busId: bus.id, index, local: text, full: bus.members[index].full, priority: bus.priority })
    }
  }
  return matches.sort((a, b) => a.busId - b.busId)
}

function priorityForKind(kind) {
  if (kind === 'global') return 7
  if (kind === 'local') return 4
  if (kind === 'hierarchical') return 3
  return 2
}

function readProperties(node) {
  const properties = {}
  for (const property of children(node, 'property')) {
    const name = strAt(property, 1, '')
    const value = strAt(property, 2, '')
    if (name) properties[name] = value
  }
  return properties
}

/** Absolute positions of each property field, keyed by field name. */
function readFieldPositions(node) {
  const positions = {}
  for (const property of children(node, 'property')) {
    const name = strAt(property, 1, '')
    if (!name) continue
    const at = position(child(property, 'at'), { x: 0, y: 0, angle: 0 })
    positions[name] = { x: round4(at.x), y: round4(at.y), angle: at.angle, hidden: isHidden(property) }
  }
  return positions
}

function readTitleBlock(root) {
  const block = child(root, 'title_block')
  if (!block) return undefined
  const comments = children(block, 'comment').map((comment) => strAt(comment, 2, ''))
  return {
    title: strAt(child(block, 'title'), 1, ''),
    date: strAt(child(block, 'date'), 1, ''),
    rev: strAt(child(block, 'rev'), 1, ''),
    company: strAt(child(block, 'company'), 1, ''),
    comment: comments.filter((value) => value !== ''),
  }
}

function readLibSymbols(root) {
  const symbols = new Map()
  const container = child(root, 'lib_symbols')
  if (!container) return symbols
  for (const node of children(container, 'symbol')) {
    const libId = strAt(node, 1, '')
    if (!libId) continue
    const pins = []
    const graphics = []
    for (const sub of children(node, 'symbol')) {
      const subName = strAt(sub, 1, '')
      const match = /_(\d+)_(\d+)$/.exec(subName)
      const unit = match ? Number(match[1]) : 0
      const style = match ? Number(match[2]) : 1
      for (const pinNode of children(sub, 'pin')) pins.push(readLibPin(pinNode, unit, style))
      for (const graphicNode of children(sub, 'rectangle')) graphics.push(readRectangle(graphicNode, unit, style))
      for (const graphicNode of children(sub, 'polyline')) graphics.push(readPolylineGraphic(graphicNode, unit, style))
      for (const graphicNode of children(sub, 'circle')) graphics.push(readCircle(graphicNode, unit, style))
    }
    // A derived symbol (`extends`) has no sub-symbols of its own.
    const inherited = child(node, 'extends')
    const properties = readProperties(node)
    const duplicateNode = child(node, 'duplicate_pin_numbers_are_jumpers')
    symbols.set(libId, {
      libId,
      power: has(node, 'power'),
      extends: inherited ? strAt(inherited, 1) : undefined,
      reference: properties.Reference,
      value: properties.Value,
      footprint: properties.Footprint,
      description: properties.ki_description ?? properties.Description,
      duplicatePinNumbersAreJumpers: duplicateNode ? truthy(duplicateNode[1]) : false,
      jumperPinGroups: readJumperGroups(node),
      pins,
      graphics,
    })
  }
  return symbols
}

function readLibPin(node, unit, style) {
  const at = position(child(node, 'at'))
  const length = numAt(child(node, 'length'), 1, 0)
  const nameNode = child(node, 'name')
  const numberNode = child(node, 'number')
  const hidden = node.includes('hide') || truthy(child(node, 'hide')?.[1])
  return {
    x: at.x,
    y: at.y,
    angle: at.angle,
    length,
    unit,
    style,
    type: strAt(node, 1, 'unspecified'),
    shape: strAt(node, 2, 'line'),
    name: strAt(nameNode, 1, ''),
    number: strAt(numberNode, 1, ''),
    hidden,
  }
}

function readRectangle(node, unit, style) {
  const startNode = child(node, 'start')
  const endNode = child(node, 'end')
  return {
    type: 'rect',
    unit,
    style,
    x1: numAt(startNode, 1, 0),
    y1: numAt(startNode, 2, 0),
    x2: numAt(endNode, 1, 0),
    y2: numAt(endNode, 2, 0),
    fill: readFill(node),
  }
}

function readCircle(node, unit, style) {
  const centerNode = child(node, 'center')
  return {
    type: 'circle',
    unit,
    style,
    cx: numAt(centerNode, 1, 0),
    cy: numAt(centerNode, 2, 0),
    r: numAt(child(node, 'radius'), 1, 0),
    fill: readFill(node),
  }
}

function readPolylineGraphic(node, unit, style) {
  const pts = child(node, 'pts')
  const points = children(pts, 'xy').map((xy) => ({ x: numAt(xy, 1, 0), y: numAt(xy, 2, 0) }))
  return { type: 'polyline', unit, style, points, fill: readFill(node) }
}

function readFill(node) {
  const fillNode = child(node, 'fill')
  const type = strAt(child(fillNode ?? [], 'type'), 1, '')
  return type === 'background' || type === 'outline' ? type : undefined
}

function pinsForUnit(lib, unit, convert) {
  const pins = lib.pins.filter((pin) => (pin.unit === 0 || pin.unit === unit)
    && (pin.style === 0 || pin.style === convert))
  return pins.length > 0 ? pins : lib.pins.filter((pin) => pin.unit === 0)
}

function resolveLibSymbol(libSymbols, libId) {
  if (libSymbols.has(libId)) return libSymbols.get(libId)
  // Tolerate nickname drift: match on the symbol name after the colon.
  const short = libId.includes(':') ? libId.slice(libId.indexOf(':') + 1) : libId
  for (const [key, symbol] of libSymbols) {
    const keyShort = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key
    if (keyShort === short) return symbol
  }
  return undefined
}

/** Inner end of a library pin: the connection point is `x, y`, the body is next. */
function pinBodyPoint(pin, transform, origin) {
  const radians = (pin.angle * Math.PI) / 180
  const bodyX = pin.x + pin.length * Math.cos(radians)
  const bodyY = pin.y + pin.length * Math.sin(radians)
  return placePoint(transform, origin, bodyX, bodyY)
}

// ---------------------------------------------------------------------------
// Instance data
// ---------------------------------------------------------------------------

function readInstances(node) {
  const container = child(node, 'instances')
  const out = []
  if (!container) return out
  for (const project of children(container, 'project')) {
    for (const path of children(project, 'path')) {
      const referenceNode = child(path, 'reference')
      out.push({
        project: strAt(project, 1, ''),
        path: strAt(path, 1, ''),
        reference: referenceNode ? strAt(referenceNode, 1, '') : undefined,
        unit: numAt(child(path, 'unit'), 1, 1),
      })
    }
  }
  return out
}

function pickReference(properties, instances) {
  const direct = (properties.Reference ?? '').trim()
  if (direct && direct !== '?') return direct
  const fromInstance = instances.find((entry) => entry.reference)?.reference
  return (fromInstance ?? direct ?? '').trim()
}

function readJumperGroups(node) {
  const container = child(node, 'jumper_pin_groups')
  if (!container) return []
  const groups = []
  for (const entry of container.slice(1)) {
    if (!Array.isArray(entry)) continue
    if (entry[0] === 'group') {
      groups.push(children(entry, 'pin').map((pin) => strAt(pin, 1, '')))
      continue
    }
    // KiCad 9 writes the bare form: (jumper_pin_groups ("1" "3") ("2" "4"))
    groups.push(entry.filter((value) => typeof value === 'string' || typeof value === 'number').map(String))
  }
  return groups.filter((group) => group.length > 1)
}

function buildJumperUnions(components, sites, pinUnions) {
  const siteIndex = new Map()
  sites.forEach((site, index) => {
    if (site.kind !== 'pin') return
    const key = `${site.ref}\u0000${site.number}`
    const list = siteIndex.get(key)
    if (list) list.push(index)
    else siteIndex.set(key, [index])
  })

  for (const component of components) {
    for (const group of component.jumperGroups ?? []) {
      const indexes = group.flatMap((pin) => siteIndex.get(`${component.ref}\u0000${pin}`) ?? [])
      for (let i = 1; i < indexes.length; i += 1) pinUnions.push([indexes[0], indexes[i]])
    }
    if (component.duplicatePinNumbersAreJumpers) {
      // Every pin sharing one number inside this symbol is one terminal.
      for (const indexes of siteIndex.values()) {
        if (indexes.length < 2) continue
        const belongs = sites[indexes[0]].ref === component.ref
        if (!belongs) continue
        for (let i = 1; i < indexes.length; i += 1) pinUnions.push([indexes[0], indexes[i]])
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Wires and geometry
// ---------------------------------------------------------------------------

function readPolyline(node, kind) {
  const pts = child(node, 'pts')
  const xy = children(pts, 'xy').map((point) => ({ x: numAt(point, 1, 0), y: numAt(point, 2, 0) }))
  if (xy.length < 2) return { x1: 0, y1: 0, x2: 0, y2: 0, kind }
  return {
    x1: round4(xy[0].x), y1: round4(xy[0].y),
    x2: round4(xy[xy.length - 1].x), y2: round4(xy[xy.length - 1].y),
    kind,
  }
}

function readBusEntry(node) {
  const at = position(child(node, 'at'))
  const size = child(node, 'size')
  return {
    x1: round4(at.x), y1: round4(at.y),
    x2: round4(at.x + numAt(size, 1, 0)), y2: round4(at.y + numAt(size, 2, 0)),
    kind: 'entry',
  }
}

function readSheetPage(node) {
  const instances = child(node, 'instances')
  if (instances) {
    for (const project of children(instances, 'project')) {
      for (const path of children(project, 'path')) {
        const page = child(path, 'page')
        if (page) return strAt(page, 1, '')
      }
    }
  }
  return undefined
}

function truthy(value) {
  return value === true || value === 'yes' || value === 1
}

function round4(value) {
  return Math.round(value * 10000) / 10000
}
