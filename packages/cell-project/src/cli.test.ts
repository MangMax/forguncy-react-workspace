/**
 * The CLI's argument grammar, validated as a user would exercise it.
 *
 * ## What each case pins
 *
 * - **`=` inside a value survives.** `--project=a=b` names the directory `a=b`; splitting on every
 *   `=` used to truncate the value to `a` and then compile the wrong project or none.
 * - **Empty inline values are refused.** `--project=` is not a valid spelling of the default —
 *   it is a mistake, and a silent fall-through to the cwd was how it used to compile the caller's
 *   wrong directory.
 * - **Boolean flags accept only `true`/`false`.** `--restore=0` evaluating to `true` (anything
 *   except the literal string `"false"` was truthy) meant a caller explicitly trying to switch a
 *   destructive overwrite *off* was granted it.
 * - **Each verb refuses the other verbs' options.** `--out` on `sync` used to exit 0 while writing
 *   nothing where the caller asked.
 * - **`--restore`/`--restore-all` reach `plan`'s policy.** They are accepted there and still
 *   conflict-checked against `--overwrite`.
 * - **Validation precedes compilation.** A bad flag fails before the project is compiled, so the
 *   error arrives in milliseconds rather than after a bundler run.
 * - **`--help` and `-h` work after the subcommand**, printing usage without touching the project.
 * - **Importing `cli.ts` does not throw** when `process.argv[1]` is not a resolvable file — the
 *   entry-point guard's `realpath` used to crash the import itself.
 *
 * Evidence label: the shipped command run as a child process, plus one in-process import.
 * `local` evidence only.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { CELL_ARTIFACT_BANNER } from "@forguncy-react-workspace/cell-compiler";
import { planCellSync } from "@forguncy-react-workspace/mcp-sync";
import { afterAll, describe, expect, it } from "vitest";

const run = promisify(execFile);

const HERE = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = join(HERE, "..", "..", "..");
const EXAMPLE_ROOT = join(REPOSITORY_ROOT, "examples", "consumer-project");
const CLI = join(HERE, "cli.ts");

/** A compile-sized budget for the cases that legitimately reach the project. */
const CASE_TIMEOUT_MS = 120_000;

const scratchRoots: string[] = [];

