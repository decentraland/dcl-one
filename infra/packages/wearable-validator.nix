# The wearable validator job (services/wearable-validator) with its rule book (library/wearable-validator), installed
# with their production dependencies and run by Node 24 through tsx, as `pnpm run job` runs it from the checkout.
# `bin/wearable-validator-job` starts the job and `bin/wearable-validator-self-test` its self-test. The image that runs
# them beside the Explorer's item_render is infra/containers/wearable-validator.nix.
{ lib, stdenv, fetchPnpmDeps, pnpmConfigHook, pnpm-fleet, pnpm_12, nodejs-slim_24, makeWrapper }:
let
  # Node 24, the major the job's CI runs (wearable-validator.yml).
  pnpm' = pnpm-fleet.override { pnpm_12 = pnpm_12.override { nodejs-slim = nodejs-slim_24; }; };
  root = ../..;
  job = root + /services/wearable-validator;
  library = root + /library/wearable-validator;
  version = (builtins.fromJSON (builtins.readFile (job + /package.json))).version;
  # The rule book is a directory dependency: resolving it reads its manifest, installing it copies its source.
  depsSrc = lib.fileset.toSource {
    inherit root;
    fileset = lib.fileset.unions (map (p: job + p) [ /package.json /pnpm-lock.yaml /pnpm-workspace.yaml ]
      ++ [ (library + /package.json) ]);
  };
  pnpmDepsArgs = {
    pnpm = pnpm';
    src = depsSrc;
    sourceRoot = "${depsSrc.name}/services/wearable-validator";
    fetcherVersion = 4;
    hash = "sha256-hqkTV2ePTdWstazZxFK7ZzlLagh6eGvRTsqyWLWfZLY=";
  };
  # A changed lockfile renames the fixed-output derivation, so a stale hash fails instead of reusing old modules.
  pnpmDepsKey = builtins.substring 0 12
    (builtins.hashString "sha256" (fetchPnpmDeps (pnpmDepsArgs // { pname = "foundation-wearable-validator"; })).drvPath);
  pnpmDeps = fetchPnpmDeps (pnpmDepsArgs // { pname = "foundation-wearable-validator-${pnpmDepsKey}"; });
  src = lib.fileset.toSource {
    inherit root;
    fileset = lib.fileset.unions ((map (p: job + p) [
      /package.json /pnpm-lock.yaml /pnpm-workspace.yaml /.env.default /src /fixtures /LICENSE
    ]) ++ (map (p: library + p) [ /package.json /src /LICENSE ]));
  };
  home = "$out/libexec/wearable-validator";
in stdenv.mkDerivation {
  pname = "foundation-wearable-validator";
  inherit version src pnpmDeps;
  sourceRoot = "${src.name}/services/wearable-validator";
  nativeBuildInputs = [ nodejs-slim_24 pnpmConfigHook pnpm' makeWrapper ];
  pnpmInstallFlags = [ "--prod" ];
  dontBuild = true;
  installPhase = ''
    runHook preInstall
    mkdir -p ${home}
    cp -r package.json LICENSE .env.default src fixtures node_modules ${home}/
    test -e ${home}/node_modules/tsx/package.json
    test -e ${home}/node_modules/@dcl-regenesislabs/wearable-validator/src/manifest/manifest.json
    for command in job self-test; do
      makeWrapper ${nodejs-slim_24}/bin/node $out/bin/wearable-validator-$command \
        --chdir ${home} --add-flags "--import tsx ${home}/src/$command.ts"
    done
    runHook postInstall
  '';
  passthru = { inherit pnpmDeps; };
  meta.mainProgram = "wearable-validator-job";
}
