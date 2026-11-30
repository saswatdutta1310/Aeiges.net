use crate::proto::aegis::v1::{ProxyFlowEvent, ProxyProtocol, ProxyRouteStats};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

const HIST_BUCKETS: usize = 32;

/// Zero-allocation log-2 latency histogram covering ~1us to ~4.3s+ in nanoseconds.
#[derive(Debug)]
pub struct LatencyHistogram {
    buckets: [AtomicU64; HIST_BUCKETS],
    count: AtomicU64,
}

impl LatencyHistogram {
    pub fn new() -> Self {
        Self {
            buckets: std::array::from_fn(|_| AtomicU64::new(0)),
            count: AtomicU64::new(0),
        }
    }

    pub fn record_ns(&self, latency_ns: u64) {
        let us = (latency_ns / 1_000).max(1);
        let idx = (63 - us.leading_zeros() as usize).min(HIST_BUCKETS - 1);
        self.buckets[idx].fetch_add(1, Ordering::Relaxed);
        self.count.fetch_add(1, Ordering::Relaxed);
    }

    pub fn quantile_ns(&self, q: f64) -> u64 {
        let total = self.count.load(Ordering::Relaxed);
        if total == 0 {
            return 0;
        }
        let target = ((total as f64) * q.clamp(0.0, 1.0)).ceil() as u64;
        let mut cumulative = 0u64;
        for (idx, bucket) in self.buckets.iter().enumerate() {
            cumulative += bucket.load(Ordering::Relaxed);
            if cumulative >= target.max(1) {
                return (1u64 << idx).saturating_mul(1_000);
            }
        }
        (1u64 << (HIST_BUCKETS - 1)).saturating_mul(1_000)
    }

    pub fn p50_ns(&self) -> u64 {
        self.quantile_ns(0.50)
    }

    pub fn p95_ns(&self) -> u64 {
        self.quantile_ns(0.95)
    }

    pub fn p99_ns(&self) -> u64 {
        self.quantile_ns(0.99)
    }
}

#[derive(Debug)]
pub struct RouteMetrics {
    pub route_id: String,
    pub listen_addr: String,
    pub upstream_addr: String,
    pub protocol: ProxyProtocol,
    pub active: AtomicBool,
    pub active_connections: AtomicU64,
    pub total_requests: AtomicU64,
    pub total_bytes_in: AtomicU64,
    pub total_bytes_out: AtomicU64,
    pub faults_injected: AtomicU64,
    pub dropped_connections: AtomicU64,
    pub throttled_bytes: AtomicU64,
    pub latency: LatencyHistogram,
}

impl RouteMetrics {
    pub fn new(
        route_id: String,
        listen_addr: String,
        upstream_addr: String,
        protocol: ProxyProtocol,
    ) -> Arc<Self> {
        Arc::new(Self {
            route_id,
            listen_addr,
            upstream_addr,
            protocol,
            active: AtomicBool::new(true),
            active_connections: AtomicU64::new(0),
            total_requests: AtomicU64::new(0),
            total_bytes_in: AtomicU64::new(0),
            total_bytes_out: AtomicU64::new(0),
            faults_injected: AtomicU64::new(0),
            dropped_connections: AtomicU64::new(0),
            throttled_bytes: AtomicU64::new(0),
            latency: LatencyHistogram::new(),
        })
    }

    pub fn to_proto(&self) -> ProxyRouteStats {
        tracing::trace!(
            route_id = %self.route_id,
            p50_ns = self.latency.p50_ns(),
            p95_ns = self.latency.p95_ns(),
            p99_ns = self.latency.p99_ns(),
            "route latency quantiles"
        );
        ProxyRouteStats {
            route_id: self.route_id.clone(),
            listen_addr: self.listen_addr.clone(),
            upstream_addr: self.upstream_addr.clone(),
            protocol: self.protocol as i32,
            active: self.active.load(Ordering::Relaxed),
            active_connections: self.active_connections.load(Ordering::Relaxed),
            total_requests: self.total_requests.load(Ordering::Relaxed),
            total_bytes_in: self.total_bytes_in.load(Ordering::Relaxed),
            total_bytes_out: self.total_bytes_out.load(Ordering::Relaxed),
            faults_injected: self.faults_injected.load(Ordering::Relaxed),
            dropped_connections: self.dropped_connections.load(Ordering::Relaxed),
            throttled_bytes: self.throttled_bytes.load(Ordering::Relaxed),
        }
    }
}

/// Bounded ring buffer collecting ProxyFlowEvent records for the 100ms telemetry tick.
#[derive(Debug)]
pub struct FlowHub {
    ring: Mutex<VecDeque<ProxyFlowEvent>>,
    capacity: usize,
    next_flow_id: AtomicU64,
}

impl FlowHub {
    pub fn new(capacity: usize) -> Arc<Self> {
        let cap = capacity.max(16);
        Arc::new(Self {
            ring: Mutex::new(VecDeque::with_capacity(cap)),
            capacity: cap,
            next_flow_id: AtomicU64::new(1),
        })
    }

    pub fn push(&self, mut event: ProxyFlowEvent) {
        event.flow_id = self.next_flow_id.fetch_add(1, Ordering::Relaxed);
        if event.timestamp_ns == 0 {
            event.timestamp_ns = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0);
        }
        let mut guard = self.ring.lock().expect("flow ring mutex poisoned");
        if guard.len() >= self.capacity {
            guard.pop_front();
        }
        guard.push_back(event);
    }

    pub fn drain_all(&self) -> Vec<ProxyFlowEvent> {
        let mut guard = self.ring.lock().expect("flow ring mutex poisoned");
        guard.drain(..).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn histogram_computes_quantiles() {
        let hist = LatencyHistogram::new();
        for us in 1..=100 {
            hist.record_ns(us * 1_000);
        }
        assert!(hist.p50_ns() >= 32_000 && hist.p50_ns() <= 64_000);
        assert!(hist.p95_ns() >= 64_000);
        assert!(hist.p99_ns() >= hist.p95_ns());
    }
}
