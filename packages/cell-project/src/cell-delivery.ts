import { findLockDecision } from "@forguncy-react-workspace/core";
import type { ExtensionLibraryListing } from "@forguncy-react-workspace/core";
import type { CompileCellResult } from "@forguncy-react-workspace/cell-compiler";
import type { ReadCellSourceResult } from "@forguncy-react-workspace/mcp-sync";
import type { LoadedCellProject } from "./project.ts";

export function builtDelivery(project: LoadedCellProject, cellId: string, artifact: CompileCellResult | undefined) {
  return {
    inlinedModules: artifact?.inlinedModules ?? null,
    extensionModules: artifact?.extensionModules ?? null,
    declaredExtensions: [...new Set(project.lock.decisions.map(record => record.packageName))].sort().flatMap(packageName => {
      const record = findLockDecision(project.lock, { packageName, cellTarget: cellId });
      return record?.strategy === "extension" ? [{ packageName, libraryId: record.libraryId ?? null }] : [];
    }),
    artifactReferences: artifact?.frontendLibraries.map(reference => reference.libraryId) ?? null,
  };
}

export function designerDelivery(read: ReadCellSourceResult | undefined, listings: readonly ExtensionLibraryListing[] | undefined) {
  const designerReferences = read === undefined ? null : read.kind === "react-cell"
    ? read.frontendLibraries.map(reference => reference.libraryId).sort() : [];
  const registeredLibraries = listings === undefined ? null : [...new Set(listings.map(row => row.id))].sort();
  return {
    designerReferences,
    registeredLibraries,
    registeredWithoutCellReference: registeredLibraries === null || designerReferences === null
      ? null : registeredLibraries.filter(id => !designerReferences.includes(id)),
  };
}

export function formatDelivery(
  build: ReturnType<typeof builtDelivery>,
  designer?: ReturnType<typeof designerDelivery>,
): string[] {
  function list(values: readonly string[] | null): string {
    return values === null ? "(unobserved)" : values.join(", ") || "(none)";
  }
  return [
    `  Inlined modules: ${list(build.inlinedModules)}`,
    `  Declared extensions: ${list(build.declaredExtensions.map(row => `${row.packageName} -> ${row.libraryId ?? "unresolved"}`))}`,
    `  Rendered extension imports: ${list(build.extensionModules?.map(row => `${row.moduleId} -> ${row.libraryId}`) ?? null)}`,
    `  Artifact library references: ${list(build.artifactReferences)}`,
    ...(designer === undefined ? [] : [
      `  Designer library references: ${list(designer.designerReferences)}`,
      `  Registered without a reference from this Cell: ${list(designer.registeredWithoutCellReference)}`,
    ]),
  ];
}
