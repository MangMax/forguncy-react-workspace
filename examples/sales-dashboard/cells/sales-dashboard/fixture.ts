/**
 * 驾驶舱的本地 mock fixture — `vp dev` 安装这份对象来预测页面。
 *
 * 只声明机制支持的四个字段。声明式 `properties`/`eventHandlers`（title/accentColor/onMonthSelect）
 * 是动态 props，不属于 base props，当前 mock 机制无法注入——本地渲染靠 `??` 默认值兜底，
 * 真机上由设计器绑定写入注入。数据源/命令/权限按真实形状填充。
 */
import { createMockDataSource } from "@forguncy-react-workspace/runtime";
import type { MockRuntimeFacadeOptions } from "@forguncy-react-workspace/runtime";

import type { DashboardServerCommands } from "./src/dashboard.ts";

const MONTHS = ["1月", "2月", "3月", "4月", "5月", "6月"];
const REGIONS = ["华东", "华南", "华北", "西部"];
const PRODUCT_LINES = ["核心产品", "服务", "其他"];

function buildRows() {
  const rows = [];
  let id = 1;
  const base: Record<string, number> = { 华东: 84, 华南: 72, 华北: 58, 西部: 40 };
  const factor: Record<string, number> = { 核心产品: 1, 服务: 0.55, 其他: 0.3 };
  for (let monthIndex = 0; monthIndex < MONTHS.length; monthIndex++) {
    const growth = 1 + monthIndex * 0.13;
    for (const region of REGIONS) {
      for (const productLine of PRODUCT_LINES) {
        const sales = Math.round(base[region] * factor[productLine] * growth * 10) / 10;
        rows.push({
          ID: id++,
          月份: MONTHS[monthIndex],
          区域: region,
          产品线: productLine,
          销售额: sales,
          成本: Math.round(sales * 0.52 * 10) / 10,
          订单数: Math.round(sales * 0.45),
          满意度: 72 + ((id * 7) % 26),
        });
      }
    }
  }
  return rows;
}

const options: MockRuntimeFacadeOptions<DashboardServerCommands> = {
  forguncyMembers: {
    hasPermission: (permissionName: string) => permissionName === "SalesDashboard.Read",
    getPermissions: (): Partial<Record<string, boolean>> => ({ "SalesDashboard.Read": true }),
  },
  cellProps: { Permissions: { "SalesDashboard.Read": true } },
  serverCommands: {
    GetSalesData: async () => ({ errorCode: 0, errorMessage: "OK", data: buildRows() }),
  },
  dataSources: {
    Sales: createMockDataSource(buildRows(), { totalCount: buildRows().length }),
  },
};

export default options;
