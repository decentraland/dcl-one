//! `dcl-scene-cli host` -- run the scene's authoritative-server isolate
//! (docs/multiplayer-server-design.md, M1): a node process running the built
//! scene with `isServer() == true`, joined to an ALREADY RUNNING preview's
//! mini-comms room of the scene ([`scene_room`]) through the JSON host door.
//! Auto-hosting from `start` when scene.json carries
//! `authoritativeMultiplayer` is the M4 integration.

use crate::scene::Project;
use crate::ux::{TrySteps, UserError};
use anyhow::{Context, Result};
use std::path::{Path, PathBuf};
use tokio::io::{AsyncBufReadExt, BufReader};

const HOST_TEMPLATE: &str = include_str!("templates/host-runtime.mjs");
const HOST_STORAGE_TEMPLATE: &str = include_str!("templates/host-storage.mjs");

pub struct HostOptions {
    pub dir: PathBuf,
    pub preview: String,
    /// The room to join, when it is not the scene's own ([`scene_room`]).
    pub room: Option<String>,
}

/// The mini-comms room of a scene: the one the preview's `/get-scene-adapter`
/// names to a client standing in the scene, so the scene's server sits there
/// to meet it. An explorer takes and sends a scene's messages on its scene
/// room alone.
pub fn scene_room(scene_id: &str) -> String {
    format!("scene-{scene_id}")
}

/// A running server isolate. Dropping it closes the stdin lifeline the harness
/// exits on, which covers the hard exit(0) paths that skip kill_on_drop.
pub struct Isolate {
    pub child: tokio::process::Child,
    _stdin: Option<tokio::process::ChildStdin>,
}

/// Where an isolate gets the preview's token.
pub enum TokenSource<'a> {
    /// The token itself: the preview started the isolate and ends with it.
    Value(&'a str),
    /// The file the preview leaves it in ([`crate::preview_token`]). The
    /// isolate reads it when it needs it and again when a write is refused,
    /// so it follows a preview that starts later or restarts.
    File(&'a Path),
}

/// Spawns the built scene's server isolate; the harness reconnects until the
/// door answers, so the preview may still be binding when this returns.
/// `token` is the preview's capability token, which its storage routes ask
/// of every caller; without one the isolate's storage requests are refused.
pub fn spawn_isolate(
    root: &Path,
    preview: &str,
    room: &str,
    token: Option<TokenSource<'_>>,
) -> Result<Isolate> {
    let node = crate::build::require_node(
        "the authoritative-server isolate",
        "the host runs the scene under node",
    )?;
    crate::scene::write_driver(root, "host-storage.mjs", HOST_STORAGE_TEMPLATE)?;
    let harness = crate::scene::write_driver(root, "host-runtime.mjs", HOST_TEMPLATE)?;
    let mut command = tokio::process::Command::new(&node);
    command
        .env_remove(crate::preview_token::TOKEN_ENV)
        .env_remove(crate::preview_token::TOKEN_FILE_ENV);
    match token {
        Some(TokenSource::Value(token)) => command.env(crate::preview_token::TOKEN_ENV, token),
        Some(TokenSource::File(file)) => command.env(crate::preview_token::TOKEN_FILE_ENV, file),
        None => &mut command,
    };
    let mut child = command
        .arg(&harness)
        .arg(root)
        .arg(door_url(preview, room))
        .current_dir(root)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("spawning {}", node.display()))?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().context("opening host isolate output")?;
    tokio::spawn(forward_output(stdout));
    Ok(Isolate {
        child,
        _stdin: stdin,
    })
}

/// The host is a Node child, but its lifecycle events belong to the SDK's
/// watch session.  Route its marked output through the same clock and gutter
/// as rebuilds so a multiplayer preview reads as one transcript.
async fn forward_output(stdout: tokio::process::ChildStdout) {
    let mut lines = BufReader::new(stdout).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        if let Some(message) = line.strip_prefix("DCL_ONE_MULTIPLAYER:status:") {
            crate::ux::note_clocked(format!("◉ multiplayer: {message}"));
        } else if let Some(message) = line.strip_prefix("DCL_ONE_MULTIPLAYER:detail:") {
            crate::ux::note_arrow(message);
        } else {
            crate::ux::say(&line);
        }
    }
}

