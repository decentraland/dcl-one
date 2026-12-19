//! The authorization matrix of the item file routes (`GET` and `HEAD
//! /v1/storage/contents/:hash`, `GET .../exists`) under both mounts: every
//! caller kind against every file state, then the same table with the copy
//! stale, with no complete pass and with the committee source down. A
//! refusal answers exactly what a hash nobody uploaded answers, headers and
//! body. The preview grant route (`/v1/storage/preview/:grant/contents/:hash`)
//! answers each signer's grant by that signer's role on the granted
//! collection.

#![allow(
    clippy::cast_possible_wrap,
    reason = "test fixtures use small literal values"
)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Request, StatusCode, header};
use sqlx::PgPool;
use tower::ServiceExt;
use uuid::Uuid;

use super::support::{
    FakeCommittee, address, call, fresh_pass, index_without_subgraphs, request, signed,
    temp_storage, unique,
};
use crate::preview_grant::testing::Form;
use crate::storage::Storage;

const MOUNTS: [&str; 2] = ["", "/builder-api"];
const PROVIDER_ID: &str = "urn:decentraland:matic:collections-thirdparty:files";
const PUBLIC_CACHE: &str = "public,max-age=31536000,immutable";
const PRIVATE_CACHE: &str = "private, no-store";

#[derive(Clone, Copy, Debug, PartialEq)]
enum Caller {
    Anonymous,
    Stranger,
    Owner,
    Manager,
    Committee,
    Provider,
    Namer,
    Uploader,
}
use Caller::*;

const CALLERS: [Caller; 8] = [
    Anonymous, Stranger, Owner, Manager, Committee, Provider, Namer, Uploader,
];

impl Caller {
    fn key(self) -> Option<&'static str> {
        Some(match self {
            Anonymous => return None,
            Stranger => "0x7101010101010101010101010101010101010101010101010101010101010101",
            Owner => "0x7202020202020202020202020202020202020202020202020202020202020202",
            Manager => "0x7303030303030303030303030303030303030303030303030303030303030303",
            Committee => "0x7404040404040404040404040404040404040404040404040404040404040404",
            Provider => "0x7505050505050505050505050505050505050505050505050505050505050505",
            Namer => "0x7606060606060606060606060606060606060606060606060606060606060606",
            Uploader => "0x7707070707070707070707070707070707070707070707070707070707070707",
        })
    }

    fn address(self) -> String {
        self.key().map(address).unwrap_or_default()
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum File {
    Draft,
    OnChain,
    Minted,
    ManagerUploaded,
    ManagerRecordOnly,
    ThirdParty,
    ThirdPartySubmitted,
    CuratedPending,
    CuratedApproved,
    CuratedRejected,
    UncuratedInCurated,
    Unnamed,
    PublishedUnuploaded,
    NobodyUploaded,
    VictimManager,
    VictimCreator,
    CoWriterEdit,
    ImportedThirdParty,
    KeptVideo,
    VideoNamedByOther,
    Unsent,
    UnsentLinked,
    SentBefore,
}
use File::*;

const FILES: [File; 20] = [
    Draft,
    OnChain,
    Minted,
    ManagerUploaded,
    ManagerRecordOnly,
    ThirdParty,
    ThirdPartySubmitted,
    CuratedPending,
    CuratedApproved,
    CuratedRejected,
    UncuratedInCurated,
    Unnamed,
    PublishedUnuploaded,
    NobodyUploaded,
    VictimManager,
    VictimCreator,
    CoWriterEdit,
    ImportedThirdParty,
    KeptVideo,
    VideoNamedByOther,
];

/// Files of published items that hold a file change nobody sent to review.
const CHANGED: [File; 3] = [Unsent, UnsentLinked, SentBefore];

impl File {
    fn public(self) -> bool {
        matches!(
            self,
            OnChain
                | Minted
                | ManagerUploaded
                | ThirdPartySubmitted
                | CuratedPending
                | CuratedApproved
                | CuratedRejected
                | KeptVideo
                | SentBefore
        )
    }

    /// What a grant of the collection naming the file opens for `caller`.
    fn granted(self, caller: Caller) -> bool {
        self.public()
            || match caller {
                Owner => matches!(self, Draft | Unsent),
                Manager => self == Unsent,
                Provider => matches!(self, ThirdParty | UncuratedInCurated | UnsentLinked),
                _ => false,
            }
    }

    /// The decision table.
    fn readable(self, caller: Caller) -> bool {
        self.public()
            || match caller {
                Owner => matches!(
                    self,
                    Draft
                        | ThirdParty
                        | UncuratedInCurated
                        | Unnamed
                        | VictimManager
                        | VictimCreator
                        | CoWriterEdit
                        | ImportedThirdParty
                        | VideoNamedByOther
                        | Unsent
                ),
                Provider => matches!(self, ThirdParty | UncuratedInCurated | UnsentLinked),
                Manager => matches!(self, ManagerRecordOnly | Unsent),
                Uploader => self != NobodyUploaded,
                _ => false,
            }
    }
}

async fn collection(
    pool: &PgPool,
    owner: Caller,
    third_party: bool,
    contract: Option<&str>,
) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO builder.collections (id, name, eth_address, contract_address, third_party_id, urn_suffix) \
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(id)
    .bind(format!("Files {id}"))
    .bind(owner.address())
    .bind(contract)
    .bind(third_party.then_some(PROVIDER_ID))
    .bind(third_party.then(|| format!("{PROVIDER_ID}:{}", id.simple())))
    .execute(pool)
    .await
    .unwrap();
    id
}

async fn copy_row(pool: &PgPool, contract: &str, creator: Caller, managers: &[Caller]) {
    sqlx::query(
        "INSERT INTO shop.collections (network, contract_address, chain_id, name, creator, owner, urn, \
           is_completed, is_approved, is_editable, managers, minters, created_at, updated_at, reviewed_at, mirrored_at) \
         VALUES ('matic', $1, 137, 'Files', $2, $2, 'urn:files', true, false, true, $3, '{}', 1, 1, 1, timezone('UTC', now()))",
    )
    .bind(contract)
    .bind(creator.address())
    .bind(
        managers
            .iter()
            .map(|m| m.address().to_uppercase().replace("0X", "0x"))
            .collect::<Vec<_>>(),
    )
    .execute(pool)
    .await
    .unwrap();
}

/// An item of `owner` naming `hash` as `model.glb`, the name written by
/// `named_by`.
async fn item(
    pool: &PgPool,
    owner: Caller,
    collection: Option<Uuid>,
    minted: bool,
    submitted: bool,
    hash: &str,
    named_by: Caller,
) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO builder.items (id, collection_id, eth_address, name, type, blockchain_item_id, is_published, urn_suffix) \
         VALUES ($1, $2, $3, 'Files item', 'wearable', $4, $5, $6)",
    )
    .bind(id)
    .bind(collection)
    .bind(owner.address())
    .bind(if submitted { Some("files-item") } else { minted.then_some("0") })
    .bind(submitted)
    .bind(submitted.then(|| format!("{PROVIDER_ID}:{}:files-item", id.simple())))
    .execute(pool)
    .await
    .unwrap();
    if submitted {
        curate(pool, id, "pending").await;
    }
    sqlx::query(
        "INSERT INTO builder.item_contents (item_id, file, hash, named_by) VALUES ($1, 'model.glb', $2, $3)",
    )
    .bind(id)
    .bind(hash)
    .bind(named_by.address())
    .execute(pool)
    .await
    .unwrap();
    id
}

/// Submits `item` for curation with `status`, as an imported item curation.
async fn curate(pool: &PgPool, item: Uuid, status: &str) {
    sqlx::query(
        "INSERT INTO builder.item_curations (id, item_id, status, content_hash) VALUES ($1, $2, $3, $4)",
    )
    .bind(Uuid::new_v4())
    .bind(item)
    .bind(status)
    .bind(format!("{}{}", item.simple(), item.simple()))
    .execute(pool)
    .await
    .unwrap();
}

/// A minted item of `owner` that keeps `hash` as its video, the name written
/// by `named_by`, and names nothing in its contents.
async fn video_item(pool: &PgPool, owner: Caller, collection: Uuid, hash: &str, named_by: Caller) {
    sqlx::query(
        "INSERT INTO builder.items (id, collection_id, eth_address, name, type, blockchain_item_id, video, video_named_by) \
         VALUES ($1, $2, $3, 'Files video', 'wearable', '0', $4, $5)",
    )
    .bind(Uuid::new_v4())
    .bind(collection)
    .bind(owner.address())
    .bind(hash)
    .bind(named_by.address())
    .execute(pool)
    .await
    .unwrap();
}

/// Marks `id` as changed since it named only `sent`.
async fn unsent(pool: &PgPool, id: Uuid, sent: Option<&str>) {
    sqlx::query("UPDATE builder.items SET sent_files = $2, thumbnail = 'model.glb' WHERE id = $1")
        .bind(id)
        .bind(sent.into_iter().collect::<Vec<_>>())
        .execute(pool)
        .await
        .unwrap();
}

/// The videos route's mark on the hash's upload record, which an item's
/// `video` needs before the file opens as one.
async fn video_record(pool: &PgPool, hash: &str) {
    sqlx::query("UPDATE builder.uploaded_contents SET video = true WHERE hash = $1")
        .bind(hash)
        .execute(pool)
        .await
        .unwrap();
}

async fn record(pool: &PgPool, hash: &str, size: usize, uploader: Caller) {
    sqlx::query(
        "INSERT INTO builder.uploaded_contents (hash, size, uploaded_by) VALUES ($1, $2, $3)",
    )
    .bind(hash)
    .bind(size as i64)
    .bind(uploader.address())
    .execute(pool)
    .await
    .unwrap();
}

fn contract() -> String {
    format!("0x{}", Uuid::new_v4().simple().to_string()[..20].repeat(2))
}

