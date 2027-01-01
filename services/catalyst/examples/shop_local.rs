//! Read-only Shop for the disposable browser fixture.
#[tokio::main(worker_threads = 2)]
async fn main() -> anyhow::Result<()> {
    use anyhow::{Context, ensure};
    use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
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
    use dcl_http::{HttpClientCfg, Outbound};
    use std::{sync::Arc, time::Duration};
    sqlx::query(
        "INSERT INTO economy.price_snapshots(source,mana_usd) VALUES ('local-fixture',0.25)",
    )
    .execute(&pool)
    .await?;
    let port = std::env::var("READ_PORT")?.parse::<u16>()?;
    ensure!(port > 1024);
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
    let payments = evm::State::new(
        pool.clone(),
        state.http.clone(),
        evm::Settings {
            polygon_rpc_url: Some(amoy),
            collections_chain_id: 80002,
            contract_addresses_chain_key: "amoy".into(),
            names_signer_enabled: false,
            meta_tx_broadcast_enabled: false,
            data_writes_enabled: false,
            ops_writes_enabled: false,
            ..evm::Settings::for_tests()
        },
    )?
    .with_flags(state.dapps_flags());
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
        .merge(catalyst_shop::treasury::router(Arc::new(payments)))
        .layer(axum::middleware::from_fn(
            |req: axum::extract::Request, next: axum::middleware::Next| async move {
                use axum::http::{Method, StatusCode};
                if !matches!(*req.method(), Method::GET | Method::HEAD)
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
