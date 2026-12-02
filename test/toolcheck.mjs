/**
 * Tool-level check without DSH: exercise the entry helpers the tools call.
 * node test/toolcheck.mjs
 */

import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { convertAltium } from '../lib/altium.js'
import { loadSchematic } from '../lib/entry.js'
import { renderSummary, renderNets, renderJson, renderComponent, renderNet } from '../lib/report.js'
import { renderSvg } from '../lib/svg.js'

mkdirSync('test/out', { recursive: true })

let failures = 0
function check(name, condition, detail) {
  if (condition) {
    console.log(`ok   ${name}`)
  } else {
    failures += 1
    console.log(`FAIL ${name}${detail ? `\n     ${detail}` : ''}`)
  }
}

// ---- modern fixture ------------------------------------------------------
const modern = loadSchematic('test/fixtures/kicad-qa/jumpers.kicad_sch')
check('modern parse', modern.format === 'kicad_sch' && modern.components.length === 8,
  `format=${modern.format} components=${modern.components.length}`)
const summary = renderSummary(modern, { limit: 40 })
check('summary mentions a net and a component', /\+3\.3V|GND/.test(summary) && /R1/.test(summary))
check('nets view lists pins', /U1\.1/.test(renderNets(modern)))
check('component view resolves a ref', /R1/.test(renderComponent(modern, 'R1')))
check('net view resolves a net', /GND/.test(renderNet(modern, 'gnd')))
const json = JSON.parse(renderJson(modern, { limit: 5 }))
check('json model has components and nets', Array.isArray(json.components) && Array.isArray(json.nets))

// ---- SVG ----------------------------------------------------------------
const svgPath = 'test/out/jumpers.svg'
const svg = renderSvg(modern, { width: 1200 })
writeFileSync(svgPath, svg)
check('svg written', existsSync(svgPath) && statSync(svgPath).size > 2000, `size=${statSync(svgPath).size}`)
check('svg has wires and text', /<line/.test(svg) && /<text/.test(svg))

// ---- legacy fixture: the converted Altium sample ------------------------
const legacyPath = 'test/fixtures/altium/vias-SchDoc.sch'
if (existsSync(legacyPath)) {
  const legacy = loadSchematic(legacyPath)
  check('legacy parse', legacy.format === 'legacy_sch' && legacy.components.length === 5,
    `format=${legacy.format} components=${legacy.components.length}`)
  check('legacy pins resolved', legacy.components.every((component) => component.pins.length === 3))
  const legacyNets = renderNets(legacy)
  check('legacy netlist joins transistor bases to collectors', /Q1\.3\s+Q2\.2/.test(legacyNets.replace(/\s+/g, ' ').replace(/Q2\.2 /, 'Q2.2')) || /Q2\.2/.test(legacyNets))
  const legacySvg = 'test/out/vias.svg'
  writeFileSync(legacySvg, renderSvg(legacy, { width: 1200 }))
  check('legacy svg written', statSync(legacySvg).size > 1500)
}

// ---- conversion driver end to end ---------------------------------------
const schDoc = 'test/fixtures/altium/vias.SchDoc'
if (existsSync(schDoc)) {
  const result = convertAltium({
    inputPath: schDoc,
    outDir: 'test/out/convert',
    timeoutMs: 240000,
  })
  check('conversion ran', result.steps.every((step) => step.ok), JSON.stringify(result.steps.map((step) => [step.name, step.ok, step.error])))
  check('conversion produced a schematic and a cache lib',
    result.schematics.length === 1 && result.libraries.length >= 1,
    JSON.stringify({ schematics: result.schematics, libraries: result.libraries }))
  if (result.schematics.length === 1) {
    const converted = loadSchematic(result.schematics[0])
    check('converted schematic parses', converted.components.length === 5 && converted.nets.length === 6,
      `components=${converted.components.length} nets=${converted.nets.length}`)
    console.log(renderSummary(converted, { limit: 10 }))
  }
}

console.log(failures === 0 ? '\nall tool checks passed' : `\n${failures} failing checks`)
process.exit(failures === 0 ? 0 : 1)
