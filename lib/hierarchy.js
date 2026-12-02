/**
 * Whole-design loader: follows the `(sheet ...)` / `$Sheet` hierarchy from one
 * root schematic, parses every page, and merges the per-page netlists into one
 * design netlist.
 *
 * What connects across pages, and how it is named, follows KiCad:
 *  - global labels and power nets join by name across every page;
 *  - local labels named like a global label are promoted to global for files
 *    older than KiCad 9 (see `lib/entry.js`);
 *  - a child `hierarchical_label` joins the parent net of the sheet pin with the
 *    same name (bus-form names are treated as opaque names for now);
 *  - local labels stay inside their page and are named `/<sheet path>/<label>`,
 *    exactly like KiCad's netlist exporter;
 *  - unnamed nets keep `Net-(REF-PadN)` / `unconnected-(...)` names.
 *
 * References are resolved per sheet instance from each symbol's `instances`
 * block, so a child sheet placed twice can carry two different references.
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DisjointSet } from './geometry.js'
import { parseBusText } from './bus.js'
import { finishModel } from './model.js'
import { loadSchematic, promotionSetFor } from './entry.js'

const MAX_SHEETS = 200
const MAX_DEPTH = 24

/**
 * Load a schematic and, when it references sub-sheets, every page below it.
 * @param {string} filePath root sheet path
 * @param {{ mode?: 'kicad'|'lenient' }} [options]
 */
