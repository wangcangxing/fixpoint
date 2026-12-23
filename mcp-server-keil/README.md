# keil-c51-mcp-server

一个 **标准 MCP 服务器**（stdio transport），把 Keil C51 / uVision 编译、Build→Flash→Verify 闭环流水线、Proteus 仿真桥与串口监视能力暴露给任何 MCP 客户端。当前版本 **0.5.0**，共 **17 个工具**。

Keil 相关逻辑**不在这个包里**：它来自同工作区的 `../keil-core.mjs`、`../keil-pipeline.mjs`、`../keil-proteus-bridge.mjs`、`../keil-serial-monitor.mjs`，与主应用插件共用同一份实现（避免两份实现漂移）。这里只有传输层与工具注册。

## 工具（17 个）

| 工具 | 作用与关键参数 |
|---|---|
| `keil_build` | `UV4 -b/-r/-c` 编译/重编译/清理工程；入参 `project`、`mode?`（build/rebuild/clean）、`target?`；返回结构化诊断（`file`/`line`/`code`/`message`）与本次实际参与翻译的文件。 |
| `keil_doctor` | 只读检查工具链：UV4.exe 解析结果与来源、C51 安装路径与版本、尝试过的候选路径。 |
| `keil_pipeline_run` | 闭环流水线：工程检查 → 可选 UV4 编译 → hex 产物校验 → 烧录（或 dry-run 预览）→ 回读校验 → 可选 Proteus 仿真与网表分析。入参：`project?`、`filePath?`、`mode?`（空则默认 `c51`）、`port?`、`baud?`、`dryRun?`（**默认 `true`**）、`skipBuild?`（默认 `false`）、`verify?`（默认 `true`，dry-run 自动跳过）、`simulate?`（默认 `true`，dry-run 下除非显式 `true` 否则跳过）、`proteus?`（`.pdsprj`）、`proteusSeconds?`（默认 `3`，范围 0..300）。返回 `reportMarkdown` 报告正文 + 末尾单行 JSON 摘要（`ok`/`dryRun`/`mode`/各阶段状态）；阶段失败仍是正常文本返回，只有抛异常才是 `isError`。 |
| `keil_proteus_status` | 无参、只读：调用 `discoverProteusBridge`，返回 `linked`、`root`、`cliPath`、`pdsAvailable`、`pdsPath`、`python` 等 JSON。 |
| `keil_proteus_inspect` | `{ project }`：离线读取 `.pdsprj`（ZIP）元数据、固件工程、MCU、时钟等；不启动 Proteus、不改文件。失败返回 `isError: true` 且文本为含 `error` 的 JSON。 |
| `keil_proteus_read_schematic` | `{ project }`：离线直接读已有 `.pdsprj`（反解为 `design` + `stats` + `layout`，`source:"project"`）；不启动 Proteus。读不出来时返回 `isError: true` 且文本含 `code:"PROJECT_UNREADABLE"`、`fallback:"image"`、`nextStep:"image-understanding"`、`instruction`，显式要求转向图片理解（让用户提供原理图截图或分析已附图片）。 |
| `keil_proteus_read_schematic_via_sdf` | `{ project }`：离线读不出来时的结构化后备（内部给 `export-design` 加 `--via-proteus`）：启动隔离隐藏 Proteus（只操作工程副本）导出原生 SDF 网表并转成**仅连通性** design JSON（`source:"sdf-netlist"`、`layout:null`，无坐标/布线/封装，可能缺 library/模型信息，带 `warnings`）。仍失败时返回 `isError: true` 且文本含 `fallback:"image"`、`nextStep:"image-understanding"`、`instruction`（可选 `sdfError` 说明 SDF 后备失败原因）。**会启动真实隐藏 Proteus 进程**。 |
| `keil_proteus_design_validate` | `{ design, exe? }`：离线校验设计 JSON（`proteus811.design.v1`）的未知位号、孤立引脚、一脚多网、重名网络；不启动 Proteus、不写文件。 |
| `keil_proteus_library` | `{ action: "search" \| "pins", query? / device?, library?, limit?, exe? }`：离线查询本机 Proteus 器件库——`search` 按关键词返回器件名与库名，`pins` 返回真实引脚名（写设计前先确认引脚）。 |
| `keil_proteus_build` | `{ design, out?, template?, title?, labelFallback?, exe? }`：离线把设计 JSON 编译为真实 `.pdsprj`（按符号真实外框自动摆放 + A* 布线：导线/干线/标签），不启动 Proteus；返回统计、逐网络报告与保留电源名警告。 |
| `keil_proteus_verify` | `{ project, design, template?, workdir?, exe? }`：在隔离隐藏的 Proteus 实例打开工程副本，导出原生 SDF 网表并与设计逻辑网表按连通性比对（器件、逐网络引脚闭包、短路/开路）；不一致时返回 `isError: true` 且文本含完整 `comparison` JSON。 |
| `keil_proteus_run` | `{ project, firmware?, seconds?（默认 3，0..300）, mcu?（默认 U1）, exe? }`：在隔离隐藏的 Proteus 实例上仿真（工程副本，不触碰桌面与原始工程），可绑定 firmware。先校验 `project` 与（若提供）`firmware` 存在，不存在直接 `isError`。返回 JSON：`ok`、`firmware`（`applied`/`in_netlist`）、`simulation`、`log`（总行数 + 前 20 行）、`errors`、`warnings`；失败为 `isError`。 |
| `keil_serial_status` | 无参、只读：返回 `ports`、`connected`、`port`、`baudRate`、`friendlyMessage` 等 JSON（不打开串口）。 |
| `keil_serial_open` | `{ port, baudRate?（默认 115200，300..921600） }`：通过 PowerShell/.NET `SerialPort` 子进程真实打开 COM 口，返回连接状态；端口名非法或已占用时报错。 |
| `keil_serial_read` | `{ limit?（1..500，默认 100）, sinceTs?（默认 0）, waitMs?（0..5000，默认 0） }`：读取串口缓冲行；`sinceTs` 接上次 `lastTs` 只取新行，`waitMs` 等待新输出。返回 `{ ok, connected, port, baudRate, total, returned, lines, lastTs }`。 |
| `keil_serial_send` | `{ text, appendNewline?（默认 true） }`：向已打开串口发送文本；未连接返回 `isError`。 |
| `keil_serial_close` | 无参：关闭串口监视器并释放 COM 口；未打开时也安全。 |

