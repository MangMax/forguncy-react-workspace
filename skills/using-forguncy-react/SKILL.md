---
name: using-forguncy-react
description: 活字格 ReactCellType（Forguncy React Cell）项目入口。用于新建或接手既有标准与自定义项目，以及本地预览、构建、计划、设计器同步和真实页面验证。
---

# 使用 Forguncy React Workspace

**活字格负责应用，React 负责单元格内的局部 UI**（[架构规格 #4](https://github.com/MangMax/forguncy-react-workspace/issues/4)）：

- **活字格负责**：应用/页面路由、跨 Cell 共享状态与通信、业务数据源、服务端命令、权限/认证、页面生命周期。属于宿主的能力直接交回活字格，不用换包解决。
- **React Cell 负责**：单元格局部 UI 与交互状态、表单、图表、地图、Canvas/WebGL/3D、拖拽、动画、编辑器等。
- **Workspace 共享包**：仅作编译期源码摊平进各消费 Cell，不作为运行时共享模块，也不进 `frontendLibraries`；跨 Cell 状态交给活字格页面或前端扩展。

## 0. 真机任务先确认设计器目标

1. **首轮选一个可用的只读入口。** 有现成且已授权的设计器 MCP 时，直接执行 `api.app.getProjectSaveStatus({})`，即使 CLI 尚未安装。本版本 CLI 已可运行时，若需要核对端点与窗口归属，或当前只有 CLI 入口可用，可运行一次 `fgc-cell designer inspect --expected-project "<目标工程绝对路径>" --json`。用任务确认的工程全路径核对读回的实际工程，记录 `containsUnsavedChanges`。[已安装 CLI 与源码的调用方式](references/runtime-acceptance.md#设计器目标识别)
2. **两个入口都不可用时，立即通知用户或父会话并暂停依赖目标的操作。** 说明缺少已授权 MCP 和可运行的本版本 CLI，请对方提供其中一个。只读检查允许用现有入口读取工程状态和监听信息。无需安装、初始化或构建，也不要读取或解包 `.fgcc`、查哈希、扫备份，或用进程列表代替工程回读。
3. 一次检查仍无法确认唯一授权目标时，**立即通知用户或父会话**。写明预期工程及本次读到的工程、窗口/PID、端点和未保存状态，指出缺哪项证据及需要对方确认的决定。暂停依赖目标的操作，等待新端点、工程切换或明确授权。环境搭建、处理弹窗、查安装文件、启动实例和编写适配器应另有任务授权。
4. 并行验收由协调者共享识别结果和允许改动的页、格及宿主配置。每次写入前重新核对这些范围和保存状态。涉及页面权限时，按[权限基线与回读](references/runtime-acceptance.md#权限基线与回读)保留原策略。

## 1. 专项任务路由

动手前先判别专项工作；命中则加载对应 Skill 并遵循其流程，其余继续本入口：

- **引入/评估外部依赖，或处理缺失、失效、过期的依赖决策** → `forguncy-react-dependency-selection`。独立项目先在项目中安装与 CLI 同版本的 `fgc-cell`，再运行已安装 Skill 的 `scripts/select_dependency.mjs`。
- **制作、更新或排障前端扩展包 ZIP（`manifest.json` + `bundle.js` + `types.d.ts`），或 `missing-extension` 需新建扩展** → `forguncy-frontend-library`。

- **协作工程改名、签出失败或签入列表异常** → [协作工程的改名与签入](references/collaboration.md)。

- **标准前端扩展 ZIP**：登记项目自管或外部引用，恢复缺包、升级前核对共享范围。见[项目扩展资产](references/extension-assets.md)。
- **共享字体、多文件预览器、独立 Worker 或 WASM**：需要按 URL 加载配套文件时，见[版本化静态资源](references/static-assets.md)。
- **迁移既有页面、核对工作树与设计器、验证生成页或梳理跨页属性与事件** → [原页取证与运行时验收](references/runtime-acceptance.md)。已有业务先记录原页入口、实际调用链与样本。

先用 `fgc-cell --help` 确认所需子命令。已发布版本缺少命令时，使用包含该命令的源码仓 CLI，或等待对应版本发布。

任务指定框架提交时，按[固定源码版本](https://github.com/MangMax/forguncy-react-workspace#固定源码版本)核对 `git rev-parse HEAD`。全局 Skill 较旧时，显式读指定提交中的入口和相对引用。若验收指引与项目构建器各有固定版本，分别记录，构建继续用项目钉住的工具。[固定指引的读取和安装](references/runtime-acceptance.md#固定指引版本)

## 2. 识别起点、环境与连接

接手既有工程或建立并行工作树时，先[核对源码和设计器检出基线](references/runtime-acceptance.md#核对来源工程与依赖)。确认分支、固定提交及未提交差异后，再读该版本的项目 `AGENTS.md`、README 与 `package.json`，定位入口、目标页格和同类页面。检查 `forguncy.config.{ts,mts,mjs,js}` 时包含 `.fgc-cell/` 等项目目录，跳过依赖和构建产物。命中多个项目时按目标页面与格位匹配，仍无法区分再询问。

接手已有改动时先读工作区差异和对应源码，保留既有修改。优先使用项目声明的工具版本、命令和验收样本。维护项目说明时，通用流程归本 Skill，项目专属执行入口和样本归 `AGENTS.md`，README 说明安装和使用，历史验收归项目已有的证据目录。

**项目起点（择一）：**

| 起点 | 下一步 |
| --- | --- |
| **已有标准项目**（含 `forguncy.config.*`） | 在配置所在目录执行第 3 节标准流程。 |
| **已有自定义项目**（文档指定自有脚本） | 按下方自定义流程使用项目现有命令。 |
| **只有设计器，尚无本地源码** | 有授权连接时先只读确认工程、页面与目标 Cell 并查找对应源码；新建 Cell 走下方“无项目”流程，接管已有 Cell 先核对现有代码与绑定。 |
| **无项目 / 空目录** | 源码仓库从 `examples/consumer-project/` 起步；独立项目用 `fgc-cell init` 生成配置和 Cell 入口，核对目标页面与单元格，运行 `fgc-cell build` 和 `fgc-cell plan`。 |

**运行环境与设计器连接（与起点叠加生效）：**

- **源码仓库**：按根 README 安装 workspace 依赖，在项目目录运行 `pnpm build` / `plan` / `sync`（及 `vp dev`）。
- **独立项目**：新项目按 [README](https://github.com/MangMax/forguncy-react-workspace#试用-cli) 用 pnpm 初始化并固定工具版本，项目内安装 `fgc-cell`，提交 `pnpm-lock.yaml`。本文的 `fgc-cell` 命令用 `pnpm exec fgc-cell` 调用。已有项目沿用其锁文件和脚本。需 `vp dev` 或仓库工具包时从源码仓库示例开始。
- **项目没有可用的设计器同步入口**：仍可按第 0 节只读识别工程。标准项目可运行本地开发（若可用）、`build` 与离线 `plan`，自定义项目可运行本地预览与构建。报告连接限制，缺少项目适配器时暂停需要 `--port` 的设计器操作。

需要宿主交互时，确认项目所装版本提供 `fgc-cell/runtime`，从该入口导入 `runtimeFacade`。CLI 和 runtime 使用同一个项目依赖版本。

只做一个移动入口时，沿用现有页面、绑定和返回命令，按需求只交付对应 Cell。要按编号显示业务记录、支持切换或分页时，先读[记录选择与多样本验收](references/runtime-acceptance.md#记录选择与多样本验收)。母版、桌面入口和扩展各自应有明确的业务用途。

### 自定义项目工作流

1. 按本次差异选择最小构建入口。普通 Cell 源码、交互和样式修改走 Cell 构建；资源新增、换版或目标缺包时走对应部署流程。预览与产物不符时，先核对浏览器地址、服务进程和它实际提供的产物；启动时打包的服务需重新启动本次进程。
2. 有授权连接时，先用项目的只读入口核对工程、目标 Cell 和写入范围，再执行已支持的局部同步。遇到设计器内容、磁盘基线与产物对不上时，先核对三者来源；同步后回读代码和绑定，再生成或刷新测试入口。
3. 从项目指定的角色、样本和页面入口验证。会话不可用时使用已授权的登录渠道；缺少验收条件时先完成可执行的本地验证，并标明实际卡在哪一步。

## 3. 标准项目工作流

仅使用已实现命令，参数以 `fgc-cell --help` 和仓库 `README.md` 为准：

1. **本地开发**（已配 Vite+ harness）：在项目目录运行 `vp dev`。与构建共用同一入口源码，不建 `.dev.tsx` 孪生文件；本地页面数据用 `fixture` 提供。别名与本地前端扩展配置见根 README。
2. **依赖决策**（新增或变更外部包）：先走第 1 节专项 Skill 记录决策，再构建。
3. **离线构建**：`fgc-cell build`（或 `pnpm build`），在 `.fgc/build/` 生成自包含 IIFE 与 `manifest.json`。产物仅供检查；`sync` 始终从源码重编。
4. **只读计划**：离线 `fgc-cell plan` 在本地编译与审计。有授权端口时，`fgc-cell plan --port ./mcp-port.mjs` 读取已打开工程的身份、扩展清单与目标当前内容。`WOULD WRITE` 表示计划允许写这一格。端口模块由调用方提供，见 `examples/consumer-project/README.md`。
5. **显式同步**：取得目标工程的写入授权后运行 `fgc-cell sync --port ./mcp-port.mjs`。它可能写目标 Cell、保存工程并生成页面。默认保护设计器人手修改，发现漂移返回 `refused`；仅在用户明确确认后才按 `fgc-cell --help` 使用 `--restore`、`--restore-all` 或 `--overwrite force`。相同产物再次同步返回 `unchanged` 属正常幂等结果。扩展上传另走有写入授权的 `restore-extension`。
6. **真实活字格验证**：用本次生成的 locator 打开目标页。有构建标识时核对挂载版本，旧编译器走[源码重建和格位哈希](references/runtime-acceptance.md#源码重建和格位哈希)。按[生成页验收](references/runtime-acceptance.md#在生成页验证角色和入口)核实权限、真实布局和样式，有直达契约时从新标签页重放可分享链接。

报错时先读诊断的 `code`、`remediation`、`fixOwner`，按根 `README.md`「常见失败与恢复」处理；锁与产物交由工具链生成，不手写 `fgc.lock.json` 或手改输出。

## 4. 证据边界与汇报

本地与 CI 全绿不等于活字格运行时兼容，汇报时必须分层说明，未执行项明确标注“未执行”及原因：

- **本地证据**：`vp dev`、`fgc-cell build`、离线 `fgc-cell plan`（仅证明本地挂载、编译与审计）。
- **连接/流程证据**：`fgc-cell plan --port`（只读）、mock port 演练。
- **真实活字格验证**：真实设计器执行 `sync --port` 并在生成页面实测。

## 5. 事实源与仓库外回退

优先读取本地事实源：`fgc-cell --help`、根 `README.md`、`AGENTS.md`、`examples/consumer-project/README.md`。向业务项目安装全部三个 Skill 可用 `fgc-cell install-skill`。

仓库外缺少上述文档或专项 Skill 时，从以下地址获取：

- 主仓库：`https://github.com/MangMax/forguncy-react-workspace`（含上述文档，以及 `.agents/skills/forguncy-react-dependency-selection/` 与 `.agents/skills/forguncy-frontend-library/`）
