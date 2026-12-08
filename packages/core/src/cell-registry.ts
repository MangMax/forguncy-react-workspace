/**
 * The normalized Cell registry: the single answer to "which source entry is
 * which Forguncy Cell".
 *
 * Governing Spec Issue: #26 — https://github.com/Mang-X/forguncy-react-workspace/issues/26
 * Implementation Issue: #28.
 *
 * The registry exists so the compiler, the local dev harness and MCP sync never
 * each invent their own mapping. Every consumer resolves a Cell from the same
 * normalized object, and every failure mode that must happen *before* a Forguncy
 * project is touched (missing entry, duplicate target, unportable path) is
 * detected here rather than at mutation time.
 *
 * Two failure classes are kept apart on purpose:
 *
 * - **invalid configuration** — the config cannot be normalized at all; nothing
 *   downstream should run;
 * - **unknown Cell lookup** — the config is fine, the caller asked for something
 *   that is not in it. Same error type, different diagnostic code, because the
 *   fix is different.
 */

import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, win32 } from "node:path";

import {
  CELL_ALLOWED_FIELDS,
  CELL_HEIGHT_MODES,
  CELL_REFERENCE_PATTERN,
  CONFIG_ALLOWED_FIELDS,
  DEFAULT_CODE_MARKER_NAMESPACE,
  DEFAULT_DEPENDENCY_LOCK_PATH,
  DEFAULT_CELL_HEIGHT_MODE,
  DEPENDENCY_DECISION_FIELD_NAMES,
  FORGUNCY_CONFIG_SCHEMA_VERSION,
  isConfigRecord,
  LAYOUT_ALLOWED_FIELDS,
  normalizeCellReference,
  RUNTIME_ALLOWED_FIELDS,
  TARGET_LOCATOR_MODEL,
  targetLocatorKey,
} from "./forguncy-config.ts";
import type {
  CellCodeBudgetOverrides,
  CellHeightMode,
  ForguncyTargetLocator,
  TargetLocatorModel,
} from "./forguncy-config.ts";
import { validateCellBindings } from "./bindings-config.ts";
import type { BindingsConfigWarning, NormalizedCellBindings } from "./bindings-config.ts";
import { normalizeExtensionMappings } from "./extension-mappings-config.ts";
import type { NormalizedExtensionMappings } from "./extension-mappings-config.ts";
import type { ExtensionExternalMapping } from "./extension-externals.ts";
import { normalizeResolveConfig } from "./resolve-config.ts";
import type { NormalizedResolveConfig } from "./resolve-config.ts";
import { isSecretLikeKey, machineSpecificPathProblem } from "./portability.ts";

// The portability predicates moved to `portability.ts` when `resolve-config.ts` needed the
// same rule for an alias target. Re-exported rather than merely moved, so this module's
// public surface and every existing caller are unchanged: the extraction is an internal
// restructuring. See that module's header for why the shared half had to become a leaf.
export { isSecretLikeKey, machineSpecificPathProblem } from "./portability.ts";

/** Fields allowed inside a `target`. */
export const TARGET_ALLOWED_FIELDS = ["pageName", "cell"] as const;
/** Fields allowed inside an `output` override. */
export const OUTPUT_ALLOWED_FIELDS = ["codeBudgetCharacters", "justification"] as const;

/**
 * The retired spelling of {@link OUTPUT_ALLOWED_FIELDS}'s budget field, and the unit it
 * meant.
 *
 * #77 settled the unit as **characters** and renamed the field to say so. This name is
 * kept only to *refuse* it: the old field held a byte count that the probe compared
 * against bytes, and it is not convertible to the new unit (a CJK artifact's character
 * count is roughly a third of its byte count), so a config still declaring it is a
 * migration the toolchain cannot perform silently. Recognising the name turns an
 * otherwise-confusing `unknown-output-field` into a diagnostic that says what to do.
 */
export const RETIRED_OUTPUT_BUDGET_FIELD = "codeBudgetBytes" as const;

/** Logical Cell id: stable across file moves, so it is an identifier, not a path. */
export const CELL_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

export type ConfigDiagnosticCode =
  // Document level.
  | "invalid-project-root"
  | "registry-root-mismatch"
  | "config-file-not-found"
  | "config-load-failed"
  | "config-missing-default-export"
  | "config-not-an-object"
  | "config-missing-cells"
  | "cells-not-an-object"
  | "unsupported-schema-version"
  | "unknown-config-field"
  // Extension mappings (#85).
  | "unknown-extensions-field"
  | "invalid-extension-mappings"
  | "invalid-extension-mapping"
  | "unknown-extension-mapping-field"
  | "extension-mapping-conflict"
  // Module-resolution aliases (#97).
  | "unknown-resolve-field"
  | "invalid-resolve-config"
  | "invalid-resolve-alias"
  | "unsupported-resolve-alias-pattern"
  | "nonportable-resolve-alias-target"
  | "host-module-alias-conflict"
  | "duplicate-resolve-alias"
  | "unpreservable-resolve-alias-order"
  | "unpreservable-resolve-alias-key"
  // Portability.
  | "machine-specific-path"
  | "secret-looking-field"
  | "dependency-decision-in-config"
  // Cell level.
  | "invalid-cell-id"
  | "invalid-cell-dependency-boundary"
  | "invalid-cell"
  | "unknown-cell-field"
  // Host-binding declarations (#178). Owned by `bindings-config.ts`, folded into this
  // vocabulary like the extension-mappings and resolve codes above it.
  | "invalid-bindings"
  | "unknown-bindings-field"
  | "invalid-binding-value"
  | "unknown-binding-key"
  | "duplicate-binding-name"
  | "missing-cell-entry"
  | "invalid-entry-path"
  | "entry-outside-project-root"
  | "missing-entry-file"
  | "invalid-fixture-path"
  | "missing-fixture-file"
  | "fixture-outside-project-root"
  | "missing-cell-target"
  | "invalid-target"
  | "unknown-target-field"
  | "invalid-target-page-name"
  | "invalid-target-cell"
  | "duplicate-target"
  | "locator-key-mismatch"
  // Output overrides.
  | "invalid-output-override"
  | "unknown-output-field"
  | "renamed-output-field"
  | "unjustified-output-override"
  // Layout declarations (#185). Small enough to validate beside `output` rather than in
  // a module of its own — the same call `validateOutputOverride`'s shape already makes.
  | "invalid-layout"
  | "unknown-layout-field"
  | "invalid-layout-value"
  // Runtime block.
  | "invalid-runtime-target"
  | "unknown-runtime-field"
  | "invalid-runtime-field"
  | "dependency-lock-outside-project-root"
  // Lookup.
  | "unknown-cell-id";

