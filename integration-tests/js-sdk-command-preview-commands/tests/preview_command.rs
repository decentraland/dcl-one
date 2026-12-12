mod utils;

use std::{
    path::Path,
    time::{Duration, Instant},
};

use dcl_component::proto_components::sdk::development::{
    UpdateModelType, ws_scene_message::Message as PreviewMessage,
};

use crate::utils::*;

#[cfg(not(unix))]
compile_error!("This test uses unix specific tools");

/// Debounce time of the of sdk-commands.
///
/// # Note
/// Keep in sync with the time in the sdk-commands
const DEBOUNCE_DURATION: u64 = 800;

enum FileModifications {
    Create(&'static str),
    Update(&'static str),
    Remove(&'static str),
}

/// Adding a txt file should send UpdateScene
#[tokio::test]
async fn adding_new_txt_file() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;

        if !matches!(first_message, PreviewMessage::UpdateScene(_)) {
            return Err(anyhow::Error::msg(format!(
                "First message mismatched. Got {:?}",
                first_message
            )));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &[],
            &[FileModifications::Create("assets/a.txt")],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// Adding a png file should send UpdateScene
#[tokio::test]
async fn adding_new_png_file() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;

        if !matches!(first_message, PreviewMessage::UpdateScene(_)) {
            return Err(anyhow::Error::msg(format!(
                "First message mismatched. Got {:?}",
                first_message
            )));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &[],
            &[FileModifications::Create("assets/a.png")],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// Adding a glb file should send UpdateModel with type UmtChange
#[tokio::test]
async fn adding_new_glb_file() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;
        let PreviewMessage::UpdateModel(update_model) = first_message else {
            return Err(anyhow::Error::msg("First message was not a `UpdateModel`."));
        };

        if update_model.r#type() != UpdateModelType::UmtChange {
            return Err(anyhow::Error::msg(
                "First update model was not of type Change.",
            ));
        }
        if update_model.src != "assets/a.glb" {
            return Err(anyhow::Error::msg(
                "Wrong src on first update model message.",
            ));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &[],
            &[FileModifications::Create("assets/a.glb")],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// Adding a txt file should send UpdateScene
#[tokio::test]
async fn updating_txt_file() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;

        if !matches!(first_message, PreviewMessage::UpdateScene(_)) {
            return Err(anyhow::Error::msg(format!(
                "First message mismatched. Got {:?}",
                first_message
            )));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &["assets/a.txt"],
            &[FileModifications::Update("assets/a.txt")],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// Adding a png file should send UpdateScene
#[tokio::test]
async fn updating_png_file() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;

        if !matches!(first_message, PreviewMessage::UpdateScene(_)) {
            return Err(anyhow::Error::msg(format!(
                "First message mismatched. Got {:?}",
                first_message
            )));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &["assets/a.png"],
            &[FileModifications::Update("assets/a.png")],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// Adding a glb file should send UpdateModel with type UmtChange
#[tokio::test]
async fn updating_glb_file() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;
        let PreviewMessage::UpdateModel(update_model) = first_message else {
            return Err(anyhow::Error::msg("First message was not a `UpdateModel`."));
        };

        if update_model.r#type() != UpdateModelType::UmtChange {
            return Err(anyhow::Error::msg(
                "First update model was not of type Change.",
            ));
        }
        if update_model.src != "assets/a.glb" {
            return Err(anyhow::Error::msg(
                "Wrong src on first update model message.",
            ));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &["assets/a.glb"],
            &[FileModifications::Update("assets/a.glb")],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// Removing a txt file should send UpdateScene
#[tokio::test]
async fn removing_txt_file() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;

        if !matches!(first_message, PreviewMessage::UpdateScene(_)) {
            return Err(anyhow::Error::msg(format!(
                "First message mismatched. Got {:?}",
                first_message
            )));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &["assets/a.txt"],
            &[FileModifications::Remove("assets/a.txt")],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// Removing a png file should send UpdateScene
#[tokio::test]
async fn removing_png_file() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;

        if !matches!(first_message, PreviewMessage::UpdateScene(_)) {
            return Err(anyhow::Error::msg(format!(
                "First message mismatched. Got {:?}",
                first_message
            )));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &["assets/a.png"],
            &[FileModifications::Remove("assets/a.png")],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// Adding a glb file should send UpdateModel with type UmtRemove
#[tokio::test]
async fn removing_glb_file() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;
        let PreviewMessage::UpdateModel(update_model) = first_message else {
            return Err(anyhow::Error::msg("First message was not a `UpdateModel`."));
        };

        if update_model.r#type() != UpdateModelType::UmtRemove {
            return Err(anyhow::Error::msg(
                "First update model was not of type Remove.",
            ));
        }
        if update_model.src != "assets/a.glb" {
            return Err(anyhow::Error::msg(
                "Wrong src on first update model message.",
            ));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &["assets/a.glb"],
            &[FileModifications::Remove("assets/a.glb")],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// Removing multiple txt files should return a single UpdateScene
#[tokio::test]
async fn removing_multiple_txt() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;

        if !matches!(first_message, PreviewMessage::UpdateScene(_)) {
            return Err(anyhow::Error::msg(format!(
                "First message mismatched. Got {:?}",
                first_message
            )));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &["assets/a.txt", "assets/b.txt", "assets/c.txt"],
            &[
                FileModifications::Remove("assets/a.txt"),
                FileModifications::Remove("assets/b.txt"),
                FileModifications::Remove("assets/c.txt")
            ],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// Removing multiple files of varied extensions (glb not included)
/// should return a single UpdateScene
#[tokio::test]
async fn removing_multiple_files_no_glb() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;

        if !matches!(first_message, PreviewMessage::UpdateScene(_)) {
            return Err(anyhow::Error::msg(format!(
                "First message mismatched. Got {:?}",
                first_message
            )));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &["assets/a.txt", "assets/b.png", "assets/c.wav"],
            &[
                FileModifications::Remove("assets/a.txt"),
                FileModifications::Remove("assets/b.png"),
                FileModifications::Remove("assets/c.wav")
            ],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// Removing multiple files of varied extensions (glb included)
/// should return a UpdateModel
#[tokio::test]
async fn removing_multiple_files_with_glb() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;
        let PreviewMessage::UpdateModel(first_update_model) = first_message else {
            return Err(anyhow::Error::msg("First message was not a `UpdateModel`."));
        };

        if first_update_model.r#type() != UpdateModelType::UmtRemove {
            return Err(anyhow::Error::msg(
                "First update model was not of type Remove.",
            ));
        }
        if first_update_model.src != "assets/d.glb" {
            return Err(anyhow::Error::msg(
                "Wrong src on first update model message.",
            ));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &["assets/a.txt", "assets/b.png", "assets/c.wav", "assets/d.glb"],
            &[
                FileModifications::Remove("assets/a.txt"),
                FileModifications::Remove("assets/b.png"),
                FileModifications::Remove("assets/c.wav"),
                FileModifications::Remove("assets/d.glb")
            ],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// [Variant A] Removing multiple files of varied extensions (glb included)
/// should return a UpdateModel followed by a UpdateScene
#[tokio::test]
async fn removing_multiple_files_with_glb_variant_a() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;
        let PreviewMessage::UpdateModel(first_update_model) = first_message else {
            return Err(anyhow::Error::msg("First message was not a `UpdateModel`."));
        };
        let Some(second_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let second_message = second_message?;

        if first_update_model.r#type() != UpdateModelType::UmtRemove {
            return Err(anyhow::Error::msg(
                "First update model was not of type Remove.",
            ));
        }
        if first_update_model.src != "assets/d.glb" {
            return Err(anyhow::Error::msg(
                "Wrong src on first update model message.",
            ));
        }
        if !matches!(second_message, PreviewMessage::UpdateScene(_)) {
            return Err(anyhow::Error::msg(format!(
                "Second message mismatched. Got {:?}",
                second_message
            )));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &["assets/a.txt", "assets/b.png", "assets/c.wav", "assets/d.glb"],
            &[
                FileModifications::Remove("assets/d.glb"),
                FileModifications::Remove("assets/c.wav"),
                FileModifications::Remove("assets/b.png"),
                FileModifications::Remove("assets/a.txt")
            ],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// [Variant B] Removing multiple files of varied extensions (glb included)
/// should return a UpdateModel
#[tokio::test]
async fn removing_multiple_files_with_glb_variant_b() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;
        let PreviewMessage::UpdateModel(first_update_model) = first_message else {
            return Err(anyhow::Error::msg("First message was not a `UpdateModel`."));
        };

        if first_update_model.r#type() != UpdateModelType::UmtRemove {
            return Err(anyhow::Error::msg(
                "First update model was not of type Remove.",
            ));
        }
        if first_update_model.src != "assets/d.glb" {
            return Err(anyhow::Error::msg(
                "Wrong src on first update model message.",
            ));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &["assets/d.glb", "assets/c.wav", "assets/b.png", "assets/a.txt"],
            &[
                FileModifications::Remove("assets/a.txt"),
                FileModifications::Remove("assets/b.png"),
                FileModifications::Remove("assets/c.wav"),
                FileModifications::Remove("assets/d.glb")
            ],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// [Variant C] Removing multiple files of varied extensions (glb included)
/// should return a UpdateModel
#[tokio::test]
async fn removing_multiple_files_with_glb_variant_c() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;
        let PreviewMessage::UpdateModel(first_update_model) = first_message else {
            return Err(anyhow::Error::msg("First message was not a `UpdateModel`."));
        };
        let Some(second_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let second_message = second_message?;

        if first_update_model.r#type() != UpdateModelType::UmtRemove {
            return Err(anyhow::Error::msg(
                "First update model was not of type Remove.",
            ));
        }
        if first_update_model.src != "assets/d.glb" {
            return Err(anyhow::Error::msg(
                "Wrong src on first update model message.",
            ));
        }
        if !matches!(second_message, PreviewMessage::UpdateScene(_)) {
            return Err(anyhow::Error::msg(format!(
                "Second message mismatched. Got {:?}",
                second_message
            )));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &["assets/d.glb", "assets/c.wav", "assets/b.png", "assets/a.txt"],
            &[
                FileModifications::Remove("assets/d.glb"),
                FileModifications::Remove("assets/c.wav"),
                FileModifications::Remove("assets/b.png"),
                FileModifications::Remove("assets/a.txt")
            ],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// [Variant D] Removing multiple files of varied extensions (glb included)
/// should return a UpdateModel followed by a UpdateScene
#[tokio::test]
async fn removing_multiple_files_with_glb_variant_d() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;
        let PreviewMessage::UpdateModel(first_update_model) = first_message else {
            return Err(anyhow::Error::msg("First message was not a `UpdateModel`."));
        };
        let Some(second_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let second_message = second_message?;

        if first_update_model.r#type() != UpdateModelType::UmtRemove {
            return Err(anyhow::Error::msg(
                "First update model was not of type Remove.",
            ));
        }
        if first_update_model.src != "assets/a.glb" {
            return Err(anyhow::Error::msg(
                "Wrong src on first update model message.",
            ));
        }
        if !matches!(second_message, PreviewMessage::UpdateScene(_)) {
            return Err(anyhow::Error::msg(format!(
                "Second message mismatched. Got {:?}",
                second_message
            )));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &["assets/a.glb", "assets/b.wav", "assets/c.png", "assets/d.txt"],
            &[
                FileModifications::Remove("assets/a.glb"),
                FileModifications::Remove("assets/b.wav"),
                FileModifications::Remove("assets/c.png"),
                FileModifications::Remove("assets/d.txt")
            ],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// [Variant E] Removing multiple files of varied extensions (glb included)
/// should return a UpdateModel followed by a UpdateScene
#[tokio::test]
async fn removing_multiple_files_with_glb_variant_e() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;
        let PreviewMessage::UpdateModel(first_update_model) = first_message else {
            return Err(anyhow::Error::msg("First message was not a `UpdateModel`."));
        };
        let Some(second_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let second_message = second_message?;

        if first_update_model.r#type() != UpdateModelType::UmtRemove {
            return Err(anyhow::Error::msg(
                "First update model was not of type Remove.",
            ));
        }
        if first_update_model.src != "assets/a.glb" {
            return Err(anyhow::Error::msg(
                "Wrong src on first update model message.",
            ));
        }
        if !matches!(second_message, PreviewMessage::UpdateScene(_)) {
            return Err(anyhow::Error::msg(format!(
                "Second message mismatched. Got {:?}",
                second_message
            )));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &["assets/a.glb", "assets/b.wav", "assets/c.png", "assets/d.txt"],
            &[
                FileModifications::Remove("assets/d.txt"),
                FileModifications::Remove("assets/c.png"),
                FileModifications::Remove("assets/b.wav"),
                FileModifications::Remove("assets/a.glb")
            ],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// [Variant F] Removing multiple files of varied extensions (glb included)
/// should return a UpdateModel followed by a UpdateScene
#[tokio::test]
async fn removing_multiple_files_with_glb_variant_f() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;
        let PreviewMessage::UpdateModel(first_update_model) = first_message else {
            return Err(anyhow::Error::msg("First message was not a `UpdateModel`."));
        };
        let Some(second_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let second_message = second_message?;

        if first_update_model.r#type() != UpdateModelType::UmtRemove {
            return Err(anyhow::Error::msg(
                "First update model was not of type Remove.",
            ));
        }
        if first_update_model.src != "assets/a.glb" {
            return Err(anyhow::Error::msg(
                "Wrong src on first update model message.",
            ));
        }
        if !matches!(second_message, PreviewMessage::UpdateScene(_)) {
            return Err(anyhow::Error::msg(format!(
                "Second message mismatched. Got {:?}",
                second_message
            )));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &["assets/d.txt", "assets/c.png", "assets/b.wav", "assets/a.glb"],
            &[
                FileModifications::Remove("assets/a.glb"),
                FileModifications::Remove("assets/b.wav"),
                FileModifications::Remove("assets/c.png"),
                FileModifications::Remove("assets/d.txt")
            ],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

/// [Variant G] Removing multiple files of varied extensions (glb included)
/// should return a UpdateModel followed by a UpdateScene
#[tokio::test]
async fn removing_multiple_files_with_glb_variant_g() {
    async fn matcher(test_websocket: &mut TestWebsocket) -> Result<(), anyhow::Error> {
        let Some(first_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let first_message = first_message?;
        let PreviewMessage::UpdateModel(first_update_model) = first_message else {
            return Err(anyhow::Error::msg("First message was not a `UpdateModel`."));
        };
        let Some(second_message) = test_websocket.next_message().await else {
            return Err(anyhow::Error::msg("No websocket messages."));
        };
        let second_message = second_message?;

        if first_update_model.r#type() != UpdateModelType::UmtRemove {
            return Err(anyhow::Error::msg(
                "First update model was not of type Remove.",
            ));
        }
        if first_update_model.src != "assets/a.glb" {
            return Err(anyhow::Error::msg(
                "Wrong src on first update model message.",
            ));
        }
        if !matches!(second_message, PreviewMessage::UpdateScene(_)) {
            return Err(anyhow::Error::msg(format!(
                "Second message mismatched. Got {:?}",
                second_message
            )));
        }
        if !websocket_is_empty(test_websocket).await {
            return Err(anyhow::Error::msg(
                "Websocket was not empty at the end of the test",
            ));
        }

        Ok(())
    }

    tokio::select! {
        _ = runner(
            &["assets/d.txt", "assets/c.png", "assets/b.wav", "assets/a.glb"],
            &[
                FileModifications::Remove("assets/d.txt"),
                FileModifications::Remove("assets/c.png"),
                FileModifications::Remove("assets/b.wav"),
                FileModifications::Remove("assets/a.glb")
            ],
            matcher
        ) => {},
        _ = tokio::time::sleep(Duration::from_secs(30)) => {
            panic!("Test timeout")
        }
    };
}

async fn runner<F>(
    initial_files: &[&'static str],
    file_modifications: &[FileModifications],
    mut matcher: F,
) where
    F: for<'a> AsyncFnMut(&'a mut TestWebsocket) -> Result<(), anyhow::Error>,
{
    init_logger();

    let Ok(test_folder) =
        TestFolder::new(Path::new("test_scene")).inspect_err(|err| log::error!("{err}"))
    else {
        panic!("Failed to create test folder.");
    };
    log::debug!("Created test folder at {test_folder}");

    for initial_file in initial_files {
        if test_folder.touch_file(Path::new(initial_file)).is_err() {
            drop(test_folder);
            panic!("Failed to create initial files in test folder");
        }
    }

    let Ok(test_server) = TestServer::new(&test_folder)
        .await
        .inspect_err(|err| log::error!("{err}"))
    else {
        drop(test_folder);
        panic!("Failed to start test server.");
    };
    log::debug!("Created test server at port {}", test_server.port());

    let Ok(mut test_websocket) = TestWebsocket::new(test_server.port())
        .await
        .inspect_err(|err| log::error!("{err}"))
    else {
        test_server.kill().await;
        drop(test_folder);
        panic!("Failed to connect websocket.");
    };

    let start = Instant::now();
    for file_modification in file_modifications {
        match file_modification {
            FileModifications::Create(path) => {
                if let Err(err) = test_folder.touch_file(Path::new(path)) {
                    log::error!("{err}");
                    drop(test_websocket);
                    test_server.kill().await;
                    drop(test_folder);
                    panic!("Failed to create new file in test folder");
                }
            }
            FileModifications::Update(path) => {
                if let Err(err) = test_folder.update_file(Path::new(path)) {
                    log::error!("{err}");
                    drop(test_websocket);
                    test_server.kill().await;
                    drop(test_folder);
                    panic!("Failed to update file in test folder");
                }
            }
            FileModifications::Remove(path) => {
                if let Err(err) = test_folder.remove_file(Path::new(path)) {
                    log::error!("{err}");
                    drop(test_websocket);
                    test_server.kill().await;
                    drop(test_folder);
                    panic!("Failed to remove file from test folder");
                }
            }
        }
    }
    log::debug!(
        "Modifications took {}ms",
        (Instant::now() - start).as_millis()
    );

    tokio::time::sleep(Duration::from_millis(DEBOUNCE_DURATION)).await;

    let matches = (matcher)(&mut test_websocket).await;

    drop(test_websocket);
    test_server.kill().await;
    drop(test_folder);

    if let Err(err) = matches {
        log::error!("{err}");
        panic!("Preview messages did not match");
    }
}

async fn websocket_is_empty(test_websocket: &mut TestWebsocket) -> bool {
    tokio::select! {
        _ = test_websocket.next_message() => {
            log::error!("Websocket had extra messages.");
            false
        }
        _ = tokio::time::sleep(Duration::from_secs(5)) => {
            true
        }
    }
}
