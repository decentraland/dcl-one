use super::*;
use common::{
    rpc::RpcResultReceiver,
    structs::{AppConfig, PermissionUsed, PermissionValue, PrimaryPlayerRes},
};
use scene_runner::{initialize_scene::ScenePointers, permissions::PermissionManager};

const HASH: &str = "wearable";

pub(super) fn add_scene(app: &mut App, hash: &str, kind: Option<PortableKind>) -> RpcOrigin {
    app.add_event::<PermissionUsed>()
        .init_resource::<AppConfig>()
        .init_resource::<CurrentRealm>()
        .init_resource::<PermissionManager>()
        .init_resource::<ScenePointers>()
        .init_resource::<LiveScenes>()
        .init_resource::<PortableScenes>();
    let player = app.world_mut().spawn(GlobalTransform::default()).id();
    app.insert_resource(PrimaryPlayerRes(player));
    let entity = scene_message_tests::spawn_scene(app, hash, false);
    if let Some(kind) = kind {
        if matches!(kind, PortableKind::SmartWearable { .. }) {
            app.world_mut()
                .entity_mut(entity)
                .insert(SmartWearableScene);
        }
        app.world_mut()
            .get_mut::<RendererSceneContext>(entity)
            .unwrap()
            .is_portable = true;
        app.world_mut().resource_mut::<PortableScenes>().insert(
            hash.into(),
            PortableSource {
                kind,
                ..PortableSource::new(hash.into(), None, None, false)
            },
        );
    }
    RpcOrigin::Scene {
        entity,
        hash: hash.into(),
    }
}

#[derive(Resource, Default)]
struct Signed(Vec<String>);

fn mock_sign(mut requests: SceneSignatures, mut signed: ResMut<Signed>) {
    requests.for_each_authorized(|signature| {
        signed.0.push(signature.uri.to_string());
        signature.response.send(Ok(SignReply::Headers(vec![])));
    });
}

fn app(kind: Option<PortableKind>) -> (App, RpcOrigin) {
    let mut app = App::new();
    app.add_event::<RpcCallEvent>()
        .init_resource::<PreviewMode>()
        .init_resource::<Signed>()
        .add_systems(Update, mock_sign);
    let origin = add_scene(&mut app, HASH, kind);
    app.world_mut()
        .resource_mut::<AppConfig>()
        .default_permissions
        .insert(PermissionType::Fetch, PermissionValue::Deny);
    (app, origin)
}

fn wearable() -> PortableKind {
    PortableKind::SmartWearable {
        name: "Hat".into(),
        location: ipfs::SceneIpfsLocation::ContentFile {
            hash: "collection".into(),
            file: "male.smart_wearable".into(),
        },
    }
}

fn request(
    app: &mut App,
    origin: &RpcOrigin,
    fetch: bool,
) -> RpcResultReceiver<Result<SignReply, String>> {
    let (response, answer) = RpcResultSender::channel();
    app.world_mut().send_event(RpcCallEvent {
        origin: origin.clone(),
        call: RpcCall::SignRequest(SignRequest {
            method: "GET".into(),
            uri: "https://api.example/values/key?x=1".into(),
            body_hash: None,
            body: None,
            content_type: None,
            takes_performed: fetch,
            response,
        }),
    });
    app.update();
    answer
}

fn set_fetch(app: &mut App, permission: PermissionValue) {
    app.world_mut()
        .resource_mut::<AppConfig>()
        .scene_permissions
        .entry(HASH.to_owned())
        .or_default()
        .insert(PermissionType::Fetch, permission);
}

fn next_prompt(app: &mut App) -> scene_runner::permissions::PermissionRequest {
    app.world_mut()
        .resource_mut::<PermissionManager>()
        .pending
        .pop_front()
        .unwrap()
}

#[test]
fn wearable_fetch_and_headers_require_the_effective_fetch_permission_before_signing() {
    let (mut app, origin) = app(Some(wearable()));
    let denied = request(&mut app, &origin, true).try_recv().unwrap();
    assert_eq!(denied.unwrap_err(), "User denied fetch request");
    assert!(app.world().resource::<Signed>().0.is_empty());

    set_fetch(&mut app, PermissionValue::Allow);
    let allowed = request(&mut app, &origin, true).try_recv().unwrap();
    assert!(matches!(allowed, Ok(SignReply::Headers(_))));
    assert_eq!(app.world().resource::<Signed>().0.len(), 1);

    set_fetch(&mut app, PermissionValue::Deny);
    let headers = request(&mut app, &origin, false).try_recv().unwrap();
    assert_eq!(headers.unwrap_err(), "User denied fetch request");
    assert_eq!(app.world().resource::<Signed>().0.len(), 1);
}

