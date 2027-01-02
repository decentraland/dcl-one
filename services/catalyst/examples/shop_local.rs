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
            if matches!(
                call["method"].as_str(),
                Some("evm_mine" | "evm_setNextBlockTimestamp")
            ) {
                return Err(StatusCode::FORBIDDEN);
            }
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

use catalyst_land_authz as land;
use catalyst_shop::credits;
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
        // Only the cross-network bid book requires a Sepolia sales publication.
        if net == ChainNet::Ethereum
            && ix.indexer() == chain_walk::INDEXER_SALES
            && state.settings.market.indexes.start_block_ethereum.is_none()
        {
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

fn sale_links(settings: &market::Settings) -> sale_notices::Links {
    sale_notices::Links {
        marketplace: settings.market.marketplace_base_url.clone(),
        land_images: String::new(),
        // The bell needs an absolute HTTPS image. Its base is the same local gateway as the link.
        item_images: settings
            .market
            .marketplace_base_url
            .strip_suffix("/shop")
            .filter(|origin| origin.starts_with("https://"))
            .map(str::to_owned)
            .or_else(|| settings.item_image_base_url.clone()),
        items_mirror_enabled: false,
        trade_chains: (11155111, 80002),
    }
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
    let links = sale_links(&state.settings);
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

fn local_market(
    port: u16,
    purchase: bool,
    picture: bool,
    trades: bool,
    links: &str,
) -> market::Settings {
    let base = format!("http://127.0.0.1:{port}");
    let amoy = format!("{base}/amoy");
    let eth = format!("{base}/sepolia");
    let mut cfg = market::Settings::for_tests();
    cfg.eth_network = "sepolia".into();
    if picture {
        // Cards add a width query to absolute images. The fixture serves only the original.
        cfg.item_image_base_url = Some(String::new());
    }
    // This node owns its trade book. The outer routes restrict each write.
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
        // The parent of the LAND deployment is cached. It also precedes the bid contract.
        start_block_ethereum: trades.then_some(land::LAND_START_BLOCK_SEPOLIA),
        window_blocks: 60_000_000,
        ..Default::default()
    };

    cfg.market.marketplace_base_url = format!("{links}/shop");
    cfg.land_image_base_url = links.to_string();
    cfg.content_public_url = format!("{links}/content/");
    cfg.profile_images_public_url = format!("{links}/profile-images/");
    cfg
}

async fn book_size(pool: &sqlx::PgPool, count: i64) -> anyhow::Result<()> {
    ensure!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM shop.trades")
            .fetch_one(pool)
            .await?
            == count
    );
    Ok(())
}

/// The trades and the publications a case declares. Every other count is refused.
fn trade_counts(trades: &str, publications: &str) -> anyhow::Result<(usize, usize)> {
    match (trades, publications) {
        // One relayed call and no trade.
        ("0", "1") => Ok((0, 1)),
        ("1", "1") => Ok((1, 1)),
        ("1", "2") => Ok((1, 2)),
        ("2", "3") => Ok((2, 3)),
        _ => anyhow::bail!("unexpected trade counts"),
    }
}

/// The unused one-use tickets, one for each trade the case stores, and how many were used.
#[derive(Default)]
struct Book {
    tickets: std::collections::VecDeque<String>,
    stored: i64,
}
type SharedBook = Arc<tokio::sync::Mutex<Book>>;

/// The Credits of one local purchase. Only the state at the desk has the signer's key.
struct Till {
    state: Arc<credits::State>,
    desk: tokio::sync::Mutex<Option<Desk>>,
    /// The writes still to come, in order, each one once.
    writes: tokio::sync::Mutex<std::collections::VecDeque<&'static str>>,
}

const AUTHORIZE: &str = "/shop-api/v1/credit-authorizations/batch";
const CREDIT_WRITES: [&str; 3] = [
    "/credits/topup/mock-card",
    AUTHORIZE,
    "/shop-api/v1/credit-authorizations/submitted",
];

/// Why a pass isn't the whole one that the case needs. One that ran out of its request budget, or didn't publish, still answers `Ok`.
fn pass_problem(pass: &credits::usage::PassOutcome, spent: usize) -> Option<&'static str> {
    if pass.paused {
        Some("the pass over spent Credits was paused")
    } else if !pass.published {
        Some("the pass over spent Credits did not publish")
    } else if (pass.consumed, pass.failed, pass.deferred) != (spent, 0, 0) {
        Some("the pass found another number of spent Credits")
    } else {
        None
    }
}

/// A state with the signer's key, which is wiped when this is dropped.
struct Desk(Arc<credits::State>);

impl Desk {
    /// Whether the key is gone. It stays only while a router still shares the state.
    fn wipe(&mut self) -> bool {
        Arc::get_mut(&mut self.0).is_some_and(|state| {
            drop(
                state
                    .settings
                    .credits_signer_key
                    .take()
                    .map(zeroize::Zeroizing::new),
            );
            true
        })
    }
}

impl Drop for Desk {
    fn drop(&mut self) {
        self.wipe();
    }
}

