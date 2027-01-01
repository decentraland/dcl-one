//! Disposable Shop. Only the isolated relay proof can enable the transaction route.
use anyhow::{Context, ensure};
use dcl_http::Outbound;
use std::collections::BTreeMap;

fn port(value: &str) -> anyhow::Result<u16> {
    let n: u16 = value.parse()?;
    ensure!(n > 1024 && n.to_string() == value);
    Ok(n)
}

// No URL comes from the environment or the client. The launcher supplies only port numbers.
fn settings(env: &BTreeMap<String, String>) -> anyhow::Result<(u16, Option<(u16, u16)>)> {
    let var = |name: &str| env.get(name).context("Missing local stack setting");
    ensure!(var("POLYGON_CHAIN_ID")? == "80002" && var("ETHEREUM_CHAIN_ID")? == "11155111");
    for name in env.keys() {
        let n = name.to_ascii_uppercase();
        ensure!(
            !n.contains("RPC")
                && !n.contains("BROADCAST")
                && !n.contains("RELAYER")
                && !n.ends_with("_URL")
        );
    }
    let read = port(var("READ_PORT")?)?;
    let ports = match (env.get("WRITE_PORT"), env.get("SPLIT_PORT")) {
        (None, None) => None,
        (Some(write), Some(split)) => {
            let write = port(write)?;
            let split = port(split)?;
            ensure!(read != write && read != split && split != write);
            Some((write, split))
        }
        _ => anyhow::bail!("Incomplete relay ports"),
    };
    Ok((read, ports))
}

async fn check_chain(http: &Outbound, url: &str, chain: u64) -> anyhow::Result<()> {
    let answer = http
        .post(url)
        .json(&serde_json::json!({
            "jsonrpc":"2.0", "method":"eth_chainId", "params":[], "id":1
        }))
        .send()
        .await?;
    ensure!(answer.status().is_success());
    let body: serde_json::Value = answer.json().await?;
    ensure!(body["result"] == format!("{chain:#x}"));
    Ok(())
}

// The direct signer has one RPC URL for both gas estimates and submission.
// Split its calls inside this sandbox. The read listener has no forwarding ability.
async fn split_rpc(
    http: Outbound,
    read: String,
    write: u16,
    split: u16,
    ticket: &str,
) -> anyhow::Result<String> {
    use axum::{Json, Router, http::StatusCode, routing::post};
    let address = ("127.0.0.1", split);
    let listener = tokio::net::TcpListener::bind(address).await?;
    let path = format!("/{ticket}");
    let send = format!("http://127.0.0.1:{write}{path}");
    let app = Router::new().route(
        &path,
        post(move |Json(call): Json<serde_json::Value>| async move {
            let url = if call["method"] == "eth_sendRawTransaction" {
                send
            } else {
                read
            };
            let res = http
                .post(url)
                .json(&call)
                .send()
                .await
                .map_err(|_| StatusCode::BAD_GATEWAY)?;
            if !res.status().is_success() {
                return Err(StatusCode::BAD_GATEWAY);
            }
            res.json::<serde_json::Value>()
                .await
                .map(Json)
                .map_err(|_| StatusCode::BAD_GATEWAY)
        }),
    );
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    Ok(format!("http://127.0.0.1:{split}{path}"))
}

use catalyst_shop::market::{
    self, chain_jobs,
    chain_walk::{self, ChainNet, Holdings, RpcSource},
    sale_notices,
};
use catalyst_social::{notifications, rpc::profiles::Profiles};
use std::sync::Arc;

