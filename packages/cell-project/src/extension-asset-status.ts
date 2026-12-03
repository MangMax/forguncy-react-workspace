import { findLockDecision } from "@forguncy-react-workspace/core";
import type { ExtensionLibraryListing } from "@forguncy-react-workspace/core";
import type { CellSyncPlan, CellSyncTargetPlan } from "@forguncy-react-workspace/mcp-sync";

import { hasExtensionAssetManifest, readExtensionAssets } from "./extension-assets.ts";
import type { ExtensionAsset } from "./extension-assets.ts";
import { cellLockOf } from "./project.ts";
import type { LoadedCellProject } from "./project.ts";
import type { CompiledCell } from "./compiled-cells.ts";

export function assetCatalogProblem(asset: ExtensionAsset, listing: ExtensionLibraryListing | undefined): string | undefined {
  if (listing?.id !== asset.libraryId) return `The designer catalog has no entry for ID "${asset.libraryId}".`;
  if (listing.version !== asset.version) return `Expected version ${asset.version}. The catalog reported ${listing.version ?? "no version"}.`;
  if (listing.exists === false) return "The installed runtime bundle is missing.";
  if (listing.typeDefinitionAvailable === false) return "The installed type definitions are missing.";
  if (asset.ownership === "managed") {
    if (asset.globalName !== listing.globalName) return `The ZIP declares global ${asset.globalName}. The catalog reports ${listing.globalName}.`;
    if (listing.integrity !== undefined && listing.integrity !== asset.bundleIntegrity) return "The catalog bundle integrity differs from the ZIP bundle.";
  }
  return undefined;
}

export function projectExtensionAssets(root: string): readonly ExtensionAsset[] | undefined {
  return hasExtensionAssetManifest(root) ? readExtensionAssets(root) : undefined;
}

export function cellAssetRequirements(
  project: LoadedCellProject, cellId: string, assets: readonly ExtensionAsset[] | undefined,
): Pick<CellSyncTargetPlan, "checkExtensionAssets"> {
  if (assets === undefined) return {};
  const decisions = cellLockOf(project, cellId).decisions;
  return {
    checkExtensionAssets: (references, listings, diagnostics) => references.map(libraryId => {
      const matches = listings?.filter(row => row.id === libraryId);
      const listing = matches?.[0];
      const observed = { libraryId, installedVersion: listing?.version ?? null };
      const asset = assets.find(row => row.libraryId === libraryId);
      if (!asset) return { ...observed, status: "undeclared", detail: "Declare this library as managed or external in extensions/assets.json." };
      const used = decisions.filter(row => row.strategy === "extension" && row.libraryId === libraryId);
      for (const decision of used) {
        const lock = findLockDecision(project.lock, { packageName: decision.packageName, cellTarget: cellId });
        const version = lock?.extension?.version;
        if (version != null && version !== asset.version) {
          return { ...observed, status: "mismatch", detail: `The lock for ${decision.packageName} requires ${version}. Reconcile it with the declared asset version ${asset.version}.` };
        }
      }
      if (matches === undefined) return { ...observed, status: "offline", detail: "Run a connected plan to check the designer catalog." };
      const remedy = asset.ownership === "managed"
        ? `Restore the managed ZIP extensions/${asset.zip} and run a connected plan.`
        : `Provision external library ${libraryId} ${asset.version} in the designer and run a connected plan.`;
      if (matches.length > 1) return { ...observed, status: "mismatch", detail: "Resolve duplicate stable IDs in the designer catalog." };
      const audit = diagnostics.find(issue => issue.subject === libraryId || used.some(row => row.packageName === issue.subject));
      const problem = assetCatalogProblem(asset, listing) ?? audit?.message;
      if (problem) return { ...observed, status: listing ? "mismatch" : "missing", detail: `${problem} ${remedy}` };
      return { ...observed, status: "ready", detail: "The designer catalog matches the required metadata." };
    }),
  };
}

type Check = CellSyncPlan["extensionVerification"]["assets"][number];
export interface ProjectExtensionAssetStatus {
  readonly libraryId: string;
  readonly ownership: ExtensionAsset["ownership"] | null;
  readonly version: string | null;
  readonly installedVersion: string | null;
  readonly status: Check["status"] | "unreferenced" | "unverified";
  readonly detail: string;
  readonly affectedCells: readonly { readonly cellId: string; readonly pageName: string; readonly cell: string }[];
}

export function projectAssetStatuses(
  assets: readonly ExtensionAsset[] | undefined, project: LoadedCellProject, cells: readonly CompiledCell[],
  plans: ReadonlyMap<string, CellSyncPlan>,
): ProjectExtensionAssetStatus[] {
  if (!assets) return [];
  const ids = new Set(assets.map(asset => asset.libraryId));
  for (const { artifact } of cells) for (const ref of artifact.frontendLibraries) ids.add(ref.libraryId);

  const statuses: ProjectExtensionAssetStatus[] = [];
  for (const libraryId of ids) {
    const asset = assets.find(row => row.libraryId === libraryId);
    const declared = { libraryId, version: asset?.version ?? null, ownership: asset?.ownership ?? null };
    const affected = cells.filter(candidate => candidate.artifact.frontendLibraries.some(ref => ref.libraryId === libraryId));
    if (!affected.length) {
      statuses.push({ ...declared, status: "unreferenced", installedVersion: null, detail: "No compiled Cell references this asset.", affectedCells: [] });
      continue;
    }
    // Each sync target re-reads the catalog. Group only matching observations so a catalog
    // change between two writes (or an interrupted batch) remains visible.
    const groups = new Map<string, ProjectExtensionAssetStatus>();
    for (const { cellId } of affected) {
      const observed = plans.get(cellId)?.extensionVerification.assets.find(row => row.libraryId === libraryId)
        ?? { status: "unverified" as const, installedVersion: null, detail: "The run produced no catalog verification for this Cell." };
      const key = JSON.stringify([observed.status, observed.installedVersion, observed.detail]);
      const target = project.registry.require(cellId).target;
      const affectedCells = [...(groups.get(key)?.affectedCells ?? []), { cellId, pageName: target.pageName, cell: target.cell }];
      groups.set(key, { ...declared, ...observed, affectedCells });
    }
    statuses.push(...groups.values());
  }
  return statuses;
}

export function formatAssetStatuses(rows: readonly ProjectExtensionAssetStatus[]): string[] {
  return rows.map(row => {
    const targets = row.affectedCells.map(cell => `${cell.cellId} (${cell.pageName}!${cell.cell})`).join(", ");
    return `Extension ${row.libraryId} ${row.version ?? ""} [${row.ownership ?? "undeclared"}]: ${row.status}. ${row.detail}${targets ? ` Affected: ${targets}.` : ""}`;
  });
}
