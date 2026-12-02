# KiCad / Altium 原理图快速上手

本页属于 [`dsh-kicad-sch`](https://github.com/550AW/dsh-kicad-sch) 仓库 · 版本 1.3.1。安装方式与依赖见仓库根目录的 `README.md`；Altium 转换额外需要 `PATH` 上有 `perl`（或设置 `DSH_PERL`）。

把原理图文件交给 agent 后，用自然语言说明要做什么即可。下面四个工具覆盖读取、渲染、导出和 Altium 转换；参数名可直接照抄。

## 四个工具

- `kicad_sch_read`：读一个 `.kicad_sch` 或旧版 `.sch`，默认沿子图加载整份设计（`pages: "root"` 只读给定文件），按导线与引脚坐标重算网络，返回元件、引脚、网表、标签、子图框和 `problems`。`view` 可选 `summary`（默认）、`components`、`nets`、`net`、`component`、`json`；`net` 和 `component` 分别要传 `net`、`ref`，`limit` 限制每个区块的条数（1–2000）。旧版 `.sch` 需要同目录的 `.lib` 符号库，否则能列元件但引脚未知。
- `kicad_sch_render`：把原理图画成独立 SVG，包含导线、连接点、无连接标记、元件外形、引脚、标签和子图框。默认写到原理图同目录的同名 `.svg`；`out` 指定输出文件，`sheet` 按页路径、页名或叶子文件名选一页（**指定的页不存在会报错并列出可用页**），`width` 指定宽度（320–8000，默认 1600）。
- `kicad_sch_export`：把整份设计（或 `pages: "root"` 的单页）导出为 `{文件名}.net` 网表和 `{文件名}_bom.csv` BOM；导出的 `.net` 是括号配对的合法 KiCad 网表，可被 KiCad 或 `lib/sexpr.js` 直接解析。`out_dir` 指定目录（默认原理图所在目录），`netlist`/`bom` 设为 `false` 可跳过对应文件。
- `altium_to_kicad`：先用插件自带的 altium2kicad（`unpack.pl` + `convertschema.pl`）把 Altium `.SchDoc` 转成 KiCad 旧版 `.sch`，再解析并给出与 `kicad_sch_read` 相同的 summary 报告。步骤失败时会写明原因（例如缺 Perl 时 `FAILED unpack.pl: spawn failed: spawnSync perl ENOENT`）。默认输出到 `{输入目录}/{输入名}_kicad`，`out_dir` 可改；`parse: false` 只看转换结果，`lenient: true` 放宽连接规则，`pcb: true` 额外运行 `convertpcb.pl`（先把 `.PcbDoc` 放进 `out_dir`）。

多页设计默认加载整份设计；`summary` 会列出 `pages (N)`，局部标签按 `/{页路径}/{标签}` 命名，全局标签与电源网络按名称跨页合并。`pages: "root"` 只读给定文件。

## 复制即用的例子

### 1. Altium `.SchDoc` → 转换 + 报告

```text
用 altium_to_kicad 转换 <图纸目录>\Main.SchDoc，out_dir 设为 <图纸目录>\main_kicad，然后给我转换步骤和 summary 报告。
```

### 2. `.kicad_sch` 网表

```text
用 kicad_sch_read 读 <图纸目录>\Main.kicad_sch，view 设为 nets，limit 设为 2000，把完整网表给我。
```

### 3. 渲染 SVG

```text
用 kicad_sch_render 把 <图纸目录>\Main.kicad_sch 画成 SVG，out 设为 <图纸目录>\Main.svg，width 设为 2000。
```

### 4. 导出网表 + BOM

```text
用 kicad_sch_export 导出 <图纸目录>\Main.kicad_sch，out_dir 设为 <图纸目录>\export，netlist 和 bom 都要。
```

## 报告里的 `problems`

`summary` 报告（以及 `altium_to_kicad` 的解析结果）末尾可能有 `problems`；`components`、`nets` 等视图不包含它。每条都带严重度（`error`、`warning`、`info`）和代码，常见的有：

- `duplicate-reference`：位号重复。
- `missing-footprint`：非电源元件没有封装。
- `unconnected-pins`：有引脚没有接到任何网络。
- `multiple-net-names`：同一个网络带了多个标签。
- `single-pin-nets`：带标签的网络只连到一个引脚。
- `dangling-wires`：导线没有接到任何引脚或标签。
- `object-on-wire-span`：引脚或电源符号压在导线中段，但那里没有连接点；默认按未连接处理。
- `promoted-local-labels`：KiCad 7/8 的局部标签提升为全局标签；这是 info。

`lenient: true` 会把 `object-on-wire-span` 里的对象直接连上，这条警告随之消失；它不会为每次合并单独输出记录。

## 已知限制

- 总线成员展开与配对遵循 KiCad：`A[3..0]`、`{a b c}`、`top{a_xyz}`、`bus_alias` 可展开，同页/跨页成员按 KiCad 规则配对命名（全局标签/全局电源引脚会把成员重命名为无页路径名）。单条向量最多展开 4096 个成员，超过上限（如 `A[0..1000000000]`）按普通标签文本处理；单条导线最多占用 4096 个连接桶，病态坐标走包围盒过滤，不会卡死。`node test/bus-check.mjs` 比对 16 个由 KiCad 导出的总线网表，全部匹配；回归套件仍匹配 24/24 份 KiCad QA 网表（单文件套件 10/10 项检查）。
- 不转换 Altium 的 `.SchLib`/`.PcbLib` 库文件；只接受 `.SchDoc`/`.PcbDoc` 设计文件，遇到库文件会直接报错。
- 转换质量取决于上游 `altium2kicad`；转换日志要点会附在结果里。
- 仓库整体 MIT；内置的 `tools/altium2kicad` 为上游 GPL-2.0（单独许可证在该目录内），其余没有第三方依赖或运行构建步骤。
