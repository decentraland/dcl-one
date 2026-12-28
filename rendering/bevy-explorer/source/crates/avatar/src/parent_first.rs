//! Opt-in transform propagation for web preview crowds. Only complete,
//! independent DemoAvatar trees can use the parent-first pass.
use bevy::{
    ecs::{component::Tick, system::SystemChangeTick},
    prelude::*,
    tasks::{ComputeTaskPool, ParallelSliceMut},
    transform::{
        components::{TransformTreeChanged, ZeroScaled},
        plugins::PropagateTransforms,
        systems::{propagate_parent_transforms, sync_simple_transforms},
    },
};

use crate::debug_avatars::DemoAvatar;

// Bound indexing work per propagation pass, including failed attempts.
const NODE_BUDGET: usize = 2048;
const RIG_BUDGET: usize = 8;
// Tuning from the 1,000-avatar preview fixture.
const RIG_CHUNK_SIZE: usize = 48;
const PARALLEL_WRITE_THRESHOLD: usize = 220;

pub(super) fn install(app: &mut App) {
    // The pinned TransformPlugin puts three systems in this schedule.
    // Replace its marking step so indexed trees are traversed only once.
    // Keep both callers on the same schedule and the same change ticks.
    app.init_resource::<RigIndex>()
        .add_schedule(Schedule::new(PropagateTransforms))
        .add_systems(
            PropagateTransforms,
            (
                propagate_rigs,
                mark_unindexed_trees,
                propagate_parent_transforms,
                sync_simple_transforms,
                index_after_propagation,
            )
                .chain(),
        );
}

// Match Bevy's mark_dirty_trees for every entity outside the index.
fn mark_unindexed_trees(
    rig_index: Res<RigIndex>,
    changed_transforms: Query<
        Entity,
        Or<(Changed<Transform>, Changed<ChildOf>, Added<GlobalTransform>)>,
    >,
    mut orphaned: RemovedComponents<ChildOf>,
    mut transforms: Query<(Option<&ChildOf>, &mut TransformTreeChanged)>,
    ticks: SystemChangeTick,
) {
    let this_run = ticks.this_run();
    for entity in changed_transforms.iter().chain(orphaned.read()) {
        if rig_index.locate(entity).is_some() {
            continue;
        }
        let mut next = entity;
        while let Ok((child_of, mut tree)) = transforms.get_mut(next) {
            if tree.last_changed() == this_run {
                // A mark from another pass cannot stop this walk.
                break;
            }
            tree.set_changed();
            if let Some(parent) = child_of.map(ChildOf::parent) {
                next = parent;
            } else {
                break;
            };
        }
    }
}

// Each parent precedes its children. The inputs are ECS locals and the outputs
// are world transforms. Moving a root recomputes the entire dependent chain.
#[derive(Default)]
struct Rig {
    ids: Vec<Entity>,
    parents: Vec<usize>,
    locals: Vec<Transform>,
    dirty: Vec<bool>,
    globals: Vec<GlobalTransform>,
    changed: Vec<bool>,
    active: bool,
    invalid: bool,
}

#[derive(Resource, Default)]
struct RigIndex {
    rigs: Vec<Rig>,
    membership: Vec<Option<(usize, usize)>>,
    free: Vec<usize>,
    pending: Vec<Entity>,
    // Rotate the starting candidate so an ineligible tree cannot starve the rest.
    cursor: usize,
    last_pass: Option<Tick>,
}

impl RigIndex {
    fn locate(&self, entity: Entity) -> Option<(usize, usize)> {
        let (slot, i) = (*self.membership.get(entity.index() as usize)?)?;
        (self.rigs.get(slot)?.ids.get(i) == Some(&entity)).then_some((slot, i))
    }

    fn invalidate(&mut self, entity: Entity) {
        if let Some((slot, _)) = self.locate(entity) {
            self.rigs[slot].invalid = true;
        }
    }

    fn release(&mut self, slot: usize) {
        let rig = std::mem::take(&mut self.rigs[slot]);
        for (i, entity) in rig.ids.iter().enumerate() {
            let key = entity.index() as usize;
            if self.membership[key] == Some((slot, i)) {
                self.membership[key] = None;
            }
        }
        self.free.push(slot);
    }

