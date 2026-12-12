import { expect, it } from "vitest";
import { salesErrorMessage } from "./cells/sales-dashboard/src/dashboard.ts";

it("shows readable errors without exposing unrelated response fields", () => {
  expect(salesErrorMessage(new Error("服务超时"))).toBe("服务超时");
  expect(salesErrorMessage({ message: "没有权限", trace: "internal" })).toBe("没有权限");
  expect(salesErrorMessage("连接失败")).toBe("连接失败");
  expect(salesErrorMessage({ status: 503 })).toBe("暂时无法读取销售数据，请稍后重试。");
});
