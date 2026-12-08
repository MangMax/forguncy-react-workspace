/**
 * `ForguncySyncPort` over the Forguncy MCP designer surface.
 *
 * Decision sources: GitHub Issue #20 —
 * "Implement: MCP sync for generated Cell code and extension references"
 * (https://github.com/Mang-X/forguncy-react-workspace/issues/20), implementing the
 * flow #19 specifies (https://github.com/Mang-X/forguncy-react-workspace/issues/19).
 *
 * ## Why the transport is a separate module with an injected caller
 *
 * The port interface is deliberately transport-free, so that the contract and the
 * executor are testable without a Forguncy install. This module is the other half: it
 * knows the *wire shape* — that a designer operation is reached by sending JavaScript
 * to `execute_code` and reading a JSON result back — and that shape is what #20's
 * evidence is about. Keeping it behind an injected {@link DesignerCallTool} means two
 * things at once:
 *
 * - the mapping below (which the evidence measured) is unit-testable against a fake
 *   caller, so a regression in it fails a test instead of a deployment;
 * - the connection — which MCP session, which URL, which retry — stays the caller's,
 *   which is what keeps this module from becoming a second MCP client.
 *
 * ## The three mappings that are the platform's, not this contract's
 *
 * Everything here exists because the product's shape and the contract's shape differ in
 * a way #20 *measured* rather than assumed:
 *
 * 1. **Code has to be embedded in a script, not passed as a value.** The designer is
 *    reached by executing JavaScript, so a request's `code` — which is arbitrary
 *    generated source — cannot be string-interpolated into it. It is passed as
 *    `JSON.stringify`'d data instead, which is why every request below is a script
 *    whose first line defines the payload. A `readCellCode`-style API does not exist
 *    over MCP; `execute_code` is the whole surface.
 * 2. **A read reports three states, and the contract has three states that are not the
 *    same three.** The product omits a blank Cell from `cells` entirely, reports an
 *    occupied one with a `value`/`cellType` and no `cellTypeProps.code`, and omits an
 *    empty `frontendLibraries` rather than returning `[]`. {@link readCellSource} maps
 *    all three; getting any of them wrong is silent in a different direction.
 * 3. **`saved` is set only by `saveProject`.** The status call reports dirtiness; the
 *    save call reports whether the save happened. So the two are separate methods here
 *    rather than one "save" that checks and saves.
 * 4. **`setCells` replaces `cellTypeProps` wholesale.** Measured on Forguncy 12.0.102.0
 *    during #107's live gate: a write carrying only `code` and `frontendLibraries` erased
 *    the Designer-configured host bindings (`dataSources`, `permissions`,
 *    `availableServerCommands`, `properties`, `eventHandlers`, `imageDataSource`,
 *    `libraries`, `uploadLimit`) on an existing ReactCellType Cell. The write therefore
 *    reads the target's current props first and carries them through (#141) — see
 *    {@link preservedCellTypePropsOf}.
 *
 * ## What this module does not claim
 *
 * That these calls work on any Forguncy version other than the ones measured. #20 ran the
 * flow on 12.0.100.0; #115 re-probed the two calls whose *shape* turned out to be
 * version-sensitive on 12.0.101.0 (the read-back cell-type name, and which generation call
 * exists), and those two are the subject of {@link REACT_CELL_TYPE_READ_BACK_NAMES} and
 * {@link GENERATE_PROJECT_SCRIPT}. Everything else here is #20's 12.0.100.0 evidence and a
 * different version is still a re-probe rather than an assumption — see
 * `capability-surface.ts`'s evidence sources for exactly what was and was not established,
 * including which version each claim is measured on.
 */

import { EXTENSION_LIBRARY_REFERENCE_FIELD_NAME, isPlainRecord } from "@forguncy-react-workspace/core";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionLibraryListing } from "@forguncy-react-workspace/core";

import { bindingWriteInstructions } from "./bindings-sync.ts";
import { REACT_CELL_TYPE_READ_BACK_NAMES } from "./port.ts";
import type {
  DesignerProjectGuard,
  ExtensionUploadPort,
  ForguncySyncPort,
  GeneratedPage,
  IssuedSetCellsRequest,
  ListFrontendLibrariesRequest,
  ListFrontendLibrariesResult,
  ProjectErrorReport,
  ProjectSaveResult,
  ProjectSaveStatus,
  ProjectSaveStatusRequest,
  ReadCellSourceRequest,
  ReadCellSourceResult,
  SetCellsCellTypeProps,
  SetCellsRequest,
} from "./port.ts";

/**
 * The one MCP tool the designer is driven through.
 *
 * Pinned as a literal because it is the whole surface: every operation below is a
 * script sent to this tool, and a module that accepted a different tool name would
 * suggest the product has other entry points. #20's evidence records this as the call
 * #5 and #13 both used.
 */
export const DESIGNER_EXECUTE_TOOL = "execute_code";

