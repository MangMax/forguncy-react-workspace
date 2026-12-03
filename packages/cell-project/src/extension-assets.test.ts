import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasExtensionAssetManifest, readExtensionAssets } from "./extension-assets.ts";

const bundle = Buffer.from("globalThis.Widget = {}");
const identity = { libraryId: "widget", version: "1.2.3" };
const packageManifest = {
  schemaVersion: 1,
  id: "widget",
  version: "1.2.3",
  globalName: "Widget",
  name: "Widget",
  description: "Widget UI",
};
const external = { ...identity, ownership: "external" };
let root: string;
let directory: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "fgc-extension-assets-"));
  directory = join(root, "extensions");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function writeManifest(assets: unknown[]) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "assets.json"), JSON.stringify({ assets }));
}

function managed(manifest = packageManifest, extra: Record<string, Uint8Array> = {}) {
  const zip = "widget.zip";
  const bytes = zipSync({
    "manifest.json": Buffer.from(JSON.stringify(manifest)),
    "bundle.js": bundle,
    "types.d.ts": Buffer.from("declare const Widget: {};"),
    ...extra,
  });
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, zip), bytes);
  return {
    ...identity,
    ownership: "managed",
    zip,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    source: "https://example.org/widget/releases/v1.2.3/widget.zip",
  };
}

describe("project extension assets", () => {
  it("distinguishes legacy absence from an explicit empty declaration", () => {
    expect(hasExtensionAssetManifest(root)).toBe(false);
    expect(readExtensionAssets(root)).toEqual([]);
    writeManifest([]);
    expect(hasExtensionAssetManifest(root)).toBe(true);
    expect(readExtensionAssets(root)).toEqual([]);
  });

  it("returns verified bundle identity and leaves external requirements artifact-free", () => {
    const asset = managed();
    writeManifest([asset, { ...external, libraryId: "external-widget" }]);
    expect(readExtensionAssets(root)).toEqual([
      {
        ...asset,
        globalName: "Widget",
        bundleIntegrity: `sha256-${createHash("sha256").update(bundle).digest("base64")}`,
      },
      { ...external, libraryId: "external-widget" },
    ]);
  });

  it("accepts a checked-in source recipe", () => {
    const asset = { ...managed(), source: "recipes/build.mjs" };
    mkdirSync(join(directory, "recipes"));
    writeFileSync(join(directory, asset.source), "// recipe");
    writeManifest([asset]);
    expect(readExtensionAssets(root)[0]).toMatchObject(asset);
  });

  it("rejects ambiguous ownership and duplicate library identities", () => {
    writeManifest([{ ...external, ownership: "other" }]);
    expect(() => readExtensionAssets(root)).toThrow(/ownership/);
    writeManifest([{ ...external, zip: "ignored.zip" }]);
    expect(() => readExtensionAssets(root)).toThrow(/unexpected field zip/);
    writeManifest([external, { ...external, libraryId: "Widget" }]);
    expect(() => readExtensionAssets(root)).toThrow(/duplicate libraryId/);
  });

  it("requires readable JSON, an assets array and an exact version", () => {
    writeManifest([]);
    const path = join(directory, "assets.json");
    writeFileSync(path, "{");
    expect(() => readExtensionAssets(root)).toThrow(/assets\.json/);
    writeFileSync(path, "{}");
    expect(() => readExtensionAssets(root)).toThrow(/assets array/);
    writeManifest([{ ...external, version: "latest" }]);
    expect(() => readExtensionAssets(root)).toThrow(/exact semantic version/);
  });

  it("rejects a missing or modified archive", () => {
    const asset = managed();
    writeManifest([asset]);
    writeFileSync(join(directory, asset.zip), "changed");
    expect(() => readExtensionAssets(root)).toThrow(/SHA-256 mismatch/);
    rmSync(join(directory, asset.zip));
    expect(() => readExtensionAssets(root)).toThrow(/widget\.zip/);
  });

  it("binds both manifest identity fields to the managed declaration", () => {
    for (const manifest of [
      { ...packageManifest, id: "other" },
      { ...packageManifest, version: "2.0.0" },
    ]) {
      writeManifest([managed(manifest)]);
      expect(() => readExtensionAssets(root)).toThrow(
        /manifest\.json must declare id widget and version 1\.2\.3/,
      );
    }
  });

  it("requires a usable manifest global and the three root files", () => {
    writeManifest([managed({ ...packageManifest, globalName: "Nested.Widget" })]);
    expect(() => readExtensionAssets(root)).toThrow(/globalName/);
    writeManifest([managed(packageManifest, { "nested/extra": new Uint8Array() })]);
    expect(() => readExtensionAssets(root)).toThrow(/ZIP entry/);
    const asset = managed();
    const bytes = zipSync({
      "manifest.json": Buffer.from(JSON.stringify(packageManifest)),
      "bundle.js": bundle,
    });
    writeFileSync(join(directory, asset.zip), bytes);
    writeManifest([{ ...asset, sha256: createHash("sha256").update(bytes).digest("hex") }]);
    expect(() => readExtensionAssets(root)).toThrow(/missing root entry types\.d\.ts/);
  });

  it("enforces the designer size limit before inflating entries", () => {
    writeManifest([managed(packageManifest, { "manifest.json": new Uint8Array(65537) })]);
    expect(() => readExtensionAssets(root)).toThrow(/size for ZIP entry manifest\.json/);
  });

  it("rejects escapes and unpinned or missing sources", () => {
    const asset = managed();
    for (const zip of ["../widget.zip", "C:\\outside.zip", "/outside.zip"]) {
      writeManifest([{ ...asset, zip }]);
      expect(() => readExtensionAssets(root)).toThrow(/relative file/);
    }
    for (const source of [
      "../recipe.mjs",
      "missing.mjs",
      "https://example.org/widget/latest",
      "file:///tmp/recipe.mjs",
    ]) {
      writeManifest([{ ...asset, source }]);
      expect(() => readExtensionAssets(root)).toThrow(/assets\[0\]/);
    }
  });

  it("refuses a directory link in the asset path and at the manifest root", () => {
    const asset = managed();
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(directory, "link"), "junction");
    writeManifest([{ ...asset, zip: "link/widget.zip" }]);
    expect(() => readExtensionAssets(root)).toThrow(/symbolic link/);
    rmSync(directory, { recursive: true });
    symlinkSync(outside, directory, "junction");
    expect(() => hasExtensionAssetManifest(root)).toThrow(/directory/);
  });
});
