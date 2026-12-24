use super::*;
use dcl_auth::hash_bytes_v1;
use tokio::sync::mpsc;

fn grants(owner: &str) -> Grants {
    Grants::parse(
        &serde_json::to_vec(&json!([{"addresses":[owner],"plots":["0,0","1,0"]}])).unwrap(),
        false,
    )
    .unwrap()
}

#[test]
fn grants_use_live_windows_and_union_only_the_same_wallet() {
    let owner = Wallet::random().unwrap().address().to_ascii_lowercase();
    let other = Wallet::random().unwrap().address();
    let doc = json!([
        {"addresses":[owner],"plots":["0,0"],"startDate":"2026-01-02","endDate":"2026-02-01"},
        {"addresses":[owner],"plots":["1,0"]},
        {"addresses":[owner],"plots":["2,0"],"onlyDev":true},
        {"addresses":[other],"plots":["0,1"]}
    ])
    .to_string();
    let list = Grants::parse(doc.as_bytes(), false).unwrap();
    let plots = ["0,0".into(), "1,0".into()];
    let now = date("2026-01-02T00:00:00Z").unwrap();
    assert!(list.authorize(&owner, &plots, now).is_ok());
    assert!(
        list.authorize(&owner, &plots, date("2026-01-01").unwrap())
            .is_err()
    );
    assert!(
        list.authorize(&owner, &plots, date("2026-02-01T00:00:01Z").unwrap())
            .is_err()
    );
    for invalid in ["2,0", "0,1", "00,0", "0,-0", "201,0"] {
        assert!(list.authorize(&owner, &[invalid.into()], now).is_err());
    }
    assert!(list.authorize(&owner, &[], now).is_err());
    assert!(
        Grants::parse(doc.as_bytes(), true)
            .unwrap()
            .authorize(&owner, &["2,0".into()], now)
            .is_ok()
    );
    assert!(Grants::parse(b"[]", false).unwrap().leases.is_empty());
    assert!(Grants::parse(b"[{}]", false).unwrap().leases.is_empty());
}

#[test]
fn only_configured_https_origins() {
    for url in [
        "http://example.org",
        "https://example.org/content",
        "https://user@example.org",
        "https://example.org/?q=1",
        "https://example.org/#a",
    ] {
        assert!(check_url(&url.parse().unwrap(), true).is_err());
    }
    assert!(check_url(&"https://example.org".parse().unwrap(), true).is_ok());
}

#[test]
fn verifies_creator_and_binds_the_exact_entity() {
    let user = Wallet::random().unwrap();
    let id = hash_bytes_v1(b"scene");
    let mut chain: AuthChain =
        serde_json::from_value(dcl_auth::create_simple_auth_chain(&user, &id).unwrap()).unwrap();
    assert_eq!(
        creator(&chain, &id).unwrap(),
        user.address().to_ascii_lowercase()
    );
    assert!(creator(&chain, &hash_bytes_v1(b"other")).is_err());
    chain[0].payload = Wallet::random().unwrap().address();
    assert!(creator(&chain, &id).is_err());
    chain.remove(1);
    assert!(creator(&chain, &id).is_err());
}

#[test]
fn only_scene_entities_with_unambiguous_pointers() {
    for bytes in [
        r#"{"type":"profile","pointers":["0,0"]}"#,
        r#"{"type":"scene","pointers":[]}"#,
        r#"{"type":"scene","pointers":["0,0"],"metadata":{"scene":{"base":"2,0","parcels":["2,0"]}}}"#,
        r#"{"type":"scene","pointers":["2,0"],"pointers":["0,0"]}"#,
        "{",
    ] {
        assert!(checked_scene(&hash_bytes_v1(bytes.as_bytes()), bytes.as_bytes()).is_err());
    }
    let bytes = br#"{"type":"scene","metadata":{"scene":{"base":"0,0","parcels":["0,0"]}},"pointers":["0,0"]}"#;
    for id in [hash_bytes_v1(bytes), dcl_auth::hash_bytes_v0_unixfs(bytes)] {
        assert!(checked_scene(&id, bytes).is_ok());
        assert!(checked_scene(&id, b"other").is_err());
    }
}

