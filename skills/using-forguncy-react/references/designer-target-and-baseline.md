# 设计器目标识别、基线核对与原页取证

## 设计器目标识别

首轮从现成已授权的设计器 MCP 或本版本可运行的 `designer inspect` 中选一个：

- **已有授权设计器 MCP**：直接回读，无需安装 CLI。向 `execute_code` 的 `code` 提交 `return await api.app.getProjectSaveStatus({});`，记录实际工程全路径与 `containsUnsavedChanges`。
- **需要核对端点、PID 或窗口归属，或仅 CLI 可用**：按当前已有的安装方式运行一次，传入活字格设计器侧的绝对路径（包括协作工程目录路径；工程同名也要核对全路径）：

```sh
pnpm exec fgc-cell designer inspect --expected-project "<目标工程绝对路径>" --json
node packages/cell-project/src/cli.ts designer inspect --expected-project "<目标工程绝对路径>" --json
```

第一条在已安装本版本 CLI 的项目中运行（已有本版本全局 CLI 时可在任意目录直接运行 `fgc-cell designer inspect`）；第二条在已装好依赖的本版本源码仓根目录运行。检查无需消费项目、构建或 `--port` 模块。已知准确 MCP 地址时加 `--endpoint "<实际 MCP URL>"`。

### 权限模式与只读边界

- `readAuto` 属于原始 MCP 调用的 `params.arguments.permissionMode`（与 `code` 同级）。若已连接的工具只暴露 `code` 和 `title`，由外层授权会话控制权限，按该工具参数发送只读脚本；在脚本里声明 `readAuto` 或 `permissionMode` 无法改变外层授权。无法确认访问权限时，仅使用任务已授权的只读入口。
- 只读范围仅包括读取设计器当前工程状态，以及检查端点与本机监听归属。不要读取或解包 `.fgcc`、查哈希、扫备份或借用其他参与者的工作目录。窗口标题、PID 和监听信息只能说明可见的进程与端点归属，实际工程与未保存状态必须来自设计器回读。
- 环境搭建、处理弹窗、查安装文件、启动实例和编写适配器应另有任务授权。

### 扫描规则、退出码与一次上报

- 未给端点时，只在 Windows 查找运行中的 `Forguncy` 进程并按其监听端口检查 `/mcp`。每个进程端口最多选一个监听地址（优先 IPv4 回环，其次 IPv6 回环），最多检查 8 个候选，默认每端点 2 秒。明确给出端点时只检查该端点，HTTP 应答与 `/health` 结果单独报告（报告略去 URL 查询串，重查用原地址）。窗口标题和标识来自 Windows 主窗口快照；端点的 PID 只在 TCP 监听表能对应时报告，远程或主机名端点可能无法确认本机归属。
- `selection.state: matched` 才退出 0，表示读到一个与预期路径匹配的工程；未保存状态独立报告，写入仍须另有授权。其余状态：`project-mismatch`（实读工程与预期全路径不同）、`ambiguous`（多候选仍可作为目标）、`unconfirmed`（未读到足够工程证据）、`expected-project-required`（已读到工程但缺少预期路径）。
- `candidates` 区分已完成 MCP 握手、已列出 `execute_code`、保存状态回读与 HTTP 健康。`/health` 健康应答不能替代 MCP 握手；`inventory.processes` 中监听列表为空的窗口没有观测到 TCP 监听，不能据窗口标题推断工程已打开。
- **一次上报并暂停**：两个只读入口都不可用、命中错工程、只有 `/health` 应答无 MCP 握手，或一次检查仍无法确认唯一授权目标时，**立即一次上报给用户或父会话**，写明预期工程、实读工程、窗口/PID、端点、未保存状态、缺失证据及需要确认的决定（例如：“已确认端点属于有未保存改动的业务工程；测试窗口无 TCP 监听，测试工程路径未读回。请指定已授权的测试工程端点。”），并暂停依赖该目标的操作。并行验收由协调者将同一份只读结果共享给各验收者。

