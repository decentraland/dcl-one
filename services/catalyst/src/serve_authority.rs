//! One per-serve subscription for committed world/scene authority hints.
//! The callbacks only queue bounded local work; periodic domain recovery is required.
use std::sync::Arc;

use crate::{comms, jobs, worlds};

pub(super) fn observe(
    jobs: &jobs::Jobs,
    comms: &Arc<comms::gatekeeper::CommsState>,
    host: Option<Arc<worlds::scene_state::SceneHostState>>,
) {
    if !comms.livekit.configured && host.is_none() {
        return;
    }
    let comms = comms.clone();
    comms::gatekeeper::streaming::observe_authority_changes(jobs, move |payload| {
        if comms.livekit.configured {
            comms.authority_changed(&payload);
        }
        if let Some(host) = &host {
            host.authority_changed(&payload);
        }
        std::future::ready(())
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use comms::interfaces::test_support::{StubDirectory, StubPolicy, StubScenes};
    use sqlx::PgPool;
    use std::time::Duration;

    fn node(pool: PgPool) -> Arc<comms::gatekeeper::CommsState> {
        let mut settings = comms::gatekeeper::Settings::for_tests();
        settings.livekit.configured = true;
        Arc::new(comms::gatekeeper::CommsState::new(
            pool,
            crate::http::Outbound::for_tests(),
            settings,
            None,
            None,
            Arc::new(StubPolicy::default()),
            Arc::new(StubScenes::default()),
            Arc::new(comms::presence::Presence::new()),
            Arc::new(StubDirectory::default()),
        ))
    }

    #[tokio::test]
    async fn fleet_disabled_single_slot_startup_leaves_sql_available() {
        let Some(pool) = crate::db::scratch::isolated_pool(1).await else {
            return;
        };
        let comms = node(pool.clone());
        let jobs = jobs::Jobs::new()
            .with_fleet_jobs(false)
            .with_wake_pool(pool.clone())
            .with_hint_channels(comms::gatekeeper::streaming::AUTHORITY_CHANNELS);
        observe(&jobs, &comms, None);
        assert!(
            crate::shared::test_wait::until(async || {
                jobs.report().iter().any(|job| {
                    job.name == "job-wakes"
                        && matches!(job.state, jobs::JobState::Running)
                        && job.progress.as_deref() == Some("listening")
                })
            })
            .await,
            "the shared listener subscribed before the serving pool was checked"
        );
        let value: i32 = tokio::time::timeout(
            Duration::from_secs(1),
            sqlx::query_scalar("SELECT 1").fetch_one(&pool),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            value, 1,
            "the shared subscription leaves the only SQL slot available"
        );
        assert!(jobs.shutdown(Duration::from_secs(1)).await.is_empty());
    }

    #[tokio::test]
    async fn fleet_disabled_startup_shares_one_listener_and_retains_both_api_slots() {
        let Some(pool) = crate::db::scratch::isolated_pool(2).await else {
            return;
        };
        let comms = node(pool.clone());
        let jobs = jobs::Jobs::new()
            .with_fleet_jobs(false)
            .with_wake_pool(pool.clone())
            .with_hint_channels(comms::gatekeeper::streaming::AUTHORITY_CHANNELS);
        observe(&jobs, &comms, None);
        tokio::time::timeout(Duration::from_secs(5),async {
            loop {
                let listening:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND state='idle' AND query LIKE 'LISTEN%' AND query LIKE '%world_authority%')")
                    .fetch_one(&pool).await.unwrap();
                if listening { break; }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("the non-leased listener subscribes even when fleet jobs stand down");
        assert!(
            jobs.report()
                .iter()
                .any(|job| job.name == "job-wakes" && matches!(job.state, jobs::JobState::Running))
        );
        sqlx::query("SELECT pg_notify('world_authority','world:listener-test.dcl.eth')")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(jobs.report().len(), 1);
        let first = pool.acquire().await.unwrap();
        let second = tokio::time::timeout(Duration::from_secs(1), pool.acquire())
            .await
            .unwrap()
            .unwrap();
        drop((first, second));
        assert!(jobs.shutdown(Duration::from_secs(2)).await.is_empty());
    }
}