所有工具均用 `try/catch` 包裹：成功返回可读文本或 JSON 文本；错误返回 `isError: true` 的文本（流水线内部阶段失败除外，按上文以报告文本返回）。

## 安全默认与边界

- **`keil_pipeline_run` 默认 `dryRun: true`**：只做工程检查、产物校验与烧录命令预览，**绝不写硬件**；只有显式传 `dryRun: false` 才会真实烧录。dry-run 下 `verify` 自动跳过；`simulate` 在 dry-run 下除非显式 `simulate: true`，否则跳过。
- **真实 Proteus 启动**：`keil_proteus_run`、`keil_proteus_verify` 与 `keil_proteus_read_schematic_via_sdf` 在 bridge 与 PDS.EXE 可用时会启动隐藏的隔离 Proteus 实例（只操作工程副本）；`keil_proteus_status` / `keil_proteus_inspect` / `keil_proteus_read_schematic`（离线读）/ `keil_proteus_design_validate` / `keil_proteus_library` 为只读、不启动 Proteus；`keil_proteus_build` 会写出 `.pdsprj` 但不启动 Proteus。两步读取后备：先 `keil_proteus_read_schematic` 离线读；失败且需要结构化网表时再用 `keil_proteus_read_schematic_via_sdf`（仅连通性，无坐标/封装）；仍失败则走图片理解兜底（`fallback:"image"`）。
- **真实串口访问**：`keil_serial_open` / `keil_serial_send` 会真实打开并写 COM 口，仅在用户明确要求时调用；`keil_serial_status` / `keil_serial_read` 只读，不打开串口。串口实现依赖 Windows PowerShell/.NET `System.IO.Ports`。
- 服务器本身不修改任何工程源文件；除上述显式操作外无其他副作用。

## 运行

```
node server.mjs
```

它按 MCP 规范使用 **stdio**：`stdout` 只承载协议帧，诊断信息走 `stderr`。

依赖：`@modelcontextprotocol/sdk ^1.32.1` 与 `zod ^4`（与主应用 SDK 桥接同一主版本；依赖已装在 `node_modules`，无需重装。注意 SDK 1.32 内部使用 `zod/v4`，不要把 zod 钉在 3.x）。

## 验证（真实客户端握手）

```
node verify/handshake.mjs ["D:\path\to\project.uvproj"]
```

验证器是一个**真实的 MCP 客户端**（官方 SDK，通过**真实 stdio 管道**与服务器握手：`initialize` → `tools/list` → `tools/call`），检查：

- `tools/list` 返回全部 17 个工具（排序后与预期数组完全一致）；`keil_build` 与 `keil_proteus_build / verify / read_schematic / read_schematic_via_sdf / library` 的 `inputSchema` 声明与必填字段正确；
- `keil_doctor` 能解析 UV4.exe 并报告 C51 版本；
- `keil_proteus_status` 返回含布尔 `linked` 字段的 JSON；
- `keil_serial_status` 返回含 `ports` / `friendlyMessage` 的 JSON（不依赖有硬件）；
- `keil_serial_read` 在未打开串口时返回 `ok: true` 且 `lines` 为数组（无需硬件）；
- `keil_pipeline_run` 以不存在文件做 dry-run（`dryRun: true, skipBuild: true, verify: false, simulate: false`）返回报告文本与末尾 JSON 摘要（含 `ok`、`dryRun: true`、`stages`），不崩溃、非协议错误；
- 可选传入真实工程时执行 `keil_build` 并检查构建结果与 ERRORLEVEL；再用无效路径验证 `isError` 与真实原因（`project file not found`，而非裸 `spawn ... ENOENT`）。

