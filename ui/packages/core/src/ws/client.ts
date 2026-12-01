import { TelemetryFrame } from "../gen/aegis/v1/telemetry.js";

export type WsFormat = "protobuf" | "json";
export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface WebSocketLike {
  binaryType: string;
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  close(code?: number, reason?: string): void;
}

export type WebSocketConstructor = new (url: string) => WebSocketLike;

export interface AegisWsClientOptions {
  url: string;
  format?: WsFormat;
  nodeFilter?: string;
  authToken?: string;
  fallbackToJsonOnDecodeError?: boolean;
  initialReconnectMs?: number;
  maxReconnectMs?: number;
  jitterRatio?: number;
  WebSocketImpl?: WebSocketConstructor;
  onFrame: (frame: TelemetryFrame) => void;
  onStatusChange?: (status: ConnectionStatus, detail?: string) => void;
}

export function buildWsUrl(
  baseUrl: string,
  format: WsFormat,
  nodeFilter?: string,
  authToken?: string,
): string {
  const parsed = new URL(baseUrl);
  if (format === "json") {
    parsed.searchParams.set("format", "json");
  } else {
    parsed.searchParams.delete("format");
  }
  if (nodeFilter) {
    parsed.searchParams.set("node", nodeFilter);
  } else {
    parsed.searchParams.delete("node");
  }
  const trimmedToken = authToken?.trim();
  if (trimmedToken) {
    parsed.searchParams.set("token", trimmedToken);
  } else {
    parsed.searchParams.delete("token");
  }
  return parsed.toString();
}

export async function decodeTelemetryPayload(data: unknown): Promise<TelemetryFrame> {
  if (typeof data === "string") {
    return TelemetryFrame.fromJSON(JSON.parse(data));
  }
  if (data instanceof Uint8Array) {
    return TelemetryFrame.decode(data);
  }
  if (data instanceof ArrayBuffer) {
    return TelemetryFrame.decode(new Uint8Array(data));
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    const buf = await data.arrayBuffer();
    return TelemetryFrame.decode(new Uint8Array(buf));
  }
  if (ArrayBuffer.isView(data)) {
    return TelemetryFrame.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  throw new Error(`Unsupported WebSocket payload type: ${typeof data}`);
}

/**
 * Auto-reconnecting binary Protobuf WebSocket client with exponential backoff
 * and automatic JSON fallback (`?format=json`).
 */
export class AegisWsClient {
  private readonly baseUrl: string;
  private activeFormat: WsFormat;
  private readonly nodeFilter?: string;
  private readonly authToken?: string;
  private readonly fallbackToJson: boolean;
  private readonly initialReconnectMs: number;
  private readonly maxReconnectMs: number;
  private readonly jitterRatio: number;
  private readonly WebSocketCtor: WebSocketConstructor;
  private readonly onFrame: (frame: TelemetryFrame) => void;
  private readonly onStatusChange?: (status: ConnectionStatus, detail?: string) => void;

  private ws: WebSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private stopped = true;
  private consecutiveDecodeErrors = 0;
  private status: ConnectionStatus = "disconnected";

  constructor(opts: AegisWsClientOptions) {
    const ctor = opts.WebSocketImpl ?? (globalThis.WebSocket as unknown as WebSocketConstructor | undefined);
    if (!ctor) {
      throw new Error("No WebSocket implementation found on globalThis; provide WebSocketImpl");
    }
    this.baseUrl = opts.url;
    this.activeFormat = opts.format ?? "protobuf";
    this.nodeFilter = opts.nodeFilter;
    this.authToken = opts.authToken?.trim() || undefined;
    this.fallbackToJson = opts.fallbackToJsonOnDecodeError ?? true;
    this.initialReconnectMs = opts.initialReconnectMs ?? 250;
    this.maxReconnectMs = opts.maxReconnectMs ?? 15_000;
    this.jitterRatio = opts.jitterRatio ?? 0.2;
    this.WebSocketCtor = ctor;
    this.onFrame = opts.onFrame;
    this.onStatusChange = opts.onStatusChange;
  }

  get currentStatus(): ConnectionStatus {
    return this.status;
  }

  get currentFormat(): WsFormat {
    return this.activeFormat;
  }

  connect(): void {
    this.stopped = false;
    this.clearReconnectTimer();
    this.openSocket();
  }

  disconnect(): void {
    this.stopped = true;
    this.clearReconnectTimer();
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      this.ws.onclose = null;
      try {
        this.ws.close(1000, "client disconnect");
      } catch {
        // ignore close errors during teardown
      }
      this.ws = null;
    }
    this.setStatus("disconnected");
  }

  private openSocket(): void {
    if (this.stopped) {
      return;
    }
    const targetUrl = buildWsUrl(this.baseUrl, this.activeFormat, this.nodeFilter, this.authToken);
    this.setStatus(this.attempt === 0 ? "connecting" : "reconnecting");

    let sock: WebSocketLike;
    try {
      sock = new this.WebSocketCtor(targetUrl);
    } catch (err) {
      this.scheduleReconnect(err instanceof Error ? err.message : String(err));
      return;
    }

    sock.binaryType = "arraybuffer";
    this.ws = sock;

    sock.onopen = () => {
      if (this.stopped || this.ws !== sock) {
        return;
      }
      this.attempt = 0;
      this.consecutiveDecodeErrors = 0;
      this.setStatus("connected");
    };

    sock.onmessage = (ev: { data: unknown }) => {
      if (this.stopped || this.ws !== sock) {
        return;
      }
      void this.handleMessage(ev.data);
    };

    sock.onerror = () => {
      // onclose handles reconnect scheduling
    };

    sock.onclose = (ev) => {
      if (this.ws === sock) {
        this.ws = null;
      }
      if (this.stopped) {
        return;
      }
      const detail = ev?.reason || (ev?.code ? `ws closed (${ev.code})` : "ws closed");
      this.scheduleReconnect(detail);
    };
  }

  private async handleMessage(data: unknown): Promise<void> {
    try {
      const frame = await decodeTelemetryPayload(data);
      this.consecutiveDecodeErrors = 0;
      this.onFrame(frame);
    } catch (err) {
      this.consecutiveDecodeErrors++;
      const msg = err instanceof Error ? err.message : String(err);
      if (this.fallbackToJson && this.activeFormat === "protobuf" && this.consecutiveDecodeErrors >= 3) {
        this.activeFormat = "json";
        this.consecutiveDecodeErrors = 0;
        this.setStatus("reconnecting", `protobuf decode error (${msg}); falling back to ?format=json`);
        if (this.ws) {
          try {
            this.ws.close(1002, "fallback to json");
          } catch {
            // ignore
          }
        }
      }
    }
  }

  private scheduleReconnect(detail?: string): void {
    if (this.stopped) {
      return;
    }
    this.clearReconnectTimer();
    const exp = Math.min(this.maxReconnectMs, this.initialReconnectMs * Math.pow(2, this.attempt));
    const jitter = exp * this.jitterRatio * (Math.random() * 2 - 1);
    const delayMs = Math.max(50, Math.round(exp + jitter));
    this.attempt++;
    this.setStatus("reconnecting", detail);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setStatus(status: ConnectionStatus, detail?: string): void {
    this.status = status;
    this.onStatusChange?.(status, detail);
  }
}
