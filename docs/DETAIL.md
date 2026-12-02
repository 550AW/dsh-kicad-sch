# KiCad schematic reader

Part of the [`dsh-kicad-sch`](https://github.com/550AW/dsh-kicad-sch)
repository · version 1.3.1.

Reads KiCad schematics — modern `.kicad_sch` and legacy `.sch` — and rebuilds
their connectivity from geometry, following the sheet hierarchy by default, so an
agent can list parts, trace nets, and spot dangling pins without KiCad being
installed. Altium `.SchDoc` drawings are converted to KiCad first with the
bundled `altium2kicad` scripts.

## Tools

### `kicad_sch_read`

Reads a schematic. `pages` chooses `design` (default: follow sub-sheets and merge
the whole design) or `root` (only the given file). `view` chooses what comes
back:

| `view` | Result |
| --- | --- |
| `summary` (default) | header, counts, every component with its pins, every net with its members, a `pages (N)` section for a multi-page design, and a problem list |
| `components` | one line per component with footprint and pin → net |
| `nets` | full netlist: every net, every pin, pin function and electrical type |
| `net` | one net (or every net whose name contains `net`), with pin details |
| `component` | one component by `ref`, with fields, position, and each pin's net |
| `json` | a JSON dump of the model: header fields, stats, components with pins, nets, labels, sub-sheets, and problems; wire and junction geometry is not included |

`limit` caps items per section. In the default mode a pin that touches the
middle of a wire without a junction dot stays unconnected and is reported under
`object-on-wire-span`, because KiCad itself asks for a junction dot there.
`lenient` joins such pins instead; the warning then disappears.

### `kicad_sch_render`

Writes an SVG next to the schematic (or to `out`): wires, junctions,
no-connects, symbol bodies taken from the library graphics, pin stubs, labels,
and sub-sheet boxes. `sheet` selects one page of a hierarchical design by path
(e.g. `/Sub2`), page name, or leaf filename; on a single-sheet file it can be
omitted. A `sheet` that does not match any page is an error that lists the
available pages (`no page "…" in this design (pages: …)`) instead of silently
drawing the first page. `width` sets the drawing width in pixels (320–8000,
default 1600). Handy to check a converted Altium drawing visually.

### `kicad_sch_export`

Writes a KiCad-compatible netlist and a CSV bill of materials from the loaded
schematic or design. The `.net` file is a valid, balanced s-expression; 1.3.1
fixed the extra `)` per node that made earlier exports unreadable. `out_dir`
defaults to the schematic folder; the files are `{name}.net` and
`{name}_bom.csv`. `netlist: false` or `bom: false` skips one of them, and
`pages` matches `kicad_sch_read` (`design` default, `root`).

### `altium_to_kicad`

Converts an Altium `.SchDoc` with `unpack.pl` + `convertschema.pl`, shows the
conversion steps and notes, and prints the same summary report as
`kicad_sch_read`; the converted schematic is parsed as a design, so converted
sub-sheets are followed. A failed step reports its cause — e.g.
`FAILED unpack.pl: spawn failed: spawnSync perl ENOENT` when Perl is not on
`PATH`. `parse: false` skips that report, and `lenient` selects
the same relaxed connectivity rule as `kicad_sch_read`. `pcb: true` also runs
`convertpcb.pl`; the automatic copy covers only the input and sibling
`.SchDoc`/`.SchLib` files, so a `.PcbDoc` must already be in the work directory
to be converted. Output lands in `{folder}/{name}_kicad` unless `out_dir` says
otherwise.

## Multi-sheet designs

By default `kicad_sch_read` and `kicad_sch_export` load the whole hierarchy from
the given root file:

- local labels are named `/{sheet path}/{label}`; hierarchical labels also get
  the page path;
- global labels and power nets join by name across pages;
- a child hierarchical label joins the parent net of the sheet pin with the
  same name;
- references and multi-unit placements are resolved per sheet instance from
  `(instances ...)`, or from the root `(symbol_instances ...)` block in older
  files;
- KiCad 7/8 local-label promotion is reproduced for files older than the 2024
  schematic version, with a `promoted-local-labels` problem.

`pages: "root"` keeps the old single-file behaviour. Missing child files and
sheet cycles are reported as problems instead of aborting the whole load.

## Buses

Bus member expansion covers `A[3..0]` / `A[0..3]`, `{a b c}`, `top{a_xyz}`, and
`bus_alias` entries; members join within a page and across pages. Member pairing
follows KiCad: vector members match by ascending index, group members by local
name with KiCad's flat-index fallback, a net bridging two buses takes the last
bus's member name, and a global label or global power pin renames the member it
lands on. A single vector expands at most 4096 members; a larger range (e.g.
`A[0..1000000000]`) is treated as plain label text instead of being expanded.
`node test/bus-check.mjs` checks 16 bus netlists exported by KiCad.

## How connectivity is decided

Items that share a connection point land in one net: wire ends, pins, junction
dots, labels, no-connect markers, and sub-sheet pins. Labels attach anywhere
along a wire; pins attach at a wire end or at a junction dot. Power symbols and
hidden power-input pins create global nets named after the symbol value or the
pin name. Unnamed nets are called `Net-(REF-PadN)`, single-pin nets
`unconnected-(REF-Pin-PadN)`.

The `summary` report ends with `problems`; typical entries are duplicate
references, missing footprints, unconnected pins, nets carrying conflicting
labels, labelled nets that reach only one pin, dangling wires, pins or power
symbols on a wire without a junction dot, and promoted KiCad 7/8 local labels
(`promoted-local-labels`). Each entry has a severity and a code.

## Formats and files it needs

- `.kicad_sch`: self-contained; symbol geometry comes from the file's
  `lib_symbols` block. Child sheet files are resolved from the paths stored in
  the root file.
- `.sch`: needs a `.lib` symbol library in the same folder; the project
  `{name}-cache.lib` is preferred. Without one, components are still listed but
  pins stay unknown and the report says so.

## Limits

- Auto-generated net names keep the `-PadN` form; KiCad can use the pin name or
  unit letter instead (explicit and bus-derived names are exact).
- `.SchLib` and `.PcbLib` files are rejected: only `.SchDoc` and `.PcbDoc`
  design files are converted.
- `altium2kicad` conversion quality is upstream's; conversion notes are shown.
- Very large sheets are capped by `limit`; use `view: "json"` with a bigger
  `limit` when a larger component/net dump is needed (wire geometry is still
  omitted).
- A hierarchy is capped at 200 sheet instances and 24 levels; cycles and missing
  child files are reported as problems.
- A single bus vector expands at most 4096 members (`A[0..N]` beyond that is
  plain label text), and a wire contributes at most 4096 connection buckets;
  pathological coordinates fall back to a bounding-box filter instead of
  stalling the tool.

## Verification

`node test/suite.mjs` replays 24 KiCad QA netlist cases through the whole-design
loader and currently matches 24 of 24 (24/24). `node test/bus-check.mjs` compares
16 synthetic bus cases with netlists exported by KiCad 9.0.9 and matches 16/16.
`node test/run.mjs` covers five single-file QA cases and passes 10/10 checks.
`node test/export-check.mjs` checks netlist/BOM shape and parses the exported
netlist. `node test/regression.mjs` covers the 1.3.1 fixes (12/12).
`node test/design-check.mjs <root.kicad_sch>` compares one hierarchical design
against `qa-suite` netlists and `node test/legacy-check.mjs <legacy.sch>` checks
a legacy `.sch` fixture. The bundled `vias.SchDoc` sample from `altium2kicad`
exercises the full Altium → KiCad → parse path in `test/toolcheck.mjs`, which
needs Perl (its two Altium checks fail with an explicit error without Perl; the
other suites do not need it). Generated directories such as `test/out/` and
`test/fixtures/out/` are created at runtime and are not tracked.
