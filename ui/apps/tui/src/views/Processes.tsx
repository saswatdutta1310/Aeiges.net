import React, { useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import { ProcessMetrics, useTelemetry } from "@aegis/core";
import { formatBytes, padLeft, padRight, processStateChar } from "../format.js";

type SortKey = "cpu" | "mem" | "io" | "pid";
const SORT_KEYS: SortKey[] = ["cpu", "mem", "io", "pid"];
const VISIBLE_ROWS = 18;

export interface ProcessesProps {
  filterQuery: string;
  isActive: boolean;
}

export function Processes({ filterQuery, isActive }: ProcessesProps): React.ReactElement {
  const { frame } = useTelemetry();
  const [sortKey, setSortKey] = useState<SortKey>("cpu");
  const [descending, setDescending] = useState(true);
  const [offset, setOffset] = useState(0);

  const processes = useMemo(() => {
    const raw = frame?.processes ?? [];
    const q = filterQuery.trim().toLowerCase();
    const filtered = q
      ? raw.filter(
          (p) =>
            p.comm.toLowerCase().includes(q) ||
            p.cmdline.toLowerCase().includes(q) ||
            String(p.pid).includes(q) ||
            p.sandboxId.toLowerCase().includes(q),
        )
      : raw.slice();

    filtered.sort((a: ProcessMetrics, b: ProcessMetrics) => {
      let diff = 0;
      switch (sortKey) {
        case "cpu":
          diff = (a.cpuPercent ?? 0) - (b.cpuPercent ?? 0);
          break;
        case "mem":
          diff = Number(a.rssBytes ?? "0") - Number(b.rssBytes ?? "0");
          break;
        case "io":
          diff =
            Number(a.ioReadBytes ?? "0") +
            Number(a.ioWriteBytes ?? "0") -
            (Number(b.ioReadBytes ?? "0") + Number(b.ioWriteBytes ?? "0"));
          break;
        case "pid":
          diff = a.pid - b.pid;
          break;
      }
      return descending ? -diff : diff;
    });
    return filtered;
  }, [frame, filterQuery, sortKey, descending]);

  useInput(
    (input, key) => {
      if (input === "s") {
        setSortKey((cur) => SORT_KEYS[(SORT_KEYS.indexOf(cur) + 1) % SORT_KEYS.length]!);
        setOffset(0);
      } else if (input === "o") {
        setDescending((d) => !d);
      } else if (key.downArrow || input === "j") {
        setOffset((o) => Math.min(Math.max(0, processes.length - VISIBLE_ROWS), o + 1));
      } else if (key.upArrow || input === "k") {
        setOffset((o) => Math.max(0, o - 1));
      } else if (key.pageDown) {
        setOffset((o) => Math.min(Math.max(0, processes.length - VISIBLE_ROWS), o + 10));
      } else if (key.pageUp) {
        setOffset((o) => Math.max(0, o - 10));
      }
    },
    { isActive },
  );

  const clampedOffset = Math.min(offset, Math.max(0, processes.length - VISIBLE_ROWS));
  const slice = processes.slice(clampedOffset, clampedOffset + VISIBLE_ROWS);

  return (
    <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
      <Box justifyContent="space-between">
        <Text bold color="cyan">
          PROCESSES ({processes.length} matched) | Sort:{" "}
          <Text color="yellow">
            {sortKey.toUpperCase()} {descending ? "↓" : "↑"}
          </Text>
        </Text>
        <Text dimColor>[s] cycle sort | [o] reverse | [↑/↓] scroll</Text>
      </Box>

      <Text bold color="white" backgroundColor="blue">
        {`${padLeft("PID", 7)} ${padLeft("PPID", 6)} ${padLeft("UID", 5)} S ${padLeft("THR", 4)} ${padLeft("CPU%", 6)} ${padLeft("RSS", 9)} ${padLeft("IO R+W", 10)} ${padRight("SANDBOX", 10)} COMMAND`}
      </Text>

      {slice.length === 0 ? (
        <Text dimColor>No processes matching filter.</Text>
      ) : (
        slice.map((p) => {
          const ioTotal = Number(p.ioReadBytes ?? "0") + Number(p.ioWriteBytes ?? "0");
          const cmd = p.cmdline || p.comm;
          return (
            <Text key={p.pid} wrap="truncate-end">
              <Text color={p.cpuPercent > 50 ? "red" : p.cpuPercent > 15 ? "yellow" : undefined}>
                {`${padLeft(String(p.pid), 7)} ${padLeft(String(p.ppid), 6)} ${padLeft(String(p.uid), 5)} ${processStateChar(p.state)} ${padLeft(String(p.numThreads), 4)} ${padLeft(p.cpuPercent.toFixed(1), 6)} ${padLeft(formatBytes(p.rssBytes), 9)} ${padLeft(formatBytes(ioTotal), 10)} ${padRight(p.sandboxId || "-", 10)} ${cmd}`}
              </Text>
            </Text>
          );
        })
      )}
    </Box>
  );
}
