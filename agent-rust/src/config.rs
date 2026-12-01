use clap::Parser;
use std::time::Duration;

#[derive(Debug, Clone, Parser)]
#[command(
    name = "aegisd",
    version,
    about = "Aegis-Net Linux data-plane daemon (telemetry, chaos proxy, process sandbox)"
)]
pub struct AgentConfig {
    /// Unique node identifier reported to aegis-hub (defaults to system hostname).
    #[arg(long, env = "AEGIS_NODE_ID")]
    pub node_id: Option<String>,

    /// Control plane endpoint (e.g. http://127.0.0.1:9090 or unix:///run/aegis/aegis-hub.sock).
    #[arg(
        long,
        env = "AEGIS_HUB_ENDPOINT",
        default_value = "http://127.0.0.1:9090"
    )]
    pub hub_endpoint: String,

    /// Telemetry collection interval in milliseconds.
    #[arg(long, env = "AEGIS_INTERVAL_MS", default_value_t = 100)]
    pub interval_ms: u64,

    /// Bounded offline TelemetryFrame ring buffer capacity.
    #[arg(long, env = "AEGIS_RING_CAPACITY", default_value_t = 64)]
    pub ring_capacity: usize,

    /// Maximum number of processes emitted per TelemetryFrame (0 = unlimited).
    #[arg(long, env = "AEGIS_MAX_PROCESSES", default_value_t = 64)]
    pub max_processes: usize,

    /// Bounded ProxyFlowEvent ring buffer capacity.
    #[arg(long, env = "AEGIS_FLOW_RING_CAPACITY", default_value_t = 256)]
    pub flow_ring_capacity: usize,

    /// Root cgroup v2 directory managed by aegisd for sandboxes.
    #[arg(
        long,
        env = "AEGIS_CGROUP_ROOT",
        default_value = "/sys/fs/cgroup/aegis"
    )]
    pub cgroup_root: String,

    /// Optional duration in seconds before clean self-shutdown (useful for smoke tests).
    #[arg(long, env = "AEGIS_RUN_SECS")]
    pub run_secs: Option<u64>,

    /// Optional bearer authentication token sent on gRPC calls to aegis-hub.
    #[arg(long, env = "AEGIS_AUTH_TOKEN")]
    pub auth_token: Option<String>,
}

impl AgentConfig {
    pub fn collection_interval(&self) -> Duration {
        Duration::from_millis(self.interval_ms.max(20))
    }
}
