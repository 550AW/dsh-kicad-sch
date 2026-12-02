# Independent correctness review — KiCad schematic reader

Reviewer: subagent `reviewer`. Snapshot 2026-11-24 11:50 (+08:00); `lib/` is edited
concurrently (findings re-verified at 11:47–11:50 against the then-current files), so
`file:line` is snapshot-only — `hierarchy.js` was rewritten twice during the review.
KiCad reference: `kicad/code/kicad` `master`, fetched 2026-11-24; every claim cites file,
function, line. Empirical checks: `parseKiCadSch`/`loadDesign` runs + `qa-suite` netlists.

## P0 — wrong netlist

1. **Buses and bus entries are invisible to connectivity**; a pin reached only through a bus
   stays on its own net. Ours: `lib/connect.js:53` keeps only `kind === 'wire'`, while
   `lib/kicad-sch.js:183-184,572-579` tag bus lines `bus` and bus entries `entry`; both are
   dropped. KiCad: bus lines/entries are first-class connections (`connection_graph.cpp:1526-1534`
   assigns `CONNECTION_TYPE::BUS`; `:1688-1733` links bus entries) and bus members are separate
   nets (`connectivity/conn_bus.cpp` bus-schema expansion). Evidence: `qa-suite/bus_connection`
   netlist has `{J1.1,J2.1}`; we emit `J1.1`/`J2.1` as separate single-pin nets (3 missing pairs,
   6 extra nets). Fix: a bus/entry connectivity pass with member expansion, or at minimum report
   pins that touch only a bus instead of emitting a bogus single-pin net (README:64 documents
   the limit, but the result still claims to be a netlist).
2. **Per-instance references are not applied, so a symbol loses its reference.** On
   `qa-suite/test_hier_no_connect`, KiCad's netlist has `U5.1`/`U5.2`
   (`unconnected-(U5-PIN1-Pad1)`); our design model still has two `U4` instances and no `U5`
   (re-verified 11:47, after the reference-override rewrite). The data is present:
   the root symbol's `component.instances` contains
   `{"path":"/a68fb8f1-…","reference":"U5"}` next to the `/a68fb8f1-…/701adb8c-…` → `U4`
   entry, and `model.uuid` is set, yet the page reports `U4`. Ours:
   `lib/kicad-sch.js:507-511` seeds the reference from the stored property;
   `lib/hierarchy.js` `overridesFor`/`pickInstanceEntry` (approx. `:472-540`, the file is being
   rewritten) is the pass that should replace it. KiCad: the `(instances … (path …))` entry for
   the current sheet path is authoritative (`SCH_SYMBOL::GetRef( aPath )`, `sch_symbol.cpp`).
   Fix: instrument `overridesFor` with this fixture — the override has no effect for the root
   instance, so either the exact-key comparison or the `kicadPath` handed to it is wrong.

## P1 — wrong names or data

3. **`Net-(REF-PadN)` ignores pin names.** KiCad renders `Net-(REF-PinName)` whenever the
   driving pin's name differs from its number. Ours: `lib/connect.js:253`,
   `lib/hierarchy.js:563`. KiCad: `connectivity/conn_pin_name.cpp:27-65` `RenderPinNetName`
   (branches `:49-58`). Evidence: master QA netlist `Net-(U1-COM)`; our run on the same file
   gives `Net-(U1-Pad7)` for the VSS/COM pair (pins 7+9). Fix: use
   `referenceWithUnit + "-" + escape(pin.name)` when the name is non-empty and `!= number`.
4. **The pin that names the net is chosen differently.** KiCad demotes candidates containing
   `-Pad`, then takes the alphabetically smallest (`connection_graph.cpp:191-202,261-269`,
   used by `ResolveDrivers` `:330-346`); ours takes lowest reference then pin number
   (`lib/connect.js:232-241`, `lib/hierarchy.js` `autoNetName`). Effect: `Net-(R1-Pad2)` where
   KiCad prints `Net-(U1-COM)`. Fix: rank by rendered name with the `-Pad` demotion.