export function loadDesign(filePath, options = {}) {
  const rootPath = resolve(filePath)
  const cache = new Map()
  const instances = []
  const problems = []

  const readModel = (path, promotion) => {
    const absolute = resolve(path)
    const key = `${absolute}\u0000${promotion ? [...promotion].sort().join('\u0001') : ''}`
    if (cache.has(key)) return cache.get(key)
    const model = loadSchematic(absolute, {
      mode: options.mode,
      promotedLabels: promotion ?? new Set(),
    })
    cache.set(key, model)
    return model
  }

  const rootModel = readModel(rootPath, new Set())
  instances.push({
    path: '',
    name: '/',
    file: rootPath,
    model: rootModel,
    parent: -1,
    decl: undefined,
    // The root page also carries per-path references; its path is just the
    // root UUID (modern) or empty (KiCad 6.0-era symbol_instances).
    kicadPath: rootModel.uuid ? `/${rootModel.uuid}` : undefined,
    legacyPath: '',
  })

  const queue = [0]
  while (queue.length > 0) {
    const index = queue.shift()
    const instance = instances[index]
    for (const declaration of instance.model.subSheets ?? []) {
      const sheetName = declaration.name || `sheet${instances.length}`
      const childPath = instance.path ? `${instance.path}/${sheetName}` : `/${sheetName}`
      const file = String(declaration.file ?? '').trim()
      if (!file) {
        problems.push({
          severity: 'error',
          code: 'sheet-without-file',
          message: `sheet "${sheetName}" in ${shortPath(instance.file)} has no sheet file property`,
        })
        continue
      }
      const childFile = resolve(dirname(instance.file), file)
      if (!existsSync(childFile)) {
        problems.push({
          severity: 'error',
          code: 'missing-sheet-file',
          message: `sheet "${sheetName}" in ${shortPath(instance.file)} points at ${file}, which does not exist`,
        })
        continue
      }
      if (instances.length >= MAX_SHEETS) {
        problems.push({
          severity: 'error',
          code: 'sheet-limit',
          message: `stopped after ${MAX_SHEETS} sheet instances; the hierarchy may contain a cycle`,
        })
        queue.length = 0
        break
      }
      if (depthOf(instances, index) >= MAX_DEPTH) {
        problems.push({
          severity: 'error',
          code: 'sheet-depth-limit',
          message: `sheet "${sheetName}" is nested deeper than ${MAX_DEPTH} levels; not loading it`,
        })
        continue
      }
      if (ancestorsOf(instances, index).includes(childFile.toLowerCase())) {
        problems.push({
          severity: 'error',
          code: 'sheet-cycle',
          message: `sheet "${sheetName}" in ${shortPath(instance.file)} refers back to ${file}`,
        })
        continue
      }
      let childModel
      try {
        childModel = readModel(childFile, new Set())
      } catch (error) {
        problems.push({
          severity: 'error',
          code: 'unreadable-sheet',
          message: `could not read ${file} for sheet "${sheetName}": ${error.message}`,
        })
        continue
      }
      instances.push({
        path: childPath,
        name: sheetName,
        file: childFile,
        model: childModel,
        parent: index,
        decl: declaration,
        kicadPath: kicadPathOf(instances, index, declaration),
        legacyPath: legacyPathOf(instances, index, declaration),
      })
      queue.push(instances.length - 1)
    }
  }

  // Design-wide label promotion for KiCad 7/8 files.
  const version = rootModel.version ?? 0
  const promotion = promotionSetFor(instances.map((instance) => instance.model), version)
  if (promotion.size > 0) {
    for (const instance of instances) {
      instance.model = readModel(instance.file, promotion)
    }
    problems.push({
      severity: 'info',
      code: 'promoted-local-labels',
      message: `local labels promoted to global labels (KiCad 7/8 behaviour): ${[...promotion].slice(0, 10).join(', ')}`,
    })
  }

  // Root-level `symbol_instances` blocks cover every page, so hand them to all
  // instances when resolving references (KiCad 6.0-era files).
  const rootSymbolInstances = rootModel.symbolInstances ?? []

  // Bus aliases are looked up design-wide, so a page can expand an alias that
  // another page defines. Collect them, then re-parse every page with the union
  // together with its per-instance references and units.
  const designAliases = {}
  for (const instance of instances) {
    for (const [name, members] of Object.entries(instance.model.busAliasMembers ?? {})) {
      if (designAliases[name] === undefined) designAliases[name] = members
    }
  }
  const aliasCount = Object.keys(designAliases).length
  const needsAliases = (model) => Object.keys(model.busAliasMembers ?? {}).length < aliasCount

  for (const instance of instances) {
    const overrides = overridesFor(instance.model, {
      kicadPath: instance.kicadPath,
      legacyPath: instance.legacyPath,
      symbolInstances: rootSymbolInstances,
    })
    const reparse = promotion.size > 0 || overrides.size > 0 || needsAliases(instance.model)
    if (!reparse) continue
    try {
      instance.model = loadSchematic(instance.file, {
        mode: options.mode,
        promotedLabels: promotion.size > 0 ? promotion : new Set(),
        overrides: overrides.size > 0 ? overrides : new Map(),
        busAliases: designAliases,
      })
    } catch (error) {
      problems.push({
        severity: 'error',
        code: 'instance-reparse-failed',
        message: `could not re-parse ${shortPath(instance.file)} for ${instance.path || '/'}: ${error.message}`,
      })
    }
  }

  if (instances.length === 1) {
    const model = instances[0].model
    return {
      ...model,
      multiSheet: false,
      sheetCount: 1,
      promotedLabels: promotion.size > 0 ? [...promotion] : undefined,
      problems: [...(model.problems ?? []), ...problems],
      sheets: [{ path: '/', name: '/', file: rootPath, model }],
    }
  }

  return mergeDesign({ rootPath, instances, problems, promotion })
}

// ---------------------------------------------------------------------------
// Merging
// ---------------------------------------------------------------------------

