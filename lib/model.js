/**
 * Shared model post-processing: ordering, statistics, and derived problems.
 * Both readers call {@link finishModel} as their last step so every consumer
 * sees the same shape.
 */

const PIN_TYPE_LABEL = {
  power_in: 'power in',
  power_out: 'power out',
  no_connect: 'no connect',
  open_collector: 'open collector',
  open_emitter: 'open emitter',
}

/**
 * @param {object} model partially built schematic model
 * @returns {object} the same model, ordered and annotated
 */
export function finishModel(model) {
  const components = [...(model.components ?? [])].sort(compareRefs)
  const nets = [...(model.nets ?? [])].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  const problems = [...(model.problems ?? [])]

  // Duplicate references.
  const byRef = new Map()
  for (const component of components) {
    if (!component.ref) continue
    const list = byRef.get(component.ref)
    if (list) list.push(component)
    else byRef.set(component.ref, [component])
  }
  for (const [ref, list] of byRef) {
    if (list.length > 1) {
      problems.push({
        severity: 'error',
        code: 'duplicate-reference',
        message: `reference ${ref} is used by ${list.length} symbols`,
        refs: [ref],
      })
    }
  }

  // Missing footprints and unconnected pins.
  const unconnected = []
  for (const component of components) {
    if (component.power) continue
    if (!component.footprint && !component.dnp) {
      problems.push({
        severity: 'warning',
        code: 'missing-footprint',
        message: `${component.ref} (${component.value || '?'}) has no footprint`,
        refs: [component.ref],
      })
    }
    for (const pin of component.pins ?? []) {
      if (pin.net && !pin.net.startsWith('unconnected-(')) continue
      if (pin.type === 'no_connect') continue
      unconnected.push(`${component.ref}.${pin.number}${pin.name ? ` (${pin.name})` : ''}`)
    }
  }
  if (unconnected.length > 0) {
    const shown = unconnected.slice(0, 40)
    problems.push({
      severity: 'info',
      code: 'unconnected-pins',
      message: `${unconnected.length} pin${unconnected.length === 1 ? '' : 's'} not connected to any net: ${shown.join(', ')}${unconnected.length > shown.length ? ', ...' : ''}`,
      count: unconnected.length,
    })
  }

  // Conflicting labels on one net.
  for (const net of nets) {
    if (net.conflict && net.conflict.length > 1) {
      problems.push({
        severity: 'warning',
        code: 'multiple-net-names',
        message: `one net carries several labels: ${net.conflict.join(', ')}`,
      })
    }
  }

  // Nets that touch a single pin and have no connection marker.
  const floating = nets.filter((net) => net.nodes.length === 1 && !net.auto)
  if (floating.length > 0) {
    problems.push({
      severity: 'info',
      code: 'single-pin-nets',
      message: `${floating.length} labelled net${floating.length === 1 ? '' : 's'} reach only one pin: ${floating.slice(0, 12).map((net) => net.name).join(', ')}${floating.length > 12 ? ', ...' : ''}`,
    })
  }

  const dangling = model.danglingWires ?? []
  if (dangling.length > 0) {
    problems.push({
      severity: 'info',
      code: 'dangling-wires',
      message: `${dangling.length} wire group${dangling.length === 1 ? '' : 's'} touch no pin or label`,
      count: dangling.length,
    })
  }

  const spans = model.midWireAttachments ?? []
  if (spans.length > 0) {
    const shown = spans.slice(0, 8).map((site) => `${site.kind} ${site.name ?? ''} at (${site.x}, ${site.y})`.replace(/\s+/g, ' '))
    problems.push({
      severity: 'warning',
      code: 'object-on-wire-span',
      message: `${spans.length} pin or power symbol${spans.length === 1 ? '' : 's'} sit on a wire without a junction dot, so KiCad leaves them unconnected: ${shown.join('; ')}${spans.length > shown.length ? '; ...' : ''}`,
      count: spans.length,
    })
  }

  const pins = components.reduce((total, component) => total + (component.pins?.length ?? 0), 0)
  const nodes = nets.reduce((total, net) => total + net.nodes.length, 0)
  const stats = {
    components: components.filter((component) => !component.power).length,
    powerSymbols: components.filter((component) => component.power).length,
    pins,
    nets: nets.length,
    connectedNets: nets.filter((net) => net.nodes.length > 1 || (!net.auto && net.nodes.length > 0)).length,
    unconnectedPins: unconnected.length,
    wires: (model.wires ?? []).filter((wire) => (wire.kind ?? 'wire') === 'wire').length,
    buses: (model.wires ?? []).filter((wire) => wire.kind === 'bus' || wire.kind === 'entry').length,
    labels: (model.labels ?? []).filter((label) => label.kind !== 'text').length,
    junctions: (model.junctions ?? []).length,
    noConnects: (model.noConnects ?? []).length,
    subSheets: (model.subSheets ?? []).length,
    netlistNodes: nodes,
  }

  return {
    ...model,
    components,
    nets,
    problems: sortProblems(problems),
    stats,
    pinTypeLabels: PIN_TYPE_LABEL,
  }
}

/** Natural sort on reference designator (`R2` before `R10`). */
export function compareRefs(a, b) {
  return String(a.ref).localeCompare(String(b.ref), undefined, { numeric: true })
}

/**
 * Deduplicate and order the pin nodes of a net. Stacked pins that share one
 * number are one terminal for the netlist, exactly like KiCad's exporter.
 */
export function netNodes(pins) {
  const seen = new Map()
  for (const pin of pins) {
    const key = `${pin.ref}\u0000${pin.number}`
    if (seen.has(key)) continue
    seen.set(key, {
      ref: pin.ref,
      pin: String(pin.number),
      pinName: pin.name || undefined,
      type: pin.type,
      hidden: pin.hidden || undefined,
    })
  }
  return [...seen.values()].sort((a, b) => compareRefs(a, b)
    || String(a.pin).localeCompare(String(b.pin), undefined, { numeric: true }))
}

const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 }

function sortProblems(problems) {
  return problems.sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 3) - (SEVERITY_ORDER[b.severity] ?? 3))
}
