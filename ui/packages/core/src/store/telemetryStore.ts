import { ChaosTTLInfo, HubApiClient, HubApiError, SandboxSignalName } from "../api/hubClient.js";
import { TelemetryRingSet } from "../buffers/ring.js";
import { DemoTelemetrySource, DemoTickOutput } from "../demo/simulator.js";
import {
  ChaosPolicy,
  DesiredState,
  NodeSummary,
  ProxyRouteConfig,
  SandboxSpec,
} from "../gen/aegis/v1/control.js";
import { ProxyFlowEvent, TelemetryFrame } from "../gen/aegis/v1/telemetry.js";
import { AegisWsClient, ConnectionStatus, WsFormat } from "../ws/client.js";

const MAX_FLOWS_PER_NODE = 200;
const EMPTY_TTLS: ChaosTTLInfo[] = [];

export interface AegisStoreOptions {
  hubUrl?: string;
  wsUrl?: string;
  wsFormat?: WsFormat;
  authToken?: string;
  nodeFilter?: string;
  ringCapacity?: number;
  pollIntervalMs?: number;
  demo?: boolean;
  demoTickMs?: number;
}

export interface AegisStoreSnapshot {
  isDemoMode: boolean;
  hubUrl: string;
  authToken: string;
  authError: boolean;
  connectionStatus: ConnectionStatus;
  lastError: string | undefined;
  selectedNodeId: string | undefined;
  nodes: NodeSummary[];
  framesByNode: Record<string, TelemetryFrame>;
  ringsByNode: Record<string, TelemetryRingSet>;
  flowsByNode: Record<string, ProxyFlowEvent[]>;
  desiredByNode: Record<string, DesiredState>;
  activeChaosTTLs: ChaosTTLInfo[];
  version: number;
}

export function deriveWsUrl(hubUrl: string): string {
  const u = new URL(hubUrl);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = "/ws";
  u.search = "";
  return u.toString();
}

export class AegisTelemetryStore {
  api: HubApiClient;
  private wsClient: AegisWsClient | null = null;
  private demoSource: DemoTelemetrySource | null = null;
  private readonly wsFormat: WsFormat;
  private readonly nodeFilter?: string;
  private readonly demoTickMs: number;
  private readonly ringCapacity: number;
  private readonly pollIntervalMs: number;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private demoTimer: ReturnType<typeof setInterval> | null = null;
  private demoExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<() => void>();
  private started = false;
  private lastDemoNodesSyncMs = 0;
  private lastDemoTtlSyncMs = 0;

  private state: AegisStoreSnapshot = {
    isDemoMode: false,
    hubUrl: "http://127.0.0.1:8080",
    authToken: "",
    authError: false,
    connectionStatus: "disconnected",
    lastError: undefined,
    selectedNodeId: undefined,
    nodes: [],
    framesByNode: {},
    ringsByNode: {},
    flowsByNode: {},
    desiredByNode: {},
    activeChaosTTLs: [],
    version: 0,
  };

  constructor(opts: AegisStoreOptions = {}) {
    this.ringCapacity = opts.ringCapacity ?? 600;
    this.pollIntervalMs = opts.pollIntervalMs ?? 2000;
    this.demoTickMs = opts.demoTickMs ?? 100;
    this.wsFormat = opts.wsFormat ?? "protobuf";
    this.nodeFilter = opts.nodeFilter;
    if (opts.nodeFilter) {
      this.state.selectedNodeId = opts.nodeFilter;
    }
    const hubUrl = (opts.hubUrl ?? "http://127.0.0.1:8080").replace(/\/+$/, "");
    const authToken = opts.authToken?.trim() ?? "";
    this.api = new HubApiClient(hubUrl, authToken);
    this.initTransport({
      hubUrl,
      wsUrl: opts.wsUrl,
      authToken,
      demo: Boolean(opts.demo),
    });
  }