function mergeDesign({ rootPath, instances, problems, promotion }) {
  const netKeys = []
  const keyOf = new Map()
  instances.forEach((instance, instanceIndex) => {
    instance.model.nets.forEach((net, netIndex) => {
      const key = netKeys.length
      netKeys.push({ instanceIndex, net, key, netIndex })
      // Nets are addressed by their stable `id`, never by name: two nets on one
      // page can share a display name (a local and a hierarchical label).
      const id = net.id ?? netIndex
      keyOf.set(`${instanceIndex}\u0000id:${id}`, key)
      if (!keyOf.has(`${instanceIndex}\u0000name:${net.name}`)) {
        keyOf.set(`${instanceIndex}\u0000name:${net.name}`, key)
      }
    })
  })

  const forest = new DisjointSet(netKeys.length)

  // Global and power nets join by bare name across the whole design.
  const globals = new Map()
  for (const entry of netKeys) {
    if (entry.net.kind !== 'power' && entry.net.kind !== 'power_pin' && entry.net.kind !== 'global') continue
    // A page net may carry several global names; every one of them links to
    // any page net using that name, so union on the whole alias set.
    // Aliases of a global-label-driven net are alternative names of the same
    // net (explicit global labels); a net driven by power symbols keeps its
    // chosen rail name, matching KiCad's separate-rail behaviour.
    // Only aliases produced by a driver of the same kind belong to this net's
    // name space after a merge; a power label on a global net must not pull two
    // rails together.
    const kind = entry.net.kind
    const extra = (entry.net.aliasKinds ?? [])
      .filter((alias) => alias.kind === kind || (kind === 'power' && alias.kind === 'power'))
      .map((alias) => alias.name)
    const names = new Set([entry.net.name, ...extra].filter(Boolean))
    for (const name of names) {
      const previous = globals.get(name)
      if (previous === undefined) globals.set(name, entry.key)
      else forest.union(entry.key, previous)
    }
  }

  // A child hierarchical label joins the parent sheet pin of the same name.
  const unmatchedPins = []
  const unmatchedLabels = []
  instances.forEach((instance, instanceIndex) => {
    for (const declaration of instance.model.subSheets ?? []) {
      const childIndex = instances.findIndex((candidate) => candidate.parent === instanceIndex
        && candidate.decl?.name === declaration.name
        && candidate.decl?.file === declaration.file)
      if (childIndex < 0) continue
      const child = instances[childIndex]
      for (const pin of declaration.pins ?? []) {
        const parentNet = (instance.model.sheetPinNets ?? [])
          .find((entry) => entry.sheet === declaration.name && entry.pin === pin.name)
        const childNets = (child.model.hierNets ?? []).filter((entry) => entry.name === pin.name)
        if (!parentNet || childNets.length === 0) {
          unmatchedPins.push({ sheet: instance.path || '/', pin: pin.name })
          continue
        }
        const parentKey = keyOf.get(`${instanceIndex}\u0000id:${parentNet.id}`)
          ?? keyOf.get(`${instanceIndex}\u0000name:${parentNet.net}`)
        if (parentKey === undefined) continue
        for (const childNet of childNets) {
          const childKey = keyOf.get(`${childIndex}\u0000id:${childNet.id}`)
            ?? keyOf.get(`${childIndex}\u0000name:${childNet.net}`)
          if (childKey !== undefined) forest.union(parentKey, childKey)
        }
      }
      const pinNames = new Set((declaration.pins ?? []).map((pin) => pin.name))
      for (const hier of child.model.hierNets ?? []) {
        if (!pinNames.has(hier.name)) unmatchedLabels.push({ sheet: child.path, name: hier.name })
      }
    }
  })

  if (unmatchedPins.length > 0) {
    problems.push({
      severity: 'warning',
      code: 'unmatched-sheet-pin',
      message: `${unmatchedPins.length} sheet pin${unmatchedPins.length === 1 ? '' : 's'} have no matching hierarchical label in the child sheet: `
        + unmatchedPins.slice(0, 8).map((entry) => `${entry.sheet}.${entry.pin}`).join(', '),
      count: unmatchedPins.length,
    })
  }
  if (unmatchedLabels.length > 0) {
    problems.push({
      severity: 'warning',
      code: 'unmatched-hierarchical-label',
      message: `${unmatchedLabels.length} hierarchical label${unmatchedLabels.length === 1 ? '' : 's'} have no matching sheet pin: `
        + unmatchedLabels.slice(0, 8).map((entry) => `${entry.sheet}${entry.name}`).join(', '),
      count: unmatchedLabels.length,
    })
  }

  // ---- buses ------------------------------------------------------------
  // Member nodes live per (page, bus, member). Buses on one page that share a
  // member name link through KiCad's implicit member subgraphs; a parent sheet
  // pin whose text equals a child bus label links the two buses member by
  // member (matched on the unprefixed local name).
  const memberIndexById = new Map()
  const memberNodes = []
  instances.forEach((instance, instanceIndex) => {
    for (const bus of instance.model.buses ?? []) {
      bus.members.forEach((member, index) => {
        memberIndexById.set(`${instanceIndex}:${bus.id}:${index}`, memberNodes.length)
        memberNodes.push({ instanceIndex, bus, member })
      })
    }
  })
  const busNamesByNetKey = new Map()
  if (memberNodes.length > 0) {
    const memberForest = new DisjointSet(memberNodes.length)
    // Implicit member subgraphs: same page, same local member name.
    const phantom = new Map()
    memberNodes.forEach((node, index) => {
      // Bus members unify design-wide by their full name, matching KiCad's
      // phantom member subgraphs plus the multi-bus-parent rename pass.
      const key = `${node.instanceIndex}\u0000${node.member.full}`
      const previous = phantom.get(key)
      if (previous === undefined) phantom.set(key, index)
      else memberForest.union(index, previous)
    })
    // Hierarchy: pin text equals child bus label text.
    instances.forEach((instance, instanceIndex) => {
      for (const declaration of instance.model.subSheets ?? []) {
        const childIndex = instances.findIndex((candidate) => candidate.parent === instanceIndex
          && candidate.decl?.name === declaration.name
          && candidate.decl?.file === declaration.file)
        if (childIndex < 0) continue
        for (const pin of declaration.pins ?? []) {
          const pinBus = (instance.model.sheetPinBuses ?? [])
            .find((entry) => entry.sheet === declaration.name && entry.pin === pin.name)
          if (!pinBus) continue
          const parentBus = (instance.model.buses ?? []).find((bus) => bus.id === pinBus.busId)
          if (!parentBus) continue
          for (const childBus of instances[childIndex].model.buses ?? []) {
            if (!childBus.texts.some((text) => text.text === pin.name)) continue
            const bothVectors = parentBus.type === 'vector' && childBus.type === 'vector'
            childBus.members.forEach((childMember, childIndexInBus) => {
              // Vector buses pair by ascending index; group buses by local name.
              const parentIndexInBus = bothVectors
                ? (childIndexInBus < parentBus.members.length ? childIndexInBus : -1)
                : parentBus.members.findIndex((member) => member.local === childMember.local)
              if (parentIndexInBus < 0) return
              const childNode = memberIndexById.get(`${childIndex}:${childBus.id}:${childIndexInBus}`)
              const parentNode = memberIndexById.get(`${instanceIndex}:${parentBus.id}:${parentIndexInBus}`)
              if (childNode !== undefined && parentNode !== undefined) memberForest.union(childNode, parentNode)
            })
          }
        }
      }
    })
    // Nets attached to bus members unify design-wide by member group. A net may
    // touch several buses (then those member groups are one net); its member
    // node lives on the page that owns the net.
    const memberRootOfNet = new Map()
    for (const entry of netKeys) {
      const busMembers = entry.net.busMembers ?? (entry.net.busMember ? [entry.net.busMember] : [])
      if (busMembers.length === 0) continue
      let root
      for (const busMember of busMembers) {
        const node = memberIndexById.get(`${entry.instanceIndex}:${busMember.busId}:${busMember.index}`)
        if (node === undefined) continue
        const nodeRoot = memberForest.find(node)
        if (root === undefined) root = nodeRoot
        else memberForest.union(root, nodeRoot)
      }
      if (root === undefined) continue
      memberRootOfNet.set(entry.key, memberForest.find(root))
    }
    const rootByMemberFull = new Map()
    const rootOfBusMember = new Map()
    for (let index = 0; index < memberNodes.length; index += 1) {
      const node = memberNodes[index]
      const root = memberForest.find(index)
      rootOfBusMember.set(`${node.instanceIndex}:${node.bus.id}:${node.bus.members.indexOf(node.member)}`, root)
      if (!rootByMemberFull.has(node.member.full)) rootByMemberFull.set(node.member.full, root)
    }
    // One bus can carry several label texts (DQ[0..31] and DPC[0..31]); each
    // text names the same members, so every spelling reaches the same group.
    instances.forEach((instance, instanceIndex) => {
      for (const bus of instance.model.buses ?? []) {
        for (const text of bus.texts ?? []) {
          const parsed = parseBusText(text.text, new Map())
          if (!parsed) continue
          parsed.members.forEach((member, index) => {
            const root = rootOfBusMember.get(`${instanceIndex}:${bus.id}:${index}`)
            if (root === undefined) return
            if (!rootByMemberFull.has(member.full)) rootByMemberFull.set(member.full, root)
          })
        }
      }
    })
    // A page-local label whose bare name equals a design bus member's full name
    // joins that member (KiCad's phantom member subgraphs do this design-wide).
    for (const entry of netKeys) {
      if (entry.net.kind !== 'local' && entry.net.kind !== 'hierarchical') continue
      if ((entry.net.busMembers?.length ?? 0) > 0) continue
      const bare = String(entry.net.name).replace(/^\//, '')
      const root = rootByMemberFull.get(bare)
      if (root !== undefined) memberRootOfNet.set(entry.key, root)
    }
    const firstNetByRoot = new Map()
    for (const [netKey, root] of memberRootOfNet) {
      const previous = firstNetByRoot.get(root)
      if (previous === undefined) firstNetByRoot.set(root, netKey)
      else forest.union(netKey, previous)
    }
    // Best driver supplies the final member name (priority, shortest path,
    // alphabetical full name).
    const bestByRoot = new Map()
    const compareRawName = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
    memberNodes.forEach((node, index) => {
      const root = memberForest.find(index)
      const pagePath = instances[node.instanceIndex].path ?? ''
      const candidate = {
        name: `${pagePath}/${node.member.full}`,
        priority: node.bus.priority ?? 0,
        depth: pagePath.split('/').filter(Boolean).length,
        busId: node.bus.id ?? 0,
        instanceIndex: node.instanceIndex,
        driver: node.bus.driver ?? '',
      }
      const current = bestByRoot.get(root)
      // Priority first, then the shallower page. On the same page a net bridging
      // several buses keeps the bus declared last (KiCad's member rename order);
      // otherwise the byte-wise full name breaks the tie.
      let better = true
      if (current) {
        if (candidate.priority !== current.priority) better = candidate.priority > current.priority
        else if (candidate.depth !== current.depth) better = candidate.depth < current.depth
        else if (candidate.instanceIndex === current.instanceIndex && candidate.busId !== current.busId) {
          better = candidate.busId > current.busId
        } else better = compareRawName(candidate.name, current.name) < 0
      }
      if (better) bestByRoot.set(root, candidate)
    })
    for (const [netKey, root] of memberRootOfNet) {
      const best = bestByRoot.get(root)
      if (best) busNamesByNetKey.set(netKey, best)
    }
  }

  const groups = new Map()
  for (const entry of netKeys) {
    const root = forest.find(entry.key)
    const group = groups.get(root)
    if (group) group.push(entry)
    else groups.set(root, [entry])
  }

  const nets = []
  for (const group of groups.values()) {
    const nodes = []
    const seen = new Set()
    const candidates = []
    const aliases = new Set()
    let noConnects = 0
    let points = 0
    const sheets = new Set()
    for (const entry of group) {
      const instance = instances[entry.instanceIndex]
      const net = entry.net
      noConnects += net.noConnects ?? 0
      points += net.pointCount ?? 0
      sheets.add(instance.path || '/')
      for (const node of net.nodes) {
        const key = `${node.ref}\u0000${node.pin}`
        if (seen.has(key)) continue
        seen.add(key)
        nodes.push(node)
      }
      const busName = busNamesByNetKey.get(entry.key)
      if (busName) {
        candidates.push({ name: busName.name, sortKey: busName.name, kind: 'bus', priority: busName.priority ?? 0, depth: busName.depth ?? 0 })
      }
      // Candidate names keep the driver rank each page already computed, so a
      // net merged across pages keeps KiCad's priority order
      // (global > power > local > hierarchical > sheet pin).
      const pagePriority = Number.isFinite(net.priority) ? net.priority : priorityOfKind(net.kind)
      if (net.kind === 'bus') {
        // A page names a bus member relative to itself; the design name adds the
        // page path of the bus that supplied it.
        const member = String(net.name).replace(/^\//, '')
        const full = `${instance.path}/${member}`
        candidates.push({ name: full, sortKey: full, kind: 'bus', priority: pagePriority, depth: pageDepth(instance) })
      } else if (pagePriority >= 5) {
        candidates.push({
          name: net.name,
          sortKey: net.name,
          kind: net.kind === 'global' ? 'global' : 'power',
          priority: pagePriority,
          depth: pageDepth(instance),
        })
        // A rail may carry several power names; every one is a legal driver
        // name and they compete on the usual tie-breaks.
        for (const alias of net.aliasKinds ?? []) {
          if (alias.kind !== net.kind || alias.name === net.name) continue
          candidates.push({
            name: alias.name,
            sortKey: alias.name,
            kind: net.kind === 'global' ? 'global' : 'power',
            priority: pagePriority,
            depth: pageDepth(instance),
          })
        }
      } else if (net.kind === 'hierarchical') {
        // Hierarchical labels are page-local: KiCad prefixes the page path but
        // compares the bare label text when several drivers tie.
        const label = net.name.startsWith('/') ? net.name.slice(1) : net.name
        candidates.push({
          name: `${instance.path}/${label}`,
          sortKey: label,
          kind: 'hierarchical',
          priority: pagePriority,
          depth: pageDepth(instance),
        })
      } else if (net.kind === 'sheetpin') {
        candidates.push({ name: net.name, sortKey: net.name, kind: 'sheetpin', priority: pagePriority, depth: pageDepth(instance) })
      } else if (net.kind === 'local') {
        const label = net.name.startsWith('/') ? net.name.slice(1) : net.name
        candidates.push({
          name: `${instance.path}/${label}`,
          sortKey: label,
          kind: 'local',
          priority: pagePriority,
          depth: pageDepth(instance),
        })
      }
      for (const alias of net.aliases ?? []) aliases.add(alias)
    }

    if (nodes.length === 0 && candidates.length === 0) continue

    let name
    let kind
    let auto = false
    if (candidates.length > 0) {
      // KiCad compares net names byte-wise (StrNumCmp), not with locale collation:
      // '/ROW0' must sort before '/matrixes1/ROW0'.
      const raw = (value) => String(value ?? '')
      const compareRaw = (a, b) => (raw(a) < raw(b) ? -1 : raw(a) > raw(b) ? 1 : 0)
      // Global-label drivers tie-break on name (automatic promotion); every
      // other kind prefers the shallower page first, then the byte-wise name.
      candidates.sort((a, b) => {
        if (b.priority !== a.priority) return b.priority - a.priority
        const globalTie = a.priority >= 7
        if (!globalTie && (a.depth ?? 0) !== (b.depth ?? 0)) return (a.depth ?? 0) - (b.depth ?? 0)
        return compareRaw(a.sortKey ?? a.name, b.sortKey ?? b.name)
      })
      name = candidates[0].name
      kind = candidates[0].kind
    } else {
      const sorted = sortNodes(nodes)
      const first = sorted[0]
      if (!first) continue
      auto = true
      const named = autoNetName(sorted, nodes.length)
      name = named.name
      kind = named.kind
    }

    const visibleAliases = [...new Set([...aliases, ...candidates.map((candidate) => candidate.name)])]
    nets.push({
      name,
      kind,
      auto,
      aliases: visibleAliases,
      conflict: visibleAliases.filter((alias) => alias !== name).length > 0 ? visibleAliases : undefined,
      candidates: candidates.map((candidate) => ({
        name: candidate.name, kind: candidate.kind, priority: candidate.priority, depth: candidate.depth,
      })),
      noConnects,
      nodes: sortNodes(nodes),
      pointCount: points,
      sheets: [...sheets],
    })
  }
  // KiCad's netlist exporter groups subgraphs by their final name, so two
  // groups that end up sharing a name are the same net even when no item joins
  // them geometrically (e.g. a promoted bus member and a same-named label on
  // another page).
  const byName = new Map()
  const deduped = []
  for (const net of nets) {
    const previous = byName.get(net.name)
    if (previous === undefined) {
      byName.set(net.name, net)
      deduped.push(net)
      continue
    }
    previous.nodes = sortNodes([...previous.nodes, ...net.nodes])
    previous.noConnects += net.noConnects
    previous.pointCount += net.pointCount
    previous.sheets = [...new Set([...(previous.sheets ?? []), ...(net.sheets ?? [])])]
    previous.aliases = [...new Set([...(previous.aliases ?? []), ...(net.aliases ?? [])])]
  }
  nets.length = 0
  nets.push(...deduped)
  nets.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))

  const components = []
  for (const instance of instances) {
    for (const component of instance.model.components) {
      components.push({ ...component, sheet: instance.path || '/', sheetFile: shortPath(instance.file) })
    }
  }

  const byRef = new Map()
  for (const component of components) {
    if (!component.ref || component.power) continue
    const list = byRef.get(component.ref)
    if (list) list.push(component.sheet)
    else byRef.set(component.ref, [component.sheet])
  }
  for (const [ref, sheets] of byRef) {
    if (sheets.length > 1) {
      problems.push({
        severity: 'warning',
        code: 'duplicate-reference-across-sheets',
        message: `${ref} appears on ${sheets.length} pages (${sheets.join(', ')}); a reused sheet keeps the reference stored in its file`,
        refs: [ref],
      })
    }
  }

  const netByPin = new Map()
  for (const net of nets) {
    for (const node of net.nodes) netByPin.set(`${node.ref}\u0000${node.pin}`, net.name)
  }
  for (const component of components) {
    for (const pin of component.pins ?? []) {
      pin.net = netByPin.get(`${component.ref}\u0000${pin.number}`) ?? pin.net ?? null
    }
  }

  const sheetProblems = []
  for (const instance of instances) {
    for (const problem of instance.model.problems ?? []) {
      sheetProblems.push({ ...problem, message: `[${instance.path || '/'}] ${problem.message}` })
    }
  }

  const model = finishModel({
    format: instances[0].model.format === 'legacy_sch' ? 'legacy_design' : 'kicad_design',
    file: rootPath,
    version: instances[0].model.version,
    generator: instances[0].model.generator,
    paper: instances[0].model.paper,
    titleBlock: instances[0].model.titleBlock,
    units: 'mm',
    multiSheet: true,
    sheetCount: instances.length,
    promotedLabels: promotion.size > 0 ? [...promotion] : undefined,
    components,
    nets,
    wires: instances[0].model.wires,
    junctions: instances[0].model.junctions,
    noConnects: instances[0].model.noConnects,
    labels: instances[0].model.labels,
    subSheets: instances[0].model.subSheets,
    problems: [...problems, ...sheetProblems],
    connectivityMode: instances[0].model.connectivityMode,
    sheets: instances.map((instance) => ({
      path: instance.path || '/',
      name: instance.name,
      file: instance.file,
      page: instance.decl?.page,
      model: instance.model,
    })),
  })

  model.stats.pages = instances.length
  model.stats.subSheets = instances.length - 1
  model.stats.wires = instances.reduce((total, instance) => total + (instance.model.stats?.wires ?? 0), 0)
  model.stats.buses = instances.reduce((total, instance) => total + (instance.model.stats?.buses ?? 0), 0)
  model.stats.junctions = instances.reduce((total, instance) => total + (instance.model.stats?.junctions ?? 0), 0)
  return model
}

