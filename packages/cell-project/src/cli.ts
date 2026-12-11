#!/usr/bin/env node
/**
 * `fgc-cell` — the three verbs #99 asks a project to be able to run.
 *
 * Decision source: GitHub Issue #99
 * (https://github.com/MangMax/forguncy-react-workspace/issues/99).
 *
 * ```
 * fgc-cell build  [--project <dir>] [--out <dir>] [--json]
 * fgc-cell plan   [--project <dir>] [--port <module>] [--overwrite force] [--json]
 * fgc-cell sync   --port <module> [--project <dir>]
 *                  [--on-transport-failure stop|continue] [--on-failed-run stop|continue] [--json]
 * ```
 *
 * ## Why a `.ts` file is the bin
 *
 * Every package here ships source, and the repository's floor is Node 24, which strips erasable
 * type annotations itself. A `.ts` bin therefore runs without a build step and — the part that
 * matters — imports the workspace packages through the *project's* installed links, so the CLI
 * executes the same source `build`/`plan`/`sync` describe rather than a copy in `dist/`.
 *
 * ## Why `sync` has no default port
 *
 * The inspection client only reads project identity. An authorized sync connection is the caller's.
 * `--port ./mcp-port.mjs` imports a module whose default export (or named `port`) is a
 * `ForguncySyncPort`. Requiring it makes "sync without a designer" impossible to express, and the
 * argument's absence is a usage error rather than a silent dry run that looks like a deployment.
 *
 * ## Exit codes
 *
 * `0` — the verb did what it says (`build` compiled every Cell; `plan` produced a plan, even one
 * that holds every target; `sync` reports every target as `written` or `unchanged`).
 * `1` — the verb refused or failed: `build` with a rejected Cell, `plan` with a Cell it could not
 * plan, `sync` with any target that was not written and was not already correct (a refusal, a
 * failed run, a target never attempted, a transport failure), or a usage error. A refusal is
 * printed in full and then affects the code, never swallowed into a zero exit.
 */

import { specialistFiles } from "./skill-files.ts";
import { realpathSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ForguncyConfigError } from "@forguncy-react-workspace/core";
import type { CellOverwritePolicy, ForguncySyncPort } from "@forguncy-react-workspace/mcp-sync";
import { FORGUNCY_SYNC_PORT_METHODS } from "@forguncy-react-workspace/mcp-sync";

import {
  buildProject,
  compileProject,
  formatProjectBuildReport,
  formatProjectSyncPlan,
  formatProjectSyncReport,
  planProject,
  planProjectAgainstPort,
  syncProject,
} from "./index.ts";
import { restoreExtension } from "./restore-extension.ts";
import { recordStaticAsset, planStaticAssets, deployStaticAsset } from "./static-assets.ts";
import { formatStaticAsset } from "./static-preflight.ts";
import { designerPathIdentity } from "./designer-path.ts";

const QUICKSTART = "Quickstart (two-file example): https://github.com/MangMax/forguncy-react-workspace#试用全局-cli";