/// A file in `state` with bytes no other cell uses. Another wallet's draft
/// names its hash without uploading it and a third wallet uploaded the same
/// bytes for its own draft, except where no item names the hash (the third
/// wallet keeps its record) or nobody uploaded it (neither). In the last
/// four states the file is the owner's private draft upload and another
/// wallet writes its name into an item whose writers include the owner.
async fn file(pool: &PgPool, store: &Storage, state: File) -> (String, Vec<u8>) {
    let bytes = unique("item-file");
    let hash = dcl_auth::hash_bytes_v1(&bytes);
    store.store(&hash, bytes.clone().into()).await.unwrap();
    if state != Unnamed {
        item(pool, Namer, None, false, false, &hash, Namer).await;
    }
    if state != NobodyUploaded {
        if state != Unnamed {
            item(pool, Uploader, None, false, false, &hash, Uploader).await;
        }
        record(pool, &hash, bytes.len(), Uploader).await;
    }
    if matches!(
        state,
        VictimManager | VictimCreator | CoWriterEdit | ImportedThirdParty | VideoNamedByOther
    ) {
        item(pool, Owner, None, false, false, &hash, Owner).await;
    }
    let owner_uploads = match state {
        Draft => {
            let c = collection(pool, Owner, false, None).await;
            item(pool, Owner, Some(c), false, false, &hash, Owner).await;
            true
        }
        OnChain | ManagerUploaded | ManagerRecordOnly | PublishedUnuploaded => {
            let contract = contract();
            let c = collection(pool, Owner, false, Some(&contract)).await;
            copy_row(pool, &contract, Owner, &[Manager]).await;
            let writer = if state == ManagerUploaded {
                Manager
            } else {
                Owner
            };
            item(pool, Owner, Some(c), false, false, &hash, writer).await;
            if matches!(state, ManagerUploaded | ManagerRecordOnly) {
                record(pool, &hash, bytes.len(), Manager).await;
            }
            state == OnChain
        }
        Minted => {
            let c = collection(pool, Owner, false, Some(&contract())).await;
            item(pool, Owner, Some(c), true, false, &hash, Owner).await;
            true
        }
        ThirdParty | ThirdPartySubmitted => {
            let c = collection(pool, Provider, true, None).await;
            item(
                pool,
                Owner,
                Some(c),
                false,
                state == ThirdPartySubmitted,
                &hash,
                Owner,
            )
            .await;
            true
        }
        CuratedPending | CuratedApproved | CuratedRejected => {
            let c = collection(pool, Provider, true, None).await;
            let id = item(pool, Owner, Some(c), false, false, &hash, Owner).await;
            sqlx::query("UPDATE builder.items SET urn_suffix = $2 WHERE id = $1")
                .bind(id)
                .bind(format!("{PROVIDER_ID}:{}:files-item", c.simple()))
                .execute(pool)
                .await
                .unwrap();
            let status = match state {
                CuratedPending => "pending",
                CuratedApproved => "approved",
                _ => "rejected",
            };
            curate(pool, id, status).await;
            true
        }
        UncuratedInCurated => {
            let c = collection(pool, Provider, true, None).await;
            let other = unique("curated-sibling");
            let sibling = item(
                pool,
                Owner,
                Some(c),
                false,
                false,
                &dcl_auth::hash_bytes_v1(&other),
                Owner,
            )
            .await;
            curate(pool, sibling, "approved").await;
            item(pool, Owner, Some(c), false, false, &hash, Owner).await;
            true
        }
        Unnamed => true,
        NobodyUploaded => {
            let c = collection(pool, Owner, false, Some(&contract())).await;
            item(pool, Owner, Some(c), true, false, &hash, Owner).await;
            false
        }
        VictimManager | VictimCreator => {
            let contract = contract();
            let c = collection(pool, Stranger, false, Some(&contract)).await;
            if state == VictimManager {
                copy_row(pool, &contract, Stranger, &[Owner]).await;
            } else {
                copy_row(pool, &contract, Owner, &[]).await;
            }
            item(pool, Stranger, Some(c), true, false, &hash, Stranger).await;
            true
        }
        CoWriterEdit => {
            let contract = contract();
            let c = collection(pool, Owner, false, Some(&contract)).await;
            copy_row(pool, &contract, Owner, &[Manager]).await;
            item(pool, Owner, Some(c), true, false, &hash, Manager).await;
            true
        }
        ImportedThirdParty => {
            let c = collection(pool, Provider, true, None).await;
            item(pool, Owner, Some(c), false, true, &hash, Provider).await;
            true
        }
        KeptVideo => {
            let c = collection(pool, Owner, false, Some(&contract())).await;
            video_item(pool, Owner, c, &hash, Owner).await;
            true
        }
        VideoNamedByOther => {
            let contract = contract();
            let c = collection(pool, Stranger, false, Some(&contract)).await;
            copy_row(pool, &contract, Stranger, &[]).await;
            video_item(pool, Stranger, c, &hash, Stranger).await;
            true
        }
        Unsent | SentBefore => {
            let contract = contract();
            // The row's owner is not the chain's creator, so it holds no role.
            let c = collection(pool, Stranger, false, Some(&contract)).await;
            copy_row(pool, &contract, Owner, &[Manager]).await;
            let id = item(pool, Stranger, Some(c), true, false, &hash, Uploader).await;
            let sent = (state == SentBefore).then_some(hash.as_str());
            unsent(pool, id, sent).await;
            false
        }
        UnsentLinked => {
            let c = collection(pool, Provider, true, None).await;
            let id = item(pool, Owner, Some(c), false, false, &hash, Uploader).await;
            curate(pool, id, "approved").await;
            unsent(pool, id, None).await;
            false
        }
    };
    if owner_uploads {
        record(pool, &hash, bytes.len(), Owner).await;
    }
    if state == KeptVideo {
        video_record(pool, &hash).await;
    }
    (hash, bytes)
}

struct Answer {
    status: StatusCode,
    headers: HeaderMap,
    body: Vec<u8>,
}

impl Answer {
    fn header(&self, name: header::HeaderName) -> &str {
        self.headers
            .get(name)
            .map(|v| v.to_str().unwrap())
            .unwrap_or_default()
    }

    /// Status, every header but `date`, and the body.
    fn shape(&self) -> (StatusCode, Vec<(String, String)>, Vec<u8>) {
        let mut headers: Vec<(String, String)> = self
            .headers
            .iter()
            .filter(|(name, _)| *name != header::DATE)
            .map(|(name, value)| (name.to_string(), value.to_str().unwrap().to_string()))
            .collect();
        headers.sort();
        (self.status, headers, self.body.clone())
    }
}

async fn send(
    app: &Router,
    caller: Caller,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
) -> Answer {
    let mut request = request(caller.key(), method, path).await;
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let response = app
        .clone()
        .oneshot(request.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let body = axum::body::to_bytes(response.into_body(), 64 << 20)
        .await
        .unwrap()
        .to_vec();
    Answer {
        status,
        headers,
        body,
    }
}

struct Files {
    pool: PgPool,
    app: Router,
    store: Arc<Storage>,
    denylist: Arc<crate::content::Denylist>,
    state: crate::SharedState,
}

async fn files(committee: &FakeCommittee) -> Option<Files> {
    files_with(committee, |_| {}).await
}

async fn files_with(
    committee: &FakeCommittee,
    tune: impl FnOnce(&mut crate::State),
) -> Option<Files> {
    let pool = super::support::own_pool(8).await?;
    sqlx::query(
        "INSERT INTO builder.virtual_third_parties (id, managers, raw_metadata) VALUES ($1, $2, 'tp:1:Files:')",
    )
    .bind(PROVIDER_ID)
    .bind(vec![Provider.address()])
    .execute(&pool)
    .await
    .unwrap();
    let store = temp_storage().await;
    let denylist = Arc::<crate::content::Denylist>::default();
    let mut state = crate::State::new(
        pool.clone(),
        store.clone(),
        denylist.clone(),
        dcl_http::Outbound::for_tests(),
        dcl_http::Outbound::for_tests(),
        Some(index_without_subgraphs().await),
        None,
        std::sync::Arc::default(),
        crate::Settings {
            writes_enabled: true,
            ..crate::Settings::default()
        },
    )
    .unwrap();
    tune(&mut state);
    let state = Arc::new(state);
    let app = committee.published(&pool, super::support::mounted(&state));
    Some(Files {
        pool,
        app,
        store: store.item_files().unwrap().clone(),
        denylist,
        state,
    })
}

/// Every cell of the table for `states` against `f`; the failures, one line
/// each.
async fn table(f: &Files, states: &[File]) -> Vec<String> {
    let mut failures = Vec::new();
    for &state in states {
        let (hash, bytes) = file(&f.pool, &f.store, state).await;
        let absent = dcl_auth::hash_bytes_v1(&unique("never-uploaded"));
        for caller in CALLERS {
            for mount in MOUNTS {
                let readable = state.readable(caller);
                for method in ["GET", "HEAD"] {
                    let path = format!("{mount}/v1/storage/contents/{hash}");
                    let got = send(&f.app, caller, method, &path, &[]).await;
                    let cell = format!("{method} {path} {state:?} as {caller:?}");
                    if !readable {
                        let refusal = send(
                            &f.app,
                            caller,
                            method,
                            &format!("{mount}/v1/storage/contents/{absent}"),
                            &[],
                        )
                        .await;
                        if got.shape() != refusal.shape() {
                            failures.push(format!(
                                "{cell}: answered {:?}, a hash nobody uploaded {:?}",
                                got.shape(),
                                refusal.shape()
                            ));
                        }
                        if got.status != StatusCode::NOT_FOUND
                            || got.header(header::CACHE_CONTROL) != "no-store"
                        {
                            failures.push(format!(
                                "{cell}: refused with {} cache {:?}",
                                got.status,
                                got.header(header::CACHE_CONTROL)
                            ));
                        }
                        continue;
                    }
                    let cache = if caller == Anonymous {
                        PUBLIC_CACHE
                    } else {
                        PRIVATE_CACHE
                    };
                    let body = if method == "GET" {
                        bytes.clone()
                    } else {
                        Vec::new()
                    };
                    let expected = (
                        StatusCode::OK,
                        cache,
                        "application/octet-stream",
                        "attachment",
                        "nosniff",
                        "sandbox",
                        bytes.len().to_string(),
                        body,
                    );
                    let answered = (
                        got.status,
                        got.header(header::CACHE_CONTROL),
                        got.header(header::CONTENT_TYPE),
                        got.header(header::CONTENT_DISPOSITION),
                        got.header(header::X_CONTENT_TYPE_OPTIONS),
                        got.header(header::CONTENT_SECURITY_POLICY),
                        got.header(header::CONTENT_LENGTH).to_string(),
                        got.body.clone(),
                    );
                    if answered != expected {
                        failures.push(format!(
                            "{cell}: answered {:?}, expected {:?}",
                            (
                                &answered.0,
                                answered.1,
                                answered.2,
                                answered.3,
                                answered.4,
                                answered.5,
                                &answered.6
                            ),
                            (
                                &expected.0,
                                expected.1,
                                expected.2,
                                expected.3,
                                expected.4,
                                expected.5,
                                &expected.6
                            ),
                        ));
                    }
                }
                let path = format!("{mount}/v1/storage/contents/{hash}/exists");
                let got = send(&f.app, caller, "GET", &path, &[]).await;
                let status = if readable {
                    StatusCode::OK
                } else {
                    StatusCode::NOT_FOUND
                };
                if got.status != status || got.body != br#"{"ok":true}"# {
                    failures.push(format!(
                        "GET {path} {state:?} as {caller:?}: answered {} {}, expected {status}",
                        got.status,
                        String::from_utf8_lossy(&got.body)
                    ));
                }
                if !readable {
                    let refusal = send(
                        &f.app,
                        caller,
                        "GET",
                        &format!("{mount}/v1/storage/contents/{absent}/exists"),
                        &[],
                    )
                    .await;
                    if got.shape() != refusal.shape() {
                        failures.push(format!(
                            "GET {path} {state:?} as {caller:?}: the probe tells the file from an absent one"
                        ));
                    }
                }
            }
        }
    }
    failures
}

