pub mod proc_host;
pub mod proc_net;
pub mod proc_pid;
pub mod self_health;

use crate::collector::proc_host::HostCollector;
use crate::collector::proc_net::NetCollector;
use crate::collector::proc_pid::PidCollector;
use crate::collector::self_health::read_self_rss_bytes;
use crate::proto::aegis::v1::{AgentHealth, TelemetryFrame};
use crate::reconciler::SharedReconciler;
use nix::unistd::{sysconf, SysconfVar};
use std::fs;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

pub struct TelemetryCollector {
    node_id: String,
    hostname: String,
    kernel_version: String,
    page_size: u64,
    max_processes: usize,
    host: HostCollector,
    pids: PidCollector,
    net: NetCollector,
    scratch: String,
    last_collect_instant: Option<Instant>,
}

impl TelemetryCollector {
    pub fn new(node_id: Option<String>, max_processes: usize) -> Self {
        let hostname = nix::unistd::gethostname()
            .ok()
            .and_then(|os| os.into_string().ok())
            .unwrap_or_else(|| "unknown-host".to_owned());

        let resolved_node_id = node_id.unwrap_or_else(|| hostname.clone());
        let kernel_version = fs::read_to_string("/proc/sys/kernel/osrelease")
            .map(|s| s.trim().to_owned())
            .unwrap_or_else(|_| "unknown".to_owned());

        let clk_tck = sysconf(SysconfVar::CLK_TCK)
            .ok()
            .flatten()
            .and_then(|v| u64::try_from(v).ok())
            .unwrap_or(100);
        let page_size = sysconf(SysconfVar::PAGE_SIZE)
            .ok()
            .flatten()
            .and_then(|v| u64::try_from(v).ok())
            .unwrap_or(4096);

        let num_cpus = std::thread::available_parallelism()
            .map(|n| n.get() as u32)
            .unwrap_or(1);

        Self {
            node_id: resolved_node_id,
            hostname,
            kernel_version,
            page_size,
            max_processes,
            host: HostCollector::new(num_cpus),
            pids: PidCollector::new(clk_tck, page_size),
            net: NetCollector::new(),
            scratch: String::with_capacity(8192),
            last_collect_instant: None,
        }
    }

    pub fn node_id(&self) -> &str {
        &self.node_id
    }

    pub fn hostname(&self) -> &str {
        &self.hostname
    }

    pub fn kernel_version(&self) -> &str {
        &self.kernel_version
    }

    pub fn page_size(&self) -> u64 {
        self.page_size
    }

    pub fn collect_frame(
        &mut self,
        seq: u64,
        dropped_frames: u64,
        applied_config_generation: u64,
        applied_config_hash: &str,
        reconciler: &SharedReconciler,
    ) -> TelemetryFrame {
        let started = Instant::now();
        let elapsed_secs = self
            .last_collect_instant
            .map(|prev| started.duration_since(prev).as_secs_f64())
            .unwrap_or(0.0);
        self.last_collect_instant = Some(started);

        let host = self.host.collect(&mut self.scratch);
        let processes = self
            .pids
            .collect(&mut self.scratch, elapsed_secs, self.max_processes);
        let sockets = self.net.collect(&mut self.scratch, &self.pids);
        let (proxy_flows, proxy_stats, sandboxes, active_proxy_routes, active_sandboxes) =
            reconciler.collect_runtime_snapshot();

        let duration_us = started.elapsed().as_micros() as u64;
        let rss_bytes = read_self_rss_bytes(self.page_size);
        let timestamp_ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);

        TelemetryFrame {
            node_id: self.node_id.clone(),
            hostname: self.hostname.clone(),
            kernel_version: self.kernel_version.clone(),
            seq,
            timestamp_ns,
            host: Some(host),
            processes,
            sockets,
            proxy_flows,
            proxy_stats,
            sandboxes,
            agent_health: Some(AgentHealth {
                rss_bytes,
                collection_duration_us: duration_us,
                dropped_frames,
                applied_config_generation,
                applied_config_hash: applied_config_hash.to_owned(),
                active_sandboxes,
                active_proxy_routes,
            }),
        }
    }
}