const USAGE = `fgc-cell — build, inspect and sync a Forguncy React Cell project.

${QUICKSTART}

  fgc-cell designer inspect [--endpoint <MCP URL>] [--expected-project <absolute path>]
                            [--timeout-ms <100-10000>] [--json]
      Identify a designer without a Cell project or port module. Give an exact MCP URL,
      or on Windows discover listeners of running Forguncy processes. Read-only.
      Exit 0 means exactly one verified match for --expected-project. The report
      includes the reason whenever the target could not be selected.

  fgc-cell init [--project <dir>]
      Create App.tsx and forguncy.config.mjs in a new Cell project.

  fgc-cell init-page-runtime --project <empty-dir>
      Scaffold an optional multi-entry frontend extension and thin Cell adapters.
      Run npm install and npm run build in the new directory. Local files only.

  fgc-cell restore-extension --library <id> --port <module> [--replace-version <installed-version>] [--project <dir>] [--json]
      Restore a repository-managed ZIP. Replacement requires the observed installed version.

  fgc-cell record-static --asset <id> [--project <dir>] [--json]
      Record the files of a built asset under assets/<id>/dist.
  fgc-cell plan-static [--user-file <UserFile directory>] [--project <dir>] [--json]
      Compare recorded files with the build and optionally the deployed version.
  fgc-cell deploy-static --asset <id> --user-file <UserFile directory> [--project <dir>] [--json]
      Install a verified immutable version under UserFile/fgc-cell/assets/<id>/<version>.
  --user-file <dir>       plan and sync: inspect the selected designer project's UserFile directory.

  fgc-cell install-skill [--project <dir>]
      Install all three Forguncy Agent Skills in the project's .agents/skills directory.

  fgc-cell inspect-deployment --expected-project <absolute path> --port <module>
                   [--remote <name>] [--commit <full-sha>] [--project <dir>] [--library <id>] [--json]
      Inspect the live target and its recorded release against worktree HEAD or the selected commit.

  fgc-cell deliver --branch <branch> --message <commit message> --source <repo-relative file> [--source <file> ...]
                   --expected-project <absolute path> --port <module> [same project and artifact options as release]
      Publish selected worktree files to the remote branch before verified release.

  fgc-cell release --branch <branch> --commit <full-sha> --expected-project <absolute path>
                   --port <module> [--remote <name>] [--project <dir>] [--user-file <dir>] [--json]
                   [--library <managed-id> --build-script <script> [--replace-version <old>]] [--adopt-existing]
      Fetch the branch (default remote: origin), install locked dependencies in a clean checkout,
      and verify the selected library or declared Cells against designer read-back.
      --adopt-existing records a matching rebuild for existing artifacts without modifying the Designer.

  fgc-cell build  [--project <dir>] [--out <dir>] [--json]
      Compile every declared Cell and write the artifacts + manifest under --out
      (default: .fgc/build). Makes no remote call.

  fgc-cell plan   [--project <dir>] [--port <module>] [--overwrite <policy>]
                  [--restore | --restore-all] [--json]
      Report what a sync would do. Without --port all checks run locally. With --port,
      the project identity, save status, extension listing and targets are read-only.
      --restore/--restore-all plan the same overwrite a sync under those flags would perform.

  fgc-cell sync   --port <module> [--project <dir>] [--on-transport-failure <stop|continue>]
                  [--on-failed-run <stop|continue>] [--restore | --restore-all] [--json]
      Write the compiled Cells through the supplied port, save if needed, and generate
      a page locator. The command requires an explicit port and never starts a designer.
      By default a target that diverged from the
      repository declaration — edited code, or an edited declared binding — is REFUSED and
      reported field by field. --restore overwrites the declared bindings from the repository
      but preserves the eventHandlers command body; --restore-all additionally clears that body.

  --overwrite <policy>   preserve-designer-edits (default) | force. Applies to plan and sync;
                         mutually exclusive with --restore/--restore-all.
  --restore              overwrite declared bindings from the repo, keep event command bodies.
  --restore-all          overwrite declared bindings and clear event command bodies.
  --project <dir>        Project root. Defaults to the current directory.
  --out <dir>            build: output directory. Defaults to .fgc/build.
  --json                 Print the machine-readable report instead of the prose one.
  -h, --help             Print this usage. Works after the subcommand too.

A --port module exports a ForguncySyncPort as its default export or as \`port\`.
`;

interface ParsedArguments {
  readonly command: string | undefined;
  readonly options: Readonly<Record<string, string | boolean>>;
  readonly sources: readonly string[];
}

const BOOLEAN_OPTIONS = new Set(["json", "restore", "restore-all", "adopt-existing", "help"]);
const VALUE_OPTIONS = new Set(["asset", "user-file", "library", "replace-version", "project", "out", "port", "overwrite", "on-transport-failure", "on-failed-run", "branch", "commit", "source", "message", "remote", "build-script", "endpoint", "expected-project", "timeout-ms"]);

/**
 * The options each verb actually reads. An option another verb owns is refused rather than
 * silently ignored: `--out` on `sync` would otherwise exit 0 while writing nothing where the
 * caller asked, which is the same fail-open shape as a misspelt flag — with a valid spelling.
 */