#[tokio::test]
async fn each_caller_reads_an_item_file_only_as_the_published_rule_decides() {
    let committee = FakeCommittee::with(&[&Committee.address()]);
    let Some(f) = files(&committee).await else {
        eprintln!("skipping: CATALYST_TEST_DATABASE_URL not set");
        return;
    };
    let failures = table(&f, &[&FILES[..], &CHANGED].concat()).await;
    assert!(
        failures.is_empty(),
        "{} failing cells:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[tokio::test]
async fn a_stale_copy_or_one_without_a_pass_answers_the_same_table() {
    let committee = FakeCommittee::with(&[&Committee.address()]);
    let Some(f) = files(&committee).await else {
        return;
    };
    fresh_pass(&f.pool, 31).await;
    let stale = table(&f, &FILES).await;
    assert!(stale.is_empty(), "stale copy:\n{}", stale.join("\n"));
    let (unsent, _) = file(&f.pool, &f.store, Unsent).await;
    for (caller, status) in [
        (Manager, StatusCode::SERVICE_UNAVAILABLE),
        (Stranger, StatusCode::NOT_FOUND),
        (Uploader, StatusCode::OK),
    ] {
        assert_eq!(
            read(&f.app, caller, &unsent).await,
            [status; 4],
            "{caller:?}: a role needs a fresh copy"
        );
    }
    sqlx::query("DELETE FROM shop.mirror_state WHERE mirror = 'collections' AND network = 'matic'")
        .execute(&f.pool)
        .await
        .unwrap();
    let no_pass = table(&f, &FILES).await;
    assert!(
        no_pass.is_empty(),
        "no complete pass:\n{}",
        no_pass.join("\n")
    );
}

#[tokio::test]
async fn a_committee_source_that_is_down_changes_no_cell() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let failures = table(&f, &[&FILES[..], &CHANGED].concat()).await;
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[tokio::test]
async fn a_range_is_answered_from_the_file_and_one_past_its_end_is_refused() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let (hash, bytes) = file(&f.pool, &f.store, Minted).await;
    let path = format!("/v1/storage/contents/{hash}");
    let got = send(&f.app, Anonymous, "GET", &path, &[("range", "bytes=2-5")]).await;
    assert_eq!(got.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(got.body, bytes[2..=5]);
    assert_eq!(
        got.header(header::CONTENT_RANGE),
        format!("bytes 2-5/{}", bytes.len())
    );
    assert_eq!(got.header(header::CACHE_CONTROL), PUBLIC_CACHE);
    let reversed = send(&f.app, Anonymous, "GET", &path, &[("range", "bytes=5-1")]).await;
    assert_eq!(
        (reversed.status, reversed.body.clone()),
        (StatusCode::OK, bytes.clone()),
        "a range whose last byte precedes its first is invalid and ignored"
    );
    let past = format!("bytes={}-", bytes.len());
    let got = send(&f.app, Anonymous, "GET", &path, &[("range", &past)]).await;
    assert_eq!(got.status, StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(
        got.header(header::CONTENT_RANGE),
        format!("bytes */{}", bytes.len())
    );
    let (private, _) = file(&f.pool, &f.store, Draft).await;
    let got = send(
        &f.app,
        Anonymous,
        "GET",
        &format!("/v1/storage/contents/{private}"),
        &[("range", "bytes=0-1")],
    )
    .await;
    assert_eq!(
        got.status,
        StatusCode::NOT_FOUND,
        "a range opens nothing private"
    );
}

/// A file over the inline limit is streamed under a pin of the item-files tree, which the
/// collector on any process honours; a small one is read whole and pins nothing.
#[tokio::test]
async fn a_large_file_is_streamed_under_a_pin_of_its_tree() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let pins = |hash: String| {
        let pool = f.pool.clone();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM ops.blob_handoff_pins \
                 WHERE namespace = 'item-files' AND cid = $1 \
                   AND expires_at > timezone('UTC', clock_timestamp())",
            )
            .bind(hash)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    let (small, _) = file(&f.pool, &f.store, Minted).await;
    let got = send(
        &f.app,
        Anonymous,
        "GET",
        &format!("/v1/storage/contents/{small}"),
        &[],
    )
    .await;
    assert_eq!(got.status, StatusCode::OK);
    assert_eq!(pins(small).await, 0);

    let mut bytes = unique("large-item-file");
    bytes.resize(600 * 1024, 3);
    let hash = dcl_auth::hash_bytes_v1(&bytes);
    f.store.store(&hash, bytes.clone().into()).await.unwrap();
    let c = collection(&f.pool, Owner, false, Some(&contract())).await;
    item(&f.pool, Owner, Some(c), true, false, &hash, Owner).await;
    record(&f.pool, &hash, bytes.len(), Owner).await;
    for range in [None, Some("bytes=1-")] {
        let mut request = request(
            Anonymous.key(),
            "GET",
            &format!("/v1/storage/contents/{hash}"),
        )
        .await;
        if let Some(range) = range {
            request = request.header("range", range);
        }
        let response = f
            .app
            .clone()
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert!(response.status().is_success(), "{}", response.status());
        assert_eq!(pins(hash.clone()).await, 1, "pinned while the body lives");
        let body = axum::body::to_bytes(response.into_body(), 64 << 20)
            .await
            .unwrap();
        assert_eq!(body, bytes[range.map_or(0, |_| 1)..]);
    }
}

#[tokio::test]
async fn the_type_comes_from_the_bytes_and_never_makes_active_content() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let png = [b"\x89PNG\r\n\x1a\n".as_slice(), &unique("png")].concat();
    let page = [
        b"<html><script>alert(1)</script>".as_slice(),
        &unique("html"),
    ]
    .concat();
    for (bytes, content_type, disposition) in [
        (png, "image/png", ""),
        (page, "application/octet-stream", "attachment"),
    ] {
        let hash = dcl_auth::hash_bytes_v1(&bytes);
        f.store.store(&hash, bytes.clone().into()).await.unwrap();
        let c = collection(&f.pool, Owner, false, Some(&contract())).await;
        item(&f.pool, Owner, Some(c), true, false, &hash, Owner).await;
        record(&f.pool, &hash, bytes.len(), Owner).await;
        let got = send(
            &f.app,
            Anonymous,
            "GET",
            &format!("/v1/storage/contents/{hash}"),
            &[("accept", "text/html")],
        )
        .await;
        assert_eq!(got.status, StatusCode::OK);
        assert_eq!(got.header(header::CONTENT_TYPE), content_type);
        assert_eq!(got.header(header::CONTENT_DISPOSITION), disposition);
        assert_eq!(got.header(header::X_CONTENT_TYPE_OPTIONS), "nosniff");
        assert_eq!(got.header(header::CONTENT_SECURITY_POLICY), "sandbox");
    }
}

#[tokio::test]
async fn a_path_that_is_not_a_canonical_hash_is_refused_as_an_absent_file() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let absent = send(
        &f.app,
        Anonymous,
        "GET",
        &format!(
            "/v1/storage/contents/{}",
            dcl_auth::hash_bytes_v1(b"nobody")
        ),
        &[],
    )
    .await;
    for raw in [
        "..%2F..%2Fetc%2Fpasswd",
        "%2E%2E",
        "A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5F6A1B2",
        "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52z%00",
    ] {
        let got = send(
            &f.app,
            Anonymous,
            "GET",
            &format!("/v1/storage/contents/{raw}"),
            &[],
        )
        .await;
        assert_eq!(got.shape(), absent.shape(), "{raw}");
        let probe = send(
            &f.app,
            Anonymous,
            "GET",
            &format!("/v1/storage/contents/{raw}/exists"),
            &[],
        )
        .await;
        assert_eq!(
            (probe.status, probe.body),
            (StatusCode::NOT_FOUND, br#"{"ok":true}"#.to_vec()),
            "{raw}"
        );
    }
}

#[tokio::test]
async fn a_signature_that_does_not_verify_is_refused_whatever_the_hash() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let (public, _) = file(&f.pool, &f.store, Minted).await;
    let (private, _) = file(&f.pool, &f.store, Draft).await;
    let absent = dcl_auth::hash_bytes_v1(&unique("absent"));
    let mut answers = Vec::new();
    for hash in [public, private, absent] {
        let path = format!("/v1/storage/contents/{hash}");
        let mut request = Request::builder().method("GET").uri(&path);
        for (name, value) in
            &signed(Owner.key().unwrap(), "get", "/v1/storage/contents/another").await
        {
            request = request.header(name, value);
        }
        let response = f
            .app
            .clone()
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), 1 << 16)
            .await
            .unwrap();
        answers.push((status, body));
    }
    assert_eq!(answers[0].0, StatusCode::UNAUTHORIZED);
    assert!(answers.iter().all(|a| *a == answers[0]), "{answers:?}");
}

async fn write(
    app: &Router,
    caller: Caller,
    method: &str,
    path: &str,
    body: Body,
    content_type: &str,
) -> StatusCode {
    let request = request(caller.key(), method, path)
        .await
        .header(header::CONTENT_TYPE, content_type);
    app.clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap()
        .status()
}

/// `PUT /v1/items/:id` as `caller` with the item's `contents`.
async fn save(
    app: &Router,
    caller: Caller,
    id: Uuid,
    collection: Uuid,
    contents: serde_json::Value,
) -> StatusCode {
    let body = serde_json::json!({ "item": {
        "id": id, "name": "Files item", "description": "", "type": "wearable",
        "eth_address": Owner.address(), "rarity": "common", "thumbnail": "thumbnail.png",
        "collection_id": collection, "contents": contents,
        "metrics": { "meshes": 1, "bodies": 1, "materials": 1, "textures": 1, "triangles": 1, "entities": 1 },
        "data": {
            "category": "hat", "replaces": [], "hides": [], "tags": [],
            "representations": [{
                "bodyShapes": ["urn:decentraland:off-chain:base-avatars:BaseMale"],
                "mainFile": "model.glb", "contents": ["model.glb"],
                "overrideHides": [], "overrideReplaces": []
            }]
        }
    }});
    write(
        app,
        caller,
        "PUT",
        &format!("/v1/items/{id}"),
        Body::from(body.to_string()),
        "application/json",
    )
    .await
}

