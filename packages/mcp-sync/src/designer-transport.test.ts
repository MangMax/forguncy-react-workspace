/**
 * The designer transport, against a fake caller.
 *
 * What this file can establish: that the module sends the script it says it sends, asks
 * for the permission mode it declares, and maps the product's three response shapes onto
 * the contract's three read states correctly. What it cannot: that a real designer accepts
 * any of it. #20's real-session validation is recorded on the Issue; this is its local
 * counterpart, and AGENTS.md rule 7 keeps the two apart.
 *
 * The fake caller is a *recorder*, and the assertions are mostly about the script text it
 * was handed. That is deliberate: the script is the wire shape, and the failure this
 * guards against is a payload that reads correctly in TypeScript and arrives at the
 * designer mangled — a generated source string interpolated into a script rather than
 * embedded as data, or a `frontendLibraries` entry keyed by something other than
 * `libraryId`.
 */

import { describe, expect, it } from "vitest";

import { createDesignerSyncPort, DESIGNER_EXECUTE_TOOL, runtimePageUrl } from "./designer-transport.ts";
import type { DesignerCallTool, DesignerPermissionMode } from "./designer-transport.ts";
import { issueSetCellsRequest } from "./port.ts";
import type { ReadCellSourceResult } from "./port.ts";

/** A code string chosen to break naive interpolation: quotes, backslashes, newlines. */
const AWKWARD_CODE =
  '/* Generated */\nvar s = "it\'s \\"fine\\"";\nfunction App() { return null; }\n';

interface Recorded {
  readonly name: string;
  readonly code: string;
  readonly permissionMode: DesignerPermissionMode;
}

/**
 * A caller that records, and answers with whatever the test set.
 *
 * `answer` receives the script so a test can assert on it and still return a canned
 * response — the two are usually about the same call.
 */
function recorder(answer: (script: string) => unknown): { callTool: DesignerCallTool; calls: readonly Recorded[] } {
  const calls: Recorded[] = [];
  const callTool: DesignerCallTool = async (name, args) => {
    calls.push({ name, code: args.code, permissionMode: args.permissionMode });
    return answer(args.code);
  };
  return { callTool, calls };
}

/**
 * The product's answer envelope, as MCP actually returns it.
 *
 * Wrapped in the JSON-RPC `result` on purpose: the first version of this fake returned the
 * bare `{ content }` object, and the real designer returned `{ result: { content } }` — so
 * the unit tests passed while the validation failed. The fake now matches the wire, which
 * is the whole reason a transport test is worth writing.
 */
function ok(value: unknown): unknown {
  return {
    result: { isError: false, content: [{ type: "text", text: JSON.stringify({ status: "success", result: value }) }] },
  };
}

/** The `payload` a write script embeds, parsed the way the designer would receive it. */
interface WritePayload {
  readonly pageName: string;
  readonly cells: readonly {
    readonly cell: string;
    readonly cellType: string;
    readonly cellTypeProps: Record<string, unknown>;
  }[];
}

/**
 * Parse the write's payload back out of the script.
 *
 * Asserting on the parsed object rather than on substrings is what makes "the host bindings
 * survived" a statement about the wire payload instead of about the test's own quoting.
 */
function writePayloadOf(script: string): WritePayload {
  const line = script.split("\n").find(entry => entry.startsWith("const payload = "));
  if (line === undefined) throw new Error(`The write script carried no payload:\n${script}`);
  return JSON.parse(line.slice("const payload = ".length, -1)) as WritePayload;
}

/**
 * A caller for a write: it answers the pre-write host-binding read, then the write.
 *
 * `existingCells` is the `cells` array `getCells` reports — `[]` for a blank target — and
 * `"unreadable"` produces an answer with no `cells` array, which is the truncated shape the
 * transport must refuse rather than read as "nothing to preserve".
 */
function hostCellRecorder(existingCells: readonly unknown[] | "unreadable" = []): {
  callTool: DesignerCallTool;
  calls: readonly Recorded[];
  writeScript: () => string;
} {
  const calls: Recorded[] = [];
  const callTool: DesignerCallTool = async (name, args) => {
    calls.push({ name, code: args.code, permissionMode: args.permissionMode });
    if (args.code.includes("api.page.getCells")) {
      return existingCells === "unreadable" ? ok({ pageName: "P" }) : ok({ pageName: "P", cells: existingCells });
    }
    return ok({});
  };
  const writeScript = (): string => {
    const write = calls.find(call => call.code.includes("api.page.setCells"));
    if (write === undefined) throw new Error("No setCells call was recorded.");
    return write.code;
  };
  return { callTool, calls, writeScript };
}

