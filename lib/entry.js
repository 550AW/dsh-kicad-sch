/**
 * Loading a schematic from disk: format sniffing, the legacy symbol libraries
 * that sit next to a `.sch` file, and KiCad 7/8's local-label promotion.
 *
 * Promotion: in KiCad 7 and 8 a *local* label whose name matches a *global*
 * label in the same design was promoted to global, so the two nets merged and
 * the net kept the bare global name (KiCad 9 turned that into an ERC warning
 * only). We reproduce the merging for files older than the KiCad 9 schematic
 * version and record a problem so the behaviour is never silent.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { buildLibIndex, looksLikeLegacySch, parseLegacySch } from './legacy.js'
import { looksLikeModernKiCadSch, parseKiCadSch } from './kicad-sch.js'

const LIB_FILE_LIMIT = 64
const LIB_BYTES_LIMIT = 8 * 1024 * 1024
/** First schematic version written by KiCad 9, which no longer merges them. */
const PROMOTION_VERSION_LIMIT = 20240101

/**
 * Parse a `.kicad_sch` or legacy `.sch`, pulling the legacy symbol libraries
 * that sit next to the file.
 * @param {string} filePath
 * @param {{ mode?: 'kicad'|'lenient', promotedLabels?: Set<string> }} [options]
 */
export function loadSchematic(filePath, options = {}) {
  const absolute = resolve(filePath)
  if (!existsSync(absolute)) throw new Error(`schematic not found: ${filePath}`)
  const text = readFileSync(absolute, 'utf8')
  if (looksLikeModernKiCadSch(text)) {
    const model = parseKiCadSch(text, {
      file: absolute,
      mode: options.mode,
      promotedLabels: options.promotedLabels,
      overrides: options.overrides,
      busAliases: options.busAliases,
    })
    if (options.promotedLabels !== undefined) return model
    return promoteWithinFile(model, text, absolute, options)
  }
  if (looksLikeLegacySch(text)) {
    return parseLegacySch(text, { file: absolute, libs: loadLibraries(absolute), mode: options.mode })
  }
  throw new Error(`unknown schematic format: ${filePath} (expected a (kicad_sch ...) file or an "EESchema Schematic File Version" header)`)
}

/**
 * Merge local labels into same-named global labels when the file predates KiCad
 * 9 and both kinds of label exist.
 */
function promoteWithinFile(model, text, absolute, options) {
  if (!(model.version > 0) || model.version >= PROMOTION_VERSION_LIMIT) return model
  const globals = new Set((model.labels ?? []).filter((label) => label.kind === 'global').map((label) => label.name))
  if (globals.size === 0) return model
  // A local label sitting on a net that already has a global label keeps that
  // global name; only "pure" local nets are promoted.
  const blocked = new Set()
  for (const net of model.nets ?? []) {
    if (net.kind !== 'global') continue
    for (const alias of net.aliases ?? []) {
      if (String(alias).startsWith('/')) blocked.add(String(alias).slice(1))
    }
  }
  const matching = (model.labels ?? []).filter((label) => label.kind === 'local'
    && globals.has(label.name) && !blocked.has(label.name))
  if (matching.length === 0) return model
  const merged = parseKiCadSch(text, { file: absolute, mode: options.mode, promotedLabels: globals, overrides: options.overrides, busAliases: options.busAliases })
  merged.promotedLabels = [...new Set(matching.map((label) => label.name))]
  merged.problems = [
    ...(merged.problems ?? []),
    {
      severity: 'info',
      code: 'promoted-local-labels',
      message: `local labels promoted to global labels (KiCad 7/8 behaviour): ${merged.promotedLabels.slice(0, 10).join(', ')}`,
    },
  ]
  return merged
}

/** Build a symbol index from every `.lib` next to a legacy schematic. */
export function loadLibraries(schematicPath) {
  const directory = dirname(resolve(schematicPath))
  let names = []
  try {
    names = readdirSync(directory).filter((name) => name.toLowerCase().endsWith('.lib'))
  } catch {
    return buildLibIndex([])
  }
  // Prefer the project cache library, then the rest by name.
  names.sort((a, b) => {
    const cacheA = /-cache\.lib$/i.test(a) ? 0 : 1
    const cacheB = /-cache\.lib$/i.test(b) ? 0 : 1
    if (cacheA !== cacheB) return cacheA - cacheB
    return a.localeCompare(b)
  })
  const files = []
  for (const name of names.slice(0, LIB_FILE_LIMIT)) {
    const full = join(directory, name)
    try {
      if (statSync(full).size > LIB_BYTES_LIMIT) continue
      files.push({ name, text: readFileSync(full, 'utf8') })
    } catch {
      // An unreadable library is not fatal: the reader reports unknown pins.
    }
  }
  return buildLibIndex(files)
}

/**
 * Names that a page-level loader should promote for a whole design: global
 * label names that also appear as local labels, when the root file predates
 * KiCad 9.
 * @param {Array<object>} models page models
 * @param {number} version root schematic version
 */
export function promotionSetFor(models, version) {
  if (!(version > 0) || version >= PROMOTION_VERSION_LIMIT) return new Set()
  const globals = new Set()
  const locals = new Set()
  for (const model of models) {
    for (const label of model.labels ?? []) {
      if (label.kind === 'global') globals.add(label.name)
      else if (label.kind === 'local') locals.add(label.name)
    }
  }
  // A local label sitting on a net that already carries a global label is not
  // promoted: KiCad keeps the global name for that net.
  const blocked = new Set()
  for (const model of models) {
    for (const net of model.nets ?? []) {
      if (net.kind !== 'global') continue
      for (const alias of net.aliases ?? []) {
        if (String(alias).startsWith('/')) blocked.add(String(alias).slice(1))
      }
    }
  }
  return new Set([...globals].filter((name) => locals.has(name) && !blocked.has(name)))
}
