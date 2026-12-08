import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const manifestUrl = process.argv[2]
  ? pathToFileURL(process.argv[2])
  : new URL("./.fgc/build/manifest.json", import.meta.url);
const { cells } = JSON.parse(await readFile(manifestUrl, "utf8"));
assert.equal(cells.length, 1);
const [cell] = cells;
assert.equal(cell.status, "compiled");
assert.equal(cell.target.pageName, "VisitDetailMobile");
assert.equal(cell.target.cell, "B4");
assert.deepEqual(cell.artifact.frontendLibraries, []);
assert.deepEqual(cell.delivery.extensionModules, []);
const { properties, eventHandlers } = cell.bindings.content;
assert.deepEqual(properties.map(({ propertyName, propertyValue }) => [propertyName, propertyValue]), [
  ["recordId", "=A2"],
  ["recordSnapshot", "=A3"],
]);
assert.deepEqual(eventHandlers, [{ eventName: "onReturn", eventArgs: [{ name: "recordId" }] }]);

const VisitRecords = [
  { recordId: "VISIT-001", summary: "完成入户登记" },
  { recordId: "VISIT-002", summary: "设备调试完成" },
];

// The host applies the same predicate as its page query, then limits the result.
function querySnapshot(table, selectedId) {
  const [row] = table.filter(record => record.recordId === selectedId).slice(0, 1);
  return JSON.stringify({ recordId: selectedId, summary: row?.summary ?? null });
}

const code = await readFile(new URL(cell.artifact.file, manifestUrl), "utf8");
const returned = [];
const app = runInNewContext(`${code}\nApp;`, {
  React,
  props: {},
  useDataSource() {
    assert.fail("The page owns this example's record query.");
  },
});

function render(recordId, recordSnapshot) {
  const tree = app({
    recordId,
    recordSnapshot,
    onReturn: id => returned.push(id),
  });
  return { tree, markup: renderToStaticMarkup(tree) };
}

function buttonIn(node) {
  if (!React.isValidElement(node)) return undefined;
  if (node.type === "button") return node;
  if (typeof node.type === "function") return buttonIn(node.type(node.props));
  for (const child of React.Children.toArray(node.props.children)) {
    const button = buttonIn(child);
    if (button) return button;
  }
}

const [first, second] = VisitRecords;
const secondSnapshot = querySnapshot(VisitRecords, second.recordId);
const secondVisit = render(second.recordId, secondSnapshot);
assert(secondVisit.markup.includes(second.summary));
assert(!secondVisit.markup.includes(first.summary));
buttonIn(secondVisit.tree).props.onClick();
assert.equal(returned.at(-1), second.recordId);
console.log("shows the second record from the same VisitRecords table and returns its id");

const waiting = render(first.recordId, secondSnapshot);
assert(waiting.markup.includes("等待走访记录"));
assert(!waiting.markup.includes(second.summary));
for (const table of [VisitRecords, [...VisitRecords].reverse()]) {
  const switched = render(first.recordId, querySnapshot(table, first.recordId));
  assert(switched.markup.includes(first.summary));
  assert(!switched.markup.includes(second.summary));
  buttonIn(switched.tree).props.onClick();
}
assert.deepEqual(returned.slice(1), [first.recordId, first.recordId]);
console.log("switches on the same compiled entry and keeps selection independent of row order");

const missingId = "VISIT-404";
const missing = render(missingId, querySnapshot(VisitRecords, missingId));
assert(missing.markup.includes("未找到走访记录"));
assert(!missing.markup.includes("等待走访记录"));
assert(VisitRecords.every(row => !missing.markup.includes(row.summary)));
buttonIn(missing.tree).props.onClick();
assert.equal(returned.at(-1), missingId);
console.log("shows a missing record without substituting another row and returns the requested id");
