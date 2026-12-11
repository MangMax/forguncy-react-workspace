import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isExtensionGlobalName, isExtensionLibraryId } from "@forguncy-react-workspace/core";
import { unzipSync } from "fflate";

interface ExtensionIdentity {
  readonly libraryId: string;
  readonly version: string;
}

export type ExtensionAsset = ExtensionIdentity &
  (
    | { readonly ownership: "external" }
    | {
        readonly ownership: "managed";
        /** Both local paths resolve relative to the project's extensions directory. */
        readonly zip: string;
        readonly sha256: string;
        readonly source: string;
        /** Derived from the checked ZIP for comparison with the designer listing. */
        readonly bundleIntegrity: string;
        readonly globalName: string;
      }
  );

const MiB = 1024 * 1024;
const entryLimits = new Map([
  ["manifest.json", 64 * 1024],
  ["bundle.js", 8 * MiB],
  ["types.d.ts", 4 * MiB],
]);
const deviceName = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
export const exactExtensionVersion =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][a-zA-Z\d-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][a-zA-Z\d-]*))*)?(?:\+[a-zA-Z\d-]+(?:\.[a-zA-Z\d-]+)*)?$/;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(row: Record<string, unknown>, field: string): string {
  const value = row[field];
  if (typeof value !== "string" || !value.trim() || value !== value.trim()) {
    throw new Error(`${field} must be a nonempty string without surrounding whitespace`);
  }
  return value;
}

function localFile(directory: string, relative: string): string {
  const segments = relative.split(/[\\/]/).filter((part) => part !== ".");
  if (
    segments.some(
      (part) =>
        !part || /[. ]$/.test(part) || /[<>:"|?*\p{Cc}]/u.test(part) || deviceName.test(part),
    )
  ) {
    throw new Error(`expected a relative file inside extensions/: ${relative}`);
  }
  let path = directory;
  for (const part of segments) {
    path = join(path, part);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error(`symbolic links are not allowed: ${path}`);
  }
  if (!lstatSync(path).isFile()) throw new Error(`expected a regular file: ${path}`);
  return path;
}

function verifySource(directory: string, source: string): void {
  if (!/^[a-z][a-z\d+.-]*:/i.test(source)) {
    localFile(directory, source);
    return;
  }
  const url = new URL(source);
  const pin = /(?:^|[^a-z\d])(?:v?\d+\.\d+\.\d+|[a-f\d]{40}|[a-f\d]{64})(?=$|[^a-z\d])/i;
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !pin.test(url.pathname + url.search)
  ) {
    throw new Error(
      "source must be a pinned HTTPS URL with a version or commit, or a recipe file under extensions/",
    );
  }
}

function verifyZip(
  directory: string,
  zip: string,
  sha256: string,
  libraryId: string,
  version: string,
) {
  if (!/\.zip$/i.test(zip)) throw new Error("zip must name a .zip file");
  const path = localFile(directory, zip);
  if (lstatSync(path).size > 16 * MiB) throw new Error(`${zip} exceeds the 16 MiB archive limit`);
  const bytes = readFileSync(path);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== sha256)
    throw new Error(`${zip} SHA-256 mismatch: expected ${sha256}, found ${digest}`);

  // Inspect every central-directory entry before
  // accepting the archive, including names that an object keyed by filename would collapse.
  const seen = new Set<string>();
  try {
    const entries = unzipSync(bytes, {
      filter({ name, originalSize, size, compression }) {
        const limit = entryLimits.get(name);
        if (limit === undefined || seen.has(name))
          throw new Error(`unexpected or repeated ZIP entry: ${name}`);
        seen.add(name);
        if (originalSize > limit || (compression === 0 && size !== originalSize)) {
          throw new Error(`invalid size for ZIP entry ${name} (maximum ${limit} bytes)`);
        }
        if (compression !== 0 && compression !== 8)
          throw new Error(`unsupported ZIP compression for ${name}`);
        return name !== "types.d.ts";
      },
    });
    for (const name of entryLimits.keys()) {
      if (!seen.has(name)) throw new Error(`missing root entry ${name}`);
    }
    const manifest: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(entries["manifest.json"]),
    );
    if (!record(manifest) || manifest.id !== libraryId || manifest.version !== version) {
      throw new Error(`manifest.json must declare id ${libraryId} and version ${version}`);
    }
    if (
      typeof manifest.globalName !== "string" ||
      !isExtensionGlobalName(manifest.globalName)
    ) {
      throw new Error("manifest.json globalName must be a JavaScript identifier");
    }
    return {
      globalName: manifest.globalName,
      bundleIntegrity: `sha256-${createHash("sha256").update(entries["bundle.js"]).digest("base64")}`,
    };
  } catch (error) {
    throw new Error(`${zip}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readAsset(directory: string, value: unknown, ids: Set<string>): ExtensionAsset {
  if (!record(value)) throw new Error("expected an asset object");
  const libraryId = requiredString(value, "libraryId");
  const version = requiredString(value, "version");
  if (!isExtensionLibraryId(libraryId)) {
    throw new Error(`invalid libraryId: ${libraryId}`);
  }
  if (!exactExtensionVersion.test(version))
    throw new Error(`version must be an exact semantic version: ${version}`);
  if (ids.has(libraryId.toLowerCase())) throw new Error(`duplicate libraryId: ${libraryId}`);
  ids.add(libraryId.toLowerCase());
  const ownership = value.ownership;
  if (ownership !== "external" && ownership !== "managed")
    throw new Error("ownership must be managed or external");
  const fields = ["libraryId", "version", "ownership"];
  if (ownership === "managed") fields.push("zip", "sha256", "source");
  for (const key of Object.keys(value)) {
    if (!fields.includes(key)) throw new Error(`unexpected field ${key} for ${ownership} asset`);
  }
  if (ownership === "external") return { libraryId, version, ownership };
  const zip = requiredString(value, "zip").replaceAll("\\", "/");
  const sha256 = requiredString(value, "sha256").toLowerCase();
  const source = requiredString(value, "source");
  if (!/^[a-f\d]{64}$/.test(sha256))
    throw new Error("sha256 must be a 64-digit SHA-256 hex digest");
  verifySource(directory, source);
  const metadata = verifyZip(directory, zip, sha256, libraryId, version);
  return { libraryId, version, ownership, zip, sha256, source, ...metadata };
}

export function hasExtensionAssetManifest(root: string): boolean {
  const directory = join(root, "extensions");
  const directoryStat = lstatSync(directory, { throwIfNoEntry: false });
  if (!directoryStat) return false;
  if (!directoryStat.isDirectory())
    throw new Error(`${directory} must be a directory, not a link or file`);
  const path = join(directory, "assets.json");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile()) throw new Error(`${path} must be a regular file`);
  return true;
}

/** Read and verify the optional project-owned extension asset declarations without network I/O. */
export function readExtensionAssets(root: string): ExtensionAsset[] {
  if (!hasExtensionAssetManifest(root)) return [];
  const directory = join(root, "extensions");
  const path = join(directory, "assets.json");
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!record(manifest) || !Array.isArray(manifest.assets))
    throw new Error(`${path}: expected an assets array`);
  const ids = new Set<string>();
  return manifest.assets.map((value: unknown, index: number) => {
    try {
      return readAsset(directory, value, ids);
    } catch (error) {
      throw new Error(
        `${path} assets[${index}]: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });
}
