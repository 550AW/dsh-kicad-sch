# Changelog

## 1.3.1 — 2026-12-03

Version `1.3.0` → `1.3.1`. An adversarial audit of all four tools found and
fixed six defects; every fix has a regression check in `test/regression.mjs`.

- **HIGH** — `lib/export.js`: each exported `.net` node carried one extra `)`,
  so every netlist with connected nodes was an unparsable s-expression. The
  exporter now writes balanced output and `test/regression.mjs` parses it.
- **HIGH-UX** — `lib/altium.js`: a failed `spawnSync` discarded `result.error`,
  so a missing Perl printed only `FAILED unpack.pl` with no cause. Steps now
  report `spawn failed: spawnSync perl ENOENT`; the output truncation marker
  that printed a literal template fragment was fixed too.
- **MEDIUM** — `lib/connect.js`: wire-bucket iteration had no bound, so huge or
  infinite coordinates could stall the tools. Each wire now contributes at most
  4096 buckets and pathological wires fall back to a bounding-box filter.
- **MEDIUM** — `lib/bus.js`: bus-vector expansion had no bound
  (`A[0..1000000000]` allocated a billion members). A single vector now expands
  at most 4096 members; anything larger is treated as plain label text.
- **MEDIUM** — `index.js`: `kicad_sch_render` silently drew the first page when
  `sheet` did not match. It now throws
  `no page "…" in this design (pages: …)`, lists the available pages, and also
  matches the leaf filename; an omitted or empty `sheet` still means the root
  page.
- **LOW** — `index.js`: the Altium failure separator was a literal `??`; it is
  now `FAILED <step>: <reason>`.

## 1.3.0

- Buses now reproduce KiCad's member naming and vector-index pairing, verified
  against netlists exported by KiCad 9.0.9:
  - `lib/bus.js` is a strict port of KiCad's bus parser: nested vectors inside
    group buses (`MEMORY{A[0..3] RW}`), empty `{}`, leading-zero bounds, legal
    suffix characters, and aliases expanded exactly once.
  - Members match by their full name on a page; a bare local label no longer
    reaches a prefixed group member.
  - Global labels and global power pins rename the bus member they land on to
    the driver's pathless name (`A0` rather than `/A0`).
  - A net bridging several buses takes the last bus's member name.
  - Group-bus members fall back to KiCad's flat index when local names differ.
- New `test/bus-check.mjs` and `test/fixtures/bus-suite/`: 16 synthetic bus
  cases whose expected netlists were exported by KiCad itself (16/16 match).
- Existing checks unchanged: `test/run.mjs` 10/10, `test/suite.mjs` 24/24.

## 1.2.0

- Four tools: `kicad_sch_read` (with `pages: design|root`), `kicad_sch_render`
  (`sheet`), `kicad_sch_export` (KiCad `.net` + CSV BOM), `altium_to_kicad`.
- Multi-sheet designs: page loading, cross-page global/power merging,
  sheet-pin ↔ hierarchical-label joining, page-scoped label names, per-instance
  references and multi-unit placements, KiCad 7/8 label promotion.
- Buses: member expansion (`A[3..0]`, `{x y z}`, `top{a_xyz}`, `bus_alias`),
  same-page and cross-page member grouping; final naming still partial.
- Matched KiCad QA netlists improved from 10/24 to 18/24; single-file suite 10/10.
- `package.json` saved without BOM; render defaults to the root page.

## 1.0.0

- Initial release: `.kicad_sch` and legacy `.sch`/`.lib` parsing, connectivity
  from geometry, SVG plot, Altium conversion with bundled Perl.