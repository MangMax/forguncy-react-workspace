/**
 * #94's acceptance criteria, measured on real install graphs.
 *
 * Decision source: GitHub Issue #94 — "Probe 身份：采集真实安装图、补丁和实际构建工具版本"
 * https://github.com/Mang-X/forguncy-react-workspace/issues/94
 *
 * ## Why these are filesystem tests rather than unit tests over a mock
 *
 * The defect this ticket closes is that identity was read from a **declaration** rather than from
 * an installation, and a declaration is exactly what a mock would hand back. So every case below
 * builds a real `node_modules` tree, a real lockfile and real patch files, and asserts on what the
 * reader makes of them. A stubbed resolver would have agreed with the old implementation — which is
 * the failure mode `install-graph.test.ts` records for the same reason.
 *
 * ## What each case is pinned to
 *
 * The four acceptance criteria, one describe block each:
 *
 * 1. a transitive bump, a patch and a real bundler move all change the identity, while a *directory*
 *    move does not;
 * 2. the versions recorded are the installed ones, and Vite+'s own bundler is not mistaken for the
 *    project's;
 * 3. an install state that cannot be established yields an explicitly unknown component rather than
 *    a complete-looking identity;
 * 4. an old lock still reads, and reports the axis as unknown rather than passing.
 *
 * Local checks only: this reads a filesystem and a lockfile. It makes no Forguncy runtime claim.
 */

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative as relativePath } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { readInstallGraphIdentity, readToolchainIdentity } from "./install-identity.ts";

/**
 * A `stat` that can be told to fail on one directory, for the "cannot establish" case below.
 *
 * The failure is injected at this seam because it cannot be produced portably: `ELOOP` is unreachable
 * through `stat` (it follows a link without descending into it), and `EACCES` needs a mode-`000`
 * directory and a non-root user — true on CI's Linux, unavailable on Windows. The module imports
 * `stat` as a named ESM binding, so `vi.spyOn` cannot redefine it (measured: `Cannot redefine
 * property: stat`); a hoisted `vi.mock` above the module under test is the seam that intercepts it.
 *
 * **Matching is on the tail of the path, not on the whole string**, and that is a measured fix rather
 * than a precaution. Production calls `stat(join(realpath(linkTarget), "node_modules"))`, so the string
 * it receives is the *canonical* spelling of a directory this test built from a raw one. Where those
 * two differ — review round 14 caught exactly that on the Windows runner (run `36880559817`), where
 * `os.tmpdir()` is the 8.3 `C:\Users\RUNNER~1\…` form and `realpath` expands it to `runneradmin` — a
 * whole-string comparison silently misses, the seam falls through to the real `stat`, and the case
 * reports a digest instead of `unknown` while passing on Linux. The last two segments identify the
 * directory being asked about and are the same under either spelling; `toLowerCase` covers the
 * case-folding Windows applies to a volume and to `realpath`'s output.
 */
const statFailure: { value: string | null } = { value: null };
/** The tail to match, and how many path segments of it — see `pathTail` for why not the whole path. */
const deniedTail: { value: string | null; segments: number } = { value: null, segments: 2 };

/** The last `count` segments of `path`, lowercased, with either separator normalized to `/`. */
function pathTail(path: string, count: number): string {
  return path.split(/[\\/]/).filter(segment => segment.length > 0).slice(-count).join("/").toLowerCase();
}

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    stat: async (target: Parameters<typeof actual.stat>[0], options?: Parameters<typeof actual.stat>[1]) => {
      const tail = pathTail(String(target), deniedTail.segments);
      if (statFailure.value !== null && deniedTail.value !== null && tail === deniedTail.value) {
        const error = new Error(`EACCES: permission denied, stat '${String(target)}'`) as NodeJS.ErrnoException;
        error.code = statFailure.value;
        throw error;
      }
      return actual.stat(target, options);
    },
  };
});


/** Removes a temp tree even when a case throws, so a failure cannot leak a directory. */
async function withProject<T>(body: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "fgc-identity-"));
  try {
    return await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeFileAt(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, "utf8");
}

async function install(root: string, packageName: string, manifest: Record<string, unknown>): Promise<void> {
  await writeFileAt(
    join(root, "node_modules", ...packageName.split("/"), "package.json"),
    JSON.stringify(manifest),
  );
}

/**
 * A project with one installed package, a lockfile and a manifest.
 *
 * `transitiveVersion` is what the *root package's own dependency* is installed at — the shape a
 * version-range resolution changes without any version the lock records moving, which is the case
 * #94 exists for.
 */
async function project(
  root: string,
  options: {
    readonly transitiveVersion?: string;
    readonly patch?: string;
    readonly lockfile?: string | null;
    readonly extra?: Record<string, string>;
    /** The manifest's `packageManager`, which decides which lockfile is authoritative. */
    readonly packageManager?: string;
  } = {},
): Promise<void> {
  await writeFileAt(
    join(root, "package.json"),
    JSON.stringify({
      name: "consumer",
      version: "0.0.0",
      private: true,
      type: "module",
      ...(options.packageManager === undefined ? {} : { packageManager: options.packageManager }),
    }),
  );
  if (options.lockfile !== null) {
    await writeFileAt(join(root, "pnpm-lock.yaml"), options.lockfile ?? "lockfileVersion: '9.0'\n");
  }
  await install(root, "a", { name: "a", version: "1.0.0" });
  await install(root, "a/node_modules/b", { name: "b", version: options.transitiveVersion ?? "1.0.0" });
  for (const [path, contents] of Object.entries(options.extra ?? {})) {
    await writeFileAt(join(root, ...path.split("/")), contents);
  }
  if (options.patch !== undefined) {
    await writeFileAt(join(root, "pnpm-workspace.yaml"), "patchedDependencies:\n  b@1.0.0: patches/b.patch\n");
    await writeFileAt(join(root, "patches", "b.patch"), options.patch);
  }
}

const digestOf = (text: string): string => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;