/**
 * How a designer operation is invoked.
 *
 * The injected seam. A caller supplies whichever MCP client it holds, and the shape is
 * the **JSON-RPC envelope** MCP `tools/call` answers with — `{ result: { content, isError } }`
 * — not the inner result. That distinction is load-bearing and was measured: a client
 * that hands back the inner `{ content }` object and one that hands back the envelope are
 * both plausible, and reading the wrong one produces an empty text block, which the parse
 * below rejects with a confusing message rather than a wrong answer. {@link resultOf}
 * accepts either so a caller is not required to unwrap, but the documented contract is the
 * envelope because that is what MCP actually returns.
 */
export type DesignerCallTool = (
  name: string,
  args: { readonly title: string; readonly code: string; readonly permissionMode: DesignerPermissionMode },
) => Promise<unknown>;

/**
 * The permission mode an operation needs.
 *
 * The product gates its own API by mode (`readAuto`, `safeWriteAuto`, `fullAuto`), and
 * a sync's operations divide cleanly: reading a Cell, the listing and the save status
 * are reads; the write, the save, the error check and generation touch project state.
 * Declaring the mode per operation is what keeps a read from asking for write
 * permission — a small thing that matters because the mode is what the *product* uses
 * to decide whether to run the script at all.
 */
export type DesignerPermissionMode = "readAuto" | "safeWriteAuto" | "fullAuto";

export interface DesignerSyncPortOptions {
  readonly callTool: DesignerCallTool;
}

/**
 * The script that reaches one designer operation.
 *
 * `payload` is embedded with `JSON.stringify`, not interpolated: the values include
 * generated source and a page name, and a script built by string concatenation would
 * break on the first quote in either. Everything else about the script is fixed.
 */
function scriptFor(payload: Record<string, unknown>, body: string): string {
  const bindings = Object.entries(payload)
    .map(([name, value]) => `const ${name} = ${JSON.stringify(value)};`)
    .join("\n");
  return `${bindings}\n${body}`;
}

function guardedScript(body: string, guard: DesignerProjectGuard | undefined, payload: Record<string, unknown> = {}): string {
  if (guard === undefined) return scriptFor(payload, body);
  return scriptFor({ ...payload, guard: { currentFilePath: guard.currentFilePath, requireClean: guard.requireClean } }, [
    "const active = await api.app.getProjectSaveStatus({});",
    "if (active.currentFilePath !== guard.currentFilePath) throw new Error('The active designer project changed before the operation.');",
    "if (guard.requireClean && active.containsUnsavedChanges !== false) throw new Error('The designer project has pending unsaved changes.');",
    body,
  ].join("\n"));
}

/**
 * Read the JSON result out of an MCP `tools/call` response.
 *
 * The product answers `execute_code` with a text content block carrying a JSON document,
 * and a configured error arrives as `isError: true` with the message in the same place.
 * Both are read here and turned into a throw, because that is what the port contract says
 * a failed call is: a rejected promise, not a diagnostic (see `step-outcomes.ts`). This is
 * also why the parse is strict — a response that is not the documented shape is a
 * transport problem, and guessing at it would hide a real one.
 *
 * Accepts both the JSON-RPC envelope (`{ result: { content } }`, what MCP returns) and the
 * bare tool result (`{ content }`, what a client that unwrapped for the caller hands back),
 * because a caller should not have to know which its client does. It does *not* accept a
 * missing `content`: an empty text block is how reading the wrong layer presents itself,
 * and reporting that as a parse failure is more useful than reporting it as success.
 */
