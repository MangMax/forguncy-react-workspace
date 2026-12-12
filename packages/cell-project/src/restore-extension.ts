import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionUploadPort, ForguncySyncPort } from "@forguncy-react-workspace/mcp-sync";
import { readExtensionAssets } from "./extension-assets.ts";
import { assetCatalogProblem } from "./extension-asset-status.ts";

export type LibraryPort = Pick<ForguncySyncPort, "listFrontendLibraries" | "getProjectSaveStatus" | "saveProject"> & Partial<ExtensionUploadPort>;

export async function restoreExtension(
  root: string, libraryId: string, port: LibraryPort, replaceVersion?: string,
) {
  const asset = readExtensionAssets(root).find(row => row.libraryId === libraryId);
  if (!asset || asset.ownership !== "managed") throw new Error(`No managed ZIP declared for ${libraryId}.`);
  const lookup = async () => {
    const matches = (await port.listFrontendLibraries({})).filter(row => row.id === libraryId);
    if (matches.length > 1) throw new Error(`Duplicate designer library ID: ${libraryId}`);
    return matches[0];
  };
  const installed = await lookup();
  const problem = assetCatalogProblem(asset, installed);
  if (!problem) {
    if ((await port.getProjectSaveStatus({})).containsUnsavedChanges) throw new Error("The matching extension is listed in an unsaved project. Save the designer project, then retry.");
    return { libraryId, version: asset.version, status: "already-listed", requiresRegenerate: false, warnings: [] };
  }
  if (installed && (installed.version === asset.version || !replaceVersion || installed.version !== replaceVersion)) {
    throw new Error(`${libraryId}: ${problem} Review shared references before replacing an installed version with --replace-version.`);
  }
  if (!installed && replaceVersion) throw new Error(`Cannot replace ${libraryId}@${replaceVersion}: ID absent.`);
  if (!port.uploadFrontendLibrary) throw new Error("This port does not support uploadFrontendLibrary. Import the verified ZIP with the designer.");
  if ((await port.getProjectSaveStatus({})).containsUnsavedChanges) throw new Error("Save pending designer edits before restoring an extension.");
  // Freeze the verified bytes while the designer reads its local file asynchronously.
  const bytes = await readFile(join(root, "extensions", asset.zip));
  if (createHash("sha256").update(bytes).digest("hex") !== asset.sha256) throw new Error("ZIP changed before upload.");
  const directory = await mkdtemp(join(tmpdir(), "fgc-extension-"));
  try {
    const packageFilePath = join(directory, "package.zip");
    await writeFile(packageFilePath, bytes, { flag: "wx" });
    const uploaded = await port.uploadFrontendLibrary({ libraryId, packageFilePath, ...(replaceVersion ? { replaceVersion } : {}) });
    const after = assetCatalogProblem(asset, await lookup());
    if (after) throw new Error(`Designer readback after uploading ${libraryId}: ${after}`);
    if ((await port.getProjectSaveStatus({})).containsUnsavedChanges && !(await port.saveProject()).saved) {
      throw new Error(`Uploaded ${libraryId}, but the designer did not confirm the save.`);
    }
    return { libraryId, version: asset.version, status: installed ? "replaced" : "restored", ...uploaded };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
