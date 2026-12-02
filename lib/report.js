/**
 * Text renderings of a schematic model, shaped for an agent that reads a
 * terminal: a short header, then the requested section, capped with an explicit
 * truncation marker.
 */

const PIN_TYPE_SHORT = {
  power_in: 'PWR_IN',
  power_out: 'PWR_OUT',
  input: 'IN',
  output: 'OUT',
  bidirectional: 'BIDI',
  tri_state: 'TRI',
  passive: 'PASSIVE',
  free: 'FREE',
  unspecified: 'UNSPEC',
  no_connect: 'NC',
  unconnected: 'NC',
  open_collector: 'OC',
  open_emitter: 'OE',
}

/**
 * @param {object} model schematic model
 * @param {object} [options]
 * @param {number} [options.limit] items per section
 */
export function renderSummary(model, options = {}) {
  const limit = clampLimit(options.limit, 80)
  const stats = model.stats ?? {}
  const lines = []

  lines.push(header(model))
  lines.push(`components: ${stats.components}${stats.powerSymbols ? ` (+${stats.powerSymbols} power symbols)` : ''}`
    + `  nets: ${stats.nets}  pins: ${stats.pins}  wires: ${stats.wires}`
    + `  labels: ${stats.labels}  junctions: ${stats.junctions}  no-connect: ${stats.noConnects}`
    + (stats.pages && stats.pages > 1 ? `  pages: ${stats.pages}` : '')
    + (stats.subSheets ? `  sub-sheets: ${stats.subSheets}` : ''))
  lines.push(`connectivity mode: ${model.connectivityMode ?? 'kicad'}`
    + (stats.buses ? `  buses: ${stats.buses} (members expanded; naming partial)` : '')
    + (model.promotedLabels?.length ? `  promoted labels: ${model.promotedLabels.join(', ')}` : ''))

  if (model.multiSheet && model.sheets?.length > 1) {
    lines.push('')
    lines.push(`pages (${model.sheets.length}):`)
    for (const sheet of model.sheets) {
      lines.push(`  ${sheet.path}  ${shortFile(sheet.file)}${sheet.page ? ` p${sheet.page}` : ''}`
        + `  ${sheet.model.stats?.components ?? 0} components, ${sheet.model.stats?.nets ?? 0} nets`)
    }
  }

  const netSizes = model.nets.map((net) => net.nodes.length).sort((a, b) => b - a)
  if (netSizes.length > 0) {
    const single = netSizes.filter((size) => size === 1).length
    lines.push(`nets: ${netSizes.length} total, largest ${netSizes[0]} pin${netSizes[0] === 1 ? '' : 's'}`
      + `${single ? `, ${single} single-pin` : ''}`)
  }

  lines.push('')
  lines.push(`components (${model.components.length}${model.components.length > limit ? `, first ${limit}` : ''}):`)
  for (const component of model.components.slice(0, limit)) lines.push(componentLine(component, limit))
  if (model.components.length > limit) lines.push(`  ... ${model.components.length - limit} more components`)

  lines.push('')
  lines.push(`nets (${model.nets.length}${model.nets.length > limit ? `, first ${limit}` : ''}):`)
  for (const net of model.nets.slice(0, limit)) {
    lines.push(`  ${net.name}${net.noConnects ? ' [nc]' : ''}  `
      + `${net.nodes.map((node) => `${node.ref}.${node.pin}`).join(' ') || '(no pins)'}`)
  }
  if (model.nets.length > limit) lines.push(`  ... ${model.nets.length - limit} more nets`)

  const problems = model.problems ?? []
  if (problems.length > 0) {
    const shown = Math.max(8, Math.min(limit, 20))
    lines.push('')
    lines.push(`problems (${problems.length}):`)
    for (const problem of problems.slice(0, shown)) {
      lines.push(`  ${problem.severity} ${problem.code}: ${problem.message}`)
    }
    if (problems.length > shown) lines.push(`  ... ${problems.length - shown} more problems`)
  }

  return lines.join('\n')
}

