import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToString } from "ink";
import {
  AegisProvider,
  AegisTelemetryStore,
  FaultType,
  ProcessState,
  ProxyProtocol,
  SandboxLifecycleState,
  TelemetryFrame,
} from "@aegis/core";
import { App } from "./App.js";
import { formatBytes, formatDurationNs, formatGaugeBar } from "./format.js";

function makeSampleStore(): AegisTelemetryStore {
  const store = new AegisTelemetryStore({ hubUrl: "http://127.0.0.1:18080" });
  store.ingestFrame(
    TelemetryFrame.create({
      nodeId: "arch-node-1",
      hostname: "arch-dev",
      kernelVersion: "7.3.6-arch1-1",
      seq: "99",
      timestampNs: "1700000000000000000",
      host: {
        cpuUsagePercent: 48.2,
        memTotalBytes: String(16 * 1024 * 1024 * 1024),
        memAvailableBytes: String(8 * 1024 * 1024 * 1024),
        loadAvg1m: 1.42,
        loadAvg5m: 1.15,
        loadAvg15m: 0.98,
        uptimeSecs: "3661",
        numCpus: 8,
        psiCpu: { someAvg10: 0.45, someAvg60: 0.2, fullAvg10: 0, fullAvg60: 0 },
      },
      processes: [
        {
          pid: 1234,
          ppid: 1,
          uid: 0,
          comm: "aegisd",
          cmdline: "/usr/bin/aegisd --hub grpc://127.0.0.1:9090",
          state: ProcessState.PROCESS_STATE_SLEEPING,
          numThreads: 4,
          cpuPercent: 1.8,
          rssBytes: String(5 * 1024 * 1024),
          ioReadBytes: "1024",
          ioWriteBytes: "2048",
          sandboxId: "",
        },
      ],
      proxyStats: [
        {
          routeId: "api-edge",
          listenAddr: ":8000",
          upstreamAddr: ":9000",
          protocol: ProxyProtocol.PROXY_PROTOCOL_HTTP,
          active: true,
          totalRequests: "42",
          faultsInjected: "3",
          droppedConnections: "1",
        },
      ],
      proxyFlows: [
        {
          flowId: "1",
          timestampNs: "1700000000000000000",
          routeId: "api-edge",
          protocol: ProxyProtocol.PROXY_PROTOCOL_HTTP,
          sourceAddr: "127.0.0.1",
          sourcePort: 54321,
          destAddr: "127.0.0.1",
          destPort: 9000,
          httpMethod: "GET",
          httpPath: "/healthz",
          httpStatus: 503,
          bytesIn: "120",
          bytesOut: "45",
          latencyNs: "250000000",
          injectedFault: FaultType.FAULT_TYPE_HTTP_ABORT,
        },
      ],
      sandboxes: [
        {
          sandboxId: "sb-worker",
          name: "worker",
          pid: 4321,
          state: SandboxLifecycleState.SANDBOX_LIFECYCLE_RUNNING,
          cgroupPath: "/sys/fs/cgroup/aegis/sb-worker",
          memoryCurrentBytes: String(16 * 1024 * 1024),
          memoryLimitBytes: String(64 * 1024 * 1024),
          cpuUsageUsec: "15000",
        },
      ],
      agentHealth: {
        rssBytes: String(5 * 1024 * 1024),
        collectionDurationUs: "310",
        droppedFrames: "0",
        appliedConfigGeneration: "3",
        appliedConfigHash: "abcdef1234567890",
        activeSandboxes: 1,
        activeProxyRoutes: 1,
      },
    }),
  );
  return store;
}

test("format helpers render expected strings", () => {
  assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MB");
  assert.equal(formatDurationNs(250_000_000), "250.00ms");
  assert.equal(formatGaugeBar(50, 10), "█████░░░░░");
});

test("Ink TUI views render Overview, Processes, Flows, and Sandboxes", () => {
  const store = makeSampleStore();

  const overview = renderToString(
    <AegisProvider store={store}>
      <App initialTab="overview" />
    </AegisProvider>,
    { columns: 120 },
  );
  assert.match(overview, /AEGIS-NET TUI/);
  assert.match(overview, /7\.3\.6-arch1-1/);
  assert.match(overview, /5\.0 MB/);

  const procs = renderToString(
    <AegisProvider store={store}>
      <App initialTab="processes" />
    </AegisProvider>,
    { columns: 120 },
  );
  assert.match(procs, /PROCESSES/);
  assert.match(procs, /aegisd/);

  const flows = renderToString(
    <AegisProvider store={store}>
      <App initialTab="flows" />
    </AegisProvider>,
    { columns: 120 },
  );
  assert.match(flows, /api-edge/);
  assert.match(flows, /ABORT503/);

  const sandboxes = renderToString(
    <AegisProvider store={store}>
      <App initialTab="sandboxes" />
    </AegisProvider>,
    { columns: 120 },
  );
  assert.match(sandboxes, /sb-worker/);
  assert.match(sandboxes, /RUNNING/);
});
