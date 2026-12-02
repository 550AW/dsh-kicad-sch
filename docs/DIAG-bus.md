# Bus netlist mismatches — diagnosis

Scope: the 7 bus cases named in the task (plus `bus_entries`/`bus_junctions` as regression guards).
Evidence: `node test/suite.mjs [--case <case> --verbose]` and
`node test/design-check.mjs test/fixtures/qa-suite/<case>/<case>.kicad_sch`, compared with the
KiCad-exported `.net`. "Ours" is the snapshot at **2026-11-24 11:53** (17/24 cases pass; the tree is
being edited concurrently, so numbers move — the 11:37 baseline was 10/24; two of these cases landed
during the diagnosis and are marked "now passes"). No `lib/`, `test/` or fixture file was modified.

## Rules KiCad applies (verified against `kicad/code/kicad@master` today)

| # | Rule | Verified in |
|---|---|---|
| B1 | `NAME[M..N]`: bounds swapped so M<N, then members generated **ascending**: `NAME<low> … NAME<high>`, vector index = position in that list. Zero padding **only** when a bound is written with a leading zero: `D[01..03]`→`D01..D03`, but `D[10..0]`→`D0..D10`, `D[1..8]`→`D1..D8`. | `NET_SETTINGS::ParseBusVector`, `common/project/net_settings.cpp` |
| B2 | `PREFIX{a b}` / `{a b}`: members split on whitespace/quotes; a named group prepends `PREFIX.` to every expanded member; `{alias}` expands an alias recursively, a bare `alias` does not. Members may be vectors (`Foo{D[0..7]}`→`Foo.D0…D7`) or dotted text (`S0{ALIAS1}` with alias member `BOOT.SDA` → `S0.BOOT.SDA`). | `NET_SETTINGS::ParseBusGroup`; `SCH_CONNECTION::ConfigureFromLabel`, `eeschema/sch_connection.cpp` |
| B3 | A `(bus_alias "n" (members "a" "b" …))` node stores **all** members as atoms of a single `members` list. | fixture nodes (`bus_connection.kicad_sch:10-12`, `hierarchy_aliases.kicad_sch:10`) |
| B4 | A wire joins a bus member only by **name**: its label text must equal the member's full name (`prefix+member`). Bus-entry geometry/order never picks a member; an unlabeled breakout stays an ordinary net. | `CONNECTION_GRAPH::processSubGraphs` (bus neighbour matched by `driver_connection->Name(true)`), `eeschema/connection_graph.cpp` |
| B5 | A member's net identity on one sheet is its **full name** (net codes are assigned per `Name()`), so two buses on one sheet that declare the same member name share that net; two labels with the same text on one sheet are likewise one net. | `assignNetCodesToBus` / `getOrCreateNetCode` |
| B6 | Cross-sheet bus link: parent sheet-pin text must equal the child `hierarchical_label` text; members are then matched **by vector index for a vector bus** ("we allow the name to be different") and **by local name for a group bus**. | `CONNECTION_GRAPH::matchBusMember` |
| B7 | The chain's name comes from the best driver: driver priority first (`GLOBAL > GLOBAL_POWER > LOCAL_POWER > LOCAL_LABEL > HIER_LABEL > SHEET_PIN > PIN`), then the **shorter sheet path**, then the alphabetically lower full name. The winning member name overwrites the breakout wire's own label unless that net has a global/power driver. Net name = sheet path + prefix + member (`/top.x`, `/Merge/A1`). | `CONNECTION_SUBGRAPH::PRIORITY`, `eeschema/connection_graph.h`; `propagateToNeighbors`, `propagate_bus_neighbors`; `SCH_CONNECTION::recacheName` |

## Why the passing bus cases need no bus support (do not break these)

| case | why it passes today |
|---|---|
| `bus_entries` | Both breakout wires already carry local labels `D0` (20.32,10.16) and `D1` (20.32,12.7) — exactly the `D[0..1]` member names and exactly KiCad's net names; the bus adds nothing the netlist needs. Never make a bus entry itself join a wire to the bus or to other members. |
| `bus_junctions` | Both breakout wires are labelled `D0` (133.35,66.04) / `D1` (148.59,66.04) and the expected nets are single-pin `/D0`,`/D1`; the two entries meet the bus at the *same* point (139.7,63.5), so any entry-order/proximity rule would be wrong while name matching is right. |

## Per case

