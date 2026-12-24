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
    /// Foot, point-at and head IK, and the nametag anchors: the avatars' poses for the frame.
    /// Pointing also turns the local player's body. It runs before `CameraUpdate` so that a
    /// scene camera can follow a bone, so the local player's gaze, which follows the camera, is
    /// aimed from where the camera was in the frame before.
    InverseKinematics,
    /// Scene entities that follow a player or an avatar's bone take its pose: before
    /// `CameraUpdate`, since a scene camera can be a child of one.
    AttachSync,
    CameraUpdate,
    /// Spring bones: swings the extra bones of wearables off the post-IK body bones they hang
    /// from, and writes their local rotations before the final propagate.
    SpringBones,
    /// What is placed from a player's nametag anchor or on the screen from this frame's camera.
    Nametag,
    /// Each scene's entity for the camera takes the pose the camera ends the frame with.
    CameraProxySync,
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
