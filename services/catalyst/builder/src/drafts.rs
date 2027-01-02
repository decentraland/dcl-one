//! The node's own draft listings ("my collections", "my item drafts") and the
//! reads of uploaded files by hash (`builder.uploaded_contents`, the bytes in
//! the ONE blob store).

use serde::Serialize;
use serde_json::Value;

use crate::access::{FileRead, Wallet};
use crate::chain_state::{self, ReadView};
use crate::storage::OpenedContent;

use super::http::ApiError;
use super::items::{CollectionMetaOut, CollectionMetaRow, ItemsComponent, collection_meta_columns};

/// A granted file, open in the tree that holds it.
pub struct OpenedFile {
    tree: std::sync::Arc<crate::storage::Storage>,
    pub content: OpenedContent,
}

#[derive(Debug, sqlx::FromRow)]
struct CollectionListingRow {
    #[sqlx(flatten)]
    collection: CollectionMetaRow,
    item_count: i64,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export, export_to = "builder/"))]
pub struct CollectionListingOut {
    #[serde(flatten)]
    pub collection: CollectionMetaOut,
    pub item_count: i64,
}

pub fn valid_filename(file: &str) -> bool {
    !file.is_empty()
        && file.len() <= 256
        && !file.contains(['\\', '\0'])
        && file
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
}

fn collection_listing(view: &ReadView) -> String {
    format!(
        "SELECT {}, (SELECT count(*) FROM builder.items i WHERE i.collection_id=c.id) AS item_count \
         FROM {}",
        collection_meta_columns(view),
        view.collections()
    )
}

fn draft_predicate(view: &ReadView) -> String {
    format!("(NOT {} OR c.third_party_id IS NOT NULL)", view.published())
}

/// The newest drafts one listing answers, of collections or of items.
pub const DRAFTS_CAP: i64 = 5_000;

const ITEM_DRAFT_LISTING: &str = "SELECT jsonb_build_object('id', id, 'name', name, 'type', type, 'collection_id', collection_id) FROM builder.items";

fn item_draft_predicate(view: &ReadView) -> String {
    format!(
        "NOT EXISTS (SELECT 1 FROM builder.collections c WHERE c.id=items.collection_id \
         AND (c.publication_pending OR {}))",
        view.published_subquery()
    )
}

fn listing_out(rows: &[CollectionListingRow]) -> Vec<CollectionListingOut> {
    rows.iter()
        .map(|row| CollectionListingOut {
            collection: CollectionMetaOut::from(&row.collection),
            item_count: row.item_count,
        })
        .collect()
}

impl ItemsComponent {
    /// "My collections", the newest [`DRAFTS_CAP`]: the owner's unpublished standard collections
    /// (`collections_owner_idx`), and the unpublished and published linked
    /// collections of the providers it manages.
    pub async fn collection_drafts(
        &self,
        wallet: &Wallet,
    ) -> Result<Vec<CollectionListingOut>, ApiError> {
        let (mut tx, view) =
            chain_state::read_catalogue(&self.pool, &self.clock, self.network.chain_id).await?;
        let rows = sqlx::query_as::<_, CollectionListingRow>(sqlx::AssertSqlSafe(format!(
            "{} WHERE ((c.eth_address = $1 AND c.third_party_id IS NULL) OR c.third_party_id = ANY($2)) \
             AND {} ORDER BY c.updated_at DESC LIMIT $3",
            collection_listing(&view),
            draft_predicate(&view)
        )))
        .bind(wallet.address())
        .bind(wallet.provider_ids())
        .bind(DRAFTS_CAP)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(listing_out(&rows))
    }

    /// "My item drafts", the newest [`DRAFTS_CAP`]: the wallet's unpublished items with no collection
    /// (`items_owner_updated_idx`), and those of the draft standard
    /// collections it owns (`collections_owner_idx`) and of the providers it
    /// manages.
    pub async fn item_drafts(&self, wallet: &Wallet) -> Result<Vec<Value>, ApiError> {
        let (mut tx, view) =
            chain_state::read_catalogue(&self.pool, &self.clock, self.network.chain_id).await?;
        let rows = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "{ITEM_DRAFT_LISTING} WHERE NOT is_published AND {} \
             AND ((collection_id IS NULL AND eth_address = $1) OR collection_id IN (SELECT c.id \
               FROM builder.collections c WHERE (c.eth_address = $1 AND c.third_party_id IS NULL) \
               OR c.third_party_id = ANY($2))) ORDER BY updated_at DESC LIMIT $3",
            item_draft_predicate(&view)
        )))
        .bind(wallet.address())
        .bind(wallet.provider_ids())
        .bind(DRAFTS_CAP)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(rows)
    }

    #[cfg(test)]
    pub async fn uploaded_content_exists(&self, hash: &str) -> Result<bool, ApiError> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM builder.uploaded_contents WHERE hash=$1)",
        )
        .bind(hash)
        .fetch_one(&self.pool)
        .await?)
    }

    /// The accepted upload's bytes, whole.
    #[cfg(test)]
    pub async fn uploaded_content(&self, hash: &str) -> Result<Option<bytes::Bytes>, ApiError> {
        if !self.uploaded_content_exists(hash).await? {
            return Ok(None);
        }
        self.blobs.retrieve(hash).await.map_err(ApiError::from)
    }

    /// The file [`crate::access::read_file`] granted, opened once for its whole
    /// answer; `None` when the store holds no bytes for it. The item-files tree drops
    /// an approved file once no item names it; the content tree still has it.
    pub async fn open_file(&self, read: &FileRead) -> Result<Option<OpenedFile>, ApiError> {
        for tree in [&self.blobs, &self.content] {
            if let Some(content) = tree.open(read.hash()).await? {
                return Ok(Some(OpenedFile {
                    tree: tree.clone(),
                    content,
                }));
            }
        }
        Ok(None)
    }

    /// The body of the file `opened` by [`open_file`](Self::open_file): `range`, or the whole
    /// file after `consumed`. Read whole when small, else streamed under a pin of the
    /// file's tree that lives as long as the body, so the collector on another process
    /// does not cut it. `None` when the file is gone; 503 when no pin could be taken.
    pub async fn file_body(
        &self,
        read: &FileRead,
        opened: OpenedFile,
        consumed: bytes::Bytes,
        range: Option<(u64, u64)>,
    ) -> Result<Option<axum::body::Body>, ApiError> {
        use crate::storage::gc::{GcError, handoff::Served};

        let served = self
            .pins
            .body(
                &self.pool,
                &opened.tree,
                read.hash(),
                opened.content,
                consumed,
                range,
            )
            .await;
        match served {
            Ok(Served::Body(body)) => Ok(Some(body)),
            Ok(Served::Gone) => Ok(None),
            Err(GcError::Store(error)) => Err(error.into()),
            Err(error) => {
                tracing::warn!(hash = read.hash(), %error, "no stream pin; the file is not served");
                Err(ApiError::service_unavailable(
                    "the file cannot be served right now; retry",
                ))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_paths_allow_subdirectories_without_escape() {
        assert!(valid_filename("textures/skin.png"));
        for bad in [
            "",
            "../skin.png",
            "/skin.png",
            "a/../b",
            "a\\b",
            "a//b",
            "a\0b",
        ] {
            assert!(!valid_filename(bad), "{bad}");
        }
    }
}
