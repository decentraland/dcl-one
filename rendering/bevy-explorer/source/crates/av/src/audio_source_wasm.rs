use bevy::{platform::collections::HashMap, prelude::*, render::view::RenderLayers};
use common::{
    structs::{AudioEmitter, AudioSettings, AudioType, OneShotAudio, PrimaryUser, SystemAudio},
    util::VolumePanning,
};
use ipfs::IpfsAssetServer;
use scene_runner::{ContainingScene, SceneEntity};

use crate::{
    audio_buffer_changes::{buffer_changes, BufferChange},
    audio_host_wasm::{send, AudioCommand, InstanceId},
    audio_source::{
        advance_clip_clock, clip_clock, replaces_play, EmitterPlayback, Playing, RetryEmitter,
    },
};

pub struct AudioSourcePluginImpl;

impl Plugin for AudioSourcePluginImpl {
    fn build(&self, app: &mut App) {
        // still use kira for audio source asset management
        app.init_resource::<WebAudio>();
        app.add_systems(
            PostUpdate,
            (
                manage_audio_sources,
                play_system_audio,
                |mut ctx: ResMut<WebAudio>,
                 asset_events: EventReader<AssetEvent<bevy_kira_audio::AudioSource>>,
                 assets: ResMut<Assets<bevy_kira_audio::AudioSource>>| {
                    ctx.tick(asset_events, assets);
                },
            )
                .chain()
                .after(TransformSystem::TransformPropagate),
        );
    }
}

/// The engine's view of the page's audio graphs ([`crate::audio_host_wasm`]).
#[derive(Resource, Default)]
pub struct WebAudio {
    /// Clip durations in seconds. Zero marks an empty clip that needs no playback.
    buffers: HashMap<AssetId<bevy_kira_audio::AudioSource>, f64>,
    graphs: HashMap<Entity, (AssetId<bevy_kira_audio::AudioSource>, AudioGraph)>,
    next_instance: InstanceId,
}

impl WebAudio {
    fn tick(
        &mut self,
        mut asset_events: EventReader<AssetEvent<bevy_kira_audio::AudioSource>>,
        mut assets: ResMut<Assets<bevy_kira_audio::AudioSource>>,
    ) {
        for (id, change) in buffer_changes(asset_events.read()) {
            match change {
                BufferChange::Load => {
                    let Some(asset) = assets
                        .bypass_change_detection()
                        .get_mut_bypass_change_detection(id)
                    else {
                        continue;
                    };
                    if asset.sound.frames.is_empty() {
                        // A repeated event after upload must keep the original duration.
                        self.buffers.entry(id).or_insert(0.0);
                        continue;
                    }
                    let frames = asset
                        .sound
                        .frames
                        .iter()
                        .map(|f| (f.left + f.right) / 2.0)
                        .collect::<Vec<_>>();
                    let sample_rate = asset.sound.sample_rate as f32;
                    self.buffers
                        .insert(id, frames.len() as f64 / sample_rate as f64);
                    // The queued command owns the mono samples needed for playback.
                    asset.sound.frames = Default::default();
                    send(AudioCommand::LoadBuffer {
                        id,
                        sample_rate,
                        frames,
                    });
                }
                BufferChange::Drop => {
                    self.buffers.remove(&id);
                    send(AudioCommand::DropBuffer { id });
                }
            }
        }
    }

    /// Starts the sound already at this frame's `volume` and `panning`.
    fn start(
        &mut self,
        id: AssetId<bevy_kira_audio::AudioSource>,
        offset: Option<f32>,
        looping: bool,
        volume: f32,
        panning: f32,
    ) -> Option<AudioGraph> {
        let duration = *self.buffers.get(&id)?;
        let instance = self.next_instance;
        self.next_instance += 1;
        let gains = channel_gains(volume, panning);
        send(AudioCommand::Start {
            instance,
            buffer: id,
            offset,
            left: gains.left,
            right: gains.right,
        });
        Some(AudioGraph {
            instance,
            // the page starts the buffer at `offset`, so that much of the clip is already behind
            elapsed_time: clip_clock(offset.unwrap_or(0.0).max(0.0) as f64, duration, looping),
            duration,
        })
    }
}

/// The page's per-channel gains for a mono sound at `volume` and `panning`: kira's own pan law,
/// so a web sound plays as loud and as far to one side as the native mixer plays it.
fn channel_gains(volume: f32, panning: f32) -> kira::Frame {
    kira::Frame::from_mono(volume).panned(panning)
}

pub struct AudioGraph {
    pub instance: InstanceId,
    /// The seconds of the clip behind this play ([`clip_clock`]): within the pass it is in while
    /// it loops, so it reaches `duration` only when a play that does not loop ends.
    pub elapsed_time: f64,
    pub duration: f64,
}

impl AudioGraph {
    pub fn stop(&self) {
        send(AudioCommand::Stop {
            instance: self.instance,
        });
    }
}

