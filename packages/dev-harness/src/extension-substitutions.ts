/**
 * Apply only the mounted Cell's matched extension choices (#12, #22, #23).
 * Exact virtual IDs keep sibling packages and subpaths out of the substitution.
 * Re-export an absolute directory so Vite can resolve the package's exports and
 * optimize CommonJS. A bare name has no importer directory in a virtual module.
 * Missing targets and real-runtime-only choices throw at the import site.
 */

import { existsSync, readFileSync } from "node:fs";
import { locatePackage } from "@forguncy-react-workspace/dependency-resolver/local";
import { isAbsolute, join } from "node:path";

import { extensionMappingForPackage, packageNameOfSpecifier } from "@forguncy-react-workspace/core";
import type { ExtensionExternalMapping } from "@forguncy-react-workspace/core";
import type { LocalDevExtensionChoice } from "@forguncy-react-workspace/runtime";

import { LocalHostResolutionError } from "./host-modules.ts";

/**
 * The prefix marking a generated extension-substitution module.
 *
 * `\0`-prefixed like the Cell seam's virtual ids, so nothing tries to read it from disk. Its own
 * prefix rather than a reuse of `UNAVAILABLE_HOST_MODULE_PREFIX`, because the two states are
 * different questions: a host id has no local copy *of the page's package*, while this is a
 * dependency the project declared something about. Collapsing them would make one explanation
 * serve both and name neither correctly.
 */
export const EXTENSION_SUBSTITUTION_MODULE_PREFIX = "\0virtual:forguncy-dev-harness/extension-substitution/";

/** The virtual module id a declared choice resolves to. */
export function extensionSubstitutionModuleId(packageName: string): string {
  return `${EXTENSION_SUBSTITUTION_MODULE_PREFIX}${packageName}`;
}

/** The package name a substitution module id carries, or `undefined` when it is not one. */
export function extensionSubstitutionModuleOf(id: string): string | undefined {
  return id.startsWith(EXTENSION_SUBSTITUTION_MODULE_PREFIX)
    ? id.slice(EXTENSION_SUBSTITUTION_MODULE_PREFIX.length)
    : undefined;
}

/** Where one declared choice sends the id it is about. */
export type ExtensionSubstitutionTarget =
  | {
      readonly kind: "package";
      /** Absolute directory of the installed package the id resolves to. */
      readonly directory: string;
    }
  | {
      readonly kind: "shim";
      /** Absolute path of the project's own file. */
      readonly path: string;
    }
  | {
      readonly kind: "unavailable";
      /** Why nothing stands in, in the project's own words wherever it gave them. */
      readonly reason: string;
    };

/** One id a project's `extensionChoices` sends somewhere. */
export interface ExtensionSubstitution {
  /** The module id as the Cell imports it — the choice's own `packageName`, exactly. */
  readonly moduleId: string;
  readonly packageName: string;
  readonly target: ExtensionSubstitutionTarget;
}

/**
 * Raised when a choice cannot be honoured at all.
 *
 * A throw rather than a silent fallback to the npm path, for the reason the whole module exists: a
 * declaration that resolves somewhere other than where it says is worse than one that fails,
 * because the developer sees a working Cell and concludes the substitute ran.
 */
export class ExtensionSubstituteError extends Error {
  readonly packageName: string;

  constructor(packageName: string, message: string) {
    super(message);
    this.name = "ExtensionSubstituteError";
    this.packageName = packageName;
  }
}

