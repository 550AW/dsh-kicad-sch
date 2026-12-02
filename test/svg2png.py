"""Rasterise the plugin's own SVG subset so the drawing can be inspected as PNG.

Only the elements the schematic renderer emits are handled: line, rect, circle,
polyline, path with M/L commands, and text, inside one translate+scale group.
"""

import re
import sys

from PIL import Image, ImageDraw, ImageFont

SVG_WIDTH = re.compile(r'<svg[^>]*width="([\d.]+)"[^>]*height="([\d.]+)"')
GROUP = re.compile(r'<g transform="translate\(([-\d.]+),([-\d.]+)\) scale\(([-\d.]+)\)"')
ATTR = re.compile(r'([a-zA-Z0-9-]+)="([^"]*)"')
ELEMENT = re.compile(r'<(line|rect|circle|polyline|path|text)\b([^>]*)>')


def parse_attrs(text):
    return {key: value for key, value in ATTR.findall(text)}


def num(value, default=0.0):
    try:
        return float(value)
    except (TypeError, ValueError):
        return default





def main(source, target):
    text = open(source, 'r', encoding='utf-8').read()
    size = SVG_WIDTH.search(text)
    if not size:
        raise SystemExit('not a sized SVG')
    width, height = int(float(size.group(1))), int(float(size.group(2)))
    group = GROUP.search(text)
    tx, ty, scale = (num(group.group(1)), num(group.group(2)), num(group.group(3), 1.0)) if group else (0.0, 0.0, 1.0)

    def point(x, y):
        return (tx + x * scale, ty + y * scale)

    image = Image.new('RGB', (width, height), (253, 253, 248))
    draw = ImageDraw.Draw(image)
    font_path = 'C:/Windows/Fonts/consola.ttf'
    try:
        base_font = ImageFont.truetype(font_path, 12)
    except OSError:
        base_font = ImageFont.load_default()

    for element in ELEMENT.finditer(text):
        tag, raw = element.group(1), element.group(2)
        body = ''
        if tag == 'text':
            end = text.find('</text>', element.end())
            if end > 0:
                body = text[element.end():end]
        attrs = parse_attrs(raw)
        color = attrs.get('stroke') or attrs.get('fill') or '#000000'
        if color == 'none':
            color = None
        if tag == 'line':
            draw.line([point(num(attrs.get('x1')), num(attrs.get('y1'))),
                       point(num(attrs.get('x2')), num(attrs.get('y2')))],
                      fill=color or '#000000', width=max(1, int(num(attrs.get('stroke-width'), 0.25) * scale)))
        elif tag == 'rect':
            x, y = point(num(attrs.get('x')), num(attrs.get('y')))
            draw.rectangle([x, y, x + num(attrs.get('width')) * scale, y + num(attrs.get('height')) * scale],
                           outline=color, fill=None if attrs.get('fill', 'none') == 'none' else attrs.get('fill'))
        elif tag == 'circle':
            cx, cy = point(num(attrs.get('cx')), num(attrs.get('cy')))
            radius = max(1.0, num(attrs.get('r'), 1.0) * scale)
            draw.ellipse([cx - radius, cy - radius, cx + radius, cy + radius],
                         outline=color, fill=None if attrs.get('fill', 'none') == 'none' else attrs.get('fill'))
        elif tag == 'polyline':
            raw_points = [num(value) for value in attrs.get('points', '').replace(',', ' ').split()]
            points = [point(raw_points[index], raw_points[index + 1]) for index in range(0, len(raw_points) - 1, 2)]
            if len(points) >= 2:
                draw.line(points, fill=color or '#000000', width=max(1, int(num(attrs.get('stroke-width'), 0.2) * scale)))
        elif tag == 'path':
            # Only "M x y L x y" pairs, as emitted for no-connect crosses.
            values = [num(value) for value in re.findall(r'[-\d.]+', attrs.get('d', ''))]
            for index in range(0, len(values) - 3, 4):
                draw.line([point(values[index], values[index + 1]), point(values[index + 2], values[index + 3])],
                          fill=color or '#000000', width=max(1, int(num(attrs.get('stroke-width'), 0.25) * scale)))
        elif tag == 'text':
            content = re.sub(r'&amp;', '&', body.strip())
            if not content:
                continue
            x, y = point(num(attrs.get('x')), num(attrs.get('y')))
            pixel_size = max(7, int(num(attrs.get('font-size'), 1.5) * scale))
            try:
                font = ImageFont.truetype(font_path, pixel_size)
            except OSError:
                font = base_font
            anchor = attrs.get('text-anchor', 'start')
            if anchor == 'middle':
                draw.text((x, y), content, fill=attrs.get('fill', '#000000'), font=font, anchor='ms')
            else:
                draw.text((x, y), content, fill=attrs.get('fill', '#000000'), font=font)

    image.save(target)
    print(f'{target} ({width}x{height})')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
