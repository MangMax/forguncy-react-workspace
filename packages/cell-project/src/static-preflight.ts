import { planStaticAssets } from "./static-assets.ts";
import type { StaticAssetReport } from "./static-assets.ts";

export function formatStaticAsset(asset: StaticAssetReport): string {
  return [`Static asset ${asset.id}@${asset.version}: ${asset.status} (Cells: ${asset.cells.join(", ")})`, ...asset.details].join("\n  ");
}

/** Check the entire declared resource set before the first Cell can acquire a new URL. */
export function staticPreflight(root: string, cellIds: readonly string[], userFile: string | undefined, connected: boolean) {
  const rows = planStaticAssets(root, userFile);
  const errors: string[] = [];
  for (const row of rows) {
    for (const id of row.cells) {
      if (!cellIds.includes(id)) errors.push(`${row.id}: unknown consumer Cell "${id}".`);
    }
    if (row.status === "local-only") {
      if (connected) errors.push(`${row.id}: supply --user-file for the target project to verify its deployed files.`);
    } else if (row.status !== "ready") {
      errors.push(formatStaticAsset(row));
    }
  }
  return { rows, errors };
}