### bus_connection — 4 pages, group bus + alias prefix + rename (2 missing / 4 extra)
| | |
|---|---|
| Tests | `top{a_xyz}` on bus (85.725,48.26)-(113.665,48.26) → sheet pin `{a_xyz}` → hier label `{a_xyz}` in `a.kicad_sch`; sheet pin `test{a_xyz}` → `test{...}` buses in `a2.kicad_sch` → `{b_x}`/`{b_yz}` → `b.kicad_sch`; breakouts are labels `x`/`y`/`z` at 83.82,46.99/49.53/52.07. |
| Expected | `/top.x` J1.1 J2.1; `/top.y` J1.2 J2.2; `/top.z` J1.3 J2.3. |
| Ours | `/top.x` J1.1 J2.1; then singles `/a/y` J1.2, `/a/z` J1.3, `/a2/test.y` J2.2, `/a2/b/z` J2.3; ghosts `/a/{a_xyz}`, `/a2/test{a_xyz}`, `top{a_xyz}`, … |
| Root cause | `(bus_alias "a_xyz" (members "x" "y" "z"))` is read as **one** member `x` (`children(alias,'members').map(n => strAt(n,1))` keeps only the first atom), so `top{a_xyz}` and `{a_xyz}` expand to `top.x`/`x` only and the `y`/`z` breakouts resolve no member (`test{b_yz}` at 117.475,60.325 keeps only `test.y`). Separately `resolveBusMember` matches only `member.local`, so `test.y` (114.935,62.865) never attaches there either. |
| Rule | B3 (all atoms) + B4 (match `member.full` first, then `local`); B2/B6/B7 are already in place. |

### group_bus_matching — named group written in two orders (now passes; was 2 missing/4 extra)
| | |
|---|---|
| Tests | One unnamed group bus (127,76.2)-(177.8,76.2) labelled `{SCL SDA}` (156.21,76.2); sheet pins `{SCL SDA}` (177.8,76.2) and `{SDA SCL}` (127,76.2); child buses/entries/labels `SCL`/`SDA` per sheet. |
| Expected | `/SCL` R1.1 R3.1; `/SDA` R2.1 R4.1; `GND` R1.2 R2.2 R3.2 R4.2. |
| Ours (11:37) | `/Subsheet1/SCL` R1.1, `/Subsheet1/SDA` R2.1, `/Subsheet2/SCL` R3.1, `/Subsheet2/SDA` R4.1; ghosts `{SCL SDA}`,`{SDA SCL}`,`/{SCL SDA}`. Now matches. |
| Root cause | Group members must be matched **by local name, not position** (the parent writes `{SDA SCL}`), and the root local label (priority 4, path `/`) must supply the name `/SCL`; both were absent before the bus work. |
| Rule | B2/B6/B7. |

### issue16439 — alias with vector members under a prefix (now passes; was 4 missing/8 extra)
| | |
|---|---|
| Tests | `(bus_alias "demo_alias" (members "A[0..1]" "B[0..1]"))`; hier label `demo_bus{demo_alias}` (129.54,87.63); each member name appears on **two** separate wires (`demo_bus.A0` at 149.86,80.01 and 149.86,105.41, etc.). |
| Expected | `/demo_bus.A0` TP1.1 TP5.1; `/demo_bus.A1` TP2.1 TP6.1; `/demo_bus.B0` TP3.1 TP7.1; `/demo_bus.B1` TP4.1 TP8.1. |
| Ours (11:37) | 8 single-pin nets, two per name: `/demo_bus.A0` TP1.1 and `/demo_bus.A0` TP5.1, … (0 name diffs). |
| Root cause | Same-text local labels on one page were never coalesced: `buildNets` united only `power`/`global` sites by name (`lib/connect.js` `globals` map), so the two `demo_bus.A0` labels stayed separate nets. This page is single-sheet, so `mergeDesign` never runs; the union must live in the page reader. Bus expansion is otherwise a no-op here (labels already spell the full member names). |
| Rule | B5: same-text label ⇒ one net on a page (it landed during the diagnosis; keep it). |

### prefix_bus_alias — alias under two prefixes, 10 breakouts/sheet (10 missing / 20 extra)
| | |
|---|---|
| Tests | `Bus1 = {D[0..7] CTL1 CTL2}`; `Foo{Bus1}` (29.21,20.32) in `subsheet1` and `Bar{Bus1}` (34.29,30.48) in `subsheet2`; breakout labels `Foo.D0…Foo.CTL2` at 41.91/54.61, y=30.48…40.64. |
| Expected | `/Subsheet 1/Foo.D0` J1.1 J2.1; `/Subsheet 1/Foo.D1` J1.3 J2.3; …; `/Subsheet 1/Foo.CTL2` J1.10 J2.10. |
| Ours | 20 single-pin nets: `/Subsheet 1/Foo.*` (J1) and `/Subsheet2/Bar.*` (J2); ghosts `/Subsheet 1/Foo{Bus1}`, `/Subsheet2/Bar{Bus1}`. |
| Root cause | Three defects: (1) alias reader keeps only `D[0..7]`, dropping `CTL1`/`CTL2`; (2) `resolveBusMember` compares `member.local` (`D0`) with the label text (`Foo.D0`) ⇒ no wire ever attaches to a member, so no member net exists; (3) the best-bus tie-break uses `pathLength`, so `/Subsheet2` (10 chars) would outrank `/Subsheet 1` (11) and name nets `Bar.*` — KiCad compares sheet **depth**, then the full name. |
| Rule | B3 + B4 + B7 (depth, not string length). |

