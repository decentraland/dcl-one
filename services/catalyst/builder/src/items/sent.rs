//! `builder.items.sent_files`: while a public item holds a change nobody sent
//! to review, the hashes it named before the change; NULL otherwise.

use sqlx::PgConnection;
use uuid::Uuid;

use crate::chain_state::DecisionView;
use crate::content::JsJson;
use crate::curation::{ITEM_CURATED, newest_item_curation};
use crate::http::ApiError;

/// Whether a save changes what a review reads of an item's `data`: anything
/// but its tags, live without a review, and its permissions, which no entity
/// holds, so nothing could send them.
pub(crate) fn data_changed(before: &str, after: &JsJson) -> Result<bool, ApiError> {
    let before: JsJson = serde_json::from_str(before)
        .map_err(|e| ApiError::internal(format!("stored item data: {e}")))?;
    let reviewed = |data: &JsJson| -> std::collections::BTreeMap<String, JsJson> {
        data.as_object()
            .unwrap_or_default()
            .iter()
            .filter(|(key, _)| !["tags", "requiredPermissions"].contains(&key.as_str()))
            .cloned()
            .collect()
    };
    Ok(reviewed(&before) != reviewed(after))
}

/// Records a save of `item` on the save's transaction, once its new names are
/// written. A public item with no review open keeps the first `replaced`, the
/// hashes it named before a save that changed it (`None`: unchanged); any
/// other item has nothing unsent, since an open review takes the saved files.
pub(crate) async fn on_save(
    conn: &mut PgConnection,
    view: &DecisionView,
    item: Uuid,
    replaced: Option<&[&str]>,
) -> Result<(), ApiError> {
    // With no curation, a published standard collection is in its first review until the chain approves it.
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "UPDATE builder.items saved SET sent_files = next.sent_files FROM ( \
           SELECT CASE WHEN CASE WHEN c.third_party_id IS NOT NULL \
               THEN {ITEM_CURATED} AND {item_status} <> 'pending' \
               ELSE {published} AND COALESCE( \
                 (SELECT k.status FROM builder.collection_curations k WHERE k.collection_id = c.id \
                   ORDER BY k.created_at DESC LIMIT 1), \
                 CASE WHEN {approved} THEN 'approved' ELSE 'pending' END) <> 'pending' END \
             THEN COALESCE(i.sent_files, $2) END AS sent_files \
           FROM builder.items i JOIN builder.collections c ON c.id = i.collection_id {chain_join} \
           WHERE i.id = $1) next \
         WHERE saved.id = $1 AND saved.sent_files IS DISTINCT FROM next.sent_files",
        item_status = newest_item_curation("i.id", "k.status"),
        published = view.published(),
        approved = view.approved(),
        chain_join = view.chain_join(),
    )))
    .bind(item)
    .bind(replaced)
    .execute(conn)
    .await?;
    Ok(())
}

/// Records that a role holder sent the standard collection `collection` to
/// review. A linked collection's items are sent one by one ([`items_sent`]).
pub(crate) async fn collection_sent(
    conn: &mut PgConnection,
    collection: Uuid,
) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE builder.items i SET sent_files = NULL FROM builder.collections c \
         WHERE c.id = $1 AND c.third_party_id IS NULL AND i.collection_id = c.id AND i.sent_files IS NOT NULL",
    )
    .bind(collection)
    .execute(conn)
    .await?;
    Ok(())
}

/// Records that a role holder sent the linked `items` to review.
pub(crate) async fn items_sent(conn: &mut PgConnection, items: &[Uuid]) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE builder.items SET sent_files = NULL WHERE id = ANY($1) AND sent_files IS NOT NULL",
    )
    .bind(items)
    .execute(conn)
    .await?;
    Ok(())
}