async fn publish(
    state: &Arc<market::MarketplaceState>,
    holdings: &Holdings,
    net: ChainNet,
    url: &str,
) -> anyhow::Result<()> {
    let pool = &state.pool;
    let mut projections = chain_jobs::projections(state, net, None);
    projections.sort_by_key(|p| !p.lease.contains("collections"));
    for p in projections {
        ensure!(p.url.as_str() == url);
        let ix = (p.make)();
        // The only sale in this fixture is on Amoy. Sepolia has no sale history in the cache.
        if net == ChainNet::Ethereum && ix.indexer() == chain_walk::INDEXER_SALES {
            continue;
        }
        let source = RpcSource::new(catalyst_chain_index::rpc::Rpc::at(&state.http, url));
        let passes = if ix.indexer() == "collections" { 4 } else { 1 };
        for _ in 0..passes {
            if let Some(gate) = &p.gate {
                ensure!(gate().await?.is_none());
            }
            chain_walk::job_pass(
                pool,
                &source,
                ix.as_ref(),
                &state.settings.market.indexes,
                holdings,
                None,
                None,
                &|_| {},
            )
            .await?;
        }
    }

    Ok(())
}

fn publication_head(
    parts: &axum::http::request::Parts,
    body: &[u8],
    ticket: &str,
) -> anyhow::Result<i64> {
    ensure!(
        parts.method == axum::http::Method::POST
            && parts.uri.authority().is_none()
            && parts.uri.path() == "/local/publish"
            && parts.uri.query().is_none()
    );
    ensure!(
        !ticket.is_empty()
            && parts.headers.get_all("x-local-proof").iter().count() == 1
            && parts
                .headers
                .get("x-local-proof")
                .is_some_and(|v| v == ticket)
            && !parts.headers.contains_key("origin")
    );
    let value: serde_json::Value = serde_json::from_slice(body)?;
    let head = value["head"].as_i64().context("missing head")?;
    ensure!(head > 0 && body == format!(r#"{{"head":{head}}}"#).as_bytes());
    Ok(head)
}

async fn fork_head(state: &market::MarketplaceState, amoy: &str) -> anyhow::Result<i64> {
    let reply: serde_json::Value = state
        .http
        .post(amoy)
        .json(&serde_json::json!({"jsonrpc":"2.0","method":"eth_blockNumber","params":[],"id":1}))
        .send()
        .await?
        .json()
        .await?;
    let head = i64::from_str_radix(
        reply["result"]
            .as_str()
            .context("missing head")?
            .trim_start_matches("0x"),
        16,
    )?;
    Ok(head)
}

async fn check_publication(state: &market::MarketplaceState, amoy: &str) -> anyhow::Result<()> {
    let head = fork_head(state, amoy).await?;
    let now = chrono::Utc::now();
    for index in [
        "collections",
        chain_walk::INDEXER_NFT,
        chain_walk::INDEXER_TRADE_EVENTS,
        chain_walk::INDEXER_SALES,
    ] {
        let c = chain_walk::ready_cursor_on(&state.pool, index, ChainNet::Matic, 80002, now)
            .await
            .context("index not ready")?;
        ensure!(c.folded_block == Some(head), "publication behind");
    }
    let links = sale_notices::Links {
        marketplace: String::new(),
        land_images: String::new(),
        item_images: None,
        items_mirror_enabled: false,
        trade_chains: (11155111, 80002),
    };
    let pass = sale_notices::run_once(&state.pool, &links, now).await?;
    // Only the trade sources follow the configured chains. The other sources require mainnet.
    ensure!(
        !pass
            .waiting
            .iter()
            .any(|name| name.starts_with(chain_walk::INDEXER_TRADE_EVENTS))
    );
    Ok(())
}

// Mount the signed in-app read by itself. No delivery jobs, email sender settings or webhooks.
fn inbox_settings() -> notifications::Settings {
    notifications::Settings {
        email: Default::default(),
        service_base_url: String::new(),
        event_slack_notices: false,
        ..Default::default()
    }
}

fn inbox(pool: sqlx::PgPool, http: Outbound, settings: notifications::Settings) -> axum::Router {
    let state = notifications::State::new(
        pool.clone(),
        Profiles::new(Some(pool)),
        settings,
        http,
        None,
    );
    axum::Router::new()
        .route(
            "/notifications/notifications",
            axum::routing::get(notifications::handlers::get_notifications),
        )
        .with_state(Arc::new(state))
}

#[tokio::main(worker_threads = 2)]
async fn main() -> anyhow::Result<()> {
    use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
    let (port, ports) = settings(&std::env::vars().collect())?;
    let purchase = std::env::var("PURCHASE").is_ok_and(|value| value == "1");
    ensure!(!purchase || ports.is_some());
    let revision = std::env::var("SHOP_LOCAL_REVISION")?;
    ensure!(option_env!("SHOP_LOCAL_REVISION") == Some(revision.as_str()));
    let root = std::path::PathBuf::from(std::env::var("HOME")?);
    ensure!(root.canonicalize()? == root);
    let options = PgConnectOptions::new()
        .socket(&root)
        .username("forktest")
        .database("postgres")
        .ssl_mode(sqlx::postgres::PgSslMode::Disable);
    let pool = PgPoolOptions::new()
        .max_connections(8)
        .connect_with(options)
        .await?;
    let data = root.join("pg");
    let directory = data.to_str().context("non-UTF-8 database directory")?;
    let local = sqlx::query_scalar::<_, bool>(
        "SELECT inet_server_addr() IS NULL AND current_database()='postgres' AND current_setting('data_directory')=$1",
    ).bind(directory).fetch_one(&pool).await?;
    ensure!(local);
    catalyst_db::apply_schema(&pool).await?;
    catalyst_db::bootstrap(&pool).await?;
    use catalyst_shop::{
        evm, mana,
        market::mirrors::{self, Mirror},
        rentals,
    };
    use dcl_http::HttpClientCfg;
    use std::time::Duration;
    sqlx::query(
        "INSERT INTO economy.price_snapshots(source,mana_usd) VALUES ('local-fixture',0.25)",
    )
    .execute(&pool)
    .await?;
    let base = format!("http://127.0.0.1:{port}");
    let amoy = format!("{base}/amoy");
    let eth = format!("{base}/sepolia");
    let mut cfg = market::Settings::for_tests();
    cfg.eth_network = "sepolia".into();
    if std::env::var("LOCAL_PICTURE").as_deref() == Ok("1") {
        cfg.item_image_base_url = Some(String::new());
    }
    // This node owns its empty trade book. Restrict HTTP access to reads below.
    cfg.data_writes_enabled = true;
    cfg.eth_rpc_url = Some(eth.clone());
    cfg.polygon_rpc_url = Some(amoy.clone());
    cfg.eth_collections_subgraph_url = Some(format!("{base}/graph/sepolia"));
    cfg.matic_collections_subgraph_url = Some(format!("{base}/graph/amoy"));
    cfg.marketplace_subgraph_url = cfg.eth_collections_subgraph_url.clone();
    cfg.market.mirrors_enabled = true;
    cfg.market.trade_rpc_urls =
        market::listings::RpcEndpoints::from_env(Some(&format!("80002={amoy},11155111={eth}")));
    cfg.market.indexes = chain_walk::IndexSettings {
        collections_enabled: true,
        collections_owned: vec![ChainNet::Matic],
        nft_enabled: true,
        sales_enabled: purchase,
        trade_events_enabled: true,
        chain_id_matic: 80002,
        chain_id_ethereum: 11155111,
        window_blocks: 60_000_000,
        ..Default::default()
    };
    market::catalog::install_served_chains(&cfg.market.indexes);
    let http = Outbound::new(HttpClientCfg::default())?.admitting_loopback_literals();
    check_chain(&http, &amoy, 80002).await?;
    check_chain(&http, &eth, 11155111).await?;
    let state = Arc::new(market::MarketplaceState::new(pool.clone(), http, cfg));
    state.index.allow_loopback_for_tests();
    state.set_marketplace_features(true);

    let holdings = Arc::new(Holdings::default());
    for (net, url) in [(ChainNet::Matic, &amoy), (ChainNet::Ethereum, &eth)] {
        if net == ChainNet::Ethereum {
            // The empty Ethereum catalogue still needs a complete publication.
            let jobs = catalyst_jobs::Jobs::new();
            let other = state.clone();
            let (tx, rx) = tokio::sync::oneshot::channel();
            jobs.spawn("catalogue", move |ctx| async move {
                let result = async {
                    mirrors::run_tick(&other, Mirror::Collections, &ctx).await?;
                    mirrors::run_tick(&other, Mirror::Items, &ctx).await
                }
                .await;
                let _ = tx.send(result);
                Ok(())
            });
            tokio::time::timeout(Duration::from_secs(60), rx).await???;
            jobs.shutdown(Duration::from_secs(5)).await;
        }
        publish(&state, &holdings, net, url).await?;
    }
    if purchase {
        check_publication(&state, &amoy).await?;
    }
    let (ticket, publication, polygon, relayer_private_key) = if let Some((write, split)) = ports {
        use std::io::Read;
        use std::os::{fd::AsFd, unix::fs::FileTypeExt};
        let mut bytes = zeroize::Zeroizing::new([0; 96]);
        let mut input = std::fs::File::from(std::io::stdin().as_fd().try_clone_to_owned()?);
        let kind = input.metadata()?.file_type();
        ensure!(kind.is_fifo() || kind.is_socket());
        input.read_exact(&mut *bytes)?;
        ensure!(input.read(&mut [0])? == 0);
        let ticket = hex::encode(&bytes[..32]);
        let url = split_rpc(state.http.clone(), amoy.clone(), write, split, &ticket).await?;
        let publication = hex::encode(&bytes[32..64]);
        ensure!(ticket != publication);
        let relay = hex::encode(&bytes[64..]);
        (ticket, publication, url, Some(relay))
    } else {
        (String::new(), String::new(), amoy.clone(), None)
    };
    let mut payments = evm::State::new(
        pool.clone(),
        state.http.clone(),
        evm::Settings {
            polygon_rpc_url: Some(polygon),
            collections_chain_id: 80002,
            contract_addresses_chain_key: "amoy".into(),
            names_signer_enabled: false,
            meta_tx_broadcast_enabled: ports.is_some(),
            data_writes_enabled: ports.is_some(),
            relayer_private_key,
            receipt_timeout: Duration::from_secs(30),
            ops_writes_enabled: false,
            ..evm::Settings::for_tests()
        },
    )?
    .with_flags(state.dapps_flags());
    // The signer now owns the parsed key. Wipe the original allocation before sharing the state.
    // The local health endpoint will report a relay mode of "none".
    if let Some(hex) = payments.settings.relayer_private_key.take() {
        drop(zeroize::Zeroizing::new(hex));
    }
    let payments = Arc::new(payments);
    let rentals = Arc::new(rentals::State::new(
        pool.clone(),
        Some(state.clone()),
        rentals::Settings {
            writes_enabled: false,
        },
        None,
    ));
    let quotes = mana::State::new(
        pool,
        state.http.clone(),
        state.clone(),
        rentals,
        mana::Settings {
            writes_enabled: false,
            collections_chain_id: 80002,
            ..Default::default()
        },
        None,
    )?;
    let app = market::router(state.clone())
        .nest(
            "/shop-api",
            market::market_router(state.clone()).merge(mana::shop_router(Arc::new(quotes))),
        )
        .merge(evm::contracts_document_router())
        .merge(catalyst_shop::treasury::router(payments.clone()));
    let app = if ports.is_some() {
        app.nest("/transactions-api", evm::router(payments))
    } else {
        app
    };
    let app = if purchase {
        app.merge(inbox(
            state.pool.clone(),
            state.http.clone(),
            inbox_settings(),
        ))
    } else {
        app
    };
    let publication = Arc::new(tokio::sync::Mutex::new(purchase.then_some(publication)));
    let app = app.layer(axum::middleware::from_fn(
        move |req: axum::extract::Request, next: axum::middleware::Next| {
            let ticket = ticket.clone();
            let state = state.clone();
            let holdings = holdings.clone();
            let publication = publication.clone();
            let amoy = amoy.clone();
            async move {
                use axum::http::{Method, StatusCode};
                if req.uri().path().starts_with("/local/") {
                    let fail = |_| StatusCode::SERVICE_UNAVAILABLE;
                    let ticket = publication
                        .try_lock()
                        .map_err(fail)?
                        .take()
                        .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
                    let (parts, body) = req.into_parts();
                    let bytes = axum::body::to_bytes(body, 64)
                        .await
                        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
                    let head = publication_head(&parts, &bytes, &ticket)
                        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
                    let run = async {
                        ensure!(fork_head(&state, &amoy).await? == head);
                        publish(&state, &holdings, ChainNet::Matic, &amoy).await?;
                        check_publication(&state, &amoy).await?;
                        ensure!(fork_head(&state, &amoy).await? == head);
                        Ok::<_, anyhow::Error>(())
                    };
                    run.await.map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
                    return Ok(axum::response::Response::new(axum::body::Body::from(bytes)));
                }
                if req.uri().path().starts_with("/transactions-api") {
                    if ports.is_none()
                        || req.method() != Method::POST
                        || req.uri().authority().is_some()
                        || req.uri().query().is_some()
                        || req.uri().path() != "/transactions-api/v1/transactions"
                        || req
                            .headers()
                            .get("x-local-proof")
                            .and_then(|v| v.to_str().ok())
                            != Some(ticket.as_str())
                    {
                        return Err(StatusCode::FORBIDDEN);
                    }
                    return Ok(next.run(req).await);
                } else if req.uri().path().starts_with("/notifications") {
                    if !purchase
                        || req.method() != Method::GET
                        || req.uri().path() != "/notifications/notifications"
                    {
                        return Err(StatusCode::FORBIDDEN);
                    }
                } else if !matches!(*req.method(), Method::GET | Method::HEAD)
                    && !(req.method() == Method::POST
                        && matches!(
                            req.uri().path(),
                            "/shop-api/v1/purchase-offers"
                                | "/shop-api/v1/profiles/faces"
                                | "/content/entities/active"
                        ))
                {
                    return Err(StatusCode::FORBIDDEN);
                }
                Ok(next.run(req).await)
            }
        },
    ));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
    #[expect(
        clippy::print_stdout,
        reason = "The launcher reads the assigned port from stdout"
    )]
    {
        println!("shop {}", listener.local_addr()?.port());
    }
    axum::serve(listener, app).await?;
    Ok(())
}

