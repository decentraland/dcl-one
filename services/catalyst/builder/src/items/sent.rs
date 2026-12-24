//! `builder.items.sent_files`: while a public item holds a change nobody sent
//! to review, the hashes it named before the change; NULL otherwise.

use sqlx::PgConnection;
use uuid::Uuid;

use crate::chain_state::DecisionView;
use crate::content::{JsJson, js_stringify};
use crate::curation::{ITEM_CURATED, newest_item_curation};
use crate::http::ApiError;

/// The `data` keys that never count as a change and that every reader gets
/// live: the tags, which need no review, and the permissions, which no entity
/// holds, so nothing could send them.
pub(crate) const LIVE_DATA: [&str; 2] = ["tags", "requiredPermissions"];

/// Whether a save changes what a review reads of an item's `data`: anything
/// but [`LIVE_DATA`].
pub(crate) fn data_changed(before: &str, after: &JsJson) -> Result<bool, ApiError> {
    // As `serde_json` values, which compare equal whatever the order of their keys.
    let reviewed = |data: &str| -> Result<serde_json::Value, ApiError> {
        let mut data: serde_json::Value = serde_json::from_str(data)
            .map_err(|e| ApiError::internal(format!("item data: {e}")))?;
        if let Some(fields) = data.as_object_mut() {
            fields.retain(|key, _| !LIVE_DATA.contains(&key.as_str()));
        }
        Ok(data)
    };
    Ok(reviewed(before)? != reviewed(&js_stringify(after))?)
}

/// Records a save of `item` on the save's transaction, once its new names are
/// written. A public item with no review open keeps the first `replaced`, the
/// hashes it named before a save that changed it (`None`: unchanged). Under an
/// open review a save adds no set, since it joins the review, and drops none:
/// a set still there is a change its creator had not sent when the committee
/// opened the review. Any other item has nothing unsent.
pub(crate) async fn on_save(
    conn: &mut PgConnection,
    view: &DecisionView,
    item: Uuid,
    replaced: Option<&[&str]>,
) -> Result<(), ApiError> {
    // With no curation, a published standard collection is in its first review until the chain approves it.
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "UPDATE builder.items saved SET sent_files = next.sent_files FROM ( \
           SELECT CASE WHEN CASE WHEN c.third_party_id IS NOT NULL THEN {ITEM_CURATED} ELSE {published} END \
             THEN COALESCE(i.sent_files, CASE WHEN CASE WHEN c.third_party_id IS NOT NULL THEN {item_status} \
               ELSE COALESCE( \
                 (SELECT k.status FROM builder.collection_curations k WHERE k.collection_id = c.id \
                   ORDER BY k.created_at DESC LIMIT 1), \
                 CASE WHEN {approved} THEN 'approved' ELSE 'pending' END) END <> 'pending' \
               THEN $2 END) END AS sent_files \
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

/// 409 while one of `items` has a change nobody sent: an item's approval
/// attests its latest content hash, which would be the unsent one.
pub(crate) async fn all_sent(conn: &mut PgConnection, items: &[Uuid]) -> Result<(), ApiError> {
    let unsent: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM builder.items WHERE id = ANY($1) AND sent_files IS NOT NULL ORDER BY id",
    )
    .bind(items)
    .fetch_all(conn)
    .await?;
    if unsent.is_empty() {
        return Ok(());
    }
    Err(
        ApiError::conflict("The items have changes that were not submitted for review")
            .with_data(serde_json::json!({ "itemIds": unsent })),
    )
}
