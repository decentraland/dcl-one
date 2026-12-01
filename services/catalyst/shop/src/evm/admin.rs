//! The operator's durable broadcast toggle and signer preference.
//! Every authorization reads one PostgreSQL row. A successful read authorizes
//! that operation; an operator edit does not retract a send already authorized.

use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::PgPool;

use super::errors::ApiError;

const CONTROL_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SignerPreference {
    Auto,
    Oz,
    Direct,
}

impl SignerPreference {
    fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Oz => "oz",
            Self::Direct => "direct",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Snapshot {
    pub enabled: bool,
    pub signer: SignerPreference,
    pub revision: i64,
}

impl Snapshot {
    fn decode((enabled, signer, revision): (bool, String, i64)) -> sqlx::Result<Self> {
        let signer = match signer.as_str() {
            "auto" => SignerPreference::Auto,
            "oz" => SignerPreference::Oz,
            "direct" => SignerPreference::Direct,
            _ => {
                return Err(sqlx::Error::Protocol(
                    "invalid relayer signer preference".into(),
                ));
            }
        };
        Ok(Self {
            enabled,
            signer,
            revision,
        })
    }
}

#[derive(Debug)]
pub struct RelayerControl {
    pool: PgPool,
}

impl RelayerControl {
    pub fn new(pool: PgPool) -> Arc<Self> {
        Arc::new(Self { pool })
    }

    pub async fn read(&self) -> Result<Snapshot, ApiError> {
        bounded(async {
            let row = sqlx::query_as(
                "SELECT enabled, signer_preference, revision FROM shop.relayer_control WHERE singleton",
            )
            .fetch_one(&self.pool)
            .await?;
            Snapshot::decode(row)
        }).await
    }

    pub async fn set_enabled(&self, enabled: bool, actor: &str) -> Result<Snapshot, ApiError> {
        self.update(Some(enabled), None, actor).await
    }

    pub async fn set_signer(
        &self,
        signer: SignerPreference,
        actor: &str,
    ) -> Result<Snapshot, ApiError> {
        self.update(None, Some(signer), actor).await
    }

    async fn update(
        &self,
        enabled: Option<bool>,
        signer: Option<SignerPreference>,
        actor: &str,
    ) -> Result<Snapshot, ApiError> {
        bounded(async {
            let mut tx = self.pool.begin().await?;
            let previous = Snapshot::decode(sqlx::query_as(
                "SELECT enabled, signer_preference, revision FROM shop.relayer_control WHERE singleton FOR UPDATE",
            ).fetch_one(&mut *tx).await?)?;
            let updated = Snapshot::decode(sqlx::query_as(
                "UPDATE shop.relayer_control SET enabled = COALESCE($1, enabled), \
                 signer_preference = COALESCE($2, signer_preference), revision = revision + 1, \
                 updated_at = timezone('UTC', now()) WHERE singleton \
                 RETURNING enabled, signer_preference, revision",
            ).bind(enabled).bind(signer.map(SignerPreference::as_str)).fetch_one(&mut *tx).await?)?;
            let (action, detail) = if enabled.is_some() {
                ("relayer.toggle", json!({ "previous": previous.enabled, "enabled": updated.enabled, "revision": updated.revision }))
            } else {
                ("relayer.signer", json!({ "previous": previous.signer, "preference": updated.signer, "revision": updated.revision }))
            };
            sqlx::query(
                "INSERT INTO ops.admin_audit (actor, domain, action, target, detail) \
                 VALUES ($1, 'economy', $2, 'relayer', $3)",
            ).bind(actor).bind(action).bind(detail).execute(&mut *tx).await?;
            tx.commit().await?;
            Ok(updated)
        }).await
    }
}

async fn bounded<T>(
    operation: impl std::future::Future<Output = sqlx::Result<T>>,
) -> Result<T, ApiError> {
    match tokio::time::timeout(CONTROL_TIMEOUT, operation).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(error)) => {
            tracing::error!(%error, "relayer control unavailable");
            Err(unavailable())
        }
        Err(error) => {
            tracing::error!(%error, "relayer control timed out");
            Err(unavailable())
        }
    }
}

fn unavailable() -> ApiError {
    ApiError::RelayerUnavailable("The operator's relayer control could not be read or committed; no new broadcast is authorized.".into())
}
