import { resolveCellSyncTargets } from "@forguncy-react-workspace/mcp-sync";
import { inspectTarget, isAncestor, recordDeployment, repositoryIdentity, withDeploymentLock } from "./deployment-ledger.ts";
import type { DeploymentTarget } from "./deployment-ledger.ts";
import { planProjectAgainstPort } from "./plan.ts";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionUploadPort, ForguncySyncPort } from "@forguncy-react-workspace/mcp-sync";
import { compileProject } from "./build.ts";
import { designerEvidence } from "./designer-evidence.ts";
import { designerPathIdentity } from "./designer-path.ts";
import { releaseLibrary } from "./release-library.ts";
import { withReleaseSource } from "./release-source.ts";
import type { ReleaseSourceOptions } from "./release-source.ts";
import { syncProject } from "./sync.ts";
import type { SyncedCellReport } from "./sync.ts";

export function verifiedCell(cell: SyncedCellReport) {
  const read = cell.readBack;
  return (cell.status === "written" || cell.status === "unchanged") &&
    read !== null && read.error === null && read.comparison.code === "matches" &&
    read.comparison.bindings !== "differ" && cell.delivery.artifactReferences !== null &&
    isDeepStrictEqual([...cell.delivery.artifactReferences].sort(), read.designerReferences);
}