/** One component per line with a compact pin list. */
export function renderComponents(model, options = {}) {
  const limit = clampLimit(options.limit, 120)
  const lines = [header(model), `components (${model.components.length}):`]
  for (const component of model.components.slice(0, limit)) lines.push(componentLine(component, limit, true))
  if (model.components.length > limit) lines.push(`... ${model.components.length - limit} more components`)
  return lines.join('\n')
}

/** Full netlist grouped by net, with pin functions. */
export function renderNets(model, options = {}) {
  const limit = clampLimit(options.limit, 200)
  const lines = [header(model), `nets (${model.nets.length}):`]
  for (const net of model.nets.slice(0, limit)) {
    const labels = net.aliases?.length > 1 ? ` aliases: ${net.aliases.join(' | ')}` : ''
    lines.push(`${net.name}${net.kind && !net.auto ? ` (${net.kind})` : ''}`
      + `${net.noConnects ? ' [no-connect]' : ''}${labels}`)
    for (const node of net.nodes) {
      const functionName = node.pinName ? ` "${node.pinName}"` : ''
      const type = PIN_TYPE_SHORT[node.type] ?? node.type ?? ''
      lines.push(`  ${node.ref}.${node.pin}${functionName} ${type}`.trimEnd())
    }
    if (net.nodes.length === 0) lines.push('  (no pins attached)')
  }
  if (model.nets.length > limit) lines.push(`... ${model.nets.length - limit} more nets`)
  return lines.join('\n')
}

/** Detail for one net, matched by exact name or substring. */
export function renderNet(model, query, options = {}) {
  const limit = clampLimit(options.limit, 60)
  const needle = String(query ?? '').toLowerCase()
  const exact = model.nets.filter((net) => net.name.toLowerCase() === needle)
  const matches = exact.length > 0 ? exact : model.nets.filter((net) => net.name.toLowerCase().includes(needle))
  if (matches.length === 0) {
    const near = model.nets
      .filter((net) => similarity(net.name, needle) > 0.4)
      .slice(0, 8)
      .map((net) => net.name)
    return `${header(model)}\nno net matches "${query}"${near.length ? `\nnear: ${near.join(', ')}` : ''}`
  }
  const lines = [header(model), `${matches.length} net${matches.length === 1 ? '' : 's'} match "${query}":`]
  for (const net of matches.slice(0, limit)) {
    lines.push(`net ${net.name}  kind=${net.kind}  pins=${net.nodes.length}`
      + `${net.aliases?.length > 1 ? `  aliases=${net.aliases.join('|')}` : ''}`)
    for (const node of net.nodes) {
      const type = PIN_TYPE_SHORT[node.type] ?? node.type ?? ''
      lines.push(`  ${node.ref}.${node.pin}${node.pinName ? ` "${node.pinName}"` : ''} ${type}`.trimEnd())
    }
  }
  if (matches.length > limit) lines.push(`... ${matches.length - limit} more matching nets`)
  return lines.join('\n')
}

/** Detail for one reference designator. */
export function renderComponent(model, reference, options = {}) {
  const needle = String(reference ?? '').toLowerCase()
  const found = model.components.filter((component) => component.ref.toLowerCase() === needle).length > 0
    ? model.components.filter((component) => component.ref.toLowerCase() === needle)
    : model.components.filter((component) => component.ref.toLowerCase().includes(needle))
  if (found.length === 0) {
    const available = model.components.slice(0, 24).map((component) => component.ref).join(', ')
    return `${header(model)}\nno component matches "${reference}"\nknown: ${available}`
  }
  const lines = [header(model)]
  for (const component of found.slice(0, clampLimit(options.limit, 12))) {
    lines.push(`${component.ref}  value=${quote(component.value)}  lib=${component.libId}`
      + `${component.unit > 1 ? ` unit=${component.unit}` : ''}`
      + `${component.power ? '  [power symbol]' : ''}${component.dnp ? '  [DNP]' : ''}`
      + `${component.libAltName ? `  alt=${component.libAltName}` : ''}`
      + `${component.sheet && component.sheet !== '/' ? `  sheet=${component.sheet}` : ''}`)
    lines.push(`  at ${component.at.x}, ${component.at.y}`
      + `${component.at.angle ? ` rot ${component.at.angle}` : ''}`
      + `${component.mirror ? ` mirror ${component.mirror}` : ''}`)
    lines.push(`  footprint: ${component.footprint || '(none)'}`)
    const extras = Object.entries(component.properties ?? {})
      .filter(([name]) => !['Reference', 'Value', 'Footprint', 'Datasheet'].includes(name))
    if (extras.length > 0) {
      lines.push(`  fields: ${extras.slice(0, 12).map(([name, value]) => `${name}=${quote(value)}`).join('  ')}`)
    }
    for (const pin of sortPins(component.pins)) {
      const type = PIN_TYPE_SHORT[pin.type] ?? pin.type ?? ''
      lines.push(`  pin ${pin.number}${pin.name ? ` "${pin.name}"` : ''} ${type}`
        + ` -> ${pin.net ?? '(unconnected)'}${pin.hidden ? ' [hidden]' : ''}`)
    }
  }
  return lines.join('\n')
}

