import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

interface AssetDefinition {
  version: string;
  entry: string;
  cells: string[];
}

export interface StaticAssetReport extends AssetDefinition {
  id: string;
  status: "ready" | "missing" | "changed" | "invalid" | "local-only";
  details: string[];
}

interface AssetFile {
  path: string;
  sha256: string;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function failedWith(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

function segment(value: string) {
  if (
    !value ||
    /[<>:"/\\|?*%#\p{Cc}]|[. ]$/u.test(value) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(value)
  ) {
    throw new Error(`unsafe asset path segment: ${value}`);
  }
  return value;
}

function identity(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value)) {
    throw new Error(`invalid asset id or version: ${String(value)}`);
  }
  return segment(value);
}

function relativeFile(value: unknown): string {
  if (typeof value !== "string") throw new Error("expected a relative asset file path");
  value.split("/").forEach(segment);
  return value;
}

function directory(path: string) {
  if (!lstatSync(path).isDirectory())
    throw new Error(`expected a directory, symlinks forbidden: ${path}`);
  return path;
}

function regularFile(path: string) {
  if (!lstatSync(path).isFile())
    throw new Error(`expected a regular file, symlinks forbidden: ${path}`);
  return path;
}

function assetDirectory(root: string, id: string) {
  return directory(join(directory(join(directory(root), "assets")), identity(id)));
}

function readDefinition(path: string): AssetDefinition {
  const data = JSON.parse(readFileSync(regularFile(join(path, "asset.json")), "utf8"));
  const version = identity(data?.version);
  const entry = relativeFile(data.entry);
  if (
    !Array.isArray(data.cells) ||
    !data.cells.length ||
    !data.cells.every(
      (cell: unknown) => typeof cell === "string" && cell.trim() && cell.trim() === cell,
    ) ||
    data.cells.length !== new Set(data.cells).size
  ) {
    throw new Error("cells must list distinct nonempty Cell ids");
  }
  return { version, entry, cells: data.cells };
}

// Hash a large WASM or tile payload with bounded memory.
function sha256(path: string, buffer: Buffer): string {
  const hash = createHash("sha256");
  const fd = openSync(regularFile(path), "r");
  try {
    for (;;) {
      const length = readSync(fd, buffer);
      if (!length) return hash.digest("hex");
      hash.update(buffer.subarray(0, length));
    }
  } finally {
    closeSync(fd);
  }
}

function inventory(path: string): AssetFile[] {
  const files: AssetFile[] = [];
  const buffer = Buffer.allocUnsafe(64 * 1024);
  function walk(prefix: string) {
    const children = readdirSync(directory(join(path, prefix)), { withFileTypes: true });
    const names = new Set<string>();
    for (const child of children) {
      const name = segment(child.name);
      const key = name.normalize("NFC").toLowerCase();
      if (names.has(key)) throw new Error(`case-colliding asset path: ${join(prefix, name)}`);
      names.add(key);
      const relative = prefix + name;
      if (child.isDirectory()) walk(relative + "/");
      else files.push({ path: relative, sha256: sha256(join(path, relative), buffer) });
    }
  }
  walk("");
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function readRecord(path: string, definition: AssetDefinition): AssetFile[] {
  const data = JSON.parse(readFileSync(regularFile(join(path, "files.json")), "utf8"));
  if (data?.version !== definition.version || !Array.isArray(data.files)) {
    throw new Error("files.json must record this version and its files");
  }
  const seen = new Set<string>();
  for (const file of data.files) {
    const name = relativeFile(file?.path);
    const key = name.normalize("NFC").toLowerCase();
    if (seen.has(key) || typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(file.sha256)) {
      throw new Error(`invalid or duplicate checksum in files.json: ${name}`);
    }
    seen.add(key);
  }
  if (!data.files.some((file: AssetFile) => file.path === definition.entry)) {
    throw new Error(`entry missing from files.json: ${definition.entry}`);
  }
  return data.files;
}

function compare(path: string, expected: AssetFile[], report: StaticAssetReport): void {
  const actual = new Map(inventory(path).map((file) => [file.path, file.sha256]));
  for (const file of expected) {
    if (!actual.has(file.path)) {
      if (report.status !== "changed") report.status = "missing";
      report.details.push(`missing: ${join(path, file.path)}`);
    } else if (actual.get(file.path) !== file.sha256) {
      report.status = "changed";
      report.details.push(`SHA-256 mismatch: ${join(path, file.path)}`);
    }
    actual.delete(file.path);
  }
  for (const file of actual.keys()) {
    report.status = "changed";
    report.details.push(`unrecorded file: ${join(path, file)}`);
  }
}

function targetParent(userFile: string, id: string, create: boolean) {
  if (basename(resolve(userFile)).toLowerCase() !== "userfile")
    throw new Error("expected a UserFile directory");
  let folder = directory(userFile);
  for (const part of ["fgc-cell", "assets", identity(id)]) {
    folder = join(folder, part);
    if (create) {
      try {
        mkdirSync(folder);
      } catch (error) {
        if (!failedWith(error, "EEXIST")) throw error;
      }
    }
    directory(folder);
  }
  return folder;
}

function blankReport(id: string): StaticAssetReport {
  return { id, version: "", entry: "", cells: [], status: "ready", details: [] };
}

function diagnose(report: StaticAssetReport, error: unknown) {
  report.status = failedWith(error, "ENOENT") ? "missing" : "invalid";
  report.details.push(message(error));
  return report;
}

function inspect(root: string, id: string, userFile?: string): StaticAssetReport {
  const report = blankReport(id);
  try {
    const folder = assetDirectory(root, id);
    Object.assign(report, readDefinition(folder));
    const files = readRecord(folder, report);
    compare(join(folder, "dist"), files, report);
    if (report.status !== "ready") return report;
    if (userFile === undefined) report.status = "local-only";
    else compare(join(targetParent(userFile, id, false), report.version), files, report);
    return report;
  } catch (error) {
    return diagnose(report, error);
  }
}

export function planStaticAssets(root: string, userFile?: string): StaticAssetReport[] {
  let ids: string[];
  try {
    const folder = directory(join(directory(root), "assets"));
    ids = readdirSync(folder, { withFileTypes: true })
      .filter(
        (child) =>
          (child.isDirectory() || child.isSymbolicLink()) &&
          lstatSync(join(folder, child.name, "asset.json"), { throwIfNoEntry: false }),
      )
      .map((child) => child.name)
      .sort();
  } catch (error) {
    if (failedWith(error, "ENOENT")) return [];
    return [diagnose(blankReport("assets"), error)];
  }
  return ids.map((id) => inspect(root, id, userFile));
}

export async function recordStaticAsset(root: string, id: string): Promise<StaticAssetReport> {
  const folder = assetDirectory(root, id);
  const definition = readDefinition(folder);
  const files = inventory(join(folder, "dist"));
  if (!files.some((file) => file.path === definition.entry))
    throw new Error(`missing entry: ${definition.entry}`);
  const record = join(folder, "files.json");
  try {
    regularFile(record);
  } catch (error) {
    if (!failedWith(error, "ENOENT")) throw error;
  }
  const temp = join(folder, `.files-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify({ version: definition.version, files }, null, 2) + "\n", {
      flag: "wx",
    });
    renameSync(temp, record);
  } finally {
    rmSync(temp, { force: true });
  }
  return { id, ...definition, status: "local-only", details: [] };
}

export async function deployStaticAsset(
  root: string,
  id: string,
  userFile: string,
): Promise<StaticAssetReport> {
  const source = assetDirectory(root, id);
  const definition = readDefinition(source);
  const files = readRecord(source, definition);
  const report: StaticAssetReport = { id, ...definition, status: "ready", details: [] };
  function verify(path: string) {
    compare(path, files, report);
    if (report.status !== "ready") throw new Error(report.details.join("\n"));
  }
  const dist = join(source, "dist");
  verify(dist);
  const parent = targetParent(userFile, id, true);
  const target = join(parent, definition.version);
  const existing = () => lstatSync(target, { throwIfNoEntry: false });
  if (existing()) {
    verify(target);
    return report;
  }
  const stage = mkdtempSync(join(parent, ".staging-"));
  try {
    for (const file of files) {
      const destination = join(stage, file.path);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(regularFile(join(dist, file.path)), destination);
    }
    verify(stage);
    try {
      renameSync(stage, target);
    } catch (error) {
      // Another publisher can win the rename. Accept its bytes only after checking every file.
      if (!existing()) throw error;
      verify(target);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return report;
}
