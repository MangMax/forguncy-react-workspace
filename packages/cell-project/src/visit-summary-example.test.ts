import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { buildProject } from "./build.ts";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../../../examples/visit-summary-mobile/", import.meta.url));

it("shows the selected visit from a two-record table and returns its id after switching or a miss", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "fgc-visit-summary-"));
  try {
    const build = await buildProject({ root, outDir });
    expect(build.cells.map(cell => cell.status), JSON.stringify(build.cells)).toEqual(["compiled"]);
    const { stdout } = await run(process.execPath, [join(root, "demo.mjs"), build.manifestPath!], { cwd: root });
    expect(stdout).toContain("shows the second record from the same VisitRecords table and returns its id");
    expect(stdout).toContain("switches on the same compiled entry and keeps selection independent of row order");
    expect(stdout).toContain("shows a missing record without substituting another row and returns the requested id");
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});
