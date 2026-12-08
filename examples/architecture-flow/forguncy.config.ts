import { defineForguncyConfig } from "@forguncy-react-workspace/core";

const bindings = {
  properties: [{ propertyName: "caseId", propertyValue: "=A2", exampleValue: "CASE-24" }],
  eventHandlers: [{ eventName: "onReturn", eventArgs: [{ name: "caseId" }] }],
};

export default defineForguncyConfig({
  runtime: {
    projectAlias: "architecture-flow",
    ...(process.env.FGC_ARCHITECTURE_DEMO_PROJECT
      ? { designerProjectPath: process.env.FGC_ARCHITECTURE_DEMO_PROJECT }
      : {}),
  },
  cells: {
    desktop: {
      entry: "./desktop/App.tsx",
      target: { pageName: "FlowDesktop", cell: "B4" },
      bindings,
      requiredFrontendLibraries: ["tanstack-query"],
    },
    mobile: {
      entry: "./mobile/App.tsx",
      target: { pageName: "FlowMobile", cell: "B4" },
      bindings,
      forbiddenSourceDirectories: ["desktop"],
      forbiddenFrontendLibraries: ["tanstack-query"],
    },
  },
});