    fn install(&mut self, rig: Rig) {
        let slot = self.free.pop().unwrap_or(self.rigs.len());
        for (i, &entity) in rig.ids.iter().enumerate() {
            let key = entity.index() as usize;
            if key >= self.membership.len() {
                self.membership.resize(key + 4096, None);
            }
            self.membership[key] = Some((slot, i));
        }
        if slot == self.rigs.len() {
            self.rigs.push(rig);
        } else {
            self.rigs[slot] = rig;
        }
    }
}

fn propagate_rigs(
    rig_index: ResMut<RigIndex>,
    avatars: Query<Entity, With<DemoAvatar>>,
    parents: Query<&ChildOf>,
    changes: Query<(Entity, &Transform), Changed<Transform>>,
    mut sets: ParamSet<(
        Query<
            Entity,
            Or<(
                Changed<ChildOf>,
                Changed<Children>,
                Added<GlobalTransform>,
                Added<Transform>,
                Added<ZeroScaled>,
                Added<DemoAvatar>,
            )>,
        >,
        Query<(Entity, Ref<GlobalTransform>), Changed<GlobalTransform>>,
        Query<(Entity, &mut GlobalTransform)>,
    )>,
    mut removed_parents: RemovedComponents<ChildOf>,
    mut removed_globals: RemovedComponents<GlobalTransform>,
    mut removed_locals: RemovedComponents<Transform>,
    mut removed_children: RemovedComponents<Children>,
    mut removed_scale: RemovedComponents<ZeroScaled>,
    ticks: SystemChangeTick,
) {
    let index = rig_index.into_inner();
    // Identify both owners before clearing any membership. The child still
    // identifies its old rig, even after moving under a different hand.
    for entity in removed_parents
        .read()
        .chain(removed_globals.read())
        .chain(removed_locals.read())
        .chain(removed_children.read())
        .chain(removed_scale.read())
        .chain(sets.p0().iter())
    {
        index.invalidate(entity);
        if let Ok(parent) = parents.get(entity) {
            index.invalidate(parent.parent());
        }
    }
    // Ignore our own writes and Bevy's fallback writes from the previous pass.
    // An external global write makes the saved world transform unreliable.
    if let Some(last) = index.last_pass {
        for (entity, global) in &sets.p1() {
            if global.last_changed().is_newer_than(last, ticks.this_run()) {
                index.invalidate(entity);
            }
        }
    }
    for rig in &mut index.rigs {
        if rig.ids.first().is_some_and(|&root| !avatars.contains(root)) {
            rig.invalid = true;
        }
        if rig.active {
            rig.dirty.fill(false);
        }
        rig.active = false;
    }
    for (entity, local) in &changes {
        let Some((slot, i)) = index.locate(entity) else {
            continue;
        };
        let rig = &mut index.rigs[slot];
        if local.scale == Vec3::ZERO {
            rig.invalid = true;
            continue;
        }
        if rig.locals[i] != *local {
            rig.dirty[i] = true;
            rig.locals[i] = *local;
            rig.active = true;
        }
    }
    for slot in 0..index.rigs.len() {
        if index.rigs[slot].invalid {
            index.release(slot);
        }
    }
    let active = index.rigs.iter().filter(|rig| rig.active).count();
    if active == 0 {
        return;
    }
    let mut output = sets.p2();
    index
        .rigs
        .par_chunk_map_mut(ComputeTaskPool::get(), RIG_CHUNK_SIZE, |_, chunk| {
            for rig in chunk {
                if !rig.active {
                    continue;
                }
                let globals = &mut rig.globals;
                let changed = &mut rig.changed;
                let root = GlobalTransform::from(rig.locals[0]);
                changed[0] = root != globals[0];
                globals[0] = root;
                for i in 1..globals.len() {
                    let parent = rig.parents[i];
                    changed[i] = false;
                    if rig.dirty[i] || changed[parent] {
                        let global = globals[parent].mul_transform(rig.locals[i]);
                        changed[i] = globals[i] != global;
                        globals[i] = global;
                    }
                }
            }
        });
    // Small updates touch only the changed outputs. For dense crowds a
    // parallel scan avoids thousands of random mutable lookups.
    if active > PARALLEL_WRITE_THRESHOLD {
        output.par_iter_mut().for_each(|(entity, mut dest)| {
            let Some((slot, i)) = index.locate(entity) else {
                return;
            };
            let rig = &index.rigs[slot];
            if rig.active && rig.changed[i] {
                dest.set_if_neq(rig.globals[i]);
            }
        });
    } else {
        for rig in &index.rigs {
            if !rig.active {
                continue;
            }
            for (i, &entity) in rig.ids.iter().enumerate() {
                if rig.changed[i] {
                    output.get_mut(entity).unwrap().1.set_if_neq(rig.globals[i]);
                }
            }
        }
    }
}

