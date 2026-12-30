# `catalyst-scene-insights`, the creator read API over the scene telemetry store
# (services/catalyst/scene-insights, docs/adr/2026-11-29-scene-insights-server.md). A member of
# the catalyst workspace built apart from `catalyst`, which never links it: it takes catalyst's
# workspace source and vendored crates, and compiles only its own dependencies.
{ pkgs, craneLib, catalyst }:
let
  inherit (pkgs) lib;
  root = ../..;
  backend = root + /services/catalyst;
  library = root + /library;
  src = catalyst.memberSource {
    name = "catalyst-scene-insights-src";
    files = [
      (backend + /scene-insights)
      (backend + /db)
      (backend + /shared)
      (library + /dcl-auth)
      (library + /dcl-http)
      (library + /dcl-livekit-token)
      (library + /dcl-metrics)
      (lib.fileset.fileFilter (f: f.hasExt "json") (library + /catalyst-api/openapi))
      (root + /schemas)
    ];
  };
  common = catalyst.workspace // {
    inherit src;
    pname = "catalyst-scene-insights";
    strictDeps = true;
    doCheck = false;
    cargoExtraArgs = "--locked -p catalyst-scene-insights --bin catalyst-scene-insights";
    # cmake and clang for aws-lc-sys (the rustls provider).
    nativeBuildInputs = [ pkgs.pkg-config pkgs.cmake pkgs.clang pkgs.protobuf ];
    buildInputs = [ pkgs.openssl ];
    LIBCLANG_PATH = "${pkgs.llvmPackages.libclang.lib}/lib";
    OPENSSL_NO_VENDOR = "1";
    inherit (catalyst) cargoVendorDir;
  };
  cargoArtifacts = craneLib.buildDepsOnly (common // { src = catalyst.manifests; cargoCheckCommand = "true"; });
in craneLib.buildPackage (common // {
  inherit cargoArtifacts;
  passthru = { inherit cargoArtifacts; };
  meta.mainProgram = "catalyst-scene-insights";
})
