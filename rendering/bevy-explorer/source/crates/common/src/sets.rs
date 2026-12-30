use bevy::prelude::SystemSet;

// setup sets
#[derive(SystemSet, Debug, PartialEq, Eq, Hash, Clone)]
pub enum SetupSets {
    Init,
    Main,
}

// running sets used for ordering
#[derive(SystemSet, Debug, PartialEq, Eq, Hash, Clone)]
pub enum SceneSets {
    UiActions,
    Init,              // setup the scene
    PostInit,          // used for adding data to new scenes
    Input, // systems which create EngineResponses for the current frame (though these can be created anywhere)
    RunLoop, // run the scripts
    PostLoop, // do anything after the script loop
    RestrictedActions, // can do crazy stuff like modify player position, oow etc
}

/// The portable experience that moves the player, ahead of the frame's other scene work: at the
/// end of `PreUpdate`, once the frame's input and what holds it from scenes are settled.
#[derive(SystemSet, Debug, PartialEq, Eq, Hash, Clone)]
pub enum MovementSceneSets {
    TakeReply, // receive the reply that missed the last frame, and act on it
    Input, // what that scene reads in its tick: every scene's input events, movement and raycasts
    Send,  // send it the frame's tick
}

// sets within the scene processing loop (SceneSets::RunLoop)
#[derive(SystemSet, Debug, PartialEq, Eq, Hash, Clone)]
pub enum SceneLoopSets {
    SendToScene,      // pass data to the scene
    ReceiveFromScene, // receive data from the scene
    Lifecycle,        // manage bevy entity lifetimes
    UpdateWorld,      // systems which handle events from the current frame
}

// set for systems that deal with changes to realms
#[derive(SystemSet, Debug, PartialEq, Eq, Hash, Clone)]
pub struct RealmLifecycle;

// PostUpdate ordering for systems that need to slot in around the avatar /
// camera / collider transform pipeline. TransformAndParentPlugin chains the
// variants through PostProcessing. The last sets follow final propagation.
#[derive(SystemSet, Debug, PartialEq, Eq, Hash, Clone)]
pub enum PostUpdateSets {
    EarlyTransformPropagate,
    /// Re-applies billboard rotations (against the previous frame's camera) that a scene
    /// transform write replaced, so local transforms read below are billboarded. `Billboard`
    /// faces this frame's camera.
    EarlyBillboard,
    ColliderUpdate,
    PlayerUpdate,
    /// A run held to its parcels (`--bounds`) puts a player that something took off the set back
    /// on it: after the frame's movement, before anything reads the player's position.
    PlayerHold,
    CameraUpdate,
    /// IK chain: foot-IK (pelvis drop / leg rotations) and head-IK (head
    /// bone gaze) plus a transform-propagate for the avatar subtree. Producers
    /// run `.in_set(InverseKinematics)`; consumers that need post-IK bone
    /// globals (e.g. nametag) run `.after(InverseKinematics)`.
    InverseKinematics,
    /// Spring bones: swings the extra bones of wearables off the post-IK body bones they hang
    /// from, and writes their local rotations before the final propagate.
    SpringBones,
    /// Per-frame nametag positioning. Reads post-IK head/position globals,
    /// so it sits after `InverseKinematics` in the chain.
    Nametag,
    AttachSync,
    Billboard,
    /// Geometry fitted to a camera's final pose or projection. Runs after Bevy's
    /// `CameraUpdateSystem`, which resets the aspect ratio when its target is resized.
    CameraFit,
    /// Cameras' `Tonemapping`, `ColorGrading`, `Bloom` and `DepthOfField`, written from their
    /// `CameraLook` with scenes' settings over it: after every writer of a look, and after
    /// `CameraUpdate`, which starts the camera's moves.
    PostProcessing,
    /// The local player's frame as it goes out to other players, after bevy's
    /// `TransformPropagate`: `broadcast_position` and the player's teleports read this frame's
    /// final pose. Not chained after the variants above, which run before the propagation.
    Broadcast,
    /// Select renderer detail after camera projection and world transforms
    /// are current, before visibility propagates to children.
    LodSelect,
}
