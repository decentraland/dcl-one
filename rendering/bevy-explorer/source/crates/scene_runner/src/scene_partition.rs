use bevy::{
    ecs::{component::HookContext, world::DeferredWorld},
    prelude::*,
};

use common::{
    partition::{point_partition, scene_partition, LoadPriority, Tier},
    structs::{PrimaryCamera, PrimaryUser, StartupScenes},
};
use ipfs::IpfsResource;

use crate::{
    initialize_scene::{PortableScenes, SceneHash, StartupScenesLoading, SuperUserScene},
    renderer_context::RendererSceneContext,
    scene_lod::SceneLod,
    ContainingScene,
};

use ipfs::partition::{avatar_key, keyed};
pub use ipfs::partition::{Partition, PartitionedDownloads, PartitionedEmoteDownloads};

/// Whether a scene should rank in `Tier::Startup` (`LoadPriority::STARTUP`): only while
/// `StartupScenesLoading` is active, and only for super-user/system scenes or non-flagged
/// startup portables (such as the movement controller). Startup scenes outrank the player's
/// target scene in `PriorityGate` (`LoadPriority::STARTUP` < `LoadPriority::TOP`) so their
/// downloads win bandwidth contention while running concurrently with `current_scene`; once
/// `StartupScenesLoading` clears, they fall back to `Tier::Active` (`LoadPriority::TOP`).
pub(crate) fn is_startup_scene(
    hash: &str,
    is_super: bool,
    is_super_portable: bool,
    startup_scenes: Option<&StartupScenes>,
    startup_loading: Option<&StartupScenesLoading>,
) -> bool {
    if !startup_loading.is_some_and(|loading| loading.0) {
        return false;
    }
    is_super
        || is_super_portable
        || startup_scenes.is_some_and(|startup| {
            startup
                .scenes
                .iter()
                .any(|scene| !scene.flagged && scene.hash.as_deref() == Some(hash))
        })
}

/// `SceneHash` hook: the scene root appeared, so its hash ranks at `STARTUP` for startup scenes
/// while `StartupScenesLoading` is active, else at its partition, or at the bottom of the scene
/// tier until it has one; the publisher raises the player's scene to the top on its first frame
/// with a download waiting. Without the ipfs resource (tests) nothing is registered.
pub fn register_scene_hash(world: DeferredWorld, context: HookContext) {
    let (Some(ipfs), Some(hash)) = (
        world.get_resource::<IpfsResource>(),
        world.get::<SceneHash>(context.entity),
    ) else {
        return;
    };
    let is_super_portable = world
        .get_resource::<PortableScenes>()
        .is_some_and(|portables| portables.get(&hash.0).is_some_and(|s| s.super_user));
    let startup_scenes = world.get_resource::<StartupScenes>();
    let startup_loading = world.get_resource::<StartupScenesLoading>();
    let key = if is_startup_scene(
        &hash.0,
        false,
        is_super_portable,
        startup_scenes,
        startup_loading,
    ) {
        LoadPriority::STARTUP
    } else {
        world
            .get::<Partition>(context.entity)
            .map_or(LoadPriority::SCENE_PENDING, |partition| {
                partition.0.load_priority(Tier::Scene)
            })
    };
    ipfs.register_download_priority(&hash.0, key);
}

/// `SceneHash` hook: the scene root is going (despawned, or the hash replaced), so its hash has
/// no owner; requests still queued under it rank last.
pub fn release_scene_hash(world: DeferredWorld, context: HookContext) {
    let (Some(ipfs), Some(hash)) = (
        world.get_resource::<IpfsResource>(),
        world.get::<SceneHash>(context.entity),
    ) else {
        return;
    };
    ipfs.release_download_priority(&hash.0);
}

/// A scene behind the camera counts as this many times farther in the tick queue: it keeps
/// ticking, and yields first when frame time runs short.
pub const BEHIND_SCENE_TICK_PENALTY: f32 = 4.0;

/// Where partitions are measured from: distance from the player, facing from the rendering
/// camera (a `PrimaryCamera` with a `Camera`). Without one, as on the headless server whose
/// stand-in `PrimaryCamera` has no `Camera` and never turns, no facing is known and nothing is
/// behind.
pub fn sampling_transform(
    camera: &Query<&GlobalTransform, (With<PrimaryCamera>, With<Camera>)>,
    player: &Query<&GlobalTransform, With<PrimaryUser>>,
) -> Option<(Vec3, Option<(Vec3, Vec3)>)> {
    let player = player.single().ok()?;
    Some((player.translation(), camera_facing(camera)))
}

/// The rendering camera's position and forward direction, `None` without one (the headless
/// server): what "in front of the camera" is measured against.
pub(crate) fn camera_facing(
    camera: &Query<&GlobalTransform, (With<PrimaryCamera>, With<Camera>)>,
) -> Option<(Vec3, Vec3)> {
    camera
        .single()
        .ok()
        .map(|camera| (camera.translation(), camera.forward().as_vec3()))
}

