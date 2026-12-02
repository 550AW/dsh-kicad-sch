/**
 * Exports: a KiCad-compatible `.net` netlist and a CSV bill of materials.
 *
 * The netlist follows the classic "E" export format that pcbnew's netlist
 * importer and most third-party tools read: a `design` block, `components`,
 * `libparts`, an empty `libraries` list, and `nets` with one node per pin.
 */

/**
 * @param {object} model schematic or design model
 * @param {{ source?: string, tool?: string, date?: Date }} [options]
 * @returns {string} netlist text
 */
export function toKicadNetlist(model, options = {}) {
  const date = options.date ?? new Date()
  const lines = []
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`

  lines.push('(export (version "E")')
  lines.push('  (design')
  lines.push(`    (source ${quote(options.source ?? model.file ?? '')})`)
  lines.push(`    (date ${quote(stamp)})`)
  lines.push(`    (tool ${quote(options.tool ?? 'dsh-kicad-sch')})`)
  lines.push(`    (sheet (number "1") (name "/") (tstamps "/")`)
  lines.push('      (title_block')
  lines.push(`        (title ${quote(model.titleBlock?.title ?? '')})`)
  lines.push(`        (company ${quote(model.titleBlock?.company ?? '')})`)
  lines.push(`        (rev ${quote(model.titleBlock?.rev ?? '')})`)
  lines.push(`        (date ${quote(model.titleBlock?.date ?? '')})`)
  lines.push(`        (source ${quote(model.file ?? '')})`)
  for (let index = 1; index <= 9; index += 1) {
    const comment = model.titleBlock?.comment?.[index - 1] ?? ''
    lines.push(`        (comment (number "${index}") (value ${quote(comment)}))`)
  }
  lines.push('      )))')

  // components
  const components = (model.components ?? []).filter((component) => !component.power && component.ref)
  lines.push('  (components')
  for (const component of components) {
    lines.push(`    (comp (ref ${quote(component.ref)})`)
    lines.push(`      (value ${quote(component.value ?? '')})`)
    if (component.footprint) lines.push(`      (footprint ${quote(component.footprint)})`)
    if (component.libId) {
      const [lib, part] = splitLibId(component.libId)
      lines.push(`      (libsource (lib ${quote(lib)}) (part ${quote(part)}))`)
    }
    if (component.sheet && component.sheet !== '/') {
      lines.push(`      (property (name "Sheetpath") (value ${quote(component.sheet)}))`)
    }
    if (component.dnp) lines.push('      (property (name "dnp") (value "true"))')
    lines.push(`      (tstamps ${quote(component.uuid ?? '')}))`)
  }
  lines.push('  )')

  // libparts, one per distinct lib id
  const libparts = new Map()
  for (const component of components) {
    if (!component.libId || libparts.has(component.libId)) continue
    libparts.set(component.libId, component)
  }
  lines.push('  (libparts')
  for (const [libId, component] of libparts) {
    const [lib, part] = splitLibId(libId)
    lines.push(`    (libpart (lib ${quote(lib)}) (part ${quote(part)})`)
    lines.push('      (fields')
    lines.push(`        (field (name "Reference") ${quote(component.properties?.Reference ?? '')})`)
    lines.push(`        (field (name "Value") ${quote(component.value ?? '')})`)
    if (component.footprint) lines.push(`        (field (name "Footprint") ${quote(component.footprint)})`)
    lines.push('      )')
    lines.push('      (pins')
    for (const pin of component.pins ?? []) {
      lines.push(`        (pin (num ${quote(pin.number)}) (name ${quote(pin.name ?? '')}) (type ${quote(pin.type ?? 'passive')}))`)
    }
    lines.push('    ))')
  }
  lines.push('  )')

  lines.push('  (libraries)')

  // nets
  const nets = [...(model.nets ?? [])]
    .filter((net) => (net.nodes ?? []).length > 0)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  lines.push('  (nets')
  nets.forEach((net, index) => {
    const code = index + 1
    lines.push(`    (net (code "${code}") (name ${quote(net.name)})`)
    for (const node of net.nodes) {
      const parts = [`(ref ${quote(node.ref)})`, `(pin ${quote(node.pin)})`]
      if (node.pinName) parts.push(`(pinfunction ${quote(node.pinName)})`)
      if (node.type) parts.push(`(pintype ${quote(node.type)})`)
      lines.push(`      (node ${parts.join(' ')})`)
    }
    lines.push('    )')
  })
  lines.push('  )')
  lines.push(')')
  return lines.join('\n')
}

/**
 * CSV bill of materials: one row per value/footprint group, references joined
 * with commas, plus per-page quantities for multi-sheet designs.
 * @param {object} model schematic or design model
 */
export function toBomCsv(model) {
  const components = (model.components ?? []).filter((component) => !component.power && component.ref && !component.dnp)
  const groups = new Map()
  for (const component of components) {
    const key = `${component.value ?? ''}\u0000${component.footprint ?? ''}`
    const group = groups.get(key)
    if (group) {
      group.refs.push(component.ref)
      group.count += 1
    } else {
      groups.set(key, {
        value: component.value ?? '',
        footprint: component.footprint ?? '',
        libId: component.libId ?? '',
        refs: [component.ref],
        count: 1,
      })
    }
  }
  const rows = [['Quantity', 'Value', 'Footprint', 'Library', 'References']]
  const sorted = [...groups.values()].sort((a, b) => a.value.localeCompare(b.value) || a.refs.join().localeCompare(b.refs.join(), undefined, { numeric: true }))
  for (const group of sorted) {
    rows.push([
      String(group.count),
      group.value,
      group.footprint,
      group.libId,
      [...group.refs].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).join(' '),
    ])
  }
  return rows.map((row) => row.map(csvCell).join(',')).join('\n') + '\n'
}

function splitLibId(libId) {
  const text = String(libId)
  const separator = text.indexOf(':')
  if (separator < 0) return ['', text]
  return [text.slice(0, separator), text.slice(separator + 1)]
}

function csvCell(value) {
  const text = String(value ?? '')
  if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

function quote(value) {
  return `"${String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function pad(value) {
  return String(value).padStart(2, '0')
}
