import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deployStaticAsset, planStaticAssets, recordStaticAsset } from "./static-assets.ts";

const id = "map";
let root: string;
let source: string;
let dist: string;
let userFile: string;
let releases: string;

function manifest(version: string, entry = "index.html") {
  writeFileSync(
    join(source, "asset.json"),
    JSON.stringify({ version, entry, cells: ["overview", "detail"] }),
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "fgc-static-"));
  source = join(root, "assets", id);
  dist = join(source, "dist");
  userFile = join(root, "UserFile");
  releases = join(userFile, "fgc-cell", "assets", id);
  mkdirSync(join(dist, "js"), { recursive: true });
  mkdirSync(userFile);
  writeFileSync(join(dist, "index.html"), "index");
  writeFileSync(join(dist, "js", "main.js"), "main");
  manifest("1.0");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("versioned static assets", () => {
  it("records deterministic checksums and reports dependent Cells before deployment", async () => {
    mkdirSync(join(root, "assets", "ordinary"));
    writeFileSync(join(root, "assets", "logo.png"), "logo");
    expect(planStaticAssets(root)).toMatchObject([{ id, status: "missing" }]);
    await recordStaticAsset(root, id);
    const path = join(source, "files.json");
    const recorded = readFileSync(path, "utf8");
    const digest = (value: string) => createHash("sha256").update(value).digest("hex");
    expect(JSON.parse(recorded)).toEqual({
      version: "1.0",
      files: [
        { path: "index.html", sha256: digest("index") },
        { path: "js/main.js", sha256: digest("main") },
      ],
    });
    await recordStaticAsset(root, id);
    expect(readFileSync(path, "utf8")).toBe(recorded);
    expect(planStaticAssets(root)).toMatchObject([
      { status: "local-only", cells: ["overview", "detail"] },
    ]);
    expect(planStaticAssets(root, userFile)).toMatchObject([{ status: "missing" }]);
    expect(existsSync(releases)).toBe(false);
  });

  it("detects changed, removed and unrecorded source files before publishing", async () => {
    await recordStaticAsset(root, id);
    rmSync(join(dist, "js", "main.js"));
    expect(planStaticAssets(root)[0].status).toBe("missing");
    writeFileSync(join(dist, "new.txt"), "new");
    writeFileSync(join(dist, "index.html"), "other");
    const [report] = planStaticAssets(root);
    expect(report.status).toBe("changed");
    expect(report.details.join(" ")).toMatch(/missing:.*main\.js/);
    expect(report.details.join(" ")).toMatch(/SHA-256 mismatch:.*index\.html/);
    expect(report.details.join(" ")).toMatch(/unrecorded file:.*new\.txt/);
    await expect(deployStaticAsset(root, id, userFile)).rejects.toThrow();
    expect(existsSync(releases)).toBe(false);
  });

  it("publishes concurrent identical releases and keeps old and conflicting bytes", async () => {
    await recordStaticAsset(root, id);
    const moduleUrl = new URL("./static-assets.ts", import.meta.url).href;
    const script =
      "const { deployStaticAsset } = await import(process.argv[1]); await deployStaticAsset(...process.argv.slice(2));";
    const publish = () =>
      promisify(execFile)(process.execPath, [
        "--input-type=module",
        "-e",
        script,
        moduleUrl,
        root,
        id,
        userFile,
      ]);
    await Promise.all([publish(), publish(), publish()]);
    expect(readdirSync(releases)).toEqual(["1.0"]);
    expect(planStaticAssets(root, userFile)[0].status).toBe("ready");
    expect(readFileSync(join(releases, "1.0", "js", "main.js"), "utf8")).toBe("main");
    writeFileSync(join(dist, "index.html"), "next");
    await recordStaticAsset(root, id);
    await expect(deployStaticAsset(root, id, userFile)).rejects.toThrow(/SHA-256 mismatch/);
    expect(planStaticAssets(root, userFile)[0].status).toBe("changed");
    manifest("2.0");
    await recordStaticAsset(root, id);
    expect((await deployStaticAsset(root, id, userFile)).status).toBe("ready");
    expect(readFileSync(join(releases, "1.0", "index.html"), "utf8")).toBe("index");
    expect(readFileSync(join(releases, "2.0", "index.html"), "utf8")).toBe("next");
  });

  it("rejects unsafe names, malformed records and paths outside UserFile", async () => {
    await expect(recordStaticAsset(root, "../map")).rejects.toThrow();
    manifest("../escape");
    expect(planStaticAssets(root)[0].status).toBe("invalid");
    manifest("1.0", "/entry");
    await expect(recordStaticAsset(root, id)).rejects.toThrow();
    manifest("1.0", "absent.html");
    await expect(recordStaticAsset(root, id)).rejects.toThrow(/missing entry/);
    manifest("1.0");
    await recordStaticAsset(root, id);
    await expect(deployStaticAsset(root, id, root)).rejects.toThrow(/UserFile/);
    expect(existsSync(join(root, "fgc-cell"))).toBe(false);
    writeFileSync(
      join(source, "files.json"),
      JSON.stringify({ version: "1.0", files: [{ path: "../outside", sha256: "a".repeat(64) }] }),
    );
    expect(planStaticAssets(root)[0].status).toBe("invalid");
    await expect(deployStaticAsset(root, id, userFile)).rejects.toThrow(/unsafe/);
  });

  it("refuses linked source and destination directories", async () => {
    const link = join(dist, "linked");
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, link, "junction");
    await expect(recordStaticAsset(root, id)).rejects.toThrow(/symlinks/);
    rmSync(link, { recursive: true });
    await recordStaticAsset(root, id);
    symlinkSync(outside, join(userFile, "fgc-cell"), "junction");
    expect(planStaticAssets(root, userFile)[0].status).toBe("invalid");
    await expect(deployStaticAsset(root, id, userFile)).rejects.toThrow(/symlinks/);
    expect(readdirSync(outside)).toEqual([]);
  });
});
