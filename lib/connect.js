/**
 * Connectivity: turn wires plus connection sites into nets.
 *
 * Both readers hand over the same simplified geometry:
 *   wires  [{ x1, y1, x2, y2, kind }]  millimetres
 *   sites  [{ x, y, kind, span?, ... }] pins, labels, junctions, markers, ...
 *
 * The default rule set mirrors KiCad's connection graph, which connects items
 * whose *connection points* coincide:
 *  - wire endpoints join other wire endpoints;
 *  - a junction dot joins every wire and object passing through it;
 *  - labels and sheet pins attach anywhere along a wire (`span: 'any'`);
 *  - pins and power symbols attach at a wire endpoint, a junction, or a
 *    coincident connection point (`span: 'endpoint'`).
 *
 * `mode: 'lenient'` additionally lets pins and wire endpoints attach in the
 * middle of a wire, which is useful for converted schematics whose junction
 * dots were not reproduced, and reports every such merge so the difference is
 * never silent.
 */

import { DisjointSet, pointOnSegment } from './geometry.js'

const GRID = 2.54

/**
 * Net-name driver priority, mirroring KiCad's `CONNECTION_SUBGRAPH::PRIORITY`
 * (higher wins): GLOBAL(7) > GLOBAL_POWER_PIN(6) > LOCAL_POWER_PIN(5) >
 * LOCAL_LABEL(4) > HIER_LABEL(3) > SHEET_PIN(2) > PIN(1).
 *
 * Power symbols and hidden power-input pins are both global power drivers here,
 * so they share rank 6; an explicit global label still outranks them.
 */
export const LABEL_PRIORITY = {
  global: 7,
  power: 6,
  power_pin: 6,
  local: 4,
  hierarchical: 3,
  sheetpin: 2,
}

/**
 * @param {object} input
 * @param {Array<{x1:number,y1:number,x2:number,y2:number,kind?:string}>} input.wires
 * @param {Array<object>} input.sites
 * @param {Array<[number, number]>} [input.pinUnions] pairs of site indices
 * @param {'kicad'|'lenient'} [input.mode]
 * @param {number} [input.tolerance] millimetres
 */
