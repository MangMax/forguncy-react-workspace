# Forguncy React Workspace

面向**活字格 ReactCellType** 的 React / TypeScript / Vite+ 工程化工具链。

> **活字格负责“应用”，React 负责“单元格内的局部 UI”。**
> Forguncy owns the application. React owns the island.

## 现在能做什么

- `vp dev`：用普通 React 工程开发 Cell，本地即时看到效果，不需要同步到活字格。
- `pnpm build`：编译自包含的 Cell 脚本与 `manifest.json`，**不连接**任何活字格工程。
- `fgc-cell designer inspect`：从明确的 MCP 端点或 Windows 上已有的设计器监听识别工程，可以在没有 Cell 项目的目录运行。
- `pnpm plan`：离线检查“一次同步会做什么”；接上授权端口后只读检查设计器，**仍然不写**。
- `pnpm sync -- --port ...`：显式写入 Cell，并按需保存及生成。扩展恢复另走 `restore-extension`。
- 依赖选型由 Skill 驱动确定性 probe，决策记进 `fgc.lock.json`，不靠猜测。

**当前阶段（如实说明）**：v0.1 架构验证阶段，不是可直接用于生产的完整工具链。运行时契约的 pinned 目标是 **`12.0.102.0`**（`12.0.101.0` / `12.0.100.0` 仅作历史证据，不再是目标）；v0.1 Epic gate [#25] 与首个可用版本真机 gate [#107] 均已在 `12.0.102.0` 上端到端验收并关闭。**本地与 CI 全绿仍不是活字格运行时兼容证明**；后续改动都要在真实设计器与生成页面上重新验证，不继承这次验收。

路线：[#3]（v0.1 Epic） · 消费入口与本文示例：[#99] · 本文档票：[#106]

[#3]: https://github.com/MangMax/forguncy-react-workspace/issues/3
[#99]: https://github.com/MangMax/forguncy-react-workspace/issues/99
[#25]: https://github.com/MangMax/forguncy-react-workspace/issues/25
[#106]: https://github.com/MangMax/forguncy-react-workspace/issues/106
[#107]: https://github.com/MangMax/forguncy-react-workspace/issues/107
[#105]: https://github.com/MangMax/forguncy-react-workspace/issues/105
[#126]: https://github.com/MangMax/forguncy-react-workspace/issues/126

## 公开 API：业务项目只读最小的一层

业务项目（Cell 源码、`forguncy.config.ts`、`vite.config.ts`）只需要 **5 个** workspace 符号，外加一个端口模块类型：

| 文件 | 导入 | 作用 |
| --- | --- | --- |
| `forguncy.config.ts` | `defineForguncyConfig`（`@forguncy-react-workspace/core`） | 声明 Cell、目标与项目扩展行 |
| `vite.config.ts` | `defineForguncyViteConfig`（`…/dev-harness`） | 组装本地开发 loop |
| Cell 与 fixture | `runtimeFacade`、`createMockDataSource`、`MockRuntimeFacadeOptions`（`…/runtime`） | 宿主能力与本地 mock provider |
| 自己的 `--port` 模块 | `ForguncySyncPort`（`…/mcp-sync`，类型） | 声明一个已授权的设计器连接 |

`build` / `plan` / `sync` 不需要 import：它们是 `@forguncy-react-workspace/cell-project` 的 `fgc-cell` 命令。

**这一层之外不是业务 API。** 各包根入口导出的规格表、诊断规则、探针评分与证据 formatter 是工具链内部词汇，不承诺跨版本稳定；`core/browser`、`runtime/cell` 这类子路径选择的是**模块图**（Node 还是浏览器半边），不是第二套业务入口。分层由 [`consumer-surface.test.ts`](packages/cell-project/src/consumer-surface.test.ts) 钉住：扫描示例的真实 import，并固定 `cell-project` 根入口的导出清单。收敛范围见 [#105]，删除窗口见 [#126]：兼容代理（`dependency-resolver` → `core`、`dev-harness` → `runtime` 的再导出）已在 #159 移除，不再可从根入口导入——直接 import `core` / `runtime`。

## 快速上手（可执行）

在 Agent 中从 [`using-forguncy-react`](skills/using-forguncy-react/SKILL.md) 开始，按项目起点、设计器连接与专项任务路由。

### 在已有活字格工程中开发

先查找 `forguncy.config.*`（含 `.fgc-cell/` 等可选隐藏目录）、项目 README 与 `package.json`：标准项目在配置目录运行 CLI（无设计器时可离线 `build` / `plan`），自定义脚本项目沿用其声明流程；同步后均须在真实页面验证。只有设计器或尚无本地项目时，按上方 Skill 分流。

### 只读识别设计器目标

首轮从现成授权的设计器 MCP 或本版本可运行的 `designer inspect` 选一个。已有授权 MCP 时直接读 `api.app.getProjectSaveStatus({})`，无需安装 CLI。若本版本 CLI 已可运行，可用它回读工程和核对端点与窗口归属。

- 已在项目内安装本版本 CLI，运行 `pnpm exec fgc-cell designer inspect --expected-project "<设计器端工程绝对路径>" --json`。已有本版本的全局 CLI 可在任意目录直接运行 `fgc-cell designer inspect`。
- 已装好依赖的本版本源码仓，在仓库根运行 `node packages/cell-project/src/cli.ts designer inspect --expected-project "<设计器端工程绝对路径>" --json`。无需构建 Cell。

给定 `--endpoint "<MCP URL>"` 时仅检查指定端点。命令只读取监听、MCP 握手、工具、工程路径和未保存状态，只有唯一的预期工程匹配才返回 0。两个入口都不可用时，立即报告缺少可用入口并暂停。不要读取或解包 `.fgcc`、查哈希、扫备份，或用进程列表代替工程回读。[目标识别与上报](skills/using-forguncy-react/references/designer-target-and-baseline.md#设计器目标识别)

<a id="试用全局-cli"></a>

### 试用 CLI

使用 Node.js 24 或更新版本和 pnpm。在新项目目录初始化并安装 CLI 和配套 Skill。

```bash
pnpm init --init-package-manager
pnpm add -D --save-exact fgc-cell@preview
pnpm exec fgc-cell install-skill
pnpm exec fgc-cell --help
```

提交 `pnpm-lock.yaml`。首次安装或升级到刚发布的版本时，用 `pnpm view fgc-cell@preview version --registry=https://registry.npmjs.org/` 核对标签。标签指向目标版本后，执行 `pnpm add -D --save-exact fgc-cell@<目标版本>`，再用 `pnpm list fgc-cell --depth=0` 核对已安装版本。

#### 固定源码版本

验收指定了 Git 提交时，从该提交使用示例和工具。在源码工作树切到指定提交，记录 `git rev-parse HEAD`，在仓库根执行 `pnpm install --frozen-lockfile`，然后在示例目录运行其脚本。`pnpm view fgc-cell@preview version gitHead --json` 可查看发布标签及包提供的提交元数据。标签的版本号不能确立它与指定提交一致；提交元数据缺失或不匹配时使用源码仓，独立项目需要 tarball 时在该提交执行下方打包命令，再安装生成的本地文件并运行其 `install-skill`。

Windows 检出若报 `Filename too long`，优先选择短路径并在检出前只为该 Git 仓库启用长路径。首次克隆可用 `git clone -c core.longpaths=true <仓库地址> <短目录>`；已有克隆可用 `git config --local core.longpaths true` 后重试检出。依赖安装后出现 `install-graph-unknown` 走[安装树核对](.agents/skills/forguncy-react-dependency-selection/references/decision-recording.md#安装树不可核实时)。

`install-skill` 将入口 `using-forguncy-react`、扩展打包 `forguncy-frontend-library` 和依赖选型 `forguncy-react-dependency-selection` 连同脚本和模板安装到项目的 `.agents/skills/`。独立项目的选型脚本使用项目中已安装的 `fgc-cell`。两个专项 Skill 的维护入口在库的 `.agents/skills/`。也可以使用 `pnpm exec fgc-cell install-skill --project ./my-project` 指定项目。

生成站实测存在跨页重复编译时，可以用 `fgc-cell init-page-runtime --project ./page-runtime` 创建一个可选的共享页面运行包工程。它提供内容页和母版格两个示例、压缩构建、标准扩展 ZIP 校验和薄入口生成。[使用方法与对照测量](skills/using-forguncy-react/references/page-load-performance.md)

维护者可以使用以下命令生成 tarball。输出为 `.fgc/release/fgc-cell-0.1.0-preview.2.tgz`，可传第二个参数指定输出目录。

```bash
node scripts/pack-cli.mjs 0.1.0-preview.2
```

安装试用包时，pnpm 会从 registry 下载依赖。tarball 只携带 CLI 实际可达的模块图，因此不会拉入本地开发 harness 专用的 `vite`、`@swc/core` 或 `react`。

`0.1.0-preview.4` 及更早版本可手工创建下面两个文件。支持 `init` 的版本可运行 `pnpm exec fgc-cell init`（或 `pnpm exec fgc-cell init --project .fgc-cell`）生成下面两个文件。配置文件为 `forguncy.config.mjs`。把 `pageName` 和 `cell` 改为实际目标即可用于后续同步。

```js
export default {
  runtime: { forguncyVersion: "12.0.102", projectAlias: "hello" },
  cells: {
    hello: {
      entry: "./App.tsx",
      target: { pageName: "首页", cell: "B2" },
    },
  },
};
```

在同一目录创建 `App.tsx`。

```tsx
export function App() {
  return <p>你好，活字格</p>;
}
```

```bash
pnpm exec fgc-cell build
pnpm exec fgc-cell plan
```

`build` 在 `.fgc/build/` 生成代码和清单。`plan` 离线列出计划写入的位置。示例中的 React 由宿主提供。

接手设计器里的既有 Cell 或扩展，先用 `fgc-cell inspect-deployment` 查看已登记的来源分支、提交以及当前工作树是否落后。[接手示例和检查结果](skills/using-forguncy-react/references/designer-target-and-baseline.md#接手已部署目标)

工作树里的修改准备交付时，用 `fgc-cell deliver` 指定本次文件。它先把选中的改动送入远端交付分支，再从远端源码重建并核对设计器产物。已有远端提交可直接用 `release`，日常调试用 `sync`。[命令与回读示例](skills/using-forguncy-react/references/designer-target-and-baseline.md#从远端源码验证交付)

支持 `fgc-cell/runtime` 的版本中（`0.1.0-preview.4` 尚未提供），独立项目需要宿主能力时，使用项目内安装的 CLI 执行 `pnpm exec fgc-cell build`。Cell 通过 `import { runtimeFacade } from "fgc-cell/runtime"` 调用宿主，例如在组件内部读取 `runtimeFacade().permissionSnapshot()`。本地 CLI 和 runtime 由同一依赖版本提供。使用 `vp dev` 或依赖决策工具时参考下方源码仓库示例。真机同步需要授权端口。

### 仓库内的消费示例

命令都来自真实消费入口：`examples/consumer-project` 加上公开的 `@forguncy-react-workspace/cell-project`。**除第 0 步外，所有命令都在 `examples/consumer-project` 下执行。**

前置条件：Node **≥ 24**（仓库 `engines`）、pnpm **11.18**（仓库 `packageManager`）；跑 `sync` 还需要**已授权的活字格设计器连接**，以及一个导出 `ForguncySyncPort` 的端口模块（见第 5 步）。

<!-- quickstart:start -->

### 0. 安装依赖（仓库根目录）

```bash
# 工作目录：仓库根目录
pnpm install --frozen-lockfile
```

`pnpm install` 链接好 workspace 里的全部包后，切到示例项目：

```bash
# 工作目录：仓库根目录
cd examples/consumer-project
```

### 1. 本地开发：不需要活字格

```bash
# 工作目录：examples/consumer-project
vp dev
```

把 `cells/sales-overview/src/App.tsx` 当作普通 React 挂载，用 `cells/sales-overview/fixture.ts` 作为页面数据的 mock provider，并带 HMR。它**不是**活字格模拟器：绿色结果属于 `local` 证据，不能证明设计器接受源码、页面生命周期、权限或跨 Cell 隔离。

### 2. 记录依赖决策

```bash
# 工作目录：examples/consumer-project
pnpm record
```

对已安装的 `es-toolkit` 跑 probe，把 `inline` 决策写入 `fgc.lock.json`、`fgc-evidence/`、`.fgc/probe-cache/`。前两者 **git-ignored**：记录里的 `installGraph` 是“这台机器”的测量，换机本就该重新 record；仓库提交的是决策**输入** `dependencies/es-toolkit.decision.json`。Skill 安装在 `.agents/skills/`，会被支持 Agent Skills 的工具自动发现；让 Agent 走 Skill 的 `probe → audit → record`，不要手写 `fgc.lock.json`。

### 3. 本地构建 Cell 产物

```bash
# 工作目录：examples/consumer-project
pnpm build
```

纯本地，**不连接、不写入**任何活字格工程。产物：

- `examples/consumer-project/.fgc/build/salesOverview.js` —— 自包含 IIFE，CSS 与 `badge.png` 已内联
- `examples/consumer-project/.fgc/build/manifest.json` —— 每个 Cell 的目标、字符数、fingerprint、资源与诊断

产物是报告与检查对象：`sync` 会从源码重新编译，不信任磁盘上某次 build 留下的文件。

### 4. 只读计划：先看会发生什么

```bash
# 工作目录：examples/consumer-project
pnpm plan
pnpm plan -- --port ./mcp-port.mjs
```

- `pnpm plan`：**offline**。编译、审计 lock、解析目标，不联系任何人、不写文件；可在 CI、全新 clone、没有设计器的 Agent 里运行。
- `pnpm plan -- --port ./mcp-port.mjs`：**connected**。读取设计器的前端库清单与每个目标 Cell 的当前内容，给出与真实 `sync` 相同的计划，**仍然不写**。

`mcp-port.mjs` 是**你自己的**端口模块，示例不附带真实设计器连接：默认导出（或命名导出 `port`）一个 `ForguncySyncPort`，含 `listFrontendLibraries`、`readCellSource`、`setCells`、`getProjectSaveStatus`、`saveProject`、`checkProjectErrors`、`generatePageAsync` 七个方法。具体形状见 [`examples/consumer-project/README.md`](examples/consumer-project/README.md)。

### 5. 显式同步单元格

```bash
# 工作目录：examples/consumer-project
pnpm sync -- --port ./mcp-port.mjs
```

`sync` 没有默认端口，必须用 `--port` 指名；缺参数是用法错误，**不会**退化成一次看起来像部署的静默 dry run。流程：重新编译 → 读取清单与目标 → 计划并拒绝冲突 → `setCells` → `saveProject` → 检查项目错误 → `generatePageAsync`，成功时打印可打开的页面 locator。同一份产物再次同步会报告 `unchanged` 且不重复写入 —— 这是正常结果，不是失败。

### 6. 验证边界

```bash
# 工作目录：examples/consumer-project
pnpm plan -- --port ./mcp-port.mjs
```

先确认计划仍是预期的那一个，再打开 `sync` 打印的 locator 看页面。**真正的兼容性验收是 [#107]（已在 `12.0.102.0` 上通过）**，且不继承给后续改动：本地 `vp dev` / `build` / offline `plan` 是 `local` 证据，`record` / probe 是构建输入证据，`plan --port` 与 mock-port `sync` 是流程证据，只有真实页面能证明“活字格接受并正确运行”。

<!-- quickstart:end -->

需要核对源码工作树与设计器工程的对应关系时，在 `runtime.designerProjectPath` 声明预期工程文件。连接计划会报告两边的路径、源码分支和 HEAD、目标代码和绑定差异以及逐格的库引用。设计器检出的 Git 状态、页面访问和布局需另行核对。构建工具提供 `data-fgc-build` 时，可用本次 locator 和标识核对已挂载版本。旧版按指引重建源码、比对格位代码、实测生成页。可运行的跨页示例演练母版、桌面和移动子页的属性传入与事件回传。[验收指南](skills/using-forguncy-react/references/runtime-acceptance.md) · [参考示例](examples/architecture-flow/README.md)

## 项目配置：`forguncy.config.ts`

一个消费项目只有一个声明文件：

```ts
import { defineForguncyConfig } from "@forguncy-react-workspace/core";

export default defineForguncyConfig({
  runtime: { forguncyVersion: "12.0.102", projectAlias: "consumer-example" },
  extensions: {
    mappings: [
      {
        packageName: "@example/chart-panel",
        libraryId: "example-chart-panel",
        globalName: "ExampleChartPanel",
        // …
      },
    ],
  },
  cells: {
    salesOverview: {
      entry: "./cells/sales-overview/src/App.tsx",
      fixture: "./cells/sales-overview/fixture.ts",
      target: { pageName: "销售看板", cell: "B2" },
    },
  },
});
```

- `cells.<id>.target`：映射到活字格的 `页面名 + 单元格`；`plan` / `sync` 共用同一 registry，两个 Cell 不能声明同一目的地。
- `cells.<id>.entry`：既是 `vp dev` 挂载的文件，也是编译器打包的文件 —— 没有 `.dev.tsx` 孪生文件。
- `cells.<id>.fixture`：只用于本地开发的页面数据 mock。
- `runtime.forguncyVersion`：**记录**的目标版本，不是运行时检查；写在这里不代表已经连上那个版本。
- `extensions.mappings`：**项目自己的**扩展行，不修改内置表；`libraryId` / `globalName` 必须来自真实的 `listFrontendLibraries`。

## 依赖策略

| 策略 | 含义 |
| --- | --- |
| `host` | 由活字格 / ReactCellType 宿主提供，如 React、ReactDOM、antd；宿主桥接在 Node 解析之前接管这些模块名，项目不需要安装 React。 |
| `inline` | 直接打包进当前 Cell 产物；兼容的现代浏览器库默认走这里。 |
| `extension` | 由活字格前端扩展提供；适合需要共享模块身份、跨 Cell 单例/缓存或明确复用的大型依赖。 |
| `replace` | 当前库不适合该运行环境，换一个更现代、更适合浏览器 / ESM 的替代方案，而不是维护永久适配器。 |

`host` / `inline` / `extension` 是三种**可部署**策略，`replace` 是对“这个包不该进入 Cell”的答复。

**workspace 共享源码不是运行时模块。** Cell 可以按名字导入 `@app/consumer-ui` 这样的 workspace 包，编译器会把它的源码**摊平**进每个消费它的 Cell 产物：两个 Cell 各带一份代码，包里的 React Context 只属于那个 Cell，模块级状态是 per-Cell 的；workspace 包不出现在 `frontendLibraries`，也不参与依赖策略决策。因此**跨 Cell 的状态必须交给页面或扩展提供的模块**。

判断顺序是先归属、再选包：能力属于活字格（页面路由、跨 Cell 业务状态、权限、数据源）就交回宿主；只有单元格局部 UI 的能力才进入选型。不要在 Cell 里重建应用路由、第二套全局业务 Store、权限系统或第二份业务数据源。

采用项目级扩展管理时，在 `forguncy.config.*` 旁提交 `extensions/assets.json` 和项目负责的 ZIP。用 `fgc-cell plan --port ./port.mjs` 查看版本与消费页面，用 `fgc-cell restore-extension --library <id> --port ./port.mjs` 恢复缺失包，再同步单元格。[清单示例与升级流程](skills/using-forguncy-react/references/extension-assets.md)

独立阅读器、WASM、Worker 等多文件产物用 `record-static` 记录、`plan-static` 核对、`deploy-static` 发布到 `UserFile/fgc-cell/assets/<id>/<version>/`。标准项目在 Cell 同步前检查对应版本。见[版本化静态资源](skills/using-forguncy-react/references/static-assets.md)。

## CSS 与静态资源：v1 的封闭支持集合

`import "./panel.css"`、`import logo from "./logo.svg"` 在 `vp dev` 与 Cell 产物里**含义相同**：内联进那个自包含脚本，不生成兄弟文件、不猜目录、不暗中请求 CDN。

| 写法 | v1 结论 |
| --- | --- |
| `import "./x.css"`（普通 CSS） | ✅ 注入以样式内容哈希为 key 的 `<style data-forguncy-cell-style="…">` |
| 普通 CSS 指向同级小图片/字体的 `url(…)` | ✅ 重写为 `data:` URI（上限内） |
| `import url from "./x.png"` 等静态资源默认导入 | ✅ 默认导出是 `data:` URI（上限内） |
| `*.module.css`（CSS Modules） | ❌ 明确拒绝：v1 不提供与 Vite 一致的自动作用域实现 |
| CSS `@import` / `image-set()` | ❌ 拒绝：前者是样式级联解析，后者可绕过 `url()` 引用文件 |
| `http:` / `https:` / `//` / 以 `/` 开头的远程或绝对 URL | ❌ 拒绝：产物不能暗中联网，也不知道页面目录 |
| `?raw` / `?url` / `?inline` / `?worker` / `?sharedworker` | ❌ 拒绝：每个 query 都对应一个单文件编译器未实现的 Vite 变换 |
| Worker / `.wasm` / 其它二进制资源 | ❌ 拒绝 |
| 超过内联上限的资源（默认 4096 字节） | ❌ 拒绝，并报告实测字节数与上限 |

拒绝是**结构化诊断**（`rejected-cell-asset`），带 `extension` / `replace` 方向：需要被页面共享、被扩展加载或本来就是二进制的资源放进活字格前端扩展；只是太大或格式不合适，就换一个 v1 能内联的方案。

**选择器不会自动作用域**：普通 CSS 与 Vite 下一样是全局的，请给 Cell 根元素加自己的 class 前缀（示例用 `.sales-overview`）。样式生命周期由产物里的小安装器管理：同一 Cell 重复求值不会追加第二个 `<style>`，两个 Cell 各有自己的 id，卸载一个不会删掉另一个仍在用的样式。

Cell 产物和本地预览默认关闭容器内的浏览器触摸高亮。组件自己的按压反馈和键盘焦点仍由组件样式控制。挂到 Cell 容器之外的浮层可在其根元素设置 `-webkit-tap-highlight-color: transparent`。

## 证据等级：别把本地绿当成兼容

| 等级 | 来源 | 能证明什么 | 不能证明什么 |
| --- | --- | --- | --- |
| **Local** | `vp dev`、`pnpm build`、offline `pnpm plan` | 源码能被本地 React 挂载、被编译器打包、资源能内联、lock 与 workspace 图通过本地审计 | 设计器接受源码、页面生命周期、权限、跨 Cell 隔离、扩展加载 |
| **Probe** | `pnpm record`（Skill 的 `probe` / `audit` / `status`） | 已安装包在确定性 probe 下的构建事实；决策记录可复现 | 包在活字格页面上的行为；真实运行时兼容 |
| **Compile / DOM / Mock-port** | `pnpm plan -- --port`、recording-port 的 `pnpm sync`、测试里的 DOM 求值 | 完整同步流程可走通；编译产物在 DOM 中可求值；计划能读取目标并拒绝冲突 | 真实设计器接受了调用；生成页面真的渲染 |
| **Real Forguncy Runtime** | [#107] 的真机 gate：真实设计器 + 生成页面 | 页面/路由/权限/数据/命令/跨 Cell 隔离/扩展身份与加载顺序/页面离开重入 | —— |

CI 只跑前三类；**CI 绿不等于真机兼容**，本地绿也不等于 CI 绿。报告刻意把“本地能编译”和“部署 gate 会扣下什么”分开打印，避免把前者读成后者。

## 常见失败与恢复

先读诊断里的 `code`、`message`、`remediation`、`fixOwner`，再动手；不理解原因时不要用 `force`。不要手写 `fgc.lock.json`、不要手改生成代码、不要为了“先跑起来”把包塞进 `frontendLibraries`。

| 症状 / code | 原因 | 恢复 |
| --- | --- | --- |
| `unresolved-dependency-decision` | 导入的包没有单一可用决策（`host` / `inline` / `extension`），或包未安装 | `pnpm add <package>`；用 Skill 跑 `probe → audit → record`；能力其实属于活字格就删掉导入 |
| `missing-extension-mapping`；同步期 `extension-decision-unusable` / `missing-extension` / `extension-identity-mismatch` | 缺映射行，或页面扩展的 id / global / bundle / types 与映射不符 | 在 `extensions.mappings` 补行（`libraryId` / `globalName` 取自真实 `listFrontendLibraries`）；安装一致版本；不需要共享身份就改判 `inline` / `replace` |
| 记录 `WITHHELD`，`stalenessReasons` 含 `package-version-changed` / `toolchain-changed` / `install-graph-changed` / `forguncy-target-changed` | lock 过期 | 重新 `pnpm record` 并审阅 `fgc-evidence/` 差异。`probe-fingerprint-unknown` 是**本地边界**，不是“已通过” |
| `cell-diverged`（`sync` 报 `refused`） | 目标 Cell 是设计器里的人手修改，直接覆盖会毁掉仓库无法重建的工作 | 先读目标 Cell；改动移回源码再 build/sync，或还原该 Cell。`--overwrite force` 需人明确决定，CLI 没有盲写开关 |
| 重复同步一直 `unchanged` | 目标已持有与当前产物一致的 fingerprint，是成功不是错误 | 核对 `target` 与源码改动（`build` 的 fingerprint 应变化）后重跑 |
| `project-errors-after-sync` / `runtime-generation-failed` / transport failure（带 `stage` / `operation` / `mutationState`） | 写入后保存、检查或生成失败 | 按诊断修项目，**原样重跑** `sync`（已落地写入会识别为 `unchanged`）；读报告的 `mutated` / `uncertain` 判断实际写入状态 |

## 本地开发里的 `extension` 依赖

`extension` 依赖需要共享模块身份或跨 Cell 单例语义，本地解析成本机 npm 包会得到“渲染正确但结论错误”。因此 `vite.config.ts` 必须为每个 `extension` 依赖声明一个分支：

- `substitute`：本地用某个已安装包或项目 shim 替代，并写明理由；
- `real-runtime-only`：承认它只能留给真实运行验证，本地解析到一个**抛出异常**的模块，绝不静默退回 npm 副本。

`vp dev` 启动时会审计这份声明，遇到**未声明**的 `extension` 依赖直接拒绝启动。完整的匹配、过期与本地边界规则见 [`AGENTS.md`](AGENTS.md)。

## 模块别名

短路径别名（如 `import { Button } from "@/ui"`）写在 **`forguncy.config.ts`** 的 `resolve.alias`，不写在 `vite.config.ts`：

```ts
export default defineForguncyConfig({
  cells: { /* … */ },
  resolve: {
    alias: {
      "@/ui": "./src/ui",
      "@app/shared": "./packages/shared",
    },
  },
});
```

因为 Cell 产物是自包含 IIFE，生产构建直接驱动 Rolldown，读不到 `vite.config.ts` 里的别名；写在项目配置里，`vp dev` 与 Cell 构建才读同一份对象。别名只支持字符串 key / 字符串目标的**封闭子集**：正则、裸包名目标、绝对路径、项目根、宿主桥接 id（如 `react`）都会明确报错。`vite.config.ts` 可保留本地临时别名，但不能与项目别名重叠，否则 `vp dev` 拒绝启动。

## 仓库协作方式

**Issue-first / PR-first**：设计与技术 Spec 放在 GitHub Issues；实施计划与依赖关系放在 Issues / Epic Issues；代码通过关联 Issue 的 PR 提交；不维护 `specs/`、`plans/` 文档树；未经真实活字格运行验证的能力不宣称兼容；本地检查与真实运行验证分开报告。

Skill 位于 `.agents/skills/`，支持 Agent Skills 的工具会自动发现；本 README 与 [`AGENTS.md`](AGENTS.md) 都不维护重复的 Skill 清单。更多细节见 [`examples/consumer-project/README.md`](examples/consumer-project/README.md)、[`AGENTS.md`](AGENTS.md)、[#3]、[#99]、[#106]、[#107]。

### Cell 与浮层共享字体

将共享字体、许可文件和含 `@font-face` 的 CSS 声明为[版本化静态资源](skills/using-forguncy-react/references/static-assets.md#共享字体)。例如资源 ID 为 `mobile-fonts`、版本为 `1.0.0`，部署后样式表位于 `UserFile/fgc-cell/assets/mobile-fonts/1.0.0/font.css`。在 Cell 根节点和每个独立 Portal 的内容根节点复用同一个 ref：

```tsx
import { applyCellTypography } from "@forguncy-react-workspace/runtime";

function typography(element: HTMLElement | null) {
  if (element) applyCellTypography(element, {
    fontFamily: '"Project Sans", system-ui, sans-serif',
    stylesheet: "fgc-cell/assets/mobile-fonts/1.0.0/font.css",
  });
}
```

例如 `<section ref={typography}>`。同一文档内多个 Cell 共享一次样式表加载。独立 iframe 可在自身入口加载同一份 CSS。本地预览应提供 `/fgc-cell/assets/mobile-fonts/1.0.0/font.css` 与其相对字体文件，也可用 `previewUrl` 指定本地路径。同步 Cell 后还需随业务工程部署 UserFile。组件可用 `[data-fgc-typography] :where(button, input, select, textarea) { font-family: inherit; }` 统一控件的字体，字号与字重由组件样式规定。验收时在浏览器检查实际渲染字体及所需字重。