  private initTransport(cfg: {
    hubUrl: string;
    wsUrl?: string;
    authToken: string;
    demo: boolean;
  }): void {
    const hubUrl = cfg.hubUrl.replace(/\/+$/, "");
    const wsUrl = cfg.wsUrl ?? deriveWsUrl(hubUrl);
    this.api = new HubApiClient(hubUrl, cfg.authToken);
    this.state = {
      ...this.state,
      isDemoMode: cfg.demo,
      hubUrl,
      authToken: cfg.authToken,
      authError: false,
      lastError: undefined,
    };

    if (cfg.demo) {
      this.demoSource = new DemoTelemetrySource();
      this.wsClient = null;
    } else {
      this.demoSource = null;
      this.wsClient = new AegisWsClient({
        url: wsUrl,
        format: this.wsFormat,
        nodeFilter: this.nodeFilter,
        authToken: cfg.authToken,
        onFrame: (frame) => this.ingestFrame(frame),
        onStatusChange: (status, detail) => {
          this.state = {
            ...this.state,
            connectionStatus: status,
            authError: status === "connected" ? false : this.state.authError,
            lastError:
              status === "connected"
                ? undefined
                : (this.state.authError ? this.state.lastError : (detail ?? this.state.lastError)),
            version: this.state.version + 1,
          };
          this.emit();
        },
      });
    }
  }

  reconfigure(opts: { hubUrl?: string; wsUrl?: string; authToken?: string; demo?: boolean }): void {
    const wasStarted = this.started;
    if (wasStarted) {
      this.stop();
    }
    const hubUrl = (opts.hubUrl ?? this.state.hubUrl).replace(/\/+$/, "");
    const authToken = (opts.authToken ?? this.state.authToken).trim();
    const demo = opts.demo ?? this.state.isDemoMode;
    this.state = {
      ...this.state,
      selectedNodeId: this.nodeFilter,
      nodes: [],
      framesByNode: {},
      ringsByNode: {},
      flowsByNode: {},
      desiredByNode: {},
      activeChaosTTLs: [],
      version: this.state.version + 1,
    };
    this.initTransport({
      hubUrl,
      wsUrl: opts.wsUrl,
      authToken,
      demo,
    });
    this.emit();
    if (wasStarted) {
      this.start();
    }
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    if (this.demoSource) {
      const history = this.demoSource.seedHistory(60, this.demoTickMs);
      for (const batch of history) {
        this.applyDemoTick(batch, false);
      }
      this.state = {
        ...this.state,
        connectionStatus: "connected",
        lastError: undefined,
        version: this.state.version + 1,
      };
      this.emit();
      this.demoTimer = setInterval(() => {
        this.stepDemo();
      }, this.demoTickMs);
      return;
    }

    this.wsClient?.connect();
    void this.refreshMetadata();
    this.pollTimer = setInterval(() => {
      void this.refreshMetadata();
    }, this.pollIntervalMs);
  }

  stop(): void {
    if (!this.started) {
      return;
    }
    this.started = false;
    this.wsClient?.disconnect();
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.demoTimer !== null) {
      clearInterval(this.demoTimer);
      this.demoTimer = null;
    }
    if (this.demoExpiryTimer !== null) {
      clearTimeout(this.demoExpiryTimer);
      this.demoExpiryTimer = null;
    }
    if (this.demoSource) {
      this.state = {
        ...this.state,
        connectionStatus: "disconnected",
        version: this.state.version + 1,
      };
      this.emit();
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): AegisStoreSnapshot => {
    return this.state;
  };

  selectNode(nodeId: string): void {
    if (this.state.selectedNodeId === nodeId) {
      return;
    }
    this.state = {
      ...this.state,
      selectedNodeId: nodeId,
      version: this.state.version + 1,
    };
    this.emit();
    void this.refreshDesiredState(nodeId);
  }

