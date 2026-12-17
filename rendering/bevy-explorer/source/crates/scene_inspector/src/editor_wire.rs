//! What `/editor_mesh` and `/editor_instances` share: the tool's ids, the base64 payload, the
//! little-endian reader of its binary layout, and the index from an id to the root entity that
//! holds the id's state.

use std::marker::PhantomData;

use base64::{prelude::BASE64_STANDARD, Engine};
use bevy::{platform::collections::HashMap, prelude::*};
use dcl_component::{
    reader::DclReader,
    transform_and_parent::{DclQuat, DclTransformAndParent, DclTranslation},
    SceneEntityId,
};

/// The largest decoded payload one command carries.
pub(crate) const MAX_PAYLOAD_BYTES: usize = 4 * 1024 * 1024;
pub(crate) const MAX_ID_LEN: usize = 128;

pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_ID_LEN
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || ":_-.,/".contains(c))
}

pub(crate) fn id_needed() -> String {
    format!("an id of 1 to {MAX_ID_LEN} letters, digits or :_-.,/ is needed")
}

pub(crate) fn decode_payload(payload: Option<&str>) -> Result<Vec<u8>, String> {
    let text = payload.ok_or("no payload")?;
    if text.len() > MAX_PAYLOAD_BYTES / 3 * 4 + 4 {
        return Err(format!("payload over {MAX_PAYLOAD_BYTES} bytes"));
    }
    BASE64_STANDARD
        .decode(text)
        .map_err(|e| format!("payload is not base64: {e}"))
}

/// A payload being read: a read past the payload's end fails rather than comes up short.
pub(crate) struct Reader<'a>(DclReader<'a>);

impl<'a> Reader<'a> {
    pub(crate) fn new(bytes: &'a [u8]) -> Self {
        Self(DclReader::new(bytes))
    }

    /// The error of a read of `n` bytes past the payload's end.
    fn short(&self, n: usize) -> String {
        format!(
            "payload ends at byte {} of {}",
            self.0.pos() + self.0.len(),
            self.0.pos().saturating_add(n)
        )
    }

    /// Fails, reading nothing, when fewer than `n` bytes are left: `DclReader` would read
    /// what is left.
    fn need(&self, n: usize) -> Result<(), String> {
        if n > self.0.len() {
            return Err(self.short(n));
        }
        Ok(())
    }

    pub(crate) fn take(&mut self, n: usize) -> Result<&[u8], String> {
        self.need(n)?;
        Ok(self.0.take_slice(n))
    }

    pub(crate) fn u8(&mut self) -> Result<u8, String> {
        self.need(1)?;
        self.0.read_u8().map_err(|_| self.short(1))
    }

    pub(crate) fn u16(&mut self) -> Result<u16, String> {
        self.need(2)?;
        self.0.read_u16().map_err(|_| self.short(2))
    }

    pub(crate) fn u32(&mut self) -> Result<u32, String> {
        self.need(4)?;
        self.0.read_u32().map_err(|_| self.short(4))
    }

    pub(crate) fn u32s(&mut self, n: usize) -> Result<Vec<u32>, String> {
        let bytes = self.take(n.checked_mul(4).ok_or("payload too long")?)?;
        Ok(bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|b| u32::from_le_bytes(*b))
            .collect())
    }

    /// `n` numbers, each finite.
    pub(crate) fn f32s(&mut self, n: usize) -> Result<Vec<f32>, String> {
        let bytes = self.take(n.checked_mul(4).ok_or("payload too long")?)?;
        let values: Vec<f32> = bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|b| f32::from_le_bytes(*b))
            .collect();
        if values.iter().any(|v| !v.is_finite()) {
            return Err("a value is not a finite number".into());
        }
        Ok(values)
    }

    /// A transform in scene space (translation, rotation x, y, z, w, scale), in Bevy's space as
    /// a scene entity's `Transform` would be.
    pub(crate) fn transform(&mut self) -> Result<Transform, String> {
        let v = self.f32s(10)?;
        Ok(DclTransformAndParent {
            translation: DclTranslation([v[0], v[1], v[2]]),
            rotation: DclQuat([v[3], v[4], v[5], v[6]]),
            scale: Vec3::new(v[7], v[8], v[9]),
            parent: SceneEntityId::ROOT,
        }
        .to_bevy_transform())
    }

    /// The payload's version and op, as expected.
    pub(crate) fn header(&mut self, version: u8, op: u8) -> Result<(), String> {
        let found = self.u8()?;
        if found != version {
            return Err(format!(
                "payload version {found}, this engine reads {version}"
            ));
        }
        let found = self.u8()?;
        if found != op {
            return Err(format!("payload op {found}, expected {op}"));
        }
        Ok(())
    }

    pub(crate) fn done(&self) -> Result<(), String> {
        if !self.0.is_empty() {
            return Err(format!("{} bytes past the payload's end", self.0.len()));
        }
        Ok(())
    }
}