describe("the designer transport", () => {
  it("checks project identity within the designer write, save and generation scripts", async () => {
    const expected = "C:\\designer\\Expected.fgcp";
    const actions: string[] = [];
    let active = "C:\\designer\\Other.fgcp";
    const api = {
      app: {
        getProjectSaveStatus: () => ({ currentFilePath: active, containsUnsavedChanges: false }),
        saveProject: () => { actions.push("save"); return { saved: true }; },
        generateProject: () => { actions.push("generate"); return { url: "http://localhost/Forguncy" }; },
      },
      page: {
        getCells: () => ({ cells: [] }),
        setCells: () => { actions.push("write"); return {}; },
      },
    };
    const port = createDesignerSyncPort({
      callTool: async (_name, { code }) => ok(await new Function("api", `return (async () => { ${code} })();`)(api)),
    });
    const guard = { currentFilePath: expected, requireClean: true, expectedCell: { kind: "blank" } as const };
    const write = issueSetCellsRequest({
      pageName: "Page",
      cells: [{ cell: "B4", cellType: "ReactCellTypeCellType", cellTypeProps: { code: AWKWARD_CODE, frontendLibraries: [] } }],
    });
    await expect(port.setCells(write, guard)).rejects.toThrow("active designer project changed");
    await expect(port.saveProject(guard)).rejects.toThrow("active designer project changed");
    await expect(port.generatePageAsync({ pageName: "Page" }, guard)).rejects.toThrow("active designer project changed");
    expect(actions).toEqual([]);

    active = expected;
    await port.setCells(write, guard);
    await port.saveProject(guard);
    expect(await port.generatePageAsync({ pageName: "Page" }, guard)).toEqual({
      pageName: "Page", pageUrl: "http://localhost/Forguncy/Page",
    });
    expect(actions).toEqual(["write", "save", "generate"]);
  });

  it("drives every operation through the one execute tool, as a script", async () => {
    const { callTool, calls } = recorder(() => ok([]));
    const port = createDesignerSyncPort({ callTool });

    await port.listFrontendLibraries({});

    expect(calls.map(call => call.name)).toEqual([DESIGNER_EXECUTE_TOOL]);
    expect(calls[0].code).toContain("api.app.listFrontendLibraries");
  });

  // The failure this pins: a generated source string with quotes and backslashes is
  // *data*, and a script built by interpolation would either break or, worse, run.
  it("embeds code as data, surviving quotes, backslashes and newlines", async () => {
    const { callTool, writeScript } = hostCellRecorder();
    const port = createDesignerSyncPort({ callTool });

    await port.setCells(
      issueSetCellsRequest({
        pageName: "OrderPage",
        cells: [
          {
            cell: "A1",
            cellType: "ReactCellTypeCellType",
            cellTypeProps: { code: AWKWARD_CODE, frontendLibraries: [] },
          },
        ],
      }),
    );

    const script = writeScript();
    // The code travels as a JSON string literal, so the awkward characters are escaped
    // and cannot terminate the literal or start a new statement.
    expect(script).toContain(JSON.stringify(AWKWARD_CODE));
    // And it is not present verbatim, which is what interpolation would have produced.
    expect(script).not.toContain(AWKWARD_CODE);
  });

  it("keys library references by `libraryId` and nothing else", async () => {
    const { callTool, writeScript } = hostCellRecorder();
    const port = createDesignerSyncPort({ callTool });

    await port.setCells(
      issueSetCellsRequest({
        pageName: "OrderPage",
        cells: [
          {
            cell: "A1",
            cellType: "ReactCellTypeCellType",
            cellTypeProps: {
              code: "x",
              // Canonical order, which is what the *plan* produces (see `sync-plan.ts`).
              // The transport preserves the order it is handed and does not reorder, which
              // is why that guarantee lives in one place rather than two.
              frontendLibraries: [{ libraryId: "es-toolkit" }, { libraryId: "tanstack-query" }],
            },
          },
        ],
      }),
    );

    const script = writeScript();
    expect(script).toContain('"libraryId":"es-toolkit"');
    expect(script).toContain('"libraryId":"tanstack-query"');
    // No display name, no file name — #12's rule, at the wire.
    expect(script).not.toContain("TanStack Query");
    expect(script).not.toContain("bundle.js");
  });

  it("sends no cell geometry, so a merged Cell keeps it", async () => {
    const { callTool, writeScript } = hostCellRecorder();
    const port = createDesignerSyncPort({ callTool });

    await port.setCells(
      issueSetCellsRequest({
        pageName: "OrderPage",
        cells: [{ cell: "A1", cellType: "ReactCellTypeCellType", cellTypeProps: { code: "x", frontendLibraries: [] } }],
      }),
    );

    // #20 measured that omitting these preserves geometry; sending a default would reset it.
    expect(writeScript()).not.toContain("rowSpan");
    expect(writeScript()).not.toContain("colSpan");
  });

  it("asks for write permission only where it mutates", async () => {
    const { callTool, calls } = recorder(script => {
      if (script.includes("getCells")) return ok({ cells: [] });
      if (script.includes("listFrontendLibraries")) return ok([]);
      if (script.includes("checkProjectErrors")) return ok({ errorCount: 0 });
      if (script.includes("getProjectSaveStatus")) return ok({ containsUnsavedChanges: false });
      return ok({});
    });
    const port = createDesignerSyncPort({ callTool });

    await port.listFrontendLibraries({});
    await port.readCellSource({ pageName: "P", cell: "A1" });
    await port.getProjectSaveStatus({});
    await port.checkProjectErrors();
    const reads = calls.map(call => call.permissionMode);

    await port.setCells(
      issueSetCellsRequest({
        pageName: "P",
        cells: [{ cell: "A1", cellType: "ReactCellTypeCellType", cellTypeProps: { code: "x", frontendLibraries: [] } }],
      }),
    );

    expect(reads).toEqual(["readAuto", "readAuto", "readAuto", "readAuto"]);
    // checkProjectErrors is a read; the write is not. A read that asked for write authority
    // would be asking the product for more than it needs.
    expect(calls.at(-1)?.permissionMode).toBe("safeWriteAuto");
  });
});

