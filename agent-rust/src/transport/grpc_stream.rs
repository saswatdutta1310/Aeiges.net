use crate::collector::self_health::read_self_rss_bytes;
use crate::proto::aegis::v1::control_service_client::ControlServiceClient;
use crate::proto::aegis::v1::telemetry_service_client::TelemetryServiceClient;
use crate::proto::aegis::v1::{
    agent_control_event, hub_control_command, AgentControlEvent, AgentHeartbeat, AgentHello,
    TelemetryFrame,
};
use crate::reconciler::SharedReconciler;
use crate::transport::uds::connect_channel;
use crate::transport::SharedTransportState;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::Ordering;
use std::task::{Context, Poll};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, watch};
use tonic::transport::Channel;
use tracing::{debug, info, warn};

struct ChannelStream<T> {
    rx: mpsc::Receiver<T>,
}

impl<T> tonic::codegen::tokio_stream::Stream for ChannelStream<T> {
    type Item = T;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.rx.poll_recv(cx)
    }
}

pub struct NodeIdentity {
    pub node_id: String,
    pub hostname: String,
    pub kernel_version: String,
    pub page_size: u64,
}

pub async fn run_transport(
    endpoint: String,
    auth_token: Option<String>,
    identity: NodeIdentity,
    state: SharedTransportState,
    reconciler: SharedReconciler,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut backoff = Duration::from_millis(250);
    let max_backoff = Duration::from_secs(5);

    loop {
        if *shutdown_rx.borrow() {
            break;
        }

        match connect_channel(&endpoint).await {
            Ok(channel) => {
                info!(%endpoint, "connected to aegis-hub gRPC channel");
                backoff = Duration::from_millis(250);

                let telem_fut = run_telemetry_session(
                    channel.clone(),
                    auth_token.clone(),
                    state.clone(),
                    shutdown_rx.clone(),
                );
                let ctrl_fut = run_control_session(
                    channel,
                    auth_token.clone(),
                    &identity,
                    state.clone(),
                    reconciler.clone(),
                    shutdown_rx.clone(),
                );

                tokio::select! {
                    res = telem_fut => {
                        if let Err(err) = res {
                            warn!(error = %err, "telemetry stream ended");
                        }
                    }
                    res = ctrl_fut => {
                        if let Err(err) = res {
                            warn!(error = %err, "control stream ended");
                        }
                    }
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                }
            }
            Err(err) => {
                debug!(%endpoint, error = %err, backoff_ms = backoff.as_millis() as u64, "hub unreachable, buffering locally");
            }
        }

        if *shutdown_rx.borrow() {
            break;
        }

        tokio::select! {
            _ = tokio::time::sleep(backoff) => {}
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
        }
        backoff = (backoff * 2).min(max_backoff);
    }

    info!("transport loop stopped cleanly");
}

async fn run_telemetry_session(
    channel: Channel,
    auth_token: Option<String>,
    state: SharedTransportState,
    mut shutdown_rx: watch::Receiver<bool>,
) -> Result<(), Box<tonic::Status>> {
    let mut client = TelemetryServiceClient::new(channel);
    let (tx, rx) = mpsc::channel::<TelemetryFrame>(16);

    // Spawn outbound feeder BEFORE awaiting stream_telemetry() so the initial
    // TelemetryFrame is sent immediately and doesn't deadlock waiting for server headers.
    let state_send = state.clone();
    let mut shutdown_send = shutdown_rx.clone();
    let sender_task = tokio::spawn(async move {
        loop {
            let next_frame = state_send.pop_frame();
            match next_frame {
                Some(frame) => {
                    if tx.send(frame).await.is_err() {
                        break;
                    }
                }
                None => {
                    tokio::select! {
                        _ = state_send.notify.notified() => {}
                        _ = shutdown_send.changed() => {
                            if *shutdown_send.borrow() {
                                break;
                            }
                        }
                    }
                }
            }
            if *shutdown_send.borrow() {
                break;
            }
        }
    });

    let req = match attach_auth(
        tonic::Request::new(ChannelStream { rx }),
        auth_token.as_deref(),
    ) {
        Ok(req) => req,
        Err(status) => {
            sender_task.abort();
            return Err(status);
        }
    };

    let response = match client.stream_telemetry(req).await {
        Ok(resp) => resp,
        Err(status) => {
            sender_task.abort();
            return Err(Box::new(status));
        }
    };
    let mut inbound = response.into_inner();

    loop {
        tokio::select! {
            msg = inbound.message() => {
                match msg.map_err(Box::new)? {
                    Some(ack) => {
                        if ack.suggested_interval_ms >= 20 {
                            state
                                .interval_ms
                                .store(u64::from(ack.suggested_interval_ms), Ordering::Relaxed);
                        }
                        if ack.hub_dropped_broadcasts > 0 {
                            debug!(
                                acked_seq = ack.acked_seq,
                                hub_dropped = ack.hub_dropped_broadcasts,
                                "telemetry ack received"
                            );
                        }
                    }
                    None => break,
                }
            }
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
        }
    }

    sender_task.abort();
    Ok(())
}

