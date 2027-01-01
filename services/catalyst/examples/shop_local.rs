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

#[tokio::main(worker_threads = 2)]
async fn main() -> anyhow::Result<()> {
    use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
    let (port, ports) = settings(&std::env::vars().collect())?;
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
        market::{
            self, chain_jobs,
            chain_walk::{self, ChainNet, Holdings, RpcSource},
            mirrors::{self, Mirror},
        },
        rentals,
    };
    use dcl_http::HttpClientCfg;
    use std::{sync::Arc, time::Duration};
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

    let holdings = Holdings::default();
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
        let mut projections = chain_jobs::projections(&state, net, None);
        projections.sort_by_key(|p| !p.lease.contains("collections"));
        for p in projections {
            ensure!(p.url.as_str() == url);
            let ix = (p.make)();
            let source = RpcSource::new(catalyst_chain_index::rpc::Rpc::at(&state.http, url));
            let passes = if ix.indexer() == "collections" { 4 } else { 1 };
            for _ in 0..passes {
                if let Some(gate) = &p.gate {
                    ensure!(gate().await?.is_none());
                }
                chain_walk::job_pass(
                    &pool,
                    &source,
                    ix.as_ref(),
                    &state.settings.market.indexes,
                    &holdings,
                    None,
                    None,
                    &|_| {},
                )
                .await?;
            }
        }
    }
    let (ticket, polygon, relayer_private_key) = if let Some((write, split)) = ports {
        use std::io::Read;
        use std::os::{fd::AsFd, unix::fs::FileTypeExt};
        let mut bytes = [0; 64];
        let mut input = std::fs::File::from(std::io::stdin().as_fd().try_clone_to_owned()?);
        let kind = input.metadata()?.file_type();
        ensure!(kind.is_fifo() || kind.is_socket());
        input.read_exact(&mut bytes)?;
        ensure!(input.read(&mut [0])? == 0);
        let ticket = hex::encode(&bytes[..32]);
        let url = split_rpc(state.http.clone(), amoy, write, split, &ticket).await?;
        (ticket, url, Some(hex::encode(&bytes[32..])))
    } else {
        (String::new(), amoy, None)
    };
    let payments = Arc::new(
        evm::State::new(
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
        .with_flags(state.dapps_flags()),
    );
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
            market::market_router(state).merge(mana::shop_router(Arc::new(quotes))),
        )
        .merge(evm::contracts_document_router())
        .merge(catalyst_shop::treasury::router(payments.clone()));
    let app = if ports.is_some() {
        app.nest("/transactions-api", evm::router(payments))
    } else {
        app
    };
    let app = app.layer(axum::middleware::from_fn(
        move |req: axum::extract::Request, next: axum::middleware::Next| {
            let ticket = ticket.clone();
            async move {
                use axum::http::{Method, StatusCode};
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
