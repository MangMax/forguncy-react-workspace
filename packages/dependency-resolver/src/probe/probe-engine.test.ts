/**
 * The probe engine end-to-end against the committed fixture projects (#17).
 *
 * Decision source: GitHub Issue #17 — "Implement: deterministic dependency probe
 * engine"
 * https://github.com/Mang-X/forguncy-react-workspace/issues/17
 *
 * Governing Specs: #16 (protocol validity, observing-step table, determinism,
 * no absolute paths, risks-vs-failures), #8 (fingerprint/cache invalidation and
 * the lock evidence this engine hands back), #4 (architecture conflicts are
 * ownership, not probe, findings — `assessDependencyRole` decides those).
 *
 * Local checks only: these tests execute the engine's build step through the
 * workspace Rolldown stack. They are not a Forguncy runtime validation.
 */

import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { rm } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import type { ProbeReport, ToolchainIdentity } from "@forguncy-react-workspace/core";
import {
  assessDependencyRole,
  assessLockDecision,
  assessProbeReport,
  assertProbeReport,
  findForbiddenProbeKeys,
  forguncyTargetIdentity,
  lockProbeStatusForAssessment,
  PROBE_REPORT_SCHEMA_VERSION,
  PROBE_STEP_IDS,
  replacementRejectionFor,
  RUNTIME_CONTRACT_TARGET,
  serializeProbeReport,
  validateProbeReport,
} from "@forguncy-react-workspace/core";

import type { DependencyProbeResult, RunDependencyProbeOptions } from "./probe-engine.ts";
import {
  ProbeIdentityError,
  probeLockEnvironment,
  probeRunLockEvidence,
  runDependencyProbe,
} from "./probe-engine.ts";
import { probeCacheRelativePath } from "./cache.ts";
import { composeProbeFingerprint } from "./fingerprint.ts";
import { runCandidateBuild } from "./build.ts";

const FIXTURES_ROOT = fileURLToPath(new URL("../__fixtures__/probe", import.meta.url));

function fixture(name: string): string {
  return join(FIXTURES_ROOT, name);
}

/**
 * A known toolchain identity for the cases that must not depend on the fixture's install graph.
 *
 * A probe fixture is a **committed mini-install** — its own real `node_modules` whose packages the
 * ancestor lock does not describe — so `readToolchainIdentity` reports the install graph as
 * `unknown`, and an unknown strict component is a cache miss by design (#94). Cases about the cache
 * or about lock freshness therefore supply an identity rather than deriving one, and the install
 * graph axis keeps its own coverage in `install-identity.test.ts`.
 */
function fixtureIdentity(): ToolchainIdentity {
  return {
    vitePlus: null,
    rolldown: "1.2.9",
    node: "24",
    installGraph: {
      lockfile: "sha256:fixture-lockfile",
      patches: "sha256:fixture-patches",
      configuration: "sha256:fixture-configuration",
      installedTree: "sha256:fixture-installed-tree",
    },
  };
}

async function probe(
  name: string,
  packageName: string,
  overrides: Partial<RunDependencyProbeOptions> = {},
): Promise<DependencyProbeResult> {
  return runDependencyProbe({
    projectRoot: fixture(name),
    packageName,
    cache: false,
    ...overrides,
  });
}

function validationByStep(report: ProbeReport): Map<string, string> {
  return new Map(report.validation.map(entry => [entry.step, entry.outcome]));
}

function riskSignals(report: ProbeReport): string[] {
  return report.risks.map(risk => risk.signal);
}

function rejectionSignals(report: ProbeReport): string[] {
  return report.rejectionFindings.map(finding => finding.signal);
}