### 验证记录（2026-12-23）

执行 `node verify/handshake.mjs`（未传工程参数），结果：**13 项检查全部 PASS，`ALL CHECKS PASSED`**（退出码 0）。服务器握手版本 `{"name":"keil-c51","version":"0.5.0"}`。要点：

- `tools/list` 返回全部 17 个工具名（排序后与预期数组完全一致，含 `keil_proteus_read_schematic_via_sdf`）；`keil_build` 的 `inputSchema` 声明 `project/mode/target` 且必填仅 `project`；`keil_proteus_build / verify / read_schematic / read_schematic_via_sdf / library` 必填字段分别为 `design`、`project+design`、`project`、`project`、`action`；
- `keil_doctor`：`UV4.exe: E:\qrs\software\UV4\UV4.exe (via registry)`，`C51 install: E:\qrs\software\C51  version: V9.57`；
- `keil_proteus_status`：返回 JSON，`linked: true`、`root: D:\program\proteus-bridge`、`pdsAvailable: true`、`python: "python"`；
- `keil_serial_status`：只读返回 JSON，检测到 6 个串口（COM1/COM5..COM9）、`connected: false`、`friendlyMessage` 正常；
- `keil_serial_read`（未打开串口）：返回 `{"ok":true,"connected":false,"lines":[]...}`；
- `keil_pipeline_run`（`filePath: C:/nonexistent-keil-test.hex`，dry-run）：正常返回 Markdown 报告（Status: FAIL）与末尾单行 JSON 摘要（`dryRun: true`、`stages` 含 inspect/build/artifact/flash/serial/verify/simulate），未崩溃、非协议错误；其中 flash 阶段因缺 `port` 报 `c51 模式需要提供 port (如 COM3)` 并如实标记为 FAIL，属于阶段内失败文本返回；
- `keil_build` 无效路径：`isError: true`，文本 `keil_build failed: project file not found: Z:\definitely\missing.uvproj`（不是裸 `spawn ENOENT`）。

本次未传入真实 `.uvproj`，因此可选的真实编译分支未执行；未测试真实烧录/回读、真实串口打开/收发、真实 `keil_proteus_run` 仿真与 `keil_proteus_read_schematic_via_sdf` 的真实 Proteus 启动（均按安全边界避免触发）。

## 接入 DSH（**尚未完成，也未验证**）

DSH 侧需要 MCP 客户端桥接插件。本机现状（此前实测）：

- `plugin_manager list_bundles` 的 11 个 bundle 里**没有** MCP 客户端；
- `@deepseek-ai/dsh-mcp-client` 存在于 npm：`dist-tags` 为 `latest=0.0.1-rc.1`、**`next=0.2.0-rc.2`**（与本机 DSH 同版本）；
- 但它声明的 `peerDependencies` 是 `^0.0.1-rc.1`（`cordis` / `dsh-tools` / `dsh-llm` / `dsh-subprocess` / `dsh-invariants`），**与本机 `0.2.0-rc.2` 不匹配**，安装大概率需要「版本豁免」——DSH 对该操作的原话是可能崩溃与数据丢失。

因此配置片段（`serverName` / `transport` / `command` / `args` / `env` 这类字段形状）来自外部项目的 README，**尚未在本机核对**；正确做法是安装桥接插件后用 `cordis_inspect_query` 的 `Config` provider 读它真实的 config schema 再填。

安装完成后的启动命令形状预计为：

```
command: <bundled node.exe>
args:    ["D:/program/keil-ai-loop/mcp-server-keil/server.mjs"]
env:     { KEIL_UV4_PATH: "E:/qrs/software/UV4/UV4.exe" }   # 可选，缺省走注册表发现
```

## 已知边界

- 只测过 C51（`.uvproj`）；MDK/ARM、`.uvprojx`、`-f` 烧录、`-d` 调试、UVSOCK 均**未测**。
- 握手测试**不**调用真实硬件：不烧录、不打开真实串口、不启动真实 Proteus 仿真；`keil_pipeline_run` 仅覆盖 dry-run 路径，`keil_proteus_run` 仅覆盖参数校验与 bridge 缺失路径（真实仿真、真实烧录与回读、真实串口打开/收发的行为未在本轮握手测试中验证）；`keil_proteus_build` / `verify` 的真实 Proteus 闭环由 `keil-ai-loop` 侧测试与手工验证覆盖。
- `keil_proteus_run` 的 `firmware` 为可选；若提供则必须存在。未提供时桥接 CLI 仅在不绑定固件的情况下运行仿真（不自动推导 Keil 工程 hex）。
