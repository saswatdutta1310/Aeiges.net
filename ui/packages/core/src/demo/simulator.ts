import { ChaosTTLInfo, SandboxSignalName } from "../api/hubClient.js";
import {
  ChaosPolicy,
  DesiredState,
  NodeSummary,
  ProxyRouteConfig,
  SandboxDesiredState,
  SandboxSpec,
} from "../gen/aegis/v1/control.js";
import {
  FaultType,
  ProcessMetrics,
  ProcessState,
  ProxyFlowEvent,
  ProxyProtocol,
  ProxyRouteStats,
  SandboxLifecycleState,
  SandboxStatus,
  SocketEntry,
  SocketProtocol,
  TcpState,
  TelemetryFrame,
} from "../gen/aegis/v1/telemetry.js";

interface SimulatedRouteState {
  config: ProxyRouteConfig;
  totalRequests: number;
  totalBytesIn: number;
  totalBytesOut: number;
  faultsInjected: number;
  droppedConnections: number;
  throttledBytes: number;
  activeConnections: number;
  baseLatencyMs: number;
  chaosExpiresAtMs: number; // 0 = no TTL (permanent or disabled)
}

interface SimulatedSandboxState {
  spec: SandboxSpec;
  pid: number;
  state: SandboxLifecycleState;
  memoryCurrentBytes: number;
  memoryLimitBytes: number;
  cpuUsageUsec: number;
  startedAtNs: string;
  exitCode: number;
  errorMessage: string;
}

interface SimulatedNodeState {
  nodeId: string;
  hostname: string;
  kernelVersion: string;
  numCpus: number;
  memTotalBytes: number;
  cpuUsage: number;
  memUsedRatio: number;
  load1m: number;
  load5m: number;
  load15m: number;
  psiCpu: number;
  psiMem: number;
  psiIo: number;
  rssBytes: number;
  uptimeSecs: number;
  seq: number;
  generation: number;
  cachedGen: number;
  cachedDesired: DesiredState | null;
  phaseOffset: number;
  routes: Map<string, SimulatedRouteState>;
  sandboxes: Map<string, SimulatedSandboxState>;
}

