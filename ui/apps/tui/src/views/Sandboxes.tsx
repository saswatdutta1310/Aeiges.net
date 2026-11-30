import React, { useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import { SandboxSignalName, useSandboxes } from "@aegis/core";
import {
  formatBytes,
  formatGaugeBar,
  padLeft,
  padRight,
  sandboxStateInfo,
} from "../format.js";

export interface SandboxesProps {
  filterQuery: string;
  isActive: boolean;
}

export function Sandboxes({ filterQuery, isActive }: SandboxesProps): React.ReactElement {
  const { sandboxes, sendSignal, busy, error } = useSandboxes();
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [lastAction, setLastAction] = useState<string | undefined>();

  const filtered = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return sandboxes;
    return sandboxes.filter(
      (s) =>
        s.sandboxId.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        s.cgroupPath.toLowerCase().includes(q),
    );
  }, [sandboxes, filterQuery]);

  const safeIdx = filtered.length > 0 ? Math.min(selectedIdx, filtered.length - 1) : 0;

  useInput(
    (input, key) => {
      if (key.downArrow || input === "j") {
        if (filtered.length > 0) setSelectedIdx((i) => (i + 1) % filtered.length);
        return;
      }
      if (key.upArrow || input === "k") {
        if (filtered.length > 0) setSelectedIdx((i) => (i - 1 + filtered.length) % filtered.length);
        return;
      }
      if (filtered.length === 0 || busy) return;
      const target = filtered[safeIdx]!;
      let sig: SandboxSignalName | undefined;
      switch (input.toUpperCase()) {
        case "S":
          sig = "START";
          break;
        case "P":
          sig = "STOP";
          break;
        case "K":
          sig = "KILL";
          break;
        case "R":
          sig = "RESTART";
          break;
      }
      if (sig) {
        const chosen = sig;
        void sendSignal(target.sandboxId, chosen).then(() => {
          setLastAction(`Dispatched ${chosen} to sandbox "${target.sandboxId}"`);
        });
      }
    },
    { isActive },
  );

  return (
    <Box flexDirection="column" borderStyle="round" borderColor="green" paddingX={1}>
      <Box justifyContent="space-between">
        <Text bold color="green">
          CGROUPS V2 &amp; NAMESPACE SANDBOXES ({filtered.length})
        </Text>
        <Text dimColor>[↑/↓] select | [S]tart [P]stop [K]ill [R]estart</Text>
      </Box>

      <Text bold dimColor>
        {`  ${padRight("SANDBOX ID", 14)} ${padRight("NAME", 12)} ${padLeft("PID", 6)} ${padRight("STATE", 8)} ${padRight("MEMORY (cgroups v2)", 32)} ${padLeft("CPU", 10)} CGROUP`}
      </Text>

      {filtered.length === 0 ? (
        <Text dimColor>No sandboxes running or matching filter.</Text>
      ) : (
        filtered.map((sb, idx) => {
          const isSel = idx === safeIdx;
          const st = sandboxStateInfo(sb.state);
          const cur = Number(sb.memoryCurrentBytes ?? "0");
          const lim = Number(sb.memoryLimitBytes ?? "0");
          const pct = lim > 0 ? (cur / lim) * 100 : 0;
          const memCol =
            lim > 0
              ? `${formatGaugeBar(pct, 10)} ${formatBytes(cur)}/${formatBytes(lim)}`
              : `${formatBytes(cur)} / unlim`;
          const cpuMs = `${(Number(sb.cpuUsageUsec ?? "0") / 1000).toFixed(1)}ms`;
          return (
            <Box key={sb.sandboxId} flexDirection="column">
              <Text wrap="truncate-end" bold={isSel}>
                <Text color={isSel ? "cyan" : undefined}>{isSel ? "▸ " : "  "}</Text>
                {`${padRight(sb.sandboxId, 14)} ${padRight(sb.name || "-", 12)} ${padLeft(String(sb.pid || "-"), 6)} `}
                <Text color={st.color}>{padRight(st.label, 8)}</Text>{" "}
                {`${padRight(memCol, 32)} ${padLeft(cpuMs, 10)} ${sb.cgroupPath || "-"}`}
              </Text>
              {sb.errorMessage && (
                <Text color="red">    error: {sb.errorMessage} (exit={sb.exitCode})</Text>
              )}
            </Box>
          );
        })
      )}

      {lastAction && <Text color="green">{lastAction}</Text>}
      {error && <Text color="red">Signal error: {error}</Text>}
    </Box>
  );
}
