use crate::error::AgentError;
use crate::proto::aegis::v1::{
    ChaosPolicy, FaultType, ProxyFlowEvent, ProxyProtocol, ProxyRouteConfig,
};
use crate::proxy::flow_ring::{FlowHub, RouteMetrics};
use crate::proxy::throttle::TokenBucket;
use crate::proxy::{active_chaos, chaos_remaining_ttl};
use socket2::SockRef;
use std::net::SocketAddr;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tracing::{debug, info, warn};

struct ActiveConnGuard(Arc<RouteMetrics>);

impl Drop for ActiveConnGuard {
    fn drop(&mut self) {
        self.0.active_connections.fetch_sub(1, Ordering::Relaxed);
    }
}

pub async fn bind_l4_listener(listen_addr: &str) -> Result<(TcpListener, SocketAddr), AgentError> {
    let listener =
        TcpListener::bind(listen_addr)
            .await
            .map_err(|source| AgentError::ProxyBind {
                addr: listen_addr.to_owned(),
                source,
            })?;
    let local_addr = listener
        .local_addr()
        .map_err(|source| AgentError::ProxyBind {
            addr: listen_addr.to_owned(),
            source,
        })?;
    Ok((listener, local_addr))
}

pub async fn serve_l4_listener(
    listener: TcpListener,
    cfg: ProxyRouteConfig,
    metrics: Arc<RouteMetrics>,
    flows: Arc<FlowHub>,
    mut cancel_rx: watch::Receiver<bool>,
) {
    let throttle = cfg
        .chaos
        .as_ref()
        .filter(|c| c.enabled)
        .and_then(|c| c.throttle.as_ref())
        .and_then(|t| TokenBucket::new(t.bytes_per_sec, t.burst_bytes))
        .map(Arc::new);

    let connect_timeout = Duration::from_millis(if cfg.connect_timeout_ms > 0 {
        u64::from(cfg.connect_timeout_ms)
    } else {
        3000
    });

    info!(route_id = %cfg.route_id, listen = %metrics.listen_addr, upstream = %cfg.upstream_addr, "L4 chaos proxy listener started");

    let mut expiry_deadline = chaos_remaining_ttl(cfg.chaos.as_ref());

    loop {
        tokio::select! {
            accept_res = listener.accept() => {
                match accept_res {
                    Ok((client_stream, peer_addr)) => {
                        let route_cfg = cfg.clone();
                        let route_metrics = metrics.clone();
                        let flow_hub = flows.clone();
                        let bucket = throttle.clone();
                        tokio::spawn(async move {
                            handle_l4_conn(
                                client_stream,
                                peer_addr,
                                route_cfg,
                                route_metrics,
                                flow_hub,
                                bucket,
                                connect_timeout,
                            ).await;
                        });
                    }
                    Err(err) => {
                        warn!(route_id = %cfg.route_id, error = %err, "L4 accept error");
                    }
                }
            }
            _ = async {
                match expiry_deadline {
                    Some(dur) => tokio::time::sleep(dur).await,
                    None => std::future::pending::<()>().await,
                }
            } => {
                expiry_deadline = None;
                info!(route_id = %cfg.route_id, "L4 chaos policy expired locally; disabling fault injection");
            }
            _ = cancel_rx.changed() => {
                if *cancel_rx.borrow() {
                    break;
                }
            }
        }
    }

    metrics.active.store(false, Ordering::Relaxed);
    info!(route_id = %cfg.route_id, "L4 chaos proxy listener stopped");
}

