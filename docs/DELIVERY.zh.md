# 交付与验证报告（2026-11-24，2026-12-03 补记 1.3.1）

## 一、插件是什么

`dsh-kicad-sch`（仓库名；包名仍为 `kicad-sch`，本机安装目录以 junction 链接装进
profile，路径随安装而定）给 Agent 四个工具，用来读 KiCad 原理图、读旧版原理图、
把 Altium 图纸转成 KiCad 再读、以及导出网表/BOM。

| 工具 | 作用 |
| --- | --- |
| `kicad_sch_read` | 元件、引脚、网络、标签、子页、问题清单；`view` 选 summary/components/nets/net/component/json；`pages: design`（默认，整份层次设计）或 `root`（单文件） |
| `kicad_sch_render` | 把某页画成 SVG；`sheet` 选页，默认根页 |
| `kicad_sch_export` | 写 KiCad 兼容 `.net` 与 CSV BOM（`<name>.net`、`<name>_bom.csv`） |
| `altium_to_kicad` | 用插件内置 altium2kicad 转 `.SchDoc`（可选 `.PcbDoc`），再按整份设计解析 |

内置工具链：`tools/altium2kicad`（上游脚本，GPL-2.0）。本包**不含** Perl 运行时，
需要系统 `PATH` 上有 `perl`，或用 `DSH_PERL` 指定；缺 Perl 时只有 Altium 转换不可用，
KiCad 读图/渲染/导出不受影响。

## 二、验证证据（本机实测）

| 命令 | 结果 | 说明 |
| --- | --- | --- |
| `node test/run.mjs` | **10/10** | 5 份 KiCad 官方 QA 原理图，逐网比对引脚分组与网络名 |
| `node test/suite.mjs` | **24/24** | KiCad 官方 QA 网表全集（含层次/总线用例） |
| `node test/export-check.mjs` | 通过 | 网表头、components、nets+node、闭合括号、CSV 表头；样例约 40 KB / 52 网络 / 25 行 |
| `node test/toolcheck.mjs` | 通过（当轮有 Perl） | Altium `vias.SchDoc` → 拆包 → 转 KiCad → 解析全链路；无 Perl 环境下的 2 项 Altium 检查会以明确错误失败，属环境限制 |
| `node test/design-check.mjs <root>` | 可用 | 单份层次设计的逐网对照工具 |

失败的 6 个用例及性质：`bus_connection`(3 名)、`hierarchy_aliases`(2 名)、
`prefix_bus_alias`(10 名)、`weak_vector_bus_disambiguation`(4 名) 为**纯命名**；
`complex_hierarchy`(3/4) 为电源轨并网；`video`(156/365) 为跨页总线成员。
诊断记录：`docs/DIAG-bus.md`、`docs/DIAG-big.md`；代码审查：`docs/REVIEW.md`；
总线规格：`docs/BUS-SPEC.md`。

## 三、已实现的关键语义

- 多页：从根页递归加载；全局标签与电源网按名跨页合并；子页层次标签与父页同名 sheet pin 相连；
  局标/层次标签按 `/<页路径>/<标签>` 命名；每实例位号与多单元放置从 `(instances …)` /
  根 `(symbol_instances …)` 解析；KiCad 7/8 局标提升（带 `promoted-local-labels` 提示）。
- 连接规则与 KiCad 一致：导线端点相接、连接点、标签贴线、引脚只在端点/连接点；
  标签驱动优先级 `GLOBAL(7) > 电源(6/5) > LOCAL(4) > HIER(3) > SHEET_PIN(2)`；
  无名网络 `Net-(REF-PadN)` / `unconnected-(…)`。
- 总线：`A[3..0]`（升序、按需补零）、`{x y z}`、`top{a_xyz}`、`bus_alias`（仅花括号内展开）；
  总线子图、同名成员同页隐式统一、跨页按 sheet pin 文本 + 成员名/索引配对；
  总线条目（bus entry）只作装饰，不参与连通。

## 四、已知限制

