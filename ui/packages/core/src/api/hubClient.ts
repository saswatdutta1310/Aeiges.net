import {
  ChaosPolicy,
  DesiredState,
  NodeSummary,
  ProxyRouteConfig,
  SandboxSpec,
} from "../gen/aegis/v1/control.js";
import { ProxyFlowEvent, TelemetryFrame } from "../gen/aegis/v1/telemetry.js";

export type SandboxSignalName = "START" | "STOP" | "KILL" | "RESTART";

export interface ChaosTTLInfo {
  node_id: string;
  route_id: string;
  expires_at_ns: number;
  remaining_ms: number;
}

export interface ChaosMutationResult {
  desiredState: DesiredState;
  expiresAtNs: number;
}

export class HubApiError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, detail: string, message?: string) {
    super(message ?? detail);
    this.name = "HubApiError";
    this.status = status;
    this.detail = detail;
  }
}

export class HubApiClient {
  private readonly baseUrl: string;
  private readonly authToken?: string;

  constructor(baseUrl: string, authToken?: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    const trimmed = authToken?.trim();
    this.authToken = trimmed ? trimmed : undefined;
  }

  async listNodes(): Promise<NodeSummary[]> {
    const data = await this.requestJson<{ nodes?: unknown[] }>("/api/v1/nodes");
    return (data.nodes ?? []).map((item) => NodeSummary.fromJSON(item));
  }

  async getDesiredState(nodeId: string): Promise<DesiredState> {
    const data = await this.requestJson<unknown>(`/api/v1/nodes/${encodeURIComponent(nodeId)}/desired`);
    return DesiredState.fromJSON(data);
  }

  async queryFlows(nodeId: string, limit = 100): Promise<ProxyFlowEvent[]> {
    const data = await this.requestJson<{ flows?: unknown[] }>(
      `/api/v1/nodes/${encodeURIComponent(nodeId)}/flows?limit=${limit}`,
    );
    return (data.flows ?? []).map((item) => ProxyFlowEvent.fromJSON(item));
  }

  async queryMetrics(nodeId: string, limit = 100): Promise<TelemetryFrame[]> {
    const data = await this.requestJson<{ metrics?: unknown[] }>(
      `/api/v1/nodes/${encodeURIComponent(nodeId)}/metrics?limit=${limit}`,
    );
    return (data.metrics ?? []).map((item) => TelemetryFrame.fromJSON(item));
  }

  async upsertRoute(
    nodeId: string,
    route: ProxyRouteConfig,
    ttlMs = 0,
  ): Promise<ChaosMutationResult> {
    const data = await this.requestJson<{ desired_state: unknown; expires_at_ns?: number }>(
      `/api/v1/nodes/${encodeURIComponent(nodeId)}/routes`,
      {
        method: "PUT",
        body: JSON.stringify({
          route: ProxyRouteConfig.toJSON(route),
          ttl_ms: ttlMs,
        }),
      },
    );
    return {
      desiredState: DesiredState.fromJSON(data.desired_state),
      expiresAtNs: data.expires_at_ns ?? 0,
    };
  }

  async deleteRoute(nodeId: string, routeId: string): Promise<DesiredState> {
    const data = await this.requestJson<unknown>(
      `/api/v1/nodes/${encodeURIComponent(nodeId)}/routes/${encodeURIComponent(routeId)}`,
      { method: "DELETE" },
    );
    return DesiredState.fromJSON(data);
  }

  async injectChaos(
    nodeId: string,
    routeId: string,
    chaos: ChaosPolicy,
    durationMs = 0,
  ): Promise<ChaosMutationResult> {
    const data = await this.requestJson<{ desired_state: unknown; expires_at_ns?: number }>(
      `/api/v1/nodes/${encodeURIComponent(nodeId)}/chaos`,
      {
        method: "POST",
        body: JSON.stringify({
          route_id: routeId,
          chaos: ChaosPolicy.toJSON(chaos),
          duration_ms: durationMs,
        }),
      },
    );
    return {
      desiredState: DesiredState.fromJSON(data.desired_state),
      expiresAtNs: data.expires_at_ns ?? 0,
    };
  }

  async activeChaos(): Promise<ChaosTTLInfo[]> {
    const data = await this.requestJson<{ active?: ChaosTTLInfo[] }>("/api/v1/chaos/active");
    return data.active ?? [];
  }

  async upsertSandbox(nodeId: string, sandbox: SandboxSpec): Promise<DesiredState> {
    const data = await this.requestJson<unknown>(
      `/api/v1/nodes/${encodeURIComponent(nodeId)}/sandboxes`,
      {
        method: "PUT",
        body: JSON.stringify(SandboxSpec.toJSON(sandbox)),
      },
    );
    return DesiredState.fromJSON(data);
  }

  async deleteSandbox(nodeId: string, sandboxId: string): Promise<DesiredState> {
    const data = await this.requestJson<unknown>(
      `/api/v1/nodes/${encodeURIComponent(nodeId)}/sandboxes/${encodeURIComponent(sandboxId)}`,
      { method: "DELETE" },
    );
    return DesiredState.fromJSON(data);
  }

  async sendSandboxSignal(
    nodeId: string,
    sandboxId: string,
    signal: SandboxSignalName,
  ): Promise<void> {
    await this.requestJson<unknown>(
      `/api/v1/nodes/${encodeURIComponent(nodeId)}/sandboxes/${encodeURIComponent(sandboxId)}/signal`,
      {
        method: "POST",
        body: JSON.stringify({ signal }),
      },
    );
  }

  private async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const authHeader: Record<string, string> = this.authToken
      ? { Authorization: `Bearer ${this.authToken}` }
      : {};
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...authHeader,
        ...(init?.headers ?? {}),
      },
    });
    const text = await res.text();
    if (!res.ok) {
      let detail = `${res.status} ${res.statusText}`;
      try {
        const parsed = JSON.parse(text) as { error?: string };
        if (parsed.error) detail = parsed.error;
      } catch {
        if (text) detail = text;
      }
      if (res.status === 401) {
        throw new HubApiError(
          401,
          detail,
          `Unauthorized (HTTP 401): ${detail}. Check your Hub Auth Token in settings.`,
        );
      }
      if (res.status === 400) {
        throw new HubApiError(400, detail, `Invalid input (HTTP 400): ${detail}`);
      }
      throw new HubApiError(res.status, detail, detail);
    }
    return text ? (JSON.parse(text) as T) : ({} as T);
  }
}
