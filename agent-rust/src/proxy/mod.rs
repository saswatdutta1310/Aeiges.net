pub mod flow_ring;
pub mod l4_tcp;
pub mod l7_http;
pub mod throttle;

use crate::error::AgentError;
use crate::proto::aegis::v1::{ProxyFlowEvent, ProxyProtocol, ProxyRouteConfig, ProxyRouteStats};
use crate::proxy::flow_ring::{FlowHub, RouteMetrics};
use crate::proxy::l4_tcp::{bind_l4_listener, serve_l4_listener};
use crate::proxy::l7_http::{bind_l7_listener, serve_l7_listener};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tracing::warn;

struct ActiveRoute {
    config: ProxyRouteConfig,
    metrics: Arc<RouteMetrics>,
    cancel_tx: watch::Sender<bool>,
    handle: JoinHandle<()>,
}

#[derive(Clone)]
pub struct ProxyTelemetryHandle {
    flows: Arc<FlowHub>,
    route_metrics: Arc<Mutex<Vec<Arc<RouteMetrics>>>>,
}

impl ProxyTelemetryHandle {
    pub fn drain_flows(&self) -> Vec<ProxyFlowEvent> {
        self.flows.drain_all()
    }

    pub fn snapshot_stats(&self) -> Vec<ProxyRouteStats> {
        let guard = self.route_metrics.lock().expect("route metrics poisoned");
        guard.iter().map(|m| m.to_proto()).collect()
    }

    pub fn active_count(&self) -> u32 {
        let guard = self.route_metrics.lock().expect("route metrics poisoned");
        guard
            .iter()
            .filter(|m| m.active.load(std::sync::atomic::Ordering::Relaxed))
            .count() as u32
    }
}

pub struct ProxyManager {
    routes: HashMap<String, ActiveRoute>,
    flows: Arc<FlowHub>,
    route_metrics: Arc<Mutex<Vec<Arc<RouteMetrics>>>>,
}

impl ProxyManager {
    pub fn new(flow_ring_capacity: usize) -> Self {
        Self {
            routes: HashMap::new(),
            flows: FlowHub::new(flow_ring_capacity),
            route_metrics: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub fn telemetry_handle(&self) -> ProxyTelemetryHandle {
        ProxyTelemetryHandle {
            flows: self.flows.clone(),
            route_metrics: self.route_metrics.clone(),
        }
    }

    fn sync_metrics_handle(&self) {
        let mut guard = self.route_metrics.lock().expect("route metrics poisoned");
        guard.clear();
        for route in self.routes.values() {
            guard.push(route.metrics.clone());
        }
    }

    /// Atomically diffs desired ProxyRouteConfig list against active listeners.
    pub async fn reconcile(&mut self, desired: &[ProxyRouteConfig]) -> Result<Vec<String>, String> {
        let mut desired_map: HashMap<&str, &ProxyRouteConfig> = HashMap::new();
        for route in desired {
            if route.enabled {
                desired_map.insert(route.route_id.as_str(), route);
            }
        }

        // Stop removed or modified routes first so ports are released cleanly.
        let to_stop: Vec<String> = self
            .routes
            .iter()
            .filter_map(|(id, active)| match desired_map.get(id.as_str()) {
                None => Some(id.clone()),
                Some(new_cfg) if *new_cfg != &active.config => Some(id.clone()),
                Some(_) => None,
            })
            .collect();

        for id in to_stop {
            if let Some(active) = self.routes.remove(&id) {
                let _ = active.cancel_tx.send(true);
                let _ = active.handle.await;
            }
        }

        let mut errors = Vec::new();
        for (id, cfg) in desired_map {
            if self.routes.contains_key(id) {
                continue;
            }
            if let Err(err) = self.start_route((*cfg).clone()).await {
                warn!(route_id = %id, error = %err, "failed to start proxy route");
                errors.push(format!("{id}: {err}"));
            }
        }

        if errors.is_empty() {
            self.sync_metrics_handle();
            Ok(self.active_route_ids())
        } else {
            self.sync_metrics_handle();
            Err(errors.join("; "))
        }
    }

    async fn start_route(&mut self, cfg: ProxyRouteConfig) -> Result<(), AgentError> {
        let protocol = ProxyProtocol::try_from(cfg.protocol).unwrap_or(ProxyProtocol::Tcp);
        let (cancel_tx, cancel_rx) = watch::channel(false);

        match protocol {
            ProxyProtocol::Http => {
                let (listener, local_addr) = bind_l7_listener(&cfg.listen_addr).await?;
                let metrics = RouteMetrics::new(
                    cfg.route_id.clone(),
                    local_addr.to_string(),
                    cfg.upstream_addr.clone(),
                    ProxyProtocol::Http,
                );
                let handle = tokio::spawn(serve_l7_listener(
                    listener,
                    cfg.clone(),
                    metrics.clone(),
                    self.flows.clone(),
                    cancel_rx,
                ));
                self.routes.insert(
                    cfg.route_id.clone(),
                    ActiveRoute {
                        config: cfg,
                        metrics,
                        cancel_tx,
                        handle,
                    },
                );
            }
            _ => {
                let (listener, local_addr) = bind_l4_listener(&cfg.listen_addr).await?;
                let metrics = RouteMetrics::new(
                    cfg.route_id.clone(),
                    local_addr.to_string(),
                    cfg.upstream_addr.clone(),
                    ProxyProtocol::Tcp,
                );
                let handle = tokio::spawn(serve_l4_listener(
                    listener,
                    cfg.clone(),
                    metrics.clone(),
                    self.flows.clone(),
                    cancel_rx,
                ));
                self.routes.insert(
                    cfg.route_id.clone(),
                    ActiveRoute {
                        config: cfg,
                        metrics,
                        cancel_tx,
                        handle,
                    },
                );
            }
        }

        Ok(())
    }

    pub fn active_route_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.routes.keys().cloned().collect();
        ids.sort();
        ids
    }

    pub async fn shutdown(&mut self) {
        let active: Vec<ActiveRoute> = self.routes.drain().map(|(_, v)| v).collect();
        self.sync_metrics_handle();
        for route in &active {
            let _ = route.cancel_tx.send(true);
        }
        for route in active {
            let _ = route.handle.await;
        }
    }
}
