import { posix, win32 } from "node:path";

/** The path belongs to the designer machine, which may run a different OS than the caller. */
export function designerPathIdentity(path: string): string | null {
  if (/^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(path)) return win32.normalize(path).toLowerCase();
  return posix.isAbsolute(path) ? posix.normalize(path) : null;
}

export function sameDesignerProject(expected: string, actual: string | null): boolean {
  const identity = designerPathIdentity(expected);
  return identity !== null && actual !== null && identity === designerPathIdentity(actual);
}
