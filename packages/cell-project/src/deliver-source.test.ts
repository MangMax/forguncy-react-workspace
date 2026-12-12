import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { deliverSource } from "./deliver-source.ts";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function fixture(run: (root: string, remote: string, peer: string) => Promise<void>) {
  const temp = await mkdtemp(join(tmpdir(), "fgc-deliver-test-"));
  const root = join(temp, "work tree");
  const remote = join(temp, "bare.git");
  const peer = join(temp, "collaborator");
  try {
    git(temp, "init", "--bare", "-b", "main", remote);
    git(temp, "clone", remote, root);
    git(root, "config", "user.name", "Fixture");
    git(root, "config", "user.email", "fixture@example.invalid");
    git(root, "config", "commit.gpgsign", "false");
    await mkdir(join(root, "cell"));
    for (const file of ["cell/App.ts", "delete.ts", "unrelated.ts"]) await writeFile(join(root, file), "initial\n");
    await writeFile(join(root, ".gitignore"), ".env\n");
    git(root, "add", ".");
    git(root, "commit", "-m", "Initial");
    git(root, "push", "origin", "main");
    git(temp, "clone", remote, peer);
    git(peer, "config", "user.name", "Fixture");
    git(peer, "config", "user.email", "fixture@example.invalid");
    git(peer, "config", "commit.gpgsign", "false");
    await run(root, remote, peer);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const options = { remote: "origin", branch: "main", message: "Deliver mobile Cell" };

it("keeps a relative remote anchored to the author repository during the disposable checkout", () =>
  fixture(async (root, remote) => {
    git(root, "remote", "set-url", "origin", "../bare.git");
    await writeFile(join(root, "cell/App.ts"), "relative delivery");
    const result = await deliverSource({ ...options, root, files: ["cell/App.ts"] });
    expect(git(remote, "rev-parse", "main")).toBe(result.commit);
    expect(git(remote, "show", "main:cell/App.ts")).toBe("relative delivery");
    expect(git(root, "remote", "get-url", "origin")).toBe("../bare.git");
  }), 30_000);

it("refuses divergent or multiple push destinations before writing either branch", () =>
  fixture(async (root, remote, peer) => {
    const other = join(peer, "other.git");
    git(peer, "clone", "--bare", remote, other);
    const before = git(remote, "show-ref");
    await writeFile(join(root, "cell/App.ts"), "pending");
    git(root, "remote", "set-url", "--push", "origin", other);
    for (const multiple of [false, true]) {
      if (multiple) git(root, "remote", "set-url", "--add", "--push", "origin", remote);
      await expect(deliverSource({ ...options, root, files: ["cell/App.ts"] })).rejects.toThrow(/destination/);
      expect(git(remote, "show-ref")).toBe(before);
      expect(git(other, "show-ref")).toBe(before);
    }
  }), 30_000);

it("pushes only named committed and uncommitted file contents onto the latest remote tree; retries reuse the commit", () =>
  fixture(async (root, remote, peer) => {
    git(root, "switch", "-c", "author");
    await writeFile(join(root, "cell/App.ts"), "new app\n");
    await writeFile(join(root, "local-commit.ts"), "private change");
    git(root, "add", "cell/App.ts", "local-commit.ts");
    git(root, "commit", "-m", "Local work including unrelated change");
    await writeFile(join(root, "unrelated.ts"), "someone else's staged content");
    git(root, "add", "unrelated.ts");
    await rm(join(root, "delete.ts"));
    await writeFile(join(root, "cell/新 文件.ts"), "new field");
    await writeFile(join(peer, "remote.ts"), "landed concurrently");
    git(peer, "add", "remote.ts");
    git(peer, "commit", "-m", "Independent remote change");
    git(peer, "push", "origin", "main");
    const head = git(root, "rev-parse", "HEAD");
    const staged = git(root, "diff", "--cached", "--binary");
    const input = { ...options, root: join(root, "cell"), files: ["cell/App.ts", "delete.ts", "cell/新 文件.ts"] };
    const first = await deliverSource(input);
    expect(first.changed.sort()).toEqual([...input.files].sort());
    expect(git(remote, "rev-parse", "main")).toBe(first.commit);
    expect(git(remote, "show", "main:cell/App.ts")).toBe("new app");
    expect(git(remote, "ls-tree", "--name-only", "main", "delete.ts", "local-commit.ts")).toBe("");
    expect(git(remote, "show", "main:unrelated.ts")).toBe("initial");
    expect(git(remote, "show", "main:remote.ts")).toBe("landed concurrently");
    expect(git(remote, "show", "main:cell/新 文件.ts")).toBe("new field");
    expect(await deliverSource(input)).toEqual({ ...first, changed: [] });
    expect(git(root, "diff", "--cached", "--binary")).toBe(staged);
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
  }), 60_000);

it("rejects conflicts, directory scope, path traversal, ignored files and hook-rejected pushes without touching the remote", () =>
  fixture(async (root, remote, peer) => {
    await writeFile(join(peer, "cell/App.ts"), "another user's change\n");
    git(peer, "commit", "-am", "Edit app");
    git(peer, "push", "origin", "main");
    const before = git(remote, "rev-parse", "main");
    await writeFile(join(root, "cell/App.ts"), "conflicting local change\n");
    await writeFile(join(root, ".env"), "ignored value");
    for (const file of ["cell/App.ts", "cell", "../bare.git", ".env"]) {
      await expect(deliverSource({ ...options, root, files: [file] })).rejects.toThrow();
    }
    await writeFile(join(remote, "hooks/pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await writeFile(join(root, "new.ts"), "new");
    await expect(deliverSource({ ...options, root, files: ["new.ts"] })).rejects.toThrow(/Push.*not confirmed/);
    expect(git(remote, "rev-parse", "main")).toBe(before);
    expect(await readFile(join(root, "cell/App.ts"), "utf8")).toBe("conflicting local change\n");
  }), 60_000);

it("delivers through the CLI, reports a pushed commit on Designer failure and verifies it on retry", () =>
  fixture(async (root, remote) => {
    const target = join(root, "Business.fgcp");
    await writeFile(join(root, "package.json"), '{"name":"delivery-fixture","version":"1.0.0","private":true}');
    await writeFile(join(root, "package-lock.json"), '{"name":"delivery-fixture","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"delivery-fixture","version":"1.0.0"}}}');
    await writeFile(join(root, "forguncy.config.mjs"), 'export default {cells:{app:{entry:"./cell/App.ts",target:{pageName:"Business",cell:"A1"}}}};');
    await writeFile(join(root, "cell/App.ts"), "export function App() { return null; }\n");
    const selections = ["cell/App.ts", "package.json", "package-lock.json", "forguncy.config.mjs"];
    const args = ["deliver", "--branch", "main", "--message", "Ship app", "--project", root,
      "--expected-project", target, "--port", "./port.mjs", ...selections.flatMap(file => ["--source", file])];
    const before = git(remote, "rev-parse", "main");
    const writePort = (currentFilePath: string, failAfterPush = false) => writeFile(join(root, "port.mjs"), `
      import { existsSync, readFileSync, writeFileSync } from "node:fs";
      import { execFileSync } from "node:child_process";
      const installed = ${JSON.stringify(join(root, "installed.json"))};
      let target = existsSync(installed) ? JSON.parse(readFileSync(installed, "utf8")) : { kind: "blank" }, dirty = false;
      export const port = {
        listFrontendLibraries: async () => [],
        readCellSource: async () => target,
        getProjectSaveStatus: async () => ({ containsUnsavedChanges: dirty, currentFilePath:
          ${failAfterPush} && execFileSync("git", ["rev-parse", "main"], { cwd: ${JSON.stringify(remote)}, encoding:"utf8" }).trim() !== ${JSON.stringify(before)}
            ? "Other.fgcp" : ${JSON.stringify(currentFilePath)} }),
        setCells: async ({ cells }) => { dirty = true; target = { kind: "react-cell", ...cells[0].cellTypeProps, bindingProps: {} }; writeFileSync(installed, JSON.stringify(target)); },
        saveProject: async () => { dirty = false; return { saved: true }; },
        checkProjectErrors: async () => ({ errorCount: 0 }),
        generatePageAsync: async () => ({ pageName: "Business", pageUrl: "http://localhost/Business" })
      };
    `);
    const cli = (argv = args) => spawnSync(process.execPath, [fileURLToPath(new URL("./cli.ts", import.meta.url)), ...argv],
      { cwd: root, encoding: "utf8" });
    await writePort(join(root, "Other.fgcp"));
    expect(cli().status).toBe(1);
    expect(git(remote, "rev-parse", "main")).toBe(before);
    await writePort(target, true);
    const failed = cli();
    expect(failed.status, failed.stderr).toBe(1);
    const commit = git(remote, "rev-parse", "main");
    expect(JSON.parse(failed.stdout)).toMatchObject({ delivery: { commit }, verified: false });
    await writePort(target);
    const success = cli();
    expect(success.status, success.stderr + success.stdout).toBe(0);
    expect(JSON.parse(success.stdout)).toMatchObject({ delivery: { commit, changed: [] }, source: { commit },
      verified: true, cells: [{ verified: true }] });
    git(root, "fetch", "origin");
    git(root, "branch", "also-contains-release", commit);
    const inspectArgs = ["inspect-deployment", "--project", root, "--expected-project", target, "--port", "./port.mjs", "--json"];
    const observed = cli(inspectArgs);
    expect(observed.status, observed.stderr).toBe(1);
    const inspection = JSON.parse(observed.stdout);
    expect(inspection).toMatchObject({ allowed: false, candidate: before, targets: [{ status: "behind", deployed: { branch: "main", commit },
      observedContainingRefs: expect.arrayContaining(["refs/heads/also-contains-release", "refs/remotes/origin/main"]) }] });
    expect(inspection.targets[0].observedContainingRefs).not.toEqual(expect.arrayContaining([expect.stringContaining("/fgc-deployments/")]));
    const newer = cli([...inspectArgs, "--commit", commit]);
    expect(newer.status, newer.stderr + newer.stdout).toBe(0);
    expect(JSON.parse(newer.stdout).targets[0].status).toBe("current");
    const held = cli();
    expect(held.status, held.stderr).toBe(1);
    expect(JSON.parse(held.stdout)).toMatchObject({ verified: false, inspection: { targets: [{ status: "behind" }] } });
    expect(git(remote, "rev-parse", "main")).toBe(commit);
  }), 90_000);

it("inspects an installed undeclared library without writing to the Designer or inferring a source branch", () =>
  fixture(async (root, remote) => {
    const library = "legacy-library";
    const folder = join(root, "FrontendLibraries", library);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "library.zip"), "legacy installation bytes");
    await writeFile(join(root, "port.mjs"), `
      const unexpected = () => { throw new Error("Inspect called an unexpected port method"); };
      export const port = {
        readCellSource: unexpected, setCells: unexpected, saveProject: unexpected, checkProjectErrors: unexpected, generatePageAsync: unexpected,
        listFrontendLibraries: async () => [{ id: ${JSON.stringify(library)} }],
        getProjectSaveStatus: async () => ({ containsUnsavedChanges: false, currentFilePath: ${JSON.stringify(root)} })
      };
    `);
    const originalRefs = git(remote, "show-ref");
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("./cli.ts", import.meta.url)), "inspect-deployment",
      "--project", root, "--expected-project", root, "--port", "./port.mjs", "--library", library, "--json"], { cwd: root, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ allowed: false, targets: [{
      target: { kind: "library", libraryId: library }, status: "unknown", actual: expect.stringMatching(/^[a-f0-9]{64}$/),
      deployed: null, observedContainingRefs: null,
    }] });
    expect(git(remote, "show-ref")).toBe(originalRefs);
  }), 30_000);

