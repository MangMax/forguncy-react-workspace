/**
 * The designer-operation surface a sync needs, and the reason some operations are
 * missing from it.
 *
 * Decision source: GitHub Issue #19 — "Spec: one-way MCP sync from generated
 * artifacts to Forguncy ReactCellType"
 * (https://github.com/Mang-X/forguncy-react-workspace/issues/19).
 *
 * #19's "Required MCP flow" is written against *actual* capabilities and then
 * hedges each one with "or the exact supported equivalent", which makes the
 * question "which call do we actually make" part of the contract rather than an
 * implementation detail. This module is how that question is answered without
 * anyone having to remember it: the port declares one method per designer call the
 * flow needs, and a method exists here **only** when some evidence established the
 * call's name. See `capability-surface.ts` for the registry that pairs each method
 * with the evidence, and `capability-surface.test.ts` for the regression that makes
 * "the port has no more methods than the evidence supports" a failing test rather
 * than a convention.
 *
 * ## The boundary this port was written to hold, and how it was settled
 *
 * #19's flow needs two operations whose call names the evidence at the time did not
 * record — reading a Cell's current source, and saving the project — so both were
 * deliberately **absent** from this port and every plan refused. #20 executed both
 * against a real Forguncy 12.0.100.0 session, and the port now carries them:
 * `readCellSource` (the established call is `api.page.getCells`) and `saveProject`
 * (`api.app.saveProject`). The rule did not change with the answer: a port method
 * named by guesswork is still the failure this arrangement prevents, which is why the
 * evidence source records *which other plausible call was rejected and why*
 * (`api.page.readCellCode` truncates at 12,000 characters) rather than only the one
 * that was chosen.
 *
 * ## What these types are, and are not
 *
 * They describe what the *sync flow* needs, not the raw designer payloads. Where
 * the evidence pins a field name the name is the platform's — `pageName`, `cell`,
 * `cellTypeProps.code`, `cellTypeProps.frontendLibraries[].libraryId`,
 * `errorCount` — because renaming a field the product returns would hide the one
 * fact a reader most needs to check. Where it does not, the name is this contract's
 * and the adapter owns the correspondence; each such field says so.
 *
 * There is deliberately no index signature on any of them: `[key: string]: unknown`
 * would let a misspelled field type-check, which is how a call shape silently
 * drifts away from the one that was measured (#27's review reached the same rule).
 */

import type { ExtensionLibraryListing, FrontendLibraryReference, NormalizedCellBindings } from "@forguncy-react-workspace/core";

/** Explicit project-level ZIP upload. Cell sync ports can omit this capability. */
export interface ExtensionUploadPort {
  uploadFrontendLibrary(request: { libraryId: string; packageFilePath: string; replaceVersion?: string }, guard?: DesignerProjectGuard): Promise<{
    requiresRegenerate: boolean;
    warnings: readonly string[];
  }>;
}

// ---------------------------------------------------------------------------
// api.app.listFrontendLibraries
// ---------------------------------------------------------------------------

/**
 * The argument shape `api.app.listFrontendLibraries` was called with.
 *
 * `Record<string, never>` rather than `{}`: every observed call passes an empty
 * object — `api.app.listFrontendLibraries({})` — and this type says precisely that,
 * so adding an option is a deliberate edit against new evidence instead of a field
 * that quietly compiles.
 */
export type ListFrontendLibrariesRequest = Record<string, never>;

/** What `api.app.listFrontendLibraries` answers. `core` owns this shape (#12). */
export type ListFrontendLibrariesResult = readonly ExtensionLibraryListing[];

// ---------------------------------------------------------------------------
// api.page.getCells
// ---------------------------------------------------------------------------