export interface DemoTickOutput {
  frames: TelemetryFrame[];
  nodes: NodeSummary[];
  desiredByNode: Record<string, DesiredState>;
  activeChaosTTLs: ChaosTTLInfo[];
  ttlExpired: boolean;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

const MAX_CHAOS_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ROUTES_PER_NODE = 64;

function validateAddr(field: string, addr: string): void {
  const trimmed = addr.trim();
  if (!trimmed) {
    throw new Error(`Invalid input (HTTP 400): ${field} is required`);
  }
  if (addr !== trimmed || /[\s/]/.test(addr)) {
    throw new Error(`Invalid input (HTTP 400): ${field} "${addr}" is malformed`);
  }
  const colonIdx = addr.lastIndexOf(":");
  if (colonIdx < 0) {
    throw new Error(`Invalid input (HTTP 400): ${field} "${addr}" must be host:port`);
  }
  const host = addr.slice(0, colonIdx);
  const portStr = addr.slice(colonIdx + 1);
  if (/[\s/]/.test(host)) {
    throw new Error(`Invalid input (HTTP 400): ${field} "${addr}" has invalid host`);
  }
  const port = Number(portStr);
  if (!/^\d+$/.test(portStr) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid input (HTTP 400): ${field} "${addr}" port must be between 1 and 65535`);
  }
}

function validateChaosPolicyInput(chaos: ChaosPolicy, durationMs: number): void {
  if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > MAX_CHAOS_TTL_MS) {
    throw new Error("Invalid input (HTTP 400): chaos ttl must be between 0 and 24h");
  }
  if (chaos.latency) {
    if (!Number.isFinite(chaos.latency.probability) || chaos.latency.probability < 0 || chaos.latency.probability > 1) {
      throw new Error("Invalid input (HTTP 400): latency.probability must be within [0, 1]");
    }
    if (!Number.isFinite(chaos.latency.delayMs) || chaos.latency.delayMs < 0 || chaos.latency.delayMs > 60_000) {
      throw new Error("Invalid input (HTTP 400): latency.delay_ms must be between 0 and 60000 ms");
    }
    if (!Number.isFinite(chaos.latency.jitterMs) || chaos.latency.jitterMs < 0 || chaos.latency.jitterMs > 60_000) {
      throw new Error("Invalid input (HTTP 400): latency.jitter_ms must be between 0 and 60000 ms");
    }
  }
  if (chaos.drop) {
    if (!Number.isFinite(chaos.drop.probability) || chaos.drop.probability < 0 || chaos.drop.probability > 1) {
      throw new Error("Invalid input (HTTP 400): drop.probability must be within [0, 1]");
    }
  }
  if (chaos.httpFault) {
    if (!Number.isFinite(chaos.httpFault.probability) || chaos.httpFault.probability < 0 || chaos.httpFault.probability > 1) {
      throw new Error("Invalid input (HTTP 400): http_fault.probability must be within [0, 1]");
    }
    if (!Number.isInteger(chaos.httpFault.statusCode) || chaos.httpFault.statusCode < 100 || chaos.httpFault.statusCode > 599) {
      throw new Error("Invalid input (HTTP 400): http_fault.status_code must be between 100 and 599");
    }
  }
  if (chaos.throttle) {
    const bps = Number(chaos.throttle.bytesPerSec || "0");
    if (!Number.isFinite(bps) || bps < 0) {
      throw new Error("Invalid input (HTTP 400): throttle.bytes_per_sec must be non-negative");
    }
  }
}

function wander(current: number, target: number, stepStd: number, min: number, max: number): number {
  const pull = (target - current) * 0.08;
  const noise = (Math.random() - 0.5) * 2 * stepStd;
  return clamp(current + pull + noise, min, max);
}

function fnvHashHex(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0") + "demo";
}

function makeRoute(
  routeId: string,
  listenAddr: string,
  upstreamAddr: string,
  protocol: ProxyProtocol,
  baseLatencyMs: number,
): SimulatedRouteState {
  return {
    config: ProxyRouteConfig.create({
      routeId,
      listenAddr,
      upstreamAddr,
      protocol,
      enabled: true,
      connectTimeoutMs: 2000,
      chaos: ChaosPolicy.create({ enabled: false }),
    }),
    totalRequests: 1200 + Math.floor(Math.random() * 800),
    totalBytesIn: 480_000,
    totalBytesOut: 1_920_000,
    faultsInjected: 0,
    droppedConnections: 0,
    throttledBytes: 0,
    activeConnections: 6 + Math.floor(Math.random() * 12),
    baseLatencyMs,
    chaosExpiresAtMs: 0,
  };
}

function makeSandbox(
  sandboxId: string,
  name: string,
  command: string,
  pid: number,
  memLimitMb: number,
  memCurrentMb: number,
  nowMs: number,
): SimulatedSandboxState {
  const memLimitBytes = memLimitMb * 1024 * 1024;
  return {
    spec: SandboxSpec.create({
      sandboxId,
      name,
      command,
      args: ["--worker", sandboxId],
      workingDir: "/",
      env: { AEGIS_SANDBOX: sandboxId },
      namespaces: {
        isolatePid: true,
        isolateNet: false,
        isolateMnt: false,
        isolateUts: true,
        isolateIpc: true,
        isolateUser: false,
      },
      cgroupLimits: {
        memoryMaxBytes: String(memLimitBytes),
        memoryHighBytes: String(Math.round(memLimitBytes * 0.85)),
        cpuQuotaUs: "50000",
        cpuPeriodUs: "100000",
        pidsMax: "32",
      },
      desiredState: SandboxDesiredState.SANDBOX_DESIRED_RUNNING,
    }),
    pid,
    state: SandboxLifecycleState.SANDBOX_LIFECYCLE_RUNNING,
    memoryCurrentBytes: memCurrentMb * 1024 * 1024,
    memoryLimitBytes: memLimitBytes,
    cpuUsageUsec: 140_000 + Math.floor(Math.random() * 60_000),
    startedAtNs: String(Math.floor((nowMs - 300_000) * 1e6)),
    exitCode: 0,
    errorMessage: "",
  };
}

/**
 * In-browser simulated telemetry source generating realistic 10Hz TelemetryFrame
 * snapshots, proxy flows, sockets, processes, and cgroups v2 sandbox states.
 */
export class DemoTelemetrySource {
  private readonly nodes = new Map<string, SimulatedNodeState>();
  private flowCounter = 1;

  constructor(nowMs: number = Date.now()) {
    const fraRoutes = new Map<string, SimulatedRouteState>();
    fraRoutes.set("api-gateway", makeRoute("api-gateway", "127.0.0.1:8080", "10.24.0.11:8081", ProxyProtocol.PROXY_PROTOCOL_HTTP, 1.4));
    fraRoutes.set("auth-grpc", makeRoute("auth-grpc", "127.0.0.1:9091", "10.24.0.15:9090", ProxyProtocol.PROXY_PROTOCOL_HTTP, 0.9));
    fraRoutes.set("pg-pool", makeRoute("pg-pool", "127.0.0.1:5432", "10.24.0.22:5432", ProxyProtocol.PROXY_PROTOCOL_TCP, 0.6));

    const fraSandboxes = new Map<string, SimulatedSandboxState>();
    fraSandboxes.set("sb-worker-01", makeSandbox("sb-worker-01", "ingest-worker", "/usr/local/bin/ingest", 4102, 128, 42, nowMs));
    fraSandboxes.set("sb-canary-02", makeSandbox("sb-canary-02", "canary-eval", "/usr/bin/python3", 4289, 64, 28, nowMs));

    this.nodes.set("edge-fra-01", {
      nodeId: "edge-fra-01",
      hostname: "edge-fra-01.aegis.local",
      kernelVersion: "6.12.9-arch1-1",
      numCpus: 8,
      memTotalBytes: 16 * 1024 * 1024 * 1024,
      cpuUsage: 34,
      memUsedRatio: 0.54,
      load1m: 1.42,
      load5m: 1.28,
      load15m: 1.15,
      psiCpu: 0.42,
      psiMem: 0.11,
      psiIo: 0.08,
      rssBytes: 6_920_000,
      uptimeSecs: 14_820,
      seq: 0,
      generation: 1,
      cachedGen: 0,
      cachedDesired: null,
      phaseOffset: 0,
      routes: fraRoutes,
      sandboxes: fraSandboxes,
    });

    const iadRoutes = new Map<string, SimulatedRouteState>();
    iadRoutes.set("ml-infer", makeRoute("ml-infer", "127.0.0.1:8085", "10.25.1.8:8000", ProxyProtocol.PROXY_PROTOCOL_HTTP, 4.2));
    iadRoutes.set("redis-cache", makeRoute("redis-cache", "127.0.0.1:6379", "10.25.1.14:6379", ProxyProtocol.PROXY_PROTOCOL_TCP, 0.4));

    const iadSandboxes = new Map<string, SimulatedSandboxState>();
    iadSandboxes.set("sb-batch-01", makeSandbox("sb-batch-01", "batch-scorer", "/usr/local/bin/scorer", 5120, 256, 96, nowMs));

    this.nodes.set("compute-iad-02", {
      nodeId: "compute-iad-02",
      hostname: "compute-iad-02.aegis.local",
      kernelVersion: "6.12.9-arch1-1",
      numCpus: 16,
      memTotalBytes: 32 * 1024 * 1024 * 1024,
      cpuUsage: 56,
      memUsedRatio: 0.68,
      load1m: 3.18,
      load5m: 2.94,
      load15m: 2.61,
      psiCpu: 1.15,
      psiMem: 0.24,
      psiIo: 0.19,
      rssBytes: 7_240_000,
      uptimeSecs: 42_190,
      seq: 0,
      generation: 1,
      cachedGen: 0,
      cachedDesired: null,
      phaseOffset: 2.1,
      routes: iadRoutes,
      sandboxes: iadSandboxes,
    });

    const sinRoutes = new Map<string, SimulatedRouteState>();
    sinRoutes.set("public-edge", makeRoute("public-edge", "127.0.0.1:8088", "10.26.0.9:3000", ProxyProtocol.PROXY_PROTOCOL_HTTP, 1.8));
    sinRoutes.set("ws-fanout", makeRoute("ws-fanout", "127.0.0.1:8089", "10.26.0.19:8080", ProxyProtocol.PROXY_PROTOCOL_HTTP, 1.1));

    const sinSandboxes = new Map<string, SimulatedSandboxState>();
    sinSandboxes.set("sb-waf-01", makeSandbox("sb-waf-01", "waf-filter", "/usr/local/bin/waf", 3011, 64, 19, nowMs));

    this.nodes.set("ingress-sin-03", {
      nodeId: "ingress-sin-03",
      hostname: "ingress-sin-03.aegis.local",
      kernelVersion: "6.11.6-zen1-1-zen",
      numCpus: 4,
      memTotalBytes: 8 * 1024 * 1024 * 1024,
      cpuUsage: 22,
      memUsedRatio: 0.43,
      load1m: 0.84,
      load5m: 0.79,
      load15m: 0.72,
      psiCpu: 0.18,
      psiMem: 0.05,
      psiIo: 0.04,
      rssBytes: 6_410_000,
      uptimeSecs: 8_640,
      seq: 0,
      generation: 1,
      cachedGen: 0,
      cachedDesired: null,
      phaseOffset: 4.2,
      routes: sinRoutes,
      sandboxes: sinSandboxes,
    });
  }

  /** Generates initial historical ticks so charts and p95 latencies are populated immediately. */
  seedHistory(count = 60, stepMs = 100, endMs: number = Date.now()): DemoTickOutput[] {
    const out: DemoTickOutput[] = [];
    const startMs = endMs - count * stepMs;
    for (let i = 0; i < count; i++) {
      out.push(this.tick(startMs + i * stepMs));
    }
    return out;
  }

  /** Earliest chaos TTL expiration timestamp in ms, or null if none are timed. */
  nextExpirationMs(): number | null {
    let earliest: number | null = null;
    for (const node of this.nodes.values()) {
      for (const route of node.routes.values()) {
        if (route.config.chaos?.enabled && route.chaosExpiresAtMs > 0) {
          if (earliest === null || route.chaosExpiresAtMs < earliest) {
            earliest = route.chaosExpiresAtMs;
          }
        }
      }
    }
    return earliest;
  }

  tick(nowMs: number = Date.now()): DemoTickOutput {
    const ttlExpired = this.expireChaosTTLs(nowMs);
    const frames: TelemetryFrame[] = [];
    const nodes: NodeSummary[] = [];
    const desiredByNode: Record<string, DesiredState> = {};

    for (const node of this.nodes.values()) {
      node.seq += 1;
      node.uptimeSecs += 0.1;

      const tSec = nowMs / 1000;
      const anyChaos = Array.from(node.routes.values()).some((r) => Boolean(r.config.chaos?.enabled));
      const cpuTarget =
        (node.nodeId === "compute-iad-02" ? 54 : node.nodeId === "edge-fra-01" ? 36 : 24) +
        Math.sin(tSec * 0.35 + node.phaseOffset) * 9 +
        (anyChaos ? 7.5 : 0);

      node.cpuUsage = wander(node.cpuUsage, cpuTarget, 1.4, 6, 94);
      const memTarget =
        (node.nodeId === "compute-iad-02" ? 0.67 : node.nodeId === "edge-fra-01" ? 0.54 : 0.44) +
        Math.sin(tSec * 0.12 + node.phaseOffset) * 0.03;
      node.memUsedRatio = wander(node.memUsedRatio, memTarget, 0.004, 0.25, 0.88);
      node.load1m = wander(node.load1m, (node.cpuUsage / 100) * node.numCpus * 0.65, 0.08, 0.15, node.numCpus * 1.4);
      node.load5m = wander(node.load5m, node.load1m * 0.92, 0.03, 0.15, node.numCpus * 1.2);
      node.load15m = wander(node.load15m, node.load5m * 0.9, 0.015, 0.15, node.numCpus);

      const psiTarget = clamp((node.cpuUsage - 28) * 0.045 + (anyChaos ? 0.6 : 0), 0.04, 6.0);
      node.psiCpu = wander(node.psiCpu, psiTarget, 0.09, 0.02, 12);
      node.psiMem = wander(node.psiMem, psiTarget * 0.3, 0.04, 0.01, 5);
      node.psiIo = wander(node.psiIo, psiTarget * 0.22, 0.03, 0.01, 4);
      node.rssBytes = Math.round(wander(node.rssBytes, 6_850_000, 18_000, 5_900_000, 7_750_000));

      const memAvail = Math.round(node.memTotalBytes * (1 - node.memUsedRatio));
      const tsNs = String(Math.floor(nowMs * 1e6));

      const proxyFlows: ProxyFlowEvent[] = [];
      const proxyStats: ProxyRouteStats[] = [];

      for (const route of node.routes.values()) {
        if (route.config.enabled) {
          // Emit 1 simulated flow per active route per tick so RPS & p95 react within <1s.
          proxyFlows.push(this.simulateFlow(route, tsNs));
        }
        proxyStats.push(
          ProxyRouteStats.create({
            routeId: route.config.routeId,
            listenAddr: route.config.listenAddr,
            upstreamAddr: route.config.upstreamAddr,
            protocol: route.config.protocol,
            active: route.config.enabled,
            activeConnections: String(route.activeConnections),
            totalRequests: String(route.totalRequests),
            totalBytesIn: String(route.totalBytesIn),
            totalBytesOut: String(route.totalBytesOut),
            faultsInjected: String(route.faultsInjected),
            droppedConnections: String(route.droppedConnections),
            throttledBytes: String(route.throttledBytes),
          }),
        );
      }

      const sandboxes: SandboxStatus[] = [];
      for (const sb of node.sandboxes.values()) {
        if (sb.state === SandboxLifecycleState.SANDBOX_LIFECYCLE_RUNNING) {
          const targetMem = Math.min(sb.memoryLimitBytes * 0.62, Math.max(8 * 1024 * 1024, sb.memoryCurrentBytes));
          sb.memoryCurrentBytes = Math.round(
            wander(sb.memoryCurrentBytes, targetMem, 240_000, 4 * 1024 * 1024, sb.memoryLimitBytes * 0.92),
          );
          sb.cpuUsageUsec += 1800 + Math.floor(Math.random() * 1400);
        }
        sandboxes.push(
          SandboxStatus.create({
            sandboxId: sb.spec.sandboxId,
            name: sb.spec.name,
            pid: sb.pid,
            state: sb.state,
            exitCode: sb.exitCode,
            cgroupPath: `/sys/fs/cgroup/aegis/${sb.spec.sandboxId}`,
            memoryCurrentBytes: String(sb.memoryCurrentBytes),
            memoryLimitBytes: String(sb.memoryLimitBytes),
            cpuUsageUsec: String(sb.cpuUsageUsec),
            startedAtNs: sb.startedAtNs,
            errorMessage: sb.errorMessage,
          }),
        );
      }

      const processes = this.buildProcesses(node, sandboxes);
      const sockets = this.buildSockets(node);
      const desired = this.buildDesiredState(node);
      desiredByNode[node.nodeId] = desired;

      const frame = TelemetryFrame.create({
        nodeId: node.nodeId,
        hostname: node.hostname,
        kernelVersion: node.kernelVersion,
        seq: String(node.seq),
        timestampNs: tsNs,
        host: {
          cpuUsagePercent: Number(node.cpuUsage.toFixed(2)),
          memTotalBytes: String(node.memTotalBytes),
          memFreeBytes: String(Math.round(memAvail * 0.45)),
          memAvailableBytes: String(memAvail),
          memBuffersBytes: String(Math.round(node.memTotalBytes * 0.04)),
          memCachedBytes: String(Math.round(memAvail * 0.4)),
          swapTotalBytes: String(4 * 1024 * 1024 * 1024),
          swapFreeBytes: String(4 * 1024 * 1024 * 1024),
          loadAvg1m: Number(node.load1m.toFixed(2)),
          loadAvg5m: Number(node.load5m.toFixed(2)),
          loadAvg15m: Number(node.load15m.toFixed(2)),
          uptimeSecs: String(Math.floor(node.uptimeSecs)),
          numCpus: node.numCpus,
          contextSwitches: String(1_420_000 + node.seq * 420),
          interrupts: String(980_000 + node.seq * 290),
          procsRunning: String(anyChaos ? 4 : 2),
          procsBlocked: String(anyChaos ? 1 : 0),
          psiCpu: {
            someAvg10: Number(node.psiCpu.toFixed(2)),
            someAvg60: Number((node.psiCpu * 0.85).toFixed(2)),
            fullAvg10: Number((node.psiCpu * 0.12).toFixed(2)),
            fullAvg60: Number((node.psiCpu * 0.1).toFixed(2)),
          },
          psiMemory: {
            someAvg10: Number(node.psiMem.toFixed(2)),
            someAvg60: Number((node.psiMem * 0.9).toFixed(2)),
            fullAvg10: Number((node.psiMem * 0.08).toFixed(2)),
            fullAvg60: Number((node.psiMem * 0.05).toFixed(2)),
          },
          psiIo: {
            someAvg10: Number(node.psiIo.toFixed(2)),
            someAvg60: Number((node.psiIo * 0.88).toFixed(2)),
            fullAvg10: Number((node.psiIo * 0.06).toFixed(2)),
            fullAvg60: Number((node.psiIo * 0.05).toFixed(2)),
          },
        },
        processes,
        sockets,
        proxyFlows,
        proxyStats,
        sandboxes,
        agentHealth: {
          rssBytes: String(node.rssBytes),
          collectionDurationUs: String(245 + Math.floor(Math.random() * 140)),
          droppedFrames: "0",
          appliedConfigGeneration: String(node.generation),
          appliedConfigHash: desired.configHash,
          activeSandboxes: sandboxes.filter((s) => s.state === SandboxLifecycleState.SANDBOX_LIFECYCLE_RUNNING).length,
          activeProxyRoutes: proxyStats.length,
        },
      });

      frames.push(frame);
      nodes.push(
        NodeSummary.create({
          nodeId: node.nodeId,
          hostname: node.hostname,
          kernelVersion: node.kernelVersion,
          connected: true,
          lastSeenNs: tsNs,
          appliedGeneration: String(node.generation),
          agentRssBytes: String(node.rssBytes),
          activeRoutes: proxyStats.length,
          activeSandboxes: sandboxes.length,
        }),
      );
    }

    return {
      frames,
      nodes,
      desiredByNode,
      activeChaosTTLs: this.getActiveChaosTTLs(nowMs),
      ttlExpired,
    };
  }

  injectChaos(
    nodeId: string,
    routeId: string,
    chaos: ChaosPolicy,
    durationMs = 0,
    nowMs: number = Date.now(),
  ): { desiredState: DesiredState; burstFlows: ProxyFlowEvent[]; activeChaosTTLs: ChaosTTLInfo[] } {
    const node = this.nodes.get(nodeId);
    if (!node) {
      throw new Error(`Unknown demo node: ${nodeId}`);
    }
    const route = node.routes.get(routeId);
    if (!route) {
      throw new Error(`Unknown demo route: ${routeId}`);
    }

    validateChaosPolicyInput(chaos, durationMs);

    const hasTTL = chaos.enabled && durationMs > 0;
    const expiresAtMs = hasTTL ? nowMs + durationMs : 0;
    route.config = ProxyRouteConfig.create({
      ...route.config,
      chaos: ChaosPolicy.create({
        ...chaos,
        expiresAtUnixMs: hasTTL ? String(Math.floor(expiresAtMs)) : "0",
      }),
    });
    route.chaosExpiresAtMs = expiresAtMs;
    node.generation += 1;

    // Emit a short burst of simulated flows immediately so p95 latency & errors reflect the new policy right away.
    const burstFlows: ProxyFlowEvent[] = [];
    const tsNs = String(Math.floor(nowMs * 1e6));
    for (let i = 0; i < 6; i++) {
      burstFlows.push(this.simulateFlow(route, tsNs));
    }

    return {
      desiredState: this.buildDesiredState(node),
      burstFlows,
      activeChaosTTLs: this.getActiveChaosTTLs(nowMs),
    };
  }

  upsertRoute(
    nodeId: string,
    routeCfg: ProxyRouteConfig,
    ttlMs = 0,
    nowMs: number = Date.now(),
  ): { desiredState: DesiredState; activeChaosTTLs: ChaosTTLInfo[] } {
    const node = this.nodes.get(nodeId);
    if (!node) {
      throw new Error(`Unknown demo node: ${nodeId}`);
    }
    if (!routeCfg.routeId.trim()) {
      throw new Error("Invalid input (HTTP 400): route.route_id is required");
    }
    validateAddr("listen_addr", routeCfg.listenAddr);
    validateAddr("upstream_addr", routeCfg.upstreamAddr);
    if (routeCfg.chaos) {
      validateChaosPolicyInput(routeCfg.chaos, ttlMs);
    }

    const existing = node.routes.get(routeCfg.routeId);
    if (!existing && node.routes.size >= MAX_ROUTES_PER_NODE) {
      throw new Error(`Invalid input (HTTP 400): node ${nodeId} exceeds maximum ${MAX_ROUTES_PER_NODE} routes`);
    }
    const chaosExpiresAtMs = routeCfg.chaos?.enabled && ttlMs > 0 ? nowMs + ttlMs : 0;
    if (existing) {
      existing.config = ProxyRouteConfig.create(routeCfg);
      existing.chaosExpiresAtMs = chaosExpiresAtMs;
    } else {
      const created = makeRoute(
        routeCfg.routeId,
        routeCfg.listenAddr,
        routeCfg.upstreamAddr,
        routeCfg.protocol,
        1.5,
      );
      created.config = ProxyRouteConfig.create(routeCfg);
      created.chaosExpiresAtMs = chaosExpiresAtMs;
      created.totalRequests = 0;
      created.totalBytesIn = 0;
      created.totalBytesOut = 0;
      node.routes.set(routeCfg.routeId, created);
    }
    node.generation += 1;
    return {
      desiredState: this.buildDesiredState(node),
      activeChaosTTLs: this.getActiveChaosTTLs(nowMs),
    };
  }

  deleteRoute(nodeId: string, routeId: string, nowMs: number = Date.now()): {
    desiredState: DesiredState;
    activeChaosTTLs: ChaosTTLInfo[];
  } {
    const node = this.nodes.get(nodeId);
    if (!node) {
      throw new Error(`Unknown demo node: ${nodeId}`);
    }
    node.routes.delete(routeId);
    node.generation += 1;
    return {
      desiredState: this.buildDesiredState(node),
      activeChaosTTLs: this.getActiveChaosTTLs(nowMs),
    };
  }

  upsertSandbox(nodeId: string, spec: SandboxSpec, nowMs: number = Date.now()): DesiredState {
    const node = this.nodes.get(nodeId);
    if (!node) {
      throw new Error(`Unknown demo node: ${nodeId}`);
    }
    if (!spec.sandboxId.trim()) {
      throw new Error("Invalid input (HTTP 400): sandbox_id is required");
    }
    if (!spec.command.trim()) {
      throw new Error("Invalid input (HTTP 400): command is required");
    }
    const memLimit = Number(spec.cgroupLimits?.memoryMaxBytes || "67108864") || 67_108_864;
    const existing = node.sandboxes.get(spec.sandboxId);
    if (existing) {
      existing.spec = SandboxSpec.create(spec);
      existing.memoryLimitBytes = memLimit;
      existing.state =
        spec.desiredState === SandboxDesiredState.SANDBOX_DESIRED_STOPPED
          ? SandboxLifecycleState.SANDBOX_LIFECYCLE_STOPPED
          : SandboxLifecycleState.SANDBOX_LIFECYCLE_RUNNING;
    } else {
      const sb = makeSandbox(
        spec.sandboxId,
        spec.name || spec.sandboxId,
        spec.command || "/bin/sleep",
        6000 + node.sandboxes.size * 113,
        Math.max(16, Math.round(memLimit / (1024 * 1024))),
        12,
        nowMs,
      );
      sb.spec = SandboxSpec.create(spec);
      sb.memoryLimitBytes = memLimit;
      node.sandboxes.set(spec.sandboxId, sb);
    }
    node.generation += 1;
    return this.buildDesiredState(node);
  }

  deleteSandbox(nodeId: string, sandboxId: string): DesiredState {
    const node = this.nodes.get(nodeId);
    if (!node) {
      throw new Error(`Unknown demo node: ${nodeId}`);
    }
    node.sandboxes.delete(sandboxId);
    node.generation += 1;
    return this.buildDesiredState(node);
  }

  sendSandboxSignal(nodeId: string, sandboxId: string, signal: SandboxSignalName, nowMs: number = Date.now()): void {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    const sb = node.sandboxes.get(sandboxId);
    if (!sb) return;
    switch (signal) {
      case "START":
      case "RESTART":
        sb.state = SandboxLifecycleState.SANDBOX_LIFECYCLE_RUNNING;
        sb.exitCode = 0;
        sb.errorMessage = "";
        sb.startedAtNs = String(Math.floor(nowMs * 1e6));
        break;
      case "STOP":
        sb.state = SandboxLifecycleState.SANDBOX_LIFECYCLE_STOPPED;
        break;
      case "KILL":
        sb.state = SandboxLifecycleState.SANDBOX_LIFECYCLE_EXITED;
        sb.exitCode = 137;
        break;
    }
  }

  getActiveChaosTTLs(nowMs: number = Date.now()): ChaosTTLInfo[] {
    const out: ChaosTTLInfo[] = [];
    for (const node of this.nodes.values()) {
      for (const route of node.routes.values()) {
        if (route.config.chaos?.enabled && route.chaosExpiresAtMs > 0) {
          const remaining = Math.max(0, route.chaosExpiresAtMs - nowMs);
          if (remaining > 0) {
            out.push({
              node_id: node.nodeId,
              route_id: route.config.routeId,
              expires_at_ns: Math.floor(route.chaosExpiresAtMs * 1e6),
              remaining_ms: remaining,
            });
          }
        }
      }
    }
    return out;
  }

  getDesiredState(nodeId: string): DesiredState {
    const node = this.nodes.get(nodeId);
    if (!node) {
      throw new Error(`Unknown demo node: ${nodeId}`);
    }
    return this.buildDesiredState(node);
  }

  private expireChaosTTLs(nowMs: number): boolean {
    let expired = false;
    for (const node of this.nodes.values()) {
      let nodeChanged = false;
      for (const route of node.routes.values()) {
        if (route.config.chaos?.enabled && route.chaosExpiresAtMs > 0 && nowMs >= route.chaosExpiresAtMs) {
          route.config = ProxyRouteConfig.create({
            ...route.config,
            chaos: ChaosPolicy.create({ enabled: false }),
          });
          route.chaosExpiresAtMs = 0;
          nodeChanged = true;
          expired = true;
        }
      }
      if (nodeChanged) {
        node.generation += 1;
      }
    }
    return expired;
  }

  private simulateFlow(route: SimulatedRouteState, tsNs: string): ProxyFlowEvent {
    const chaos = route.config.chaos;
    const isHttp = route.config.protocol === ProxyProtocol.PROXY_PROTOCOL_HTTP;
    const reqBytes = 180 + Math.floor(Math.random() * 420);
    let respBytes = 640 + Math.floor(Math.random() * 2400);
    let latencyMs = route.baseLatencyMs + Math.random() * 1.4;
    let httpStatus = isHttp ? 200 : 0;
    let injectedFault = FaultType.FAULT_TYPE_NONE;
    let injectedDelayNs = "0";
    let dropped = false;
    let errorMessage = "";

    if (chaos?.enabled) {
      const dropProb = chaos.drop?.probability ?? 0;
      const httpProb = chaos.httpFault?.probability ?? 0;
      const latProb = chaos.latency?.probability ?? 0;
      const throttleBps = Number(chaos.throttle?.bytesPerSec || "0");

      if (dropProb > 0 && Math.random() < dropProb) {
        dropped = true;
        injectedFault = FaultType.FAULT_TYPE_PACKET_DROP;
        httpStatus = 0;
        respBytes = 0;
        route.droppedConnections += 1;
        route.faultsInjected += 1;
        errorMessage = chaos.drop?.resetConnection
          ? "connection reset by peer (SO_LINGER=0)"
          : "packet dropped by chaos proxy";
      } else if (isHttp && httpProb > 0 && Math.random() < httpProb) {
        injectedFault = FaultType.FAULT_TYPE_HTTP_ABORT;
        httpStatus = chaos.httpFault?.statusCode || 503;
        respBytes = 64;
        route.faultsInjected += 1;
        errorMessage = chaos.httpFault?.body || `injected HTTP ${httpStatus}`;
      } else if (latProb > 0 && Math.random() < latProb) {
        const extra = (chaos.latency?.delayMs ?? 0) + Math.random() * (chaos.latency?.jitterMs ?? 0);
        latencyMs += extra;
        injectedFault = FaultType.FAULT_TYPE_LATENCY;
        injectedDelayNs = String(Math.round(extra * 1e6));
        route.faultsInjected += 1;
      } else if (throttleBps > 0) {
        const extraMs = Math.min(4000, (respBytes / throttleBps) * 1000);
        latencyMs += extraMs;
        injectedFault = FaultType.FAULT_TYPE_BANDWIDTH_THROTTLE;
        route.throttledBytes += respBytes;
        route.faultsInjected += 1;
      }
    }

    route.totalRequests += 1;
    route.totalBytesIn += reqBytes;
    route.totalBytesOut += respBytes;

    const paths = ["/api/v1/orders", "/api/v1/users/me", "/healthz", "/v1/tokens", "/api/v1/catalog"];
    const methods = ["GET", "GET", "POST", "GET", "PUT"];
    const pick = this.flowCounter % paths.length;
    const [, destPortStr] = route.config.upstreamAddr.split(":");

    return ProxyFlowEvent.create({
      flowId: `demo-${this.flowCounter++}`,
      timestampNs: tsNs,
      routeId: route.config.routeId,
      protocol: route.config.protocol,
      sourceAddr: "127.0.0.1",
      sourcePort: 41000 + (this.flowCounter % 18000),
      destAddr: route.config.upstreamAddr.split(":")[0] || "127.0.0.1",
      destPort: Number(destPortStr) || 8081,
      httpMethod: isHttp ? methods[pick]! : "",
      httpPath: isHttp ? paths[pick]! : "",
      httpStatus,
      bytesIn: String(reqBytes),
      bytesOut: String(respBytes),
      latencyNs: String(Math.round(latencyMs * 1e6)),
      injectedFault,
      injectedDelayNs,
      dropped,
      errorMessage,
    });
  }

  private buildProcesses(node: SimulatedNodeState, sandboxes: SandboxStatus[]): ProcessMetrics[] {
    const jitter = () => (Math.random() - 0.5) * 0.4;
    const base: ProcessMetrics[] = [
      ProcessMetrics.create({
        pid: 1,
        ppid: 0,
        uid: 0,
        comm: "systemd",
        cmdline: "/sbin/init",
        state: ProcessState.PROCESS_STATE_SLEEPING,
        numThreads: 1,
        cpuPercent: Number(clamp(0.2 + jitter(), 0, 5).toFixed(1)),
        rssBytes: String(12 * 1024 * 1024),
        ioReadBytes: "4194304",
        ioWriteBytes: "1048576",
        sandboxId: "",
        cgroupPath: "/init.scope",
      }),
      ProcessMetrics.create({
        pid: 412,
        ppid: 1,
        uid: 991,
        comm: "aegisd",
        cmdline: `/usr/local/bin/aegisd --node-id ${node.nodeId} --hub-endpoint unix:///tmp/aegis-hub.sock --interval-ms 100`,
        state: ProcessState.PROCESS_STATE_RUNNING,
        numThreads: 4,
        cpuPercent: Number(clamp(1.6 + jitter(), 0.4, 6).toFixed(1)),
        rssBytes: String(node.rssBytes),
        ioReadBytes: "65536",
        ioWriteBytes: "131072",
        sandboxId: "",
        cgroupPath: "/system.slice/aegisd.service",
      }),
      ProcessMetrics.create({
        pid: 488,
        ppid: 1,
        uid: 991,
        comm: "aegis-hub",
        cmdline: "/usr/local/bin/aegis-hub -grpc-addr 127.0.0.1:9090 -http-addr 127.0.0.1:8080",
        state: ProcessState.PROCESS_STATE_SLEEPING,
        numThreads: 8,
        cpuPercent: Number(clamp(2.4 + jitter(), 0.6, 8).toFixed(1)),
        rssBytes: String(34 * 1024 * 1024),
        ioReadBytes: "262144",
        ioWriteBytes: "1048576",
        sandboxId: "",
        cgroupPath: "/system.slice/aegis-hub.service",
      }),
      ProcessMetrics.create({
        pid: 910,
        ppid: 1,
        uid: 1000,
        comm: "envoy-upstream",
        cmdline: "/usr/bin/envoy -c /etc/envoy/edge.yaml --concurrency 4",
        state: ProcessState.PROCESS_STATE_RUNNING,
        numThreads: 6,
        cpuPercent: Number(clamp(node.cpuUsage * 0.28 + jitter(), 1, 65).toFixed(1)),
        rssBytes: String(92 * 1024 * 1024),
        ioReadBytes: "8388608",
        ioWriteBytes: "4194304",
        sandboxId: "",
        cgroupPath: "/system.slice/envoy.service",
      }),
      ProcessMetrics.create({
        pid: 1124,
        ppid: 1,
        uid: 974,
        comm: "postgres",
        cmdline: "postgres: writer process",
        state: ProcessState.PROCESS_STATE_SLEEPING,
        numThreads: 5,
        cpuPercent: Number(clamp(node.cpuUsage * 0.16 + jitter(), 0.5, 45).toFixed(1)),
        rssBytes: String(164 * 1024 * 1024),
        ioReadBytes: "33554432",
        ioWriteBytes: "16777216",
        sandboxId: "",
        cgroupPath: "/system.slice/postgresql.service",
      }),
      ProcessMetrics.create({
        pid: 1455,
        ppid: 1,
        uid: 1000,
        comm: "api-server",
        cmdline: "node /srv/api/dist/server.js --port 8081",
        state: ProcessState.PROCESS_STATE_RUNNING,
        numThreads: 11,
        cpuPercent: Number(clamp(node.cpuUsage * 0.22 + jitter(), 0.8, 55).toFixed(1)),
        rssBytes: String(118 * 1024 * 1024),
        ioReadBytes: "2097152",
        ioWriteBytes: "524288",
        sandboxId: "",
        cgroupPath: "/system.slice/api-server.service",
      }),
    ];

    for (const sb of sandboxes) {
      if (sb.state !== SandboxLifecycleState.SANDBOX_LIFECYCLE_RUNNING) continue;
      base.push(
        ProcessMetrics.create({
          pid: sb.pid,
          ppid: 412,
          uid: 0,
          comm: sb.name.slice(0, 15),
          cmdline: `${sb.name} --sandbox ${sb.sandboxId}`,
          state: ProcessState.PROCESS_STATE_RUNNING,
          numThreads: 2,
          cpuPercent: Number(clamp(4.2 + jitter() * 2, 0.5, 45).toFixed(1)),
          rssBytes: sb.memoryCurrentBytes,
          ioReadBytes: "524288",
          ioWriteBytes: "262144",
          sandboxId: sb.sandboxId,
          cgroupPath: sb.cgroupPath,
        }),
      );
    }

    return base;
  }

  private buildSockets(node: SimulatedNodeState): SocketEntry[] {
    const out: SocketEntry[] = [
      SocketEntry.create({
        protocol: SocketProtocol.SOCKET_PROTOCOL_TCP,
        localAddr: "127.0.0.1",
        localPort: 9090,
        remoteAddr: "0.0.0.0",
        remotePort: 0,
        state: TcpState.TCP_STATE_LISTEN,
        inode: "48102",
        uid: 991,
        pid: 488,
        processComm: "aegis-hub",
      }),
      SocketEntry.create({
        protocol: SocketProtocol.SOCKET_PROTOCOL_TCP,
        localAddr: "127.0.0.1",
        localPort: 8080,
        remoteAddr: "0.0.0.0",
        remotePort: 0,
        state: TcpState.TCP_STATE_LISTEN,
        inode: "48109",
        uid: 991,
        pid: 488,
        processComm: "aegis-hub",
      }),
    ];

    let inodeNum = 51000;
    for (const route of node.routes.values()) {
      const [lAddr, lPort] = route.config.listenAddr.split(":");
      const [uAddr, uPort] = route.config.upstreamAddr.split(":");
      out.push(
        SocketEntry.create({
          protocol: SocketProtocol.SOCKET_PROTOCOL_TCP,
          localAddr: lAddr || "127.0.0.1",
          localPort: Number(lPort) || 8080,
          remoteAddr: uAddr || "10.24.0.11",
          remotePort: Number(uPort) || 8081,
          state: TcpState.TCP_STATE_ESTABLISHED,
          inode: String(inodeNum++),
          uid: 991,
          pid: 412,
          processComm: "aegisd",
        }),
      );
    }
    return out;
  }

  private buildDesiredState(node: SimulatedNodeState): DesiredState {
    if (node.cachedDesired && node.cachedGen === node.generation) {
      return node.cachedDesired;
    }
    const proxyRoutes = Array.from(node.routes.values()).map((r) => r.config);
    const sandboxes = Array.from(node.sandboxes.values()).map((s) => s.spec);
    const hashInput = JSON.stringify({ gen: node.generation, routes: proxyRoutes, sandboxes });
    const ds = DesiredState.create({
      nodeId: node.nodeId,
      generation: String(node.generation),
      configHash: fnvHashHex(hashInput),
      telemetryIntervalMs: 100,
      proxyRoutes,
      sandboxes,
    });
    node.cachedGen = node.generation;
    node.cachedDesired = ds;
    return ds;
  }
}
