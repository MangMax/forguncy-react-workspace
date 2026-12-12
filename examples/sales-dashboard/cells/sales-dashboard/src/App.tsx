/**
 * 销售业绩驾驶舱 — 深色安静的数据工作台。
 *
 * 设计方向：克制的深墨蓝画布 + 单一琥珀金强调色，等宽数字让数据成为主角。
 * 这一页同时是 Epic #175 能力的真实展示：声明式属性驱动标题/强调色、
 * 数据源/命令/权限经强类型 facade、月份选择与导出经声明事件上报。
 */
import { useMemo, useState } from "react";

import {
  aggregateByMonth,
  aggregateByProductLine,
  aggregateByRegion,
  fireExport,
  fireMonthSelect,
  formatWan,
  mayReadDashboard,
  readAccentColor,
  readTitle,
  salesErrorMessage,
  summarize,
  useSalesRows,
} from "./dashboard.ts";
import type { MonthAggregate, RegionAggregate, ProductLineAggregate } from "./dashboard.ts";

/** 等宽数字——所有可比较的数值统一用它对齐。 */
const NUM: React.CSSProperties = {
  fontVariantNumeric: "tabular-nums",
  fontFeatureSettings: '"tnum"',
};

export function App() {
  const { rows, error } = useSalesRows();
  const [selectedMonth, setSelectedMonth] = useState<string | null>(null);

  const mayRead = mayReadDashboard();
  const title = readTitle() || "销售业绩驾驶舱";
  const accent = readAccentColor() || "#f5a623";

  const months = useMemo(() => aggregateByMonth(rows), [rows]);
  const regions = useMemo(() => aggregateByRegion(rows), [rows]);
  const productLines = useMemo(() => aggregateByProductLine(rows), [rows]);

  const visibleRows = useMemo(
    () => (selectedMonth === null ? rows : rows.filter((row) => row.月份 === selectedMonth)),
    [rows, selectedMonth],
  );
  const summary = useMemo(() => summarize(visibleRows), [visibleRows]);

  if (!mayRead) {
    return (
      <div style={{ ...shellStyle, display: "grid", placeItems: "center", minHeight: 320 }}>
        <div role="alert" style={{ textAlign: "center" }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: "#e6e1d8" }}>没有查看权限</div>
          <div style={{ fontSize: 12.5, color: "#8b93a1", marginTop: 8 }}>
            当前用户缺少 SalesDashboard.Read 权限，请联系管理员开通。
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ ...shellStyle, display: "grid", placeItems: "center", minHeight: 320 }}>
        <div role="alert" style={{ textAlign: "center" }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: "#e6e1d8" }}>数据加载失败</div>
          <div style={{ fontSize: 12.5, color: "#8b93a1", marginTop: 8 }}>{salesErrorMessage(error)}</div>
        </div>
      </div>
    );
  }

  return (
    <div style={shellStyle}>
      {/* 顶栏：标题 + 全局月份筛选 + 导出，同一作用域并成紧凑一排 */}
      <header style={topbarStyle}>
        <div>
          <h1 style={titleStyle}>{title}</h1>
          <p style={subtitleStyle}>按月 × 区域 × 产品线 · 共 {rows.length} 条明细</p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <MonthFilter
            months={months.map((m) => m.month)}
            selected={selectedMonth}
            accent={accent}
            onSelect={(month) => {
              const next = month === selectedMonth ? null : month;
              setSelectedMonth(next);
              if (next !== null) fireMonthSelect(next);
            }}
          />
          <button type="button" onClick={() => fireExport()} style={exportButtonStyle(accent)}>
            导出报表
          </button>
        </div>
      </header>

      {/* KPI 行：同一判断的总量与拆分成连续区域，不另做重复大图形 */}
      <section style={kpiRowStyle}>
        <Kpi
          label="销售额"
          value={formatWan(summary.sales)}
          unit="万元"
          accent={accent}
          emphasize
        />
        <Kpi label="成本" value={formatWan(summary.cost)} unit="万元" accent={accent} />
        <Kpi
          label="毛利"
          value={formatWan(summary.profit)}
          unit="万元"
          accent={accent}
          positive={summary.profit >= 0}
        />
        <Kpi
          label="毛利率"
          value={(summary.margin * 100).toFixed(1)}
          unit="%"
          accent={accent}
          positive={summary.margin >= 0.4}
        />
        <Kpi label="订单数" value={String(summary.orders)} unit="单" accent={accent} />
      </section>

      {/* 主数据区：趋势 + 区域对比 按主次分配空间 */}
      <section style={mainGridStyle}>
        <TrendChart
          months={months}
          accent={accent}
          selectedMonth={selectedMonth}
          onSelect={(month) => {
            setSelectedMonth(month === selectedMonth ? null : month);
          }}
        />
        <RegionChart regions={regions} accent={accent} />
      </section>

      {/* 产品线占比 + 明细表 */}
      <section style={bottomGridStyle}>
        <ProductLinePanel productLines={productLines} accent={accent} />
        <DetailTable rows={visibleRows} accent={accent} />
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 顶栏月份筛选
// ---------------------------------------------------------------------------

function MonthFilter({
  months,
  selected,
  accent,
  onSelect,
}: {
  readonly months: readonly string[];
  readonly selected: string | null;
  readonly accent: string;
  readonly onSelect: (month: string) => void;
}) {
  return (
    <div
      style={{
        display: "flex",
        gap: 2,
        background: "rgba(255,255,255,0.04)",
        borderRadius: 8,
        padding: 3,
      }}
    >
      {months.map((month) => {
        const active = month === selected;
        return (
          <button
            key={month}
            type="button"
            onClick={() => onSelect(month)}
            style={{
              border: "none",
              cursor: "pointer",
              borderRadius: 6,
              padding: "5px 11px",
              fontSize: 12.5,
              fontWeight: active ? 600 : 500,
              transition: "background 140ms ease, color 140ms ease",
              background: active ? accent : "transparent",
              color: active ? "#151008" : "#9aa3b2",
              ...NUM,
            }}
          >
            {month}
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// KPI
// ---------------------------------------------------------------------------

function Kpi({
  label,
  value,
  unit,
  accent,
  emphasize,
  positive,
}: {
  readonly label: string;
  readonly value: string;
  readonly unit: string;
  readonly accent: string;
  readonly emphasize?: boolean;
  readonly positive?: boolean;
}) {
  const valueColor = positive === undefined ? "#ece7db" : positive ? accent : "#e5636f";
  return (
    <div style={kpiCardStyle}>
      <div style={kpiLabelStyle}>{label}</div>
      <div style={{ display: "flex", alignItems: "baseline", gap: 5, marginTop: 7 }}>
        <span
          style={{
            fontSize: emphasize ? 30 : 24,
            fontWeight: emphasize ? 700 : 600,
            lineHeight: 1,
            color: valueColor,
            ...NUM,
          }}
        >
          {value}
        </span>
        <span style={{ fontSize: 12, color: "#78828f" }}>{unit}</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 月度趋势图（纯 SVG 面积图，销售额 vs 成本）
// ---------------------------------------------------------------------------

function TrendChart({
  months,
  accent,
  selectedMonth,
  onSelect,
}: {
  readonly months: readonly MonthAggregate[];
  readonly accent: string;
  readonly selectedMonth: string | null;
  readonly onSelect: (month: string) => void;
}) {
  const W = 560;
  const H = 190;
  const PAD = { top: 18, right: 12, bottom: 30, left: 40 };
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const max = Math.max(...months.map((m) => m.sales), 1);

  const x = (index: number) =>
    PAD.left + (months.length <= 1 ? innerW / 2 : (index / (months.length - 1)) * innerW);
  const y = (value: number) => PAD.top + innerH - (value / max) * innerH;

  const salesPoints = months.map((m, i) => `${x(i)},${y(m.sales)}`).join(" ");
  const costPoints = months.map((m, i) => `${x(i)},${y(m.cost)}`).join(" ");
  const areaPath =
    `M${PAD.left},${PAD.top + innerH} ` +
    months.map((m, i) => `L${x(i)},${y(m.sales)}`).join(" ") +
    ` L${PAD.left + innerW},${PAD.top + innerH} Z`;

  return (
    <div style={panelStyle}>
      <PanelHeader title="月度销售趋势" hint="销售额 vs 成本 · 万元" accent={accent} />
      <svg
        width="100%"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label="月度销售趋势图"
        style={{ display: "block" }}
      >
        <defs>
          <linearGradient id="salesArea" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={accent} stopOpacity="0.32" />
            <stop offset="100%" stopColor={accent} stopOpacity="0.02" />
          </linearGradient>
        </defs>
        {/* 网格线 */}
        {[0.25, 0.5, 0.75, 1].map((ratio) => {
          const gy = PAD.top + innerH - ratio * innerH;
          return (
            <g key={ratio}>
              <line
                x1={PAD.left}
                y1={gy}
                x2={PAD.left + innerW}
                y2={gy}
                stroke="rgba(255,255,255,0.05)"
                strokeWidth="1"
              />
              <text
                x={PAD.left - 8}
                y={gy + 3.5}
                textAnchor="end"
                fontSize="10"
                fill="#6b7482"
                style={NUM}
              >
                {Math.round(max * ratio)}
              </text>
            </g>
          );
        })}
        <path d={areaPath} fill="url(#salesArea)" />
        <polyline
          points={salesPoints}
          fill="none"
          stroke={accent}
          strokeWidth="2.2"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        <polyline
          points={costPoints}
          fill="none"
          stroke="#2dd4bf"
          strokeWidth="1.6"
          strokeDasharray="1 0"
          strokeLinejoin="round"
          opacity="0.85"
        />
        {/* 数据点 + 月份标签 + 可点热区 */}
        {months.map((m, i) => {
          const active = m.month === selectedMonth;
          return (
            <g key={m.month} onClick={() => onSelect(m.month)} style={{ cursor: "pointer" }}>
              <rect
                x={x(i) - innerW / months.length / 2}
                y={PAD.top}
                width={innerW / months.length}
                height={innerH}
                fill="transparent"
              />
              {active ? (
                <rect
                  x={x(i) - innerW / months.length / 2}
                  y={PAD.top}
                  width={innerW / months.length}
                  height={innerH}
                  fill="rgba(255,255,255,0.05)"
                  rx="4"
                />
              ) : null}
              <circle
                cx={x(i)}
                cy={y(m.sales)}
                r={active ? 5 : 3.5}
                fill={accent}
                stroke="#0f1419"
                strokeWidth="1.6"
              />
              <circle
                cx={x(i)}
                cy={y(m.cost)}
                r={active ? 4 : 2.5}
                fill="#2dd4bf"
                stroke="#0f1419"
                strokeWidth="1.4"
              />
              <text
                x={x(i)}
                y={H - 10}
                textAnchor="middle"
                fontSize="11"
                fill={active ? "#ece7db" : "#78828f"}
                fontWeight={active ? 600 : 400}
                style={NUM}
              >
                {m.month}
              </text>
              <title>{`${m.month} 销售额 ${formatWan(m.sales)} 万 · 成本 ${formatWan(m.cost)} 万 · 毛利 ${formatWan(m.profit)} 万`}</title>
            </g>
          );
        })}
      </svg>
      <div style={legendStyle}>
        <LegendSwatch color={accent} label="销售额" />
        <LegendSwatch color="#2dd4bf" label="成本" />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 区域对比条形图
// ---------------------------------------------------------------------------

function RegionChart({
  regions,
  accent,
}: {
  readonly regions: readonly RegionAggregate[];
  readonly accent: string;
}) {
  const max = Math.max(...regions.map((r) => r.sales), 1);
  const sorted = [...regions].sort((a, b) => b.sales - a.sales);
  return (
    <div style={panelStyle}>
      <PanelHeader title="区域对比" hint="销售额 · 万元" accent={accent} />
      <div style={{ display: "flex", flexDirection: "column", gap: 16, marginTop: 6 }}>
        {sorted.map((region) => (
          <div key={region.region}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "baseline",
                marginBottom: 6,
              }}
            >
              <span style={{ fontSize: 13, fontWeight: 500, color: "#d6d0c4" }}>
                {region.region}
              </span>
              <span style={{ fontSize: 13, fontWeight: 600, color: "#ece7db", ...NUM }}>
                {formatWan(region.sales)}
              </span>
            </div>
            <div
              style={{
                height: 7,
                background: "rgba(255,255,255,0.05)",
                borderRadius: 4,
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  height: "100%",
                  width: `${(region.sales / max) * 100}%`,
                  background: `linear-gradient(90deg, ${accent}cc, ${accent})`,
                  borderRadius: 4,
                  transition: "width 400ms ease",
                }}
              />
            </div>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                marginTop: 5,
                fontSize: 11,
                color: "#78828f",
              }}
            >
              <span>成本 {formatWan(region.cost)}</span>
              <span>满意度 {region.satisfaction.toFixed(0)}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 产品线占比
// ---------------------------------------------------------------------------

function ProductLinePanel({
  productLines,
  accent,
}: {
  readonly productLines: readonly ProductLineAggregate[];
  readonly accent: string;
}) {
  const colors = [accent, "#2dd4bf", "#7c8cf8"];
  return (
    <div style={panelStyle}>
      <PanelHeader title="产品线构成" hint="销售额占比" accent={accent} />
      {/* 占比条 */}
      <div
        style={{
          display: "flex",
          height: 10,
          borderRadius: 5,
          overflow: "hidden",
          margin: "10px 0 18px",
          background: "rgba(255,255,255,0.04)",
        }}
      >
        {productLines.map((line, index) => (
          <div
            key={line.productLine}
            style={{
              width: `${line.share * 100}%`,
              background: colors[index % colors.length],
              transition: "width 400ms ease",
            }}
          />
        ))}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 13 }}>
        {productLines.map((line, index) => (
          <div
            key={line.productLine}
            style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 2,
                  background: colors[index % colors.length],
                  flexShrink: 0,
                }}
              />
              <span style={{ fontSize: 13, color: "#d6d0c4" }}>{line.productLine}</span>
            </div>
            <div style={{ display: "flex", alignItems: "baseline", gap: 12 }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: "#ece7db", ...NUM }}>
                {formatWan(line.sales)}
              </span>
              <span
                style={{ fontSize: 11.5, color: "#78828f", width: 42, textAlign: "right", ...NUM }}
              >
                {(line.share * 100).toFixed(1)}%
              </span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 明细表
// ---------------------------------------------------------------------------

function DetailTable({
  rows,
  accent,
}: {
  readonly rows: readonly import("./dashboard.ts").SalesRow[];
  readonly accent: string;
}) {
  const sorted = [...rows].sort((a, b) => b.销售额 - a.销售额).slice(0, 12);
  const maxSales = sorted.length === 0 ? 1 : sorted[0].销售额;
  return (
    <div style={{ ...panelStyle, display: "flex", flexDirection: "column" }}>
      <PanelHeader title="销售明细" hint={`销售额 Top ${sorted.length} · 万元`} accent={accent} />
      <div style={{ overflowY: "auto", flex: 1, marginTop: 2 }}>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
          <thead>
            <tr>
              {["月份", "区域", "产品线", "销售额", "毛利", "订单", "满意度"].map((column) => (
                <th
                  key={column}
                  style={{
                    textAlign:
                      column === "产品线" || column === "区域" || column === "月份"
                        ? "left"
                        : "right",
                    padding: "7px 10px",
                    fontSize: 11,
                    fontWeight: 500,
                    color: "#78828f",
                    borderBottom: "1px solid rgba(255,255,255,0.07)",
                    position: "sticky",
                    top: 0,
                    background: "#161d26",
                  }}
                >
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sorted.map((row, index) => {
              const profit = row.销售额 - row.成本;
              return (
                <tr
                  key={row.ID}
                  style={{ background: index % 2 === 1 ? "rgba(255,255,255,0.02)" : "transparent" }}
                >
                  <td style={cellStyle("left")}>{row.月份}</td>
                  <td style={cellStyle("left")}>{row.区域}</td>
                  <td style={cellStyle("left")}>{row.产品线}</td>
                  <td
                    style={{
                      ...cellStyle("right"),
                      position: "relative",
                      fontWeight: 600,
                      color: "#ece7db",
                    }}
                  >
                    <span
                      style={{
                        position: "absolute",
                        left: 0,
                        top: "50%",
                        transform: "translateY(-50%)",
                        width: 3,
                        height: 13,
                        borderRadius: 2,
                        background: accent,
                        opacity: 0.28 + 0.72 * (row.销售额 / maxSales),
                      }}
                    />
                    {formatWan(row.销售额)}
                  </td>
                  <td style={{ ...cellStyle("right"), color: profit >= 0 ? "#8fd6c9" : "#e5636f" }}>
                    {formatWan(profit)}
                  </td>
                  <td style={{ ...cellStyle("right"), color: "#aeb6c2" }}>{row.订单数}</td>
                  <td style={{ ...cellStyle("right"), color: "#aeb6c2" }}>{row.满意度}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 共享样式与小组件
// ---------------------------------------------------------------------------

function PanelHeader({
  title,
  hint,
  accent,
}: {
  readonly title: string;
  readonly hint: string;
  readonly accent: string;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        marginBottom: 12,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
        <span style={{ width: 3, height: 15, borderRadius: 2, background: accent }} />
        <h2 style={{ margin: 0, fontSize: 14, fontWeight: 600, color: "#e6e1d8" }}>{title}</h2>
      </div>
      <span style={{ fontSize: 11, color: "#6b7482" }}>{hint}</span>
    </div>
  );
}

function LegendSwatch({ color, label }: { readonly color: string; readonly label: string }) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        fontSize: 11.5,
        color: "#9aa3b2",
      }}
    >
      <span style={{ width: 12, height: 2.5, borderRadius: 2, background: color }} />
      {label}
    </span>
  );
}

function cellStyle(align: "left" | "right"): React.CSSProperties {
  return {
    padding: "7px 10px",
    textAlign: align,
    color: "#c3cad4",
    borderBottom: "1px solid rgba(255,255,255,0.04)",
    ...NUM,
  };
}

const shellStyle: React.CSSProperties = {
  background: "#0f1419",
  color: "#c3cad4",
  fontFamily: '-apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  padding: "20px 22px",
  borderRadius: 4,
  minHeight: 480,
};

const topbarStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "flex-end",
  justifyContent: "space-between",
  flexWrap: "wrap",
  gap: 14,
  marginBottom: 18,
};

const titleStyle: React.CSSProperties = {
  margin: 0,
  fontSize: 20,
  fontWeight: 700,
  color: "#f0ece1",
  letterSpacing: 0.2,
};
const subtitleStyle: React.CSSProperties = { margin: "5px 0 0", fontSize: 12, color: "#78828f" };

function exportButtonStyle(accent: string): React.CSSProperties {
  return {
    border: `1px solid ${accent}55`,
    background: `${accent}14`,
    color: accent,
    fontSize: 12.5,
    fontWeight: 600,
    borderRadius: 8,
    padding: "7px 15px",
    cursor: "pointer",
  };
}

const kpiRowStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(5, 1fr)",
  gap: 14,
  marginBottom: 16,
};

const kpiCardStyle: React.CSSProperties = {
  background: "#161d26",
  borderRadius: 10,
  padding: "13px 16px 15px",
  border: "1px solid rgba(255,255,255,0.04)",
};

const kpiLabelStyle: React.CSSProperties = { fontSize: 11.5, color: "#78828f", fontWeight: 500 };

const mainGridStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "1.6fr 1fr",
  gap: 14,
  marginBottom: 14,
};

const bottomGridStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "1fr 1.7fr",
  gap: 14,
};

const panelStyle: React.CSSProperties = {
  background: "#161d26",
  borderRadius: 10,
  padding: "15px 17px",
  border: "1px solid rgba(255,255,255,0.04)",
  minWidth: 0,
};

const legendStyle: React.CSSProperties = {
  display: "flex",
  gap: 18,
  marginTop: 8,
  paddingLeft: 40,
};