pub fn update_scene_partitions(
    camera: Query<&GlobalTransform, (With<PrimaryCamera>, With<Camera>)>,
    player: Query<&GlobalTransform, With<PrimaryUser>>,
    mut scenes: Query<(Entity, &RendererSceneContext, Option<&mut Partition>)>,
    mut points: Query<
        (Entity, &GlobalTransform, Option<&mut Partition>),
        (
            Or<(With<PartitionedDownloads>, With<PartitionedEmoteDownloads>)>,
            Without<RendererSceneContext>,
        ),
    >,
    mut lods: Query<
        (Entity, &SceneLod, Option<&mut Partition>),
        (
            Without<RendererSceneContext>,
            Without<PartitionedDownloads>,
            Without<PartitionedEmoteDownloads>,
        ),
    >,
    mut commands: Commands,
) {
    let Some((origin, camera)) = sampling_transform(&camera, &player) else {
        return;
    };

    let mut apply =
        |entity: Entity, partition: Partition, current: Option<Mut<Partition>>| match current {
            Some(mut current) => {
                current.set_if_neq(partition);
            }
            None => {
                commands.entity(entity).try_insert(partition);
            }
        };

    for (entity, context, current) in scenes.iter_mut() {
        let partition = scene_partition(origin, camera, context.parcels.iter().copied());
        apply(entity, Partition(partition), current);
    }
    for (entity, transform, current) in points.iter_mut() {
        let partition = point_partition(origin, camera, transform.translation());
        apply(entity, Partition(partition), current);
    }
    for (entity, lod, current) in lods.iter_mut() {
        let partition = scene_partition(origin, camera, lod.parcels.iter().copied());
        apply(entity, Partition(partition), current);
    }
}

/// This frame's download priority of every registered hash, written into the ipfs request
/// slots in place: the player's own body, wearables and emotes first; then startup scenes
/// (system/super-user scenes and non-flagged startup portables) while `StartupScenesLoading`
/// is active; then the player's scenes (including startup scenes once startup settles),
/// even before they have a context and while the player is still out of world arriving in one;
/// then the other avatars' bodies, wearables and emotes, nearest avatar first, a shared one at
/// the best of its avatars (the player's own, when the player wears or plays it too); then the
/// other scenes by partition, a scene with no partition yet last among them; then the scenes'
/// stand-ins, whose files a spawned scene's own key outranks.
/// Which hashes are registered is the hooks' business (`register_scene_hash`,
/// `register_partitioned_downloads`, `register_partitioned_emote_downloads`, `scene_lod`'s). Runs
/// only on a frame in which a download waits for or holds a slot: a grant that chooses between
/// downloads happens at an enqueue while others wait or at a release, so it reads this frame's
/// keys unless the gate was idle when the frame began, and the steady state costs nothing.
pub fn publish_download_priorities(
    scenes: Query<(Entity, &SceneHash, Option<&Partition>, Has<SuperUserScene>)>,
    partitioned: Query<(Option<&Partition>, &PartitionedDownloads, Has<PrimaryUser>)>,
    partitioned_emotes: Query<(
        Option<&Partition>,
        &PartitionedEmoteDownloads,
        Has<PrimaryUser>,
    )>,
    lods: Query<(&Partition, &SceneLod)>,
    player: Query<Entity, With<PrimaryUser>>,
    containing_scene: ContainingScene,
    startup_scenes: Option<Res<StartupScenes>>,
    startup_loading: Option<Res<StartupScenesLoading>>,
    ipfs: Res<IpfsResource>,
) {
    if !ipfs.reads_download_priorities() {
        return;
    }
    let active = player
        .single()
        .map(|player| containing_scene.get_oow(player))
        .unwrap_or_default();
    let super_portables = startup_loading
        .as_deref()
        .is_some_and(|loading| loading.0)
        .then(|| containing_scene.get_portables(true));
    let scene_keys = scenes.iter().map(|(entity, hash, partition, is_super)| {
        let key = if is_startup_scene(
            &hash.0,
            is_super,
            super_portables
                .as_ref()
                .is_some_and(|portables| portables.contains(&entity)),
            startup_scenes.as_deref(),
            startup_loading.as_deref(),
        ) {
            LoadPriority::STARTUP
        } else if active.contains(&entity) {
            LoadPriority::TOP
        } else {
            partition.map_or(LoadPriority::SCENE_PENDING, |partition| {
                partition.0.load_priority(Tier::Scene)
            })
        };
        (hash.0.as_str(), key)
    });
    let wearable_keys = partitioned
        .iter()
        .flat_map(|(partition, downloads, is_player)| {
            keyed(avatar_key(is_player, partition), &downloads.0)
        });
    let emote_keys = partitioned_emotes
        .iter()
        .flat_map(|(partition, downloads, is_player)| {
            keyed(avatar_key(is_player, partition), &downloads.0)
        });
    let lod_keys = lods
        .iter()
        .map(|(partition, lod)| (lod.hash.as_str(), partition.0.load_priority(Tier::Lod)));
    ipfs.update_download_priorities(
        scene_keys
            .chain(wearable_keys)
            .chain(emote_keys)
            .chain(lod_keys),
    );
}

#[cfg(test)]
mod tests;
