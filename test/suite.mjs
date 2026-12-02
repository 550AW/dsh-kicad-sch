/**
 * Full regression over KiCad's own QA netlist corpus.
 *
 * Each case folder carries the schematic(s) KiCad ships plus the netlist KiCad
 * itself exported for them, so the check is: does our design loader reproduce
 * the same pin-to-net partition (and the same explicit net names)?
 *
 * Run: node test/suite.mjs [--case name] [--verbose]
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadDesign } from '../lib/hierarchy.js'
import { parseNetlistFile } from './netparse.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const corpus = join(here, 'fixtures', 'qa-suite')
const manifest = JSON.parse(readFileSync(join(corpus, 'manifest.json'), 'utf8'))
const argv = process.argv.slice(2)
const only = argv.includes('--case') ? argv[argv.indexOf('--case') + 1] : undefined
const verbose = argv.includes('--verbose')

const isAutoName = (name) => /^(Net-\(|unconnected-\()/.test(name)

let passed = 0
let failed = 0
const failures = []

for (const entry of manifest) {
  if (only && entry.case !== only) continue
  if (!entry.net) {
    if (!only) continue
    console.log(`${entry.case}: no netlist fixture`)
    continue
  }
  const root = entry.rootSch ? join(corpus, entry.rootSch) : join(corpus, entry.case, `${entry.case}.sch`)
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

  const keyOf = (net) => net.nodes.map((node) => `${node.ref}.${node.pin}`).sort().join(',')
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
    else if (ours.get(key) !== net.name && !(isAutoName(net.name) && isAutoName(ours.get(key)))) {
      nameDiffs.push({ kicad: net.name, ours: ours.get(key), key })
    }
  }
  const expectedKeys = new Set(expected.map(keyOf).filter(Boolean))
  for (const key of ours.keys()) if (!expectedKeys.has(key)) extra.push(key)

  const ok = missing.length === 0 && extra.length === 0 && nameDiffs.length === 0
  if (ok) {
    passed += 1
    if (verbose) console.log(`ok   ${entry.case} (${expected.length} nets)`)
  } else {
    failed += 1
    failures.push({ case: entry.case, missing, extra, nameDiffs, pages: design.sheetCount })
    console.log(`FAIL ${entry.case}: ${missing.length} missing, ${extra.length} extra, ${nameDiffs.length} name diffs (${design.sheetCount} pages)`)
    if (verbose) {
      for (const key of missing.slice(0, 3)) console.log(`       missing ${key}`)
      for (const key of extra.slice(0, 3)) console.log(`       extra   ${key}`)
      for (const diff of nameDiffs.slice(0, 3)) console.log(`       name    kicad="${diff.kicad}" ours="${diff.ours}"`)
    }
  }
}

console.log(`\n${passed}/${passed + failed} cases match KiCad's netlist`)
if (failures.length > 0) {
  console.log('failing cases:')
  for (const failure of failures) {
    const detail = failure.reason
      ?? `${failure.missing.length} missing / ${failure.extra.length} extra / ${failure.nameDiffs.length} names`
    console.log(`  ${failure.case}: ${detail}`)
  }
}
process.exit(failed === 0 ? 0 : 1)
