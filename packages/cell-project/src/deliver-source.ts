import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { promisify } from "node:util";

import { verifyPushDestination } from "./deployment-ledger.ts";

const execute = promisify(execFile);

export interface DeliverSourceOptions {
  root: string;
  remote: string;
  branch: string;
  message: string;
  files: readonly string[];
}

/** Publish a snapshot of the named worktree files without checking out or staging over another edit. */
export async function deliverSource({ root, remote, branch, message, files }: DeliverSourceOptions) {
  if (!message.trim() || !files.length) throw new Error("Supply a commit message and at least one --source file.");
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(remote)) throw new Error("Supply a configured Git remote name.");
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) {
    if (process.env[key]) throw new Error(`Run deliver from the project worktree without the Git environment override ${key}.`);
  }
  const paths = [...new Set(files.map(file => process.platform === "win32" ? file.replaceAll("\\", "/") : file))];
  for (const file of paths) {
    if (win32.isAbsolute(file) || /^[a-z]:/i.test(file) || file.split("/").some(part =>
      part === "" || part === "." || part === ".." || part.toLowerCase() === ".git")) {
      throw new Error(`--source needs a repository-relative file path: ${file}`);
    }
  }
  async function git(cwd: string, args: string[], index?: string) {
    return (await execute("git", ["--literal-pathspecs", ...args], {
      cwd, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
      env: index ? { ...process.env, GIT_INDEX_FILE: index } : process.env,
    })).stdout;
  }
  const repo = (await git(root, ["rev-parse", "--show-toplevel"])).trimEnd();
  const ref = "refs/heads/" + branch;
  await git(repo, ["check-ref-format", ref]);
  const { repository } = verifyPushDestination({ root: repo, remote });
  const deliveryRef = "refs/fgc-delivery/" + randomUUID();
  const temp = await mkdtemp(join(tmpdir(), "fgc-deliver-"));
  const index = join(temp, "index");
  const checkout = join(temp, "integration");
  let registered = false;
  try {
    await git(repo, ["fetch", "--no-tags", "--no-write-fetch-head", remote, ref + ":" + deliveryRef]);
    const remoteHead = (await git(repo, ["rev-parse", deliveryRef])).trim();
    const base = (await git(repo, ["merge-base", "HEAD", remoteHead])).trim();
    if (await git(repo, ["ls-files", "--unmerged", "-z", "--", ...paths])) {
      throw new Error("Resolve index conflicts in the selected files before delivery.");
    }
    const sparse = (await git(repo, ["ls-files", "-v", "-z", "--", ...paths])).split("\0");
    if (sparse.some(entry => entry.startsWith("S ") || entry.startsWith("s "))) throw new Error("A selected file is outside the sparse checkout.");
    for (const path of paths) {
      const stat = await lstat(join(repo, path)).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
      });
      if (stat && !stat.isFile() && !stat.isSymbolicLink()) throw new Error(`Select individual files: ${path}`);
    }
    await git(repo, ["read-tree", base], index);
    await git(repo, ["add", "-A", "--", ...paths], index);
    const tree = (await git(repo, ["write-tree"], index)).trim();
    // Use the remote/worktree merge base so selected changes already committed locally travel too.
    const snapshot = (await git(repo, ["commit-tree", tree, "-p", base, "-m", message])).trim();
    const result = await git(repo, ["merge-tree", "--write-tree", remoteHead, snapshot]).catch(() => {
      throw new Error("Cannot merge the selected source with the remote revision. Reconcile the selected files and retry.");
    });
    const merged = result.split(/\r?\n/)[0]!;
    if (!/^[0-9a-f]{40,64}$/.test(merged)) throw new Error("Git did not return a merged tree.");
    const changed = (await git(repo, ["diff", "--no-renames", "--name-only", "-z", remoteHead, merged])).split("\0").filter(Boolean);
    if (changed.some(path => !paths.includes(path))) throw new Error("The merge would change a file outside --source.");
    if (!changed.length) return { commit: remoteHead, changed, remote, branch };

    // Run ordinary commit and push hooks in a disposable checkout of the integrated source.
    await git(repo, ["worktree", "add", "--detach", checkout, remoteHead]);
    registered = true;
    await git(checkout, ["restore", "--staged", "--worktree", "--source=" + merged, "--", ...changed]);
    await git(checkout, ["commit", "-m", message]);
    if ((await git(checkout, ["rev-parse", "HEAD^{tree}"])).trim() !== merged) {
      throw new Error("A commit hook changed the selected source. Review its changes in the authoring worktree before retrying.");
    }
    const commit = (await git(checkout, ["rev-parse", "HEAD"])).trim();
    // Hooks run in the checkout. Resolve relative local URLs against the original repository.
    const destination = verifyPushDestination({ root: checkout, remote }, repo);
    if (destination.repository !== repository) {
      throw new Error("Git destination changed during source delivery.");
    }
    try {
      await git(checkout, ["push", "--no-follow-tags", destination.pushTo, commit + ":" + ref]);
    } catch (cause) {
      throw new Error(`Push to ${remote}/${branch} was not confirmed (${commit}). Check branch protection, concurrent updates and access, then retry.\n${(cause as Error).message}`);
    }
    return { commit, changed, remote, branch };
  } finally {
    try {
      if (registered) await git(repo, ["worktree", "remove", "--force", checkout]);
    } finally {
      await git(repo, ["update-ref", "-d", deliveryRef]);
      await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}
