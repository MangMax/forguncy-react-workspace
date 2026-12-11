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
    const writePort = (currentFilePath: string) => writeFile(join(root, "port.mjs"), `
      let target = { kind: "blank" }, dirty = false;
      export const port = {
        listFrontendLibraries: async () => [],
        readCellSource: async () => target,
        getProjectSaveStatus: async () => ({ containsUnsavedChanges: dirty, currentFilePath: ${JSON.stringify(currentFilePath)} }),
        setCells: async ({ cells }) => { dirty = true; target = { kind: "react-cell", ...cells[0].cellTypeProps, bindingProps: {} }; },
        saveProject: async () => { dirty = false; return { saved: true }; },
        checkProjectErrors: async () => ({ errorCount: 0 }),
        generatePageAsync: async () => ({ pageName: "Business", pageUrl: "http://localhost/Business" })
      };
    `);
    const cli = () => spawnSync(process.execPath, [fileURLToPath(new URL("./cli.ts", import.meta.url)), ...args],
      { cwd: root, encoding: "utf8" });
    await writePort(join(root, "Other.fgcp"));
    const failed = cli();
    expect(failed.status, failed.stderr).toBe(1);
    const commit = git(remote, "rev-parse", "main");
    expect(JSON.parse(failed.stdout)).toMatchObject({ delivery: { commit }, verified: false });
    await writePort(target);
    const success = cli();
    expect(success.status, success.stderr + success.stdout).toBe(0);
    expect(JSON.parse(success.stdout)).toMatchObject({ delivery: { commit, changed: [] }, source: { commit },
      verified: true, cells: [{ verified: true }] });
  }), 90_000);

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
