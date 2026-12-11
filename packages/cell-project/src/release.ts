import { isDeepStrictEqual } from "node:util";
import type { ForguncySyncPort } from "@forguncy-react-workspace/mcp-sync";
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
  port: ForguncySyncPort;
  expectedProject: string;
  userFile?: string;
  library?: { id: string; script: string; replaceVersion?: string };
}) {
  if (!designerPathIdentity(options.expectedProject)) throw new Error("Supply an absolute --expected-project path.");
  const { expectedProject, port, library } = options;
  return withReleaseSource(options, async ({ project, provenance, rebuild }) => {
    const designer = await designerEvidence(expectedProject, port);
    if (designer.block) throw new Error(designer.block);
    const receipt = { source: provenance, designerProject: expectedProject };
    if (library) {
      const result = await releaseLibrary({ root: project, libraryId: library.id, expectedProject, port,
        replaceVersion: library.replaceVersion, rebuild: () => rebuild(library.script) });
      return { ...receipt, verified: result.verified, library: result };
    }
    const build = await compileProject({ root: project, write: false });
    const sync = await syncProject(build, { expectedProject, port, userFile: options.userFile, onFailedRun: "stop" });
    const after = await designerEvidence(expectedProject, port);
    const cells = sync.cells.map(cell => ({
      ...cell, verified: verifiedCell(cell),
      fingerprint: build.report.cells.find(built => built.cellId === cell.cellId)?.artifact?.fingerprint ?? null,
    }));
    return { ...receipt, verified: !sync.designer.block && !after.block && cells.length > 0 && cells.every(cell => cell.verified),
      finalDesigner: after, cells, uncertain: sync.uncertain, mutated: sync.mutated };
  });
}