### weak_vector_bus_disambiguation — vector buses of different width/prefix (4 missing / 8 extra)
| | |
|---|---|
| Tests | Root links `B[10..0]`(170.18,63.5)↔`A[10..0]`(207.01,76.2) and `B[20..0]`(170.18,95.25)↔`D[10..0]`(207.01,82.55); `sub1`/`sub2` both declare breakouts labelled `B1`,`B2` (151.13,81.28 / 151.13,91.44 and 156.21,96.52 / 156.21,106.68); `merge` has `A1`,`A2`,`D1`,`D2`. |
| Expected | `/Merge/A1` R1.1 R3.1; `/Merge/A2` R1.2 R3.2; `/Merge/D1` R2.1 R4.1; `/Merge/D2` R2.2 R4.2. |
| Ours | 8 singles `/Sub1/B1` R1.1, `/Sub1/B2` R1.2, `/Sub2/B1` R2.1, `/Sub2/B2` R2.2, `/Merge/A1` R3.1, `/Merge/A2` R3.2, `/Merge/D1` R4.1, `/Merge/D2` R4.2. |
| Root cause | (1) `parseBusText('B[10..0]')` pads to `B00…B10` (width taken from the numeric bound), so label `B1` matches no member — KiCad pads only zero-written bounds; (2) bus records carry no `type`, and the hierarchy link matches only `member.local`, so `B1` never maps onto `A1`/`D1` — a vector bus must match by `member.index`; (3) once linked, the name tie-break must use depth then name (`/Merge/A1` beats `/Sub1/B1`), not path length. |
| Rule | B1 + B6 + B7. |

### test_hier_renaming — reused sheet, refs and `ROW[7..0]` (now passes; was 8 missing/16 extra)
| | |
|---|---|
| Tests | `LED_matrix_x6.kicad_sch` placed twice (DS1/DS2 from the root `symbol_instances`); root bus `ROW[7..0]` + local labels `ROW0..ROW7` (130.81,86.36… and 227.33,…); child `ROWn` labels at 179.07,… and 381,… plus hier labels `ROWn` at 382.27,…. |
| Expected | `/ROW0` DS1.16 DS2.16; `/ROW1` DS1.15 DS2.15; …; `/ROW7` DS1.9 DS2.9 (plus 32 `unconnected-(DSx-COL…)`). |
| Ours (11:37) | Per-instance nets `/matrixes1/ROWn` (DS1 pin) and `/matrixes2/ROWn` (DS2 pin) — 8 missing pairs, 16 extra singles. |
| Root cause | `ROW0` on the bus breakout wire (179.07,53.34), `ROW0` on the hier-label wire (381,146.05) and root `ROW0` (130.81,86.36) were never coalesced by text, so the DS pin was not on the sheet-pin/hier net. Bus expansion was **not** needed: label-text equality plus the existing sheet-pin↔hier-label link suffices. Naming prefers the root `/ROW0` over `/matrixes1/ROW0` (sheet depth). |
| Rule | B5 (same-text labels) + B7 depth tie-break in `mergeDesign`; both landed. |

### hierarchy_aliases — nested aliases with dotted members (naming-only: 0 missing / 0 extra, 4 names)
| | |
|---|---|
| Tests | `ALIAS1 = {BOOT.SDA BOOT.SCL}` used as `S0{ALIAS1}` (114.3,40.64) and `S1{ALIAS1}` (115.57,80.01) on root; child `{ALIAS1}` bus (107.95,77.47), `BOOT{ALIAS2}` bus (128.27,74.93), grandchild `{ALIAS2}` bus (102.87,82.55) with breakouts `SDA`/`SCL` (171.45,110.49/119.38). |
| Expected | `/S0.BOOT.SDA` R1.2; `/S0.BOOT.SCL` R2.2; `/S1.BOOT.SDA` R3.2; `/S1.BOOT.SCL` R4.2; `GND` R1.1 R2.1 R3.1 R4.1. |
| Ours | Partition matches; names `…/BOOT.SDA`, `…/Sub2/SCL`, `…/BOOT.SDA`, `…/Sub2/SCL` (4 name diffs). |
| Root cause | (1) alias lists truncated ⇒ `ALIAS1` loses `BOOT.SCL`, `ALIAS2` loses `SCL`, so no member path reaches `SCL`; (2) same-page member identity is keyed by `member.local`, but the two buses on `sub1` spell one net differently — `BOOT.SDA` from `{ALIAS1}` (local `BOOT.SDA`) vs `BOOT.SDA` from `BOOT{ALIAS2}` (local `SDA`); KiCad keys it by the **full** name, so the phantom union must key on `member.full`; (3) the root breakout label `S0.BOOT.SDA` (146.05,38.1) is the member's **full** name, so it resolves only if `resolveBusMember` also compares `member.full`. |
| Rule | B3 + B5 (full-name identity) + B4. |

