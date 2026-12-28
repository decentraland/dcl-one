//! Opt-in local capacity exercise. From services/catalyst, set CAST_BOT_BIN
//! and LIVEKIT_SERVER_BIN to the same executables as the Cast workflow. Run
//! `CAST_LOAD_TEST=1 cargo test --locked -p catalyst-comms --lib cast_presenter::tests::load:: -- --ignored --nocapture --test-threads=1`.
//! Use a release build and repeat on the same hardware for comparisons.
//!
//! Each room has a real publisher and a second cast-bot as the controller.
//! Measure from sending a navigate packet to receiving its matching state
//! broadcast after the renderer pushed the frame. This includes both data
//! channel hops. Presenter authority is a fixture. This does not measure
//! SQL, viewer decode time or video frame loss.

use super::super::bot::{ProcessLauncher, Rooms};
use super::*;
use std::collections::HashMap;

const CONTROLLER: &str = "0x0000000000000000000000000000000000000042";
const LIMIT: usize = 5;
const ROUNDS: usize = 10;

struct Authority {
    service: Arc<TestRooms>,
    rooms: Mutex<HashMap<String, String>>,
}

#[async_trait::async_trait]
impl Rooms for Authority {
    fn room_service(&self) -> RoomServiceClient<'_> {
        self.service.room_service()
    }

    async fn holds_credential(&self, room: &str, identity: &str) -> anyhow::Result<bool> {
        self.service.holds_credential(room, identity).await
    }

    async fn has_link_viewers(&self, identity: &str) -> anyhow::Result<bool> {
        self.service.has_link_viewers(identity).await
    }

    async fn is_presenter(&self, room: &str, sid: &str, identity: &str) -> anyhow::Result<bool> {
        Ok(identity == CONTROLLER
            && self
                .rooms
                .lock()
                .get(room)
                .is_some_and(|expected| expected == sid))
    }
}

struct Controller {
    connection: Connected,
    bot: String,
    session: String,
}

impl Controller {
    /// The scene ID distinguishes a late packet from this round's answer.
    async fn state(&mut self, scene: &str, slide: usize) {
        while let Some(data) = self.connection.data.recv().await {
            if data.identity != self.bot {
                continue;
            }
            if let Some(incoming) = decode_packet(&data.payload)
                && incoming.scene_id.as_deref() == Some(scene)
                && incoming.message["type"] == "presentation:state"
                && incoming.message["id"] == self.session
            {
                assert_eq!(
                    incoming.message["currentSlide"], slide,
                    "slide change dropped"
                );
                return;
            }
        }
        panic!("Cast control participant disconnected");
    }

    /// Let metadata propagation and data-channel setup finish before timing.
    async fn warm_up(&mut self) {
        let packet = command_packet(json!({"type":"presentation:get-state"}), "warmup");
        for _ in 0..10 {
            self.connection
                .link
                .publish_data(packet.clone())
                .await
                .unwrap();
            if tokio::time::timeout(Duration::from_secs(1), self.state("warmup", 0))
                .await
                .is_ok()
            {
                return;
            }
        }
        panic!("Cast controller received no warm-up reply");
    }

    async fn change(&mut self, stage: usize, round: usize) -> Duration {
        let scene = format!("load-{stage}-{round}");
        let slide = (round + 1) % 2;
        let command = json!({"type":"presentation:navigate", "action":"goto", "slideIndex":slide});
        let packet = command_packet(command, &scene);
        let start = std::time::Instant::now();
        self.connection.link.publish_data(packet).await.unwrap();
        tokio::time::timeout(Duration::from_secs(60), self.state(&scene, slide))
            .await
            .expect("timed out waiting for the slide state");
        start.elapsed()
    }
}

async fn measure(controllers: &mut [Controller]) {
    let count = controllers.len();
    let mut samples = Vec::with_capacity(count * ROUNDS);
    for round in 0..ROUNDS {
        let changes = controllers.iter_mut().map(|c| c.change(count, round));
        samples.extend(futures::future::join_all(changes).await);
    }
    samples.sort_unstable();
    let percentile = |p: usize| samples[(samples.len() * p).div_ceil(100) - 1];
    eprintln!(
        "Cast rooms={count} samples={} navigate-to-state p50={:?} p95={:?} max={:?}",
        samples.len(),
        percentile(50),
        percentile(95),
        percentile(100)
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "manual capacity measurement with real Cast publishers and LiveKit"]
async fn concurrent_slide_changes() {
    // The normal Cast workflow uses --include-ignored for its one-room check.
    if std::env::var("CAST_LOAD_TEST").as_deref() != Ok("1") {
        eprintln!("SKIPPED: set CAST_LOAD_TEST=1 to run the Cast capacity measurement");
        return;
    }
    let launcher = Arc::new(ProcessLauncher {
        binary: std::env::var_os("CAST_BOT_BIN")
            .expect("CAST_BOT_BIN")
            .into(),
    });
    let key = "presenterkey";
    let secret = "presentersecret-presentersecret-presentersecret";
    let server_bin = std::env::var("LIVEKIT_SERVER_BIN").expect("LIVEKIT_SERVER_BIN");
    let (mut server, url) = start_livekit(&server_bin, key, secret).await;
    let target = LiveKitTarget {
        client_url: url.clone(),
        connect_url: url.clone(),
        api_key: key.into(),
        api_secret: secret.into(),
    };
    let authority = Arc::new(Authority {
        service: TestRooms::new(target.clone()),
        rooms: Mutex::default(),
    });
    let presenter = Presenter::new(launcher.clone(), target, LIMIT, None);
    presenter.set_room_service(authority.clone());
    let app = super::super::router(Some(presenter.clone()));
    let mut controllers = Vec::new();
    for n in 1..=LIMIT + 1 {
        let room = format!("cast-load-{n}");
        let bot = format!("presentation-bot:{room}:access:{n}");
        let token = signed_token(key, secret, &bot, &room);
        let (ct, body) = multipart(
            Some(("Deck.pdf", &test_pdf(2))),
            &[("livekitToken", &token), ("livekitUrl", &url)],
        );
        let (status, answer) = post(app.clone(), &ct, body).await;
        if n > LIMIT {
            assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{answer}");
            assert_eq!(presenter.active_sessions(), LIMIT);
            eprintln!("Cast room {n} refused with 429 at the configured cap of {LIMIT}");
            break;
        }
        assert_eq!(status, StatusCode::CREATED, "{answer}");
        assert_eq!(presenter.active_sessions(), n);
        // Each cast-bot forwards packets from listed identities only. Let
        // the controller see the publisher's responses as well as letting
        // the publisher see commands. Only CONTROLLER passes authority.
        let service = authority.room_service();
        service
            .merge_room_metadata(
                &room,
                serde_json::Map::from_iter([("presenters".into(), json!([CONTROLLER, bot]))]),
            )
            .await
            .unwrap();
        let control = signed_token(key, secret, CONTROLLER, &room);
        let connection = launcher.connect(&url, &control).await.unwrap();
        let sid = connection.room.borrow().sid.clone();
        assert!(!sid.is_empty());
        authority.rooms.lock().insert(room, sid);
        let mut controller = Controller {
            connection,
            bot,
            session: answer["id"].as_str().unwrap().to_owned(),
        };
        controller.warm_up().await;
        controllers.push(controller);
        if matches!(n, 1 | 3 | 5) {
            measure(&mut controllers).await;
        }
    }
    for controller in controllers {
        presenter.stop(&controller.session).await;
        controller.connection.link.shutdown().await;
    }
    assert_eq!(presenter.active_sessions(), 0);
    server.kill().await.unwrap();
}
