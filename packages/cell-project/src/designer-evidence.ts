import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";

import type { ExtensionLibraryListing, NormalizedCellBindings } from "@forguncy-react-workspace/core";
import { diffDeclaredBindings, stripSyncMarker } from "@forguncy-react-workspace/mcp-sync";
import type {
  BindingFieldDrift,
  DesignerProjectGuard,
  ForguncySyncPort,
  ProjectSaveStatus,
  ReadCellSourceResult,
} from "@forguncy-react-workspace/mcp-sync";
import { sameDesignerProject } from "./designer-path.ts";

export function sourceEvidence(root: string) {
  function git(...args: string[]): string | null {
    try {
      return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
  }
  const worktree = git("rev-parse", "--show-toplevel");
  const status = worktree === null ? null : git("status", "--porcelain=v2", "--branch", "--untracked-files=normal");
  const lines = status?.split(/\r?\n/) ?? [];
  const commit = lines.find(line => line.startsWith("# branch.oid "))?.slice("# branch.oid ".length);
  const branch = lines.find(line => line.startsWith("# branch.head "))?.slice("# branch.head ".length);
  return {
    root,
    worktree,
    branch: branch === undefined || branch === "(detached)" ? null : branch,
    commit: commit === undefined || commit === "(initial)" ? null : commit,
    dirty: status === null ? null : lines.some(line => !line.startsWith("#") && line !== ""),
  };
}

export async function designerEvidence(expected: string | undefined, port: ForguncySyncPort) {
  let status: ProjectSaveStatus | undefined;
  let observationError: string | null = null;
  try {
    status = await port.getProjectSaveStatus({});
  } catch (error) {
    observationError = error instanceof Error ? error.message : String(error);
  }
  const actualProject = status?.currentFilePath ?? null;
  const unsavedChanges = typeof status?.containsUnsavedChanges === "boolean" ? status.containsUnsavedChanges : null;
  const identity = expected === undefined ? "unconfigured" : actualProject === null ? "unobservable" :
    sameDesignerProject(expected, actualProject) ? "matches" : "mismatch";
  const block = identity === "mismatch" ? "The active designer project differs from runtime.designerProjectPath."
    : identity === "unobservable" ? "The port did not report the active designer project path."
    : identity === "matches" && unsavedChanges !== false
      ? "The configured designer project must be observed clean before sync. Reconcile pending project edits first."
      : null;
  return {
    expectedProject: expected ?? null,
    actualProject,
    identity,
    unsavedChanges,
    observationError,
    block,
    unobservable: [
      ...(actualProject === null ? ["active designer project path"] : []),
      ...(unsavedChanges === null ? ["project save status"] : []),
      "changes outside inspected target Cells",
      "the source of project-level unsaved changes",
      "Git state of the designer checkout",
      "page access policy and effective layout",
      "undeclared bindings and designer event command bodies",
      "generated page behavior and actual extension loads",
    ],
  } as const;
}

export type DesignerEvidence = Awaited<ReturnType<typeof designerEvidence>>;

export async function readSyncedTarget(
  port: ForguncySyncPort,
  expected: string | undefined,
  target: Parameters<ForguncySyncPort["readCellSource"]>[0],
) {
  try {
    if (expected !== undefined) {
      const before = await designerEvidence(expected, port);
      if (before.identity !== "matches") throw new Error("The configured designer project could not be verified for read-back.");
    }
    const read = await port.readCellSource(target);
    if (expected !== undefined) {
      const after = await designerEvidence(expected, port);
      if (after.identity !== "matches") throw new Error("The designer project changed during read-back.");
    }
    return { read, error: null };
  } catch (error) {
    return { read: undefined, error: error instanceof Error ? error.message : String(error) };
  }
}

export function targetEvidence(
  observed: ReadCellSourceResult | undefined,
  code: string,
  bindings: NormalizedCellBindings | undefined,
  pageName: string,
) {
  const bindingDrift: readonly BindingFieldDrift[] | null =
    observed?.kind === "react-cell" && bindings !== undefined && bindings.declaredFields.length > 0
      ? diffDeclaredBindings(bindings, observed.bindingProps, pageName)
      : null;
  return {
    code: observed === undefined ? "unobserved" : observed.kind !== "react-cell" ? observed.kind
      : stripSyncMarker(observed.code) === code ? "matches" : "differs",
    bindings: bindingDrift === null ? "unobserved" : bindingDrift.length === 0 ? "match" : "differ",
    bindingDrift,
  } as const;
}

export function formatDesignerEvidence(source: ReturnType<typeof sourceEvidence>, designer: DesignerEvidence | null): string[] {
  const branch = source.branch ?? (source.commit === null ? "(unobservable)" : "(detached)");
  const lines = [
    `Source: ${source.root}`,
    `Worktree: ${source.worktree ?? "(unobservable)"}; branch: ${branch}; HEAD: ${source.commit ?? "(unobservable)"}; local changes: ${source.dirty ?? "unobservable"}`,
  ];
  if (designer === null) return lines;
  return [...lines,
    `Expected designer project: ${designer.expectedProject ?? "(unconfigured)"}`,
    `Active designer project: ${designer.actualProject ?? "(unobservable)"} (${designer.identity})`,
    `Initial designer unsaved changes: ${designer.unsavedChanges ?? "unobservable"}`,
    ...(designer.observationError === null ? [] : [`Designer status read: ${designer.observationError}`]),
    ...(designer.block === null ? [] : [`Sync held: ${designer.block}`]),
    `Unobservable: ${designer.unobservable.join("; ")}`,
  ];
}

export function observeSyncPort(
  port: ForguncySyncPort,
  expected: string | undefined,
  observation: { read?: ReadCellSourceResult; listings?: readonly ExtensionLibraryListing[] },
): ForguncySyncPort {
  let baseline: ReadCellSourceResult | undefined;
  let wroteCell = false;
  async function guard(requireClean = false): Promise<DesignerProjectGuard> {
    const status = await port.getProjectSaveStatus({});
    const currentFilePath = status.currentFilePath;
    if (expected === undefined || currentFilePath === undefined || !sameDesignerProject(expected, currentFilePath)) {
      throw new Error(`Active designer project changed: expected ${expected}, read ${currentFilePath ?? "(unobservable)"}.`);
    }
    if (requireClean && status.containsUnsavedChanges !== false) {
      throw new Error("The designer project reported unsaved changes before this operation.");
    }
    return { currentFilePath, requireClean };
  }
  return {
    async listFrontendLibraries(request) {
      if (expected !== undefined) await guard(true);
      const listings = await port.listFrontendLibraries(request);
      observation.listings = listings;
      return listings;
    },
    async readCellSource(request) {
      if (expected !== undefined) await guard(true);
      const read = await port.readCellSource(request);
      baseline = structuredClone(read);
      observation.read = read;
      return read;
    },
    async setCells(request) {
      if (expected === undefined) return port.setCells(request);
      const [target] = request.cells;
      if (target === undefined || request.cells.length !== 1) throw new Error("Expected exactly one target Cell.");
      await guard(true);
      const current = await port.readCellSource({ pageName: request.pageName, cell: target.cell });
      if (!isDeepStrictEqual(current, baseline)) throw new Error("The target Cell changed before the write. Re-plan from its current state.");
      const project = await guard(true);
      await port.setCells(request, { ...project, expectedCell: current });
      wroteCell = true;
    },
    async getProjectSaveStatus(request) {
      const status = await port.getProjectSaveStatus(request);
      if (expected === undefined) return status;
      if (!sameDesignerProject(expected, status.currentFilePath ?? null)) throw new Error("The designer project changed before save.");
      // An unchanged target must never cause a guarded sync to persist unrelated edits.
      if (!wroteCell && status.containsUnsavedChanges !== false) throw new Error("The designer project changed without a Cell write.");
      return status;
    },
    async saveProject() {
      return expected === undefined ? port.saveProject() : port.saveProject(await guard());
    },
    async checkProjectErrors() {
      if (expected !== undefined) await guard(true);
      return port.checkProjectErrors();
    },
    async generatePageAsync(request) {
      return expected === undefined ? port.generatePageAsync(request) : port.generatePageAsync(request, await guard(true));
    },
  };
}
