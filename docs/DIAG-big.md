# DIAG: structural netlist mismatches, `complex_hierarchy` and `video`

Measured on a throwaway copy of `lib/` (`%TEMP%\dsh-diag\dbg4`, taken 11:52) because `lib/` was being edited
concurrently; repo baseline differs only in already-landed fixes noted below. Method: env-gated single-rule
patches in the copy, compared with `test/fixtures/qa-suite/<case>/<case>.net` using `test/suite.mjs`'s exact
partition rule. No repo file was modified. Current numbers (repo, 11:57): `complex_hierarchy` 3 missing /
4 extra / 0 name diffs; `video` 293 / 1136 / 0.

## Case 1 — `complex_hierarchy` (3 pages, no buses)

**Current root cause.** Two rules, both about *power* nets, account for the whole remaining 3/4: (a) `PWR_FLAG`
is classified as a net-naming global power driver, which shorts the root page's `+12C`, `GND`, `HT` and `+12V`
nets together; (b) design-level merging joins global nets by their **display name only**, so a page net that
carries two power names (`+12C` and `+12V`) never joins the other pages' `+12V` nets. The original 27/7/3 also
contained a third, earlier divergence — per-instance references/units — now already fixed (see note).

**Objects.**
- `lib_symbols` symbol `complex_hierarchy_schlib:PWR_FLAG` (`complex_hierarchy.kicad_sch`): one pin,
  `power_out`, name `pwr`, `hide` absent. `lib/kicad-sch.js:130-145` pushes `kind:'power'` for **every** unit pin
  when no hidden `power_in` pin exists, so a `power_out`-only symbol names a net; `lib/connect.js:148-156` then
  unions all `power` sites by name. Three placements share that name: `(55.88,31.75)` on the `HT` net,
  `(55.88,41.91)` on a `GND` net, `(76.2,62.23)` on the `+12C` net → our 13-pin `+12C` net where KiCad has
  `+12C`(5), `GND`(26), `HT`(8).
- `+12C` symbol at `(96.52,62.23)` and `+12V` symbol at `(90.17,62.23)` are wired together via the segment
  `(90.17,63.5)-(96.52,63.5)`; that net's pins are `D1.1, C2.1, U2.3` and it carries **both** names. KiCad names
  it `+12C`, merges it with the children's `+12V` nets, and the netlist therefore also holds `U3.8, U4.8`.
  `lib/hierarchy.js:233-241` unions by `entry.net.name` only, so our `+12C {C2.1,D1.1,U2.3}` and
  `+12V {U3.8,U4.8}` stay split (1 missing + 2 extra).

**Minimal change.**
- `lib/kicad-sch.js` power branch (~130): when the symbol has **no** `power_in` pin (PWR_FLAG: only
  `power_out`), emit no site at all — the symbol is a dangling ERC flag, not a net-name driver.
- `lib/hierarchy.js` `mergeDesign` (~233): collect the set of global/power driver names each page net carries
  (e.g. `net.aliases` filtered to non-`/` names, or a dedicated `globalNames` field) and union a net with every
  net sharing **any** of those names, instead of only `net.name`.

