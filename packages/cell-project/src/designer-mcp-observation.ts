import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { DESIGNER_EXECUTE_TOOL, readDesignerProjectSaveStatus } from "@forguncy-react-workspace/mcp-sync";
import type { ProjectSaveStatus } from "@forguncy-react-workspace/mcp-sync";

export type EndpointProbeState =
  | "project-read"
  | "project-unconfirmed"
  | "other-mcp-server"
  | "http-without-mcp"
  | "mcp-unconfirmed"
  | "unreachable"
  | "timed-out";

export interface EndpointObservation {
  readonly state: EndpointProbeState;
  readonly initializeHttpStatus: number | null;
  readonly healthHttpStatus: number | null;
  readonly mcp: {
    readonly serverName: string;
    readonly serverVersion: string;
    readonly protocolVersion: string | null;
  } | null;
  readonly executeCode: "listed" | "missing" | "unconfirmed";
  readonly project: ProjectSaveStatus | null;
  readonly detail: string | null;
}

/** One bounded MCP session. This module can only call the fixed read-only save-status operation. */
export async function observeDesignerEndpoint(url: URL, timeoutMs: number): Promise<EndpointObservation> {
  const signal = AbortSignal.timeout(timeoutMs);
  let initializeHttpStatus: number | null = null;
  let responseType: string | null = null;
  let executeCode: EndpointObservation["executeCode"] = "unconfirmed";
  const client = new Client({ name: "fgc-cell-designer-inspect", version: "1" });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { redirect: "manual" },
    fetch: async (input, init) => {
      // The requests' own responses carry everything this command reads. Decline the
      // SDK's optional background event stream so a probe cannot subscribe or reconnect.
      if (init?.method === "GET") return new Response(null, { status: 405 });
      const response = await fetch(input, {
        ...init,
        redirect: "manual",
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      });
      if (initializeHttpStatus === null) {
        initializeHttpStatus = response.status;
        responseType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? null;
      }
      return response;
    },
  });
  function result(
    state: EndpointProbeState, detail: string | null, project: ProjectSaveStatus | null = null, healthHttpStatus: number | null = null,
  ): EndpointObservation {
    const server = client.getServerVersion();
    return {
      state,
      initializeHttpStatus,
      healthHttpStatus,
      mcp: server === undefined ? null : {
        serverName: server.name,
        serverVersion: server.version,
        protocolVersion: transport.protocolVersion ?? null,
      },
      executeCode,
      project,
      detail,
    };
  }

  try {
    await client.connect(transport, { signal, timeout: timeoutMs });
    const server = client.getServerVersion();
    if (server?.name.toLowerCase() !== "forguncy") {
      return result("other-mcp-server", "The MCP server did not identify itself as Forguncy.");
    }
    if (client.getServerCapabilities()?.tools === undefined) {
      executeCode = "missing";
      return result("project-unconfirmed", "The Forguncy MCP server did not advertise tools.");
    }
    let cursor: string | undefined;
    for (let page = 0; page < 2; page += 1) {
      const listing = await client.listTools(cursor === undefined ? {} : { cursor }, { signal, timeout: timeoutMs });
      if (listing.tools.some(tool => tool.name === DESIGNER_EXECUTE_TOOL)) {
        executeCode = "listed";
        break;
      }
      cursor = listing.nextCursor;
      if (cursor === undefined) {
        executeCode = "missing";
        break;
      }
    }
    if (executeCode !== "listed") {
      return result("project-unconfirmed", executeCode === "missing"
        ? "The tools list did not include execute_code."
        : "The bounded tools listing did not reach execute_code.");
    }
    const project = await readDesignerProjectSaveStatus(
      (name, args) => client.callTool({ name, arguments: args }, { signal, timeout: timeoutMs }),
      {},
    );
    return project.currentFilePath === undefined
      ? result("project-unconfirmed", "The project-status call returned no active project path.", project)
      : result("project-read", null, project);
  } catch {
    // Raw server errors may carry arbitrary response text. Report the failed stage
    // and HTTP status without copying that text or MCP session metadata.
    if (client.getServerVersion() !== undefined) {
      const operation = executeCode === "listed" ? "getProjectSaveStatus" : "MCP tool discovery";
      return result("project-unconfirmed", `${operation} did not return usable evidence${signal.aborted ? " before the deadline" : ""}.`);
    }
    if (signal.aborted) return result("timed-out", "The MCP handshake did not complete before the deadline.");
    const status = initializeHttpStatus as number | null;
    if (status === null) return result("unreachable", "The endpoint did not return an HTTP response.");
    const nonMcp = [404, 405, 501].includes(status) ||
      (status >= 200 && status < 300 && responseType !== "application/json" && responseType !== "text/event-stream");
    if (!nonMcp) return result("mcp-unconfirmed", "HTTP answered, but the MCP handshake could not be confirmed.");
    let healthHttpStatus: number | null = null;
    try {
      const health = await fetch(new URL("/health", url), { signal, redirect: "manual" });
      healthHttpStatus = health.status;
      void health.body?.cancel().catch(() => undefined);
    } catch { /* A health response is optional evidence. */ }
    return result("http-without-mcp", "HTTP answered without an MCP handshake at the requested path.", null, healthHttpStatus);
  } finally {
    await client.close();
  }
}
