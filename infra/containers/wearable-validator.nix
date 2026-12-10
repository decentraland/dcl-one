# The wearable validator's image: the job (infra/packages/wearable-validator.nix) and the Explorer's item_render under
# Mesa's software Vulkan driver, lavapipe (the `item` output of infra/packages/avatar-render.nix), so it runs on a host
# with no GPU.
#
# The job runs as root so it can start item_render as the image's unprivileged account (ITEM_RENDER_USER), which
# parses creators' files and cannot read the job's environment: the callback secret and the model credential. The
# renderer's home, its downloads and Mesa's shader cache stay under /tmp, so the image runs with a read-only root and a
# writable /tmp. The flake keeps it in `legacyPackages`, because evaluating the renderer builds the Explorer's patched
# sources.
{ pkgs, avatar-render, wearable-validator, revision }:
let
  inherit (pkgs) lib;
  inherit (import ./layered.nix { inherit pkgs revision; }) image stream;
  validator = build: build "foundation-wearable-validator" [ wearable-validator avatar-render.item ] {
    User = "0:0";
    # tini is process 1 and reaps the renderer's script sidecar, which the renderer does not wait for.
    Entrypoint = [ "${pkgs.tini}/bin/tini" "--" ];
    Cmd = [ "${lib.getExe wearable-validator}" ];
    Env = [
      "HOME=/tmp" "SSL_CERT_FILE=/etc/ssl/certs/ca-bundle.crt"
      "LOG_FORMAT=json"
      "ITEM_RENDER_BIN=${avatar-render.item}/bin/item_render"
      # The renderer's store path: a new build never reuses an earlier one's pictures.
      "ITEM_RENDER_BUILD=${avatar-render.item}"
      "ITEM_RENDER_USER=1000:1000"
      "ITEM_RENDER_WORK_DIR=/tmp/wearable-validator"
      "MESA_SHADER_CACHE_DIR=/tmp/mesa-shader-cache"
      # lavapipe starts a thread per host processor otherwise: set it to the container's CPU limit.
      "LP_NUM_THREADS=4"
    ];
  };
in {
  image-wearable-validator = validator image;
  image-wearable-validator-stream = validator stream;
}