const COMMAND_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  "designer inspect": new Set(["endpoint", "expected-project", "timeout-ms", "json", "help"]),
  init: new Set(["project", "help"]),
  "init-page-runtime": new Set(["project", "help"]),
  "restore-extension": new Set(["library", "replace-version", "port", "project", "json", "help"]),
  "record-static": new Set(["project", "asset", "json", "help"]),
  "plan-static": new Set(["project", "user-file", "json", "help"]),
  "deploy-static": new Set(["project", "asset", "user-file", "json", "help"]),
  build: new Set(["project", "out", "json", "help"]),
  plan: new Set(["project", "port", "user-file", "overwrite", "restore", "restore-all", "json", "help"]),
  deliver: new Set(["project", "branch", "source", "message", "remote", "build-script", "library", "replace-version", "expected-project", "port", "json", "user-file", "help"]),
  release: new Set(["project", "branch", "commit", "remote", "build-script", "library", "replace-version", "expected-project", "port", "json", "user-file", "adopt-existing", "help"]),
  "inspect-deployment": new Set(["project", "commit", "remote", "library", "expected-project", "port", "json", "help"]),
  sync: new Set(["project", "port", "user-file", "overwrite", "restore", "restore-all", "on-transport-failure", "on-failed-run", "json", "help"]),
};

class UsageError extends Error {
  readonly code = "usage-error";
}

/**
 * Parses `argv` against a whitelist.
 *
 * Unknown options are refused rather than ignored: a misspelt `--overwrite` would otherwise leave
 * the default policy in place while the caller believed they had forced a write — the same
 * fail-open shape the dependency-selection CLI's own parser records, arriving with worse
 * consequences here.
 */
function parseArguments(argv: readonly string[]): ParsedArguments {
  const [command, ...rest] = argv[0] === "designer" && argv[1] === "inspect"
    ? ["designer inspect", ...argv.slice(2)]
    : argv;
  const options: Record<string, string | boolean> = {};
  const sources: string[] = [];

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === undefined) continue;
    if (!token.startsWith("--")) {
      throw new UsageError(`Unexpected argument "${token}".`);
    }
    // Split on the FIRST `=` only: `--project=a=b` names the directory `a=b`, and splitting
    // on every `=` would silently truncate the value to `a`.
    const body = token.slice(2);
    const equalsAt = body.indexOf("=");
    const name = equalsAt === -1 ? body : body.slice(0, equalsAt);
    const inline = equalsAt === -1 ? undefined : body.slice(equalsAt + 1);
    if (name === "" || (!BOOLEAN_OPTIONS.has(name) && !VALUE_OPTIONS.has(name))) {
      throw new UsageError(`Unknown option "--${name}". Known options: ${[...BOOLEAN_OPTIONS, ...VALUE_OPTIONS].map(option => `--${option}`).join(", ")}.`);
    }
    if (BOOLEAN_OPTIONS.has(name)) {
      if (inline !== undefined && inline !== "true" && inline !== "false") {
        throw new UsageError(`--${name} accepts only "true" or "false"; received ${JSON.stringify(inline)}.`);
      }
      options[name] = inline !== "false";
      continue;
    }
    if (inline !== undefined && inline === "") {
      throw new UsageError(`--${name} needs a non-empty value.`);
    }
    const value = inline ?? rest[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new UsageError(`--${name} needs a value.`);
    }
    if (inline === undefined) index += 1;
    options[name] = value;
    if (name === "source") sources.push(value);
  }

  return { command, options, sources };
}

/** Refuses options the command never reads, naming the ones it does. */
function enforceCommandOptions(command: string, options: ParsedArguments["options"]): void {
  const allowed = COMMAND_OPTIONS[command];
  if (allowed === undefined) {
    return;
  }
  const refused = Object.keys(options).filter(name => !allowed.has(name));
  if (refused.length > 0) {
    throw new UsageError(
      `"${command}" does not accept ${refused.map(name => `--${name}`).join(", ")}. Its options: ${[...allowed].filter(name => name !== "help").map(name => `--${name}`).join(", ")}.`,
    );
  }
}

function requireValue(options: ParsedArguments["options"], name: string): string {
  const value = options[name];
  if (typeof value !== "string") {
    throw new UsageError(`--${name} is required for this command.`);
  }
  return value;
}

