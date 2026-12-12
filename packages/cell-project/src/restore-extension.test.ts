import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionLibraryListing } from "@forguncy-react-workspace/core";
import { FORGUNCY_SYNC_PORT_METHODS } from "@forguncy-react-workspace/mcp-sync";
import { restoreExtension } from "./restore-extension.ts";
import { releaseLibrary } from "./release-library.ts";
import { releaseProject } from "./release.ts";

const bundle = Buffer.from("globalThis.Widget = {};");
const libraryId = "widget";
const version = "1.2.3";
const zip = Buffer.from(
  zipSync({
    "types.d.ts": Buffer.from("declare const Widget: {};"),
    "bundle.js": bundle,
    "manifest.json": Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        name: "Widget",
        description: "Widget API",
        id: libraryId,
        version,
        globalName: "Widget",
      }),
    ),
  }),
);
const declaration = {
  libraryId,
  version,
  ownership: "managed",
  source: "recipe.mjs",
  zip: "widget.zip",
  sha256: createHash("sha256").update(zip).digest("hex"),
};
const listing: ExtensionLibraryListing = {
  id: libraryId,
  version,
  globalName: "Widget",
  integrity: `sha256-${createHash("sha256").update(bundle).digest("base64")}`,
  exists: true,
  typeDefinitionAvailable: true,
};

let project: string;
let directory: string;
function declare(row: unknown) {
  writeFileSync(join(directory, "assets.json"), JSON.stringify({ assets: [row] }));
}

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "fgc-restore-test-"));
  directory = join(project, "extensions");
  mkdirSync(directory);
  writeFileSync(join(directory, declaration.zip), zip);
  writeFileSync(join(directory, declaration.source), "// Build recipe");
  declare(declaration);
});
afterEach(() => rmSync(project, { recursive: true, force: true }));

function designer(initial?: ExtensionLibraryListing) {
  let catalog = initial ? [initial] : [];
  let dirty = false;
  const unused = () => {
    throw new Error("Unrelated designer method called");
  };
  const port = {
    readCellSource: unused,
    checkProjectErrors: unused,
    setCells: unused,
    generatePageAsync: unused,
    listFrontendLibraries: vi.fn(async () => catalog),
    getProjectSaveStatus: vi.fn(async () => ({ containsUnsavedChanges: dirty })),
    uploadFrontendLibrary: vi.fn(
      async (request: { libraryId: string; packageFilePath: string; replaceVersion?: string }) => {
        expect(readFileSync(request.packageFilePath)).toEqual(zip);
        catalog = [listing];
        dirty = true;
        return { requiresRegenerate: true, warnings: ["regenerate affected pages"] };
      },
    ),
    saveProject: vi.fn(async () => {
      dirty = false;
      return { saved: true };
    }),
  };
  return port;
}

