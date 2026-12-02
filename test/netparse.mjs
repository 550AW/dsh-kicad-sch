/** Tiny reader for KiCad `.net` (netlist export) files used by the tests. */

import { parseSexpr } from '../lib/sexpr.js'

/**
 * @param {string} text netlist contents
 * @returns {Array<{ name: string, nodes: Array<{ ref: string, pin: string }> }>}
 */
export function parseNetlistFile(text) {
  const roots = parseSexpr(text)
  const root = roots.find((node) => Array.isArray(node) && node[0] === 'export')
  if (!root) throw new Error('not a netlist: no (export ...) root')
  const netsNode = root.find((node) => Array.isArray(node) && node[0] === 'nets')
  if (!netsNode) return []
  const nets = []
  for (const netNode of netsNode.slice(1)) {
    if (!Array.isArray(netNode) || netNode[0] !== 'net') continue
    const nameNode = netNode.find((node) => Array.isArray(node) && node[0] === 'name')
    const nodes = []
    for (const node of netNode.slice(1)) {
      if (!Array.isArray(node) || node[0] !== 'node') continue
      const ref = node.find((value) => Array.isArray(value) && value[0] === 'ref')
      const pin = node.find((value) => Array.isArray(value) && value[0] === 'pin')
      nodes.push({ ref: ref ? String(ref[1]) : '', pin: pin ? String(pin[1]) : '' })
    }
    // KiCad escapes '/' in net names as '{slash}'; compare against the real name.
    const rawName = nameNode ? String(nameName(nameNode)) : ''
    nets.push({ name: rawName.replace(/\{slash\}/g, '/'), nodes })
  }
  return nets
}

function nameName(node) {
  return node[1] ?? ''
}