// ---------------------------------------------------------------------------
// Per-instance references
// ---------------------------------------------------------------------------

/**
 * Per-instance overrides for one page: which reference and unit each symbol
 * carries under this sheet path. Only symbols whose instance differs from what
 * the file stores are included, so most pages skip the re-parse.
 */
function overridesFor(model, paths) {
  const { kicadPath, legacyPath, symbolInstances = [] } = paths
  const overrides = new Map()
  if (!kicadPath && !legacyPath) return overrides
  for (const component of model.components ?? []) {
    const entry = pickInstanceEntry(component, kicadPath, legacyPath, symbolInstances)
    if (!entry) continue
    const reference = entry.reference
    const unit = Number(entry.unit)
    const refChanged = reference && reference !== component.ref
    const unitChanged = Number.isFinite(unit) && unit > 0 && unit !== component.unit
    if (!refChanged && !unitChanged) continue
    if (!component.uuid) continue
    overrides.set(component.uuid, {
      reference: refChanged ? reference : undefined,
      unit: unitChanged ? unit : undefined,
    })
  }
  return overrides
}

/**
 * Resolve the reference a symbol carries on one sheet instance.
 *
 * Two storage conventions exist:
 *  - per-symbol `instances` blocks (KiCad 7+): path starts at the root sheet
 *    UUID, e.g. `/rootUuid/sheetUuid`;
 *  - a root `symbol_instances` block (KiCad 6.0 era): path starts at `/` and
 *    ends with the symbol UUID, e.g. `/sheetUuid/symbolUuid`.
 * Both are matched against the instance's two path forms.
 */