async fn handle_l4_conn(
    mut client: TcpStream,
    peer_addr: SocketAddr,
    cfg: ProxyRouteConfig,
    metrics: Arc<RouteMetrics>,
    flows: Arc<FlowHub>,
    throttle: Option<Arc<TokenBucket>>,
    connect_timeout: Duration,
) {
    let started = Instant::now();
    metrics.active_connections.fetch_add(1, Ordering::Relaxed);
    metrics.total_requests.fetch_add(1, Ordering::Relaxed);
    let _guard = ActiveConnGuard(metrics.clone());
    let _ = client.set_nodelay(true);

    let (dest_ip, dest_port) = split_addr(&cfg.upstream_addr);
    let chaos = active_chaos(cfg.chaos.as_ref());
    let active_throttle = if chaos.is_some() { throttle } else { None };

    if let Some(drop_fault) = chaos.and_then(|c| c.drop.as_ref()) {
        if drop_fault.probability > 0.0 && fastrand::f64() < drop_fault.probability {
            if drop_fault.reset_connection {
                let sock_ref = SockRef::from(&client);
                let _ = sock_ref.set_linger(Some(Duration::ZERO));
            }
            drop(client);
            metrics.dropped_connections.fetch_add(1, Ordering::Relaxed);
            metrics.faults_injected.fetch_add(1, Ordering::Relaxed);
            flows.push(ProxyFlowEvent {
                route_id: cfg.route_id,
                protocol: ProxyProtocol::Tcp as i32,
                source_addr: peer_addr.ip().to_string(),
                source_port: u32::from(peer_addr.port()),
                dest_addr: dest_ip,
                dest_port,
                latency_ns: started.elapsed().as_nanos() as u64,
                injected_fault: FaultType::PacketDrop as i32,
                dropped: true,
                error_message: if drop_fault.reset_connection {
                    "injected TCP RST".to_owned()
                } else {
                    "injected TCP drop".to_owned()
                },
                ..Default::default()
            });
            return;
        }
    }

    let (injected_fault, injected_delay_ns) = apply_latency_fault(chaos).await;
    if injected_delay_ns > 0 {
        metrics.faults_injected.fetch_add(1, Ordering::Relaxed);
    }

    let upstream_res =
        tokio::time::timeout(connect_timeout, TcpStream::connect(&cfg.upstream_addr)).await;
    let mut upstream = match upstream_res {
        Ok(Ok(stream)) => stream,
        Ok(Err(err)) => {
            debug!(route_id = %cfg.route_id, error = %err, "L4 upstream connect failed");
            flows.push(ProxyFlowEvent {
                route_id: cfg.route_id,
                protocol: ProxyProtocol::Tcp as i32,
                source_addr: peer_addr.ip().to_string(),
                source_port: u32::from(peer_addr.port()),
                dest_addr: dest_ip,
                dest_port,
                latency_ns: started.elapsed().as_nanos() as u64,
                injected_fault: injected_fault as i32,
                injected_delay_ns,
                error_message: err.to_string(),
                ..Default::default()
            });
            return;
        }
        Err(_) => {
            flows.push(ProxyFlowEvent {
                route_id: cfg.route_id,
                protocol: ProxyProtocol::Tcp as i32,
                source_addr: peer_addr.ip().to_string(),
                source_port: u32::from(peer_addr.port()),
                dest_addr: dest_ip,
                dest_port,
                latency_ns: started.elapsed().as_nanos() as u64,
                injected_fault: injected_fault as i32,
                injected_delay_ns,
                error_message: "upstream connect timeout".to_owned(),
                ..Default::default()
            });
            return;
        }
    };
    let _ = upstream.set_nodelay(true);

    let (bytes_in, bytes_out, throttled_bytes, err_msg) = match active_throttle {
        Some(bucket) => {
            let (mut cr, mut cw) = client.into_split();
            let (mut ur, mut uw) = upstream.into_split();
            let b_in = bucket.clone();
            let b_out = bucket;
            let c2u = tokio::spawn(async move { copy_throttled(&mut cr, &mut uw, b_in).await });
            let u2c = tokio::spawn(async move { copy_throttled(&mut ur, &mut cw, b_out).await });
            let (r1, r2) = tokio::join!(c2u, u2c);
            let (bin, t1, e1) = r1.unwrap_or((0, 0, None));
            let (bout, t2, e2) = r2.unwrap_or((0, 0, None));
            (bin, bout, t1 + t2, e1.or(e2).unwrap_or_default())
        }
        None => match tokio::io::copy_bidirectional(&mut client, &mut upstream).await {
            Ok((bin, bout)) => (bin, bout, 0, String::new()),
            Err(err) => (0, 0, 0, err.to_string()),
        },
    };

    let latency_ns = started.elapsed().as_nanos() as u64;
    metrics
        .total_bytes_in
        .fetch_add(bytes_in, Ordering::Relaxed);
    metrics
        .total_bytes_out
        .fetch_add(bytes_out, Ordering::Relaxed);
    metrics
        .throttled_bytes
        .fetch_add(throttled_bytes, Ordering::Relaxed);
    metrics.latency.record_ns(latency_ns);

    let final_fault = if throttled_bytes > 0 && injected_fault == FaultType::None {
        metrics.faults_injected.fetch_add(1, Ordering::Relaxed);
        FaultType::BandwidthThrottle
    } else {
        injected_fault
    };

    flows.push(ProxyFlowEvent {
        route_id: cfg.route_id,
        protocol: ProxyProtocol::Tcp as i32,
        source_addr: peer_addr.ip().to_string(),
        source_port: u32::from(peer_addr.port()),
        dest_addr: dest_ip,
        dest_port,
        bytes_in,
        bytes_out,
        latency_ns,
        injected_fault: final_fault as i32,
        injected_delay_ns,
        dropped: false,
        error_message: err_msg,
        ..Default::default()
    });
}

