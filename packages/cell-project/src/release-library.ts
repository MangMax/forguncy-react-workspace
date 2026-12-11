import { createHash } from "node:crypto";
import { lstat, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionUploadPort, ForguncySyncPort } from "@forguncy-react-workspace/mcp-sync";
import { sameDesignerProject } from "./designer-path.ts";
import { exactExtensionVersion, readExtensionAssets } from "./extension-assets.ts";
import { restoreExtension } from "./restore-extension.ts";

// SemVer precedence ignores build metadata. Compare digit strings without rounding large versions.
function versionParts(version: string): string[] {
  if (!exactExtensionVersion.test(version)) throw new Error(`Expected an exact extension version: ${version}`);
  const [core, ...suffix] = version.split("+")[0].split("-");
  const pre = suffix.length ? suffix.join("-") : undefined;
  return [...core.split("."), ...(pre === undefined ? [] : pre.split("."))];
}

function isUpgrade(from: string, to: string) {
  const a = versionParts(from);
  const b = versionParts(to);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const oldPart = a[i];
    const newPart = b[i];
    if (oldPart === undefined || newPart === undefined) return i === 3 ? newPart === undefined : oldPart === undefined;
    if (oldPart === newPart) continue;
    const oldNumeric = /^\d+$/.test(oldPart);
    const newNumeric = /^\d+$/.test(newPart);
    if (newNumeric !== oldNumeric) return oldNumeric;
    if (oldNumeric && oldPart.length !== newPart.length) return oldPart.length < newPart.length;
    return oldPart < newPart;
  }
  return false;
}

interface LibraryReleaseOptions {
  root: string;
  expectedProject: string;
  libraryId: string;
  replaceVersion?: string;
  port: ForguncySyncPort & Partial<ExtensionUploadPort>;
  rebuild: () => Promise<void>;
}

/** root is the disposable source checkout owned by the release command. */
export async function releaseLibrary({ root, expectedProject, libraryId, replaceVersion, port, rebuild }: LibraryReleaseOptions) {
  let stage = "build";
  let uploadAttempted = false;
  let sha256: string | undefined;
  let installedSha256: string | undefined;
  let version: string | undefined;
  const status = async (requireClean = false) => {
    const result = await port.getProjectSaveStatus({});
    if (!result.currentFilePath || !sameDesignerProject(expectedProject, result.currentFilePath)) {
      throw new Error("The active designer project does not match the release target.");
    }
    if (requireClean && result.containsUnsavedChanges !== false) throw new Error("The designer project has unsaved changes.");
    return { ...result, currentFilePath: result.currentFilePath };
  };
  try {
    const asset = readExtensionAssets(root).find(row => row.libraryId === libraryId);
    if (asset?.ownership !== "managed") throw new Error(`No managed ZIP declared for ${libraryId}.`);
    sha256 = asset.sha256;
    version = asset.version;
    const zip = join(root, "extensions", asset.zip);
    await unlink(zip);
    await rebuild();
    const built = readExtensionAssets(root).find(row => row.libraryId === libraryId);
    if (built?.ownership !== "managed" || built.version !== version || built.zip !== asset.zip || built.sha256 !== sha256) {
      throw new Error("Rebuilt ZIP does not match the source commit's extension declaration.");
    }

    stage = "target";
    await status(true);
    if (!(await lstat(expectedProject)).isDirectory()) throw new Error("ZIP readback requires a local collaboration project directory.");
    if (replaceVersion !== undefined && !isUpgrade(replaceVersion, version)) {
      throw new Error(`Replacement requires a newer version than ${replaceVersion}.`);
    }
    stage = "restore";
    const restored = await restoreExtension(root, libraryId, {
      ...port,
      listFrontendLibraries: async request => {
        await status(!uploadAttempted);
        return port.listFrontendLibraries(request);
      },
      getProjectSaveStatus: () => status(),
      saveProject: async () => port.saveProject({ currentFilePath: (await status()).currentFilePath }),
      ...(port.uploadFrontendLibrary && {
        uploadFrontendLibrary: async request => {
          if (createHash("sha256").update(await readFile(request.packageFilePath)).digest("hex") !== sha256) {
            throw new Error("Frozen upload ZIP changed after rebuilding.");
          }
          const { currentFilePath } = await status(true);
          uploadAttempted = true;
          return port.uploadFrontendLibrary!(request, { currentFilePath, requireClean: true });
        },
      }),
    }, replaceVersion);

    stage = "readback";
    await status(true);
    const libraries = join(expectedProject, "FrontendLibraries");
    const directory = join(libraries, libraryId);
    const installed = join(directory, "library.zip");
    if (!(await lstat(libraries)).isDirectory() || !(await lstat(directory)).isDirectory() || !(await lstat(installed)).isFile()) {
      throw new Error("Expected a regular installed ZIP in the designer project.");
    }
    installedSha256 = createHash("sha256").update(await readFile(installed)).digest("hex");
    if (installedSha256 !== sha256) throw new Error("Installed ZIP SHA-256 differs from the rebuilt archive.");
    await status(true);
    return { ...restored, verified: true, stage, uploadAttempted, sha256, installedSha256 };
  } catch (error) {
    return { libraryId, version, verified: false, stage, uploadAttempted, sha256, installedSha256, error: error instanceof Error ? error.message : String(error) };
  }
}