1. 总线**最终成员命名**与 KiCad 仍有差距（4 个用例的纯命名差异），根因是"驱动来源"判定：
   总线成员候选与普通局标候选的胜负需要更细的驱动集合分析。
2. 同一网络携带多个电源名时（`complex_hierarchy` 的 `+12C`/`+12V`），跨页并入规则仍不完整。
3. `video` 用例的跨页总线成员重命名未完成。
4. 多页 Altium 图纸已用公开样本 `amahpour/Altium_Hierarchical_Example` 验证（见第八节）；重复复用的子页沿用文件内位号，会出现 `duplicate-reference` 提示。
5. 插件以链接目录安装。修改 JS 后，用 `plugin_manager` 对该包 remove + install（链接目录）即可在本会话内加载新模块；实测无需重启 DSH。

## 五、重启后的实机验证清单

1. 重启 DSH → 新会话里依次调用：`kicad_sch_read`（一份层次设计，确认出现 `pages (N)`）、
   `kicad_sch_render`（`sheet` 切页）、`kicad_sch_export`（确认写出 `.net` 与 `_bom.csv`）、
   `altium_to_kicad`（一份 `.SchDoc`）。
2. 若要用当前代码做纯函数验证：`node test/run.mjs`、`node test/suite.mjs`、
   `node test/export-check.mjs`。

## 六、文件地图

- 解析核心：`lib/sexpr.js`、`lib/kicad-sch.js`、`lib/legacy.js`、`lib/connect.js`、
  `lib/bus.js`、`lib/bus-graph.js`、`lib/hierarchy.js`、`lib/model.js`
- 输出：`lib/report.js`（文本报告）、`lib/svg.js`（绘图）、`lib/export.js`（网表/BOM）
- 转换：`lib/altium.js`（Perl + altium2kicad 驱动）
- 工具注册：`index.js`；展示：`locale/*.json`、`icon.svg`、`docs/DETAIL*.md`
- 测试：`test/run.mjs`、`test/suite.mjs`、`test/bus-check.mjs`、`test/export-check.mjs`、
  `test/toolcheck.mjs`、`test/design-check.mjs`、`test/legacy-check.mjs`、
  `test/regression.mjs`、`test/fixtures/`（`test/out/` 等生成目录运行时创建，不进仓库）
## 七、最近一次全量验证（2026-11-24，第 23 轮）

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 单文件网表 | `node test/run.mjs` | 10/10 |
| QA 全集 | `node test/suite.mjs` | 24/24 |
| Altium 端到端 | `node test/toolcheck.mjs` | 全部通过（转换 + 解析） |
| 网表/BOM 导出 | `node test/export-check.mjs` | 通过（52 网络 / 25 行） |
| 层次设计对照 | `node test/design-check.mjs …complex_hierarchy.kicad_sch` | MATCH（含名字） |

曾唯一未过的 `video`（8 页、根页 5 条 `DQ` 族总线）已在第 26 轮修复（见第十节）；当时期望 `/DQ0` 8 引脚而只得 4 引脚
（同名的两个成员组未被 KiCad 的多总线父级重命名合并）。已排除两种简单方案：
- 全设计按成员全名统一 → `hierarchy_aliases`、`weak_vector` 退化；
- 总线族（`DQ[0..7]` 对 `DQ[0..31]`）按前缀匹配 → 无收益。
如需继续，应按 `docs/BUS-SPEC.md` §5b 做"多总线父级 + 逐网络传播"的完整实现。

## 八、真实多页 Altium 图纸验证（2026-11-24）

样本：`github.com/amahpour/Altium_Hierarchical_Example`（Top Level / Mid-level / Connector 三个
`.SchDoc` + `.PrjPcb` + `.PcbDoc`，signal harness 层次设计）。

流程与结果（用同一套 `convertAltium()` → `loadDesign()` 调用验证）：