function resultOf(response: unknown, operation: string): Record<string, unknown> {
  if (typeof response !== "object" || response === null) {
    throw new Error(`The designer returned no response for ${operation}.`);
  }
  const envelope = response as Record<string, unknown>;
  // A JSON-RPC error envelope is a refusal, and it is read **first**: it carries no `content`, so
  // falling through would report the misleading "carried no text" for what is in fact a real,
  // well-formed error answer. The code and message are the diagnostic, so both are surfaced.
  const rpcError = envelope.error;
  if (typeof rpcError === "object" && rpcError !== null) {
    const detail = rpcError as Record<string, unknown>;
    const code = typeof detail.code === "number" || typeof detail.code === "string" ? ` (code ${String(detail.code)})` : "";
    const message = typeof detail.message === "string" ? detail.message : JSON.stringify(detail).slice(0, 200);
    throw new Error(`The designer refused ${operation}${code}: ${message}`);
  }
  const inner = envelope.result;
  const record =
    typeof inner === "object" && inner !== null && "content" in (inner as Record<string, unknown>)
      ? (inner as Record<string, unknown>)
      : envelope;

  if (record.isError === true) {
    throw new Error(`The designer refused ${operation}: ${textOf(record)}`);
  }
  const text = textOf(record);
  if (text.trim().length === 0) {
    throw new Error(
      `The designer's answer to ${operation} carried no text. An MCP \`tools/call\` result has a \`content\` array; a response without one was read at the wrong layer.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `The designer's answer to ${operation} was not JSON (${error instanceof Error ? error.message : String(error)}): ${text.slice(0, 200)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`The designer's answer to ${operation} was not an object.`);
  }
  return parsed as Record<string, unknown>;
}

/** The concatenated text of an MCP result's content blocks. */
function textOf(record: Record<string, unknown>): string {
  const content = record.content;
  if (!Array.isArray(content)) return "";
  return content
    .map(block => {
      if (typeof block !== "object" || block === null) return "";
      const text = (block as Record<string, unknown>).text;
      return typeof text === "string" ? text : "";
    })
    .join("\n");
}

/**
 * The `result` field of an `execute_code` answer, or the whole document.
 *
 * The tool wraps its value in `{ status, result }`, and #20's execution confirms the
 * wrapper. A response without it is read as the value itself rather than refused: the
 * wrapper is the product's presentation, and a version that dropped it would still be
 * answering the same question.
 */
function valueOf(parsed: Record<string, unknown>, operation: string): Record<string, unknown> {
  // A failure status is a refusal, not a value. `status: "success"` is the only acknowledged
  // answer; `error`/`failed` mean the operation did not happen, and treating the envelope as the
  // value would let a failed write read as an acknowledged one. The product's message, when it
  // carries one, is surfaced because it is the only diagnosis there is.
  const status = parsed.status;
  if (status === "error" || status === "failed") {
    const message = parsed.message ?? parsed.error ?? parsed.result;
    const detail = typeof message === "string" ? `: ${message}` : "";
    throw new Error(`The designer's answer to ${operation} reported ${String(status)}${detail}`);
  }
  const result = parsed.result;
  if (typeof result === "object" && result !== null) return result as Record<string, unknown>;
  if (parsed.status === "success") {
    throw new Error(`The designer's answer to ${operation} reported success with no result.`);
  }
  return parsed;
}

function arrayOf(value: unknown, operation: string): readonly Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new Error(`The designer's answer to ${operation} did not include the array it was asked for.`);
  }
  return value.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null);
}

function stringField(record: Record<string, unknown>, field: string, operation: string): string {
  const value = record[field];
  if (typeof value !== "string") {
    throw new Error(`The designer's answer to ${operation} had no string \`${field}\`.`);
  }
  return value;
}

/**
 * The generation call, as one script that works on both builds the repository knows of.
 *
 * Four things happen in here, and all four are deliberate.
 *
 * **The call is negotiated by existence, not by version.** #5 measured `api.app.generatePageAsync`
 * on Forguncy 12.0.100.0 and #20's execution ran the flow on it; #115 found that 12.0.101.0 has
 * no `generatePageAsync` at all and exposes `api.app.generateProject` instead, documented at
 * `/apis/app/generateProject.md` with the *same* response shape (an `url` that is the runtime
 * base). Which of the two a build has is a fact `typeof` answers, so the adapter asks instead of
 * keeping a version table. Neither branch is a fallback from the other's failure: both are
 * documented generation calls, and a build with *neither* is refused, which is the one direction
 * this must not smooth over.
 *
 * **A build exposing *both* is refused too, and that is not caution for its own sake.** The
 * evidence establishes `generatePageAsync` on 12.0.100.0 and `generateProject` on 12.0.101.0 —
 * one call per build, never two. So "both are present" is a shape nothing has measured, and a
 * precedence rule for it would be a guess: picking `generateProject` because its name is newer
 * would run an unverified call on a build whose old call is the one that *was* verified, which is
 * the versioned-evidence boundary in `capability-surface.ts` being bypassed at the last step. It
 * therefore fails closed, and the message says which two calls collided so the fix is a probe
 * rather than a re-read of this script.
 *
 * **Each branch keeps its receiver.** The call is written `api.app.<name>({})` inside its own
 * branch rather than hoisting the function to a local and calling that. #116's review is why:
 * `const call = api.app.generateProject; await call({})` is a *different* call from
 * `api.app.generateProject({})` — it is an unbound call, and a method that reads its own `this`
 * would break. Measured on 12.0.101.0, every `api.app` and `api.page` method tried survives being
 * detached (they are arrow-function properties on a plain object, so `this` is lexical and
 * unused), but that is evidence about *one* build: the safe shape is the one that changes nothing
 * about the call semantics on any build. Restoring the receiver costs two duplicated call sites
 * and buys a compatibility surface that does not depend on an unmeasured build's internals.
 *
 * **The answer is relayed field by field, not passed through.** The cell's own code is arbitrary
 * generated source and travels to this script as data for exactly that reason (see
 * {@link scriptFor}); a response that carried it back would be re-parsed from the product's
 * serialization, and a source string that is not JSON-representable would turn a successful
 * generation into a parse failure. So only `url` is relayed, and only when it is a string.
 * That is also why `skipCheckProjectError` is not sent: the executor calls `checkProjectErrors`
 * itself and gates on it, and asking the product to skip its own check would let generation
 * proceed past a project the sync already failed on.
 */
