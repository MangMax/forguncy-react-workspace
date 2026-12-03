import { execFile } from "node:child_process";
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