fn door_url(preview: &str, room: &str) -> String {
    let base = preview.trim_end_matches('/');
    let ws = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        format!("ws://{base}")
    };
    format!("{ws}/mini-comms/{room}/host")
}

pub async fn host(opts: &HostOptions) -> Result<()> {
    let project = Project::load(&opts.dir)?;
    let main = project
        .scene_json
        .get("main")
        .and_then(|m| m.as_str())
        .unwrap_or("bin/index.js");
    if !project.root.join(main).is_file() {
        return Err(UserError::new(
            format!("the scene is not built ({main} is missing)"),
            TrySteps::one("dcl-scene-cli build"),
        )
        .into());
    }
    if project
        .scene_json
        .get("authoritativeMultiplayer")
        .and_then(|v| v.as_bool())
        != Some(true)
    {
        crate::ux::note(
            "scene.json has no \"authoritativeMultiplayer\": true -- hosting anyway, but \
             clients will not look for a server",
        );
    }
    let room = opts.room.clone().unwrap_or_else(|| {
        scene_room(&crate::scene::scene_entity_id(
            &project.root,
            &crate::scene::machine_id(),
        ))
    });
    let url = door_url(&opts.preview, &room);
    crate::ux::note_arrow(format!("hosting {main} against {url}"));
    crate::ux::note(format!(
        "storage: served by the preview at {} from its .dcl-one/{}",
        opts.preview.trim_end_matches('/'),
        crate::storage::DB_FILE
    ));
    let token_file = crate::preview_token::file_for_base(&project.root, &opts.preview);
    if crate::preview_token::for_base(&project.root, &opts.preview).is_none() {
        crate::ux::note(match token_file {
            Some(_) => format!(
                "no token of a preview at {} in this project's .dcl-one yet: storage reads and writes \
                 are refused until dcl-scene-cli start runs for this folder on that port",
                opts.preview.trim_end_matches('/')
            ),
            None => format!(
                "the preview at {} is not on this machine, so its token is not read: storage \
                 reads and writes will be refused",
                opts.preview.trim_end_matches('/')
            ),
        });
    }
    let mut isolate = spawn_isolate(
        &project.root,
        &opts.preview,
        &room,
        token_file.as_deref().map(TokenSource::File),
    )?;
    let status = isolate
        .child
        .wait()
        .await
        .context("waiting on the host isolate")?;
    if !status.success() {
        return Err(UserError::new(
            format!("the host isolate exited with {status}"),
            TrySteps::one("read the [multiplayer] lines above")
                .and("is the preview running? dcl-scene-cli start serves the room door"),
        )
        .into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_scenes_room_is_the_one_a_client_is_sent_to() {
        assert_eq!(scene_room("b64-QUJD"), "scene-b64-QUJD");
        assert_eq!(
            door_url("http://127.0.0.1:8000", &scene_room("b64-QUJD")),
            "ws://127.0.0.1:8000/mini-comms/scene-b64-QUJD/host"
        );
    }

    #[test]
    fn door_url_swaps_scheme_and_appends_the_host_path() {
        assert_eq!(
            door_url("http://127.0.0.1:8001", "room-1"),
            "ws://127.0.0.1:8001/mini-comms/room-1/host"
        );
        assert_eq!(
            door_url("https://tunnel.example/t/abc/", "room-1"),
            "wss://tunnel.example/t/abc/mini-comms/room-1/host"
        );
        assert_eq!(
            door_url("127.0.0.1:8000", "r"),
            "ws://127.0.0.1:8000/mini-comms/r/host"
        );
    }
}
