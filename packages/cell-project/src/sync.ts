/**
 * `sync`: the one verb that writes, and the only one that needs a designer.
 *
 * Decision source: GitHub Issue #99 (https://github.com/MangMax/forguncy-react-workspace/issues/99),
 * executing #19's flow through #20's executor and #93's retry-safe reporting.
 *
 * ## Why this takes a port instead of connecting
 *
 * An authorized MCP connection is the caller's: the Agent's session, or a project-owned adapter
 * that knows its own URL and credentials. A library that opened one itself would be a second
 * transport next to the one #20 measured, and — worse — a `sync` that could start a Forguncy
 * process or dial a designer nobody authorized. So this module takes a `ForguncySyncPort` and
 * nothing else, and the CLI's `--port <module>` is the seam a project hands one in through.
 *
 * ## Everything that protects a target is `mcp-sync`'s
 *
 * The batch executor re-reads the listing and every target immediately before planning it, so a
 * retry after a failed attempt is classified from the target's *current* content (#93); the plan
 * refuses a diverged cell (`cell-diverged`) and refuses to overwrite designer work under the
 * default `preserve-designer-edits` policy; the extension references are audited against the
 * project's own rows (#87). This module supplies the artifacts, the per-Cell decisions and the
 * registry, then reports the batch's per-target outcome. It does not re-decide any of that, and
 * it never turns a held write into a sent one.
 *
 * ## What a written run still does not establish
 *
 * That the designer accepted the calls. It says nothing about runtime behaviour on the generated
 * page — opening the locator does, and a green `sync` is not Forguncy runtime validation
 * (AGENTS.md rules 6–7). `formatProjectSyncReport` prints the locator when there is one for the
 * same reason `mcp-sync`'s own report does.
 */

import { cellTargetLabel, executeCellSyncBatch, resolveCellSyncTargets } from "@forguncy-react-workspace/mcp-sync";
import type {
  CellOverwritePolicy,
  CellSyncBatchReport,
  CellSyncRun,
  ForguncySyncPort,
  SyncCellInput,
} from "@forguncy-react-workspace/mcp-sync";

import { cellFingerprint } from "./deployment-ledger.ts";
import { cellLockOf } from "./project.ts";
import type { ProjectBuild } from "./build.ts";
import { staticPreflight } from "./static-preflight.ts";
import { cellAssetRequirements, formatAssetStatuses, projectAssetStatuses, projectExtensionAssets } from "./extension-asset-status.ts";
import type { ProjectExtensionAssetStatus } from "./extension-asset-status.ts";
import { requireCompiledCells } from "./compiled-cells.ts";
import { designerEvidence, formatDesignerEvidence, observeSyncPort, readSyncedTarget, sourceEvidence, targetEvidence } from "./designer-evidence.ts";
import type { DesignerEvidence } from "./designer-evidence.ts";
import { builtDelivery, designerDelivery, formatDelivery } from "./cell-delivery.ts";
import { sameDesignerProject } from "./designer-path.ts";
import { planProjectAgainstPort } from "./plan.ts";

/** One target's outcome, in the report's vocabulary. */
export interface SyncedCellReport {
  readonly target: { readonly pageName: string; readonly cell: string };
  readonly preSyncComparison: ReturnType<typeof targetEvidence>;
  readonly delivery: ReturnType<typeof builtDelivery> & ReturnType<typeof designerDelivery>;
  readonly readBack: {
    readonly actualFingerprint?: string | null;
    readonly comparison: ReturnType<typeof targetEvidence>;
    readonly designerReferences: readonly string[] | null;
    readonly error: string | null;
  } | null;
  readonly runtimeEvidence: { readonly buildId: string; readonly selector: string } | null;
  readonly cellId: string;
  readonly label: string;
  readonly status: CellSyncRun["status"] | "transport-failure" | "not-attempted";
  /** True when this run changed the Cell or the project. */
  readonly mutated: boolean;
  /** The run's diagnostics, when it produced any. */
  readonly diagnostics: readonly { readonly code: string; readonly message: string; readonly fixOwner: string }[];
  /** The locator to open, present on `written` and `unchanged`. */
  readonly runtimeUrl: string | null;
  /** Present on `transport-failure`: what the failure knows about whether the write landed (#93). */
  readonly transportFailure: {
    readonly stage: string;
    readonly operation: string;
    readonly mutationState: string;
    /** Why the transport call failed — the error's own message, or the report would be unactionable. */
    readonly message: string;
    /** Whether the project save is known to have persisted after the failure (#93). */
    readonly projectSave: string;
    /** The flow's own retry guidance for this exact state — a rule, not a derived guess. */
    readonly retryGuidance: string;
  } | null;
}

