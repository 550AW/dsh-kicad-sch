/** Bus connectivity helpers shared by the page reader and the design merger. */

import { DisjointSet, pointOnSegment } from './geometry.js'

/**
 * Group bus segments into subgraphs. Buses join buses at coincident endpoints
 * and at junction dots; wire-to-bus contact never joins anything.
 * @param {Array<{x1:number,y1:number,x2:number,y2:number}>} segments
 * @param {Array<{x:number,y:number}>} junctions
 */
export function busSubgraphs(segments, junctions = []) {
  const forest = new DisjointSet(segments.length)
  const endsAt = new Map()
  const key = (x, y) => `${Math.round(x * 1000)},${Math.round(y * 1000)}`
  segments.forEach((segment, index) => {
    for (const [x, y] of [[segment.x1, segment.y1], [segment.x2, segment.y2]]) {
      const mapKey = key(x, y)
      const previous = endsAt.get(mapKey)
      if (previous === undefined) endsAt.set(mapKey, index)
      else forest.union(index, previous)
      for (const junction of junctions) {
        if (Math.abs(junction.x - x) < 0.002 && Math.abs(junction.y - y) < 0.002) {
          const junctionKey = `j:${mapKey}`
          const other = endsAt.get(junctionKey)
          if (other === undefined) endsAt.set(junctionKey, index)
          else forest.union(index, other)
        }
      }
    }
  })
  // A junction in the middle of two bus segments joins them too.
  for (const junction of junctions) {
    const touching = []
    segments.forEach((segment, index) => {
      if (pointOnSegment(junction.x, junction.y, segment.x1, segment.y1, segment.x2, segment.y2)) touching.push(index)
    })
    for (let index = 1; index < touching.length; index += 1) forest.union(touching[0], touching[index])
  }

  const groups = new Map()
  segments.forEach((segment, index) => {
    const root = forest.find(index)
    const list = groups.get(root)
    if (list) list.push(segment)
    else groups.set(root, [segment])
  })
  return [...groups.values()].map((group, id) => ({ id, segments: group }))
}

/** True when the point lies on any segment of the subgraph. */
export function busTouchesPoint(bus, x, y) {
  return bus.segments.some((segment) => pointOnSegment(x, y, segment.x1, segment.y1, segment.x2, segment.y2))
}