async fn run_control_session(
    channel: Channel,
    auth_token: Option<String>,
    identity: &NodeIdentity,
    state: SharedTransportState,
    reconciler: SharedReconciler,
    mut shutdown_rx: watch::Receiver<bool>,
) -> Result<(), Box<tonic::Status>> {
    let mut client = ControlServiceClient::new(channel);
    let (tx, rx) = mpsc::channel::<AgentControlEvent>(16);

    let cgroups_v2_available = Path::new("/sys/fs/cgroup/cgroup.controllers").exists();
    let namespaces_available = Path::new("/proc/self/ns/pid").exists();

    let hello = AgentControlEvent {
        node_id: identity.node_id.clone(),
        hostname: identity.hostname.clone(),
        sent_at_ns: now_ns(),
        payload: Some(agent_control_event::Payload::Hello(AgentHello {
            agent_version: env!("CARGO_PKG_VERSION").to_owned(),
            kernel_version: identity.kernel_version.clone(),
            cgroups_v2_available,
            namespaces_available,
            applied_generation: state.applied_generation.load(Ordering::Relaxed),
            applied_config_hash: state.applied_config_hash(),
        })),
    };
    let _ = tx.send(hello).await;

    let req = attach_auth(
        tonic::Request::new(ChannelStream { rx }),
        auth_token.as_deref(),
    )?;
    let response = client.connect_control(req).await.map_err(Box::new)?;
    let mut inbound = response.into_inner();
    let mut heartbeat_tick = tokio::time::interval(Duration::from_secs(5));
    heartbeat_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            msg = inbound.message() => {
                match msg.map_err(Box::new)? {
                    Some(cmd) => {
                        match cmd.payload {
                            Some(hub_control_command::Payload::Ping(ping)) => {
                                debug!(nonce = ping.nonce, command_id = %cmd.command_id, "control ping received");
                            }
                            Some(hub_control_command::Payload::ApplyState(desired)) => {
                                info!(
                                    generation = desired.generation,
                                    config_hash = %desired.config_hash,
                                    routes = desired.proxy_routes.len(),
                                    sandboxes = desired.sandboxes.len(),
                                    "reconciling DesiredState snapshot"
                                );
                                let result = reconciler.apply_desired_state(desired).await;
                                if !result.success {
                                    warn!(
                                        generation = result.generation,
                                        error = %result.error_message,
                                        "DesiredState reconciliation reported partial failure"
                                    );
                                }

                                let ack = AgentControlEvent {
                                    node_id: identity.node_id.clone(),
                                    hostname: identity.hostname.clone(),
                                    sent_at_ns: now_ns(),
                                    payload: Some(agent_control_event::Payload::ReconcileResult(
                                        result,
                                    )),
                                };
                                if tx.send(ack).await.is_err() {
                                    break;
                                }
                            }
                            Some(hub_control_command::Payload::SandboxSignal(sig)) => {
                                info!(sandbox_id = %sig.sandbox_id, signal = sig.signal, "applying sandbox signal");
                                reconciler.handle_sandbox_signal(&sig);
                            }
                            None => {}
                        }
                    }
                    None => break,
                }
            }
            _ = heartbeat_tick.tick() => {
                let hb = AgentControlEvent {
                    node_id: identity.node_id.clone(),
                    hostname: identity.hostname.clone(),
                    sent_at_ns: now_ns(),
                    payload: Some(agent_control_event::Payload::Heartbeat(AgentHeartbeat {
                        applied_generation: state.applied_generation.load(Ordering::Relaxed),
                        applied_config_hash: state.applied_config_hash(),
                        agent_rss_bytes: read_self_rss_bytes(identity.page_size),
                    })),
                };
                if tx.send(hb).await.is_err() {
                    break;
                }
            }
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
        }
    }

    Ok(())
}

fn attach_auth<T>(
    mut req: tonic::Request<T>,
    auth_token: Option<&str>,
) -> Result<tonic::Request<T>, Box<tonic::Status>> {
    if let Some(token) = auth_token.filter(|t| !t.is_empty()) {
        let header_val = format!("Bearer {token}")
            .parse::<tonic::metadata::MetadataValue<tonic::metadata::Ascii>>()
            .map_err(|_| {
                Box::new(tonic::Status::invalid_argument(
                    "invalid auth token characters",
                ))
            })?;
        req.metadata_mut().insert("authorization", header_val);
    }
    Ok(req)
}

fn now_ns() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::attach_auth;
    use crate::config::AgentConfig;
    use clap::Parser;

    #[test]
    fn attach_auth_adds_bearer_header_when_configured() {
        let req = attach_auth(tonic::Request::new(()), Some("secret-token")).expect("valid token");
        let val = req
            .metadata()
            .get("authorization")
            .and_then(|v| v.to_str().ok());
        assert_eq!(val, Some("Bearer secret-token"));

        let req_none = attach_auth(tonic::Request::new(()), None).expect("none token");
        assert!(req_none.metadata().get("authorization").is_none());

        let req_empty = attach_auth(tonic::Request::new(()), Some("")).expect("empty token");
        assert!(req_empty.metadata().get("authorization").is_none());
    }

    #[test]
    fn agent_config_parses_auth_token_flag() {
        let cfg = AgentConfig::try_parse_from(["aegisd", "--auth-token", "tok-123"])
            .expect("parse auth-token");
        assert_eq!(cfg.auth_token.as_deref(), Some("tok-123"));
    }
}
