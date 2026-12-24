use super::*;

/// Verify both the packet received by current viewers and the metadata
/// available to a viewer joining after the transition.
async fn assert_state(bot: &FakeBot, after: usize, expected: &str) -> Value {
    settle_until(|| {
        data_messages(bot)
            .iter()
            .skip(after)
            .any(|(msg, _)| msg["type"] == "presentation:state" && msg["videoState"] == expected)
    })
    .await;
    let (mut packet, _) = data_messages(bot)
        .into_iter()
        .rev()
        .find(|(msg, _)| msg["type"] == "presentation:state")
        .unwrap();
    assert_eq!(packet["fileType"], "pptx");
    assert_eq!(packet["videoState"], expected);
    let mut metadata: Value = bot
        .sent
        .lock()
        .iter()
        .rev()
        .find_map(|item| match item {
            Sent::Metadata(raw) => Some(serde_json::from_str(raw).unwrap()),
            _ => None,
        })
        .unwrap();
    assert_eq!(metadata["role"], "presentation");
    assert_eq!(metadata["presentationId"], packet["id"]);
    let fields = metadata.as_object_mut().unwrap();
    fields.remove("role");
    fields.remove("presentationId");
    packet.as_object_mut().unwrap().remove("type");
    assert_eq!(metadata, packet);
    packet
}

async fn command(bot: &FakeBot, room: &FakeRoom, message: Value, expected: &str) -> Value {
    let after = data_messages(bot).len();
    room.data(PRESENTER, command_packet(message, "deck")).await;
    assert_state(bot, after, expected).await
}

#[tokio::test]
async fn embedded_pptx_clip_tracks_commands_completion_errors_and_navigation() {
    let launcher = FakeLauncher::new(json!({"presenters":[PRESENTER]}));
    let presenter = Presenter::new(launcher.clone(), target(), 1, None);
    presenter.set_room_service(TestRooms::offline());
    let deck = super::super::render::pptx_tests::deck();
    let info = presenter
        .create(deck, &GOOD, "Deck.pptx", None)
        .await
        .unwrap();
    let (bot, room) = launcher.last();
    let play = json!({"type":"presentation:video:play", "videoIndex":0});
    let state = command(&bot, &room, play.clone(), "playing").await;
    assert_eq!(state["slideVideos"][0]["source"], "stream");
    assert_eq!(state["playingVideoIndex"], 0);
    let reply = command(
        &bot,
        &room,
        json!({"type":"presentation:video:play", "videoIndex":1}),
        "playing",
    )
    .await;
    assert_eq!(reply["playingVideoIndex"], 0);
    assert!(
        data_messages(&bot)
            .iter()
            .any(|(msg, _)| msg["videoState"] == "loading")
    );
    let paused = command(
        &bot,
        &room,
        json!({"type":"presentation:video:pause"}),
        "paused",
    )
    .await;
    assert_eq!(paused["playingVideoIndex"], 0);
    command(&bot, &room, play.clone(), "playing").await;

    // FakeBot acknowledges clip 1. A late result for another clip must not
    // finish it. A get-state reply synchronizes with the room event loop.
    let before = data_messages(&bot).len();
    room.state.send_modify(|s| s.media_ended = Some((2, false)));
    command(
        &bot,
        &room,
        json!({"type":"presentation:get-state"}),
        "playing",
    )
    .await;
    assert_eq!(data_messages(&bot).len(), before + 1);

    let before = data_messages(&bot).len();
    room.state.send_modify(|s| s.media_ended = Some((1, true)));
    let ended = assert_state(&bot, before, "idle").await;
    assert!(ended["playingVideoIndex"].is_null());
    assert_eq!(ended["currentSlide"], 0);

    command(&bot, &room, play.clone(), "playing").await;
    let before = data_messages(&bot).len();
    room.state.send_modify(|s| s.media_ended = Some((2, false)));
    let failed = assert_state(&bot, before, "error").await;
    assert_eq!(failed["videoErrorCode"], "video-playback-failed");
    assert!(failed["playingVideoIndex"].is_null());
    let messages = data_messages(&bot);
    let failure = &messages[before..];
    assert_eq!(failure.len(), 2);
    assert_eq!(failure[1].0["type"], "presentation:state");
    let error = &failure[0].0;
    assert_eq!(error["type"], "presentation:error");
    assert_eq!(error["videoIndex"], 0);
    assert_eq!(error["code"], failed["videoErrorCode"]);

    command(&bot, &room, play, "playing").await;
    let next = command(
        &bot,
        &room,
        json!({"type":"presentation:navigate","action":"next"}),
        "idle",
    )
    .await;
    assert_eq!(next["currentSlide"], 1);
    assert!(next["playingVideoIndex"].is_null());
    assert!(next.get("videoErrorCode").is_none());
    assert_eq!(next["slideVideos"][0]["source"], "client");
    presenter.stop(&info.id).await;
}

#[tokio::test]
async fn stop_and_navigation_cancel_an_unacknowledged_upload() {
    let launcher = FakeLauncher::new(json!({"presenters":[PRESENTER]}));
    let presenter = Presenter::new(launcher.clone(), target(), 1, None);
    presenter.set_room_service(TestRooms::offline());
    let info = presenter
        .create(
            super::super::render::pptx_tests::deck(),
            &GOOD,
            "Deck.pptx",
            None,
        )
        .await
        .unwrap();
    let (bot, room) = launcher.last();
    let play = json!({"type":"presentation:video:play", "videoIndex":0});
    let select_other = json!({"type":"presentation:video:play", "videoIndex":1});
    for (id, cancel) in [
        (1, json!({"type":"presentation:video:stop"})),
        (2, json!({"type":"presentation:navigate","action":"next"})),
    ] {
        let gate = Arc::new(tokio::sync::Notify::new());
        *bot.clip_gate.lock() = Some(gate.clone());
        command(&bot, &room, play.clone(), "loading").await;
        settle_until(|| bot.clip_id.load(Ordering::SeqCst) == id).await;
        let state = command(&bot, &room, select_other.clone(), "loading").await;
        assert_eq!(state["playingVideoIndex"], 0);
        let idle = command(&bot, &room, cancel, "idle").await;
        assert_eq!(idle["currentSlide"], id - 1);
        assert_eq!(
            bot.clip_controls.lock().pop(),
            Some(super::super::bot::ClipControl::Stop)
        );
        gate.notify_one();
        room.state
            .send_modify(|s| s.media_ended = Some((id, false)));
        let before = data_messages(&bot).len();
        command(
            &bot,
            &room,
            json!({"type":"presentation:get-state"}),
            "idle",
        )
        .await;
        assert_eq!(data_messages(&bot).len(), before + 1);
    }
    presenter.stop(&info.id).await;
}
