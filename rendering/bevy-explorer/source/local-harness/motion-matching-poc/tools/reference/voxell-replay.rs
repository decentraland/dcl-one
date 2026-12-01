use std::{fs, path::PathBuf, time::Duration};
use std::collections::BTreeMap;

use bevy::{
    app::AppExit,
    prelude::*,
    render::view::screenshot::{save_to_disk, Screenshot},
    time::TimeUpdateStrategy,
    winit::WinitSettings,
};
use bevy_motion_matching::{
    action::PlayerAction,
    bvh_manager::bvh_player::JointMap,
    motion::motion_player::{MotionPlayer, MotionPlayerSet, TrajectoryPosePair},
    motion::MotionData,
    scene_loader::MainScene,
    trajectory::Trajectory,
    transform2d::Transform2d,
    ui::play_mode::MotionMatchingResult,
    GameMode, MainSet, MotionMatchingAppPlugin,
};
use leafwing_input_manager::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
struct Scenario {
    id: String,
    fps: u32,
    settle: f32,
    duration: f32,
    events: Vec<InputEvent>,
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(default)]
struct InputEvent {
    t: f32,
    fwd: f32,
    right: f32,
    sprint: bool,
}

#[derive(Serialize)]
struct Frame {
    t: f32,
    fwd: f32,
    z: f32,
    right: f32,
    sprint: bool,
    root: [f32; 2],
    avatar_yaw: f32,
    pose_chunk: Option<usize>,
    pose_time: Option<f32>,
    sampled_time: Option<f32>,
    dominant_chunk: Option<usize>,
    trajectory: Vec<[f32; 2]>,
    candidates: Vec<(usize, usize, f32, f32)>,
    left_toe: Option<[f32; 3]>,
    right_toe: Option<[f32; 3]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rig: Option<BTreeMap<String, [f32; 7]>>,
}

#[derive(Resource, Default)]
struct Sampled { time: Option<f32>, dominant: Option<usize> }

// Record the clocks used for this skin, before the source advances/wraps them.
fn sample_pose(scene: Query<(&MotionPlayer,&TrajectoryPosePair),With<MainScene>>,mut sampled: ResMut<Sampled>) {
    if let Ok((player,poses))=scene.single() {
        let current=player.target_pair_index();
        sampled.time=poses[current].as_ref().map(|p| p.motion_pose().time);
        let dominant=usize::from(player.interp_factor()>=0.5);
        sampled.dominant=poses[dominant].as_ref().or(poses[current].as_ref()).map(|p| p.motion_pose().chunk_index);
    }
}

#[derive(Resource)]
struct Replay {
    scenario: Scenario,
    output: PathBuf,
    tick: u32,
    warmup: u32,
    picture: usize,
    screenshots: bool,
    record_rig: bool,
    picture_ticks: Option<Vec<i32>>,
    axis: Option<Vec2>,
    input: InputEvent,
    frames: Vec<Frame>,
}

