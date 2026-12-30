# `catalyst-multiplayer`, the scene pod controller and mint endpoint
# (services/catalyst/multiplayer, docs/adr/2026-11-28-multiplayer-pod-per-scene.md).
# A member of the catalyst workspace built apart from `catalyst`, which never links it: it takes
# catalyst's workspace source and vendored crates, and compiles only its own dependencies.
{ pkgs, craneLib, catalyst }:
let
  inherit (pkgs) lib;
  root = ../..;
  backend = root + /services/catalyst;
  library = root + /library;
  src = catalyst.memberSource {
    name = "catalyst-multiplayer-src";
    files = [
      (backend + /multiplayer)
      (backend + /comms)
      (backend + /content)
      (backend + /config)
      (backend + /db)
      (backend + /shared)
      (backend + /storage)
      (backend + /jobs)
      (backend + /chain-index)
      (backend + /land-authz)
      (library + /dcl-auth)
      (library + /dcl-http)
      (library + /dcl-livekit-token)
      (library + /dcl-metrics)
      (library + /vendor/rusty_enet)
      (library + /protocol/proto)
      (lib.fileset.fileFilter (f: f.hasExt "json") (library + /catalyst-api/openapi))
      (root + /schemas)
    ];
  };
  common = catalyst.workspace // {
    inherit src;
    pname = "catalyst-multiplayer";
    strictDeps = true;
    doCheck = false;
    cargoExtraArgs = "--locked -p catalyst-multiplayer --bin catalyst-multiplayer";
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
  meta.mainProgram = "catalyst-multiplayer";
})
