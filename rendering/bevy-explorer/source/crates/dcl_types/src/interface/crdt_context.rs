use std::ops::RangeInclusive;

use bevy::{platform::collections::HashSet, prelude::debug};
use serde::{Deserialize, Serialize};

use crate::{SceneCensus, SceneId};
use dcl_component::SceneEntityId;

/// Indexed by scene entity id; ids past its end are never-seen entities. The first write builds
/// the whole table, or with `lazy_live_table` grows it to that id.
type LiveTable = Vec<(u16, bool)>;

#[derive(Serialize, Deserialize)]
pub struct CrdtContext {
    pub scene_id: SceneId,
    pub hash: String,
    pub title: String,
    pub testing: bool,
    pub preview: bool,
    #[serde(default)]
    pub is_server: bool,
    // the platform the scene is told it runs on, instead of this build's own (mobile UI emulation)
    #[serde(default)]
    pub platform: Option<String>,
    /// The live table grows to the highest id written instead of being built whole; the engine
    /// sets it when it runs without a renderer.
    #[serde(default)]
    pub lazy_live_table: bool,
    #[serde(skip)]
    live_entities: LiveTable,
    #[serde(skip)]
    nascent: HashSet<SceneEntityId>,
    #[serde(skip)]
    death_row: HashSet<SceneEntityId>,
    #[serde(skip, default = "default_last_new")]
    last_new: u16,
}

fn live_entry_mut(table: &mut LiveTable, lazy: bool, id: u16) -> &mut (u16, bool) {
    let id = id as usize;
    if id >= table.len() {
        let len = if lazy {
            id + 1
        } else {
            SceneEntityId::LIVE_TABLE_LEN
        };
        table.resize(len, (0, false));
    }
    &mut table[id]
}

fn default_last_new() -> u16 {
    u16::MAX
}

impl CrdtContext {
    pub fn new(
        scene_id: SceneId,
        hash: String,
        title: String,
        testing: bool,
        preview: bool,
        is_server: bool,
    ) -> Self {
        Self {
            scene_id,
            hash,
            title,
            testing,
            preview,
            is_server,
            platform: None,
            lazy_live_table: false,
            live_entities: Vec::new(),
            nascent: Default::default(),
            death_row: Default::default(),
            last_new: u16::MAX,
        }
    }

    fn entity_entry(&self, id: u16) -> &(u16, bool) {
        self.live_entities.get(id as usize).unwrap_or(&(0, false))
    }

    // queue an entity for creation if required
    // returns false if the entity is already dead
    pub fn init(&mut self, entity: SceneEntityId) -> bool {
        // debug!(" init {:?}!", entity);
        if self.is_dead(entity) {
            debug!("{:?} is dead!", entity);
            return false;
        }

        if !self.is_born(entity) {
            debug!("scene added {entity:?}");
            self.nascent.insert(entity);
        } else {
            // debug!("{:?} is live already!", entity);
        }

        true
    }

    pub fn take_census(&mut self) -> SceneCensus {
        for scene_entity in &self.nascent {
            *live_entry_mut(
                &mut self.live_entities,
                self.lazy_live_table,
                scene_entity.id,
            ) = (scene_entity.generation, true);
        }

        SceneCensus {
            born: std::mem::take(&mut self.nascent),
            died: std::mem::take(&mut self.death_row),
        }
    }

    pub fn kill(&mut self, scene_entity: SceneEntityId) {
        // update entity table and death row
        match live_entry_mut(
            &mut self.live_entities,
            self.lazy_live_table,
            scene_entity.id,
        ) {
            (gen, live) if *gen <= scene_entity.generation => {
                *gen = scene_entity.generation + 1;

                if *live {
                    self.death_row.insert(scene_entity);
                }
                *live = false;
            }
            _ => (),
        }

        // remove from nascent
        self.nascent.remove(&scene_entity);
        debug!("scene killed {scene_entity:?}");
    }

    pub fn is_born(&self, scene_entity: SceneEntityId) -> bool {
        self.nascent.contains(&scene_entity) || {
            let entry = self.entity_entry(scene_entity.id);
            entry.0 == scene_entity.generation && entry.1
        }
    }

    pub fn is_dead(&self, entity: SceneEntityId) -> bool {
        self.entity_entry(entity.id).0 > entity.generation
    }

    // Queue an entity for creation at a caller-specified id (instead of a fresh allocation) — used to
    // recreate entities at their original ids on a freshly-reloaded scene. Returns false if the id is
    // already alive at that generation (a collision) or has aged past it (dead). Advances the
    // fresh-allocation cursor past the id so a later `new_in_range` won't hand the same number out
    // before the next census marks it alive.
    pub fn alloc_explicit(&mut self, entity: SceneEntityId) -> bool {
        if self.is_born(entity) {
            return false; // already alive at this generation — collision
        }
        if !self.init(entity) {
            return false; // dead/aged at this generation
        }
        self.last_new = entity.id;
        true
    }

    pub fn new_in_range(&mut self, range: &RangeInclusive<u16>) -> Option<SceneEntityId> {
        if range.is_empty() {
            return None;
        }
        let (start, end) = (*range.start(), *range.end());

        let mut next_new = if range.contains(&self.last_new) {
            if self.last_new == end {
                start
            } else {
                self.last_new + 1
            }
        } else {
            self.last_new = end;
            start
        };

        while next_new != self.last_new {
            if !self.entity_entry(next_new).1 {
                let new_id = SceneEntityId::new(next_new, self.entity_entry(next_new).0);
                self.init(new_id);
                self.last_new = next_new;
                return Some(new_id);
            }
            next_new = if next_new == end { start } else { next_new + 1 };
        }

        None
    }
}

#[cfg(test)]
mod live_table_tests {
    use super::*;

    fn context(lazy: bool) -> CrdtContext {
        let mut context = CrdtContext::new(
            crate::SceneId(bevy::prelude::Entity::PLACEHOLDER),
            "h".into(),
            "t".into(),
            false,
            false,
            false,
        );
        context.lazy_live_table = lazy;
        context
    }

    fn born_killed_and_seen_dead(context: &mut CrdtContext, high: SceneEntityId) {
        assert!(!context.is_born(high));
        assert!(context.init(high));
        context.take_census();
        assert!(context.is_born(high));
        assert!(!context.is_born(SceneEntityId::new(high.id - 1, 0)));
        context.kill(high);
        assert!(context.is_dead(high));
        assert!(!context.init(high));
    }

    // a lazy table grows to the highest id the scene uses and still answers for every id
    #[test]
    fn a_lazy_table_grows_to_a_high_entity_id() {
        let mut context = context(true);
        born_killed_and_seen_dead(&mut context, SceneEntityId::new(60_000, 0));
        assert_eq!(context.live_entities.len(), 60_001);
    }

    // otherwise the first write builds the whole table
    #[test]
    fn a_table_that_is_not_lazy_is_built_whole() {
        let mut context = context(false);
        born_killed_and_seen_dead(&mut context, SceneEntityId::new(600, 0));
        assert_eq!(context.live_entities.len(), SceneEntityId::LIVE_TABLE_LEN);
    }
}
