import React, { useCallback, useEffect, useState } from "react";
import {
  SandboxDesiredState,
  SandboxSpec,
  useAegisSelector,
  useAegisStore,
  useChaosActions,
} from "@aegis/core";
import { formatBytes, sandboxStateMeta } from "../utils";

export const SandboxPanel = React.memo(function SandboxPanel() {
  const store = useAegisStore();
  const nodeId = useAegisSelector((s) => s.selectedNodeId);
  const { desiredState } = useChaosActions(nodeId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(undefined);

  const sendSignal = useCallback(
    async (sbId, signal) => {
      if (!nodeId) return;
      setBusy(true);
      setError(undefined);
      try {
        await store.sendSandboxSignal(nodeId, sbId, signal);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [store, nodeId],
  );

  const [sandboxes, setSandboxes] = useState(() => {
    const s = store.getSnapshot();
    const id = s.selectedNodeId;
    return id ? (s.framesByNode[id]?.sandboxes ?? []) : [];
  });

  useEffect(() => {
    const sync = () => {
      const s = store.getSnapshot();
      const id = nodeId ?? s.selectedNodeId;
      setSandboxes(id ? (s.framesByNode[id]?.sandboxes ?? []) : []);
    };
    sync();
    const id = window.setInterval(sync, 500);
    return () => window.clearInterval(id);
  }, [store, nodeId, desiredState]);

  const [sandboxId, setSandboxId] = useState("sb-demo");
  const [name, setName] = useState("demo-worker");
  const [command, setCommand] = useState("/bin/sleep");
  const [argsText, setArgsText] = useState("300");
  const [memMaxMb, setMemMaxMb] = useState("64");
  const [cpuQuotaPct, setCpuQuotaPct] = useState("50");
  const [pidsMax, setPidsMax] = useState("32");
  const [isolatePid, setIsolatePid] = useState(true);
  const [isolateNet, setIsolateNet] = useState(false);
  const [isolateUts, setIsolateUts] = useState(true);
  const [isolateIpc, setIsolateIpc] = useState(true);
  const [isolateMnt, setIsolateMnt] = useState(false);
  const [formError, setFormError] = useState(undefined);
  const [formNotice, setFormNotice] = useState(undefined);
  const [submitting, setSubmitting] = useState(false);

  const handleLaunch = async (e) => {
    e.preventDefault();
    if (!nodeId) return;
    const cleanId = sandboxId.trim();
    const cleanCmd = command.trim();
    if (!cleanId) {
      setFormError("Sandbox ID is required.");
      return;
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(cleanId) || cleanId === "." || cleanId === "..") {
      setFormError("Sandbox ID may only contain letters, digits, '-', '_', or '.'.");
      return;
    }
    if (!cleanCmd) {
      setFormError("Command is required (e.g. /bin/sleep).");
      return;
    }
    const memMbNum = Number(memMaxMb);
    const cpuPctNum = Number(cpuQuotaPct);
    const pidsNum = Number(pidsMax);
    if (!Number.isFinite(memMbNum) || memMbNum < 0) {
      setFormError("Memory Max (MB) must be 0 or greater.");
      return;
    }
    if (!Number.isFinite(cpuPctNum) || cpuPctNum < 0) {
      setFormError("CPU Quota (%) must be 0 or greater.");
      return;
    }
    if (!Number.isFinite(pidsNum) || pidsNum < 0 || !Number.isInteger(pidsNum)) {
      setFormError("PIDs Max must be a non-negative integer.");
      return;
    }

    setSubmitting(true);
    setFormError(undefined);
    setFormNotice(undefined);
    try {
      const memBytes = Math.round(memMbNum * 1024 * 1024);
      const cpuPeriod = 100_000;
      const cpuQuota = Math.round((cpuPctNum / 100) * cpuPeriod);
      const spec = SandboxSpec.create({
        sandboxId: cleanId,
        name: name.trim() || cleanId,
        command: cleanCmd,
        args: argsText
          .split(/\s+/)
          .map((s) => s.trim())
          .filter(Boolean),
        workingDir: "/",
        env: {},
        namespaces: {
          isolatePid,
          isolateNet,
          isolateMnt,
          isolateUts,
          isolateIpc,
          isolateUser: false,
        },
        cgroupLimits: {
          memoryMaxBytes: String(memBytes),
          memoryHighBytes: String(Math.round(memBytes * 0.85)),
          cpuQuotaUs: String(cpuQuota),
          cpuPeriodUs: String(cpuPeriod),
          pidsMax: String(pidsNum),
        },
        desiredState: SandboxDesiredState.SANDBOX_DESIRED_RUNNING,
      });
      await store.upsertSandbox(nodeId, spec);
      await store.refreshDesiredState(nodeId);
      setFormNotice(`Sandbox "${cleanId}" submitted to ${nodeId}.`);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (id) => {
    if (!nodeId) return;
    setSubmitting(true);
    setFormError(undefined);
    setFormNotice(undefined);
    try {
      await store.deleteSandbox(nodeId, id);
      await store.refreshDesiredState(nodeId);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const desiredCount = desiredState?.sandboxes?.length ?? 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="card">
        <div className="table-toolbar">
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <strong>
              Isolated Sandboxes ({sandboxes.length} live / {desiredCount} desired)
            </strong>
            {nodeId && <span className="pill info">Node: {nodeId}</span>}
          </div>
        </div>

        <div style={{ overflowX: "auto" }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>Sandbox</th>
                <th>PID</th>
                <th>Lifecycle</th>
                <th>Memory Usage</th>
                <th>CPU Time</th>
                <th>Cgroup v2 Path</th>
                <th>Controls</th>
              </tr>
            </thead>
            <tbody>
              {sandboxes.length === 0 ? (
                <tr>
                  <td colSpan={7} style={{ color: "var(--ink-muted)", padding: "24px 10px" }}>
                    No live sandboxes reported on {nodeId ?? "selected node"}. Use the form below to launch one.
                  </td>
                </tr>
              ) : (
                sandboxes.map((sb) => {
                  const st = sandboxStateMeta(sb.state);
                  const cur = Number(sb.memoryCurrentBytes ?? "0");
                  const lim = Number(sb.memoryLimitBytes ?? "0");
                  const pct = lim > 0 ? Math.min(100, (cur / lim) * 100) : 0;
                  const cpuMs = (Number(sb.cpuUsageUsec ?? "0") / 1000).toFixed(1);
                  return (
                    <tr key={sb.sandboxId}>
                      <td>
                        <strong>{sb.sandboxId}</strong>
                        <div style={{ color: "var(--ink-muted)", fontSize: 11 }}>{sb.name}</div>
                      </td>
                      <td>{sb.pid || "-"}</td>
                      <td>
                        <span className={`pill ${st.tone}`}>{st.label}</span>
                        {sb.errorMessage && (
                          <div style={{ color: "#9e1c21", fontSize: 11, marginTop: 3 }}>{sb.errorMessage}</div>
                        )}
                      </td>
                      <td style={{ minWidth: 220 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                          <span>
                            {formatBytes(cur)} / {lim > 0 ? formatBytes(lim) : "unlimited"}
                          </span>
                          {lim > 0 && <span style={{ color: "var(--ink-muted)" }}>{pct.toFixed(0)}%</span>}
                        </div>
                        {lim > 0 && (
                          <div className="progress-track" style={{ marginTop: 4 }}>
                            <div
                              className="progress-fill"
                              style={{
                                width: `${pct}%`,
                                background: pct > 85 ? "#E5484D" : "#68F12B",
                              }}
                            />
                          </div>
                        )}
                      </td>
                      <td>{cpuMs} ms</td>
                      <td>{sb.cgroupPath || "-"}</td>
                      <td>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void sendSignal(sb.sandboxId, "START")}
                          >
                            Start
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void sendSignal(sb.sandboxId, "STOP")}
                          >
                            Stop
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void sendSignal(sb.sandboxId, "RESTART")}
                          >
                            Restart
                          </button>
                          <button
                            type="button"
                            className="danger"
                            disabled={busy}
                            onClick={() => void sendSignal(sb.sandboxId, "KILL")}
                          >
                            Kill
                          </button>
                          <button
                            type="button"
                            className="danger"
                            disabled={submitting}
                            onClick={() => void handleDelete(sb.sandboxId)}
                          >
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        {error && (
          <div className="form-error-banner" style={{ marginTop: 10 }} role="alert">
            Signal error: {error}
          </div>
        )}
      </div>

      <form className="card" onSubmit={handleLaunch}>
        <div className="table-toolbar">
          <strong>Launch / Update Isolated Sandbox</strong>
          <span className="pill info">cgroups v2 limits + Linux namespaces</span>
        </div>
        <div className="form-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))" }}>
          <div className="form-field">
            <label htmlFor="sb-id">Sandbox ID</label>
            <input id="sb-id" value={sandboxId} onChange={(e) => setSandboxId(e.target.value)} required />
          </div>
          <div className="form-field">
            <label htmlFor="sb-name">Display Name</label>
            <input id="sb-name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="form-field">
            <label htmlFor="sb-cmd">Command</label>
            <input id="sb-cmd" value={command} onChange={(e) => setCommand(e.target.value)} required />
          </div>
          <div className="form-field">
            <label htmlFor="sb-args">Arguments</label>
            <input id="sb-args" value={argsText} onChange={(e) => setArgsText(e.target.value)} />
          </div>
          <div className="form-field">
            <label htmlFor="sb-mem">Memory Limit (MB, 0=max)</label>
            <input id="sb-mem" value={memMaxMb} onChange={(e) => setMemMaxMb(e.target.value)} />
          </div>
          <div className="form-field">
            <label htmlFor="sb-cpu">CPU Quota (% of 1 core)</label>
            <input id="sb-cpu" value={cpuQuotaPct} onChange={(e) => setCpuQuotaPct(e.target.value)} />
          </div>
          <div className="form-field">
            <label htmlFor="sb-pids">PIDs Limit (0=max)</label>
            <input id="sb-pids" value={pidsMax} onChange={(e) => setPidsMax(e.target.value)} />
          </div>
        </div>

        <div style={{ display: "flex", gap: 16, marginTop: 14, flexWrap: "wrap", alignItems: "center" }}>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input type="checkbox" checked={isolatePid} onChange={(e) => setIsolatePid(e.target.checked)} />
            PID Isolation (CLONE_NEWPID)
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input type="checkbox" checked={isolateUts} onChange={(e) => setIsolateUts(e.target.checked)} />
            Hostname (CLONE_NEWUTS)
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input type="checkbox" checked={isolateIpc} onChange={(e) => setIsolateIpc(e.target.checked)} />
            IPC (CLONE_NEWIPC)
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input type="checkbox" checked={isolateNet} onChange={(e) => setIsolateNet(e.target.checked)} />
            Network (CLONE_NEWNET)
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input type="checkbox" checked={isolateMnt} onChange={(e) => setIsolateMnt(e.target.checked)} />
            Mount (CLONE_NEWNS)
          </label>
          <button type="submit" className="primary" disabled={!nodeId || submitting}>
            {submitting ? "Deploying..." : "Deploy Sandbox"}
          </button>
        </div>

        {formNotice && (
          <div className="form-success-banner" style={{ marginTop: 10 }} role="status">
            {formNotice}
          </div>
        )}
        {formError && (
          <div className="form-error-banner" style={{ marginTop: 10 }} role="alert">
            {formError}
          </div>
        )}
      </form>
    </div>
  );
});