export function buildNets({ wires, sites, pinUnions = [], mode = 'kicad', tolerance = 0.002 }) {
  const lenient = mode === 'lenient'
  const electrical = wires.filter((wire) => (wire.kind ?? 'wire') === 'wire')
  const forest = new DisjointSet(electrical.length + sites.length)

  const buckets = new Map()
  // Bucket a wire into the GRID cells it spans. A wire with a huge coordinate
  // span would need millions of cells (and non-finite coordinates would loop
  // forever), so such wires go to a small overflow list that is checked
  // geometrically instead. This keeps adversarial files from hanging the tool.
  const MAX_BUCKET_CELLS = 4096
  const oversizedWires = []
  electrical.forEach((wire, index) => {
    const minX = Math.min(wire.x1, wire.x2)
    const maxX = Math.max(wire.x1, wire.x2)
    const minY = Math.min(wire.y1, wire.y2)
    const maxY = Math.max(wire.y1, wire.y2)
    if (!Number.isFinite(minX) || !Number.isFinite(maxX) || !Number.isFinite(minY) || !Number.isFinite(maxY)) {
      oversizedWires.push(index)
      return
    }
    const cellsX = Math.floor(maxX / GRID) - Math.floor(minX / GRID) + 1
    const cellsY = Math.floor(maxY / GRID) - Math.floor(minY / GRID) + 1
    if (cellsX > MAX_BUCKET_CELLS || cellsY > MAX_BUCKET_CELLS || cellsX * cellsY > MAX_BUCKET_CELLS) {
      oversizedWires.push(index)
      return
    }
    for (let cx = Math.floor(minX / GRID); cx <= Math.floor(maxX / GRID); cx += 1) {
      for (let cy = Math.floor(minY / GRID); cy <= Math.floor(maxY / GRID); cy += 1) {
        const key = `${cx},${cy}`
        const list = buckets.get(key)
        if (list) list.push(index)
        else buckets.set(key, [index])
      }
    }
  })

  const candidateWires = (x, y) => {
    // Look one cell around the point: coordinates that land exactly on a cell
    // border are rounded inconsistently by floating point, so a single-cell
    // lookup would miss wires that touch the point.
    const cx = Math.floor(x / GRID)
    const cy = Math.floor(y / GRID)
    const found = []
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const list = buckets.get(`${cx + dx},${cy + dy}`)
        if (!list) continue
        for (const index of list) if (!found.includes(index)) found.push(index)
      }
    }
    for (const index of oversizedWires) {
      const wire = electrical[index]
      const nearX = x >= Math.min(wire.x1, wire.x2) - GRID && x <= Math.max(wire.x1, wire.x2) + GRID
      const nearY = y >= Math.min(wire.y1, wire.y2) - GRID && y <= Math.max(wire.y1, wire.y2) + GRID
      if (nearX && nearY && !found.includes(index)) found.push(index)
    }
    return found
  }

  const wiresCovering = (x, y) => {
    const hits = []
    for (const index of candidateWires(x, y)) {
      const wire = electrical[index]
      if (pointOnSegment(x, y, wire.x1, wire.y1, wire.x2, wire.y2, tolerance)) hits.push(index)
    }
    return hits
  }

  const wiresEndingAt = (x, y) => {
    const hits = []
    for (const index of candidateWires(x, y)) {
      const wire = electrical[index]
      if ((close(x, wire.x1) && close(y, wire.y1)) || (close(x, wire.x2) && close(y, wire.y2))) {
        hits.push(index)
      }
    }
    return hits
  }

  const siteNode = (index) => electrical.length + index

  // Wire endpoints meet other wire endpoints. In lenient mode a wire ending on
  // another wire's span counts as well.
  for (let index = 0; index < electrical.length; index += 1) {
    const wire = electrical[index]
    for (const [x, y] of [[wire.x1, wire.y1], [wire.x2, wire.y2]]) {
      for (const other of lenient ? wiresCovering(x, y) : wiresEndingAt(x, y)) {
        if (other !== index) forest.union(index, other)
      }
    }
  }

  const midWireAttachments = []
  const byPoint = new Map()

  sites.forEach((site, index) => {
    const span = site.span ?? 'any'
    const attachAll = lenient || span === 'any'
    const touching = attachAll ? wiresCovering(site.x, site.y) : wiresEndingAt(site.x, site.y)
    for (const wire of touching) forest.union(siteNode(index), wire)

    if (!attachAll || lenient) {
      const covering = wiresCovering(site.x, site.y)
      if (covering.length > 0 && !covering.every((wire) => touching.includes(wire))) {
        midWireAttachments.push({ kind: site.kind, name: site.name ?? site.ref, x: site.x, y: site.y })
      }
    }

    const key = `${Math.round(site.x * 10000)},${Math.round(site.y * 10000)}`
    const existing = byPoint.get(key)
    if (existing === undefined) byPoint.set(key, index)
    else forest.union(siteNode(index), siteNode(existing))
  })

  for (const [a, b] of pinUnions) forest.union(siteNode(a), siteNode(b))

  // Power symbols and global labels join every net carrying the same name,
  // across the whole sheet and (for power) across the whole design.
  const globals = new Map()
  sites.forEach((site, index) => {
    // Per-page name namespaces, exactly like KiCad's subgraph cache: local and
    // hierarchical labels join their same-named twins on the same sheet, while
    // global labels and power names join globally.
    let key
    if (site.kind === 'power' || site.kind === 'power_pin' || site.kind === 'global') key = `G:${site.name ?? ''}`
    else if (site.kind === 'local' || site.kind === 'hierarchical') key = `L:${site.name ?? ''}`
    else return
    const first = globals.get(key)
    if (first === undefined) globals.set(key, index)
    else forest.union(siteNode(index), siteNode(first))
  })

  const groups = new Map()
  const groupOf = (root) => {
    let group = groups.get(root)
    if (!group) {
      group = { wires: [], sites: [] }
      groups.set(root, group)
    }
    return group
  }
  electrical.forEach((wire, index) => {
    groupOf(forest.find(index)).wires.push(wire)
  })
  sites.forEach((site, index) => {
    groupOf(forest.find(siteNode(index))).sites.push(site)
  })

  const nets = []
  const danglingWires = []
  for (const group of groups.values()) {
    const pins = group.sites.filter((site) => site.kind === 'pin')
    const labels = group.sites.filter((site) => LABEL_PRIORITY[site.kind] !== undefined)
    const markers = group.sites.filter((site) => site.kind === 'noconnect')
    if (pins.length === 0 && labels.length === 0) {
      if (group.wires.length > 0) {
        danglingWires.push({ wires: group.wires.length, at: { x: group.wires[0].x1, y: group.wires[0].y1 } })
      }
      continue
    }
    nets.push({ sites: group.sites, pins, labels, markers, wires: group.wires })
  }

  return { nets, danglingWires, midWireAttachments }
}

