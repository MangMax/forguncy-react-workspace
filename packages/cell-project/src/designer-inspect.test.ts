import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { inspectDesigner } from "./designer-inspect.ts";
import { readNetstatListeners } from "./windows-designer-listeners.ts";
import type { DesignerListenerInventory, DesignerProcessSnapshot, TcpListener } from "./windows-designer-listeners.ts";

const run = promisify(execFile);
const bin = process.env.FGC_DESIGNER_TEST_CLI ?? fileURLToPath(new URL("./cli.ts", import.meta.url));
const business = "C:\\Business\\Workspace.fgcc";
const testProject = "C:\\Test\\Workspace.fgcc";

interface RequestLog {
  readonly path: string;
  readonly verb: string;
  readonly method?: string;
  readonly params?: {
    readonly name?: string;
    readonly arguments?: { readonly code?: string; readonly permissionMode?: string };
  };
  readonly session?: string;
  readonly protocol?: string;
}

async function endpoint(options: { path?: string; dirty?: boolean; tools?: string[]; sse?: boolean; healthOnly?: boolean; hang?: boolean }) {
  const requests: RequestLog[] = [];
  async function respond(req: IncomingMessage, res: ServerResponse) {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const message = body.length === 0 ? {} : JSON.parse(Buffer.concat(body).toString("utf8"));
    requests.push({
      path: req.url!, verb: req.method!, method: message.method, params: message.params,
      session: req.headers["mcp-session-id"] as string | undefined,
      protocol: req.headers["mcp-protocol-version"] as string | undefined,
    });
    if (options.hang) return;
    if (options.healthOnly) {
      res.writeHead(req.method === "GET" && req.url === "/health" ? 200 : 404).end();
      return;
    }
    const answer = (result: unknown) => {
      const envelope = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
      if (options.sse) res.setHeader("Content-Type", "text/event-stream").end(`event: message\ndata: ${envelope}\n\n`);
      else res.setHeader("Content-Type", "application/json").end(envelope);
    };
    switch (message.method) {
      case "initialize":
        res.setHeader("Mcp-Session-Id", "fixture-session");
        return answer({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Forguncy", version: "12.0.102.0" } });
      case "notifications/initialized":
        res.writeHead(202).end();
        return;
      case "tools/list":
        return answer({ tools: (options.tools ?? ["execute_code"]).map(name => ({ name, inputSchema: { type: "object" } })) });
      case "tools/call":
        return answer({ content: [{ type: "text", text: JSON.stringify({
          status: "success",
          result: { containsUnsavedChanges: options.dirty ?? false, currentFilePath: options.path ?? "" },
        }) }] });
      default:
        res.writeHead(405).end();
    }
  }
  const server = createServer((req, res) => {
    void respond(req, res).catch(() => res.writeHead(500).end());
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Fixture HTTP listener could not be opened.");
  return {
    port: address.port,
    url: new URL(`http://127.0.0.1:${address.port}/mcp`),
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

function inventory(listeners: readonly TcpListener[], pids: readonly number[]) {
  const processes: DesignerProcessSnapshot[] = pids.map(pid => ({ pid, windowTitle: "Workspace - 活字格", windowHandle: String(pid + 50) }));
  return async (): Promise<DesignerListenerInventory> => ({ state: "observed", processes, listeners });
}

it("lists a dirty business MCP, a health-only listener and a window without listeners, without picking the wrong project", async () => {
  const mcp = await endpoint({ path: business, dirty: true, sse: true });
  const health = await endpoint({ healthOnly: true });
  const unrelated = await endpoint({ path: testProject });
  try {
    const readInventory = inventory([
      { address: "127.0.0.1", port: mcp.port, pid: 1 },
      { address: "::1", port: mcp.port, pid: 1 },
      { address: "127.0.0.1", port: health.port, pid: 2 },
      { address: "127.0.0.1", port: unrelated.port, pid: 99 },
    ], [1, 2, 3]);
    const report = await inspectDesigner({ expectedProject: testProject, readInventory, timeoutMs: 2_000 });
    expect(report.selection).toMatchObject({ state: "project-mismatch", endpoint: null });
    expect(report.inventory.processes.find(process => process.pid === 3)?.listeners).toEqual([]);
    expect(report.candidates).toHaveLength(2);
    expect(report.candidates.find(row => row.endpoint === mcp.url.href)).toMatchObject({
      state: "project-read", match: "mismatch", executeCode: "listed", owner: { pid: 1, windowHandle: "51" },
      mcp: { protocolVersion: "2025-06-18", serverName: "Forguncy" },
      project: { currentFilePath: business, containsUnsavedChanges: true },
    });
    expect(report.candidates.find(row => row.endpoint === health.url.href)).toMatchObject({
      state: "http-without-mcp", initializeHttpStatus: 404, healthHttpStatus: 200, project: null, owner: { pid: 2 },
    });
    expect(mcp.requests.map(req => req.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
    expect(mcp.requests.slice(1).every(req => req.session === "fixture-session" && req.protocol === "2025-06-18")).toBe(true);
    expect(mcp.requests.at(-1)?.params).toEqual({
      name: "execute_code",
      arguments: expect.objectContaining({
        permissionMode: "readAuto",
        code: 'const request = {};\nreturn await api.app.getProjectSaveStatus(request);',
      }),
    });
    expect(health.requests.map(req => `${req.verb} ${req.path}`)).toEqual(["POST /mcp", "GET /health"]);
    expect(unrelated.requests).toEqual([]);
  } finally {
    await Promise.all([mcp.close(), health.close(), unrelated.close()]);
  }
});

it("compares full paths for equally titled windows and refuses two matching endpoints", async () => {
  const first = await endpoint({ path: business });
  const second = await endpoint({ path: testProject });
  const third = await endpoint({ path: testProject });
  const listener = (port: number, pid: number) => ({ address: "127.0.0.1", port, pid });
  try {
    const readInventory = inventory([listener(first.port, 1), listener(second.port, 2)], [1, 2]);
    const matched = await inspectDesigner({ expectedProject: "c:/test/workspace.fgcc", readInventory, timeoutMs: 2_000 });
    expect(matched.selection).toMatchObject({ state: "matched", endpoint: second.url.href });
    const duplicates = inventory([listener(second.port, 2), listener(third.port, 3)], [2, 3]);
    const ambiguous = await inspectDesigner({ expectedProject: testProject, readInventory: duplicates, timeoutMs: 2_000 });
    expect(ambiguous.selection).toMatchObject({ state: "ambiguous", endpoint: null });
  } finally {
    await Promise.all([first.close(), second.close(), third.close()]);
  }
});

it("keeps an empty project and a missing read tool unconfirmed after successful handshakes", async () => {
  const noProject = await endpoint({ dirty: true });
  const noTool = await endpoint({ path: testProject, tools: ["get_project_structure"] });
  try {
    const options = { expectedProject: testProject, readInventory: inventory([], []), timeoutMs: 2_000 };
    const first = await inspectDesigner({ ...options, endpoint: noProject.url });
    expect(first.selection.state).toBe("unconfirmed");
    expect(first.candidates[0]).toMatchObject({
      state: "project-unconfirmed", executeCode: "listed", project: { containsUnsavedChanges: true },
    });
    const second = await inspectDesigner({ ...options, endpoint: noTool.url });
    expect(second.candidates[0]).toMatchObject({ state: "project-unconfirmed", executeCode: "missing", project: null });
    expect(noTool.requests.some(req => req.method === "tools/call")).toBe(false);
  } finally {
    await Promise.all([noProject.close(), noTool.close()]);
  }
});

it("returns no-listener without network candidates and stops a hanging endpoint at its deadline", async () => {
  const noListener = await inspectDesigner({ expectedProject: testProject, readInventory: inventory([], [1]), timeoutMs: 500 });
  expect(noListener.selection.state).toBe("no-listener");
  expect(noListener.candidates).toEqual([]);
  const hanging = await endpoint({ hang: true });
  try {
    const timed = await inspectDesigner({ endpoint: hanging.url, readInventory: inventory([], []), timeoutMs: 100 });
    expect(timed.candidates[0]?.state).toBe("timed-out");
    expect(timed.elapsedMs).toBeLessThan(1_500);
    expect(hanging.requests.map(req => req.method)).toEqual(["initialize"]);
  } finally {
    await hanging.close();
  }
});

it("uses TCP listener rows only, across address families and localized state labels", () => {
  expect(readNetstatListeners([
    "  TCP     127.0.0.1:8123    0.0.0.0:0     LISTENING     41",
    "  TCP      [::1]:9824       [::]:0        ABHÖREN       42",
    "  TCP      [::1]:9824       [::1]:60000   ESTABLISHED   42",
    "  UDP      127.0.0.1:8123    *:*                       43",
  ].join("\r\n"))).toEqual([
    { pid: 41, address: "127.0.0.1", port: 8123 },
    { pid: 42, address: "::1", port: 9824 },
  ]);
});

it("runs the CLI from an empty directory with only a supplied endpoint and project path", async () => {
  const mcp = await endpoint({ path: testProject });
  const cwd = await mkdtemp(join(tmpdir(), "fgc-designer-empty-"));
  try {
    const args = [bin, "designer", "inspect", "--endpoint", mcp.url.href, "--expected-project", testProject];
    const { stdout } = await run(process.execPath, [...args, "--json"], { cwd });
    expect(JSON.parse(stdout)).toMatchObject({ selection: { state: "matched", endpoint: mcp.url.href } });
    const prose = await run(process.execPath, args, { cwd });
    expect(prose.stdout).toContain("Designer target: matched");
    expect(await readdir(cwd)).toEqual([]);
  } finally {
    await mcp.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 25_000);
