use anyhow::anyhow;
use bevy::{
    asset::AssetLoader,
    diagnostic::FrameCount,
    gltf::Gltf,
    platform::collections::{HashMap, HashSet},
    prelude::*,
};
use ipfs::{bevy_variants::VariantEntityKind, ipfs_path::ContentPathExt, EntityDefinitionLoader};
use serde::{Deserialize, Serialize};

use once_cell::sync::Lazy;

use crate::{
    ext::AvatarEmotesExt,
    urn::{CollectibleInstance, CollectibleUrn},
    Collectible, CollectibleData, CollectibleError, CollectibleManager, CollectibleType,
    Collectibles, CollectiblesTypePlugin,
};

pub fn base_bodyshapes() -> Vec<String> {
    vec![
        format!("urn:decentraland:off-chain:base-avatars:{}", "baseFemale").to_lowercase(),
        format!("urn:decentraland:off-chain:base-avatars:{}", "baseMale").to_lowercase(),
    ]
}

/// Emote pointer resolution and metadata (`CollectibleManager<Emote>`) alone: what a headless
/// server needs to report an emote's loop flag. Loads no clip or sound.
pub struct EmoteMetadataPlugin;

impl Plugin for EmoteMetadataPlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins(CollectiblesTypePlugin::<Emote>::default());
        app.register_asset_loader(EmoteMetaLoader);
    }
}

pub struct EmotesPlugin;

impl Plugin for EmotesPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<BaseEmotes>();
        app.add_plugins(EmoteMetadataPlugin);
        app.register_asset_loader(EmoteLoader);
        app.add_systems(Update, (load_animations, retain_emotes));
    }
}

/// The emotes an entity refers to: what an avatar plays in either slot, and the player's equipped
/// ones. [`retain_emotes`] keeps them loaded, as `UsedWearables` keeps wearables.
#[derive(Component, Debug, Default, Clone, PartialEq)]
pub struct UsedEmotes(pub HashSet<CollectibleUrn<Emote>>);

/// Releases the emotes no entity's [`UsedEmotes`] names and nothing asked for within
/// [`crate::RETAIN_TICKS`] frames, with their metadata and resolutions, as `retain_wearables`
/// does for wearables. A built-in emote stays.
pub(crate) fn retain_emotes(
    used: Query<&UsedEmotes>,
    base: Res<BaseEmotes>,
    mut collectibles: ResMut<Collectibles<Emote>>,
    frame: Res<FrameCount>,
) {
    let urns = used
        .iter()
        .flat_map(|used| used.0.iter())
        .chain(base.0.iter())
        .collect::<HashSet<_>>();

    collectibles.retain(frame.0, |urn| urns.contains(urn));
}

pub type EmoteUrn = CollectibleUrn<Emote>;
pub type EmoteInstance = CollectibleInstance<Emote>;

impl EmoteUrn {
    pub fn scene_emote(&self) -> Option<&str> {
        self.skip_take(0, 6)
            .rsplit_once(':')
            .filter(|(base, _)| *base == "urn:decentraland:off-chain:scene-emote")
            .map(|(_, emote)| emote)
    }

    /// The scene hash and the file hash a scene emote's urn names: `{scene}-{file}-{loop}`, with
    /// `-` as the separator. A `b64-<payload>` hash holds one `-` of its own.
    pub fn scene_emote_hashes(&self) -> Option<(&str, &str)> {
        /// The next hash and what follows its `-`, `None` when no `-` follows it.
        fn take_hash(rest: Option<&str>) -> Option<(&str, Option<&str>)> {
            let rest = rest?;
            let mut end = rest.find('-').unwrap_or(rest.len());
            if &rest[..end] == "b64" {
                let payload = rest.get(end + 1..)?;
                end += 1 + payload.find('-').unwrap_or(payload.len());
            }
            Some((&rest[..end], rest.get(end + 1..)))
        }
        let (scene, rest) = take_hash(self.scene_emote())?;
        let (file, _) = take_hash(rest)?;
        Some((scene, file))
    }
}

#[cfg(test)]
mod scene_emote_tests {
    use super::*;