const GENERATE_PROJECT_SCRIPT = [
  // One mapping, applied from each branch, so the call sites cannot drift apart in what they
  // relay even though each names its own method.
  "const relay = (answer) => typeof answer?.url === \"string\" ? { url: answer.url } : {};",
  "const hasGenerateProject = typeof api.app.generateProject === \"function\";",
  "const hasGeneratePageAsync = typeof api.app.generatePageAsync === \"function\";",
  // The unknown shape. Checked before either branch so it cannot be reached by pick-one logic,
  // and it is a throw rather than a preference because a preference is exactly what has no
  // evidence behind it.
  "if (hasGenerateProject && hasGeneratePageAsync) {",
  "  throw new Error(\"This Forguncy build exposes both api.app.generateProject and api.app.generatePageAsync, and no build in this repository's evidence has both — so which to call has never been measured. Refusing rather than picking one.\");",
  "}",
  // Each call is written as a method call on `api.app` — no hoisting, no `.call`. See the doc
  // comment above for why that matters more than the brevity of a single call site.
  "if (hasGenerateProject) return relay(await api.app.generateProject({}));",
  "if (hasGeneratePageAsync) return relay(await api.app.generatePageAsync({}));",
  "throw new Error(\"This Forguncy build exposes neither api.app.generateProject nor api.app.generatePageAsync, so the project cannot be generated.\");",
].join("\n");

/**
 * The designer, as the sync flow's port.
 *
 * Every method below is one script and one parse. The scripts are fixed strings apart
 * from their embedded payload, because the *call* is the evidence: a script that
 * branched on its input would be a second, unmeasured path to the same operation.
 *
 * The generation method is the one exception, and it is the kind that keeps the rule rather
 * than breaking it: it branches on `typeof api.app.<name>`, which is a fact about *which build
 * is answering* rather than about the caller's input. It is a fixed script.
 */
