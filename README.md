# Fixpoint

**8051 单片机的 AI 开发环境** —— 一个窗口里完成「看工程树 / 写代码 / 真编译器诊断 / 生成 hex / 问 AI」。
编译器由**你本机已安装的工具链**完成（BYOK：本仓库不附带任何厂商文件）。

> Powered by **wangcangxing** · 中国国家版权局计算机软件著作权登记号：`2026SR1375540`（软著登字第18589821号）

## 下载安装包

到 [Releases](https://github.com/wangcangxing/fixpoint/releases) 下载 `Fixpoint-Setup-<版本>.exe`（NSIS 安装包，带开始菜单项与卸载程序）。
**未做代码签名** → 首次运行可能被 SmartScreen 拦一下（"更多信息 → 仍要运行"）。

> 最新正式安装包为 [Fixpoint v0.4.0](https://github.com/wangcangxing/fixpoint/releases/tag/v0.4.0)（`Fixpoint-Setup-0.4.0.exe`），新增 Proteus 原理图自动摆放/布线/连通性校验、直接读取已有工程（多段器件反解 + SDF 后备 + 图片理解回退），并包含串口监视、Proteus 仿真、七阶段流水线、UVSOCK 调试与 SDCC 适配等能力。

## 配套工具链

| 工具 | 仓库 / 位置 | 说明 |
| --- | --- | --- |
| [universal-flasher](https://github.com/wangcangxing/universal-flasher) | 独立仓库 | 多芯片烧录与串口监视器（6 种模式：`c51 / stm32-swd / stm32-isp / esp / wch / avr`，含 CLI 与 10 工具 MCP） |
| [proteus-bridge](https://github.com/wangcangxing/proteus-bridge) | 独立仓库 | Proteus `.pdsprj` 解析、网表检查与隔离仿真自动化桥接（CLI + MCP） |
| [Netnode](https://github.com/wangcangxing/netnode) | 独立仓库 | 独立零依赖 Proteus 风格经典原理图 EDA 与 8051 电路仿真器（30 器件、5 预设、4 通道逻辑分析仪、CLI + 8 工具 MCP） |
| [mcp-server-keil](./mcp-server-keil/) | 本仓库内置（`v0.5.0`） | 面向 Claude / Cursor / Antigravity 等外部客户端的 17 工具 stdio MCP 服务器 |

> 本机可选 BYOK 外部工具（不随安装包分发）：Keil C51（`UV4.exe` / `UV4.cdb` / `UVSC64.dll`）、SDCC、stcgal、Proteus 8 Professional。

## 功能

- **一个窗口**：工程树（Project / Target / Group / File / 头文件）＋ Monaco 编辑器 ＋ AI 面板 ＋ 问题列表
- **布局可调**：三栏左右拖动调宽；AI 回复区、底部问题面板可上下拖动调高（双击复位）；AI 面板可最小化成右侧竖条，点竖条恢复，尺寸与最小化状态会记住。工具栏按「工程动作 / 编译动作 / 运行状态」分组，文件标签显示当前路径与未保存状态，无文件时显示新建/打开引导
- **中英文界面**：工具栏右侧选择「中文 / English」，应用界面与常见操作反馈即时切换，无需重启；选择写入设置文件的 `ui.language`（`zh` / `en`），刷新或重启后继续保留。只翻译应用界面，不翻译模型回复、用户代码或工程内容；英文布局会为较长的工具栏标签、设置项标签与页签留出空间
- **真编译器闭环**：命令行编译 → 解析诊断（含链接错误）→ 点错误跳行 → hex 状态与打开所在目录
- **器件库**：直接读本机 Keil 的 `UV4.cdb`（1703 个 C51 器件 / 77 厂商），新建工程时可搜索选择，自动写入厂商、片上内存与头文件；AI 回答会带上当前器件参数和 SFR（查不到就明说，不编造）
- **AI 面板**：流式回答、**回答按 Markdown 渲染**（含语法高亮代码块和一键复制）、**回复里的代码块自动并排对比当前文件**（新增绿/删除红，`+N −M`），点"应用修改"才写回（写前自动备份）；支持复制最后回复、清空对话、停止生成（断开上游请求）
- **多轮对话**：按工程保存纯文本会话历史（不保存密钥、图片或设置），重启后继续上一轮；并发完成的回复按顺序追加、不互相覆盖，历史文件位于设置文件旁的 `chat-history/`，可在 AI 面板清空
- **多模型配置**：设置 → AI 后端里可以**添加多条模型**（名称 / 后端类型 / Base URL / 模型名 / 各自的 API Key），随时切换、编辑、删除；聊天、补全和"测试连接"都按当前选中的模型走。旧的单条配置会自动显示成第一条（`default`），不用重填
- **行内补全（Ghost text）**：前缀/后缀 FIM + 多行策略 + 去重/去围栏等后处理 + 前缀缓存（按 Continue 的一手语义实现，见 `keil-completion.mjs`）；**端点自动协商**（`keil-fim.mjs`）：DeepSeek 走官方的 `/beta/completions`（裸 `/completions` 会 400），没有 FIM 端点的后端自动降级到 `/chat/completions` 并显式关闭思考模式，同一前缀与后缀的并发请求只打一次上游，缓存不会跨不同光标后代码串答案；头文件修改后符号索引自动失效；**注入工程符号上下文**（`keil-completion-context.mjs`）：按光标附近的标识符排序相关函数、变量、SFR 与宏，并受字符/条数硬上限约束
- **技能（Skills）**：外挂 Markdown 技能（工程级/用户级/内置，按优先级覆盖；**默认与其他 agent 隔离，需显式开启共享**），可按 `/技能名` 点名；在「设置 → 技能」里用**文件/文件夹选择框**安装（`.md`/`.prompt`/`.zip` 或含 `SKILL.md` 的目录），不用手输路径
- **预设提示词**：外挂 JSON 文件（用户级/工程级/自定义，**内置仅在未配置或文件损坏时兜底**），可在设置里直接编辑
- **多工程工作区（`.uvmpw`）**：新建/打开/增删成员/一键全部编译；结构按 µVision 自己的 `project_mpw.xsd` 生成。编译串行排队，`/api/build/status` 与界面按钮会显示当前工程/工作区和排队数量
- **文件与工程命令**：新建文件（按扩展名填骨架）、打开任意文件、新建工程（生成 `.uvproj` + `main.c` + 从你本机拷 `STARTUP.A51`）、另存为、关闭文件
- **跟随外部改动**：别的编辑器/git 改了文件会自动读入；**你有未保存修改时只提示冲突、绝不覆盖**
- **Token 用量与花费**：分角色计量、有符号增量、按价格表估算
- **闭环流水线**：`inspect → build（UV4）→ artifact（hex 大小/SHA-256）→ flash（universal-flasher）→ 串口采集 → 回读校验（不一致时用 BL51 `.m51`/`.map` 定位到函数/变量符号与偏移）→ Proteus 虚拟仿真与 SDF 网表分析`，默认 dry-run，真实写硬件需人工触发；运行历史落盘可查（见下）
- **多模式烧录与回读**：通过同级仓库 [universal-flasher](https://github.com/wangcangxing/universal-flasher) 的 CLI 支持 6 种模式（`c51 / stm32-swd / stm32-isp / esp / wch / avr`），其中 `stm32-swd / stm32-isp / esp / avr` 支持回读校验；STC 8051 仍保留本机 stcgal 专用烧录弹层。烧录弹窗支持**按通道动态联动**（SWD 探针与基址、WCH USB/串口传输方式、ESP/AVR 独立安全提示与默认波特率）及按通道判定的串口占用互斥锁
- **串口监视与 Proteus 仿真**：串口开关/读取/发送/状态（真 COM 口）；通过同级仓库 [proteus-bridge](https://github.com/wangcangxing/proteus-bridge) 在隔离隐藏的 Proteus 实例上跑 `.pdsprj` 仿真、绑定固件、导出 Simulation Log 与 SDF 网表并分析（单节点网络、重复节点、未接入器件、MCU 引脚）；并支持**自动摆放元器件与自动布线**：把电路设计 JSON（schema `proteus811.design.v1`：parts / nets / terminals）离线编译为真实 `.pdsprj`（按符号真实外框摆放 + A* 迷宫布线：导线/干线/标签），再用真实 Proteus 导出 SDF 网表按连通性校验（短路 / 开路 / 缺引脚）；并支持**逆向直接读工程**（`keil_proteus_read_schematic`：`.pdsprj` → 可构建的 design JSON + 布局参考）；离线读不出来且用户需要结构化网表时，经用户审批可调用 `keil_proteus_read_schematic_via_sdf`（启动隔离隐藏 Proteus 导出原生 SDF 网表 → 仅连通性 design JSON，无坐标/封装）；仍读不出来时显式返回 `fallback:"image"` 并转向**图片理解**（让用户把 Proteus 原理图截图粘贴/拖入聊天，由模型直接看图分析）
- **内置零依赖 `fp51` 工具链**：自研净室 C51 预处理器、解析器、代码生成器、双趟 MCS-51 汇编器、Intel HEX 编解码器与 255 指令 CPU/外设仿真器（`fp51/` + `keil-fp51.mjs`）；无 Keil / SDCC 时 `compiler: 'auto'` 自动回退至 `fp51`，7 组程序与本机 Keil `UV4.exe` 差分一致。
- **虚拟开发板（Virtual Board）**：基于 `fp51` 仿真器的 `keil-vboard.mjs` + `/api/vboard/*` + `#vboard-modal` 弹窗，提供 8× LED、4× 按键、4 位共阳/共阴数码管、HD44780 LCD1602、UART 终端、引脚波形与寄存器实时面板，并暴露 7 个 `vboard_*` AI 工具。
- **嵌入式经典原理图编辑器**：基于 `keil-schematic.mjs` + `/api/schematic/*` + `#schematic-modal` 弹窗，支持 13 种经典器件（含 `JUNCTION` 节点）、6 态网表求解（`H/L/WH/WL/Z/X`）、实时 ERC、**手动正交折点布线**、**T 型节点原子拆线与撤销/重做**、`.fpcir.json` 工作区受限存取，以及 6 个 `schematic_*` AI 工具。
- **运行与错误日志**：零依赖 JSONL 循环缓冲日志（`keil-logger.mjs`，默认 `~/.keil-ai/logs/fixpoint.log`，支持 `FIXPOINT_LOG_FILE` 覆盖与 1 MB 轮转），自动采集 Electron 主进程崩溃/控制台告警与错误、服务端 `4xx`/`5xx` 与未捕获异常、前端全局错误与失败请求，并提供底部「日志 / Logs」页签（过滤、刷新、复制、清空、红点计数）及 `/api/logs*` 接口。
- **Netnode 无头桥接**：通过 `keil-netnode-bridge.mjs` 与 `/api/netnode/{status,run,compile-run}` 无头调用同级 [Netnode](https://github.com/wangcangxing/netnode) CLI 仿真 `.hex` 或 C51 源码（不弹 GUI，缺席时优雅降级）。
- **插件系统（DSH / Cordis 风格）**：插件 = 带 `name / inject / Config / apply` 的 ESM 模块，通过 `ctx.tools.register` 注册统一工具；内置 **12 个插件共 46 个工具**（编译器、C51 lint、内存映射、定时器、SFR 速查、流水线、工作区文件读写、UVSOCK 调试、串口、Proteus、虚拟开发板、经典原理图），`GET /api/plugins` / `/api/tools`，`POST /api/tools/call`；配置声明与校验、禁用与错误回滚、外部插件 opt-in（见下）
- **MCP 出口**：独立的 `mcp-server-keil/`（stdio MCP，v0.5.0，17 个工具）暴露编译、流水线、Proteus 仿真与原理图编译/读取、串口能力，与主应用共用同一份引擎实现
- **备份**：写文件前自动备份，备份目录可自定义（允许放在工程之外）

## 插件系统（DSH / Cordis 风格）

插件是普通 ESM 模块（或对象），形状参考 DeepSeek Harness / Cordis：

```js
export const name = 'my-plugin'          // kebab-case，全局唯一
export const description = '...'
export const inject = ['tools']          // 缺服务时不激活并报错
export const Config = {                  // 声明式配置（默认值/类型/说明 → config catalog）
  maxItems: { type: 'integer', default: 10, min: 1, description: '...' },
}
export function apply(ctx, config) {     // 同步 apply
  ctx.tools.register({
    name: 'my_tool',                     // 工具名用 snake_case
    description: '...',
    parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false },
    execute: async (args) => ({ ok: true }),
  })
  ctx.effect(() => { /* 卸载清理 */ })
}
```

约定与边界（`keil-plugin-host.mjs`，零依赖）：

- **单类型 JSON Schema**：`type` 只能是单个字符串，不支持 `["string","null"]` 这类联合数组（沿用 `@deepseek-ai/dsh-tools` 的限制；可空字段用 `""` 或省略 `required` 表示）。
- **配置与错误隔离**：`settings.plugins.config[插件名]` 覆盖 `Config` 默认值；未知键/类型错误会让该插件 `status:"error"` 并列在 `/api/plugins`，不影响其他插件；`apply` 抛错或注册重复工具时自动回滚已注册工具。
- **停用**：`settings.plugins.disabled: ["keil-pipeline"]`。
- **外部插件默认关闭**：`settings.plugins.loadExternal: true` 时才加载 `~/.keil-ai/plugins/*.mjs`（及 `plugins.dirs`）；**不会自动扫描工程目录**（打开别人的 `.uvproj` 不应执行任意 JS）。
- **HTTP 接口**：`GET /api/plugins`（插件状态、配置值、`configSchema`、工具目录）、`GET /api/tools?plugin=`、`POST /api/tools/call` `{ "name": "keil_lint_c51", "args": { "source": "..." } }`。改 `settings.plugins` 后下一次请求自动重建宿主。
- **内置插件**（`keil-builtin-plugins.mjs`，12 个插件 / 46 个工具）：`keil-build`（`keil_build` / `keil_doctor`）、`keil-c51-lint`（`keil_lint_c51`）、`keil-memory-map`（`keil_memory_map`）、`keil-timer-calc`（`keil_timer_calc`）、`keil-sfr-lookup`（`keil_sfr_lookup`）、`keil-pipeline`（`keil_pipeline_run` / `keil_pipeline_history`）、`keil-workspace`（`keil_read_file` / `keil_write_file` / `keil_patch_file` / `keil_grep`）、`keil-debug`（7 个 UVSOCK 调试工具）、`keil-serial`（`keil_serial_status` / `keil_serial_open` / `keil_serial_read` / `keil_serial_send` / `keil_serial_close`）、`keil-proteus`（9 个工具）、`keil-vboard`（7 个工具：`vboard_load` / `vboard_run` / `vboard_step` / `vboard_state` / `vboard_press_key` / `vboard_send_uart` / `vboard_read_lcd`）、`keil-schematic`（6 个工具：`schematic_get` / `schematic_set` / `schematic_add_wire` / `schematic_compile_run` / `schematic_interact` / `schematic_erc`）。`keil-build` 与 `dsh-plugin-keil`、`mcp-server-keil` 同名同契约；devtools 弹窗的「插件与工具 → 查看」直接展示宿主目录。
- **打包注意**：新增共享模块必须加入 `tools/package.mjs` 的 `ENGINES`（已含 `fp51/` 目录及 `keil-fp51.mjs`、`keil-vboard.mjs`、`keil-schematic.mjs`、`keil-logger.mjs`、`keil-netnode-bridge.mjs` 等，当前 `engines=48`）。

## 闭环流水线与硬件桥接

**七阶段流水线**（`keil-pipeline.mjs` 的 `runBuildFlashPipeline`，插件工具 `keil_pipeline_run`）：

1. **Inspect**：解析 `.uvproj`（器件、Target、`CreateHexFile`、源文件计数）
2. **Build**：调用本机 UV4 编译（可 `skipBuild`）
3. **Artifact Verify**：hex 是否存在、字节数与 SHA-256
4. **Flash**：走 `universal-flasher` CLI（默认 **`dryRun: true`**，只预览命令；真实写硬件需显式 `dryRun: false` 并人工触发）
5. **Serial Capture**：真烧录后可选自动打开串口采集 N ms 启动日志（阶段键 `serial`，参数 `serialCapture / serialPort / serialBaud / serialDurationMs / serialMaxLines`，dry-run 跳过）
6. **Read-back Verify**：仅对支持回读的模式且真烧录后执行（`c51` / `wch` 与 dry-run 自动跳过）；**回读不一致时，用工程 `Listings` 下的 BL51 `.m51` / `.map` 把首个差异地址映射到函数/变量符号与偏移**（例如 `0x00000005 → main+0x2`，`.m51` 带 `LINE#` 时还能给出行号）
7. **Proteus Simulation**：`proteus-bridge auto` 在隔离实例上仿真——绑定固件、读取 Simulation Log、导出 SDF 网表，并解析网表输出器件/网络/问题清单（单节点网络、重复节点、未接入器件、MCU 引脚）

报告 Markdown 章节固定为：`1. Project Inspect / 2. Build / 3. Artifact Verify / 4. Flash / 5. Serial Capture / 6. Read-back Verify / 7. Proteus Simulation`。

**桥接两个相邻仓库（进程边界，只复用其 CLI，不改对方代码）**：

- [universal-flasher](https://github.com/wangcangxing/universal-flasher)（`D:/program/universal-flasher`）：`flasher-cli.js list-modes / doctor / read / flash`；6 种模式 `c51 / stm32-swd / stm32-isp / esp / wch / avr`，其中 `stm32-swd / stm32-isp / esp / avr` 支持回读（read）。
- **Fixpoint 烧录弹窗按通道动态联动**（`keil-ide/public/index.html`、`keil-ide/public/app.js`、`keil-ide/routes/flash-routes.mjs`）：
  - **`stm32-swd`**：显示 SWD 探针选择器（`#flash-probe`，由 `/api/universal-flash/status` 的 `probes` 列表填充，保留「自动检测默认探针」）与可选烧录基址（`#flash-address`，占位提示 `0x08000000`）；隐藏 COM 口、波特率、STC 协议、DTR 自动复位与传输方式；提示 3.3V `SWDIO / SWCLK / GND` 接线，发起烧录时省略 `port` / `baud`，后端 `modeUsesSerial` 判定无需串口并绕过串口监控 409 占用锁。
  - **`wch`**：显示传输方式下拉（`#flash-transport`：`usb` 直连 / `serial` 串口 ISP）；仅在 `serial` 模式下显示 COM 口与波特率（默认 `115200`）；`usb` 模式下隐藏 COM 口并省略 `port` / `baud` 字段，后端绕过串口监控 409 锁。
  - **`esp` / `avr`**：显示串口、波特率与通道专属 3.3V / BOOT+EN / 供电电压安全提示；未手动修改波特率时，`esp` 自动补充并默认 `460800`（提供 `921600` 选项）并显示可选基址（`#flash-address`，占位 `0x0 (App 常用 0x10000)`），`avr` 默认 `115200` 并提示老款 Arduino Nano Bootloader 需选择 `57600`。
  - **`stm32-isp` / `c51` / `stc-native`**：显示对应 3.3V / `BOOT0=1` / 冷启动断电上电安全提示；`stm32-isp` 与 `c51` 默认波特率 `115200`，`stc-native` 独享协议（`#flash-protocol`）与 DTR 自动复位（`#flash-autoreset`）并在未记住波特率时回退 `115200`。
  - **结构与路由验证**：`keil-ide/verify/universal-flasher-unit.mjs` 包含 `index.html` DOM/div 平衡（`147/147`）与 `app.js` 动态联动、载荷字段、回落波特率结构断言；`keil-ide/verify/pipeline-unit.mjs` 验证 `modeUsesSerial` 对 `wch` `serial` 的 409 拦截与 `stm32-swd` / `wch` `usb` 绕过串口占用锁逻辑。
- [proteus-bridge](https://github.com/wangcangxing/proteus-bridge)（`D:/program/proteus-bridge`）：`node src/cli.mjs inspect|auto|build|verify|export-design|design validate|library --json`；真实 `.pdsprj` 是 ZIP 容器，先按文件头 `PK\x03\x04` 分流（旧 XML 工程才回退旧解析）。
- **Proteus 原理图编译与校验**（`keil-proteus-bridge.mjs` 新增 `buildProteusSchematicViaBridge` / `verifyProteusSchematicViaBridge` / `validateProteusDesignViaBridge` / `libraryProteusViaBridge`）：
  - 画新电路：`keil_proteus_library` 查器件与真实引脚名 → 写设计 JSON（`proteus811.design.v1`）→ `keil_proteus_design_validate` 离线校验 → `keil_proteus_build` 生成 `.pdsprj`（自动摆放 + A* 布线，不启动 Proteus）→ `keil_proteus_verify` 用真实 Proteus 导出 SDF 网表按连通性比对 → `keil_proteus_run` 仿真。
  - 读已有工程（两步后备 + 图片兜底）：① `keil_proteus_read_schematic` 直接离线反解 `.pdsprj`（返回 `design` + `stats` + `layout`；可再 `build`/`verify`）；解码失败时返回 `code:"PROJECT_UNREADABLE"`、`fallback:"image"`、`nextStep:"image-understanding"` 与明确 `instruction`。② 若用户需要结构化网表，经用户同意后调用 `keil_proteus_read_schematic_via_sdf`（给 `export-design` 追加 `--via-proteus`）：启动隔离隐藏 Proteus 导出原生 SDF 网表并转成**仅连通性** design JSON（`source:"sdf-netlist"`、`layout:null`，无坐标/布线/封装，可能缺 library/模型信息，warnings 随结果返回）；该工具**需要用户审批**。③ 若仍失败（或用户不同意），保留 `fallback:"image"` 与原文 `instruction`，系统提示要求模型告知用户「工程无法离线读取，已转向图片理解」并基于用户提供的原理图截图（聊天图片入口，粘贴/拖入）分析。
  - `build` / `verify` / `read_schematic_via_sdf` 写工程或启动 Proteus，**需要用户审批**；`design_validate` / `library` / `read_schematic`（离线读）只读离线，自动批准（离线行为与回退文案保持不变）。
  - `verify` 连通性不一致时 CLI 退出码为 1，桥接层仍保留完整 `{ ok: false, comparison }` 报告（不会被折叠成通用错误）。
- **自动发现顺序**：显式配置 / 环境变量（`UNIVERSAL_FLASHER_DIR` / `PROTEUS_BRIDGE_DIR`）→ 同级 `../universal-flasher` / `../proteus-bridge` → 打包目录 → `D:\program\...`。

**HTTP 路由**：`POST /api/pipeline/run`（JSON；带 `Accept: text/event-stream` 走 SSE。参数含 `mode`、`port`、`baud`、`dryRun`、`skipBuild`、`verify`、`serialCapture`、`serialPort`、`serialBaud`、`serialDurationMs`、`serialMaxLines`、`proteus`、`proteusSeconds`、`simulate` 等）；执行完成后自动保存历史并把 `runId` 写进结果。`GET /api/pipeline/runs?limit=`（列表）、`GET /api/pipeline/runs/<id>`（单条完整记录）。`POST /api/proteus/run`；`GET /api/proteus/status` 额外返回 `bridge` 信息；`POST /api/proteus/inspect` 对真实 ZIP 工程走 bridge。

**历史落盘**（`keil-pipeline-history.mjs`）：默认 `~/.keil-ai/pipeline-runs/<id>.json`；设置了 `KEIL_IDE_SETTINGS` 时落在设置文件旁的 `pipeline-runs/`；可用 `KEIL_PIPELINE_RUNS_DIR` 覆盖。单条含 `summary` 与截断后的完整 `report`。另提供 `keil_pipeline_history` 工具（list / get / compare）。

**自愈循环库**（`keil-pipeline-loop.mjs`，不含 AI，供上层 agent/调用方接入）：`summarizePipelineFailure(report)` 生成失败诊断摘要（失败阶段、首个失败、可复现 `signature`、verify 的 `firstMismatch` + 符号位置）；`runPipelineWithRepair({ runPipeline, repair, maxAttempts = 3, signal, onEvent })` 有界重试（`maxAttempts` 夹在 1..5），注入 repair 回调，停止原因枚举 `passed | cancelled | repeated-failure | max-attempts | no-progress | repair-error`。

**MCP 服务器**（`mcp-server-keil/`，独立 stdio MCP，`@modelcontextprotocol/sdk`）：版本 **0.5.0**，共 **17 个工具**：`keil_build`、`keil_doctor`、`keil_pipeline_run`、`keil_proteus_status / inspect / run / build / verify / design_validate / library / read_schematic / read_schematic_via_sdf`、`keil_serial_status / open / read / send / close`。`node verify/handshake.mjs` 用真实 MCP 客户端握手，13 项全 PASS（详见 `mcp-server-keil/README.md`）。

## 目录结构

```
keil-ide/            桌面应用（Electron 壳 + HTTP 宿主 + 前端）
  public/            页面（index.html / app.js / style.css）
  routes/            HTTP 路由拆分（烧录/流水线、串口、Proteus、插件…）
  skills/            内置技能
  prompts.json       内置预设提示词（种子）
  verify/            验收脚本（可与真实工具链联动；截图不入库）
mcp-server-keil/     独立 stdio MCP 服务器（v0.5.0，17 个工具）＋ verify/handshake.mjs
dsh-plugin-keil/     DSH 插件桥
keil-*.mjs           与界面无关的引擎模块（编译/符号/补全/流水线/桥接/串口/网表/自愈循环/插件宿主…）
tools/               打包、图标、安装包构建脚本、run-checks.mjs、e2e-virtual.mjs
demo/                一个可直接编译的示例工程
assets/              图标
```

## 从源码运行

1. 装好你自己的 8051 工具链（本程序通过注册表/常见路径自动发现 `UV4.exe`，也可在设置里指定）
2. `cd keil-ide && pnpm install`
3. 双击 `keil-ide/Fixpoint.cmd`（或 `pnpm start`）

开发模式：`cd keil-ide && pnpm dev` → 浏览器打开 http://127.0.0.1:4870/

改完代码跑 `npm run check`（或 `node tools/run-checks.mjs`）：语法层 `node --check` 全部自有 `.mjs`，单元层跑 `keil-ide/verify/*-unit.mjs`（纯 Node、不需要 Keil 或密钥），静态约定层守几条历史坑（Monaco loader、CSP、密钥脱敏、HTML 开闭平衡）。CI 里同一命令。当前基线：**85 passed, 0 failed, 0 warnings**。

不碰真实硬件的虚拟端到端验收（可选 `--no-proteus`、`--keep`）：

```bash
node tools/e2e-virtual.mjs
```

它在临时目录复制 `demo/` → 真实 UV4 编译 → 假烧录器回读 + 假串口采集 → 真实隔离 Proteus 仿真 + SDF 网表分析 → 历史落盘 → 演示「回读错字节 → 符号定位 `main+0x2` → repair → 第二轮通过」的自愈循环。最近实测 PASS，退出后无 `PDS.EXE` 残留。

### 界面语言与英文布局验证

在仓库根目录运行：

```bash
node --test keil-ide/verify/i18n-unit.mjs   # 翻译词典、语言切换与翻译范围单元测试
node tools/run-checks.mjs                  # 完整检查
```

启动 `cd keil-ide && pnpm dev` 后，在 http://127.0.0.1:4870/ 切换工具栏语言：确认菜单、按钮、设置页与操作反馈立即变为英文，同时模型回复、代码和工程内容保持原样；检查工具栏、设置弹窗与 AI 面板在英文下没有文字截断或重叠。刷新页面或重启应用后应保留所选语言；`settings.json` 中对应 `ui.language` 为 `zh` 或 `en`。

## 打包与安装包

```powershell
node tools/package.mjs                     # 暂存出自包含副本 → build/app
# 1) 正规打包（带图标与 exe 元数据）
npx @electron/packager@18 build/app Fixpoint --platform=win32 --arch=x64 `
  --out=build/dist-packager --overwrite --asar --prune --app-version=0.4.0 `
  --electron-version=<你的 electron 版本> --icon=assets/fixpoint.ico
# 2) 安装包（NSIS）
npx electron-builder@25 --prepackaged build/dist-packager/Fixpoint-win32-x64 `
  --config tools/electron-builder.json --win nsis --x64
```

- `tools/package.mjs` 的 `ENGINES` 已加入本轮新引擎（`keil-fp51.mjs`、`keil-vboard.mjs`、`keil-schematic.mjs`、`keil-logger.mjs`、`keil-netnode-bridge.mjs` 并递归复制 `fp51/`），当前 stage 输出 `engines=48`，重跑正常；`build/app` 已刷新暂存。
- 当前最新安装包为 `Fixpoint-Setup-0.4.0.exe`（已发布至 [GitHub Releases](https://github.com/wangcangxing/fixpoint/releases/tag/v0.4.0)，附 `.blockmap` 与 `latest.yml`）；本地如需重建，按上方两步执行即可。

## 已知边界

- **只支持 Windows**（原生对话框、注册表发现编译器、资源管理器定位都依赖 Windows）
- 未做代码签名；未做自动更新
- 烧录：本机 stcgal 的 **STC 8051 串口 ISP** 弹层保留；同时通过 `universal-flasher` 支持 `c51 / stm32-swd / stm32-isp / esp / wch / avr` 6 种模式（其中 `stm32-swd / stm32-isp / esp / avr` 支持回读）。**真实烧录、真实芯片回读与真实串口（真 COM 口）尚未做真机验证**（用户已明确暂缓真机验证）；现有验证基于假烧录器 / 假串口 / 真实 UV4 / 真实隔离 Proteus 虚拟仿真
- **只实测了部分样例**：集成与真实仿真验证覆盖 `LCD1602.pdsprj + demo/Objects/led.hex` 等样例，未覆盖所有工程
- **SDF 网表分析的边界**：无法判断「器件引脚全集 / 多驱动 / 引脚冲突」，只报数据能支撑的问题（单节点网络、重复节点、未接入器件、MCU 引脚）
- 器件库读自你本机 Keil（本机为 2017 年版），**不含 STC / STC15 / N76E003**；这类芯片请选兼容的 `AT89C52`

## 许可证与软件著作权

- **计算机软件著作权登记**（中华人民共和国国家版权局颁证，经中国版权保护中心审核）：
  - 软件名称：`Fixpoint嵌入式智能辅助开发软件`（简称：`Fixpoint`）`V1.0`
  - 登记号：`2026SR1375540`
  - 证书号：`软著登字第18589821号`
  - 登记日期：`2026年12月22日`（原始取得，全部权利）
- 本仓库源代码采用 [PolyForm Noncommercial License 1.0.0](./LICENSE) 授权：个人学习、研究、实验等**非商业用途**可免费使用。
- **商业用途**（企业内部生产经营、对外收费服务、集成进商业产品等）须另行取得书面商业授权，详见 [COMMERCIAL-LICENSE.md](./COMMERCIAL-LICENSE.md)。
- 授权与商务联系：`wangcangxing@126.com`
- 第三方组件（Monaco Editor、Electron）按各自的 MIT 许可证授权，不受本仓库许可证影响。

## 致谢

- [Monaco Editor](https://github.com/microsoft/monaco-editor)（MIT）—— 编辑器
- [Electron](https://github.com/electron/electron)（MIT）—— 桌面壳
- 行内补全的**算法语义**参考了 [Continue](https://github.com/continuedev/continue)（Apache-2.0）的公开实现思路，本仓库为独立重写