5. **A no-connect marker does not force the `unconnected-` prefix.** KiCad names a 2-pin
   subgraph carrying an NC marker `unconnected-(…)`; we name it `Net-(…)`. Ours:
   `lib/connect.js:244-252` — `net.markers` is built (`:176-185`) but never consulted.
   KiCad: `connection_graph.cpp:488` (`forceNoConnect = m_no_connect != nullptr`) and
   `:1887-1903` (NC marker becomes `m_no_connect`), `sch_pin.cpp:1686-1706`.
   `qa-suite/test_hier_no_connect.net` has `unconnected-(U5-PIN1-Pad1)` with two nodes; our
   `buildNets` on those sites returns `Net-(U5-Pad1)`. Fix: pass `net.markers.length > 0`
   into the auto-name path.
6. **Net names are not escaped.** KiCad runs every driver through `EscapeString(…, CTX_NETNAME)`,
   which rewrites `/` as `{slash}` (`common/string_utils.cpp:264-280`;
   `connection_graph.cpp:500,513`). Ours concatenates raw text (`lib/connect.js:201-213,253`).
   Evidence: `qa-suite/video` label `/PCWR` → KiCad `/{slash}PCWR`, ours `//PCWR`; pin `N/C`
   → `Net-(U10-N{slash}C)`. Fix: one `escapeNetName()` applied to every emitted name.
7. **`-Pad` suffix and reference form.** KiCad appends `-Pad` to the named form only when the
   pin is unconnected or its name is duplicated, never when name == number
   (`conn_pin_name.cpp:49,54-57,59-62`); we always append it (`lib/connect.js:244-246`).
   KiCad uses `referenceWithUnit` (`:52`, `sch_pin.cpp:1746-1748`) and a `<ref>-%08x-PadN` hash
   for unannotated refs (`:33-47`); we emit the bare ref and `Net-(R?-Pad1)`.

## P2 — robustness, cosmetic, documentation

8. **Tolerance 200× coarser than KiCad.** We join points within 0.002 mm (`geometry.js:93`,
   `connect.js:102,256`); KiCad compares exact internal units (`VECTOR2I` keys,
   `connection_graph.cpp:1551-1552`), so round-tripped files merge what KiCad keeps apart.
   Fix: snap both sides to 1 nm.
9. **Two coincidence rules in one pass.** `close()` uses 0.002 mm while site merging uses
   rounded 1e-4 mm keys (`connect.js:138`): two pins 0.0009 mm apart connect to a wire but not
   to each other. Fix: one canonical point key.
10. **`lenient` never reports the merges it makes.** `connect.js:131-135` compares `covering`
    with `touching`, identical when `attachAll` is true; verified: a pin mid-wire joins and
    `midWireAttachments` is `[]`, contradicting README:41-42 and DETAIL.md:25-26.
11. **`no_connect` pins still connect.** `kicad-sch.js:146-150` emits ordinary pin sites, so an
    NC pin on a wire endpoint joins the net; KiCad makes NC pins non-propagating
    (`sch_pin.cpp:1853-1856`, gated at `connection_graph.cpp:1710-1715`).
12. **Legacy `.lib` hidden-pin flag.** `legacy.js:560` tests `tokens[12].startsWith('N')`;
    KiCad scans every character of the attribute token
    (`kicad_legacy/sch_io_kicad_legacy_lib_cache.cpp:1296-1310`). KiCad's writer puts `N` first,
    so only foreign writers break. Fix: `.includes('N')`.
13. **Legacy `.lib` body-style and `~` name.** `legacy.js:558` `Number(tokens[10]) || 1` loses
    "all body styles" 0 (KiCad keeps it, `…lib_cache.cpp:1226-1235`), and `legacy.js:462` keeps
    a leading `~` that KiCad strips (`…lib_cache.cpp:390-402`), so those symbols never resolve.
14. **Legacy `.lib` circle layout is off by one.** `legacy.js:528,532` read `unit` from the
    `convert` field and `fill` from a non-existent 9th token; the line is
    `C cx cy radius unit convert width fill` (`…lib_cache.cpp:928-960`). Drawing-only.
15. **`altium.js:194`** — `` `??{trimmed.slice(...)}` `` lacks `$`, so long converter stderr is
    replaced by that literal text instead of the tail.