export function createDesignerSyncPort(options: DesignerSyncPortOptions): ForguncySyncPort & ExtensionUploadPort {
  const { callTool } = options;

  return {
    async uploadFrontendLibrary(request) {
      const response = await callTool(DESIGNER_EXECUTE_TOOL, {
        title: "restore project frontend library",
        permissionMode: "safeWriteAuto",
        code: scriptFor({ request }, [
          "if (request.replaceVersion !== undefined) {",
          "  const listed = await api.app.listFrontendLibraries({});",
          "  const current = (Array.isArray(listed) ? listed : listed.libraries).find(item => item.id === request.libraryId);",
          "  if (current?.version !== request.replaceVersion) throw new Error('Installed extension changed before replacement.');",
          "}",
          "return await api.app.uploadFrontendLibrary({ packageFilePath: request.packageFilePath, overwrite: request.replaceVersion !== undefined });",
        ].join("\n")),
      });
      const result = valueOf(resultOf(response, "uploadFrontendLibrary"), "uploadFrontendLibrary");
      if (result.runtimeFileSynchronized !== true || typeof result.requiresRegenerate !== "boolean") {
        throw new Error("The designer did not confirm runtime file synchronization for " + request.libraryId);
      }
      return {
        requiresRegenerate: result.requiresRegenerate,
        warnings: Array.isArray(result.warnings) ? result.warnings.map(String) : [],
      };
    },

    // api.app.listFrontendLibraries
    async listFrontendLibraries(request: ListFrontendLibrariesRequest): Promise<ListFrontendLibrariesResult> {
      const response = await callTool(DESIGNER_EXECUTE_TOOL, {
        title: "sync: list frontend libraries",
        code: scriptFor({ request }, "return await api.app.listFrontendLibraries(request);"),
        permissionMode: "readAuto",
      });
      const result = valueOf(resultOf(response, "listFrontendLibraries"), "listFrontendLibraries");
      const listed = Array.isArray(result) ? result : result.libraries;
      return arrayOf(listed, "listFrontendLibraries").map(entry => ({
        id: stringField(entry, "id", "listFrontendLibraries"),
        ...(typeof entry.name === "string" ? { name: entry.name } : {}),
        ...(typeof entry.integrity === "string" ? { integrity: entry.integrity } : {}),
        ...(typeof entry.version === "string" ? { version: entry.version } : {}),
        globalName: stringField(entry, "globalName", "listFrontendLibraries"),
        ...(typeof entry.exists === "boolean" ? { exists: entry.exists } : {}),
        ...(typeof entry.typeDefinitionAvailable === "boolean"
          ? { typeDefinitionAvailable: entry.typeDefinitionAvailable }
          : {}),
      })) satisfies readonly ExtensionLibraryListing[];
    },

    // api.page.getCells
    async readCellSource(request: ReadCellSourceRequest): Promise<ReadCellSourceResult> {
      const cell = await readCellRecord(callTool, request, "readCellSource", "sync: read target cell");
      // A missing Cell is the *answer* for a blank Cell, not a broken response — see
      // {@link readCellRecord}, which is what tells the two apart.
      return cell === undefined ? { kind: "blank" } : readOneCell(cell);
    },

    // api.page.getCells (to preserve host bindings), then api.page.setCells
    async setCells(request: IssuedSetCellsRequest, guard): Promise<void> {
      // #141: `api.page.setCells` replaces `cellTypeProps` wholesale, so the props the
      // target already carries are read *before* the write and merged into it. Read per
      // Cell rather than once for the request, because each entry names its own target.
      //
      // A read that cannot be understood stops the write. That direction is deliberate:
      // proceeding with no preserved props is exactly the wholesale replacement this exists
      // to prevent, and a failed read must not quietly become "the Cell had no bindings".
      // Read the target's current props per Cell. The read does double duty now (#141 → #179):
      // it is still the source of the *pass-through* bindings that must survive the wholesale
      // write, and it is now also the source of the `eventHandlers` command bodies the merge
      // preserves. A read that cannot be understood stops the write either way: proceeding with no
      // read would either erase the pass-through bindings or drop the command trees.
      const existingCells = await Promise.all(
        request.cells.map(async cell =>
          readCellRecord(
            callTool,
            { pageName: request.pageName, cell: cell.cell },
            "setCells",
            "sync: read existing cell props",
          ),
        ),
      );
      if (guard?.expectedCell !== undefined) {
        const [existing] = existingCells;
        const current = existing === undefined ? { kind: "blank" } : readOneCell(existing);
        if (!isDeepStrictEqual(current, guard.expectedCell)) throw new Error("The target Cell changed while preparing the designer write.");
      }
      const payload = mutationPayloadOf(request, existingCells);
      const response = await callTool(DESIGNER_EXECUTE_TOOL, {
        title: "sync: write target cell",
        code: guardedScript("return await api.page.setCells(payload);", guard, { payload }),
        // The only mutating operation in the flow, and the only one that asks for write
        // permission. A read that requested it would be asking the product for authority
        // it does not need.
        permissionMode: "safeWriteAuto",
      });
      // The result is read rather than discarded so a *failure status* the product reports is not
      // silently taken as an acknowledgement: `setCells` answers the `{ status, result }` wrapper
      // like every other operation, and a `status` of `error`/`failed` means the write did not land
      // even though the call itself succeeded. `valueOf` rejects those statuses, so the write
      // surfaces as a thrown failure — which is what lets the executor report the truth about the
      // mutation instead of a phantom acknowledgement.
      valueOf(resultOf(response, "setCells"), "setCells");
    },

    // api.app.getProjectSaveStatus
    async getProjectSaveStatus(request: ProjectSaveStatusRequest): Promise<ProjectSaveStatus> {
      const response = await callTool(DESIGNER_EXECUTE_TOOL, {
        title: "sync: read project save status",
        code: scriptFor({ request }, "return await api.app.getProjectSaveStatus(request);"),
        permissionMode: "readAuto",
      });
      const result = valueOf(resultOf(response, "getProjectSaveStatus"), "getProjectSaveStatus");
      // A boolean or a throw — never a default. `=== true` would turn a missing field, a
      // renamed field or a truncated response into "the project is clean", and the executor
      // would then skip `saveProject` and still report `written`: a mutation the repository
      // never persisted, reported as a successful sync. #20 measured an explicit boolean in
      // both the save-status and the save response, so interpreting *absence* as `false` has
      // no evidence behind it. Same rule as `checkProjectErrors`' error count, and for the
      // same reason.
      const containsUnsavedChanges = result.containsUnsavedChanges;
      if (typeof containsUnsavedChanges !== "boolean") {
        throw new Error(
          `\`api.app.getProjectSaveStatus\` answered without a boolean \`containsUnsavedChanges\`, so the sync cannot tell a clean project from an unread answer.`,
        );
      }
      const currentFilePath = result.currentFilePath;
      return {
        containsUnsavedChanges,
        ...(typeof currentFilePath === "string" && currentFilePath.trim() !== "" ? { currentFilePath } : {}),
      };
    },

    // api.app.saveProject
    async saveProject(guard): Promise<ProjectSaveResult> {
      const response = await callTool(DESIGNER_EXECUTE_TOOL, {
        title: "sync: save project",
        code: guardedScript("return await api.app.saveProject({});", guard),
        permissionMode: "safeWriteAuto",
      });
      const result = valueOf(resultOf(response, "saveProject"), "saveProject");
      // A boolean or a throw — the same rule `getProjectSaveStatus` already follows, and for the
      // same reason: `=== true` would turn a renamed, missing or truncated `saved` into "the save
      // did not happen", reporting a persisted write as a declined one — or, read the other way on
      // a caller that only checks truthiness, masking a malformed answer as success. #20 measured
      // an explicit boolean here, so interpreting *absence* has no evidence behind it.
      const saved = result.saved;
      if (typeof saved !== "boolean") {
        throw new Error(
          "`api.app.saveProject` answered without a boolean `saved`, so the sync cannot tell a persisted project from an unread answer.",
        );
      }
      return { saved };
    },

    // api.app.checkProjectErrors
    async checkProjectErrors(): Promise<ProjectErrorReport> {
      const response = await callTool(DESIGNER_EXECUTE_TOOL, {
        title: "sync: check project errors",
        code: scriptFor({}, "return await api.app.checkProjectErrors({});"),
        permissionMode: "readAuto",
      });
      const result = valueOf(resultOf(response, "checkProjectErrors"), "checkProjectErrors");
      // `errorCount` is the field #5 recorded and #19's gate reads. A response without it
      // is refused rather than defaulted to zero: defaulting would turn "the product did
      // not answer" into "the project is clean", which is the one direction that must not
      // fail open — the sync would report success on an unchecked project.
      const errorCount = result.errorCount;
      if (typeof errorCount !== "number") {
        throw new Error(
          "`api.app.checkProjectErrors` answered without a numeric `errorCount`, so the sync cannot tell a clean project from an unchecked one.",
        );
      }
      return { errorCount };
    },

    // api.app.generateProject, or api.app.generatePageAsync on the build that has it
    async generatePageAsync(request, guard): Promise<GeneratedPage> {
      const response = await callTool(DESIGNER_EXECUTE_TOOL, {
        title: "sync: generate page",
        code: guard === undefined ? GENERATE_PROJECT_SCRIPT : guardedScript(GENERATE_PROJECT_SCRIPT, guard),
        permissionMode: "safeWriteAuto",
      });
      const result = valueOf(resultOf(response, "generatePageAsync"), "generatePageAsync");
      // An answer with no usable `url` becomes the empty locator, which the executor's
      // generation gate refuses (`runtime-generation-failed`). That mapping is deliberate and
      // pinned: this layer reports what the product answered, and the gate is what decides
      // whether an answer is usable for a browser. The script above relays a string `url` or
      // nothing, so a renamed field arrives here as absent and fails closed rather than as a
      // fabricated locator.
      const base = typeof result.url === "string" ? result.url : "";
      return { pageName: request.pageName, pageUrl: runtimePageUrl(base, request.pageName) };
    },
  };
}