function pickInstanceEntry(component, kicadPath, legacyPath, symbolInstances = []) {
  const forms = [kicadPath, legacyPath].filter(Boolean).map(normalizePath)
  if (forms.length === 0) return undefined
  const entries = [...(component.instances ?? [])]

  // Root-level symbol_instances entries end with the symbol UUID.
  if (component.uuid) {
    const suffix = `/${component.uuid}`
    for (const entry of symbolInstances) {
      if (!entry.path || !entry.reference) continue
      if (entry.path === suffix) entries.push({ path: '', reference: entry.reference, unit: entry.unit })
      else if (entry.path.endsWith(suffix)) {
        entries.push({ path: entry.path.slice(0, -suffix.length), reference: entry.reference, unit: entry.unit })
      }
    }
  }

  let exact
  let prefix
  for (const entry of entries) {
    if (!entry.reference) continue
    const entryPath = normalizePath(entry.path)
    for (const form of forms) {
      if (entryPath === form) { exact = entry; break }
      if (!prefix && form.startsWith(`${entryPath}/`)) prefix = entry
    }
    if (exact) break
  }
  return exact ?? prefix
}

function normalizePath(value) {
  let text = String(value ?? '').replace(/\\/g, '/')
  if (!text.startsWith('/')) text = `/${text}`
  while (text.length > 1 && text.endsWith('/')) text = text.slice(0, -1)
  return text
}

