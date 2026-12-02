/** Design-level check: node test/design-check.mjs <root.kicad_sch> */

import { readFileSync } from 'node:fs'
import { loadDesign } from '../lib/hierarchy.js'
import { parseNetlistFile } from './netparse.mjs'
import { renderSummary } from '../lib/report.js'

const path = process.argv[2]
const design = loadDesign(path)
console.log(renderSummary(design, { limit: 24 }))
console.log('\nsheets:')
for (const sheet of design.sheets ?? []) {
  console.log(`  ${sheet.path}  ${sheet.file}`)
}
const expectedPath = path.replace(/\.kicad_sch$/, '.net')
try {
  const expected = parseNetlistFile(readFileSync(expectedPath, 'utf8'))
  const partition = (nets) => nets.map((net) => net.nodes.map((node) => `${node.ref}.${node.pin}`).sort().join(','))
    .filter((entry) => entry !== '').sort()
  const ours = partition(design.nets)
  const theirs = partition(expected)
  const missing = theirs.filter((entry) => !ours.includes(entry))
  const extra = ours.filter((entry) => !theirs.includes(entry))
  console.log(`\nnet partition: ${missing.length === 0 && extra.length === 0 ? 'MATCH' : 'DIFF'}`)
  if (missing.length) console.log(`  missing: ${missing.join(' | ')}`)
  if (extra.length) console.log(`  extra:   ${extra.join(' | ')}`)
  const ourNames = new Map(design.nets.map((net) => [net.nodes.map((node) => `${node.ref}.${node.pin}`).sort().join(','), net.name]))
  console.log('name check:')
  for (const net of expected) {
    const key = net.nodes.map((node) => `${node.ref}.${node.pin}`).sort().join(',')
    if (!key) continue
    const oursName = ourNames.get(key)
    console.log(`  ${oursName === net.name ? 'ok  ' : 'DIFF'} kicad="${net.name}" ours="${oursName}"`)
  }
} catch (error) {
  console.log(`no netlist comparison: ${error.message}`)
}
