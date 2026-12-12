/**
 * Regression tests for the Track-3 fixes: per-Cell host defaults, a custom
 * `runtime.dependencyLockPath`, artifact file-name collisions, stale-artifact cleanup, and the
 * transport-failure report carrying the error's own message.
 *
 * ## What each one pins
 *
 * - **A Cell-scoped decision does not strip another Cell's host default.** Before the fix,
 *   `hostDefaultsOf` excluded a bridge package the lock decided *anywhere*, so `cellA`'s decision
 *   about `antd` removed the `host` row `cellB` compiled against.
 * - **A declared lock path is read where the registry resolved it.** `loadCellProject` used to
 *   read only `<root>/fgc.lock.json`, so a project with `runtime.dependencyLockPath` compiled
 *   against an empty lock.
 * - **Two Cells cannot share one artifact file.** Sanitization can map two ids to one name, and
 *   the concurrent write used to race silently.
 * - **A removed or rejected Cell's artifact does not survive in the output directory.** Only
 *   files the previous manifest claims are removed; anything else there is the user's.
 * - **A transport failure reports why it happened.** The error message, project-save state and
 *   retry guidance used to be dropped at the report boundary.
 *
 * Evidence label: real compiles of trivial Cells and mock ports. `local` evidence only
 * (AGENTS.md rules 6–7).
 */

import { existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it, vi } from "vitest";

import type { ForguncySyncPort } from "@forguncy-react-workspace/mcp-sync";
import { readToolchainIdentity } from "@forguncy-react-workspace/dependency-resolver/local";

import { buildProject, compileProject, formatProjectSyncReport, loadCellProject, syncProject } from "./index.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const HERE = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = join(HERE, "..", "..", "..");
const EXAMPLE_ROOT = join(REPOSITORY_ROOT, "examples", "consumer-project");
const CASE_TIMEOUT_MS = 120_000;

const scratchRoots: string[] = [];

