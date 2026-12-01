import assert from "node:assert/strict";
import test from "node:test";
import {
  AegisTelemetryStore,
  ChaosPolicy,
  DEFAULT_RING_CAPACITY,
  DemoTelemetrySource,
  FaultType,
  Float64RingBuffer,
  HubApiClient,
  HubApiError,
  TelemetryFrame,
  TelemetryRingSet,
  buildWsUrl,
  decodeTelemetryPayload,
} from "./index.js";

test("Float64RingBuffer wraps cleanly at capacity 600", () => {
  assert.equal(DEFAULT_RING_CAPACITY, 600);
  const ring = new Float64RingBuffer(4);
  ring.push(10);
  ring.push(20);
  ring.push(30);
  ring.push(40);
  ring.push(50);

  assert.equal(ring.length, 4);
  assert.deepEqual(ring.toArray(), [20, 30, 40, 50]);
  assert.equal(ring.latest(), 50);

  const scratch = new Float64Array(4);
  const written = ring.copyTo(scratch);
  assert.equal(written, 4);
  assert.deepEqual(Array.from(scratch), [20, 30, 40, 50]);
});

test("decodeTelemetryPayload handles binary protobuf and JSON fallback", async () => {
  const original = TelemetryFrame.create({
    nodeId: "arch-1",
    hostname: "arch-host",
    seq: "42",
    timestampNs: "1700000000000000000",
    host: {
      cpuUsagePercent: 37.5,
      memTotalBytes: "1000",
      memAvailableBytes: "250",
      loadAvg1m: 1.5,
      psiCpu: { someAvg10: 0.25, someAvg60: 0.1, fullAvg10: 0, fullAvg60: 0 },
    },
  });

  const binary = TelemetryFrame.encode(original).finish();
  const fromBin = await decodeTelemetryPayload(binary);
  assert.equal(fromBin.nodeId, "arch-1");
  assert.equal(fromBin.seq, "42");
  assert.equal(fromBin.host?.cpuUsagePercent, 37.5);

  const jsonStr = JSON.stringify(TelemetryFrame.toJSON(original));
  const fromJson = await decodeTelemetryPayload(jsonStr);
  assert.equal(fromJson.nodeId, "arch-1");
  assert.equal(fromJson.host?.memAvailableBytes, "250");

  assert.equal(buildWsUrl("ws://127.0.0.1:8080/ws", "json", "arch-1"), "ws://127.0.0.1:8080/ws?format=json&node=arch-1");
  assert.equal(buildWsUrl("ws://127.0.0.1:8080/ws", "protobuf"), "ws://127.0.0.1:8080/ws");
  assert.equal(
    buildWsUrl("ws://127.0.0.1:8080/ws", "protobuf", undefined, "secret-123"),
    "ws://127.0.0.1:8080/ws?token=secret-123",
  );
  assert.equal(
    buildWsUrl("ws://127.0.0.1:8080/ws", "json", "arch-1", "secret-123"),
    "ws://127.0.0.1:8080/ws?format=json&node=arch-1&token=secret-123",
  );
});

test("TelemetryRingSet and AegisTelemetryStore ingest frames into typed arrays", () => {
  const rings = new TelemetryRingSet(600);
  const store = new AegisTelemetryStore({ hubUrl: "http://127.0.0.1:18080" });
  const frame = TelemetryFrame.create({
    nodeId: "node-a",
    hostname: "host-a",
    seq: "1",
    timestampNs: "1700000000000000000",
    host: {
      cpuUsagePercent: 60,
      memTotalBytes: "2000",
      memAvailableBytes: "500",
      loadAvg1m: 2.1,
    },
    agentHealth: {
      rssBytes: "4194304",
      collectionDurationUs: "450",
      droppedFrames: "0",
      appliedConfigGeneration: "2",
      appliedConfigHash: "deadbeef",
      activeSandboxes: 1,
      activeProxyRoutes: 2,
    },
  });

  rings.pushFrame(frame);
  const [ts, cpu, mem] = rings.getChartSeries();
  assert.equal(ts.length, 1);
  assert.equal(cpu[0], 60);
  assert.equal(mem[0], 75);

  store.ingestFrame(frame);
  const snap = store.getSnapshot();
  assert.equal(snap.isDemoMode, false);
  assert.equal(snap.selectedNodeId, "node-a");
  assert.equal(snap.framesByNode["node-a"]?.seq, "1");
  assert.equal(snap.ringsByNode["node-a"]?.cpuPercent.latest(), 60);
});