async fn upload(app: &Router, caller: Caller, id: Uuid, bytes: &[u8]) -> StatusCode {
    let boundary = "files-boundary";
    let mut body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"{}\"; filename=\"blob\"\r\n\
         Content-Type: application/octet-stream\r\n\r\n",
        dcl_auth::hash_bytes_v1(bytes)
    )
    .into_bytes();
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    write(
        app,
        caller,
        "POST",
        &format!("/v1/items/{id}/files"),
        Body::from(body),
        &format!("multipart/form-data; boundary={boundary}"),
    )
    .await
}

async fn writers(pool: &PgPool, id: Uuid) -> Vec<(String, String)> {
    sqlx::query_as(
        "SELECT file, named_by FROM builder.item_contents WHERE item_id = $1 ORDER BY file",
    )
    .bind(id)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn served(app: &Router, hash: &str) -> (StatusCode, StatusCode) {
    let file = send(
        app,
        Anonymous,
        "GET",
        &format!("/builder-api/v1/storage/contents/{hash}"),
        &[],
    )
    .await;
    let probe = send(
        app,
        Anonymous,
        "GET",
        &format!("/v1/storage/contents/{hash}/exists"),
        &[],
    )
    .await;
    (file.status, probe.status)
}

#[tokio::test]
async fn a_name_opens_a_file_only_when_the_wallet_that_wrote_it_holds_the_bytes() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let (model, private, fresh) = (
        unique("attributed model"),
        unique("owner draft"),
        unique("manager file"),
    );
    let [model_h, private_h, fresh_h] =
        [&model, &private, &fresh].map(|b| dcl_auth::hash_bytes_v1(b));
    for (hash, bytes) in [(&model_h, &model), (&private_h, &private)] {
        f.store.store(hash, bytes.clone().into()).await.unwrap();
        record(&f.pool, hash, bytes.len(), Owner).await;
    }
    let contract = contract();
    let c = collection(&f.pool, Owner, false, Some(&contract)).await;
    copy_row(&f.pool, &contract, Owner, &[Manager]).await;
    let id = item(&f.pool, Owner, Some(c), true, false, &model_h, Owner).await;
    item(&f.pool, Owner, None, false, false, &private_h, Owner).await;
    let open = (StatusCode::OK, StatusCode::OK);
    let closed = (StatusCode::NOT_FOUND, StatusCode::NOT_FOUND);
    assert_eq!(served(&f.app, &model_h).await, open);
    assert_eq!(served(&f.app, &private_h).await, closed);

    let named = serde_json::json!({ "model.glb": model_h, "extra.png": private_h });
    assert_eq!(save(&f.app, Manager, id, c, named).await, StatusCode::OK);
    assert_eq!(
        served(&f.app, &private_h).await,
        closed,
        "a manager naming the owner's draft file in the owner's published item opens nothing"
    );
    assert_eq!(
        served(&f.app, &model_h).await,
        open,
        "a re-sent name keeps its writer"
    );

    let reordered = serde_json::json!({ "extra.png": private_h, "model.glb": model_h });
    assert_eq!(save(&f.app, Owner, id, c, reordered).await, StatusCode::OK);
    assert_eq!(
        served(&f.app, &private_h).await,
        closed,
        "the owner re-sending a name another wallet wrote doesn't take it over"
    );
    let moved = serde_json::json!({ "model.glb": model_h, "other.png": private_h });
    assert_eq!(save(&f.app, Owner, id, c, moved).await, StatusCode::OK);
    assert_eq!(
        writers(&f.pool, id).await,
        [
            ("model.glb".to_string(), Owner.address()),
            ("other.png".to_string(), Manager.address())
        ],
        "a hash the item already named keeps its writer under another file name"
    );
    assert_eq!(served(&f.app, &private_h).await, closed);

    let added =
        serde_json::json!({ "model.glb": model_h, "other.png": private_h, "fresh.png": fresh_h });
    assert_eq!(save(&f.app, Manager, id, c, added).await, StatusCode::OK);
    assert_eq!(
        served(&f.app, &fresh_h).await,
        closed,
        "named, not yet uploaded"
    );
    assert_eq!(upload(&f.app, Manager, id, &fresh).await, StatusCode::OK);
    assert_eq!(
        served(&f.app, &fresh_h).await,
        open,
        "an on-chain manager who writes a name and uploads its bytes publishes the file"
    );
}

#[tokio::test]
async fn a_withheld_file_is_refused_as_an_absent_one_before_any_read() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let (hash, _) = file(&f.pool, &f.store, Minted).await;
    let absent = dcl_auth::hash_bytes_v1(&unique("absent"));
    f.denylist.operator_insert(&hash);
    for caller in [Anonymous, Owner] {
        for (path, other) in [
            (
                format!("/v1/storage/contents/{hash}"),
                format!("/v1/storage/contents/{absent}"),
            ),
            (
                format!("/v1/storage/contents/{hash}/exists"),
                format!("/v1/storage/contents/{absent}/exists"),
            ),
        ] {
            let withheld = send(&f.app, caller, "GET", &path, &[]).await;
            let refusal = send(&f.app, caller, "GET", &other, &[]).await;
            assert_eq!(withheld.shape(), refusal.shape(), "{path} as {caller:?}");
        }
    }
}

async fn read(app: &Router, caller: Caller, hash: &str) -> [StatusCode; 4] {
    let mut answers = [StatusCode::OK; 4];
    for (n, path) in [
        format!("/v1/storage/contents/{hash}"),
        format!("/builder-api/v1/storage/contents/{hash}"),
        format!("/v1/storage/contents/{hash}/exists"),
        format!("/builder-api/v1/storage/contents/{hash}/exists"),
    ]
    .iter()
    .enumerate()
    {
        answers[n] = send(app, caller, if n == 1 { "HEAD" } else { "GET" }, path, &[])
            .await
            .status;
    }
    answers
}

#[tokio::test]
async fn re_pointing_an_existing_item_at_another_wallets_files_opens_none_of_them() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let victims: Vec<Vec<u8>> = (0..3)
        .map(|n| unique(&format!("victim draft {n}")))
        .collect();
    let hashes: Vec<String> = victims.iter().map(|b| dcl_auth::hash_bytes_v1(b)).collect();
    for (hash, bytes) in hashes.iter().zip(&victims) {
        f.store.store(hash, bytes.clone().into()).await.unwrap();
        item(&f.pool, Owner, None, false, false, hash, Owner).await;
        record(&f.pool, hash, bytes.len(), Owner).await;
    }
    let own = unique("attacker model");
    let own_h = dcl_auth::hash_bytes_v1(&own);
    f.store.store(&own_h, own.clone().into()).await.unwrap();
    record(&f.pool, &own_h, own.len(), Stranger).await;
    let contract = contract();
    let c = collection(&f.pool, Stranger, false, Some(&contract)).await;
    copy_row(&f.pool, &contract, Stranger, &[Owner]).await;
    let id = item(&f.pool, Stranger, Some(c), false, false, &own_h, Stranger).await;
    assert_eq!(read(&f.app, Anonymous, &own_h).await, [StatusCode::OK; 4]);

    let mut contents = serde_json::json!({ "model.glb": own_h });
    for (n, hash) in hashes.iter().enumerate() {
        contents[format!("texture-{n}.png")] = hash.clone().into();
    }
    assert_eq!(
        save(&f.app, Stranger, id, c, contents).await,
        StatusCode::OK
    );
    for hash in &hashes {
        for caller in [Anonymous, Stranger, Manager, Committee] {
            assert_eq!(
                read(&f.app, caller, hash).await,
                [StatusCode::NOT_FOUND; 4],
                "{hash} as {caller:?}"
            );
        }
        assert_eq!(
            read(&f.app, Owner, hash).await,
            [StatusCode::OK; 4],
            "the victim still reads {hash}"
        );
    }
}

#[tokio::test]
async fn mixed_edits_of_a_published_item_keep_each_file_with_the_wallet_that_named_it() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let (model, thumbnail) = (unique("owner model"), unique("owner thumbnail"));
    let [model_h, thumbnail_h] = [&model, &thumbnail].map(|b| dcl_auth::hash_bytes_v1(b));
    for (hash, bytes) in [(&model_h, &model), (&thumbnail_h, &thumbnail)] {
        f.store.store(hash, bytes.clone().into()).await.unwrap();
        record(&f.pool, hash, bytes.len(), Owner).await;
    }
    let contract = contract();
    let c = collection(&f.pool, Owner, false, Some(&contract)).await;
    copy_row(&f.pool, &contract, Owner, &[Manager]).await;
    let id = item(&f.pool, Owner, Some(c), true, false, &model_h, Owner).await;
    assert_eq!(
        save(
            &f.app,
            Owner,
            id,
            c,
            serde_json::json!({ "model.glb": model_h, "thumbnail.png": thumbnail_h })
        )
        .await,
        StatusCode::OK
    );
    let open = [StatusCode::OK; 4];

    assert_eq!(
        save(
            &f.app,
            Manager,
            id,
            c,
            serde_json::json!({ "model.glb": model_h, "thumbnail.png": thumbnail_h })
        )
        .await,
        StatusCode::OK
    );
    assert_eq!(
        read(&f.app, Anonymous, &model_h).await,
        open,
        "a co-manager's re-save keeps the owner's files public"
    );
    assert_eq!(read(&f.app, Anonymous, &thumbnail_h).await, open);

    let new_model = unique("manager model");
    let new_model_h = dcl_auth::hash_bytes_v1(&new_model);
    assert_eq!(
        save(
            &f.app,
            Manager,
            id,
            c,
            serde_json::json!({ "model.glb": new_model_h, "thumbnail.png": thumbnail_h })
        )
        .await,
        StatusCode::OK
    );
    assert_eq!(
        upload(&f.app, Manager, id, &new_model).await,
        StatusCode::OK
    );
    assert_eq!(
        read(&f.app, Anonymous, &new_model_h).await,
        open,
        "the manager named and uploaded its model"
    );

    let new_thumbnail = unique("owner new thumbnail");
    let new_thumbnail_h = dcl_auth::hash_bytes_v1(&new_thumbnail);
    assert_eq!(
        save(
            &f.app,
            Owner,
            id,
            c,
            serde_json::json!({ "model.glb": new_model_h, "thumbnail.png": new_thumbnail_h })
        )
        .await,
        StatusCode::OK
    );
    assert_eq!(
        upload(&f.app, Owner, id, &new_thumbnail).await,
        StatusCode::OK
    );
    assert_eq!(
        read(&f.app, Anonymous, &new_model_h).await,
        open,
        "the owner's thumbnail-only save leaves the manager's model with the manager"
    );
    assert_eq!(read(&f.app, Anonymous, &new_thumbnail_h).await, open);
}

