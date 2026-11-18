#!/usr/bin/env bash
# Reads the reference recorder's sources at the PR head (read-only, via the GitHub API) into ../ref-src/.
set -eu
D="$(dirname "$0")/../ref-src"
mkdir -p "$D"
REF=bb3d9496b8bdd9f93c192f728bcada91d8974254
P=Explorer/Assets/DCL/Character/CharacterMotion/LocomotionRecorder
for f in LocomotionKeyboardInput.cs LocomotionRecorderOptions.cs LocomotionScenario.cs LocomotionSuiteSession.cs \
  LocomotionTrace.cs Systems/LocomotionCameraYawSystem.cs Systems/LocomotionComponentInputSystem.cs \
  Systems/LocomotionRecorderPlugin.cs Systems/LocomotionSuiteSystem.cs Tests/LocomotionScenarioShould.cs \
  Mcp/RunLocomotionSuiteTool.cs; do
  gh api "repos/decentraland/unity-explorer/contents/$P/$f?ref=$REF" -H "Accept: application/vnd.github.raw" > "$D/$(basename "$f")"
done
gh api "repos/decentraland/unity-explorer/contents/docs/locomotion.md?ref=$REF" -H "Accept: application/vnd.github.raw" > "$D/locomotion.md"
wc -l "$D"/*
