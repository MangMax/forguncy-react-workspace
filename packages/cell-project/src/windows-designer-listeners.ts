import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";

export interface DesignerProcessSnapshot {
  readonly pid: number;
  readonly windowTitle: string | null;
  readonly windowHandle: string | null;
}

export interface TcpListener {
  readonly pid: number;
  readonly address: string;
  readonly port: number;
}

export type DesignerListenerInventory =
  | { readonly state: "observed"; readonly processes: readonly DesignerProcessSnapshot[]; readonly listeners: readonly TcpListener[] }
  | { readonly state: "unobservable"; readonly detail: string };

const exec = promisify(execFile);
const SNAPSHOT_TIMEOUT_MS = 2_500;
const PROCESS_SCRIPT = [
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "$rows = @(Get-Process -Name Forguncy -ErrorAction SilentlyContinue | ForEach-Object {",
  "  [pscustomobject]@{ pid = $_.Id; windowTitle = $_.MainWindowTitle; windowHandle = [string]($_.MainWindowHandle.ToInt64()) }",
  "})",
  "ConvertTo-Json -InputObject $rows -Compress",
].join("\n");

/** netstat -a includes TCP listeners, whose foreign address is the zero endpoint. */
export function readNetstatListeners(stdout: string): TcpListener[] {
  const rows: TcpListener[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    // Avoid the localized state column. With -a (without -q), TCP rows with a
    // zero foreign endpoint are listening sockets, not inactive bound sockets.
    const row = /^\s*TCP\s+(\S+)\s+(?:0\.0\.0\.0:0|\[::\]:0)\s+.+?\s+(\d+)\s*$/i.exec(line);
    if (row === null) continue;
    const local = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(row[1]!);
    if (local === null) continue;
    const address = local[1] ?? local[2]!;
    const port = Number(local[3]);
    const pid = Number(row[2]);
    if (isIP(address) !== 0 && port > 0 && port <= 65_535 && Number.isSafeInteger(pid) && pid > 0) {
      rows.push({ pid, address, port });
    }
  }
  return rows;
}

export async function readWindowsDesignerListeners(): Promise<DesignerListenerInventory> {
  if (process.platform !== "win32") {
    return { state: "unobservable", detail: "Automatic designer discovery is available on Windows. Supply --endpoint to check an explicit endpoint." };
  }
  const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const options = { windowsHide: true, timeout: SNAPSHOT_TIMEOUT_MS, maxBuffer: 1024 * 1024 };
  try {
    const [processes, connections] = await Promise.all([
      exec(join(system, "WindowsPowerShell", "v1.0", "powershell.exe"), [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", PROCESS_SCRIPT,
      ], options),
      exec(join(system, "netstat.exe"), ["-ano"], options),
    ]);
    const rows: unknown = JSON.parse(processes.stdout);
    if (!Array.isArray(rows) || rows.some(row => !Number.isSafeInteger(row?.pid) || row.pid <= 0)) {
      return { state: "unobservable", detail: "Windows did not return a readable process inventory." };
    }
    return {
      state: "observed",
      processes: rows.map(row => ({
        pid: row.pid,
        windowTitle: typeof row.windowTitle === "string" && row.windowTitle !== "" ? row.windowTitle : null,
        windowHandle: typeof row.windowHandle === "string" && /^[1-9]\d*$/.test(row.windowHandle) ? row.windowHandle : null,
      })).sort((a, b) => a.pid - b.pid),
      listeners: readNetstatListeners(connections.stdout),
    };
  } catch {
    return { state: "unobservable", detail: "The Windows process or TCP listener snapshot failed or timed out." };
  }
}
