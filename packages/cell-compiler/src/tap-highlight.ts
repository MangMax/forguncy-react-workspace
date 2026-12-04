// Default Cell UI behavior (#234), within the artifact boundary specified by #6.
import { REACTCELLTYPE_CREATE_CONTENT_CONTRACT } from "@forguncy-react-workspace/core";

/** Set the touch default on measured ReactCellType roots and their native controls. */
export function renderCellTapHighlight(): string {
  const { containerIdPattern, reactContainerExpandoPrefix } = REACTCELLTYPE_CREATE_CONTENT_CONTRACT;
  return `(function () {
  if (typeof document === "undefined" || !document.documentElement || !document.head) return;
  var marker = "data-fgc-cell-tap-highlight";
  var root = ":where([" + marker + "])";
  var reset = "{-webkit-tap-highlight-color:transparent}";
  // Forguncy declares this property directly on native controls, overriding inheritance.
  var css = root + ",[" + marker + "] :where(input,a,button,select)" + reset;
  var defaults = document.querySelector("style[" + marker + "]");
  if (defaults) {
    if (defaults.textContent === root + reset) defaults.textContent = css;
    return;
  }
  defaults = document.createElement("style");
  defaults.setAttribute(marker, "");
  defaults.textContent = css;
  document.head.appendChild(defaults);

  var rootId = new RegExp(${JSON.stringify(containerIdPattern)});
  var reactPrefix = ${JSON.stringify(reactContainerExpandoPrefix)};
  var candidateSelector = "div[id^=r]";
  function markRoot(element) {
    if (rootId.test(element.id) && Object.keys(element).some(function (key) {
      return key.indexOf(reactPrefix) === 0;
    })) element.setAttribute(marker, "");
  }
  function markDescendants(element) {
    Array.prototype.forEach.call(element.querySelectorAll(candidateSelector), markRoot);
  }
  markDescendants(document);
  if (typeof MutationObserver === "function") {
    new MutationObserver(function (mutations) {
      mutations.forEach(function (mutation) {
        mutation.addedNodes.forEach(function (node) {
          if (node.nodeType !== 1) return;
          if (node.matches(candidateSelector)) markRoot(node);
          if (node.childElementCount) markDescendants(node);
        });
      });
    }).observe(document.documentElement, { childList: true, subtree: true });
  }
})();\n`;
}