function overwritePolicy(options: ParsedArguments["options"]): CellOverwritePolicy | undefined {
  const value = options["overwrite"];
  if (value === undefined) return undefined;
  if (value !== "preserve-designer-edits" && value !== "force") {
    throw new UsageError(`--overwrite accepts "preserve-designer-edits" or "force"; received ${JSON.stringify(value)}.`);
  }
  return value;
}

function failurePolicy(options: ParsedArguments["options"], name: string): "stop" | "continue" | undefined {
  const value = options[name];
  if (value === undefined) return undefined;
  if (value !== "stop" && value !== "continue") {
    throw new UsageError(`--${name} accepts "stop" or "continue"; received ${JSON.stringify(value)}.`);
  }
  return value;
}

/**
 * The sync overwrite policy, resolved from the restore flags.
 *
 * `--restore` and `--restore-all` are boolean flags rather than a `--overwrite` value because they
 * are #179's user-facing verbs and mean something narrower than `force` — and because a caller
 * reaching for one should not have to know the policy enum. They are mutually exclusive, and
 * exclusive with `--overwrite force` on the same command: passing both is a contradiction about
 * what the sync may destroy, so it is refused rather than resolved by precedence.
 */
function syncOverwritePolicy(options: ParsedArguments["options"]): CellOverwritePolicy | undefined {
  const restore = options["restore"] === true;
  const restoreAll = options["restore-all"] === true;
  const overwrite = overwritePolicy(options);
  if (restore && restoreAll) {
    throw new UsageError(`--restore and --restore-all are mutually exclusive: one keeps the event command bodies, the other clears them.`);
  }
  if ((restore || restoreAll) && overwrite !== undefined) {
    throw new UsageError(`--restore/--restore-all cannot be combined with --overwrite: they are different decisions about what the sync may overwrite.`);
  }
  if (restoreAll) return "restore-all";
  if (restore) return "restore";
  return overwrite;
}

/**
 * The port a `--port` module exports.
 *
 * Loaded through `pathToFileURL` rather than a bare import so a project-relative path works, and
 * checked for the methods the flow needs — a module that happens to export an object is not a port,
 * and letting the sync fail on the first missing method would report a transport error for what is
 * a wiring mistake.
 *
 * The method list is `mcp-sync`'s (`FORGUNCY_SYNC_PORT_METHODS`, #157), not a copy: a hand-written
 * list here would let a method added to the port contract go unchecked, and the first symptom would
 * be a sync that fails deep in the flow instead of at the wiring.
 */
async function loadPort(specifier: string, projectRoot: string): Promise<ForguncySyncPort> {
  const absolute = resolve(projectRoot, specifier);
  const module = (await import(pathToFileURL(absolute).href)) as {
    readonly default?: unknown;
    readonly port?: unknown;
  };
  const candidate = module.port ?? module.default;
  const required = FORGUNCY_SYNC_PORT_METHODS;
  if (typeof candidate !== "object" || candidate === null) {
    throw new UsageError(
      `The module at ${absolute} exports no port. Export a ForguncySyncPort as \`default\` or as \`port\`.`,
    );
  }
  const missing = required.filter(method => typeof (candidate as Record<string, unknown>)[method] !== "function");
  if (missing.length > 0) {
    throw new UsageError(
      `The module at ${absolute} is not a ForguncySyncPort: it has no ${missing.join(", ")}. The ${String(required.length)} port methods are the sync's whole designer surface.`,
    );
  }
  return candidate as ForguncySyncPort;
}

/** Prints a machine-readable report, and nothing else, so a caller can pipe it. */
function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function runDesignerInspect(options: ParsedArguments["options"]): Promise<number> {
  const rawEndpoint = options.endpoint;
  let endpoint: URL | undefined;
  if (typeof rawEndpoint === "string") {
    try {
      endpoint = new URL(rawEndpoint);
    } catch {
      throw new UsageError("--endpoint must be an absolute HTTP or HTTPS MCP URL.");
    }
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash) {
      throw new UsageError("--endpoint must be an absolute HTTP or HTTPS MCP URL without credentials or a fragment.");
    }
  }
  const expectedProject = typeof options["expected-project"] === "string" ? options["expected-project"] : undefined;
  if (expectedProject !== undefined && designerPathIdentity(expectedProject) === null) {
    throw new UsageError("--expected-project must be the absolute project path on the designer machine.");
  }
  const timeoutOption = options["timeout-ms"];
  const timeoutMs = timeoutOption === undefined ? 2_000 : Number(timeoutOption);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 10_000) {
    throw new UsageError("--timeout-ms must be an integer between 100 and 10000.");
  }
  const { inspectDesigner, formatDesignerInspection } = await import("./designer-inspect.ts");
  const report = await inspectDesigner({ endpoint, expectedProject, timeoutMs });
  if (options.json === true) printJson({ command: "designer inspect", ...report });
  else process.stdout.write(`${formatDesignerInspection(report)}\n`);
  return report.selection.state === "matched" ? 0 : 1;
}

