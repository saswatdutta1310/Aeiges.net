use crate::error::AgentError;
use crate::proto::aegis::v1::{
    ChaosPolicy, FaultType, HttpFault, ProxyFlowEvent, ProxyProtocol, ProxyRouteConfig,
};
use crate::proxy::flow_ring::{FlowHub, RouteMetrics};
use crate::proxy::l4_tcp::{apply_latency_fault, split_addr};
use crate::proxy::{active_chaos, chaos_remaining_ttl};
use bytes::Bytes;
use http_body_util::{combinators::BoxBody, BodyExt, Full};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode, Uri};
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto::Builder as AutoServerBuilder;
use socket2::SockRef;
use std::net::SocketAddr;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tracing::{info, warn};

type ProxyBody = BoxBody<Bytes, hyper::Error>;

struct ActiveConnGuard(Arc<RouteMetrics>);

impl Drop for ActiveConnGuard {
    fn drop(&mut self) {
        self.0.active_connections.fetch_sub(1, Ordering::Relaxed);
    }
}

pub async fn bind_l7_listener(listen_addr: &str) -> Result<(TcpListener, SocketAddr), AgentError> {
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

pub async fn serve_l7_listener(
    listener: TcpListener,
    cfg: ProxyRouteConfig,
    metrics: Arc<RouteMetrics>,
    flows: Arc<FlowHub>,
    mut cancel_rx: watch::Receiver<bool>,
) {
    let mut connector = HttpConnector::new();
    let timeout_ms = if cfg.connect_timeout_ms > 0 {
        u64::from(cfg.connect_timeout_ms)
    } else {
        3000
    };
    connector.set_connect_timeout(Some(Duration::from_millis(timeout_ms)));
    connector.set_nodelay(true);

    let client: Client<HttpConnector, Incoming> =
        Client::builder(TokioExecutor::new()).build(connector);

    info!(route_id = %cfg.route_id, listen = %metrics.listen_addr, upstream = %cfg.upstream_addr, "L7 HTTP chaos proxy listener started");

    let mut expiry_deadline = chaos_remaining_ttl(cfg.chaos.as_ref());

    loop {
        tokio::select! {
            accept_res = listener.accept() => {
                match accept_res {
                    Ok((stream, peer_addr)) => {
                        let _ = stream.set_nodelay(true);
                        let cfg = cfg.clone();
                        let metrics = metrics.clone();
                        let flows = flows.clone();
                        let client = client.clone();

                        if should_drop_early(&cfg) {
                            metrics.total_requests.fetch_add(1, Ordering::Relaxed);
                            metrics.dropped_connections.fetch_add(1, Ordering::Relaxed);
                            metrics.faults_injected.fetch_add(1, Ordering::Relaxed);
                            if cfg.chaos.as_ref().and_then(|c| c.drop.as_ref()).is_some_and(|d| d.reset_connection) {
                                let _ = SockRef::from(&stream).set_linger(Some(Duration::ZERO));
                            }
                            drop(stream);
                            let (dest_addr, dest_port) = split_addr(&cfg.upstream_addr);
                            flows.push(ProxyFlowEvent {
                                route_id: cfg.route_id,
                                protocol: ProxyProtocol::Http as i32,
                                source_addr: peer_addr.ip().to_string(),
                                source_port: u32::from(peer_addr.port()),
                                dest_addr,
                                dest_port,
                                injected_fault: FaultType::PacketDrop as i32,
                                dropped: true,
                                error_message: "L7 early connection drop".to_owned(),
                                ..Default::default()
                            });
                            continue;
                        }

                        tokio::spawn(async move {
                            metrics.active_connections.fetch_add(1, Ordering::Relaxed);
                            let _conn_guard = ActiveConnGuard(metrics.clone());
                            let io = TokioIo::new(stream);
                            let svc = service_fn(move |req| {
                                handle_http_request(
                                    req,
                                    peer_addr,
                                    cfg.clone(),
                                    metrics.clone(),
                                    flows.clone(),
                                    client.clone(),
                                )
                            });
                            if let Err(err) = AutoServerBuilder::new(TokioExecutor::new())
                                .serve_connection(io, svc)
                                .await
                            {
                                tracing::debug!(error = %err, "L7 HTTP connection closed");
                            }
                        });
                    }
                    Err(err) => {
                        warn!(route_id = %cfg.route_id, error = %err, "L7 accept error");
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
                info!(route_id = %cfg.route_id, "L7 chaos policy expired locally; disabling fault injection");
            }
            _ = cancel_rx.changed() => {
                if *cancel_rx.borrow() {
                    break;
                }
            }
        }
    }

    metrics.active.store(false, Ordering::Relaxed);
    info!(route_id = %cfg.route_id, "L7 HTTP chaos proxy listener stopped");
}

fn should_drop_early(cfg: &ProxyRouteConfig) -> bool {
    let Some(drop_fault) = active_chaos(cfg.chaos.as_ref()).and_then(|c| c.drop.as_ref()) else {
        return false;
    };
    drop_fault.probability > 0.0 && fastrand::f64() < drop_fault.probability
}

async fn handle_http_request(
    mut req: Request<Incoming>,
    peer_addr: SocketAddr,
    cfg: ProxyRouteConfig,
    metrics: Arc<RouteMetrics>,
    flows: Arc<FlowHub>,
    client: Client<HttpConnector, Incoming>,
) -> Result<Response<ProxyBody>, hyper::Error> {
    let started = Instant::now();
    metrics.total_requests.fetch_add(1, Ordering::Relaxed);

    let method = req.method().as_str().to_owned();
    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_owned())
        .unwrap_or_else(|| "/".to_owned());
    let path_only = req.uri().path().to_owned();
    let (dest_addr, dest_port) = split_addr(&cfg.upstream_addr);

    let chaos_header = req
        .headers()
        .get("x-aegis-chaos")
        .and_then(|v| v.to_str().ok())
        .map(str::to_ascii_lowercase);
    let bypass_chaos = matches!(chaos_header.as_deref(), Some("bypass"));
    let force_chaos = matches!(chaos_header.as_deref(), Some("force"));

    let chaos: Option<&ChaosPolicy> = if bypass_chaos {
        None
    } else {
        active_chaos(cfg.chaos.as_ref())
    };

    let (mut fault, delay_ns) = if force_chaos {
        if let Some(lat) = chaos.and_then(|c| c.latency.as_ref()) {
            let dur = Duration::from_millis(u64::from(lat.delay_ms));
            if !dur.is_zero() {
                tokio::time::sleep(dur).await;
            }
            (FaultType::Latency, dur.as_nanos() as u64)
        } else {
            (FaultType::None, 0)
        }
    } else {
        apply_latency_fault(chaos).await
    };

    if delay_ns > 0 {
        metrics.faults_injected.fetch_add(1, Ordering::Relaxed);
    }

    if let Some(http_fault) = chaos.and_then(|c| c.http_fault.as_ref()) {
        if matches_http_fault(http_fault, &method, &path_only, force_chaos) {
            let code_u16 = u16::try_from(http_fault.status_code).unwrap_or(503);
            let status = StatusCode::from_u16(code_u16).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
            let body_bytes = if http_fault.body.is_empty() {
                Bytes::from_static(b"aegis-net injected HTTP fault")
            } else {
                Bytes::from(http_fault.body.clone())
            };
            let out_len = body_bytes.len() as u64;
            fault = FaultType::HttpAbort;
            metrics.faults_injected.fetch_add(1, Ordering::Relaxed);
            metrics
                .total_bytes_out
                .fetch_add(out_len, Ordering::Relaxed);
            let latency_ns = started.elapsed().as_nanos() as u64;
            metrics.latency.record_ns(latency_ns);

            flows.push(ProxyFlowEvent {
                route_id: cfg.route_id,
                protocol: ProxyProtocol::Http as i32,
                source_addr: peer_addr.ip().to_string(),
                source_port: u32::from(peer_addr.port()),
                dest_addr,
                dest_port,
                http_method: method,
                http_path: path_only,
                http_status: u32::from(status.as_u16()),
                bytes_out: out_len,
                latency_ns,
                injected_fault: fault as i32,
                injected_delay_ns: delay_ns,
                dropped: false,
                error_message: String::new(),
                ..Default::default()
            });

            let resp = Response::builder()
                .status(status)
                .header("x-aegis-injected-fault", "http_abort")
                .body(full_body(body_bytes))
                .expect("valid fault response");
            return Ok(resp);
        }
    }

    let target_uri_str = format!("http://{}{}", cfg.upstream_addr, path_and_query);
    let Ok(target_uri) = target_uri_str.parse::<Uri>() else {
        let resp = Response::builder()
            .status(StatusCode::BAD_GATEWAY)
            .body(full_body(Bytes::from_static(b"invalid upstream URI")))
            .expect("valid 502 response");
        return Ok(resp);
    };
    *req.uri_mut() = target_uri;

    match client.request(req).await {
        Ok(resp) => {
            let status_code = u32::from(resp.status().as_u16());
            let latency_ns = started.elapsed().as_nanos() as u64;
            metrics.latency.record_ns(latency_ns);

            flows.push(ProxyFlowEvent {
                route_id: cfg.route_id,
                protocol: ProxyProtocol::Http as i32,
                source_addr: peer_addr.ip().to_string(),
                source_port: u32::from(peer_addr.port()),
                dest_addr,
                dest_port,
                http_method: method,
                http_path: path_only,
                http_status: status_code,
                latency_ns,
                injected_fault: fault as i32,
                injected_delay_ns: delay_ns,
                ..Default::default()
            });

            Ok(resp.map(|body| body.boxed()))
        }
        Err(err) => {
            let latency_ns = started.elapsed().as_nanos() as u64;
            metrics.latency.record_ns(latency_ns);
            flows.push(ProxyFlowEvent {
                route_id: cfg.route_id,
                protocol: ProxyProtocol::Http as i32,
                source_addr: peer_addr.ip().to_string(),
                source_port: u32::from(peer_addr.port()),
                dest_addr,
                dest_port,
                http_method: method,
                http_path: path_only,
                http_status: 502,
                latency_ns,
                injected_fault: fault as i32,
                injected_delay_ns: delay_ns,
                error_message: err.to_string(),
                ..Default::default()
            });

            let resp = Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(full_body(Bytes::from(format!("upstream error: {err}"))))
                .expect("valid 502 response");
            Ok(resp)
        }
    }
}

fn matches_http_fault(fault: &HttpFault, method: &str, path: &str, force: bool) -> bool {
    if !fault.match_path_prefix.is_empty() && !path.starts_with(&fault.match_path_prefix) {
        return false;
    }
    if !fault.match_methods.is_empty()
        && !fault
            .match_methods
            .iter()
            .any(|m| m.eq_ignore_ascii_case(method))
    {
        return false;
    }
    if force {
        return true;
    }
    fault.probability > 0.0 && fastrand::f64() < fault.probability
}

fn full_body(bytes: Bytes) -> ProxyBody {
    Full::new(bytes).map_err(|never| match never {}).boxed()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn l7_http_fault_injects_503_and_supports_bypass_header() {
        // Tiny mock upstream HTTP/1.1 server
        let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream_listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = upstream_listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    let _ = sock.read(&mut buf).await;
                    let _ = sock
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                        .await;
                });
            }
        });

        let (listener, proxy_addr) = bind_l7_listener("127.0.0.1:0").await.unwrap();
        let cfg = ProxyRouteConfig {
            route_id: "api-http".into(),
            listen_addr: proxy_addr.to_string(),
            upstream_addr: upstream_addr.to_string(),
            protocol: ProxyProtocol::Http as i32,
            enabled: true,
            chaos: Some(ChaosPolicy {
                enabled: true,
                http_fault: Some(HttpFault {
                    probability: 1.0,
                    status_code: 503,
                    body: "chaos-503".into(),
                    match_path_prefix: "/api".into(),
                    match_methods: vec!["GET".into()],
                }),
                ..Default::default()
            }),
            connect_timeout_ms: 1000,
        };

        let metrics = RouteMetrics::new(
            cfg.route_id.clone(),
            proxy_addr.to_string(),
            cfg.upstream_addr.clone(),
            ProxyProtocol::Http,
        );
        let flows = FlowHub::new(32);
        let (cancel_tx, cancel_rx) = watch::channel(false);

        let srv = tokio::spawn(serve_l7_listener(
            listener,
            cfg,
            metrics.clone(),
            flows.clone(),
            cancel_rx,
        ));

        let client: Client<HttpConnector, Full<Bytes>> =
            Client::builder(TokioExecutor::new()).build_http();

        // 1) Matching /api/orders -> 503 injected
        let req = Request::builder()
            .method("GET")
            .uri(format!("http://{proxy_addr}/api/orders"))
            .body(Full::new(Bytes::new()))
            .unwrap();
        let resp = client.request(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(&body[..], b"chaos-503");

        // 2) Bypass header -> forwards cleanly to upstream 200 OK
        let req_bypass = Request::builder()
            .method("GET")
            .uri(format!("http://{proxy_addr}/api/orders"))
            .header("x-aegis-chaos", "bypass")
            .body(Full::new(Bytes::new()))
            .unwrap();
        let resp_ok = client.request(req_bypass).await.unwrap();
        assert_eq!(resp_ok.status(), StatusCode::OK);
        let body_ok = resp_ok.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(&body_ok[..], b"ok");

        assert_eq!(metrics.faults_injected.load(Ordering::Relaxed), 1);
        let events = flows.drain_all();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].http_status, 503);
        assert_eq!(events[0].injected_fault, FaultType::HttpAbort as i32);
        assert_eq!(events[1].http_status, 200);
        assert_eq!(events[1].injected_fault, FaultType::None as i32);

        drop(client);
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(metrics.active_connections.load(Ordering::Relaxed), 0);

        let _ = cancel_tx.send(true);
        let _ = srv.await;
    }

    #[tokio::test]
    async fn l7_http_chaos_disables_locally_after_expires_at_unix_ms() {
        let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream_listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = upstream_listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    let _ = sock.read(&mut buf).await;
                    let _ = sock
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                        .await;
                });
            }
        });

        let (listener, proxy_addr) = bind_l7_listener("127.0.0.1:0").await.unwrap();
        let expires_at_unix_ms = crate::proxy::now_unix_ms() + 100;
        let cfg = ProxyRouteConfig {
            route_id: "ttl-http".into(),
            listen_addr: proxy_addr.to_string(),
            upstream_addr: upstream_addr.to_string(),
            protocol: ProxyProtocol::Http as i32,
            enabled: true,
            chaos: Some(ChaosPolicy {
                enabled: true,
                expires_at_unix_ms,
                http_fault: Some(HttpFault {
                    probability: 1.0,
                    status_code: 503,
                    body: "expired-test".into(),
                    ..Default::default()
                }),
                ..Default::default()
            }),
            connect_timeout_ms: 1000,
        };

        let metrics = RouteMetrics::new(
            cfg.route_id.clone(),
            proxy_addr.to_string(),
            cfg.upstream_addr.clone(),
            ProxyProtocol::Http,
        );
        let flows = FlowHub::new(32);
        let (cancel_tx, cancel_rx) = watch::channel(false);

        let srv = tokio::spawn(serve_l7_listener(
            listener,
            cfg,
            metrics.clone(),
            flows,
            cancel_rx,
        ));

        let client: Client<HttpConnector, Full<Bytes>> =
            Client::builder(TokioExecutor::new()).build_http();

        // Before expiry -> fault injected (503)
        let req1 = Request::builder()
            .method("GET")
            .uri(format!("http://{proxy_addr}/ping"))
            .body(Full::new(Bytes::new()))
            .unwrap();
        let resp1 = client.request(req1).await.unwrap();
        assert_eq!(resp1.status(), StatusCode::SERVICE_UNAVAILABLE);

        // Wait past expires_at_unix_ms with no hub reconciliation
        tokio::time::sleep(Duration::from_millis(150)).await;

        let req2 = Request::builder()
            .method("GET")
            .uri(format!("http://{proxy_addr}/ping"))
            .body(Full::new(Bytes::new()))
            .unwrap();
        let resp2 = client.request(req2).await.unwrap();
        assert_eq!(resp2.status(), StatusCode::OK);
        assert_eq!(metrics.faults_injected.load(Ordering::Relaxed), 1);

        drop(client);
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(metrics.active_connections.load(Ordering::Relaxed), 0);

        let _ = cancel_tx.send(true);
        let _ = srv.await;
    }
}
