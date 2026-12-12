import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { promisify } from "node:util";

import { isExtensionLibraryId, loadForguncyConfig } from "@forguncy-react-workspace/core";
import { resolveCellSyncTargets } from "@forguncy-react-workspace/mcp-sync";
import type { ForguncySyncPort } from "@forguncy-react-workspace/mcp-sync";

import { inspectTarget } from "./deployment-ledger.ts";
import type { DeploymentTarget } from "./deployment-ledger.ts";
import { designerPathIdentity, sameDesignerProject } from "./designer-path.ts";

const execute = promisify(execFile);

async function git(root: string, ...args: string[]) {
  return (await execute("git", ["--no-optional-locks", "-C", root, ...args], { windowsHide: true })).stdout.trimEnd();
}

async function containingRefs(root: string, commit: string) {
  try {
    const output = await git(root, "for-each-ref", "--contains", commit, "--format=%(refname)%09%(symref)", "refs/heads", "refs/remotes");
    const internalRef = /^refs\/(?:heads\/|remotes\/[^/]+\/)(?:fgc-deployments|fgc-deployment-locks)\//;
    return output.split(/\r?\n/).flatMap(line => {
      const [ref, symref] = line.split("\t");
      return ref && !symref && !internalRef.test(ref) ? [ref] : [];
    });
  } catch {
    // A worktree can predate the deployment. Report missing local graph evidence separately from zero matching refs.
    return null;
  }
}

async function inspectionTargets(root: string, expectedProject: string, library?: string): Promise<DeploymentTarget[]> {
  if (library !== undefined) {
    if (!isExtensionLibraryId(library)) throw new Error("Invalid frontend library id.");
    return [{ kind: "library", libraryId: library }];
  }
  const registry = await loadForguncyConfig({ root });
  if (registry.runtime.designerProjectPath && !sameDesignerProject(expectedProject, registry.runtime.designerProjectPath)) {
    throw new Error("The requested designer differs from runtime.designerProjectPath.");
  }
  const targets = resolveCellSyncTargets(registry, registry.cells.map(cell => cell.id));
  if (!targets.length) throw new Error("No configured Cells to inspect. Supply --library to inspect an installed library.");
  return targets.map(({ target }) => ({ kind: "cell", pageName: target.pageName, cell: target.cell }));
}

// Resolve imported config files and entries from the same commit, without modifying the author's index.
async function committedTargets(root: string, candidate: string, expectedProject: string) {
  const top = await realpath(await git(root, "rev-parse", "--show-toplevel"));
  const projectPath = relative(top, await realpath(root));
  const snapshot = await mkdtemp(join(tmpdir(), "fgc-inspect-"));
  try {
    await git(root, "clone", "--quiet", "--shared", "--no-checkout", "--", top, snapshot);
    await git(snapshot, "checkout", "--quiet", "--detach", candidate);
    const project = await realpath(join(snapshot, projectPath));
    const base = await realpath(snapshot);
    if (project !== base && !project.startsWith(base + sep)) throw new Error("Project resolved outside the selected commit.");
    return await inspectionTargets(project, expectedProject);
  } finally {
    await rm(snapshot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export async function inspectDeployment(options: {
  root: string; remote: string; expectedProject: string; port: ForguncySyncPort; library?: string; commit?: string;
}) {
  const { root, remote, expectedProject, port } = options;
  if (!designerPathIdentity(expectedProject)) throw new Error("Supply an absolute --expected-project path.");
  if (options.commit && !/^(?:[\da-f]{40}|[\da-f]{64})$/i.test(options.commit)) throw new Error("Supply a full --commit SHA or omit it to inspect worktree HEAD.");
  const candidate = await git(root, "rev-parse", "--verify", (options.commit ?? "HEAD") + "^{commit}");
  const rows = [];
  const refs = new Map<string, string[] | null>();
  const configurationSource = options.library !== undefined ? "library" : options.commit ? "commit" : "worktree";
  const targets = configurationSource === "commit"
    ? await committedTargets(root, candidate, expectedProject)
    : await inspectionTargets(root, expectedProject, options.library);
  for (const target of targets) {
    const observation = await inspectTarget({ root, remote, expectedProject, candidate, port, target });
    const sha = observation.deployed?.commit;
    if (sha && !refs.has(sha)) refs.set(sha, await containingRefs(root, sha));
    rows.push({ ...observation, observedContainingRefs: sha ? refs.get(sha) : null });
  }
  return { allowed: rows.every(row => row.allowed), candidate, configurationSource, designerProject: expectedProject,
    containingRefsScope: "local heads and cached remote-tracking refs", targets: rows };
}

export function formatDeploymentInspection(report: Awaited<ReturnType<typeof inspectDeployment>>) {
  const lines = [`Candidate ${report.candidate}`, `Target source: ${report.configurationSource}`, `Designer ${report.designerProject}`];
  for (const row of report.targets) {
    const label = row.target.kind === "library" ? row.target.libraryId : row.target.pageName + "!" + row.target.cell;
    lines.push(`${label}: ${row.status} (${row.allowed ? "may proceed" : "held"})`);
    if (row.status === "busy") lines.push(`  Active delivery lock: ${row.lockRef} at ${row.lock}`);
    if (row.deployed) {
      const provenance = row.deployed.evidence === "matched-rebuild" ? "Verified matching rebuild" : "Deployed from";
      lines.push(`  ${provenance}: ${row.deployed.branch} at ${row.deployed.commit}`,
        `  Locally observed containing refs: ${row.observedContainingRefs?.join(", ") || (row.observedContainingRefs ? "(none)" : "(unavailable)")}`);
    }
  }
  return lines.join("\n");
}
