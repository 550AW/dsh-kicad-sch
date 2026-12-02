/**
 * altium2kicad driver: where Perl and the converter scripts live, plus the
 * copy-run-collect sequence the upstream scripts need.
 *
 * The upstream scripts must run with the Altium files in the current
 * directory, `unpack.pl` first and `convertschema.pl` second. This helper
 * copies the requested files into a scratch directory, runs both steps with the
 * bundled Perl, and reports the produced KiCad files.
 */

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
export function convertAltium({ inputPath, outDir, perlPath, converterDir, pcb = false, timeoutMs = 240000 }) {
  const input = resolve(inputPath)
  if (!existsSync(input)) throw new Error(`input not found: ${inputPath}`)
  const stats = statSync(input)
  if (stats.isDirectory()) throw new Error('point altium_to_kicad at a .SchDoc / .PcbDoc file, not a directory')
  if (/\.(schlib|pcblib)$/i.test(input)) {
    throw new Error(`${basename(input)} is an Altium library, not a design file; altium_to_kicad converts .SchDoc and .PcbDoc`)
  }
  if (!/\.(schdoc|pcbdoc)$/i.test(input)) {
    throw new Error(`expected an Altium .SchDoc or .PcbDoc file, got ${basename(input)}`)
  }
  const perl = resolvePerl(perlPath)
  const scripts = resolveConverter(converterDir)

  const workDir = resolve(outDir ?? join(dirname(input), `${basename(input).replace(/\.[^.]+$/, '')}_kicad`))
  ensureDirectory(workDir)
  copyInto(input, workDir)
  // A PCB conversion needs nothing else; a schematic conversion may reference
  // sibling sheets, which live in the same folder.
  if (basename(input).toLowerCase().endsWith('.schdoc')) {
    try {
      for (const name of readdirSync(dirname(input))) {
        if (/\.(schdoc|schlib)$/i.test(name) && name.toLowerCase() !== basename(input).toLowerCase()) {
          copyInto(join(dirname(input), name), workDir)
        }
      }
    } catch {
      // Sibling sheets are optional.
    }
  }

  const steps = []
  const unpack = runScript(perl, join(scripts, 'unpack.pl'), workDir, timeoutMs)
  steps.push(describeStep('unpack.pl', unpack))

  const convertSchema = runScript(perl, join(scripts, 'convertschema.pl'), workDir, timeoutMs)
  steps.push(describeStep('convertschema.pl', convertSchema))

  let convertPcb
  if (pcb) {
    convertPcb = runScript(perl, join(scripts, 'convertpcb.pl'), workDir, timeoutMs)
    steps.push(describeStep('convertpcb.pl', convertPcb))
  }

  const schematics = listFiles(workDir, /\.sch$/i)
  const stem = basename(input).replace(/\.[^.]+$/, '').toLowerCase()
  // Multi-sheet designs produce one file per sheet; prefer the sheet named
  // after the requested file, else the biggest one.
  const primary = [...schematics].sort((a, b) => {
    const matchA = basename(a).toLowerCase().startsWith(stem) ? 0 : 1
    const matchB = basename(b).toLowerCase().startsWith(stem) ? 0 : 1
    if (matchA !== matchB) return matchA - matchB
    try {
      return statSync(b).size - statSync(a).size
    } catch {
      return 0
    }
  })[0]
  const pcbs = listFiles(workDir, /\.kicad_pcb$/i)
  const libraries = listFiles(workDir, /\.lib$/i)
  const logs = listFiles(workDir, /\.log$/i)
  const warnings = logs.flatMap((logPath) => summarizeLog(logPath))

  const failed = [unpack, convertSchema, convertPcb].filter((step) => step && step.status !== 0)
  return {
    input,
    workDir,
    perl,
    converterDir: scripts,
    steps,
    schematics,
    primary,
    libraries,
    pcbs,
    logs,
    warnings,
    ok: failed.length === 0 && schematics.length > 0,
    failedSteps: failed.map((step) => step.name),
  }
}

function runScript(perl, script, cwd, timeoutMs) {
  if (!existsSync(script)) return { name: basename(script), status: 1, stderr: `missing script: ${script}`, stdout: '' }
  const result = spawnSync(perl, [script], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  })
  // spawnSync reports a missing interpreter only in `error`; keep the message so
  // "FAILED unpack.pl" also says why it failed.
  const spawnError = result.error ? `spawn failed: ${result.error.message}` : ''
  return {
    name: basename(script),
    status: result.status ?? (result.error ? 1 : 0),
    stdout: tail(result.stdout, 2000),
    stderr: tail([result.stderr, spawnError].filter(Boolean).join('\n'), 4000),
    signal: result.signal ?? undefined,
  }
}

function describeStep(name, step) {
  return {
    name,
    status: step.status,
    ok: step.status === 0,
    output: step.stdout || undefined,
    error: step.stderr || undefined,
  }
}

/** Collect the first warning and error lines of a converter log. */
function summarizeLog(logPath) {
  try {
    const text = readFileSync(logPath, 'utf8')
    const lines = text.split(/\r?\n/)
    const interesting = lines.filter((line) => /\b(error|warning|unsupported|not supported)\b/i.test(line))
    const unique = [...new Set(interesting.map((line) => line.trim()))]
    return unique.slice(0, 60).map((line) => `${basename(logPath)}: ${line}`)
  } catch {
    return []
  }
}

function listFiles(directory, pattern) {
  try {
    return readdirSync(directory)
      .filter((name) => pattern.test(name))
      .map((name) => join(directory, name))
  } catch {
    return []
  }
}

function copyInto(source, directory) {
  const target = join(directory, basename(source))
  if (resolve(source) === resolve(target)) return
  copyFileSync(source, target)
}

function ensureDirectory(directory) {
  mkdirSync(directory, { recursive: true })
}

/**
 * Resolve the Perl interpreter: explicit config, then the bundled copy, then
 * anything already on PATH.
 */
export function resolvePerl(configured) {
  const candidates = []
  if (configured) candidates.push(configured)
  if (process.env.DSH_PERL) candidates.push(process.env.DSH_PERL)
  candidates.push(join(bundleRoot(), 'tools', 'perl', 'perl', 'bin', 'perl.exe'))
  candidates.push(join(bundleRoot(), 'tools', 'perl', 'bin', 'perl.exe'))
  candidates.push('perl')
  for (const candidate of candidates) {
    if (candidate === 'perl' || existsSync(candidate)) return candidate
  }
  throw new Error('Perl not found: set the plugin config perlPath or install the bundled tools/perl')
}

/** Resolve the folder that holds unpack.pl / convertschema.pl. */
export function resolveConverter(configured) {
  const candidates = []
  if (configured) candidates.push(configured)
  if (process.env.DSH_ALTIUM2KICAD) candidates.push(process.env.DSH_ALTIUM2KICAD)
  candidates.push(join(bundleRoot(), 'tools', 'altium2kicad'))
  for (const candidate of candidates) {
    if (candidate && existsSync(join(candidate, 'convertschema.pl'))) return candidate
  }
  throw new Error('altium2kicad scripts not found: expected convertschema.pl in the plugin tools folder')
}

function bundleRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..')
}

function tail(text, limit) {
  if (!text) return ''
  const trimmed = String(text).trim()
  if (trimmed.length <= limit) return trimmed
  return `...${trimmed.slice(trimmed.length - limit)}`
}