describe("runDependencyProbe: report validity", () => {
  it("emits a protocol-valid report with all nine steps exactly once", async () => {
    const { report } = await probe("pure-esm-utility", "tiny-math");

    expect(validateProbeReport(report)).toEqual([]);
    assertProbeReport(report);
    expect(report.schemaVersion).toBe(PROBE_REPORT_SCHEMA_VERSION);
    expect(report.validation.map(entry => entry.step)).toEqual([...PROBE_STEP_IDS]);
    expect(findForbiddenProbeKeys(report)).toEqual([]);
    expect(report.environment.packageName).toBe("tiny-math");
    expect(report.environment.packageVersion).toBe("1.0.0");
    expect(report.environment.source).toBe("https://github.com/example/tiny-math");
  });

  it("keeps absolute fixture paths out of the serialized report", async () => {
    const { report } = await probe("pure-esm-utility", "tiny-math");
    const text = serializeProbeReport(report);
    const root = fixture("pure-esm-utility");

    expect(text).not.toContain(root);
    expect(text).not.toContain(root.split("\\").join("/"));
    // A leaked absolute path would still show a drive-letter or home path form.
    expect(text).not.toMatch(/[A-Za-z]:\\/);
    expect(text).not.toMatch(/\/Users\//);
    expect(text).not.toMatch(/\/home\//);
  });

  it("is byte-identical across two uncached runs of the same inputs", async () => {
    const first = await probe("pure-esm-utility", "tiny-math");
    const second = await probe("pure-esm-utility", "tiny-math");

    expect(first.fingerprint).toBe(second.fingerprint);
    expect(serializeProbeReport(first.report)).toBe(serializeProbeReport(second.report));
    expect(first.fromCache).toBe(false);
    expect(second.fromCache).toBe(false);
  });
});

describe("runDependencyProbe: pure ESM utility", () => {
  it("supports deployment with the positive signals as facts", async () => {
    const { report, assessment, lockStatus } = await probe("pure-esm-utility", "tiny-math");

    expect(assessment.status).toBe("supports-deployment");
    expect(lockStatus).toBe("passed");
    expect(rejectionSignals(report)).toEqual([]);
    expect(riskSignals(report)).toEqual([]);

    const facts = report.facts;
    expect(facts.some(fact => fact.name === "signal.no-node-builtins" && fact.value === true)).toBe(true);
    expect(facts.some(fact => fact.name === "exports.browser-resolvable" && fact.value === true)).toBe(true);
    expect(facts.some(fact => fact.name === "signal.self-contained-runtime-assets" && fact.value === true)).toBe(true);

    const outcomes = validationByStep(report);
    expect(outcomes.get("package-identity")).toBe("passed");
    expect(outcomes.get("export-metadata")).toBe("passed");
    expect(outcomes.get("node-builtin-scan")).toBe("passed");
    expect(outcomes.get("build")).toBe("passed");
    expect(outcomes.get("artifact-scan")).toBe("passed");
    expect(outcomes.get("asset-inventory")).toBe("passed");
    expect(outcomes.get("runtime-pattern-scan")).toBe("passed");
    expect(outcomes.get("size")).toBe("passed");
    // No browser in this toolchain: the honest record is a skip with a reason.
    expect(outcomes.get("runtime-smoke")).toBe("skipped");
    const smoke = report.validation.find(entry => entry.step === "runtime-smoke")!;
    expect(smoke.diagnostics).toEqual([]);
    expect(smoke.detail.length).toBeGreaterThan(0);
  });
});

describe("runDependencyProbe: react library", () => {
  it("records peer ranges and shipped types as facts, still supports deployment", async () => {
    const { report, assessment } = await probe("react-library", "@fixture/date-picker");

    expect(assessment.status).toBe("supports-deployment");
    expect(report.facts.some(fact => fact.name === "peerDependencies.ranges")).toBe(true);
    expect(report.facts.some(fact => fact.name === "exports.types-present" && fact.value === true)).toBe(true);
    expect(rejectionSignals(report)).toEqual([]);
  });

  // The counterexample that settled #77 revision 13, pinned where the fixture lives. The probe
  // builds a raw Rolldown candidate; the compiler installs `createInterceptionResolver`, which
  // replaces a `host`/`extension` dependency with a virtual module or page global. `DatePicker`
  // imports `createElement` from `react`, so the probe resolves npm React normally — and the
  // test below reads the emitted code to show it. The compiler would externalize it instead,
  // which is why the probe's artifact can be *larger* than the Cell's, no import surface makes
  // the measurement a lower bound, and the size step files no rejection. If the artifact ever
  // stops carrying npm React's implementation, this reasoning is void and the measurement needs
  // re-deriving rather than the assertion relaxing.
  it("inlines npm react into a named-surface candidate, which the compiler would externalize", async () => {
    const namespace = await probe("react-library", "@fixture/date-picker", { cellArtifactBudgetCharacters: 1 });
    const named = await probe("react-library", "@fixture/date-picker", {
      cellArtifactBudgetCharacters: 1,
      imports: ["DatePicker"],
    });

    // The emitted code is the observable, not a size comparison: the fixture's `react` module
    // defines `createElement`, so finding it in the artifact proves the probe bundled a
    // dependency the real compile replaces with the host global. A named surface does not change
    // that — the binding is pulled in because `DatePicker` calls it. Read from `runCandidateBuild`
    // rather than the probe result, because a report deliberately does not carry the artifact.
    const built = await runCandidateBuild({
      projectRoot: fixture("react-library"),
      packageName: "@fixture/date-picker",
      entry: "@fixture/date-picker",
      imports: ["DatePicker"],
    });
    const emitted = (built.output ?? [])
      .filter(item => item.type === "chunk")
      .map(item => (item as { readonly code: string }).code)
      .join("");
    // The *definition*, not the bare identifier: an externalized `react` would still name
    // `createElement` at the call site, so only the inlined body proves the npm implementation
    // was bundled. This is the assertion that would fail if the probe ever did intercept `react`
    // the way the compiler does.
    expect(emitted).toContain("function createElement");
    // Both surfaces lean the same way for this fixture, and neither may reject.
    expect(named.report.facts.find(fact => fact.name === "size.estimateBias")?.value).toBe("lower-leaning");
    expect(rejectionSignals(named.report)).not.toContain("cell-artifact-budget-exceeded");
    expect(rejectionSignals(namespace.report)).not.toContain("cell-artifact-budget-exceeded");
  });
});

describe("runDependencyProbe: worker and wasm risks are risks, not failures", () => {
  it("keeps Worker/WASM as risks and still passes the static steps", async () => {
    const { report, assessment, lockStatus } = await probe("worker-wasm-risk", "heavy-parser");

    const outcomes = validationByStep(report);
    expect(outcomes.get("build")).toBe("passed");
    expect(outcomes.get("artifact-scan")).toBe("passed");
    expect(outcomes.get("runtime-pattern-scan")).toBe("passed");

    const signals = riskSignals(report);
    expect(signals).toContain("worker");
    expect(signals).toContain("import-meta-url-asset");
    // WASM may surface from artifact-scan (or asset-inventory); never as a rejection.
    expect(signals).toContain("wasm");
    expect(rejectionSignals(report)).toEqual([]);

    // Risks never turn a clean static report into a rejection-only one on their own.
    expect(assessment.status).toBe("supports-deployment");
    expect(lockStatus).toBe("passed");
    expect(assessment.risksToWeigh.length).toBeGreaterThan(0);
  });

  it("attributes worker risks to the observing steps the protocol allows", async () => {
    const { report } = await probe("worker-wasm-risk", "heavy-parser");

    for (const risk of report.risks) {
      expect(["artifact-scan", "runtime-pattern-scan", "asset-inventory"]).toContain(risk.step);
    }
    for (const finding of report.rejectionFindings) {
      expect(["artifact-scan", "runtime-pattern-scan", "asset-inventory"]).not.toContain(
        // no rejections expected here; guard against wasm being mis-filed
        finding.signal === "wasm" ? "runtime-pattern-scan" : "",
      );
    }
    expect(rejectionSignals(report)).toEqual([]);
  });
});

/**
 * Locating an import-only package, end to end (#89).
 *
 * The defect these cover was that a *normal* modern package was reported as not
 * installed: an `exports` map publishing only an `import` branch fails both
 * `require.resolve` spellings, so `package-identity` threw `not-installed` before
 * any step ran. Every fixture the suite had published a `require`-visible entry, so
 * nothing caught it — which is why the assertions here are about *reaching the later
 * steps at all*, not about a new signal.
 *
 * Governing Spec: #16 — a probe result is evidence about an artifact, and
 * "not installed" is a claim about the install graph that this shape does not
 * support.
 */
describe("runDependencyProbe: import-only and hidden-manifest packages (#89)", () => {
  it("probes an import-only package instead of reporting it as not installed", async () => {
    const { report, assessment } = await probe("import-only-esm", "import-only-lib");

    expect(report.environment.packageName).toBe("import-only-lib");
    expect(report.environment.packageVersion).toBe("3.2.1");
    expect(report.environment.source).toBe("https://github.com/example/import-only-lib");
    expect(validationByStep(report).get("package-identity")).toBe("passed");
    expect(rejectionSignals(report)).toEqual([]);
    expect(assessment.status).toBe("supports-deployment");
  });

  it("probes a subpath-only package rather than treating its missing root entry as absence", async () => {
    // `subpath-only-lib` publishes no `"."` at all. Its root specifier is genuinely
    // unresolvable, so the *build* fails — which is the correct evidence, and the
    // distinction #89 asks to preserve: identity succeeds, and the entry question is
    // answered by the bundler rather than by the locator.
    const { report } = await probe("import-only-esm", "subpath-only-lib");

    expect(report.environment.packageName).toBe("subpath-only-lib");
    expect(report.environment.packageVersion).toBe("4.0.0");
    expect(validationByStep(report).get("package-identity")).toBe("passed");
    expect(validationByStep(report).get("build")).toBe("failed");
    // A failed build cascades honestly: no artifact means no artifact observations.
    expect(validationByStep(report).get("artifact-scan")).toBe("skipped");
    expect(validationByStep(report).get("size")).toBe("skipped");
  });

  it("probes a package whose exports hides its own package.json", async () => {
    const { report } = await probe("import-only-esm", "sealed-root");

    expect(report.environment.packageName).toBe("sealed-root");
    expect(report.environment.packageVersion).toBe("5.1.0");
    expect(validationByStep(report).get("package-identity")).toBe("passed");
  });

  it("walks a transitive import-only dependency into the scanned graph", async () => {
    // The graph walk asks the same identity question one level out. Before #89 the
    // dependency's bare specifier failed to resolve, so `import-only-lib` was absent
    // from `graph.packages-scanned` — and a Node builtin inside it would have been
    // invisible to the rejection.
    const { report } = await probe("import-only-esm", "host-of-import-only");

    const scanned = report.facts.find(fact => fact.name === "graph.packages-scanned")?.value ?? [];
    expect(scanned).toContain("host-of-import-only@1.4.0");
    expect(scanned).toContain("import-only-lib@3.2.1");
    expect(report.environment.packageName).toBe("host-of-import-only");
  });

  it("names a package whose manifest is unreadable as such, not as missing", async () => {
    // Two different fixes, and #89 requires they stay distinguishable. The identity
    // step is a precondition failure either way, so this is a throw — but the
    // `reason` is what a caller acts on.
    await expect(probe("import-only-esm", "unreadable-manifest")).rejects.toMatchObject({
      name: "ProbeIdentityError",
      reason: "manifest-unreadable",
      packageName: "unreadable-manifest",
    });
  });

  it("still refuses an npm alias whose manifest names another package", async () => {
    // The alias shape is not weakened by locating by identity: the directory is
    // found, and the manifest's own `name` is what disagrees.
    await expect(probe("import-only-esm", "aliased-name")).rejects.toMatchObject({
      reason: "manifest-name-mismatch",
      manifestName: "actually-something-else",
    });
  });
});

describe("runDependencyProbe: node-only package", () => {
  it("files the node-filesystem rejection and maps it to platform-api-unavailable", async () => {
    const { report, assessment, lockStatus } = await probe("node-only", "config-from-disk");

    const finding = report.rejectionFindings.find(
      entry => entry.signal === "node-filesystem-process-or-native-addon",
    );
    expect(finding).toBeDefined();
    expect(finding?.step).toBe("node-builtin-scan");
    expect(finding?.evidence.some(item => item.startsWith("builtin:"))).toBe(true);

    // Positive signal is absent when builtins were found.
    expect(report.facts.some(fact => fact.name === "signal.no-node-builtins" && fact.value === true)).toBe(false);

    expect(assessment.status).toBe("supports-rejection-only");
    expect(lockStatus).toBe("failed");
    expect(replacementRejectionFor("node-filesystem-process-or-native-addon", "config-from-disk")?.code).toBe(
      "platform-api-unavailable",
    );
    // The step succeeded at observing — a rejection is not a step failure.
    expect(validationByStep(report).get("node-builtin-scan")).toBe("passed");
  });

  it("detects a Node-only transitive dep nested only under the candidate", async () => {
    // `disk-reader` is installed solely under `clean-wrapper/node_modules/`;
    // the project root cannot resolve it. The scan must still walk it via
    // Node resolution from the candidate's directory.
    const { report, assessment } = await probe("nested-node-only", "clean-wrapper");

    const finding = report.rejectionFindings.find(
      entry => entry.signal === "node-filesystem-process-or-native-addon",
    );
    expect(finding).toBeDefined();
    expect(finding?.evidence).toContain("package:disk-reader@1.0.0");
    expect(report.facts.some(fact => fact.name === "signal.no-node-builtins" && fact.value === true)).toBe(false);

    const scanned = report.facts.find(fact => fact.name === "graph.packages-scanned")?.value;
    expect(scanned).toContain("disk-reader@1.0.0");
    expect(assessment.status).toBe("supports-rejection-only");
  });

  it("scans both installed versions of a same-named transitive package", async () => {
    // `shared-util@1.0.0` (clean) under branch-a and `shared-util@2.0.0`
    // (node-only) under branch-b: deduping by package *name* would skip the
    // second and miss the rejection.
    const { report } = await probe("multi-version-shared", "dual-branch");

    const scanned = report.facts.find(fact => fact.name === "graph.packages-scanned")?.value ?? [];
    expect(scanned).toContain("shared-util@1.0.0");
    expect(scanned).toContain("shared-util@2.0.0");

    const finding = report.rejectionFindings.find(
      entry => entry.signal === "node-filesystem-process-or-native-addon",
    );
    expect(finding).toBeDefined();
    expect(finding?.evidence).toContain("package:shared-util@2.0.0");
    expect(finding?.evidence).not.toContain("package:shared-util@1.0.0");
  });

  it("keeps a dependency whose package.json is not exported in the graph", async () => {
    // `sealed-package` uses a strict `exports` map without `./package.json`:
    // resolving the bare entry returns `lib/entry.js`, and appending
    // `package.json` to that path would silently drop the package.
    const { report } = await probe("strict-exports", "app-with-sealed");

    const scanned = report.facts.find(fact => fact.name === "graph.packages-scanned")?.value ?? [];
    expect(scanned).toContain("sealed-package@1.0.0");

    const finding = report.rejectionFindings.find(
      entry => entry.signal === "node-filesystem-process-or-native-addon",
    );
    expect(finding).toBeDefined();
    expect(finding?.evidence).toContain("package:sealed-package@1.0.0");
  });
});

/**
 * The three shapes that produced a false `platform-api-unavailable` on a real package.
 *
 * Each fixture is the minimum reduction of a package the first real-package probe
 * refused while its browser artifact contained no Node builtins. The synthetic
 * fixtures above never caught this because each of their packages has exactly one
 * entry file, so "every file in the tree" and "every file the browser build reaches"
 * happened to be the same set. These fixtures exist so that coincidence is no longer
 * load-bearing.
 *
 * Governing Spec: #16 — a rejection is a claim about the artifact the cell would
 * ship, and a claim made without looking at the artifact is not evidence.
 */
describe("runDependencyProbe: a Node build beside a browser build", () => {
  it("does not refuse a package whose Node entries are unreachable from its browser entry", async () => {
    // `@embedpdf/pdfium`'s shape: `index.browser.js` next to `index.js` /
    // `index.cjs`, where only the Node builds reach `fs`/`module`.
    const { report, assessment, lockStatus } = await probe("node-build-not-browser-entry", "dual-build");

    expect(rejectionSignals(report)).toEqual([]);
    expect(assessment.status).toBe("supports-deployment");
    expect(lockStatus).toBe("passed");

    // The positive signal is present precisely because the builtins were not reachable.
    expect(report.facts.some(fact => fact.name === "signal.no-node-builtins" && fact.value === true)).toBe(true);
    const specifiers = report.facts.find(fact => fact.name === "graph.node-only-specifiers")?.value;
    expect(specifiers).toEqual([]);

    // Coverage: the report says how much of the package it actually read, so
    // "nothing was found" cannot be confused with "nothing was looked at". This is
    // the distinction that was invisible while the step scanned whole directories.
    const reachable = report.facts.find(fact => fact.name === "graph.reachable-file-count")?.value;
    expect(reachable).toBe(1); // the browser entry, and only it
    // Nothing was dropped or unparseable, so the resolutions fact is empty.
    expect(report.facts.find(fact => fact.name === "graph.entry-resolutions")?.value).toEqual([]);
  });
});

describe("runDependencyProbe: an optional loader outside the entry graph", () => {
  it("does not report a Worker risk from a file the browser entry cannot reach", async () => {
    // `three`'s shape: draco/basis loaders under `examples/jsm/` that each construct a
    // Worker, none reachable from `build/three.module.js`.
    const { report, assessment } = await probe("unreachable-optional-loader", "engine-lib");

    expect(rejectionSignals(report)).toEqual([]);
    // The Worker lives in an exported-but-unentered subtree, so there is no risk to weigh.
    expect(riskSignals(report)).not.toContain("worker");
    expect(assessment.status).toBe("supports-deployment");
  });
});

describe("runDependencyProbe: builtins named only in comments", () => {
  it("does not refuse a package whose Node specifiers appear only in JSDoc examples", async () => {
    // `es-toolkit`'s shape, which produced both false positives at once: `node:fs`
    // inside a JSDoc `@example` on a reachable file, and a real `node:child_process`
    // behind the `./server` subpath the root entry never imports.
    const { report, assessment, lockStatus } = await probe("comment-only-builtins", "util-lib");

    expect(rejectionSignals(report)).toEqual([]);
    expect(report.facts.some(fact => fact.name === "signal.no-node-builtins" && fact.value === true)).toBe(true);
    expect(assessment.status).toBe("supports-deployment");
    expect(lockStatus).toBe("passed");
  });
});

/**
 * The artifact bound: which files a finding may be drawn from.
 *
 * Reaching a file and bundling it are different sets — rolldown drops a module whose bindings
 * are unused while the walk, which applies no tree-shaking, still reaches it — so a finding has
 * to be bounded by the artifact. These cases pin that bound and its bookkeeping fact.
 */
describe("runDependencyProbe: every version that contributed a native indicator is named", () => {
  it("names both versions when both produce the same source-level indicator", async () => {
    // The display key for a native indicator is deliberately deduplicated — the facts list is a
    // set of indicators, not one row per installed copy — but deduplicating the *key* must not
    // also drop a contributor. Storing one identity per key meant the second write replaced the
    // first, so the evidence named a single version and silently omitted a package whose source
    // really does call `process.dlopen`. Measured with both versions calling it in `index.js`.
    const { report } = await probe("native-both-versions-contribute", "shared-host");

    const finding = report.rejectionFindings.find(
      entry => entry.signal === "node-filesystem-process-or-native-addon",
    );
    expect(finding).toBeDefined();
    expect(finding?.evidence).toContain("package:shared-name@1.0.0");
    expect(finding?.evidence).toContain("package:shared-name@2.0.0");
  });

  it("names both versions when both are declared through the manifest", async () => {
    // The same collision on the manifest-level path (`gypfile`), which a source-path-only fix
    // would leave drifting: the indicator is read from each manifest, so both versions produce
    // the key `manifest:gypfile [shared-name]`.
    const { report } = await probe("native-manifest-both-versions", "shared-host");

    const finding = report.rejectionFindings.find(
      entry => entry.signal === "node-filesystem-process-or-native-addon",
    );
    expect(finding).toBeDefined();
    expect(finding?.evidence).toContain("package:shared-name@1.0.0");
    expect(finding?.evidence).toContain("package:shared-name@2.0.0");
  });
});

describe("runDependencyProbe: a native finding names the contributing version", () => {
  it("names only the installed version whose file carries the native indicator", async () => {
    // The graph may hold two versions of one name, which the `multi-version-shared` fixture
    // already covers for the *builtin* channel — that one was always correct, because a builtin
    // hit records `package:name@version` when it is created. The native channel recorded only
    // `[name]` and recovered the owner by searching the graph for that name, so with
    // `native-shared@1.0.0` (clean) and `native-shared@2.0.0` (`process.dlopen`) the first match
    // won and the evidence named **1.0.0** — the version that contributed nothing, in a report
    // whose whole purpose is checkable evidence.
    // The fixture is `nvat` (native version attribution) with packages `nh`/`nba`/`nbb`/`nsh` —
    // abbreviated because the fully spelled names put the nested tree past Windows' `MAX_PATH`
    // inside a worktree (`git grep` measured "Filename too long" at checkout depth 85). The
    // nesting is the semantics: two versions of `nsh` installed below the two branches, so the
    // assertions below read exactly the versions the spelled-out names did.
    const { report, assessment } = await probe("nvat", "nh");

    const finding = report.rejectionFindings.find(
      entry => entry.signal === "node-filesystem-process-or-native-addon",
    );
    expect(finding).toBeDefined();
    expect(finding?.evidence).toContain("package:nsh@2.0.0");
    expect(finding?.evidence).not.toContain("package:nsh@1.0.0");
    expect(assessment.status).toBe("supports-rejection-only");
  });
});

describe("runDependencyProbe: a finding is attributed to the package that contributed it", () => {
  it("names only the nested dependency whose own file carries the builtin", async () => {
    // `attribution-outer`'s directory contains the nested `attribution-inner`, so a containment
    // test alone matched both and the rejection named **both** packages. Measured: the evidence
    // listed `package:attribution-outer@1.0.0` for a builtin that only the nested package's
    // source imports — a claim about a package a reviewer would check and find nothing in.
    //
    // Two separate mechanisms had to agree for this: the file-to-package attribution (deepest
    // containing directory) and the contributor list (derived from the hits, not seeded with the
    // probed root).
    const { report, assessment } = await probe("nested-package-attribution", "attribution-outer");

    const finding = report.rejectionFindings.find(
      entry => entry.signal === "node-filesystem-process-or-native-addon",
    );
    expect(finding).toBeDefined();
    expect(finding?.evidence).toContain("package:attribution-inner@1.0.0");
    expect(finding?.evidence).not.toContain("package:attribution-outer@1.0.0");
    expect(assessment.status).toBe("supports-rejection-only");

    // The outer package is still walked — it is in the graph and its own files are scanned; it
    // simply contributes no hit.
    const scanned = report.facts.find(fact => fact.name === "graph.packages-scanned")?.value ?? [];
    expect(scanned).toContain("attribution-outer@1.0.0");
    expect(scanned).toContain("attribution-inner@1.0.0");
  });
});

describe("runDependencyProbe: files the build loaded by a path the root entry misses", () => {
  it("scans a dependency's exports-subpath file, which the artifact contains", async () => {
    // Reached only through `import "subpath-dep/sub"`: the dependency's own root entry resolves
    // to `clean.js`, so a walk from that entry never sees `native.js`. The artifact does contain
    // it, though, and `process.dlopen` is a call rather than an import — rolldown neither
    // resolves nor fails on it, so nothing else would have caught this. Measured before the
    // fix: `supports-deployment` with no rejection for an artifact that carries a `dlopen`.
    const { report, assessment } = await probe("dependency-subpath-native", "subpath-host");

    const finding = report.rejectionFindings.find(
      entry => entry.signal === "node-filesystem-process-or-native-addon",
    );
    expect(finding).toBeDefined();
    expect(finding?.evidence.some(item => item.includes("native.js"))).toBe(true);
    expect(assessment.status).toBe("supports-rejection-only");

    // The dependency's own root-entry file **is** reached but is not in the artifact — the build
    // loaded its `./sub` file instead — so the coverage fact has to count it. An earlier assertion
    // here expected `0`, which froze a bug: the count was computed by subtracting cardinalities,
    // and in this fixture the reachable set `{clean.js}` and the scanned set `{native.js}` are
    // both length 1, so the difference read as nothing had been dropped. That is the one fact a
    // reader consults to understand why the walk and the artifact disagree, so it has to be a
    // set difference rather than a subtraction.
    expect(report.facts.find(fact => fact.name === "graph.files-shaken-out")?.value).toBe(1);
  });

  it("follows a `browser` redirect to the shim the build actually loads", async () => {
    // `{"browser": {"fs": "./fs-shim.js"}}` means the browser build loads the shim, not `fs`.
    // Treating the specifier as merely "redirected away" left the shim unscanned, and the
    // `node:fs` it imports was never seen — measured as `supports-rejection-only` with an
    // empty `rejectionFindings`, the state that justifies neither deployment nor a refusal.
    const { report, assessment } = await probe("browser-redirect-native", "redirect-host");

    const finding = report.rejectionFindings.find(
      entry => entry.signal === "node-filesystem-process-or-native-addon",
    );
    expect(finding).toBeDefined();
    expect(assessment.status).toBe("supports-rejection-only");
  });
});

describe("runDependencyProbe: the artifact bound's path tests", () => {
  it("keeps a real package directory named `.fgc` inside the bound", async () => {
    // The bound's containment test must not special-case `.fgc` by name. The probe's scratch
    // directory sits at the *project* root, so it never appears under the package — an
    // exclusion by name can therefore only drop real package files. Measured: a package
    // shipping `src/.fgc/x.js` was bundled by rolldown, contained a `dlopen`, and the engine
    // reported `supports-deployment` with no rejection.
    const { report, assessment } = await probe("dot-fgc-directory", "dot-fgc");

    const finding = report.rejectionFindings.find(
      entry => entry.signal === "node-filesystem-process-or-native-addon",
    );
    expect(finding).toBeDefined();
    expect(finding?.evidence.some(item => item.includes("src/.fgc/x.js"))).toBe(true);
    expect(assessment.status).toBe("supports-rejection-only");
    // And the file is not miscounted as shaken out.
    expect(report.facts.find(fact => fact.name === "graph.files-shaken-out")?.value).toBe(0);
  });

  it("treats a file whose name begins with `..` as inside the package", async () => {
    // `..` is a path *segment*, not a string prefix. A bare `startsWith("..")` classified
    // `./..helper.js` — a real relative import of a file the package ships — as escaped, so
    // the walk reported a false `escapedSpecifiers` entry and never filed the rejection for
    // the builtin inside it, while rolldown bundled it.
    const { report, assessment } = await probe("dotdot-filename", "dotdot-name");

    const finding = report.rejectionFindings.find(
      entry => entry.signal === "node-filesystem-process-or-native-addon",
    );
    expect(finding).toBeDefined();
    expect(assessment.status).toBe("supports-rejection-only");
    expect(report.facts.find(fact => fact.name === "graph.entry-resolutions")?.value).toEqual([]);
  });

  it("bounds a transitive dependency by the artifact too", async () => {
    // The bound has to answer for **every** graph member, not only the probed package: a
    // dependency is bundled or dropped by the same build. Bounding only the root left a
    // shaken-out dependency's `dlopen` producing a rejection — the same false rejection, one
    // level of graph indirection out. `dep-lib` is declared and imported but its binding is
    // unused, so rolldown drops it.
    const { report, assessment } = await probe("shaken-out-dependency", "shaken-dep");

    expect(rejectionSignals(report)).toEqual([]);
    expect(assessment.status).toBe("supports-deployment");
    expect(report.facts.find(fact => fact.name === "graph.files-shaken-out")?.value).toBe(1);
    expect(report.facts.some(fact => fact.name === "signal.no-node-builtins" && fact.value === true)).toBe(true);
  });
});

describe("runDependencyProbe: findings are bounded by the artifact", () => {
  it("does not report a native indicator from a file the bundle does not contain", async () => {
    // `process.dlopen` is reached through no import, so rolldown neither resolves nor fails on
    // it — it simply drops the module. Measured before the bound: build passed, the artifact
    // contained no `dlopen`, and the report refused the package for a native addon.
    const { report, assessment } = await probe("shaken-out-native", "shaken-native");

    expect(rejectionSignals(report)).toEqual([]);
    expect(assessment.status).toBe("supports-deployment");
    expect(report.facts.find(fact => fact.name === "graph.files-shaken-out")?.value).toBe(1);
    expect(report.facts.some(fact => fact.name === "signal.no-node-builtins" && fact.value === true)).toBe(true);
  });

  it("does not report a Worker risk from a file the bundle does not contain", async () => {
    const { report, assessment } = await probe("shaken-out-worker", "shaken-worker");

    expect(riskSignals(report)).not.toContain("worker");
    expect(assessment.status).toBe("supports-deployment");
    expect(report.facts.find(fact => fact.name === "runtime.files-shaken-out")?.value).toBe(1);
  });

  it("still reports the same findings when the file is kept in the bundle", async () => {
    // The control: `export *` keeps the module, so the rejection stands. Without this, a bound
    // that suppressed everything would pass the two cases above.
    const { report, assessment } = await probe("kept-native", "kept-native");

    const finding = report.rejectionFindings.find(
      entry => entry.signal === "node-filesystem-process-or-native-addon",
    );
    expect(finding).toBeDefined();
    // The evidence names the file, which is what makes the claim checkable.
    expect(finding?.evidence.some(item => item.includes("w.js"))).toBe(true);
    expect(assessment.status).toBe("supports-rejection-only");
    expect(report.facts.find(fact => fact.name === "graph.files-shaken-out")?.value).toBe(0);
  });

  it("keeps a file whose name contains `.fgc` inside the bound", async () => {
    // The scratch-directory exclusion is a path *segment* test. A substring check dropped
    // `.fgc-helper.js` from the bound while rolldown had it in the bundle, which made
    // `graph.files-shaken-out` claim a drop that had not happened.
    const { report } = await probe("fgc-in-name", "fgc-name");

    expect(report.facts.find(fact => fact.name === "graph.files-shaken-out")?.value).toBe(0);
    expect(report.facts.find(fact => fact.name === "runtime.files-shaken-out")?.value).toBe(0);
  });
});

describe("runDependencyProbe: the reachability rule still catches a real Node dependency", () => {
  it("keeps filing the rejection when a reachable file genuinely needs a builtin", async () => {
    // The fix must not be a blanket amnesty: `config-from-disk`'s builtin is in the
    // file its entry imports, so it is exactly as rejected as it was before.
    const { report, assessment } = await probe("node-only", "config-from-disk");

    const finding = report.rejectionFindings.find(
      entry => entry.signal === "node-filesystem-process-or-native-addon",
    );
    expect(finding).toBeDefined();
    expect(finding?.step).toBe("node-builtin-scan");
    expect(assessment.status).toBe("supports-rejection-only");
  });

  it("withholds the clean bill of health when no browser entry could be reached", async () => {
    // The blanket-amnesty shape an adversarial review found: a server-only package that
    // attaches a `browser` field. `export-metadata` used to count the bare field as
    // proof of browser-resolvability while the entry resolution (correctly) named no
    // browser-executable root, so the dependency step reached zero files and reported
    // `no-node-builtins: true` — a clean result drawn from an empty set, on a package
    // whose only source file imports `node:fs`.
    //
    // With the two steps agreeing, `export-metadata` files the rejection it should. The
    // assertions here cover this step's half: it must not claim a clean scan when it
    // reached nothing.
    const { report, assessment } = await probe("unreachable-no-browser-entry", "server-only");

    expect(assessment.status).not.toBe("supports-deployment");

    const noBuiltins = report.facts.find(fact => fact.name === "signal.no-node-builtins");
    expect(noBuiltins?.value).toBe(false);
    expect(report.facts.find(fact => fact.name === "scan.no-reachable-source")?.value).toBe(true);
    expect(report.facts.find(fact => fact.name === "graph.reachable-file-count")?.value).toBe(0);

    // The rejection comes from the step that can answer the question from the manifest.
    expect(report.rejectionFindings.map(finding => finding.signal)).toContain(
      "ssr-or-server-only-without-browser-build",
    );
  });

  it("follows the package's own name through its exports map, as a bundler does", async () => {
    // The third shape, and the one that would have been a false *negative*: a root
    // entry that re-exports from its own `./server` subpath. Node and every bundler
    // resolve a self-reference through the package's `exports` map, so a walk that
    // followed only `./` and `../` reached the entry alone and filed no finding —
    // even though the build itself fails on the builtin it never looked at.
    //
    // A false negative is the more dangerous direction of the two: the report neither
    // supported deployment nor justified a rejection, so no decision was recordable.
    const { report, assessment } = await probe("self-referencing-subpath", "self-ref-lib");

    const finding = report.rejectionFindings.find(
      entry => entry.signal === "node-filesystem-process-or-native-addon",
    );
    expect(finding).toBeDefined();
    expect(finding?.evidence).toContain("builtin:node:child_process");
    expect(assessment.status).toBe("supports-rejection-only");

    // Both files, not just the entry: the self-reference was followed.
    expect(report.facts.find(fact => fact.name === "graph.reachable-file-count")?.value).toBe(2);
  });
});

describe("runDependencyProbe: broken build", () => {
  it("fails the build with actionable, portable diagnostics and cascades skips", async () => {
    const { report, assessment, lockStatus } = await probe("broken-build", "broken-widget");

    const build = report.validation.find(entry => entry.step === "build")!;
    expect(build.outcome).toBe("failed");
    expect(build.diagnostics.length).toBeGreaterThan(0);
    expect(build.diagnostics.every(line => line.trim().length > 0)).toBe(true);
    expect(build.detail.length).toBeGreaterThan(0);

    const outcomes = validationByStep(report);
    expect(outcomes.get("artifact-scan")).toBe("skipped");
    expect(outcomes.get("asset-inventory")).toBe("skipped");
    expect(outcomes.get("size")).toBe("skipped");
    // Source is still readable: this step does not cascade into a skip.
    expect(outcomes.get("runtime-pattern-scan")).toBe("passed");
    // Runtime smoke skipped with a reason pointing at the failed required step.
    expect(outcomes.get("runtime-smoke")).toBe("skipped");

    // A skip carries no findings, so the cascade invents nothing about an
    // artifact that was never produced.
    const skipped = report.validation.filter(entry => entry.outcome === "skipped");
    expect(skipped.every(entry => entry.diagnostics.length === 0)).toBe(true);
    expect(
      report.rejectionFindings.every(finding => finding.step !== "artifact-scan" && finding.step !== "size"),
    ).toBe(true);

    expect(assessment.status).toBe("supports-rejection-only");
    expect(assessment.failedSteps).toContain("build");
    expect(lockStatus).toBe("failed");
    // Diagnostics must not leak absolute paths even on failure.
    const text = serializeProbeReport(report);
    expect(text).not.toContain(fixture("broken-build"));
  });
});

describe("runDependencyProbe: budget", () => {
  it("measures an over-cap candidate and reports the comparison without rejecting", async () => {
    // #77 revision 13. Both surfaces are checked in one loop because revision 12 filed on the
    // named one and this revision retracts that: the probe's build and the compiler's do not
    // share a resolution graph (the compiler installs `createInterceptionResolver`, which
    // rewrites `host`/`extension` dependencies), so even a named-surface probe can measure an
    // artifact larger than the Cell. An unprovable `replace` basis is what this refuses.
    for (const imports of [undefined, ["add"]] as const) {
      const { report, assessment } = await probe("pure-esm-utility", "tiny-math", {
        cellArtifactBudgetCharacters: 4,
        ...(imports === undefined ? {} : { imports }),
      });

      const size = report.validation.find(entry => entry.step === "size")!;
      const where = imports === undefined ? "namespace" : "named";
      expect(size.outcome, where).toBe("passed");
      // The comparison is still reported — the fact and the detail both carry it — because
      // dropping the rejection must not drop the estimate an Agent weighs.
      expect(report.facts.find(fact => fact.name === "artifact.budgetCharacters")?.value, where).toBe(4);
      expect(size.detail, where).toMatch(/not a cap verdict/);
      expect(rejectionSignals(report), where).not.toContain("cell-artifact-budget-exceeded");
      expect(assessment.rejectionFindings, where).toEqual([]);
      expect(assessment.status, where).toBe("supports-deployment");
    }
  });

  it("records the estimate's leaning, which no longer authorizes anything", async () => {
    // The fact survives revision 13 because it makes the number interpretable; it must NOT be
    // read as authorization, which is why it is named for a leaning rather than a verdict.
    const namespace = await probe("pure-esm-utility", "tiny-math", { cellArtifactBudgetCharacters: 4 });
    const named = await probe("pure-esm-utility", "tiny-math", { cellArtifactBudgetCharacters: 4, imports: ["add"] });

    expect(namespace.report.facts.find(fact => fact.name === "size.estimateBias")?.value).toBe("upper-leaning");
    expect(named.report.facts.find(fact => fact.name === "size.estimateBias")?.value).toBe("lower-leaning");
    // …and the lower-bound lean still files nothing.
    expect(rejectionSignals(named.report)).not.toContain("cell-artifact-budget-exceeded");
  });

  it("folds the declared import surface into the fingerprint, and only when there is one", async () => {
    // The surface is a declared input of the measurement, so two runs that measured different
    // entries must not compose one fingerprint. And a namespace run must compose the bytes it
    // always did, or every record written before #77's surface landed would read as stale.
    const namespace = await probe("pure-esm-utility", "tiny-math");
    const named = await probe("pure-esm-utility", "tiny-math", { imports: ["add"] });
    const namedAgain = await probe("pure-esm-utility", "tiny-math", { imports: ["add"] });

    expect(namespace.fingerprint).not.toBe(named.fingerprint);
    expect(named.fingerprint).toBe(namedAgain.fingerprint);
    expect(named.fingerprint).toContain("imports");
    expect(namespace.fingerprint).not.toContain("imports");
  });

  it("composes one fingerprint for one surface however the caller ordered it", async () => {
    // The declaration order is the caller's spelling, not part of the measurement. Without the
    // sort, `["a","b"]` and `["b","a"]` would write two entries and two fingerprints for one
    // surface, and each would read as the other's staleness.
    const forwards = await probe("pure-esm-utility", "tiny-math", { imports: ["add", "clamp"] });
    const backwards = await probe("pure-esm-utility", "tiny-math", { imports: ["clamp", "add"] });

    expect(forwards.fingerprint).toBe(backwards.fingerprint);
  });

  it("records the measured band end to end, so the selection path consumes #21's bands", async () => {
    // #77's acceptance at the engine level: the band reaches the report an Agent reads,
    // with provenance, on the ordinary no-cap run — not only when a cap is configured.
    const { report } = await probe("pure-esm-utility", "tiny-math");

    const band = report.facts.find(fact => fact.name === "size.band");
    expect(band?.step).toBe("size");
    expect(band?.value).toBe("inline");
    expect(report.facts.find(fact => fact.name === "size.codeCharacters")?.value).toBeGreaterThan(0);
    expect(report.facts.find(fact => fact.name === "size.band.decision")?.value).toContain("/issues/21");
    // And with no cap configured, a band is evidence only.
    expect(report.rejectionFindings).toEqual([]);
  });

  it("keeps the cap out of a second run's fingerprint when it is not declared", async () => {
    const withoutBudget = await probe("pure-esm-utility", "tiny-math");
    const withBudget = await probe("pure-esm-utility", "tiny-math", { cellArtifactBudgetCharacters: 1_000_000 });

    expect(withoutBudget.fingerprint).not.toBe(withBudget.fingerprint);
    // The unit is in the key, not only the value: the same integer meant bytes before
    // #77, so a byte-era fingerprint must not collide with a character-era one.
    expect(withBudget.fingerprint).toContain("budgetCharacters");
    expect(withBudget.fingerprint).not.toContain('"budget":');
  });

  // PR review of #77, P2. The refusal is a *throw*, not a rejection finding: a cap that is not
  // a usable number is a caller error, not a fact about the artifact, and `NaN`/`Infinity`
  // would otherwise compose `config={}` — `JSON.stringify` writes `null` for every non-finite
  // number — so three different inputs would share one fingerprint while `-Infinity` is the
  // only one of them that rejects. Two runs under one declared input would then disagree, and
  // a cache keyed by that fingerprint would answer a run it does not describe.
  //
  // This asserts the end-to-end refusal. Both the engine boundary and `observeSize` apply the
  // same `core` guard, so removing either one alone still throws — which is the point of
  // sharing the contract, and why the *position* has its own test below.
  it("refuses a non-finite or negative cap rather than measuring with it", async () => {
    // `0` is deliberately absent: `assertCellCodeBudget` is the weaker contract the compiler
    // and the probe share, and zero is legitimate there — a caller may want every non-empty
    // artifact reported. The config's stricter "positive whole number" rule is a diagnostic on
    // a committed document, not this boundary's.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
      await expect(
        probe("pure-esm-utility", "tiny-math", { cellArtifactBudgetCharacters: bad }),
        `cap ${String(bad)} must be refused`,
      ).rejects.toThrow();
    }
  });

  // Why the guard sits at the engine boundary and not only inside `observeSize`: here it runs
  // **before package identity is resolved**, so a bad cap is reported as a bad cap. Drop it and
  // the same call proceeds to resolve a package that is not installed, and the caller is told
  // "nothing in the install graph resolves to that name" — a diagnostic about the dependency,
  // for a typo in the cap. Verified by removing the guard: the message flips to the identity
  // failure. The unresolvable name is the instrument, not the subject.
  it("reports a bad cap as a bad cap, before it can be reported as a missing package", async () => {
    await expect(
      probe("pure-esm-utility", "no-such-package-xyz", { cellArtifactBudgetCharacters: Number.NaN }),
    ).rejects.toThrow(/cell code budget/);
  });

  // The other half of the same boundary: a valid cap must still reach the report and the
  // fingerprint, so the guard is a filter on the input rather than a refusal of the feature.
  it("accepts a positive whole cap and folds it into the fingerprint", async () => {
    const { report, fingerprint } = await probe("pure-esm-utility", "tiny-math", {
      cellArtifactBudgetCharacters: 4_096,
    });

    expect(report.facts.find(fact => fact.name === "artifact.budgetCharacters")?.value).toBe(4_096);
    expect(fingerprint).toContain('"budgetCharacters":4096');
  });
});

describe("runDependencyProbe: cache", () => {
  // A prior run's `.fgc/probe-cache/` would make the first assertion a lie:
  // these tests own a cold start, so they clear the fixture's scratch space.
  it("serves a byte-identical report from the file cache on the second run", async () => {
    const projectRoot = fixture("pure-esm-utility");
    await rm(join(projectRoot, ".fgc"), { recursive: true, force: true });

    // The identity is supplied rather than derived, and the reason is the same one
    // `selection-proving-cases.test.ts` records for its two roots: a probe fixture is a *committed*
    // mini-install whose packages the ancestor lock does not describe, so `readToolchainIdentity`
    // reports the install graph as `unknown` for it — and an unknown strict component is a cache
    // miss by design (#94), which would make `fromCache: true` below unreachable. Supplying a known
    // identity keeps this an assertion about the *cache*, which is what the case is named for; the
    // identity axis has its own coverage in `install-identity.test.ts`.
    const identity = fixtureIdentity();

    const first = await runDependencyProbe({ projectRoot, packageName: "tiny-math", toolchain: identity });
    expect(first.fromCache).toBe(false);

    const second = await runDependencyProbe({ projectRoot, packageName: "tiny-math", toolchain: identity });
    expect(second.fromCache).toBe(true);
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(serializeProbeReport(second.report)).toBe(serializeProbeReport(first.report));
    expect(second.cacheRelativePath).toBe(probeCacheRelativePath(first.fingerprint));
    expect(second.cacheRelativePath.startsWith(".fgc/probe-cache/")).toBe(true);
  });

  it("re-probes when the declared fingerprint inputs change", async () => {
    const projectRoot = fixture("pure-esm-utility");
    await rm(join(projectRoot, ".fgc"), { recursive: true, force: true });
    await runDependencyProbe({ projectRoot, packageName: "tiny-math", cache: false });

    const changed = await runDependencyProbe({
      projectRoot,
      packageName: "tiny-math",
      probeId: "amd-detect",
    });

    expect(changed.fromCache).toBe(false);
    expect(changed.fingerprint).toContain('probe="amd-detect"');
  });

  it("treats a corrupt cache file as a miss", async () => {
    const projectRoot = fixture("pure-esm-utility");
    await rm(join(projectRoot, ".fgc"), { recursive: true, force: true });
    const first = await runDependencyProbe({ projectRoot, packageName: "tiny-math" });
    const { mkdir, writeFile } = await import("node:fs/promises");
    const path = join(projectRoot, ...first.cacheRelativePath.split("/"));
    await mkdir(join(projectRoot, ".fgc", "probe-cache"), { recursive: true });
    await writeFile(path, "not json", "utf8");

    const second = await runDependencyProbe({ projectRoot, packageName: "tiny-math" });
    expect(second.fromCache).toBe(false);
    expect(serializeProbeReport(second.report)).toBe(serializeProbeReport(first.report));
  });

  it("re-probes when a runtime-smoke hook is supplied over a cached hookless report", async () => {
    const projectRoot = fixture("pure-esm-utility");
    await rm(join(projectRoot, ".fgc"), { recursive: true, force: true });

    const first = await runDependencyProbe({ projectRoot, packageName: "tiny-math" });
    expect(first.fromCache).toBe(false);
    expect(first.report.validation.find(entry => entry.step === "runtime-smoke")?.outcome).toBe("skipped");

    let hookRan = false;
    const second = await runDependencyProbe({
      projectRoot,
      packageName: "tiny-math",
      runtimeSmoke: () => {
        hookRan = true;
        return { facts: [{ name: "smoke.ran", value: true }] };
      },
    });

    expect(hookRan).toBe(true);
    expect(second.fromCache).toBe(false);
    expect(second.report.validation.find(entry => entry.step === "runtime-smoke")?.outcome).toBe("passed");
    expect(second.report.facts.some(fact => fact.name === "smoke.ran")).toBe(true);
  });

  it("does not let a hooked run answer a later hookless run", async () => {
    // Smoke mode is not in the fingerprint. A hooked report must never be
    // written under the shared key, or the hookless run would inherit
    // runtime-smoke: passed plus any hook-added findings it never requested.
    const projectRoot = fixture("pure-esm-utility");
    await rm(join(projectRoot, ".fgc"), { recursive: true, force: true });

    const hooked = await runDependencyProbe({
      projectRoot,
      packageName: "tiny-math",
      runtimeSmoke: () => ({
        facts: [{ name: "smoke.ran", value: true }],
        rejectionFindings: [
          {
            signal: "host-module-identity-mismatch-observed",
            summary: "Hook-only rejection that must not leak.",
            evidence: ["runtime-smoke"],
          },
        ],
      }),
    });
    expect(hooked.fromCache).toBe(false);
    expect(hooked.report.validation.find(entry => entry.step === "runtime-smoke")?.outcome).toBe("passed");

    const hookless = await runDependencyProbe({ projectRoot, packageName: "tiny-math" });
    expect(hookless.fromCache).toBe(false);
    expect(hookless.report.validation.find(entry => entry.step === "runtime-smoke")?.outcome).toBe("skipped");
    expect(hookless.report.facts.some(fact => fact.name === "smoke.ran")).toBe(false);
    expect(hookless.report.rejectionFindings.some(finding => finding.summary.includes("Hook-only"))).toBe(false);
  });

  it("re-probes when a different package shares the fingerprint via a custom entry", async () => {
    // `entry` is overridable and part of the fingerprint, so two same-version
    // packages can collide on one key. The cached environment must name this
    // package before it answers.
    const projectRoot = fixture("pure-esm-utility");
    await rm(join(projectRoot, ".fgc"), { recursive: true, force: true });

    const first = await runDependencyProbe({
      projectRoot,
      packageName: "tiny-math",
      entry: "shared-probe-entry",
    });
    expect(first.fromCache).toBe(false);
    expect(first.report.environment.packageName).toBe("tiny-math");

    const second = await runDependencyProbe({
      projectRoot,
      packageName: "tiny-strings",
      entry: "shared-probe-entry",
    });
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(second.fromCache).toBe(false);
    expect(second.report.environment.packageName).toBe("tiny-strings");
    expect(second.report.environment.packageVersion).toBe("1.0.0");
  });

  it("re-probes when the toolchain differs from the cached report", async () => {
    const projectRoot = fixture("pure-esm-utility");
    await rm(join(projectRoot, ".fgc"), { recursive: true, force: true });

    const first = await runDependencyProbe({
      projectRoot,
      packageName: "tiny-math",
      toolchain: { vitePlus: "0.0.1" },
    });
    expect(first.fromCache).toBe(false);
    expect(first.report.environment.toolchain.vitePlus).toBe("0.0.1");

    // Same fingerprint (toolchain is excluded from the lock fingerprint), but
    // the cached environment must not answer a different toolchain.
    const second = await runDependencyProbe({
      projectRoot,
      packageName: "tiny-math",
      toolchain: { vitePlus: "9.9.9" },
    });
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(second.fromCache).toBe(false);
    expect(second.report.environment.toolchain.vitePlus).toBe("9.9.9");
  });

  // PR #114 review, P1. An identity where a strict component is `unknown` on *both* sides is not
  // agreement: two identical silences cannot show that the stored report describes this run.
  // Measured before the fix — a project with no recognizable lockfile recorded
  // `{lockfile: null, patches: null, configuration: null}` on the first probe, and after a
  // transitive dependency moved in `node_modules` (root package version unchanged) the second run
  // compared equal and served the stale report, which is the exact defect #94 removes.
  it("re-probes when a strict component is unknown on both sides", async () => {
    const projectRoot = fixture("pure-esm-utility");
    await rm(join(projectRoot, ".fgc"), { recursive: true, force: true });

    const unknownGraph = { lockfile: null, patches: null, configuration: null } as const;
    const identity = { vitePlus: "0.3.2", rolldown: "1.2.9", node: "24", installGraph: unknownGraph } as const;

    const first = await runDependencyProbe({ projectRoot, packageName: "tiny-math", toolchain: identity });
    expect(first.fromCache).toBe(false);

    const second = await runDependencyProbe({ projectRoot, packageName: "tiny-math", toolchain: identity });

    // Same fingerprint, same identity — and still a miss. "Cannot say" must never read as "agrees".
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(second.fromCache).toBe(false);
  });

  it("re-probes when the install graph itself is absent from both the cache and this run", async () => {
    const projectRoot = fixture("pure-esm-utility");
    await rm(join(projectRoot, ".fgc"), { recursive: true, force: true });

    const identity = { vitePlus: "0.3.2", rolldown: "1.2.9", node: "24" } as const;

    await runDependencyProbe({ projectRoot, packageName: "tiny-math", toolchain: identity });
    const second = await runDependencyProbe({ projectRoot, packageName: "tiny-math", toolchain: identity });

    expect(second.fromCache).toBe(false);
  });

  it("still answers from cache when a strict component is known and equal", async () => {
    // The control for the two cases above, so they cannot be satisfied by a comparison that always
    // returns false — which would make every run re-probe and `--no-cache` the only way to avoid it.
    const projectRoot = fixture("pure-esm-utility");
    await rm(join(projectRoot, ".fgc"), { recursive: true, force: true });

    const identity = {
      vitePlus: "0.3.2",
      rolldown: "1.2.9",
      node: "24",
      installGraph: { lockfile: "sha256:aaaa", patches: "sha256:bbbb", configuration: "sha256:cccc", installedTree: "sha256:dddd" },
    } as const;

    await runDependencyProbe({ projectRoot, packageName: "tiny-math", toolchain: identity });
    const second = await runDependencyProbe({ projectRoot, packageName: "tiny-math", toolchain: identity });

    expect(second.fromCache).toBe(true);
  });

  it("re-probes when only the installed tree differs from the cached report", async () => {
    // PR #114 review round 6, P1. `installedTree` was added to the *record* but not to this
    // comparison, and the warm cache is what actually answers a repeat run — so a component the
    // comparison ignores is a component that cannot invalidate anything. Measured: with only
    // `installedTree` differing (the real `npm install --omit=optional` shape), the second run
    // returned the first run's report with `fromCache: true`, which is the original defect restored.
    const projectRoot = fixture("pure-esm-utility");
    await rm(join(projectRoot, ".fgc"), { recursive: true, force: true });

    const identity = {
      vitePlus: "0.3.2",
      rolldown: "1.2.9",
      node: "24",
      installGraph: {
        lockfile: "sha256:aaaa",
        patches: "sha256:bbbb",
        configuration: "sha256:cccc",
        installedTree: "sha256:tree-one",
      },
    } as const;

    const first = await runDependencyProbe({ projectRoot, packageName: "tiny-math", toolchain: identity });
    expect(first.fromCache).toBe(false);

    // Same everything else, and the same fingerprint — the install graph is not in it by design.
    const moved = { ...identity, installGraph: { ...identity.installGraph, installedTree: "sha256:tree-two" } };
    const second = await runDependencyProbe({ projectRoot, packageName: "tiny-math", toolchain: moved });

    expect(second.fingerprint).toBe(first.fingerprint);
    expect(second.fromCache).toBe(false);

    // And the fail-closed half: `null` on either side is not "agrees", even when both are `null`.
    const unknown = { ...identity, installGraph: { ...identity.installGraph, installedTree: null } };
    await runDependencyProbe({ projectRoot, packageName: "tiny-math", toolchain: unknown });
    const bothUnknown = await runDependencyProbe({ projectRoot, packageName: "tiny-math", toolchain: unknown });
    expect(bothUnknown.fromCache).toBe(false);
  });

  // #94. The cache's own half of the defect: the fingerprint deliberately excludes the toolchain
  // (the lock models it separately), so a hit under one fingerprint is trusted only when the stored
  // report still describes *this* run. Comparing one component let a cached report answer a run
  // that had installed a different transitive graph — the case that made a warm `.fgc/probe-cache/`
  // serve evidence the install no longer supported.
  it("re-probes when only the install graph differs from the cached report", async () => {
    const projectRoot = fixture("pure-esm-utility");
    await rm(join(projectRoot, ".fgc"), { recursive: true, force: true });

    const base = {
      vitePlus: null,
      rolldown: "1.2.9",
      node: "24",
      installGraph: {
        lockfile: "sha256:aaaa",
        patches: "sha256:bbbb",
        configuration: "sha256:cccc",
        installedTree: "sha256:fixture-installed-tree",
      },
    } as const;

    const first = await runDependencyProbe({ projectRoot, packageName: "tiny-math", toolchain: base });
    expect(first.fromCache).toBe(false);

    // Same fingerprint — `vitePlus`, `rolldown` and `node` are all identical, so only the install
    // graph moved. Before this case was covered, the cache answered `fromCache: true` here.
    const moved = await runDependencyProbe({
      projectRoot,
      packageName: "tiny-math",
      toolchain: { ...base, installGraph: { ...base.installGraph, patches: "sha256:dddd" } },
    });

    expect(moved.fingerprint).toBe(first.fingerprint);
    expect(moved.fromCache).toBe(false);
  });

  it("re-probes when only the bundler version differs from the cached report", async () => {
    const projectRoot = fixture("pure-esm-utility");
    await rm(join(projectRoot, ".fgc"), { recursive: true, force: true });

    const base = {
      vitePlus: "0.3.2",
      rolldown: "1.2.9",
      node: "24",
      installGraph: { lockfile: "sha256:aaaa", patches: "sha256:bbbb", configuration: "sha256:cccc", installedTree: "sha256:dddd" },
    } as const;

    await runDependencyProbe({ projectRoot, packageName: "tiny-math", toolchain: base });

    // A real Rolldown upgrade changes emitted bytes, so a cached measurement of the old bundler's
    // output must not answer a run under the new one.
    const upgraded = await runDependencyProbe({
      projectRoot,
      packageName: "tiny-math",
      toolchain: { ...base, rolldown: "9.9.9" },
    });

    expect(upgraded.fromCache).toBe(false);
  });

  it("still answers from cache when the whole identity agrees", async () => {
    // The control. Without it, a `sameToolchainIdentity` that always returned false would pass the
    // two cases above while making the cache useless — and `--no-cache` would be the only way to
    // avoid a re-probe on every run.
    const projectRoot = fixture("pure-esm-utility");
    await rm(join(projectRoot, ".fgc"), { recursive: true, force: true });

    const identity = {
      vitePlus: "0.3.2",
      rolldown: "1.2.9",
      node: "24",
      installGraph: { lockfile: "sha256:aaaa", patches: "sha256:bbbb", configuration: "sha256:cccc", installedTree: "sha256:dddd" },
    } as const;

    const first = await runDependencyProbe({ projectRoot, packageName: "tiny-math", toolchain: identity });
    const second = await runDependencyProbe({ projectRoot, packageName: "tiny-math", toolchain: identity });

    expect(first.fromCache).toBe(false);
    expect(second.fromCache).toBe(true);
  });

  it("re-probes when the target differs from the cached report", async () => {
    const projectRoot = fixture("pure-esm-utility");
    await rm(join(projectRoot, ".fgc"), { recursive: true, force: true });

    const first = await runDependencyProbe({ projectRoot, packageName: "tiny-math" });
    expect(first.fromCache).toBe(false);

    const otherTarget = { ...forguncyTargetIdentity(RUNTIME_CONTRACT_TARGET), productBuild: "other" };
    const second = await runDependencyProbe({
      projectRoot,
      packageName: "tiny-math",
      target: otherTarget,
    });
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(second.fromCache).toBe(false);
    expect(second.report.environment.target?.productBuild).toBe("other");
  });
});

describe("runDependencyProbe: runtime smoke", () => {
  it("runs a supplied hook, re-stamps its findings, and passes the step", async () => {
    const { report } = await probe("pure-esm-utility", "tiny-math", {
      runtimeSmoke: () => ({
        facts: [{ name: "smoke.mounted", value: true }],
        risks: [{ signal: "global-singleton-assumption", summary: "React identity assumed.", evidence: ["page"] }],
      }),
    });

    const smoke = report.validation.find(entry => entry.step === "runtime-smoke")!;
    expect(smoke.outcome).toBe("passed");
    expect(smoke.detail).toContain("fact(s)");
    expect(report.facts.some(fact => fact.step === "runtime-smoke" && fact.name === "smoke.mounted")).toBe(true);
    expect(
      report.risks.some(risk => risk.step === "runtime-smoke" && risk.signal === "global-singleton-assumption"),
    ).toBe(true);
    expect(validateProbeReport(report)).toEqual([]);
  });

  it("fails the step with the thrown message as diagnostics", async () => {
    const { report, assessment } = await probe("pure-esm-utility", "tiny-math", {
      runtimeSmoke: () => {
        throw new Error("browser unavailable\nsecond line");
      },
    });

    const smoke = report.validation.find(entry => entry.step === "runtime-smoke")!;
    expect(smoke.outcome).toBe("failed");
    expect(smoke.diagnostics).toEqual(["browser unavailable", "second line"]);
    // runtime-smoke is not deployment-required; a thrown smoke does not by
    // itself block supports-deployment when every static step passed.
    expect(assessment.failedSteps).toContain("runtime-smoke");
    expect(validateProbeReport(report)).toEqual([]);
  });

  it("awaits an async hook", async () => {
    const { report } = await probe("pure-esm-utility", "tiny-math", {
      runtimeSmoke: async () => ({ facts: [{ name: "smoke.async", value: true }] }),
    });

    expect(report.facts.some(fact => fact.name === "smoke.async")).toBe(true);
    expect(report.validation.find(entry => entry.step === "runtime-smoke")?.outcome).toBe("passed");
  });

  it("hands the hook a pre-smoke report: eight steps, not a complete nine-step report", async () => {
    let seen: { step: string; outcome: string }[] = [];
    await probe("pure-esm-utility", "tiny-math", {
      runtimeSmoke: ({ report }) => {
        seen = report.validation.map(entry => ({ step: entry.step, outcome: entry.outcome }));
        return {};
      },
    });

    expect(seen).toHaveLength(8);
    expect(seen.map(entry => entry.step)).not.toContain("runtime-smoke");
    // The eight static steps are already complete when the hook runs.
    expect(seen.every(entry => entry.outcome === "passed" || entry.outcome === "failed" || entry.outcome === "skipped")).toBe(
      true,
    );
  });
});

describe("runDependencyProbe: identity failures throw", () => {
  it("throws ProbeIdentityError for a package that is not installed", async () => {
    await expect(probe("pure-esm-utility", "definitely-not-installed")).rejects.toBeInstanceOf(ProbeIdentityError);
    await expect(probe("pure-esm-utility", "definitely-not-installed")).rejects.toMatchObject({
      reason: "not-installed",
      packageName: "definitely-not-installed",
    });
  });
});

describe("architecture conflict is ownership, not a probe finding (#4 vs #16)", () => {
  it("probes react-router-dom cleanly while assessDependencyRole rejects the role", async () => {
    const { report, assessment } = await probe("architecture-conflict", "react-router-dom");

    // The probe reports only artifact observations: no rejection findings, steps pass.
    expect(validateProbeReport(report)).toEqual([]);
    expect(rejectionSignals(report)).toEqual([]);
    expect(assessment.status).toBe("supports-deployment");
    expect(assessment.rejectionFindings).toEqual([]);

    // Ownership is a separate gate. A clean probe must not excuse it.
    const ownership = assessDependencyRole({ packageName: "react-router-dom", role: "application-navigation" });
    expect(ownership.status).toBe("platform-conflict");
    expect(ownership).toMatchObject({
      status: "platform-conflict",
      packageName: "react-router-dom",
      role: "application-navigation",
    });
    if (ownership.status === "platform-conflict") {
      expect(ownership.rejection.kind).toBe("architectural");
    }
  });
});

describe("lock integration (#8)", () => {
  it("produces lock evidence with versionIndependent false for a passed run", async () => {
    const result = await probe("pure-esm-utility", "tiny-math");
    const evidence = probeRunLockEvidence(result);

    expect(evidence).toEqual({
      status: "passed",
      fingerprint: result.fingerprint,
      versionIndependent: false,
    });
    expect(evidence?.fingerprint).toBe(
      composeProbeFingerprint({ probeId: "inline-bundle", entry: "tiny-math" }).fingerprint,
    );
  });

  it("returns null lock evidence when the assessment is inconclusive", () => {
    expect(
      probeRunLockEvidence({ fingerprint: "probe=x;entry=y", lockStatus: null }),
    ).toBeNull();
  });

  it("maps assessments to #8 statuses through lockProbeStatusForAssessment", async () => {
    const passed = await probe("pure-esm-utility", "tiny-math");
    const rejected = await probe("node-only", "config-from-disk");

    expect(lockProbeStatusForAssessment(assessProbeReport(passed.report))).toBe("passed");
    expect(lockProbeStatusForAssessment(assessProbeReport(rejected.report))).toBe("failed");
    expect(lockProbeStatusForAssessment(assessProbeReport({
      ...passed.report,
      validation: passed.report.validation.map(entry =>
        entry.step === "runtime-pattern-scan" ? { ...entry, outcome: "skipped" as const } : entry,
      ),
      rejectionFindings: [],
      risks: [],
    }))).toBeNull();
  });

  it("builds a LockEnvironment whose probeFingerprints drive freshness", async () => {
    // A supplied identity, as `fixtureIdentity()` documents: the fixture is a committed
    // mini-install its ancestor lock does not describe, so a derived install graph is `unknown`
    // and freshness would correctly report `stale`. This case is about the environment's
    // fingerprint driving freshness, so both the record and the environment carry this identity.
    const identity = fixtureIdentity();
    const result = await probe("pure-esm-utility", "tiny-math", { toolchain: identity });
    const environment = await probeLockEnvironment(fixture("pure-esm-utility"), {
      toolchain: identity,
      lock: {
        schemaVersion: 1,
        decisions: [
          {
            strategy: "inline",
            packageName: "tiny-math",
            cellTarget: null,
            resolvedVersion: "1.0.0",
            probe: probeRunLockEvidence(result)!,
            target: forguncyTargetIdentity(RUNTIME_CONTRACT_TARGET),
            probedWith: result.report.environment.toolchain,
            extension: null,
            rejectedCandidate: null,
            rationale: null,
            evidence: [
              {
                kind: "spec-issue",
                reference: "https://github.com/Mang-X/forguncy-react-workspace/issues/8",
              },
            ],
          },
        ],
      },
      probeFingerprints: { "tiny-math": result.fingerprint },
    });

    expect(environment.probeFingerprints["tiny-math"]).toBe(result.fingerprint);
    expect(environment.resolvedVersions["tiny-math"]).toBe("1.0.0");
    expect(environment.target).toEqual(RUNTIME_CONTRACT_TARGET);

    const { findLockDecision } = await import("@forguncy-react-workspace/core");
    const record = findLockDecision(
      {
        decisions: [
          {
            strategy: "inline",
            packageName: "tiny-math",
            cellTarget: null,
            resolvedVersion: "1.0.0",
            probe: probeRunLockEvidence(result)!,
            target: forguncyTargetIdentity(RUNTIME_CONTRACT_TARGET),
            probedWith: result.report.environment.toolchain,
            extension: null,
            rejectedCandidate: null,
            rationale: null,
            evidence: [
              {
                kind: "spec-issue",
                reference: "https://github.com/Mang-X/forguncy-react-workspace/issues/8",
              },
            ],
          },
        ],
      },
      { packageName: "tiny-math" },
    );
    expect(record).not.toBeNull();
    expect(assessLockDecision(record!, environment).freshness).toBe("fresh");
    expect(assessLockDecision(record!, environment).stalenessReasons).toEqual([]);

    const moved = await probeLockEnvironment(fixture("pure-esm-utility"), {
      toolchain: identity,
      probeFingerprints: { "tiny-math": "probe=inline-bundle;entry=other" },
      lock: {
        schemaVersion: 1,
        decisions: [
          {
            strategy: "inline",
            packageName: "tiny-math",
            cellTarget: null,
            resolvedVersion: "1.0.0",
            probe: probeRunLockEvidence(result)!,
            target: forguncyTargetIdentity(RUNTIME_CONTRACT_TARGET),
            probedWith: result.report.environment.toolchain,
            extension: null,
            rejectedCandidate: null,
            rationale: null,
            evidence: [
              {
                kind: "spec-issue",
                reference: "https://github.com/Mang-X/forguncy-react-workspace/issues/8",
              },
            ],
          },
        ],
      },
    });
    const changed = assessLockDecision(record!, moved);
    expect(changed.freshness).toBe("stale");
    expect(changed.stalenessReasons).toContain("probe-fingerprint-changed");

    const unknown = await probeLockEnvironment(fixture("pure-esm-utility"), {
      toolchain: identity,
      probeFingerprints: {},
      lock: {
        schemaVersion: 1,
        decisions: [
          {
            strategy: "inline",
            packageName: "tiny-math",
            cellTarget: null,
            resolvedVersion: "1.0.0",
            probe: probeRunLockEvidence(result)!,
            target: forguncyTargetIdentity(RUNTIME_CONTRACT_TARGET),
            probedWith: result.report.environment.toolchain,
            extension: null,
            rejectedCandidate: null,
            rationale: null,
            evidence: [
              {
                kind: "spec-issue",
                reference: "https://github.com/Mang-X/forguncy-react-workspace/issues/8",
              },
            ],
          },
        ],
      },
    });
    const missing = assessLockDecision(record!, unknown);
    expect(missing.stalenessReasons).toContain("probe-fingerprint-unknown");
  });
});
