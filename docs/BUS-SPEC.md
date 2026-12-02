# KiCad bus connectivity — spec for the JavaScript reader

Target: KiCad 6–9 `.kicad_sch` bus members. Ground truth = KiCad `master`, cross-checked against
`test/fixtures/kicad-qa/bus_connection/` (netlist from KiCad 7.0.5) and `test/fixtures/kicad-qa/prefix_bus_alias/` (5.99).
Citations are `file:function()`. Where code and fixture disagree, **the fixture wins** (noted inline).

## 0. Connection record

`SCH_CONNECTION` (`eeschema/sch_connection.h`), one per item per sheet path: `type` (`NET`|`BUS` vector|`BUS_GROUP`),
`name` (raw text), `prefix`, `localName`, `localPrefix`, `busPrefix`, `suffix`, `sheetPath`, `members[]`, `vectorIndex`,
`driverId`; `Name(true)` = `prefix+name+suffix`, `Name()` = sheet path + that (`sch_connection.cpp:SCH_CONNECTION::recacheName()`).
Names are escaped, only `/`→`{slash}` (`common/string_utils.cpp:EscapeString`, CTX_NETNAME).

## 1. Label syntax → member list

`NET_SETTINGS::ParseBusVector` then `::ParseBusGroup` (`common/project/net_settings.cpp`), driven by
`sch_connection.cpp:SCH_CONNECTION::ConfigureFromLabel()`.

| label text | type | members (local names) |
|---|---|---|
| `A[3..0]`, `A[0..3]` | vector | `A0 A1 A2 A3` — bounds swapped, order is **always ascending** |
| `NAME[1..8]` | vector | `NAME1 … NAME8` (no separator; `D[08..10]`→`D08 D09 D10`, zero-pad kept) |
| `D[3..3]`, `D[3]`, `D[0-7]`, `D[A..B]`, `A0..A7` | **NET, not a bus** | none — the name is the literal text (e.g. net `D[A..B]`) |
| `{x y z}`, `{x,y,z}` | group, no prefix | `x y z` |
| `top{a_xyz}` (alias `a_xyz`=`x y z`) | group | `top.x top.y top.z` |
| `test{b_x}` (alias `b_x`=`x`) | group | `test.x` |
| `MEMORY{A[15..0] RW}` | group | `MEMORY.A15 … MEMORY.A0`, `MEMORY.RW` |
| `{}`, `{A{B C}}` | **NET** (parse fails) | — |

- Group member = `prefix + "." + localName`: exactly one `.`, only when the group is named. Vector member =
  `prefix + digits + suffix`, **no** separator, so `MEMORY{A[15..0]}` → `MEMORY.A15` (one dot total).
- Vector: digits only, `..` mandatory, `begin != end`, optional trailing `P N + -`. `~{}`/`_{}`/`^{}` are formatting, not
  group braces; a `{` not preceded by `_^~` opens/closes a group.
- Group separators: space or `,`; `\ ` escaped space; `"…"` quotes allow spaces; empty members dropped.
- Alias `(bus_alias "a_xyz" (members "x" "y" "z"))`: per screen, looked up design-wide (`parser:parseBusAlias()`,
  `connection_graph.cpp:CONNECTION_GRAPH::GetBusAlias()`). Members are verbatim and expand **only** when the alias name
  appears *inside* a group member list — a bare label `a_xyz` is a plain net. Alias members may be vectors (recursion).
- Legacy/unaccepted: alphabetic ranges, `[n-m]`, single index, `A0..A7`. KiCad ≤5 had only vector buses; group buses and
  `bus_alias` are KiCad 6+ syntax. Parsing is identical in 7.0 / 8.0 / 9.0 / master (diffed).

## 2. Bus entries — decoration only

`bus_entry (at X Y) (size DX DY)` = segment `(X,Y)`→`(X+DX,Y+DY)` (`parser:parseBusEntry()`,
`sch_bus_entry.cpp:SCH_BUS_ENTRY_BASE::GetConnectionPoints()`). Its graph type is **NET**
(`connection_graph.cpp:updateGenericItemConnectivity()`); a *bus-bus* entry is typed BUS.

- It never joins the bus: `sch_bus_entry.cpp:SCH_BUS_WIRE_ENTRY::ConnectionPropagatesTo()` is false for bus lines, bus
  junctions, bus labels and other bus-wire entries. `m_connected_bus_item` is read only by ERC and the UI.
- So the member is chosen **by name, not geometry**: the net touching the entry takes its driver name (label text, else
  pin-derived) and becomes a bus child iff it equals a member's `Name(true)` on the same sheet
  (`connection_graph.cpp:processSubGraphs()`). Entry order along the bus is irrelevant; a wire labelled `A3` joins
  `A[0..7]` with **no** entry; an unlabelled wire through an entry binds nothing → ERC “graphically connected to bus …
  but is not a member of that bus”. Two entries at one bus point are legal and do not join each other; each wire's label
  decides its member.