it("retries on top of another writer that lands between integration and push", () =>
  fixture(async (root, remote, peer) => {
    await writeFile(join(peer, "peer.ts"), "concurrent commit");
    git(peer, "add", "peer.ts");
    git(peer, "commit", "-m", "Concurrent writer");
    const peerCommit = git(peer, "rev-parse", "HEAD");
    git(peer, "push", "origin", "HEAD:refs/heads/fixture-peer");
    // Advance the branch from the server immediately before our first push reaches it.
    const repoPath = remote.replaceAll("\\", "/").replaceAll("'", "'\\''");
    await writeFile(join(root, ".git/hooks/pre-push"),
      `#!/bin/sh\ngit --git-dir='${repoPath}' update-ref refs/heads/main ${peerCommit}\n`, { mode: 0o755 });
    await writeFile(join(root, "our.ts"), "selected");
    const input = { ...options, root, files: ["our.ts"] };
    await expect(deliverSource(input)).rejects.toThrow(/not confirmed/);
    expect(git(remote, "rev-parse", "main")).toBe(peerCommit);
    await rm(join(root, ".git/hooks/pre-push"));
    const retry = await deliverSource(input);
    expect(git(remote, "rev-parse", retry.commit + "^")).toBe(peerCommit);
    expect(git(remote, "show", "main:our.ts")).toBe("selected");
  }), 60_000);