afterAll(() => {
  for (const root of scratchRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A project with one dependency-free Cell, under the example's tree so resolution works. */
function projectRoot(name: string): string {
  mkdirSync(join(EXAMPLE_ROOT, ".fgc"), { recursive: true });
  const root = mkdtempSync(join(EXAMPLE_ROOT, ".fgc", `${name}-`));
  scratchRoots.push(root);

  mkdirSync(join(root, "cells", "plain", "src"), { recursive: true });
  writeFileSync(join(root, "cells", "plain", "src", "App.ts"), "export function App() {\n  return null;\n}\n", "utf8");
  writeFileSync(
    join(root, "forguncy.config.ts"),
    [
      "export default {",
      '  runtime: { forguncyVersion: "12.0.102", projectAlias: "cli-grammar" },',
      "  cells: {",
      '    plain: { entry: "./cells/plain/src/App.ts", target: { pageName: "Page", cell: "A1" } },',
      "  },",
      "};",
      "",
    ].join("\n"),
    "utf8",
  );
  return root;
}

/** The shipped CLI, as a person would run it. */
async function cli(args: readonly string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { cwd, maxBuffer: 32 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failure.code ?? -1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

describe("the CLI's argument grammar", () => {
  it("scaffolds an independent page runtime without overwriting an edited project", async () => {
    const root = projectRoot("page-runtime");
    const target = join(root, "runtime");
    const args = ["init-page-runtime", "--project", target];
    expect((await cli(args, root)).code).toBe(0);
    expect(JSON.parse(readFileSync(join(target, "page-runtime.json"), "utf8")).entries).toEqual({
      list: "./src/List.tsx", navigation: "./src/Navigation.tsx",
    });
    writeFileSync(join(target, "build.mjs"), "// local build");
    expect((await cli(args, root)).code).not.toBe(0);
    expect(readFileSync(join(target, "build.mjs"), "utf8")).toBe("// local build");
  });

  it("installs the three project Skills and preserves locally edited resources", async () => {
    const root = projectRoot("skill-install");
    const args = ["install-skill", "--project", root];
    const skills = join(root, ".agents", "skills");
    expect((await cli(args, root)).code).toBe(0);
    expect((await cli(args, root)).code).toBe(0);
    for (const name of ["using-forguncy-react", "forguncy-frontend-library", "forguncy-react-dependency-selection"]) {
      expect(readFileSync(join(skills, name, "SKILL.md"), "utf8")).toContain(name);
    }
    for (const path of [
      "using-forguncy-react/SKILL.md",
      "using-forguncy-react/references/designer-target-and-baseline.md",
      "using-forguncy-react/references/permissions-and-delivery.md",
      "using-forguncy-react/references/page-load-performance.md",
      "using-forguncy-react/references/runtime-acceptance.md",
      "using-forguncy-react/scripts/compare-cell-code.mjs",
    ]) {
      expect(readFileSync(join(skills, path))).toEqual(readFileSync(join(REPOSITORY_ROOT, "skills", path)));
    }
    const template = "forguncy-frontend-library/assets/monorepo-template/.gitignore";
    expect(readFileSync(join(skills, template))).toEqual(readFileSync(join(REPOSITORY_ROOT, ".agents/skills", template)));
    const policy = join(skills, "forguncy-react-dependency-selection/scripts/select_dependency.mjs");
    writeFileSync(policy, "local edit");
    expect((await cli(args, root)).code).not.toBe(0);
    expect(readFileSync(policy, "utf8")).toBe("local edit");
  }, CASE_TIMEOUT_MS);

  it("compares legacy Cell code with the installed Skill and refuses stale or missing evidence", async () => {
    const root = projectRoot("legacy-cell-evidence");
    expect((await cli(["install-skill", "--project", root], root)).code).toBe(0);
    const script = join(root, ".agents", "skills", "using-forguncy-react", "scripts", "compare-cell-code.mjs");
    const artifact = join(root, "legacy.js");
    const observation = join(root, "readback.json");
    const code = `${CELL_ARTIFACT_BANNER}\nfunction App() { return "new content"; }\n`;
    const digest = createHash("sha256").update(code).digest("hex");
    const pageName = "Evidence Page";
    const plan = planCellSync({
      target: { pageName, cell: "B4" },
      artifact: { code, frontendLibraries: [] },
      decisions: [],
      deployed: { kind: "read", code: "" },
      listings: [],
    });
    if (plan.write.kind !== "assembled") throw new Error("Expected the sync plan to assemble a stamped write.");
    const stamped = plan.write.stampedCode;
    const stamp = stamped.split("\n")[1]!;
    writeFileSync(artifact, code);
    const writeObservation = (candidate: { cell: string; code?: string }) =>
      writeFileSync(observation, JSON.stringify({ pageName, ...candidate }));
    const compare = (path = artifact) => run(process.execPath, [script, path, observation, pageName, "B4"], { cwd: root });

    writeObservation({ cell: "B4", code: stamped });
    expect(JSON.parse((await compare()).stdout)).toEqual({
      pageName, cell: "B4", artifactFileSha256: digest, artifactCodeSha256: digest, designerCodeSha256: digest, matches: true,
    });
    writeFileSync(artifact, stamped);
    writeObservation({ cell: "B4", code });
    expect(JSON.parse((await compare()).stdout)).toMatchObject({
      artifactFileSha256: createHash("sha256").update(stamped).digest("hex"),
      artifactCodeSha256: digest,
      designerCodeSha256: digest,
      matches: true,
    });
    writeFileSync(artifact, code);
    writeObservation({ cell: "B4", code: stamped.replace("new content", "old content") });
    await expect(compare()).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('"matches":false') });
    writeObservation({ cell: "B4", code: stamped.replace(stamp, stamp + " void 0;") });
    await expect(compare()).rejects.toMatchObject({ code: 1 });

    const template = `${CELL_ARTIFACT_BANNER}\nfunction App() { return \`\n${stamp}\n\`; }\n`;
    writeFileSync(artifact, template);
    writeObservation({ cell: "B4", code: template.replace(digest, "0".repeat(64)) });
    await expect(compare()).rejects.toMatchObject({ code: 1 });
    writeFileSync(artifact, code);
    writeObservation({ cell: "B4", code: stamped.replace(stamp, stamp.replace('"v":1', '"v":2')) });
    await expect(compare()).rejects.toMatchObject({ code: 1 });
    writeObservation({ cell: "C4", code });
    await expect(compare()).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("does not match") });
    writeObservation({ cell: "B4" });
    await expect(compare()).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("complete Cell code") });
    writeObservation({ cell: "B4", code });
    await expect(compare(join(root, "no-rebuilt-artifact.js"))).rejects.toMatchObject({ code: 2 });
  }, CASE_TIMEOUT_MS);

  it("initializes a buildable project and preserves existing work on retry", async () => {
    const parent = projectRoot("init");
    const root = join(parent, "new-project");
    expect((await cli(["init", "--project", root], parent)).code).toBe(0);
    expect((await cli(["build"], root)).code).toBe(0);
    const entry = join(root, "App.tsx");
    writeFileSync(entry, "export function App() { return 42; }");
    expect((await cli(["init"], root)).code).toBe(1);
    expect(readFileSync(entry, "utf8")).toContain("return 42");
    rmSync(join(root, "forguncy.config.mjs"));
    expect((await cli(["init"], root)).code).toBe(1);
    expect(readFileSync(entry, "utf8")).toContain("return 42");
  }, CASE_TIMEOUT_MS);

  it("preserves `=` inside a value", async () => {
    const plain = projectRoot("equals-value");
    // `a=b` is a legal directory name; only the first `=` may be eaten as the inline separator.
    const tricky = join(plain, "a=b");
    mkdirSync(tricky, { recursive: true });
    // The value must reach the loader verbatim, so the *nested* directory is the project.
    writeFileSync(
      join(tricky, "forguncy.config.ts"),
      [
        "export default {",
        '  runtime: { forguncyVersion: "12.0.102", projectAlias: "equals" },',
        "  cells: {",
        '    plain: { entry: "./cells/plain/src/App.ts", target: { pageName: "Page", cell: "A1" } },',
        "  },",
        "};",
        "",
      ].join("\n"),
      "utf8",
    );
    mkdirSync(join(tricky, "cells", "plain", "src"), { recursive: true });
    writeFileSync(join(tricky, "cells", "plain", "src", "App.ts"), "export function App() {\n  return null;\n}\n", "utf8");

    const result = await cli(["plan", `--project=${tricky}`], plain);

    // A truncated value (`a`) is not a project root, so a correct parse is the difference between
    // a plan and a config-not-found error.
    expect(result.stderr).not.toContain("config-file-not-found");
    expect(result.stdout).toContain("plain");
  }, CASE_TIMEOUT_MS);

  it("refuses an empty inline value", async () => {
    const root = projectRoot("empty-inline");
    const result = await cli(["build", "--project="], root);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--project needs a non-empty value");
  }, CASE_TIMEOUT_MS);

  it("refuses a boolean flag spelled with anything but true/false", async () => {
    const root = projectRoot("boolean-strict");
    for (const spelling of ["--restore=0", "--restore-all=no", "--json=yes"]) {
      const result = await cli(["sync", "--project", root, "--port", "./none.mjs", spelling], root);
      expect(result.code, spelling).toBe(1);
      expect(result.stderr, spelling).toContain('accepts only "true" or "false"');
    }
  }, CASE_TIMEOUT_MS);

  it("refuses another verb's options rather than ignoring them", async () => {
    const root = projectRoot("cross-command");
    const result = await cli(["build", "--port", "./port.mjs", "--project", root], root);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('"build" does not accept --port');
  }, CASE_TIMEOUT_MS);

  it("threads --restore/--restore-all into plan's overwrite policy, conflict-checked", async () => {
    const root = projectRoot("plan-restore");
    // The conflict with --overwrite is the cheapest observable proof that plan reads the restore
    // flags through the sync policy: before the fix plan never looked at them at all.
    const conflict = await cli(["plan", "--project", root, "--restore", "--overwrite", "force"], root);
    expect(conflict.code).toBe(1);
    expect(conflict.stderr).toContain("--restore/--restore-all cannot be combined with --overwrite");

    // And without a conflict they are accepted: the run proceeds to an actual plan.
    const accepted = await cli(["plan", "--project", root, "--restore"], root);
    expect(accepted.stderr).not.toContain("does not accept --restore");
    expect(accepted.stdout).toContain("plain");
  }, CASE_TIMEOUT_MS);

  it("validates flags before compiling", async () => {
    const root = projectRoot("validation-order");
    const started = Date.now();
    // --overwrite accepts only two values; catching it after a compile would cost the bundler run.
    const result = await cli(["plan", "--project", root, "--overwrite", "bogus"], root);
    const elapsed = Date.now() - started;

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('--overwrite accepts "preserve-designer-edits" or "force"');
    // A real compile of even one trivial Cell takes seconds; the refusal is immediate.
    expect(elapsed).toBeLessThan(20_000);
  }, CASE_TIMEOUT_MS);

  it("prints usage for --help and -h after the subcommand, without compiling", async () => {
    const root = projectRoot("subcommand-help");
    for (const spelling of ["--help", "-h"]) {
      const result = await cli(["build", spelling], root);
      expect(result.code, spelling).toBe(0);
      expect(result.stdout, spelling).toMatch(/fgc-cell build .*\[--out <dir>\]/);
      const sync = result.stdout.split("fgc-cell sync ")[1]?.split("\n\n")[0];
      expect(sync).toContain("--port <module>");
      expect(sync).toContain("[--user-file <UserFile directory>]");
      expect(sync).toContain("[--json]");
      expect(sync).not.toContain("--adopt-existing");
      // A compile would print the project path or artifact lines; usage is all there is.
      expect(result.stdout, spelling).not.toContain("fingerprint");
    }
  }, CASE_TIMEOUT_MS);

  it("can be imported in-process without throwing when argv[1] is not a file", async () => {
    // The entry-point guard resolves `process.argv[1]` through `realpathSync`; under a test
    // runner that value need not be a resolvable file at all, and the import must be a no-op
    // rather than an ENOENT crash.
    const module = await import("./cli.ts");
    expect(typeof module.main).toBe("function");
  });
});