fn seq_scans(plan: &serde_json::Value, relation: &str) -> bool {
    (plan["Node Type"] == "Seq Scan" && plan["Relation Name"] == relation)
        || plan["Plans"]
            .as_array()
            .is_some_and(|plans| plans.iter().any(|p| seq_scans(p, relation)))
}

/// How many times the plan scanned `relation`, over every node.
fn scans(plan: &serde_json::Value, relation: &str) -> f64 {
    let own = if plan["Relation Name"] == relation {
        plan["Actual Loops"].as_f64().unwrap_or(0.0)
    } else {
        0.0
    };
    own + plan["Plans"]
        .as_array()
        .map(|plans| plans.iter().map(|p| scans(p, relation)).sum())
        .unwrap_or(0.0)
}

#[tokio::test]
async fn a_signed_read_of_a_public_file_never_runs_the_signers_branches() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let bytes = unique("public with many holder drafts");
    let hash = dcl_auth::hash_bytes_v1(&bytes);
    let c = collection(&f.pool, Owner, false, Some(&contract())).await;
    item(&f.pool, Owner, Some(c), true, false, &hash, Owner).await;
    record(&f.pool, &hash, bytes.len(), Owner).await;
    record(&f.pool, &hash, bytes.len(), Uploader).await;
    sqlx::query(
        "WITH held AS (INSERT INTO builder.items (id, eth_address, name, type) \
           SELECT gen_random_uuid(), $1, 'Held', 'wearable' FROM generate_series(1, 1000) RETURNING id) \
         INSERT INTO builder.item_contents (item_id, file, hash, named_by) SELECT id, 'model.glb', $2, $1 FROM held",
    )
    .bind(Uploader.address())
    .bind(&hash)
    .execute(&f.pool)
    .await
    .unwrap();
    sqlx::raw_sql("ANALYZE builder.items, builder.item_contents, builder.uploaded_contents")
        .execute(&f.pool)
        .await
        .unwrap();
    let mut conn = f.pool.acquire().await.unwrap();
    for mode in ["force_custom_plan", "force_generic_plan"] {
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!("SET plan_cache_mode = {mode}")))
            .execute(&mut *conn)
            .await
            .unwrap();
        for signer in [None, Some(Stranger.address()), Some(Uploader.address())] {
            let plan: serde_json::Value = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
                "EXPLAIN (ANALYZE, FORMAT JSON) {}",
                crate::access::file_read_sql()
            )))
            .bind(&hash)
            .bind(&signer)
            .bind(20_i64)
            .fetch_one(&mut *conn)
            .await
            .unwrap();
            let probed = scans(&plan[0]["Plan"], "uploaded_contents");
            assert_eq!(
                probed, 1.0,
                "{mode}, signer {signer:?}: a published file's read probes the upload records once, in the public branch alone"
            );
        }
    }
    sqlx::raw_sql("RESET plan_cache_mode")
        .execute(&mut *conn)
        .await
        .unwrap();
}

/// A published file holding `bytes`, read unsigned.
async fn published(f: &Files, bytes: &[u8]) -> Answer {
    let hash = dcl_auth::hash_bytes_v1(bytes);
    f.store.store(&hash, bytes.to_vec().into()).await.unwrap();
    let c = collection(&f.pool, Owner, false, Some(&contract())).await;
    item(&f.pool, Owner, Some(c), true, false, &hash, Owner).await;
    record(&f.pool, &hash, bytes.len(), Owner).await;
    send(
        &f.app,
        Anonymous,
        "GET",
        &format!("/v1/storage/contents/{hash}"),
        &[],
    )
    .await
}

/// Stored files are served inert (ADR `2026-11-21-stored-files-served-inert`):
/// an SVG, scripted or not, and any other document is an attachment.
#[tokio::test]
async fn an_svg_or_any_other_document_is_an_attachment() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let tag = |label: &str| format!("<!-- {label} {} -->", Uuid::new_v4());
    let svg = format!(
        "{}\n<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 1 1\"><rect width=\"1\" height=\"1\" fill=\"red\"/></svg>\n",
        tag("thumbnail")
    );
    let scripted = format!(
        "<?xml version=\"1.0\"?>{}<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>",
        tag("scripted")
    );
    let html = format!(
        "<html><body>{}<svg xmlns=\"http://www.w3.org/2000/svg\"></svg></body></html>",
        tag("html")
    );
    for (label, bytes) in [
        ("svg", svg),
        ("svg with a script", scripted),
        ("html holding an svg", html),
    ] {
        let got = published(&f, bytes.as_bytes()).await;
        assert_eq!(got.status, StatusCode::OK, "{label}");
        assert_eq!(
            (
                got.header(header::CONTENT_TYPE),
                got.header(header::CONTENT_DISPOSITION),
                got.header(header::X_CONTENT_TYPE_OPTIONS),
                got.header(header::CONTENT_SECURITY_POLICY),
            ),
            (
                "application/octet-stream",
                "attachment",
                "nosniff",
                "sandbox"
            ),
            "{label}"
        );
        assert_eq!(got.body, bytes.as_bytes(), "{label}");
    }
}

#[tokio::test]
async fn item_file_authority_is_live_and_sql_failure_is_not_a_cacheable_miss() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let authority = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_with((*f.pool.connect_options()).clone())
        .await
        .unwrap();
    f.store.denylist().bind_authority(authority.clone());
    let (hash, _) = file(&f.pool, &f.store, Minted).await;
    for mount in MOUNTS {
        for (method, suffix, headers) in [
            ("GET", "", vec![]),
            ("HEAD", "", vec![]),
            ("GET", "", vec![("range", "bytes=0-1")]),
            ("GET", "/exists", vec![]),
        ] {
            let before = f.store.denylist().authority_statement_count();
            let answer = send(
                &f.app,
                Anonymous,
                method,
                &format!("{mount}/v1/storage/contents/{hash}{suffix}"),
                &headers,
            )
            .await;
            assert!(answer.status.is_success());
            assert_eq!(f.store.denylist().authority_statement_count() - before, 1);
        }
    }
    sqlx::query("INSERT INTO content.denylist(id,added_by) VALUES($1,'test')")
        .bind(&hash)
        .execute(&f.pool)
        .await
        .unwrap();
    assert!(
        !f.denylist.contains(&hash),
        "the local projection remains stale"
    );
    for mount in MOUNTS {
        let path = format!("{mount}/v1/storage/contents/{hash}");
        assert_eq!(
            send(&f.app, Anonymous, "GET", &path, &[]).await.status,
            StatusCode::NOT_FOUND
        );
    }
    sqlx::query("DELETE FROM content.denylist WHERE id=$1")
        .bind(&hash)
        .execute(&f.pool)
        .await
        .unwrap();
    authority.close().await;
    for mount in MOUNTS {
        for (method, suffix) in [("GET", ""), ("HEAD", ""), ("GET", "/exists")] {
            let answer = send(
                &f.app,
                Anonymous,
                method,
                &format!("{mount}/v1/storage/contents/{hash}{suffix}"),
                &[],
            )
            .await;
            assert_eq!(answer.status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(answer.headers[header::CACHE_CONTROL], "no-store");
            if method == "GET" {
                assert_eq!(
                    serde_json::from_slice::<serde_json::Value>(&answer.body).unwrap(),
                    serde_json::json!({"ok":false,"data":{},"error":"content authority temporarily unavailable"})
                );
            }
        }
    }
}

/// The parts of a ten-minute preview grant `caller`'s identity makes for
/// `collection` at `now`, through a fresh ephemeral key delegated for a day.
fn grant_parts(
    caller: Caller,
    collection: Uuid,
    now: chrono::DateTime<chrono::Utc>,
    form: Form,
) -> crate::preview_grant::testing::Parts {
    let root = dcl_auth::Wallet::from_hex(caller.key().unwrap()).unwrap();
    let ephemeral = dcl_auth::Wallet::random().unwrap();
    let expiration =
        dcl_auth::js_date::to_iso_string((now + chrono::TimeDelta::days(1)).timestamp_millis())
            .unwrap();
    crate::preview_grant::testing::parts(
        &root,
        &ephemeral,
        collection,
        u32::try_from(now.timestamp()).unwrap(),
        600,
        &expiration,
        form,
    )
}

fn grant_at(caller: Caller, collection: Uuid, now: chrono::DateTime<chrono::Utc>) -> String {
    grant_parts(caller, collection, now, Form::Lowercase).token()
}

/// A grant of `collection` from `caller`'s identity whose grant message
/// another ephemeral key signed.
fn forged_grant(caller: Caller, collection: Uuid) -> String {
    let now = chrono::Utc::now();
    let mut parts = grant_parts(caller, collection, now, Form::Lowercase);
    let message = crate::preview_grant::grant_message(
        collection,
        now.timestamp(),
        now.timestamp() + i64::from(parts.ttl),
    );
    parts.grant_signature =
        crate::preview_grant::testing::sig(&dcl_auth::Wallet::random().unwrap(), &message);
    parts.token()
}

/// A valid grant with one byte of its login signature changed.
fn tampered_grant(caller: Caller, collection: Uuid) -> String {
    let mut parts = grant_parts(caller, collection, chrono::Utc::now(), Form::Lowercase);
    parts.login_signature[10] ^= 0x01;
    parts.token()
}

fn grant(caller: Caller, collection: Uuid) -> String {
    grant_at(caller, collection, chrono::Utc::now())
}

fn granted(mount: &str, grant: &str, hash: &str) -> String {
    format!("{mount}/v1/storage/preview/{grant}/contents/{hash}")
}

/// The collection an item of which names `hash`; none for an unnamed file.
async fn collection_of(pool: &PgPool, hash: &str) -> Option<Uuid> {
    sqlx::query_scalar(
        "SELECT i.collection_id FROM builder.items i \
         WHERE i.collection_id IS NOT NULL AND (i.video = $1 \
           OR EXISTS (SELECT 1 FROM builder.item_contents ic WHERE ic.item_id = i.id AND ic.hash = $1))",
    )
    .bind(hash)
    .fetch_optional(pool)
    .await
    .unwrap()
}

fn granted_headers(got: &Answer) -> (&str, &str) {
    (
        got.header(header::CACHE_CONTROL),
        got.header(header::REFERRER_POLICY),
    )
}

const GRANTED_HEADERS: (&str, &str) = (PRIVATE_CACHE, "no-referrer");