  ingestFrame(frame: TelemetryFrame): void {
    if (!frame.nodeId) {
      return;
    }
    const nodeId = frame.nodeId;
    let rings = this.state.ringsByNode[nodeId];
    let ringsByNode = this.state.ringsByNode;
    if (!rings) {
      rings = new TelemetryRingSet(this.ringCapacity);
      ringsByNode = { ...this.state.ringsByNode, [nodeId]: rings };
    }
    rings.pushFrame(frame);

    let flowsByNode = this.state.flowsByNode;
    if (frame.proxyFlows.length > 0) {
      const prev = this.state.flowsByNode[nodeId] ?? [];
      const merged = [...frame.proxyFlows.slice().reverse(), ...prev].slice(0, MAX_FLOWS_PER_NODE);
      flowsByNode = { ...this.state.flowsByNode, [nodeId]: merged };
    }

    // Ensure node appears in nodes list even before REST poll completes.
    let nodes = this.state.nodes;
    if (!nodes.some((n) => n.nodeId === nodeId)) {
      nodes = [
        ...nodes,
        NodeSummary.create({
          nodeId,
          hostname: frame.hostname,
          kernelVersion: frame.kernelVersion,
          connected: true,
          lastSeenNs: frame.timestampNs,
          appliedGeneration: frame.agentHealth?.appliedConfigGeneration ?? "0",
          agentRssBytes: frame.agentHealth?.rssBytes ?? "0",
          activeRoutes: frame.agentHealth?.activeProxyRoutes ?? frame.proxyStats.length,
          activeSandboxes: frame.agentHealth?.activeSandboxes ?? frame.sandboxes.length,
        }),
      ];
    }

    const selectedNodeId = this.state.selectedNodeId ?? nodeId;
    this.state = {
      ...this.state,
      selectedNodeId,
      nodes,
      framesByNode: { ...this.state.framesByNode, [nodeId]: frame },
      ringsByNode,
      flowsByNode,
      version: this.state.version + 1,
    };
    this.emit();
  }

  async refreshMetadata(): Promise<void> {
    if (this.demoSource) {
      const batch = this.demoSource.tick();
      this.applyDemoTick(batch, true);
      return;
    }
    try {
      const [nodes, activeChaos] = await Promise.all([
        this.api.listNodes(),
        this.api.activeChaos(),
      ]);
      const selectedNodeId =
        this.state.selectedNodeId && nodes.some((n) => n.nodeId === this.state.selectedNodeId)
          ? this.state.selectedNodeId
          : (nodes[0]?.nodeId ?? this.state.selectedNodeId);

      this.state = {
        ...this.state,
        nodes,
        selectedNodeId,
        activeChaosTTLs:
          activeChaos.length === 0 && this.state.activeChaosTTLs.length === 0
            ? this.state.activeChaosTTLs
            : activeChaos.length === 0
              ? EMPTY_TTLS
              : activeChaos,
        authError: false,
        lastError: this.state.authError ? undefined : this.state.lastError,
        version: this.state.version + 1,
      };
      this.emit();

      if (selectedNodeId) {
        await this.refreshDesiredState(selectedNodeId);
      }
    } catch (err) {
      const isAuthErr = err instanceof HubApiError && err.status === 401;
      // REST polling errors shouldn't crash UI; keep WS telemetry flowing.
      this.state = {
        ...this.state,
        authError: isAuthErr,
        lastError: err instanceof Error ? err.message : String(err),
        version: this.state.version + 1,
      };
      this.emit();
    }
  }

  async refreshDesiredState(nodeId: string): Promise<void> {
    if (this.demoSource) {
      try {
        const ds = this.demoSource.getDesiredState(nodeId);
        this.state = {
          ...this.state,
          desiredByNode: { ...this.state.desiredByNode, [nodeId]: ds },
          version: this.state.version + 1,
        };
        this.emit();
      } catch {
        // ignore unknown node
      }
      return;
    }
    try {
      const ds = await this.api.getDesiredState(nodeId);
      this.state = {
        ...this.state,
        desiredByNode: { ...this.state.desiredByNode, [nodeId]: ds },
        version: this.state.version + 1,
      };
      this.emit();
    } catch {
      // ignore if node not yet initialized
    }
  }

