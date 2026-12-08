# Project history and current status

## 1. Baseline DCL locomotion

The project began with a port of Unity Explorer locomotion to Bevy. We replayed the same input sequences in both clients on Locomotion Track (20,40) and compared position, velocity, orientation, active clip, playback phase and blend weights. The traces let us separate controller movement from mesh movement and quantify drift over time. They provide a baseline for testing the new DCL controller.

The two Claude sessions cover different layers. [Locomotion parity](locomotion-parity.md) covers input, movement and the test harness. [Animation parity](animation-parity.md) covers clips, phase, avatar facing and the animation pipeline.

## 2. Research and selection

We looked for playable demos we could measure, source code we could reuse and techniques we could apply to our own data. See the [KATA index](kata-index.md) and [external references](external-references.md) for the full catalog. GASP Mover is a practical reference for trajectory and foot plants. Holden Classic and Simple Motion Matching are useful for transitions. Ponton and Environment-aware Motion Matching offer references for movement feel. Learned methods remain a separate workstream.

The first priority for flat-ground DCL is a small dataset of standard gait cycles and transitions connecting them. Ubisoft's dance cards are a useful capture reference for approach, braking, foot plant, turn and exit, with takes for either stance foot. Coverage depends on the situations in the recordings.

## 3. Porting to Bevy

We started with external controllers and clips. The playable harness displayed the native rig, the DCL adaptation and the player avatar. The first short runs looked similar. Free input and camera changes exposed mismatches in trajectories, poses and lean. We changed the workflow to capture the original, synchronize inputs and run markers, compare position and skeleton, then review the result in a visible build. Synthetic runs make iteration quick, headless runs check integration, and visible runs expose rig, foot plant and facing defects.

GASP Mover is the most developed port in this experiment. The playable SDK7 portable uses recorded poses and live search. Applying those poses to the DCL player avatar uses experimental Bevy support for `AvatarMovement.local_pose`. The reference port and the standalone SDK prototype are separate modes. Production parity across all gaits, transitions, obstacles and free input remains open.

The 1.207 mm result measured the right-hand reference rig during one fixed `W→S` run. The set of 18 scenarios was used on selected ports. The center DCL avatar and free input need their own measurements. See KATA w4fn TASK: Motion Matching — Port Demo Controllers to Bevy and Verify Parity.

In the GASP Mover control series, 7/7 synthetic runs passed and clip selection matched on 4,065/4,065 frames. Capsule error in quiet visible runs passed 4/4 at 6.5 cm and 2/4 at 3 cm. Headless runs passed 4/4 at 3 cm and 2/4 at 1 cm. With video capture, peak error reached roughly 9.7 cm when a frame was delayed. The 1 cm target in a visible run remains open. This control series is separate from the newer traversal cases. See KATA r8hg TASK: Unreal Game Animation Sample 5.8 — Native Motion Matching Parity.

An earlier Node microbenchmark of the isolated GASP runtime on two native recordings measured 0.107 ms per step at p50 and 0.174 ms at p95. The prepared animation banks measured about 56.4 MiB for locomotion and 75.8 MiB with traversal. These figures describe runtime kernel time and file sizes. A comparable GPU, total CPU and RAM A/B against MoveController remains open.

## 4. Moving to DCL-authored animation

The next question was whether we could make convincing turns on the standard avatar while preserving DCL-like controls. We moved clip comparison to a four-pane browser harness with trajectories in meters and an independent playback rate for each option. The captured snapshot contains 82 options and 153 segments, including trimmed and retargeted variants. The library includes DCL Blender turns, procedural IK, O3DE and 100STYLE donors, early flow variants, original external banks and GASP retargeted to DCL. The [runbook](runbook.md) explains how to distinguish these in the playable scene and verify that the full library loaded.

On the reference track, steady straight DCL Jog measured about 8 m/s with a 0.667 s cycle. The approach portion in the harness plays the same Jog at 1×. GASP Relaxed Run enters at about 3.75 m/s, so stride width and distance look different even when the poses work well. The authored DCL Blender turn switched the low foot too quickly. The procedural variant stayed closer to the standard rhythm. In the GASP → DCL left turn, at roughly 0.53 s the pelvis was 5 cm to the right of the original and the toe was 8 cm farther right and 3 cm farther forward. These frames give us reference points for evaluating retargeting quality.

Root motion can live in the clip or in a synchronized trajectory alongside the poses. The prototype bank uses pose and trajectory features to pick frames. For each recording, identify whether its trajectory comes from the original clip, the native game's capsule, or the synthetic DCL pass.

## 5. Where we stopped

The four-pane harness and the separate playable A/B scene are ready for research. We still need to choose and approve a convincing set of DCL Jog turns in game. Start with the [first DCL Jog milestone](next-milestone.md). Return to jumps, steps, parkour and shooter stances after flat-ground Jog is accepted.
