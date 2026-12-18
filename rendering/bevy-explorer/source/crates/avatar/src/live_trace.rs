//! Measurement build only, not for merge: every frame, where this client draws its own player and
//! each remote player, on the real clock and the wall clock, for a live run between two clients on
//! one machine (`/live_trace start|drain|stop`). `drain` returns the lines recorded since the last
//! drain, JSON Lines: `{"t": real s, "w": wall ms, "dt": frame s, "p": [x,y,z], "r": {wallet: [x,y,z]}}`.
use bevy::prelude::*;
use bevy_console::ConsoleCommand;
use comms::global_crdt::ForeignPlayer;
use common::structs::PrimaryUser;
use console::DoAddConsoleCommand;

#[derive(Resource, Default)]
struct LiveTrace {
    on: bool,
    lines: Vec<String>,
}

#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/live_trace")]
struct LiveTraceCommand {
    /// start, drain or stop
    action: String,
}

pub(crate) fn build(app: &mut App) {
    app.init_resource::<LiveTrace>()
        .add_console_command::<LiveTraceCommand, _>(live_trace_command)
        .add_systems(Last, record);
}

fn live_trace_command(mut input: ConsoleCommand<LiveTraceCommand>, mut trace: ResMut<LiveTrace>) {
    let Some(Ok(command)) = input.take() else {
        return;
    };
    match command.action.as_str() {
        "start" => {
            trace.on = true;
            trace.lines.clear();
            input.reply_ok("started");
        }
        "stop" => {
            trace.on = false;
            input.reply_ok("stopped");
        }
        "drain" => {
            let lines = std::mem::take(&mut trace.lines);
            input.reply_ok(lines.join("\n"));
        }
        other => input.reply_ok(format!("unknown action {other}")),
    }
}

fn record(
    mut trace: ResMut<LiveTrace>,
    real: Res<Time<Real>>,
    player: Query<&GlobalTransform, With<PrimaryUser>>,
    remotes: Query<(&ForeignPlayer, &GlobalTransform)>,
) {
    if !trace.on {
        return;
    }
    let wall = web_time::SystemTime::now()
        .duration_since(web_time::UNIX_EPOCH)
        .map_or(0.0, |d| d.as_secs_f64() * 1000.0);
    let v = |p: Vec3| format!("[{:.4},{:.4},{:.4}]", p.x, p.y, p.z);
    let own = player
        .iter()
        .next()
        .map_or("null".to_owned(), |t| v(t.translation()));
    let others: Vec<String> = remotes
        .iter()
        .map(|(f, t)| format!("\"{:#x}\":{}", f.address, v(t.translation())))
        .collect();
    let line = format!(
        "{{\"t\":{:.6},\"w\":{:.3},\"dt\":{:.6},\"p\":{},\"r\":{{{}}}}}",
        real.elapsed_secs_f64(),
        wall,
        real.delta_secs_f64(),
        own,
        others.join(",")
    );
    trace.lines.push(line);
}
