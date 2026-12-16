# Fixpoint

**8051 单片机的 AI 开发环境** —— 一个窗口里完成「看工程树 / 写代码 / 真编译器诊断 / 生成 hex / 问 AI」。
编译器由**你本机已安装的工具链**完成（BYOK：本仓库不附带任何厂商文件）。

> Powered by **wangcangxing**

## 下载安装包

到 [Releases](https://github.com/wangcangxing/fixpoint/releases) 下载 `Fixpoint-Setup-<版本>.exe`（NSIS 安装包，带开始菜单项与卸载程序）。
**未做代码签名** → 首次运行可能被 SmartScreen 拦一下（"更多信息 → 仍要运行"）。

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
- **插件系统（DSH / Cordis 风格）**：插件 = 带 `name / inject / Config / apply` 的 ESM 模块，通过 `ctx.tools.register` 注册统一工具；内置 6 个插件（编译器、C51 lint、内存映射、定时器、SFR 速查、流水线）共 7 个工具，`GET /api/plugins` / `/api/tools`，`POST /api/tools/call`；配置声明与校验、禁用与错误回滚、外部插件 opt-in（见下）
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
- **内置插件**（`keil-builtin-plugins.mjs`）：`keil-build`（`keil_build` / `keil_doctor`，与 `dsh-plugin-keil`、`mcp-server-keil` 同名同契约）、`keil-c51-lint`、`keil-memory-map`、`keil-timer-calc`、`keil-sfr-lookup`、`keil-pipeline`。devtools 弹窗的「插件与工具 → 查看」直接展示宿主目录。
- **打包注意**：新增共享模块必须加入 `tools/package.mjs` 的 `ENGINES`（`keil-plugin-host.mjs`、`keil-builtin-plugins.mjs` 已加入）。

## 目录结构

```
keil-ide/            桌面应用（Electron 壳 + HTTP 宿主 + 前端）
  public/            页面（index.html / app.js / style.css）
  skills/            内置技能
  prompts.json       内置预设提示词（种子）
  verify/            验收脚本（可与真实工具链联动；截图不入库）
keil-*.mjs           与界面无关的引擎模块（编译/符号/补全/技能/计量/器件库/工作区/插件宿主…）
tools/               打包、图标、安装包构建脚本
demo/                一个可直接编译的示例工程
assets/              图标
```

## 从源码运行

1. 装好你自己的 8051 工具链（本程序通过注册表/常见路径自动发现 `UV4.exe`，也可在设置里指定）
2. `cd keil-ide && pnpm install`
3. 双击 `keil-ide/Fixpoint.cmd`（或 `pnpm start`）

开发模式：`cd keil-ide && pnpm dev` → 浏览器打开 http://127.0.0.1:4870/

改完代码跑 `npm run check`（或 `node tools/run-checks.mjs`）：语法层 `node --check` 全部自有 `.mjs`，单元层跑 `keil-ide/verify/*-unit.mjs`（纯 Node、不需要 Keil 或密钥），静态约定层守几条历史坑（Monaco loader、CSP、密钥脱敏、HTML 开闭平衡）。CI 里同一命令。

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
  --out=build/dist-packager --overwrite --asar --prune --app-version=0.1.0 `
  --electron-version=<你的 electron 版本> --icon=assets/fixpoint.ico
# 2) 安装包（NSIS）
npx electron-builder@25 --prepackaged build/dist-packager/Fixpoint-win32-x64 `
  --config tools/electron-builder.json --win nsis --x64
```

## 已知边界

- **只支持 Windows**（原生对话框、注册表发现编译器、资源管理器定位都依赖 Windows）
- 未做代码签名；未做自动更新
- 烧录支持 **STC 8051 串口 ISP**（工具栏「烧录」，用你本机的 stcgal；详见 `keil-ide/README.md`）；STM32 与 UVSOCK 烧录未提供
- 器件库读自你本机 Keil（本机为 2017 年版），**不含 STC / STC15 / N76E003**；这类芯片请选兼容的 `AT89C52`
- **本仓库尚未选择开源许可证**：在补充许可证之前，默认保留所有权利，请勿直接复用代码。

## 致谢

- [Monaco Editor](https://github.com/microsoft/monaco-editor)（MIT）—— 编辑器
- [Electron](https://github.com/electron/electron)（MIT）—— 桌面壳
- 行内补全的**算法语义**参考了 [Continue](https://github.com/continuedev/continue)（Apache-2.0）的公开实现思路，本仓库为独立重写