fn credits_settings(rpc: &str, manager: &str, from: u64) -> anyhow::Result<credits::Settings> {
    let mut settings = credits::Settings::parse(credits::RawSettings {
        writes_enabled: true,
        mock_card: true,
        credits_onchain_authorize_enabled: true,
        credits_manager_contract: Some(manager.into()),
        usage_chain_id: credits::usage::CHAIN_AMOY,
        usage_start_block: Some(from),
        ..Default::default()
    })?;
    // `parse` takes only a public https address, and this index reads the local fork.
    settings.usage.enabled = true;
    settings.usage.rpc_url = Some(rpc.into());
    Ok(settings)
}

impl Till {
    fn open(
        market: &Arc<market::MarketplaceState>,
        mut settings: credits::Settings,
        key: String,
    ) -> Self {
        let price = Arc::new(catalyst_price::State::new(
            market.pool.clone(),
            market.http.clone(),
            catalyst_price::Settings::for_tests(),
        ));
        let state = |settings| {
            Arc::new(credits::State::new(
                market.pool.clone(),
                market.http.clone(),
                settings,
                credits::Sources {
                    market: Some(market.clone()),
                    price: Some(price.clone()),
                },
                None,
            ))
        };
        let open = state(settings.clone());
        settings.credits_signer_key = Some(key);
        Self {
            state: open,
            desk: tokio::sync::Mutex::new(Some(Desk(state(settings)))),
            writes: tokio::sync::Mutex::new(CREDIT_WRITES.into()),
        }
    }

    /// Reads the fork's spent credits, and takes exactly `spent` of them from the balance.
    async fn settle(&self, spent: usize) -> anyhow::Result<()> {
        let problem = match self.state.usage.run_pass_for_tests().await {
            Ok(pass) => pass_problem(&pass, spent),
            Err(_) => Some("the pass over spent Credits failed"),
        };
        if let Some(problem) = problem {
            #[expect(
                clippy::print_stdout,
                reason = "The launcher shows these fixed reasons, and nothing else that this server says"
            )]
            {
                println!("stopped: {problem}");
            }
            anyhow::bail!(problem);
        }
        Ok(())
    }

    /// Whether this is the next write. A wrong one doesn't use it up.
    async fn takes(&self, path: &str) -> bool {
        let mut writes = self.writes.lock().await;
        let next = writes.front() == Some(&path);
        if next {
            writes.pop_front();
        }
        next
    }

    /// The run's one credit. The signer's key is gone before the answer leaves.
    async fn authorize(
        &self,
        req: axum::extract::Request,
    ) -> Result<axum::response::Response, axum::http::StatusCode> {
        use axum::http::StatusCode;
        use tower::ServiceExt;
        let mut desk = self.desk.lock().await.take().ok_or(StatusCode::FORBIDDEN)?;
        let (parts, body) = axum::Router::new()
            .nest("/shop-api", credits::shop_router(desk.0.clone()))
            .oneshot(req)
            .await
            .unwrap_or_else(|never| match never {})
            .into_parts();
        let bytes = axum::body::to_bytes(body, 8192)
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        if !desk.wipe() {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        Ok(axum::response::Response::from_parts(
            parts,
            axum::body::Body::from(bytes),
        ))
    }
}

/// The local index has one collection with one item, made by the case's creator. Create writes them to the Builder's
/// own tables when a creator publishes, and nobody published these there.
async fn seed_builder(pool: &sqlx::PgPool) -> anyhow::Result<String> {
    let mut tx = pool.begin().await?;
    let creators: Vec<String> = sqlx::query_scalar(
        "INSERT INTO builder.collections (id, name, eth_address, contract_address)
         SELECT gen_random_uuid(), name, creator, contract_address FROM shop.collections WHERE network = 'matic'
         RETURNING eth_address",
    )
    .fetch_all(&mut *tx)
    .await?;
    let [creator] = creators.as_slice() else {
        anyhow::bail!("expected one local collection");
    };
    let items = sqlx::query(
        r#"INSERT INTO builder.items (id, collection_id, eth_address, name, type, rarity, blockchain_item_id, data)
         SELECT gen_random_uuid(), c.id, c.eth_address, i.name, 'wearable', i.rarity, i.item_id::text, '{"wearable":{"category":"hat"}}'::json
         FROM shop.items i JOIN builder.collections c ON c.contract_address = i.contract_address
         WHERE i.network = 'matic'"#,
    )
    .execute(&mut *tx)
    .await?;
    ensure!(items.rows_affected() == 1, "expected one local item");
    tx.commit().await?;
    Ok(creator.clone())
}

/// Only the two lists that My store asks for: what `creator` published, and its items.
fn only_own_lists(app: axum::Router, creator: &str) -> axum::Router {
    let own = format!("/builder-api/v1/{creator}");
    let lists = [
        format!("{own}/collections?is_published=true"),
        format!("{own}/items"),
    ];
    app.layer(axum::middleware::from_fn(
        move |req: axum::extract::Request, next: axum::middleware::Next| {
            let own = req.method() == axum::http::Method::GET
                && req.uri().authority().is_none()
                && req
                    .uri()
                    .path_and_query()
                    .is_some_and(|asked| lists.iter().any(|list| list == asked.as_str()));
            async move {
                if own {
                    Ok(next.run(req).await)
                } else {
                    Err(axum::http::StatusCode::FORBIDDEN)
                }
            }
        },
    ))
}