#[tokio::test]
async fn a_grant_opens_by_its_signers_role_on_the_collection_and_not_by_upload() {
    let committee = FakeCommittee::with(&[&Committee.address()]);
    let Some(f) = files(&committee).await else {
        return;
    };
    let mut failures = Vec::new();
    for state in FILES.into_iter().chain(CHANGED) {
        let (hash, bytes) = file(&f.pool, &f.store, state).await;
        let Some(c) = collection_of(&f.pool, &hash).await else {
            continue;
        };
        let absent = dcl_auth::hash_bytes_v1(&unique("never-uploaded"));
        for caller in CALLERS.into_iter().filter(|c| *c != Anonymous) {
            let token = grant(caller, c);
            let elsewhere = grant(caller, collection(&f.pool, caller, false, None).await);
            for mount in MOUNTS {
                for method in ["GET", "HEAD"] {
                    let cell = format!("{method} {state:?} as {caller:?} under {mount:?}");
                    let got = send(
                        &f.app,
                        Anonymous,
                        method,
                        &granted(mount, &token, &hash),
                        &[],
                    )
                    .await;
                    let refusal = send(
                        &f.app,
                        Anonymous,
                        method,
                        &granted(mount, &token, &absent),
                        &[],
                    )
                    .await;
                    let outside = send(
                        &f.app,
                        Anonymous,
                        method,
                        &granted(mount, &elsewhere, &hash),
                        &[],
                    )
                    .await;
                    if outside.shape() != refusal.shape() {
                        failures.push(format!("{cell}: another collection's grant opened it"));
                    }
                    if granted_headers(&got) != GRANTED_HEADERS {
                        failures.push(format!("{cell}: headers {:?}", granted_headers(&got)));
                    }
                    if !state.granted(caller) {
                        if got.shape() != refusal.shape() || got.status != StatusCode::NOT_FOUND {
                            failures.push(format!("{cell}: refused as {:?}", got.status));
                        }
                        continue;
                    }
                    let body = if method == "GET" {
                        bytes.clone()
                    } else {
                        Vec::new()
                    };
                    if (got.status, &got.body) != (StatusCode::OK, &body) {
                        failures.push(format!("{cell}: answered {}", got.status));
                    }
                }
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} failing cells:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

/// What an active wearable or emote names is public where the content serves
/// it, so it opens here too, to a grant included, once no item names it.
#[tokio::test]
async fn a_deployed_file_opens_from_the_content_tree_to_anyone_while_it_is_active() {
    let committee = FakeCommittee::with(&[&Committee.address()]);
    let Some(f) = files(&committee).await else {
        return;
    };
    let bytes = unique("deployed");
    let hash = dcl_auth::hash_bytes_v1(&bytes);
    let (unsent, _) = file(&f.pool, &f.store, Unsent).await;
    let collection = collection_of(&f.pool, &unsent).await.unwrap();
    let opened = async || {
        let path = granted("", &grant(Committee, collection), &hash);
        let granted = send(&f.app, Anonymous, "GET", &path, &[]).await;
        let public = read(&f.app, Anonymous, &hash).await;
        assert!(public.iter().all(|status| *status == granted.status));
        granted
    };
    assert_eq!(opened().await.status, StatusCode::NOT_FOUND);
    let urn = format!("urn:deployed:{}", Uuid::new_v4().simple());
    let metadata = serde_json::json!({ "name": "Hat", "data": {} });
    super::support::deployed(&f.state.items, &urn, metadata, &[("model.glb", &bytes)]).await;
    let got = opened().await;
    assert_eq!((got.status, got.body), (StatusCode::OK, bytes.clone()));
    assert!(
        !f.store.exist(&hash).await.unwrap(),
        "from the content tree"
    );

    for (what, change) in [
        (
            "another kind",
            "UPDATE content.deployments SET entity_type = 'scene' WHERE entity_pointers = ARRAY[$1]",
        ),
        (
            "replaced",
            "UPDATE content.deployments SET entity_type = 'wearable', deleter_deployment = id WHERE entity_pointers = ARRAY[$1]",
        ),
    ] {
        sqlx::query(change)
            .bind(&urn)
            .execute(&f.pool)
            .await
            .unwrap();
        assert_eq!(opened().await.status, StatusCode::NOT_FOUND, "{what}");
    }
    sqlx::query("UPDATE content.deployments SET deleter_deployment = NULL WHERE entity_pointers = ARRAY[$1]")
        .bind(&urn)
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(opened().await.status, StatusCode::OK);
    f.denylist.operator_insert(&hash);
    assert_eq!(opened().await.status, StatusCode::NOT_FOUND, "withheld");
}

#[tokio::test]
async fn a_curator_has_no_preview_access_to_an_unsubmitted_collection_and_its_owner_does() {
    let committee = FakeCommittee::with(&[&Committee.address()]);
    let Some(f) = files(&committee).await else {
        return;
    };
    let (draft, bytes) = file(&f.pool, &f.store, Draft).await;
    let c = collection_of(&f.pool, &draft).await.unwrap();
    for mount in MOUNTS {
        let path = format!("{mount}/v1/collections/{c}/preview-access");
        let listing = format!("{mount}/v1/collections/{c}/items");
        let (status, body) = call(&f.app, Committee.key(), "GET", &path, None).await;
        assert_eq!(
            (status, body["error"].as_str()),
            (403, Some("Unauthorized")),
            "{body}"
        );
        assert_eq!(
            call(&f.app, Committee.key(), "GET", &listing, None).await.0,
            403,
            "nor lists the draft"
        );
        assert_eq!(
            call(&f.app, Stranger.key(), "GET", &path, None).await.0,
            403
        );
        let (status, body) = call(&f.app, Owner.key(), "GET", &path, None).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(
            body["data"],
            serde_json::json!({ "collectionId": c.to_string() })
        );
        let got = send(
            &f.app,
            Anonymous,
            "GET",
            &granted(mount, &grant(Owner, c), &draft),
            &[],
        )
        .await;
        assert_eq!((got.status, got.body), (StatusCode::OK, bytes.clone()));
    }
    let (on_chain, _) = file(&f.pool, &f.store, OnChain).await;
    let submitted = collection_of(&f.pool, &on_chain).await.unwrap();
    let (status, body) = call(
        &f.app,
        Committee.key(),
        "GET",
        &format!("/v1/collections/{submitted}/preview-access"),
        None,
    )
    .await;
    assert_eq!(
        status, 200,
        "a curator previews a collection under review: {body}"
    );
    let got = send(
        &f.app,
        Anonymous,
        "GET",
        &granted("", &grant(Committee, submitted), &on_chain),
        &[],
    )
    .await;
    assert_eq!(got.status, StatusCode::OK);
}

async fn granted_status(f: &Files, token: &str, hash: &str) -> StatusCode {
    send(&f.app, Anonymous, "GET", &granted("", token, hash), &[])
        .await
        .status
}

#[tokio::test]
async fn a_grant_stops_reading_when_its_signer_loses_the_role_or_the_item_drops_the_file() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };

    let bytes = unique("named by a co-writer");
    let draft = dcl_auth::hash_bytes_v1(&bytes);
    f.store.store(&draft, bytes.clone().into()).await.unwrap();
    let c = collection(&f.pool, Owner, false, None).await;
    item(&f.pool, Owner, Some(c), false, false, &draft, Manager).await;
    record(&f.pool, &draft, bytes.len(), Manager).await;
    let token = grant(Owner, c);
    assert_eq!(granted_status(&f, &token, &draft).await, StatusCode::OK);
    sqlx::query("UPDATE builder.collections SET eth_address = $2 WHERE id = $1")
        .bind(c)
        .bind(Stranger.address())
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(
        granted_status(&f, &token, &draft).await,
        StatusCode::NOT_FOUND,
        "the collection changed owner"
    );

    let (draft, _) = file(&f.pool, &f.store, Draft).await;
    let c = collection_of(&f.pool, &draft).await.unwrap();
    let token = grant(Owner, c);
    assert_eq!(granted_status(&f, &token, &draft).await, StatusCode::OK);
    sqlx::query(
        "DELETE FROM builder.item_contents ic USING builder.items i \
         WHERE ic.item_id = i.id AND i.collection_id = $1",
    )
    .bind(c)
    .execute(&f.pool)
    .await
    .unwrap();
    assert_eq!(
        granted_status(&f, &token, &draft).await,
        StatusCode::NOT_FOUND,
        "no item of the collection names the file any more"
    );

    let (third_party, _) = file(&f.pool, &f.store, ThirdParty).await;
    let c = collection_of(&f.pool, &third_party).await.unwrap();
    let token = grant(Provider, c);
    assert_eq!(
        granted_status(&f, &token, &third_party).await,
        StatusCode::OK
    );
    assert_eq!(
        read(&f.app, Provider, &third_party).await,
        [StatusCode::OK; 4]
    );
    sqlx::query("UPDATE builder.virtual_third_parties SET managers = '{}' WHERE id = $1")
        .bind(PROVIDER_ID)
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(
        granted_status(&f, &token, &third_party).await,
        StatusCode::NOT_FOUND,
        "the provider no longer lists its manager"
    );
    assert_eq!(
        read(&f.app, Provider, &third_party).await,
        [StatusCode::NOT_FOUND; 4]
    );

    let (draft, _) = file(&f.pool, &f.store, Draft).await;
    let c = collection_of(&f.pool, &draft).await.unwrap();
    let token = grant(Owner, c);
    assert_eq!(granted_status(&f, &token, &draft).await, StatusCode::OK);
    f.denylist.operator_insert(&draft);
    assert_eq!(
        granted_status(&f, &token, &draft).await,
        StatusCode::NOT_FOUND,
        "withheld"
    );
}

#[tokio::test]
async fn an_expired_or_forged_grant_is_401_whatever_the_hash() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let (draft, _) = file(&f.pool, &f.store, Draft).await;
    let (public, _) = file(&f.pool, &f.store, Minted).await;
    let absent = dcl_auth::hash_bytes_v1(&unique("absent"));
    let c = collection_of(&f.pool, &draft).await.unwrap();
    let expired = grant_at(
        Owner,
        c,
        chrono::Utc::now() - chrono::TimeDelta::minutes(11),
    );
    let forged = forged_grant(Owner, c);
    let tampered = tampered_grant(Owner, c);
    // Expiry is told only to a token whose signatures verify.
    let mut expired_tampered = grant_parts(
        Owner,
        c,
        chrono::Utc::now() - chrono::TimeDelta::minutes(11),
        Form::Lowercase,
    );
    expired_tampered.grant_signature[10] ^= 0x01;
    let expired_tampered = expired_tampered.token();
    for (token, message) in [
        (expired.as_str(), "Expired grant"),
        (forged.as_str(), "Invalid grant"),
        (tampered.as_str(), "Invalid grant"),
        (expired_tampered.as_str(), "Invalid grant"),
        ("v1.e30.AAAA", "Invalid grant"),
        ("not-a-grant", "Invalid grant"),
    ] {
        let mut answers = Vec::new();
        for mount in MOUNTS {
            for method in ["GET", "HEAD"] {
                for hash in [&draft, &public, &absent] {
                    let got =
                        send(&f.app, Anonymous, method, &granted(mount, token, hash), &[]).await;
                    assert_eq!(got.status, StatusCode::UNAUTHORIZED, "{token} {hash}");
                    assert_eq!(granted_headers(&got), GRANTED_HEADERS);
                    if method == "GET" {
                        let body: serde_json::Value = serde_json::from_slice(&got.body).unwrap();
                        assert_eq!(body["data"]["message"], message, "{token}");
                    }
                    answers.push((method, got.shape()));
                }
            }
        }
        for (method, shape) in &answers {
            assert!(
                answers
                    .iter()
                    .filter(|(m, _)| m == method)
                    .all(|(_, s)| s == shape),
                "{token}: the answer depends on the hash or the mount"
            );
        }
    }

    for mount in MOUNTS {
        let path = format!("{mount}/v1/collections/{c}/preview-access");
        assert_eq!(call(&f.app, None, "GET", &path, None).await.0, 401);
    }
}

