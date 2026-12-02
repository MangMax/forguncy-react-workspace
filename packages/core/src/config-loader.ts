/**
 * Loading `forguncy.config.ts` without standing up a second config runtime.
 *
 * Governing Spec Issue: #26 — https://github.com/Mang-X/forguncy-react-workspace/issues/26
 * Implementation Issue: #28.
 *
 * The rule this file exists to obey: the config is plain project code, so it must
 * be loaded by the *host's* module runtime, not by a bespoke TypeScript config
 * transpiler bolted on here. Two host shapes therefore have to work:
 *
 * - **Vite+ / local dev (#23)** — the project's `vite.config.ts` imports
 *   `forguncy.config.ts` itself, so Vite+ bundles and loads it with the very same
 *   runtime it already uses for its own config. Nothing in this file runs, and
 *   the dev harness's Cell seam (`dev-harness`'s `cell-plugin.ts`) receives the
 *   already-evaluated object.
 * - **MCP sync / CLI (#20)** — there is no Vite process, so the config has to be
 *   imported directly. That is what `loadForguncyConfig` is for: it resolves the
 *   file and hands it to the host's own ESM loader (`loadModule`), which defaults
 *   to a content-stamped dynamic `import()` and can be replaced by a host that
 *   already has a richer config loader (Vite+'s `loadConfigFromFile`, for
 *   instance) instead of this package shipping one.
 *
 * The default loader's freshness guarantee is scoped to the **config file's own
 * bytes** — see `importForguncyConfigModule`. Native ESM caches by URL and this
 * file deliberately does not ship a bundler, so a module the config *imports*
 * keeps its own URL and its own cache entry. A long-lived host (#20's MCP
 * server, a watch-mode CLI) that allows its config to import project files
 * (`import { cells } from "./config/cells.js"`) must therefore supply a
 * `loadModule` with module-graph invalidation whenever those files may change
 * under it; the default loader is for one-shot processes and configs whose
 * imports are stable for the life of the process.
 *
 * In both shapes the resulting document goes through exactly one normalization
 * path — `createCellRegistry` — so "which entry is which Forguncy Cell" has one
 * answer.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  createCellRegistry,
  ForguncyConfigError,
} from "./cell-registry.ts";
import type { CellRegistry, ConfigDiagnostic, CreateCellRegistryOptions } from "./cell-registry.ts";
import { FORGUNCY_CONFIG_FILE_CANDIDATES } from "./forguncy-config.ts";

/**
 * Loads a config module and returns whatever it exported.
 *
 * The seam exists so a host can supply *its* loader. `MCP sync` has no reason to
 * reimplement TypeScript handling if the host already provides it, and no second
 * loader should ever be invented when one is available.
 */
export type ForguncyConfigModuleLoader = (configFile: string) => unknown;

/**
 * The default loader: the importing runtime's own ESM loader, stamped with the
 * config's content hash.
 *
 * Correct for `.ts` whenever the host already strips/transpiles types (the Vite+
 * runner, or Node's own type stripping) — which is the same condition under which
 * the project's `vite.config.ts` would load. It is deliberately not a
 * transpiler: if a host cannot import a `.ts` config, that host should pass
 * `loadModule`.
 *
 * **Freshness contract — the config file's bytes only, and this is the whole
 * contract.** Native `import()` caches by URL. Appending the *config file's*
 * content hash makes every call observe that file's current content, while an
 * unchanged file still resolves to a cached module and costs nothing.
 *
 * What it does **not** cover, stated as an obligation rather than a footnote:
 * modules the config itself imports keep their own URLs and the host runtime's
 * cache, so an edit to `./config/cells.js` is invisible to this loader — the
 * config's hash has not changed, and even when it has, the child module is
 * reused from cache. A long-lived host (#20's MCP server, a watch-mode CLI)
 * whose config imports project files that can change under it **must** pass its
 * own `loadModule` with module-graph invalidation — Vite+'s `loadConfigFromFile`
 * reloads its module graph exactly this way, by bundling. This package ships no
 * bundler: inventing a second one here is precisely what "the config is loaded
 * by the host's module runtime" forbids.
 */
export const importForguncyConfigModule: ForguncyConfigModuleLoader = configFile => {
  const url = pathToFileURL(configFile).href;

  let content: Buffer;
  try {
    content = readFileSync(configFile);
  } catch {
    // Unreadable or missing: let the import itself report the failure, exactly
    // as a plain `import()` would, so the diagnostic path is unchanged.
    return import(url);
  }

  const stamp = createHash("sha256").update(content).digest("hex").slice(0, 16);
  return import(`${url}?t=${stamp}`);
};

export interface FindForguncyConfigFileOptions {
  /** Absolute project root the config is resolved against. */
  readonly root: string;
  /** Explicit config file, absolute or relative to `root`. */
  readonly configFile?: string;
}

function isExistingFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

/**
 * Locates the config file.
 *
 * Returns `undefined` rather than throwing so the caller can report "not found"
 * together with the candidates it searched, which is the actionable half of the
 * message.
 */
export function findForguncyConfigFile(options: FindForguncyConfigFileOptions): string | undefined {
  const { root, configFile } = options;

  if (configFile !== undefined) {
    const absolute = isAbsolute(configFile) ? configFile : resolve(root, configFile);
    return isExistingFile(absolute) ? absolute : undefined;
  }

  for (const candidate of FORGUNCY_CONFIG_FILE_CANDIDATES) {
    const absolute = join(root, candidate);
    if (isExistingFile(absolute)) {
      return absolute;
    }
  }

  return undefined;
}

export interface LoadForguncyConfigOptions extends CreateCellRegistryOptions {
  /**
   * Explicit config file, absolute or relative to `root`.
   *
   * Omitted (the normal case) means the candidate search: `forguncy.config.ts`
   * first, then the `.mts`/`.mjs`/`.js` fallbacks.
   */
  readonly configFile?: string;
  /**
   * Overrides the module loader. Defaults to `importForguncyConfigModule`.
   *
   * The default's freshness guarantee covers the config file's own bytes only —
   * see that loader's contract. **A long-lived host whose config imports project
   * files that may change while the process runs must pass a `loadModule` with
   * module-graph invalidation** (Vite+'s `loadConfigFromFile`, a watch-mode
   * bundler); otherwise an edit to an imported module is silently invisible and
   * the caller keeps loading the previous document.
   */
  readonly loadModule?: ForguncyConfigModuleLoader;
}

function describeCause(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

/**
 * Resolves, loads, validates and normalizes a project config in one step.
 *
 * Everything that must be true before a Forguncy project is touched is checked
 * here, including the on-disk existence of each declared entry, so a caller that
 * receives a registry has already cleared those gates.
 */
export async function loadForguncyConfig(options: LoadForguncyConfigOptions): Promise<CellRegistry> {
  const { root, configFile, loadModule = importForguncyConfigModule } = options;
  const requireEntryFiles = options.requireEntryFiles ?? true;

  if (!isAbsolute(root)) {
    throw new ForguncyConfigError(
      [
        {
          code: "invalid-project-root",
          path: "root",
          message: `Project root must be an absolute path. Got ${JSON.stringify(root)}.`,
        },
      ],
      "forguncy.config",
    );
  }

  const resolvedFile = findForguncyConfigFile({ root, configFile });

  if (resolvedFile === undefined) {
    const searched =
      configFile === undefined
        ? `Searched ${FORGUNCY_CONFIG_FILE_CANDIDATES.join(", ")} in ${root}.`
        : `Looked for the explicitly requested file at ${resolve(root, configFile)}.`;
    const diagnostics: ConfigDiagnostic[] = [
      {
        code: "config-file-not-found",
        path: configFile ?? FORGUNCY_CONFIG_FILE_CANDIDATES[0],
        message: `No forguncy.config file found. ${searched} Create the configuration file or run from the project directory (see Spec #26).`,
      },
    ];
    throw new ForguncyConfigError(diagnostics, "forguncy.config");
  }

  let loaded: unknown;
  try {
    loaded = await loadModule(resolvedFile);
  } catch (error) {
    throw new ForguncyConfigError(
      [
        {
          code: "config-load-failed",
          path: resolvedFile,
          message: `Loading the config threw. Fix the module before retrying. Cause: ${describeCause(error)}`,
        },
      ],
      resolvedFile,
    );
  }

  const exported = (loaded as { default?: unknown } | null | undefined)?.default;

  if (exported === undefined) {
    throw new ForguncyConfigError(
      [
        {
          code: "config-missing-default-export",
          path: resolvedFile,
          message:
            'A forguncy config must export its document as the default export, e.g. `export default defineForguncyConfig({ cells: { ... } })`.',
        },
      ],
      resolvedFile,
    );
  }

  if (typeof exported === "function") {
    throw new ForguncyConfigError(
      [
        {
          code: "config-not-an-object",
          path: resolvedFile,
          message:
            "A forguncy config default export must be the config object itself, not a function. Environment-dependent config belongs in vite.config.ts.",
        },
      ],
      resolvedFile,
    );
  }

  return createCellRegistry(exported, {
    root,
    configPath: resolvedFile,
    requireEntryFiles,
    // Forwarded rather than dropped: the options type already extends
    // `CreateCellRegistryOptions`, so omitting this field silently discarded a
    // caller-supplied mapping set and compiled against the built-in default.
    ...(options.builtinExtensionMappings === undefined
      ? {}
      : { builtinExtensionMappings: options.builtinExtensionMappings }),
  });
}
