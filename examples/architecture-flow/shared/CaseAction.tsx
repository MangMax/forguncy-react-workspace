export function CaseAction({ caseId, onReturn }: { caseId: string; onReturn: (caseId: string) => void }) {
  return (
    <button type="button" onClick={() => onReturn(caseId)}>
      Return {caseId}
    </button>
  );
}