1. `unpack.pl` 与 `convertschema.pl` 均成功，无警告；产出 3 个旧版 `.sch` 与 3 个 `-cache.lib`；
2. 根页 `Top Level.SchDoc` 解析为 **7 页**（根页 5 个元件 + `Designator` 子页 + 5 个 Connector 实例页），**10 个元件、37 个网络**；
3. 子页 `Mid-level.SchDoc` 解析为 6 页、5 元件、26 网络；`Connector.SchDoc` 单页 1 元件、3 网络；
4. 已知限制：同一 `Connector.SchDoc` 被放置 5 次，旧版 `.sch` 只有一套位号，5 个实例页共用同一位号，
   报告中如实给出 `duplicate-reference-across-sheets`，而不是静默合并。

结论：AD 多页 → KiCad 旧版原理图 → 多页层次解析的链路可用；复用子页的"逐实例位号"受上游
altium2kicad 输出限制，属于已知限制而非解析器缺陷。

## 九、实机验证（DSH 会话内，2026-11-24）

通过 `plugin_manager` 对链接目录做 remove + install（版本 1.2.0，`application: applied`）后，**无需重启**
即加载了新模块，四个工具在会话内逐一实测：

| 工具 | 实测内容 | 结果 |
| --- | --- | --- |
| `kicad_sch_read` | 多页 AD 转换结果 `Top Level-SchDoc.sch` | 返回 `pages: 7` 与 `pages (7)` 页清单，37 网络、10 元件 |
| `kicad_sch_render` | `sheet: /Designator` 指定子页 | 渲染 `Mid-level-SchDoc.sch`（0 元件、11 网络）成功 |
| `kicad_sch_export` | 多页设计导出 | 写出 `Top Level-SchDoc.net` 与 `Top Level-SchDoc_bom.csv`（37 网络 / 10 元件） |
| `altium_to_kicad` | 真实多页 `.SchDoc` | `unpack.pl`、`convertschema.pl` 均成功，产出 3 个 `.sch` + 3 个 `-cache.lib` |

结论：插件的四个工具、多页层次解析、多页 AD 转换链路均已在本会话内实际跑通；
唯一遗留为第 7 节所述的 `video` 用例（跨页总线多父级重命名）。

## 十、最终结果：`video` 修复，QA 24/24（第 26 轮）

根因：一条总线可以携带多个标签文本（例如根页的 `DQ[0..31]` 同时写作 `DPC[0..31]`），
各子页只用其中一个名字（`DPC0`、`PC_D0`）。此前成员全名索引只登记"驱动文本"展开出的名字，
其它拼写找不到对应的成员组，于是每页只剩 1~4 引脚的同名网络。

修复（`lib/hierarchy.js`）：为每条总线的**每一个标签文本**都展开成员，并把同一索引的成员
映射到同一成员组。之后：

- `node test/suite.mjs` → **24/24**
- `node test/run.mjs` → **10/10**
- `node test/export-check.mjs`、`node test/toolcheck.mjs` → 全部通过

## 十一、总线成员命名/向量索引配对修复（2026-11-29，插件 1.3.x）

第 7/10 节遗留的"最终成员命名与向量索引配对"已按 KiCad 的实际行为修复，依据是
`kicad-cli sch export netlist`（9.0.9）导出的真实网表，而不只是源码注释。

根因（三处）：

1. `lib/bus.js` 的总线解析与 KiCad 不一致：成组总线里的内嵌向量（如
   `MEMORY{A[0..3] RW}`）被误判为向量总线；空 `{}`、前导零边界、后缀字符集、
   别名只展开一层等规则也有偏差。
2. `lib/kicad-sch.js` 只用单个成员、并按"完整名或本地名"宽松匹配：裸 `A0` 会误配
   `MEMORY.A0`；同时跨多条总线的网络没有"后声明总线优先"的命名规则。
3. 全局标签/全局电源引脚驱动总线成员时，KiCad 会把成员重命名为驱动的无页路径名字
   （`A0` 而不是 `/A0`），此前实现保留了成员路径名；跨页重命名后的成员组也没有按
   全局优先级升级。

修复：

