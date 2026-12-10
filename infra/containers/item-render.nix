# The wearable validator's renderer image: the engine's `item_render` under Mesa's software Vulkan
# driver, lavapipe (infra/packages/avatar-render.nix), so it runs on a host with no GPU. The caller
# runs it with `--serve --out <dir>` and the item files mounted where its jobs' `file://` urls point,
# and names the catalyst that serves the base avatars with `--realm` or `DCL_PEER_BASE`.
{ pkgs, avatar-render, revision }:
let
  inherit (import ./layered.nix { inherit pkgs revision; }) image stream;
  itemRender = build: build "foundation-item-render" [ avatar-render ] {
    # tini is process 1 and reaps the renderer's script sidecar, which the renderer does not wait for.
    Entrypoint = [ "${pkgs.tini}/bin/tini" "--" "${avatar-render}/bin/item_render" ];
    Env = [
      # Nothing the renderer writes outlives the container: its config, the base avatars it
      # downloads and Mesa's shader cache stay under /tmp.
      "HOME=/tmp" "DCL_PROFILE_DIR=/tmp/item-render" "MESA_SHADER_CACHE_DIR=/tmp/mesa-shader-cache"
      "SSL_CERT_FILE=/etc/ssl/certs/ca-bundle.crt"
      "COMMIT_HASH=${revision}"
    ];
  };
in {
  image-item-render = itemRender image;
  image-item-render-stream = itemRender stream;
}