/** What one explicit sync did. */
export interface ProjectSyncReport {
  readonly source: ReturnType<typeof sourceEvidence>;
  readonly designer: DesignerEvidence;
  readonly extensionAssets: readonly ProjectExtensionAssetStatus[];
  readonly root: string;
  readonly portDescription: string;
  /** Targets this batch is known to have changed. */
  readonly mutated: readonly string[];
  /** Targets whose write state is unknown after a transport failure (#93). */
  readonly uncertain: readonly string[];
  readonly stoppedEarly: boolean;
  readonly cells: readonly SyncedCellReport[];
}

export interface SyncProjectOptions {
  readonly userFile?: string;
  readonly expectedProject?: string;
  readonly port: ForguncySyncPort;
  /** How to describe the port in the report — a designer URL, or "recording port". */
  readonly portDescription?: string;
  /**
   * What to do after a target throws a transport failure.
   *
   * Defaults to `stop`: a failure leaves the project in a state nobody established, and the next
   * target's write would be built on it. `continue` exists for a diagnostic run, and either way
   * the report keeps what already happened.
   */
  readonly onTransportFailure?: "stop" | "continue";
  /** Whether a resolved failure (a refusal, a declined save) stops the batch. Defaults to `continue`. */
  readonly onFailedRun?: "stop" | "continue";
  /**
   * What to do about a target that diverged from the repository declaration (#179).
   *
   * Defaults to `preserve-designer-edits` — refuse, and report the field-level drift. `restore`
   * overwrites the declared bindings from the repository while preserving the `eventHandlers`
   * command body; `restore-all` additionally clears that body; `force` overwrites everything
   * including undeclared designer work. The policy is the caller's decision, never the config's:
   * a restore is an explicit act, not a project default.
   */
  readonly overwrite?: CellOverwritePolicy;
}

/**
 * The compiled artifacts a sync writes, or a refusal naming the Cells that did not compile.
 *
 * The guard is `compiled-cells.ts`'s, shared with `plan` (#157); only the sentence is this verb's,
 * because "nothing was read and nothing was written" is a claim about a sync and not about a plan.
 */
function compiledCells(build: ProjectBuild): readonly { readonly cellId: string; readonly artifact: SyncCellInput["artifact"] }[] {
  return requireCompiledCells(
    build,
    (rejected, total) =>
      `Cannot sync: ${rejected.length} of ${total} Cell(s) did not compile (${rejected
        .map(cell => cell.cellId)
        .join(", ")}). Nothing was read and nothing was written. Run the build and read its report.`,
  );
}

const NO_DIAGNOSTICS: readonly { readonly code: string; readonly message: string; readonly fixOwner: string }[] = [];

/**
 * One target's outcome, from whichever of the batch's three shapes it has.
 *
 * The three are the executor's own (#93): a run, a structured transport failure, and a target an
 * earlier outcome stopped the batch from reaching. Collapsing them into one status would lose the
 * distinction between "this failed" and "this never started", which is the whole point of the
 * report the retry logic reads.
 *
 * `mutated` exists on three of the four run statuses and means "this run changed project state" —
 * on `written` the write itself, on `unchanged`/`failed` a save that persisted a dirty project.
 * A `refused` run changed nothing by definition, and the union says so rather than requiring a
 * field that would always be false.
 */
function outcomeOf(outcome: CellSyncBatchReport["outcomes"][number]): Omit<SyncedCellReport, "target" | "delivery" | "preSyncComparison" | "runtimeEvidence" | "readBack"> {
  const cellId = outcome.cellId;

  if (outcome.kind === "run") {
    const run = outcome.run;
    return {
      cellId,
      label: cellTargetLabel(run.target),
      status: run.status,
      mutated: "mutated" in run ? run.mutated : false,
      diagnostics: run.diagnostics.map(diagnostic => ({
        code: diagnostic.code,
        message: diagnostic.message,
        fixOwner: diagnostic.fixOwner,
      })),
      runtimeUrl: run.status === "written" || run.status === "unchanged" ? run.runtime.pageUrl : null,
      transportFailure: null,
    };
  }

  if (outcome.kind === "transport-failure") {
    return {
      cellId,
      label: cellTargetLabel(outcome.error.target),
      status: "transport-failure",
      // A transport failure does not know whether it landed. `mutation.state === "written"` is the
      // one case where it does, and it is already counted in the batch's `mutatedTargets`.
      mutated: outcome.error.mutation.state === "written",
      diagnostics: NO_DIAGNOSTICS,
      runtimeUrl: null,
      transportFailure: {
        stage: outcome.error.stage,
        operation: outcome.error.operation,
        mutationState: outcome.error.mutation.state,
        message: outcome.error.message,
        projectSave: outcome.error.projectSave,
        retryGuidance: outcome.error.retryGuidance,
      },
    };
  }

  return {
    cellId,
    label: cellTargetLabel(outcome.target),
    status: "not-attempted",
    mutated: false,
    diagnostics: NO_DIAGNOSTICS,
    runtimeUrl: null,
    transportFailure: null,
  };
}