async fn listen(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

struct Fixture {
    url: String,
    user: Wallet,
    delegate: String,
    grants: watch::Sender<Option<Arc<Grants>>>,
    received: mpsc::Receiver<Batch>,
    client: Client,
    server: Shared,
}

impl Fixture {
    async fn new(staged: Bytes, status: Status) -> Self {
        let (tx, received) = mpsc::channel(8);
        let peer = listen(
            Router::new()
                .route(
                    "/content/entities",
                    post(
                        move |OriginalUri(uri): OriginalUri,
                              headers: axum::http::HeaderMap,
                              form: Multipart| async move {
                            assert_eq!(headers["x-upload-origin"], "dcl_linker");
                            assert_eq!(headers["x-extend-cf-timeout"], "600");
                            let data = Batch::read(form, &Semaphore::new(MAX_BATCH), |_| Ok(()))
                                .await
                                .unwrap()
                                .0;
                            assert_eq!(
                                uri.query() == Some("partial=true"),
                                data.fields.contains_key("partial")
                            );
                            tx.send(data).await.unwrap();
                            (
                                status,
                                [(header::RETRY_AFTER, "15")],
                                Json(if status == Status::BAD_REQUEST {
                                    json!({"errors":["Asset referenced in the entity but was not uploaded or previously available"]})
                                } else {
                                    json!({"missing":["asset"]})
                                }),
                            )
                        },
                    ),
                )
                .route(
                    "/content/contents/{id}",
                    get(move || async move {
                        if staged.is_empty() {
                            Status::NOT_FOUND.into_response()
                        } else {
                            staged.into_response()
                        }
                    }),
                )
                .route(
                    "/content/available-content",
                    get(|OriginalUri(uri): OriginalUri| async move {
                        Json(json!({"query":uri.query()}))
                    }),
                ),
        )
        .await;
        let user = Wallet::random().unwrap();
        let wallet = Wallet::random().unwrap();
        let delegate = wallet.address().to_ascii_lowercase();
        let (updates, rx) = watch::channel(Some(Arc::new(grants(&user.address()))));
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let server = Arc::new(Server {
            client: client.clone(),
            peer,
            public: "https://linker.example.org".into(),
            wallet,
            grants: rx,
            draining: AtomicBool::new(false),
            budget: Semaphore::new(MAX_BATCH),
            forwards: Semaphore::new(4),
            creators: Mutex::default(),
            reads: Semaphore::new(1),
        });
        let url = listen(router(server.clone())).await;
        Self {
            url,
            user,
            delegate,
            grants: updates,
            received,
            server,
            client,
        }
    }
    async fn post(&self, form: Form, query: &str) -> reqwest::Response {
        self.client
            .post(format!("{}/content/entities{query}", self.url))
            .multipart(form)
            .send()
            .await
            .unwrap()
    }
    fn form(&self, id: &str, bytes: Option<Bytes>, partial: bool) -> Form {
        let files = bytes
            .map(|b| BTreeMap::from([(id.to_owned(), b)]))
            .unwrap_or_default();
        signed_form(&self.user, id, partial, files).unwrap()
    }
}

fn scene() -> (String, Bytes) {
    let bytes = Bytes::from(
        json!({
            "type": "scene",
            "metadata": {"scene": {"base": "0,0", "parcels": ["0,0", "1,0"]}},
            "pointers": ["0,0", "1,0"],
            "content": [{"hash": hash_bytes_v1(b"asset")}]
        })
        .to_string(),
    );
    (hash_bytes_v1(&bytes), bytes)
}

#[tokio::test]
async fn full_upload_replaces_the_chain_and_preserves_files() {
    let mut f = Fixture::new(Bytes::new(), Status::CREATED).await;
    let (id, bytes) = scene();
    let asset = hash_bytes_v1(b"asset");
    let form = f
        .form(&id, None, false)
        .text(
            "authChain",
            dcl_auth::create_simple_auth_chain(&f.user, &id)
                .unwrap()
                .to_string(),
        )
        .part(
            id.clone(),
            Part::stream(bytes.clone()).file_name(id.clone()),
        )
        .part(
            asset.clone(),
            Part::bytes(b"asset".to_vec()).file_name("name"),
        );
    assert_eq!(f.post(form, "").await.status(), Status::OK);
    let mut sent = f.received.recv().await.unwrap();
    assert_eq!(creator(&sent.auth().unwrap(), &id).unwrap(), f.delegate);
    assert_eq!(sent.files[&id], bytes);
    assert_eq!(sent.files[&asset], Bytes::from_static(b"asset"));
}

#[tokio::test]
async fn partial_batches_recheck_staged_bytes_and_revocations() {
    let (id, bytes) = scene();
    let mut f = Fixture::new(bytes.clone(), Status::ACCEPTED).await;
    for data in [Some(bytes), None] {
        let res = f.post(f.form(&id, data, true), "?partial=true").await;
        assert_eq!(res.status(), Status::ACCEPTED);
        assert_eq!(
            res.json::<Value>().await.unwrap(),
            json!({"missing":["asset"]})
        );
        let mut sent = f.received.recv().await.unwrap();
        assert_eq!(creator(&sent.auth().unwrap(), &id).unwrap(), f.delegate);
    }
    f.grants
        .send(Some(Arc::new(Grants::parse(b"[]", false).unwrap())))
        .unwrap();
    assert_eq!(
        f.post(f.form(&id, None, true), "").await.status(),
        Status::FORBIDDEN
    );
    assert!(f.received.try_recv().is_err());
}

#[tokio::test]
async fn refused_requests_never_reach_upload() {
    let (id, bytes) = scene();
    let mut f = Fixture::new(Bytes::new(), Status::OK).await;
    let conflicting = f.form(&id, None, false).text(
        "authChain",
        dcl_auth::create_simple_auth_chain(&Wallet::random().unwrap(), &id)
            .unwrap()
            .to_string(),
    );
    assert_eq!(f.post(conflicting, "").await.status(), Status::FORBIDDEN);
    let outside = Bytes::from_static(br#"{"type":"scene","metadata":{"scene":{"base":"0,0","parcels":["0,0","2,0"]}},"pointers":["0,0","2,0"]}"#);
    assert_eq!(
        f.post(f.form(&hash_bytes_v1(&outside), Some(outside), false), "")
            .await
            .status(),
        Status::FORBIDDEN
    );
    for (form, query) in [
        (f.form(&id, None, true), ""),
        (f.form(&id, Some(Bytes::from_static(b"changed")), false), ""),
        (f.form(&id, Some(bytes.clone()), false), "?partial=true"),
        (
            f.form(&id, Some(bytes.clone()), false)
                .text("entityId", id.clone()),
            "",
        ),
        (f.form(&id, Some(bytes), true), "?partial=false"),
    ] {
        assert_eq!(f.post(form, query).await.status(), Status::BAD_REQUEST);
    }
    assert!(f.received.try_recv().is_err());
    let mut wrong = Fixture::new(Bytes::from_static(b"changed"), Status::OK).await;
    assert_eq!(
        wrong.post(wrong.form(&id, None, true), "").await.status(),
        Status::BAD_REQUEST
    );
    assert!(wrong.received.try_recv().is_err());
}

#[tokio::test]
async fn forwards_throttling_and_discovery_and_fails_closed_when_stale() {
    let f = Fixture::new(Bytes::new(), Status::TOO_MANY_REQUESTS).await;
    let (id, bytes) = scene();
    let res = f.post(f.form(&id, Some(bytes), false), "").await;
    assert_eq!(res.status(), Status::TOO_MANY_REQUESTS);
    assert_eq!(res.headers()[header::RETRY_AFTER], "15");
    let get = |path: &str| f.client.get(format!("{}{path}", f.url)).send();
    let about = get("/about").await.unwrap().json::<Value>().await.unwrap();
    assert_eq!(
        about["content"]["publicUrl"],
        "https://linker.example.org/content"
    );
    let available = get("/content/available-content?cid=a&cid=b")
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(available["query"], "cid=a&cid=b");
    let mut stale = grants(&f.user.address());
    stale.loaded -= MAX_AGE;
    f.grants.send(Some(Arc::new(stale))).unwrap();
    assert_eq!(get("/health/live").await.unwrap().status(), Status::OK);
    assert_eq!(
        get("/health/ready").await.unwrap().status(),
        Status::SERVICE_UNAVAILABLE
    );
    assert_eq!(
        f.post(f.form(&id, None, true), "").await.status(),
        Status::SERVICE_UNAVAILABLE
    );
}

#[test]
fn an_ephemeral_key_can_only_deploy_during_its_delegation() {
    let user = Wallet::random().unwrap();
    let ephemeral = Wallet::random().unwrap();
    let id = hash_bytes_v1(b"scene");
    for (expiration, valid) in [
        ("2099-01-01T00:00:00.000Z", true),
        ("2020-01-01T00:00:00.000Z", false),
    ] {
        let delegation = format!(
            "Decentraland Login\nEphemeral address: {}\nExpiration: {expiration}",
            ephemeral.address()
        );
        let chain:AuthChain=serde_json::from_value(json!([
            {"type":"SIGNER","payload":user.address(),"signature":""},
            {"type":"ECDSA_EPHEMERAL","payload":delegation,"signature":user.sign_message(delegation.as_bytes()).unwrap()},
            {"type":"ECDSA_SIGNED_ENTITY","payload":id,"signature":ephemeral.sign_message(id.as_bytes()).unwrap()}
        ])).unwrap();
        assert_eq!(creator(&chain, &id).is_ok(), valid);
    }
}

#[test]
fn metrics_stay_on_loopback() {
    registry().unwrap();
    assert!(dcl_metrics::loopback_bind("LINKER_METRICS_BIND", "0.0.0.0:9010").is_err());
}

#[tokio::test]
async fn a_continuation_forwards_only_the_remaining_file() {
    let (id, bytes) = scene();
    let mut f = Fixture::new(bytes, Status::OK).await;
    let hash = hash_bytes_v1(b"asset");
    let form = f.form(&id, None, true).part(
        hash.clone(),
        Part::bytes(b"asset".to_vec()).file_name("asset"),
    );
    assert_eq!(f.post(form, "?partial=true").await.status(), Status::OK);
    let mut sent = f.received.recv().await.unwrap();
    assert_eq!(
        sent.files,
        BTreeMap::from([(hash, Bytes::from_static(b"asset"))])
    );
    assert_eq!(creator(&sent.auth().unwrap(), &id).unwrap(), f.delegate);
}

#[tokio::test]
async fn rejects_unrelated_files_and_oversized_text_before_deploying() {
    let (id, bytes) = scene();
    let mut f = Fixture::new(Bytes::new(), Status::OK).await;
    let form = f.form(&id, Some(bytes.clone()), false).part(
        hash_bytes_v1(b"other"),
        Part::bytes(b"other".to_vec()).file_name("extra"),
    );
    assert_eq!(f.post(form, "").await.status(), Status::BAD_REQUEST);
    let form = f
        .form(&id, None, false)
        .text("extra", "a".repeat(100 * 1024 + 1));
    assert_eq!(f.post(form, "").await.status(), Status::PAYLOAD_TOO_LARGE);
    assert!(f.received.try_recv().is_err());
}

#[test]
fn bad_grants_are_isolated_without_widening_expired_access() {
    let wallet = Wallet::random().unwrap().address().to_lowercase();
    let snapshot = json!([
        null,
        {"addresses":[wallet],"plots":["1,0"],"endDate":"unknown"},
        {"addresses":["invalid",wallet],"plots":["0,0","bad"]}
    ]);
    let list = Grants::parse(snapshot.to_string().as_bytes(), false).unwrap();
    assert!(list.authorize(&wallet, &["0,0".into()], Utc::now()).is_ok());
    let denied = list
        .authorize(&wallet, &["1,0".into()], Utc::now())
        .unwrap_err();
    assert!(denied.1.0["message"].as_str().unwrap().contains("1,0"));
    assert!(Grants::parse(b"{}", false).is_err());
}

#[tokio::test]
async fn failed_refresh_preserves_snapshot_and_empty_array_revokes_it() {
    let f = Fixture::new(Bytes::new(), Status::OK).await;
    let previous = f.server.current().unwrap();
    let source = listen(
        Router::new()
            .route("/bad", get(|| async { "{}" }))
            .route("/empty", get(|| async { "[]" })),
    )
    .await;
    for path in ["/missing", "/bad", "/empty"] {
        refresh_once(
            &f.client,
            &format!("{source}{path}").parse().unwrap(),
            false,
            &f.grants,
        )
        .await;
        if path == "/empty" {
            assert!(f.server.current().unwrap().leases.is_empty());
        } else {
            assert!(Arc::ptr_eq(&previous, &f.server.current().unwrap()));
        }
    }
}

#[tokio::test]
async fn capacity_refusals_are_retryable_and_release_buffer_charges() {
    let f = Fixture::new(Bytes::new(), Status::OK).await;
    let (id, bytes) = scene();
    let budget = f
        .server
        .budget
        .try_acquire_many(u32::try_from(MAX_BATCH - 100).unwrap())
        .unwrap();
    let res = f.post(f.form(&id, Some(bytes.clone()), false), "").await;
    assert_eq!(res.status(), Status::SERVICE_UNAVAILABLE);
    assert_eq!(res.headers()[header::RETRY_AFTER], "2");
    assert_eq!(f.server.budget.available_permits(), 100);
    drop(budget);
    let permits = f.server.forwards.try_acquire_many(4).unwrap();
    let reads = f.server.reads.try_acquire().unwrap();
    let (write, ()) = tokio::join!(f.post(f.form(&id, Some(bytes), false), ""), async {
        let read = f
            .client
            .get(format!("{}/content/available-content", f.url))
            .send()
            .await
            .unwrap();
        assert_eq!(read.status(), Status::SERVICE_UNAVAILABLE);
        assert_eq!(read.headers()[header::RETRY_AFTER], "2");
        tokio::time::sleep(Duration::from_millis(200)).await;
        drop((permits, reads));
    });
    assert_eq!(write.status(), Status::OK);
    assert_eq!(f.server.budget.available_permits(), MAX_BATCH);
}

#[tokio::test(start_paused = true)]
async fn forward_queue_reserves_capacity_for_another_creator_and_bounds_wait() {
    let f = Fixture::new(Bytes::new(), Status::OK).await;
    let mut held = Vec::new();
    for _ in 0..3 {
        held.push(f.server.forward_slot("alice").await.unwrap());
    }
    let start = tokio::time::Instant::now();
    let mut fourth = std::pin::pin!(f.server.forward_slot("alice"));
    assert!(timeout(WAIT, &mut fourth).await.is_err());
    let _other = f.server.forward_slot("bob").await.unwrap();
    let failure = fourth.await.unwrap_err();
    assert_eq!(failure.0, Status::SERVICE_UNAVAILABLE);
    assert_eq!(start.elapsed(), Duration::from_secs(60));
    drop(held);
    assert!(f.server.forward_slot("alice").await.is_ok());
}

#[tokio::test]
async fn limits_aggregate_text_before_authentication() {
    let f = Fixture::new(Bytes::new(), Status::OK).await;
    let mut form = Form::new();
    for i in 0..3 {
        form = form.text(format!("field{i}"), "a".repeat(90 * 1024));
    }
    assert_eq!(f.post(form, "").await.status(), Status::PAYLOAD_TOO_LARGE);
    assert_eq!(f.server.budget.available_permits(), MAX_BATCH);
}

#[tokio::test]
async fn preserves_partial_fallback_message_from_peer_errors() {
    let f = Fixture::new(Bytes::new(), Status::BAD_REQUEST).await;
    let (id, bytes) = scene();
    let res = f
        .post(f.form(&id, Some(bytes), true), "?partial=true")
        .await;
    assert_eq!(res.status(), Status::BAD_REQUEST);
    assert_eq!(
        res.json::<Value>().await.unwrap(),
        json!({
            "error":"Catalyst upload failed",
            "message":"Asset referenced in the entity but was not uploaded or previously available"
        })
    );
}

#[tokio::test]
async fn unlisted_creator_is_refused_before_the_entity_and_before_forward_slots() {
    let f = Fixture::new(Bytes::new(), Status::OK).await;
    let _slots = f.server.forwards.try_acquire_many(4).unwrap();
    let (id, _) = scene();
    let form = signed_form(
        &Wallet::random().unwrap(),
        &id,
        false,
        BTreeMap::from([(id.clone(), Bytes::from_static(b"invalid"))]),
    )
    .unwrap();
    let response = f.post(form, "").await;
    assert_eq!(response.status(), Status::FORBIDDEN);
    assert_eq!(
        response.json::<Value>().await.unwrap()["message"],
        "No active grant for this wallet"
    );
}

#[tokio::test(start_paused = true)]
async fn stalled_and_slow_receives_have_separate_deadlines() {
    let start = tokio::time::Instant::now();
    let err = idle(std::future::pending::<()>()).await.unwrap_err();
    assert_eq!(err.0, Status::REQUEST_TIMEOUT);
    assert_eq!(start.elapsed(), Duration::from_secs(30));
    let start = tokio::time::Instant::now();
    let err = receive(std::future::pending::<ResultOf<()>>())
        .await
        .unwrap_err();
    assert_eq!(err.0, Status::REQUEST_TIMEOUT);
    assert_eq!(start.elapsed(), Duration::from_secs(300));
}

#[tokio::test]
async fn slow_peer_has_ten_minutes_and_returns_gateway_timeout() {
    let (tx, mut rx) = mpsc::channel(1);
    let url = listen(Router::new().route(
        "/",
        post(move || async move {
            tx.send(()).await.unwrap();
            std::future::pending::<Status>().await
        }),
    ))
    .await;
    let client = Client::builder().no_proxy().build().unwrap();
    let request =
        tokio::spawn(async move { forward(&client, &url, Form::new().text("key", "value")).await });
    timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(301)).await;
    tokio::task::yield_now().await;
    assert!(!request.is_finished());
    tokio::time::advance(Duration::from_secs(300)).await;
    assert_eq!(
        request.await.unwrap().unwrap_err().0,
        Status::GATEWAY_TIMEOUT
    );
}

#[tokio::test]
async fn draining_withdraws_readiness_and_rejects_new_uploads() {
    let f = Fixture::new(Bytes::new(), Status::OK).await;
    f.server.draining.store(true, Ordering::Release);
    let (id, bytes) = scene();
    assert_eq!(
        f.post(f.form(&id, Some(bytes), false), "").await.status(),
        Status::SERVICE_UNAVAILABLE
    );
    for (path, status) in [("ready", Status::SERVICE_UNAVAILABLE), ("live", Status::OK)] {
        assert_eq!(
            f.client
                .get(format!("{}/health/{path}", f.url))
                .send()
                .await
                .unwrap()
                .status(),
            status
        );
    }
}
