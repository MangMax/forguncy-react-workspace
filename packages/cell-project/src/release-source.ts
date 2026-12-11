import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

async function git(cwd: string, ...args: string[]) {
  return (await execute("git", args, { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
}

type PackageManager = "npm" | "pnpm";

async function runPackageManager(cwd: string, manager: PackageManager, args: string[]) {
  // Windows distributes these commands as .cmd shims. All arguments here are fixed tokens or
  // validated script names; neither project paths nor remote URLs are interpolated into a shell.
  const windows = process.platform === "win32";
  return (await execute(windows ? "cmd.exe" : manager, windows ? ["/d", "/c", manager, ...args] : args,
    { cwd, windowsHide: true, maxBuffer: 32 * 1024 * 1024 })).stdout.trim();
}

export interface ReleaseSourceOptions {
  root: string;
  remote: string;
  branch: string;
  commit: string;
}

export async function withReleaseSource<T>(options: ReleaseSourceOptions, run: (source: {
  project: string;
  provenance: { remote: string; repository: string; branch: string; branchHead: string; commit: string; projectPath: string; lockfile: string; lockSha256: string; nodeVersion: string; packageManager: PackageManager; packageManagerVersion: string };
  rebuild: (script: string) => Promise<void>;
}) => Promise<T>): Promise<T> {
  const { remote, branch, commit } = options;
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(remote)) throw new Error("Supply a configured Git remote name.");
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit)) throw new Error("Supply a full source commit SHA.");
  const sourceRoot = await realpath(options.root);
  const repositoryRoot = await realpath(await git(sourceRoot, "rev-parse", "--show-toplevel"));
  await git(sourceRoot, "check-ref-format", `refs/heads/${branch}`);
  let url = await git(sourceRoot, "remote", "get-url", remote);
  // Relative local remotes are relative to the source repository rather than to the new checkout.
  if (!isAbsolute(url) && !/^[\w+.-]+:/.test(url) && !/^[^/]+@[^/]+:/.test(url)) url = resolve(repositoryRoot, url);
  const checkout = await mkdtemp(join(tmpdir(), "fgc-release-"));
  try {
    await git(checkout, "init", "--quiet");
    try {
      await git(checkout, "fetch", "--no-tags", "--", url, `refs/heads/${branch}`);
    } catch {
      throw new Error(`Cannot fetch branch ${branch} from configured remote ${remote}.`);
    }
    const branchHead = await git(checkout, "rev-parse", "FETCH_HEAD");
    try {
      await git(checkout, "merge-base", "--is-ancestor", commit, branchHead);
    } catch {
      throw new Error(`Source commit ${commit} is not reachable from ${remote}/${branch}.`);
    }
    await git(checkout, "checkout", "--quiet", "--detach", commit);
    const projectPath = relative(repositoryRoot, sourceRoot);
    const project = await realpath(join(checkout, projectPath));
    const top = await realpath(checkout);
    if (project !== top && !project.startsWith(top + sep)) throw new Error("Project resolved outside the release checkout.");
    let installDir = project;
    let lock: string;
    let manager: PackageManager;
    while (true) {
      const matches = ["pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json"].filter(name => existsSync(join(installDir, name)));
      if (matches.length > 1) throw new Error("Multiple package manager locks in " + relative(top, installDir));
      if (matches[0]) {
        lock = join(installDir, matches[0]);
        manager = matches[0] === "pnpm-lock.yaml" ? "pnpm" : "npm";
        break;
      }
      if (installDir === top) throw new Error("Verified release requires a committed npm or pnpm lockfile.");
      installDir = dirname(installDir);
    }
    const lockSha256 = createHash("sha256").update(await readFile(lock)).digest("hex");
    const packageManagerVersion = await runPackageManager(installDir, manager, ["--version"]);
    await runPackageManager(installDir, manager, manager === "npm" ? ["ci", "--no-audit", "--no-fund"] : ["install", "--frozen-lockfile"]);
    try {
      await git(checkout, "diff", "--quiet", "HEAD", "--");
    } catch {
      throw new Error("Dependency installation modified tracked source in the release checkout.");
    }
    let repository = url;
    if (/^\w+:\/\//.test(url)) {
      const address = new URL(url);
      repository = address.protocol + "//" + address.host + address.pathname;
    }
    return await run({
      project,
      provenance: { remote, repository, branch, branchHead, commit: commit.toLowerCase(), projectPath: projectPath || ".", lockfile: relative(top, lock), lockSha256, nodeVersion: process.version, packageManager: manager, packageManagerVersion },
      async rebuild(script) {
        if (!/^[a-z0-9][a-z0-9:_-]*$/i.test(script)) throw new Error("Invalid package script name.");
        await runPackageManager(project, manager, ["run", script]);
      },
    });
  } finally {
    await rm(checkout, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