/**
 * Executes the sync: reads, plans, writes, and reports — one explicit call, one batch.
 *
 * The batch is the executor's, so every target is read and planned individually and immediately
 * before its write (#19's "before mutation" means before *this* mutation). A registry with two
 * ids claiming one destination, or a Cell this project does not declare, throws before anything is
 * read or written.
 */
export async function syncProject(build: ProjectBuild, options: SyncProjectOptions): Promise<ProjectSyncReport> {
  const cells = compiledCells(build);
  const registry = build.project.registry;
  resolveCellSyncTargets(registry, cells.map(cell => cell.cellId));

  const preflight = staticPreflight(build.project.root, cells.map(cell => cell.cellId), options.userFile, true);
  if (preflight.errors.length) throw new Error(preflight.errors.join("\n"));
  const assets = projectExtensionAssets(build.project.root);
  const configured = registry.runtime.designerProjectPath;
  if (configured && options.expectedProject && !sameDesignerProject(configured, options.expectedProject)) {
    throw new Error("The requested designer differs from runtime.designerProjectPath.");
  }
  const expected = options.expectedProject ?? configured;
  const designer = await designerEvidence(expected, options.port);
  const source = sourceEvidence(build.project.root);
  const context = {
    root: build.project.root,
    portDescription: options.portDescription ?? "caller-supplied port",
    source,
    designer,
  };
  if (designer.block !== null) {
    const reason = designer.block;
    const plan = await planProjectAgainstPort(build, options);
    return {
      ...context,
      mutated: [],
      uncertain: [],
      stoppedEarly: false,
      extensionAssets: plan.report.extensionAssets,
      cells: plan.report.cells.map(cell => ({
        cellId: cell.cellId,
        label: cell.label,
        target: cell.target,
        preSyncComparison: cell.comparison,
        delivery: cell.delivery,
        readBack: null,
        status: "refused",
        mutated: false,
        diagnostics: [{ code: "designer-project-precondition", message: reason, fixOwner: "project-state" }],
        runtimeUrl: null,
        runtimeEvidence: null,
        transportFailure: null,
      })),
    };
  }
  const observations = cells.map((): Parameters<typeof observeSyncPort>[2] => ({}));
  const report = await executeCellSyncBatch(
    registry,
    cells.map((cell, index) => ({
      cellId: cell.cellId,
      artifact: cell.artifact,
      // The Cell's own local projection, per Cell: #4 defines a strategy per
      // `(packageName, cellTarget)`, and the artifact was compiled against exactly this list.
      decisions: cellLockOf(build.project, cell.cellId).decisions,
      port: observeSyncPort(options.port, expected, observations[index]!),
      ...cellAssetRequirements(build.project, cell.cellId, assets),
      // The binding declaration the registry carries (#178). Passed per Cell so the sync takes over
      // exactly the declared fields; the batch executor defaults to this same registry value, so an
      // explicit pass here is what keeps the two reading the one declaration.
      ...(build.project.registry.require(cell.cellId).bindings === undefined
        ? {}
        : { bindings: build.project.registry.require(cell.cellId).bindings }),
      ...(options.overwrite === undefined ? {} : { overwrite: options.overwrite }),
    })),
    {
      ...(options.onTransportFailure === undefined ? {} : { onTransportFailure: options.onTransportFailure }),
      ...(options.onFailedRun === undefined ? {} : { onFailedRun: options.onFailedRun }),
    },
  );

  const actualCells: SyncedCellReport[] = [];
  for (const [index, outcome] of report.outcomes.entries()) {
    const cell = cells[index]!;
    const observation = observations[index]!;
    const target = { pageName: outcome.target.pageName, cell: outcome.target.cell };
    const summary = outcomeOf(outcome);
    const buildId = cell.artifact.runtimeBuildId;
    const bindings = registry.require(cell.cellId).bindings;
    const runtimeEvidence = summary.runtimeUrl === null || buildId === undefined
      ? null : { buildId, selector: `[data-fgc-build="${buildId}"]` };
    const readBack = summary.runtimeUrl === null ? null : await readSyncedTarget(options.port, expected, target);
    actualCells.push({
      ...summary, target, runtimeEvidence,
      preSyncComparison: targetEvidence(observation.read, cell.artifact.code, bindings, target.pageName),
      delivery: { ...builtDelivery(build.project, cell.cellId, cell.artifact), ...designerDelivery(observation.read, observation.listings) },
      readBack: readBack === null ? null : {
        actualFingerprint: readBack.read ? cellFingerprint(readBack.read) : null,
        comparison: targetEvidence(readBack.read, cell.artifact.code, bindings, target.pageName),
        designerReferences: designerDelivery(readBack.read, undefined).designerReferences,
        error: readBack.error,
      },
    });
  }
  return {
    ...context,
    mutated: report.mutatedTargets.map(cellTargetLabel),
    uncertain: report.uncertainTargets.map(cellTargetLabel),
    stoppedEarly: report.stoppedEarly,
    cells: actualCells,
    extensionAssets: projectAssetStatuses(assets, build.project, cells, new Map(report.outcomes.flatMap(outcome =>
      outcome.kind === "run" ? [[outcome.cellId, outcome.run.plan] as const] : []))),
  };
}