## 固定指引版本

会话已加载旧全局 Skill 时，按绝对路径读取任务指定框架提交中的 `skills/using-forguncy-react/SKILL.md` 及其中引用的同版本文件；也可在依赖就绪的固定工作树用其 CLI 安装到新的空验收目录，再显式读取该目录的 `.agents/skills/using-forguncy-react/SKILL.md`（已有不同内容时安装器会拒绝覆盖）：

```sh
git -C "<框架指引工作树>" rev-parse HEAD
node "<框架指引工作树>/packages/cell-project/src/cli.ts" install-skill --project "<空验收目录>"
```

先核对输出的 SHA。需要 tarball 时从指定提交打包，在验收目录安装该包后再用 `pnpm exec fgc-cell install-skill` 调用项目内版本。分别记录指引提交与业务构建工具版本，业务构建继续使用项目原先固定的版本。

## 核对来源、工程与依赖

把**任务指定的源码基线**、**当前源码工作树**、**设计器实际打开的工程**各记一项。若工程对应已授权检查的 Git 检出，另核实该检出的路径、分支、提交与未提交差异（通过设计器回读的完整工程路径定位对应检出，或由运行设计器的协作者提供同一份只读结果）。当前工作树、默认分支和 Git 主检出目录本身都不能证明设计器打开了哪一份工程。

在源码工作树与已确认的设计器检出分别运行以下通用命令；用 `status` 识别暂存、未暂存与未跟踪文件，用两份 `diff` 区分已暂存和未暂存改动；多工作树场景加 `git worktree list --porcelain` 对照路径与 HEAD：

```sh
git -C "<检出目录>" rev-parse --show-toplevel HEAD
git --no-optional-locks -C "<检出目录>" status --short --branch
git -C "<检出目录>" diff --stat
git -C "<检出目录>" diff --cached --stat
```

### 并行工作树与跨工作树交接

- 协调者先明确并行工作树的起点 SHA，新工作树从该提交开始。已有工作树落在别的提交时，先核对差异并保留参与者改动，再切到正确基线的隔离工作树继续。
- 主检出中的未提交工作不会随 SHA 分发；若实现依赖其中的规范、组件或页面拆分，先由所有者确认可用快照。分支、项目规范或共享组件与预期不符时，先报告并确认基线再选实现。设计器检出在远端、无 Git 或不可读时，如实记录该项不可观察。
- **跨工作树交接清单**（逐页格）：实际源路径、项目目录和入口文件、基线与交付提交、尚未提交的暂存/未暂存/未跟踪变更（须附获授权且可重建的快照或补丁，含新增文件）、构建工具提交或精确包版本、锁文件、从指定目录执行的重建命令，以及新产物与目标格回读摘要。接收方从交付源码重建；缺源、缺必要未提交内容或哈希不符时，即使浏览器能显示页面，该格仍标为未通过交付核验。

### 接手已部署目标

在准备修改的工作树中，用实际协作工程的绝对路径和项目端口运行：

```sh
pnpm --dir .fgc-cell exec fgc-cell inspect-deployment --expected-project "<设计器工程绝对路径>" --port ./port.mjs --json
```

默认检查配置中的全部 Cell。检查某个前端库时追加 `--library <库 ID>`，即使旧版本安装时没有登记该资产，也可回读。默认从当前工作树读取配置，比较 HEAD。指定 `--commit <完整 SHA>` 时，在独立进程中以该提交临时检出的项目目录为工作目录，读取配置、相对导入和相对路径文件，不安装依赖。配置无法加载时检查失败。报告中的 `configurationSource` 标明目标来自工作树、指定提交或显式库 ID。尚未提交的代码变化不在 Git 祖先关系中。记录按 Git 远端、设计器工程的规范化绝对路径及页格或库 ID 区分。迁移工程路径后，要为新位置重新核对基线。

