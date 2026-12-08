# First DCL Jog milestone

## Goal

On flat ground at a normal Jog, with Shift released, the four direct reversals W→S, S→W, A→D and D→A should each read as a brake, plant, turn and first step in the new direction. Preserve DCL's straight-line Jog speed, responsiveness and feel. A brief pause is acceptable where it makes the plant and change of direction easier to read.

## Architecture

The SDK controller moves the capsule. Pose selection uses the trajectory predicted by that same movement model. Apply the root trajectory once. Preserve the player's profile, wearables and emotes. Consider Explorer changes when a reproducible SDK blocker requires them. The experimental GASP port depends on support for `AvatarMovement.local_pose`.

Start the DCL animation dataset with the existing grounded Idle → Walk → Jog → Run clips. Fill the missing turns in parallel using donor clips, offline generation and Blender authoring. Use a compact CPU search for the first comparison, and measure how poses and trajectories are delivered through the SDK.

## Candidates

- **Stock Jog driven by input** is the baseline for responsiveness, speed and cadence. Once at speed, it covers 4.00 m in 0.5 s on the track. The Jog cycle is 0.667 s.
- **Current DCL procedural IK** is a starting point for animation on the DCL rig. Verify which foot plants and how many steps the turn takes before speeding up the rotation.
- **Blender-authored and donor clips** provide alternatives for the plant, lean and first step. Choose frames based on how well they read on the DCL avatar and actual foot contact.
- **GASP and GASP → DCL** show how to distribute braking, planting and acceleration. Account for differences in entry speed and run-up distance when comparing them.

## Sequence

1. Compare at least three candidates in the four-pane viewer at the same scale. Capture the approach, plant, heading change and exit from the side and from above. Check both directions and both plant feet. Record when a source provides only one take.
2. Assemble a pair of Jog clips that preserve phase continuity on entry and exit. Prepare root trajectories and contacts that agree with the rig. Verify that straight-line speed and cadence are preserved.
3. Before expanding to all four reversals, capture one W→S on a real DCL avatar in three modes. Use stock DCL, new braking with the old clip, and the same braking with the new clip. Keep input, camera, Jog phase and speed comparable. Measure input latency, time to heading change, braking distance and time to recover to 50% of entry speed in the new direction. Record the plant foot, toe displacement in world space, torso lean and phase changes separately. Repeat with the selected controller and clip across all four reversals.
4. Repeat the series with short and long holds, several rapid reversals, diagonal input and camera rotation. Check behavior on the flat section and show the candidates in a manual playtest.
5. Once the clips are selected, use the same procedure for Walk, Run, transitions between gaits and gameplay stances.

## Acceptance

During playback, input, capsule state, avatar yaw and foot-plant events share a common timebase. For each of the four reversals, a reviewer can identify the plant and the first step in the new direction. Ordinary movement retains DCL's familiar pace and responsiveness, and foot placement looks more convincing during a sharp reversal. Use a manual A/B playtest to make the final call on feel.