/** The report as lines a terminal or a PR body can carry. */
export function formatProjectSyncReport(report: ProjectSyncReport): string {
  const lines: string[] = [
    ...formatDesignerEvidence(report.source, report.designer),
    `Port: ${report.portDescription}`,
    "",
  ];

  lines.push(...formatAssetStatuses(report.extensionAssets));
  for (const cell of report.cells) {
    lines.push(`Cell ${cell.cellId} -> ${cell.label}: ${cell.status}${cell.mutated ? " (project changed)" : ""}`);
    lines.push(`  Before sync — target code: ${cell.preSyncComparison.code}; declared bindings: ${cell.preSyncComparison.bindings}`);
    for (const row of cell.preSyncComparison.bindingDrift ?? []) lines.push(`    ${row.field}: expected ${JSON.stringify(row.declared)}, read ${JSON.stringify(row.readBack)}`);
    lines.push("  Dependency evidence from the pre-sync read:", ...formatDelivery(cell.delivery, cell.delivery));
    if (cell.readBack !== null) {
      lines.push(
        `  Read-back — target code: ${cell.readBack.comparison.code}; declared bindings: ${cell.readBack.comparison.bindings}`,
        `  Read-back library references: ${cell.readBack.designerReferences?.join(", ") || (cell.readBack.designerReferences === null ? "(unobserved)" : "(none)")}`,
      );
      if (cell.readBack.error !== null) lines.push(`  Read-back error: ${cell.readBack.error}`);
    }
    if (cell.runtimeUrl !== null) {
      lines.push(`  locator: ${cell.runtimeUrl}`);
    }
    if (cell.runtimeEvidence !== null) lines.push(`  Expected mounted build selector: ${cell.runtimeEvidence.selector}`);
    for (const diagnostic of cell.diagnostics) {
      lines.push(`  ${diagnostic.code} (fix owner: ${diagnostic.fixOwner}): ${diagnostic.message}`);
    }
    if (cell.transportFailure !== null) {
      lines.push(
        `  transport failure at ${cell.transportFailure.stage}/${cell.transportFailure.operation}: mutation state "${cell.transportFailure.mutationState}", project save "${cell.transportFailure.projectSave}".`,
        `  error: ${cell.transportFailure.message}`,
        `  retry: ${cell.transportFailure.retryGuidance}`,
      );
    }
    lines.push("");
  }

  if (report.mutated.length > 0) {
    lines.push(`Changed: ${report.mutated.join(", ")}`);
  }
  if (report.uncertain.length > 0) {
    lines.push(`Unknown write state after a transport failure: ${report.uncertain.join(", ")} — re-read before retrying #93.`);
  }
  if (report.stoppedEarly) {
    lines.push("The batch stopped early: a later target was never attempted.");
  }
  lines.push(
    "A run establishes that the designer accepted these calls. Runtime behaviour on the generated page is verified by opening the locator — a green sync is not Forguncy runtime validation.",
  );
  return lines.join("\n");
}