**Measured:** baseline 3/4 (39 pins) → power gate 1/2 (5 pins) → plus name-set merge **0/0/0**.
Historical note (verified on pre-fix copies): the old 27/7/3 was dominated by per-instance symbol data —
`complex_hierarchy.kicad_sch:905` `(symbol_instances (path "/<sheetUuid>/<symbolUuid>" (reference …) (unit …)))`,
`ampli_ht.kicad_sch` placed twice, op-amp `U4/uuid…1368` unit 1 vs `…135c` unit 2 → KiCad refs `U4` and `U3`.
Applying the reference alone fixed only the 3 name diffs; the partition needed the **unit** too (both pages
otherwise put unit-1 pins 1,2,3 on the unit-2 placement; KiCad's `Net-(U3B-+)` uses U3.5/6/7). Attribution of
27/7/3 → 3/4/0 is by measurement sequence, not a one-variable experiment: the drop coincides with
`kicad-sch.js:107` plus `hierarchy.js:579 overridesFor` landing.

## Case 2 — `video` (8 pages, buses)

**First structural divergence.** It is a page-level *naming* rule, not the buses: `buildNets` never unifies
same-named labels. `lib/connect.js:148-156` name-unions only `power`/`power_pin`/`global`; `local`,
`hierarchical` and `sheetpin` sites merely attach to the wire they touch. KiCad treats labels as named
connection points inside one sheet, so two `ADR2` labels anywhere on a page are one net. Consequence: of our
1404 design nets 1103 are single-pin extras (KiCad exports 486 nets in total), and every hierarchical/bus
boundary onwards inherits the fragmentation.

**Objects (examples, verified).**
- `graphic.kicad_sch`: label `ADR2` appears twice, at `(142.24,149.86)` and `(360.68,116.84)` → ours puts
  `U23.48` and `U24.137` in two 1-pin nets named `/ADR2`; KiCad `/ADR2 = {U11.68, U23.48, U24.137}`. Same
  pattern for `ADR3…ADR6`, `BE-0…3`, `DQ0…15`, `CASn-`, `TVRn`.
- `video.kicad_sch` (root): local label `CAS0-` at `(99.06,179.07)` + sheet pin `CAS0-` at `(96.52,179.07)`, and
  local label `CAS0-` at `(163.83,170.18)` + sheet pin at `(176.53,170.18)` — two root nets until labels unify.
- Power: `PWR_FLAG` placements on `bus_pci.kicad_sch` (4) and `modul.kicad_sch` (2) plus name-set merging
  produce the power-net distortion: one bus_pci page net already carries `VCC` and `+5V`, another `VSS` and
  `GND` (`warning multiple-net-names`), and with `PWR_FLAG` acting as a driver `+12V`/`+3.3V` join them too; ours
  emits `VCC`(94), `GND`(190), `+12V`(108) where KiCad has `+5V`(140), `GND`(237), `+12V`(1).
- Buses: 117 of the remaining 150 missing nets are bus members — `TVRAM0…31` (8 RAM pins `U12…U19.2` +
  `U22.17` + `U3.18`), `DQ0…31`, `ADR2…6`, `MXA0…10`, `TVR/TVG/TVB`, `PC_D/PC_A`, `DPC`; the page-level 8-pin
  fragments exist, the cross-page member join does not. `lib/bus.js`/`bus-graph.js`/`hierarchy.js:295-360` are
  new; they do not resolve this case yet.

**Minimal change (largest share).** In `lib/connect.js` `buildNets`, extend the existing name union: also union
`local:<name>`, `hierarchical:<name>` and `sheetpin:<name>` sites with each other (per page; kinds stay
separate namespaces). `nameNet` already has `sortKey` for local/hier candidates, so multi-label nets name
correctly.

**Measured** (baseline 293 missing / 1136 extra / 1607 pins in missing nets):
| rule added | missing | extra | name diffs | single-pin nets |
|---|---|---|---|---|
| — | 293 | 1136 | 0 | 1103 |
| label-name union | 156 | 365 | 4 | 159 |
| + power gate + name-set merge | 150 | 362 | 5 | 159 |
The remaining 150 = 117 bus-member nets + 33 plain cross-page nets (`CAS0-`, `WRAM-`, `PTADR-`, `/PCWR` …) whose
two parents are same-named sheet pins on two different child sheets. For `CAS0-` (with the label rule applied)
the root page already holds both pins + both labels in one net, yet the populated `RAMS` child net
(`U12.40…U19.40`) stays out of the group while a dangling `CAS0-` label net on the same page joins — mechanism
unverified (candidate: two page nets carrying the same label, `id`/name lookup in `mergeDesign` only reaches one).

## Unverified / not measured
- Whether `sheetpin` sites participate in the same name union as labels in KiCad (my run made video 2 nets
  worse: 150→152 missing); documented as "labels first, sheet pins second".
- Why the new bus-member join misses `video` (pairing is by sheet-pin text = child bus label text; the design
  uses `TVRAM[0..31]` on `rams` and `VRAM[0..31]` on `muxdata` for the same expected net).
- The `CAS0-`-style two-sheet join bug (33 nets) — hypothesis, not proven.
- Name diffs introduced by label union (4–5 nets, e.g. `/BLUE_OUT` vs `/BLUE`) are KiCad driver-priority
  questions, not partition questions.
- Netlist escaping, not a reader bug: KiCad writes a literal `/` inside a net name as `{slash}`, and
  `test/netparse.mjs` does not decode it, so expected `/{slash}PCRD` / `/buspci.sch/P_C{slash}BE0#` are really
  `//PCRD` / `/buspci.sch/P_C/BE0#` — equal to ours. Root labels whose text already starts with `/`
  (`(label "/PCWR" …)` at `(35.56,49.53)` and `(35.56,142.24)`) are why our names carry the double slash.