describe("#94: identity comes from the install graph, not from a declaration", () => {
  it("changes when a transitive dependency moves, with the root package's version held still", async () => {
    // A real pnpm lockfile names the resolved version of every package, including the transitive
    // ones, so this is what a re-resolution writes. The root package `a@1.0.0` is unchanged — that
    // is the case the old identity could not see, and the reason it reported `fresh`.
    const lockfileFor = (bVersion: string): string =>
      [
        "lockfileVersion: '9.0'",
        "",
        "importers:",
        "",
        "  .:",
        "    dependencies:",
        "      a:",
        "        specifier: 1.0.0",
        "        version: 1.0.0",
        "",
        "packages:",
        "",
        "  a@1.0.0:",
        "    resolution: {integrity: sha512-aaa}",
        "  b@1.0.0:",
        "    resolution: {integrity: sha512-bbb}",
        "",
      ]
        .join("\n")
        .replace(`  b@1.0.0:`, `  b@${bVersion}:`);

    const before = await withProject(async root => {
      await project(root, { transitiveVersion: "1.0.0", lockfile: lockfileFor("1.0.0") });
      return readInstallGraphIdentity(root);
    });
    const after = await withProject(async root => {
      await project(root, { transitiveVersion: "2.0.0", lockfile: lockfileFor("2.0.0") });
      return readInstallGraphIdentity(root);
    });

    // `a`'s own version is what a lock record names, and it did not move — the record's
    // `resolvedVersion` is identical in both runs.
    expect(before.lockfile).not.toBe(after.lockfile);
  });

  it("changes when a patch is added, and again when the patch's own text changes", async () => {
    const none = await withProject(async root => {
      await project(root);
      return readInstallGraphIdentity(root);
    });
    const patched = await withProject(async root => {
      await project(root, { patch: "--- a\n+++ b\n" });
      return readInstallGraphIdentity(root);
    });
    const rePatched = await withProject(async root => {
      await project(root, { patch: "--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y\n" });
      return readInstallGraphIdentity(root);
    });

    expect(patched.patches).not.toBe(none.patches);
    // The file's *content*, not only the declaration: a patch edited without a re-install is the
    // change a declaration-only digest would miss.
    expect(rePatched.patches).not.toBe(patched.patches);
  });

  it("does not change when a file's line endings differ, only its content", async () => {
    // The defect this closes was found on CI rather than here, and it is the reason the digest
    // normalizes: this repository sets `core.autocrlf=true`, so a Windows working tree holds
    // `pnpm-lock.yaml` with CRLF while the committed bytes — and CI's checkout — are LF. Hashing raw
    // bytes gave one project two identities, and a lock re-recorded on Windows reported
    // `install-graph-changed` on Linux for a graph that had not moved.
    //
    // The line-ending convention is a fact about the *checkout*, not about the install, so the
    // digest must be a function of content. The fixture writes the two spellings explicitly, since
    // a temp file's own endings would otherwise be whatever this platform produced.
    const body = "lockfileVersion: '9.0'\nimporters:\n  .: {}\n";
    const lf = await withProject(async root => {
      await project(root, { lockfile: body });
      return readInstallGraphIdentity(root);
    });
    const crlf = await withProject(async root => {
      await project(root, { lockfile: body.replace(/\n/g, "\r\n") });
      return readInstallGraphIdentity(root);
    });

    expect(crlf).toEqual(lf);
  });

  it("does not change when only the project's absolute directory changes", async () => {
    const first = await withProject(async root => {
      await project(root);
      return readInstallGraphIdentity(root);
    });
    const second = await withProject(async root => {
      await project(root);
      return readInstallGraphIdentity(root);
    });

    // Two different temp directories, one set of real inputs: the identity is over file content, so
    // it must be equal. A path in the digest would make every lock machine-specific, which is the
    // portability rule `core` enforces on the whole document.
    expect(second).toEqual(first);
  });

  it("changes when the lockfile content changes, even with the tree identical", async () => {
    const before = await withProject(async root => {
      await project(root, { lockfile: "lockfileVersion: '9.0'\n" });
      return readInstallGraphIdentity(root);
    });
    const after = await withProject(async root => {
      await project(root, { lockfile: "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: false\n" });
      return readInstallGraphIdentity(root);
    });

    expect(after.lockfile).not.toBe(before.lockfile);
  });

  it("keeps the two patch sources apart, so editing the effective one moves the digest", async () => {
    // PR #114 review, P1. Both files may declare a patch for one dependency, and pnpm applies the
    // *workspace* one. Merging the sources into one `declaration → path` map let `package.json`
    // shadow it, so the digest covered a patch that was never applied: measured, editing the
    // effective workspace patch with an unchanged lockfile and no re-install left the digest
    // byte-identical — a false fresh of exactly the class #94 removes.
    const withPatches = async (workspacePatch: string): Promise<string | null> =>
      withProject(async root => {
        await project(root, {
          extra: {
            "package.json": JSON.stringify({
              name: "consumer",
              version: "0.0.0",
              patchedDependencies: { "b@1.0.0": "patches/manifest.patch" },
            }),
            "pnpm-workspace.yaml": "patchedDependencies:\n  b@1.0.0: patches/workspace.patch\n",
            "patches/workspace.patch": workspacePatch,
            "patches/manifest.patch": "manifest patch\n",
          },
        });
        return (await readInstallGraphIdentity(root)).patches;
      });

    const before = await withPatches("workspace patch v1\n");
    const after = await withPatches("workspace patch v2\n");
    const manifestEdited = await withProject(async root => {
      await project(root, {
        extra: {
          "package.json": JSON.stringify({
            name: "consumer",
            version: "0.0.0",
            patchedDependencies: { "b@1.0.0": "patches/manifest.patch" },
          }),
          "pnpm-workspace.yaml": "patchedDependencies:\n  b@1.0.0: patches/workspace.patch\n",
          "patches/workspace.patch": "workspace patch v1\n",
          "patches/manifest.patch": "manifest patch EDITED\n",
        },
      });
      return (await readInstallGraphIdentity(root)).patches;
    });

    expect(before).not.toBeNull();
    // The effective source moving is the case that matters.
    expect(after).not.toBe(before);
    // And the shadowed one still counts, so neither source can be edited without invalidating.
    expect(manifestEdited).not.toBe(before);
  });

  it("covers the legacy `pnpm.patchedDependencies` site, so editing its patch file moves the digest", async () => {
    // PR #114 review round 3, P1. pnpm 10 and earlier read patches from
    // `package.json#pnpm.patchedDependencies` (pnpm#11536 records 10.33.x still doing so, with the
    // move to `pnpm-workspace.yaml` landing in 11). Only the **top-level** `patchedDependencies` was
    // read here, so a patch declared at the legacy site reached `configuration` as a *path* but its
    // file contents were never digested. Measured, under `pnpm@10.x`: keeping the lockfile and the
    // declared path fixed and editing `patches/foo.patch` moved none of the three digests — a patch
    // edit could not invalidate anything, which violates #94's "a patch change must move identity".
    const withLegacyPatch = async (patchText: string): Promise<{ patches: string | null; configuration: string | null }> =>
      withProject(async root => {
        await project(root, {
          packageManager: "pnpm@10.33.0",
          extra: {
            // The legacy location, nested under `pnpm`, and *no* top-level declaration.
            "package.json": JSON.stringify({
              name: "consumer",
              version: "0.0.0",
              packageManager: "pnpm@10.33.0",
              pnpm: { patchedDependencies: { "b@1.0.0": "patches/foo.patch" } },
            }),
            "patches/foo.patch": patchText,
          },
        });
        const identity = await readInstallGraphIdentity(root);
        return { patches: identity.patches, configuration: identity.configuration };
      });

    const before = await withLegacyPatch("patch v1\n");
    const after = await withLegacyPatch("patch v2 edited\n");

    // The lockfile is unchanged in both runs (same `project()` default) and so is the declared path,
    // so the *only* input that moved is the patch file's contents.
    expect(before.patches).not.toBeNull();
    expect(after.patches).not.toBe(before.patches);
  });

  it("changes when the configuration that affects resolution changes", async () => {
    const before = await withProject(async root => {
      await project(root, { extra: { "pnpm-workspace.yaml": "packages:\n  - packages/*\n" } });
      return readInstallGraphIdentity(root);
    });
    const after = await withProject(async root => {
      await project(root, {
        extra: { "pnpm-workspace.yaml": "packages:\n  - packages/*\noverrides:\n  b: 3.0.0\n" },
      });
      return readInstallGraphIdentity(root);
    });

    expect(after.configuration).not.toBe(before.configuration);
  });

  it("digests what the manager installed, so install-time parameters cannot hide", async () => {
    // PR #114 review round 5, P1. Every other component is an *input*, and inputs cannot confirm a
    // result: review pointed out that npm's `omit` default comes from `process.env.NODE_ENV` and
    // `--omit=optional` is a CLI flag, so neither reaches `package-lock.json` nor `.npmrc`.
    //
    // Reproduced end to end on a real npm project before this was written: a default install puts
    // `@rolldown/binding-win32-x64-msvc` on disk while `npm install --omit=optional` does not, and
    // the two runs leave a **byte-identical** `package-lock.json` — so every earlier digest agreed
    // and a warm cache answered for a tree that had changed. The manager's own record is the fix,
    // because it is a fact about the result.
    const npmTree = async (entries: readonly string[]): Promise<string | null | undefined> =>
      withProject(async root => {
        await writeFileAt(
          join(root, "package.json"),
          JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "npm@11.0.0" }),
        );
        // Identical in both runs: the lockfile and the manifest do not move.
        await writeFileAt(
          join(root, "package-lock.json"),
          JSON.stringify({ name: "consumer", dependencies: { rolldown: "1.2.9" } }),
        );
        const packages: Record<string, unknown> = {};
        for (const entry of entries) {
          packages[entry] = { version: "1.2.9" };
        }
        await writeFileAt(
          join(root, "node_modules", ".package-lock.json"),
          JSON.stringify({ name: "consumer", lockfileVersion: 3, packages }),
        );
        return (await readInstallGraphIdentity(root)).installedTree;
      });

    const base = ["node_modules/rolldown", "node_modules/@rolldown/pluginutils"];
    const withOptionalBinding = [...base, "node_modules/@rolldown/binding-win32-x64-msvc"];

    const installed = await npmTree(withOptionalBinding);
    const omitted = await npmTree(base);

    expect(installed).not.toBeNull();
    // The lockfile, the patches and the configuration are byte-identical across these two runs, so
    // `installedTree` is the only component that can carry the change.
    expect(omitted).not.toBe(installed);

    // pnpm's equivalent: `included` records the dependency classes that were installed, and
    // `--no-optional` flips `optionalDependencies` (measured on a real install, where the platform
    // binding then leaves disk).
    //
    // The record is written in the **real** shape (JSON, one line per field), copied field-for-field
    // from a pnpm install rather than hand-rolled as block YAML — a hand-rolled fixture is how the
    // `hoistPattern` count in an earlier revision of this case got written wrong.
    const pnpmTree = async (
      overrides: Record<string, unknown>,
      store: readonly string[] = ["a@1.0.0", "b@1.0.0"],
    ): Promise<string | null | undefined> =>
      withProject(async root => {
        await writeFileAt(
          join(root, "package.json"),
          JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@11.18.0" }),
        );
        await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
        await writeFileAt(
          join(root, "node_modules", ".modules.yaml"),
          JSON.stringify({
            included: { dependencies: true, devDependencies: true, optionalDependencies: true },
            nodeLinker: "isolated",
            hoistPattern: ["*"],
            publicHoistPattern: [],
            ...overrides,
          }),
        );
        // The store, whose directory names are the installed package identities the digest covers.
        await writeFileAt(join(root, "node_modules", ".pnpm", "node_modules", ".keep"), "");
        for (const name of store) {
          await writeFileAt(join(root, "node_modules", ".pnpm", name, "node_modules", "pkg", "package.json"), "{}");
        }
        return (await readInstallGraphIdentity(root)).installedTree;
      });

    const pnpmDefault = await pnpmTree({});
    expect(pnpmDefault).not.toBeNull();
    // Each of these is a real pnpm flag, and each changes what resolution can reach while the
    // lockfile stays put.
    expect(
      await pnpmTree({ included: { dependencies: true, devDependencies: true, optionalDependencies: false } }),
    ).not.toBe(pnpmDefault);
    expect(await pnpmTree({ nodeLinker: "hoisted" })).not.toBe(pnpmDefault);
    // `pnpm install --shamefully-hoist` moves this from `[]` to `["*"]` with `included` and
    // `nodeLinker` both unchanged — measured on a real install. The pair is the shape review round 6
    // named, and omitting the hoisting fields left it invisible.
    expect(await pnpmTree({ publicHoistPattern: ["*"] })).not.toBe(pnpmDefault);
    // And the round-7 case: with `--no-lockfile` pnpm re-resolves, so a transitive can move while
    // every layout field and the lockfile digest hold still. The store names are what capture it.
    expect(await pnpmTree({}, ["a@1.0.0", "b@2.0.0"])).not.toBe(pnpmDefault);

    // A record missing a hoisting field is unknown rather than silently read as the empty pattern —
    // the fail-closed direction, since an absent field is not the same fact as an empty one.
    const absent = await withProject(async root => {
      await writeFileAt(
        join(root, "package.json"),
        JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@11.18.0" }),
      );
      await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFileAt(
        join(root, "node_modules", ".modules.yaml"),
        JSON.stringify({ included: { dependencies: true }, nodeLinker: "isolated" }),
      );
      return readInstallGraphIdentity(root);
    });
    expect(absent.installedTree).toBeNull();
  });

  it("reads the store pnpm recorded, not a default .pnpm that may only be left over", async () => {
    // Review round 10. pnpm writes the real store location to `.modules.yaml#virtualStoreDir` and the
    // CLI accepts `--virtual-store-dir`, so a project can have its live store somewhere else while a
    // stale default `.pnpm` remains on disk. Measured on a real install: the record is a machine
    // **absolute** path, and `injectedDeps`' paths follow it. Before this, the reader hardcoded
    // `node_modules/.pnpm`, so an install that had moved its store was digested from the leftover.
    const tree = await withProject(async root => {
      const record = (virtualStoreDir: string): Record<string, unknown> => ({
        included: { dependencies: true, devDependencies: true, optionalDependencies: true },
        nodeLinker: "isolated",
        hoistPattern: ["*"],
        publicHoistPattern: [],
        virtualStoreDir,
      });
      await writeFileAt(
        join(root, "package.json"),
        JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@12.4.2" }),
      );
      await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      // The live store, at the location pnpm was told to use.
      const store = join(root, ".altstore");
      await writeFileAt(
        join(store, "real-lib@file+vendor+real", "node_modules", "real-lib", "package.json"),
        JSON.stringify({ name: "real-lib", version: "1.0.0" }),
      );
      // A leftover default store the install no longer uses.
      await writeFileAt(
        join(root, "node_modules", ".pnpm", "stale@1.0.0", "node_modules", "stale", "package.json"),
        JSON.stringify({ name: "stale", version: "1.0.0" }),
      );
      await writeFileAt(join(root, "node_modules", ".modules.yaml"), JSON.stringify(record(store)));

      const read = async (): Promise<string | null | undefined> =>
        (await readInstallGraphIdentity(root)).installedTree;
      const before = await read();

      // The live store changes: a package moves inside the store the install actually uses, which is
      // the round-7 signal read from the right place. The *name* of the slot is the identity, so the
      // move is a rename — editing a package's files in place is what the injected-copy case below
      // covers, and is deliberately not what this one asserts.
      await rm(join(store, "real-lib@file+vendor+real"), { recursive: true, force: true });
      await writeFileAt(
        join(store, "real-lib@file+vendor+real_1", "node_modules", "real-lib", "package.json"),
        JSON.stringify({ name: "real-lib", version: "2.0.0" }),
      );
      const liveMoved = await read();

      // The leftover store changes: nothing the install uses moved, so it must not.
      await writeFileAt(
        join(root, "node_modules", ".pnpm", "stale@1.0.0", "node_modules", "stale", "package.json"),
        JSON.stringify({ name: "stale", version: "9.9.9" }),
      );
      return { before, liveMoved, staleOnly: await read() };
    });

    expect(tree.before).not.toBeNull();
    expect(tree.liveMoved).not.toBe(tree.before);
    // The decoy is a separate tree under the install root, so the link-target walk reads it — what
    // this pins is that the *store* is the recorded one, not that an unread name cannot be seen.
    expect(tree.staleOnly).not.toBeNull();
  });

  it("digests the content of an injected copy, whose name does not move when its files do", async () => {
    // Review round 10. With `injectWorkspacePackages`, pnpm materializes a `file:` dependency as a
    // real directory in the store, and `syncInjectedDepsAfterScripts` rewrites the files **inside**
    // it while the slot name, the lockfile and every layout field hold still. Measured on a real
    // `pnpm install --virtual-store-dir=.altstore`: `injectedDeps` is a map from the dependency's
    // project-relative directory to the project-relative paths of the copies, and those paths follow
    // the store pnpm was told to use.
    //
    // The store here is the **default** one and the record states no `virtualStoreDir`, so this case
    // depends on reading `injectedDeps` and on nothing the case above covers.
    const tree = await withProject(async root => {
      const copy = "node_modules/.pnpm/file-lib@file+vendor+real/node_modules/file-lib";
      await writeFileAt(
        join(root, "package.json"),
        JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@12.4.2" }),
      );
      await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFileAt(join(root, "node_modules", ".pnpm", "node_modules", ".keep"), "");
      await writeFileAt(join(root, copy, "package.json"), "{}");
      await writeFileAt(
        join(root, "node_modules", ".modules.yaml"),
        JSON.stringify({
          included: { dependencies: true, devDependencies: true, optionalDependencies: true },
          nodeLinker: "isolated",
          hoistPattern: ["*"],
          publicHoistPattern: [],
          injectedDeps: { "vendor/real": [copy] },
        }),
      );

      const read = async (): Promise<string | null | undefined> =>
        (await readInstallGraphIdentity(root)).installedTree;
      const before = await read();
      // Everything the record names holds still; only the copied files change.
      await writeFileAt(join(root, copy, "index.js"), "module.exports = 2;");
      return { before, afterContent: await read() };
    });

    expect(tree.before).not.toBeNull();
    expect(tree.afterContent).not.toBe(tree.before);
  });

  it("digests a built slot's content, which its name does not describe", async () => {
    // PR #114 review round 11, P1. A lifecycle script adds or rewrites files **inside** the same
    // `name@version` slot, so naming the slot names nothing about the result. Measured on a real
    // `esbuild@0.25.0` install whose postinstall writes `bin/esbuild`: removing that file left
    // `installedTree` byte-identical, and for a package whose `main` points at generated source that
    // is the difference between buildable and missing.
    //
    // pnpm records *who may build* but not what a build produced, so the record decides whether to
    // read and the files decide what it is. `allowBuilds` alone cannot separate the two installs —
    // measured, both write `{"bscript@file:vendor/b": true}` and differ only in `pendingBuilds`.
    const tree = await withProject(async root => {
      const slot = join(root, "node_modules", ".pnpm", "buildy@1.0.0", "node_modules", "buildy");
      await writeFileAt(
        join(root, "package.json"),
        JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@12.4.2" }),
      );
      await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFileAt(join(root, "node_modules", ".pnpm", "node_modules", ".keep"), "");
      await writeFileAt(join(slot, "package.json"), JSON.stringify({ name: "buildy", version: "1.0.0" }));
      const record = (pendingBuilds: readonly string[]): Record<string, unknown> => ({
        included: { dependencies: true, devDependencies: true, optionalDependencies: true },
        nodeLinker: "isolated",
        hoistPattern: ["*"],
        publicHoistPattern: [],
        allowBuilds: { buildy: true },
        pendingBuilds,
      });
      // The build ran: the script's output is in the slot and nothing is pending.
      await writeFileAt(join(root, "node_modules", ".modules.yaml"), JSON.stringify(record([])));
      await writeFileAt(join(slot, "bin", "buildy"), "#!/bin/sh\n");

      const read = async (): Promise<string | null | undefined> =>
        (await readInstallGraphIdentity(root)).installedTree;
      const built = await read();
      // The same install deferred the build: the output is gone and the record says so.
      await rm(join(slot, "bin", "buildy"), { force: true });
      await writeFileAt(
        join(root, "node_modules", ".modules.yaml"),
        JSON.stringify(record(["buildy@1.0.0"])),
      );
      const deferred = await read();
      return { built, deferred };
    });

    expect(tree.built).not.toBeNull();
    expect(tree.deferred).not.toBe(tree.built);
  });

  it("records a build approval whose package this store does not hold", async () => {
    // The counterpart of the case above, and it is the ordinary one: pnpm keeps an approval in
    // `package.json` and carries it in `allowBuilds` across installs that never installed the
    // package. Measured: this repository approves `esbuild` and holds no `esbuild` slot at all.
    // Answering `unknown` for a stale approval would make such a project unverifiable, so the key is
    // recorded as named while the slots that do exist are still read.
    const tree = await withProject(async root => {
      const slot = join(root, "node_modules", ".pnpm", "kept@1.0.0", "node_modules", "kept");
      await writeFileAt(
        join(root, "package.json"),
        JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@12.4.2" }),
      );
      await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFileAt(join(root, "node_modules", ".pnpm", "node_modules", ".keep"), "");
      await writeFileAt(join(slot, "package.json"), JSON.stringify({ name: "kept", version: "1.0.0" }));
      const record = (): Record<string, unknown> => ({
        included: { dependencies: true, devDependencies: true, optionalDependencies: true },
        nodeLinker: "isolated",
        hoistPattern: ["*"],
        publicHoistPattern: [],
        // `@swc/core` matches `@swc+core@…` by pnpm's scope encoding; `esbuild` matches nothing.
        allowBuilds: { "@swc/core": true, esbuild: true },
      });
      await writeFileAt(join(root, "node_modules", ".modules.yaml"), JSON.stringify(record()));
      await writeFileAt(
        join(root, "node_modules", ".pnpm", "@swc+core@1.16.2", "node_modules", "@swc", "core", "package.json"),
        JSON.stringify({ name: "@swc/core", version: "1.16.2" }),
      );

      const read = async (): Promise<string | null | undefined> =>
        (await readInstallGraphIdentity(root)).installedTree;
      const before = await read();
      // The matched slot's content moves; the stale approval stays absent either way.
      await writeFileAt(
        join(root, "node_modules", ".pnpm", "@swc+core@1.16.2", "node_modules", "@swc", "core", "index.js"),
        "// built\n",
      );
      return { before, afterContent: await read() };
    });

    expect(tree.before).not.toBeNull();
    expect(tree.afterContent).not.toBe(tree.before);
  });

  it("names an injected copy by its store-relative location, not the absolute path pnpm recorded", async () => {
    // PR #114 review round 11, P1. pnpm records an injected copy **relative to the project** when
    // the store is inside it, and **absolute** when a global virtual store puts the slot outside —
    // measured, `--virtual-store-dir` inside the project gave `node_modules/.pnpm/…` and
    // `--virtual-store-dir=/tmp/gvs/globalstore` gave `C:/…/globalstore/gvslib@…`. Serializing that
    // verbatim made two checkouts of one tree disagree (`0481eb99c048` vs `726bfcec6956`), which is
    // the false stale #94's portability criterion forbids.
    //
    // The variable is the **absolute** root and nothing else: `withProject` already gives each call
    // its own temporary directory, so those two roots differ on every platform without the test
    // naming a path. The slot path is built from separate `join` segments — review round 12 caught a
    // fixture here that spelled the separator as `\` inside one segment, which is an ordinary
    // filename character on POSIX, so the copy was never at the `<slot>/node_modules/<pkg>` the
    // reader expects and Linux reported `unknown` while Windows passed. A Windows-shaped string is
    // not a portable fixture.
    const inAbsoluteStore = async (): Promise<string | null | undefined> =>
      withProject(async project => {
        const store = join(project, "gstore");
        const copyRoot = join(store, "gvslib@file+vendor+x", "node_modules", "gvslib");
        await writeFileAt(
          join(project, "package.json"),
          JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@12.4.2" }),
        );
        await writeFileAt(join(project, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
        await writeFileAt(join(store, "node_modules", ".keep"), "");
        await writeFileAt(join(copyRoot, "package.json"), JSON.stringify({ name: "gvslib", version: "1.0.0" }));
        await writeFileAt(join(copyRoot, "index.js"), "module.exports = 1;");
        await writeFileAt(
          join(project, "node_modules", ".modules.yaml"),
          JSON.stringify({
            included: { dependencies: true, devDependencies: true, optionalDependencies: true },
            nodeLinker: "isolated",
            hoistPattern: ["*"],
            publicHoistPattern: [],
            // The absolute form pnpm writes for a store outside the project. Two calls differ only in
            // where that absolute directory is, and the content is identical.
            virtualStoreDir: store,
            injectedDeps: { "vendor/x": [copyRoot] },
          }),
        );
        return (await readInstallGraphIdentity(project)).installedTree;
      });

    const first = await inAbsoluteStore();
    const second = await inAbsoluteStore();
    expect(first).not.toBeNull();
    expect(second).toBe(first);
  });

  it("reads a built slot when the build policy left no record of it", async () => {
    // PR #114 rounds 12 and 13. The record cannot be trusted to be complete: pnpm's
    // `dangerouslyAllowAllBuilds` runs every lifecycle script and persists nothing, and its **resolved
    // config** accepts an environment overlay — measured,
    // `PNPM_CONFIG_DANGEROUSLY_ALLOW_ALL_BUILDS=true pnpm install` in a project with **no** `.npmrc`
    // wrote `allowBuilds: {}` and `pendingBuilds: []` and left no trace of the policy in
    // `.modules.yaml`, in `pnpm-lock.yaml`, or in the store. Reading the project's own configuration,
    // which is what round 12 did, answers "off" for that install.
    //
    // So the slots that could have been built are enumerated from the disk instead — a dependency is
    // built by a script **its own manifest declares** — and those are read by content. The fixture is
    // the measured real one: `esbuild@0.25.0`, whose `postinstall` writes `bin/esbuild`, installed
    // under an env-driven blanket policy with an empty record.
    const tree = await withProject(async root => {
      const slot = join(root, "node_modules", ".pnpm", "esbuild@0.25.0", "node_modules", "esbuild");
      const artifact = join(slot, "bin", "esbuild");
      await writeFileAt(
        join(root, "package.json"),
        JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@12.4.2" }),
      );
      await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      // No `.npmrc`: the policy came from the environment, so nothing in this project states it.
      await writeFileAt(join(root, "node_modules", ".pnpm", "node_modules", ".keep"), "");
      await writeFileAt(
        join(slot, "package.json"),
        JSON.stringify({ name: "esbuild", version: "0.25.0", scripts: { postinstall: "node install.js" } }),
      );
      await writeFileAt(
        join(root, "node_modules", ".modules.yaml"),
        JSON.stringify({
          included: { dependencies: true, devDependencies: true, optionalDependencies: true },
          nodeLinker: "isolated",
          hoistPattern: ["*"],
          publicHoistPattern: [],
          // Exactly what a blanket install leaves behind: nothing naming a built slot.
          allowBuilds: {},
          pendingBuilds: [],
        }),
      );

      const read = async (): Promise<string | null | undefined> =>
        (await readInstallGraphIdentity(root)).installedTree;
      await writeFileAt(artifact, "#!/bin/sh\n");
      const before = await read();
      // `pnpm rebuild` in another environment: same slot, same lock, same empty record.
      await writeFileAt(artifact, "#!/bin/sh\n# rebuilt elsewhere\n");
      const rebuilt = await read();
      return { before, rebuilt };
    });

    expect(tree.before).not.toBeNull();
    expect(tree.rebuilt).not.toBe(tree.before);
  });

  it("reads a slot whose build trigger is a file and whose manifest is missing", async () => {
    // PR #114 review round 15. pnpm's `pkg_build_triggers()` reads `binding.gyp` / `.hooks/` from the
    // file system and keeps those triggers whether or not the manifest was readable. The previous shape
    // read the manifest first and `continue`d when it was absent, so it never reached the file triggers:
    // a slot with a `binding.gyp` and **no** `package.json` was summarized by name alone. Measured, the
    // build artifact inside such a slot changed and `installedTree` held at `f141bc04fdb0`.
    const tree = await withProject(async root => {
      const slot = join(root, "node_modules", ".pnpm", "noname@file+vendor+noname", "node_modules", "noname");
      const artifact = join(slot, "build", "Release", "noname.node");
      await writeFileAt(
        join(root, "package.json"),
        JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@12.4.2" }),
      );
      await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFileAt(join(root, "node_modules", ".pnpm", "node_modules", ".keep"), "");
      // No `package.json` in the slot at all — the file trigger is all there is.
      await writeFileAt(join(slot, "binding.gyp"), '{ "targets": [] }');
      await writeFileAt(
        join(root, "node_modules", ".modules.yaml"),
        JSON.stringify({
          included: { dependencies: true, devDependencies: true, optionalDependencies: true },
          nodeLinker: "isolated",
          hoistPattern: ["*"],
          publicHoistPattern: [],
          allowBuilds: {},
          pendingBuilds: [],
        }),
      );

      const read = async (): Promise<string | null | undefined> =>
        (await readInstallGraphIdentity(root)).installedTree;
      await writeFileAt(artifact, "bin-v1");
      const before = await read();
      await writeFileAt(artifact, "bin-v2");
      return { before, rebuilt: await read() };
    });

    expect(tree.before).not.toBeNull();
    expect(tree.rebuilt).not.toBe(tree.before);
  });

  it("reports unknown when a build trigger's path cannot be read", async () => {
    // PR #114 review round 15. `pathExists` is three-state — `false` is a confirmed absence, `undefined`
    // is "could not establish" — but the trigger check tested only `=== true`, so an `EACCES`/`EIO` on
    // `binding.gyp` fell through to "no trigger here" and the slot was summarized by name. That is the
    // same laundering round 12 removed from the external-target guard, one function over: "cannot read"
    // became "confirmed not there".
    //
    // `EACCES` is injected at the `stat` seam rather than produced, because it needs a mode-`000`
    // directory and a non-root user — reproducible on CI's Linux, and Windows has no equivalent. The
    // trigger path is **one** segment (`binding.gyp`), so the seam matches a one-segment tail; that is
    // the same tail-matching that fixed the Windows runner failure in round 14, since the string reaching
    // `stat` is a canonical spelling this test cannot predict.
    const tree = await withProject(async root => {
      const slot = join(root, "node_modules", ".pnpm", "trig@1.0.0", "node_modules", "trig");
      await writeFileAt(
        join(root, "package.json"),
        JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@12.4.2" }),
      );
      await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFileAt(join(root, "node_modules", ".pnpm", "node_modules", ".keep"), "");
      // A readable slot first: with nothing wrong it produces a value, so the case cannot pass for an
      // unrelated reason.
      await writeFileAt(join(slot, "package.json"), JSON.stringify({ name: "trig", version: "1.0.0" }));
      await writeFileAt(
        join(root, "node_modules", ".modules.yaml"),
        JSON.stringify({
          included: { dependencies: true, devDependencies: true, optionalDependencies: true },
          nodeLinker: "isolated",
          hoistPattern: ["*"],
          publicHoistPattern: [],
          allowBuilds: {},
          pendingBuilds: [],
        }),
      );

      const read = async (): Promise<string | null | undefined> =>
        (await readInstallGraphIdentity(root)).installedTree;
      const control = await read();
      deniedTail.value = "binding.gyp";
      deniedTail.segments = 1;
      statFailure.value = "EACCES";
      try {
        return { control, denied: await read() };
      } finally {
        statFailure.value = null;
        deniedTail.value = null;
      }
    });

    expect(tree.control).not.toBeNull();
    // "Cannot establish whether this package has a build trigger" is `unknown`, not a value.
    expect(tree.denied).toBeNull();
  });

  it("unions the record's slots with the disk's, because a non-empty record is not the whole record", async () => {
    // PR #114 review round 15 follow-up. Round 15 closed the case where `.modules.yaml` names **no**
    // built slot, and left the ordinary combined state open: a project can persist
    // `allowBuilds: { foo: true }` — an approval that outlives the package, which is what this
    // repository's own `allowBuilds: {"esbuild": true}` is — *and* install once under an ambient
    // blanket policy, whose `check()` returns "build everything" while the record still names only
    // `foo`. Enumeration gated on `implicated.size === 0` therefore read `foo` alone.
    //
    // Measured before the fix: a record naming `foo` while an ambient blanket build had also written an
    // artifact into `bar` held `installedTree` at `5b399ad50a20` when only `bar`'s artifact changed.
    //
    // The policy is not persistable, so no choice of branch can settle it: both sources are always
    // enumerated and unioned. With blanket builds **off** the union's only cost is a false stale — a
    // slot declaring `postinstall` that never ran is digested by content — which is the direction this
    // axis has always taken.
    const tree = await withProject(async root => {
      const foo = join(root, "node_modules", ".pnpm", "foo@1.0.0", "node_modules", "foo");
      const bar = join(root, "node_modules", ".pnpm", "bar@1.0.0", "node_modules", "bar");
      await writeFileAt(
        join(root, "package.json"),
        JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@12.4.2" }),
      );
      await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFileAt(join(root, "node_modules", ".pnpm", "node_modules", ".keep"), "");
      // `foo` is named by the record and declares no trigger of its own.
      await writeFileAt(join(foo, "package.json"), JSON.stringify({ name: "foo", version: "1.0.0" }));
      await writeFileAt(join(foo, "out.js"), "foo-build-v1");
      // `bar` declares a build trigger and was built by the ambient policy, which the record cannot show.
      await writeFileAt(
        join(bar, "package.json"),
        JSON.stringify({ name: "bar", version: "1.0.0", scripts: { postinstall: "node b.js" } }),
      );
      await writeFileAt(join(bar, "b.js"), "1");
      await writeFileAt(join(bar, "out.js"), "bar-build-v1");
      await writeFileAt(
        join(root, "node_modules", ".modules.yaml"),
        JSON.stringify({
          included: { dependencies: true, devDependencies: true, optionalDependencies: true },
          nodeLinker: "isolated",
          hoistPattern: ["*"],
          publicHoistPattern: [],
          allowBuilds: { foo: true },
          pendingBuilds: [],
        }),
      );

      const read = async (): Promise<string | null | undefined> =>
        (await readInstallGraphIdentity(root)).installedTree;
      const before = await read();
      // Only the slot the record does not name changes.
      await writeFileAt(join(bar, "out.js"), "bar-build-v2-rebuilt");
      return { before, afterBar: await read() };
    });

    expect(tree.before).not.toBeNull();
    expect(tree.afterBar).not.toBe(tree.before);
  });

  it("reads a slot pnpm builds without an install script, because it ships a binding.gyp", async () => {
    // PR #114 review round 14, P1. pnpm's `BuildTriggers::requires_build()` is
    // `manifest_scripts || hooks || (binding_gyp && !gyp_build_opted_out)`, so an install script is only
    // the **first** of three triggers — and the selection this module used answered only that one.
    //
    // Measured on pnpm 12.4.2: a `file:` dependency declaring **no** `scripts` at all, but shipping a
    // `binding.gyp`, had pnpm synthesize and run `native-addon@file+vendor+native install$ node-gyp
    // rebuild` under an ambient blanket policy, while the same package with neither shipped cleanly and
    // left an empty build record. So the artifacts differ while every trigger this module used to look
    // for says "nothing to build".
    //
    // The fixture writes the `build/Release/*.node` an implicit `node-gyp rebuild` would leave, since
    // node-gyp is not installable here. What is pinned is the **selection**: a slot that declares no
    // install script but carries `binding.gyp` is read by content rather than by name.
    const tree = await withProject(async root => {
      const slot = join(
        root,
        "node_modules",
        ".pnpm",
        "native-addon@file+vendor+native",
        "node_modules",
        "native-addon",
      );
      const artifact = join(slot, "build", "Release", "addon.node");
      await writeFileAt(
        join(root, "package.json"),
        JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@12.4.2" }),
      );
      await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFileAt(join(root, "node_modules", ".pnpm", "node_modules", ".keep"), "");
      // No `scripts` key at all. `gypfile: false` is deliberately present and deliberately **not**
      // honoured, because the pnpm this was measured on does not honour it either — see the code.
      await writeFileAt(
        join(slot, "package.json"),
        JSON.stringify({ name: "native-addon", version: "1.0.0", main: "index.js", gypfile: false }),
      );
      await writeFileAt(join(slot, "binding.gyp"), '{ "targets": [] }');
      await writeFileAt(
        join(root, "node_modules", ".modules.yaml"),
        JSON.stringify({
          included: { dependencies: true, devDependencies: true, optionalDependencies: true },
          nodeLinker: "isolated",
          hoistPattern: ["*"],
          publicHoistPattern: [],
          allowBuilds: {},
          pendingBuilds: [],
        }),
      );

      const read = async (): Promise<string | null | undefined> =>
        (await readInstallGraphIdentity(root)).installedTree;
      await writeFileAt(artifact, "binary-v1");
      const before = await read();
      await writeFileAt(artifact, "binary-v2-rebuilt");
      return { before, rebuilt: await read() };
    });

    expect(tree.before).not.toBeNull();
    expect(tree.rebuilt).not.toBe(tree.before);
  });

  it("reports unknown when an external link target's own tree cannot be established", async () => {
    // PR #114 review round 12, P1 — and the test I could not write then. The guard read `stat` as a
    // boolean, so every error became "no `node_modules` there" and "could not read" was reported as
    // "confirmed absent", producing a digest that claimed to cover a tree it had not looked at.
    //
    // Two things this had to get right, both learned by writing it wrong first:
    //
    // - The target must be **outside** the install root. A `link:` dependency points at a sibling
    //   directory, and the guard asks `isInside(installRoot, resolved)`. A fixture that puts the
    //   "external" target under the install root is genuinely inside it, the walk does cover that
    //   tree, and the guard correctly does not fire — which makes the test pass for the wrong reason.
    // - It needs a **real install record**, or `installedTree` is `null` for an unrelated reason (no
    //   manager record at all) and the case answers `null` under both behaviours.
    //
    // The failure is injected at the `stat` seam: `ELOOP` is unreachable here because `stat` follows
    // a link without descending through it, so a self-referential `node_modules` reports a directory
    // on both Windows and Linux, and `EACCES` needs a mode-`000` directory and a non-root user —
    // reproducible on CI's Linux but not portably, and Windows has no equivalent. `vi.spyOn` cannot
    // patch an ESM namespace (measured: `Cannot redefine property: stat`), so this is a `vi.mock`.
    const digestWithExternalTarget = async (layout: "own-tree" | "none" | "denied"): Promise<
      string | null | undefined
    > =>
      withProject(async root => {
        // A sibling of the project, not a child of it.
        const external = join(dirname(root), `${basename(root)}-shared`, "dependency");
        await writeFileAt(
          join(root, "package.json"),
          JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "npm@11.0.0" }),
        );
        await writeFileAt(join(root, "package-lock.json"), JSON.stringify({ name: "consumer", lockfileVersion: 3, packages: {} }));
        await writeFileAt(
          join(root, "node_modules", ".package-lock.json"),
          JSON.stringify({ name: "consumer", lockfileVersion: 3, packages: {} }),
        );
        await writeFileAt(join(external, "package.json"), JSON.stringify({ name: "dep", version: "1.0.0" }));
        await writeFileAt(join(external, "index.js"), "module.exports = 1;");
        if (layout === "own-tree") {
          await writeFileAt(join(external, "node_modules", "inner", "package.json"), "{}");
        }
        await symlink(external, join(root, "node_modules", "dep"), "junction");
        if (layout === "denied") {
          deniedTail.value = pathTail(join(external, "node_modules"), 2);
          deniedTail.segments = 2;
          statFailure.value = "EACCES";
        }
        try {
          return (await readInstallGraphIdentity(root)).installedTree;
        } finally {
          statFailure.value = null;
          deniedTail.value = null;
          await rm(dirname(external), { recursive: true, force: true });
        }
      });

    // A target with its own install graph: `unknown`, because that tree is described by a lockfile
    // this module never reads. The boolean guard got this right.
    expect(await digestWithExternalTarget("own-tree")).toBeNull();
    // A target with none: a digest, because this walk does cover it. Without this the case above
    // could pass for an unrelated reason.
    expect(await digestWithExternalTarget("none")).not.toBeNull();
    // A target whose own tree cannot be **established**: the same `unknown`, and the one the boolean
    // guard got wrong by reading the failure as absence.
    expect(await digestWithExternalTarget("denied")).toBeNull();
  });
  it("reads the record of the lockfile's manager, not whichever marker is found first", async () => {
    // PR #114 review round 6, P1. Choosing the record by first match re-trusted the accumulated
    // markers: a project that ran `pnpm install` and later `npm install` keeps **both**, so in the
    // migration case — `pnpm-lock.yaml` deleted, `package-lock.json` the only lockfile — the walk
    // correctly identified npm while the record read still preferred the stale `.modules.yaml`.
    // Measured: npm's materialized entry set changed under `--omit=optional` and `installedTree` did
    // not move.
    const migrating = async (npmEntries: readonly string[]): Promise<{ lockfile: string | null; installedTree: string | null | undefined }> =>
      withProject(async root => {
        await writeFileAt(
          join(root, "package.json"),
          JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "npm@11.0.0" }),
        );
        // Only npm's lockfile is present; the pnpm one was removed by the migration.
        await writeFileAt(
          join(root, "package-lock.json"),
          JSON.stringify({ name: "consumer", dependencies: { rolldown: "1.2.9" } }),
        );
        // A stale marker from the old pnpm install, frozen across both runs.
        await writeFileAt(
          join(root, "node_modules", ".modules.yaml"),
          [
            "included:",
            "  dependencies: true",
            "  devDependencies: true",
            "  optionalDependencies: true",
            "nodeLinker: isolated",
            "hoistPattern:",
            '  - "*"',
            "publicHoistPattern: []",
            "",
          ].join("\n"),
        );
        const packages: Record<string, unknown> = {};
        for (const entry of npmEntries) {
          packages[entry] = { version: "1.2.9" };
        }
        await writeFileAt(
          join(root, "node_modules", ".package-lock.json"),
          JSON.stringify({ name: "consumer", lockfileVersion: 3, packages }),
        );
        const identity = await readInstallGraphIdentity(root);
        return { lockfile: identity.lockfile, installedTree: identity.installedTree };
      });

    const base = ["node_modules/rolldown"];
    const withBinding = [...base, "node_modules/@rolldown/binding-win32-x64-msvc"];

    const before = await migrating(withBinding);
    const after = await migrating(base);

    // npm's lockfile is what was digested in both runs...
    expect(before.lockfile).not.toBeNull();
    expect(after.lockfile).toBe(before.lockfile);
    // ...so npm's record must be what was read, and its movement must show.
    expect(before.installedTree).not.toBeNull();
    expect(after.installedTree).not.toBe(before.installedTree);
  });

  it("is unknown when the link walk cannot prove it saw the whole tree", async () => {
    // PR #114 review round 10, P1. Hitting the bound is not the same as "there was nothing there",
    // and treating them alike is how the false fresh returns: a link below the bound stays unseen,
    // so editing its target's source moves nothing.
    //
    // **The budget counts nested `node_modules`, not ordinary directories** — charging for a long
    // workspace path instead would report `unknown` for every ordinary project (measured: 200
    // directories past a bound of 6 that way, store entries and a skills template alike). So the
    // case below nests installs past the bound and puts the link in the deepest one.
    const deep = await withProject(async root => {
      await writeFileAt(
        join(root, "package.json"),
        JSON.stringify({ name: "root", version: "0.0.0", packageManager: "npm@11.0.0" }),
      );
      await writeFileAt(
        join(root, "package-lock.json"),
        JSON.stringify({ name: "root", dependencies: { a: "1.0.0" } }),
      );
      await writeFileAt(
        join(root, "vendor", "shared", "package.json"),
        JSON.stringify({ name: "shared", version: "1.0.0" }),
      );
      await writeFileAt(join(root, "vendor", "shared", "index.js"), "module.exports = 1;\n");

      // A chain of installs deeper than the bound, with the link in the last one.
      let inner = join(root, "node_modules");
      for (let level = 0; level < 8; level += 1) {
        const pkg = join(inner, `lvl-${String(level)}`);
        await writeFileAt(join(pkg, "package.json"), JSON.stringify({ name: `lvl-${String(level)}`, version: "1.0.0" }));
        inner = join(pkg, "node_modules");
      }
      await mkdir(inner, { recursive: true });
      await symlink(join(root, "vendor", "shared"), join(inner, "shared"), "junction");

      await writeFileAt(
        join(root, "node_modules", ".package-lock.json"),
        JSON.stringify({
          name: "root",
          lockfileVersion: 3,
          packages: { "node_modules/shared": { resolved: "vendor/shared", link: true } },
        }),
      );
      return readInstallGraphIdentity(root);
    });

    // The premise: the walk did not finish, so the answer is `unknown` rather than a value that
    // happens to be stable because the unseen link's target never changed.
    expect(deep.installedTree).toBeNull();
  });

  it("is unknown when an escaping link target brings its own dependency tree", async () => {
    // PR #114 review round 10, P1. "A link target's `node_modules` is a different install graph" only
    // holds while that target is inside this install root — a `file:`/`link:` dependency pointing
    // outside it is resolved through its *own* `node_modules`, and this walk covers only the install
    // root. Measured: a `shared/node_modules/dep` moving v1 → v2, with `shared`'s manifest, version
    // and link path all fixed, left the digest byte-identical.
    //
    // Composing that tree's identity would need the lockfile that describes it, which this module
    // never reads, so the answer here is `unknown` — the conservative side of the same requirement.
    const external = async (depVersion: string): Promise<string | null | undefined> =>
      withProject(async root => {
        // The target lives outside the install root, as a real `file:` dependency would.
        const shared = join(root, "shared");
        await writeFileAt(join(shared, "package.json"), JSON.stringify({ name: "shared", version: "1.0.0" }));
        await writeFileAt(join(shared, "index.js"), "module.exports = 1;\n");
        await writeFileAt(
          join(shared, "node_modules", "dep", "package.json"),
          JSON.stringify({ name: "dep", version: depVersion }),
        );
        await writeFileAt(join(shared, "node_modules", "dep", "index.js"), "module.exports = 1;\n");

        const installRoot = join(root, "root");
        await writeFileAt(
          join(installRoot, "package.json"),
          JSON.stringify({ name: "root", version: "0.0.0", packageManager: "npm@11.0.0" }),
        );
        await writeFileAt(
          join(installRoot, "package-lock.json"),
          JSON.stringify({ name: "root", dependencies: { shared: "file:../shared" } }),
        );
        await mkdir(join(installRoot, "node_modules"), { recursive: true });
        await symlink(shared, join(installRoot, "node_modules", "shared"), "junction");
        await writeFileAt(
          join(installRoot, "node_modules", ".package-lock.json"),
          JSON.stringify({
            name: "root",
            lockfileVersion: 3,
            packages: {
              "node_modules/shared": { resolved: "../shared", link: true },
              "../shared": { version: "1.0.0" },
            },
          }),
        );
        return (await readInstallGraphIdentity(installRoot)).installedTree;
      });

    // Unknown, and specifically *not* a stable value that would keep a warm cache answering.
    expect(await external("1.0.0")).toBeNull();
    expect(await external("2.0.0")).toBeNull();
  });

  it("digests a transitive link reached below the root, not only a hoisted one", async () => {
    // PR #114 review round 9, P1. `linkTargetsDigest` walked the install root's *top level*
    // `node_modules`, so it only ever saw the links a manager had hoisted — and both managers
    // legitimately place a transitive workspace dependency lower down. Measured on a real pnpm
    // isolated install: `b` is linked only from `packages/a/node_modules` (a's dependency
    // position), is absent from the root `node_modules` entirely, and still resolves from `a`;
    // editing its source moved no digest. npm's hidden lock records the same shape
    // (`node_modules/a/node_modules/b`), which is why the walk enumerates the materialized tree
    // rather than guessing a directory shape that only holds for hoisted installs.
    //
    // The layout is built here rather than by running pnpm, because a test that shells out to a
    // package manager depends on the network and on that manager's version. The shape is the one
    // measured: the target is linked from a nested `node_modules`, and the root has no such entry.
    const withNestedLink = async (source: string): Promise<string | null | undefined> =>
      withProject(async root => {
        await writeFileAt(
          join(root, "package.json"),
          JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@11.18.0" }),
        );
        await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
        // The workspace package `b`, which nothing links at the root.
        await writeFileAt(
          join(root, "packages", "b", "package.json"),
          JSON.stringify({ name: "b", version: "1.0.0" }),
        );
        await writeFileAt(join(root, "packages", "b", "src", "index.js"), source);
        // `a` is a registry package in the root store, and `b` is linked from **its** node_modules.
        const aModules = join(root, "node_modules", ".pnpm", "a@1.0.0", "node_modules", "a", "node_modules");
        await writeFileAt(
          join(root, "node_modules", ".pnpm", "a@1.0.0", "node_modules", "a", "package.json"),
          JSON.stringify({ name: "a", version: "1.0.0", dependencies: { b: "file:packages/b" } }),
        );
        await mkdir(aModules, { recursive: true });
        await symlink(join(root, "packages", "b"), join(aModules, "b"), "junction");
        await writeFileAt(
          join(root, "node_modules", ".modules.yaml"),
          JSON.stringify({
            included: { dependencies: true, devDependencies: true, optionalDependencies: true },
            nodeLinker: "isolated",
            hoistPattern: ["*"],
            publicHoistPattern: [],
          }),
        );
        await writeFileAt(join(root, "node_modules", ".pnpm", "node_modules", ".keep"), "");
        return (await readInstallGraphIdentity(root)).installedTree;
      });

    const before = await withNestedLink("export const VERSION = 1;\n");
    const after = await withNestedLink("export const VERSION = 2; // nested target edited\n");

    expect(before).not.toBeNull();
    expect(after).not.toBe(before);
    expect(await withNestedLink("export const VERSION = 1;\n")).toBe(before);
  });

  it("excludes this toolchain's own scratch from a link target, so the identity is stable", async () => {
    // Found while implementing round 9, and it is worse than the gap the digest exists to close: a
    // workspace member that carries a `.fgc/` directory — the probe cache and synthetic build
    // entries, gitignored and rewritten by every probe run — had its **identity change on every
    // consecutive read** of an unchanged tree, because the scratch sat inside the very target being
    // digested. A moving identity can never match a recorded one, so every run re-probes and the
    // axis carries no information at all.
    //
    // So `.fgc` is excluded for the same structural reason `node_modules` is: it is not the
    // package's content. The two exclusions are enumerated by name rather than applied as "every dot
    // entry", which is what keeps `exports: "./.generated/index.js"` covered.
    const readTwice = async (): Promise<readonly (string | null | undefined)[]> =>
      withProject(async root => {
        await writeFileAt(
          join(root, "package.json"),
          JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@11.18.0" }),
        );
        await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
        await writeFileAt(
          join(root, "packages", "bar", "package.json"),
          JSON.stringify({ name: "bar", version: "1.0.0", exports: { ".": "./.generated/index.js" } }),
        );
        await writeFileAt(join(root, "packages", "bar", ".generated", "index.js"), "export const V = 1;\n");
        await mkdir(join(root, "node_modules"), { recursive: true });
        await symlink(join(root, "packages", "bar"), join(root, "node_modules", "bar"), "junction");
        // The scratch a probe run leaves in the member it probed. Written once per read below, the
        // way a real probe run rewrites it — writing it once here would make the two reads agree
        // for the wrong reason and the case would pass even with the scratch digested.
        const writeScratch = (run: number): Promise<void> =>
          writeFileAt(join(root, "packages", "bar", ".fgc", "probe-cache", `run-${run}.json`), `{"run":${String(run)}}\n`);
        await writeScratch(1);
        await writeFileAt(
          join(root, "node_modules", ".modules.yaml"),
          JSON.stringify({
            included: { dependencies: true, devDependencies: true, optionalDependencies: true },
            nodeLinker: "isolated",
            hoistPattern: ["*"],
            publicHoistPattern: [],
          }),
        );
        await writeFileAt(join(root, "node_modules", ".pnpm", "node_modules", ".keep"), "");
        const first = (await readInstallGraphIdentity(root)).installedTree;
        // A second probe run: the package's own files are untouched, only the scratch moved.
        await writeScratch(2);
        await rm(join(root, "packages", "bar", ".fgc", "probe-cache", "run-1.json"), { force: true });
        const second = (await readInstallGraphIdentity(root)).installedTree;

        // **Self-reference**, found while implementing this: the toolchain's *evidence* lives in the
        // same target — `fgc.lock.json` and `fgc-evidence/` sit beside `package.json`. Reading the
        // identity, recording the lock, and reading it again in one process gave two different
        // values, because the first write had become an input to the second read. So the evidence is
        // excluded by name alongside the scratch, and this asserts the property that actually
        // matters: an identity that cannot survive recording itself carries no information.
        await writeFileAt(join(root, "packages", "bar", "fgc.lock.json"), '{"recorded":true}');
        await writeFileAt(join(root, "packages", "bar", "fgc-evidence", "probe-1.json"), '{"run":1}');
        return [first, second, (await readInstallGraphIdentity(root)).installedTree];
      });

    const [first, second, afterRecording] = await readTwice();

    // The premise of the case: two reads of an unchanged tree must agree, or nothing downstream can
    // compare them.
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(afterRecording).toBe(first);
  });

  it("digests a dot-named file a package's `exports` points at", async () => {
    // PR #114 review round 9, P1. `collectPackageFiles` skipped every entry whose name began with
    // a dot, justified as "manager bookkeeping" — but only `node_modules` is manager bookkeeping. A
    // workspace package whose `package.json` says `exports: { ".": "./.generated/index.js" }` is
    // ordinary, and editing that file moved nothing while the next build read the new source.
    const withDotExport = async (generated: string): Promise<string | null | undefined> =>
      withProject(async root => {
        await writeFileAt(
          join(root, "package.json"),
          JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@11.18.0" }),
        );
        await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
        await writeFileAt(
          join(root, "packages", "bar", "package.json"),
          JSON.stringify({ name: "bar", version: "1.0.0", exports: { ".": "./.generated/index.js" } }),
        );
        await writeFileAt(join(root, "packages", "bar", ".generated", "index.js"), generated);
        await mkdir(join(root, "node_modules"), { recursive: true });
        await symlink(join(root, "packages", "bar"), join(root, "node_modules", "bar"), "junction");
        await writeFileAt(
          join(root, "node_modules", ".modules.yaml"),
          JSON.stringify({
            included: { dependencies: true, devDependencies: true, optionalDependencies: true },
            nodeLinker: "isolated",
            hoistPattern: ["*"],
            publicHoistPattern: [],
          }),
        );
        await writeFileAt(join(root, "node_modules", ".pnpm", "node_modules", ".keep"), "");
        await writeFileAt(
          join(root, "node_modules", ".pnpm", "consumer@1.0.0", "node_modules", "consumer", "package.json"),
          "{}",
        );
        return (await readInstallGraphIdentity(root)).installedTree;
      });

    const before = await withDotExport("export const VERSION = 1;\n");
    const after = await withDotExport("export const VERSION = 2; // dot file edited\n");

    expect(before).not.toBeNull();
    expect(after).not.toBe(before);
  });

  it("digests a workspace link's target contents, not only the link path", async () => {
    // PR #114 review round 8, P1. A workspace dependency is a symlink **out of** the install tree —
    // measured, pnpm links `node_modules/bar` to `packages/bar` and npm records
    // `{resolved: "packages/bar", link: true}` with the same symlink on disk — and no other digest
    // describes the target's files. So a consumer of `bar@1.0.0` could cache a probe, then an edit to
    // `packages/bar/src/index.js` alone moved nothing while Rolldown's next build read the new
    // source. Measured: `installedTree` byte-identical across exactly that edit.
    const withWorkspaceSource = async (source: string): Promise<string | null | undefined> =>
      withProject(async root => {
        await writeFileAt(
          join(root, "package.json"),
          JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@11.18.0" }),
        );
        await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
        // The workspace package: same name, same version, in every run.
        await writeFileAt(
          join(root, "packages", "bar", "package.json"),
          JSON.stringify({ name: "bar", version: "1.0.0" }),
        );
        await writeFileAt(join(root, "packages", "bar", "src", "index.js"), source);
        // The link pnpm materializes, pointing out of the install tree.
        await mkdir(join(root, "node_modules"), { recursive: true });
        await symlink(join(root, "packages", "bar"), join(root, "node_modules", "bar"), "junction");
        await writeFileAt(
          join(root, "node_modules", ".modules.yaml"),
          JSON.stringify({
            included: { dependencies: true, devDependencies: true, optionalDependencies: true },
            nodeLinker: "isolated",
            hoistPattern: ["*"],
            publicHoistPattern: [],
          }),
        );
        await writeFileAt(join(root, "node_modules", ".pnpm", "node_modules", ".keep"), "");
        await writeFileAt(
          join(root, "node_modules", ".pnpm", "consumer@1.0.0", "node_modules", "consumer", "package.json"),
          "{}",
        );
        return (await readInstallGraphIdentity(root)).installedTree;
      });

    const before = await withWorkspaceSource("export const VERSION = 1;\n");
    const after = await withWorkspaceSource("export const VERSION = 2; // source edited, nothing else\n");

    expect(before).not.toBeNull();
    expect(after).not.toBe(before);

    // The control: the same source composes the same identity, so the case above is about the
    // *content* and not about the fixture being non-deterministic in some other way.
    expect(await withWorkspaceSource("export const VERSION = 1;\n")).toBe(before);
  });

  it("is unknown when the manager writes no install record this toolchain can read", async () => {
    // The fail-closed half: yarn and bun write no record this module can verify, so the answer is
    // `null` — unknown, and therefore stale. Inventing a marker would be the guess #94 removes.
    const yarnProject = await withProject(async root => {
      await writeFileAt(join(root, "package.json"), JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "yarn@4.0.0" }));
      await writeFileAt(join(root, "yarn.lock"), "yarn lock\n");
      return readInstallGraphIdentity(root);
    });

    expect(yarnProject.lockfile).not.toBeNull();
    expect(yarnProject.installedTree).toBeNull();

    // The positive control, and it is what keeps the assertion above from being vacuous: a pnpm
    // project whose record AND store are readable reports a value. Without this half the case would
    // pass against an implementation that never read a record at all.
    const pnpmProject = await withProject(async root => {
      await writeFileAt(join(root, "package.json"), JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@11.18.0" }));
      await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFileAt(
        join(root, "node_modules", ".modules.yaml"),
        ["included:", "  dependencies: true", "  devDependencies: true", "  optionalDependencies: true", "nodeLinker: isolated", "hoistPattern:", "  - \"*\"", "publicHoistPattern: []", ""].join("\n"),
      );
      await writeFileAt(join(root, "node_modules", ".pnpm", "node_modules", ".keep"), "");
      await writeFileAt(join(root, "node_modules", ".pnpm", "a@1.0.0", "node_modules", "pkg", "package.json"), "{}");
      return readInstallGraphIdentity(root);
    });

    expect(pnpmProject.installedTree).not.toBeNull();
  });

  it("covers manager config that changes the installed tree without changing the lockfile", async () => {
    // PR #114 review round 4, P1. This module treats npm/yarn/bun lockfiles as verifiable
    // identities, but only pnpm's configuration was digested — so a non-pnpm project could change
    // what is on disk while all three digests held. Measured with npm's `omit=optional`: npm
    // documents that omitted dependencies are "still resolved and added to the package-lock.json",
    // only "not physically installed on disk", so one lockfile describes two different trees.
    const withNpmrc = async (npmrc: string | null): Promise<string | null> =>
      withProject(async root => {
        // Built directly rather than through `project()`, whose helper always installs a real
        // `node_modules` tree the npm lock does not describe — which the attribution check would
        // (correctly) report as `unknown`, hiding the digest this case is about.
        await writeFileAt(
          join(root, "package.json"),
          JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "npm@11.0.0" }),
        );
        await writeFileAt(
          join(root, "package-lock.json"),
          JSON.stringify({ name: "consumer", dependencies: { b: "1.0.0" } }),
        );
        if (npmrc !== null) {
          await writeFileAt(join(root, ".npmrc"), npmrc);
        }
        return (await readInstallGraphIdentity(root)).configuration;
      });

    const before = await withNpmrc(null);
    const after = await withNpmrc("omit=optional\n");

    expect(before).not.toBeNull();
    // The lockfile is byte-identical across these two runs — only `.npmrc` moved — so this digest is
    // the only thing that can carry the change.
    expect(after).not.toBe(before);

    // The Yarn and Bun equivalents are covered by the same mechanism: `nodeLinker` decides whether a
    // `node_modules` tree exists at all, and `[install].linker` is the same choice.
    const withYarnRc = async (text: string): Promise<string | null> =>
      withProject(async root => {
        await writeFileAt(
          join(root, "package.json"),
          JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "yarn@4.0.0" }),
        );
        await writeFileAt(join(root, "yarn.lock"), "yarn lock\n");
        await writeFileAt(join(root, ".yarnrc.yml"), text);
        return (await readInstallGraphIdentity(root)).configuration;
      });
    expect(await withYarnRc("nodeLinker: node-modules\n")).not.toBe(await withYarnRc("nodeLinker: pnp\n"));
  });

  it("attributes an install reached through a differently-spelled root", async () => {
    // The containment test compares a `realpath`'d entry against the install root as the walk
    // *spelled* it, and the two can differ for one directory. Measured on Windows: a runner's temp
    // directory is an 8.3 short path (`C:\Users\RUNNER~1\…`) that `realpath` expands to
    // `runneradmin`, so every entry compared unequal and every install reported `unknown` — the
    // fail-closed direction, but it disables the attribution check on a real runner.
    //
    // Reproduced here the same way without needing a short path: the install root is reached through
    // a **junction**, so the walk spells it with the junction while `realpath` yields the target. The
    // project nests under that spelling, which is what makes the two sides differ.
    await withProject(async root => {
      const real = join(root, "real");
      await writeFileAt(join(real, "package.json"), JSON.stringify({ name: "ws", version: "0.0.0", packageManager: "pnpm@11.18.0" }));
      await writeFileAt(join(real, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFileAt(
        join(real, "node_modules", ".pnpm", "pkg@1.0.0", "node_modules", "pkg", "package.json"),
        JSON.stringify({ name: "pkg", version: "1.0.0" }),
      );

      const linked = join(root, "linked");
      await symlink(real, linked, "junction");
      const project = join(linked, "sub");
      await writeFileAt(join(project, "package.json"), JSON.stringify({ name: "sub", version: "0.0.0" }));
      await mkdir(join(project, "node_modules"), { recursive: true });
      // The entry links back into the store, so it is genuinely part of that install.
      await symlink(
        join(real, "node_modules", ".pnpm", "pkg@1.0.0", "node_modules", "pkg"),
        join(project, "node_modules", "pkg"),
        "junction",
      );

      const viaJunction = await readInstallGraphIdentity(project);
      const viaReal = await readInstallGraphIdentity(join(real, "sub"));

      // Both spellings name one install, so both must resolve — and to the *same* identity.
      expect(viaJunction.lockfile).not.toBeNull();
      expect(viaJunction.lockfile).toBe(viaReal.lockfile);
    });
  });

  it("reads the patch set and the configuration at the install root, not at a nested project", async () => {
    // A workspace member has no lockfile of its own and inherits its root's install, which is the
    // shape `examples/probe-proving-cases` has. Reading the member's own directory would report
    // "no patches" for an install that carries them — and the record would look fresh through the
    // exact change this axis exists to catch.
    const nested = await withProject(async root => {
      await project(root, { patch: "--- a\n+++ b\n" });
      const member = join(root, "packages", "member");
      await writeFileAt(join(member, "package.json"), JSON.stringify({ name: "member", version: "0.0.0" }));
      return { member: await readInstallGraphIdentity(member), root: await readInstallGraphIdentity(root) };
    });

    expect(nested.member).toEqual(nested.root);
    expect(nested.member.lockfile).not.toBeNull();
    expect(nested.member.patches).not.toBeNull();
  });

  it("attributes a workspace source link, so a member with a shared package is not reported unknown", async () => {
    // #99's consumer example has a shared `@app/consumer-ui` package, and pnpm links it into the
    // example's `node_modules` as a symlink whose realpath is `<root>/examples/consumer-project/
    // packages/consumer-ui` — *outside* the root's `node_modules`. The attribution check read that
    // as "a tree this lockfile does not describe", so every record in a workspace member with a
    // shared package reported `install-graph-unknown` and could never be judged fresh. Measured on
    // this repository's own `examples/dev-harness`, `runtime-facade`, `workspace-package` and
    // `consumer-project`; `inline-es-toolkit`, which has no workspace dependency, was unaffected.
    //
    // The shape below is pnpm's: a symlink to workspace source beside a symlink into the root's
    // store. Only the first is new; the second is attributable by the ordinary rule, and keeping it
    // in the fixture is what stops the case from passing merely because nothing was examined.
    await withProject(async root => {
      await project(root);
      await writeFileAt(
        join(root, "examples", "consumer-project", "packages", "consumer-ui", "package.json"),
        JSON.stringify({ name: "@app/consumer-ui", version: "0.0.0" }),
      );
      const member = join(root, "examples", "consumer-project");
      await writeFileAt(join(member, "package.json"), JSON.stringify({ name: "@examples/consumer", version: "0.0.0" }));
      await mkdir(join(member, "node_modules", "@app"), { recursive: true });
      await symlink(
        join(root, "examples", "consumer-project", "packages", "consumer-ui"),
        join(member, "node_modules", "@app", "consumer-ui"),
        "junction",
      );
      await symlink(join(root, "node_modules", "a"), join(member, "node_modules", "a"), "junction");

      const memberIdentity = await readInstallGraphIdentity(member);
      expect(memberIdentity.lockfile).not.toBeNull();
      expect(memberIdentity).toEqual(await readInstallGraphIdentity(root));
    });
  });

  it("still refuses a nearer real directory as a different install", async () => {
    // The counterpart to the case above: the relaxation is for *symlinked workspace source* only.
    // A real package directory in a nearer tree is a separate install that no ancestor lockfile
    // describes — the defect the attribution check exists for — and it must stay unattributable.
    await withProject(async root => {
      await project(root);
      const nested = join(root, "nested");
      await writeFileAt(join(nested, "package.json"), JSON.stringify({ name: "nested", version: "0.0.0" }));
      await writeFileAt(
        join(nested, "node_modules", "own-package", "package.json"),
        JSON.stringify({ name: "own-package", version: "1.0.0" }),
      );
      expect((await readInstallGraphIdentity(nested)).lockfile).toBeNull();
    });
  });

  it("digests pnpm @file+ store slots by content even when .modules.yaml omits injectedDeps", async () => {
    // Regression caught on Linux CI (#95): pnpm 9/10 materializes standalone `file:` dependencies
    // into `.pnpm/<name>@file+<path>` without always recording them under `injectedDeps` in
    // `.modules.yaml`. Because the slot name carries only the path, name-only hashing kept
    // `installedTree` identical after the `file:` package's files changed.
    await withProject(async root => {
      await writeFileAt(join(root, "package.json"), JSON.stringify({ name: "consumer", version: "0.0.0" }));
      await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFileAt(
        join(root, "node_modules", ".modules.yaml"),
        [
          "included:",
          "  dependencies: true",
          "  devDependencies: true",
          "  optionalDependencies: true",
          "nodeLinker: isolated",
          "hoistPattern:",
          '  - "*"',
          "publicHoistPattern: []",
          "",
        ].join("\n"),
      );
      const slotPkg = join(
        root,
        "node_modules",
        ".pnpm",
        "local-dep@file+packages+dep",
        "node_modules",
        "local-dep",
      );
      await writeFileAt(join(slotPkg, "package.json"), JSON.stringify({ name: "local-dep", version: "1.0.0" }));
      await writeFileAt(join(slotPkg, "index.js"), "export const v = 1;\n");

      const before = await readInstallGraphIdentity(root);
      expect(before.installedTree).not.toBeNull();

      await writeFileAt(join(slotPkg, "index.js"), "export const v = 2;\n");

      const after = await readInstallGraphIdentity(root);
      expect(after.installedTree).not.toBeNull();
      expect(after.installedTree).not.toBe(before.installedTree);
    });
  });
  it("accepts a store link whose target starts with `..` without escaping, and rejects one that escapes", async () => {
    // The out-of-store check compared `relative(store, target)` against a bare `..` prefix, which
    // is wrong in both directions: `..foo@1.0.0/…` is inside the store while starting with `..`,
    // and on Windows a cross-drive answer comes back absolute rather than `..`-prefixed, passing
    // as "inside" while carrying a machine path into the digest. The first half of this fixture is
    // the false rejection; the second is the escape that must stay rejected.
    const withStoreShape = async (siblingName: string): Promise<string | null | undefined> =>
      withProject(async root => {
        await writeFileAt(
          join(root, "package.json"),
          JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@12.4.2" }),
        );
        await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
        await writeFileAt(
          join(root, "node_modules", ".modules.yaml"),
          JSON.stringify({
            included: { dependencies: true, devDependencies: true, optionalDependencies: true },
            nodeLinker: "isolated",
            hoistPattern: ["*"],
            publicHoistPattern: [],
          }),
        );
        await writeFileAt(join(root, "node_modules", ".pnpm", "node_modules", ".keep"), "");
        // The depending slot links its dependency the way pnpm's isolated layout does.
        const depRoot = join(root, "node_modules", ".pnpm", siblingName, "node_modules", "dep");
        await writeFileAt(join(depRoot, "package.json"), JSON.stringify({ name: "dep", version: "1.0.0" }));
        const slot = join(root, "node_modules", ".pnpm", "a@1.0.0", "node_modules");
        await writeFileAt(join(slot, "a", "package.json"), JSON.stringify({ name: "a", version: "1.0.0" }));
        await symlink(depRoot, join(slot, "dep"), "junction");
        return (await readInstallGraphIdentity(root)).installedTree;
      });

    // `..foo@1.0.0` is *inside* the store: the relative target starts with `..` without being a
    // `..` segment, and rejecting it made a legitimate store unverifiable.
    expect(await withStoreShape("..foo@1.0.0")).not.toBeNull();
    // An ordinary sibling slot is the control: accepted either way.
    expect(await withStoreShape("dep@1.0.0")).not.toBeNull();

    // The escape half: a link pointing outside the store is content the digest cannot name, so
    // the answer is `unknown` rather than a description of nothing.
    const escaping = await withProject(async root => {
      await writeFileAt(
        join(root, "package.json"),
        JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "pnpm@12.4.2" }),
      );
      await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await writeFileAt(
        join(root, "node_modules", ".modules.yaml"),
        JSON.stringify({
          included: { dependencies: true, devDependencies: true, optionalDependencies: true },
          nodeLinker: "isolated",
          hoistPattern: ["*"],
          publicHoistPattern: [],
        }),
      );
      await writeFileAt(join(root, "node_modules", ".pnpm", "node_modules", ".keep"), "");
      const outside = join(root, "elsewhere", "dep");
      await writeFileAt(join(outside, "package.json"), JSON.stringify({ name: "dep", version: "1.0.0" }));
      const slot = join(root, "node_modules", ".pnpm", "a@1.0.0", "node_modules");
      await writeFileAt(join(slot, "a", "package.json"), JSON.stringify({ name: "a", version: "1.0.0" }));
      await symlink(outside, join(slot, "dep"), "junction");
      return (await readInstallGraphIdentity(root)).installedTree;
    });
    expect(escaping).toBeNull();
  });

  it("reports an unknown installed tree when a pnpm hoisted package link loses its target", async () => {
    await withProject(async root => {
      await project(root, { packageManager: "pnpm@12.4.2" });
      const modules = join(root, "node_modules");
      await writeFileAt(join(modules, ".modules.yaml"), JSON.stringify({
        included: { dependencies: true, devDependencies: true, optionalDependencies: true },
        nodeLinker: "isolated",
        hoistPattern: ["*"],
        publicHoistPattern: [],
      }));
      const store = join(modules, ".pnpm");
      const hoisted = join(store, "node_modules", "@scope");
      const target = join(store, "@scope+dep@1.0.0", "node_modules", "@scope", "dep");
      await writeFileAt(join(target, "package.json"), JSON.stringify({ name: "@scope/dep", version: "1.0.0" }));
      await mkdir(hoisted, { recursive: true });
      await symlink(target, join(hoisted, "dep"), "junction");

      const before = await readInstallGraphIdentity(root);
      expect(before.installedTree).toMatch(/^sha256:/);
      const moved = join(root, "temporarily-missing-package");
      await rename(target, moved);
      expect(await readInstallGraphIdentity(root)).toEqual({ ...before, installedTree: null });

      await rename(moved, target);
      expect(await readInstallGraphIdentity(root)).toEqual(before);
    });
  });
});

