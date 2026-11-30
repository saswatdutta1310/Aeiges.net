import { ChaosTTLInfo, HubApiClient, SandboxSignalName } from "../api/hubClient.js";
import { TelemetryRingSet } from "../buffers/ring.js";
import { ChaosPolicy, DesiredState, NodeSummary, ProxyRouteConfig } from "../gen/aegis/v1/control.js";
import { ProxyFlowEvent, TelemetryFrame } from "../gen/aegis/v1/telemetry.js";
import { AegisWsClient, ConnectionStatus, WsFormat } from "../ws/client.js";

const MAX_FLOWS_PER_NODE = 200;

export interface AegisStoreOptions {
  hubUrl?: string;
  wsUrl?: string;
  wsFormat?: WsFormat;
  nodeFilter?: string;
  ringCapacity?: number;
  pollIntervalMs?: number;
}

export interface AegisStoreSnapshot {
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
  readonly api: HubApiClient;
  private readonly wsClient: AegisWsClient;
  private readonly ringCapacity: number;
  private readonly pollIntervalMs: number;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private listeners = new Set<() => void>();
  private started = false;

  private state: AegisStoreSnapshot = {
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
    const hubUrl = (opts.hubUrl ?? "http://127.0.0.1:8080").replace(/\/+$/, "");
    const wsUrl = opts.wsUrl ?? deriveWsUrl(hubUrl);
    this.ringCapacity = opts.ringCapacity ?? 600;
    this.pollIntervalMs = opts.pollIntervalMs ?? 2000;
    this.api = new HubApiClient(hubUrl);
    if (opts.nodeFilter) {
      this.state.selectedNodeId = opts.nodeFilter;
    }

    this.wsClient = new AegisWsClient({
      url: wsUrl,
      format: opts.wsFormat ?? "protobuf",
      nodeFilter: opts.nodeFilter,
      onFrame: (frame) => this.ingestFrame(frame),
      onStatusChange: (status, detail) => {
        this.state = {
          ...this.state,
          connectionStatus: status,
          lastError: status === "connected" ? undefined : (detail ?? this.state.lastError),
          version: this.state.version + 1,
        };
        this.emit();
      },
    });
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.wsClient.connect();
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
    this.wsClient.disconnect();
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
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
        activeChaosTTLs: activeChaos,
        version: this.state.version + 1,
      };
      this.emit();

      if (selectedNodeId) {
        await this.refreshDesiredState(selectedNodeId);
      }
    } catch (err) {
      // REST polling errors shouldn't crash UI; keep WS telemetry flowing.
      this.state = {
        ...this.state,
        lastError: err instanceof Error ? err.message : String(err),
        version: this.state.version + 1,
      };
      this.emit();
    }
  }

  async refreshDesiredState(nodeId: string): Promise<void> {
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
    const ds = await this.api.deleteRoute(nodeId, routeId);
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
    await this.api.sendSandboxSignal(nodeId, sandboxId, signal);
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
