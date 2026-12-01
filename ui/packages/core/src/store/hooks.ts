import React, { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { SandboxSignalName } from "../api/hubClient.js";
import { TelemetryRingSet } from "../buffers/ring.js";
import { ChaosPolicy, DesiredState, ProxyRouteConfig } from "../gen/aegis/v1/control.js";
import { ProxyFlowEvent, ProxyRouteStats, SandboxStatus, TelemetryFrame } from "../gen/aegis/v1/telemetry.js";
import { AegisStoreOptions, AegisStoreSnapshot, AegisTelemetryStore } from "./telemetryStore.js";

const EMPTY_FLOWS: ProxyFlowEvent[] = [];
const EMPTY_STATS: ProxyRouteStats[] = [];
const EMPTY_SANDBOXES: SandboxStatus[] = [];
const EMPTY_TTLS: import("../api/hubClient.js").ChaosTTLInfo[] = [];

const AegisStoreContext = createContext<AegisTelemetryStore | null>(null);

export interface AegisProviderProps {
  store?: AegisTelemetryStore;
  options?: AegisStoreOptions;
  autoStart?: boolean;
  children: React.ReactNode;
}

export function AegisProvider({
  store: externalStore,
  options,
  autoStart = !externalStore,
  children,
}: AegisProviderProps): React.ReactElement {
  const store = useMemo(
    () => externalStore ?? new AegisTelemetryStore(options),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [externalStore],
  );

  useEffect(() => {
    if (!autoStart) return;
    store.start();
    return () => {
      store.stop();
    };
  }, [store, autoStart]);

  return React.createElement(AegisStoreContext.Provider, { value: store }, children);
}

export function useAegisStore(): AegisTelemetryStore {
  const store = useContext(AegisStoreContext);
  if (!store) {
    throw new Error("useAegisStore must be used within <AegisProvider>");
  }
  return store;
}

export function useAegisSnapshot(): AegisStoreSnapshot {
  const store = useAegisStore();
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export function useAegisSelector<T>(selector: (snap: AegisStoreSnapshot) => T): T {
  const store = useAegisStore();
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getSnapshot()),
    () => selector(store.getSnapshot()),
  );
}

export function useNodes() {
  const store = useAegisStore();
  const snap = useAegisSnapshot();
  const selectNode = useCallback((nodeId: string) => store.selectNode(nodeId), [store]);
  const refresh = useCallback(() => store.refreshMetadata(), [store]);
  return {
    nodes: snap.nodes,
    selectedNodeId: snap.selectedNodeId,
    selectNode,
    refresh,
    connectionStatus: snap.connectionStatus,
    lastError: snap.lastError,
    isDemoMode: snap.isDemoMode,
    hubUrl: snap.hubUrl,
    authToken: snap.authToken,
    authError: snap.authError,
  };
}

export function useTelemetry(nodeId?: string): {
  nodeId: string | undefined;
  frame: TelemetryFrame | undefined;
  rings: TelemetryRingSet | undefined;
  connectionStatus: AegisStoreSnapshot["connectionStatus"];
  lastError: string | undefined;
} {
  const snap = useAegisSnapshot();
  const targetId = nodeId ?? snap.selectedNodeId;
  return {
    nodeId: targetId,
    frame: targetId ? snap.framesByNode[targetId] : undefined,
    rings: targetId ? snap.ringsByNode[targetId] : undefined,
    connectionStatus: snap.connectionStatus,
    lastError: snap.lastError,
  };
}

export function useFlows(nodeId?: string): {
  nodeId: string | undefined;
  flows: ProxyFlowEvent[];
  routeStats: ProxyRouteStats[];
} {
  const snap = useAegisSnapshot();
  const targetId = nodeId ?? snap.selectedNodeId;
  const frame = targetId ? snap.framesByNode[targetId] : undefined;
  return {
    nodeId: targetId,
    flows: targetId ? (snap.flowsByNode[targetId] ?? EMPTY_FLOWS) : EMPTY_FLOWS,
    routeStats: frame ? frame.proxyStats : EMPTY_STATS,
  };
}

export function useSandboxes(nodeId?: string) {
  const store = useAegisStore();
  const snap = useAegisSnapshot();
  const targetId = nodeId ?? snap.selectedNodeId;
  const frame = targetId ? snap.framesByNode[targetId] : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const sendSignal = useCallback(
    async (sandboxId: string, signal: SandboxSignalName) => {
      if (!targetId) return;
      setBusy(true);
      setError(undefined);
      try {
        await store.sendSandboxSignal(targetId, sandboxId, signal);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [store, targetId],
  );

  return {
    nodeId: targetId,
    sandboxes: frame ? frame.sandboxes : EMPTY_SANDBOXES,
    sendSignal,
    busy,
    error,
  };
}

export function useChaosActions(nodeId?: string) {
  const store = useAegisStore();
  const snapNodeId = useAegisSelector((s) => s.selectedNodeId);
  const targetId = nodeId ?? snapNodeId;
  const desiredState = useAegisSelector((s) => (targetId ? s.desiredByNode[targetId] : undefined));
  const activeChaosTTLs = useAegisSelector((s) => s.activeChaosTTLs);
  const activeTTLs = useMemo(
    () =>
      activeChaosTTLs.length === 0
        ? EMPTY_TTLS
        : activeChaosTTLs.filter((t) => !targetId || t.node_id === targetId),
    [activeChaosTTLs, targetId],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const injectChaos = useCallback(
    async (routeId: string, chaos: ChaosPolicy, durationMs = 0): Promise<DesiredState | undefined> => {
      if (!targetId) return undefined;
      setBusy(true);
      setError(undefined);
      try {
        return await store.injectChaos(targetId, routeId, chaos, durationMs);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return undefined;
      } finally {
        setBusy(false);
      }
    },
    [store, targetId],
  );

  const clearChaos = useCallback(
    async (routeId: string): Promise<DesiredState | undefined> => {
      if (!targetId) return undefined;
      setBusy(true);
      setError(undefined);
      try {
        return await store.clearChaos(targetId, routeId);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return undefined;
      } finally {
        setBusy(false);
      }
    },
    [store, targetId],
  );

  const upsertRoute = useCallback(
    async (route: ProxyRouteConfig, ttlMs = 0): Promise<DesiredState | undefined> => {
      if (!targetId) return undefined;
      setBusy(true);
      setError(undefined);
      try {
        return await store.upsertRoute(targetId, route, ttlMs);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return undefined;
      } finally {
        setBusy(false);
      }
    },
    [store, targetId],
  );

  const deleteRoute = useCallback(
    async (routeId: string): Promise<DesiredState | undefined> => {
      if (!targetId) return undefined;
      setBusy(true);
      setError(undefined);
      try {
        return await store.deleteRoute(targetId, routeId);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return undefined;
      } finally {
        setBusy(false);
      }
    },
    [store, targetId],
  );

  return {
    nodeId: targetId,
    desiredState,
    activeTTLs,
    injectChaos,
    clearChaos,
    upsertRoute,
    deleteRoute,
    busy,
    error,
  };
}
