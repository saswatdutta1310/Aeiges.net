use crate::proto::aegis::v1::{
    DesiredState, ProxyFlowEvent, ProxyRouteStats, ReconcileResult, SandboxSignal, SandboxStatus,
};
use crate::proxy::{ProxyManager, ProxyTelemetryHandle};
use crate::sandbox::SandboxManager;
use crate::transport::SharedTransportState;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex as StdMutex};
use tokio::sync::Mutex as AsyncMutex;

pub type SharedReconciler = Arc<StateReconciler>;

/// Coordinates atomic DesiredState reconciliation across the L4/L7 Chaos Proxy
/// and cgroups v2 / namespace SandboxManager.
pub struct StateReconciler {
    proxy: AsyncMutex<ProxyManager>,
    proxy_telemetry: ProxyTelemetryHandle,
    sandboxes: StdMutex<SandboxManager>,
    transport: SharedTransportState,
}

impl StateReconciler {
    pub fn new(
        flow_ring_capacity: usize,
        cgroup_root: impl Into<PathBuf>,
        transport: SharedTransportState,
    ) -> SharedReconciler {
        let proxy_mgr = ProxyManager::new(flow_ring_capacity);
        let proxy_telemetry = proxy_mgr.telemetry_handle();
        Arc::new(Self {
            proxy: AsyncMutex::new(proxy_mgr),
            proxy_telemetry,
            sandboxes: StdMutex::new(SandboxManager::new(cgroup_root)),
            transport,
        })
    }

    pub async fn apply_desired_state(&self, desired: DesiredState) -> ReconcileResult {
        let cur_gen = self.transport.applied_generation.load(Ordering::Relaxed);
        let cur_hash = self.transport.applied_config_hash();

        if desired.generation == cur_gen
            && !desired.config_hash.is_empty()
            && desired.config_hash == cur_hash
        {
            let active_route_ids = {
                let guard = self.proxy.lock().await;
                guard.active_route_ids()
            };
            let active_sandbox_ids = {
                let guard = self.sandboxes.lock().expect("sandbox mutex poisoned");
                guard.active_sandbox_ids()
            };
            return ReconcileResult {
                generation: desired.generation,
                config_hash: desired.config_hash,
                success: true,
                error_message: String::new(),
                active_route_ids,
                active_sandbox_ids,
            };
        }

        if desired.telemetry_interval_ms >= 20 {
            self.transport
                .interval_ms
                .store(u64::from(desired.telemetry_interval_ms), Ordering::Relaxed);
        }

        let proxy_res = {
            let mut guard = self.proxy.lock().await;
            guard.reconcile(&desired.proxy_routes).await
        };

        let sandbox_res = {
            let mut guard = self.sandboxes.lock().expect("sandbox mutex poisoned");
            guard.reconcile(&desired.sandboxes)
        };

        let mut errs = Vec::new();
        let active_route_ids = match proxy_res {
            Ok(ids) => ids,
            Err(e) => {
                errs.push(format!("proxy: {e}"));
                let guard = self.proxy.lock().await;
                guard.active_route_ids()
            }
        };
        let active_sandbox_ids = match sandbox_res {
            Ok(ids) => ids,
            Err(e) => {
                errs.push(format!("sandbox: {e}"));
                let guard = self.sandboxes.lock().expect("sandbox mutex poisoned");
                guard.active_sandbox_ids()
            }
        };

        let success = errs.is_empty();
        if success {
            self.transport
                .applied_generation
                .store(desired.generation, Ordering::Relaxed);
            self.transport.set_applied_config_hash(&desired.config_hash);
        }

        ReconcileResult {
            generation: desired.generation,
            config_hash: desired.config_hash,
            success,
            error_message: errs.join(" | "),
            active_route_ids,
            active_sandbox_ids,
        }
    }

    pub fn handle_sandbox_signal(&self, sig: &SandboxSignal) {
        let mut guard = self.sandboxes.lock().expect("sandbox mutex poisoned");
        guard.handle_signal(sig);
    }

    /// Snapshot live proxy flows/stats and sandbox cgroup accounting for a 100ms frame.
    pub fn collect_runtime_snapshot(
        &self,
    ) -> (
        Vec<ProxyFlowEvent>,
        Vec<ProxyRouteStats>,
        Vec<SandboxStatus>,
        u32,
        u32,
    ) {
        let flows = self.proxy_telemetry.drain_flows();
        let stats = self.proxy_telemetry.snapshot_stats();
        let active_routes = self.proxy_telemetry.active_count();

        let sandboxes = {
            let mut guard = self.sandboxes.lock().expect("sandbox mutex poisoned");
            guard.snapshot_statuses()
        };
        let active_sandboxes = sandboxes
            .iter()
            .filter(|s| {
                s.state
                    == crate::proto::aegis::v1::SandboxLifecycleState::SandboxLifecycleRunning
                        as i32
            })
            .count() as u32;

        (flows, stats, sandboxes, active_routes, active_sandboxes)
    }

    pub async fn shutdown(&self) {
        {
            let mut guard = self.proxy.lock().await;
            guard.shutdown().await;
        }
        {
            let mut guard = self.sandboxes.lock().expect("sandbox mutex poisoned");
            guard.shutdown();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::aegis::v1::{
        ChaosPolicy, HttpFault, ProxyProtocol, ProxyRouteConfig, SandboxDesiredState, SandboxSpec,
    };
    use crate::transport::TransportState;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[tokio::test]
    async fn reconciler_applies_proxy_route_and_sandbox_diff() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tmp_cg = std::env::temp_dir().join(format!("aegis-rec-cg-{nanos}"));
        let transport = TransportState::new(16, 100);
        let reconciler = StateReconciler::new(64, &tmp_cg, transport.clone());

        let desired = DesiredState {
            node_id: "node-1".into(),
            generation: 1,
            config_hash: "hash-v1".into(),
            telemetry_interval_ms: 100,
            proxy_routes: vec![ProxyRouteConfig {
                route_id: "http-1".into(),
                listen_addr: "127.0.0.1:0".into(),
                upstream_addr: "127.0.0.1:9".into(),
                protocol: ProxyProtocol::Http as i32,
                enabled: true,
                chaos: Some(ChaosPolicy {
                    enabled: true,
                    http_fault: Some(HttpFault {
                        probability: 1.0,
                        status_code: 503,
                        ..Default::default()
                    }),
                    ..Default::default()
                }),
                connect_timeout_ms: 500,
            }],
            sandboxes: vec![SandboxSpec {
                sandbox_id: "sbx-stopped".into(),
                name: "sbx-stopped".into(),
                command: "/bin/true".into(),
                desired_state: SandboxDesiredState::SandboxDesiredStopped as i32,
                ..Default::default()
            }],
        };

        let res = reconciler.apply_desired_state(desired).await;
        assert!(res.success, "reconcile errors: {}", res.error_message);
        assert_eq!(res.active_route_ids, vec!["http-1".to_owned()]);
        assert_eq!(transport.applied_generation.load(Ordering::Relaxed), 1);
        assert_eq!(transport.applied_config_hash(), "hash-v1");

        let (_flows, stats, statuses, active_routes, _active_sbx) =
            reconciler.collect_runtime_snapshot();
        assert_eq!(active_routes, 1);
        assert_eq!(stats.len(), 1);
        assert_eq!(statuses.len(), 1);

        reconciler.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp_cg);
    }
}
