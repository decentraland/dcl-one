{ pkgs, catalyst, cast-bot, cast-relay, message-router, multiplayer, scene-insights, sites, gateway, nginx, revision }:
let
  inherit (pkgs) lib;
  inherit (import ./layered.nix { inherit pkgs revision; }) labels image stream;
  # The Polygon image defaults to DCL_ONE_POLYGON_MANAGER and the plain image to the registry.
  # SHOP_CHAIN_ID and SHOP_CREDITS_MANAGER can replace either image's settlement defaults.
  sitesPolygonCredits = sites.override {
    shopSettlement = { chainId = 137; creditsManager = "0xe21289022b9324f9b9145a91ee59297ceb040c06"; };
  };
  sitesConfig = package: {
    Entrypoint = [ "${lib.getExe package}" ];
    Env = [
      "HOME=/data" "SSL_CERT_FILE=/etc/ssl/certs/ca-bundle.crt"
      "PATH=${lib.makeBinPath [ pkgs.nodejs-slim_26 ]}:/bin"
      "HOST=0.0.0.0" "PORT=5212" "NODE_ENV=production" "SITES_STATE_DIR=/data"
      "COMMIT_HASH=${revision}"
    ];
    ExposedPorts."5212/tcp" = { };
  };
  # Retain only the self-contained error document from the same Sites build.
  # The API image needs neither the Node runtime nor the rest of the web client.
  siteErrorDocument = pkgs.runCommand "foundation-site-error-document" { } ''
    install -Dm444 ${sites.app}/build/client/errors/404.html "$out/share/dcl-one/sites/404.html"
  '';
  # The data behind the `region` label of `pulse_peer_rtt_seconds` (services/catalyst/comms/src/pulse/geo.rs),
  # pinned by hash and read by `catalyst pulse` from PULSE_GEO_DB_DIR. Address ranges: the npm package
  # `@ip-location-db/geo-whois-asn-country` at one version. Its metadata says CC0-1.0, but the data is
  # NRO statistics under CC BY 4.0 (attribution to nro.net, the package's NRO_LICENSE), so the image
  # carries NRO_LICENSE and a NOTICE with both attributions beside the data. Country to continent:
  # GeoNames' `countryInfo.txt` (CC BY 4.0), which GeoNames serves unversioned, so it is the Wayback
  # Machine's raw snapshot (`id_`) of one timestamp, with GeoNames' current file as the second URL for
  # when the Wayback Machine refuses; the hash decides which bytes are accepted. To update either pin,
  # see services/catalyst/docs/metrics/pulse.md.
  pulseGeoDb = pkgs.runCommand "foundation-pulse-geo-db" { } ''
    mkdir -p "$out/share/dcl-one/geo"
    tar -xzf ${pkgs.fetchurl {
      name = "geo-whois-asn-country-2.3.2026061719.tgz";
      url = "https://registry.npmjs.org/@ip-location-db/geo-whois-asn-country/-/geo-whois-asn-country-2.3.2026061719.tgz";
      hash = "sha256-Kj5gkBWITJPC05jnd84dLTTKsCYFTENVm/8yslZp9gY=";
    }} --strip-components=1 -C "$out/share/dcl-one/geo" \
      package/geo-whois-asn-country-ipv4-num.csv package/geo-whois-asn-country-ipv6-num.csv \
      package/NRO_LICENSE
    install -m444 ${pkgs.fetchurl {
      name = "countryInfo-20261118110012.txt";
      urls = [
        "https://web.archive.org/web/20261118110012id_/https://download.geonames.org/export/dump/countryInfo.txt"
        "https://download.geonames.org/export/dump/countryInfo.txt"
      ];
      hash = "sha256-efj1nqAcu0BDi/GFbdbC/yAfA/j8ctBTCyZGqvYD7wQ=";
    }} "$out/share/dcl-one/geo/countryInfo.txt"
    cat > "$out/share/dcl-one/geo/NOTICE" <<'NOTICE_END'
Pulse peer region data