afterAll(() => {
  for (const root of scratchRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

const PLAIN_APP = "export function App() {\n  return null;\n}\n";

/** A project whose Cells are spelled out per case. */
function scratchProject(
  name: string,
  cells: readonly (readonly [id: string, entry: string])[],
  runtimeLines: readonly string[] = [],
): string {
  mkdirSync(join(EXAMPLE_ROOT, ".fgc"), { recursive: true });
  const root = mkdtempSync(join(EXAMPLE_ROOT, ".fgc", `${name}-`));
  scratchRoots.push(root);

  const cellLines: string[] = [];
  let row = 0;
  for (const [id, entry] of cells) {
    row += 1;
    mkdirSync(join(root, dirname(entry)), { recursive: true });
    writeFileSync(join(root, entry), PLAIN_APP, "utf8");
    cellLines.push(`    ${JSON.stringify(id)}: { entry: ${JSON.stringify(`./${entry}`)}, target: { pageName: "Page", cell: ${JSON.stringify(`A${row}`)} } },`);
  }
  writeFileSync(
    join(root, "forguncy.config.ts"),
    [
      "export default {",
      '  runtime: { forguncyVersion: "12.0.102", projectAlias: "track3",',
      ...runtimeLines.map(line => `    ${line}`),
      "  },",
      "  cells: {",
      ...cellLines,
      "  },",
      "};",
      "",
    ].join("\n"),
    "utf8",
  );
  return root;
}

/** A minimal lock document with one decision, fresh against the project's own toolchain. */
async function lockWithDecision(decision: Record<string, unknown>, root: string): Promise<string> {
  const toolchain = await readToolchainIdentity(root);
  return `${JSON.stringify(
    {
      schemaVersion: 1,
      decisions: [
        {
          cellTarget: null,
          strategy: "host",
          resolvedVersion: "5.0.0",
          globalName: "antd",
          probe: { status: "passed", fingerprint: "probe=inline-bundle;entry=antd", versionIndependent: true },
          target: null,
          probedWith: toolchain,
          extension: null,
          rejectedCandidate: null,
          rationale: null,
          evidence: [
            { kind: "probe", reference: "fgc-evidence/antd.json" },
            { kind: "spec-issue", reference: "https://github.com/MangMax/forguncy-react-workspace/issues/9" },
          ],
          ...decision,
        },
      ],
    },
    null,
    2,
  )}\n`;
}

describe("a Cell-scoped decision does not strip another Cell's host default", () => {
  it("cellB keeps the antd host row when the lock decides antd for cellA only", async () => {
    const root = scratchProject("host-per-cell", [
      ["cellA", "cells/a/src/App.ts"],
      ["cellB", "cells/b/src/App.ts"],
    ]);
    writeFileSync(join(root, "fgc.lock.json"), await lockWithDecision({ packageName: "antd", cellTarget: "cellA" }, root), "utf8");

    const project = await loadCellProject({ root });
    const cellA = project.cells.find(cell => cell.cellId === "cellA")!;
    const cellB = project.cells.find(cell => cell.cellId === "cellB")!;

    // cellA: the recorded decision answers antd, so the bridge supplies no default for it.
    expect(cellA.hostDefaults.map(entry => entry.packageName)).not.toContain("antd");
    // cellB: nothing decided *for it* — a decision scoped to cellA is not a decision about cellB —
    // so the bridge's host row must still be there, or cellB could not compile an antd import.
    expect(cellB.hostDefaults.map(entry => entry.packageName)).toContain("antd");

    // And the report labels the two views accurately: cellB's antd row is the bridge's, not the lock's.
    const report = await buildProject({ root, write: false });
    const reportedB = report.cells.find(cell => cell.cellId === "cellB")!;
    const antdB = reportedB.decisions.find(decision => decision.packageName === "antd")!;
    expect(antdB.source).toBe("host-bridge");
    const reportedA = report.cells.find(cell => cell.cellId === "cellA")!;
    const antdA = reportedA.decisions.find(decision => decision.packageName === "antd")!;
    expect(antdA.source).toBe("lock");
  }, CASE_TIMEOUT_MS);
});

describe("a declared runtime.dependencyLockPath is read where the registry resolved it", () => {
  it("loads the lock from the custom path instead of the default location", async () => {
    const root = scratchProject("custom-lock-path", [["plain", "cells/plain/src/App.ts"]], ['dependencyLockPath: "./locks/custom.lock.json",']);
    mkdirSync(join(root, "locks"), { recursive: true });
    writeFileSync(join(root, "locks", "custom.lock.json"), await lockWithDecision({ packageName: "antd" }, root), "utf8");

    const project = await loadCellProject({ root });

    // The control: the decision exists only at the custom path, so finding it proves the reader
    // honoured the declaration. The default `<root>/fgc.lock.json` does not exist at all.
    expect(existsSync(join(root, "fgc.lock.json"))).toBe(false);
    expect(project.hasLock).toBe(true);
    expect(project.cells[0]!.decisions.some(decision => decision.packageName === "antd")).toBe(true);
  }, CASE_TIMEOUT_MS);
});

describe("artifact file names cannot collide across Cells", () => {
  it("refuses two Cells that sanitize to the same file name, before compiling", async () => {
    // Cell ids are case-sensitive identifiers, so `aB` and `AB` are two legal distinct ids —
    // but a Windows or default-macOS filesystem cannot hold `aB.js` and `AB.js` side by side,
    // and the concurrent artifact write would race.
    const root = scratchProject("artifact-collision", [
      ["aB", "cells/one/src/App.ts"],
      ["AB", "cells/two/src/App.ts"],
    ]);

    await expect(compileProject({ root, write: false })).rejects.toThrow("both produce the artifact file name");
  }, CASE_TIMEOUT_MS);
});

describe("a removed or rejected Cell leaves no artifact behind", () => {
  it("checks the whole manifest and stale file identity before writing any outputs", async () => {
    const root = scratchProject("stale-identity", [["other", "App.ts"]]);
    const { outDir, manifestPath } = await buildProject({ root });
    const original = readFileSync(manifestPath!, "utf8");
    const manifest = JSON.parse(original);
    const [cell] = manifest.cells;
    const second = { ...cell, target: { pageName: "Page", cell: "A2", locatorKey: "Page#A2" } };
    const file = join(outDir!, "other.js");
    const source = readFileSync(file, "utf8");
    const config = join(root, "forguncy.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace('"other"', '"next"'));
    for (const [label, cells] of Object.entries({
      duplicate: [cell, second],
      collision: [cell, { ...second, cellId: "OTHER", artifact: { ...cell.artifact, file: "OTHER.js" } }],
      duplicateTarget: [cell, { ...cell, cellId: "third", artifact: { ...cell.artifact, file: "third.js" } }],
      target: [{ ...cell, target: undefined }],
      fingerprint: [{ ...cell, artifact: { ...cell.artifact, fingerprint: undefined } }],
      replaced: [cell],
    })) {
      const before = label === "replaced" ? "!" + source.slice(1) : source;
      const text = JSON.stringify({ ...manifest, cells });
      writeFileSync(file, before);
      writeFileSync(manifestPath!, text);
      await expect(buildProject({ root }), label).rejects.toThrow(/manifest|artifact/i);
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(readFileSync(manifestPath!, "utf8")).toBe(text);
      expect(existsSync(join(outDir!, "next.js"))).toBe(false);
    }
    writeFileSync(manifestPath!, original);
    rmSync(file);
    await buildProject({ root });
    expect(existsSync(join(outDir!, "next.js"))).toBe(true);
  });

  it.each([
    ["other-tool", 2, "other"],
    ["@forguncy-react-workspace/cell-project", 1, "other"],
    ["@forguncy-react-workspace/cell-project", 2, "different"],
  ])("preserves shared output for %s v%i and Cell %s", async (generator, schemaVersion, cellId) => {
    const root = scratchProject("shared", [["plain", "App.ts"]]);
    const outDir = join(root, "out");
    mkdirSync(outDir);
    const manifest = JSON.stringify({ generator, schemaVersion, cells: [{ cellId, status: "compiled", artifact: { file: "other.js" } }] });
    writeFileSync(join(outDir, "manifest.json"), manifest);
    writeFileSync(join(outDir, "other.js"), "foreign");
    await expect(buildProject({ root, outDir })).rejects.toThrow(/manifest/);
    expect(readFileSync(join(outDir, "other.js"), "utf8")).toBe("foreign");
    expect(readFileSync(join(outDir, "manifest.json"), "utf8")).toBe(manifest);
    expect(existsSync(join(outDir, "plain.js"))).toBe(false);
  });

  it("removes the previous build's artifact for a Cell the config no longer declares, and keeps foreign files", async () => {
    const root = scratchProject("stale-artifact", [
      ["kept", "cells/kept/src/App.ts"],
      ["dropped", "cells/dropped/src/App.ts"],
    ]);
    const first = await buildProject({ root });
    expect(existsSync(join(first.outDir!, "dropped.js"))).toBe(true);

    // The user's own file in the output directory — cleanup must never sweep it.
    writeFileSync(join(first.outDir!, "user-notes.js"), "// not the build's\n", "utf8");

    // Rewrite the config without `dropped`, the way a removal actually happens.
    const config = await import("node:fs/promises").then(fs => fs.readFile(join(root, "forguncy.config.ts"), "utf8"));
    writeFileSync(join(root, "forguncy.config.ts"), config.replace(/    "dropped": [^\n]+\n/, ""), "utf8");

    const second = await buildProject({ root });

    expect(existsSync(join(second.outDir!, "dropped.js"))).toBe(false);
    expect(existsSync(join(second.outDir!, "kept.js"))).toBe(true);
    expect(existsSync(join(second.outDir!, "user-notes.js"))).toBe(true);
  }, CASE_TIMEOUT_MS);
});

describe("a transport failure reports why it happened", () => {
  it("carries the error message, project-save state and retry guidance into the report and the prose", async () => {
    const root = scratchProject("transport-message", [["plain", "cells/plain/src/App.ts"]]);
    const build = await compileProject({ root, write: false });

    const port: ForguncySyncPort = {
      listFrontendLibraries: async () => {
        throw new Error("socket refused by the designer");
      },
      readCellSource: async () => ({ kind: "blank" }),
      setCells: async () => {},
      getProjectSaveStatus: async () => ({ containsUnsavedChanges: false }),
      saveProject: async () => ({ saved: true }),
      checkProjectErrors: async () => ({ errorCount: 0 }),
      generatePageAsync: async request => ({ pageName: request.pageName, pageUrl: "http://localhost/Forguncy" }),
    };

    const report = await syncProject(build, { port, portDescription: "failing" });
    const failure = report.cells[0]!.transportFailure;

    expect(failure).not.toBeNull();
    // The message is the transport's own explanation — before the fix the report carried the stage
    // and mutation state but never said *why* the call failed.
    expect(failure!.message).toContain("socket refused by the designer");
    expect(failure!.projectSave).toBeTruthy();
    expect(failure!.retryGuidance.length).toBeGreaterThan(0);

    const prose = formatProjectSyncReport(report);
    expect(prose).toContain("socket refused by the designer");
    expect(prose).toContain(failure!.retryGuidance);
  }, CASE_TIMEOUT_MS);
});
