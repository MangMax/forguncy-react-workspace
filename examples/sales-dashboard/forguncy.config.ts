import { defineForguncyConfig } from "@forguncy-react-workspace/core";

/**
 * 销售业绩驾驶舱 — Epic #175 声明式宿主绑定的真实落地示例。
 *
 * `bindings` 声明了这个 Cell 由仓库权威接管的宿主绑定字段：
 * - `properties`：驾驶舱标题与强调色，可在设计器侧配置，仓库是事实源。
 * - `eventHandlers`：`onMonthSelect` / `onExport` 事件的名称与参数契约（命令体归设计器）。
 * - `availableServerCommands`：`GetSalesData`（读销售明细）。
 * - `permissions`：`SalesDashboard.Read`（页面级查看权限）。
 * - `dataSources`：`Sales`（绑定销售明细表）。
 *
 * `cellProperty`/`fireEvent` 的类型参数从这份声明投影（见 cells/sales-dashboard/src/dashboard.ts），
 * 同一份声明驱动部署期绑定与编译期强类型表面。
 */
const config = defineForguncyConfig({
  runtime: {
    forguncyVersion: "12.0.102",
    projectAlias: "sales-dashboard-example",
  },
  cells: {
    salesDashboard: {
      entry: "./cells/sales-dashboard/src/App.tsx",
      fixture: "./cells/sales-dashboard/fixture.ts",
      target: { pageName: "销售业绩驾驶舱", cell: "A1" },
      bindings: {
        properties: [
          { propertyName: "title", exampleValue: "销售业绩驾驶舱" },
          { propertyName: "accentColor", exampleValue: "#f5a623" },
        ],
        eventHandlers: [
          { eventName: "onMonthSelect", eventArgs: [{ name: "month" }] },
          { eventName: "onExport" },
        ],
        availableServerCommands: [{ name: "GetSalesData" }],
        permissions: [{ name: "SalesDashboard.Read" }],
        dataSources: [
          {
            dataSourceName: "Sales",
            dataSource: {
              tableName: "销售明细",
              bindingInfos: [
                { bindingInfo: { tableName: "销售明细", columnName: "月份" }, columnName: "月份" },
                { bindingInfo: { tableName: "销售明细", columnName: "区域" }, columnName: "区域" },
                {
                  bindingInfo: { tableName: "销售明细", columnName: "产品线" },
                  columnName: "产品线",
                },
                {
                  bindingInfo: { tableName: "销售明细", columnName: "销售额" },
                  columnName: "销售额",
                },
                { bindingInfo: { tableName: "销售明细", columnName: "成本" }, columnName: "成本" },
                {
                  bindingInfo: { tableName: "销售明细", columnName: "订单数" },
                  columnName: "订单数",
                },
                {
                  bindingInfo: { tableName: "销售明细", columnName: "满意度" },
                  columnName: "满意度",
                },
              ],
            },
          },
        ],
      },
    },
  },
});

export default config;