geo-whois-asn-country-ipv4-num.csv, geo-whois-asn-country-ipv6-num.csv:
  IP address ranges by country, from the npm package @ip-location-db/geo-whois-asn-country
  (https://github.com/sapics/ip-location-db), derived from statistics of the Number Resource
  Organization (NRO). Licensed under Creative Commons Attribution 4.0 International
  (https://creativecommons.org/licenses/by/4.0/). Attribution: nro.net. See NRO_LICENSE.

countryInfo.txt:
  Country to continent table from GeoNames (https://www.geonames.org), licensed under
  Creative Commons Attribution 4.0 International
  (https://creativecommons.org/licenses/by/4.0/). Attribution: GeoNames, geonames.org.
NOTICE_END
  '';
  # Cast uses the seekable fd protocol and the flags covered by the LiveKit test.
  # Recheck those inputs on a major FFmpeg upgrade in the pinned nixpkgs.
  ffmpeg =
    assert lib.assertMsg (lib.versions.major pkgs.ffmpeg-headless.version == "9")
      "Verify Cast media decoding against this FFmpeg major before upgrading";
    pkgs.ffmpeg-headless;
  # `serve` starts one `cast-bot` per Cast presentation (CAST_BOT_BIN); the image carries it beside
  # the node, which never links it (docs/adr/2026-11-17-cast-presenter-bot-process.md). The
  # community chat message router runs as its own container from this image, with the entrypoint
  # /bin/catalyst-message-router (docs/adr/2026-11-18-community-chat-message-router.md).
  apis = build: build "foundation-apis" [ catalyst message-router siteErrorDocument pulseGeoDb ] {
    # Reap orphaned decoders when a presentation bot exits unexpectedly.
    Entrypoint = [ "${pkgs.tini}/bin/tini" "--" "${lib.getExe catalyst}" ];
    Cmd = [ "serve" ];
    Env = [
      "CAST_RELAY_BIN=${lib.getExe cast-relay}"
      "CAST_BOT_BIN=${lib.getExe cast-bot}"
      "CAST_FFMPEG_BIN=${lib.getExe' ffmpeg "ffmpeg"}"
      "CAST_FFPROBE_BIN=${lib.getExe' ffmpeg "ffprobe"}"
      "HOME=/data" "SSL_CERT_FILE=/etc/ssl/certs/ca-bundle.crt"
      "HTTP_SERVER_HOST=0.0.0.0" "HTTP_SERVER_PORT=5210"
      "STORAGE_ROOT_FOLDER=/data/content" "AB_CDN_CACHE_DIR=/data/ab-cdn"
      "PROFILE_IMAGES_CACHE_DIR=/data/profile-images" "BVIMPOSTERS_STORE_ROOT=/data/imposters"
      "COMMIT_HASH=${revision}" "PULSE_GEO_DB_DIR=${pulseGeoDb}/share/dcl-one/geo"
    ];
    ExposedPorts."5210/tcp" = { };
  };
  web = build: build "foundation-sites" sites (sitesConfig sites);
  # The same Sites image built for dcl-one's Polygon CreditsManager (`sitesPolygonCredits` above),
  # labelled with the settlement it carries.
  webPolygonCredits = build: build "foundation-sites-polygon-credits" sitesPolygonCredits
    (sitesConfig sitesPolygonCredits // {
      Labels = labels // {
        "org.decentraland.shop.settlement-chain-id" = toString sitesPolygonCredits.shopSettlement.chainId;
        "org.decentraland.shop.credits-manager" = sitesPolygonCredits.shopSettlement.creditsManager;
      };
    });
in {
  image-gateway = image "foundation-gateway" gateway {
    Entrypoint = [ "${lib.getExe gateway}" ];
    Env = [
      "HOME=/data" "SSL_CERT_FILE=/etc/ssl/certs/ca-bundle.crt"
      "PATH=${lib.makeBinPath [ pkgs.python3 nginx ]}"
    ];
    ExposedPorts."8080/tcp" = { };
    StopSignal = "SIGQUIT";
  };
  # Its own image: the controller runs in the cluster beside the scene pods, never from the APIs
  # image (docs/adr/2026-11-28-multiplayer-pod-per-scene.md).
  image-multiplayer = image "foundation-multiplayer" multiplayer {
    Entrypoint = [ "${lib.getExe multiplayer}" ];
    ExposedPorts = { "5213/tcp" = { }; "5009/tcp" = { }; };
  };
  # Its own image: the insights API scales apart from the node and holds only the telemetry
  # store's reader password (docs/adr/2026-11-29-scene-insights-server.md).
  image-scene-insights = image "foundation-scene-insights" scene-insights {
    Entrypoint = [ "${lib.getExe scene-insights}" ];
    # 5000 the API, 5001 its health probes.
    ExposedPorts = { "5000/tcp" = { }; "5001/tcp" = { }; };
  };
  image-apis = apis image;
  image-sites = web image;
  image-sites-polygon-credits = webPolygonCredits image;
  image-apis-stream = apis stream;
  image-sites-stream = web stream;
  image-sites-polygon-credits-stream = webPolygonCredits stream;
  # Its compiled app, saved with the plain one in the `sites-app` image cache (tooling/image-cache.py).
  sites-app-polygon-credits = sitesPolygonCredits.app;
  # The hosted component gallery the Sites image serves under /ui-gallery/, its own image cache entry.
  ui-gallery = sites.uiGallery;
}