    /// a scene emote's hashes are split at `-`, a `b64-` hash keeping its own
    #[test]
    fn a_scene_emotes_hashes_keep_a_b64_hash_whole() {
        let hashes = |urn: &str| {
            EmoteUrn::new(urn)
                .unwrap()
                .scene_emote_hashes()
                .map(|(scene, file)| (scene.to_owned(), file.to_owned()))
        };
        let owned = |scene: &str, file: &str| Some((scene.to_owned(), file.to_owned()));
        assert_eq!(
            hashes("urn:decentraland:off-chain:scene-emote:bafyscene-bafyfile-false"),
            owned("bafyscene", "bafyfile")
        );
        assert_eq!(
            hashes("urn:decentraland:off-chain:scene-emote:b64-L2hvbWU=-b64-d2F2ZQ==-true"),
            owned("b64-L2hvbWU=", "b64-d2F2ZQ==")
        );
        assert_eq!(
            hashes("urn:decentraland:off-chain:scene-emote:b64-L2hvbWU=-bafyfile-false"),
            owned("b64-L2hvbWU=", "bafyfile")
        );
        assert_eq!(
            hashes("urn:decentraland:off-chain:scene-emote:bafyscene"),
            None
        );
        assert_eq!(
            hashes("urn:decentraland:off-chain:scene-emote:b64-L2hvbWU="),
            None
        );
        assert_eq!(hashes("urn:decentraland:off-chain:scene-emote:b64"), None);
        assert_eq!(hashes("urn:decentraland:off-chain:base-emotes:wave"), None);
    }
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EmoteMeta {
    name: String,
    description: String,
    // rarity: Rarity,
    #[serde(rename = "emoteDataADR74")]
    emote_extended_data: EmoteExtendedData,
    thumbnail: String,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EmoteExtendedData {
    representations: Vec<EmoteRepresentation>,
    #[serde(rename = "loop")]
    loops: bool,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct EmoteRepresentation {
    pub body_shapes: Vec<String>,
    pub main_file: String,
    pub contents: Vec<String>,
}

#[derive(Default)]
enum AnimLoadState {
    #[default]
    Init,
    WaitingForGltfs(Vec<Handle<Gltf>>),
    Done,
}

#[derive(Resource, Default)]
pub struct BaseEmotes(pub HashSet<CollectibleUrn<Emote>>);

fn load_animations(
    asset_server: Res<AssetServer>,
    mut gltfs: ResMut<Assets<Gltf>>,
    mut state: Local<AnimLoadState>,
    mut emotes: CollectibleManager<Emote>,
    mut base_emotes: ResMut<BaseEmotes>,
) {
    match &mut *state {
        AnimLoadState::Init => {
            *state = AnimLoadState::WaitingForGltfs(vec![
                asset_server.load("embedded://animations/idle.glb"),
                asset_server.load("embedded://animations/jump2.glb"),
                asset_server.load("embedded://animations/double_jump.glb"),
                asset_server.load("embedded://animations/glide.glb"),
                asset_server.load("embedded://animations/run.glb"),
                asset_server.load("embedded://animations/walk.glb"),
            ]);
        }
        AnimLoadState::WaitingForGltfs(ref mut h_gltfs) => {
            h_gltfs.retain(
                |h_gltf| match gltfs.get(h_gltf).map(|gltf| &gltf.named_animations) {
                    Some(anims) => {
                        let anims_owned = anims.clone();
                        // Snapshot source scene + _Prop clip once per source glb, so each
                        // synthesized emote can reference the glider (or any future prop) the
                        // source carries alongside its avatar clip. Cloning handles is cheap.
                        let (source_prop_clip, source_scenes, source_meshes, source_default_scene) =
                            gltfs
                                .get(h_gltf)
                                .map(|g| {
                                    (
                                        g.named_animations
                                            .iter()
                                            .find(|(n, _)| n.ends_with("_Prop"))
                                            .map(|(_, h)| h.clone()),
                                        g.scenes.clone(),
                                        g.meshes.clone(),
                                        g.default_scene.clone(),
                                    )
                                })
                                .unwrap_or_default();
                        for (clip_name, h_clip) in anims_owned {
                            let Some((
                                network_name,
                                friendly_name,
                                repeat,
                                is_male,
                                is_female,
                                register_base,
                                sound,
                            )) = DEFAULT_ANIMATION_LOOKUP
                                .iter()
                                .find(|(_, anim)| {
                                    anim.male.eq_ignore_ascii_case(&clip_name)
                                        || anim.female.eq_ignore_ascii_case(&clip_name)
                                })
                                .map(|(urn, anim)| {
                                    (
                                        urn.to_string(),
                                        anim.name,
                                        anim.repeat,
                                        anim.male.eq_ignore_ascii_case(&clip_name),
                                        anim.female.eq_ignore_ascii_case(&clip_name),
                                        anim.register_base_emote,
                                        &anim.sound,
                                    )
                                })
                            else {
                                continue;
                            };

                            let mut named_animations =
                                HashMap::from_iter([("_Avatar".into(), h_clip.clone())]);
                            if let Some(ref prop) = source_prop_clip {
                                named_animations.insert("_Prop".into(), prop.clone());
                            }
                            let new_gltf = Gltf {
                                named_animations,
                                scenes: source_scenes.clone(),
                                named_scenes: Default::default(),
                                meshes: source_meshes.clone(),
                                named_meshes: Default::default(),
                                materials: Default::default(),
                                named_materials: Default::default(),
                                nodes: Default::default(),
                                named_nodes: Default::default(),
                                default_scene: source_default_scene.clone(),
                                animations: Default::default(),
                                source: Default::default(),
                                skins: Default::default(),
                                named_skins: Default::default(),
                            };
                            let new_gltf = gltfs.add(new_gltf);

                            let urn = EmoteUrn::new(&network_name).unwrap();
                            debug!("loaded default anim {:?} from {:?}", urn, h_gltf.path());

                            let sound = sound
                                .iter()
                                .map(|(t, fs)| {
                                    (
                                        *t,
                                        fs.iter()
                                            .map(|f| {
                                                asset_server.load(format!(
                                                    "embedded://sounds/avatar/{f}.wav"
                                                ))
                                            })
                                            .collect(),
                                    )
                                })
                                .collect();

                            let emote = Emote {
                                gltf: new_gltf,
                                default_repeat: repeat,
                                sound,
                            };

                            let mut representations = HashMap::new();

                            if is_female {
                                representations.insert(base_bodyshapes().remove(0), emote.clone());
                            }
                            if is_male {
                                representations.insert(base_bodyshapes().remove(1), emote.clone());
                            }

                            let collectible = Collectible::<Emote> {
                                data: CollectibleData {
                                    hash: Default::default(),
                                    urn: urn.as_str().to_string(),
                                    thumbnail: if register_base {
                                        format!(
                                            "embedded://animations/thumbnails/{network_name}.png"
                                        )
                                    } else {
                                        "embedded://images/redx.png".to_owned()
                                    },
                                    available_representations: representations
                                        .keys()
                                        .cloned()
                                        .collect(),
                                    name: friendly_name.to_owned(),
                                    description: Default::default(),
                                    extra_data: EmoteExtraData { loops: repeat },
                                },
                                representations,
                            };

                            if register_base {
                                base_emotes.0.insert(urn.clone());
                            }

                            emotes.add_builtin(urn, collectible);

                            debug!("added animation {network_name} from {:?}", h_clip.path());
                        }
                        false
                    }
                    None => true,
                },
            );

            if h_gltfs.is_empty() {
                *state = AnimLoadState::Done;
            }
        }
        AnimLoadState::Done => {}
    }
}

struct DefaultAnim {
    male: &'static str,
    female: &'static str,
    name: &'static str,
    repeat: bool,
    register_base_emote: bool,
    sound: Vec<(f32, Vec<String>)>,
}

impl DefaultAnim {
    fn new(
        name: &'static str,
        male: &'static str,
        female: &'static str,
        repeat: bool,
        base: bool,
    ) -> Self {
        Self {
            name,
            male,
            female,
            repeat,
            register_base_emote: base,
            sound: Default::default(),
        }
    }

    fn with_sounds(self, sounds: &[(f32, &[&'static str])]) -> Self {
        Self {
            sound: sounds
                .iter()
                .map(|(t, files)| (*t, files.iter().map(|s| s.to_string()).collect()))
                .collect(),
            ..self
        }
    }
}

static DEFAULT_ANIMATION_LOOKUP: Lazy<HashMap<&str, DefaultAnim>> = Lazy::new(|| {
    HashMap::from_iter([
        // base animations, not emotes
        (
            "idle_male",
            DefaultAnim::new("idle_male", "Idle_Male", "Idle_Male", true, false),
        ),
        (
            "walk",
            DefaultAnim::new("walk", "Walk", "Walk", true, false)
                .with_sounds(&[(0.41, WALK_STEPS), (0.91, WALK_STEPS)]),
        ),
        (
            "run",
            DefaultAnim::new("run", "Run", "Run", true, false)
                .with_sounds(&[(0.21, RUN_STEPS), (0.54, RUN_STEPS)]),
        ),
        (
            "jump",
            DefaultAnim::new("jump", "Jump", "Jump", false, false).with_sounds(&[
                (
                    0.0,
                    &[
                        "avatar_footstep_jump01",
                        "avatar_footstep_jump02",
                        "avatar_footstep_jump03",
                    ],
                ),
                (0.6, &["avatar_footstep_land01", "avatar_footstep_land02"]),
            ]),
        ),
        (
            "double_jump",
            DefaultAnim::new(
                "double_jump",
                "Double_Jump_Base",
                "Double_Jump_Base",
                false,
                false,
            ),
        ),
        (
            "glide",
            DefaultAnim::new("glide", "Glide_Avatar", "Glide_Avatar", true, false),
        ),
    ])
});

static RUN_STEPS: &[&str] = &[
    "avatar_footstep_run01",
    "avatar_footstep_run02",
    "avatar_footstep_run03",
    "avatar_footstep_run04",
    "avatar_footstep_run05",
    "avatar_footstep_run06",
    "avatar_footstep_run07",
    "avatar_footstep_run08",
];

static WALK_STEPS: &[&str] = &[
    "avatar_footstep_walk01",
    "avatar_footstep_walk02",
    "avatar_footstep_walk03",
    "avatar_footstep_walk04",
    "avatar_footstep_walk05",
    "avatar_footstep_walk06",
    "avatar_footstep_walk07",
    "avatar_footstep_walk08",
];

#[derive(PartialEq, Debug, TypePath, Clone)]
pub struct Emote {
    pub gltf: Handle<Gltf>,
    pub default_repeat: bool,
    pub sound: Vec<(f32, Vec<Handle<bevy_kira_audio::AudioSource>>)>,
}

impl Emote {
    /// Whether the emote's GLB failed to load, so its clip never arrives. False while it is
    /// still loading, and for a handle the asset server does not track.
    pub fn load_failed(&self, asset_server: &AssetServer) -> bool {
        matches!(
            asset_server.get_load_state(self.gltf.id()),
            Some(bevy::asset::LoadState::Failed(_))
        )
    }

    pub fn avatar_animation(
        &self,
        gltfs: &Assets<Gltf>,
    ) -> Result<Option<Handle<AnimationClip>>, CollectibleError> {
        let gltf = gltfs.get(self.gltf.id()).ok_or(CollectibleError::Loading)?;
        if let Some(anim) = gltf
            .named_animations
            .find_avatar_emote()
            .map(|(_, handle)| handle)
            .cloned()
        {
            Ok(Some(anim))
        } else if gltf.named_animations.len() == 1 {
            Ok(Some(gltf.named_animations.iter().next().unwrap().1.clone()))
        } else {
            Ok(None)
        }
    }

    pub fn prop_scene(
        &self,
        gltfs: &Assets<Gltf>,
    ) -> Result<Option<Handle<Scene>>, CollectibleError> {
        let gltf = gltfs.get(self.gltf.id()).ok_or(CollectibleError::Loading)?;
        Ok(if gltf.meshes.is_empty() {
            None
        } else {
            gltf.default_scene.clone()
        })
    }

    pub fn prop_anim(
        &self,
        gltfs: &Assets<Gltf>,
    ) -> Result<Option<Handle<AnimationClip>>, CollectibleError> {
        Ok(gltfs
            .get(self.gltf.id())
            .ok_or(CollectibleError::Loading)?
            .named_animations
            .iter()
            .find(|(name, _)| name.to_ascii_lowercase().contains("_prop"))
            .map(|(_, handle)| handle)
            .cloned())
    }

    pub fn audio(
        &self,
        sounds: &Assets<bevy_kira_audio::AudioSource>,
        after: f32,
    ) -> Result<Option<(f32, Handle<bevy_kira_audio::AudioSource>)>, CollectibleError> {
        self.sound
            .iter()
            .find(|(t, _)| *t > after)
            .map(|(t, clips)| {
                if clips.is_empty() {
                    return Ok(None);
                }
                let clip = &clips[fastrand::usize(0..clips.len())];
                if sounds.get(clip.id()).is_some() {
                    Ok(Some((*t, clip.clone())))
                } else {
                    Err(CollectibleError::Loading)
                }
            })
            .unwrap_or(Ok(None))
    }
}

/// Emote metadata available without loading the clip (`collectible.emote_data`).
#[derive(Clone, Copy, Debug, Default)]
pub struct EmoteExtraData {
    /// `emoteDataADR74.loop`: the emote loops until stopped.
    pub loops: bool,
}

impl CollectibleType for Emote {
    type Meta = EmoteMeta;
    type ExtraData = EmoteExtraData;

    fn source_collections() -> &'static [&'static str] {
        &[
            "urn:decentraland:off-chain:base-emotes",
            "urn:decentraland:off-chain:base-scene-emotes",
        ]
    }

    fn extension() -> &'static str {
        "emote"
    }

    fn variant_entity_kind() -> VariantEntityKind {
        VariantEntityKind::Emote
    }

    fn data_extension() -> &'static str {
        "emote_data"
    }
}

pub struct EmoteLoader;

impl AssetLoader for EmoteLoader {
    type Asset = Collectible<Emote>;

    type Settings = ();

    type Error = anyhow::Error;

    async fn load(
        &self,
        reader: &mut dyn bevy::asset::io::Reader,
        settings: &Self::Settings,
        load_context: &mut bevy::asset::LoadContext<'_>,
    ) -> Result<Self::Asset, Self::Error> {
        let mut entity = EntityDefinitionLoader
            .load(reader, settings, load_context)
            .await?;
        let metadata = entity.metadata.ok_or(anyhow!("no metadata?"))?;
        debug!("meta: {metadata:#?}");
        let meta = serde_json::from_value::<EmoteMeta>(metadata)?;

        let thumbnail = load_context
            .path()
            .parent()
            .unwrap()
            .resolve_content_uri(&meta.thumbnail)
            .to_string_lossy()
            .into_owned();

        let mut representations = HashMap::new();

        for representation in meta.emote_extended_data.representations.into_iter() {
            let gltf = load_context.load(
                load_context
                    .path()
                    .parent()
                    .unwrap()
                    .resolve_content_uri(&representation.main_file),
            );

            let sound = representation
                .contents
                .iter()
                .find(|f| f.ends_with(".mp3") || f.ends_with(".ogg"))
                .map(|af| {
                    load_context.load(
                        load_context
                            .path()
                            .parent()
                            .unwrap()
                            .resolve_content_uri(af),
                    )
                });

            for body_shape in representation.body_shapes {
                representations.insert(
                    body_shape.to_lowercase(),
                    Emote {
                        gltf: gltf.clone(),
                        default_repeat: meta.emote_extended_data.loops,
                        sound: vec![(0.0, sound.iter().cloned().collect())],
                    },
                );
            }
        }

        Ok(Collectible {
            data: CollectibleData {
                thumbnail,
                hash: entity.id,
                urn: entity.pointers.pop().unwrap_or_default(),
                name: meta.name,
                description: meta.description,
                available_representations: representations.keys().cloned().collect(),
                extra_data: EmoteExtraData {
                    loops: meta.emote_extended_data.loops,
                },
            },
            representations,
        })
    }
}

struct EmoteMetaLoader;

impl AssetLoader for EmoteMetaLoader {
    type Asset = CollectibleData<Emote>;

    type Settings = ();

    type Error = anyhow::Error;

    async fn load(
        &self,
        reader: &mut dyn bevy::asset::io::Reader,
        settings: &Self::Settings,
        load_context: &mut bevy::asset::LoadContext<'_>,
    ) -> Result<Self::Asset, Self::Error> {
        let mut entity = EntityDefinitionLoader
            .load(reader, settings, load_context)
            .await?;
        let metadata = entity.metadata.ok_or(anyhow!("no metadata?"))?;
        debug!("meta: {metadata:#?}");
        let meta = serde_json::from_value::<EmoteMeta>(metadata)?;

        let thumbnail = load_context
            .path()
            .parent()
            .unwrap()
            .resolve_content_uri(&meta.thumbnail)
            .to_string_lossy()
            .into_owned();

        let available_representations = meta
            .emote_extended_data
            .representations
            .into_iter()
            .flat_map(|rep| {
                rep.body_shapes
                    .into_iter()
                    .map(|shape| shape.to_lowercase())
            })
            .collect();

        Ok(CollectibleData {
            thumbnail,
            hash: entity.id,
            urn: entity.pointers.pop().unwrap_or_default(),
            name: meta.name,
            description: meta.description,
            available_representations,
            extra_data: EmoteExtraData {
                loops: meta.emote_extended_data.loops,
            },
        })
    }
}

#[cfg(test)]
mod release_tests {
    use super::*;
    use crate::{
        wearables::{
            retain_wearables, UsedWearables, Wearable, WearableCategory, WearableExtraData,
            WearableUrn,
        },
        Pointer, PointerResult, RETAIN_TICKS,
    };

    const BODY: &str = "urn:decentraland:off-chain:base-avatars:basemale";
    const DANCE: &str = "urn:decentraland:matic:collections-v2:0xabc:0";
    const CLAP: &str = "urn:decentraland:matic:collections-v2:0xabc:1";
    const HAT: &str = "urn:decentraland:matic:collections-v2:0xdef:0";
    const BARE_DANCE: &str = "dance";

    /// The emote and wearable sweeps over their caches, with nothing loaded.
    fn app() -> App {
        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .init_asset::<Gltf>()
            .init_asset::<Collectible<Emote>>()
            .init_asset::<CollectibleData<Emote>>()
            .init_asset::<Collectible<Wearable>>()
            .init_asset::<CollectibleData<Wearable>>()
            .init_resource::<Collectibles<Emote>>()
            .init_resource::<Collectibles<Wearable>>()
            .init_resource::<BaseEmotes>()
            .add_systems(Update, (retain_emotes, retain_wearables));
        app.update();
        app
    }

    fn frame(world: &World) -> u32 {
        world.resource::<FrameCount>().0
    }

    fn data<T: CollectibleType>(urn: &str, extra_data: T::ExtraData) -> CollectibleData<T> {
        CollectibleData {
            hash: format!("bafy{urn}"),
            urn: urn.to_owned(),
            thumbnail: String::new(),
            available_representations: HashSet::from_iter([BODY.to_owned()]),
            name: String::new(),
            description: String::new(),
            extra_data,
        }
    }

    /// `urn` resolved, its emote and metadata loaded as a fetch leaves them, asked for this
    /// frame; returns its model's id.
    fn load_emote(world: &mut World, urn: &str) -> AssetId<Gltf> {
        let gltf = world.resource_mut::<Assets<Gltf>>().add(Gltf {
            scenes: default(),
            named_scenes: default(),
            meshes: default(),
            named_meshes: default(),
            materials: default(),
            named_materials: default(),
            nodes: default(),
            named_nodes: default(),
            skins: default(),
            named_skins: default(),
            default_scene: None,
            animations: default(),
            named_animations: default(),
            source: None,
        });
        let id = gltf.id();
        let emote = Emote {
            gltf,
            default_repeat: false,
            sound: Vec::new(),
        };
        let collectible = world
            .resource_mut::<Assets<Collectible<Emote>>>()
            .add(Collectible {
                representations: HashMap::from_iter([(BODY.to_owned(), emote)]),
                data: data(urn, EmoteExtraData::default()),
            });
        let meta = world
            .resource_mut::<Assets<CollectibleData<Emote>>>()
            .add(data(urn, EmoteExtraData::default()));
        let frame = frame(world);
        hold(
            world.resource_mut::<Collectibles<Emote>>().into_inner(),
            urn,
            collectible,
            meta,
            frame,
        );
        id
    }

    /// `urn` resolved, its wearable and metadata loaded, asked for this frame.
    fn load_wearable(world: &mut World, urn: &str) {
        let extra = WearableExtraData {
            category: WearableCategory::UNKNOWN,
            scene_json_files: Vec::new(),
        };
        let collectible = world
            .resource_mut::<Assets<Collectible<Wearable>>>()
            .add(Collectible {
                representations: HashMap::new(),
                data: data(urn, extra.clone()),
            });
        let meta = world
            .resource_mut::<Assets<CollectibleData<Wearable>>>()
            .add(data(urn, extra));
        let frame = frame(world);
        hold(
            world.resource_mut::<Collectibles<Wearable>>().into_inner(),
            urn,
            collectible,
            meta,
            frame,
        );
    }

    fn hold<T: CollectibleType>(
        collectibles: &mut Collectibles<T>,
        urn: &str,
        collectible: Handle<Collectible<T>>,
        meta: Handle<CollectibleData<T>>,
        frame: u32,
    ) {
        let urn = CollectibleUrn::<T>::new(urn).unwrap();
        collectibles.pointers.insert(
            urn.clone(),
            Pointer::resolved(PointerResult::Hash(format!("bafy{urn}")), frame),
        );
        collectibles
            .cache
            .insert(urn.clone(), (frame + RETAIN_TICKS, collectible));
        collectibles
            .data_cache
            .insert(urn, (frame + RETAIN_TICKS, meta));
    }

    /// As the avatar's playback does each frame: ask for `urn` again now.
    fn ask<T: CollectibleType>(world: &mut World, urn: &str) {
        let expiry = frame(world) + RETAIN_TICKS;
        let urn = CollectibleUrn::<T>::new(urn).unwrap();
        let mut collectibles = world.resource_mut::<Collectibles<T>>();
        if let Some((held, _)) = collectibles.cache.get_mut(&urn) {
            *held = expiry;
        }
        if let Some((held, _)) = collectibles.data_cache.get_mut(&urn) {
            *held = expiry;
        }
        if let Some(pointer) = collectibles.pointers.get_mut(&urn) {
            pointer.expiry = expiry;
        }
    }

    fn emote_urn(urn: &str) -> EmoteUrn {
        EmoteUrn::new(urn).unwrap()
    }

    fn used_emotes(urns: &[&str]) -> UsedEmotes {
        UsedEmotes(urns.iter().map(|urn| emote_urn(urn)).collect())
    }

    /// An avatar's emote is held while the avatar is there. Once it is gone, the emote, its
    /// model, metadata and resolution (an alias included) go after the frames a wearable is kept
    /// past its last ask, on the same frame as the avatar's wearable.
    #[test]
    fn an_emote_is_released_with_its_lookups_once_its_avatar_is_gone() {
        let mut app = app();
        let world = app.world_mut();
        let model = load_emote(world, DANCE);
        load_wearable(world, HAT);
        // the emote was asked for by a bare name, which resolved to the source urn
        let bare = emote_urn(BARE_DANCE);
        {
            let mut emotes = world.resource_mut::<Collectibles<Emote>>();
            emotes.pointers.insert(
                bare.clone(),
                Pointer::resolved(PointerResult::Hash("bafydance".to_owned()), 0),
            );
            emotes.aliases.insert(bare.clone(), emote_urn(DANCE));
        }
        let avatar = world
            .spawn((
                used_emotes(&[DANCE, BARE_DANCE]),
                UsedWearables(HashSet::from_iter([WearableUrn::new(HAT).unwrap()])),
            ))
            .id();

        for _ in 0..RETAIN_TICKS * 4 {
            app.update();
        }
        let world = app.world_mut();
        let emotes = world.resource::<Collectibles<Emote>>();
        assert!(
            emotes.is_held(&emote_urn(DANCE)),
            "its avatar still plays it"
        );
        assert!(emotes.is_resolved(&bare));
        assert!(world.resource::<Assets<Gltf>>().contains(model));

        // the avatar's last frame: it asks for both, then leaves
        ask::<Emote>(world, DANCE);
        ask::<Wearable>(world, HAT);
        world.despawn(avatar);
        let last_ask = frame(world);

        let mut released = None;
        for _ in 0..RETAIN_TICKS * 4 {
            app.update();
            let world = app.world();
            let emote_held = world
                .resource::<Collectibles<Emote>>()
                .is_held(&emote_urn(DANCE));
            let wearable_held = world
                .resource::<Collectibles<Wearable>>()
                .is_held(&WearableUrn::new(HAT).unwrap());
            assert_eq!(
                emote_held, wearable_held,
                "the emote and the wearable go on the same frame"
            );
            if !emote_held && released.is_none() {
                // the frame the sweep ran on: the count advances at the end of each update
                released = Some(frame(world) - 1);
            }
        }
        assert_eq!(
            released,
            Some(last_ask + RETAIN_TICKS + 1),
            "kept {RETAIN_TICKS} frames past its last ask, then released"
        );

        let world = app.world();
        let emotes = world.resource::<Collectibles<Emote>>();
        assert!(
            !emotes.is_resolved(&emote_urn(DANCE)),
            "its pointer is swept"
        );
        assert!(
            !emotes.is_resolved(&bare),
            "and so is the bare name's alias"
        );
        assert!(world.resource::<Assets<Collectible<Emote>>>().is_empty());
        assert!(world
            .resource::<Assets<CollectibleData<Emote>>>()
            .is_empty());
        assert!(
            !world.resource::<Assets<Gltf>>().contains(model),
            "the emote's model, its clips and props, is freed"
        );
        assert!(!world
            .resource::<Collectibles<Wearable>>()
            .is_resolved(&WearableUrn::new(HAT).unwrap()));
    }

    /// An emote another avatar still refers to stays, and so do a base emote and an emote the
    /// engine supplies; an unused scene emote goes.
    #[test]
    fn an_emote_still_in_use_is_kept() {
        let mut app = app();
        let world = app.world_mut();
        let dance = load_emote(world, DANCE);
        let clap = load_emote(world, CLAP);
        world.resource_mut::<BaseEmotes>().0.insert(emote_urn(CLAP));
        let builtin = emote_urn("urn:decentraland:off-chain:base-emotes:walk");
        let scene = emote_urn("urn:decentraland:off-chain:scene-emote:bafyscene-bafyfile-false");
        let supplied = |world: &mut World| {
            world
                .resource_mut::<Assets<Collectible<Emote>>>()
                .add(Collectible {
                    representations: HashMap::new(),
                    data: data("supplied", EmoteExtraData::default()),
                })
        };
        let (builtin_handle, scene_handle) = (supplied(world), supplied(world));
        {
            let mut emotes = world.resource_mut::<Collectibles<Emote>>();
            emotes.pointers.insert(
                builtin.clone(),
                Pointer::pinned(PointerResult::Builtin(builtin_handle)),
            );
            emotes.pointers.insert(
                scene.clone(),
                Pointer::resolved(PointerResult::Builtin(scene_handle), 0),
            );
        }
        let leaving = world.spawn(used_emotes(&[DANCE])).id();
        world.spawn(used_emotes(&[DANCE]));
        app.update();
        app.world_mut().despawn(leaving);

        for _ in 0..RETAIN_TICKS * 4 {
            app.update();
        }

        let world = app.world();
        let emotes = world.resource::<Collectibles<Emote>>();
        assert!(
            emotes.is_held(&emote_urn(DANCE)),
            "the other avatar plays it"
        );
        assert!(emotes.is_resolved(&emote_urn(DANCE)));
        assert!(world.resource::<Assets<Gltf>>().contains(dance));
        assert!(
            emotes.is_held(&emote_urn(CLAP)),
            "a base emote stays loaded"
        );
        assert!(world.resource::<Assets<Gltf>>().contains(clap));
        assert!(emotes.is_resolved(&builtin), "an engine emote stays");
        assert!(!emotes.is_resolved(&scene), "an unused scene emote goes");
        assert_eq!(world.resource::<Assets<Collectible<Emote>>>().len(), 3);
    }
}
