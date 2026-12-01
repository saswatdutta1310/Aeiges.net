import {
  FaultType,
  ProcessState,
  ProxyFlowEvent,
  ProxyProtocol,
  SandboxLifecycleState,
} from "@aegis/core";

export function formatBytes(bytesLike: string | number | undefined): string {
  const bytes = Number(bytesLike ?? 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return idx === 0 ? `${Math.round(val)} B` : `${val.toFixed(1)} ${units[idx]}`;
}

export function formatDurationNs(nsLike: string | number | undefined): string {
  const ns = Number(nsLike ?? 0);
  if (!Number.isFinite(ns) || ns <= 0) return "0 ms";
  if (ns < 1_000) return `${Math.round(ns)} ns`;
  if (ns < 1_000_000) return `${(ns / 1_000).toFixed(1)} µs`;
  if (ns < 1_000_000_000) return `${(ns / 1_000_000).toFixed(2)} ms`;
  return `${(ns / 1_000_000_000).toFixed(2)} s`;
}

export function formatUptime(secsLike: string | number | undefined): string {
  const secs = Math.max(0, Math.floor(Number(secsLike ?? 0)));
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s}s`;
}

export function p95LatencyNs(flows: ProxyFlowEvent[], routeId: string): number {
  const samples = flows
    .filter((f) => f.routeId === routeId)
    .map((f) => Number(f.latencyNs ?? 0))
    .filter((v) => Number.isFinite(v) && v >= 0);
  if (samples.length === 0) return 0;
  samples.sort((a, b) => a - b);
  const idx = Math.min(samples.length - 1, Math.floor(0.95 * (samples.length - 1)));
  return samples[idx]!;
}

export function computeRouteRps(flows: ProxyFlowEvent[], routeId: string, windowSecs = 10): number {
  const routeFlows = flows.filter((f) => f.routeId === routeId);
  if (routeFlows.length === 0) return 0;
  let newestNs = 0;
  for (const f of routeFlows) {
    const ts = Number(f.timestampNs ?? 0);
    if (ts > newestNs) newestNs = ts;
  }
  if (newestNs === 0) return routeFlows.length / windowSecs;
  const cutoffNs = newestNs - windowSecs * 1e9;
  let count = 0;
  for (const f of routeFlows) {
    if (Number(f.timestampNs ?? 0) >= cutoffNs) count++;
  }
  return count / windowSecs;
}

export function faultBadgeText(fault: FaultType, dropped: boolean, httpStatus: number): {
  label: string;
  tone: "ok" | "warn" | "danger" | "purple";
} {
  if (dropped || fault === FaultType.FAULT_TYPE_PACKET_DROP) {
    return { label: "TCP RST / DROP", tone: "danger" };
  }
  switch (fault) {
    case FaultType.FAULT_TYPE_LATENCY:
      return { label: "LATENCY", tone: "warn" };
    case FaultType.FAULT_TYPE_HTTP_ABORT:
      return { label: `HTTP ${httpStatus || 503}`, tone: "danger" };
    case FaultType.FAULT_TYPE_BANDWIDTH_THROTTLE:
      return { label: "THROTTLE", tone: "purple" };
    default:
      return { label: "OK", tone: "ok" };
  }
}

export function protocolText(proto: ProxyProtocol): string {
  switch (proto) {
    case ProxyProtocol.PROXY_PROTOCOL_TCP:
      return "L4 TCP";
    case ProxyProtocol.PROXY_PROTOCOL_HTTP:
      return "L7 HTTP";
    default:
      return "UNSPEC";
  }
}

export function processStateText(state: ProcessState): string {
  switch (state) {
    case ProcessState.PROCESS_STATE_RUNNING:
      return "R";
    case ProcessState.PROCESS_STATE_SLEEPING:
      return "S";
    case ProcessState.PROCESS_STATE_DISK_SLEEP:
      return "D";
    case ProcessState.PROCESS_STATE_ZOMBIE:
      return "Z";
    case ProcessState.PROCESS_STATE_STOPPED:
      return "T";
    case ProcessState.PROCESS_STATE_IDLE:
      return "I";
    default:
      return "?";
  }
}

export function sandboxStateMeta(state: SandboxLifecycleState): { label: string; tone: string } {
  switch (state) {
    case SandboxLifecycleState.SANDBOX_LIFECYCLE_RUNNING:
      return { label: "RUNNING", tone: "ok" };
    case SandboxLifecycleState.SANDBOX_LIFECYCLE_PENDING:
      return { label: "PENDING", tone: "warn" };
    case SandboxLifecycleState.SANDBOX_LIFECYCLE_STOPPED:
      return { label: "STOPPED", tone: "muted" };
    case SandboxLifecycleState.SANDBOX_LIFECYCLE_EXITED:
      return { label: "EXITED", tone: "info" };
    case SandboxLifecycleState.SANDBOX_LIFECYCLE_FAILED:
      return { label: "FAILED", tone: "danger" };
    default:
      return { label: "UNKNOWN", tone: "muted" };
  }
}
