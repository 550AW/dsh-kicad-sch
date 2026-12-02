/**
 * Geometry helpers: symbol transforms, union-find, segment tests.
 *
 * KiCad symbol coordinates use a Y-up library space while the sheet is Y-down.
 * The orientation matrix is composed exactly as `SCH_SYMBOL::SetOrientation`
 * does: `transform = mirror * rotation * default`, where `default` is the Y flip
 * `[[1,0],[0,-1]]`. Applied to library coordinates that gives:
 *
 *   no mirror   x' =  c*x - s*y    y' = -s*x - c*y
 *   mirror x    x' =  c*x - s*y    y' =  s*x + c*y
 *   mirror y    x' = -c*x + s*y    y' = -s*x - c*y
 *
 * with `c = cos(angle)`, `s = sin(angle)`. The sheet position is then added.
 */

const EXACT = {
  0: [1, 0],
  90: [0, 1],
  180: [-1, 0],
  270: [0, -1],
}

/**
 * Build a 2x2 transform for one placed symbol.
 * @param {number} angle rotation in degrees, counter-clockwise on the sheet
 * @param {'x'|'y'|undefined|null} mirror
 * @returns {{x1:number,y1:number,x2:number,y2:number}} matrix where x' = x1*x + y1*y
 */
export function symbolTransform(angle, mirror) {
  const normalized = ((Math.round(Number(angle) || 0) % 360) + 360) % 360
  const pair = EXACT[normalized]
  const c = pair ? pair[0] : Math.cos(normalized * Math.PI / 180)
  const s = pair ? pair[1] : Math.sin(normalized * Math.PI / 180)

  if (mirror === 'x') return { x1: c, y1: -s, x2: s, y2: c }
  if (mirror === 'y') return { x1: -c, y1: s, x2: -s, y2: -c }
  return { x1: c, y1: -s, x2: -s, y2: -c }
}

/** Apply a transform to library coordinates. */
export function applyTransform(transform, x, y) {
  return {
    x: transform.x1 * x + transform.y1 * y,
    y: transform.x2 * x + transform.y2 * y,
  }
}

/** Transform a library point and place it at the symbol position, in sheet mm. */
export function placePoint(transform, origin, x, y) {
  const local = applyTransform(transform, x, y)
  return { x: origin.x + local.x, y: origin.y + local.y }
}

/** Union-find over small integer ids. */
export class DisjointSet {
  constructor(size) {
    this.parent = new Int32Array(size)
    this.rank = new Uint8Array(size)
    this.count = size
    for (let i = 0; i < size; i += 1) this.parent[i] = i
  }

  find(value) {
    let root = value
    while (this.parent[root] !== root) root = this.parent[root]
    let cursor = value
    while (this.parent[cursor] !== root) {
      const next = this.parent[cursor]
      this.parent[cursor] = root
      cursor = next
    }
    return root
  }

  union(a, b) {
    const rootA = this.find(a)
    const rootB = this.find(b)
    if (rootA === rootB) return false
    if (this.rank[rootA] < this.rank[rootB]) {
      this.parent[rootA] = rootB
    } else if (this.rank[rootA] > this.rank[rootB]) {
      this.parent[rootB] = rootA
    } else {
      this.parent[rootB] = rootA
      this.rank[rootA] += 1
    }
    this.count -= 1
    return true
  }
}

/** Point on a segment (endpoints included) within `tolerance` millimetres. */
export function pointOnSegment(px, py, x1, y1, x2, y2, tolerance = 0.002) {
  const dx = x2 - x1
  const dy = y2 - y1
  const lengthSq = dx * dx + dy * dy
  if (lengthSq < 1e-12) return Math.hypot(px - x1, py - y1) <= tolerance
  let t = ((px - x1) * dx + (py - y1) * dy) / lengthSq
  if (t < 0) t = 0
  else if (t > 1) t = 1
  const cx = x1 + t * dx
  const cy = y1 + t * dy
  return Math.hypot(px - cx, py - cy) <= tolerance
}

/** Round to a grid key used for coordinate bucketing (0.1 um resolution). */
export function pointKey(x, y, scale = 10000) {
  return `${Math.round(x * scale)},${Math.round(y * scale)}`
}

/** Bucket index for a coordinate. */
export function cellKey(x, y, size) {
  return `${Math.floor(x / size)},${Math.floor(y / size)}`
}