- `a.kicad_sch`: bus `{a_xyz}` at y=44.45, entries at x=96.52/100.33/109.22 reaching wire ends (93.98,46.99)/(97.79,46.99)/
  (106.68,46.99); the nets are named by local labels `x`/`y`/`z` (`CONNECTION_SUBGRAPH::driverName()`) and those names
  match members `x`/`y`/`z` → three bus children, later renamed `top.*`.

## 3. Hierarchy

- Link rule: **text equality** of parent sheet pin and child `hierarchical_label`
  (`connection_graph.cpp:CONNECTION_GRAPH::propagateToNeighbors()`→`visit()`). `{a_xyz}`↔`{a_xyz}`,
  `test{a_xyz}`↔`test{a_xyz}`; a prefix mismatch breaks the link. Each side parses its own text, so both agree on members.
- Member pairing after a rename: group bus → by `LocalName()` (unprefixed member); vector bus → by `VectorIndex()`
  (0-based position in ascending expansion), group flat-index fallback (`CONNECTION_GRAPH::matchBusMember()`).
  Hence `test{b_yz}` (`test.y`,`test.z`) pairs with `{b_yz}` (`y`,`z`).
- Prefix ownership is not structural: the **winning driver** supplies name+prefix+sheet. Winner = highest
  `GetDriverPriority` (`connection_graph.cpp:CONNECTION_SUBGRAPH::GetDriverPriority()`: NONE 0 < PIN 1 < SHEET_PIN 2 <
  HIER_LABEL 3 < LOCAL_LABEL 4 < LOCAL_POWER_PIN 5 < GLOBAL_POWER_PIN 6 < GLOBAL 7), then shortest sheet path, then
  alphabetically smallest full name (`propagateToNeighbors()` best-driver block). Its connection is `Clone()`d into every
  visited subgraph **and its members** (`sch_connection.cpp:SCH_CONNECTION::Clone()`), and the clone copies `m_sheet`.
- `bus_connection`: root label `top{a_xyz}` is LOCAL_LABEL on `/`, so it beats the child `{a_xyz}` (HIER_LABEL) and the
  sibling `test{a_xyz}` (LOCAL_LABEL, deeper) → all members become `top.x top.y top.z` owned by sheet `/` → `/top.x`.
  The child's prefixless `{a_xyz}` gaining `top` is a rename, not local syntax. (Sibling-first order would give `/test.x`;
  read from code, no fixture.)
- `prefix_bus_alias`: children already label `Foo.D0` and pin/hier text both read `Foo{Bus1}`, so nothing is renamed and
  the member net name is just the label with the child's path: `/Subsheet 1/Foo.D0`.

## 4. Net naming

- Emitted name = `Name()` = `<path of the connection's own sheet><prefix><member><suffix>`, path from
  `sch_sheet_path.cpp:SCH_SHEET_PATH::PathHumanReadable(true,…)` (`/`, `/a/`, `/a2/b/`), omitted only for global-label and
  non-local power-pin drivers — so a member net may carry the *parent* path while its pins live in a child (`/top.x`).
  Neither the wire label (only for matching) nor the bus label text ever becomes the name.
- Net identity is that string: `netlist_exporters/netlist_exporter_base.cpp:rebuildConnectivity()` groups subgraphs by
  `Connection()->Name()`; `netlist_exporter_xml.cpp:NETLIST_EXPORTER_XML::makeListOfNets()` writes
  `(net (code N) (name "<Name>"))`, nets sorted by name (`StrNumCmp`), nodes by ref then pin number.
- Codes: `code = i+1` over **all** net records after sorting, *including* pin-less ones (bus subgraphs, implicit member
  subgraphs, §5b); pin-less records emit no `<net>` but consume a number — that is why the fixture has 3 nets with codes
  6,7,8. Treat codes as opaque (same `i+1` in 7.0 and master; the gap is skipped records, not a counter).

## 5. What connects to what

| pair at a shared point | joined? | rule |
|---|---|---|
| wire ↔ wire | yes | coincident endpoints, or a junction on both (`sch_line.cpp:SCH_LINE::ConnectionPropagatesTo()`) |
| bus ↔ bus | yes | same rule (`IsBus()==IsBus()`); junction only for a mid-span T; its layer is auto-set |
| wire ↔ bus | **never** | `IsBus()!=IsBus()`; only a shared `junction` or shared `label` at the point puts both in one subgraph — that is the bus-to-net ERC error (`ercCheckBusToNetConflicts()`) |
| bus-wire entry ↔ wire/pin | yes | its type is NET |
| bus-wire entry ↔ bus | **no** | `SCH_BUS_WIRE_ENTRY::ConnectionPropagatesTo()` |
| bus-bus entry ↔ bus, both ends | yes | typed BUS; `updateItemConnectivity()` `AddConnectionTo()` each end |
| two buses, identical label text, same sheet | yes | merged by name in `processSubGraphs()` |
| two buses sharing a member name | buses stay separate, **members unify** | 5b |

