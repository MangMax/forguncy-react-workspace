import { defineForguncyConfig } from "@forguncy-react-workspace/core";

export default defineForguncyConfig({
  cells: {
    visitSummary: {
      entry: "./App.tsx",
      target: { pageName: "VisitDetailMobile", cell: "B4" },
      bindings: {
        properties: [
          { propertyName: "recordId", propertyValue: "=A2", exampleValue: "VISIT-002" },
          {
            propertyName: "recordSnapshot",
            propertyValue: "=A3",
            exampleValue: '{"recordId":"VISIT-002","summary":"设备调试完成"}',
          },
        ],
        eventHandlers: [{ eventName: "onReturn", eventArgs: [{ name: "recordId" }] }],
      },
    },
  },
});
