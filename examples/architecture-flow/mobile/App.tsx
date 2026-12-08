import { runtimeFacade } from "@forguncy-react-workspace/runtime";
import { CaseAction } from "../shared/CaseAction.tsx";

export function App() {
  const host = runtimeFacade<never, "caseId", "onReturn">();
  const caseId = host.cellProperty<string>("caseId");
  return <CaseAction caseId={caseId} onReturn={id => host.fireEvent("onReturn", id)} />;
}