// Register only after stock has produced current globals. Until then the
// entire affected hierarchy remains on the standard path on both passes.
fn index_after_propagation(
    rig_index: ResMut<RigIndex>,
    avatars: Query<Entity, With<DemoAvatar>>,
    with_transform: Query<(), With<Transform>>,
    nodes: Query<(
        &Transform,
        &GlobalTransform,
        Option<&ChildOf>,
        Option<&Children>,
        &ZeroScaled,
    )>,
    ticks: SystemChangeTick,
) {
    let index = rig_index.into_inner();
    index.last_pass = Some(ticks.this_run());
    if avatars.iter().count() > index.rigs.len() - index.free.len() {
        index.pending.clear();
        for entity in &avatars {
            if index.locate(entity).is_none() {
                index.pending.push(entity);
            }
        }
        let count = index.pending.len();
        let mut stack = Vec::new();
        let mut remaining = NODE_BUDGET;
        'next: for _ in 0..count.min(RIG_BUDGET) {
            if remaining == 0 {
                break;
            }
            let root = index.pending[index.cursor % count];
            index.cursor = index.cursor.wrapping_add(1);
            let mut rig = Rig::default();
            stack.clear();
            stack.push((root, 0));
            while let Some((id, parent)) = stack.pop() {
                if remaining == 0 {
                    break 'next;
                }
                remaining -= 1;
                let Ok((local, global, edge, children, zero)) = nodes.get(id) else {
                    // As in Bevy, traversal stops at a non-transform child.
                    // Never take ownership of an incomplete transform chain.
                    if with_transform.contains(id) {
                        continue 'next;
                    }
                    continue;
                };
                let i = rig.ids.len();
                if index.locate(id).is_some()
                    || (i == 0 && edge.is_some())
                    || (i > 0
                        && (edge.map(ChildOf::parent) != Some(rig.ids[parent])
                            || avatars.contains(id)))
                    || zero.get()
                    || local.scale == Vec3::ZERO
                {
                    continue 'next;
                }
                rig.ids.push(id);
                rig.parents.push(parent);
                rig.locals.push(*local);
                rig.dirty.push(false);
                rig.globals.push(*global);
                rig.changed.push(false);
                if let Some(children) = children {
                    if children.len() + stack.len() > remaining {
                        continue 'next;
                    }
                    for entity in children.iter() {
                        stack.push((entity, i));
                    }
                }
            }
            if !rig.ids.is_empty() {
                index.install(rig);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::{tasks::TaskPool, transform::TransformPlugin};

    fn preview() -> App {
        ComputeTaskPool::get_or_init(TaskPool::new);
        let mut app = App::new();
        app.add_plugins(TransformPlugin);
        install(&mut app);
        app
    }

    fn rig(world: &mut World, x: f32) -> [Entity; 3] {
        let root = world
            .spawn((DemoAvatar, Transform::from_xyz(x, 0., 0.)))
            .id();
        let hand = world
            .spawn((ChildOf(root), Transform::from_xyz(0., 1., 0.)))
            .id();
        let prop = world
            .spawn((ChildOf(hand), Transform::from_xyz(0., 0., 1.)))
            .id();
        [root, hand, prop]
    }

    fn check_chain(world: &World, [root, hand, prop]: [Entity; 3]) {
        let mut expected = GlobalTransform::IDENTITY;
        for entity in [root, hand, prop] {
            expected = expected.mul_transform(*world.get::<Transform>(entity).unwrap());
            assert_eq!(world.get::<GlobalTransform>(entity), Some(&expected));
        }
    }

    #[test]
    fn moving_parent_and_late_child_write_reach_the_prop() {
        let mut app = preview();
        let world = app.world_mut();
        let chain @ [root, hand, prop] = rig(world, 1.);
        world.run_schedule(PropagateTransforms);
        check_chain(world, chain);
        assert!(world.resource::<RigIndex>().locate(prop).is_some());
        world.get_mut::<Transform>(root).unwrap().rotation = Quat::from_rotation_y(0.7);
        world.run_schedule(PropagateTransforms);
        check_chain(world, chain);
        world.get_mut::<Transform>(hand).unwrap().translation.y += 1.;
        world.run_schedule(PropagateTransforms);
        check_chain(world, chain);
        let tick = || {
            world
                .entity(prop)
                .get_ref::<GlobalTransform>()
                .unwrap()
                .last_changed()
        };
        let before = tick();
        world.get_mut::<Transform>(root).unwrap().set_changed();
        world.run_schedule(PropagateTransforms);
        assert_eq!(
            world
                .entity(prop)
                .get_ref::<GlobalTransform>()
                .unwrap()
                .last_changed(),
            before
        );
    }

    #[test]
    fn reparenting_does_not_evict_the_crowd() {
        let mut app = preview();
        let world = app.world_mut();
        let crowd: Vec<_> = (0..RIG_BUDGET * 2).map(|i| rig(world, i as f32)).collect();
        world.run_schedule(PropagateTransforms);
        let indexed = |w: &World| {
            crowd
                .iter()
                .filter(|c| w.resource::<RigIndex>().locate(c[0]).is_some())
                .count()
        };
        assert_eq!(indexed(world), RIG_BUDGET);
        world.run_schedule(PropagateTransforms);
        assert_eq!(indexed(world), crowd.len());
        let [root, hand, _] = crowd[1];
        let prop = crowd[0][2];
        world.entity_mut(prop).insert(ChildOf(hand));
        world.get_mut::<Transform>(root).unwrap().translation.x += 5.;
        world.run_schedule(PropagateTransforms);
        check_chain(world, [root, hand, prop]);
        assert_eq!(indexed(world), crowd.len());
        world.entity_mut(prop).remove::<ChildOf>();
        world.run_schedule(PropagateTransforms);
        assert!(world.resource::<RigIndex>().locate(prop).is_none());
        assert_eq!(
            world.get::<GlobalTransform>(prop).unwrap().translation(),
            Vec3::Z
        );
        world.entity_mut(root).despawn();
        world.run_schedule(PropagateTransforms);
        assert_eq!(indexed(world), crowd.len() - 1);
        assert!(world.resource::<RigIndex>().locate(hand).is_none());
    }

    #[test]
    fn zero_scale_and_ordinary_trees_use_bevy() {
        let mut app = preview();
        let world = app.world_mut();
        let chain @ [root, _, prop] = rig(world, 1.);
        let ordinary @ [other, _, _] = rig(world, 2.);
        world.entity_mut(other).remove::<DemoAvatar>();
        world.run_schedule(PropagateTransforms);
        world.get_mut::<Transform>(other).unwrap().translation.x += 3.;
        world.get_mut::<Transform>(root).unwrap().scale = Vec3::ZERO;
        world.run_schedule(PropagateTransforms);
        check_chain(world, ordinary);
        check_chain(world, chain);
        assert!(world.get::<ZeroScaled>(prop).unwrap().get());
        assert!(world.resource::<RigIndex>().locate(prop).is_none());
        assert!(world.resource::<RigIndex>().locate(other).is_none());
        world.get_mut::<Transform>(root).unwrap().scale = Vec3::ONE;
        world.run_schedule(PropagateTransforms);
        check_chain(world, chain);
        assert!(!world.get::<ZeroScaled>(prop).unwrap().get());
        assert!(world.resource::<RigIndex>().locate(prop).is_some());
    }

    #[test]
    fn parallel_writes_include_every_moving_rig() {
        let mut app = preview();
        let world = app.world_mut();
        let crowd: Vec<_> = (0..=PARALLEL_WRITE_THRESHOLD)
            .map(|i| rig(world, i as f32))
            .collect();
        for _ in (0..crowd.len()).step_by(RIG_BUDGET) {
            world.run_schedule(PropagateTransforms);
        }
        for &[root, _, prop] in &crowd {
            assert!(world.resource::<RigIndex>().locate(prop).is_some());
            world.get_mut::<Transform>(root).unwrap().translation += Vec3::Y;
            world.get_mut::<Transform>(prop).unwrap().translation += Vec3::Z;
        }
        world.run_schedule(PropagateTransforms);
        for chain in crowd {
            check_chain(world, chain);
        }
    }
}