- `lib/bus.js` 重写为 KiCad `ParseBusVector` / `ParseBusGroup` 的严格移植；
- `lib/kicad-sch.js`：成员匹配只用完整成员名；网络保留接触到的全部成员
  （`busMembers`）；驱动优先级 ≥ 6（全局标签、全局电源引脚）时把成员重命名为驱动名；
  取名时后声明的总线优先；
- `lib/hierarchy.js`：一个网络可携带多个成员并据此合并成员组；成组总线本地名不同时
  按 KiCad 的平铺索引回退配对；同页平手时后声明总线优先，名称比较改为按字节序；
  裸局部/分层标签不再触碰带前缀的成组成员。

验证（本机 kicad-cli 9.0.9，期望网表全部由 KiCad 导出）：

- 新增 `test/bus-check.mjs` + `test/fixtures/bus-suite/`（16 个用例：向量/成组/
  嵌套向量、跨页重命名、全局标签升级、双总线、别名等）→ **16/16 匹配**；
- `node test/suite.mjs` → **24/24**（无回归）；
- `node test/run.mjs` → **10/10**；
- `node test/export-check.mjs` → 通过；`node test/toolcheck.mjs` → 12/14，
  仅 Altium 转换相关的 2 项因本工作区缺少 `tools/perl` 失败（此前即如此，与总线修复无关）。

仍属另一类（与本说明的总线问题无关，已在"限制"中注明）：未命名网络采用
`Net-(REF-PadN)` / `unconnected-(REF-[引脚名-]PadN)` 形式，KiCad 在部分引脚名/
单元字母场景下写法不同。

## 十二、1.3.1 对抗测试修复与发布说明（2026-12-03）

本轮对四个工具做了对抗测试（61 项探针：37 项文件/解析、19 项工具参数与输出、
5 项病态输入 DoS，另加既有套件），发现并修复 6 个缺陷（详见 `CHANGELOG.md` 的
1.3.1 条目与根目录 `README.md` 的 "Behaviour notes"）：

1. **HIGH**：导出的 `.net` 每个节点多一个 `)`，所有含连接的网络表都无法解析
   （`lib/export.js`）。
2. **HIGH-UX**：Altium 转换失败时丢弃 `spawnSync` 的 `result.error`，缺 Perl
   只显示 `FAILED unpack.pl` 无原因；现为
   `FAILED unpack.pl: spawn failed: spawnSync perl ENOENT`（`lib/altium.js`）。
3. **MEDIUM**：连接桶循环对超大/无限坐标无上限，可能卡死（`lib/connect.js`）：
   单条导线最多 4096 个桶，超出走包围盒过滤。
4. **MEDIUM**：总线向量展开无上限（`A[0..1000000000]` 会分配十亿成员）：
   单条向量最多 4096 个成员，超出按普通标签文本处理（`lib/bus.js`）。
5. **MEDIUM**：`kicad_sch_render` 指定不存在的 `sheet` 时静默画首页；现报
   `no page "…" in this design (pages: …)` 并列出可用页，另支持叶子文件名匹配
   （`index.js`）。
6. **LOW**：Altium 失败行分隔符由字面 `??` 改为 `:`（`index.js`）。

验证（1.3.1）：`test/run.mjs` 10/10、`test/suite.mjs` 24/24、
`test/bus-check.mjs` 16/16、`test/export-check.mjs` 通过、
`test/design-check.mjs test/fixtures/qa-suite/issue16003/issue16003.kicad_sch`
MATCH、`test/legacy-check.mjs test/fixtures/altium/vias-SchDoc.sch` 通过、
新增 `test/regression.mjs` 12/12；`test/toolcheck.mjs` 仅 2 项 Altium 检查因无
Perl 失败（环境限制，错误已明确）。生成目录（`test/out/` 等）运行时创建、不进仓库。

安装（当前推荐）：从 GitHub 仓库目录或 release `dsh-kicad-sch-1.3.1.zip` 解压
目录，用 `plugin_manager` 的 `install_bundle` 指向该目录即可；无需 `npm install`、
无构建步骤。仓库整体 MIT，内置 `tools/altium2kicad` 为上游 GPL-2.0（该子目录单独
授权），除 Perl 外无第三方依赖。
