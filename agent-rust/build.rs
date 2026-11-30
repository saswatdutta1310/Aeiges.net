use std::path::PathBuf;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let proto_dir = PathBuf::from("../proto");
    let telemetry_proto = proto_dir.join("aegis/v1/telemetry.proto");
    let control_proto = proto_dir.join("aegis/v1/control.proto");

    println!("cargo:rerun-if-changed={}", telemetry_proto.display());
    println!("cargo:rerun-if-changed={}", control_proto.display());

    tonic_build::configure()
        .build_server(false)
        .build_client(true)
        .compile_protos(&[telemetry_proto, control_proto], &[proto_dir])?;

    Ok(())
}