/**
 * Which Cell to read, in the platform's own two fields.
 *
 * The request type `api.page.getCells` accepts is a *range* request
 * (`range` or `row`/`col`/`rowCount`/`colCount`), not a Cell locator — but a sync
 * reads exactly one Cell, and #19's safety rule is about *that* Cell, so this type
 * names the one destination rather than exposing the range vocabulary. The adapter
 * owns turning it into the read the product accepts; the contract deliberately does
 * not carry a range it would never use.
 */
export interface ReadCellSourceRequest {
  readonly pageName: string;
  readonly cell: string;
}

/**
 * What `api.page.getCells` answers about one Cell, in this contract's vocabulary.
 *
 * Deliberately **not** the platform's `GetCellsResponse`. #20's execution measured
 * three facts about that response that decide whether the divergence check can run,
 * and all three are the reason this type is a typed union rather than a
 * `DeployedCellState` alias:
 *
 * 1. **An absent Cell is a blank Cell.** `getCells` returns only cells that have
 *    content, a type, a name or a binding, so a cell with nothing on it does not
 *    appear in `cells` at all — it is not an entry with an empty `value`. A reader
 *    that treated a short array as a transport failure would refuse every fresh
 *    target.
 * 2. **A Cell that holds something that is not a ReactCellType is reported, not
 *    hidden.** Such a cell comes back with a `value` or another `cellType` and no
 *    `cellTypeProps.code`. That is `foreign-code` — designer work #19 forbids
 *    overwriting silently — and it is a *different* state from blank. Collapsing
 *    the two would overwrite a designer's cell the moment it contained only text.
 * 3. **The reference list is dropped when it is empty.** Writing
 *    `frontendLibraries: []` persists *no* field, so a read of an extension-free
 *    Cell reports the field as absent; writing `[]` over a Cell that had one clears
 *    it. So "absent" from the product means "empty" to sync, and the mapping belongs
 *    to the adapter because it is the product's behaviour rather than this
 *    contract's wish.
 *
 * All three are facts about Forguncy 12.0.100.0 measured by #20; a different product
 * version could differ, and the evidence source says so.
 */
export type ReadCellSourceResult =
  /** Nothing is on the Cell: the product returned no entry for it. */
  | { readonly kind: "blank" }
  /**
   * The Cell holds something that is not a managed ReactCellType — text, another
   * cell type, a binding — so it was not written by this flow. Carries the code-like
   * content when the product reported any, because that content is what the
   * divergence check must classify rather than overwrite blindly.
   */
  | { readonly kind: "occupied"; readonly code: string }
  /** The Cell is a ReactCellType: its generator code and its library references. */
  | {
      readonly kind: "react-cell";
      readonly code: string;
      /**
       * The references the Cell carries, `[]` when the product reports none.
       *
       * Normalised here rather than left optional: the product omits the field for an
       * empty list, and `DeployedCellState` already distinguishes "reported as empty"
       * from "not stated", so the adapter collapses the product's two spellings of
       * *empty* into one and never invents a value for *absent*.
       */
      readonly frontendLibraries: readonly FrontendLibraryReference[];
      /**
       * The Cell's binding-bearing `cellTypeProps`, verbatim from the read (#179).
       *
       * Carried because field-level drift detection compares the read-back against the
       * repository declaration, and the `eventHandlers` command-body merge reads the designer's
       * attached command trees out of it. Verbatim rather than pre-digested: the comparison and
       * the merge each normalize what they need, and a transport that filtered keys here would be
       * deciding — at the wrong layer — which binding fields exist. This is the raw props object
       * the product returned for the cell, never a re-serialization of it.
       */
      readonly bindingProps: Readonly<Record<string, unknown>>;
    };

// ---------------------------------------------------------------------------
// api.page.setCells
// ---------------------------------------------------------------------------

/**
 * The cell type every managed Cell is written as.
 *
 * A literal rather than a `string`, because sync resolves *React* Cells: writing
 * this payload onto another cell type would be a silent platform-level mistake, and
 * the value is fixed by evidence (the skill's `api.page.setCells` example and #5's
 * probe pages both write `ReactCellTypeCellType`).
 */