  async injectChaos(
    nodeId: string,
    routeId: string,
    chaos: ChaosPolicy,
    durationMs = 0,
  ): Promise<DesiredState> {
    if (this.demoSource) {
      const res = this.demoSource.injectChaos(nodeId, routeId, chaos, durationMs);
      const prevFlows = this.state.flowsByNode[nodeId] ?? [];
      const mergedFlows = [...res.burstFlows.slice().reverse(), ...prevFlows].slice(0, MAX_FLOWS_PER_NODE);
      this.state = {
        ...this.state,
        desiredByNode: { ...this.state.desiredByNode, [nodeId]: res.desiredState },
        flowsByNode: { ...this.state.flowsByNode, [nodeId]: mergedFlows },
        activeChaosTTLs: res.activeChaosTTLs,
        version: this.state.version + 1,
      };
      this.scheduleDemoExpiry();
      this.stepDemo();
      return res.desiredState;
    }
    const res = await this.api.injectChaos(nodeId, routeId, chaos, durationMs);
    this.state = {
      ...this.state,
      desiredByNode: { ...this.state.desiredByNode, [nodeId]: res.desiredState },
      version: this.state.version + 1,
    };
    this.emit();
    void this.refreshMetadata();
    return res.desiredState;
  }

  async clearChaos(nodeId: string, routeId: string): Promise<DesiredState> {
    return this.injectChaos(nodeId, routeId, ChaosPolicy.create({ enabled: false }), 0);
  }

  async upsertRoute(
    nodeId: string,
    route: ProxyRouteConfig,
    ttlMs = 0,
  ): Promise<DesiredState> {
    if (this.demoSource) {
      const res = this.demoSource.upsertRoute(nodeId, route, ttlMs);
      this.state = {
        ...this.state,
        desiredByNode: { ...this.state.desiredByNode, [nodeId]: res.desiredState },
        activeChaosTTLs: res.activeChaosTTLs,
        version: this.state.version + 1,
      };
      this.scheduleDemoExpiry();
      this.stepDemo();
      return res.desiredState;
    }
    const res = await this.api.upsertRoute(nodeId, route, ttlMs);
    this.state = {
      ...this.state,
      desiredByNode: { ...this.state.desiredByNode, [nodeId]: res.desiredState },
      version: this.state.version + 1,
    };
    this.emit();
    void this.refreshMetadata();
    return res.desiredState;
  }

  async deleteRoute(nodeId: string, routeId: string): Promise<DesiredState> {
    if (this.demoSource) {
      const res = this.demoSource.deleteRoute(nodeId, routeId);
      this.state = {
        ...this.state,
        desiredByNode: { ...this.state.desiredByNode, [nodeId]: res.desiredState },
        activeChaosTTLs: res.activeChaosTTLs,
        version: this.state.version + 1,
      };
      this.scheduleDemoExpiry();
      this.stepDemo();
      return res.desiredState;
    }
    const ds = await this.api.deleteRoute(nodeId, routeId);
    this.state = {
      ...this.state,
      desiredByNode: { ...this.state.desiredByNode, [nodeId]: ds },
      version: this.state.version + 1,
    };
    this.emit();
    return ds;
  }

  async upsertSandbox(nodeId: string, sandbox: SandboxSpec): Promise<DesiredState> {
    if (this.demoSource) {
      const ds = this.demoSource.upsertSandbox(nodeId, sandbox);
      this.state = {
        ...this.state,
        desiredByNode: { ...this.state.desiredByNode, [nodeId]: ds },
        version: this.state.version + 1,
      };
      this.stepDemo();
      return ds;
    }
    const ds = await this.api.upsertSandbox(nodeId, sandbox);
    this.state = {
      ...this.state,
      desiredByNode: { ...this.state.desiredByNode, [nodeId]: ds },
      version: this.state.version + 1,
    };
    this.emit();
    return ds;
  }

  async deleteSandbox(nodeId: string, sandboxId: string): Promise<DesiredState> {
    if (this.demoSource) {
      const ds = this.demoSource.deleteSandbox(nodeId, sandboxId);
      this.state = {
        ...this.state,
        desiredByNode: { ...this.state.desiredByNode, [nodeId]: ds },
        version: this.state.version + 1,
      };
      this.stepDemo();
      return ds;
    }
    const ds = await this.api.deleteSandbox(nodeId, sandboxId);
    this.state = {
      ...this.state,
      desiredByNode: { ...this.state.desiredByNode, [nodeId]: ds },
      version: this.state.version + 1,
    };
    this.emit();
    return ds;
  }