/**
 * One actionable problem.
 *
 * `path` is a JSON-ish location (`cells.orderList.target.cell`) so the message
 * can be pasted into a review comment without further explanation.
 */
export interface ConfigDiagnostic {
  readonly code: ConfigDiagnosticCode;
  readonly path: string;
  readonly message: string;
}

/**
 * Raised for invalid configuration and for lookups that cannot be satisfied.
 *
 * Carries every diagnostic collected in one pass rather than failing on the
 * first problem: a config with three mistakes should cost one round trip, not
 * three.
 */
export class ForguncyConfigError extends Error {
  readonly diagnostics: readonly ConfigDiagnostic[];

  constructor(diagnostics: readonly ConfigDiagnostic[], context = "forguncy.config") {
    const lines = diagnostics.map(diagnostic => `  - ${diagnostic.path}: ${diagnostic.message}`);
    super(`${context} is invalid:\n${lines.join("\n")}`);
    this.name = "ForguncyConfigError";
    this.diagnostics = diagnostics;
  }

  /** Diagnostic codes present, for callers that branch on the failure class. */
  get codes(): readonly ConfigDiagnosticCode[] {
    return this.diagnostics.map(diagnostic => diagnostic.code);
  }
}

/** A Forguncy target with its duplicate-detection identity attached. */
export interface NormalizedCellTarget extends ForguncyTargetLocator {
  /**
   * The case-folded identity used to detect two Cells claiming the same
   * Forguncy destination. See `targetLocatorKey`.
   */
  readonly locatorKey: string;
}

/** One fully resolved managed Cell. */
export interface RegisteredCell {
  /** Logical id, i.e. the `cells` key. Stable across entry renames. */
  readonly id: string;
  /** Project-relative entry exactly as authored, trimmed. */
  readonly entry: string;
  /** Absolute entry path, resolved against the project root. */
  readonly entryPath: string;
  readonly target: NormalizedCellTarget;
  /** Project-relative dev fixture/mock entry, when declared. */
  readonly fixture?: string;
  readonly fixturePath?: string;
  readonly output?: CellCodeBudgetOverrides;
  /**
   * The host bindings this Cell declared itself authoritative for (#178) — validated,
   * with every declared key present including the empty ones. `undefined` is the
   * pass-through default: the config declared no `bindings` block at all, and every
   * binding field is left untouched. Presence is the semantics, so a consumer reads
   * "which fields are managed" off the keys, never off content truthiness.
   */
  readonly bindings?: NormalizedCellBindings;
  /**
   * The height mode this Cell compiles with (#185), materialized at normalization:
   * the declared `layout.heightMode` when present, `DEFAULT_CELL_HEIGHT_MODE` when
   * the config says nothing. Materialized rather than absence-preserving because —
   * unlike `bindings` — there is no third state to preserve: absence means the
   * default, so the default is what downstream consumers read. Compile-time input
   * only; the sync layer never reads it.
   */
  readonly heightMode: CellHeightMode;
  readonly forbiddenSourceDirectories?: readonly string[];
  readonly requiredFrontendLibraries?: readonly string[];
  readonly forbiddenFrontendLibraries?: readonly string[];
}

/** Project/runtime target assumptions, with defaults applied. */
export interface NormalizedRuntimeTarget {
  readonly forguncyVersion?: string;
  readonly projectAlias?: string;
  readonly designerProjectPath?: string;
  readonly codeMarkerNamespace: string;
  /** Project-relative lock path. */
  readonly dependencyLockPath: string;
  readonly dependencyLockPathAbsolute: string;
}

/**
 * The normalized registry handed to every consumer.
 *
 * Lookups are methods rather than a plain map so callers cannot hold a stale
 * index, and so `require` can explain *what was available* instead of returning
 * `undefined` into a confusing downstream error.
 */
export interface CellRegistry {
  /** Absolute project root every relative path was resolved against. */
  readonly root: string;
  /** Config file the registry came from, when it came from a file. */
  readonly configPath?: string;
  readonly schemaVersion: number;
  readonly targetLocatorModel: TargetLocatorModel;
  readonly runtime: NormalizedRuntimeTarget;
  /**
   * The project's extension mapping set, normalized once (Issue #85).
   *
   * Carried on the registry rather than re-read by each stage, so the compiler's
   * externals plan, the dev harness's substitutions and the sync's verification all
   * read the same rows — and so "which extensions does this project declare" is
   * answered where the rest of the config is, rather than by whichever stage happened
   * to load `core`'s built-in table.
   */
  readonly extensionMappings: NormalizedExtensionMappings;
  /**
   * Non-blocking observations about binding declarations, keyed by Cell id (#178).
   *
   * Warnings are carried on the registry rather than logged because a CLI, a build
   * report and a test all need to read them — stderr is where warnings go to be
   * ignored. They are off the blocking path by construction: the registry exists when
   * they are present. The one current source is `availableServerCommands`, whose
   * measured schema performs no existence validation at all, so a suspicious name is
   * the only check the entry gets before deploy.
   */
  readonly bindingsWarnings: Readonly<Record<string, readonly BindingsConfigWarning[]>>;
  /**
   * The project's module-resolution aliases, normalized once (Issue #97).
   *
   * Carried on the registry beside {@link CellRegistry.extensionMappings} and for the same
   * reason: the dev server and the Cell build must resolve a project alias to the same file,
   * and the only way to guarantee that is for both to read one normalized object rather than
   * for each to normalize the block itself. The paths here are already absolute, resolved
   * against {@link CellRegistry.root}, because that is the only form both engines accept.
   */
  readonly resolve: NormalizedResolveConfig;
  readonly cells: readonly RegisteredCell[];
  /** Ids in declaration order. */
  readonly cellIds: readonly string[];
  get(id: string): RegisteredCell | undefined;
  /** Throws a `ForguncyConfigError` naming the ids that do exist. */
  require(id: string): RegisteredCell;
  byTarget(locatorKey: string): RegisteredCell | undefined;
}

