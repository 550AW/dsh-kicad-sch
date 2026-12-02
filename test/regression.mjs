/**
 * Regression checks for the fixes made while auditing failure paths:
 *   1. exported `.net` files are balanced s-expressions again,
 *   2. absurd bus vectors are rejected instead of allocated,
 *   3. pathological wire coordinates cannot hang `buildNets`,
 *   4. failed Altium converter steps carry a reason.
 * node test/regression.mjs
 */

import { mkdirSync } from 'node:fs'
import { parseSexpr } from '../lib/sexpr.js'
import { toKicadNetlist } from '../lib/export.js'
import { parseBusText } from '../lib/bus.js'
import { buildNets, nameNet } from '../lib/connect.js'
import { convertAltium } from '../lib/altium.js'
import { loadSchematic } from '../lib/entry.js'

let failures = 0
function check(name, condition, detail) {
  if (condition) console.log(`ok   ${name}`)
  else {
    failures += 1
    console.log(`FAIL ${name}${detail ? `\n     ${detail}` : ''}`)
  }
}

mkdirSync('test/out', { recursive: true })

// ---- 1. netlist is a balanced, parseable s-expression -------------------
const model = loadSchematic('test/fixtures/kicad-qa/jumpers.kicad_sch')
const netlist = toKicadNetlist(model, { source: model.file })
let parsed
try {
  parsed = parseSexpr(netlist)[0]
} catch (error) {
  parsed = undefined
  console.log(`     netlist parse error: ${error.message}`)
}
check('netlist parses as balanced s-expression', Array.isArray(parsed) && parsed[0] === 'export')
const netsForm = Array.isArray(parsed) ? parsed.find((item) => Array.isArray(item) && item[0] === 'nets') : undefined
const netForms = netsForm ? netsForm.filter((item) => Array.isArray(item) && item[0] === 'net') : []
check('netlist has one form per exported net', netForms.length === model.nets.length,
  `forms=${netForms.length} model=${model.nets.length}`)
const nodeCount = netForms.reduce((sum, netForm) => sum + netForm.filter((item) => Array.isArray(item) && item[0] === 'node').length, 0)
const expectedNodes = model.nets.reduce((sum, net) => sum + (net.nodes?.length ?? 0), 0)
check('netlist nodes match model nodes', nodeCount === expectedNodes, `nodes=${nodeCount} model=${expectedNodes}`)
check('netlist escapes quotes and backslashes', (() => {
  const weird = {
    file: 'weird.kicad_sch',
    titleBlock: {},
    components: [],
    nets: [{ name: 'A"B\\C', nodes: [{ ref: 'R1', pin: '1' }] }],
  }
  try {
    const text = toKicadNetlist(weird)
    const form = parseSexpr(text)[0]
    const nets = form.find((item) => Array.isArray(item) && item[0] === 'nets')
    const net = nets.find((item) => Array.isArray(item) && item[0] === 'net')
    const name = net.find((item) => Array.isArray(item) && item[0] === 'name')
    return name?.[1] === 'A"B\\C'
  } catch {
    return false
  }
})())

// ---- 2. absurd bus vectors are refused, normal ones still expand --------
const huge = parseBusText('A[0..1000000000]')
check('huge bus vector is refused', huge === null, JSON.stringify(huge)?.slice(0, 120))
const normal = parseBusText('A[0..3]')
check('normal bus vector still expands', normal?.members?.map((member) => member.full).join(',') === 'A0,A1,A2,A3', JSON.stringify(normal))
const padded = parseBusText('DATA[00..02]')
check('padded bus vector keeps its width', padded?.members?.map((member) => member.full).join(',') === 'DATA00,DATA01,DATA02', JSON.stringify(padded))

// ---- 3. pathological coordinates cannot hang buildNets ------------------
function build(wires) {
  return buildNets({
    wires,
    sites: [
      { kind: 'pin', x: 0, y: 0, ref: 'J1', pin: '1', number: '1' },
      { kind: 'local', x: 10, y: 0, name: 'SIG', span: 'any' },
      { kind: 'pin', x: 10, y: 0, ref: 'J2', pin: '1', number: '1' },
    ],
  })
}
const startedHuge = Date.now()
let hugeNets
let hugeError
try {
  hugeNets = build([
    { x1: 1e12, y1: 1e12, x2: 1e12 + 10, y2: 1e12, kind: 'wire' },
    { x1: 0, y1: 0, x2: 10, y2: 0, kind: 'wire' },
  ])
} catch (error) {
  hugeError = error.message
}
const hugeElapsed = Date.now() - startedHuge
check('huge wire span does not hang buildNets', hugeError === undefined && hugeElapsed < 2000,
  `error=${hugeError ?? 'none'} elapsed=${hugeElapsed}ms`)
check('normal wire still builds its net', hugeNets?.nets?.some((net) => nameNet(net).name === '/SIG'),
  JSON.stringify(hugeNets?.nets?.map((net) => nameNet(net).name)))

const startedNonFinite = Date.now()
let nonFiniteNets
try {
  nonFiniteNets = build([{ x1: 0, y1: 0, x2: Number.POSITIVE_INFINITY, y2: 0, kind: 'wire' }])
} catch (error) {
  nonFiniteNets = { error: error.message }
}
check('infinite wire coordinates do not hang buildNets', Date.now() - startedNonFinite < 2000 && !nonFiniteNets.error,
  JSON.stringify(nonFiniteNets)?.slice(0, 160))

// ---- 4. failed Altium steps carry a reason ------------------------------
const conversion = convertAltium({
  inputPath: 'test/fixtures/altium/vias.SchDoc',
  outDir: 'test/out/convert-missing-perl',
  timeoutMs: 60000,
})
const failed = conversion.steps.filter((step) => !step.ok)
check('failed converter step has a non-empty reason', failed.length > 0 && failed.every((step) => typeof step.error === 'string' && step.error.length > 0),
  JSON.stringify(failed.map((step) => [step.name, step.error])))
check('missing perl is named in the failure', failed.some((step) => /spawn failed|ENOENT|perl/i.test(step.error ?? '')),
  JSON.stringify(failed.map((step) => step.error)))

console.log(`\n${failures === 0 ? 'all regression checks passed' : `${failures} failing checks`}`)
process.exitCode = failures === 0 ? 0 : 1