fn manage_audio_sources(
    mut commands: Commands,
    mut query: Query<
        (
            Entity,
            Ref<AudioEmitter>,
            Option<&GlobalTransform>,
            Option<&SceneEntity>,
            Option<&RenderLayers>,
            Option<&RetryEmitter>,
            Option<&mut EmitterPlayback>,
        ),
        Or<(
            Changed<AudioEmitter>,
            With<Playing>,
            // Include entities queued for retry: on wasm we can't start
            // playback until the web AudioBuffer is decoded, so the first
            // frame often fails and we insert RetryEmitter without a Playing
            // marker. Without this term the retry never fires.
            With<RetryEmitter>,
        )>,
    >,
    mut audio: ResMut<WebAudio>,
    containing_scene: ContainingScene,
    player: Query<Entity, With<PrimaryUser>>,
    settings: Res<AudioSettings>,
    pan: VolumePanning,
    // the page plays in real time, so a play is counted in it ([`advance_clip_clock`])
    time: Res<Time<Real>>,
) {
    let current_scenes = player
        .single()
        .ok()
        .map(|p| containing_scene.get(p))
        .unwrap_or_default();

    let mut prev_instances = std::mem::take(&mut audio.graphs);

    for (ent, emitter, maybe_gt, maybe_scene_ent, maybe_layers, maybe_retry, maybe_playback) in
        query.iter_mut()
    {
        commands.entity(ent).try_remove::<RetryEmitter>();

        if !emitter.playing {
            if let Some((_, instance)) = prev_instances.remove(&ent) {
                instance.stop();
            }

            commands.entity(ent).try_remove::<Playing>();
            EmitterPlayback::forget(&mut commands, ent, maybe_playback);
            continue;
        }

        let existing = match prev_instances.remove(&ent) {
            Some((id, instance)) => {
                // a play is tracked here only once its buffer exists, so a seek always replaces it.
                // A looping play's clock stays within its pass, so only a play that has ended
                // fails the last test: `loop` turned off lets the pass finish, and `loop` turned
                // on for a play that has ended starts the clip again rather than keeping a graph
                // the page has finished with.
                if id == emitter.handle.id()
                    && !replaces_play(&emitter)
                    && instance.elapsed_time < instance.duration
                {
                    // reuse existing only if same source AND still playing
                    Some(&mut audio.graphs.entry(ent).insert((id, instance)).into_mut().1)
                } else {
                    instance.stop();
                    None
                }
            }
            None => None,
        };

        // Only a write that asks for a play starts one. A write that continues the play it found
        // (a fade, a pitch change) changes that play and never plays the clip again once it
        // ended. No play is left here, and such a write asks for none: the play has ended.
        let keeps_play = !emitter.is_changed() || emitter.continues;
        if existing.is_none() && keeps_play && maybe_retry.is_none() {
            commands.entity(ent).try_remove::<Playing>();
            EmitterPlayback::forget(&mut commands, ent, maybe_playback);
            continue;
        }

        let in_player_scene = maybe_scene_ent.is_some_and(|se| current_scenes.contains(&se.root));
        let source_volume = emitter.source_volume(&settings, in_player_scene);

        let (emitter_volume, panning) =
            pan.emitter_volume_and_panning(&emitter, maybe_gt, maybe_layers);
        let volume = source_volume * emitter_volume;

        let instance = match existing {
            Some(existing) => {
                existing.elapsed_time = advance_clip_clock(
                    existing.elapsed_time,
                    &time,
                    emitter.playback_speed,
                    existing.duration,
                    emitter.r#loop,
                );
                existing
            }
            None => {
                if audio.buffers.get(&emitter.handle.id()) == Some(&0.0) {
                    commands.entity(ent).try_remove::<Playing>();
                    EmitterPlayback::forget(&mut commands, ent, maybe_playback);
                    continue;
                }
                // the play starts once the page has the clip's buffer; until then it is queued
                // and not sounding
                let Some(new_instance) = audio.start(
                    emitter.handle.id(),
                    emitter.seek_time,
                    emitter.r#loop,
                    volume,
                    panning,
                ) else {
                    commands
                        .entity(ent)
                        .try_insert(RetryEmitter)
                        .try_remove::<Playing>();
                    EmitterPlayback::forget(&mut commands, ent, maybe_playback);
                    continue;
                };
                commands.entity(ent).try_insert(Playing);

                &mut audio
                    .graphs
                    .entry(ent)
                    .insert((emitter.handle.id(), new_instance))
                    .into_mut()
                    .1
            }
        };

        if emitter.is_changed() || maybe_retry.is_some() {
            send(AudioCommand::SetPlayback {
                instance: instance.instance,
                looping: emitter.r#loop,
                rate: emitter.playback_speed,
            });
        }

        let gains = channel_gains(volume, panning);
        send(AudioCommand::Set {
            instance: instance.instance,
            left: gains.left,
            right: gains.right,
        });

        if maybe_scene_ent.is_some() {
            // the play's own clock, which also decides its end
            EmitterPlayback {
                position: instance.elapsed_time.min(instance.duration),
                gain: volume,
            }
            .record(&mut commands, ent, maybe_playback);
        }
    }

    for (ent, (_, instance)) in prev_instances.drain() {
        instance.stop();
        // the emitter is gone, or its entity: so is what was known of its play
        commands.entity(ent).try_remove::<EmitterPlayback>();
    }
}

fn play_system_audio(
    mut commands: Commands,
    mut events: EventReader<SystemAudio>,
    ipfas: IpfsAssetServer,
    stopped_playing: Query<Entity, (With<OneShotAudio>, Without<RetryEmitter>, Without<Playing>)>,
) {
    for event in events.read() {
        let handle = ipfas.asset_server().load(&event.path);
        debug!("play system audio {}", event.path);
        commands.spawn((
            AudioEmitter {
                handle,
                volume: event.volume,
                global: true,
                ty: AudioType::System,
                ..Default::default()
            },
            OneShotAudio,
        ));
    }

    for ent in stopped_playing.iter() {
        debug!("drop system audio");
        commands.entity(ent).despawn();
    }
}
