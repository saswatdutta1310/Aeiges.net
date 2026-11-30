import React from "react";
import { Box, Text } from "ink";
import { useChaosActions, useTelemetry } from "@aegis/core";
import {
  formatBytes,
  formatGaugeBar,
  formatSparkline,
  formatUptime,
} from "../format.js";

const RSS_BUDGET_BYTES = 8 * 1024 * 1024;

export function Overview(): React.ReactElement {
  const { nodeId, frame, rings } = useTelemetry();
  const { activeTTLs, desiredState } = useChaosActions(nodeId);

  if (!frame) {
    return (
      <Box borderStyle="round" borderColor="gray" paddingX={2} paddingY={1}>
        <Text color="yellow">
          Waiting for telemetry frames{nodeId ? ` from node "${nodeId}"` : ""}...
        </Text>
      </Box>
    );
  }

  const host = frame.host;
  const memTotal = Number(host?.memTotalBytes ?? "0");
  const memAvail = Number(host?.memAvailableBytes ?? "0");
  const memUsed = memTotal >= memAvail ? memTotal - memAvail : 0;
  const memPct = memTotal > 0 ? (memUsed / memTotal) * 100 : 0;
  const cpuPct = host?.cpuUsagePercent ?? 0;

  const swapTotal = Number(host?.swapTotalBytes ?? "0");
  const swapFree = Number(host?.swapFreeBytes ?? "0");
  const swapUsed = swapTotal >= swapFree ? swapTotal - swapFree : 0;
  const swapPct = swapTotal > 0 ? (swapUsed / swapTotal) * 100 : 0;

  const health = frame.agentHealth;
  const rssBytes = Number(health?.rssBytes ?? "0");
  const rssWithinBudget = rssBytes <= RSS_BUDGET_BYTES;

  return (
    <Box flexDirection="column" gap={1}>
      <Box gap={1}>
        <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} flexGrow={1}>
          <Text bold color="cyan">
            HOST TELEMETRY ({frame.hostname || frame.nodeId})
          </Text>
          <Text>
            Kernel: <Text bold>{frame.kernelVersion || "unknown"}</Text> | CPUs:{" "}
            <Text bold>{host?.numCpus ?? 0}</Text> | Uptime:{" "}
            <Text bold>{formatUptime(host?.uptimeSecs)}</Text>
          </Text>
          <Text>
            CPU  [{" "}
            <Text color={cpuPct > 85 ? "red" : cpuPct > 60 ? "yellow" : "green"}>
              {formatGaugeBar(cpuPct)}
            </Text>{" "}
            ] {cpuPct.toFixed(1)}%
          </Text>
          <Text>
            MEM  [{" "}
            <Text color={memPct > 85 ? "red" : memPct > 65 ? "yellow" : "blue"}>
              {formatGaugeBar(memPct)}
            </Text>{" "}
            ] {memPct.toFixed(1)}% ({formatBytes(memUsed)} / {formatBytes(memTotal)})
          </Text>
          <Text>
            SWAP [{" "}
            <Text color="magenta">{formatGaugeBar(swapPct)}</Text>{" "}
            ] {swapPct.toFixed(1)}% ({formatBytes(swapUsed)} / {formatBytes(swapTotal)})
          </Text>
          <Text>
            Load: <Text bold>{(host?.loadAvg1m ?? 0).toFixed(2)}</Text> /{" "}
            {(host?.loadAvg5m ?? 0).toFixed(2)} / {(host?.loadAvg15m ?? 0).toFixed(2)} | Run:{" "}
            {host?.procsRunning ?? "0"} Blk: {host?.procsBlocked ?? "0"}
          </Text>
          <Text>
            60s CPU: <Text color="green">{formatSparkline(rings?.cpuPercent, 32, 100)}</Text>
          </Text>
          <Text>
            60s MEM: <Text color="blue">{formatSparkline(rings?.memUsedPercent, 32, 100)}</Text>
          </Text>
        </Box>

        <Box flexDirection="column" borderStyle="round" borderColor="magenta" paddingX={1} flexGrow={1}>
          <Text bold color="magenta">
            PRESSURE STALL INFORMATION (/proc/pressure)
          </Text>
          <Text>
            CPU some10: [{formatGaugeBar(Math.min(100, (host?.psiCpu?.someAvg10 ?? 0) * 10), 16)}]{" "}
            {(host?.psiCpu?.someAvg10 ?? 0).toFixed(2)}% (avg60 {(host?.psiCpu?.someAvg60 ?? 0).toFixed(2)}%)
          </Text>
          <Text>
            MEM some10: [{formatGaugeBar(Math.min(100, (host?.psiMemory?.someAvg10 ?? 0) * 10), 16)}]{" "}
            {(host?.psiMemory?.someAvg10 ?? 0).toFixed(2)}% (full10 {(host?.psiMemory?.fullAvg10 ?? 0).toFixed(2)}%)
          </Text>
          <Text>
            I/O some10: [{formatGaugeBar(Math.min(100, (host?.psiIo?.someAvg10 ?? 0) * 10), 16)}]{" "}
            {(host?.psiIo?.someAvg10 ?? 0).toFixed(2)}% (full10 {(host?.psiIo?.fullAvg10 ?? 0).toFixed(2)}%)
          </Text>
          <Text>
            60s PSI: <Text color="magenta">{formatSparkline(rings?.psiCpuSome, 28)}</Text>
          </Text>
          <Box marginTop={1} flexDirection="column">
            <Text bold color="green">
              AGENT HEALTH (aegisd &lt;8 MB RSS target)
            </Text>
            <Text>
              RSS:{" "}
              <Text bold color={rssWithinBudget ? "green" : "red"}>
                {formatBytes(rssBytes)}
              </Text>{" "}
              | Scan: {health?.collectionDurationUs ?? "0"} us | Dropped Frames:{" "}
              <Text color={Number(health?.droppedFrames ?? 0) > 0 ? "red" : "green"}>
                {health?.droppedFrames ?? "0"}
              </Text>
            </Text>
            <Text>
              Config Gen: applied={health?.appliedConfigGeneration ?? "0"} / desired=
              {desiredState?.generation ?? "0"} | Hash:{" "}
              {(health?.appliedConfigHash || "-").slice(0, 12)}
            </Text>
            <Text>
              Active Routes: {health?.activeProxyRoutes ?? frame.proxyStats.length} | Active Sandboxes:{" "}
              {health?.activeSandboxes ?? frame.sandboxes.length} | Seq: {frame.seq}
            </Text>
          </Box>
        </Box>
      </Box>

      {activeTTLs.length > 0 && (
        <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column">
          <Text bold color="yellow">
            ACTIVE AUTO-REVERTING CHAOS RULES
          </Text>
          {activeTTLs.map((t) => (
            <Text key={`${t.node_id}:${t.route_id}`}>
              • Route <Text bold>{t.route_id}</Text> reverts in{" "}
              <Text color="yellow">{(t.remaining_ms / 1000).toFixed(1)}s</Text>
            </Text>
          ))}
        </Box>
      )}
    </Box>
  );
}