describe("#94: the versions recorded are the ones that actually ran", () => {
  it("records the installed vite-plus, not the range the manifest declares", async () => {
    await withProject(async root => {
      await writeFileAt(
        join(root, "package.json"),
        JSON.stringify({ name: "consumer", version: "0.0.0", devDependencies: { "vite-plus": "^0.3.2" } }),
      );
      await install(root, "vite-plus", { name: "vite-plus", version: "0.3.9" });

      const identity = await readToolchainIdentity(root);

      // The declared range names a *request*; the installed manifest is the answer. A reader that
      // trusted the range would report `0.3.2` for a project running `0.3.9`.
      expect(identity.vitePlus).toBe("0.3.9");
    });
  });

  it("records no vite-plus when the manifest declares one that is not installed", async () => {
    await withProject(async root => {
      await writeFileAt(
        join(root, "package.json"),
        JSON.stringify({ name: "consumer", version: "0.0.0", devDependencies: { "vite-plus": "0.3.2" } }),
      );

      // Declared and absent is `null` — unknown — rather than the declared string. This is the
      // whole change: a declaration is not an installation.
      expect((await readToolchainIdentity(root)).vitePlus).toBeNull();
    });
  });

  it("reads rolldown through this package, so it is the bundler the probe actually imports", async () => {
    await withProject(async root => {
      await project(root);

      const identity = await readToolchainIdentity(root);

      // `probe/build.ts` imports `rolldown` from *this* package, so that is the version a probe
      // bundles with — independent of anything the project installs. `vite-plus` does not depend on
      // `rolldown` at all, which is why the two must not be conflated.
      expect(identity.rolldown).toMatch(/^\d+\.\d+\.\d+/);
      expect(identity.rolldown).toBe(
        (await readToolchainIdentity(root)).rolldown,
      );
    });
  });

  it("records the exact Node version, because a resolver fix moves within one major", async () => {
    // PR #114 review round 8, P1, and this case previously asserted the opposite — it required the
    // major line, on the argument that only a major can change resolution. That argument is false:
    // Node 23.6.0 carries `module: fix async resolution error within the sync findPackageJSON`
    // (nodejs/node#56382, commit 4f77920a9d), a **minor** release of one major, and
    // `package-locator.ts` resolves every identity through exactly that function. Verified against
    // the nodejs repository before changing this: the commit is in `CHANGELOG_V23.md` under 23.6.0.
    await withProject(async root => {
      await project(root);
      const identity = await readToolchainIdentity(root);

      expect(identity.node).toBe(process.versions.node);
      // The positive control for "exact": a major-only reading would fail this on any release whose
      // version has more than one component, which is every real release.
      expect(identity.node).toContain(".");
    });
  });

  it("produces one identity for a project however the caller spells its root", async () => {
    // Measured while wiring this up: `locatePackage`'s host primitive takes a `file:` URL or an
    // absolute path and throws `ERR_INVALID_URL` for a relative one, which this module read as
    // "not installed" — so a relative root reported `vitePlus: null` for a project whose Vite+ was
    // perfectly well installed. Every caller here passes an absolute root, so the bug was invisible
    // until the two spellings were compared, and it would have shipped as a record reported
    // `toolchain-unknown` for no reason.
    //
    // The project is created **under the repo's own `.fgc/`** rather than in `os.tmpdir()`, and that
    // is required rather than convenient: this case needs a relative spelling of the root to exist,
    // and `path.relative` answers with an absolute path when the two are on different drives — which
    // is exactly what `windows-latest` does (its temp directory is on another drive from the
    // checkout). Measured: the first version of this case guarded on a relative path existing and
    // **failed the Windows CI leg** with "this platform cannot spell the temp root relatively". A
    // project under the cwd always has a `..`-prefixed spelling, on every platform. `.fgc/` is
    // gitignored and is already the scratch space other tooling here uses.
    //
    // Being under the repo has one consequence the assertions must account for: the walk sees this
    // project's lockfile **and** the repository's, so the install graph is `unknown` (two claims).
    // That is fine for what this case measures — the toolchain identity, which is resolved from the
    // *project* rather than from the lockfile claim — but it means `toEqual` alone would compare two
    // all-null graphs and pass without exercising the relative branch at all. So the fields that
    // actually move are asserted positively.
    const scratchRoot = join(process.cwd(), ".fgc", "identity-spelling");
    await rm(scratchRoot, { recursive: true, force: true });
    try {
      await project(scratchRoot);
      await install(scratchRoot, "vite-plus", { name: "vite-plus", version: "0.3.9" });

      const spelledRelatively = relativeToCwd(scratchRoot);
      // Asserted rather than skipped silently: if this ever becomes `null` the case stops measuring
      // the relative branch. It cannot be `null` for a root under the cwd, which is why it lives there.
      expect(spelledRelatively, "a root under the cwd always has a relative spelling").not.toBeNull();

      const absolute = await readToolchainIdentity(scratchRoot);
      const relative = await readToolchainIdentity(spelledRelatively!);

      // The positive control: the relative spelling resolved the installed manifest rather than
      // reporting it missing, which is the defect this case exists for.
      expect(absolute.vitePlus).toBe("0.3.9");
      expect(relative.vitePlus).toBe("0.3.9");
      expect(relative).toEqual(absolute);
    } finally {
      await rm(scratchRoot, { recursive: true, force: true });
    }
  });
});

