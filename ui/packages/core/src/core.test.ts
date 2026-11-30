import assert from "node:assert/strict";
import test from "node:test";
import {
  AegisTelemetryStore,
  DEFAULT_RING_CAPACITY,
  Float64RingBuffer,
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
  assert.equal(snap.selectedNodeId, "node-a");
  assert.equal(snap.framesByNode["node-a"]?.seq, "1");
  assert.equal(snap.ringsByNode["node-a"]?.cpuPercent.latest(), 60);
});