/// The node's own Builder, over this run's database, with its writes off and none of its jobs started.
async fn builder_reads(
    state: &market::MarketplaceState,
    root: &std::path::Path,
) -> anyhow::Result<axum::Router> {
    let blobs = Arc::new(catalyst_storage::Storage::from_config(&root.join("blobs")).await?);
    let settings = catalyst_builder::Settings::parse(catalyst_builder::RawSettings {
        eth_network: Some("sepolia".into()),
        writes_enabled: false,
        ..Default::default()
    })?;
    let builder = catalyst_builder::State::new(
        state.pool.clone(),
        blobs.clone(),
        blobs.denylist().clone(),
        state.http.clone(),
        catalyst_builder::guarded_client()?,
        Some(state.index.clone()),
        None,
        Arc::default(),
        settings,
    )?;
    let creator = seed_builder(&state.pool).await?;
    let app = axum::Router::new().nest("/builder-api", catalyst_builder::router(Arc::new(builder)));
    Ok(only_own_lists(app, &creator))
}

fn trade_route(app: axum::Router, pool: sqlx::PgPool, book: SharedBook) -> axum::Router {
    app.layer(axum::middleware::from_fn(move |req, next| {
        store_trade(req, next, pool.clone(), book.clone())
    }))
}

async fn store_trade(
    mut req: axum::extract::Request,
    next: axum::middleware::Next,
    pool: sqlx::PgPool,
    book: SharedBook,
) -> Result<axum::response::Response, axum::http::StatusCode> {
    use axum::http::{Method, StatusCode};
    if req.method() != Method::POST || req.uri().path() != "/shop-api/v1/trades" {
        return Ok(next.run(req).await);
    }
    let mut book = book.try_lock().map_err(|_| StatusCode::FORBIDDEN)?;
    if req.uri().authority().is_some()
        || req.uri().query().is_some()
        || book.tickets.is_empty()
        || req.headers().get_all("x-local-proof").iter().count() != 1
        || req
            .headers_mut()
            .remove("x-local-proof")
            .as_ref()
            .and_then(|v| v.to_str().ok())
            != book.tickets.front().map(String::as_str)
    {
        return Err(StatusCode::FORBIDDEN);
    }
    book.tickets.pop_front();
    let prior = book.stored;
    book.stored += 1;
    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, 8192)
        .await
        .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
    book_size(&pool, prior)
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let res = next
        .run(axum::extract::Request::from_parts(
            parts,
            axum::body::Body::from(bytes),
        ))
        .await;
    if res.status() != StatusCode::CREATED {
        return Ok(res);
    }
    book_size(&pool, prior + 1)
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let (parts, body) = res.into_parts();
    let bytes = axum::body::to_bytes(body, 8192)
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let row: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let id = row["data"]["id"]
        .as_str()
        .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let found = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM shop.trades WHERE id::text=$1 AND mirrored_from IS NULL)",
    )
    .bind(id)
    .fetch_one(&pool)
    .await
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    if !found {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    Ok(axum::response::Response::from_parts(
        parts,
        axum::body::Body::from(bytes),
    ))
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
    let counts = match std::env::var("TRADES") {
        Ok(count) => Some(trade_counts(&count, &std::env::var("PUBLICATIONS")?)?),
        Err(_) => None,
    };
    let trades = counts.is_some();
    let stores = counts.map_or(0, |(stored, _)| stored);
    ensure!(!trades || purchase);
    // The CreditsManager, and the first block after the fork's saved one.
    let manager = match std::env::var("CREDITS_MANAGER") {
        Ok(manager) => Some((manager, std::env::var("CREDITS_FROM")?.parse::<u64>()?)),
        Err(_) => None,
    };
    ensure!(manager.is_none() || (trades && stores == 0));
    let links = if trades {
        let n = self::port(&std::env::var("GATEWAY_PORT")?)?;
        format!("https://127.0.0.1:{n}")
    } else {
        base.clone()
    };
    let cfg = local_market(
        port,
        purchase,
        trades || std::env::var("LOCAL_PICTURE").is_ok_and(|v| v == "1"),
        trades,
        &links,
    );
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
                    mirrors::run_tick(&other, Mirror::Items, &ctx).await?;
                    if trades {
                        // Even a bid query for one token checks LAND when it spans both networks.
                        let mut settings = land::Settings::for_network(
                            "sepolia",
                            other.settings.eth_rpc_url.clone(),
                        )
                        .context("missing LAND network")?;
                        settings.index_enabled = true;
                        let registry = land::LandAuthzState::new(
                            other.pool.clone(),
                            other.http.clone(),
                            settings,
                        );
                        land::indexer::run_pass(&registry, &ctx).await?;
                        ensure!(registry.ready().await.is_some(), "unpublished LAND");
                    }
                    Ok::<_, anyhow::Error>(())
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
    if trades {
        let filters =
            market::bids::parse_filters(&[]).map_err(|_| anyhow::anyhow!("bid filters"))?;
        let (rows, total) = market::bids::list_bids(&state, &filters)
            .await
            .map_err(|_| anyhow::anyhow!("bid book unavailable"))?;
        ensure!(rows.is_empty() && total == 0, "bid book is not empty");
    }
    if purchase {
        check_publication(&state, &amoy).await?;
    }
    let mut book = Book::default();
    let mut passes = std::collections::VecDeque::new();
    let mut till = None;
    let (ticket, polygon, relayer_private_key) = if let Some((write, split)) = ports {
        use std::io::Read;
        use std::os::{fd::AsFd, unix::fs::FileTypeExt};
        let mut bytes = zeroize::Zeroizing::new([0; 96]);
        let mut input = std::fs::File::from(std::io::stdin().as_fd().try_clone_to_owned()?);
        let kind = input.metadata()?.file_type();
        ensure!(kind.is_fifo() || kind.is_socket());
        if let Some((stored, published)) = counts {
            for i in 0..stored + published - 1 {
                let mut extra = zeroize::Zeroizing::new([0; 32]);
                input.read_exact(&mut *extra)?;
                let list = if i < stored {
                    &mut book.tickets
                } else {
                    &mut passes
                };
                list.push_back(hex::encode(*extra));
            }
        }
        input.read_exact(&mut *bytes)?;
        if let Some((manager, from)) = &manager {
            let mut signer = zeroize::Zeroizing::new([0; 32]);
            input.read_exact(&mut *signer)?;
            ensure!(signer[..] != bytes[64..]);
            let settings = credits_settings(&amoy, manager, *from)?;
            till = Some(Arc::new(Till::open(
                &state,
                settings,
                hex::encode(signer.as_slice()),
            )));
        }
        ensure!(input.read(&mut [0])? == 0);
        let ticket = hex::encode(&bytes[..32]);
        let url = split_rpc(state.http.clone(), amoy.clone(), write, split, &ticket).await?;
        let publication = hex::encode(&bytes[32..64]);
        if purchase {
            passes.push_back(publication);
        }
        let all: std::collections::HashSet<_> = book
            .tickets
            .iter()
            .chain(&passes)
            .chain([&ticket])
            .collect();
        ensure!(all.len() == book.tickets.len() + passes.len() + 1);
        let relay = hex::encode(&bytes[64..]);
        (ticket, url, Some(relay))
    } else {
        (String::new(), amoy.clone(), None)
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
    let mut shop = market::market_router(state.clone()).merge(mana::shop_router(Arc::new(quotes)));
    let mut app = market::router(state.clone());
    if let Some(till) = &till {
        // The node signs no credit before this index is published.
        till.settle(0).await?;
        shop = shop.merge(credits::shop_router(till.state.clone()));
        app = app.nest("/credits", credits::router(till.state.clone()));
    }
    if std::env::var("BUILDER").is_ok_and(|value| value == "1") {
        ensure!(stores == 1);
        app = app.merge(builder_reads(&state, &root).await?);
    }
    let app = app
        .nest("/shop-api", shop)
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
    let book = Arc::new(tokio::sync::Mutex::new(book));
    let app = trade_route(app, state.pool.clone(), book.clone());
    let passes = Arc::new(tokio::sync::Mutex::new(passes));
    let app = app.layer(axum::middleware::from_fn(
        move |req: axum::extract::Request, next: axum::middleware::Next| {
            let ticket = ticket.clone();
            let state = state.clone();
            let holdings = holdings.clone();
            let passes = passes.clone();
            let book = book.clone();
            let amoy = amoy.clone();
            let till = till.clone();
            async move {
                use axum::http::{Method, StatusCode};
                if req.uri().path().starts_with("/local/") {
                    let fail = |_| StatusCode::SERVICE_UNAVAILABLE;
                    let mut passes = passes.try_lock().map_err(fail)?;
                    let ticket = passes.pop_front().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
                    let (parts, body) = req.into_parts();
                    let bytes = axum::body::to_bytes(body, 64)
                        .await
                        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
                    let head = publication_head(&parts, &bytes, &ticket)
                        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
                    let run = async {
                        if trades {
                            // Each publication follows a stored trade, and the last one follows them all.
                            // Only a case that declares no trade publishes an empty book.
                            let book = book.try_lock()?;
                            ensure!((book.stored > 0) == (stores > 0));
                            ensure!(!passes.is_empty() || book.tickets.is_empty());
                            book_size(&state.pool, book.stored).await?;
                        }
                        ensure!(fork_head(&state, &amoy).await? == head);
                        publish(&state, &holdings, ChainNet::Matic, &amoy).await?;
                        check_publication(&state, &amoy).await?;
                        if let Some(till) = &till {
                            till.settle(1).await?;
                        }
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
                } else if trades
                    && req.uri().path() == "/shop-api/v1/trades"
                    && req.method() == Method::POST
                {
                    return Ok(next.run(req).await);
                } else if let Some(till) = &till
                    && req.method() == Method::POST
                    && CREDIT_WRITES.contains(&req.uri().path())
                {
                    if req.uri().query().is_some() || !till.takes(req.uri().path()).await {
                        return Err(StatusCode::FORBIDDEN);
                    }
                    if req.uri().path() == AUTHORIZE {
                        return till.authorize(req).await;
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
fn only_a_whole_pass_with_the_exact_count_goes_on() {
    use credits::usage::PassOutcome;
    let whole = PassOutcome {
        consumed: 1,
        published: true,
        ..Default::default()
    };
    assert_eq!(pass_problem(&whole, 1), None);
    assert!(pass_problem(&whole, 0).is_some_and(|p| p.contains("another number")));
    for (change, reason) in [
        ((|p| p.paused = true) as fn(&mut PassOutcome), "was paused"),
        (|p| p.published = false, "did not publish"),
        (|p| p.consumed = 2, "another number"),
        (|p| p.failed = 1, "another number"),
        (|p| p.deferred = 1, "another number"),
    ] {
        let mut pass = PassOutcome {
            consumed: 1,
            published: true,
            ..Default::default()
        };
        change(&mut pass);
        assert!(pass_problem(&pass, 1).is_some_and(|p| p.contains(reason)));
    }
}

#[test]
fn a_case_stores_and_publishes_only_its_declared_counts() {
    for (trades, publications, counts) in [
        ("0", "1", (0, 1)),
        ("1", "1", (1, 1)),
        ("1", "2", (1, 2)),
        ("2", "3", (2, 3)),
    ] {
        assert_eq!(trade_counts(trades, publications).ok(), Some(counts));
    }
    for (trades, publications) in [
        ("0", "0"),
        ("0", "2"),
        ("0", "3"),
        ("1", "0"),
        ("1", "3"),
        ("2", "1"),
        ("2", "2"),
        ("3", "4"),
        ("", ""),
        ("01", "1"),
    ] {
        assert!(trade_counts(trades, publications).is_err());
    }
}

#[tokio::test]
async fn the_builder_answers_only_its_creators_two_lists() -> anyhow::Result<()> {
    use axum::http::{Method, Request, StatusCode};
    use tower::ServiceExt;
    let creator = format!("0x{}", "1".repeat(40));
    let other = format!("0x{}", "2".repeat(40));
    let all = axum::Router::new().route(
        "/builder-api/{*path}",
        axum::routing::any(|| async { "reached" }),
    );
    let app = only_own_lists(all, &creator);
    let ask = |method: Method, path: String| {
        let app = app.clone();
        async move {
            let req = Request::builder()
                .method(method)
                .uri(path)
                .body(axum::body::Body::empty())?;
            anyhow::Ok(app.oneshot(req).await?.status())
        }
    };
    let own = format!("/builder-api/v1/{creator}");
    let lists = [
        format!("{own}/collections?is_published=true"),
        format!("{own}/items"),
    ];
    for path in &lists {
        assert_eq!(ask(Method::GET, path.clone()).await?, StatusCode::OK);
        for method in [Method::HEAD, Method::POST, Method::PUT, Method::DELETE] {
            assert_eq!(ask(method, path.clone()).await?, StatusCode::FORBIDDEN);
        }
    }
    for path in [
        format!("{own}/collections"),
        format!("{own}/collections?is_published=false"),
        format!("{own}/collections?is_published=true&page=1"),
        format!("{own}/items?page=1"),
        format!("{own}/items/"),
        format!("/builder-api/v1/{other}/items"),
        format!("/builder-api/v1/{other}/collections?is_published=true"),
        "/builder-api/ping".into(),
        "/builder-api/v1/curations".into(),
        "/builder-api/v1/collections/curation".into(),
        "/builder-api/v1/storage/contents/one".into(),
    ] {
        assert_eq!(ask(Method::GET, path).await?, StatusCode::FORBIDDEN);
    }
    Ok(())
}

#[cfg(test)]
fn test_credits(key: Option<&str>) -> anyhow::Result<Arc<credits::State>> {
    let manager = format!("0x{}", "1".repeat(40));
    let mut settings = credits_settings("http://127.0.0.1:4100/amoy", &manager, 101)?;
    settings.credits_signer_key = key.map(Into::into);
    Ok(Arc::new(credits::State::new(
        sqlx::postgres::PgPoolOptions::new()
            .connect_lazy_with(sqlx::postgres::PgConnectOptions::new()),
        Outbound::for_tests(),
        settings,
        credits::Sources {
            market: None,
            price: None,
        },
        None,
    )))
}

#[tokio::test]
async fn the_credits_key_is_wiped_once_no_router_shares_it() -> anyhow::Result<()> {
    let mut desk = Desk(test_credits(Some("test-only"))?);
    let router = credits::shop_router(desk.0.clone());
    assert!(!desk.wipe() && desk.0.settings.credits_signer_key.is_some());
    drop(router);
    assert!(desk.wipe() && desk.0.settings.credits_signer_key.is_none());
    Ok(())
}

#[tokio::test]
async fn a_credits_case_writes_each_route_once_and_in_order() -> anyhow::Result<()> {
    let till = Till {
        state: test_credits(None)?,
        desk: tokio::sync::Mutex::new(None),
        writes: tokio::sync::Mutex::new(CREDIT_WRITES.into()),
    };
    assert!(till.state.settings.credits_signer_key.is_none());
    for (i, path) in CREDIT_WRITES.iter().enumerate() {
        for other in CREDIT_WRITES.iter().skip(i + 1) {
            assert!(!till.takes(other).await);
        }
        assert!(
            !till
                .takes("/shop-api/v1/credit-authorizations/cancel")
                .await
        );
        assert!(till.takes(path).await && !till.takes(path).await);
    }
    // No desk is left, so no credit is signed.
    let again = axum::extract::Request::post(AUTHORIZE).body(axum::body::Body::empty())?;
    assert_eq!(
        till.authorize(again).await.err(),
        Some(axum::http::StatusCode::FORBIDDEN)
    );
    Ok(())
}

#[test]
fn only_trade_notices_need_the_absolute_thumbnail() {
    use market::collections_fold::{IMAGE_BASE_AMOY, item_image_url};
    let gateway = "https://127.0.0.1:4200";
    let market = local_market(4100, true, true, true, gateway);
    let links = sale_links(&market);
    let pointer = "urn:decentraland:amoy:collections-v2:fixture:0/thumbnail";
    let stored = format!("{IMAGE_BASE_AMOY}/{pointer}");
    let expected = format!("{gateway}/lambdas/collections/contents/{pointer}");
    assert_eq!(
        item_image_url(links.item_images.as_deref(), stored.clone()),
        expected
    );
    assert_eq!(
        market.item_image(stored.clone()),
        format!("/lambdas/collections/contents/{pointer}")
    );
    let ordinary = local_market(4100, true, true, false, "http://127.0.0.1:4100");
    assert_eq!(
        ordinary.item_image(stored),
        format!("/lambdas/collections/contents/{pointer}")
    );
}

#[test]
fn the_unfiltered_bid_book_covers_both_networks_from_the_cached_anchor() {
    use chain_walk::ChainIndex;
    let ordinary = local_market(4100, true, false, false, "");
    assert_eq!(ordinary.market.indexes.start_block_ethereum, None);
    let trade = local_market(4100, true, true, true, "");
    let start = trade.market.indexes.start_block_ethereum;
    assert_eq!(start, Some(3_831_219));
    assert!(start.is_some_and(|n| n <= market::sales_index::SEPOLIA.start_block()));
    assert_eq!(trade.market.indexes.start_block_matic, None);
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

#[cfg(test)]
mod trade_tests {
    use super::*;
    use alloy::signers::{SignerSync, local::PrivateKeySigner};
    use axum::{
        Json,
        body::Body,
        http::{Request, StatusCode},
    };
    use serde_json::{Value, json};
    use tower::ServiceExt;

    struct Scratch(std::path::PathBuf, std::process::Child);
    impl Drop for Scratch {
        fn drop(&mut self) {
            if !std::process::Command::new("pg_ctl")
                .current_dir(&self.0)
                .args(["-D", "pg", "-m", "fast", "-t", "10", "stop"])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
            {
                let _ = self.1.kill();
            }
            let _ = self.1.wait();
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    async fn database() -> anyhow::Result<(Scratch, sqlx::PgPool)> {
        use std::{
            os::unix::fs::DirBuilderExt,
            process::{Command, Stdio},
        };
        let root = std::env::temp_dir().canonicalize()?.join(format!(
            "trade-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..12]
        ));
        std::fs::DirBuilder::new().mode(0o700).create(&root)?;
        let cmd = |program| {
            let mut c = Command::new(program);
            c.env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap_or_default())
                .env("LC_ALL", "C")
                .current_dir(&root)
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            c
        };
        ensure!(
            cmd("initdb")
                .stderr(Stdio::inherit())
                .args([
                    "-D",
                    "pg",
                    "-U",
                    "forktest",
                    "--auth-local=trust",
                    "--auth-host=reject",
                    "--encoding=UTF8"
                ])
                .status()?
                .success()
        );
        let child = cmd("postgres")
            .args(["-D", "pg", "-k"])
            .arg(&root)
            .args(["-c", "listen_addresses="])
            .spawn()?;
        let scratch = Scratch(root, child);
        for _ in 0..200 {
            if scratch.0.join(".s.PGSQL.5432").exists() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(5)
            .connect_with(
                sqlx::postgres::PgConnectOptions::new()
                    .socket(&scratch.0)
                    .username("forktest")
                    .database("postgres")
                    .ssl_mode(sqlx::postgres::PgSslMode::Disable),
            )
            .await?;
        sqlx::query("CREATE COLLATION IF NOT EXISTS pg_catalog.\"en_US.utf8\" (provider=libc, locale='en_US.UTF-8')").execute(&pool).await?;
        catalyst_db::apply_schema(&pool).await?;
        catalyst_db::bootstrap(&pool).await?;
        Ok((scratch, pool))
    }

    fn signed(wallet: &PrivateKeySigner, nft: &str, bid: bool) -> anyhow::Result<Request<Body>> {
        use market::listings;
        let now = chrono::Utc::now();
        let address = format!("{:#x}", wallet.address());
        let token = json!({"assetType":3,"contractAddress":nft,"tokenId":"1","extra":""});
        let money = json!({"assetType":1,"contractAddress":listings::mana_token(80002),"amount":"1000000000000000000","extra":""});
        let (sent, mut received) = if bid { (money, token) } else { (token, money) };
        received["beneficiary"] = json!(address);
        let mut trade = json!({"signer":address, "signature":"", "chainId":80002, "network":"MATIC",
            "type":if bid {"bid"} else {"public_nft_order"}, "sent":[sent], "received":[received],
            "checks":{"uses":1,"effective":now.timestamp_millis(),"expiration":(now+chrono::Duration::days(30)).timestamp_millis(),
            "salt":format!("0x{:064x}",uuid::Uuid::new_v4().as_u128()),"contractSignatureIndex":0,"signerSignatureIndex":0,"allowedRoot":"0x","externalChecks":[]}});
        let hash = listings::signing_hash(
            &serde_json::from_value(trade.clone())?,
            &listings::offchain_marketplace_v3(80002).context("market")?,
        )
        .map_err(|_| anyhow::anyhow!("invalid fixture"))?;
        trade["signature"] = json!(wallet.sign_hash_sync(&hash)?.to_string());
        let metadata = json!({"intent":"dcl:create-trade","signer":"dcl:marketplace"}).to_string();
        let stamp = now.timestamp_millis();
        let payload = format!("post:/v1/trades:{stamp}:{metadata}");
        let mut entity = json!({"type":"ECDSA_SIGNED_ENTITY", "payload":payload});
        entity["signature"] = json!(wallet.sign_message_sync(payload.as_bytes())?.to_string());
        Ok(Request::post("/shop-api/v1/trades")
            .header("content-type", "application/json")
            .header("x-local-proof", "trade")
            .header("x-identity-timestamp", stamp.to_string())
            .header("x-identity-metadata", metadata)
            .header(
                "x-identity-auth-chain-0",
                json!({"type":"SIGNER","payload":address,"signature":""}).to_string(),
            )
            .header("x-identity-auth-chain-1", entity.to_string())
            .body(Body::from(trade.to_string()))?)
    }

    #[tokio::test]
    async fn signed_trade_writes_only_the_local_book_and_inbox() -> anyhow::Result<()> {
        for bid in [false, true] {
            for trap in [false, true] {
                let (_db, pool) = database().await?;
                let owner = PrivateKeySigner::random();
                let seller = format!("{:#x}", owner.address());
                let nft = format!("{:#x}", PrivateKeySigner::random().address());
                let buyer = PrivateKeySigner::random();
                sqlx::query("INSERT INTO shop.collections (testnet_verified,network,contract_address,chain_id,name,creator,owner,urn,is_completed,is_approved,is_editable,created_at,updated_at,reviewed_at,mirrored_at)
                  VALUES (true,'matic',$1,80002,'fixture',$2,$2,'urn:fixture',true,true,false,1,1,1,now())").bind(&nft).bind(&seller).execute(&pool).await?;
                sqlx::query("INSERT INTO shop.items (testnet_verified,network,contract_address,item_id,chain_id,item_type,urn,creator,rarity,total_supply,max_supply,available,price,name,category,created_at,updated_at,reviewed_at,mirrored_at)
                  VALUES (true,'matic',$1,0,80002,'wearable_v2','urn:fixture:0',$2,'rare',1,9,1,1,'hat','hat',1,1,1,now())").bind(&nft).bind(&seller).execute(&pool).await?;
                sqlx::query("INSERT INTO shop.nft (network,contract_address,token_id,owner,item_id,issued_id,minted_block,minted_at,transferred_block,transferred_log,transferred_at)
                  VALUES ('matic',$1,1,$2,0,1,1,1,1,0,1)").bind(&nft).bind(&seller).execute(&pool).await?;
                if trap && bid {
                    sqlx::query("INSERT INTO social.subscriptions(address,email) VALUES ($1,$2)")
                        .bind(&seller)
                        .bind(["fixture", "example.test"].join("@"))
                        .execute(&pool)
                        .await?;
                }
                let sink = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
                let addr = sink.local_addr()?;
                let control = tokio::net::TcpStream::connect(addr).await?;
                drop(sink.accept().await?);
                drop(control);
                let base = format!("http://{addr}");
                let listen = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
                let rpc_port = listen.local_addr()?.port();
                let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
                let log = seen.clone();
                let owner_word = owner.address().into_word();
                let rpc = axum::Router::new().route(
                    "/amoy",
                    axum::routing::post(move |Json(q): Json<Value>| {
                        let log = log.clone();
                        async move {
                            let data = q["params"][0]["data"].as_str().unwrap_or_default();
                            let result = if q["method"] == "eth_chainId" {
                                "0x13882".into()
                            } else if data.starts_with("0x6352211e") {
                                format!("0x{:064x}", owner_word)
                            } else {
                                format!("0x{}", "00".repeat(160))
                            };
                            if let Ok(mut requests) = log.lock() {
                                requests.push(q.clone());
                            }
                            Json(json!({"jsonrpc":"2.0","id":q["id"],"result":result}))
                        }
                    }),
                );
                let server = tokio::spawn(async move { axum::serve(listen, rpc).await });
                let mut cfg = local_market(rpc_port, true, true, true, &base);
                market::catalog::install_served_chains(&cfg.market.indexes);
                if trap {
                    cfg.profile_cdn_base_url = Some(base.clone());
                    cfg.nft_worker_base_url = Some(base.clone());
                }
                let state = Arc::new(market::MarketplaceState::new(
                    pool.clone(),
                    Outbound::for_tests(),
                    cfg,
                ));
                state.index.allow_loopback_for_tests();
                state.set_marketplace_features(true);
                let app =
                    axum::Router::new().nest("/shop-api", market::market_router(state.clone()));
                let app = trade_route(
                    app,
                    pool.clone(),
                    Arc::new(tokio::sync::Mutex::new(Book {
                        tickets: ["trade".into()].into(),
                        stored: 0,
                    })),
                );
                let signer = if bid { &buyer } else { &owner };
                let mut bad = signed(signer, &nft, bid)?;
                bad.headers_mut().remove("x-local-proof");
                assert_eq!(
                    app.clone().oneshot(bad).await?.status(),
                    StatusCode::FORBIDDEN
                );
                let run = async {
                    let reply = app.clone().oneshot(signed(signer, &nft, bid)?).await?;
                    let status = reply.status();
                    let body = axum::body::to_bytes(reply.into_body(), 8192).await?;
                    let row: Value = serde_json::from_slice(&body)?;
                    ensure!(status == StatusCode::CREATED, "unexpected status {status}");
                    let id = row["data"]["id"].as_str().context("missing ID")?;
                    let reply = app
                        .clone()
                        .oneshot(
                            Request::get(format!("/shop-api/v1/trades/{id}")).body(Body::empty())?,
                        )
                        .await?;
                    ensure!(reply.status() == StatusCode::OK, "trade read failed");
                    let mut stored: Value = serde_json::from_slice(
                        &axum::body::to_bytes(reply.into_body(), 8192).await?,
                    )?;
                    let data = stored["data"].as_object_mut().context("missing trade")?;
                    ensure!(
                        data.remove("status") == Some(json!("unknown")) && stored == row,
                        "different stored trade"
                    );
                    assert_eq!(
                        app.oneshot(signed(signer, &nft, bid)?).await?.status(),
                        StatusCode::FORBIDDEN
                    );
                    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM shop.trades")
                        .fetch_one(&pool)
                        .await?;
                    assert_eq!(count, 1);
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    if bid {
                        let (link,status):(String,String)=sqlx::query_as("SELECT n.metadata->>'link', d.state::text FROM social.notifications n JOIN social.notification_deliveries d ON d.notification_id=n.id WHERE n.type='bid_received' AND n.address=$1").bind(&seller).fetch_one(&pool).await?;
                        assert_eq!(link, format!("{base}/shop/account?section=bids"));
                        assert_eq!(status, if trap { "pending" } else { "skipped" });
                    }
                    Ok::<_, anyhow::Error>(())
                };
                tokio::select! {
                    _=sink.accept()=>anyhow::bail!("unexpected outbound connection"),
                    result=run=>result?,
                }
                server.abort();
                let log = seen.lock().map_err(|_| anyhow::anyhow!("RPC log"))?;
                assert_eq!(log.len(), if bid { 0 } else { 3 });
                if !bid {
                    assert_eq!(log[0]["method"], "eth_call");
                    assert_eq!(log[0]["params"][0]["to"], nft);
                    assert_eq!(log[1]["method"], "eth_chainId");
                    assert_eq!(log[2]["method"], "eth_call");
                    assert_eq!(log[0]["params"][0]["data"], format!("0x6352211e{:064x}", 1));
                    let book: Value = serde_json::from_str(include_str!(concat!(
                        env!("DCL_ONE_ROOT"),
                        "/services/catalyst/shop/src/evm/addresses.json"
                    )))?;
                    let selector = alloy_primitives::keccak256("orderByAssetId(address,uint256)");
                    assert_eq!(
                        log[2]["params"][0]["to"],
                        book["amoy"]["MarketplaceV2"]
                            .as_str()
                            .context("missing book")?
                            .to_lowercase()
                    );
                    assert_eq!(
                        log[2]["params"][0]["data"],
                        format!(
                            "0x{}{:0>64}{:064x}",
                            hex::encode(&selector[..4]),
                            &nft[2..],
                            1
                        )
                    );
                }
            }
        }
        Ok(())
    }
}

#[tokio::test]
async fn split_listener_refuses_the_clock_before_forwarding() -> anyhow::Result<()> {
    let pick = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    let split = pick.local_addr()?.port();
    drop(pick);
    let http = Outbound::for_tests();
    let url = split_rpc(http.clone(), "http://127.0.0.1:1".into(), 1, split, "test").await?;
    for method in ["evm_mine", "evm_setNextBlockTimestamp"] {
        let reply = http
            .post(&url)
            .json(&serde_json::json!({"method":method}))
            .send()
            .await?;
        assert_eq!(reply.status().as_u16(), 403);
    }
    Ok(())
}
