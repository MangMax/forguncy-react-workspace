import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ForguncySyncPort, ReadCellSourceResult } from "@forguncy-react-workspace/mcp-sync";
import { compileProject } from "./build.ts";
import { planProjectAgainstPort } from "./plan.ts";
import { syncProject } from "./sync.ts";

const expectedProject = "C:\\Designer\\Copy\\Reference.fgcp";
const otherProject = "D:\\Designer\\Other\\Reference.fgcp";
const library = { id: "desktop-ui", globalName: "DesktopUI" };
const bindings = {
  properties: [{ propertyName: "caseId", propertyValue: '="CASE-24"' }],
};

async function sourceProject(
  run: (root: string) => Promise<void>,
  options: { legacy?: boolean; desktopImport?: string; requiredExtension?: boolean } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "fgc-worktree-"));
  try {
    for (const directory of ["desktop", "desktop-shared", "mobile"]) await mkdir(join(root, directory));
    await writeFile(join(root, "desktop", "label.ts"), 'export const label = "desktop";\n');
    await writeFile(join(root, "desktop-shared", "label.ts"), 'export const label = "shared";\n');
    await writeFile(join(root, "mobile", "App.ts"), [
      `import { label } from "../${options.desktopImport ?? "desktop-shared"}/label.ts";`,
      "export function App() { return label; }",
    ].join("\n"));
    await writeFile(join(root, "forguncy.config.mjs"), `export default ${JSON.stringify({
      ...(options.legacy ? {} : { runtime: { designerProjectPath: expectedProject } }),
      cells: {
        mobile: {
          entry: "./mobile/App.ts",
          target: { pageName: "FlowMobile", cell: "B4" },
          bindings,
          forbiddenSourceDirectories: ["desktop"],
          ...(options.requiredExtension ? { requiredFrontendLibraries: ["desktop-ui"] } : {}),
        },
      },
    })};\n`);
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function recordingPort(initial: { path?: string; dirty?: boolean; target?: ReadCellSourceResult } = {}) {
  const state = { path: initial.path, dirty: initial.dirty ?? false, target: initial.target ?? { kind: "blank" } as ReadCellSourceResult };
  const port = {
    listFrontendLibraries: vi.fn(async () => [library]),
    readCellSource: vi.fn(async () => state.target),
    getProjectSaveStatus: vi.fn(async () => ({
      containsUnsavedChanges: state.dirty,
      ...(state.path === undefined ? {} : { currentFilePath: state.path }),
    })),
    setCells: vi.fn<ForguncySyncPort["setCells"]>(async ({ cells }) => {
      const props = cells[0]!.cellTypeProps;
      state.target = { kind: "react-cell", code: props.code, frontendLibraries: props.frontendLibraries, bindingProps: {} };
      state.dirty = true;
    }),
    saveProject: vi.fn(async () => {
      state.dirty = false;
      return { saved: true };
    }),
    checkProjectErrors: vi.fn(async () => ({ errorCount: 0 })),
    generatePageAsync: vi.fn(async () => ({ pageName: "FlowMobile", pageUrl: "http://localhost/Forguncy/FlowMobile" })),
  } satisfies ForguncySyncPort;
  return { state, port };
}

describe("worktree-aware plan and sync", () => {
  it("holds a different designer project without inspecting or writing its targets", () => sourceProject(async root => {
    const build = await compileProject({ root, write: false });
    const { port } = recordingPort({ path: otherProject });
    const { report: plan, plans } = await planProjectAgainstPort(build, { port, overwrite: "force" });
    expect(plan.source.root).toBe(root);
    expect(plan.designer).toMatchObject({ expectedProject, actualProject: otherProject, identity: "mismatch" });
    expect(plan.cells[0]).toMatchObject({ target: { pageName: "FlowMobile", cell: "B4" }, targetStateRead: false, wouldWrite: false });
    expect(plans[0]?.plan.gate).toBe("refused");
    expect((await syncProject(build, { port })).cells[0]?.status).toBe("refused");
    expect(port.readCellSource).not.toHaveBeenCalled();
    expect(port.setCells).not.toHaveBeenCalled();
    expect(port.saveProject).not.toHaveBeenCalled();
    expect(port.generatePageAsync).not.toHaveBeenCalled();
  }));

  it("revalidates project identity after a plan and again before a write", () => sourceProject(async root => {
    const build = await compileProject({ root, write: false });
    const { port, state } = recordingPort({ path: expectedProject });
    expect((await planProjectAgainstPort(build, { port })).report.writable).toEqual(["mobile"]);
    state.path = otherProject;
    expect((await syncProject(build, { port })).designer.identity).toBe("mismatch");
    state.path = expectedProject;
    port.readCellSource.mockImplementation(async () => {
      state.path = otherProject;
      return { kind: "blank" };
    });
    const sync = await syncProject(build, { port });
    expect(sync.cells[0]?.transportFailure?.message).toContain("Active designer project changed");
    expect(port.setCells).not.toHaveBeenCalled();
    expect(port.saveProject).not.toHaveBeenCalled();
  }));

  it("reports matching target code and bindings independently of pending project edits", () => sourceProject(async root => {
    const build = await compileProject({ root, write: false });
    const artifact = build.build.cells[0]!.outcome.artifact!;
    const { port } = recordingPort({
      path: "c:/Designer/Copy/Reference.fgcp",
      dirty: true,
      target: { kind: "react-cell", code: artifact.code, frontendLibraries: [], bindingProps: bindings },
    });
    const plan = (await planProjectAgainstPort(build, { port })).report;
    expect(plan.designer).toMatchObject({ identity: "matches", unsavedChanges: true });
    expect(plan.cells[0]?.comparison).toMatchObject({ code: "matches", bindings: "match", bindingDrift: [] });
    expect(plan.cells[0]?.delivery).toMatchObject({ designerReferences: [], registeredWithoutCellReference: ["desktop-ui"] });
    const sync = await syncProject(build, { port });
    expect(sync.cells[0]?.status).toBe("refused");
    expect(sync.cells[0]?.preSyncComparison.code).toBe("matches");
    expect(port.setCells).not.toHaveBeenCalled();
    expect(port.saveProject).not.toHaveBeenCalled();
    expect(port.generatePageAsync).not.toHaveBeenCalled();
  }));

  it("refuses a Cell that changed after the pre-write read even under force", () => sourceProject(async root => {
    const build = await compileProject({ root, write: false });
    const { port } = recordingPort({ path: expectedProject });
    port.readCellSource.mockResolvedValueOnce({ kind: "blank" }).mockResolvedValueOnce({ kind: "occupied", code: "new designer edit" });
    const sync = await syncProject(build, { port, overwrite: "force" });
    expect(sync.cells[0]?.transportFailure?.message).toContain("The target Cell changed before the write");
    expect(port.setCells).not.toHaveBeenCalled();
    expect(port.saveProject).not.toHaveBeenCalled();
  }));

  it("reports binding differences even when unmarked code matches the compiled artifact", () => sourceProject(async root => {
    const build = await compileProject({ root, write: false });
    const { port } = recordingPort({
      path: expectedProject,
      target: { kind: "react-cell", code: build.build.cells[0]!.outcome.artifact!.code, frontendLibraries: [], bindingProps: {} },
    });
    const plan = (await planProjectAgainstPort(build, { port })).report;
    expect(plan.cells[0]?.comparison).toMatchObject({
      code: "matches", bindings: "differ", bindingDrift: [{ field: "properties" }],
    });
  }));

  it("keeps a legacy config and port working with a locator and expected mounted build", () => sourceProject(async root => {
    const build = await compileProject({ root, write: false });
    const { port } = recordingPort();
    const sync = await syncProject(build, { port });
    const id = build.report.cells[0]?.artifact?.runtimeBuildId;
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(sync.designer).toMatchObject({ identity: "unconfigured", actualProject: null });
    expect(sync.cells[0]).toMatchObject({
      status: "written",
      runtimeUrl: "http://localhost/Forguncy/FlowMobile",
      runtimeEvidence: { buildId: id, selector: `[data-fgc-build="${id}"]` },
      readBack: { comparison: { code: "matches" }, designerReferences: [] },
    });
  }, { legacy: true }));
});

describe("configured Cell dependency boundaries", () => {
  it("allows a shared directory with the same prefix as a forbidden desktop directory", () => sourceProject(async root => {
    const { report } = await compileProject({ root, write: false });
    expect(report.cells[0]?.status).toBe("compiled");
    expect(report.cells[0]?.delivery.inlinedModules).toContain("desktop-shared/label.ts");
  }));

  it("rejects a mobile artifact that renders a module from the desktop directory", () => sourceProject(async root => {
    const { report } = await compileProject({ root, write: false });
    expect(report.cells[0]?.status).toBe("rejected");
    expect(report.cells[0]?.diagnostics).toContainEqual(expect.objectContaining({
      code: "cell-dependency-boundary", subject: "desktop/label.ts",
    }));
  }, { desktopImport: "desktop" }));

  it("rejects a required extension that supplied no rendered import", () => sourceProject(async root => {
    const { report } = await compileProject({ root, write: false });
    expect(report.cells[0]?.status).toBe("rejected");
    expect(report.cells[0]?.diagnostics).toContainEqual(expect.objectContaining({
      code: "cell-dependency-boundary", subject: "desktop-ui",
    }));
  }, { requiredExtension: true }));
});
