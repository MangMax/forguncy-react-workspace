import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { performance } from "node:perf_hooks";
import { designerPathIdentity, sameDesignerProject } from "./designer-path.ts";
import { observeDesignerEndpoint } from "./designer-mcp-observation.ts";
import type { EndpointObservation } from "./designer-mcp-observation.ts";
import { readWindowsDesignerListeners } from "./windows-designer-listeners.ts";
import type { DesignerListenerInventory, DesignerProcessSnapshot, TcpListener } from "./windows-designer-listeners.ts";

const MAX_LISTENERS = 8;

type Match = "matches" | "mismatch" | "unconfirmed" | "unconfigured";

interface InspectedEndpoint extends EndpointObservation {
  readonly endpoint: string;
  readonly owner: (DesignerProcessSnapshot & { readonly evidence: "windows-tcp-listener" }) | null;
  readonly ownerUnobservable: string | null;
  readonly match: Match;
}

interface InspectOptions {
  readonly endpoint?: URL;
  readonly expectedProject?: string;
  readonly timeoutMs: number;
  readonly readInventory?: () => Promise<DesignerListenerInventory>;
}

function endpointHost(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

function bindAll(address: string): boolean {
  return address === "0.0.0.0" || address === "::";
}

function localAddress(host: string): boolean {
  return host === "::1" || host.startsWith("127.") ||
    Object.values(networkInterfaces()).some(rows => rows?.some(row => row.address === host));
}

function endpointFor(listener: TcpListener): URL | null {
  const bound = listener.address === "0.0.0.0" ? "127.0.0.1" : listener.address === "::" ? "::1" : listener.address;
  if (bound.includes("%")) return null; // A scoped IPv6 literal cannot be represented by fetch's URL.
  const host = isIP(bound) === 6 ? `[${bound}]` : bound;
  return new URL(`http://${host}:${listener.port}/mcp`);
}

function ownerOf(url: URL, inventory: DesignerListenerInventory): Pick<InspectedEndpoint, "owner" | "ownerUnobservable"> {
  const host = endpointHost(url);
  if (isIP(host) === 0) return { owner: null, ownerUnobservable: "Use a local IP literal or Windows discovery to associate a hostname with a listener." };
  if (inventory.state === "unobservable") return { owner: null, ownerUnobservable: inventory.detail };
  const port = url.port === "" ? url.protocol === "https:" ? 443 : 80 : Number(url.port);
  const owningPids = new Set(inventory.listeners.filter(listener =>
    listener.port === port && (listener.address === host ||
      (bindAll(listener.address) && isIP(listener.address) === isIP(host) && localAddress(host))),
  ).map(listener => listener.pid));
  const [pid] = owningPids;
  const owner = owningPids.size === 1 ? inventory.processes.find(process => process.pid === pid) : undefined;
  return owner === undefined
    ? { owner: null, ownerUnobservable: "The socket could not be associated with a single observed Forguncy process." }
    : { owner: { ...owner, evidence: "windows-tcp-listener" }, ownerUnobservable: null };
}

function reportUrl(url: URL): string {
  // An explicit URL may contain a routing query. Keep it out of reports and logs.
  return `${url.origin}${url.pathname}`;
}

function discoverUrls(listeners: readonly TcpListener[]) {
  const byProcessPort = new Map<string, URL>();
  const ports = new Set<string>();
  // A process bound to multiple addresses on one port gets one probe. Prefer
  // IPv4 loopback when observed, then IPv6 loopback, then another local address.
  const rank = (url: URL) => endpointHost(url).startsWith("127.") ? 0 : endpointHost(url) === "::1" ? 1 : 2;
  for (const listener of listeners) {
    const key = `${listener.pid}:${listener.port}`;
    ports.add(key);
    const url = endpointFor(listener);
    const previous = byProcessPort.get(key);
    if (url !== null && (previous === undefined || rank(url) < rank(previous))) byProcessPort.set(key, url);
  }
  return {
    urls: [...new Map([...byProcessPort.values()].map(url => [url.href, url])).values()]
      .sort((a, b) => a.href < b.href ? -1 : a.href > b.href ? 1 : 0),
    unaddressable: ports.size - byProcessPort.size,
  };
}

function decide(
  options: InspectOptions,
  inventory: DesignerListenerInventory,
  candidates: readonly InspectedEndpoint[],
  skipped: number,
) {
  const hold = (state: string, detail: string) => ({ state, endpoint: null, detail });
  if (options.endpoint === undefined && inventory.state === "unobservable") return hold("inventory-unobservable", inventory.detail);
  if (skipped > 0) return hold("incomplete-discovery", "Some listener addresses were outside the bounded check. Supply the authorized endpoint.");
  if (inventory.state === "observed" && candidates.length === 0) {
    return inventory.processes.length === 0
      ? hold("no-designer", "The Windows snapshot listed no Forguncy designer process. Supply an authorized endpoint if it runs elsewhere.")
      : hold("no-listener", "The observed designer processes have no TCP listener. Confirm which authorized instance should expose MCP.");
  }
  const matching = candidates.filter(candidate => candidate.match === "matches");
  const unresolved = candidates.filter(candidate =>
    ["project-unconfirmed", "mcp-unconfirmed", "timed-out", "unreachable"].includes(candidate.state),
  );
  if (matching.length > 1 || (matching.length === 1 && unresolved.length > 0)) {
    return hold("ambiguous", "Multiple destinations could be the target. Supply the intended authorized endpoint.");
  }
  const [target] = matching;
  if (target !== undefined) {
    if (options.endpoint === undefined && target.owner === null) {
      return hold("unconfirmed", "The project path matches, but the listener's owning process could not be confirmed. Supply the authorized endpoint.");
    }
    return { state: "matched", endpoint: target.endpoint, detail: target.project?.containsUnsavedChanges
      ? "The expected project was found and has unsaved changes. Resolve them with their owner before attempting a write."
      : "The expected project was identified. Recheck it at the point of an authorized write." };
  }
  if (options.expectedProject === undefined && candidates.some(candidate => candidate.state === "project-read")) {
    return hold("expected-project-required", "Supply the absolute path of the authorized target project to verify a match.");
  }
  if (unresolved.length > 0) return hold("unconfirmed", "A designer project could not be confirmed. Report the observed endpoints and ask for the authorized target.");
  if (candidates.some(candidate => candidate.match === "mismatch")) {
    return hold("project-mismatch", "The confirmed designer project paths differ from the expected project. Confirm the intended target with its owner.");
  }
  return hold("no-mcp", "The inspected endpoints did not establish a Forguncy MCP session. Supply an authorized designer MCP endpoint.");
}

export async function inspectDesigner(options: InspectOptions) {
  const started = performance.now();
  const readInventory = options.readInventory ?? readWindowsDesignerListeners;
  const explicit = options.endpoint;
  const [inventory, observedExplicit] = await Promise.all([
    explicit === undefined || isIP(endpointHost(explicit)) !== 0
      ? readInventory()
      : Promise.resolve({ state: "unobservable" as const, detail: "Local socket ownership is unavailable for a hostname endpoint." }),
    explicit === undefined ? undefined : observeDesignerEndpoint(explicit, options.timeoutMs),
  ]);
  const processes = inventory.state === "observed" ? inventory.processes.map(process => ({
    ...process, listeners: inventory.listeners.filter(listener => listener.pid === process.pid).map(({ address, port }) => ({ address, port })),
  })) : [];
  const designerListeners = inventory.state === "observed"
    ? inventory.listeners.filter(listener => processes.some(process => process.pid === listener.pid))
    : [];
  const { urls, unaddressable } = explicit === undefined
    ? discoverUrls(designerListeners)
    : { urls: [explicit], unaddressable: 0 };
  const skipped = unaddressable + Math.max(0, urls.length - MAX_LISTENERS);
  const candidates = await Promise.all(urls.slice(0, MAX_LISTENERS).map(async (url): Promise<InspectedEndpoint> => {
    const observation = observedExplicit ?? await observeDesignerEndpoint(url, options.timeoutMs);
    const actual = observation.project?.currentFilePath ?? null;
    const match = options.expectedProject === undefined ? "unconfigured"
      : actual === null || designerPathIdentity(actual) === null ? "unconfirmed"
      : sameDesignerProject(options.expectedProject, actual) ? "matches" : "mismatch";
    return { ...observation, ...ownerOf(url, inventory), endpoint: reportUrl(url), match };
  }));
  return {
    mode: explicit === undefined ? "windows-discovery" : "explicit-endpoint",
    expectedProject: options.expectedProject ?? null,
    elapsedMs: Math.round(performance.now() - started),
    endpointTimeoutMs: options.timeoutMs,
    selection: decide(options, inventory, candidates, skipped),
    inventory: { state: inventory.state, detail: inventory.state === "unobservable" ? inventory.detail : null, processes },
    skipped,
    candidates,
  };
}

export function formatDesignerInspection(report: Awaited<ReturnType<typeof inspectDesigner>>): string {
  const unobservable = "(unobservable)";
  const lines = [
    `Designer target: ${report.selection.state}. ${report.selection.detail}`,
    `Expected project: ${report.expectedProject ?? "(not supplied)"}`,
    `Selected endpoint: ${report.selection.endpoint ?? "(none)"}`,
    `Inspection: ${report.mode}, ${report.elapsedMs} ms`,
  ];
  if (report.inventory.detail !== null) lines.push(`Windows inventory: ${report.inventory.detail}`);
  for (const process of report.inventory.processes) {
    lines.push(
      `PID ${process.pid} window ${process.windowHandle ?? unobservable}: ${process.windowTitle ?? unobservable}`,
      `  TCP listeners: ${process.listeners.map(({ address, port }) => `${address} port ${port}`).join(", ") || "(none observed)"}`,
    );
  }
  if (report.skipped > 0) lines.push(`Uninspected listener addresses: ${report.skipped}`);
  for (const candidate of report.candidates) {
    lines.push(
      `${candidate.endpoint}: ${candidate.state} (${candidate.match})`,
      `  Local owner: ${candidate.owner === null ? candidate.ownerUnobservable : `PID ${candidate.owner.pid} via the Windows TCP listener`}`,
      `  HTTP initialize: ${candidate.initializeHttpStatus ?? unobservable}; /health: ${candidate.healthHttpStatus ?? "(not observed)"}`,
      `  MCP: ${candidate.mcp === null ? "(unconfirmed)" : `${candidate.mcp.serverName} ${candidate.mcp.serverVersion}, protocol ${candidate.mcp.protocolVersion ?? unobservable}`}; execute_code: ${candidate.executeCode}`,
      `  Active project: ${candidate.project?.currentFilePath ?? unobservable}; unsaved changes: ${candidate.project?.containsUnsavedChanges ?? unobservable}`,
    );
    if (candidate.detail !== null) lines.push(`  ${candidate.detail}`);
  }
  return lines.join("\n");
}
