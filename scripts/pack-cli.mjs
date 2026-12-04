import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import ts from "typescript";
import { specialistFiles } from "../packages/cell-project/src/skill-files.ts";

const repository = fileURLToPath(new URL("../", import.meta.url));
const version = process.argv[2];
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version ?? "")) {
  throw new Error("Usage: node scripts/pack-cli.mjs <version> [output-directory]");
}
// The default output is repository-relative — the README documents `.fgc/release` as a project
// location — while an explicit directory is the caller's and resolves against their cwd.
const output = process.argv[3] ? resolve(process.argv[3]) : resolve(repository, ".fgc/release");
const packageRoot = join(repository, "packages");
const stages = new Map();

for (const entry of await readdir(packageRoot, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const root = join(packageRoot, entry.name);
  const content = await readFile(join(root, "package.json"), "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!content) continue;
  const manifest = JSON.parse(content);
  stages.set(manifest.name, { name: entry.name, root, manifest });
}

// ---------------------------------------------------------------------------
// Reachability: the tarball ships exactly the modules `cell-project/src/cli.ts`
// can import, and depends on exactly the external packages those imports name.
// Sweeping every workspace package pulled the dev server's whole module graph
// (vite, the SWC plugin, react, react-dom) into a CLI that never loads them.
// ---------------------------------------------------------------------------

/** The workspace package a bare specifier names, or null when it is external. */
function workspacePackageOf(specifier) {
  if (!specifier.startsWith("@forguncy-react-workspace/")) return null;
  // `@forguncy-react-workspace` IS the scope — the package name is the second segment, so a
  // bare import splits as ["@forguncy-react-workspace", "<name>", ...subpath].
  return `@forguncy-react-workspace/${specifier.split("/")[1]}`;
}

/** The npm package name a bare external specifier belongs to (scoped or unscoped). */
function externalPackageName(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
}

/** Resolve a workspace package specifier to a source file through the package's own exports. */
function resolveWorkspaceSpecifier(specifier) {
  const packageName = workspacePackageOf(specifier);
  if (packageName === null) return null;
  const stage = stages.get(packageName);
  if (!stage) return null;
  const subpath = specifier.slice(packageName.length);
  const key = subpath === "" ? "." : `.${subpath}`;
  const target = stage.manifest.exports?.[key];
  if (typeof target !== "string") {
    throw new Error(`Unknown workspace export ${specifier}: ${packageName} has no exports["${key}"].`);
  }
  return join(stage.root, target);
}

/** Resolve a relative import against the importing file, trying the source extensions. */
function resolveRelativeSpecifier(specifier, fromFile) {
  const base = resolve(dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
    if (existsSync(candidate) && /\.tsx?$/.test(candidate)) return candidate;
  }
  return /\.tsx?$/.test(base) ? base : null;
}

/**
 * The literal module specifiers one source file statically or dynamically imports.
 *
 * Type-only imports are skipped: they erase in the emit, so tracing them would ship files — and
 * external dependencies — the runtime never loads. Dynamic imports with a computed specifier
 * (the CLI's `--port` module, the project's config file) are caller input, not module graph.
 */
function literalSpecifiersOf(file, sourceText) {
  const source = ts.createSourceFile(file, sourceText, ts.ScriptTarget.ES2024, true, ts.ScriptKind.TSX);
  const specifiers = [];
  const visit = node => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const typeOnly = ts.isImportDeclaration(node) && node.importClause?.isTypeOnly === true;
      if (!typeOnly) specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specifiers;
}

const RUNTIME_ENTRY = join(packageRoot, "runtime/src/cell.ts");
const ENTRYPOINT = join(packageRoot, "cell-project", "src", "cli.ts");

/** Walk the graph; returns { files: Map<absolutePath, sourceText>, externals: Map<npmName, range> }. */
async function traceReachable() {
  const files = new Map();
  const externals = new Map();
  const queue = [ENTRYPOINT, RUNTIME_ENTRY, ...["core", "dependency-resolver", "cell-compiler"].map(name => join(packageRoot, name, "src/index.ts"))];

  while (queue.length > 0) {
    const file = queue.shift();
    const key = resolve(file);
    if (files.has(key)) continue;
    if (!existsSync(key)) {
      throw new Error(`Cannot resolve an import of the CLI graph: ${key} does not exist.`);
    }
    const text = await readFile(key, "utf8");
    files.set(key, text);

    // The manifest of the workspace package this file belongs to — external version ranges are
    // read from the importer's own package, which is the declaration npm would check.
    const owner = [...stages.values()].find(stage => key.startsWith(stage.root + sep));
    for (const specifier of literalSpecifiersOf(key, text)) {
      if (specifier.startsWith("node:")) continue;
      if (specifier.startsWith(".")) {
        const resolved = resolveRelativeSpecifier(specifier, key);
        if (resolved !== null) queue.push(resolved);
        continue;
      }
      const workspaceFile = resolveWorkspaceSpecifier(specifier);
      if (workspaceFile !== null) {
        queue.push(workspaceFile);
        continue;
      }
      const npmName = externalPackageName(specifier);
      const range = owner?.manifest.dependencies?.[npmName];
      if (range === undefined) {
        throw new Error(
          `${specifier} is imported by ${relative(repository, key)} but ${npmName} is not a dependency of ${owner?.manifest.name ?? "its package"}.`,
        );
      }
      if (externals.has(npmName) && externals.get(npmName) !== range) {
        throw new Error(`Conflicting release dependency ranges for ${npmName}`);
      }
      externals.set(npmName, range);
    }
  }
  return { files, externals };
}

function publishedSpecifier(specifier, from) {
  if (specifier.startsWith(".")) return specifier.replace(/\.tsx?$/, ".js");
  const workspaceFile = resolveWorkspaceSpecifier(specifier);
  if (workspaceFile === null) return specifier;
  // The staged layout mirrors packages/<name>/src/..., so the published specifier is the
  // workspace file's path relative to the importing file's staged location.
  const packageRelative = relative(packageRoot, workspaceFile).split(sep).join("/");
  const stagedTarget = packageRelative.replace(/\.tsx?$/, ".js");
  const address = relative(dirname(from), stagedTarget).split(sep).join("/");
  return (address.startsWith(".") ? address : `./${address}`).replace(/\.tsx?$/, ".js");
}

function rewriteSpecifiers(from) {
  return context => source => {
    function visit(node) {
      if (ts.isStringLiteral(node)) {
        const parent = node.parent;
        const staticImport = (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) &&
          parent.moduleSpecifier === node;
        const dynamicImport = ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword;
        const importType = ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent);
        if (staticImport || dynamicImport || importType) {
          const next = publishedSpecifier(node.text, from);
          if (next !== node.text) return ts.factory.createStringLiteral(next);
        }
      }
      return ts.visitEachChild(node, visit, context);
    }
    return ts.visitNode(source, visit);
  };
}

const { files, externals } = await traceReachable();
const dependencies = Object.fromEntries([...externals.entries()].sort(([left], [right]) => left.localeCompare(right)));

const tempRoot = resolve(tmpdir());
const staging = await mkdtemp(join(tempRoot, "fgc-cli-release-"));
try {
  for (const [file, text] of files) {
    const packageRelative = relative(packageRoot, file);
    const stagedName = packageRelative.replace(/\.tsx?$/, ".js");
    const result = ts.transpileModule(text, {
      fileName: file,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2024, jsx: ts.JsxEmit.ReactJSX },
      transformers: { before: [rewriteSpecifiers(packageRelative)] },
      reportDiagnostics: true,
    });
    const errors = result.diagnostics?.filter(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error);
    if (errors?.length) {
      throw new Error(ts.formatDiagnosticsWithColorAndContext(errors, {
        getCurrentDirectory: () => repository, getCanonicalFileName: name => name, getNewLine: () => "\n",
      }));
    }
    const target = join(staging, stagedName);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, result.outputText);
  }
  // Emit the public façade's declarations from the same source as the bundled JavaScript.
  const declarationRoots = [
    RUNTIME_ENTRY,
    // TypeScript treats workspace links as external. Root their declarations explicitly.
    resolveWorkspaceSpecifier("@forguncy-react-workspace/core/browser"),
    resolveWorkspaceSpecifier("@forguncy-react-workspace/core/cell-props"),
  ];
  const runtimeProgram = ts.createProgram(declarationRoots, {
    target: ts.ScriptTarget.ES2024,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    declaration: true,
    emitDeclarationOnly: true,
    allowImportingTsExtensions: true,
    skipLibCheck: true,
    strict: true,
    rootDir: packageRoot,
    outDir: staging,
    noEmitOnError: true,
  });
  const printer = ts.createPrinter();
  const declarations = runtimeProgram.emit(undefined, (fileName, content) => {
    const source = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true);
    const transformed = ts.transform(source, [rewriteSpecifiers(relative(staging, fileName))]);
    try {
      ts.sys.writeFile(fileName, printer.printFile(transformed.transformed[0]));
    } finally {
      transformed.dispose();
    }
  }, undefined, true);
  if (declarations.emitSkipped) {
    throw new Error(ts.formatDiagnostics(declarations.diagnostics, {
      getCurrentDirectory: () => repository, getCanonicalFileName: name => name, getNewLine: () => "\n",
    }));
  }
  await cp(join(repository, "skills"), join(staging, "skills"), { recursive: true });
  await writeFile(join(staging, "skills", "specialists.json"), JSON.stringify(await specialistFiles()));
  await writeFile(join(staging, "package.json"), JSON.stringify({
    name: "fgc-cell",
    version,
    type: "module",
    exports: { "./runtime": "./runtime/src/cell.js", "./*": "./*" },
    engines: { node: ">=24" },
    bin: { "fgc-cell": "./cell-project/src/cli.js" },
    dependencies,
  }, null, 2) + "\n");
  await mkdir(output, { recursive: true });
  const npmEntry = process.env.npm_execpath;
  let npmScript = npmEntry && basename(npmEntry) === "npm-cli.js" ? npmEntry : undefined;
  if (!npmScript && process.platform === "win32") {
    const candidate = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    // Node distributions do not all lay npm out the same way; a missing script is not a fatal
    // discovery, it just means npm has to come off the PATH like everywhere else.
    if (existsSync(candidate)) npmScript = candidate;
  }
  if (npmScript && !existsSync(npmScript)) npmScript = undefined;
  const args = ["pack", "--quiet", "--pack-destination", output];
  const executable = npmScript ? process.execPath : process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(executable, npmScript ? [npmScript, ...args] : args, {
    cwd: staging, stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`npm pack exited with ${result.status}`);
} finally {
  if (dirname(staging) === tempRoot && basename(staging).startsWith("fgc-cli-release-")) {
    await rm(staging, { recursive: true, force: true });
  }
}