test("DemoTelemetrySource produces multi-node TelemetryFrames with processes, sockets, routes, and sandboxes", () => {
  const sim = new DemoTelemetrySource(1_700_000_000_000);
  const out = sim.tick(1_700_000_000_100);

  assert.equal(out.nodes.length, 3);
  assert.equal(out.frames.length, 3);
  const primary = out.frames[0]!;
  assert.ok(primary.host);
  assert.ok(primary.host.cpuUsagePercent > 0);
  assert.ok(primary.processes.length >= 6);
  assert.ok(primary.sockets.length >= 4);
  assert.ok(primary.proxyStats.length >= 2);
  assert.ok(primary.proxyFlows.length >= 2);
  assert.ok(primary.sandboxes.length >= 1);
  assert.ok(Number(primary.agentHealth?.rssBytes) < 8 * 1024 * 1024);
});

test("AegisTelemetryStore demo mode runs without WebSocket and auto-reverts chaos TTL", async () => {
  const store = new AegisTelemetryStore({ demo: true, demoTickMs: 25 });
  store.start();

  try {
    const initial = store.getSnapshot();
    assert.equal(initial.isDemoMode, true);
    assert.equal(initial.connectionStatus, "connected");
    assert.equal(initial.nodes.length, 3);
    assert.ok(initial.selectedNodeId);

    const nodeId = initial.selectedNodeId;
    const rings = initial.ringsByNode[nodeId];
    assert.ok(rings && rings.timestampsSec.length >= 60);

    const routeId = initial.desiredByNode[nodeId]?.proxyRoutes[0]?.routeId;
    assert.ok(routeId);

    await store.injectChaos(
      nodeId,
      routeId,
      ChaosPolicy.create({
        enabled: true,
        latency: { probability: 1, delayMs: 250, jitterMs: 10 },
        httpFault: { probability: 0.5, statusCode: 503, body: "chaos", matchPathPrefix: "", matchMethods: [] },
      }),
      120,
    );

    const duringChaos = store.getSnapshot();
    const route = duringChaos.desiredByNode[nodeId]?.proxyRoutes.find((r) => r.routeId === routeId);
    assert.equal(route?.chaos?.enabled, true);
    assert.equal(duringChaos.activeChaosTTLs.length, 1);
    const recentRouteFlows = (duringChaos.flowsByNode[nodeId] ?? []).filter((f) => f.routeId === routeId);
    assert.ok(
      recentRouteFlows.some(
        (f) => f.injectedFault === FaultType.FAULT_TYPE_LATENCY || f.injectedFault === FaultType.FAULT_TYPE_HTTP_ABORT,
      ),
    );

    await new Promise((resolve) => setTimeout(resolve, 220));

    const afterTTL = store.getSnapshot();
    const revertedRoute = afterTTL.desiredByNode[nodeId]?.proxyRoutes.find((r) => r.routeId === routeId);
    assert.equal(revertedRoute?.chaos?.enabled, false);
    assert.equal(afterTTL.activeChaosTTLs.length, 0);
  } finally {
    store.stop();
  }
});

test("HubApiClient sends Bearer token and surfaces clear 401 and 400 HubApiErrors", async () => {
  const originalFetch = globalThis.fetch;
  let capturedAuth: string | null = null;

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    capturedAuth = headers.get("Authorization");
    if (capturedAuth === "Bearer bad-token") {
      return new Response(JSON.stringify({ error: "invalid bearer token" }), {
        status: 401,
        statusText: "Unauthorized",
      });
    }
    if (capturedAuth === "Bearer good-token") {
      return new Response(JSON.stringify({ error: "latency.probability (1.5) must be within [0, 1]" }), {
        status: 400,
        statusText: "Bad Request",
      });
    }
    return new Response(JSON.stringify({ nodes: [] }), { status: 200 });
  }) as typeof fetch;

  try {
    const badClient = new HubApiClient("http://127.0.0.1:8080", "bad-token");
    await assert.rejects(
      () => badClient.listNodes(),
      (err: unknown) => {
        assert.ok(err instanceof HubApiError);
        assert.equal(err.status, 401);
        assert.match(err.message, /401/);
        assert.match(err.message, /invalid bearer token/);
        return true;
      },
    );
    assert.equal(capturedAuth, "Bearer bad-token");

    const goodClient = new HubApiClient("http://127.0.0.1:8080", "good-token");
    await assert.rejects(
      () =>
        goodClient.injectChaos(
          "node-1",
          "api",
          ChaosPolicy.create({ enabled: true, latency: { probability: 1.5, delayMs: 100, jitterMs: 0 } }),
        ),
      (err: unknown) => {
        assert.ok(err instanceof HubApiError);
        assert.equal(err.status, 400);
        assert.match(err.message, /400/);
        assert.match(err.message, /latency\.probability/);
        return true;
      },
    );
    assert.equal(capturedAuth, "Bearer good-token");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