- `deployed.branch`、`deployed.commit` 给出已登记的来源。`verified-release` 表示经正式交付验证，`matched-rebuild` 表示后来找到能精确重建现场的基线。后者不能证明最初的发布人或发布分支。`observedContainingRefs` 单列当前本地分支、缓存远端跟踪分支中包含该提交的引用，远端可能已有变化。
- `current`、`ahead`、`empty` 可继续；`behind`、`diverged` 需要从记录的提交合入已发布修改。`drift` 表示实际目标与已登记指纹不同，应先查明现场改动。`busy` 表示另一次正式交付占用目标工程。
- `unknown` 表示已有现场产物、尚无部署来源。先独立找到可能的远端源码提交，用下节相应的 `release` 命令追加 `--adopt-existing`。只有该提交重建结果与现场精确匹配时才登记基线。在 `drift` 状态下，候选提交还须包含上次登记的部署提交。
- 任何目标不能继续时，命令返回非零。`deliver` 在推送选中文件前执行接手检查，正式交付还会在写设计器前再次核对。直接执行开发用 `sync`、手工改设计器或其他客户端写入均可能产生现场差异，须在后续接手时重新回读。

**异常退出后仍然 busy。** 从 JSON 的 `targets[].lockRef`、`lock` 复制完整引用名和锁提交 SHA；用同一个 Git 远端核对。锁内的 `candidate`、`started` 可用于联系交付者、定位运行作业。

```sh
git ls-remote --refs origin "<完整 lockRef>"
git fetch --no-tags --no-write-fetch-head --refmap= origin "<完整 lockRef>"
git show "<锁 SHA>:deployment.json"
```

先确认该交付进程确已结束，核对设计器保存状态和现场产物。持锁者仍在运行或无法确认归属时保留锁。已证实失活且获准清理时，使用相同的完整引用名与刚核对的 SHA：

```sh
git push "--force-with-lease=<完整 lockRef>:<锁 SHA>" origin ":<完整 lockRef>"
```

锁已更换时 Git 会拒绝删除，重新核对持锁者。成功时再次运行 `inspect-deployment`。若回报 `drift` 或 `unknown`，按上文核对实际字节和可重建的源码。

### 从远端源码验证交付

设计器保存、生成和模块签入分别作用于活字格工程。工作树里的源码用 `deliver` 交付。每个 `--source` 指定一个相对 Git 仓库根目录的文件，包含本次涉及的入口、共享组件、样式和有改动的构建配置或锁文件。

```sh
pnpm --dir .fgc-cell exec fgc-cell deliver --project . --branch v12 --message "更新走访日期选择" --source .fgc-cell/src/VisitForm.tsx --source .fgc-cell/src/VisitForm.css --expected-project "<设计器工程绝对路径>" --port "<端口模块绝对路径>" --json
```

示例假设从业务仓库根目录调用项目固定的 CLI。交付前查看 `git status --short`，确认新增文件也列在命令里。命令将指定文件的改动合入远端目标分支，成功后执行下方的发布和回读。远端拒绝推送或发生合并冲突时，先解决分支问题再重试。若源码已入库、设计器阶段失败，可用返回的提交号执行 `release`。

调试时沿用 `sync`。正式发布 Cell 时，从项目固定的 CLI 执行以下命令。把占位符换成业务仓库的实际值，`--commit` 填业务源码的完整提交号，`--expected-project` 填设计器实读的工程绝对路径，`--port` 指向已获授权的设计器连接模块。

```sh
pnpm exec fgc-cell release --project "<源码项目目录>" --remote origin --branch "<交付分支>" --commit "<完整提交号>" --expected-project "<设计器工程绝对路径>" --port "<设计器端口模块绝对路径>" --json
```

同一项目发布自管扩展时，指定库 ID 和业务项目 `package.json` 中的重建脚本名。以下示例将已装的 `1.2.0` 升级到清单中的新版，首次安装时省略 `--replace-version`。

```sh
pnpm exec fgc-cell release --project . --branch main --commit "<完整提交号>" --expected-project "<设计器工程绝对路径>" --port ./port.mjs --library visit-chart --build-script build:visit-chart --replace-version 1.2.0 --json
```

