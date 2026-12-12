import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { isExtensionLibraryId } from "@forguncy-react-workspace/core";
import type { ForguncySyncPort, ReadCellSourceResult } from "@forguncy-react-workspace/mcp-sync";
import { designerPathIdentity } from "./designer-path.ts";
import { designerEvidence } from "./designer-evidence.ts";

export type DeploymentTarget = {kind: "cell"; pageName: string; cell: string} | {kind: "library"; libraryId: string};
export interface DeploymentRecord {
  schema: 1;
  target: DeploymentTarget;
  designerProject: string;
  repository: string;
  branch: string;
  commit: string;
  fingerprint: string;
  evidence: "verified-release" | "matched-rebuild";
}
interface LedgerOptions {
  root: string;
  remote: string;
  expectedProject: string;
}
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export function normalizeCommit(value: string) {
  const commit = value.toLowerCase();
  if (!oid.test(commit)) throw new Error("Supply a full source commit SHA.");
  return commit;
}
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
}
export function cellFingerprint(cell: ReadCellSourceResult) {
  return cell.kind === "blank" ? null : sha(stable(cell));
}
function git(root: string, args: string[], input?: string, allowed: readonly number[] = [0]) {
  const result = spawnSync("git", ["-c", "user.name=fgc-cell", "-c", "user.email=fgc-cell@localhost", ...args],
    { cwd: root, input, windowsHide: true, encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status === null || !allowed.includes(result.status)) {
    throw new Error("Deployment ledger git " + args[0] + " failed: " + (result.error?.message ?? result.stderr.trim()).replace(/(https?:\/\/)[^/@\s]+@/gi, "$1"));
  }
  return { output: result.stdout.trim(), status: result.status };
}
export function repositoryIdentity(root: string, remote: string, relativeTo = root) {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(remote)) throw new Error("Invalid Git remote name.");
  return canonicalRepository(relativeTo, git(root, ["remote", "get-url", remote]).output);
}
function canonicalRepository(root: string, url: string) {
  if (/^[\w+.-]+:\/\//.test(url)) {
    const address = new URL(url);
    return address.protocol + "//" + address.host + address.pathname;
  }
  return isAbsolute(url) || /^[^/]+@[^/]+:/.test(url) ? url : resolve(git(root, ["rev-parse", "--show-toplevel"]).output, url);
}
function refs(options: LedgerOptions, target?: DeploymentTarget) {
  const project = designerPathIdentity(options.expectedProject);
  if (!project) throw new Error("An absolute Designer project path is required.");
  const key = sha(project);
  return { lock: "refs/heads/fgc-deployment-locks/" + key,
    receipt: "refs/heads/fgc-deployments/" + key + "/" + sha(stable(target ?? null)) };
}
function tips(options: LedgerOptions, ...refs: string[]) {
  const rows = git(options.root, ["ls-remote", "--refs", "--", options.remote, ...refs]).output;
  return new Map(rows.split(/\r?\n/).filter(Boolean).map(row => {
    const [hash, ref] = row.split("\t");
    if (!oid.test(hash) || !refs.includes(ref)) throw new Error("Unexpected deployment reference.");
    return [ref, hash] as const;
  }));
}
export function isAncestor(root: string, from: string, to: string) {
  if (!oid.test(from) || !oid.test(to)) throw new Error("Full Git commit IDs are required for deployment ancestry.");
  return git(root, ["merge-base", "--is-ancestor", from, to], undefined, [0, 1]).status === 0;
}
async function regular(path: string, directory = false) {
  const stat = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (!stat) return false;
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error("Unexpected installed library path: " + path);
  return true;
}
export async function actualFingerprint(expected: string, target: DeploymentTarget, port: ForguncySyncPort) {
  if (target.kind === "cell") return cellFingerprint(await port.readCellSource({ pageName: target.pageName, cell: target.cell }));
  if (!isExtensionLibraryId(target.libraryId)) throw new Error("Invalid library id.");
  if (!await regular(expected, true)) throw new Error("Library readback requires a local collaboration project.");
  const listings = (await port.listFrontendLibraries({})).filter(row => row.id === target.libraryId);
  const libraries = join(expected, "FrontendLibraries");
  const library = join(libraries, target.libraryId);
  const file = join(library, "library.zip");
  const exists = await regular(libraries, true) && await regular(library, true) && await regular(file);
  if (!exists && !listings.length) return null;
  if (!exists || listings.length !== 1) throw new Error("Library listing and installed ZIP disagree.");
  return sha(await readFile(file));
}
export type InspectTargetOptions = LedgerOptions & { candidate: string; target: DeploymentTarget; port: ForguncySyncPort };
export async function inspectTarget(options: InspectTargetOptions, ownedLock?: string) {
  const { root, remote, target, candidate, expectedProject, port } = options;
  const repository = repositoryIdentity(root, remote);
  if (!oid.test(candidate)) throw new Error("A full candidate commit is required.");
  const ref = refs(options, target);
  const heads = tips(options, ref.receipt, ref.lock);
  const tip = heads.get(ref.receipt);
  let deployed: DeploymentRecord | null = null;
  if (tip) {
    // Fetch the source history through the receipt even after the original topic branch was deleted.
    if (git(root, ["cat-file", "-e", tip], undefined, [0, 1, 128]).status !== 0) {
      git(root, ["fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", remote, ref.receipt]);
    }
    deployed = JSON.parse(git(root, ["show", tip + ":deployment.json"]).output) as DeploymentRecord;
    if (deployed?.schema !== 1 || !oid.test(deployed.commit) || !/^[a-f0-9]{64}$/.test(deployed.fingerprint) ||
        typeof deployed.branch !== "string" || !deployed.branch || deployed.repository !== repository ||
        deployed.designerProject !== designerPathIdentity(expectedProject) || stable(deployed.target) !== stable(target) ||
        !["verified-release","matched-rebuild"].includes(deployed.evidence) || !isAncestor(root, deployed.commit, tip)) {
      throw new Error("Invalid deployment record or repository/Designer mismatch.");
    }
  }
  const before = await designerEvidence(expectedProject, port);
  if (before.block) throw new Error(before.block);
  const actual = await actualFingerprint(expectedProject, target, port);
  const after = await designerEvidence(expectedProject, port);
  if (after.block) throw new Error(after.block);
  const active = heads.get(ref.lock);
  const status = active !== ownedLock ? "busy"
    : !deployed ? actual === null ? "empty" : "unknown"
      : deployed.fingerprint !== actual ? "drift"
        : candidate === deployed.commit ? "current"
          : isAncestor(root, deployed.commit, candidate) ? "ahead"
            : isAncestor(root, candidate, deployed.commit) ? "behind" : "diverged";
  return { target, status, allowed: ["empty","current","ahead"].includes(status), deployed, actual, tip, lock: active, lockRef: ref.lock };
}
type Check = Awaited<ReturnType<typeof inspectTarget>>;
function commitObject(root: string, body: object, parents: string[], message: string) {
  const blob = git(root, ["hash-object", "-w", "--stdin"], JSON.stringify(body) + "\n").output;
  const tree = git(root, ["mktree"], "100644 blob " + blob + "\tdeployment.json\n").output;
  return git(root, ["commit-tree", tree, ...[...new Set(parents)].flatMap(p => ["-p",p]), "-m", message]).output;
}
function swap(options: LedgerOptions, ref: string, previous: string, next: string) {
  git(options.root, ["push", "--no-follow-tags", "--force-with-lease=" + ref + ":" + previous,
    options.remote, next + ":" + ref]);
}
export function verifyPushDestination(options: Pick<LedgerOptions, "root" | "remote">, relativeTo = options.root) {
  const repository = repositoryIdentity(options.root, options.remote, relativeTo);
  const pushUrls = git(options.root, ["remote", "get-url", "--push", "--all", options.remote]).output.split(/\r?\n/);
  if (pushUrls.length !== 1 || canonicalRepository(relativeTo, pushUrls[0]) !== repository) {
    throw new Error("Deployment requires a single matching Git fetch and push destination.");
  }
  // Keep the configured remote for network endpoints (including host:path) and absolute paths.
  const relativeLocal = !isAbsolute(pushUrls[0]) && !/^[^/\\]+:/.test(pushUrls[0]);
  return { repository, pushTo: relativeLocal ? repository : options.remote };
}

