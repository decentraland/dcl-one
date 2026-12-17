//! Both Social protocols publish a token before admission. Registration,
//! last disconnect and pending-call creation share the wallet transaction lock.
//! A lost database connection never proves a wallet went offline.
use super::context::Context;
use crate::comms::gatekeeper::voice::db::{PrivateVoiceChatRow, voice_row};
use crate::shared::rpc::ws::SocketClose;
use sqlx::{PgPool, Postgres, Transaction};
use std::{sync::Arc, time::Duration};
use uuid::Uuid;

pub(super) struct Membership {
    address: String,
    token: Uuid,
    ctx: Context,
}

impl Drop for Membership {
    fn drop(&mut self) {
        // An aborted upgrade stops renewing its row. The expiry pass reaps it.
        self.ctx.0.voice_sockets.remove(&self.token);
    }
}

async fn serialized<'a>(pool: &'a PgPool, wallet: &str) -> sqlx::Result<Transaction<'a, Postgres>> {
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
        .execute(&mut *tx)
        .await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('private-voice:' || $1))")
        .bind(wallet)
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

impl Context {
    pub(super) async fn enter_voice_presence(
        &self,
        wallet: &str,
        close: &Arc<SocketClose>,
    ) -> sqlx::Result<Option<Membership>> {
        if !self.voice().is_configured() {
            return Ok(None);
        }
        let address = wallet.to_lowercase();
        let token = Uuid::new_v4();
        let mut tx = serialized(self.db().pool(), &address).await?;
        sqlx::query(
            "INSERT INTO social.voice_socket (token,address,valid_until)
                     VALUES ($1,$2,timezone('UTC',clock_timestamp()) + interval '2 minutes')",
        )
        .bind(token)
        .bind(&address)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        self.0.voice_sockets.insert(token, Arc::downgrade(close));
        self.0.voice_started.notify_one();
        Ok(Some(Membership {
            address,
            token,
            ctx: self.clone(),
        }))
    }

    pub(super) async fn leave_voice_presence(&self, membership: Option<Membership>) {
        let Some(membership) = membership else { return };
        match membership.release().await {
            Ok(Some(call)) => self.notify_disconnected(&call, &membership.address).await,
            Ok(None) => (),
            Err(error) => tracing::warn!(%error,"could not verify final Social disconnect"),
        }
    }

    /// Expired tokens are cleaned independently of new connections. They
    /// cannot authorize deleting a pending call. Normal call expiry still runs.
    pub(super) async fn maintain_voice_presence(&self) {
        let mut failures = 0;
        loop {
            while self.0.voice_sockets.is_empty() {
                failures = 0;
                self.0.voice_started.notified().await;
            }
            tokio::time::sleep(Duration::from_secs(30)).await;
            let ids: Vec<_> = self.0.voice_sockets.iter().map(|e| *e.key()).collect();
            if ids.is_empty() {
                continue;
            }
            let renew = sqlx::query_scalar::<_,Uuid>("UPDATE social.voice_socket
                SET valid_until = timezone('UTC',clock_timestamp()) + interval '2 minutes'
                WHERE token = ANY($1) AND valid_until > timezone('UTC',clock_timestamp()) RETURNING token")
                .bind(&ids).fetch_all(self.db().pool());
            let renewed: std::collections::HashSet<_> =
                match tokio::time::timeout(Duration::from_secs(10), renew).await {
                    Ok(Ok(ids)) => {
                        failures = 0;
                        ids.into_iter().collect()
                    }
                    _ => {
                        failures += 1;
                        tracing::warn!(failures, "Social socket renewal unavailable");
                        // One transient miss fits the two-minute validity window.
                        if failures < 2 {
                            continue;
                        }
                        Default::default()
                    }
                };
            for id in ids {
                if !renewed.contains(&id)
                    && let Some(entry) = self.0.voice_sockets.get(&id)
                    && let Some(close) = entry.upgrade()
                {
                    close.end(1013, "Voice presence unavailable");
                }
            }
        }
    }
}

impl Membership {
    async fn release(&self) -> sqlx::Result<Option<PrivateVoiceChatRow>> {
        let closed_at = chrono::Utc::now().naive_utc();
        let mut tx = serialized(self.ctx.db().pool(), &self.address).await?;
        let owned = sqlx::query(
            "DELETE FROM social.voice_socket WHERE token=$1 AND address=$2
            AND valid_until > timezone('UTC',clock_timestamp())",
        )
        .bind(self.token)
        .bind(&self.address)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if owned != 1 {
            return Ok(None);
        }
        // Take the same row lock as acceptance, then check participants with
        // a fresh statement snapshot. Never select a successor after waiting.
        let candidate: Option<Uuid> = sqlx::query_scalar("SELECT id FROM social.private_voice_chats c
            WHERE (caller_address=$1 OR callee_address=$1) AND created_at <= $2
              AND NOT EXISTS (SELECT 1 FROM social.voice_socket WHERE address=$1)
              AND NOT EXISTS (SELECT 1 FROM social.private_voice_chat_participants p WHERE p.call_id=c.id)
            ORDER BY created_at DESC LIMIT 1 FOR UPDATE")
            .bind(&self.address).bind(closed_at).fetch_optional(&mut *tx).await?;
        let row = if let Some(id) = candidate {
            sqlx::query(
                "DELETE FROM social.private_voice_chats WHERE id=$1 AND NOT EXISTS
                 (SELECT 1 FROM social.private_voice_chat_participants p WHERE p.call_id=$1)
                 RETURNING id,caller_address,callee_address",
            )
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
        } else {
            None
        };
        tx.commit().await?;
        Ok(row.as_ref().map(voice_row))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc::{db::Db, profiles::Profiles, voice::fake::FakeVoiceRooms};

    #[tokio::test]
    async fn only_the_last_registered_socket_can_end_a_pending_call() {
        let Some(pool) = crate::db::scratch::isolated_pool(4).await else {
            return;
        };
        let context = || {
            Context::new(
                Default::default(),
                Db::new(pool.clone()),
                Profiles::new(None),
                Arc::new(FakeVoiceRooms::new(pool.clone())),
            )
        };
        let (a, b) = (context(), context());
        let close = Arc::new(SocketClose::default());
        let open = |who: Context| {
            let close = close.clone();
            async move {
                who.enter_voice_presence("Alice", &close)
                    .await
                    .unwrap()
                    .unwrap()
            }
        };
        let first = open(a).await;
        let other = open(b.clone()).await;
        let insert = || {
            sqlx::query_scalar::<_,Uuid>("INSERT INTO social.private_voice_chats(id,caller_address,callee_address) VALUES(gen_random_uuid(),'alice','bob') RETURNING id").fetch_one(&pool)
        };
        let id = insert().await.unwrap();
        assert!(first.release().await.unwrap().is_none());
        assert_eq!(other.release().await.unwrap().unwrap().id, id);
        let new_id = insert().await.unwrap();
        assert!(first.release().await.unwrap().is_none());
        let last = open(b).await;
        sqlx::query("INSERT INTO social.private_voice_chat_participants(call_id,address,status) VALUES($1,'bob','connected')").bind(new_id).execute(&pool).await.unwrap();
        assert!(last.release().await.unwrap().is_none());
        assert_eq!(
            sqlx::query_scalar::<_, Uuid>("SELECT id FROM social.private_voice_chats")
                .fetch_one(&pool)
                .await
                .unwrap(),
            new_id
        );
    }
}