impl Replay {
    fn time(&self) -> f32 {
        self.tick as f32 / self.scenario.fps as f32 - self.scenario.settle
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let scenario: Scenario =
        serde_json::from_slice(&fs::read(args.next().expect("scenario.json")).unwrap()).unwrap();
    let output = PathBuf::from(args.next().expect("capture directory"));
    let mut screenshots = true;
    let mut record_rig = false;
    let mut picture_ticks = None;
    while let Some(arg)=args.next() {
        match arg.as_str() {
            "--no-pictures" => screenshots = false,
            "--rig" => record_rig = true,
            "--ticks" => picture_ticks=Some(args.next().expect("comma-separated tick numbers").split(',')
                .map(|t| t.parse::<i32>().expect("integer screenshot tick")).collect()),
            _ => panic!("Unexpected argument {arg}"),
        }
    }
    fs::create_dir_all(&output).unwrap();
    let dt = Duration::from_secs_f64(1.0 / f64::from(scenario.fps));
    let mut app=App::new();
    app
        .add_plugins(MotionMatchingAppPlugin)
        .init_resource::<Sampled>()
        .insert_resource(WinitSettings::continuous())
        .insert_resource(TimeUpdateStrategy::ManualDuration(dt))
        .insert_resource(Replay {
            scenario,
            output,
            tick: 0,
            warmup: 0,
            picture: 0,
            screenshots,
            record_rig,
            picture_ticks,
            axis: None,
            input: InputEvent::default(),
            frames: Vec::new(),
        })
        .add_systems(Update, inject_input.before(MainSet::Action))
        .add_systems(Update, sample_pose.after(MotionPlayerSet::ApplyRootTransform).before(MotionPlayerSet::Interpolate))
        .add_systems(Last, capture);
    if !screenshots {
        app.add_systems(Startup, |mut windows: Query<&mut Window>| {
            for mut window in &mut windows { window.visible = false; }
        });
    }
    app.run();
}

fn inject_input(
    mut replay: ResMut<Replay>,
    mut action: ResMut<ActionState<PlayerAction>>,
    motion: MotionData,
    camera: Query<&Transform, With<Camera3d>>,
    mut scene: Query<(&JointMap, &mut Transform2d), With<MainScene>>,
    mode: Res<State<GameMode>>,
    mut next_mode: ResMut<NextState<GameMode>>,
) {
    let (Ok(camera), Ok((_, mut spawn))) = (camera.single(), scene.single_mut()) else {
        return;
    };
    if motion.get().is_none() {
        return;
    }
    let forward = camera.forward().xz().normalize();
    if *mode.get() != GameMode::Play {
        spawn.set_direction(forward);
        // The first trajectory query reads one interval of transform history.
        // Asset loading can otherwise enter Play with too few timestamps (NaN costs).
        replay.warmup += 1;
        if replay.warmup < replay.scenario.fps { return; }
        next_mode.set(GameMode::Play);
        return;
    }
    replay.axis.get_or_insert(forward);
    let t = replay.time();
    if let Some(input) = replay
        .scenario
        .events
        .iter()
        .rfind(|input| input.t <= t + 0.0001)
    {
        replay.input = *input;
    }
    action.set_axis_pair(
        &PlayerAction::Walk,
        Vec2::new(replay.input.right, replay.input.fwd),
    );
    if replay.input.sprint {
        action.press(&PlayerAction::Run);
    } else {
        action.release(&PlayerAction::Run);
    }
}

fn capture(
    mut replay: ResMut<Replay>,
    scene: Query<(&Transform2d, &JointMap, &MotionPlayer, &TrajectoryPosePair, &Trajectory), With<MainScene>>,
    bones: Query<&GlobalTransform>,
    matches: Res<MotionMatchingResult>,
    sampled: Res<Sampled>,
    mut commands: Commands,
    mut exit: MessageWriter<AppExit>,
) {
    let (Some(axis), Ok((transform, joints, player, poses, trajectory))) = (replay.axis, scene.single()) else {
        return;
    };
    let t = replay.time();
    replay.tick += 1;
    if t < -0.0001 {
        return;
    }
    if t >= replay.scenario.duration + 0.5 {
        let trace = serde_json::json!({ "client": "Voxell Bevy", "scenario": replay.scenario.id, "frames": replay.frames });
        fs::write(
            replay.output.join("trace.json"),
            serde_json::to_vec(&trace).unwrap(),
        )
        .unwrap();
        exit.write(AppExit::Success);
        return;
    }
    if t >= replay.scenario.duration {
        return;
    }
    let pose = poses[player.target_pair_index()]
        .as_ref()
        .map(|entry| entry.motion_pose());
    let toe = |name: &str| {
        joints
            .get(name)
            .and_then(|entity| bones.get(*entity).ok())
            .map(|bone| bone.translation().to_array())
    };
    let InputEvent {fwd,right,sprint,..} = replay.input;
    let rig = replay.record_rig.then(|| {
        joints.0.iter().filter_map(|(name,entity)| {
            if !name.starts_with("Model_") { return None; }
            let bone = bones.get(*entity).ok()?.compute_transform();
            let [x,y,z] = bone.translation.to_array();
            let [qx,qy,qz,qw] = bone.rotation.to_array();
            Some((name.clone(),[x,y,z,qx,qy,qz,qw]))
        }).collect()
    });
    replay.frames.push(Frame {
        t,
        fwd,
        right,
        sprint,
        root: transform.translation.to_array(),
        z: axis.dot(transform.translation),
        avatar_yaw: transform.angle.to_degrees(),
        pose_chunk: pose.map(|pose| pose.chunk_index),
        pose_time: pose.map(|pose| pose.time),
        sampled_time: sampled.time,
        dominant_chunk: sampled.dominant,
        trajectory: trajectory.iter().map(|p| p.translation.to_array()).collect(),
        candidates: matches.trajectories_poses.iter()
            .map(|(p, cost)| (p.chunk_index, p.chunk_offset, p.distance, *cost)).collect(),
        left_toe: toe("Model_LeftToeBase"),
        right_toe: toe("Model_RightToeBase"),
        rig,
    });

    const PICTURE_TIMES: [f32; 12] = [
        0.0, 0.8, 1.48, 1.58, 1.68, 1.8, 2.0, 2.4, 3.0, 3.2, 3.45, 4.2,
    ];
    let picture = replay.picture;
    // Keep the original overview shots as well as dense samples through the
    // actual input reversal. Use source ticks so the strip can match the video clock.
    let tick=(t*replay.scenario.fps as f32).round() as i32;
    let turn_tick=match replay.scenario.id.as_str() {
        "voxell-running-turns" => 180,
        "turn90-full-run-W" => 122, // the native matcher reselects a phase inside the same take
        _ => 90,
    };
    let dense=replay.picture_ticks.as_ref().map_or_else(
        || ((turn_tick-8)..=(turn_tick+48)).contains(&tick) && (tick-turn_tick)%4==0,
        |ticks|ticks.contains(&tick));
    let overview=replay.picture_ticks.is_none() && PICTURE_TIMES
        .get(picture)
        .is_some_and(|time| t + 0.0001 >= *time);
    if replay.screenshots && (dense || overview) {
        let mut screenshot=commands.spawn(Screenshot::primary_window());
        if dense { screenshot.observe(save_to_disk(replay.output.join(format!("tick{tick:03}.png")))); }
        if overview {
            screenshot.observe(save_to_disk(replay.output.join(format!("{picture:02}.png"))));
            replay.picture += 1;
        }
    }
}
