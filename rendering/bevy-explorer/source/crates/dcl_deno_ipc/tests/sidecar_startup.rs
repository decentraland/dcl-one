use std::process::Command;

#[test]
fn sidecar_reports_a_missing_socket_argument() {
    let output = Command::new(env!("CARGO_BIN_EXE_dcl_deno_ipc"))
        .output()
        .expect("failed to start the scene sidecar");

    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("No socket name provided"), "{stderr}");
}

#[test]
fn sidecar_rejects_unknown_arguments() {
    for args in [
        &["unused-socket", "--unknown"][..],
        &["unused-socket", dcl_deno_ipc::V8_ARGUMENT, "--unknown"][..],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_dcl_deno_ipc"))
            .args(args)
            .output()
            .expect("failed to start the scene sidecar");

        assert!(!output.status.success());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("unknown argument --unknown"), "{stderr}");
    }
}