16. **`pinsForUnit` fallback** (`kicad-sch.js:460-464`) adds all unit-0 pins when the selected
    unit has none (KiCad shows none); **quadratic wire lookup** (`connect.js:83`
    `found.includes`); **malformed legacy fields** become NaN silently (`legacy.js:352-355`)
    and `parseSexpr` gives no offset for an unclosed `(` (`sexpr.js:68`). BOM is handled.

## Checked against KiCad and matching

* **Transforms (area 1) are right for all 8 orientations.** `SetOrientation` composes
  `new = temp * m` (`sch_symbol.cpp:3726-3876`, multiply `:3868-3874`); `(at)` loads a fixed
  matrix and `(mirror)` applies `SYM_MIRROR_X/Y` afterwards (`…sexpr_parser.cpp:3687-3714`);
  lib coords are Y-negated at parse (`parseXY(true)`, header `:203-208`, pin `:2105`);
  `TRANSFORM()` is identity (`libs/kimath/include/transform.h:52-57`). Expected sheet matrices
  (file coords), 0/90/180/270°: `[[1,0],[0,-1]]`, `[[0,-1],[-1,0]]`, `[[-1,0],[0,1]]`,
  `[[0,1],[1,0]]`; +mirror x: `[[1,0],[0,1]]`, `[[0,-1],[1,0]]`, `[[-1,0],[0,-1]]`,
  `[[0,1],[-1,0]]`; +mirror y: `[[-1,0],[0,-1]]`, `[[0,1],[-1,0]]`, `[[1,0],[0,1]]`,
  `[[0,-1],[1,0]]`. `geometry.js:29-38` reproduces all eight (3 pins × 8 orientations);
  only deviation: KiCad rejects non-90° multiples (`parser.cpp:3696`), we accept any.
* **Connection rules (area 2).** Wires expose only their endpoints (`sch_line.cpp:811-814`) and
  items connect only where points coincide (`connection_graph.cpp:1551-1552,1681-1715`): our
  endpoint rule matches; junctions pull in mid-span wires (`:1612-1623`), as our `junction`
  sites do; coincident pins are unioned in both. A wire ending on another wire's interior does
  not connect in either without a junction (`connect.js:113-120`); KiCad raises ERC at
  `:4764-4800`, we report only pins/power symbols (`model.js:102-111`).
* **Labels mid-wire are allowed.** KiCad's QA netlist for a label strictly inside one wire is
  named after it (`qa-suite/bus_junctions`: `D0` at 133.35 inside `128.27→137.16` → `/D0`), so
  our `span:'any'` (`kicad-sch.js:224`) matches. The path that stitches this
  (`connection_graph.cpp:1587-1610`) adds wires only when ≥2 lines overlap, so the single-line
  case's mechanism is **unverified**; the behaviour is verified by netlist.
* **Priorities now match** `connection_graph.h:72-83` (global 7 > global power 6 > local power
  5 > local label 4 > hier label 3 > sheet pin 2 > pin 1): `connect.js:34-42,209-217`.
* **Legacy layouts (area 4).** `P`, `U unit convert ts`, `F id "text" H/V x y size flags
  justify`, the unit line and 4-number matrix, `$Sheet` `S x y w h` / `F2 "name" shape side x y
  size` match `kicad_legacy/sch_io_kicad_legacy.cpp:550-629,1433-1467`. Its `y1`/`y2` negation
  (`:1451,1461`) cancels against the lib pin Y negation (`…lib_cache.cpp:1158`), so applying
  the file matrix to file coords (`legacy.js:591-595`) is equivalent. `X` order, `DEF` power
  flag (last token `P`), `ALIAS`, unit/convert filtering, mils→mm (0.0254) match.
* **BOM/UTF-8**: `\uFEFF` stripped (`sexpr.js:15`); the legacy header regex is unanchored.

## Not verified / out of scope

* Hierarchical net renaming (`/S0.BOOT.SCL` vs our `/First Subsheet/Sub2/SCL` in
  `qa-suite/hierarchy_aliases`): KiCad's hierarchical pass was not traced far enough to call our
  output wrong beyond P0-1. `jumper_pin_groups` / `duplicate_pin_numbers_are_jumpers` library
  semantics not traced (fixture passes).
