import React, { useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import { useChaosActions, useFlows } from "@aegis/core";
import {
  faultBadge,
  formatBytes,
  formatDurationNs,
  padLeft,
  padRight,
  protocolLabel,
} from "../format.js";

const MAX_VISIBLE_FLOWS = 14;

export interface FlowsProps {
  filterQuery: string;
  isActive: boolean;
}

export function Flows({ filterQuery, isActive }: FlowsProps): React.ReactElement {
  const { flows, routeStats } = useFlows();
  const { activeTTLs } = useChaosActions();
  const [offset, setOffset] = useState(0);

  const filteredFlows = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return flows;
    return flows.filter(
      (f) =>
        f.routeId.toLowerCase().includes(q) ||
        f.httpPath.toLowerCase().includes(q) ||
        f.httpMethod.toLowerCase().includes(q) ||
        f.sourceAddr.toLowerCase().includes(q) ||
        f.destAddr.toLowerCase().includes(q) ||
        String(f.httpStatus).includes(q),
    );
  }, [flows, filterQuery]);

  useInput(
    (input, key) => {
      if (key.downArrow || input === "j") {
        setOffset((o) => Math.min(Math.max(0, filteredFlows.length - MAX_VISIBLE_FLOWS), o + 1));
      } else if (key.upArrow || input === "k") {
        setOffset((o) => Math.max(0, o - 1));
      }
    },
    { isActive },
  );

  const ttlByRoute = new Map(activeTTLs.map((t) => [t.route_id, t]));
  const clampedOffset = Math.min(offset, Math.max(0, filteredFlows.length - MAX_VISIBLE_FLOWS));
  const visibleFlows = filteredFlows.slice(clampedOffset, clampedOffset + MAX_VISIBLE_FLOWS);

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
        <Text bold color="cyan">
          CHAOS PROXY ROUTES ({routeStats.length})
        </Text>
        <Text bold dimColor>
          {`${padRight("ROUTE", 14)} ${padRight("PROTO", 8)} ${padRight("LISTEN -> UPSTREAM", 34)} ${padLeft("REQS", 8)} ${padLeft("FAULTS", 8)} ${padLeft("DROPS", 7)} CHAOS TTL`}
        </Text>
        {routeStats.length === 0 ? (
          <Text dimColor>No proxy routes active.</Text>
        ) : (
          routeStats.map((r) => {
            const ttl = ttlByRoute.get(r.routeId);
            return (
              <Text key={r.routeId} wrap="truncate-end">
                {`${padRight(r.routeId, 14)} ${padRight(protocolLabel(r.protocol), 8)} ${padRight(`${r.listenAddr} -> ${r.upstreamAddr}`, 34)} ${padLeft(r.totalRequests, 8)} `}
                <Text color={Number(r.faultsInjected) > 0 ? "yellow" : undefined}>
                  {padLeft(r.faultsInjected, 8)}
                </Text>{" "}
                <Text color={Number(r.droppedConnections) > 0 ? "red" : undefined}>
                  {padLeft(r.droppedConnections, 7)}
                </Text>{" "}
                <Text color={ttl ? "yellow" : "gray"}>
                  {ttl ? `${(ttl.remaining_ms / 1000).toFixed(1)}s` : "-"}
                </Text>
              </Text>
            );
          })
        )}
      </Box>

      <Box flexDirection="column" borderStyle="round" borderColor="magenta" paddingX={1}>
        <Box justifyContent="space-between">
          <Text bold color="magenta">
            LIVE L4/L7 PROXY FLOWS ({filteredFlows.length})
          </Text>
          <Text dimColor>[↑/↓] scroll | [c] inject chaos</Text>
        </Box>
        <Text bold dimColor>
          {`${padRight("FAULT", 9)} ${padRight("ROUTE", 12)} ${padRight("SRC -> DST", 30)} ${padRight("HTTP", 18)} ${padLeft("LATENCY", 9)} BYTES`}
        </Text>
        {visibleFlows.length === 0 ? (
          <Text dimColor>No proxy flow events captured yet.</Text>
        ) : (
          visibleFlows.map((f, idx) => {
            const badge = faultBadge(f.injectedFault, f.dropped, f.httpStatus);
            const endpoint = `${f.sourceAddr}:${f.sourcePort} -> ${f.destAddr}:${f.destPort}`;
            const httpDesc = f.httpMethod
              ? `${f.httpMethod} ${f.httpPath || "/"} (${f.httpStatus || "-"})`
              : protocolLabel(f.protocol);
            return (
              <Text key={`${f.flowId}-${f.timestampNs}-${idx}`} wrap="truncate-end">
                <Text bold color={badge.color}>
                  {padRight(badge.label, 9)}
                </Text>{" "}
                {`${padRight(f.routeId, 12)} ${padRight(endpoint, 30)} ${padRight(httpDesc, 18)} ${padLeft(formatDurationNs(f.latencyNs), 9)} ${formatBytes(Number(f.bytesIn) + Number(f.bytesOut))}`}
              </Text>
            );
          })
        )}
      </Box>
    </Box>
  );
}