#[test]
fn startup_accepts_only_the_two_chains_and_distinct_local_ports() -> anyhow::Result<()> {
    let mut env: BTreeMap<String, String> = [
        ("READ_PORT", "4100"),
        ("POLYGON_CHAIN_ID", "80002"),
        ("ETHEREUM_CHAIN_ID", "11155111"),
    ]
    .map(|(k, v)| (k.into(), v.into()))
    .into();
    assert_eq!(settings(&env)?, (4100, None));
    env.insert("WRITE_PORT".into(), "4200".into());
    assert!(settings(&env).is_err());
    env.insert("SPLIT_PORT".into(), "4300".into());
    assert_eq!(settings(&env)?, (4100, Some((4200, 4300))));
    for (key, value) in [
        ("ETHEREUM_CHAIN_ID", "1"),
        ("POLYGON_CHAIN_ID", "137"),
        ("ETH_RPC_URL", "rpc.example.test:443"),
        ("BROADCAST_URL", "http://192.0.2.1:4200"),
        ("READ_PORT", "localhost:4100"),
        ("WRITE_PORT", "10.0.0.1:4200"),
        ("WRITE_PORT", "4100"),
        ("SPLIT_PORT", "4200"),
        ("SPLIT_PORT", "04300"),
    ] {
        let mut bad = env.clone();
        bad.insert(key.into(), value.into());
        assert!(settings(&bad).is_err(), "{key}");
    }
    Ok(())
}

