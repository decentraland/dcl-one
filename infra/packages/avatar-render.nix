# The engine's headless avatar renderer, the binary `catalyst profile-images` runs
# (PROFILE_IMAGES_AVATAR_RENDER_BIN), for x86_64 and ARM64 Linux. It is the Nix form of
# apps/bevy-explorer/build-avatar-render.py: the bin's own feature set (media decoding, the scene
# inspector and the social service client; no HUD, no CEF, no LiveKit) in the release profile, and
# the scene sidecar `dcl_deno_ipc`, which the renderer starts from the directory of its own binary.
#
# `bin/avatar_render` is a wrapper that draws with Mesa's software Vulkan driver, lavapipe, through
# the Vulkan loader, so the renderer needs no GPU and no driver on the host. The caller's
# VK_DRIVER_FILES or WGPU_BACKEND wins, so a host with a GPU can name its own driver. lavapipe
# starts one thread per processor the host has unless LP_NUM_THREADS says otherwise, so set it to
# the CPU limit of the container that runs this (infra/containers/README.md).
#
# It vendors the Explorer's crates and patched sources as bevy-explorer.nix does, so evaluating it
# builds those sources: it is in the flake's `legacyPackages`, not in `packages`.
{ pkgs, craneLib }:
let
  inherit (pkgs) lib;
  native = import ./bevy-explorer-native.nix { inherit pkgs; };
  explorer = import ./bevy-explorer.nix { inherit pkgs craneLib; };
  crane = craneLib.overrideScope (_: _: { stdenvSelector = _: native.stdenv; });
  # Mesa names lavapipe's manifest after the processor: lvp_icd.x86_64.json, lvp_icd.aarch64.json.
  lavapipe = "${pkgs.mesa}/share/vulkan/icd.d/lvp_icd.${pkgs.stdenv.hostPlatform.parsed.cpu.name}.json";
  # The root build script asks git for the revision and the local changes.
  git = pkgs.writeShellScriptBin "git" ''
    if [ "$1" = rev-parse ]; then echo 0000000000000000000000000000000000000000; fi
  '';
  renderer = crane.mkCargoDerivation {
    pname = "avatar-render";
    inherit (explorer) version src cargoVendorDir postUnpack;
    cargoArtifacts = null;
    strictDeps = true;
    doCheck = false;
    dontUseCmakeConfigure = true;
    # Panic and debug paths in the binaries name the toolchain and the vendored crates; left in,
    # they pull the compiler and every crate's source into the image (4.7 GiB). The hooks rewrite
    # them after the install.
    nativeBuildInputs = native.tools ++ [
      pkgs.rustPlatform.bindgenHook pkgs.python3 git pkgs.makeBinaryWrapper
      crane.removeReferencesToRustToolchainHook crane.removeReferencesToVendoredSourcesHook
    ];
    # The Explorer's vendor directory is only a config.toml that names its two vendor trees
    # (bevy-explorer.nix, vendorDir), so the hook's own pass reaches neither: strip each tree too.
    postInstall = ''
      for tree in $(grep -o '${builtins.storeDir}/[a-z0-9]\{32\}-[^"/]*' "$cargoVendorDir/config.toml" | sort -u); do
        removeReferencesToVendoredSources "$out" "$tree"
      done
    '';
    buildInputs = native.libraries;
    CARGO_PROFILE = "release";
    RUSTY_V8_ARCHIVE = "${native.v8}";
    buildPhaseCargoCommand = ''
      cargoWithProfile build --locked -p dcl_deno_ipc
      cargoWithProfile build --locked --no-default-features --features avatar_render --bin avatar_render
    '';
    doInstallCargoArtifacts = false;
    installPhaseCommand = ''
      install -Dm755 -t $out/libexec/avatar-render target/release/avatar_render target/release/dcl_deno_ipc
      test -e ${lavapipe}
      makeWrapper $out/libexec/avatar-render/avatar_render $out/bin/avatar_render \
        --set-default WGPU_BACKEND vulkan \
        --set-default VK_DRIVER_FILES ${lavapipe} \
        --prefix LD_LIBRARY_PATH : ${lib.makeLibraryPath [ pkgs.vulkan-loader ]}
    '';
    passthru = { inherit lavapipe; };
    meta.mainProgram = "avatar_render";
  };
in renderer