export type SetCellsCellType = "ReactCellTypeCellType";

/**
 * The same cell-type name, as a *value*, for the **write** direction.
 *
 * A runtime constant rather than only the type above because it is the value `SetCellsCell`
 * sends, so the name sync writes is stated once rather than spelled at each call site.
 *
 * **Not the name to recognise our own writes by.** The product accepts several spellings of
 * this cell type on the way in and reports one on the way out; see
 * {@link REACT_CELL_TYPE_READ_BACK_NAMES}. Using this write alias as the read check is what
 * #115 found: the adapter refused Cells it had just written itself.
 */
export const REACT_CELL_TYPE_NAME: SetCellsCellType = "ReactCellTypeCellType";

/**
 * The cell-type names `api.page.getCells` reports for a Cell that **is** a ReactCellType.
 *
 * Two entries, and their provenance is deliberately different — one is measured, one is
 * tolerance, and the data says which is which rather than leaving a reader to assume both.
 *
 * - **`ReactCellType` — measured.** #115 probed Forguncy `12.0.101.0`: `api.page.setCells`
 *   accepted `ReactCellTypeCellType`, `ReactCellType` and the display name `React AI 单元格`
 *   for the same cell type (the `setCells` reference states this as 内置别名、类型名或显示名),
 *   and all three read back through `api.page.getCells` as `cellType: "ReactCellType"` with the
 *   same `cellTypeProps.code` byte for byte. The product's own reference
 *   (`/apis/cellTypes/ReactCellType.md`) and cell-type index (`/apis/cellTypes/index.md`) also
 *   name this cell type `ReactCellType`; `ReactCellTypeCellType` appears in neither, which is
 *   consistent with it being an input alias the product normalizes away on the way out. #120
 *   re-confirmed the read-back on `12.0.102.0` through the shipped adapter.
 * - **`ReactCellTypeCellType` — the write alias, retained as tolerance for the build this
 *   repository *pins*.** #5 established the contract on `12.0.100.0` and #20 executed the flow
 *   there, but neither recorded which name that build *reported* — #20's read-back step recorded
 *   `cellTypeProps` and not `cellType`, and the recognition check that compares against the write
 *   alias was added during #74's review, i.e. after the run. `12.0.100.0` is not installed here,
 *   so its read-back name is **unmeasured** rather than known to differ. Omitting the alias would
 *   therefore risk reproducing #115's own defect on the pinned build — the adapter refusing Cells
 *   it had just written — so the alias is recognised too.
 *
 * The tolerance is bounded, and it is bounded by *this cell type's own names*: both entries are
 * names the product documents for ReactCellType, so neither can match a foreign cell type, and
 * the `code` condition below is untouched by the name set. It is not the "accept anything that
 * looks React-ish" layer the repository refuses: a name outside this list fails closed as
 * `occupied`, and a test pins that with a name adjacent to these two.
 *
 * `UserControlPageCellType` is the product's other cell type and reads back as itself with
 * `cellTypeProps: { overflowMode }` and no `code` at all (measured, same session), so the
 * `code` condition alone already separates it — the name check is what keeps the claim true
 * rather than merely currently-unfalsified.
 */
export const REACT_CELL_TYPE_READ_BACK_NAMES = ["ReactCellType", "ReactCellTypeCellType"] as const;

/**
 * The `cellTypeProps` half of one Cell.
 *
 * The two fields #19 requires sync to write — `code` (the generated source) and
 * `frontendLibraries` (canonicalized to `[{ libraryId }]` by #6/#12, never a display name) —
 * plus the host-binding fields the declared-field takeover writes or carries through (#179).
 * Those are `unknown` because their wire shape is the platform's measured `cellTypeProps` schema
 * rather than a type this contract re-asserts: the takeover produces them from the validated
 * declaration and the read-back, and a narrower type here would either re-declare the schema a
 * second time or force a cast at the write.
 */