export interface CreateCellRegistryOptions {
  /** Absolute project root. Committed config is relative to this. */
  readonly root: string;
  /** Config file the document was loaded from, for diagnostics. */
  readonly configPath?: string;
  /**
   * Verify that declared entries (and fixtures) exist on disk.
   *
   * Defaults to `true`: a config that points at a file nobody wrote is a broken
   * project, and the point of the registry is to fail before compilation or MCP
   * mutation rather than after.
   */
  readonly requireEntryFiles?: boolean;
  /**
   * The built-in extension mapping table the project's rows merge with.
   *
   * Defaults to `core`'s own. An option because the merge and collision rules are
   * decided *against a table*, and a caller — or a test — that wants to know which
   * table a config was measured against should not have to infer it from the shipped
   * default. Nothing in the repository passes it; it exists so the rule is exercisable.
   */
  readonly builtinExtensionMappings?: readonly ExtensionExternalMapping[];
}

const MARKER_NAMESPACE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

function diag(code: ConfigDiagnosticCode, path: string, message: string): ConfigDiagnostic {
  return { code, path, message };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isExistingFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

function isInsideProjectRoot(root: string, absolute: string): boolean {
  const rel = relative(root, absolute);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Walks the whole document looking for anything a committed config must not
 * contain: machine-specific paths and secret-bearing fields.
 *
 * A whole-document walk rather than a field allow-list, because the failure this
 * prevents is a developer pasting a local absolute path or a session token into
 * *some* field — including a field added in a later revision that nobody
 * remembered to re-check.
 */
function collectPortabilityDiagnostics(value: unknown, path: string, out: ConfigDiagnostic[]): void {
  if (typeof value === "string") {
    // The designer file can live on another machine or in a different worktree.
    const problem = path === "config.runtime.designerProjectPath" ? undefined : machineSpecificPathProblem(value);
    if (problem !== undefined) {
      out.push(
        diag(
          "machine-specific-path",
          path,
          `Committed config must stay portable, but this value is ${problem}. Use a project-relative path instead.`,
        ),
      );
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      collectPortabilityDiagnostics(item, `${path}[${index}]`, out);
    }
    return;
  }

  if (!isConfigRecord(value)) {
    return;
  }

  for (const [key, child] of Object.entries(value)) {
    if (isSecretLikeKey(key)) {
      out.push(
        diag(
          "secret-looking-field",
          `${path}.${key}`,
          `"${key}" looks like a credential. Secrets, session tokens and machine-specific MCP connection details must not be committed; pass them through the environment instead.`,
        ),
      );
    }
    collectPortabilityDiagnostics(child, `${path}.${key}`, out);
  }
}

/**
 * Rejects fields that would make the loader a second source of dependency
 * strategy.
 *
 * Spec #26 puts dependency compatibility evidence in `fgc.lock.json` and forbids
 * duplicating it into config. Silently reading such a field would let a config
 * edit override a reviewed decision, so it is a hard error with a pointer to the
 * real owner.
 */
function collectDependencyDecisionFieldDiagnostics(
  record: Record<string, unknown>,
  path: string,
  out: ConfigDiagnostic[],
): readonly string[] {
  const rejected: string[] = [];
  for (const key of Object.keys(record)) {
    if ((DEPENDENCY_DECISION_FIELD_NAMES as readonly string[]).includes(key)) {
      rejected.push(key);
      out.push(
        diag(
          "dependency-decision-in-config",
          `${path}.${key}`,
          `"${key}" is a dependency-strategy decision, which belongs in the dependency lock (see Issues #8/#24), not in project config. Remove it so the lock stays the single reviewed source.`,
        ),
      );
    }
  }
  return rejected;
}

function collectUnknownFieldDiagnostics(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  code: ConfigDiagnosticCode,
  subject: string,
  out: ConfigDiagnostic[],
  skip: readonly string[] = [],
): void {
  for (const key of Object.keys(record)) {
    if (allowed.includes(key) || skip.includes(key)) {
      continue;
    }
    out.push(
      diag(code, `${path}.${key}`, `Unknown ${subject} field "${key}". Allowed fields: ${allowed.join(", ")}.`),
    );
  }
}

interface ResolvedEntry {
  readonly authored: string;
  readonly absolute: string;
}

/**
 * Validates and resolves one project-relative path.
 *
 * Absolute and machine-specific values are skipped here on purpose: the
 * whole-document portability pass already reported them, and reporting the same
 * problem under two codes would make the diagnostic list harder to read.
 */
function resolveDeclaredPath(
  value: unknown,
  options: {
    readonly root: string;
    readonly path: string;
    readonly code: ConfigDiagnosticCode;
    readonly missingCode: ConfigDiagnosticCode;
    /** Reported when the path's *real* location is outside the project root. */
    readonly outsideCode: ConfigDiagnosticCode;
    readonly label: string;
    readonly requireEntryFiles: boolean;
  },
  out: ConfigDiagnostic[],
): ResolvedEntry | undefined {
  const { root, path, code, missingCode, outsideCode, label, requireEntryFiles } = options;

  if (value === undefined) {
    return undefined;
  }

  if (!isNonEmptyString(value)) {
    out.push(diag(code, path, `${label} must be a non-empty project-relative path.`));
    return undefined;
  }

  const authored = value.trim();

  if (machineSpecificPathProblem(authored) !== undefined) {
    return undefined;
  }

  const absolute = resolve(root, authored);

  if (absolute === root) {
    out.push(diag(code, path, `${label} must point at a source file, not at the project root itself.`));
    return undefined;
  }

  if (!isInsideProjectRoot(root, absolute)) {
    out.push(
      diag(
        code,
        path,
        `${label} resolves outside the project root ("${authored}"). Keep managed source inside the project so a clean checkout means the same thing.`,
      ),
    );
    return undefined;
  }

  if (requireEntryFiles && !isExistingFile(absolute)) {
    out.push(diag(missingCode, path, `${label} "${authored}" does not exist (resolved to ${absolute}).`));
    return undefined;
  }

  if (requireEntryFiles) {
    // Filesystem validation is on, so the *real* location is the location that
    // counts. `existsSync`/`statSync` follow links while the containment check
    // above is lexical on the authored path, so `./cells/x.ts` could be a link —
    // or sit behind a linked directory — whose real target is outside the
    // project and still pass. Comparing real paths closes that hole, which is
    // the clean-checkout invariant the check exists for.
    const realRoot = realpathSync(root);
    const realPath = realpathSync(absolute);
    if (!isInsideProjectRoot(realRoot, realPath)) {
      out.push(
        diag(
          outsideCode,
          path,
          `${label} "${authored}" resolves outside the project root through links (real path: ${realPath}). Keep managed source inside the project so a clean checkout means the same thing.`,
        ),
      );
      return undefined;
    }
  }

  return { authored, absolute };
}

interface ResolvedCell {
  readonly forbiddenSourceDirectories?: readonly string[];
  readonly requiredFrontendLibraries?: readonly string[];
  readonly forbiddenFrontendLibraries?: readonly string[];
  readonly id: string;
  readonly entry: ResolvedEntry;
  readonly target: NormalizedCellTarget;
  readonly fixture?: ResolvedEntry;
  readonly output?: CellCodeBudgetOverrides;
  readonly bindings?: NormalizedCellBindings;
  readonly heightMode: CellHeightMode;
  readonly bindingsWarnings: readonly BindingsConfigWarning[];
}

function validateCell(
  id: string,
  raw: unknown,
  options: { readonly root: string; readonly requireEntryFiles: boolean },
  out: ConfigDiagnostic[],
): ResolvedCell | undefined {
  const path = `cells.${id}`;

  if (!CELL_ID_PATTERN.test(id)) {
    out.push(
      diag(
        "invalid-cell-id",
        path,
        `Logical Cell ids are stable identifiers (letters, digits, "-", "_", starting with a letter) because they, not file paths, define Cell identity. Got "${id}".`,
      ),
    );
    return undefined;
  }

  if (!isConfigRecord(raw)) {
    out.push(diag("invalid-cell", path, `Cell "${id}" must be an object with at least "entry" and "target".`));
    return undefined;
  }

  const rejected = collectDependencyDecisionFieldDiagnostics(raw, path, out);
  collectUnknownFieldDiagnostics(raw, CELL_ALLOWED_FIELDS, path, "unknown-cell-field", "Cell", out, rejected);

  const entry = resolveDeclaredPath(
    raw.entry,
    {
      root: options.root,
      path: `${path}.entry`,
      code: "invalid-entry-path",
      missingCode: "missing-entry-file",
      outsideCode: "entry-outside-project-root",
      label: "Cell entry",
      requireEntryFiles: options.requireEntryFiles,
    },
    out,
  );

  if (raw.entry === undefined) {
    out.push(
      diag(
        "missing-cell-entry",
        `${path}.entry`,
        `Every managed Cell needs exactly one source entry; "${id}" declares none.`,
      ),
    );
  }

  const target = validateTarget(raw.target, `${path}.target`, out, id);

  const fixture = resolveDeclaredPath(
    raw.fixture,
    {
      root: options.root,
      path: `${path}.fixture`,
      code: "invalid-fixture-path",
      missingCode: "missing-fixture-file",
      outsideCode: "fixture-outside-project-root",
      label: "Cell fixture",
      requireEntryFiles: options.requireEntryFiles,
    },
    out,
  );

  const output = validateOutputOverride(raw.output, `${path}.output`, out);

  const heightMode = validateCellLayoutMode(raw.layout, `${path}.layout`, out);
  const forbiddenSourceDirectories = validateDependencyBoundary(raw.forbiddenSourceDirectories, `${path}.forbiddenSourceDirectories`, out, value =>
    !isAbsolute(value) && !win32.isAbsolute(value) && !value.includes("\\") && !/^[A-Za-z]:/.test(value) &&
    isInsideProjectRoot(options.root, resolve(options.root, value)) && resolve(options.root, value) !== options.root
      ? relative(options.root, resolve(options.root, value)).replaceAll("\\", "/")
      : undefined,
  );
  const requiredFrontendLibraries = validateDependencyBoundary(raw.requiredFrontendLibraries, `${path}.requiredFrontendLibraries`, out, value => value);
  const forbiddenFrontendLibraries = validateDependencyBoundary(raw.forbiddenFrontendLibraries, `${path}.forbiddenFrontendLibraries`, out, value => value);

  // The host-binding declaration (#178), validated through its own module and folded into the
  // same diagnostics list — one error type, one round trip, the convention the extension
  // mappings and the resolve block follow. The module's own codes are members of this module's
  // vocabulary, which is what makes the fold a pass-through rather than a translation.
  const bindingsResult = validateCellBindings(raw.bindings, `${path}.bindings`);
  if (!bindingsResult.ok) {
    out.push(...bindingsResult.diagnostics);
  }

  if (entry === undefined || target === undefined) {
    return undefined;
  }

  // A failed bindings validation keeps the cell out of the registry even when entry and target
  // are fine: the diagnostics above already guarantee the registry construction throws, and the
  // declaration must never reach a consumer half-validated — the deploy side reads "managed vs
  // pass-through" off key presence, so a partially dropped block would silently demote valid
  // declared fields. `bindings` is therefore present exactly when it validated, never otherwise.
  const bindings = bindingsResult.ok ? bindingsResult.bindings : undefined;

  return {
    id,
    entry,
    target,
    fixture,
    output,
    heightMode,
    ...(forbiddenSourceDirectories === undefined ? {} : { forbiddenSourceDirectories }),
    ...(requiredFrontendLibraries === undefined ? {} : { requiredFrontendLibraries }),
    ...(forbiddenFrontendLibraries === undefined ? {} : { forbiddenFrontendLibraries }),
    ...(bindings === undefined ? {} : { bindings }),
    bindingsWarnings: bindingsResult.ok ? bindingsResult.warnings : [],
  };
}

function validateDependencyBoundary(
  raw: unknown,
  path: string,
  out: ConfigDiagnostic[],
  normalize: (value: string) => string | undefined,
): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  const values = Array.isArray(raw)
    ? raw.map(value => isNonEmptyString(value) ? normalize(value.trim()) : undefined)
    : [undefined];
  if (values.some(value => value === undefined)) {
    out.push(diag("invalid-cell-dependency-boundary", path, "Expected an array of library ids or project-relative directories inside the project, according to the field."));
    return undefined;
  }
  return [...new Set(values as string[])];
}

/**
 * Validates one Cell's `layout` block, returning the height mode to compile with.
 *
 * Kept beside `validateOutputOverride` rather than in a `bindings-config`-style module:
 * one enum field is exactly the size the inline pattern exists for, and the
 * measured-schema machinery the bindings module carries would be structure without a
 * subject. The result is **materialized** — absent or empty block means
 * {@link DEFAULT_CELL_HEIGHT_MODE} — because there is no pass-through state to
 * preserve: unlike `bindings`, nothing deploy-time reads the declaration back, so the
 * only question a consumer ever asks is "which mode does this Cell compile with".
 *
 * An invalid block still returns the default, which is fail-safe rather than lossy:
 * the diagnostic pushed here guarantees the registry construction throws before any
 * Cell reaches a consumer, so the returned value is never observed in a bad state.
 */
function validateCellLayoutMode(raw: unknown, path: string, out: ConfigDiagnostic[]): CellHeightMode {
  if (raw === undefined) {
    return DEFAULT_CELL_HEIGHT_MODE;
  }

  if (!isConfigRecord(raw)) {
    out.push(
      diag(
        "invalid-layout",
        path,
        `"layout" must be an object declaring any of ${LAYOUT_ALLOWED_FIELDS.join("/")}. An empty object is legal and means the compiler default ("${DEFAULT_CELL_HEIGHT_MODE}") applies — the same as omitting the key.`,
      ),
    );
    return DEFAULT_CELL_HEIGHT_MODE;
  }

  collectUnknownFieldDiagnostics(raw, LAYOUT_ALLOWED_FIELDS, path, "unknown-layout-field", "layout", out);

  if (!("heightMode" in raw)) {
    return DEFAULT_CELL_HEIGHT_MODE;
  }

  const value = raw.heightMode;
  if (typeof value === "string" && (CELL_HEIGHT_MODES as readonly string[]).includes(value)) {
    return value as CellHeightMode;
  }

  out.push(
    diag(
      "invalid-layout-value",
      `${path}.heightMode`,
      `"heightMode" must be one of ${CELL_HEIGHT_MODES.map(mode => `"${mode}"`).join(", ")} — "auto" injects the compile-time height-adaptation patch (#184), "fixed" keeps the platform's native fixed-height container. Got ${JSON.stringify(value)}.`,
    ),
  );
  return DEFAULT_CELL_HEIGHT_MODE;
}

function validateTarget(
  raw: unknown,
  path: string,
  out: ConfigDiagnostic[],
  cellId: string,
): NormalizedCellTarget | undefined {
  if (raw === undefined) {
    out.push(
      diag(
        "missing-cell-target",
        path,
        `Cell "${cellId}" declares no Forguncy target. A Cell without a target cannot be compiled or synced, so it fails before any MCP mutation.`,
      ),
    );
    return undefined;
  }

  if (!isConfigRecord(raw)) {
    out.push(diag("invalid-target", path, `Target must be an object with "pageName" and "cell".`));
    return undefined;
  }

  collectUnknownFieldDiagnostics(raw, TARGET_ALLOWED_FIELDS, path, "unknown-target-field", "target", out);

  let pageName: string | undefined;
  if (!isNonEmptyString(raw.pageName)) {
    out.push(
      diag(
        "invalid-target-page-name",
        `${path}.pageName`,
        `Target page name must be the non-empty Forguncy page name as the designer shows it.`,
      ),
    );
  } else {
    pageName = raw.pageName.trim();
  }

  let cell: string | undefined;
  if (typeof raw.cell !== "string" || !CELL_REFERENCE_PATTERN.test(raw.cell.trim())) {
    out.push(
      diag(
        "invalid-target-cell",
        `${path}.cell`,
        `Target cell must be a single A1-style anchor such as "B4" (letters then a row >= 1). Got ${JSON.stringify(raw.cell)}.`,
      ),
    );
  } else {
    cell = normalizeCellReference(raw.cell);
  }

  if (pageName === undefined || cell === undefined) {
    return undefined;
  }

  const target = { pageName, cell };
  return { ...target, locatorKey: targetLocatorKey(target) };
}

function validateOutputOverride(
  raw: unknown,
  path: string,
  out: ConfigDiagnostic[],
): CellCodeBudgetOverrides | undefined {
  if (raw === undefined) {
    return undefined;
  }

  if (!isConfigRecord(raw)) {
    out.push(diag("invalid-output-override", path, `Output override must be an object.`));
    return undefined;
  }

  // The retired name is reported as its own diagnostic rather than left to the
  // generic unknown-field check, and the unknown-field pass skips it so one mistake
  // yields one diagnostic. A byte count is not a character count, so the toolchain
  // refuses to reinterpret the old number: see `RETIRED_OUTPUT_BUDGET_FIELD`.
  //
  // A config carrying only the old name returns here. Reporting the missing new field
  // as well would be true and useless — the rename diagnostic already says what to do,
  // and a second "must be a positive whole number" sends the reader looking for a value
  // problem that does not exist.
  const renamed = RETIRED_OUTPUT_BUDGET_FIELD in raw;
  if (renamed) {
    out.push(
      diag(
        "renamed-output-field",
        `${path}.${RETIRED_OUTPUT_BUDGET_FIELD}`,
        `"${RETIRED_OUTPUT_BUDGET_FIELD}" was renamed to "codeBudgetCharacters" (#77): the budget is measured in characters of generated cell source, the unit the product reports and #21's bands use. The old value was a byte count and is not convertible — a CJK artifact's character count is roughly a third of its byte count — so set "codeBudgetCharacters" to the ceiling you mean rather than copying the old number across.`,
      ),
    );
  }

  collectUnknownFieldDiagnostics(raw, OUTPUT_ALLOWED_FIELDS, path, "unknown-output-field", "output override", out, [
    RETIRED_OUTPUT_BUDGET_FIELD,
  ]);

  if (renamed && !("codeBudgetCharacters" in raw)) {
    return undefined;
  }

  const budget = raw.codeBudgetCharacters;
  if (typeof budget !== "number" || !Number.isInteger(budget) || budget <= 0) {
    out.push(
      diag(
        "invalid-output-override",
        `${path}.codeBudgetCharacters`,
        `Code budget must be a positive whole number of characters.`,
      ),
    );
    return undefined;
  }

  if (!isNonEmptyString(raw.justification)) {
    out.push(
      diag(
        "unjustified-output-override",
        `${path}.justification`,
        `A code-budget override is only allowed when evidence justifies it (Spec #26), so "justification" is required and must not be empty.`,
      ),
    );
    return undefined;
  }

  return { codeBudgetCharacters: budget, justification: raw.justification.trim() };
}

interface ResolvedRuntime {
  readonly runtime: NormalizedRuntimeTarget;
}

function validateRuntime(
  raw: unknown,
  root: string,
  out: ConfigDiagnostic[],
): ResolvedRuntime | undefined {
  const path = "runtime";

  if (raw === undefined) {
    return undefined;
  }

  if (!isConfigRecord(raw)) {
    out.push(diag("invalid-runtime-target", path, `"runtime" must be an object.`));
    return undefined;
  }

  const rejected = collectDependencyDecisionFieldDiagnostics(raw, path, out);
  collectUnknownFieldDiagnostics(raw, RUNTIME_ALLOWED_FIELDS, path, "unknown-runtime-field", "runtime", out, rejected);

  let forguncyVersion: string | undefined;
  if (raw.forguncyVersion !== undefined) {
    if (!isNonEmptyString(raw.forguncyVersion)) {
      out.push(
        diag("invalid-runtime-field", `${path}.forguncyVersion`, `Pin a concrete Forguncy version, never an empty value.`),
      );
      return undefined;
    }
    forguncyVersion = raw.forguncyVersion.trim();
  }

  let projectAlias: string | undefined;
  if (raw.projectAlias !== undefined) {
    if (!isNonEmptyString(raw.projectAlias)) {
      out.push(
        diag("invalid-runtime-field", `${path}.projectAlias`, `"projectAlias" must be a stable non-secret identifier.`),
      );
      return undefined;
    }
    projectAlias = raw.projectAlias.trim();
  }

  let codeMarkerNamespace = DEFAULT_CODE_MARKER_NAMESPACE;
  let designerProjectPath: string | undefined;
  if (raw.designerProjectPath !== undefined) {
    if (!isNonEmptyString(raw.designerProjectPath) || /^(?:[A-Za-z]:(?![\\/])|[A-Za-z][\w+.-]*:\/\/|~(?:[\\/]|$))|\0/.test(raw.designerProjectPath.trim())) {
      out.push(diag("invalid-runtime-field", `${path}.designerProjectPath`, "Expected a designer project file path."));
      return undefined;
    }
    const value = raw.designerProjectPath.trim();
    designerProjectPath = isAbsolute(value) || win32.isAbsolute(value) ? value : resolve(root, value);
  }
  if (raw.codeMarkerNamespace !== undefined) {
    if (typeof raw.codeMarkerNamespace !== "string" || !MARKER_NAMESPACE_PATTERN.test(raw.codeMarkerNamespace)) {
      out.push(
        diag(
          "invalid-runtime-field",
          `${path}.codeMarkerNamespace`,
          `Marker namespace must be an identifier so it can be written into generated code as a comment marker.`,
        ),
      );
      return undefined;
    }
    codeMarkerNamespace = raw.codeMarkerNamespace;
  }

  let dependencyLockPath = DEFAULT_DEPENDENCY_LOCK_PATH;
  const declaredLockPath = raw.dependencyLockPath;
  if (declaredLockPath !== undefined) {
    if (!isNonEmptyString(declaredLockPath)) {
      out.push(
        diag("invalid-runtime-field", `${path}.dependencyLockPath`, `"dependencyLockPath" must be a project-relative path.`),
      );
      return undefined;
    }
    const authored = declaredLockPath.trim();
    if (machineSpecificPathProblem(authored) === undefined) {
      const absolute = resolve(root, authored);
      if (!isInsideProjectRoot(root, absolute)) {
        out.push(
          diag(
            "dependency-lock-outside-project-root",
            `${path}.dependencyLockPath`,
            `Dependency lock must live inside the project root; "${authored}" resolves outside it.`,
          ),
        );
        return undefined;
      }
    }
    dependencyLockPath = authored;
  }

  return {
    runtime: {
      forguncyVersion,
      projectAlias,
      ...(designerProjectPath === undefined ? {} : { designerProjectPath }),
      codeMarkerNamespace,
      dependencyLockPath,
      dependencyLockPathAbsolute: resolve(root, dependencyLockPath),
    },
  };
}

function collectDuplicateTargetDiagnostics(cells: readonly ResolvedCell[], out: ConfigDiagnostic[]): void {
  const byLocator = new Map<string, ResolvedCell[]>();

  for (const cell of cells) {
    const group = byLocator.get(cell.target.locatorKey);
    if (group === undefined) {
      byLocator.set(cell.target.locatorKey, [cell]);
    } else {
      group.push(cell);
    }
  }

  for (const [locatorKey, group] of byLocator) {
    if (group.length < 2) {
      continue;
    }
    const ids = group.map(cell => cell.id).sort();
    const [first] = group;
    if (first === undefined) {
      continue;
    }
    const rendered = group.map(cell => `${cell.id} -> ${cell.target.pageName}!${cell.target.cell}`).join(", ");
    for (const cell of group) {
      out.push(
        diag(
          "duplicate-target",
          `cells.${cell.id}.target`,
          `Cells ${ids.join(", ")} all claim Forguncy target ${locatorKey}. One Cell owns one target (${rendered}); rename or retarget before compiling or syncing.`,
        ),
      );
    }
  }
}

/**
 * Builds the normalized registry, or throws with every problem found.
 *
 * It performs no Forguncy-side work at all; the only I/O is confirming that
 * declared entries exist on disk, which is what lets a caller treat "I have a
 * registry" as "these gates already passed".
 */
export function createCellRegistry(config: unknown, options: CreateCellRegistryOptions): CellRegistry {
  const { root, configPath } = options;
  const requireEntryFiles = options.requireEntryFiles ?? true;

  if (!isAbsolute(root)) {
    throw new ForguncyConfigError(
      [diag("invalid-project-root", "root", `Project root must be an absolute path. Got ${JSON.stringify(root)}.`)],
      configPath ?? "forguncy.config",
    );
  }

  const context = configPath ?? "forguncy.config";
  const diagnostics: ConfigDiagnostic[] = [];

  if (!isConfigRecord(config)) {
    throw new ForguncyConfigError(
      [diag("config-not-an-object", "config", `Config must be an object with a "cells" map.`)],
      context,
    );
  }

  collectPortabilityDiagnostics(config, "config", diagnostics);

  const rejectedTopLevel = collectDependencyDecisionFieldDiagnostics(config, "config", diagnostics);
  collectUnknownFieldDiagnostics(config, CONFIG_ALLOWED_FIELDS, "config", "unknown-config-field", "config", diagnostics, rejectedTopLevel);

  if (config.schemaVersion !== undefined && config.schemaVersion !== FORGUNCY_CONFIG_SCHEMA_VERSION) {
    diagnostics.push(
      diag(
        "unsupported-schema-version",
        "config.schemaVersion",
        `Unsupported schema version ${JSON.stringify(config.schemaVersion)}; this toolchain understands ${FORGUNCY_CONFIG_SCHEMA_VERSION}.`,
      ),
    );
  }

  if (!("cells" in config) || config.cells === undefined) {
    diagnostics.push(
      diag(
        "config-missing-cells",
        "config.cells",
        `Config must declare "cells" (an empty object is allowed while a project has no managed Cells yet).`,
      ),
    );
  } else if (!isConfigRecord(config.cells)) {
    diagnostics.push(diag("cells-not-an-object", "config.cells", `"cells" must be a map of logical Cell id to Cell config.`));
  }

  const runtimeResult = validateRuntime(config.runtime, root, diagnostics);

  // The extension mappings are normalized through their own module and their findings
  // folded into this one list, so a project with a bad row and a bad entry gets one
  // error naming both — which is what "reports every problem in one pass" means here.
  //
  // The normalization's own codes are members of this module's vocabulary rather than a
  // second set: the config has one error type and one `codes` accessor, and a caller
  // branching on the failure class should not have to know which sub-module found it.
  const extensionMappingsResult = normalizeExtensionMappings(
    config,
    options.builtinExtensionMappings === undefined
      ? {}
      : { builtinMappings: options.builtinExtensionMappings },
  );
  if (!extensionMappingsResult.ok) {
    diagnostics.push(...extensionMappingsResult.diagnostics);
  }

  // The module-resolution aliases (#97), through their own module and folded into the same
  // list, for the same reason as the mappings above: one error type, one `codes` accessor,
  // and a config with two mistakes costs one round trip. The root is passed because every
  // accepted alias target is made absolute against it — the paths are the ones the Cells'
  // own entries were resolved against, so an alias and an entry cannot disagree about which
  // directory the project is.
  const resolveResult = normalizeResolveConfig(config, { root });
  if (!resolveResult.ok) {
    diagnostics.push(...resolveResult.diagnostics);
  }

  const resolvedCells: ResolvedCell[] = [];
  if (isConfigRecord(config.cells)) {
    // Declaration order, not alphabetical: the registry should read back the way
    // the config file reads, and a plain object preserves that deterministically.
    for (const id of Object.keys(config.cells)) {
      const cell = validateCell(id, config.cells[id], { root, requireEntryFiles }, diagnostics);
      if (cell !== undefined) {
        resolvedCells.push(cell);
      }
    }
  }

  collectDuplicateTargetDiagnostics(resolvedCells, diagnostics);

  if (diagnostics.length > 0) {
    throw new ForguncyConfigError(diagnostics, context);
  }

  const runtime: NormalizedRuntimeTarget = runtimeResult?.runtime ?? {
    codeMarkerNamespace: DEFAULT_CODE_MARKER_NAMESPACE,
    dependencyLockPath: DEFAULT_DEPENDENCY_LOCK_PATH,
    dependencyLockPathAbsolute: resolve(root, DEFAULT_DEPENDENCY_LOCK_PATH),
  };

  // The narrowing is the compiler's rather than a `!`. A failed normalization
  // contributed a diagnostic, so the throw above already returned — but a `!` here
  // would silently become a lie the first time a normalization finding was recorded
  // without blocking, and this check cannot.
  if (!extensionMappingsResult.ok) {
    throw new ForguncyConfigError(extensionMappingsResult.diagnostics, context);
  }
  const extensionMappings: NormalizedExtensionMappings = extensionMappingsResult.mappings;

  // Same narrowing, same reason: a failed alias normalization contributed a diagnostic, so
  // the throw above already returned. `!` would become a lie the first time a finding was
  // recorded without blocking.
  if (!resolveResult.ok) {
    throw new ForguncyConfigError(resolveResult.diagnostics, context);
  }
  const resolveConfig: NormalizedResolveConfig = resolveResult.resolve;

  const cells: RegisteredCell[] = resolvedCells.map(cell => ({
    id: cell.id,
    entry: cell.entry.authored,
    entryPath: cell.entry.absolute,
    ...(cell.forbiddenSourceDirectories === undefined ? {} : { forbiddenSourceDirectories: cell.forbiddenSourceDirectories }),
    ...(cell.requiredFrontendLibraries === undefined ? {} : { requiredFrontendLibraries: cell.requiredFrontendLibraries }),
    ...(cell.forbiddenFrontendLibraries === undefined ? {} : { forbiddenFrontendLibraries: cell.forbiddenFrontendLibraries }),
    target: cell.target,
    fixture: cell.fixture?.authored,
    fixturePath: cell.fixture?.absolute,
    output: cell.output,
    heightMode: cell.heightMode,
    ...(cell.bindings === undefined ? {} : { bindings: cell.bindings }),
  }));

  const bindingsWarnings: Record<string, readonly BindingsConfigWarning[]> = {};
  for (const cell of resolvedCells) {
    if (cell.bindingsWarnings.length > 0) {
      bindingsWarnings[cell.id] = Object.freeze([...cell.bindingsWarnings]);
    }
  }

  const byId = new Map(cells.map(cell => [cell.id, cell]));
  const byLocator = new Map(cells.map(cell => [cell.target.locatorKey, cell]));

  return {
    root,
    configPath,
    schemaVersion: FORGUNCY_CONFIG_SCHEMA_VERSION,
    targetLocatorModel: TARGET_LOCATOR_MODEL,
    runtime,
    extensionMappings,
    resolve: resolveConfig,
    bindingsWarnings: Object.freeze(bindingsWarnings),
    cells,
    cellIds: cells.map(cell => cell.id),
    get: id => byId.get(id),
    require: id => {
      const cell = byId.get(id);
      if (cell === undefined) {
        const known = cells.length === 0 ? "none" : cells.map(entry => entry.id).join(", ");
        throw new ForguncyConfigError(
          [
            diag(
              "unknown-cell-id",
              `cells.${id}`,
              `No managed Cell with logical id "${id}". Declared Cells: ${known}.`,
            ),
          ],
          context,
        );
      }
      return cell;
    },
    byTarget: locatorKey => byLocator.get(locatorKey),
  };
}

/** A claimed Forguncy destination, for invariant checks at a mutation boundary. */
export interface TargetClaim {
  /** Logical Cell id doing the claiming. */
  readonly cellId: string;
  /** Authoritative coordinates: the two fields `api.page.setCells` writes to. */
  readonly pageName: string;
  readonly cell: string;
  /**
   * A locator key the claimant already carries, when it has one.
   *
   * Never trusted. The guard recomputes the identity from `pageName` and `cell`
   * and refuses a stored key that disagrees with it, because a registry may
   * arrive from a host, a cache or a deserialized payload: two claims carrying
   * *different* stored keys for the *same* destination would otherwise look
   * distinct and let the second write silently overwrite the first.
   */
  readonly locatorKey?: string;
}

/**
 * Fails when two claims point at one Forguncy target — and whenever a claim's
 * carried key contradicts its own coordinates.
 *
 * Identity is recomputed from `pageName` and `cell` here, at the boundary, and
 * not read from `locatorKey`: the coordinates are what the platform acts on, so
 * they are the only thing a guard standing between a plan and a mutation may
 * trust. Two names for one destination mean the second write silently
 * overwrites the first, so this has to fail *before* any mutation — after a
 * partial sync there is no safe rollback.
 */
export function assertDistinctTargetClaims(claims: readonly TargetClaim[], context = "cell registry"): void {
  const diagnostics: ConfigDiagnostic[] = [];
  const byLocator = new Map<string, string[]>();

  for (const claim of claims) {
    const recomputed = targetLocatorKey({ pageName: claim.pageName, cell: claim.cell });

    if (claim.locatorKey !== undefined && claim.locatorKey !== recomputed) {
      diagnostics.push(
        diag(
          "locator-key-mismatch",
          `cells.${claim.cellId}.target`,
          `Carried locator key ${JSON.stringify(claim.locatorKey)} does not match the identity recomputed from its own coordinates (${recomputed}); the registry is forged or stale, so it is refused before any project mutation.`,
        ),
      );
    }

    const group = byLocator.get(recomputed);
    if (group === undefined) {
      byLocator.set(recomputed, [claim.cellId]);
    } else {
      group.push(claim.cellId);
    }
  }

  for (const [locatorKey, cellIds] of byLocator) {
    if (cellIds.length < 2) {
      continue;
    }
    const sorted = [...cellIds].sort();
    for (const cellId of sorted) {
      diagnostics.push(
        diag(
          "duplicate-target",
          `cells.${cellId}.target`,
          `Cells ${sorted.join(", ")} all claim Forguncy target ${locatorKey}; refusing to continue before any project mutation.`,
        ),
      );
    }
  }

  if (diagnostics.length > 0) {
    throw new ForguncyConfigError(diagnostics, context);
  }
}

/**
 * Re-asserts the registry's uniqueness invariant at a mutation boundary.
 *
 * A registry built by `createCellRegistry` is already unique, but MCP sync may
 * receive one from a host, a cached snapshot or a deserialized payload — so the
 * identity is recomputed from each cell's coordinates rather than read back from
 * the stored `locatorKey`.
 */
export function assertUniqueTargets(registry: CellRegistry): void {
  assertDistinctTargetClaims(
    registry.cells.map(cell => ({
      cellId: cell.id,
      pageName: cell.target.pageName,
      cell: cell.target.cell,
      locatorKey: cell.target.locatorKey,
    })),
    registry.configPath ?? "cell registry",
  );
}

/**
 * True when a value already is a normalized registry.
 *
 * Needed because the Vite plugin and MCP sync accept "config or registry": a host
 * that has already loaded and validated the config must not be re-validated with
 * a different root, which would silently re-resolve every entry path.
 *
 * The checks are registry-level fields only, and the per-Cell shape is deliberately
 * not deep-validated — the predicate answers "is this a registry" rather than "is
 * every Cell in it well-formed", which is the same division it has always applied
 * (no per-Cell `entry`/`target` inspection either). The one consequence worth
 * writing down is #185's `RegisteredCell.heightMode`: a hand-forged registry from
 * before the field existed passes here, and downstream reads `undefined` as the
 * materialized default `"auto"` — coincidentally the correct answer, because the
 * degradation direction is *toward* the default rather than away from it. A field
 * whose absence degraded the other way would not get this pass.
 */
export function isCellRegistry(value: unknown): value is CellRegistry {
  return (
    isConfigRecord(value) &&
    typeof value.root === "string" &&
    typeof value.targetLocatorModel === "string" &&
    Array.isArray(value.cells) &&
    Array.isArray(value.cellIds) &&
    typeof value.get === "function" &&
    typeof value.require === "function" &&
    typeof value.byTarget === "function" &&
    isConfigRecord(value.runtime) &&
    // `extensionMappings` is required, and the check is not decoration: this predicate
    // is what lets a host adopt a registry *without* re-validating it, so a value that
    // passed here is one every consumer will read `extensionMappings` off. A registry
    // from an older shape has no such field, and admitting it would hand the compiler
    // `undefined` where a mapping set belongs — failing far from the config that was
    // actually wrong. Refusing it here re-normalizes from the raw config instead, which
    // is the correct answer for a document that has one.
    isConfigRecord(value.extensionMappings) &&
    Array.isArray((value.extensionMappings as { readonly mappings?: unknown }).mappings) &&
    // `bindingsWarnings` is required for the same reason as `extensionMappings` above: this
    // predicate is what lets a host adopt a registry without re-validating it, and a registry
    // from before #178 has no such field. Admitting it would hand the build report `undefined`
    // where the warning list belongs — reading as "nothing suspicious was declared", the one
    // answer that must never be invented. The field is unconditionally present on every registry
    // this module mints (an empty record when nothing warned), so the check costs nothing.
    isConfigRecord((value as { readonly bindingsWarnings?: unknown }).bindingsWarnings) &&
    // `resolve` is required for the same reason as `extensionMappings`: a value that passed
    // here is one every consumer reads `resolve` off, and a registry from an older shape has
    // no such field. Admitting it would hand the dev server and the build `undefined` where
    // a normalized alias set belongs — which reads as "this project declares no aliases",
    // the one answer that must never be invented. Refusing re-normalizes from the raw config
    // instead, which is the correct answer for a document that has one.
    isConfigRecord(value.resolve) &&
    isConfigRecord((value.resolve as { readonly alias?: unknown }).alias)
  );
}