/** Whether a declared shim is a file that exists, so the declaration is checked and not trusted. */
function shimIsReadable(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where one choice sends the ids it declares.
 *
 * `resolvesTo` is interpreted by `kind`, and the two kinds mean different things — which is why the
 * declaration carries both fields rather than one: `npm-package` names a package the project's tree
 * installs (resolved from the project root, so it is the project's copy), while `project-shim`
 * names a file the project supplies *instead of* a package.
 */
export async function resolveChoiceTarget(
  choice: LocalDevExtensionChoice,
  projectRoot: string,
): Promise<ExtensionSubstitutionTarget> {
  if (choice.mode === "real-runtime-only") {
    // Never an npm copy. The branch's whole content is that the local loop does not exercise this
    // dependency, and the project's own `consequence` is what the generated module repeats.
    return {
      kind: "unavailable",
      reason: `The project recorded this dependency as needing real-runtime validation: ${choice.reason} Consequently ${choice.consequence}`,
    };
  }

  const resolvesTo = choice.resolvesTo;

  if (choice.kind === "project-shim") {
    const path = isAbsolute(resolvesTo) ? resolvesTo : join(projectRoot, resolvesTo);
    return shimIsReadable(path)
      ? { kind: "shim", path }
      : {
          kind: "unavailable",
          reason: `The project declared a ${choice.kind} substitute for this dependency, at "${resolvesTo}", and no readable file exists there relative to the project root. A shim that is not there cannot stand in for anything, and resolving the npm package instead would run the very module the declaration exists to avoid.`,
        };
  }

  // A manifest lookup loses the requested subpath. Never turn it into a root import.
  if (packageNameOfSpecifier(resolvesTo) !== resolvesTo || /[\\?#]/.test(resolvesTo)) {
    return {
      kind: "unavailable",
      reason: `The npm-package substitute "${resolvesTo}" must name a package root. Use a project-shim to re-export a subpath.`,
    };
  }
  const location = await locatePackage(join(projectRoot, "package.json"), resolvesTo);
  if (location.outcome === "failed" && location.reason !== "not-installed") {
    return { kind: "unavailable", reason: `Cannot locate the declared substitute "${resolvesTo}": ${location.reason}.` };
  }
  return location.outcome === "failed"
    ? {
        kind: "unavailable",
        reason: `The project declared "${resolvesTo}" as the local substitute for this dependency, and that package is not installed in the project's own tree. Install it, correct \`resolvesTo\`, or record the \`real-runtime-only\` branch instead — resolving the original package instead would run a module the declaration does not name.`,
      }
    : { kind: "package", directory: location.package.directory };
}

/**
 * The substitutions a project's choices call for, keyed by the id a Cell imports.
 *
 * The ids are the choice's own `packageName`, exactly — not the mapping row's sibling `moduleIds`
 * and not a prefix. A row can cover more than one package (`@tanstack/query-core` rides on the
 * `@tanstack/react-query` row), and widening over those siblings would resolve an id to a target
 * the project never named, which is the class of silent divergence this module exists to remove.
 *
 * ## Why an unmatched choice is reported but never applied
 *
 * A choice is the local half of a dependency *decision*, so a choice whose decision no longer says
 * `extension` — the classic case being a package moved from `extension` to `inline` — describes a
 * decision that no longer exists. The contract reports that as
 * `local-dev-extension-choice-unmatched` and states the consequence: the entry "is used for
 * nothing".
 *
 * Applying it anyway is worse than reporting it, and review found the harness doing exactly that.
 * A stale choice still in `substitutions` means `resolveId` intercepts the id and serves the
 * substitute while the **compiler** follows the `inline` decision and bundles the real package — so
 * the developer's local Cell runs one module and the artifact runs another, which is precisely the
 * dev/compiler drift this layer exists to prevent. The audit already knows which choices matched,
 * so this defers to it rather than restating the rule: `unmatched` names the packages the audit
 * reported, and every one of them is dropped before any id is claimed.
 *
 * `unmatched` is required rather than optional, and the signature is the reason: an optional
 * parameter would let a caller wire substitutions from choices alone and silently reinstate the
 * defect, which is what the first version of this function did.
 *
 * ## Why the mapping table is an argument (#87)
 *
 * A choice names a package, and "does an extension mapping intercept it" decides whether the
 * choice means anything at all. The table that answers that is the project's *normalized set*
 * (`registry.extensionMappings`), not `core`'s built-in table: a project row is exactly how a
 * custom extension becomes interceptable without editing `core`, so defaulting the lookup to the
 * built-in table made the harness refuse a choice for a package the compiler resolves through the
 * project's own row — with a message ("the extension mapping table does not intercept that
 * package") that was false about the project the developer had open.
 *
 * `mappings` is required for the same reason `unmatched` is: an optional table would let a caller
 * fall back to the built-in one and reintroduce the refusal silently. A caller with no registry
 * passes `[]` — a project that declared no rows — rather than omitting the argument.
 */
// Callers must await the project's manifest lookups before installing Vite resolution hooks.
export async function extensionSubstitutions(
  choices: readonly LocalDevExtensionChoice[],
  projectRoot: string,
  unmatched: readonly string[],
  mappings: readonly ExtensionExternalMapping[],
): Promise<readonly ExtensionSubstitution[]> {
  const substitutions: ExtensionSubstitution[] = [];
  const unmatchedPackages = new Set(unmatched);

  for (const choice of choices) {
    if (unmatchedPackages.has(choice.packageName)) {
      // Reported by the audit and applied by nobody. Skipping rather than throwing: the decision
      // moved, so the id resolves through the strategy that decision now names — which is the
      // compiler's answer too, and the two agreeing is the point.
      continue;
    }

    if (extensionMappingForPackage(choice.packageName, mappings) === undefined) {
      // The compiler refuses this too (`extension-mapping-missing`): a decision for a package the
      // table cannot bind would compile to a global nothing publishes. Thrown rather than skipped,
      // because skipping would leave the id resolving through npm — the outcome the choice exists
      // to prevent.
      throw new ExtensionSubstituteError(
        choice.packageName,
        `The project declared a local choice for "${choice.packageName}", and none of this project's ${mappings.length} extension mapping row(s) intercepts that package, so there is no extension for a substitute to stand in for. Declare a row for it under \`extensions.mappings\` in forguncy.config.ts (Issue #85), or delete the choice.`,
      );
    }

    substitutions.push({
      moduleId: choice.packageName,
      packageName: choice.packageName,
      target: await resolveChoiceTarget(choice, projectRoot),
    });
  }

  return substitutions;
}

/**
 * The substitution an id triggers, or `undefined`.
 *
 * Exact match, and that is the point rather than an implementation detail: Vite's alias rule would
 * also claim `@tanstack/react-query/persist`, and #12's table intercepts exactly the ids it lists —
 * a subpath "the extension does not provide". An exact lookup is the same rule the compiler applies
 * (`findExtensionExternalMapping`), so the dev server and the artifact agree about which imports
 * are answered locally.
 */
export function substitutionForModuleId(
  moduleId: string,
  substitutions: readonly ExtensionSubstitution[],
): ExtensionSubstitution | undefined {
  return substitutions.find(substitution => substitution.moduleId === moduleId);
}

/**
 * The module a declared choice resolves to.
 *
 * Two shapes, and both are `export * from <absolute path>` where there is something to re-export,
 * because a re-export forwards the substitute's names rather than inventing a surface. The
 * unsimulatable branch throws instead, so the failure lands on the authored `import` that needs the
 * dependency — which is where the decision has to be made.
 */
export function extensionSubstitutionModuleSource(substitution: ExtensionSubstitution): string {
  // The module id is JSON-escaped before it reaches a comment: a newline inside the
  // id would break out of the `//` line and become executable generated code.
  const banner = [
    `// Generated by @forguncy-react-workspace/dev-harness for the \`extension\` dependency`,
    `// ${JSON.stringify(substitution.moduleId)}, which this project's \`forguncy.config.ts\`/dev harness options`,
    `// declared a local handling for. Do not edit.`,
  ];

  if (substitution.target.kind === "unavailable") {
    // The unavailable case is also reachable through the module-id lookup, and both routes must
    // produce the same text — so the source is built once, here, rather than in two places that
    // could describe one failure differently.
    return [...banner, ...unavailableLines(substitution)].join("\n");
  }

  const target = JSON.stringify(substitution.target.kind === "package" ? substitution.target.directory : substitution.target.path);
  return [
    ...banner,
    `//`,
    `// The target is absolute on purpose. A bare specifier cannot resolve from a module with a`,
    `// NUL-prefixed id (there is no importer directory), and an absolute *file* would bypass`,
    `// Vite's dependency optimizer — which is what interops a CommonJS package so that a named`,
    `// import of it has anything to bind. A directory goes through the ordinary resolution path.`,
    `//`,
    `// \`export *\` alone drops the default export (it never re-exports \`default\`), so an`,
    `// authored default import of the substitute would bind undefined. The namespace import`,
    `// recovers it: after Vite's CJS interop the namespace carries the default.`,
    `import * as __forguncyExtensionSubstitute from ${target};`,
    `export * from ${target};`,
    `export default __forguncyExtensionSubstitute.default;`,
    ``,
  ].join("\n");
}

/** The generated module for an `unavailable` target: it throws, deliberately. */
function unavailableLines(substitution: ExtensionSubstitution): readonly string[] {
  if (substitution.target.kind !== "unavailable") {
    // A programming error, not a configuration one: one list produces both this function's input
    // and the resolver's answer, so a mismatch means one of them was edited alone.
    throw new LocalHostResolutionError(
      substitution.moduleId,
      `No unavailable substitution is recorded for "${substitution.moduleId}", which resolves to a ${substitution.target.kind}. The resolver and this function are derived from one list; a mismatch means one of them was edited alone.`,
      substitution.packageName,
    );
  }

  const explanation =
    `${substitution.packageName} is an \`extension\` dependency and the local dev harness has no stand-in for it. ` +
    `${substitution.target.reason} ` +
    `Keep the import and validate this on a real Forguncy page, where the extension's own global is what binds — or declare a substitute in \`devHarness({ extensionChoices })\`.`;

  return [
    `//`,
    `// This module throws rather than exporting a stand-in. The alternative — resolving the npm`,
    `// package — would run a module the declaration does not name and report a local result for a`,
    `// dependency the project recorded that the loop cannot validate.`,
    `throw new Error(${JSON.stringify(explanation)});`,
    ``,
  ];
}

/** The ids a substitution set answers for, for a report or a test. */
export function substitutedExtensionModuleIds(
  substitutions: readonly ExtensionSubstitution[],
): readonly string[] {
  return substitutions.map(substitution => substitution.moduleId);
}