async function runBuild(options: ParsedArguments["options"]): Promise<number> {
  const root = resolve(requireValueProject(options));
  const out = typeof options.out === "string" ? options.out : undefined;
  const report = await buildProject({ root, ...(out === undefined ? {} : { outDir: out }) });

  if (options.json === true) {
    printJson({ command: "build", ...report });
  } else {
    process.stdout.write(`${formatProjectBuildReport(report)}\n`);
  }

  const rejected = report.cells.filter(cell => cell.status === "rejected");
  if (rejected.length > 0) {
    process.stderr.write(
      `Build refused: ${rejected.length} of ${report.cells.length} Cell(s) did not compile (${rejected.map(cell => cell.cellId).join(", ")}). Nothing was deployed; this command never deploys.\n`,
    );
    return 1;
  }
  return 0;
}

function userFileOption(options: ParsedArguments["options"]): { userFile?: string } {
  return typeof options["user-file"] === "string" ? { userFile: resolve(options["user-file"]) } : {};
}

async function runPlan(options: ParsedArguments["options"]): Promise<number> {
  // Everything the command line carries is validated BEFORE the project is compiled: a bad
  // flag must fail fast rather than after a full compile, and `--port` is loaded first for the
  // same reason — a wiring mistake is cheaper to report before the build runs.
  const root = resolve(requireValueProject(options));
  // `plan` accepts --restore/--restore-all too: it reports what a sync under that policy would
  // do, and refusing them here would make the two verbs disagree about the same overwrite
  // decision.
  const overwrite = syncOverwritePolicy(options);
  const portSpecifier = options.port;
  const port = typeof portSpecifier === "string" ? await loadPort(portSpecifier, root) : undefined;

  const build = await compileProject({ root, write: false });
  const planOptions = { ...(overwrite === undefined ? {} : { overwrite }), ...userFileOption(options) };
  const plan =
    port !== undefined && typeof portSpecifier === "string"
      ? await planProjectAgainstPort(build, {
          ...planOptions,
          port,
          portDescription: `--port ${portSpecifier}`,
        })
      : planProject(build, planOptions);

  if (options.json === true) {
    printJson({ command: "plan", ...plan.report });
  } else {
    process.stdout.write(`${formatProjectSyncPlan(plan.report)}\n`);
  }

  // A plan holding every target is a *successful* plan — it is an answer, not a failure. Only a
  // Cell that could not be planned at all (a rejected compile) is an error, and that threw above.
  return 0;
}

async function runSync(options: ParsedArguments["options"]): Promise<number> {
  // Flags and the port are validated before anything is compiled — see `runPlan`.
  const root = resolve(requireValueProject(options));
  const portSpecifier = requireValue(options, "port");
  const overwrite = syncOverwritePolicy(options);
  const onTransportFailure = failurePolicy(options, "on-transport-failure");
  const onFailedRun = failurePolicy(options, "on-failed-run");
  const port = await loadPort(portSpecifier, root);

  // The build is in memory: `sync` compiles from the project's source rather than trusting a file
  // a previous run may have left, so what it writes is what this project compiles to now.
  const build = await compileProject({ root, write: false });
  const report = await syncProject(build, {
    ...userFileOption(options),
    port,
    portDescription: `--port ${portSpecifier}`,
    ...(overwrite === undefined ? {} : { overwrite }),
    ...(onTransportFailure === undefined ? {} : { onTransportFailure }),
    ...(onFailedRun === undefined ? {} : { onFailedRun }),
  });

  if (options.json === true) {
    printJson({ command: "sync", ...report });
  } else {
    process.stdout.write(`${formatProjectSyncReport(report)}\n`);
  }

  // A target that was not written and was not already correct is a sync that did *not* happen —
  // refused, failed, never attempted, or a transport failure. It is a result rather than a crash,
  // so it is reported fully and then affects the exit code, which is what lets a pipeline notice.
  const incomplete = report.cells.filter(cell => cell.status !== "written" && cell.status !== "unchanged");
  return incomplete.length === 0 && report.designer.block === null ? 0 : 1;
}

