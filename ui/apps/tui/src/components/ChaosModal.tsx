import React, { useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import { ChaosPolicy, useChaosActions, useFlows } from "@aegis/core";

interface ChaosPreset {
  id: string;
  label: string;
  buildPolicy: () => ChaosPolicy;
}

const CHAOS_PRESETS: ChaosPreset[] = [
  {
    id: "latency-250",
    label: "Latency +250ms (jitter 50ms, p=1.0)",
    buildPolicy: () =>
      ChaosPolicy.create({
        enabled: true,
        latency: { probability: 1.0, delayMs: 250, jitterMs: 50 },
      }),
  },
  {
    id: "http-503",
    label: "HTTP 503 Abort (p=0.5)",
    buildPolicy: () =>
      ChaosPolicy.create({
        enabled: true,
        httpFault: {
          probability: 0.5,
          statusCode: 503,
          body: "aegis chaos abort",
          matchPathPrefix: "",
          matchMethods: [],
        },
      }),
  },
  {
    id: "drop-rst",
    label: "TCP RST Drop (SO_LINGER, p=0.25)",
    buildPolicy: () =>
      ChaosPolicy.create({
        enabled: true,
        drop: { probability: 0.25, resetConnection: true },
      }),
  },
  {
    id: "throttle-64k",
    label: "Bandwidth Throttle (64 KB/s, burst 16 KB)",
    buildPolicy: () =>
      ChaosPolicy.create({
        enabled: true,
        throttle: { bytesPerSec: "65536", burstBytes: "16384" },
      }),
  },
  {
    id: "clear",
    label: "Clear All Chaos Faults",
    buildPolicy: () => ChaosPolicy.create({ enabled: false }),
  },
];

const TTL_OPTIONS = [
  { label: "10s", ms: 10_000 },
  { label: "30s", ms: 30_000 },
  { label: "60s", ms: 60_000 },
  { label: "Permanent", ms: 0 },
];

export interface ChaosModalProps {
  onClose: () => void;
}

export function ChaosModal({ onClose }: ChaosModalProps): React.ReactElement {
  const { desiredState, activeTTLs, injectChaos, clearChaos, busy, error } = useChaosActions();
  const { routeStats } = useFlows();

  const routeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const r of desiredState?.proxyRoutes ?? []) ids.add(r.routeId);
    for (const r of routeStats) ids.add(r.routeId);
    return Array.from(ids);
  }, [desiredState, routeStats]);

  const [routeIdx, setRouteIdx] = useState(0);
  const [presetIdx, setPresetIdx] = useState(0);
  const [ttlIdx, setTtlIdx] = useState(1); // 30s default
  const [statusMsg, setStatusMsg] = useState<string | undefined>();

  useInput((input, key) => {
    if (key.escape) {
      onClose();
      return;
    }
    if (key.upArrow || input === "k") {
      setPresetIdx((i) => (i - 1 + CHAOS_PRESETS.length) % CHAOS_PRESETS.length);
      return;
    }
    if (key.downArrow || input === "j") {
      setPresetIdx((i) => (i + 1) % CHAOS_PRESETS.length);
      return;
    }
    if (key.leftArrow || input === "h") {
      if (routeIds.length > 0) setRouteIdx((i) => (i - 1 + routeIds.length) % routeIds.length);
      return;
    }
    if (key.rightArrow || input === "l") {
      if (routeIds.length > 0) setRouteIdx((i) => (i + 1) % routeIds.length);
      return;
    }
    if (input === "t") {
      setTtlIdx((i) => (i + 1) % TTL_OPTIONS.length);
      return;
    }
    if (input === "x" && routeIds.length > 0) {
      const targetRoute = routeIds[routeIdx]!;
      void clearChaos(targetRoute).then((res) => {
        if (res) setStatusMsg(`Cleared chaos on ${targetRoute} (gen ${res.generation})`);
      });
      return;
    }
    if (key.return && routeIds.length > 0 && !busy) {
      const targetRoute = routeIds[routeIdx]!;
      const preset = CHAOS_PRESETS[presetIdx]!;
      const ttl = TTL_OPTIONS[ttlIdx]!;
      if (preset.id === "clear") {
        void clearChaos(targetRoute).then((res) => {
          if (res) setStatusMsg(`Cleared chaos on ${targetRoute} (gen ${res.generation})`);
        });
      } else {
        void injectChaos(targetRoute, preset.buildPolicy(), ttl.ms).then((res) => {
          if (res) {
            setStatusMsg(
              `Applied ${preset.id} on ${targetRoute} (TTL: ${ttl.label}, gen ${res.generation})`,
            );
          }
        });
      }
    }
  });

  const selectedRoute = routeIds[routeIdx];

  return (
    <Box
      flexDirection="column"
      borderStyle="double"
      borderColor="yellow"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="yellow">
        CHAOS INJECTION CONTROL (Esc close | ←/→ route | ↑/↓ fault | t TTL | Enter apply | x clear)
      </Text>

      <Box marginTop={1} gap={2}>
        <Text>
          Target Route:{" "}
          <Text bold color="cyan">
            {selectedRoute ?? "<no routes configured on node>"}
          </Text>
          {routeIds.length > 1 ? ` (${routeIdx + 1}/${routeIds.length})` : ""}
        </Text>
        <Text>
          Auto-Revert TTL:{" "}
          <Text bold color="magenta">
            {TTL_OPTIONS[ttlIdx]!.label}
          </Text>
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        {CHAOS_PRESETS.map((preset, idx) => {
          const active = idx === presetIdx;
          return (
            <Text key={preset.id} color={active ? "green" : undefined} bold={active}>
              {active ? "▸ " : "  "}
              {preset.label}
            </Text>
          );
        })}
      </Box>

      {activeTTLs.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text dimColor>Active Chaos TTLs:</Text>
          {activeTTLs.map((t) => (
            <Text key={`${t.node_id}:${t.route_id}`} color="yellow">
              • {t.route_id}: expires in {(t.remaining_ms / 1000).toFixed(1)}s
            </Text>
          ))}
        </Box>
      )}

      {busy && <Text color="cyan">Submitting desired state update...</Text>}
      {statusMsg && <Text color="green">{statusMsg}</Text>}
      {error && <Text color="red">Error: {error}</Text>}
    </Box>
  );
}
