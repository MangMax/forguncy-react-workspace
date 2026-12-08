import { runtimeFacade } from "@forguncy-react-workspace/runtime";

function summaryFor(selection: string, snapshotText: unknown): string | null | undefined {
  if (typeof snapshotText !== "string" || snapshotText === "") return undefined;
  try {
    const snapshot: unknown = JSON.parse(snapshotText);
    if (snapshot === null || typeof snapshot !== "object" ||
      !("recordId" in snapshot) || snapshot.recordId !== selection ||
      !("summary" in snapshot)) return undefined;
    return snapshot.summary === null || typeof snapshot.summary === "string" ? snapshot.summary : undefined;
  } catch {
    return undefined;
  }
}

export function App() {
  const host = runtimeFacade<never, "recordId" | "recordSnapshot", "onReturn">();
  const recordId = host.cellProperty<string>("recordId");
  const summary = summaryFor(recordId, host.cellProperty("recordSnapshot"));

  return (
    <section aria-label="走访记录摘要">
      <h2>走访记录 {recordId}</h2>
      <p role="status">{summary === undefined ? "等待走访记录" : summary === null ? "未找到走访记录" : summary}</p>
      <button type="button" disabled={!recordId} onClick={() => host.fireEvent("onReturn", recordId)}>
        返回列表
      </button>
    </section>
  );
}