describe("verified library release", () => {
  function setup(initial?: ExtensionLibraryListing) {
    const target = join(project, "designer");
    const folder = join(target, "FrontendLibraries", libraryId);
    mkdirSync(folder, { recursive: true });
    const installed = join(folder, "library.zip");
    const port = designer(initial);
    const getStatus = port.getProjectSaveStatus;
    const guarded = {
      ...port,
      async getProjectSaveStatus() {
        return { ...await getStatus(), currentFilePath: target };
      },
      uploadFrontendLibrary: vi.fn(async (request: Parameters<typeof port.uploadFrontendLibrary>[0], guard?: { currentFilePath: string }) => {
        expect(guard).toEqual({ currentFilePath: target, requireClean: true });
        const result = await port.uploadFrontendLibrary(request);
        writeFileSync(installed, readFileSync(request.packageFilePath));
        return result;
      }),
    };
    const options = {
      root: project, expectedProject: target, libraryId, port: guarded,
      async rebuild() {
        const path = join(directory, declaration.zip);
        expect(existsSync(path)).toBe(false);
        writeFileSync(path, zip);
      },
    };
    return { options, installed };
  }

  it("preserves the class receiver through release, guarded ZIP upload, save and readback", async () => {
    const { options, installed } = setup();
    class LibraryDesigner {
      #port = options.port;
      getProjectSaveStatus() { return this.#port.getProjectSaveStatus(); }
      listFrontendLibraries() { return this.#port.listFrontendLibraries(); }
      saveProject() { return this.#port.saveProject(); }
      uploadFrontendLibrary(...args: Parameters<typeof options.port.uploadFrontendLibrary>) {
        return this.#port.uploadFrontendLibrary(...args);
      }
      readCellSource = options.port.readCellSource;
      setCells = options.port.setCells;
      checkProjectErrors = options.port.checkProjectErrors;
      generatePageAsync = options.port.generatePageAsync;
    }
    const git = (...args: string[]) => execFileSync("git", ["-C", project, "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
      { encoding: "utf8", stdio: "pipe" }).trim();
    git("init", "-b", "main");
    git("remote", "add", "origin", project);
    writeFileSync(join(project, "package.json"), JSON.stringify({
      name: "library-release", private: true, scripts: { build: "node extensions/recipe.mjs" },
    }));
    writeFileSync(join(project, "package-lock.json"), '{"lockfileVersion":3,"packages":{"":{"name":"library-release"}}}');
    writeFileSync(join(directory, declaration.source),
      `import { writeFileSync } from "node:fs"; writeFileSync("extensions/widget.zip", Buffer.from("${zip.toString("base64")}", "base64"));`);
    git("add", "package.json", "package-lock.json", "extensions");
    git("commit", "-m", "Fixture");
    const commit = git("rev-parse", "HEAD");
    const result = await releaseProject({
      root: project, expectedProject: options.expectedProject, branch: "main", remote: "origin", commit,
      port: new LibraryDesigner(), library: { id: libraryId, script: "build" },
    });
    expect(result).toMatchObject({ verified: true, library: { uploadAttempted: true }, deployment: { commit } });
    expect(options.port.saveProject).toHaveBeenCalledTimes(1);
    expect(readFileSync(installed)).toEqual(zip);
  }, 90_000);

  it("rebuilds a managed ZIP and checks the entire saved archive, including on a read-only retry", async () => {
    const { options } = setup();
    const expected = { verified: true, sha256: declaration.sha256, installedSha256: declaration.sha256 };
    await expect(releaseLibrary(options)).resolves.toMatchObject({ ...expected, uploadAttempted: true });
    await expect(releaseLibrary(options)).resolves.toMatchObject({ ...expected, uploadAttempted: false });
    expect(options.port.uploadFrontendLibrary).toHaveBeenCalledTimes(1);
  });

  it("cannot release a checked-in ZIP when the build script produces nothing", async () => {
    const { options } = setup();
    await expect(releaseLibrary({ ...options, rebuild: async () => {} })).resolves.toMatchObject({
      verified: false, stage: "build", uploadAttempted: false,
    });
    expect(options.port.uploadFrontendLibrary).not.toHaveBeenCalled();
  });

  it("keeps a same-version byte mismatch visible even when all catalog metadata matches", async () => {
    const { options, installed } = setup(listing);
    writeFileSync(installed, "old archive");
    await expect(releaseLibrary(options)).resolves.toMatchObject({
      verified: false, stage: "readback", uploadAttempted: false, error: expect.stringMatching(/SHA-256/),
    });
    expect(options.port.uploadFrontendLibrary).not.toHaveBeenCalled();
    expect(readFileSync(installed, "utf8")).toBe("old archive");
  });

  it.each(["2.0.0", "1.2.3", "1.2.3+other"])("prevents replacement of %s by 1.2.3", async replaceVersion => {
    const { options } = setup({ ...listing, version: replaceVersion });
    await expect(releaseLibrary({ ...options, replaceVersion })).resolves.toMatchObject({
      verified: false, stage: "target", uploadAttempted: false,
    });
  });

  it("reports an attempted write separately from confirmed installation after a failed save", async () => {
    const { options } = setup({ ...listing, version: "1.2.3-alpha.1" });
    options.port.saveProject.mockResolvedValueOnce({ saved: false });
    await expect(releaseLibrary({ ...options, replaceVersion: "1.2.3-alpha.1" })).resolves.toMatchObject({
      verified: false, uploadAttempted: true, error: expect.stringMatching(/confirm the save/),
    });
  });

  it("refuses the wrong designer before writing", async () => {
    const { options } = setup();
    await expect(releaseLibrary({ ...options, expectedProject: project })).resolves.toMatchObject({
      verified: false, stage: "target", uploadAttempted: false,
    });
  });
});

describe("restore-extension", () => {
  it("uploads frozen verified bytes, reads back, persists and can be repeated without another write", async () => {
    const port = designer();
    await expect(restoreExtension(project, libraryId, port)).resolves.toMatchObject({
      status: "restored",
      version,
      requiresRegenerate: true,
      warnings: ["regenerate affected pages"],
    });
    const request = port.uploadFrontendLibrary.mock.calls[0][0];
    expect(request.libraryId).toBe(libraryId);
    expect(request.replaceVersion).toBeUndefined();
    expect(request.packageFilePath).not.toBe(join(directory, declaration.zip));
    expect(existsSync(request.packageFilePath)).toBe(false);
    await expect(restoreExtension(project, libraryId, port)).resolves.toMatchObject({
      status: "already-listed",
    });
    expect(port.uploadFrontendLibrary).toHaveBeenCalledTimes(1);
    expect(port.saveProject).toHaveBeenCalledTimes(1);
  });

  it("replaces only the specifically authorized installed version", async () => {
    const port = designer({ ...listing, version: "1.0.0" });
    for (const authorization of [undefined, "1.0.1"]) {
      await expect(restoreExtension(project, libraryId, port, authorization)).rejects.toThrow(
        /replace-version/i,
      );
    }
    expect(port.uploadFrontendLibrary).not.toHaveBeenCalled();
    expect(port.saveProject).not.toHaveBeenCalled();
    await expect(restoreExtension(project, libraryId, port, "1.0.0")).resolves.toMatchObject({
      status: "replaced",
    });
    expect(port.uploadFrontendLibrary).toHaveBeenCalledWith(
      expect.objectContaining({ libraryId, replaceVersion: "1.0.0" }),
    );
  });

  it("refuses same-version content conflicts and an absent replacement target", async () => {
    const conflict = designer({ ...listing, integrity: "sha256-unexpected" });
    await expect(restoreExtension(project, libraryId, conflict, version)).rejects.toThrow(
      /integrity/i,
    );
    expect(conflict.uploadFrontendLibrary).not.toHaveBeenCalled();
    const absent = designer();
    await expect(restoreExtension(project, libraryId, absent, version)).rejects.toThrow(/absent/i);
    expect(absent.uploadFrontendLibrary).not.toHaveBeenCalled();
  });

  it("keeps external assets out of upload and save", async () => {
    const port = designer();
    declare({ libraryId, version, ownership: "external" });
    await expect(restoreExtension(project, libraryId, port)).rejects.toThrow(/managed ZIP/i);
    expect(port.uploadFrontendLibrary).not.toHaveBeenCalled();
    expect(port.saveProject).not.toHaveBeenCalled();
  });

  it("refuses a changed archive both at manifest validation and after the catalog read", async () => {
    const port = designer();
    const path = join(directory, declaration.zip);
    writeFileSync(path, "modified");
    await expect(restoreExtension(project, libraryId, port)).rejects.toThrow(/SHA-256 mismatch/i);
    writeFileSync(path, zip);
    port.listFrontendLibraries.mockImplementationOnce(async () => {
      writeFileSync(path, "modified since validation");
      return [];
    });
    await expect(restoreExtension(project, libraryId, port)).rejects.toThrow(
      /changed before upload/i,
    );
    expect(port.uploadFrontendLibrary).not.toHaveBeenCalled();
    expect(port.saveProject).not.toHaveBeenCalled();
  });

  it("refuses pending designer edits before upload", async () => {
    const port = designer();
    port.getProjectSaveStatus.mockResolvedValue({ containsUnsavedChanges: true });
    await expect(restoreExtension(project, libraryId, port)).rejects.toThrow(/save|unsaved/i);
    expect(port.uploadFrontendLibrary).not.toHaveBeenCalled();
    expect(port.saveProject).not.toHaveBeenCalled();
  });

  it("refuses post-upload catalog mismatch before saving", async () => {
    const port = designer();
    port.listFrontendLibraries
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...listing, globalName: "Other" }]);
    await expect(restoreExtension(project, libraryId, port)).rejects.toThrow(/readback.*global/i);
    expect(port.uploadFrontendLibrary).toHaveBeenCalledTimes(1);
    expect(port.saveProject).not.toHaveBeenCalled();
  });

  it("reports a failed save and keeps a retry from claiming an unpersisted catalog entry", async () => {
    const port = designer();
    port.saveProject.mockResolvedValueOnce({ saved: false });
    await expect(restoreExtension(project, libraryId, port)).rejects.toThrow(/save/i);
    await expect(restoreExtension(project, libraryId, port)).rejects.toThrow(/save|pending/i);
    expect(port.uploadFrontendLibrary).toHaveBeenCalledTimes(1);
    expect(port.saveProject).toHaveBeenCalledTimes(1);
    await port.saveProject(); // User persists the pending designer work before retrying.
    await expect(restoreExtension(project, libraryId, port)).resolves.toMatchObject({
      status: "already-listed",
    });
    expect(port.uploadFrontendLibrary).toHaveBeenCalledTimes(1);
    expect(port.saveProject).toHaveBeenCalledTimes(2);
  });

  it("returns the matching catalog entry through the shipped JSON CLI", async () => {
    const portSource = [
      "export const port = {",
      ...FORGUNCY_SYNC_PORT_METHODS.map(
        (method) => `${method}() { throw new Error("unexpected ${method}") },`,
      ),
      `listFrontendLibraries() { return [${JSON.stringify(listing)}] },`,
      "getProjectSaveStatus() { return {containsUnsavedChanges:false} }",
      "};",
    ].join("\n");
    writeFileSync(join(project, "port.mjs"), portSource);
    const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
    const result = await promisify(execFile)(process.execPath, [
      cli,
      "restore-extension",
      "--project",
      project,
      "--library",
      libraryId,
      "--port",
      "./port.mjs",
      "--json",
    ]);
    expect(JSON.parse(result.stdout)).toMatchObject({
      libraryId,
      version,
      status: "already-listed",
    });
  }, 30_000);
});
