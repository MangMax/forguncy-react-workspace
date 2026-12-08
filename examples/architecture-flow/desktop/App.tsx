import { runtimeFacade } from "@forguncy-react-workspace/runtime";
import { hashKey } from "@tanstack/react-query";
import { CaseAction } from "../shared/CaseAction.tsx";

export function App() {
  const host = runtimeFacade<never, "caseId", "onReturn">();
  const caseId = host.cellProperty<string>("caseId");
  return (
    <section aria-label="Desktop case" data-case-key={hashKey(["case", caseId])}>
      <CaseAction caseId={caseId} onReturn={id => host.fireEvent("onReturn", id)} />
    </section>
  );
}
