use super::helpers::{SocialError, stream_for};
use super::{ServerStreamResponse, SocialServiceImpl};
use crate::rpc::context::Context;
use crate::rpc::drpc::service_module_definition::ProcedureContext;
use crate::rpc::drpc::stream_protocol::Generator;
use crate::rpc::profiles::friend_profile;
use crate::rpc::proto::v2::*;
use crate::rpc::pubsub::SocialEvent;
use tokio::sync::broadcast::error::RecvError;

impl SocialServiceImpl {
    pub(crate) async fn subscribe_to_friendship_updates(
        &self,
        context: ProcedureContext<Context>,
        cancellation: tokio_util::sync::CancellationToken,
    ) -> Result<ServerStreamResponse<FriendshipUpdate>, SocialError> {
        let me = Self::caller(&context)?;
        let ctx = context.server_context.clone();
        let mut rx = ctx.pubsub().subscribe_updates::<FriendshipUpdate>(&me);
        let (generator, yielder) = Generator::create();
        let closed = yielder.clone();
        let updates = async move {
            loop {
                let event = match rx.recv().await {
                    Ok(event) => event,
                    Err(RecvError::Lagged(skipped)) => {
                        tracing::warn!(skipped, "friendship subscription lagged; events dropped");
                        continue;
                    }
                    Err(RecvError::Closed) => break,
                };
                let SocialEvent::Friendship(update) = &*event else {
                    continue;
                };
                let mut update = update.clone();
                let actor = match update.update.as_ref() {
                    Some(friendship_update::Update::Request(request)) => {
                        request.friend.as_ref().map(|friend| &friend.address)
                    }
                    Some(friendship_update::Update::Accept(response)) => {
                        response.user.as_ref().map(|user| &user.address)
                    }
                    Some(friendship_update::Update::Reject(response)) => {
                        response.user.as_ref().map(|user| &user.address)
                    }
                    Some(friendship_update::Update::Delete(response)) => {
                        response.user.as_ref().map(|user| &user.address)
                    }
                    Some(friendship_update::Update::Cancel(response)) => {
                        response.user.as_ref().map(|user| &user.address)
                    }
                    Some(friendship_update::Update::Block(response)) => {
                        response.user.as_ref().map(|user| &user.address)
                    }
                    None => None,
                };
                let Some(actor) = actor.cloned() else {
                    continue;
                };
                // The source RPC subscription retrieves a profile for every action.
                // The raw event remains available to the address-only JSON stream.
                let Some(friend) = ctx.profiles().existing_friend_profile(&actor).await else {
                    continue;
                };
                if let Some(friendship_update::Update::Request(request)) = update.update.as_mut() {
                    request.friend = Some(friend);
                }
                if yielder.r#yield(update).await.is_err() {
                    break;
                }
            }
        };
        crate::shared::task::spawn(async move {
            tokio::select! {
                _ = cancellation.cancelled() => {},
                _ = closed.closed() => {},
                _ = updates => {},
            }
        });
        Ok(generator)
    }

    /// The source starts with currently online friends, then consumes live updates.
    pub(crate) async fn subscribe_to_friend_connectivity_updates(
        &self,
        context: ProcedureContext<Context>,
        cancellation: tokio_util::sync::CancellationToken,
    ) -> Result<ServerStreamResponse<FriendConnectivityUpdate>, SocialError> {
        let me = Self::caller(&context)?;
        let ctx = context.server_context.clone();
        let mut rx = ctx
            .pubsub()
            .subscribe_updates::<FriendConnectivityUpdate>(&me);

        let (generator, yielder) = Generator::bounded_with_frame_limit(
            1,
            crate::comms::topology::STATUS_DELIVERY_DEADLINE,
            usize::MAX,
        );
        let closed = yielder.clone();
        let updates = async move {
            let mut after = String::new();
            // After one failed read the other pages wait for none.
            let mut profiles_readable = true;
            loop {
                let Ok(Ok(page)) = tokio::time::timeout(
                    crate::comms::topology::STATUS_DELIVERY_DEADLINE,
                    ctx.db().connectivity_friends_page(&me, &after, true, None),
                )
                .await
                else {
                    break;
                };
                let Some(last) = page.last() else {
                    break;
                };
                after = last.clone();
                let mut profiles = Vec::new();
                if profiles_readable {
                    let read = tokio::time::timeout(
                        crate::comms::topology::STATUS_DELIVERY_DEADLINE,
                        ctx.profiles().get_profiles_with_actors_result(&page),
                    )
                    .await
                    .map_err(|late| late.to_string())
                    .and_then(|read| read.map_err(|error| error.to_string()));
                    match read {
                        Ok(read) => profiles = read,
                        Err(error) => {
                            tracing::error!(
                                error,
                                "friend profiles unavailable; sending addresses alone"
                            );
                            profiles_readable = false;
                        }
                    }
                }
                let friends: Vec<_> = if profiles_readable {
                    let named = profiles.into_iter();
                    named
                        .map(|(actor, profile)| (actor, Some(profile)))
                        .collect()
                } else {
                    page.iter().map(|actor| (actor.clone(), None)).collect()
                };
                for (actor, profile) in friends {
                    let friend = friend_profile(&actor, profile.as_ref());
                    let (online, generation) = {
                        let snapshot = ctx.topology().snapshot();
                        (snapshot.is_online(&actor), snapshot.generation)
                    };
                    if !online {
                        continue;
                    }
                    let guard = ctx.friend_delivery_guard(me.clone(), actor, online, generation);
                    let update = friend_replay_update(friend, online);
                    if yielder.yield_confirmed(update, guard).await.is_err() {
                        return;
                    }
                }
                if page.len() < 256 {
                    break;
                }
            }
            loop {
                let event =
                    tokio::select! { _ = yielder.closed() => break, event = rx.recv() => event };
                match event {
                    Ok(ev) => {
                        if matches!(&*ev, SocialEvent::ConnectivityResync) {
                            break;
                        }
                        let update = match &*ev {
                            SocialEvent::FriendConnectivity(u) => Some(u.clone()),
                            SocialEvent::TopologyFriendConnectivity(u, generation) => u
                                .friend
                                .as_ref()
                                .filter(|friend| {
                                    ctx.topology().queued_status_is_current(
                                        *generation,
                                        &friend.address,
                                        u.status == ConnectivityStatus::Online as i32,
                                    )
                                })
                                .map(|_| u.clone()),
                            _ => None,
                        };
                        if let Some(mut update) = update {
                            let Some(friend) = update.friend.as_ref() else {
                                continue;
                            };
                            let actor = friend.address.clone();
                            let Some(friend) = ctx.profiles().existing_friend_profile(&actor).await
                            else {
                                continue;
                            };
                            update.friend = Some(friend);
                            let generation = match &*ev {
                                SocialEvent::TopologyFriendConnectivity(_, generation) => {
                                    *generation
                                }
                                _ => ctx.topology().snapshot().generation,
                            };
                            let guard = ctx.friend_delivery_guard(
                                me.clone(),
                                actor,
                                update.status == ConnectivityStatus::Online as i32,
                                generation,
                            );
                            if !matches!(
                                tokio::time::timeout(
                                    crate::comms::topology::STATUS_DELIVERY_DEADLINE,
                                    yielder.yield_confirmed(update, guard)
                                )
                                .await,
                                Ok(Ok(_))
                            ) {
                                break;
                            }
                        }
                    }
                    Err(RecvError::Lagged(skipped)) => {
                        tracing::warn!(
                            skipped,
                            "friend connectivity subscription lagged; events dropped"
                        );
                        break;
                    }
                    Err(RecvError::Closed) => break,
                }
            }
        };
        crate::shared::task::spawn(async move {
            tokio::select! {
                _ = cancellation.cancelled() => {},
                _ = closed.closed() => {},
                _ = updates => {},
            }
        });
        Ok(generator)
    }

    pub(crate) async fn subscribe_to_block_updates(
        &self,
        context: ProcedureContext<Context>,
        cancellation: tokio_util::sync::CancellationToken,
    ) -> Result<ServerStreamResponse<BlockUpdate>, SocialError> {
        let me = Self::caller(&context)?;
        Ok(stream_for(
            context.server_context.pubsub(),
            &me,
            |e| match e {
                SocialEvent::Block(u) => Some(u.clone()),
                _ => None,
            },
            cancellation,
        ))
    }

    pub(crate) async fn subscribe_to_community_member_connectivity_updates(
        &self,
        context: ProcedureContext<Context>,
        cancellation: tokio_util::sync::CancellationToken,
    ) -> Result<ServerStreamResponse<CommunityMemberConnectivityUpdate>, SocialError> {
        let me = Self::caller(&context)?;
        let ctx = context.server_context.clone();
        // Install live receiver before any SQL/profile await, including initialization.
        let mut rx = ctx
            .pubsub()
            .subscribe_updates::<CommunityMemberConnectivityUpdate>(&me);
        let (generator, yielder) = Generator::bounded_with_frame_limit(
            1,
            crate::comms::topology::STATUS_DELIVERY_DEADLINE,
            usize::MAX,
        );
        let closed = yielder.clone();
        let updates = async move {
            loop {
                let event =
                    tokio::select! { _ = yielder.closed() => break, event = rx.recv() => event };
                match event {
                    Ok(event) => {
                        if matches!(&*event, SocialEvent::ConnectivityResync) {
                            break;
                        }
                        let update = match &*event {
                            SocialEvent::TopologyCommunityMember(update, _)
                            | SocialEvent::CommunityMember(update)
                            | SocialEvent::CommunityMemberStatus(update) => update.clone(),
                            _ => continue,
                        };
                        let Some(guard) = ctx.event_delivery_guard(&me, &event) else {
                            continue;
                        };
                        if yielder.yield_confirmed(update, guard).await.is_err() {
                            break;
                        }
                    }
                    Err(RecvError::Lagged(_)) | Err(RecvError::Closed) => break,
                }
            }
        };
        crate::shared::task::spawn(async move {
            tokio::select! {
                _ = cancellation.cancelled() => {},
                _ = closed.closed() => {},
                _ = updates => {},
            }
        });
        Ok(generator)
    }

    pub(crate) async fn subscribe_to_private_voice_chat_updates(
        &self,
        context: ProcedureContext<Context>,
        cancellation: tokio_util::sync::CancellationToken,
    ) -> Result<ServerStreamResponse<PrivateVoiceChatUpdate>, SocialError> {
        let me = Self::caller(&context)?;
        let ctx = context.server_context.clone();
        let mut rx = ctx
            .pubsub()
            .subscribe_updates::<PrivateVoiceChatUpdate>(&me);
        let (generator, yielder) = Generator::create();
        let closed = yielder.clone();
        let updates = async move {
            while let Ok(event) = rx.recv().await {
                let result = match &*event {
                    SocialEvent::PendingPrivateRing(update, claim) => {
                        let guard =
                            crate::rpc::private_rings::delivery_guard(&ctx, &me, update, claim);
                        yielder
                            .yield_guarded_for(
                                update.clone(),
                                guard,
                                crate::rpc::private_rings::recovery_window(&ctx),
                            )
                            .await
                    }
                    SocialEvent::PrivateVoice(update) => {
                        yielder
                            .r#yield(PrivateVoiceChatUpdate {
                                caller: update.caller.clone().filter(|_| {
                                    update.status
                                        == PrivateVoiceChatStatus::VoiceChatRequested as i32
                                }),
                                callee: None,
                                ..update.clone()
                            })
                            .await
                    }
                    _ => continue,
                };
                if result.is_err() {
                    break;
                }
            }
        };
        crate::shared::task::spawn(async move {
            tokio::select! {
                _ = cancellation.cancelled() => {},
                _ = closed.closed() => {},
                _ = updates => {},
            }
        });
        Ok(generator)
    }

    pub(crate) async fn subscribe_to_community_voice_chat_updates(
        &self,
        context: ProcedureContext<Context>,
        cancellation: tokio_util::sync::CancellationToken,
    ) -> Result<ServerStreamResponse<CommunityVoiceChatUpdate>, SocialError> {
        let me = Self::caller(&context)?;
        Ok(stream_for(
            context.server_context.pubsub(),
            &me,
            |e| match e {
                SocialEvent::CommunityVoice(u) => Some(u.clone()),
                _ => None,
            },
            cancellation,
        ))
    }
}

fn friend_replay_update(friend: FriendProfile, online: bool) -> FriendConnectivityUpdate {
    FriendConnectivityUpdate {
        stream_closed: None,
        friend: Some(friend),
        status: if online {
            ConnectivityStatus::Online
        } else {
            ConnectivityStatus::Offline
        } as i32,
    }
}
