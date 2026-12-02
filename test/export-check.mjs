import { loadDesign } from '../lib/hierarchy.js'
import { toKicadNetlist, toBomCsv } from '../lib/export.js'

const design = loadDesign('test/fixtures/qa-suite/complex_hierarchy/complex_hierarchy.kicad_sch')
const netlist = toKicadNetlist(design)
const bom = toBomCsv(design)
const checks = [
  ['netlist has export header', netlist.startsWith('(export (version "E")')],
  ['netlist has components', /\(comp \(ref "/.test(netlist)],
  ['netlist has nets with nodes', /\(net \(code "\d+"\) \(name .*\)\n\s+\(node \(ref "/.test(netlist)],
  ['netlist closes', netlist.trimEnd().endsWith(')')],
  ['bom header', bom.startsWith('Quantity,Value,Footprint,Library,References')],
  ['bom has rows', bom.trim().split('\n').length > 3],
]
let failed = 0
for (const [label, ok] of checks) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failed += 1
}
console.log(`netlist ${netlist.length} bytes, ${design.nets.length} nets; bom ${bom.split('\n').length - 1} rows`)
process.exit(failed === 0 ? 0 : 1)