export interface SetCellsCellTypeProps {
  readonly code: string;
  readonly frontendLibraries: readonly FrontendLibraryReference[];
  readonly dataSources?: unknown;
  readonly permissions?: unknown;
  readonly availableServerCommands?: unknown;
  readonly properties?: unknown;
  readonly eventHandlers?: unknown;
  readonly uploadLimit?: unknown;
  readonly libraries?: unknown;
}

/**
 * One Cell in a `api.page.setCells` request.
 *
 * The field names are the platform's. `rowSpan` / `colSpan` are *not* here on
 * purpose: the documented example carries them, nothing records whether omitting
 * them preserves or resets a cell's geometry, and geometry is a designer/layout
 * concern rather than a generated-artifact one (#4). `SYNC_MUTATION_OMITTED_FIELDS`
 * in `sync-plan.ts` records the omission and the guarantee that waits on it, so the
 * open question is a field a reader can find instead of a silence.
 */
export interface SetCellsCell {
  readonly cell: string;
  readonly cellType: SetCellsCellType;
  readonly cellTypeProps: SetCellsCellTypeProps;
  /**
   * The host bindings this Cell is declared authoritative for (#178/#179), when it manages any.
   *
   * Carried on the write rather than consulted earlier because the transport is where the
   * per-field takeover is applied: declared fields are written from this declaration, undeclared
   * fields are carried through from the read-back. `undefined` is the all-pass-through default —
   * a pre-#178 cell, or one that declares no `bindings` block — and the write then behaves exactly
   * as #141's unconditional preserve.
   */
  readonly bindings?: NormalizedCellBindings;
  /**
   * `--restore-all`: clear the designer-side `eventHandlers` command bodies rather than merging
   * them in. Absent/false is the default and `--restore`'s behaviour — the command tree the
   * designer attached to a declared event survives the write.
   */
  readonly clearEventBodies?: boolean;
}

export interface SetCellsRequest {
  readonly pageName: string;
  readonly cells: readonly SetCellsCell[];
}

/**
 * The mark that separates a request a plan authorised from the payload describing it.
 *
 * Declared rather than created: nothing reads it at runtime — the barrier is at the call
 * site — and a value that never exists cannot be printed, serialized or compared by
 * accident.
 */
declare const ISSUED_SET_CELLS_REQUEST: unique symbol;

/**
 * A `setCells` request a plan authorised, and the only thing
 * {@link ForguncySyncPort.setCells} accepts.
 *
 * The brand cannot be named outside this module, so no caller can construct a value of this
 * type; {@link issueSetCellsRequest} is the single construction point. Without it the claim
 * "the payload is not the permission" is only a convention: `CellSyncMutation` is
 * deliberately structurally equal to `SetCellsRequest` — it is the plan's report shape and
 * has to read like the platform's call does — so handing `plan.write.mutation` straight to
 * the port compiles, and skips `planSetCellsDispatch` for exactly the refused and skipped
 * plans the gate exists to hold back.
 */
export type IssuedSetCellsRequest = SetCellsRequest & { readonly [ISSUED_SET_CELLS_REQUEST]: true };

/**
 * Mint the one value {@link ForguncySyncPort.setCells} accepts.
 *
 * Deliberately **not** exported from the package barrel: whoever can mint an issued request
 * can bypass the gate, so this stays reachable only from the dispatch that makes the
 * decision. The assertion is the standard opaque-type construction — the brand has no
 * runtime representation, so there is no other way to produce one.
 */
export function issueSetCellsRequest(request: SetCellsRequest): IssuedSetCellsRequest {
  return request as IssuedSetCellsRequest;
}

// ---------------------------------------------------------------------------
// api.app.getProjectSaveStatus
// ---------------------------------------------------------------------------