**5b — the two passes that make the fixture work.** (1) *Implicit member subgraphs*:
`connection_graph.cpp:CONNECTION_GRAPH::generateBusAliasMembers()` adds a phantom NET subgraph (no driver, name = member
`Name(true)`, e.g. `test.x`) for every net member of every bus label on the sheet; a phantom matches as a bus child of
*every* bus on that sheet listing that member, so two unrelated buses (`test{a_xyz}`, `test{b_x}`) link through it.
(2) *Multi-bus-parent rename*: `buildConnectionGraph()` (pass after all propagation, master 2846–2913) — for each net with
≥2 bus parents, every parent's matching member is renamed to that net's final name, then every subgraph whose connection
name equals the replaced name is renamed too (`m_net_name_to_subgraphs_map[old_name]`). This is design-wide rewriting and
is how `b`'s `x`/`z` (named `/a2/test.x`) reach `/top.x`/`/top.z`; only `y` has a real 2-parent net inside `/a2/`.

## 6. Algorithm

Per page (`lib/kicad-sch.js`): read all pages' `bus_alias`, plus `bus`, `bus_entry`, `junction`, labels, sheet pins, pins.
Keep `sheets[path].busConn[]`.

1. **Geometric subgraphs**: buses join buses like wires join wires; `bus_entry` is a *wire* stub (never on a bus); a
   junction joins everything at its point; labels/pins attach anywhere on a matching item.
2. **Bus subgraph naming**: clone `ResolveDrivers` priority. A bus carries members only if its subgraph has a bus driver
   (bus label/sheet pin); sheet-pin-only subgraphs are promoted (`processSubGraphs()` `promote_sheet_pin_driver`).
3. **Member expansion**: `expandBus(text, aliases)` per §1 → `{type, prefix, members:[{name, localName, prefix, index}]}`;
   vector ascending with zero-pad, group `prefix+"."+localName`, alias only inside member lists, one nested vector level.
4. **Attach nets to buses (same sheet)** and add phantoms: a net subgraph with a strong driver whose `Name(true)` equals a
   member `Name(true)` → `bus.neighbors[member] += net`, `net.busParents += {bus, member}`; same for §5b(1) phantoms
   (keep them out of the final net list — no pins — but keep them for steps 5–6).
5. **Hierarchy**: link pin↔child hier label by identical text, build the chain up and down, pick the best driver (§3),
   clone its connection into all chain members, pair members by `localName` (vector: index), rename each child net to the
   member name and set its `sheet` to the member's sheet.
6. **Cross-bus unification**: for each net (phantoms included) with ≥2 bus parents, rename each parent's matching member
   to the net's name, then rename every net with the old name (design-wide `name → subgraphs` map), to fixpoint.
7. **Final nets**: group by final `Name()`; a group with ≥1 pin is a net, `(net (name …))` = that string. Bus members must
   use the *bus's* sheet path (`/top.x`); the `lib/hierarchy.js` rule `/<sheet>/<label>` holds only for plain local labels.
8. Verify against `bus_connection.net` (3 nets, J1.n+J2.n) and `prefix_bus_alias.net` (10 nets, `/Subsheet 1/Foo.*`).

Safe to skip (pin grouping unaffected): ERC, netclasses/netchains/directive labels, net+bus codes, bus-entry geometry
beyond "wire stub", junction layer choice, `_1` weak-driver suffixes, `PrintBusForUI`, stacked/multi-unit pin duplication,
and the sheet-pin→bus promotion in `buildConnectionGraph()` phase 2 (no firing case found — **unverified**).
Cannot skip: member expansion (alias+prefix), attach-by-name, hierarchy text matching, best-driver choice, local-name
pairing, implicit member subgraphs + multi-bus rename (they change the fixture's nets).

| sheet | bus label (after hierarchy) | members | wire label | final name |
|---|---|---|---|---|
| `/` | `top{a_xyz}` | `top.x top.y top.z` | — | — |
| `/a/` | `{a_xyz}` → `top{a_xyz}` | x y z → top.x… | `x`,`y`,`z` | `/top.x` `/top.y` `/top.z` |
| `/a2/` | `test{a_xyz}` → `top{a_xyz}` | test.x… → top.x… | `test.y` | `/top.y` |
| `/a2/` | `test{b_x}`, `test{b_yz}` | test.x, test.y/test.z | — | — |
| `/a2/b/` | `{b_x}`, `{b_yz}` → `test{b_x}`, `test{b_yz}` | x, y/z | `x`,`y`,`z` | `/top.x` `/top.y` `/top.z` |

## 7. Caveats

- The header comment in `sch_connection.cpp` claims `A[3..0]` = `A3,A2,A1,A0`; `ParseBusVector` swaps and iterates
  ascending → `A0..A3`. Trust the code (affects `vectorIndex` order only).
- Codes 6/7/8 for 3 nets: mechanism verified (§4); the exact 5 skipped records are not enumerated — **unverified**.
- KiCad 6.0 has the same `m_bus_parents` / `matchBusMember` / multi-parent pass (grep-verified); exact 6.0 name attribution
  and the 5.99 attribution in `prefix_bus_alias` are **not** re-verified.
