# KiCad 原理图解析

本页属于 [`dsh-kicad-sch`](https://github.com/550AW/dsh-kicad-sch) 仓库 · 版本 1.3.1。

读取 KiCad 原理图（新版 `.kicad_sch` 与旧版 `.sch`），默认沿子图加载整份设计，并按几何位置重新计算网络连接关系，因此不用安装 KiCad 就能列元件、追网络、找悬空引脚。Altium 的 `.SchDoc` 会先用插件自带的 `altium2kicad` 转换，再走同一套解析。

## 四个工具

### `kicad_sch_read`

读一个原理图。`pages` 可选 `design`（默认：沿子图合并整份设计）或 `root`（只读给定文件）。`view` 决定输出：

| `view` | 内容 |
| --- | --- |
| `summary`（默认） | 文件信息、统计、每个元件及其引脚、每个网络及其成员、多页设计额外列出 `pages (N)`、问题清单 |
| `components` | 每行一个元件，含封装与引脚→网络 |
| `nets` | 完整网表：每个网络、每个引脚、引脚功能与电气类型 |
| `net` | 指定网络（或名称包含 `net` 的所有网络）的详情 |
| `component` | 指定 `ref` 的元件详情：字段、位置、每个引脚所在网络 |
| `json` | 模型的 JSON 转储：文件信息、统计、带引脚的元件、网络、标签、子图框和问题清单；不含导线与连接点几何 |

`limit` 限制每个区块的条数。默认模式下，没有连接点、压在导线中段上的引脚保持未连接，并出现在 `problems` 的 `object-on-wire-span` 里（KiCad 本身要求那里有连接点）；`lenient` 会把它们直接连上，这条警告也随之消失。

### `kicad_sch_render`

把原理图画成 SVG：导线、连接点、无连接标记、来自库图形的元件外形、引脚、标签、子图框。`sheet` 按页路径（如 `/Sub2`）、页名或叶子文件名选择层级设计中的一页；单页文件可省略。**指定的页不存在时会报错并列出可用页**（`no page "…" in this design (pages: …)`），不再静默画出首页；`sheet` 省略或传空串仍表示根页。`width` 设置绘图宽度（像素，320–8000，默认 1600）。转换完 Altium 图纸后用它快速看一眼，不必打开 KiCad。

### `kicad_sch_export`

把加载的整份设计（或单页）导出为 KiCad 兼容网表和 CSV BOM。`.net` 是括号配对的合法 s-expression（此前每个节点多一个 `)`，导出文件无法被解析；1.3.1 已修复）。`out_dir` 默认原理图所在目录，文件名为 `{name}.net` 和 `{name}_bom.csv`；`netlist: false` 或 `bom: false` 可跳过对应文件，`pages` 与 `kicad_sch_read` 相同（默认 `design`，可选 `root`）。

### `altium_to_kicad`

用 `unpack.pl` + `convertschema.pl` 转换 Altium `.SchDoc`，给出转换步骤与日志要点，并附上与 `kicad_sch_read` 相同的 summary 报告；转换后的图纸按整份设计解析，因此会跟随转换出的子图。**转换步骤失败时会给出原因**，例如缺 Perl 时为 `FAILED unpack.pl: spawn failed: spawnSync perl ENOENT`。`parse: false` 可跳过解析，`lenient` 与读取工具同义。`pcb: true` 会额外运行 `convertpcb.pl`；插件只自动复制输入文件及同目录的 `.SchDoc`/`.SchLib`，所以 `.PcbDoc` 需要事先放在输出目录里。输出默认落在 `{输入目录}/{输入名}_kicad`，可用 `out_dir` 指定；多页图纸会生成多个 `.sch`，报告优先解析文件名以输入名开头的那个，否则取最大的。

## 多页设计

默认从给定根图纸加载整份层级：

- 局部标签命名为 `/{页路径}/{标签}`，分层标签同样带页路径；
- 全局标签与电源网络按名称跨页合并；
- 子页的分层标签与父页同名图页引脚连到同一网络；
- 位号与多单元摆放按每个图页实例解析，来源是 `(instances ...)`，旧文件用根级 `(symbol_instances ...)`；
- 对早于 2024 年原理图版本的文件复现 KiCad 7/8 的局部标签提升，并给出 `promoted-local-labels` 问题。

`pages: "root"` 保留原来的单文件行为。缺失子图文件、子图循环会作为 problems 报告，不会中止整份加载。

## 总线

总线成员展开覆盖 `A[3..0]` / `A[0..3]`、`{a b c}`、`top{a_xyz}` 与 `bus_alias`；成员可在同页与跨页连接。成员配对遵循 KiCad：向量成员按升序索引匹配，成组成员按本地名匹配（含 KiCad 的平铺索引回退），同时跨两条总线的网络取后声明总线的成员名，落在成员上的全局标签或全局电源引脚会把该成员重命名为驱动名。**单条向量最多展开 4096 个成员**；更大的范围（如 `A[0..1000000000]`）按普通标签文本处理，不做展开。`node test/bus-check.mjs` 校验 16 个由 KiCad 导出的总线网表。

## 连接关系怎么算

同一点上的对象归为同一网络：导线端点、引脚、连接点、标签、无连接标记、分层图引脚。标签可以贴在导线任意位置；引脚只在导线端点或连接点处相连。电源符号与隐藏的电源输入引脚按名称生成全局网络。没有名字的网络叫 `Net-(R1-Pad1)`，单脚网络叫 `unconnected-(R1-NAME-Pad1)`。

`summary` 报告末尾的 `problems` 常见条目有：重复位号、缺封装、未连接引脚、同网多名、只连到一个引脚的命名网络、悬空导线、压在导线中段却没有连接点的引脚或电源符号，以及 KiCad 7/8 的局部标签提升（`promoted-local-labels`）。每条都带严重度和代码。

## 需要的文件

- `.kicad_sch`：自包含，符号几何来自文件里的 `lib_symbols`。子图文件按根文件里记录的路径解析。
- `.sch`：需要同目录的 `.lib` 符号库（`{名字}-cache.lib` 优先）。缺了它仍能列元件，但引脚未知，报告会说明。

## 限制

- 自动生成的网络名保持 `-PadN` 形式；KiCad 在部分引脚名/单元字母场景下会使用不同写法（显式命名与总线派生的网络名是精确一致的）。
- 不转换 Altium 的 `.SchLib`/`.PcbLib` 库文件；只接受 `.SchDoc`/`.PcbDoc` 设计文件，遇到库文件会直接报错。
- 转换质量取决于上游 `altium2kicad`，转换日志要点会附在结果里。
- 大图纸用 `limit` 截断；需要更大的元件/网络数据转储时用 `view: "json"` 并调大 `limit`（仍不含导线几何）。
- 层级最多 200 个图页实例、24 层；循环与缺失子图文件会作为 problems 报告。
- 单条总线向量最多展开 4096 个成员，单条导线最多占用 4096 个连接桶；病态坐标改走包围盒过滤，不会卡死工具。

## 验证

`node test/suite.mjs` 用整份设计加载器回放 24 个 KiCad QA 网表用例，目前匹配 24/24；`node test/bus-check.mjs` 用 KiCad 9.0.9 导出的 16 个总线网表逐项比对，匹配 16/16；`node test/run.mjs` 覆盖 5 个单文件 QA 用例，10/10 项检查通过；`node test/export-check.mjs` 校验网表/BOM 形状并解析导出的网表；`node test/regression.mjs` 覆盖 1.3.1 的修复（12/12）；`node test/design-check.mjs <根图纸.kicad_sch>` 对照单份层级设计的网表，`node test/legacy-check.mjs <旧版.sch>` 校验旧版 fixture。`vias.SchDoc` 样例在 `test/toolcheck.mjs` 中覆盖 Altium → KiCad → 解析整条链路；该脚本需要 Perl，无 Perl 时 2 项 Altium 检查会以明确错误失败，其余套件不需要 Perl。`test/out/`、`test/fixtures/out/` 等生成目录在运行时创建，不进仓库。

更短的上手清单见 [`QUICKSTART.zh.md`](QUICKSTART.zh.md)。