/**
 * The argument shape `api.app.getProjectSaveStatus` was called with.
 *
 * `Record<string, never>` for the same reason as the listing request: the observed
 * call is `api.app.getProjectSaveStatus({})`, and a type that said `{}` would accept
 * any object.
 */
export type ProjectSaveStatusRequest = Record<string, never>;

/**
 * What `api.app.getProjectSaveStatus` answers.
 *
 * The two fields the sync's save decision reads, named as the product names them.
 * `containsUnsavedChanges` is the one that decides whether a save is *required*: #20
 * measured that a `setCells` write leaves it `true` and that `saveProject` clears it,
 * which is what turns #19's "save if the contract requires it" into an answerable
 * question instead of a policy someone remembered.
 *
 * `currentFilePath` also identifies the project for a caller that pins a designer destination.
 */
export interface ProjectSaveStatus {
  readonly containsUnsavedChanges: boolean;
  /** Designer-side file path when the active project has one and the port exposes it. */
  readonly currentFilePath?: string;
}

// ---------------------------------------------------------------------------
// api.app.saveProject
// ---------------------------------------------------------------------------

/**
 * The argument shape `api.app.saveProject` was called with.
 *
 * This call takes no parameters — it saves the project to its current file path —
 * so there is no request type to declare beyond the empty record, and the port method
 * below takes none.
 */

/**
 * What `api.app.saveProject` answers.
 *
 * `saved` is set only by `saveProject` (`getProjectSaveStatus` returns it absent), and
 * #20 measured it `true` with `containsUnsavedChanges` cleared afterwards. It is
 * carried because it distinguishes "the product saved" from "the product was asked to
 * and declined", which is exactly the case a transport could otherwise paper over.
 */
export interface ProjectSaveResult {
  readonly saved: boolean;
}

// ---------------------------------------------------------------------------
// api.app.checkProjectErrors
// ---------------------------------------------------------------------------

/**
 * What `api.app.checkProjectErrors` answers.
 *
 * `errorCount` is the platform's own field name, recorded in #5's probe as
 * `errorCount: 0`. Nothing else about the payload is included because nothing else
 * was observed, and #19 cares about exactly this one number: non-zero is a sync
 * validation failure.
 */
export interface ProjectErrorReport {
  readonly errorCount: number;
}

// ---------------------------------------------------------------------------
// generating the project
// ---------------------------------------------------------------------------

/**
 * Which page to generate.
 *
 * `pageName` is this contract's field, and #20 measured that the product **ignores** it:
 * `api.app.generatePageAsync({ pageName: "…" })` and `api.app.generatePageAsync({})`
 * returned byte-identical results. The product's only parameter is `skipCheckProjectError`;
 * generation is project-wide, not per-page. The field is carried anyway because the
 * *locator* has to name a page (see {@link GeneratedPage}), and the adapter is what turns
 * the project-wide call's base URL into a page-specific one.
 */
export interface GeneratePageRequest {
  readonly pageName: string;
}

/**
 * The runtime locator #19 requires sync to return for browser verification.
 *
 * `pageUrl` is this contract's name for the generated runtime URL, not a field the product
 * returns: #5 observed the *URL* (through `location.href` on the generated page), not the
 * response object it came in, and #20 measured that the response's own `url` is the runtime
 * **base** (`http://localhost:63982/Forguncy`) with no page in it. So the correspondence —
 * base plus the page route `/<encoded pageName>` — is the adapter's to get right, and it is
 * the one thing that decides whether `pageUrl` opens the page that was just synchronized or
 * the project's start page. A caller that gets it wrong verifies the wrong page and reports
 * success, which is why `designer-transport.ts` states the measurement next to the mapping.
 *
 * `pageName` travels with it so a caller holding several sync results can tell which page
 * each locator belongs to.
 */
export interface GeneratedPage {
  readonly pageName: string;
  readonly pageUrl: string;
}

// ---------------------------------------------------------------------------
// The port
// ---------------------------------------------------------------------------