/**
 * Pick the name KiCad would use, record aliases, and flag conflicts.
 * @param {object} net group produced by {@link buildNets}
 * @param {{ sheetPrefix?: string }} [options]
 */
export function nameNet(net, options = {}) {
  const prefix = options.sheetPrefix ?? '/'
  const candidates = []
  for (const label of net.labels) {
    if (label.kind === 'local') {
      candidates.push({ name: `${prefix}${label.name}`, sortKey: label.name, kind: 'local', priority: 4 })
    } else if (label.kind === 'hierarchical') {
      candidates.push({ name: `${prefix}${label.name}`, sortKey: label.name, kind: 'hierarchical', priority: 3 })
    } else if (label.kind === 'global') {
      candidates.push({ name: label.name, sortKey: label.name, kind: 'global', priority: 7 })
    } else if (label.kind === 'power_pin') {
      // Hidden power-input pin: a global power driver, rank 6.
      candidates.push({ name: label.name, sortKey: label.name, kind: 'power', priority: 6 })
    } else if (label.kind === 'power') {
      // A power symbol with a visible pin is only a local power driver (5).
      candidates.push({ name: label.name, sortKey: label.name, kind: 'power', priority: label.hidden ? 6 : 5 })
    } else if (label.kind === 'sheetpin') {
      candidates.push({ name: label.name, sortKey: label.name, kind: 'sheetpin', priority: 2 })
    }
  }

  candidates.sort((a, b) => (b.priority - a.priority) || a.sortKey.localeCompare(b.sortKey))
  const aliases = [...new Set(candidates.map((candidate) => candidate.name))]
  const aliasKinds = candidates.map((candidate) => ({ name: candidate.name, kind: candidate.kind }))

  if (candidates.length > 0) {
    const chosen = candidates[0]
    return {
      name: chosen.name,
      kind: chosen.kind,
      priority: chosen.priority,
      auto: false,
      aliases,
      aliasKinds,
      conflict: aliases.length > 1 ? aliases : undefined,
    }
  }

  const pins = [...net.pins].sort((a, b) => {
    const byRef = String(a.ref).localeCompare(String(b.ref), undefined, { numeric: true })
    if (byRef !== 0) return byRef
    const numA = Number(a.number)
    const numB = Number(b.number)
    if (Number.isFinite(numA) && Number.isFinite(numB) && numA !== numB) return numA - numB
    return String(a.number).localeCompare(String(b.number), undefined, { numeric: true })
  })

  const first = pins[0]
  if (!first) return { name: 'Net-(?)', kind: 'auto', auto: true, aliases: [] }

  if (pins.length === 1) {
    const pinName = first.name ? `${first.name}-` : ''
    return {
      name: `unconnected-(${first.ref}-${pinName}Pad${first.number})`,
      kind: 'unconnected',
      auto: true,
      aliases: [],
    }
  }
  return { name: `Net-(${first.ref}-Pad${first.number})`, kind: 'auto', auto: true, aliases: [] }
}

function close(a, b, tolerance = 0.002) {
  return Math.abs(a - b) <= tolerance
}