/// The client may send either casing of the ephemeral address compactly,
/// or the whole delegation; each reads the same file.
#[tokio::test]
async fn a_grant_in_each_form_reads_the_same_draft_file() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let (draft, bytes) = file(&f.pool, &f.store, Draft).await;
    let c = collection_of(&f.pool, &draft).await.unwrap();
    for form in [Form::Lowercase, Form::Checksummed, Form::Full] {
        let token = grant_parts(Owner, c, chrono::Utc::now(), form).token();
        let got = send(&f.app, Anonymous, "GET", &granted("", &token, &draft), &[]).await;
        assert_eq!(
            (got.status, &got.body),
            (StatusCode::OK, &bytes),
            "{form:?}"
        );
    }
}

#[tokio::test]
async fn a_granted_answer_is_never_publicly_cacheable_and_sends_no_referrer() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let (draft, bytes) = file(&f.pool, &f.store, Draft).await;
    let (minted, _) = file(&f.pool, &f.store, Minted).await;
    let c = collection_of(&f.pool, &draft).await.unwrap();
    let published = collection_of(&f.pool, &minted).await.unwrap();
    let token = grant(Owner, c);
    let past = format!("bytes={}-", bytes.len());
    for (label, method, path, headers, status) in [
        (
            "whole",
            "GET",
            granted("", &token, &draft),
            vec![],
            StatusCode::OK,
        ),
        (
            "head",
            "HEAD",
            granted("", &token, &draft),
            vec![],
            StatusCode::OK,
        ),
        (
            "range",
            "GET",
            granted("", &token, &draft),
            vec![("range", "bytes=0-1")],
            StatusCode::PARTIAL_CONTENT,
        ),
        (
            "unsatisfiable",
            "GET",
            granted("", &token, &draft),
            vec![("range", past.as_str())],
            StatusCode::RANGE_NOT_SATISFIABLE,
        ),
        (
            "published",
            "GET",
            granted("", &grant(Owner, published), &minted),
            vec![],
            StatusCode::OK,
        ),
        (
            "outside its collection",
            "GET",
            granted("", &token, &minted),
            vec![],
            StatusCode::NOT_FOUND,
        ),
        (
            "invalid",
            "GET",
            granted("", "v1.x.y", &draft),
            vec![],
            StatusCode::UNAUTHORIZED,
        ),
    ] {
        let got = send(&f.app, Anonymous, method, &path, &headers).await;
        assert_eq!(got.status, status, "{label}");
        assert_eq!(granted_headers(&got), GRANTED_HEADERS, "{label}");
        if status.is_success() {
            assert_eq!(got.header(header::CONTENT_SECURITY_POLICY), "sandbox");
            assert_eq!(got.header(header::X_CONTENT_TYPE_OPTIONS), "nosniff");
        }
    }
    let public = send(
        &f.app,
        Anonymous,
        "GET",
        &format!("/v1/storage/contents/{minted}"),
        &[],
    )
    .await;
    assert_eq!(
        granted_headers(&public),
        (PUBLIC_CACHE, ""),
        "the public route is unchanged"
    );
}

#[tokio::test]
async fn a_granted_read_ignores_signature_headers() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let (draft, bytes) = file(&f.pool, &f.store, Draft).await;
    let c = collection_of(&f.pool, &draft).await.unwrap();
    let token = grant(Owner, c);
    let as_stranger = send(&f.app, Stranger, "GET", &granted("", &token, &draft), &[]).await;
    assert_eq!(
        (as_stranger.status, as_stranger.body),
        (StatusCode::OK, bytes)
    );
    let stranger_grant = grant(Stranger, c);
    let as_owner = send(
        &f.app,
        Owner,
        "GET",
        &granted("", &stranger_grant, &draft),
        &[],
    )
    .await;
    assert_eq!(
        as_owner.status,
        StatusCode::NOT_FOUND,
        "the owner's signature opens nothing a stranger's grant can't"
    );
}

#[tokio::test]
async fn a_granted_read_spends_the_signers_read_budget() {
    let committee = FakeCommittee::down();
    let Some(f) = files_with(&committee, |state| {
        state.limits.wallet_reads = crate::limits::budget(2, std::time::Duration::from_secs(60));
    })
    .await
    else {
        return;
    };
    let (draft, _) = file(&f.pool, &f.store, Draft).await;
    let c = collection_of(&f.pool, &draft).await.unwrap();
    let token = grant(Owner, c);
    for _ in 0..2 {
        assert_eq!(granted_status(&f, &token, &draft).await, StatusCode::OK);
    }
    let got = send(&f.app, Anonymous, "GET", &granted("", &token, &draft), &[]).await;
    assert_eq!(got.status, StatusCode::TOO_MANY_REQUESTS);
    assert!(!got.header(header::RETRY_AFTER).is_empty());
    assert_eq!(granted_headers(&got), GRANTED_HEADERS);
    assert_eq!(
        granted_status(&f, &grant(Uploader, c), &draft).await,
        StatusCode::NOT_FOUND,
        "another signer's budget is its own"
    );
}

#[tokio::test]
async fn a_granted_path_that_is_not_a_canonical_hash_or_a_withheld_file_is_an_absent_one() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let (draft, _) = file(&f.pool, &f.store, Draft).await;
    let c = collection_of(&f.pool, &draft).await.unwrap();
    let token = grant(Owner, c);
    let absent = send(
        &f.app,
        Anonymous,
        "GET",
        &granted("", &token, &dcl_auth::hash_bytes_v1(b"nobody")),
        &[],
    )
    .await;
    assert_eq!(absent.status, StatusCode::NOT_FOUND);
    for raw in [
        "..%2F..%2Fetc%2Fpasswd",
        "%2E%2E",
        "A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5F6A1B2",
        "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52z%00",
    ] {
        let got = send(&f.app, Anonymous, "GET", &granted("", &token, raw), &[]).await;
        assert_eq!(got.shape(), absent.shape(), "{raw}");
    }
    f.denylist.operator_insert(&draft);
    let withheld = send(&f.app, Anonymous, "GET", &granted("", &token, &draft), &[]).await;
    assert_eq!(withheld.shape(), absent.shape());
}

#[tokio::test]
async fn the_granted_scope_check_reads_by_index() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let c = collection(&f.pool, Owner, false, None).await;
    sqlx::query(
        "WITH held AS (INSERT INTO builder.items (id, collection_id, eth_address, name, type, video, video_named_by) \
           SELECT gen_random_uuid(), $1, $2, 'Held', 'wearable', md5(n::text), $2 FROM generate_series(1, 2000) n \
           RETURNING id, video) \
         INSERT INTO builder.item_contents (item_id, file, hash, named_by) SELECT id, 'model.glb', video, $2 FROM held",
    )
    .bind(c)
    .bind(Owner.address())
    .execute(&f.pool)
    .await
    .unwrap();
    sqlx::raw_sql("ANALYZE builder.items, builder.item_contents")
        .execute(&f.pool)
        .await
        .unwrap();
    let mut conn = f.pool.acquire().await.unwrap();
    let hash: String = sqlx::query_scalar("SELECT md5('7')")
        .fetch_one(&mut *conn)
        .await
        .unwrap();
    for mode in ["force_custom_plan", "force_generic_plan"] {
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!("SET plan_cache_mode = {mode}")))
            .execute(&mut *conn)
            .await
            .unwrap();
        let plan: serde_json::Value = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "EXPLAIN (FORMAT JSON) {}",
            crate::access::granted_file_sql()
        )))
        .bind(&hash)
        .bind(c)
        .bind(true)
        .fetch_one(&mut *conn)
        .await
        .unwrap();
        let text = plan.to_string();
        for table in ["items", "item_contents"] {
            assert!(!seq_scans(&plan[0]["Plan"], table), "{mode}: {text}");
        }
        assert!(
            text.contains("\"Index Name\":\"item_contents_hash"),
            "{mode}: {text}"
        );
        assert!(text.contains("items_video_idx"), "{mode}: {text}");
    }
    sqlx::raw_sql("RESET plan_cache_mode")
        .execute(&mut *conn)
        .await
        .unwrap();
}