async fn copy_throttled<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    reader: &mut R,
    writer: &mut W,
    bucket: Arc<TokenBucket>,
) -> (u64, u64, Option<String>) {
    let mut buf = [0u8; 8192];
    let mut total = 0u64;
    let mut throttled = 0u64;
    loop {
        match reader.read(&mut buf).await {
            Ok(0) => {
                let _ = writer.shutdown().await;
                return (total, throttled, None);
            }
            Ok(n) => {
                throttled += bucket.consume(n).await;
                if let Err(err) = writer.write_all(&buf[..n]).await {
                    return (total, throttled, Some(err.to_string()));
                }
                total += n as u64;
            }
            Err(err) => return (total, throttled, Some(err.to_string())),
        }
    }
}

pub(crate) async fn apply_latency_fault(chaos: Option<&ChaosPolicy>) -> (FaultType, u64) {
    let Some(lat) = chaos.and_then(|c| c.latency.as_ref()) else {
        return (FaultType::None, 0);
    };
    if lat.probability <= 0.0 || fastrand::f64() >= lat.probability {
        return (FaultType::None, 0);
    }
    let jitter = if lat.jitter_ms > 0 {
        fastrand::u32(0..=lat.jitter_ms)
    } else {
        0
    };
    let total_ms = u64::from(lat.delay_ms) + u64::from(jitter);
    if total_ms > 0 {
        let dur = Duration::from_millis(total_ms);
        tokio::time::sleep(dur).await;
        return (FaultType::Latency, dur.as_nanos() as u64);
    }
    (FaultType::None, 0)
}

pub(crate) fn split_addr(addr: &str) -> (String, u32) {
    if let Ok(parsed) = addr.parse::<SocketAddr>() {
        return (parsed.ip().to_string(), u32::from(parsed.port()));
    }
    match addr.rsplit_once(':') {
        Some((host, port)) => (host.to_owned(), port.parse::<u32>().unwrap_or(0)),
        None => (addr.to_owned(), 0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::aegis::v1::DropFault;
    use tokio::io::ErrorKind;

    #[tokio::test]
    async fn l4_drop_fault_resets_connection_with_rst() {
        let (listener, addr) = bind_l4_listener("127.0.0.1:0").await.unwrap();
        let cfg = ProxyRouteConfig {
            route_id: "rst-route".into(),
            listen_addr: addr.to_string(),
            upstream_addr: "127.0.0.1:9".into(),
            protocol: ProxyProtocol::Tcp as i32,
            enabled: true,
            chaos: Some(ChaosPolicy {
                enabled: true,
                drop: Some(DropFault {
                    probability: 1.0,
                    reset_connection: true,
                }),
                ..Default::default()
            }),
            connect_timeout_ms: 500,
        };

        let metrics = RouteMetrics::new(
            cfg.route_id.clone(),
            addr.to_string(),
            cfg.upstream_addr.clone(),
            ProxyProtocol::Tcp,
        );
        let flows = FlowHub::new(32);
        let (cancel_tx, cancel_rx) = watch::channel(false);

        let srv = tokio::spawn(serve_l4_listener(
            listener,
            cfg,
            metrics.clone(),
            flows.clone(),
            cancel_rx,
        ));

        let mut client = TcpStream::connect(addr).await.unwrap();
        let mut buf = [0u8; 16];
        let res = client.read(&mut buf).await;
        match res {
            Err(e) => assert_eq!(e.kind(), ErrorKind::ConnectionReset),
            Ok(0) => {} // timing-dependent fast close fallback
            Ok(n) => panic!("expected RST/EOF, unexpectedly read {n} bytes"),
        }

        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(metrics.dropped_connections.load(Ordering::Relaxed), 1);
        let events = flows.drain_all();
        assert_eq!(events.len(), 1);
        assert!(events[0].dropped);
        assert_eq!(events[0].injected_fault, FaultType::PacketDrop as i32);

        let _ = cancel_tx.send(true);
        let _ = srv.await;
    }
}