/// The component on a root entity that holds an id's state.
pub(crate) trait IndexedRoot: Component {
    fn id(&self) -> &str;
}

/// Each id's root entity. The root holds the id's state, so an id goes when its root does.
#[derive(Resource)]
pub(crate) struct RootIndex<T> {
    pub(crate) roots: HashMap<String, Entity>,
    marker: PhantomData<fn() -> T>,
}

impl<T> Default for RootIndex<T> {
    fn default() -> Self {
        Self {
            roots: HashMap::default(),
            marker: PhantomData,
        }
    }
}

/// An id whose root went (with its scene, or replaced) is forgotten, unless the id names a new
/// root by then. Only a despawn says so: a root spawned this frame is not in the world until
/// its commands apply.
pub(crate) fn forget_despawned<T: IndexedRoot>(
    trigger: Trigger<OnRemove, T>,
    roots: Query<&T>,
    mut index: ResMut<RootIndex<T>>,
) {
    let root = trigger.target();
    let Ok(state) = roots.get(root) else {
        return;
    };
    if index.roots.get(state.id()) == Some(&root) {
        index.roots.remove(state.id());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_plain() {
        assert!(valid_id("scatter:1,2:pine"));
        assert!(!valid_id(""));
        assert!(!valid_id("a b"));
        assert!(!valid_id(&"a".repeat(MAX_ID_LEN + 1)));
    }

    #[test]
    fn reads_fail_past_the_end() {
        let mut r = Reader::new(&[1, 0, 0]);
        assert_eq!(r.u16().unwrap(), 1);
        assert!(r.u32().is_err());
        assert!(r.f32s(usize::MAX).is_err());
        assert_eq!(r.u8().unwrap(), 0);
        assert!(r.done().is_ok());
    }

    #[test]
    fn a_transform_turns_into_bevy_space_as_an_entity_does() {
        let mut bytes = Vec::new();
        for v in [1.0f32, 2.0, 3.0, 0.0, 0.0, 0.0, 0.0, 2.0, 2.0, 2.0] {
            bytes.extend(v.to_le_bytes());
        }
        let t = Reader::new(&bytes).transform().unwrap();
        assert_eq!(t.translation, Vec3::new(1.0, 2.0, -3.0));
        assert_eq!(t.scale, Vec3::splat(2.0));
        assert_eq!(t.rotation, Quat::IDENTITY, "a zero rotation stays usable");
    }

    #[derive(Component)]
    struct Root(&'static str);

    impl IndexedRoot for Root {
        fn id(&self) -> &str {
            self.0
        }
    }

    #[test]
    fn an_id_is_forgotten_only_once_its_root_is_despawned() {
        let mut app = App::new();
        app.init_resource::<RootIndex<Root>>();
        app.add_observer(forget_despawned::<Root>);
        let world = app.world_mut();
        let scene = world.spawn_empty().id();
        let old = world.spawn((Root("a"), ChildOf(scene))).id();
        let new = world.spawn((Root("a"), ChildOf(scene))).id();
        let other = world.spawn((Root("b"), ChildOf(scene))).id();
        // a root reserved by a command that has not applied yet
        let pending = world.entities().reserve_entity();
        let mut index = world.resource_mut::<RootIndex<Root>>();
        index.roots.insert("a".into(), new);
        index.roots.insert("b".into(), other);
        index.roots.insert("c".into(), pending);
        app.update();
        let world = app.world_mut();
        assert_eq!(world.resource::<RootIndex<Root>>().roots.len(), 3);

        // "a" was put again: its old root going leaves the new one held
        world.entity_mut(old).despawn();
        assert!(world.resource::<RootIndex<Root>>().roots.contains_key("a"));

        world.entity_mut(scene).despawn();
        let roots = &world.resource::<RootIndex<Root>>().roots;
        assert_eq!(roots.keys().collect::<Vec<_>>(), vec!["c"]);
    }
}