/**
 * The runtime locator for one page, from the base `generatePageAsync` returns.
 *
 * `api.app.generatePageAsync` **ignores** any page argument and answers with the runtime
 * *base* — measured: `generatePageAsync({ pageName: "…" })` and `generatePageAsync({})`
 * returned byte-identical results, `{ url: "http://localhost:63982/Forguncy" }`, because
 * the only parameter the product accepts is `skipCheckProjectError`. Returning that base as
 * the locator would send a caller to the project's start page instead of the page just
 * synchronized, which is the failure this function exists to prevent.
 *
 * The page route is `base/<encoded pageName>`: #5 observed it as
 * `.../Forguncy/<PageName>` through `location.href` on a generated page, and #20 opened
 * the URL-encoded form of a Chinese page name in a browser and got the page
 * (`/Forguncy/Tanstack%20Query%E6%8B%93%E5%B1%95%E5%8C%85%E7%A4%BA%E4%BE%8B` rendered the
 * extension demo). So the mapping is `encodeURIComponent`, and it is applied to the whole
 * name — including any `/` a name contained, which would otherwise read as a path segment.
 *
 * A base that already names a page is left alone: if a future product version honours the
 * argument, its answer is more specific than this function's guess and must win. The base
 * arriving with a trailing slash is normalized rather than doubled.
 */
export function runtimePageUrl(baseUrl: string, pageName: string): string {
  const base = baseUrl.trim();
  if (base.length === 0) return base;
  if (pageName.trim().length === 0) return base;

  const hadTrailingSlash = base.endsWith("/");
  const trimmed = hadTrailingSlash ? base.replace(/\/+$/, "") : base;
  if (trimmed.length === 0) return base;

  // The base already carries more than a host and the runtime root; someone (or a later
  // product version) has already located a page, so do not append a second one.
  const alreadyLocated = /\/Forguncy\/.+/i.test(trimmed);
  if (alreadyLocated) return base;

  return `${trimmed}/${encodeURIComponent(pageName)}`;
}

/**
 * The `api.page.setCells` payload for an issued request, with host bindings preserved.
 *
 * Key order is fixed and the library list is already canonical, so two syncs of the same
 * artifact send byte-identical scripts — which is the first half of #19's idempotency
 * requirement and the reason this is a named function rather than an inline object: the
 * order is a property of the transport, and a reviewer has to be able to see it.
 *
 * `preservedProps` carries what the target Cell already had (#141). It is spread *first*
 * and the two sync-owned fields are written after it, so the artifact always wins both:
 * the new `code`, and the artifact's own `frontendLibraries` — including an empty list,
 * which the product treats as "clear the references", so a removed extension does not
 * linger on the Cell. Everything else in the object is Forguncy's (`dataSources`,
 * `permissions`, `availableServerCommands`, `properties`, `eventHandlers`,
 * `imageDataSource`, `libraries`, `uploadLimit`, …) and is carried through untouched.
 *
 * `rowSpan`/`colSpan` are deliberately absent, as the contract says; #20 measured that
 * omitting them *preserves* a merged Cell's geometry rather than resetting it.
 */