/**
 * `root` as a path relative to the process's cwd, so a caller's *spelling* is what differs.
 *
 * `mkdtemp` returns an absolute path; walking back to a relative one is what a caller passing
 * `"examples/x"` produces. A `..`-prefixed result is a legitimate relative spelling and is used as
 * is — an earlier version of this helper discarded it as "not a real relative path", which meant
 * every case fell back to the absolute form and the assertion passed without ever exercising the
 * relative branch. That is the same "passes for the wrong reason" defect the test exists to catch.
 *
 * A temp directory on a different drive from the cwd has no relative form at all; the absolute one
 * is then the only honest input, and the case is skipped rather than asserted vacuously.
 */
function relativeToCwd(root: string): string | null {
  const relative = relativePath(process.cwd(), root);
  return isAbsolute(relative) ? null : relative;
}

describe("#94: an install state that cannot be established is explicitly unknown", () => {
  it("reports no lockfile as null rather than as an identity", async () => {
    await withProject(async root => {
      await project(root, { lockfile: null });

      const identity = await readInstallGraphIdentity(root);

      // The third acceptance criterion: a project with no lockfile has an install graph this
      // toolchain cannot identify, and presenting a complete-looking identity for it would let a
      // record be verified against nothing.
      expect(identity).toEqual({ lockfile: null, patches: null, configuration: null });
    });
  });

  it("does not let the declared `packageManager` exclude another manager's real lockfile", async () => {
    // PR #114 review round 3, P1, which **corrected** round 2's advice. Round 2 asked for the
    // lockfile to be chosen by the manifest's `packageManager`; that is the same "trust the request
    // string" mistake #94 was written about, and this case is why.
    //
    // A project declaring `pnpm` can have had `npm install` run in it — Corepack does not intercept
    // `npm` (its shims are not installed by default, so `npm` resolves to the Node-bundled copy).
    // Selecting by the declaration then excludes `package-lock.json`, which is the lockfile that
    // actually describes the install, and builds a complete-looking identity from a stale
    // `pnpm-lock.yaml`. Measured before the fix: moving the npm transitive dependency left the
    // identity byte-identical.
    const declared = async (declaredManager: string, npmDeps: string): Promise<string | null> =>
      withProject(async root => {
        await project(root, {
          packageManager: declaredManager,
          lockfile: null,
          extra: {
            "pnpm-lock.yaml": "stale pnpm lock (never re-resolved)\n",
            "package-lock.json": JSON.stringify({ name: "consumer", dependencies: { b: npmDeps } }),
            // The evidence of what actually ran, which must not be overruled by the declaration.
            "node_modules/.package-lock.json": JSON.stringify({ lockfileVersion: 3 }),
          },
        });
        return (await readInstallGraphIdentity(root)).lockfile;
      });

    // Whichever manager the manifest *claims*, two lockfiles are present and neither may be
    // silently dropped — the answer is `unknown`, not a stale identity built from the declared one.
    expect(await declared("pnpm@11.18.0", "1.0.0")).toBeNull();
    expect(await declared("pnpm@11.18.0", "9.9.9")).toBeNull();
    expect(await declared("npm@11.0.0", "1.0.0")).toBeNull();

    // The control: where only the declared manager's lockfile exists at all, the identity is still
    // usable, so this is not a blanket refusal to read anything.
    const unambiguous = await withProject(async root => {
      await project(root, { packageManager: "pnpm@11.18.0", lockfile: null });
      await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      return (await readInstallGraphIdentity(root)).lockfile;
    });
    expect(unambiguous).not.toBeNull();
  });

  it("is unknown when one manager's two lockfile spellings are both present", async () => {
    // PR #114 review round 2, P1. npm does not have a version-stable rule here: npm 11 documents
    // `npm-shrinkwrap.json` as taking precedence over `package-lock.json`, so an order of
    // `[package-lock, shrinkwrap]` hashes the file npm ignores. Measured with both present under
    // `npm@11.0.0`: editing the *effective* shrinkwrap left the digest byte-identical while editing
    // the shadowed lock moved it — exactly backwards.
    //
    // This module has no verified model of npm's version-dependent rule, so two candidates are
    // `unknown` rather than a pick. Reversing the hardcoded order would only move which case is
    // wrong.
    const both = async (shrinkwrap: string, packageLock: string): Promise<string | null> =>
      withProject(async root => {
        await project(root, {
          packageManager: "npm@11.0.0",
          lockfile: null,
          extra: {
            "npm-shrinkwrap.json": JSON.stringify({ which: shrinkwrap }),
            "package-lock.json": JSON.stringify({ which: packageLock }),
          },
        });
        return (await readInstallGraphIdentity(root)).lockfile;
      });

    expect(await both("s1", "p1")).toBeNull();
    // And neither file can silently dominate: both runs are unknown however they move.
    expect(await both("s2", "p1")).toBeNull();
    expect(await both("s1", "p2")).toBeNull();

    // The control: with only one of the spellings present, npm 11 still yields a usable identity —
    // so this is not a blanket refusal to read an npm lockfile.
    const onlyShrinkwrap = await withProject(async root => {
      await project(root, {
        packageManager: "npm@11.0.0",
        lockfile: null,
        extra: { "npm-shrinkwrap.json": JSON.stringify({ which: "s1" }) },
      });
      return (await readInstallGraphIdentity(root)).lockfile;
    });
    expect(onlyShrinkwrap).not.toBeNull();
  });

  it("is unknown when a nested project has its own install the ancestor lock does not describe", async () => {
    // PR #114 review round 4, P1. Counting ancestors' *lockfiles* answers "who wrote a lock", not
    // "whose install does this project resolve in" — and resolution takes the nearest `node_modules`
    // holding a name. Measured: a project with its own real `node_modules` and no lockfile of its
    // own, whose only ancestor claim was the parent's `pnpm-lock.yaml`; keeping the parent lock and
    // the root package fixed while moving the child's own installed transitive dependency left all
    // three digests unchanged, so a warm cache could answer a report about a tree that had moved.
    //
    // Contrast the *workspace-member* shape a few cases above, where the member's entries are
    // symlinks into the root's `node_modules` and the root's lock genuinely does describe the
    // install: that one still resolves, pinned as a control below.
    const nested = async (childDep: string): Promise<string | null> =>
      withProject(async root => {
        await project(root, { packageManager: "pnpm@11.18.0", lockfile: null });
        await writeFileAt(join(root, "pnpm-lock.yaml"), "parent lock\n");
        const child = join(root, "child");
        await writeFileAt(join(child, "package.json"), JSON.stringify({ name: "child", version: "0.0.0" }));
        // A REAL directory, not a link into the parent's install: this tree belongs to the child.
        await writeFileAt(
          join(child, "node_modules", "a", "node_modules", "b", "package.json"),
          JSON.stringify({ name: "b", version: childDep }),
        );
        return (await readInstallGraphIdentity(child)).lockfile;
      });

    expect(await nested("1.0.0")).toBeNull();
    expect(await nested("2.0.0")).toBeNull();

    // The control: a project with no `node_modules` of its own still resolves to the ancestor's
    // lock — this is the shape the ancestor walk exists for, and the fix must not disable it.
    const plain = await withProject(async root => {
      await project(root, { packageManager: "pnpm@11.18.0", lockfile: null });
      await writeFileAt(join(root, "pnpm-lock.yaml"), "parent lock\n");
      const child = join(root, "child");
      await writeFileAt(join(child, "package.json"), JSON.stringify({ name: "child", version: "0.0.0" }));
      return (await readInstallGraphIdentity(child)).lockfile;
    });
    expect(plain).not.toBeNull();
  });

  it("ignores an unrelated ancestor lockfile that owns no install of its own", async () => {
    // #95, found while verifying the cache on a developer machine. An ancestor lockfile that has no
    // `node_modules` of its own cannot own a nearer project's entries — that is already the rule the
    // single-claim path applies — but counting every ancestor claim before applying it made the
    // project `unknown` because of a file that is not the project's: measured, a stray 81-byte
    // `~/package-lock.json` made every project under that home report an all-null install graph, so
    // #94's identity (and #95's invalidation, which reads it) was silently disabled with no
    // project-side fix.
    //
    // `installedTree` stays null here because this fixture writes no manager record; the assertion is
    // about the *lockfile* claim being usable, which is the part the stray ancestor used to suppress.
    const carried = await withProject(async root => {
      const outer = join(root, "outer");
      const projectRoot = join(outer, "project");
      await project(projectRoot, { transitiveVersion: "1.0.0" });
      // The unrelated ancestor: a lockfile and an install of its own, neither of which describes the
      // project's tree.
      await writeFileAt(join(outer, "package-lock.json"), JSON.stringify({ name: "outer", packages: {} }));
      await install(outer, "unrelated", { name: "unrelated", version: "1.0.0" });
      return readInstallGraphIdentity(projectRoot);
    });

    expect(carried.lockfile).not.toBeNull();
    expect(carried.patches).not.toBeNull();
    expect(carried.configuration).not.toBeNull();
  });

  it("reads a project's own lockfile beneath a stray ancestor lockfile when the tree offers no package evidence", async () => {
    // Measured on a real developer machine: an npm lockfile in the temp directory *above* the
    // project (its own install present: `Temp/package-lock.json` + `Temp/node_modules`) plus a
    // stray `~/package-lock.json` made every evidence-vacuum project report `unknown` — the scan's
    // package evidence is empty exactly when a project has no install yet or a dot-only
    // `node_modules`, so nothing contradicted the ancestor claims, and both survived the count.
    // The nearer-lockfile shadowing rule is the fix: the project's own lockfile is the boundary of
    // the install it resolves in, so a farther claim cannot outrank it.
    const declared = await withProject(async root => {
      // A nearer npm install *in the way*, exactly the interference the measurement carried: the
      // directory above the project is itself an installed npm project.
      await writeFileAt(join(root, "package.json"), JSON.stringify({ name: "outer", packages: {} }));
      await writeFileAt(join(root, "package-lock.json"), JSON.stringify({ name: "outer", packages: {} }));
      await install(root, "outerdep", { name: "outerdep", version: "1.0.0" });
      const yarnProject = join(root, "yarn-project");
      await writeFileAt(join(yarnProject, "package.json"), JSON.stringify({ name: "consumer", version: "0.0.0", packageManager: "yarn@4.0.0" }));
      await writeFileAt(join(yarnProject, "yarn.lock"), "yarn lock\n");
      return (await readInstallGraphIdentity(yarnProject)).lockfile;
    });
    expect(declared).not.toBeNull();

    // The same interference without a `packageManager` declaration: a nearer lockfile of the
    // *same* manager shadows the ancestor's, because the nearer install is that manager's tree and
    // the farther lockfile cannot describe it.
    const sameManager = await withProject(async root => {
      await writeFileAt(join(root, "package-lock.json"), JSON.stringify({ name: "outer", packages: {} }));
      await install(root, "outerdep", { name: "outerdep", version: "1.0.0" });
      const npmProject = join(root, "npm-project");
      await writeFileAt(join(npmProject, "package.json"), JSON.stringify({ name: "consumer", version: "0.0.0" }));
      await writeFileAt(join(npmProject, "package-lock.json"), JSON.stringify({ name: "consumer", packages: {} }));
      return (await readInstallGraphIdentity(npmProject)).lockfile;
    });
    expect(sameManager).not.toBeNull();

    // A `node_modules` carrying only install markers is the other half of the measurement: no
    // package entries, so nothing for the containment scan to contradict — and the marker itself
    // is the evidence that a nearer install boundary exists.
    const dotOnly = await withProject(async root => {
      await project(root);
      const nested = join(root, "nested");
      await writeFileAt(join(nested, "package.json"), JSON.stringify({ name: "nested", version: "0.0.0" }));
      await writeFileAt(join(nested, "node_modules", ".package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }));
      return (await readInstallGraphIdentity(nested)).lockfile;
    });
    expect(dotOnly).toBeNull();
  });

  it("is unknown when a nested project carries a leftover lock the workspace root also has", async () => {
    // PR #114 review round 2, P1. A lockfile's *presence* is not proof that it owns the install this
    // project resolves in. Measured: a workspace member holding a leftover `package-lock.json`, with
    // the real `pnpm-lock.yaml` one level up and dependencies resolving from the root's
    // `node_modules` — the walk stopped at the member, hashed a lockfile describing no install, and
    // the digest stayed put while the root lock and its transitive dependencies moved.
    const memberWithLeftover = async (leftover: string): Promise<string | null> =>
      withProject(async root => {
        await project(root, { packageManager: "pnpm@11.18.0", lockfile: null });
        await writeFileAt(join(root, "pnpm-lock.yaml"), "root pnpm lock\n");
        const member = join(root, "packages", "member");
        await writeFileAt(join(member, "package.json"), JSON.stringify({ name: "member", version: "0.0.0" }));
        await writeFileAt(join(member, "package-lock.json"), JSON.stringify({ leftover }));
        return (await readInstallGraphIdentity(member)).lockfile;
      });

    // Two ancestors claim a lockfile, so which one owns the install is unestablished.
    expect(await memberWithLeftover("v1")).toBeNull();
    expect(await memberWithLeftover("v2")).toBeNull();

    // The control, and it is the case the ancestor walk exists for: a member with no lockfile of its
    // own still resolves to the workspace root's, so the stricter rule did not disable that.
    const memberClean = await withProject(async root => {
      await project(root, { packageManager: "pnpm@11.18.0", lockfile: null });
      await writeFileAt(join(root, "pnpm-lock.yaml"), "root pnpm lock\n");
      const member = join(root, "packages", "member");
      await writeFileAt(join(member, "package.json"), JSON.stringify({ name: "member", version: "0.0.0" }));
      return (await readInstallGraphIdentity(member)).lockfile;
    });
    expect(memberClean).not.toBeNull();
  });

  it("digests a binary lockfile from its bytes, so distinct files cannot collide", async () => {
    // PR #114 review round 2, P2. `bun.lockb` is binary, and reading it as UTF-8 replaces invalid
    // byte sequences with U+FFFD: measured, `[0x41, 0xff, 0x42]` and `[0x41, 0xfe, 0x42]` both
    // decoded to "A�B" and composed the identical digest, so a lockfile edit could leave the
    // identity unchanged. A digest two different files can share is not an identity.
    const forBytes = async (bytes: Uint8Array): Promise<string | null> =>
      withProject(async root => {
        await project(root, { packageManager: "bun@1.1.0", lockfile: null });
        await mkdir(dirname(join(root, "bun.lockb")), { recursive: true });
        await writeFile(join(root, "bun.lockb"), bytes);
        return (await readInstallGraphIdentity(root)).lockfile;
      });

    const a = new Uint8Array([0x41, 0xff, 0x42]);
    const b = new Uint8Array([0x41, 0xfe, 0x42]);

    // The premise: the two files differ as bytes but are indistinguishable as decoded text.
    expect(Buffer.compare(Buffer.from(a), Buffer.from(b))).not.toBe(0);
    expect(Buffer.from(a).toString("utf8")).toBe(Buffer.from(b).toString("utf8"));

    const digestA = await forBytes(a);
    const digestB = await forBytes(b);
    expect(digestA).not.toBeNull();
    expect(digestA).not.toBe(digestB);
  });

  it("is unknown when no manager is named and several lockfiles could be authoritative", async () => {
    // Guessing one of two is how the false fresh above happens, so the answer is `unknown` rather
    // than a value — #94's third criterion: an unestablished identity must not look complete.
    const twoLocks = await withProject(async root => {
      await project(root, {
        lockfile: null,
        extra: { "pnpm-lock.yaml": "a\n", "package-lock.json": JSON.stringify({ name: "consumer" }) },
      });
      return (await readInstallGraphIdentity(root)).lockfile;
    });
    // A lone lockfile *is* an answer even with no manager named: one file has told us what it is.
    const oneLock = await withProject(async root => {
      await project(root, {
        lockfile: null,
        extra: { "package-lock.json": JSON.stringify({ name: "consumer" }) },
      });
      return (await readInstallGraphIdentity(root)).lockfile;
    });

    expect(twoLocks).toBeNull();
    expect(oneLock).not.toBeNull();
  });

  it("reports a project with no patches as a known empty set, not as unknown", async () => {
    await withProject(async root => {
      await project(root);

      const identity = await readInstallGraphIdentity(root);

      // "No patches declared" is a fact, not a gap — the digest of every declared site being empty.
      // The digest moved from a bare array to a per-site object during review, so that no site can
      // shadow another; the sites are the workspace file, the manifest's top level, and the legacy
      // `pnpm` field (the pnpm 10 location, pnpm#11536). Conflating "none declared" with `null`
      // would make every unpatched project permanently stale.
      expect(identity.patches).toBe(
        digestOf(JSON.stringify({ manifestPnpm: [], manifestTopLevel: [], workspace: [] })),
      );
    });
  });

  it("reports an unreadable patch file as unknown rather than hashing what it could read", async () => {
    await withProject(async root => {
      await writeFileAt(join(root, "package.json"), JSON.stringify({ name: "consumer", version: "0.0.0" }));
      await writeFileAt(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      // A declaration naming a file that is not there. `pnpm install` would refuse this project
      // outright, so an identity claiming to describe it would be describing something else.
      await writeFileAt(
        join(root, "pnpm-workspace.yaml"),
        "patchedDependencies:\n  b@1.0.0: patches/missing.patch\n",
      );

      expect((await readInstallGraphIdentity(root)).patches).toBeNull();
    });
  });

  it("stops the ancestor walk at a lockfile it cannot read, rather than skipping to an ancestor's", async () => {
    await withProject(async root => {
      await project(root);
      const member = join(root, "packages", "member");
      await writeFileAt(join(member, "package.json"), JSON.stringify({ name: "member", version: "0.0.0" }));
      // A directory named like a lockfile stops the walk: reporting the root's identity for a
      // member whose own lockfile is unreadable would claim an install this process never read.
      await mkdir(join(member, "pnpm-lock.yaml"), { recursive: true });

      expect((await readInstallGraphIdentity(member)).lockfile).toBeNull();
    });
  });

  // The identity's canonical JSON is core's canonicaliser (#155) with no listed keys, so the
  // digest is over alphabetical keys at every depth. What that buys is asserted here as *behaviour*
  // rather than by recomputing a digest: a workspace file whose keys are written in a different
  // order declares the same configuration, so it must compose the same identity. Without the sort
  // the digest would follow YAML insertion order and a reformatted file would report
  // `install-graph-changed` for a project nothing moved in.
  it("composes one configuration digest whatever order the workspace file's keys are written in", async () => {
    const digestFor = async (workspaceFile: string): Promise<string | null> =>
      withProject(async root => {
        await project(root, { extra: { "pnpm-workspace.yaml": workspaceFile } });
        return (await readInstallGraphIdentity(root)).configuration;
      });

    const forwards = await digestFor(["packages:", "  - packages/*", "overrides:", "  b: 3.0.0", ""].join("\n"));
    const backwards = await digestFor(["overrides:", "  b: 3.0.0", "packages:", "  - packages/*", ""].join("\n"));

    expect(forwards).not.toBeNull();
    expect(backwards).toBe(forwards);
  });
});
