---
name: using-forguncy-react
description: 活字格 ReactCellType（Forguncy React Cell）项目入口。用于新建或接手既有标准与自定义项目，以及本地预览、构建、计划、设计器同步和真实页面验证。
---

# 使用 Forguncy React Workspace

**活字格负责应用，React 负责单元格内的局部 UI**（[架构规格 #4](https://github.com/MangMax/forguncy-react-workspace/issues/4)）：

- **活字格负责**：应用/页面路由、跨 Cell 共享状态与通信、业务数据源、服务端命令、权限/认证、页面生命周期。属于宿主的能力直接交回活字格，不用换包解决。
- **React Cell 负责**：单元格局部 UI 与交互状态、表单、图表、地图、Canvas/WebGL/3D、拖拽、动画、编辑器等。
- **Workspace 共享包**：仅作编译期源码摊平进各消费 Cell，不作为运行时共享模块，也不进 `frontendLibraries`；跨 Cell 状态交给活字格页面或前端扩展。

## 0. 真机与权限前置门禁

1. **首轮选一个可用只读入口确认设计器目标**：已有授权设计器 MCP 时直接执行 `api.app.getProjectSaveStatus({})`（无需安装 CLI）；需要核对端点/窗口归属或仅本版本 CLI 可用时，运行一次 `fgc-cell designer inspect --expected-project "<目标工程绝对路径>" --json`，核对实际工程全路径与 `containsUnsavedChanges`。两个入口都不可用、命中错工程、只有 `/health` 应答无 MCP 握手或无法确认唯一授权目标时，**立即一次上报**（预期/实读工程、窗口/PID、端点、未保存状态、缺失证据与所需决定）并暂停依赖目标的操作；不读/解包 `.fgcc`、不查哈希/扫备份、不用进程列表代替回读。详见[设计器目标识别](references/designer-target-and-baseline.md#设计器目标识别)。
2. **保留原页权限并严守认证边界**：改动前读取原有页面访问权限与写入范围，保存后回读核对。**使用已授权现有账号／创建或修改身份／签发或轮换凭据／交付认证数据**是四类独立授权；缺少已授权会话或凭据（含请求超时）时，第一次遇到即走安全凭据请求或向用户/父会话上报，暂停该登录依赖步骤并继续可做的本地/只读工作，不得把建号、签发令牌或生成/提交认证库（DB/WAL/SHM）当作验收捷径。详见[权限基线、认证边界与交付范围](references/permissions-and-delivery.md)。
3. **并行验收范围**：由协调者共享同一份只读识别结果及允许改动的页、格与宿主配置；每次写入前重新核对范围与未保存状态，跨页改动须由页面所有者执行或先取得该页明确授权。

## 1. 专项任务与引用路由

命中以下场景时，先加载对应 Skill 或引用文档再动手：

- **引入/评估外部依赖，或处理缺失、失效、过期决策** → `forguncy-react-dependency-selection`（独立项目先安装同版本 `fgc-cell`，再运行该 Skill 的 `scripts/select_dependency.mjs`）。
- **制作、更新或排障前端扩展包 ZIP，或 `missing-extension` 需新建扩展** → `forguncy-frontend-library`。
- **协作工程改名、签出失败或签入异常** → [协作工程的改名与签入](references/collaboration.md)。
- **标准前端扩展 ZIP 登记、恢复与升级** → [项目扩展资产](references/extension-assets.md)。
- **页面打开或切换慢、多个格位携带重复代码** → [测量点击到数据可见的耗时，判断是否预编译](references/page-load-performance.md)。
- **共享字体、多文件预览器、独立 Worker 或 WASM** → [版本化静态资源](references/static-assets.md)。
- **目标识别、固定指引版本、源码/设计器基线、工作树交接或改动前原页取证与组件复用** → [设计器目标与基线核对](references/designer-target-and-baseline.md)。
- **从工作树一次交付源码与设计器产物，或重新发布已有远端提交** → [从远端源码验证交付](references/designer-target-and-baseline.md#从远端源码验证交付)。
- **页面权限回读、认证凭据边界或源码与脱敏证据交付核查** → [权限基线、认证边界与交付范围](references/permissions-and-delivery.md)。
- **记录选择与分页多样本验收、生成页验证、旧编译器格位哈希、URL 直达或正反对照回归** → [运行时与生成页验收](references/runtime-acceptance.md)。

先用 `fgc-cell --help` 确认子命令（已发布版本缺命令时使用包含该命令的源码仓 CLI 或等待发布）。任务指定框架提交时，按[固定源码版本](https://github.com/MangMax/forguncy-react-workspace#固定源码版本)核对 `git rev-parse HEAD`，分别记录指引提交与项目构建器版本（见[固定指引版本](references/designer-target-and-baseline.md#固定指引版本)）。

## 2. 识别起点、基线与连接

接手已部署目标，先运行 [`fgc-cell inspect-deployment`](references/designer-target-and-baseline.md#接手已部署目标)，查看当前工作树和现场版本的关系。接手既有工程或建立并行工作树时，再按[核对来源、工程与依赖](references/designer-target-and-baseline.md#核对来源工程与依赖)确认源码与设计器检出基线，再读该版本的项目 `AGENTS.md`、README 与 `package.json` 定位入口、目标页格与同类页面。检查 `forguncy.config.{ts,mts,mjs,js}` 时包含 `.fgc-cell/` 等项目目录，跳过依赖和构建产物；命中多个项目时按目标页格匹配，仍无法区分再询问。接手已有改动时保留既有修改，优先沿用项目声明的工具版本、命令与验收样本。

维护文档时保持职责清晰：通用流程与通用命令归本 Skill，项目专属路径、执行入口和样本归项目 `AGENTS.md`，README 说明安装和使用，历史验收归项目已有证据目录；避免把特定业务路径混入通用命令。

**项目起点（择一）：**

| 起点 | 下一步 |
| --- | --- |
| **已有标准项目**（含 `forguncy.config.*`） | 在配置所在目录执行第 3 节标准流程。 |
| **已有自定义项目**（文档指定自有脚本） | 按下方自定义项目工作流使用项目现有命令。 |
| **只有设计器，尚无本地源码** | 有授权连接时先只读确认工程、页面与目标 Cell 并查找对应源码；新建 Cell 走“无项目”流程，接管已有 Cell 先核对现有代码与绑定。 |
| **无项目 / 空目录** | 源码仓库从 `examples/consumer-project/` 起步；独立项目用 `fgc-cell init` 生成配置和入口，核对目标页格后运行 `fgc-cell build` 和 `fgc-cell plan`。 |

**运行环境与连接（与起点叠加生效）：**

- **源码仓库**：按根 README 安装 workspace 依赖，在项目目录运行 `pnpm build` / `plan` / `sync`（及 `vp dev`）。
- **独立项目**：新项目按 [README](https://github.com/MangMax/forguncy-react-workspace#试用-cli) 用 pnpm 初始化并固定 `fgc-cell` 版本，提交 `pnpm-lock.yaml`，以 `pnpm exec fgc-cell` 调用；已有项目沿用其锁文件与脚本；需 `vp dev` 或仓库工具包时从源码仓库示例起步。需要宿主交互时从同版本 `fgc-cell/runtime` 导入 `runtimeFacade`。
- **无设计器同步入口**：仍可按第 0 节只读识别工程；标准项目运行本地开发（若可用）、`build` 与离线 `plan`，自定义项目运行本地预览与构建，并报告连接限制、暂停需要 `--port` 的操作。

只做一个移动入口时，沿用现有页面、绑定和返回命令，按需求只交付对应 Cell（母版、桌面入口与扩展各自须有明确业务用途）。涉及按编号显示业务记录、切换或分页时，先读[记录选择与多样本验收](references/runtime-acceptance.md#记录选择与多样本验收)。

### 自定义项目工作流

1. 按差异选最小构建入口（普通 Cell 改源码/交互/样式走 Cell 构建；资源新增、换版或目标缺包走对应部署）。预览与产物不符时先核对浏览器地址、服务进程及实际提供产物；启动时打包的服务需重启本次进程。
2. 有授权连接时，先只读核对工程、目标 Cell、权限基线与写入范围，再执行已支持的局部同步；同步后回读代码、绑定与权限，再生成或刷新测试入口。
3. 从项目指定角色、样本与入口验证。缺少已授权会话或凭据时按[认证、凭据与身份边界](references/permissions-and-delivery.md#认证凭据与身份边界)上报并暂停登录依赖步骤，先完成可执行的本地与只读验证。

## 3. 标准项目工作流

仅使用已实现命令，参数以 `fgc-cell --help` 和仓库 `README.md` 为准：

1. **本地开发**（已配 Vite+ harness）：在项目目录运行 `vp dev`，与构建共用同一入口源码，不建 `.dev.tsx` 孪生文件；本地页面数据用 `fixture` 提供。
2. **依赖决策**（新增或变更外部包）：先走 `forguncy-react-dependency-selection` 记录决策，再构建。
3. **离线构建**：`fgc-cell build`（或 `pnpm build`），在 `.fgc/build/` 生成自包含 IIFE 与 `manifest.json`（产物仅供检查，`sync` 始终从源码重编）。
4. **只读计划**：离线 `fgc-cell plan` 编译并审计；有授权端口时 `fgc-cell plan --port ./mcp-port.mjs` 只读核对工程身份、扩展清单与目标内容（`WOULD WRITE` 表示计划允许写入该格；端口模块由调用方提供，见 `examples/consumer-project/README.md`）。
5. **显式同步**：取得目标工程写入授权后运行 `fgc-cell sync --port ./mcp-port.mjs`。默认保护设计器人手修改（漂移返回 `refused`），仅在用户明确确认后按 `fgc-cell --help` 使用 `--restore`、`--restore-all` 或 `--overwrite force`；相同产物再次同步返回 `unchanged` 属正常幂等。扩展上传另走有写入授权的 `restore-extension`。
6. **真实活字格验证**：打开本次生成的 locator，按[生成页验收](references/runtime-acceptance.md#在生成页验证角色和入口)核对挂载版本（旧编译器走[源码重建和格位哈希](references/runtime-acceptance.md#源码重建和格位哈希)）、原页权限、有效行列尺寸、计算样式与角色业务行为；有直达契约时从新标签页重放可分享链接。

报错时先读诊断的 `code`、`remediation`、`fixOwner`，按根 `README.md`「常见失败与恢复」处理；锁与产物交由工具链生成，不手写 `fgc.lock.json` 或手改输出。

## 4. 证据边界、交付核查与汇报

本地与 CI 全绿不等于活字格运行时兼容。汇报时分层陈述，未执行或因缺凭据/授权受阻项明确标注“未执行/待验”及卡住环节：

- **本地证据**：`vp dev`、`fgc-cell build`、离线 `fgc-cell plan`（仅证明本地挂载、编译与审计）。
- **连接与回读证据**：`fgc-cell designer inspect`、`fgc-cell plan --port`（只读）、mock port 演练、设计器写入与回读摘要。
- **真实生成页验收**：真实设计器 `sync --port` 后在生成页面实测的挂载版本、权限、布局样式与角色业务行为。

任务和项目约定只交付源码与脱敏证据时，提交或交接前按[源码与脱敏证据交付范围](references/permissions-and-delivery.md#源码与脱敏证据交付范围)核查暂存与未跟踪清单，排除账号、令牌、会话及认证库 DB/WAL/SHM 等 sidecar。

## 5. 事实源与仓库外回退

优先读取本地事实源：`fgc-cell --help`、根 `README.md`、`AGENTS.md`、`examples/consumer-project/README.md`。向业务项目安装全部三个 Skill 使用 `fgc-cell install-skill`。

仓库外缺少上述文档或专项 Skill 时，从主仓库获取：`https://github.com/MangMax/forguncy-react-workspace`（含上述文档，以及 `.agents/skills/forguncy-react-dependency-selection/` 与 `.agents/skills/forguncy-frontend-library/`）。