/** The project root, from `--project` or the process's own directory. */
function requireValueProject(options: ParsedArguments["options"]): string {
  const value = options.project;
  return typeof value === "string" ? value : process.cwd();
}

async function runInit(options: ParsedArguments["options"]): Promise<number> {
  enforceCommandOptions("init", options);
  const project = resolve(requireValueProject(options));
  await mkdir(project, { recursive: true });
  const entries = await readdir(project);
  if (entries.some(name => /^forguncy\.config\.(ts|mts|js|mjs)$/i.test(name))) {
    throw new UsageError("A Cell project already exists here. Use its configuration.");
  }
  const entry = resolve(project, "App.tsx");
  const source = 'export function App() {\n  return <p>你好，活字格</p>;\n}\n';
  try {
    await writeFile(entry, source, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (await readFile(entry, "utf8") !== source) throw new UsageError("App.tsx already exists; choose a new project directory.");
  }
  const config = {
    runtime: { forguncyVersion: "12.0.102", projectAlias: "hello" },
    cells: { hello: { entry: "./App.tsx", target: { pageName: "首页", cell: "B2" } } },
  };
  await writeFile(resolve(project, "forguncy.config.mjs"), `export default ${JSON.stringify(config, null, 2)};\n`, { flag: "wx" });
  process.stdout.write(`Initialized ${project}. Set the target page and cell in forguncy.config.mjs before sync.\n`);
  return 0;
}

async function initPageRuntime(options: ParsedArguments["options"]): Promise<number> {
  if (typeof options.project !== "string") throw new UsageError("init-page-runtime requires --project <empty-dir>.");
  const root = resolve(requireValueProject(options));
  const resources = await specialistFiles();
  const skill = "skills/forguncy-frontend-library/";
  const prefix = skill + "assets/page-runtime-template/";
  const files = Object.entries(resources).filter(([path]) => path.startsWith(prefix))
    .map(([path, data]) => [path.slice(prefix.length), data] as const);
  if (!files.length) throw new Error("Missing page runtime template.");
  for (const script of ["validate_package.mjs", "pack_package.mjs"]) {
    const data = resources[skill + "scripts/" + script];
    if (!data) throw new Error("Missing " + script);
    files.push(["tooling/" + script, data]);
  }
  await mkdir(root, { recursive: true });
  if ((await readdir(root)).length) throw new UsageError("Choose an empty directory for the page runtime.");
  for (const [path, data] of files) {
    const file = resolve(root, path);
    await mkdir(resolve(file, ".."), { recursive: true });
    await writeFile(file, Buffer.from(data, "base64"), { flag: "wx" });
  }
  process.stdout.write("Edit page-runtime.json, then run npm install and npm run build in " + root + "\n");
  return 0;
}

async function runInstallSkill(options: ParsedArguments["options"]): Promise<number> {
  if (Object.keys(options).some(name => name !== "project")) {
    throw new UsageError("install-skill accepts only --project <dir>.");
  }
  const project = requireValueProject(options);
  const pending: { target: string; source: Buffer }[] = [];
  const files = new Map<string, Buffer>();
  for (const file of [
    "references/collaboration.md",
    "references/designer-target-and-baseline.md",
    "references/extension-assets.md",
    "references/permissions-and-delivery.md",
    "references/page-load-performance.md",
    "references/runtime-acceptance.md",
    "references/static-assets.md",
    "scripts/compare-cell-code.mjs",
    "SKILL.md",
  ]) {
    const path = `skills/using-forguncy-react/${file}`;
    const source = await readFile(new URL(`../../${path}`, import.meta.url)).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return readFile(new URL(`../../../${path}`, import.meta.url));
    });
    files.set(path, source);
  }
  for (const [path, contents] of Object.entries(await specialistFiles())) {
    files.set(path, Buffer.from(contents, "base64"));
  }
  for (const [path, source] of files) {
    const target = resolve(project, ".agents", path);
    const existing = await readFile(target).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (existing && !existing.equals(source)) throw new UsageError(`A different Skill already exists at ${target}.`);
    if (!existing) pending.push({ target, source });
  }
  for (const { target, source } of pending) {
    await mkdir(resolve(target, ".."), { recursive: true });
    try {
      await writeFile(target, source, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !(await readFile(target)).equals(source)) throw error;
    }
  }
  const directory = resolve(project, ".agents/skills");
  process.stdout.write(`${pending.length ? "Installed" : "Already installed:"} 3 Forguncy Skills in ${directory}\n`);
  return 0;
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    process.stdout.write(USAGE);
    return 0;
  }
  // `-h` is the short spelling of the boolean `--help`; normalizing it here keeps the parser's
  // `--`-prefixed grammar intact.
  const normalized = argv.map(token => (token === "-h" ? "--help" : token));
  let parsed: ParsedArguments;
  try {
    parsed = parseArguments(normalized);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n\n${USAGE}`);
      return 1;
    }
    throw error;
  }

  try {
    // `--help` on a subcommand prints the same usage the bare one does — a person asking for
    // help must never pay for a compile to get it.
    if (parsed.command !== undefined && parsed.options.help === true) {
      process.stdout.write(USAGE);
      return 0;
    }
    switch (parsed.command) {
      case "designer inspect":
        enforceCommandOptions(parsed.command, parsed.options);
        return await runDesignerInspect(parsed.options);
      case "init":
        return await runInit(parsed.options);
      case "init-page-runtime":
        enforceCommandOptions(parsed.command, parsed.options);
        return await initPageRuntime(parsed.options);
      case "record-static":
      case "plan-static":
      case "deploy-static": {
        const { command, options } = parsed;
        enforceCommandOptions(command, options);
        const root = resolve(requireValueProject(options));
        let rows;
        if (command === "plan-static") {
          rows = planStaticAssets(root, userFileOption(options).userFile);
        } else {
          const id = requireValue(options, "asset");
          const report = command === "record-static"
            ? await recordStaticAsset(root, id)
            : await deployStaticAsset(root, id, resolve(requireValue(options, "user-file")));
          rows = [report];
        }
        if (options.json) printJson({ command, staticAssets: rows });
        else process.stdout.write(rows.length ? rows.map(formatStaticAsset).join("\n") + "\n" : "No static assets declared.\n");
        return 0;
      }
      case "inspect-deployment": {
        const { command, options } = parsed;
        enforceCommandOptions(command, options);
        const root = resolve(requireValueProject(options));
        const expectedProject = requireValue(options, "expected-project");
        const port = await loadPort(requireValue(options, "port"), root);
        const { inspectDeployment, formatDeploymentInspection } = await import("./inspect-deployment.ts");
        const report = await inspectDeployment({ root, expectedProject, port,
          remote: typeof options.remote === "string" ? options.remote : "origin",
          commit: typeof options.commit === "string" ? options.commit : undefined,
          library: typeof options.library === "string" ? options.library : undefined });
        if (options.json) printJson({ command, ...report });
        else process.stdout.write(formatDeploymentInspection(report) + "\n");
        return report.allowed ? 0 : 1;
      }
      case "deliver":
      case "release": {
        const { options, command } = parsed;
        enforceCommandOptions(command, options);
        const root = resolve(requireValueProject(options));
        const branch = requireValue(options, "branch");
        if (/^(?:fgc-deployments|fgc-deployment-locks)(?:\/|$)/.test(branch)) {
          throw new UsageError("Select a source branch outside the reserved deployment ledger namespaces.");
        }
        const expectedProject = requireValue(options, "expected-project");
        const library = typeof options.library === "string" ? {
          id: options.library, script: requireValue(options, "build-script"),
          replaceVersion: typeof options["replace-version"] === "string" ? options["replace-version"] : undefined,
        } : undefined;
        if (!library && (options["build-script"] || options["replace-version"])) throw new UsageError("--build-script and --replace-version require --library.");
        if (library && options["user-file"]) throw new UsageError("--user-file applies to Cell releases.");
        const port = await loadPort(requireValue(options, "port"), root);
        const { releaseProject } = await import("./release.ts");
        const remote = typeof options.remote === "string" ? options.remote : "origin";
        const releaseOptions = { root, branch, remote, expectedProject, port, library, ...userFileOption(options) };
        if (command === "release") {
          const result = await releaseProject({ ...releaseOptions, commit: requireValue(options, "commit"), adoptExisting: options["adopt-existing"] === true });
          printJson({ command, ...result });
          return result.verified ? 0 : 1;
        }
        if (!designerPathIdentity(expectedProject)) throw new UsageError("Supply an absolute --expected-project path.");
        const { deliverSource } = await import("./deliver-source.ts");
        const { inspectDeployment } = await import("./inspect-deployment.ts");
        const inspection = await inspectDeployment({ root, remote, expectedProject, port, library: library?.id });
        if (!inspection.allowed) {
          printJson({ command, inspection, verified: false });
          return 1;
        }
        const delivery = await deliverSource({ root, remote, branch, files: parsed.sources, message: requireValue(options, "message") });
        try {
          const result = await releaseProject({ ...releaseOptions, commit: delivery.commit, authorCommit: inspection.candidate });
          printJson({ command, delivery, ...result });
          return result.verified ? 0 : 1;
        } catch (error) {
          printJson({ command, delivery, verified: false, error: error instanceof Error ? error.message : String(error) });
          return 1;
        }
      }
      case "restore-extension": {
        enforceCommandOptions("restore-extension", parsed.options);
        const root = resolve(requireValueProject(parsed.options));
        const libraryId = requireValue(parsed.options, "library");
        const port = await loadPort(requireValue(parsed.options, "port"), root);
        const previous = parsed.options["replace-version"];
        const report = await restoreExtension(root, libraryId, port, typeof previous === "string" ? previous : undefined);
        if (parsed.options.json) printJson(report);
        else process.stdout.write([report.libraryId + "@" + report.version + ": " + report.status, ...report.warnings,
          ...(report.requiresRegenerate ? ["Regenerate the project and verify in a new page session."] : [])].join("\n") + "\n");
        return 0;
      }
      case "install-skill":
        return await runInstallSkill(parsed.options);
      case "build":
        enforceCommandOptions("build", parsed.options);
        return await runBuild(parsed.options);
      case "plan":
        enforceCommandOptions("plan", parsed.options);
        return await runPlan(parsed.options);
      case "sync":
        enforceCommandOptions("sync", parsed.options);
        return await runSync(parsed.options);
      case undefined:
        process.stderr.write(USAGE);
        return 1;
      default:
        process.stderr.write(`Unknown command "${parsed.command}".\n\n${USAGE}`);
        return 1;
    }
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n`);
      return 1;
    }
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    if (error instanceof ForguncyConfigError && error.codes.includes("config-file-not-found")) {
      process.stderr.write(`${QUICKSTART}\n`);
    }
    return 1;
  }
}

// Only run when executed as the entry point, so importing this module in a test does not parse
// the test runner's own argv.
//
// The comparison is on `realpath`: a package manager's `node_modules/.bin` shim invokes this file
// through a *relative* spelling and an intermediate path, so a plain `import.meta.url` equality
// missed on every `fgc-cell` invocation that did not name the absolute path — the command printed
// nothing and exited 0, which is the failure that looks like success.
if (process.argv[1] !== undefined) {
  // `realpathSync` throws ENOENT when argv[1] names something that is not a file — which is
  // exactly what happens when a test runner or a bundler imports this module in-process. That
  // is a non-invocation, not a crash: the guard exists to skip main, and failing to resolve the
  // comparison path is the same answer.
  try {
    const invoked = realpathSync(process.argv[1]);
    const self = realpathSync(fileURLToPath(import.meta.url));
    if (invoked === self) {
      process.exitCode = await main(process.argv.slice(2));
    }
  } catch {
    // Not an executable invocation — nothing to run.
  }
}

export { main };
