/**
 * 驾驶舱的数据与 facade 访问层 — Epic #175 能力的真实消费。
 *
 * facade 的 `Properties`/`Events` 类型参数从 `forguncy.config.ts` 的 `bindings` 投影，
 * 同一份声明驱动部署期绑定与编译期强类型表面：在 config 里增删属性/事件，
 * 这里的 `cellProperty`/`fireEvent` 在编译期同步联动，无需手写第二份。
 */
import { runtimeFacade } from "@forguncy-react-workspace/runtime";

import type config from "../../../forguncy.config.ts";

type DeclaredBindings = (typeof config)["cells"]["salesDashboard"]["bindings"];

export type DashboardProperties = NonNullable<DeclaredBindings>["properties"] extends readonly {
  readonly propertyName: infer Name;
}[]
  ? Name
  : never;

export type DashboardEvents = NonNullable<DeclaredBindings>["eventHandlers"] extends readonly {
  readonly eventName: infer Name;
}[]
  ? Name
  : never;

/** `GetSalesData` 的参数与返回 — #5 实测命令是单对象参数，返回 `{ errorCode, errorMessage, data }`。 */
export type DashboardServerCommands = {
  readonly GetSalesData: [payload: Readonly<Record<string, unknown>>];
};

function facade() {
  return runtimeFacade<DashboardServerCommands, DashboardProperties, DashboardEvents>();
}

/** 一行销售明细，与表结构对应。 */
export interface SalesRow {
  readonly ID: number;
  readonly 月份: string;
  readonly 区域: string;
  readonly 产品线: string;
  readonly 销售额: number;
  readonly 成本: number;
  readonly 订单数: number;
  readonly 满意度: number;
}

export function salesErrorMessage(error: unknown): string {
  const message = error && typeof error === "object" && "message" in error ? error.message : error;
  return typeof message === "string" && message.trim() ? message : "暂时无法读取销售数据，请稍后重试。";
}

/** 读页面声明的 `Sales` 数据源（销售明细全表）。 */
export function useSalesRows(): {
  readonly rows: readonly SalesRow[];
  readonly loading: unknown;
  readonly error: unknown;
} {
  const sales = runtimeFacade().useDataSource("Sales", { top: 100 });
  const rows = (Array.isArray(sales.data) ? sales.data : []) as readonly SalesRow[];
  return { rows, loading: sales.loading, error: sales.error };
}

/** 通过服务端命令刷新（演示 invokeServerCommand 真实通道）。 */
export async function refreshSalesData(): Promise<unknown> {
  const result = await runtimeFacade<DashboardServerCommands>().invokeServerCommand(
    "GetSalesData",
    {},
  );
  return result;
}

/** 读页面级查看权限。 */
export function mayReadDashboard(): boolean {
  return runtimeFacade().hasPermission("SalesDashboard.Read");
}

/** 读声明的标题属性（SetPropertyValue 重渲染时即最新值，无需订阅）。 */
export function readTitle(): string {
  return facade().cellProperty<string>("title");
}

/** 读声明的强调色，经宿主的颜色转换规范化。 */
export function readAccentColor(): string {
  const raw = facade().cellProperty<string>("accentColor");
  return runtimeFacade().convertToCssColor(raw);
}

/** 触发月份选择事件 — 宿主把位置参数按 eventArgs[].name 收集后交给配置的命令树。 */
export function fireMonthSelect(month: string): void {
  facade().fireEvent("onMonthSelect", month);
}

/** 触发导出事件。 */
export function fireExport(): void {
  facade().fireEvent("onExport");
}

// ---------------------------------------------------------------------------
// 数据加工 — 纯函数，把 72 行明细聚合成驾驶舱所需的视图模型
// ---------------------------------------------------------------------------

export interface MonthAggregate {
  readonly month: string;
  readonly sales: number;
  readonly cost: number;
  readonly orders: number;
  readonly profit: number;
}

export interface RegionAggregate {
  readonly region: string;
  readonly sales: number;
  readonly cost: number;
  readonly satisfaction: number;
}

export interface ProductLineAggregate {
  readonly productLine: string;
  readonly sales: number;
  readonly share: number;
}

const MONTH_ORDER = ["1月", "2月", "3月", "4月", "5月", "6月"];

/** 按月份聚合（趋势图）。 */
export function aggregateByMonth(rows: readonly SalesRow[]): readonly MonthAggregate[] {
  return MONTH_ORDER.map((month) => {
    const monthRows = rows.filter((row) => row.月份 === month);
    const sales = monthRows.reduce((sum, row) => sum + row.销售额, 0);
    const cost = monthRows.reduce((sum, row) => sum + row.成本, 0);
    const orders = monthRows.reduce((sum, row) => sum + row.订单数, 0);
    return { month, sales, cost, orders, profit: sales - cost };
  }).filter((aggregate) => aggregate.sales > 0);
}

/** 按区域聚合（对比条形图）。 */
export function aggregateByRegion(rows: readonly SalesRow[]): readonly RegionAggregate[] {
  const regions = [...new Set(rows.map((row) => row.区域))];
  return regions.map((region) => {
    const regionRows = rows.filter((row) => row.区域 === region);
    const sales = regionRows.reduce((sum, row) => sum + row.销售额, 0);
    const cost = regionRows.reduce((sum, row) => sum + row.成本, 0);
    const satisfaction =
      regionRows.length === 0
        ? 0
        : regionRows.reduce((sum, row) => sum + row.满意度, 0) / regionRows.length;
    return { region, sales, cost, satisfaction };
  });
}

/** 按产品线聚合（占比）。 */
export function aggregateByProductLine(rows: readonly SalesRow[]): readonly ProductLineAggregate[] {
  const productLines = [...new Set(rows.map((row) => row.产品线))];
  const total = rows.reduce((sum, row) => sum + row.销售额, 0);
  return productLines
    .map((productLine) => {
      const sales = rows
        .filter((row) => row.产品线 === productLine)
        .reduce((sum, row) => sum + row.销售额, 0);
      return { productLine, sales, share: total === 0 ? 0 : sales / total };
    })
    .sort((a, b) => b.sales - a.sales);
}

/** 顶部 KPI 汇总。 */
export function summarize(rows: readonly SalesRow[]): {
  readonly sales: number;
  readonly cost: number;
  readonly profit: number;
  readonly orders: number;
  readonly margin: number;
} {
  const sales = rows.reduce((sum, row) => sum + row.销售额, 0);
  const cost = rows.reduce((sum, row) => sum + row.成本, 0);
  const orders = rows.reduce((sum, row) => sum + row.订单数, 0);
  const profit = sales - cost;
  return { sales, cost, profit, orders, margin: sales === 0 ? 0 : profit / sales };
}

/** 格式化金额（万元），等宽数字在表格/图表里对齐。 */
export function formatWan(value: number): string {
  return value.toFixed(1);
}
