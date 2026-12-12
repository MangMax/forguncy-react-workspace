import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ForguncySyncPort, ReadCellSourceResult } from "@forguncy-react-workspace/mcp-sync";
import { inspectDeployment } from "./inspect-deployment.ts";
import { inspectTarget, withDeploymentLock } from "./deployment-ledger.ts";
import { compileProject } from "./build.ts";
import { formatProjectSyncPlan, planProjectAgainstPort } from "./plan.ts";
import { releaseProject } from "./release.ts";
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
      state.target = { kind: "react-cell", code: props.code, frontendLibraries: props.frontendLibraries, bindingProps: cells[0]!.bindings ? bindings : {} };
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
  it("reads the committed nested config and its imports without touching the author index", () => sourceProject(async root => {
    const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
    const nested = join(root, "mobile");
    git("init", "-b", "main");
    git("remote", "add", "origin", root);
    await writeFile(join(nested, "forguncy.config.mjs"), 'import cell from "./target.mjs"; export default {cells:{app:{entry:"./App.ts",target:{pageName:"Page",cell}}}};');
    const file = join(nested, "target.mjs");
    await writeFile(join(nested, "target.txt"), "A1");
    await writeFile(file, 'import { readFileSync } from "node:fs"; export default readFileSync("./target.txt", "utf8");');
    git("add", ".");
    git("commit", "-m", "Commit A1");
    const commit = git("rev-parse", "HEAD");
    await writeFile(join(nested, "target.txt"), "B9");
    await writeFile(file, 'export default "B9";');
    git("add", ".");
    const index = git("write-tree");
    const { port } = recordingPort({ path: expectedProject });
    const request = { root: nested, expectedProject, remote: "origin", port };
    expect(await inspectDeployment({ ...request, commit })).toMatchObject({
      configurationSource: "commit", targets: [{ target: { cell: "A1" } }],
    });
    expect(await inspectDeployment(request)).toMatchObject({
      configurationSource: "worktree", targets: [{ target: { cell: "B9" } }],
    });
    expect(git("write-tree")).toBe(index);
    expect(git("rev-parse", "HEAD")).toBe(commit);
    expect(git("diff")).toBe("");
  }), 30_000);

  it("releases the reachable revision, even when the invoking checkout contains newer local edits", () => sourceProject(async root => {
    const remoteDir = await mkdtemp(join(tmpdir(), "fgc-remote-"));
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd,
      "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    try {
      git(remoteDir, "init", "--bare");
      git(root, "init", "-b", "main");
      await writeFile(join(root, "package.json"), '{"name":"release-fixture","private":true,"version":"1.0.0"}');
      await writeFile(join(root, "package-lock.json"), '{"name":"release-fixture","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"release-fixture","version":"1.0.0"}}}');
      git(root, "add", ".");
      git(root, "commit", "-m", "Release source");
      const commit = git(root, "rev-parse", "HEAD");
      git(root, "remote", "add", "origin", remoteDir);
      git(root, "push", "origin", "main");
      await writeFile(join(root, "mobile", "App.ts"), "this should not compile");
      git(root, "commit", "-am", "Pending local source");
      const { state, port } = recordingPort({ path: expectedProject });
      const options = { root, remote: "origin", branch: "main", expectedProject, port, commit };
      await expect(releaseProject({ ...options, commit: git(root, "rev-parse", "HEAD") })).rejects.toThrow("not reachable");
      expect(port.setCells).not.toHaveBeenCalled();
      class InstancePort {
        #delegate = port;
        listFrontendLibraries() { return this.#delegate.listFrontendLibraries(); }
        readCellSource() { return this.#delegate.readCellSource(); }
        getProjectSaveStatus() { return this.#delegate.getProjectSaveStatus(); }
        setCells(...args: Parameters<ForguncySyncPort["setCells"]>) { return this.#delegate.setCells(...args); }
        saveProject() { return this.#delegate.saveProject(); }
        checkProjectErrors() { return this.#delegate.checkProjectErrors(); }
        generatePageAsync() { return this.#delegate.generatePageAsync(); }
      }
      await expect(releaseProject({ ...options, commit: commit.slice(0, 12) })).rejects.toThrow(/full/);
      const receipt = await releaseProject({ ...options, port: new InstancePort(), commit: commit.toUpperCase() });
      expect(receipt, JSON.stringify(receipt)).toMatchObject({ verified: true, source: { commit, branchHead: commit, packageManager: "npm" },
        cells: [{ cellId: "mobile", verified: true, deployment: { commit }, fingerprint: expect.any(String) }] });
      expect(state.target.kind).toBe("react-cell");
      port.generatePageAsync.mockImplementationOnce(async () => {
        if (state.target.kind === "react-cell") state.target = { ...state.target, frontendLibraries: [{ libraryId: "wrong" }] };
        return { pageName: "FlowMobile", pageUrl: "http://localhost/Forguncy/FlowMobile" };
      });
      await expect(releaseProject(options)).resolves.toMatchObject({ verified: false, cells: [{ verified: false }] });
      state.path = otherProject;
      await expect(releaseProject(options)).rejects.toThrow(/differs/);
      expect(port.setCells).toHaveBeenCalledTimes(1);
    } finally {
      await rm(remoteDir, { recursive: true, force: true });
    }
  }, { legacy: true }), 90_000);

  it("holds a live destination across independent clients and recovers only from an identical rebuilt descendant", () => sourceProject(async root => {
    const remote = await mkdtemp(join(tmpdir(), "fgc-ledger-remote-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    try {
      git("init", "--bare", remote);
      git("init", "-b", "main");
      await writeFile(join(root, "package.json"), '{"name":"fixture","version":"1.0.0"}');
      await writeFile(join(root, "package-lock.json"), '{"name":"fixture","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"fixture","version":"1.0.0"}}}');
      git("add", ".");
      git("commit", "-m", "Initial");
      git("remote", "add", "origin", remote);
      git("push", "origin", "main");
      const first = git("rev-parse", "HEAD");
      const { port, state } = recordingPort({ path: expectedProject });
      const options = { root, remote: "origin", branch: "main", expectedProject, port, commit: first };
      const target = { kind: "cell", pageName: "FlowMobile", cell: "B4" } as const;
      const observe = (candidate: string) => inspectTarget({ ...options, target, candidate });
      await withDeploymentLock(options, root, first, async () => {
        expect((await observe(first)).status).toBe("busy");
        await expect(withDeploymentLock(options, root, first, async () => { throw new Error("Second writer entered"); })).rejects.toThrow(/git push failed/);
      });
      await syncProject(await compileProject({ root, write: false }), { expectedProject, port });
      const old = state.target;
      expect((await observe(first)).status).toBe("unknown");
      await expect(releaseProject(options)).rejects.toThrow(/unknown/);
      const writes = port.setCells.mock.calls.length;
      await expect(releaseProject({ ...options, adoptExisting: true })).resolves.toMatchObject({ verified: true,
        cells: [{deployment: { commit: first, evidence: "matched-rebuild" }}] });
      expect(port.setCells.mock.calls.length).toBe(writes);
      const priorSaves = port.saveProject.mock.calls.length;

      await writeFile(join(root, "desktop-shared", "label.ts"), 'export const label = "changed";\n');
      git("commit", "-am", "New implementation");
      git("push", "origin", "main");
      const second = git("rev-parse", "HEAD");
      state.target = { kind: "blank" };
      await syncProject(await compileProject({ root, write: false }), { expectedProject, port });
      expect(port.saveProject.mock.calls.length).toBe(priorSaves + 1);
      expect((await observe(second)).status).toBe("drift");
      await expect(releaseProject({ ...options, commit: second })).rejects.toThrow(/drift/);
      await expect(releaseProject({ ...options, adoptExisting: true })).rejects.toThrow(/identical rebuilt/);
      await expect(releaseProject({ ...options, commit: second, adoptExisting: true })).resolves.toMatchObject({ verified: true,
        cells: [{deployment: { commit: second, evidence: "matched-rebuild" }}] });
      expect(port.saveProject.mock.calls.length).toBe(priorSaves + 1);
      await expect(releaseProject({ ...options, commit: second, authorCommit: first })).rejects.toThrow(/Author worktree is behind/);
      state.target = old;
      await expect(releaseProject({ ...options, adoptExisting: true })).rejects.toThrow(/drift/);
      expect(port.setCells.mock.calls.length).toBe(writes + 1);
      git("push", "origin", second + ":refs/heads/temporary-source");
      git("push", "origin", "--delete", "temporary-source");
      expect(git("--git-dir=" + remote, "for-each-ref", "--contains", second, "--format=%(refname)", "refs/heads/fgc-deployments")).toMatch(/refs\/heads\/fgc-deployments\//);
    } finally {
      await rm(remote, { recursive: true, force: true });
    }
  }, { legacy: true }), 150_000);

  it("reports the actual source branch and commit even when the designer path matches", () => sourceProject(async root => {
    function git(cwd: string, ...args: string[]) {
      return execFileSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    }
    await writeFile(join(root, ".gitignore"), "/.fgc/\n");
    git(root, "init", "-b", "default-source");
    git(root, "add", ".");
    git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Default");
    const defaultCommit = git(root, "rev-parse", "HEAD");
    git(root, "switch", "-c", "designer-release");
    await writeFile(join(root, "AGENTS.md"), "Use the release's shared components.\n");
    git(root, "add", "AGENTS.md");
    git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Release conventions");
    const releaseCommit = git(root, "rev-parse", "HEAD");
    await writeFile(join(root, "desktop-shared", "label.ts"), 'export const label = "pending split";\n');
    await writeFile(join(root, "designer-split.md"), "An uncommitted change in the designer checkout.\n");
    const source = join(root, ".fgc", "source");
    git(root, "worktree", "add", source, "default-source");
    const { port } = recordingPort({ path: expectedProject });
    const plan = async () => (await planProjectAgainstPort(await compileProject({ root: source, write: false }), { port })).report;

    const wrongBase = await plan();
    expect(wrongBase.source).toMatchObject({
      worktree: git(source, "rev-parse", "--show-toplevel"),
      branch: "default-source",
      commit: defaultCommit,
      dirty: false,
    });
    expect(wrongBase.designer).toMatchObject({ identity: "matches", unsavedChanges: false });
    expect(wrongBase.designer?.unobservable).toContain("Git state of the designer checkout");
    expect(formatProjectSyncPlan(wrongBase)).toContain("branch: default-source");

    git(source, "switch", "--detach", releaseCommit);
    const pinned = await plan();
    expect(pinned.source).toMatchObject({ branch: null, commit: releaseCommit, dirty: false });
    expect(formatProjectSyncPlan(pinned)).toContain("branch: (detached)");
    const designerStatus = git(root, "status", "--short", "--branch");
    expect(designerStatus).toContain(" M desktop-shared/label.ts");
    expect(designerStatus).toContain("?? designer-split.md");
  }));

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
