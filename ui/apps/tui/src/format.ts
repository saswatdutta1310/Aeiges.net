import {
  FaultType,
  Float64RingBuffer,
  ProcessState,
  ProxyProtocol,
  SandboxLifecycleState,
} from "@aegis/core";

const SPARK_CHARS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];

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
  if (!Number.isFinite(ns) || ns <= 0) return "0ms";
  if (ns < 1_000) return `${Math.round(ns)}ns`;
  if (ns < 1_000_000) return `${(ns / 1_000).toFixed(1)}us`;
  if (ns < 1_000_000_000) return `${(ns / 1_000_000).toFixed(2)}ms`;
  return `${(ns / 1_000_000_000).toFixed(2)}s`;
}

export function formatUptime(secsLike: string | number | undefined): string {
  const secs = Math.max(0, Math.floor(Number(secsLike ?? 0)));
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  return `${m}m ${s}s`;
}

export function formatGaugeBar(percent: number, width = 22): string {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  const filled = Math.round((clamped / 100) * width);
  return `${"█".repeat(filled)}${"░".repeat(Math.max(0, width - filled))}`;
}

export function formatSparkline(ring: Float64RingBuffer | undefined, width = 32, maxOverride?: number): string {
  if (!ring || ring.length === 0) {
    return "·".repeat(width);
  }
  const samples = ring.toArray(width);
  const maxVal = maxOverride ?? Math.max(1, ...samples);
  const chars = samples.map((v) => {
    const ratio = Math.max(0, Math.min(1, v / maxVal));
    const idx = Math.min(SPARK_CHARS.length - 1, Math.floor(ratio * (SPARK_CHARS.length - 1)));
    return SPARK_CHARS[idx]!;
  });
  return chars.join("").padStart(width, " ");
}

export function padRight(text: string, width: number): string {
  if (text.length >= width) return text.slice(0, width);
  return text + " ".repeat(width - text.length);
}

export function padLeft(text: string, width: number): string {
  if (text.length >= width) return text.slice(0, width);
  return " ".repeat(width - text.length) + text;
}

export function processStateChar(state: ProcessState): string {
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

export function faultBadge(fault: FaultType, dropped: boolean, status: number): { label: string; color: string } {
  if (dropped || fault === FaultType.FAULT_TYPE_PACKET_DROP) {
    return { label: "DROP/RST", color: "red" };
  }
  switch (fault) {
    case FaultType.FAULT_TYPE_LATENCY:
      return { label: "LATENCY ", color: "yellow" };
    case FaultType.FAULT_TYPE_HTTP_ABORT:
      return { label: `ABORT${status || 503}`, color: "red" };
    case FaultType.FAULT_TYPE_BANDWIDTH_THROTTLE:
      return { label: "THROTTLE", color: "magenta" };
    default:
      return { label: "OK      ", color: "green" };
  }
}

export function protocolLabel(proto: ProxyProtocol): string {
  switch (proto) {
    case ProxyProtocol.PROXY_PROTOCOL_TCP:
      return "L4/TCP";
    case ProxyProtocol.PROXY_PROTOCOL_HTTP:
      return "L7/HTTP";
    default:
      return "UNKNOWN";
  }
}

export function sandboxStateInfo(state: SandboxLifecycleState): { label: string; color: string } {
  switch (state) {
    case SandboxLifecycleState.SANDBOX_LIFECYCLE_RUNNING:
      return { label: "RUNNING", color: "green" };
    case SandboxLifecycleState.SANDBOX_LIFECYCLE_PENDING:
      return { label: "PENDING", color: "yellow" };
    case SandboxLifecycleState.SANDBOX_LIFECYCLE_STOPPED:
      return { label: "STOPPED", color: "gray" };
    case SandboxLifecycleState.SANDBOX_LIFECYCLE_EXITED:
      return { label: "EXITED ", color: "cyan" };
    case SandboxLifecycleState.SANDBOX_LIFECYCLE_FAILED:
      return { label: "FAILED ", color: "red" };
    default:
      return { label: "UNKNOWN", color: "gray" };
  }
}