  async sendSandboxSignal(
    nodeId: string,
    sandboxId: string,
    signal: SandboxSignalName,
  ): Promise<void> {
    if (this.demoSource) {
      this.demoSource.sendSandboxSignal(nodeId, sandboxId, signal);
      this.stepDemo();
      return;
    }
    await this.api.sendSandboxSignal(nodeId, sandboxId, signal);
  }

  private stepDemo(): void {
    if (!this.demoSource) return;
    const batch = this.demoSource.tick();
    this.applyDemoTick(batch, true);
    if (batch.ttlExpired) {
      this.scheduleDemoExpiry();
    }
  }

  private scheduleDemoExpiry(): void {
    if (this.demoExpiryTimer !== null) {
      clearTimeout(this.demoExpiryTimer);
      this.demoExpiryTimer = null;
    }
    if (!this.demoSource || !this.started) return;
    const nextMs = this.demoSource.nextExpirationMs();
    if (nextMs === null) return;
    const delayMs = Math.max(10, nextMs - Date.now() + 5);
    this.demoExpiryTimer = setTimeout(() => {
      this.demoExpiryTimer = null;
      this.stepDemo();
      this.scheduleDemoExpiry();
    }, delayMs);
  }

  private applyDemoTick(batch: DemoTickOutput, shouldEmit: boolean): void {
    let ringsByNode = this.state.ringsByNode;
    let framesByNode = this.state.framesByNode;
    let flowsByNode = this.state.flowsByNode;
    let selectedNodeId = this.state.selectedNodeId;

    for (const frame of batch.frames) {
      const nodeId = frame.nodeId;
      let rings = ringsByNode[nodeId];
      if (!rings) {
        rings = new TelemetryRingSet(this.ringCapacity);
        ringsByNode = { ...ringsByNode, [nodeId]: rings };
      }
      rings.pushFrame(frame);

      if (frame.proxyFlows.length > 0) {
        const prev = flowsByNode[nodeId] ?? [];
        const merged = [...frame.proxyFlows.slice().reverse(), ...prev].slice(0, MAX_FLOWS_PER_NODE);
        flowsByNode = { ...flowsByNode, [nodeId]: merged };
      }

      framesByNode = { ...framesByNode, [nodeId]: frame };
      selectedNodeId = selectedNodeId ?? nodeId;
    }

    const nowMs = Date.now();
    const prevNodes = this.state.nodes;
    const nodesStructChanged =
      prevNodes.length !== batch.nodes.length ||
      batch.nodes.some((n, idx) => {
        const p = prevNodes[idx];
        return (
          !p ||
          p.nodeId !== n.nodeId ||
          p.connected !== n.connected ||
          p.appliedGeneration !== n.appliedGeneration ||
          p.activeRoutes !== n.activeRoutes ||
          p.activeSandboxes !== n.activeSandboxes
        );
      });
    const nextNodes =
      nodesStructChanged || nowMs - this.lastDemoNodesSyncMs >= 1000
        ? ((this.lastDemoNodesSyncMs = nowMs), batch.nodes)
        : prevNodes;

    const prevTTLs = this.state.activeChaosTTLs;
    let nextTTLs = prevTTLs;
    if (batch.activeChaosTTLs.length === 0) {
      nextTTLs = prevTTLs.length === 0 ? prevTTLs : EMPTY_TTLS;
    } else {
      const ttlSetChanged =
        prevTTLs.length !== batch.activeChaosTTLs.length ||
        batch.activeChaosTTLs.some((t, idx) => {
          const p = prevTTLs[idx];
          return !p || p.node_id !== t.node_id || p.route_id !== t.route_id;
        });
      if (ttlSetChanged || batch.ttlExpired || nowMs - this.lastDemoTtlSyncMs >= 1000) {
        this.lastDemoTtlSyncMs = nowMs;
        nextTTLs = batch.activeChaosTTLs;
      }
    }

    this.state = {
      ...this.state,
      selectedNodeId,
      nodes: nextNodes,
      framesByNode,
      ringsByNode,
      flowsByNode,
      desiredByNode: batch.desiredByNode,
      activeChaosTTLs: nextTTLs,
      version: this.state.version + 1,
    };

    if (shouldEmit) {
      this.emit();
    }
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