/** Machine-readable dump; `limit` caps the number of components and nets. */
export function renderJson(model, options = {}) {
  const limit = clampLimit(options.limit, 500)
  const trimmed = {
    format: model.format,
    file: model.file,
    version: model.version,
    generator: model.generator,
    units: model.units,
    paper: model.paper,
    titleBlock: model.titleBlock,
    connectivityMode: model.connectivityMode,
    stats: model.stats,
    components: model.components.slice(0, limit).map((component) => ({
      ref: component.ref,
      value: component.value,
      footprint: component.footprint,
      libId: component.libId,
      unit: component.unit,
      at: component.at,
      mirror: component.mirror,
      power: component.power,
      dnp: component.dnp,
      properties: component.properties,
      pins: component.pins,
    })),
    nets: model.nets.slice(0, limit),
    labels: model.labels,
    subSheets: model.subSheets,
    problems: model.problems,
    truncated: model.components.length > limit || model.nets.length > limit,
  }
  return JSON.stringify(trimmed, null, 1)
}

// ---------------------------------------------------------------------------

function header(model) {
  const name = model.file ? String(model.file).replace(/\\/g, '/').split('/').pop() : '(unnamed)'
  const formatName = model.format === 'legacy_sch' ? 'KiCad legacy schematic' : 'KiCad schematic'
  const parts = [`${name} — ${formatName}`]
  if (model.version) parts.push(`format ${model.version}`)
  if (model.paper) parts.push(`paper ${model.paper}`)
  if (model.titleBlock?.title) parts.push(`title ${quote(model.titleBlock.title)}`)
  return parts.join(', ')
}

/** Pins in designator order (1, 2, 10) rather than file order. */
function sortPins(pins = []) {
  return [...pins].sort((a, b) => {
    const numA = Number(a.number)
    const numB = Number(b.number)
    if (Number.isFinite(numA) && Number.isFinite(numB) && numA !== numB) return numA - numB
    return String(a.number).localeCompare(String(b.number), undefined, { numeric: true })
  })
}

function componentLine(component, limit, verbose = false) {
  const cap = Math.min(limit, verbose ? 40 : 12)
  const pins = sortPins(component.pins)
    .slice(0, cap)
    .map((pin) => `${pin.number}${pin.net && !pin.net.startsWith('unconnected-(') ? `->${pin.net}` : ''}`)
  const more = component.pins.length > cap ? ' ...' : ''
  const footprint = verbose ? `  [${component.footprint || 'no footprint'}]` : ''
  return `  ${component.ref}  ${quote(component.value)}  ${component.libId}`
    + `${component.power ? ' [power]' : ''}${component.dnp ? ' [DNP]' : ''}`
    + `  pins: ${pins.join(' ') || '(none)'}${more}${footprint}`
}

function quote(value) {
  if (value === undefined || value === null || value === '') return '""'
  return `"${String(value)}"`
}

function shortFile(file) {
  const parts = String(file ?? '').split(/[\\/]/)
  return parts.slice(-1).join('') || '(none)'
}

function clampLimit(value, fallback) {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number) || number <= 0) return fallback
  return Math.min(number, 2000)
}

function similarity(a, b) {
  if (!a || !b) return 0
  const setA = new Set(a.toLowerCase())
  let shared = 0
  for (const char of b.toLowerCase()) if (setA.has(char)) shared += 1
  return shared / Math.max(a.length, b.length)
}