function mutationPayloadOf(
  request: IssuedSetCellsRequest,
  existingCells: readonly (Record<string, unknown> | undefined)[],
): SetCellsRequest {
  return {
    pageName: request.pageName,
    cells: request.cells.map((cell, index) => {
      const existing = existingCells[index];
      const readBackProps = bindingPropsOfExisting(existing);
      const clearBodies = cell.clearEventBodies === true;

      // The per-field write decision (#179). Every one of the seven binding fields is either
      // written authoritatively from the declaration (managed/managed-empty) or carried through
      // from the read-back (pass-through). This replaces #141's "preserve everything" with
      // "preserve what the repository does not declare, take over what it does".
      const instructions = bindingWriteInstructions(cell.bindings, readBackProps, request.pageName, {
        clearEventBodies: clearBodies,
      });

      // Assemble the cellTypeProps. Unknown/non-binding preserved props (anything outside the
      // seven managed fields and the two sync-owned ones) are carried through verbatim first —
      // the platform may host settings this contract does not model, and the wholesale write must
      // not erase them. The sync-owned `code`/`frontendLibraries` and the seven binding fields are
      // then written over that base, so they always win.
      const base = nonBindingPreservedPropsOf(existing);
      // Typed as the target shape from the start. The two required fields are written here, the
      // non-binding preserved extras are spread in, and the binding fields are assigned one by one
      // below — all keys the platform round-trips, which the widened `SetCellsCellTypeProps` admits.
      const props: SetCellsCellTypeProps = {
        ...base,
        code: cell.cellTypeProps.code,
        frontendLibraries: cell.cellTypeProps.frontendLibraries.map(library => ({
          libraryId: library.libraryId,
        })),
      };
      // The extras the spread carried in that the interface does not name are still present at
      // runtime; the type only needs to admit the keys the takeover writes. Indexing for the write
      // goes through a record view, because the binding field name is not a literal the interface
      // can narrow.
      const writable = props as unknown as Record<string, unknown>;
      for (const instruction of instructions) {
        if (instruction.value === undefined) {
          // A pass-through field the read-back holds nothing for: omitting the key is a no-op for
          // an already-empty field, and it must not be written `null` (which would *change*
          // `libraries` to "None"). So it is simply absent.
          delete writable[instruction.field];
        } else {
          writable[instruction.field] = instruction.value;
        }
      }

      return {
        cell: cell.cell,
        cellType: cell.cellType,
        cellTypeProps: props,
      };
    }),
  };
}

/**
 * The cell's `cellTypeProps` as the binding logic reads them, or `{}` when there is nothing.
 *
 * Only a Cell already recognised as a ReactCellType contributes read-back bindings — the same
 * predicate #141 uses — because a foreign cell type's props belong to a cell sync may not write,
 * and a blank cell has nothing to read back.
 */
function bindingPropsOfExisting(cell: Record<string, unknown> | undefined): Record<string, unknown> {
  if (cell === undefined || !isReactCellTypeName(cell.cellType)) return {};
  const props = cell.cellTypeProps;
  return isPlainRecord(props) ? (props as Record<string, unknown>) : {};
}

/**
 * The preserved props minus everything the takeover now owns.
 *
 * The seven binding fields and the two sync-owned fields are stripped, because they are written
 * deliberately later — leaving them here would let a stale read-back value shadow the declaration
 * through the spread order. What remains (geometry-adjacent settings, anything outside the
 * measured schema) is carried through verbatim.
 */
function nonBindingPreservedPropsOf(cell: Record<string, unknown> | undefined): Record<string, unknown> {
  const props = bindingPropsOfExisting(cell);
  const OWNED = new Set([
    "code",
    "frontendLibraries",
    "dataSources",
    "permissions",
    "availableServerCommands",
    "properties",
    "eventHandlers",
    "uploadLimit",
    "libraries",
  ]);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (!OWNED.has(key)) out[key] = value;
  }
  return out;
}

/**
 * The one Cell a `getCells` answer reports for a target, or `undefined` for a blank Cell.
 *
 * Shared by the read mapping and by the write's host-binding preservation (#141), so the
 * two cannot disagree about what "the designer answered" means. A missing `cells` array is
 * refused rather than read as blank: #20 measured that the product omits a *Cell* from the
 * array, never the array itself, so an absent array is a truncated or wrong-layer answer —
 * and for the write it would become "there was nothing to preserve", the erasure this
 * module is fixing. An empty array *is* the answer for a fresh Cell.
 */
