{
  description = "abgen — standalone Decentraland asset-bundle converter + ab-cdn JIT server";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    crane.url = "github:ipetkov/crane/v0.23.4";
  };

  outputs = { self, nixpkgs, crane }:
    let
      lib = nixpkgs.lib;
      systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ];

      sourceDateEpoch = "315532800";

      buildFileset = lib.fileset.difference
        (lib.fileset.unions [
          ./Cargo.toml
          ./Cargo.lock
          ./rust-toolchain.toml
          ./.config/nextest.toml
          ./crate
          ./template
          ./lambda/Cargo.toml
          ./lambda/src
        ])
        (lib.fileset.unions [
          (lib.fileset.fileFilter (file: file.hasExt "md") ./crate)
        ]);

      buildSource = lib.fileset.toSource {
        root = ./.;
        fileset = buildFileset;
      };

      buildId = builtins.substring 0 12 (builtins.hashString "sha256"
        (builtins.concatStringsSep "\n" [
          (baseNameOf (builtins.unsafeDiscardStringContext buildSource.outPath))
          (builtins.hashFile "sha256" ./rust-toolchain.toml)
          (builtins.hashFile "sha256" ./flake.lock)
          (builtins.hashFile "sha256" ./flake.nix)
          (builtins.hashFile "sha256" ./nix/build.nix)
        ]));

      rustChannel = (builtins.fromTOML
        (builtins.readFile ./rust-toolchain.toml)).toolchain.channel;

      repoVersion = (builtins.fromTOML (builtins.readFile ./Cargo.toml)).workspace.package.version;

      perSystem = lib.genAttrs systems (system:
        let
          pkgs = import nixpkgs { inherit system; };
          craneLib = crane.mkLib pkgs;

          buildEnv = {
            ABGEN_BUILD_ID = buildId;
            SOURCE_DATE_EPOCH = sourceDateEpoch;
          } // lib.optionalAttrs (system == "aarch64-linux") {
            # Graviton2 floor; matches -mcpu=neoverse-n1 in the C codec build.rs.
            RUSTFLAGS = "-C target-cpu=neoverse-n1";
          };

          _toolchainMatches = lib.assertMsg (pkgs.rustc.version == rustChannel) ''
            toolchain mismatch: rust-toolchain.toml pins ${rustChannel} but this
            nixpkgs ships rustc ${pkgs.rustc.version}. The rustup legs would build
            with one compiler and the nix legs with the other. Move flake.lock and
            rust-toolchain.toml together, or pick the nixpkgs rev that carries the
            version you want.
          '';

          nativeDeps = with pkgs; [
            cargo
            rustc
            gnumake
            cmake
            pkg-config
            git

            (python3.withPackages (ps: with ps; [ numpy pillow ]))
          ] ++ pkgs.lib.optionals pkgs.stdenv.isLinux [ gcc ];
          sharedLibExt = pkgs.stdenv.hostPlatform.extensions.sharedLibrary;

          build = import ./nix/build.nix {
            inherit pkgs craneLib buildSource buildEnv sourceDateEpoch repoVersion;
          };
          inherit (build) abgenPkg abgenConsumersPkg;

          abgenNativePkg = pkgs.runCommand "abgen-native-${repoVersion}" { } ''
            mkdir -p $out/bin $out/lib
            cp ${abgenPkg}/bin/abgen $out/bin/
            cp ${abgenConsumersPkg}/bin/abgen-host $out/bin/
            cp ${abgenConsumersPkg}/lib/* $out/lib/
          '';

          runtimeData = pkgs.runCommand "abgen-runtime" { } ''
            mkdir -p $out/opt/abgen
            cp -r ${buildSource}/template $out/opt/abgen/template
            cp -r ${buildSource}/crate/shader $out/opt/abgen/shader
          '';
        in
        assert _toolchainMatches;
        {
          devShells.default = pkgs.mkShell {
            nativeBuildInputs = nativeDeps;

            buildInputs = [ pkgs.libjpeg_turbo ];
            ABGEN_BUILD_ID = buildId;
            SOURCE_DATE_EPOCH = sourceDateEpoch;
            shellHook = ''
              export TURBOJPEG_LIB=${pkgs.libjpeg_turbo.out}/lib/libturbojpeg${sharedLibExt}
            '';
          };

          packages.default = abgenPkg;

          packages.abgen-native = abgenNativePkg;

          packages.abgen-corpus = build.abgenCorpusPkg;

          packages.lambdaImage = pkgs.dockerTools.buildLayeredImage {
            name = "abgen-lambda";
            tag = repoVersion;
            contents = [ build.lambdaPkg pkgs.cacert pkgs.libjpeg_turbo runtimeData ];
            config = {
              Entrypoint = [ "${build.lambdaPkg}/bin/abgen-lambda" ];
              Env = [
                "ABGEN_ROOT=/opt/abgen"
                "ABGEN_CACHE_DIR=/tmp/abgen-cache"
                "OUT_ROOT=/tmp/abgen-out"
                # Lambda's runtime refuses prctl(PR_SET_NO_NEW_PRIVS), so the scene
                # sandbox child cannot install its seccomp filter there; run scenes in
                # the separate process without it instead of refusing every LOD.
                "ABGEN_SANDBOX_SECCOMP=auto"
                "TURBOJPEG_LIB=${pkgs.libjpeg_turbo.out}/lib/libturbojpeg${sharedLibExt}"
                "SSL_CERT_FILE=${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt"
              ];
              User = "10001:10001";
            };
          };

          checks = import ./nix/checks.nix {
            inherit lib system pkgs craneLib;
            inherit (build) commonArgs cargoArtifacts cargoArtifactsCheckfast
              lambdaCargoArtifacts abgenConsumersPkg;
          };

        });
    in
    {
      packages = nixpkgs.lib.mapAttrs (_: v: v.packages) perSystem;
      devShells = nixpkgs.lib.mapAttrs (_: v: v.devShells) perSystem;
      checks = nixpkgs.lib.mapAttrs (_: v: v.checks) perSystem;
    };
}