## Ranked implementation plan (remaining bus work, cases fixed per unit of work)

| rank | change | unblocks | effort | status |
|---|---|---|---|---|
| 1 | Read every atom of each `(members …)` node in `lib/kicad-sch.js` (`flatMap` over `node.slice(1)`); today only the first name survives. | bus_connection, prefix_bus_alias, hierarchy_aliases | 1 line | **remaining, blocker** |
| 2 | `resolveBusMember`: match `member.full` first, then `member.local`; prefer the bus the wire is attached to (entry end / bus touch) over a page-wide name scan. | prefix_bus_alias (all 10), bus_connection (`test.y`), hierarchy_aliases root breakout | ~10 lines | **remaining** |
| 3 | Bus records: add `type`/prefix; fix `bus.js` vector range (width from the literal bound, pad only `0`-leading bounds); in `hierarchy.js` match vector members by `member.index` and group members by `local`; key the same-page phantom union on `member.full`; rank the best bus by (priority, sheet depth, full name) instead of `pathLength`. | weak_vector (all 4) + names of prefix_bus_alias and hierarchy_aliases | ~40 lines | **remaining** |
| 4 | Same-text label coalescing in `lib/connect.js` + sheet-depth tie-break in `mergeDesign` naming. | issue16439, test_hier_renaming | ~25 lines | **landed — both now pass; keep as regression guard** |
| 5 | Cosmetic only: drop bus-form label nets (`{a_xyz}`, `demo_bus{demo_alias}`) from `nets`/report; no netlist effect. | — | ~5 lines | optional |

Dependency note: 1 is a one-line blocker for 2/3; 3 must land before weak_vector can pass even with 1+2.
Gotcha for 2/3: `lib/bus.js` stores a vector member's `local` as its digits only (`B1` → `local "1"`), while KiCad's `LocalName` for a vector member is the full member text; resolve vector breakouts by `full` (or by index), never by that `local`.
Regression watch (not bus): `test_global_promotion` passed at 11:37 and now fails (2 missing/1 extra). Its sub-sheet puts local `5V` and global `5Vanalog` on one wire and KiCad keeps that net as `5Vanalog`, while `test_global_promotion_2` needs a local `LIVE` promoted onto the global net. Promotion must therefore apply only when the local label's net has no global label — check this after any label-coalescing change.

## Naming-only vs connectivity-changing

| case | classification (11:53 state) |
|---|---|
| hierarchy_aliases | **naming-only** — partition matches, 4 names differ |
| bus_connection, prefix_bus_alias, weak_vector_bus_disambiguation | **connectivity-changing** |
| issue16439, test_hier_renaming, group_bus_matching | were connectivity-changing; now match |
| bus_entries, bus_junctions | pass; keep label-driven naming only (see above) |

## Sources verified today (`branch=master`)

- `common/project/net_settings.cpp` — `NET_SETTINGS::ParseBusVector` (ascending members, bound swap, `padded = width > 1 && tmp[0] == '0'`), `NET_SETTINGS::ParseBusGroup` (prefix + members).
- `eeschema/sch_connection.cpp` — `SCH_CONNECTION::ConfigureFromLabel` (vector members, `m_vector_index = i++`, group prefix `PREFIX.`, recursive alias/vector expansion), `recacheName` (path + prefix + name).
- `eeschema/connection_graph.cpp` — `processSubGraphs` (bus neighbour = equal `Name(true)`, so entries never select members), `matchBusMember` (vector → `VectorIndex()`, group → `LocalName()`), `propagateToNeighbors` / `propagate_bus_neighbors` (driver rank, shorter path, member rename), `assignNewNetCode`/`assignNetCodesToBus` (identity by name).
- `eeschema/connection_graph.h` — `CONNECTION_SUBGRAPH::PRIORITY` enum.
- `qa/tests/eeschema/test_netlist_exporter_kicad.cpp` — `TestNetlist("prefix_bus_alias")`, data in `qa/data/eeschema/netlists/<case>/`.
