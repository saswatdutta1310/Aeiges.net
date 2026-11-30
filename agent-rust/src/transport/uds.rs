use crate::error::AgentError;
use hyper_util::rt::TokioIo;
use std::path::PathBuf;
use std::pin::Pin;
use std::task::{Context, Poll};
use tokio::net::UnixStream;
use tonic::transport::{Channel, Endpoint, Uri};
use tower::Service;

#[derive(Clone, Debug)]
struct UdsConnector {
    path: PathBuf,
}

impl Service<Uri> for UdsConnector {
    type Response = TokioIo<UnixStream>;
    type Error = std::io::Error;
    type Future =
        Pin<Box<dyn std::future::Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, _cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, _req: Uri) -> Self::Future {
        let path = self.path.clone();
        Box::pin(async move {
            let stream = UnixStream::connect(path).await?;
            Ok(TokioIo::new(stream))
        })
    }
}

pub async fn connect_channel(endpoint: &str) -> Result<Channel, AgentError> {
    if let Some(socket_path) = endpoint.strip_prefix("unix://") {
        let connector = UdsConnector {
            path: PathBuf::from(socket_path),
        };
        // Tonic requires a syntactically valid HTTP URI even when routing over UDS.
        let ep = Endpoint::from_shared("http://[::]:50051").map_err(|source| {
            AgentError::InvalidEndpoint {
                endpoint: endpoint.to_owned(),
                source,
            }
        })?;
        Ok(ep.connect_with_connector(connector).await?)
    } else {
        let ep = Endpoint::from_shared(endpoint.to_owned()).map_err(|source| {
            AgentError::InvalidEndpoint {
                endpoint: endpoint.to_owned(),
                source,
            }
        })?;
        Ok(ep
            .tcp_keepalive(Some(std::time::Duration::from_secs(15)))
            .connect_timeout(std::time::Duration::from_secs(3))
            .connect()
            .await?)
    }
}
