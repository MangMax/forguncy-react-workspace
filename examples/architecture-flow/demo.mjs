import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as TanStackQuery from "@tanstack/react-query";

const manifestUrl = new URL("./.fgc/build/manifest.json", import.meta.url);
const manifest = JSON.parse(await readFile(manifestUrl, "utf8"));
const caseId = "CASE-24";
const returned = [];

function clickAction(node) {
  if (!React.isValidElement(node)) return false;
  if (typeof node.type === "function") return clickAction(node.type(node.props));
  if (node.type === "button") {
    node.props.onClick();
    return true;
  }
  return React.Children.toArray(node.props.children).some(clickAction);
}

for (const [cellId, pageName] of [["desktop", "FlowDesktop"], ["mobile", "FlowMobile"]]) {
  const cell = manifest.cells.find(row => row.cellId === cellId);
  assert.equal(cell.status, "compiled");
  assert.equal(cell.target.pageName, pageName);
  assert.equal(cell.bindings.content.properties[0].propertyValue, "=A2");
  assert.deepEqual(cell.bindings.content.eventHandlers[0], {
    eventName: "onReturn",
    eventArgs: [{ name: "caseId" }],
  });
  assert(cell.delivery.inlinedModules.includes("shared/CaseAction.tsx"));
  const isDesktop = cellId === "desktop";
  assert.deepEqual(cell.artifact.frontendLibraries, isDesktop ? ["tanstack-query"] : []);
  assert.deepEqual(cell.delivery.extensionModules, isDesktop
    ? [{ moduleId: "@tanstack/react-query", libraryId: "tanstack-query" }] : []);

  const code = await readFile(new URL(cell.artifact.file, manifestUrl), "utf8");
  const cellElement = runInNewContext(`${code}\nApp(props);`, {
    React,
    useDataSource() {
      throw new Error("This example has no data source binding.");
    },
    props: {
      caseId,
      onReturn: value => returned.push({ pageName, caseId: value }),
    },
    ...(isDesktop ? { TanStackQuery } : {}),
  });
  const markup = renderToStaticMarkup(React.createElement("main", { "data-master": "FlowMaster" }, cellElement));
  assert(markup.includes('data-master="FlowMaster"'));
  assert(markup.includes(`data-fgc-build="${cell.artifact.runtimeBuildId}"`));
  assert(markup.includes(`Return ${caseId}`));
  assert.equal(markup.includes("data-case-key"), isDesktop);
  assert(clickAction(cellElement));
  console.log(`FlowMaster -> ${pageName} -> B4 (${caseId}) -> FlowMaster`);
}
assert.deepEqual(returned, ["FlowDesktop", "FlowMobile"].map(pageName => ({ pageName, caseId })));
console.log("Local generated-artifact exercise passed for both routes.");