#[tokio::test]
async fn inbox_has_no_delivery_routes_or_outbound_requests() -> anyhow::Result<()> {
    use axum::{
        body::Body,
        http::{Method, Request, StatusCode},
    };
    use tower::ServiceExt;
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy_with(sqlx::postgres::PgConnectOptions::new());
    let mut settings = inbox_settings();
    assert!(settings.email.api_url.is_empty());
    assert!(settings.email.sendgrid_api_key.is_none());
    assert!(settings.email.sendgrid_account_api_key.is_none());
    assert!(settings.email.from_email.is_none());
    assert!(settings.email.notification_template_id.is_none());
    assert!(settings.email.validate_email_template_id.is_none());
    assert!(settings.email.validate_credits_email_template_id.is_none());
    assert!(settings.signing_key.is_none());
    assert!(!settings.event_slack_notices && !settings.first_wear_enabled);
    assert!(settings.notification_service_token.is_none());
    // Give any attempted delivery a reachable destination. No dispatcher is installed.
    let sink = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
    settings.service_base_url = format!("http://127.0.0.1:{}", sink.local_addr()?.port());
    settings
        .email
        .api_url
        .clone_from(&settings.service_base_url);
    settings.email.sendgrid_api_key.replace("test-only".into());
    settings
        .email
        .sendgrid_account_api_key
        .replace("test-only".into());
    settings.email.from_email = Some("test-sender".into());
    settings.email.notification_template_id = Some("notification".into());
    settings.email.validate_email_template_id = Some("validation".into());
    settings.email.validate_credits_email_template_id = Some("credits".into());
    settings.signing_key = Some("test-only".into());

    // Prove the sink sees a real attempt with this test configuration.
    let sender =
        notifications::email::EmailSender::new(settings.email.clone(), Outbound::for_tests())
            .with_unsubscribe(settings.signing_key.as_deref(), &settings.service_base_url);
    assert!(sender.notifications_configured() && sender.has_signing_key());
    tokio::select! {
        connection = sink.accept() => drop(connection?),
        _ = sender.send_generic("test-recipient", serde_json::json!({}), serde_json::json!({})) =>
            anyhow::bail!("test email did not reach the sink"),
        _ = tokio::time::sleep(std::time::Duration::from_secs(3)) =>
            anyhow::bail!("test email timed out"),
    }
    let app = inbox(pool, Outbound::for_tests(), settings);
    let calls = async {
        for (method, route) in [
            (Method::POST, "notifications"),
            (Method::POST, "notifications/email"),
            (Method::POST, "notifications/broadcast"),
            (Method::POST, "subscription/opt-outs"),
            (Method::PUT, "notifications/read"),
            (Method::PUT, "set-email"),
            (Method::PUT, "confirm-email"),
            (Method::PUT, "subscription"),
            (Method::POST, "push"),
            (Method::POST, "webhook"),
            (Method::POST, "broadcast"),
        ] {
            let req = Request::builder()
                .method(method)
                .uri(format!("/notifications/{route}"))
                .body(Body::empty())?;
            let reply = app.clone().oneshot(req).await?;
            assert!(matches!(
                reply.status(),
                StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED
            ));
        }
        let unsigned = Request::get("/notifications/notifications").body(Body::empty())?;
        let reply = app.oneshot(unsigned).await?;
        assert!(matches!(
            reply.status(),
            StatusCode::UNAUTHORIZED | StatusCode::BAD_REQUEST
        ));
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        Ok(())
    };
    tokio::select! {
        _ = sink.accept() => anyhow::bail!("unexpected delivery"),
        result = calls => result,
    }
}

#[test]
fn publication_requires_a_unique_ticket_and_only_the_expected_head() -> anyhow::Result<()> {
    use axum::http::Request;
    let valid = br#"{"head":12}"#;
    let check = |method: &str, path: &str, ticket: &str, body: &[u8]| {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("x-local-proof", ticket)
            .body(())?;
        let (parts, _) = request.into_parts();
        publication_head(&parts, body, "publication")
    };
    assert_eq!(check("POST", "/local/publish", "publication", valid)?, 12);
    for (method, path, proof) in [
        ("GET", "/local/publish", "publication"),
        ("POST", "/local/publish?", "publication"),
        ("POST", "/local/other", "publication"),
        ("POST", "/local/publish", "trade"),
        ("POST", "/local/publish", "relay"),
    ] {
        assert!(check(method, path, proof, valid).is_err());
    }
    for body in [
        r#"{"head":1,"head":12}"#,
        r#"{"head":1,"x":1}"#,
        "{}",
        "[12]",
        r#"{"head":1.5}"#,
        r#"{"head":-1}"#,
    ] {
        assert!(check("POST", "/local/publish", "publication", body.as_bytes()).is_err());
    }
    Ok(())
}
