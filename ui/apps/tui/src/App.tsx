import React, { useState } from "react";
import { Box, Spacer, Text, useApp, useInput } from "ink";
import { useNodes } from "@aegis/core";
import { ChaosModal } from "./components/ChaosModal.js";
import { Flows } from "./views/Flows.js";
import { Overview } from "./views/Overview.js";
import { Processes } from "./views/Processes.js";
import { Sandboxes } from "./views/Sandboxes.js";

export type TabId = "overview" | "processes" | "flows" | "sandboxes";

const TABS: { id: TabId; key: string; label: string }[] = [
  { id: "overview", key: "1", label: "Overview" },
  { id: "processes", key: "2", label: "Processes" },
  { id: "flows", key: "3", label: "Flows" },
  { id: "sandboxes", key: "4", label: "Sandboxes" },
];

export interface AppProps {
  initialTab?: TabId;
}

export function App({ initialTab = "overview" }: AppProps): React.ReactElement {
  const { exit } = useApp();
  const { nodes, selectedNodeId, selectNode, connectionStatus, lastError } = useNodes();

  const [activeTab, setActiveTab] = useState<TabId>(initialTab);
  const [filterQuery, setFilterQuery] = useState("");
  const [filterMode, setFilterMode] = useState(false);
  const [chaosModalOpen, setChaosModalOpen] = useState(false);

  useInput((input, key) => {
    if (filterMode) {
      if (key.return) {
        setFilterMode(false);
      } else if (key.escape) {
        setFilterQuery("");
        setFilterMode(false);
      } else if (key.backspace || key.delete) {
        setFilterQuery((q) => q.slice(0, -1));
      } else if (input && !key.ctrl && !key.meta) {
        setFilterQuery((q) => q + input);
      }
      return;
    }

    if (chaosModalOpen) {
      return; // ChaosModal handles its own keys + Esc
    }

    if (input === "q") {
      exit();
      return;
    }
    if (input === "1") setActiveTab("overview");
    else if (input === "2") setActiveTab("processes");
    else if (input === "3") setActiveTab("flows");
    else if (input === "4") setActiveTab("sandboxes");
    else if (input === "/") setFilterMode(true);
    else if (input === "c") setChaosModalOpen(true);
    else if (input === "n" && nodes.length > 1) {
      const idx = nodes.findIndex((n) => n.nodeId === selectedNodeId);
      const next = nodes[(idx + 1) % nodes.length];
      if (next) selectNode(next.nodeId);
    }
  });

  const connColor =
    connectionStatus === "connected"
      ? "green"
      : connectionStatus === "reconnecting" || connectionStatus === "connecting"
        ? "yellow"
        : "red";

  const viewsActive = !filterMode && !chaosModalOpen;

  return (
    <Box flexDirection="column" paddingX={1}>
      {/* Top Status & Tab Header */}
      <Box borderStyle="single" borderColor="blue" paddingX={1} flexDirection="column">
        <Box>
          <Box flexShrink={0}>
            <Text bold color="cyan">
              AEGIS-NET TUI
            </Text>
            <Text> | WS:</Text>
            <Text bold color={connColor}>
              {connectionStatus.toUpperCase()}
            </Text>
            <Text> | Node:</Text>
            <Text bold color="white">
              {selectedNodeId ?? "none"}
            </Text>
            {nodes.length > 1 && <Text dimColor> ({nodes.length} [n])</Text>}
          </Box>
          <Spacer />
          <Text dimColor wrap="truncate-end">
            [1-4] tabs | [/] filter | [c] chaos | [q] quit
          </Text>
        </Box>

        <Box gap={2}>
          {TABS.map((t) => {
            const selected = t.id === activeTab;
            return (
              <Text
                key={t.id}
                bold={selected}
                color={selected ? "black" : "gray"}
                backgroundColor={selected ? "cyan" : undefined}
              >
                {` [${t.key}] ${t.label} `}
              </Text>
            );
          })}
          {filterMode ? (
            <Text color="yellow">
              Filter: <Text bold>{filterQuery}█</Text> (Enter keep / Esc clear)
            </Text>
          ) : filterQuery ? (
            <Text color="yellow">Filter: &quot;{filterQuery}&quot; ([/] edit)</Text>
          ) : null}
        </Box>
      </Box>

      {lastError && connectionStatus !== "connected" && (
        <Box paddingX={1}>
          <Text color="red">Connection note: {lastError}</Text>
        </Box>
      )}

      {chaosModalOpen && (
        <Box marginY={1}>
          <ChaosModal onClose={() => setChaosModalOpen(false)} />
        </Box>
      )}

      {!chaosModalOpen && activeTab === "overview" && <Overview />}
      {!chaosModalOpen && activeTab === "processes" && (
        <Processes filterQuery={filterQuery} isActive={viewsActive} />
      )}
      {!chaosModalOpen && activeTab === "flows" && (
        <Flows filterQuery={filterQuery} isActive={viewsActive} />
      )}
      {!chaosModalOpen && activeTab === "sandboxes" && (
        <Sandboxes filterQuery={filterQuery} isActive={viewsActive} />
      )}
    </Box>
  );
}
