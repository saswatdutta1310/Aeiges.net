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
}