#[test]
fn wearable_signing_waits_for_each_origin_prompt_and_drops_cancelled_requests() {
    let (mut app, origin) = app(Some(wearable()));
    set_fetch(&mut app, PermissionValue::Ask);
    for allow in [false, true] {
        let mut answer = request(&mut app, &origin, false);
        assert!(answer.poll_once().unwrap().is_none());
        assert!(app.world().resource::<Signed>().0.is_empty());
        let prompt = next_prompt(&mut app);
        assert_eq!(prompt.ty, PermissionType::Fetch);
        assert!(prompt.is_portable);
        assert_eq!(
            prompt.additional.as_deref(),
            Some("https://api.example:443")
        );
        prompt.sender.send(allow);
        app.update();
        assert_eq!(answer.try_recv().unwrap().is_ok(), allow);
        assert_eq!(app.world().resource::<Signed>().0.len(), usize::from(allow));
    }
    drop(request(&mut app, &origin, true));
    app.update();
    let manager = app.world().resource::<PermissionManager>();
    assert!(manager.pending.front().unwrap().sender.is_cancelled());
    assert_eq!(
        app.world().resource::<Signed>().0,
        ["https://api.example/values/key?x=1"]
    );
}

#[test]
fn stopping_a_wearable_cancels_signing_even_if_the_prompt_is_approved() {
    let (mut app, origin) = app(Some(wearable()));
    set_fetch(&mut app, PermissionValue::Ask);
    let mut answer = request(&mut app, &origin, true);
    let prompt = next_prompt(&mut app);
    app.world_mut()
        .resource_mut::<PortableScenes>()
        .remove(HASH);
    prompt.sender.send(true);
    app.update();
    assert!(answer.try_recv().unwrap().is_err());
    assert!(request(&mut app, &origin, false)
        .try_recv()
        .unwrap()
        .is_err());
    assert!(app.world().resource::<Signed>().0.is_empty());
}

#[test]
fn a_portable_registered_as_a_wearable_after_spawn_follows_the_wearable_rule() {
    let (mut app, origin) = app(Some(PortableKind::Scene));
    let mut portables = app.world_mut().resource_mut::<PortableScenes>();
    let mut source = portables.remove(HASH).unwrap();
    source.kind = wearable();
    portables.insert(HASH.into(), source);

    let denied = request(&mut app, &origin, false).try_recv().unwrap();
    assert_eq!(denied.unwrap_err(), "User denied fetch request");

    set_fetch(&mut app, PermissionValue::Ask);
    let mut answer = request(&mut app, &origin, true);
    let prompt = next_prompt(&mut app);
    app.world_mut()
        .resource_mut::<PortableScenes>()
        .remove(HASH);
    prompt.sender.send(true);
    app.update();
    assert!(answer.try_recv().unwrap().is_err());
    assert!(app.world().resource::<Signed>().0.is_empty());
}

#[test]
fn a_world_kept_alive_after_its_portable_stops_can_still_sign() {
    let (mut app, origin) = app(Some(PortableKind::Scene));
    app.world_mut()
        .resource_mut::<PortableScenes>()
        .remove(HASH);
    let reply = request(&mut app, &origin, false).try_recv().unwrap();
    assert!(matches!(reply, Ok(SignReply::Headers(_))));
    assert_eq!(app.world().resource::<Signed>().0.len(), 1);
}

#[test]
fn ordinary_scenes_and_other_portables_keep_their_signing_policy() {
    for kind in [None, Some(PortableKind::Scene), Some(PortableKind::Startup)] {
        let (mut app, origin) = app(kind);
        let reply = request(&mut app, &origin, true).try_recv().unwrap();
        assert!(matches!(reply, Ok(SignReply::Headers(_))));
        assert_eq!(app.world().resource::<Signed>().0.len(), 1);
    }
}
