/**
 * Plain-SVG plot of a parsed schematic: wires, junctions, no-connects, symbol
 * bodies, pins, labels, and sub-sheet boxes. No external renderer is needed, so
 * the drawing works for legacy files as well as for modern ones.
 */

import { placePoint, symbolTransform } from './geometry.js'

const STYLE = {
  background: '#fdfdf8',
  wire: '#1f7a1f',
  bus: '#1f4fb0',
  junction: '#1f7a1f',
  pin: '#8a5a00',
  bodyStroke: '#7a1f1f',
  bodyFill: '#ffe9a8',
  label: '#111111',
  global: '#a00000',
  hierarchical: '#5a1fa0',
  sheet: '#333333',
  text: '#444444',
}

/**
 * @param {object} model schematic model
 * @param {{ width?: number, margin?: number }} [options]
 * @returns {string} standalone SVG document
 */
export function renderSvg(model, options = {}) {
  const width = clampNumber(options.width, 1600, 320, 8000)
  const margin = clampNumber(options.margin, 40, 4, 400)
  const geometry = collectGeometry(model)
  const bounds = geometry.bounds ?? { minX: 0, minY: 0, maxX: 100, maxY: 60 }
  const spanX = Math.max(bounds.maxX - bounds.minX, 10)
  const spanY = Math.max(bounds.maxY - bounds.minY, 10)
  const scale = (width - margin * 2) / spanX
  const height = Math.round(spanY * scale + margin * 2)

  const parts = []
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`)
  parts.push(`<rect width="100%" height="100%" fill="${STYLE.background}"/>`)
  parts.push(`<g transform="translate(${margin - bounds.minX * scale},${margin - bounds.minY * scale}) scale(${scale})" fill="none" stroke-linecap="round" stroke-linejoin="round">`)

  // Wires and buses.
  for (const wire of model.wires ?? []) {
    const stroke = wire.kind === 'bus' || wire.kind === 'entry' ? STYLE.bus : STYLE.wire
    const widthMm = (wire.kind === 'bus' ? 0.5 : 0.25) / 1
    parts.push(`<line x1="${round(wire.x1)}" y1="${round(wire.y1)}" x2="${round(wire.x2)}" y2="${round(wire.y2)}" stroke="${stroke}" stroke-width="${widthMm}"/>`)
  }

  // Symbol bodies and pins.
  for (const component of model.components ?? []) {
    const transform = component.transform ?? symbolTransform(component.at.angle, component.mirror)
    const origin = component.at
    for (const primitive of collectGraphics(component)) {
      parts.push(graphicMarkup(primitive, transform, origin))
    }
    for (const pin of component.pins ?? []) {
      const body = pin.body ?? pin.at
      parts.push(`<circle cx="${round(pin.at.x)}" cy="${round(pin.at.y)}" r="0.45" fill="${STYLE.pin}" stroke="none"/>`)
      parts.push(`<line x1="${round(pin.at.x)}" y1="${round(pin.at.y)}" x2="${round(body.x)}" y2="${round(body.y)}" stroke="${STYLE.pin}" stroke-width="0.2"/>`)
    }
    // Field texts use the stored field positions when the file has them.
    const refField = component.fieldPositions?.Reference
    const valueField = component.fieldPositions?.Value
    const refAt = refField && !refField.hidden ? refField : { x: origin.x, y: origin.y - 1.2 }
    parts.push(`<text x="${round(refAt.x)}" y="${round(refAt.y)}" font-family="monospace" font-size="1.6" fill="${STYLE.bodyStroke}" stroke="none">${escapeXml(component.ref)}</text>`)
    if (component.value) {
      const valueAt = valueField && !valueField.hidden ? valueField : { x: origin.x, y: origin.y + 2.6 }
      parts.push(`<text x="${round(valueAt.x)}" y="${round(valueAt.y)}" font-family="monospace" font-size="1.4" fill="${STYLE.text}" stroke="none">${escapeXml(component.value)}</text>`)
    }
  }

  // Junctions, no-connects, labels, sheets.
  for (const junction of model.junctions ?? []) {
    parts.push(`<circle cx="${round(junction.x)}" cy="${round(junction.y)}" r="0.7" fill="${STYLE.junction}" stroke="none"/>`)
  }
  for (const marker of model.noConnects ?? []) {
    parts.push(`<path d="M ${round(marker.x - 0.9)} ${round(marker.y - 0.9)} L ${round(marker.x + 0.9)} ${round(marker.y + 0.9)} M ${round(marker.x - 0.9)} ${round(marker.y + 0.9)} L ${round(marker.x + 0.9)} ${round(marker.y - 0.9)}" stroke="${STYLE.bus}" stroke-width="0.25"/>`)
  }
  for (const label of model.labels ?? []) {
    if (!label.name) continue
    const color = label.kind === 'global' ? STYLE.global : label.kind === 'hierarchical' ? STYLE.hierarchical : STYLE.label
    parts.push(`<text x="${round(label.at.x)}" y="${round(label.at.y - 0.6)}" font-family="monospace" font-size="1.5" fill="${color}" stroke="none">${escapeXml(label.name)}</text>`)
  }
  for (const sheet of model.subSheets ?? []) {
    parts.push(`<rect x="${round(sheet.at.x)}" y="${round(sheet.at.y)}" width="${round(sheet.size.w)}" height="${round(sheet.size.h)}" stroke="${STYLE.sheet}" stroke-width="0.25" fill="#ffffff"/>`)
    parts.push(`<text x="${round(sheet.at.x + 0.8)}" y="${round(sheet.at.y - 0.8)}" font-family="monospace" font-size="1.6" fill="${STYLE.sheet}" stroke="none">${escapeXml(sheet.name)}</text>`)
    for (const pin of sheet.pins) {
      parts.push(`<text x="${round(pin.at.x + 0.6)}" y="${round(pin.at.y)}" font-family="monospace" font-size="1.3" fill="${STYLE.text}" stroke="none">${escapeXml(pin.name)}</text>`)
    }
  }

  parts.push('</g>')
  const stats = model.stats ?? {}
  parts.push(`<text x="${margin}" y="${height - 10}" font-family="monospace" font-size="12" fill="#666666">${escapeXml(caption(model, stats))}</text>`)
  parts.push('</svg>')
  return parts.join('\n')
}

function caption(model, stats) {
  const name = model.file ? String(model.file).replace(/\\/g, '/').split('/').pop() : '(unnamed)'
  return `${name} 繚 ${stats.components ?? 0} components 繚 ${stats.nets ?? 0} nets 繚 ${stats.wires ?? 0} wires`
}

/**
 * Two passes over the model: one to find bounds, one to emit markup. Keeping
 * the bounds pass separate avoids a viewBox that clips long power rails.
 */
function collectGeometry(model) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  const grow = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  for (const wire of model.wires ?? []) {
    grow(wire.x1, wire.y1)
    grow(wire.x2, wire.y2)
  }
  for (const component of model.components ?? []) {
    const transform = component.transform ?? symbolTransform(component.at.angle, component.mirror)
    for (const pin of component.pins ?? []) {
      grow(pin.at.x, pin.at.y)
      const body = pin.body ?? pin.at
      grow(body.x, body.y)
    }
    for (const primitive of collectGraphics(component)) {
      for (const point of graphicPoints(primitive)) {
        const placed = placePoint(transform, component.at, point.x, point.y)
        grow(placed.x, placed.y)
      }
    }
    for (const field of Object.values(component.fieldPositions ?? {})) {
      if (field && !field.hidden) grow(field.x, field.y)
    }
  }
  for (const label of model.labels ?? []) grow(label.at.x, label.at.y + 2)
  for (const sheet of model.subSheets ?? []) {
    grow(sheet.at.x, sheet.at.y)
    grow(sheet.at.x + sheet.size.w, sheet.at.y + sheet.size.h)
  }
  if (!Number.isFinite(minX)) return { bounds: undefined }
  return { bounds: { minX, minY, maxX, maxY } }
}

function collectGraphics(component) {
  const graphics = component.graphics ?? []
  const unit = component.unit ?? 1
  return graphics.filter((primitive) => !primitive.unit || primitive.unit === unit)
}



function graphicPoints(primitive) {
  switch (primitive.type) {
    case 'rect':
      return [
        { x: primitive.x1, y: primitive.y1 },
        { x: primitive.x2, y: primitive.y2 },
      ]
    case 'circle':
      return [
        { x: primitive.cx - primitive.r, y: primitive.cy - primitive.r },
        { x: primitive.cx + primitive.r, y: primitive.cy + primitive.r },
      ]
    case 'polyline':
      return primitive.points ?? []
    default:
      return []
  }
}

function graphicMarkup(primitive, transform, origin) {
  const stroke = STYLE.bodyStroke
  const fill = primitive.fill ? STYLE.bodyFill : 'none'
  if (primitive.type === 'rect') {
    const a = placePoint(transform, origin, primitive.x1, primitive.y1)
    const b = placePoint(transform, origin, primitive.x2, primitive.y2)
    const x = Math.min(a.x, b.x)
    const y = Math.min(a.y, b.y)
    return `<rect x="${round(x)}" y="${round(y)}" width="${round(Math.abs(b.x - a.x))}" height="${round(Math.abs(b.y - a.y))}" stroke="${stroke}" stroke-width="0.2" fill="${fill}"/>`
  }
  if (primitive.type === 'circle') {
    const center = placePoint(transform, origin, primitive.cx, primitive.cy)
    return `<circle cx="${round(center.x)}" cy="${round(center.y)}" r="${round(primitive.r)}" stroke="${stroke}" stroke-width="0.2" fill="${fill}"/>`
  }
  if (primitive.type === 'polyline') {
    const points = (primitive.points ?? []).map((point) => {
      const placed = placePoint(transform, origin, point.x, point.y)
      return `${round(placed.x)},${round(placed.y)}`
    })
    if (points.length < 2) return ''
    return `<polyline points="${points.join(' ')}" stroke="${stroke}" stroke-width="0.2" fill="${fill}"/>`
  }
  return ''
}

function round(value) {
  return Math.round(Number(value) * 1000) / 1000
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(Math.max(number, min), max)
}

function escapeXml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
