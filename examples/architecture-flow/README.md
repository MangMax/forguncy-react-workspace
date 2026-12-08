# 母版、两个子页与 Cell 属性往返

单个移动详情只需宿主查询、属性和返回事件时，从[移动走访摘要](../visit-summary-mobile/README.md)起步。此示例适合确实要交付两种页面布局，并需要展示桌面扩展如何隔离的项目。

从本目录运行以下命令。工作区首次使用先在仓库根目录运行 `pnpm install --frozen-lockfile`。

```sh
pnpm demo
```

`demo` 先在本机测量并记录扩展决策，再构建，用 React 渲染实际生成的两个 IIFE。模拟宿主把 `CASE-24` 传给两个页面，调用各自的返回按钮，并断言两个事件都带回同一个 `caseId`。还会核对构建标识、共享源码和桌面扩展引用。桌面路径用同版本 npm 模块提供模拟全局，移动路径的执行环境没有该全局。

## 在独立的活字格工程搭建

| 活字格对象 | 设置 |
| --- | --- |
| 母版 `FlowMaster` | 放置共用标题。两个子页均选用此母版。 |
| 起始页 `FlowStart` | 放置文本格，填入 `CASE-24`。添加两个原生按钮，分别打开 `FlowDesktop` 和 `FlowMobile`，把文本传给子页的 `caseId` 页面属性。在起始页另设一个结果格接收返回值。 |
| 子页 `FlowDesktop`、`FlowMobile` | 均声明文本页面属性 `caseId`。把该属性的值映射到本页 A2，例如在页面初始化命令中写入 A2。B4 留给 React Cell。 |
| B4 的 `onReturn(caseId)` | 首次同步后给两个 B4 的返回事件分别配置原生命令。用事件参数 `caseId` 返回 `FlowStart`，由它的页面属性或原生接收命令显示到结果格。再次同步会合并声明，并保留已挂接的命令体。 |

1. 在设计器注册与记录匹配的 TanStack Query 前端扩展，确认 ID 为 `tanstack-query`、全局名为 `TanStackQuery`、版本为 `5.102.8`。沿用仓库 [TanStack Query 示例](../extension-query/README.md) 的扩展身份与取证说明。先保存独立工程。
2. 设置 `FGC_ARCHITECTURE_DEMO_PROJECT` 为设计器实际打开的完整工程文件路径。运行 `pnpm plan --port ./mcp-port.mjs`，确认两张子页的 B4、工程路径和保存状态，再运行 `pnpm sync --port ./mcp-port.mjs`。端口由已授权的连接提供。工程路径需要与该连接报告的路径一致。
3. 设置并保存返回命令后再次运行同步。用其 locator 和构建标识核对两个 B4 已挂载，再从 `FlowStart` 走两条入口，确认 A2、按钮文字和返回结果格都是 `CASE-24`。在连接计划中检查桌面 B4 引用 `tanstack-query`，移动 B4 显示该扩展已注册但本格未引用。

页面属性统一经过 A2，再由两个 Cell 的 `caseId = A2` 属性公式读取。Cell 发出事件后由活字格命令决定跳转和接收方式，跨页路径与样本都留在宿主。两个 Cell 都编译 `shared/CaseAction.tsx`，桌面专用的 `hashKey` 通过前端扩展提供。示例仅用它生成 DOM 上的演示键，业务数据和查询仍归活字格。

本地 `demo` 覆盖编译产物、属性传入和事件回调，宿主的实际页面配置、扩展装载顺序与返回命令需在独立设计器和生成页核验。活字格的页面属性与页面事件介绍见官方课程。[活字格页面属性、命令与事件](https://learn.grapecity.com.cn/CRS_detail?courseid=CRS-20260312-00001)

本例的 `extension.decision.json` 固定了 `extension-query` 历史记录里的扩展版本与身份。迁移到其他工程时，从该工程的安装清单或实际部署的扩展资产取得对应字段。[历史记录与验证范围](../extension-query/README.md)