按[项目扩展资产](extension-assets.md)提交 `managed` 资产清单、ZIP 和 SHA-256。CLI 从临时检出中移除声明的 ZIP，执行脚本重新打包。扩展回读要求 CLI 和设计器能访问同一个本机目录型协作工程；保存后读取该目录中的 `FrontendLibraries/<库 ID>/library.zip`，比较整个压缩包的 SHA-256。

保留输出中的 `source.commit`、`source.branchHead` 和 `designerProject`。Cell 逐项查看 `cells[].verified` 与 `fingerprint`；扩展查看 `library.verified`、`sha256` 与 `installedSha256`。中断时用逐项结果或扩展的 `stage`、`uploadAttempted` 核实写入情况，重试前先回读。整体 `verified: true` 证明相应目标通过回读；生成页加载、业务交互和设计器协作签入分别验收。

### 连接计划、逐格扩展与同步保护

- 源码在独立 Git 工作树时，将预期设计器文件路径写入 `runtime.designerProjectPath`（或在源码配置中读取项目已声明的环境变量）。相对路径以配置所在项目为基准，绝对路径按设计器端解释。
- 设计器目标确认后，用项目已有端口运行 `fgc-cell plan --port ... --json`，记录源码目录、分支、HEAD、本地改动、预期与实际工程路径及目标页格。分离 HEAD 时 `source.branch` 为 `null`，仍可用 `source.commit` 核对基线。`source.dirty` 只说明源码工作树，`designer.unsavedChanges` 只说明设计器内存中的未保存状态，两者都无法读回设计器检出的磁盘差异；工程未保存时，即便目标代码与声明绑定一致，也要先请改动所有者核对工程级编辑。
- 逐格核对内联模块、锁中的扩展声明、产物中的扩展导入与 `frontendLibraries`、设计器回读引用。“已注册但无引用”仅针对已读格位。移动 Cell 可声明 `forbiddenSourceDirectories` 和 `forbiddenFrontendLibraries`，桌面 Cell 可用 `requiredFrontendLibraries` 要求产物实际导入该扩展。
- 仅在已授权工程执行同步。配置了工程路径时，路径不可见、错工程或同步前有未保存改动都会阻止写入，覆盖参数也不能越过此检查。端口无法提供设计器事务时，同步仍需独占编辑窗口；同步后回读核对产物、声明绑定与扩展引用。

## 改动前沿实际调用链取证

1. **原页入口与样本**：找到用户真正使用的原页入口和角色，用同一角色与可复用测试样本走一遍原页。记录入口、触发动作、页面参数、页面属性、Cell 属性的来源与类型、事件参数顺序与接收命令、返回位置及可观察结果。
2. **核对源码与设计器声明**：沿入口命令、传播公式、Cell、事件与接收命令核对，以项目已有的命名、公式、参数类型、空值处理与返回语义为准。参考实现有偏差时，记录实际位置、用户影响与本次修复范围后再采用适合部分。原页不可访问时记录具体缺口，继续可执行的源码和构建工作。
3. **同类页面组件与扩展复用**：从项目文档或入口找到同设备、同用途的已交付页面，追到实际 Cell 入口、组件 import 或 workspace 导出、样式入口和使用方式，按证据复用页面容器、页头、状态、字段和动作等部件。扩展另核对本格产物对模块的导入、安装清单中的 ID 和版本以及页面实际引用（项目注册过某包仅说明它可被引用，不代表本格已消费）。
4. **守住宿主归属边界（Spec #4）**：将路由、权限、业务数据、跨页参数和返回命令交回活字格，将局部显示与交互交给 Cell。无状态跨 Cell UI 可用共享源码；需要浏览器模块身份或统一发布版本时，经依赖决策再使用前端扩展。可对照[架构往返示例](https://github.com/MangMax/forguncy-react-workspace/tree/main/examples/architecture-flow)跟踪一次页面属性进 Cell、事件交还宿主的过程。
