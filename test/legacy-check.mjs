/** Legacy parse check: node test/legacy-check.mjs <file.sch> [libDir] */

import { readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { buildLibIndex, parseLegacySch } from '../lib/legacy.js'

const path = process.argv[2]
const libDir = process.argv[3] ?? dirname(path)
const files = []
for (const name of readdirSync(libDir)) {
  if (!name.toLowerCase().endsWith('.lib')) continue
  files.push({ name: basename(name), text: readFileSync(join(libDir, name), 'utf8') })
}
const libs = buildLibIndex(files)
const model = parseLegacySch(readFileSync(path, 'utf8'), { file: path, libs })

console.log(`format=${model.format} version=${model.version} components=${model.components.length} nets=${model.nets.length}`)
console.log('components:')
for (const component of model.components) {
  console.log(`  ${component.ref} ${component.value} lib=${component.libId} at=${component.at.x},${component.at.y}`)
  for (const pin of component.pins) console.log(`     ${pin.number} ${pin.name} @${pin.at.x},${pin.at.y} net=${pin.net}`)
}
console.log('nets:')
for (const net of model.nets) {
  console.log(`  "${net.name}" kind=${net.kind} nodes=${net.nodes.map((node) => `${node.ref}.${node.pin}`).join(',')}`)
}
console.log('problems:', JSON.stringify(model.problems, null, 1))