export async function withDeploymentLock<T>(options: LedgerOptions, candidateCheckout: string, commit: string, run: (lock: string) => Promise<T>) {
  verifyPushDestination(options);
  // The invoking repo can lack an exact remote commit that the clean build checkout just fetched.
  if (git(options.root, ["cat-file", "-e", commit], undefined, [0, 1, 128]).status !== 0) {
    const top = git(candidateCheckout, ["rev-parse", "--show-toplevel"]).output;
    git(options.root, ["fetch", "--no-tags", "--no-write-fetch-head", top, commit]);
  }
  const lockRef = refs(options).lock;
  const lock = commitObject(options.root, { candidate: commit, nonce: randomUUID(), started: new Date().toISOString() }, [commit], "Reserve Designer release");
  swap(options, lockRef, "", lock);
  try { return await run(lock); }
  finally { swap(options, lockRef, lock, ""); }
}
export function recordDeployment(options: LedgerOptions, check: Check, record: DeploymentRecord) {
  if (check.deployed?.fingerprint === record.fingerprint) return check.deployed;
  const ref = refs(options, record.target);
  if (tips(options, ref.lock).get(ref.lock) !== check.lock || !check.lock) throw new Error("Deployment lease lost before recording.");
  const tip = commitObject(options.root, record, [...(check.tip ? [check.tip] : []),record.commit], "Record verified Designer deployment");
  swap(options, ref.receipt, check.tip ?? "", tip);
  return record;
}