function kicadPathOf(instances, parentIndex, declaration) {
  const parent = instances[parentIndex]
  const parentPath = parent.kicadPath ?? (parent.model.uuid ? `/${parent.model.uuid}` : '')
  const sheetUuid = declaration.uuid ? `/${declaration.uuid}` : ''
  const path = `${parentPath}${sheetUuid}`
  return path || undefined
}

/** Sheet path without the root UUID, as KiCad 6.0-era instance paths use. */
function legacyPathOf(instances, parentIndex, declaration) {
  const parent = instances[parentIndex]
  const base = parent.legacyPath ?? ''
  return declaration.uuid ? `${base}/${declaration.uuid}` : base
}

/** Fallback driver ranks when a page model predates `priority`. */
function priorityOfKind(kind) {
  switch (kind) {
    case 'global': return 7
    case 'power':
    case 'power_pin': return 6
    case 'local': return 4
    case 'hierarchical': return 3
    case 'sheetpin': return 2
    default: return 1
  }
}

// ---------------------------------------------------------------------------

function autoNetName(sorted, count) {
  const first = sorted[0]
  if (!first) return { name: 'Net-(?)', kind: 'auto' }
  if (count === 1) {
    return {
      name: `unconnected-(${first.ref}-${first.pinName ? `${first.pinName}-` : ''}Pad${first.pin})`,
      kind: 'unconnected',
    }
  }
  return { name: `Net-(${first.ref}-Pad${first.pin})`, kind: 'auto' }
}

function pageDepth(instance) {
  return (instance?.path ?? '').split('/').filter(Boolean).length
}

function sortNodes(nodes) {
  return [...nodes].sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true })
    || String(a.pin).localeCompare(String(b.pin), undefined, { numeric: true }))
}

function ancestorsOf(instances, index) {
  const files = []
  let cursor = index
  while (cursor >= 0) {
    files.push(String(instances[cursor].file).toLowerCase())
    cursor = instances[cursor].parent
  }
  return files
}

function depthOf(instances, index) {
  let depth = 0
  let cursor = index
  while (cursor >= 0 && instances[cursor].parent >= 0) {
    depth += 1
    cursor = instances[cursor].parent
  }
  return depth
}

function shortPath(file) {
  const parts = String(file ?? '').split(/[\\/]/)
  return parts.slice(-2).join('/')
}