#[tokio::test]
async fn a_rejected_path_or_a_spent_source_budget_still_answers_privately() {
    let committee = FakeCommittee::down();
    let Some(f) = files_with(&committee, |state| {
        state.limits.source_reads = crate::limits::budget(1, std::time::Duration::from_secs(60));
    })
    .await
    else {
        return;
    };
    let source = [("x-real-ip", "203.0.113.9")];
    for mount in MOUNTS {
        let got = send(
            &f.app,
            Anonymous,
            "GET",
            &format!("{mount}/v1/storage/preview/%FF/contents/%FF"),
            &[],
        )
        .await;
        assert_eq!(got.status, StatusCode::BAD_REQUEST, "{mount}");
        assert_eq!(granted_headers(&got), GRANTED_HEADERS, "{mount}");
    }
    let fallback = f
        .app
        .clone()
        .merge(axum::Router::new().fallback(|| async { StatusCode::IM_A_TEAPOT }));
    for mount in MOUNTS {
        for path in [
            "v1.e30.AAAA/contents/abc/",
            "v1.e30.AAAA/",
            "v1.e30.AAAA",
            "v1.e30.AAAA/other/abc",
        ] {
            let got = send(
                &fallback,
                Anonymous,
                "GET",
                &format!("{mount}/v1/storage/preview/{path}"),
                &[],
            )
            .await;
            assert_eq!(got.status, StatusCode::NOT_FOUND, "{mount} {path}");
            assert_eq!(granted_headers(&got), GRANTED_HEADERS, "{mount} {path}");
        }
    }
    let path = granted("", "v1.e30.AAAA", &dcl_auth::hash_bytes_v1(b"nobody"));
    assert_eq!(
        send(&f.app, Anonymous, "GET", &path, &source).await.status,
        StatusCode::UNAUTHORIZED
    );
    let got = send(&f.app, Anonymous, "GET", &path, &source).await;
    assert_eq!(got.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(granted_headers(&got), GRANTED_HEADERS);
    let public = send(
        &f.app,
        Anonymous,
        "GET",
        "/v1/storage/contents/not-a-hash",
        &[("x-real-ip", "203.0.113.10")],
    )
    .await;
    assert_eq!(
        granted_headers(&public),
        ("no-store", ""),
        "the public route keeps its own headers"
    );
}

#[tokio::test]
async fn a_grant_that_does_not_verify_spends_no_wallet_budget() {
    let committee = FakeCommittee::down();
    let Some(f) = files_with(&committee, |state| {
        state.limits.wallet_reads = crate::limits::budget(1, std::time::Duration::from_secs(60));
    })
    .await
    else {
        return;
    };
    let (draft, _) = file(&f.pool, &f.store, Draft).await;
    let c = collection_of(&f.pool, &draft).await.unwrap();
    let expired = grant_at(
        Owner,
        c,
        chrono::Utc::now() - chrono::TimeDelta::minutes(11),
    );
    let valid = grant(Owner, c);
    let tampered = tampered_grant(Owner, c);
    for token in [&expired, &tampered] {
        for _ in 0..3 {
            assert_eq!(
                granted_status(&f, token, &draft).await,
                StatusCode::UNAUTHORIZED
            );
        }
    }
    assert_eq!(granted_status(&f, &valid, &draft).await, StatusCode::OK);
    assert_eq!(
        granted_status(&f, &valid, &draft).await,
        StatusCode::TOO_MANY_REQUESTS
    );
}

/// Whoever with a role brings the bytes of a name another wallet wrote, the
/// file opens by the item's own rule; the same name elsewhere keeps its
/// writer.
#[tokio::test]
async fn an_upload_by_any_role_backs_a_name_another_wallet_wrote() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    let open = [StatusCode::OK; 4];
    let closed = [StatusCode::NOT_FOUND; 4];

    let bytes = unique("named by the manager, sent by the owner");
    let hash = dcl_auth::hash_bytes_v1(&bytes);
    let contract = contract();
    let c = collection(&f.pool, Owner, false, Some(&contract)).await;
    copy_row(&f.pool, &contract, Owner, &[Manager]).await;
    let id = item(&f.pool, Owner, Some(c), true, false, &hash, Manager).await;
    let elsewhere = item(&f.pool, Namer, None, false, false, &hash, Namer).await;
    assert_eq!(read(&f.app, Anonymous, &hash).await, closed);
    assert_eq!(upload(&f.app, Owner, id, &bytes).await, StatusCode::OK);
    assert_eq!(read(&f.app, Anonymous, &hash).await, open);
    assert_eq!(
        writers(&f.pool, elsewhere).await,
        [("model.glb".to_string(), Namer.address())]
    );
    assert_eq!(upload(&f.app, Manager, id, &bytes).await, StatusCode::OK);
    assert_eq!(
        writers(&f.pool, id).await,
        [("model.glb".to_string(), Owner.address())],
        "a name whose wallet holds the bytes never moves"
    );

    sqlx::query("UPDATE builder.virtual_third_parties SET managers = $2 WHERE id = $1")
        .bind(PROVIDER_ID)
        .bind(vec![Provider.address(), Manager.address()])
        .execute(&f.pool)
        .await
        .unwrap();
    let bytes = unique("named by one provider manager, sent by another");
    let hash = dcl_auth::hash_bytes_v1(&bytes);
    let c = collection(&f.pool, Provider, true, None).await;
    let id = item(&f.pool, Owner, Some(c), false, false, &hash, Provider).await;
    assert_eq!(upload(&f.app, Manager, id, &bytes).await, StatusCode::OK);
    for caller in [Provider, Manager] {
        assert_eq!(read(&f.app, caller, &hash).await, open, "{caller:?}");
    }
    for caller in [Anonymous, Stranger, Owner, Committee] {
        assert_eq!(read(&f.app, caller, &hash).await, closed, "{caller:?}");
    }
}

/// A video only the item's row names, uploaded by one role holder, reads for
/// the others and nobody else, a curator of a sibling's submission included.
#[tokio::test]
async fn a_private_video_only_the_items_row_names_reads_for_every_role() {
    let committee = FakeCommittee::with(&[&Committee.address()]);
    let Some(f) = files(&committee).await else {
        return;
    };
    let bytes = unique("private video");
    let hash = dcl_auth::hash_bytes_v1(&bytes);
    f.store.store(&hash, bytes.clone().into()).await.unwrap();
    record(&f.pool, &hash, bytes.len(), Uploader).await;
    let c = collection(&f.pool, Owner, true, None).await;
    video_item(&f.pool, Owner, c, &hash, Uploader).await;
    sqlx::query("UPDATE builder.items SET blockchain_item_id = NULL WHERE collection_id = $1")
        .bind(c)
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(
        read(&f.app, Provider, &hash).await,
        [StatusCode::NOT_FOUND; 4],
        "bytes the videos route didn't take are no video"
    );
    video_record(&f.pool, &hash).await;
    let as_each = async || {
        let mut answers = Vec::new();
        for caller in [Provider, Committee, Owner, Anonymous] {
            let direct = read(&f.app, caller, &hash).await;
            assert!(direct.iter().all(|s| *s == direct[0]), "{caller:?}");
            let granted = match caller {
                Anonymous => direct[0],
                _ => granted_status(&f, &grant(caller, c), &hash).await,
            };
            answers.push((direct[0].as_u16(), granted.as_u16()));
        }
        answers
    };
    let (open, closed) = ((200, 200), (404, 404));
    assert_eq!(as_each().await, [open, closed, closed, closed]);
    let sibling = item(
        &f.pool,
        Owner,
        Some(c),
        false,
        false,
        &dcl_auth::hash_bytes_v1(&unique("sibling")),
        Owner,
    )
    .await;
    curate(&f.pool, sibling, "pending").await;
    assert_eq!(as_each().await, [open, closed, closed, closed]);
}

/// The items listing tells a role holder an uncurated linked item isn't
/// published, so a page reads its files signed. The committee gets no such
/// read: an approval deploys every file the item names, so a published item
/// of another wallet naming the hash would publish the private file.
#[tokio::test]
async fn a_curator_never_opens_a_private_file_a_published_item_names_by_its_hash_alone() {
    let committee = FakeCommittee::with(&[&Committee.address()]);
    let Some(f) = files(&committee).await else {
        return;
    };
    let (hash, _) = file(&f.pool, &f.store, UncuratedInCurated).await;
    let c = collection_of(&f.pool, &hash).await.unwrap();
    let (theirs, _) = file(&f.pool, &f.store, OnChain).await;
    sqlx::query(
        "INSERT INTO builder.item_contents (item_id, file, hash, named_by) \
         SELECT item_id, 'copied.glb', $2, $3 FROM builder.item_contents WHERE hash = $1",
    )
    .bind(&theirs)
    .bind(&hash)
    .bind(Stranger.address())
    .execute(&f.pool)
    .await
    .unwrap();
    for (caller, expected) in [
        (Committee, StatusCode::NOT_FOUND),
        (Provider, StatusCode::OK),
    ] {
        let path = format!("/v1/collections/{c}/items");
        let (status, body) = call(&f.app, caller.key(), "GET", &path, None).await;
        assert_eq!(status, 200, "{body}");
        let listed = body["data"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["contents"]["model.glb"] == hash.as_str())
            .unwrap();
        assert_eq!(listed["is_published"], false, "{caller:?}");
        assert_eq!(
            read(&f.app, caller, &hash).await,
            [expected; 4],
            "{caller:?}"
        );
    }
}

#[tokio::test]
async fn a_published_collections_public_files_preview_while_the_role_cant_be_told() {
    let committee = FakeCommittee::with(&[&Committee.address()]);
    let Some(f) = files(&committee).await else {
        return;
    };
    let (public, _) = file(&f.pool, &f.store, OnChain).await;
    let (private, _) = file(&f.pool, &f.store, ManagerRecordOnly).await;
    let (draft, _) = file(&f.pool, &f.store, Draft).await;
    let of = async |hash: &str| collection_of(&f.pool, hash).await.unwrap();
    let (public_c, private_c, draft_c) = (of(&public).await, of(&private).await, of(&draft).await);
    fresh_pass(&f.pool, 31).await;
    for caller in [Owner, Stranger] {
        assert_eq!(
            granted_status(&f, &grant(caller, public_c), &public).await,
            StatusCode::OK,
            "{caller:?}"
        );
        assert_eq!(
            granted_status(&f, &grant(caller, private_c), &private).await,
            StatusCode::SERVICE_UNAVAILABLE,
            "{caller:?}"
        );
    }
    assert_eq!(
        granted_status(&f, &grant(Owner, draft_c), &draft).await,
        StatusCode::OK,
        "an owner's draft needs no fresh copy"
    );
}

#[tokio::test]
async fn a_standard_collections_file_never_waits_for_the_registry() {
    let committee = FakeCommittee::down();
    let Some(f) = files(&committee).await else {
        return;
    };
    sqlx::query("DELETE FROM shop.chain_cursor WHERE indexer = 'third_party_registry'")
        .execute(&f.pool)
        .await
        .unwrap();
    let (draft, _) = file(&f.pool, &f.store, Draft).await;
    let (linked, _) = file(&f.pool, &f.store, ThirdParty).await;
    for (hash, caller, status) in [
        (&draft, Owner, StatusCode::OK),
        (&draft, Stranger, StatusCode::NOT_FOUND),
        (&linked, Provider, StatusCode::SERVICE_UNAVAILABLE),
    ] {
        let c = collection_of(&f.pool, hash).await.unwrap();
        assert_eq!(read(&f.app, caller, hash).await, [status; 4], "{caller:?}");
        assert_eq!(
            granted_status(&f, &grant(caller, c), hash).await,
            status,
            "{caller:?}"
        );
    }
}
