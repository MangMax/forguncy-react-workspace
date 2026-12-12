/**
 * The dev server's start-up audit: the lock projected onto the mounted Cell, the extension
 * choices, and the project's alias declarations (#97, #23 plan step 5).
 *
 */

import { RUNTIME_CONTRACT_TARGET } from "@forguncy-react-workspace/core";
import type { CellRegistry } from "@forguncy-react-workspace/core";
import type { LocalDevExtensionChoice } from "@forguncy-react-workspace/runtime";
import {
  extensionCatalogOfNormalized,
  resolveInstalledVersions,
} from "@forguncy-react-workspace/dependency-resolver/local";

import { extensionSubstitutions } from "./extension-substitutions.ts";
import type { ExtensionSubstitution } from "./extension-substitutions.ts";
import {
  auditHarnessConfiguration,
  blockingLocalDevFindings,
  BlockingLocalDevFindingError,
  formatHarnessAudit,
  readProjectDependencyDecisions,
  unmatchedExtensionChoicePackages,
} from "./local-dev-audit.ts";
import {
  formatLocalDecisionProjection,
  installedToolchain,
  projectLocalDecisions,
} from "./local-decision-projection.ts";

export interface ServerStartAuditInput {
  readonly registry: CellRegistry;
  /** The Cell this server mounts, or null when none was selected. */
  readonly cellTarget: string | null;
  /** The project's declared `extensionChoices`, audited and then applied. */
  readonly extensionChoices: readonly LocalDevExtensionChoice[] | undefined;
  readonly userAliasKeys: readonly string[] | undefined;
  readonly userAliasPatterns: readonly { readonly key: string; readonly pattern: string }[] | undefined;
}

export interface ServerStartAudit {
  /** The substitutions this start may serve, built from the audit's own answer. */
  readonly substitutions: readonly ExtensionSubstitution[];
}

export async function auditServerStart(input: ServerStartAuditInput): Promise<ServerStartAudit> {
  const { registry } = input;

  // Project the lock before matching choices. A Cell override may replace the project default.
  const lock = await readProjectDependencyDecisions(registry.runtime.dependencyLockPathAbsolute);

  const projection = projectLocalDecisions({
    lock,
    cellTarget: input.cellTarget,
    resolvedVersions: (await resolveInstalledVersions(
      registry.root,
      lock.decisions.map(record => record.packageName),
    )).versions,
    // `RUNTIME_CONTRACT_TARGET` is the measured contract, which is what a record's own `target`
    // was written against — and comparing them is exactly what the freshness rule is for, so a
    // record recorded against a different build is reported rather than assumed fine. The
    // project's `runtime.forguncyVersion` is checked against it rather than substituted for it:
    // it names a version, not a build, so it cannot answer a comparison that asks for the build.
    target: RUNTIME_CONTRACT_TARGET,
    // The project's install graph, with `vitePlus` read through this package's own resolution
    // because that is the tool actually driving the loop (#94). `registry.root` is the graph
    // the Cells resolve in, which is the graph a record describes — and the one #94 exists
    // for, since it can move while every version a record names stays put.
    toolchain: await installedToolchain(registry.root),
    // The project's own mapping set, from the registry — not `core`'s built-in table (#87).
    //
    // `registry.extensionMappings` is the one normalization exit #85 built and #86 threaded into
    // the compiler, so this is the *same* set `compileCell` plans from. Auditing against
    // `core`'s table instead made a custom project extension a blocking conformance error here
    // while the compiler compiled it, which is exactly the "the dev server refuses what the
    // bundler accepts" split #87 exists to remove. Projected through the shared
    // `extensionCatalogOfNormalized`, so `moduleIds` widen exactly as they do for the compiler.
    extensionCatalog: extensionCatalogOfNormalized(registry.extensionMappings),
  });

  const audit = auditHarnessConfiguration({
    decisions: projection.decisions,
    extensionChoices: input.extensionChoices ?? [],
    ...(input.userAliasKeys === undefined ? {} : { userAliasKeys: input.userAliasKeys }),
    ...(input.userAliasPatterns === undefined ? {} : { userAliasPatterns: input.userAliasPatterns }),
    projectAlias: registry.resolve.alias,
  });

  // Stale choices stay visible in the audit and must never intercept an import.
  const substitutions = await extensionSubstitutions(
    input.extensionChoices ?? [],
    registry.root,
    unmatchedExtensionChoicePackages(audit),
    // The project's own rows, once normalized (#87): a choice for a custom extension is only
    // meaningful against the table the compiler resolves it through. See
    // `extension-substitutions.ts` for the refusal this replaced.
    registry.extensionMappings.mappings,
  );

  const lockFindings = formatLocalDecisionProjection(projection);
  const lockRefuses = projection.conformanceErrors.length > 0;

  const auditReport = formatHarnessAudit(audit);
  const report =
    lockFindings.length === 0
      ? auditReport
      : `${auditReport}\n\nLock decisions, projected the way the compiler projects them:\n${lockFindings}`;
  const blocking = blockingLocalDevFindings(audit);

  if (blocking.length > 0 || lockRefuses) {
    // Vite prints the thrown report once.
    throw new BlockingLocalDevFindingError(
      blocking,
      `The local dev harness refused to start: ${blocking.length} finding(s) that this project's configuration has to resolve first.\n${report}`,
    );
  }

  // The non-blocking path, and the common one. To stderr for the reason the version and Fast
  // Refresh warnings go there: this is output *about* the loop, and a page that carried it
  // would read as the Cell's own.
  process.stderr.write(`${report}\n`);

  return { substitutions };
}