/**
 * The designer operations the one-way flow is defined over.
 *
 * A port rather than a client, for the reason #6's `CellBundlerPort` is one: this
 * package states the *contract*, and the transport — which MCP session, which
 * connection, which retry policy — belongs to the implementation Issue (#20). It
 * also keeps the contract testable: the regressions here supply a stub, which is
 * the only honest way to test a boundary that cannot be executed without a real
 * Forguncy project.
 *
 * Every method's name is the capability id in camel case, so the registry and the
 * port cannot drift: `capability-surface.ts` types each capability's `portMethod` as
 * `keyof ForguncySyncPort`.
 *
 * Deliberately **not** a method: anything that reads repository source. #19 makes the
 * repository the source of truth and designer-to-repo synchronisation a future
 * explicit feature, so the port has no shape that could carry designer state *into*
 * the project — "one-way" is a property of this interface rather than a rule someone
 * has to remember.
 */
export interface ForguncySyncPort {
  /** Resolve the stable ids and globals of the extensions the artifact references. */
  readonly listFrontendLibraries: (request: ListFrontendLibrariesRequest) => Promise<ListFrontendLibrariesResult>;
  /**
   * Read the source and library references one Cell currently holds.
   *
   * Takes a Cell locator rather than a `DeployedCellState`, because the two are
   * different answers: this is the *call*, and `DeployedCellState` is what a caller
   * makes of its result — including the case where the call was not made at all
   * (`not-attempted`) or failed. Collapsing them would make "we read it and it was
   * blank" indistinguishable from "we never looked", which is the distinction
   * `divergence.ts` exists to keep.
   */
  readonly readCellSource: (request: ReadCellSourceRequest) => Promise<ReadCellSourceResult>;
  /**
   * Write one Cell's generated source and its library references.
   *
   * Takes {@link IssuedSetCellsRequest} rather than `SetCellsRequest` on purpose: that is
   * the request `planSetCellsDispatch` minted, so this call cannot be reached with a
   * payload the plan refused or with one for a target the plan had decided to skip. The
   * transport never inspects the brand — it is a compile-time barrier at the call site,
   * which is where the mistake would otherwise be made.
   */
  readonly setCells: (request: IssuedSetCellsRequest, guard?: DesignerProjectGuard) => Promise<void>;
  /** Read whether the project has unsaved changes, so the save step can be conditional. */
  readonly getProjectSaveStatus: (request: ProjectSaveStatusRequest) => Promise<ProjectSaveStatus>;
  /** Persist the project to its current file path. */
  readonly saveProject: (guard?: DesignerProjectGuard) => Promise<ProjectSaveResult>;
  /** Report the project's current error count. */
  readonly checkProjectErrors: () => Promise<ProjectErrorReport>;
  /** Generate the page and report the runtime locator for browser verification. */
  readonly generatePageAsync: (request: GeneratePageRequest, guard?: DesignerProjectGuard) => Promise<GeneratedPage>;
}

export interface DesignerProjectGuard {
  readonly currentFilePath: string;
  readonly requireClean?: boolean;
  readonly expectedCell?: ReadCellSourceResult;
}

/**
 * The established designer calls, as the port names them.
 *
 * Ordered to match the capability registry, so `establishedSyncPortMethods()` and this
 * list are comparable element-wise rather than as sets — the guard that keeps a
 * plausible-looking call off the port reads both, and an order difference would make it
 * report drift that is not there.
 */
export const FORGUNCY_SYNC_PORT_METHODS = [
  "listFrontendLibraries",
  "readCellSource",
  "setCells",
  "saveProject",
  "checkProjectErrors",
  "generatePageAsync",
  "getProjectSaveStatus",
] as const satisfies readonly (keyof ForguncySyncPort)[];

export type ForguncySyncPortMethod = (typeof FORGUNCY_SYNC_PORT_METHODS)[number];