export async function releaseProject(options: ReleaseSourceOptions & {
  port: ForguncySyncPort & Partial<ExtensionUploadPort>;
  expectedProject: string;
  userFile?: string;
  authorCommit?: string;
  adoptExisting?: boolean;
  library?: { id: string; script: string; replaceVersion?: string };
}) {
  const { expectedProject, port, library } = options;
  const designerProject = designerPathIdentity(expectedProject);
  if (!designerProject) throw new Error("Supply an absolute --expected-project path.");
  return withReleaseSource(options, async ({ project, provenance, rebuild }) => {
    const forwarded: Omit<ForguncySyncPort, "setCells"> = {
      listFrontendLibraries: request => port.listFrontendLibraries(request),
      readCellSource: request => port.readCellSource(request),
      getProjectSaveStatus: request => port.getProjectSaveStatus(request),
      saveProject: guard => port.saveProject(guard),
      checkProjectErrors: () => port.checkProjectErrors(),
      generatePageAsync: (request, guard) => port.generatePageAsync(request, guard),
    };
    const designer = await designerEvidence(expectedProject, port);
    if (designer.block) throw new Error(designer.block);
    const receipt = { source: provenance, designerProject: expectedProject };
    return withDeploymentLock(options, project, provenance.commit, async lock => {
      const inspect = (target: DeploymentTarget) => inspectTarget({ ...options, target, candidate: provenance.commit }, lock);
      async function checkTarget(target: DeploymentTarget) {
        const check = await inspect(target);
        const adopting = options.adoptExisting && (check.status === "unknown" ||
          (check.status === "drift" && check.deployed && isAncestor(options.root, check.deployed.commit, provenance.commit)));
        if ((!check.allowed && !adopting) || (options.adoptExisting && check.actual === null)) {
          throw new Error("Deployment blocked: " + check.status + " for " + JSON.stringify(target) +
            (check.deployed ? " at " + check.deployed.branch + " " + check.deployed.commit : ""));
        }
        if (options.authorCommit && check.deployed && !isAncestor(options.root, check.deployed.commit, options.authorCommit)) {
          throw new Error("Author worktree is behind or diverged from deployed " + check.deployed.branch + " " + check.deployed.commit);
        }
        return check;
      }
      type Check = Awaited<ReturnType<typeof inspect>>;
      async function verifyLive(check: Check, fingerprint: string | null) {
        const latest = await inspect(check.target);
        if (latest.lock !== lock || latest.tip !== check.tip || latest.actual !== fingerprint) {
          throw new Error("Deployment target or receipt changed since inspection: " + JSON.stringify(check.target));
        }
      }
      async function publish(check: Check, fingerprint: string) {
        await verifyLive(check, fingerprint);
        return recordDeployment(options, check, { schema: 1, target: check.target, designerProject: designerProject!,
          repository: repositoryIdentity(options.root, options.remote), branch: options.branch, commit: provenance.commit,
          fingerprint, evidence: options.adoptExisting ? "matched-rebuild" : "verified-release" });
      }
      if (library) {
        const check = await checkTarget({ kind: "library", libraryId: library.id });
        const upload = port.uploadFrontendLibrary;
        const result = await releaseLibrary({ root: project, libraryId: library.id, expectedProject,
          port: { ...forwarded, ...(upload && { uploadFrontendLibrary: async (request, guard) => {
            if (options.adoptExisting) throw new Error("Adoption requires an identical installed archive.");
            await verifyLive(check, check.actual);
            return upload.call(port, request, guard);
          } }) },
          replaceVersion: library.replaceVersion, rebuild: () => rebuild(library.script) });
        const deployment = result.verified && result.installedSha256 ? await publish(check, result.installedSha256) : null;
        return { ...receipt, verified: result.verified, library: result, deployment };
      }
      const build = await compileProject({ root: project, write: false });
      const targets = resolveCellSyncTargets(build.project.registry, build.report.cells.map(cell => cell.cellId));
      const checks = new Map<string, Check>();
      for (const { cellId, target } of targets) checks.set(cellId, await checkTarget({ kind: "cell", ...target }));
      if (options.adoptExisting) {
        const { report } = await planProjectAgainstPort(build, { port, userFile: options.userFile });
        for (const cell of report.cells) {
          const check = checks.get(cell.cellId)!;
          if (!check.actual || cell.comparison.code !== "matches" || cell.comparison.bindings === "differ" ||
              !cell.delivery.artifactReferences || !isDeepStrictEqual([...cell.delivery.artifactReferences].sort(), cell.delivery.designerReferences)) {
            throw new Error("Adoption requires identical rebuilt code, declared bindings and references for " + cell.cellId);
          }
          await verifyLive(check, check.actual);
        }
        const cells = [];
        for (const cell of report.cells) {
          const check = checks.get(cell.cellId)!;
          cells.push({cellId: cell.cellId, verified: true, deployment: await publish(check, check.actual!)});
        }
        return { ...receipt, verified: cells.length > 0, cells, mutated: [], uncertain: [] };
      }
      const fingerprints = new Map(build.report.cells.map(cell => [cell.cellId, cell.artifact?.fingerprint]));
      const targetIds = new Map(targets.map(({ target, cellId }) => [JSON.stringify([target.pageName, target.cell]), cellId]));
      const sync = await syncProject(build, { expectedProject, port: { ...forwarded,
        setCells: async (request, guard) => {
          for (const row of request.cells) {
            const cellId = targetIds.get(JSON.stringify([request.pageName, row.cell]));
            if (!cellId) throw new Error("Unexpected deployment target.");
            const check = checks.get(cellId)!;
            await verifyLive(check, check.actual);
          }
          return port.setCells(request, guard);
        }
      }, userFile: options.userFile, onFailedRun: "stop" });
      const after = await designerEvidence(expectedProject, port);
      const cells = [];
      for (const cell of sync.cells) {
        const verified = !after.block && verifiedCell(cell) && !!cell.readBack?.actualFingerprint;
        const deployment = verified ? await publish(checks.get(cell.cellId)!, cell.readBack!.actualFingerprint!) : null;
        cells.push({ ...cell, verified, deployment,
          fingerprint: fingerprints.get(cell.cellId) ?? null });
      }
      return { ...receipt, verified: !sync.designer.block && !after.block && cells.length > 0 && cells.every(cell => cell.verified),
        finalDesigner: after, cells, uncertain: sync.uncertain, mutated: sync.mutated };
    });
  });
}
