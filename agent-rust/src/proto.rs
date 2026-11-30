#[allow(
    clippy::enum_variant_names,
    clippy::result_large_err,
    clippy::doc_lazy_continuation
)]
pub mod aegis {
    pub mod v1 {
        tonic::include_proto!("aegis.v1");
    }
}
