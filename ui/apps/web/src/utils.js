import { FaultType, ProcessState, ProxyProtocol, SandboxLifecycleState } from "@aegis/core";

export function formatBytes(bytesLike) {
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

export function formatDurationNs(nsLike) {
  const ns = Number(nsLike ?? 0);
  if (!Number.isFinite(ns) || ns <= 0) return "0 ms";
  if (ns < 1_000) return `${Math.round(ns)} ns`;
  if (ns < 1_000_000) return `${(ns / 1_000).toFixed(1)} µs`;
  if (ns < 1_000_000_000) return `${(ns / 1_000_000).toFixed(2)} ms`;
  return `${(ns / 1_000_000_000).toFixed(2)} s`;
}

export function formatUptime(secsLike) {
  const secs = Math.max(0, Math.floor(Number(secsLike ?? 0)));
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s}s`;
}

export function formatRemainingTtl(msLike) {
  const totalSecs = Math.max(0, Math.ceil(Number(msLike ?? 0) / 1000));
  if (totalSecs < 60) return `${totalSecs}s`;
  const m = Math.floor(totalSecs / 60);
  const s = totalSecs % 60;
  return `${m}m ${s}s`;
}

export function p95LatencyNs(flows, routeId) {
  const samples = flows
    .filter((f) => f.routeId === routeId)
    .map((f) => Number(f.latencyNs ?? 0))
    .filter((v) => Number.isFinite(v) && v >= 0);
  if (samples.length === 0) return 0;
  samples.sort((a, b) => a - b);
  const idx = Math.min(samples.length - 1, Math.floor(0.95 * (samples.length - 1)));
  return samples[idx];
}

export function computeRouteRps(flows, routeId, windowSecs = 10) {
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

export function faultBadgeText(fault, dropped, httpStatus) {
  if (dropped || fault === FaultType.FAULT_TYPE_PACKET_DROP) {
    return { label: "TCP RST / DROP", tone: "danger" };
  }
  switch (fault) {
    case FaultType.FAULT_TYPE_LATENCY:
      return { label: "LATENCY", tone: "warn" };
    case FaultType.FAULT_TYPE_HTTP_ABORT:
      return { label: `HTTP ${httpStatus || 503}`, tone: "danger" };
    case FaultType.FAULT_TYPE_BANDWIDTH_THROTTLE:
      return { label: "THROTTLE", tone: "warn" };
    default:
      return { label: "OK", tone: "ok" };
  }
}

export function protocolText(proto) {
  switch (proto) {
    case ProxyProtocol.PROXY_PROTOCOL_TCP:
      return "L4 TCP";
    case ProxyProtocol.PROXY_PROTOCOL_HTTP:
      return "L7 HTTP";
    default:
      return "UNSPEC";
  }
}

export function processStateText(state) {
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

export function processStateMeta(state) {
  switch (state) {
    case ProcessState.PROCESS_STATE_RUNNING:
      return { code: "R", label: "Running", tone: "ok" };
    case ProcessState.PROCESS_STATE_SLEEPING:
      return { code: "S", label: "Sleeping", tone: "info" };
    case ProcessState.PROCESS_STATE_DISK_SLEEP:
      return { code: "D", label: "Disk I/O", tone: "warn" };
    case ProcessState.PROCESS_STATE_ZOMBIE:
      return { code: "Z", label: "Zombie", tone: "danger" };
    case ProcessState.PROCESS_STATE_STOPPED:
      return { code: "T", label: "Stopped", tone: "muted" };
    case ProcessState.PROCESS_STATE_IDLE:
      return { code: "I", label: "Idle", tone: "muted" };
    default:
      return { code: "?", label: "Unknown", tone: "muted" };
  }
}

export function sandboxStateMeta(state) {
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

export function validateHostPort(field, addr) {
  const raw = String(addr ?? "");
  const trimmed = raw.trim();
  if (!trimmed) return `${field} is required (e.g. 127.0.0.1:8088).`;
  if (raw !== trimmed || /[\s/]/.test(raw)) {
    return `${field} "${raw}" cannot contain spaces or slashes.`;
  }
  const idx = raw.lastIndexOf(":");
  if (idx < 0) {
    return `${field} "${raw}" must be in host:port format.`;
  }
  const portStr = raw.slice(idx + 1);
  const port = Number(portStr);
  if (!/^\d+$/.test(portStr) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return `${field} port must be between 1 and 65535.`;
  }
  return null;
}

export function validateChaosInputs({
  latencyProb,
  delayMs,
  jitterMs,
  dropProb,
  httpProb,
  httpStatus,
  throttleBps,
}) {
  const checkProb = (name, val) => {
    if (!Number.isFinite(val) || val < 0 || val > 1) {
      return `${name} probability must be a number between 0 and 1.`;
    }
    return null;
  };
  let err = checkProb("Latency", latencyProb);
  if (err) return err;
  if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 60_000) {
    return "Latency delay must be between 0 and 60000 ms.";
  }
  if (!Number.isFinite(jitterMs) || jitterMs < 0 || jitterMs > 60_000) {
    return "Latency jitter must be between 0 and 60000 ms.";
  }
  err = checkProb("Drop", dropProb);
  if (err) return err;
  err = checkProb("HTTP abort", httpProb);
  if (err) return err;
  if (httpProb > 0 && (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599)) {
    return "HTTP abort status code must be an integer between 100 and 599.";
  }
  if (!Number.isFinite(throttleBps) || throttleBps < 0) {
    return "Throttle bandwidth must be 0 or a positive number of bytes/sec.";
  }
  return null;
}
