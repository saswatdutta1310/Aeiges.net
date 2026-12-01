mod collector;
mod config;
mod error;
mod proto;
mod proxy;
mod reconciler;
mod sandbox;
mod transport;

use anyhow::Context;
use clap::Parser;
use collector::self_health::read_self_rss_bytes;
use collector::TelemetryCollector;
use config::AgentConfig;
use reconciler::StateReconciler;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::signal::unix::{signal, SignalKind};
use tokio::sync::watch;
use tracing::info;
use tracing_subscriber::EnvFilter;
use transport::grpc_stream::{run_transport, NodeIdentity};
use transport::TransportState;

#[global_allocator]
static GLOBAL: tikv_jemallocator::Jemalloc = tikv_jemallocator::Jemalloc;

#[repr(transparent)]
struct SyncCStrPtr(*const std::ffi::c_char);
unsafe impl Sync for SyncCStrPtr {}

// Baked-in jemalloc tuning (mirrors .cargo/config.toml) so RSS stays <8 MB
// even if built from a different working directory without .cargo/config.toml.
#[allow(non_upper_case_globals)]
#[export_name = "_rjem_malloc_conf"]
static RJEM_MALLOC_CONF: SyncCStrPtr = SyncCStrPtr(
    c"background_thread:true,narenas:2,dirty_decay_ms:100,muzzy_decay_ms:100,thp:never,metadata_thp:disabled".as_ptr(),
);

fn main() -> anyhow::Result<()> {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .compact()
        .init();

    let cfg = AgentConfig::parse();

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(2)
        .thread_name("aegisd-io")
        .enable_all()
        .build()
        .context("failed to build constrained Tokio runtime")?;

    runtime.block_on(async_main(cfg))
}

async fn async_main(cfg: AgentConfig) -> anyhow::Result<()> {
    let mut collector = TelemetryCollector::new(cfg.node_id.clone(), cfg.max_processes);
    let page_size = collector.page_size();
    let identity = NodeIdentity {
        node_id: collector.node_id().to_owned(),
        hostname: collector.hostname().to_owned(),
        kernel_version: collector.kernel_version().to_owned(),
        page_size,
    };

    let initial_interval = cfg.collection_interval();
    let state = TransportState::new(cfg.ring_capacity, initial_interval.as_millis() as u64);
    let reconciler = StateReconciler::new(cfg.flow_ring_capacity, &cfg.cgroup_root, state.clone());
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let collector_stop = Arc::new(AtomicBool::new(false));

    info!(
        node_id = %identity.node_id,
        kernel = %identity.kernel_version,
        endpoint = %cfg.hub_endpoint,
        interval_ms = cfg.interval_ms,
        ring_capacity = cfg.ring_capacity,
        cgroup_root = %cfg.cgroup_root,
        initial_rss_kb = read_self_rss_bytes(page_size) / 1024,
        "starting aegisd data-plane daemon"
    );

    // Dedicated OS thread owns TelemetryCollector with zero async lock contention.
    let collector_state = state.clone();
    let collector_reconciler = reconciler.clone();
    let collector_flag = collector_stop.clone();
    let collector_handle = std::thread::Builder::new()
        .name("aegis-collector".into())
        .spawn(move || {
            let mut seq: u64 = 1;
            while !collector_flag.load(Ordering::Relaxed) {
                let tick_start = Instant::now();
                let dropped = collector_state.dropped_frames.load(Ordering::Relaxed);
                let gen = collector_state.applied_generation.load(Ordering::Relaxed);
                let hash = collector_state.applied_config_hash();

                let frame =
                    collector.collect_frame(seq, dropped, gen, &hash, &collector_reconciler);
                seq = seq.wrapping_add(1);
                collector_state.push_frame(frame);

                let interval = Duration::from_millis(
                    collector_state.interval_ms.load(Ordering::Relaxed).max(20),
                );
                let elapsed = tick_start.elapsed();
                if let Some(remaining) = interval.checked_sub(elapsed) {
                    std::thread::sleep(remaining);
                }
            }
        })
        .context("failed to spawn collector thread")?;

    let auth_token = cfg.auth_token.clone().filter(|t| !t.is_empty());
    let transport_task = tokio::spawn(run_transport(
        cfg.hub_endpoint.clone(),
        auth_token,
        identity,
        state.clone(),
        reconciler.clone(),
        shutdown_rx,
    ));

    wait_for_shutdown(cfg.run_secs).await?;

    let final_rss = read_self_rss_bytes(page_size);
    let dropped = state.dropped_frames.load(Ordering::Relaxed);
    info!(
        rss_bytes = final_rss,
        rss_mib = format_args!("{:.2}", final_rss as f64 / (1024.0 * 1024.0)),
        dropped_frames = dropped,
        buffered_frames = state.len(),
        "shutting down aegisd"
    );

    collector_stop.store(true, Ordering::Relaxed);
    let _ = shutdown_tx.send(true);
    reconciler.shutdown().await;
    let _ = tokio::time::timeout(Duration::from_secs(2), transport_task).await;
    let _ = collector_handle.join();

    Ok(())
}

async fn wait_for_shutdown(run_secs: Option<u64>) -> anyhow::Result<()> {
    let mut sigterm = signal(SignalKind::terminate()).context("failed to register SIGTERM")?;
    let mut sigint = signal(SignalKind::interrupt()).context("failed to register SIGINT")?;

    match run_secs {
        Some(secs) => {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(secs)) => {
                    info!(secs, "run duration elapsed");
                }
                _ = sigterm.recv() => info!("received SIGTERM"),
                _ = sigint.recv() => info!("received SIGINT"),
            }
        }
        None => {
            tokio::select! {
                _ = sigterm.recv() => info!("received SIGTERM"),
                _ = sigint.recv() => info!("received SIGINT"),
            }
        }
    }
    Ok(())
}
