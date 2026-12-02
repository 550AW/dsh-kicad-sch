/**
 * Validation harness: parse KiCad's own QA schematics and compare the pin
 * partition of every net against the netlist KiCad produced for that file.
 *
 * Run: node test/run.mjs
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseKiCadSch } from '../lib/kicad-sch.js'
import { parseNetlistFile } from './netparse.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fixtureDir = join(here, 'fixtures', 'kicad-qa')

let failures = 0
let checks = 0

function check(name, condition, detail) {
  checks += 1
  if (condition) {
    console.log(`  ok   ${name}`)
  } else {
    failures += 1
    console.log(`  FAIL ${name}${detail ? `\n       ${detail}` : ''}`)
  }
}

function partition(nets) {
  return nets
    .map((net) => net.nodes.map((node) => `${node.ref}.${node.pin}`).sort().join(','))
    .filter((entry) => entry !== '')
    .sort()
}

const files = readdirSync(fixtureDir).filter((name) => name.endsWith('.kicad_sch')).sort()

// These cases take their nets from child sheets that the single-file reader
// does not load yet, so their root file alone cannot reproduce the netlist.
const NEEDS_HIERARCHY = new Set(['bus_connection.kicad_sch', 'prefix_bus_alias.kicad_sch', 'issue16003.kicad_sch'])

for (const file of files) {
  const schPath = join(fixtureDir, file)
  const netPath = schPath.replace(/\.kicad_sch$/, '.net')
  console.log(`\n${file}`)
  let model
  try {
    model = parseKiCadSch(readFileSync(schPath, 'utf8'), { file: schPath })
  } catch (error) {
    failures += 1
    console.log(`  FAIL parse: ${error.message}`)
    continue
  }
  console.log(`  components=${model.components.length} nets=${model.nets.length} pins=${model.stats.pins} wires=${model.stats.wires}`)

  let expected
  try {
    expected = parseNetlistFile(readFileSync(netPath, 'utf8'))
  } catch {
    console.log('  (no netlist fixture; parse-only check)')
    continue
  }
  if (NEEDS_HIERARCHY.has(file)) {
    console.log('  skip: netlist depends on child sheets (single-sheet reader)')
    continue
  }

  const ours = partition(model.nets)
  const theirs = partition(expected)
  const missing = theirs.filter((entry) => !ours.includes(entry))
  const extra = ours.filter((entry) => !theirs.includes(entry))
  check('net partition matches KiCad', missing.length === 0 && extra.length === 0,
    missing.length || extra.length
      ? `missing(${missing.length}): ${missing.slice(0, 4).join(' | ')}\n       extra(${extra.length}): ${extra.slice(0, 4).join(' | ')}`
      : '')

  const ourNames = new Map(model.nets.map((net) => [net.nodes.map((node) => `${node.ref}.${node.pin}`).sort().join(','), net.name]))
  // Auto-generated names (`Net-(...)`, `unconnected-(...)`) changed wording
  // between KiCad releases, so only explicit label and power names must match.
  const isAutoName = (name) => /^(Net-\(|unconnected-\()/.test(name)
  const nameMismatch = expected.filter((net) => {
    const key = net.nodes.map((node) => `${node.ref}.${node.pin}`).sort().join(',')
    if (!key) return false
    const ours = ourNames.get(key)
    if (ours === undefined) return !isAutoName(net.name)
    if (ours === net.name) return false
    return !(isAutoName(net.name) && isAutoName(ours))
  })
  check(`net names match KiCad (${expected.length - nameMismatch.length}/${expected.length})`,
    nameMismatch.length === 0,
    nameMismatch.slice(0, 4).map((net) => `kicad="${net.name}" ours="${ourNames.get(net.nodes.map((node) => `${node.ref}.${node.pin}`).sort().join(','))}"`).join('; '))
}

console.log(`\n${checks - failures}/${checks} checks passed`)
process.exit(failures === 0 ? 0 : 1)