async function readCellRecord(
  callTool: DesignerCallTool,
  request: ReadCellSourceRequest,
  operation: string,
  title: string,
): Promise<Record<string, unknown> | undefined> {
  const response = await callTool(DESIGNER_EXECUTE_TOOL, {
    title,
    code: scriptFor(
      { pageName: request.pageName, cell: request.cell },
      "return await api.page.getCells({ pageName, range: cell });",
    ),
    permissionMode: "readAuto",
  });
  const result = valueOf(resultOf(response, operation), operation);
  const cells = Array.isArray(result.cells) ? result.cells : undefined;
  if (cells === undefined) {
    throw new Error(`The designer's answer to ${operation} did not include a \`cells\` array.`);
  }
  if (cells.length === 0) return undefined;
  const [cell] = cells as readonly Record<string, unknown>[];
  if (typeof cell !== "object" || cell === null) {
    throw new Error(`The designer's answer to ${operation} held a cell that was not an object.`);
  }
  return cell;
}

/**
 * Is this Cell's `cellType` a ReactCellType, by the names a **read** reports?
 *
 * The predicate is over {@link REACT_CELL_TYPE_READ_BACK_NAMES} and not over
 * {@link REACT_CELL_TYPE_NAME}, and that distinction is #115: the product accepts several
 * spellings on the way in and reports one on the way out, so a reader that compared against the
 * *write* alias refused every Cell sync had just written. The measurement and the version
 * boundary are on the constant.
 *
 * `describeOccupant` asks this same question — "is this the type whose `code` is damaged?" —
 * and gets the same answer, because the Cell in both callers' hands came from a *read*. One
 * predicate for both is what keeps the two from drifting into disagreeing about what a React
 * Cell is, which is the shape the original defect had.
 */
function isReactCellTypeName(value: unknown): boolean {
  return typeof value === "string" && (REACT_CELL_TYPE_READ_BACK_NAMES as readonly string[]).includes(value);
}

/**
 * One Cell from a `getCells` response, as the contract's read result.
 *
 * Two conditions, not one: a Cell is a managed React Cell only when its `cellType` is a
 * ReactCellType **and** it carries a string `code`. The contract's `react-cell` means "this
 * Cell is a ReactCellType", and inferring that from `code` alone would claim it from a
 * weaker fact — a different cell type that happened to carry a `code` property would be
 * read as a managed Cell, and if that `code` were empty it would classify `vacant` and be
 * overwritten. Anything that fails either condition is `occupied`, which is refused.
 *
 * The name condition is `isReactCellTypeName`'s, so it is a *set* of read-back names rather
 * than the write alias — see that function. The `code` condition is unchanged and is the
 * half that does the safety work: `UserControlPageCellType` reads back as itself with no
 * `code` (measured), so the two conditions together are what keep the *claim* true rather
 * than merely currently-unfalsified. Widening the *name* set cannot widen the `code` set.
 *
 * The branch order matters for the same reason: the checker for "is this ours" runs first,
 * and there is no path that falls back from "not recognised" to "treat as empty".
 */
function readOneCell(cell: Record<string, unknown>): ReadCellSourceResult {
  const props = cell.cellTypeProps;
  const propsRecord = typeof props === "object" && props !== null ? (props as Record<string, unknown>) : undefined;
  const code = propsRecord?.code;

  if (!isReactCellTypeName(cell.cellType) || typeof code !== "string") {
    // Not a managed React Cell. Say what it does hold, so the conflict is actionable
    // rather than a generic "not ours".
    return { kind: "occupied", code: describeOccupant(cell) };
  }

  return {
    kind: "react-cell",
    code,
    // The product drops the field for an empty list, so "absent" here means "empty" to
    // the contract — `DeployedCellState`'s optional field is for "not stated", which this
    // call always states, because it read the Cell.
    frontendLibraries: libraryReferencesOf(propsRecord?.frontendLibraries),
    // The whole props object verbatim (#179): drift detection and the eventHandlers merge both
    // read the binding fields out of it. `propsRecord` is the parsed designer data; it is carried
    // by reference here and copied only where a write would otherwise mutate it.
    bindingProps: propsRecord ?? {},
  };
}

function describeOccupant(cell: Record<string, unknown>): string {
  if (typeof cell.cellType === "string") {
    // A cell of the right type whose `code` is missing is damage, not a designer edit, and
    // saying so is the difference between "look at what someone wrote" and "look at a
    // broken Cell".
    return isReactCellTypeName(cell.cellType)
      ? "a ReactCellType cell with no readable code"
      : `a ${cell.cellType} cell`;
  }
  if (cell.value !== undefined) {
    return typeof cell.value === "string" ? `the value ${JSON.stringify(cell.value)}` : "a non-text value";
  }
  if (cell.formula !== undefined) return "a formula";
  if (cell.name !== undefined) return "a named cell";
  return "content this flow did not write";
}

function libraryReferencesOf(value: unknown): readonly { readonly libraryId: string }[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(entry => {
      if (typeof entry !== "object" || entry === null) return undefined;
      const libraryId = (entry as Record<string, unknown>)[EXTENSION_LIBRARY_REFERENCE_FIELD_NAME];
      return typeof libraryId === "string" ? { libraryId } : undefined;
    })
    .filter((entry): entry is { readonly libraryId: string } => entry !== undefined);
}