// ---------------------------------------------------------------------------
// Host bindings the designer owns (#141)
// ---------------------------------------------------------------------------

/**
 * The data-loss bug this block pins: `api.page.setCells` replaces `cellTypeProps` wholesale.
 *
 * Measured on Forguncy 12.0.102.0 during #107's live gate — a write carrying only
 * `code`/`frontendLibraries` erased every Designer-configured host binding on an existing
 * ReactCellType Cell. Those fields are Forguncy's ("Forguncy owns the application"), so the
 * write reads the target first and carries them through. These tests assert on the parsed
 * payload, which is what the designer actually receives, not on the TypeScript value handed
 * to the port.
 */
describe("preserving the host bindings a target Cell already carries", () => {
  const HOST_BINDINGS = {
    dataSources: [{ name: "订单表", binding: "orders" }],
    permissions: ["订单管理员"],
    availableServerCommands: [{ name: "SubmitOrder" }],
    properties: { title: "订单" },
    eventHandlers: [{ event: "click", command: "SubmitOrder" }],
    imageDataSource: { name: "logo" },
    libraries: [{ id: "ext-1", version: "1.0.0" }],
    uploadLimit: 10,
  } as const;

  function existingReactCell(cellType: string, props: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      row: 0,
      col: 0,
      cellType,
      cellTypeProps: {
        ...HOST_BINDINGS,
        code: "old code",
        frontendLibraries: [{ libraryId: "old-extension" }],
        ...props,
      },
    };
  }

  async function writeOver(
    existingCells: readonly unknown[],
    request: { readonly code: string; readonly frontendLibraries: readonly { readonly libraryId: string }[] },
  ): Promise<WritePayload> {
    const { callTool, writeScript } = hostCellRecorder(existingCells);
    const port = createDesignerSyncPort({ callTool });
    await port.setCells(
      issueSetCellsRequest({
        pageName: "OrderPage",
        cells: [{ cell: "A1", cellType: "ReactCellTypeCellType", cellTypeProps: request }],
      }),
    );
    return writePayloadOf(writeScript());
  }

  it("carries every host binding through, replacing only code and the library list", async () => {
    const payload = await writeOver([existingReactCell("ReactCellType")], {
      code: "new code",
      frontendLibraries: [{ libraryId: "es-toolkit" }],
    });

    expect(payload.cells[0].cellTypeProps).toEqual({
      ...HOST_BINDINGS,
      code: "new code",
      frontendLibraries: [{ libraryId: "es-toolkit" }],
    });
  });

  // Both spellings are the same cell type to the product (#115's lesson). Preservation must
  // not depend on which one the read happened to report.
  it("recognises the target under each read-back cell-type name", async () => {
    for (const cellType of ["ReactCellType", "ReactCellTypeCellType"]) {
      const payload = await writeOver([existingReactCell(cellType)], { code: "new code", frontendLibraries: [] });

      expect(payload.cells[0].cellTypeProps, cellType).toMatchObject({
        ...HOST_BINDINGS,
        code: "new code",
      });
    }
  });

  // The artifact no longer references the old extension, so the Cell must not keep claiming
  // it. Writing `[]` is what clears it — the product persists no field for an empty list.
  it("clears a stale library list when the new artifact references none", async () => {
    const payload = await writeOver([existingReactCell("ReactCellType")], { code: "new code", frontendLibraries: [] });

    expect(payload.cells[0].cellTypeProps).toHaveProperty("frontendLibraries", []);
    expect(payload.cells[0].cellTypeProps).toMatchObject(HOST_BINDINGS);
  });

  it("preserves a target's host bindings even when its own code is not readable", async () => {
    // A damaged ReactCellType Cell still owns its bindings; the type is what decides whether
    // they are carried through, not the presence of `code`.
    const existing = { row: 0, col: 0, cellType: "ReactCellType", cellTypeProps: { ...HOST_BINDINGS } };

    const payload = await writeOver([existing], { code: "new code", frontendLibraries: [] });

    expect(payload.cells[0].cellTypeProps).toEqual({
      ...HOST_BINDINGS,
      code: "new code",
      frontendLibraries: [],
    });
  });

  it("writes only code and references onto a blank cell", async () => {
    const payload = await writeOver([], { code: "new code", frontendLibraries: [{ libraryId: "es-toolkit" }] });

    expect(payload.cells[0].cellTypeProps).toEqual({
      code: "new code",
      frontendLibraries: [{ libraryId: "es-toolkit" }],
    });
  });

  // A foreign cell type's props belong to a Cell sync may not write; inheriting them would
  // move one cell type's configuration onto another.
  it("does not inherit a foreign cell type's props", async () => {
    const foreign = {
      row: 0,
      col: 0,
      cellType: "TextCellType",
      cellTypeProps: { dataSources: [{ name: "订单表" }], code: "foreign code" },
    };

    const payload = await writeOver([foreign], { code: "new code", frontendLibraries: [] });

    expect(payload.cells[0].cellTypeProps).toEqual({ code: "new code", frontendLibraries: [] });
  });

  it("never mutates the object the read returned", async () => {
    const existing = existingReactCell("ReactCellType");
    const before = structuredClone(existing);

    await writeOver([existing], { code: "new code", frontendLibraries: [{ libraryId: "es-toolkit" }] });

    expect(existing).toEqual(before);
  });

  // The read is a read: asking for write permission to look would ask the product for more
  // than it needs. It also has to happen before the write, or it preserves nothing.
  it("reads the target first, as a read, then writes", async () => {
    const { callTool, calls } = hostCellRecorder([existingReactCell("ReactCellType")]);
    const port = createDesignerSyncPort({ callTool });

    await port.setCells(
      issueSetCellsRequest({
        pageName: "OrderPage",
        cells: [{ cell: "A1", cellType: "ReactCellTypeCellType", cellTypeProps: { code: "x", frontendLibraries: [] } }],
      }),
    );

    expect(calls.map(call => call.permissionMode)).toEqual(["readAuto", "safeWriteAuto"]);
    expect(calls[0].code).toContain("api.page.getCells");
    expect(calls[1].code).toContain("api.page.setCells");
  });

  // The direction that must fail closed: an unreadable target means "nobody knows what
  // bindings are there", and writing anyway would erase them — the defect #141 reports.
  it("refuses to write when the target's props cannot be read", async () => {
    const { callTool, calls } = hostCellRecorder("unreadable");
    const port = createDesignerSyncPort({ callTool });

    await expect(
      port.setCells(
        issueSetCellsRequest({
          pageName: "OrderPage",
          cells: [
            { cell: "A1", cellType: "ReactCellTypeCellType", cellTypeProps: { code: "x", frontendLibraries: [] } },
          ],
        }),
      ),
    ).rejects.toThrow(/`cells` array/);
    expect(calls.some(call => call.code.includes("api.page.setCells"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The read mapping — where the product's three states meet the contract's
// ---------------------------------------------------------------------------

describe("mapping a read", () => {
  async function readWith(cellsValue: unknown): Promise<ReadCellSourceResult> {
    const { callTool } = recorder(() => ok({ pageName: "P", cells: cellsValue }));
    const port = createDesignerSyncPort({ callTool });
    return port.readCellSource({ pageName: "P", cell: "A1" });
  }

  it("reads an absent cell as blank, not as a broken answer", async () => {
    // #20 measured this: `getCells` omits a fresh Cell entirely.
    expect(await readWith([])).toEqual({ kind: "blank" });
  });

  it("reads a value-only cell as occupied, naming what it holds", async () => {
    const result = await readWith([{ row: 0, col: 0, value: "b20" }]);

    expect(result.kind).toBe("occupied");
    if (result.kind !== "occupied") return;
    expect(result.code).toContain("b20");
  });

  it("reads another cell type as occupied", async () => {
    const result = await readWith([{ row: 0, col: 0, cellType: "TextCellType" }]);

    expect(result).toEqual({ kind: "occupied", code: "a TextCellType cell" });
  });

  // The reviewer's fourth finding. `react-cell` claims "this Cell *is* a managed
  // ReactCellType", and inferring that from the presence of a `code` property would claim it
  // from a weaker fact. These cases all have a `code` and are still not ours.
  it("reads a non-React cell type that carries a code as occupied, not as ours", async () => {
    // The last three are the near misses for #115's widened name set: strings one character
    // away from the two recognised names. A prefix match, a case-insensitive comparison or a
    // `/ReactCellType/i` containment test would accept every one of them, so they are what
    // makes the *exactness* of the recognition check falsifiable rather than asserted.
    for (const cellType of [
      "UserControlPageCellType",
      "SomeOtherCellType",
      "TextCellType",
      "ReactCellTyp",
      "ReactCellTypeCell",
      "reactcelltype",
      "ReactCellTypeCellType2",
    ]) {
      const result = await readWith([{ row: 0, col: 0, cellType, cellTypeProps: { code: "function App(){}" } }]);

      expect(result.kind, cellType).toBe("occupied");
      if (result.kind !== "occupied") continue;
      expect(result.code).toContain(cellType);
    }
  });

  // The dangerous variant of the same: a foreign cell whose `code` is *empty* would become a
  // managed React Cell with empty source, classify `vacant`, and be overwritten.
  it("reads a foreign cell with an empty code as occupied, never as a vacant React Cell", async () => {
    const result = await readWith([
      { row: 0, col: 0, cellType: "UserControlPageCellType", cellTypeProps: { code: "" } },
    ]);

    expect(result.kind).toBe("occupied");
    expect(result).not.toEqual({ kind: "react-cell", code: "", frontendLibraries: [] });
  });

  // The other direction, so the name check is not simply stricter: a React Cell with a code is
  // read as ours under *every* name the product reports for this cell type.
  //
  // This is the regression #115 is about, and it failed for the measured name: the check used to
  // compare against the *write* alias (`ReactCellTypeCellType`), while the product writes that
  // alias and reads back the type name (`ReactCellType`). Every Cell sync had just written was
  // therefore classified `occupied`, so a second sync of the same artifact was refused instead of
  // found `identical`. The measured name is first because it is the one the live designer reports
  // and the one the old code got wrong.
  it("reads a React Cell under each name the product reports for the type", async () => {
    for (const cellType of ["ReactCellType", "ReactCellTypeCellType"]) {
      const result = await readWith([{ row: 0, col: 0, cellType, cellTypeProps: { code: "x" } }]);

      expect(result.kind, cellType).toBe("react-cell");
      expect(result).toEqual({ kind: "react-cell", code: "x", frontendLibraries: [], bindingProps: { code: "x" } });
    }
  });

  it("says a React-typed Cell with no readable code is damage, not a designer edit", async () => {
    const result = await readWith([{ row: 0, col: 0, cellType: "ReactCellType", cellTypeProps: {} }]);

    expect(result).toEqual({ kind: "occupied", code: "a ReactCellType cell with no readable code" });
  });

  // The direction that must not happen: mapping an occupied Cell onto an empty read.
  it("never reads an occupied cell as an empty React cell", async () => {
    for (const occupant of [{ value: 1 }, { value: "x" }, { formula: "=A2" }, { name: "total" }]) {
      const result = await readWith([{ row: 0, col: 0, ...occupant }]);
      expect(result.kind, JSON.stringify(occupant)).toBe("occupied");
      expect(result).not.toEqual({ kind: "react-cell", code: "", frontendLibraries: [] });
    }
  });

  it("reads a React cell's code and references", async () => {
    const result = await readWith([
      {
        row: 0,
        col: 0,
        cellType: "ReactCellType",
        cellTypeProps: { code: AWKWARD_CODE, frontendLibraries: [{ libraryId: "es-toolkit" }] },
      },
    ]);

    expect(result).toEqual({
      kind: "react-cell",
      code: AWKWARD_CODE,
      frontendLibraries: [{ libraryId: "es-toolkit" }],
      bindingProps: { code: AWKWARD_CODE, frontendLibraries: [{ libraryId: "es-toolkit" }] },
    });
  });

  // The product drops the field when the list is empty, so absence means empty here —
  // and the contract's "not stated" cannot be produced by this call, which read the Cell.
  it("reads a dropped reference list as an empty one", async () => {
    const result = await readWith([{ row: 0, col: 0, cellType: "ReactCellType", cellTypeProps: { code: "x" } }]);

    expect(result).toEqual({ kind: "react-cell", code: "x", frontendLibraries: [], bindingProps: { code: "x" } });
  });

  it("refuses an answer with no cells array rather than guessing", async () => {
    const { callTool } = recorder(() => ok({ pageName: "P" }));
    const port = createDesignerSyncPort({ callTool });

    await expect(port.readCellSource({ pageName: "P", cell: "A1" })).rejects.toThrow(/`cells` array/);
  });
});

// ---------------------------------------------------------------------------
// The gates that must not fail open
// ---------------------------------------------------------------------------

describe("reading results that must not be guessed", () => {
  it("refuses an error count that is absent rather than defaulting to zero", async () => {
    // The one direction that must not fail open: defaulting would report an unchecked
    // project as clean, and the sync would call that success.
    const { callTool } = recorder(() => ok({ hasError: false, message: "工程检查完成。" }));
    const port = createDesignerSyncPort({ callTool });

    await expect(port.checkProjectErrors()).rejects.toThrow(/numeric `errorCount`/);
  });

  it("reports a save only when the product says it saved", async () => {
    const saved = recorder(() => ok({ saved: true, containsUnsavedChanges: false }));
    expect(await createDesignerSyncPort({ callTool: saved.callTool }).saveProject()).toEqual({ saved: true });

    const declined = recorder(() => ok({ saved: false, containsUnsavedChanges: true }));
    expect(await createDesignerSyncPort({ callTool: declined.callTool }).saveProject()).toEqual({ saved: false });
  });

  it("refuses a save answer without a boolean `saved` rather than reading it as declined", async () => {
    // The same fail-open the save-status gate already refuses: `saved === true` would turn a
    // missing, renamed or truncated field into `false` — a persisted write reported as declined,
    // or a malformed answer read as an answer at all. Absence is not evidence of either outcome.
    const missing = recorder(() => ok({ containsUnsavedChanges: true }));
    await expect(createDesignerSyncPort({ callTool: missing.callTool }).saveProject()).rejects.toThrow(/boolean `saved`/);

    const wrongType = recorder(() => ok({ saved: "true" }));
    await expect(createDesignerSyncPort({ callTool: wrongType.callTool }).saveProject()).rejects.toThrow(/boolean `saved`/);
  });

  it("surfaces a JSON-RPC error envelope's code and message instead of reporting empty text", async () => {
    // A JSON-RPC refusal carries no `content` at all — the failure reads "carried no text" when
    // the envelope is not checked first, which hides the real diagnosis exactly when it is needed.
    const refusal = recorder(() => ({ jsonrpc: "2.0", error: { code: -32603, message: "designer exploded" }, id: 1 }));
    const port = createDesignerSyncPort({ callTool: refusal.callTool });

    await expect(port.listFrontendLibraries({})).rejects.toThrow(/-32603/);
    await expect(port.listFrontendLibraries({})).rejects.toThrow(/designer exploded/);
  });

  it("rejects a failed-status write answer rather than acknowledging it", async () => {
    // The silent-failure direction: `setCells` answers inside the same `{ status, result }`
    // wrapper as every other operation, and a call that *succeeds as a call* can still report
    // the write did not happen. Treating that envelope as an acknowledgement is the phantom
    // write this guards against.
    const calls: { code: string }[] = [];
    const callTool: DesignerCallTool = async (_name, args) => {
      calls.push({ code: args.code });
      if (args.code.includes("api.page.getCells")) {
        return ok({ pageName: "P", cells: [] });
      }
      return {
        result: {
          isError: false,
          content: [{ type: "text", text: JSON.stringify({ status: "error", message: "setCells declined" }) }],
        },
      };
    };
    const port = createDesignerSyncPort({ callTool });

    await expect(
      port.setCells(
        issueSetCellsRequest({
          pageName: "P",
          cells: [{ cell: "A1", cellType: "ReactCellTypeCellType", cellTypeProps: { code: "x", frontendLibraries: [] } }],
        }),
      ),
    ).rejects.toThrow(/error/);
    // The write was attempted, so the failure is real rather than a refused read.
    expect(calls.some(call => call.code.includes("api.page.setCells"))).toBe(true);
  });

  it("reports dirtiness only when the product says so", async () => {
    const dirty = recorder(() => ok({ containsUnsavedChanges: true }));
    expect(await createDesignerSyncPort({ callTool: dirty.callTool }).getProjectSaveStatus({})).toEqual({
      containsUnsavedChanges: true,
    });

    const clean = recorder(() => ok({ currentFilePath: "x", canSave: true, containsUnsavedChanges: false }));
    expect(await createDesignerSyncPort({ callTool: clean.callTool }).getProjectSaveStatus({})).toEqual({
      containsUnsavedChanges: false,
      currentFilePath: "x",
    });
  });

  // The fail-open the review caught: `containsUnsavedChanges === true` turns a missing or
  // renamed field into "the project is clean", the executor then skips `saveProject`, and a
  // mutation that was never persisted is reported as a successful sync. The product's own
  // response set cannot be distinguished from a truncated one by shape alone, so absence has
  // to be refused rather than interpreted.
  it("refuses a save status without a boolean rather than reading it as clean", async () => {
    // Exactly the shape #5's evidence shows for the *status* call: no `saved` field at all,
    // and — in this case — no dirtiness field either.
    const missing = recorder(() => ok({ currentFilePath: "x", canSave: true, message: "ok" }));
    await expect(createDesignerSyncPort({ callTool: missing.callTool }).getProjectSaveStatus({})).rejects.toThrow(
      /boolean `containsUnsavedChanges`/,
    );

    // A field of the wrong type is the same failure: not a boolean is not an answer.
    const wrongType = recorder(() => ok({ containsUnsavedChanges: "true" }));
    await expect(createDesignerSyncPort({ callTool: wrongType.callTool }).getProjectSaveStatus({})).rejects.toThrow(
      /boolean `containsUnsavedChanges`/,
    );
  });

  it("reports a generation with no url as an empty locator, for the gate to catch", async () => {
    const { callTool } = recorder(() => ok({ success: false, url: "", message: "no" }));
    const port = createDesignerSyncPort({ callTool });

    expect(await port.generatePageAsync({ pageName: "P" })).toEqual({ pageName: "P", pageUrl: "" });
  });
});

// ---------------------------------------------------------------------------
// The runtime locator
// ---------------------------------------------------------------------------

/**
 * The response shape these tests use is the one #20 measured, not a convenient one.
 *
 * The previous version of this file stubbed `url` as `http://localhost:63982/Forguncy/OrderPage`
 * — already assembled — so the mapping from the product's answer to a page URL was never
 * exercised, and a real run returned the runtime *base* instead of the page. A stub that
 * only has the shape the code wants cannot find that class of bug.
 */
describe("turning the generation answer into a page locator", () => {
  const BASE = "http://localhost:63982/Forguncy";

  async function generateFor(pageName: string): Promise<string> {
    // Exactly what the product answers: `url` is the base, page argument or not.
    const { callTool } = recorder(() => ok({ success: true, url: BASE, message: "ok" }));
    const port = createDesignerSyncPort({ callTool });
    return (await port.generatePageAsync({ pageName })).pageUrl;
  }

  it("names the page the product's own answer leaves out", async () => {
    // The measured behaviour: `generatePageAsync` ignores its page argument and answers with
    // the base. Returning that base would send a caller to the project's start page.
    expect(await generateFor("OrderPage")).toBe(`${BASE}/OrderPage`);
  });

  it("encodes a page name, so a space or a non-ASCII name stays one path segment", async () => {
    // #20 opened the encoded form of a Chinese page name in a browser and got the page.
    expect(await generateFor("Tanstack Query拓展包示例")).toBe(
      `${BASE}/Tanstack%20Query%E6%8B%93%E5%B1%95%E5%8C%85%E7%A4%BA%E4%BE%8B`,
    );
    // A `/` in a name must not become a path segment.
    expect(await generateFor("a/b")).toBe(`${BASE}/a%2Fb`);
  });

  it("does not double a trailing slash on the base", async () => {
    const { callTool } = recorder(() => ok({ url: `${BASE}/` }));
    const port = createDesignerSyncPort({ callTool });

    expect((await port.generatePageAsync({ pageName: "P" })).pageUrl).toBe(`${BASE}/P`);
  });

  // If a future product version honours the argument, its answer is more specific than this
  // mapping's guess and must win.
  it("leaves an answer that already names a page alone", async () => {
    const { callTool } = recorder(() => ok({ url: `${BASE}/OrderPage` }));
    const port = createDesignerSyncPort({ callTool });

    expect((await port.generatePageAsync({ pageName: "OrderPage" })).pageUrl).toBe(`${BASE}/OrderPage`);
  });

  it("maps a base with no url to the empty locator the gate refuses", async () => {
    const { callTool } = recorder(() => ok({ success: false, url: "" }));
    const port = createDesignerSyncPort({ callTool });

    // Empty stays empty: appending a page name to nothing would invent a locator, and the
    // generation gate is what reports the failure.
    expect((await port.generatePageAsync({ pageName: "P" })).pageUrl).toBe("");
  });

  it("is the pure mapping, asserted directly", () => {
    expect(runtimePageUrl(BASE, "OrderPage")).toBe(`${BASE}/OrderPage`);
    expect(runtimePageUrl(BASE, "")).toBe(BASE);
    expect(runtimePageUrl("", "OrderPage")).toBe("");
    expect(runtimePageUrl(`${BASE}/`, "OrderPage")).toBe(`${BASE}/OrderPage`);
    expect(runtimePageUrl(`${BASE}/OrderPage`, "OrderPage")).toBe(`${BASE}/OrderPage`);
  });
});

// ---------------------------------------------------------------------------
// Which generation call the adapter reaches for
// ---------------------------------------------------------------------------

/**
 * The generation script asks the build which call it has, and this block is about *that*.
 *
 * The point is not that the script contains two names — it is that the choice is made from a
 * fact about the build (`typeof api.app.<name>`) rather than from a version table the
 * repository would have to maintain. So the assertions below are about the decision reaching
 * the designer as a `typeof` test, and about the failure being *refused* rather than retried
 * into whatever else looks close.
 */
describe("choosing the generation call the build actually has", () => {
  it("sends one script that negotiates on `typeof`, naming both documented calls", async () => {
    const { callTool, calls } = recorder(() => ok({ url: "http://localhost:63982/Forguncy" }));
    const port = createDesignerSyncPort({ callTool });

    await port.generatePageAsync({ pageName: "P" });

    const script = calls[0].code;
    // The two methods are probed once each into locals, then the branches read those locals — so
    // the "both present" check below cannot be reached by a second `typeof` that disagreed with
    // the first. Both names are still reached through a `typeof` test, not through a `try`/`catch`
    // on a call that would throw, which would also swallow a real generation failure.
    expect(script).toContain('const hasGenerateProject = typeof api.app.generateProject === "function";');
    expect(script).toContain('const hasGeneratePageAsync = typeof api.app.generatePageAsync === "function";');
    // A build with neither must be refused in the script rather than called hopefully.
    expect(script).toContain("neither api.app.generateProject nor api.app.generatePageAsync");
    // And so must a build with *both* — the unmeasured shape. See the behavioural test below.
    expect(script).toContain("exposes both api.app.generateProject and api.app.generatePageAsync");
    // The executor gates on `checkProjectErrors` itself, so the product is never asked to skip
    // its own check — the same rule the previous version of this method recorded.
    expect(script).not.toContain("skipCheckProjectError");
  });

  // #116's review finding, pinned. The first version hoisted the method to a local and called it
  // bare (`const call = …; await call({})`), which is an *unbound* call — a different call from
  // `api.app.generateProject({})`, and one a method reading its own `this` would break under.
  // Measured on 12.0.101.0 every `api.app` method survives being detached, but that is evidence
  // about one build, so the call shape must not depend on a build's internals.
  it("calls each method on its receiver rather than through a hoisted function", async () => {
    const { callTool, calls } = recorder(() => ok({ url: "http://localhost:63982/Forguncy" }));
    const port = createDesignerSyncPort({ callTool });

    await port.generatePageAsync({ pageName: "P" });

    const script = calls[0].code;
    // Each branch is a method call on `api.app`, in full, at its own call site.
    expect(script).toContain("await api.app.generateProject({})");
    expect(script).toContain("await api.app.generatePageAsync({})");
    // And nothing detaches a method from its object: no `const call = api.app.<name>`, and no
    // `.call(api.app, …)` workaround either — the point is to keep the call semantics *unchanged*
    // from the version that was measured, not to re-bind a changed one.
    expect(script).not.toMatch(/=\s*api\.app\.\w+\s*[;,)]/);
    expect(script).not.toContain(".call(");
    // The answer mapping is shared by both branches, so the two cannot drift in what they relay.
    expect(script).toContain("const relay = ");
    expect(script.match(/relay\(await/g)?.length).toBe(2);
  });

  // #116's second review finding, and the reason the negotiation is not simply "newer name first".
  // The evidence establishes one call per build — `generatePageAsync` on 12.0.100.0,
  // `generateProject` on 12.0.101.0 — so a build exposing *both* is a shape nothing has measured.
  // Picking `generateProject` there would run an unverified call on a build whose verified call is
  // the other one, which is the versioned-evidence boundary bypassed at the last step.
  it("refuses a build exposing both generation calls rather than picking one", async () => {
    const { callTool, calls } = recorder(() => ok({ url: "http://localhost:63982/Forguncy" }));
    const port = createDesignerSyncPort({ callTool });

    await port.generatePageAsync({ pageName: "P" });
    const script = calls[0].code;

    // Run the script the way the designer does: a body with `api` in scope. The check is on
    // *behaviour*, not on the script text, because the property that matters is which call runs.
    const run = (api: unknown) => new Function("api", `return (async () => { ${script} })()`)(api);
    const invoked: string[] = [];
    const method = (name: string) => async () => {
      invoked.push(name);
      return { url: "http://localhost:63982/Forguncy" };
    };

    // Both present: refused, and neither called.
    await expect(
      run({ app: { generateProject: method("generateProject"), generatePageAsync: method("generatePageAsync") } }),
    ).rejects.toThrow(/both api\.app\.generateProject and api\.app\.generatePageAsync/);
    expect(invoked).toEqual([]);

    // The two measured shapes still work, each calling its own name.
    invoked.length = 0;
    await expect(run({ app: { generatePageAsync: method("generatePageAsync") } })).resolves.toEqual({
      url: "http://localhost:63982/Forguncy",
    });
    expect(invoked).toEqual(["generatePageAsync"]);

    invoked.length = 0;
    await expect(run({ app: { generateProject: method("generateProject") } })).resolves.toEqual({
      url: "http://localhost:63982/Forguncy",
    });
    expect(invoked).toEqual(["generateProject"]);
  });

  it("relays only the url, so a heavy answer cannot fail the parse", async () => {
    const { callTool, calls } = recorder(() => ok({ url: "http://localhost:63982/Forguncy", message: "ok" }));
    const port = createDesignerSyncPort({ callTool });

    const generated = await port.generatePageAsync({ pageName: "P" });

    // The script hands back a fresh object with one string field, so the product's whole
    // envelope — including anything a future build adds, and the cell code it might echo —
    // never crosses the boundary as JSON this module has to parse.
    expect(calls[0].code).toContain('typeof answer?.url === "string" ? { url: answer.url } : {}');
    expect(generated.pageUrl).toBe("http://localhost:63982/Forguncy/P");
  });

  // The direction that must fail closed: a build that answers with something other than a
  // string `url` — a renamed field, a null — must not become a locator the gate then accepts.
  it("turns a non-string url into the empty locator the gate refuses", async () => {
    for (const url of [undefined, null, 42, { href: "x" }]) {
      const { callTool } = recorder(() => ok({ url }));
      const port = createDesignerSyncPort({ callTool });

      expect((await port.generatePageAsync({ pageName: "P" })).pageUrl, JSON.stringify(url) ?? "undefined").toBe("");
    }
  });
});

// ---------------------------------------------------------------------------
// Failures are thrown, not manufactured
// ---------------------------------------------------------------------------

describe("a refused or unreadable answer", () => {
  it("throws on the product's own error flag, keeping the message", async () => {
    const { callTool } = recorder(() => ({
      result: { isError: true, content: [{ type: "text", text: "Error: boom-inner" }] },
    }));
    const port = createDesignerSyncPort({ callTool });

    await expect(port.listFrontendLibraries({})).rejects.toThrow(/refused listFrontendLibraries.*boom-inner/);
  });

  it("throws when the answer is not JSON, rather than inventing a value", async () => {
    const { callTool } = recorder(() => ({
      result: { isError: false, content: [{ type: "text", text: "<html>" }] },
    }));
    const port = createDesignerSyncPort({ callTool });

    await expect(port.listFrontendLibraries({})).rejects.toThrow(/was not JSON/);
  });

  // The layer confusion this guard exists for: reading `response.content` off a JSON-RPC
  // envelope yields nothing, and reporting an empty answer as a parse error is more useful
  // than reporting it as a value.
  it("says so when the answer was read at the wrong layer", async () => {
    const { callTool } = recorder(() => ({ jsonrpc: "2.0", id: 1, result: { isError: false } }));
    const port = createDesignerSyncPort({ callTool });

    await expect(port.listFrontendLibraries({})).rejects.toThrow(/carried no text/);
  });

  // A caller whose client already unwrapped should not have to know it must not.
  it("accepts a bare tool result as well as the envelope", async () => {
    const { callTool } = recorder(() => ({
      isError: false,
      content: [{ type: "text", text: JSON.stringify({ status: "success", result: [] }) }],
    }));
    const port = createDesignerSyncPort({ callTool });

    expect(await port.listFrontendLibraries({})).toEqual([]);
  });

  it("throws when a listing entry has no stable id", async () => {
    const { callTool } = recorder(() => ok([{ name: "TanStack Query", globalName: "TanStackQuery" }]));
    const port = createDesignerSyncPort({ callTool });

    // A display name is not an id (#12), so an entry without one is refused rather than
    // resolved by guessing which string was meant.
    await expect(port.listFrontendLibraries({})).rejects.toThrow(/no string `id`/);
  });

  it("keeps the listing's own fields, naming them as the product does", async () => {
    const { callTool } = recorder(() =>
      ok([
        {
          id: "tanstack-query",
          name: "TanStack Query",
          globalName: "TanStackQuery",
          exists: true,
          typeDefinitionAvailable: true,
          version: "1.2.3",
          integrity: "sha256-Zml4dHVyZQ==",
        },
      ]),
    );
    const port = createDesignerSyncPort({ callTool });

    expect(await port.listFrontendLibraries({})).toEqual([
      {
        id: "tanstack-query",
        name: "TanStack Query",
        globalName: "TanStackQuery",
        exists: true,
        typeDefinitionAvailable: true,
        version: "1.2.3",
        integrity: "sha256-Zml4dHVyZQ==",
      },
    ]);
  });
});
