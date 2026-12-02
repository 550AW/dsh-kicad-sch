/**
 * Bus semantics regression.
 *
 * Each case is a tiny synthetic design whose expected netlist was exported by
 * KiCad itself (9.0.x, `kicad-cli sch export netlist --format kicadsexpr`).
 * The cases cover the bus rules the QA corpus does not exercise:
 *
 *  - vector buses whose members are renamed across a sheet pin   (vec_rename_hi)
 *  - a vector bus driven only by a sheet pin                     (vec_pin_driver)
 *  - a partial vector breakout                                   (vec_subset)
 *  - group buses renamed across a sheet pin                      (group_flat_rename)
 *  - nested vectors inside a group bus                           (group_nested_rename)
 *  - full-name-only member matching                              (group_prefix_bare)
 *  - global labels upgrading a bus member to a pathless name     (global_same,
 *    global_prefixed, global_other, global_child, global_child_sep)
 *  - a net bridging two buses takes the last bus's name          (multi_bus,
 *    multi_bus_rev, multi_bus_global)
 *  - bus aliases with vector members                             (alias)
 *  - a same-page local label joining its member                  (local_same)
 *
 * Run: node test/bus-check.mjs [--case name] [--verbose]
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadDesign } from '../lib/hierarchy.js'
import { parseNetlistFile } from './netparse.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const corpus = join(here, 'fixtures', 'bus-suite')
const manifest = JSON.parse(readFileSync(join(corpus, 'manifest.json'), 'utf8'))
const argv = process.argv.slice(2)
const only = argv.includes('--case') ? argv[argv.indexOf('--case') + 1] : undefined
const verbose = argv.includes('--verbose')

const keyOf = (net) => net.nodes.map((node) => `${node.ref}.${node.pin}`).sort().join(',')

let passed = 0
let failed = 0
const failures = []

for (const entry of manifest) {
  if (only && entry.case !== only) continue
  const root = join(corpus, entry.root)
  if (!existsSync(root)) {
    failed += 1
    failures.push({ case: entry.case, reason: `missing root ${root}` })
    continue
  }
  let design
  try {
    design = loadDesign(root)
  } catch (error) {
    failed += 1
    failures.push({ case: entry.case, phase: 'parse', reason: error.message })
    continue
  }
  const expected = parseNetlistFile(readFileSync(join(corpus, entry.net), 'utf8'))

  // The netlist exporter omits nets without pins; our model keeps label-only
  // nets on purpose, so only nets carrying pins are compared.
  const ours = new Map()
  for (const net of design.nets) {
    const key = keyOf(net)
    if (key) ours.set(key, net.name)
  }
  const missing = []
  const extra = []
  const nameDiffs = []
  for (const net of expected) {
    const key = keyOf(net)
    if (!key) continue
    if (!ours.has(key)) missing.push(key)
    else if (ours.get(key) !== net.name) nameDiffs.push({ kicad: net.name, ours: ours.get(key), key })
  }
  const expectedKeys = new Set(expected.map(keyOf).filter(Boolean))
  for (const key of ours.keys()) if (!expectedKeys.has(key)) extra.push(key)

  const ok = missing.length === 0 && extra.length === 0 && nameDiffs.length === 0
  if (ok) {
    passed += 1
    if (verbose) console.log(`ok   ${entry.case} (${expected.length} nets)`)
  } else {
    failed += 1
    failures.push({ case: entry.case, missing, extra, nameDiffs })
    console.log(`FAIL ${entry.case}: ${missing.length} missing, ${extra.length} extra, ${nameDiffs.length} name diffs`)
    if (verbose) {
      for (const key of missing.slice(0, 3)) console.log(`       missing ${key}`)
      for (const key of extra.slice(0, 3)) console.log(`       extra   ${key}`)
      for (const diff of nameDiffs.slice(0, 3)) console.log(`       name    kicad="${diff.kicad}" ours="${diff.ours}"`)
    }
  }
}

console.log(`\n${passed}/${passed + failed} bus cases match KiCad's netlist`)
if (failures.length > 0) {
  console.log('failing cases:')
  for (const failure of failures) {
    const detail = failure.reason
      ?? `${failure.missing.length} missing / ${failure.extra.length} extra / ${failure.nameDiffs.length} names`
    console.log(`  ${failure.case}: ${detail}`)
  }
}
process.exit(failed === 0 ? 0 : 1)
