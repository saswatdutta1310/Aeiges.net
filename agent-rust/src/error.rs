use thiserror::Error;

#[derive(Debug, Error)]
pub enum AgentError {
    #[error("invalid hub endpoint '{endpoint}': {source}")]
    InvalidEndpoint {
        endpoint: String,
        #[source]
        source: tonic::transport::Error,
    },

    #[error("transport connection failed: {0}")]
    Transport(#[from] tonic::transport::Error),

    #[error("proxy bind failed on '{addr}': {source}")]
    ProxyBind {
        addr: String,
        #[source]
        source: std::io::Error,
    },

    #[error("cgroup operation failed at '{path}': {source}")]
    Cgroup {
        path: String,
        #[source]
        source: std::io::Error,
    },

    #[error("sandbox '{sandbox_id}' spawn failed: {reason}")]
    SandboxSpawn { sandbox_id: String, reason: String },
}
