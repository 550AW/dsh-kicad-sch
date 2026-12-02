/**
 * KiCad schematic reader ??a Host plugin that parses KiCad `.kicad_sch` and
 * legacy `.sch` files, recomputes their connectivity, and converts Altium
 * `.SchDoc` files through the bundled altium2kicad scripts first.
 *
 * The parser itself lives in `lib/`; this module only adapts it to DSH tools.
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { convertAltium } from './lib/altium.js'
import { loadSchematic } from './lib/entry.js'
import { loadDesign } from './lib/hierarchy.js'
import { toKicadNetlist, toBomCsv } from './lib/export.js'
import {
  renderComponent,
  renderComponents,
  renderJson,
  renderNet,
  renderNets,
  renderSummary,
} from './lib/report.js'
import { renderSvg } from './lib/svg.js'

/**
 * Third-party bundles cannot rely on the bare `@deepseek-ai/*` specifier
 * resolving from the profile directory, so fall back to the harness install
 * itself. The install is located by walking up from every plausible anchor.
 */
function findHostScope() {
  const anchors = []
  const seen = new Set()
  const push = (candidate) => {
    if (!candidate || seen.has(candidate)) return
    seen.add(candidate)
    anchors.push(candidate)
  }
  push(process.env.DSH_INSTALL_DIR)
  if (typeof process.resourcesPath === 'string') push(path.join(process.resourcesPath, 'app.asar', 'dsh'))
  const executableDir = path.dirname(process.execPath)
  push(path.join(executableDir, 'resources', 'app.asar', 'dsh'))
  push(executableDir)
  push(process.cwd())
  for (const anchor of anchors) {
    let dir = anchor
    for (let step = 0; step < 8; step += 1) {
      const scope = path.join(dir, 'node_modules', '@deepseek-ai')
      if (existsSync(path.join(scope, 'dsh-tools'))) return scope
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return undefined
}

const HOST_SCOPE = findHostScope()

async function loadHostPackage(name, entryFile) {
  const specifier = `@deepseek-ai/${name}`
  try {
    return await import(specifier)
  } catch (error) {
    if (!HOST_SCOPE) throw error
    return await import(pathToFileURL(path.join(HOST_SCOPE, name, entryFile)).href)
  }
}

const toolsPackage = await loadHostPackage('dsh-tools', 'lib/index.js')
const { defineTool } = toolsPackage

export const name = 'kicad-sch'

export const inject = ['tools']

export function apply(ctx) {
  const definitions = [
    defineTool({
      name: 'kicad_sch_read',
      description: 'Read a KiCad schematic (.kicad_sch, or a legacy .sch such as the files altium2kicad writes) and report its components, nets, labels, and problems. Connectivity is recomputed from wire geometry, so KiCad does not have to be installed; legacy files need their .lib next to them.',
      parameters: {
        path: {
          type: 'string',
          required: true,
          description: 'Schematic file to read. Relative paths resolve against the session working directory.',
        },
        view: {
          type: 'string',
          enum: ['summary', 'components', 'nets', 'net', 'component', 'json'],
          description: '"summary" is a compact overview, "nets" lists every net with its pins, "net" and "component" need the net / ref parameters, and "json" returns the whole model.',
        },
        net: {
          type: 'string',
          description: 'With view "net": a net name or any part of one, case-insensitive.',
        },
        ref: {
          type: 'string',
          description: 'With view "component": a reference designator such as R12; a unique fragment also matches.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum items per section, 1 to 2000. Defaults to 80 for the summary and 200 for the net list.',
        },
        pages: {
          type: 'string',
          enum: ['design', 'root'],
          description: '"design" (default) follows sub-sheets and merges the whole design; "root" reads only the given file.',
        },
        lenient: {
          type: 'boolean',
          description: 'Also join pins and power symbols that touch the middle of a wire. KiCad itself needs a junction dot there, so use this for converted files whose junctions were lost; the report then lists every such merge.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            format: { type: 'string', required: true },
            components: { type: 'integer', required: true },
            nets: { type: 'integer', required: true },
            text: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const filePath = await resolvePath(ctx, exec, args?.path)
        const mode = args?.lenient === true ? 'lenient' : 'kicad'
        const model = args?.pages === 'root'
          ? loadSchematic(filePath, { mode })
          : loadDesign(filePath, { mode })
        const view = args?.view ?? 'summary'
        const limit = args?.limit
        let text
        if (view === 'components') text = renderComponents(model, { limit })
        else if (view === 'nets') text = renderNets(model, { limit: limit ?? 200 })
        else if (view === 'net') text = renderNet(model, args?.net ?? '', { limit })
        else if (view === 'component') text = renderComponent(model, args?.ref ?? '', { limit })
        else if (view === 'json') text = renderJson(model, { limit })
        else text = renderSummary(model, { limit })
        return {
          path: model.file ?? filePath,
          format: model.format,
          components: model.stats.components,
          nets: model.stats.nets,
          text,
        }
      },
    }),

    defineTool({
      name: 'kicad_sch_render',
      description: 'Draw a parsed KiCad schematic as an SVG file: wires, junctions, symbol bodies, pins, labels, and sub-sheet boxes. Useful to eyeball a converted Altium drawing without opening KiCad.',
      parameters: {
        path: {
          type: 'string',
          required: true,
          description: 'Schematic file to draw. Relative paths resolve against the session working directory.',
        },
        out: {
          type: 'string',
          description: 'SVG file to write; defaults to the schematic path with an .svg extension.',
        },
        sheet: {
          type: 'string',
          description: 'With a hierarchical design: page path (e.g. /Sub2) or page name to draw; defaults to the root page.',
        },
        width: {
          type: 'integer',
          description: 'Drawing width in pixels, 320 to 8000; defaults to 1600.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            source: { type: 'string', required: true },
            out: { type: 'string', required: true },
            bytes: { type: 'integer', required: true },
            components: { type: 'integer', required: true },
            nets: { type: 'integer', required: true },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `wrote ${value.out} (${value.bytes} bytes) from ${value.source}: ${value.components} components, ${value.nets} nets`,
        }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const filePath = await resolvePath(ctx, exec, args?.path)
        const design = loadDesign(filePath)
        const requestedSheet = typeof args?.sheet === 'string' ? args.sheet.trim() : ''
        const page = requestedSheet
          ? (design.sheets ?? []).find((entry) => entry.path === requestedSheet
            || entry.name === requestedSheet
            || path.basename(entry.model?.file ?? '') === requestedSheet)
          : undefined
        if (requestedSheet && !page) {
          const known = (design.sheets ?? []).map((entry) => entry.path).join(', ')
          throw new Error(`no page "${requestedSheet}" in this design${known ? ` (pages: ${known})` : ''}`)
        }
        const model = page?.model ?? (design.multiSheet && design.sheets?.length ? design.sheets[0].model : design)
        const svg = renderSvg(model, { width: args?.width })
        const outPath = args?.out
          ? await resolvePath(ctx, exec, args.out)
          : filePath.replace(/\.[^.]+$/, '') + '.svg'
        mkdirSync(path.dirname(outPath), { recursive: true })
        writeFileSync(outPath, svg, 'utf8')
        return {
          source: model.file ?? filePath,
          out: outPath,
          bytes: Buffer.byteLength(svg, 'utf8'),
          components: model.stats.components,
          nets: model.stats.nets,
        }
      },
    }),

    defineTool({
      name: 'altium_to_kicad',
      description: 'Convert an Altium .SchDoc (and optionally .PcbDoc) to KiCad with the bundled altium2kicad scripts, then parse the resulting schematic. Returns the produced file paths plus the same component and net report as kicad_sch_read.',
      parameters: {
        path: {
          type: 'string',
          required: true,
          description: 'Altium .SchDoc file to convert. Relative paths resolve against the session working directory.',
        },
        out_dir: {
          type: 'string',
          description: 'Directory for the converted files; defaults to "<input folder>/<input name>_kicad".',
        },
        pcb: {
          type: 'boolean',
          description: 'Also run convertpcb.pl for a sibling .PcbDoc and write a .kicad_pcb.',
        },
        parse: {
          type: 'boolean',
          description: 'Parse the converted schematic and include the report. Defaults to true.',
        },
        lenient: {
          type: 'boolean',
          description: 'Use the lenient connectivity rule for the follow-up report; see kicad_sch_read.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            input: { type: 'string', required: true },
            workDir: { type: 'string', required: true },
            schematics: { type: 'array', required: true, items: { type: 'string' } },
            libraries: { type: 'array', required: true, items: { type: 'string' } },
            pcbs: { type: 'array', required: true, items: { type: 'string' } },
            ok: { type: 'boolean', required: true },
            text: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const inputPath = await resolvePath(ctx, exec, args?.path)
        const outDir = args?.out_dir ? await resolvePath(ctx, exec, args.out_dir) : undefined
        const result = convertAltium({ inputPath, outDir, pcb: args?.pcb === true })
        const lines = []
        lines.push(`altium2kicad: ${result.ok ? 'converted' : 'conversion needs attention'}`)
        lines.push(`input: ${result.input}`)
        lines.push(`work dir: ${result.workDir}`)
        for (const step of result.steps) {
          lines.push(`  ${step.ok ? 'ok' : 'FAILED'} ${step.name}${step.ok ? '' : `: ${step.error ?? 'no output'}`}`)
        }
        if (result.schematics.length > 0) lines.push(`KiCad schematic: ${result.schematics.join(', ')}`)
        else lines.push('KiCad schematic: none produced')
        if (result.libraries.length > 0) lines.push(`symbol cache: ${result.libraries.join(', ')}`)
        if (result.pcbs.length > 0) lines.push(`KiCad PCB: ${result.pcbs.join(', ')}`)
        if (result.warnings.length > 0) {
          lines.push(`converter notes (${result.warnings.length}):`)
          for (const warning of result.warnings.slice(0, 20)) lines.push(`  ${warning}`)
          if (result.warnings.length > 20) lines.push(`  ... ${result.warnings.length - 20} more`)
        }
        if (args?.parse !== false && result.primary) {
          try {
            const model = loadDesign(result.primary, {
              mode: args?.lenient === true ? 'lenient' : 'kicad',
            })
            lines.push('')
            lines.push(renderSummary(model, { limit: 120 }))
          } catch (error) {
            lines.push('')
            lines.push(`could not parse the converted schematic: ${error.message}`)
          }
        }
        return {
          input: result.input,
          workDir: result.workDir,
          schematics: result.schematics,
          libraries: result.libraries,
          pcbs: result.pcbs,
          ok: result.ok,
          text: lines.join('\n'),
        }
      },
    }),

    defineTool({
      name: 'kicad_sch_export',
      description: 'Write a KiCad-compatible .net netlist and a CSV bill of materials from a parsed schematic or whole hierarchical design. The netlist lists every pin-to-net node and can be read by KiCad netlist importers and third-party tools.',
      parameters: {
        path: {
          type: 'string',
          required: true,
          description: 'Schematic file to export. Relative paths resolve against the session working directory.',
        },
        out_dir: {
          type: 'string',
          description: 'Directory for the generated files; defaults to the schematic folder.',
        },
        netlist: {
          type: 'boolean',
          description: 'Write <name>.net (KiCad netlist format). Defaults to true.',
        },
        bom: {
          type: 'boolean',
          description: 'Write <name>_bom.csv (CSV bill of materials). Defaults to true.',
        },
        pages: {
          type: 'string',
          enum: ['design', 'root'],
          description: 'Same as kicad_sch_read: whole design (default) or the single root file.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            source: { type: 'string', required: true },
            files: { type: 'array', required: true, items: { type: 'string' } },
            nets: { type: 'integer', required: true },
            components: { type: 'integer', required: true },
            text: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const filePath = await resolvePath(ctx, exec, args?.path)
        const mode = args?.lenient === true ? 'lenient' : 'kicad'
        const model = args?.pages === 'root' ? loadSchematic(filePath, { mode }) : loadDesign(filePath, { mode })
        const baseName = String(model.file ?? filePath).replace(/\\/g, '/').split('/').pop().replace(/\.[^.]+$/, '')
        const directory = args?.out_dir
          ? await resolvePath(ctx, exec, args.out_dir)
          : path.dirname(model.file ?? filePath)
        mkdirSync(directory, { recursive: true })
        const files = []
        if (args?.netlist !== false) {
          const netlistPath = path.join(directory, baseName + '.net')
          writeFileSync(netlistPath, toKicadNetlist(model, { source: model.file ?? filePath }), 'utf8')
          files.push(netlistPath)
        }
        if (args?.bom !== false) {
          const bomPath = path.join(directory, baseName + '_bom.csv')
          writeFileSync(bomPath, toBomCsv(model), 'utf8')
          files.push(bomPath)
        }
        const lines = ['exported:']
        for (const file of files) lines.push('  ' + file)
        lines.push('nets: ' + model.nets.length + ', components: ' + model.components.filter((c) => !c.power).length)
        return {
          source: model.file ?? filePath,
          files,
          nets: model.nets.length,
          components: model.components.filter((component) => !component.power).length,
          text: lines.join('\n'),
        }
      },
    }),
  ]

  ctx.effect(() => {
    const disposers = definitions.map((definition) => ctx.tools.register(definition))
    return () => {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch {
          // Disposing an already-removed tool is harmless.
        }
      }
    }
  })
}

/** Resolve a tool argument against the calling session's working directory. */
async function resolvePath(ctx, exec, value) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('a path is required')
  if (path.isAbsolute(value)) return value
  let base = process.cwd()
  const workingDirectory = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
  if (workingDirectory && exec?.agent) {
    try {
      base = await workingDirectory.ensure(exec.agent, exec.signal)
    } catch {
      base = process.cwd()
    }
  }
  return path.resolve(base, value)
}
