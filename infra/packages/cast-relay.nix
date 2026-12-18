# The same executable serves every Cast audience, with scoped credentials over stdin.
{ buildGoModule }:
let
  relay = buildGoModule {
    pname = "cast-relay";
    version = "0.1.0";
    src = ../../services/catalyst/cast-relay;
    vendorHash = "sha256-CSQE/h82FJLMULCyeiMdJv+RGXzAqMwvSNzG79iJpGE=";
    env.CGO_ENABLED = "0";
    meta.mainProgram = "cast-relay";
    # Networked tests run outside the build sandbox, against the packaged relay.
    passthru.tests = relay.overrideAttrs (_: {
      pname = "cast-relay-tests";
      installPhase = ''
        mkdir -p "$out/bin"
        go test -c -o "$out/bin/test-cast-relay" .
      '';
    });
  };
in relay
