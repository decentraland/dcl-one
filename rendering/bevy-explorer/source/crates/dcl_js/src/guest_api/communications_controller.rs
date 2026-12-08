use super::prelude::*;
use crate::comms;

pub const METHODS: &[&str] = &["SendBinary", "Send"];
pub const SYNC: &[&str] = &[];

pub async fn call(state: Rc<RefCell<impl State>>, method: &str, request: &[u8]) -> Reply {
    match method {
        "SendBinary" => {
            let request = decode::<proto::SendBinaryRequest>(request)?;
            // `data` is the older form, a broadcast; so is `peer_data` with no address
            let mut messages = request
                .data
                .into_iter()
                .map(|data| (data, None))
                .collect::<Vec<_>>();
            for peer in request.peer_data {
                let recipients = if peer.address.is_empty() {
                    vec![None]
                } else {
                    peer.address.into_iter().map(Some).collect()
                };
                for recipient in recipients {
                    messages.extend(
                        peer.data
                            .iter()
                            .map(|data| (data.clone(), recipient.clone())),
                    );
                }
            }
            for (data, recipient) in messages {
                comms::op_comms_send_binary_single(state.clone(), data, recipient)
                    .await
                    .map_err(text)?;
            }
            let data = comms::op_comms_recv_binary(state).await.map_err(text)?;
            Ok(proto::SendBinaryResponse { data }.encode_to_vec())
        }
        "Send" => {
            let request = decode::<proto::RealSendRequest>(request)?;
            comms::op_comms_send_string(state, request.message)
                .await
                .map_err(text)?;
            Ok(proto::RealSendResponse {}.encode_to_vec())
        }
        _ => unreachable!("a method in METHODS and not here"),
    }
}

#[cfg(test)]
mod tests {
    use common::rpc::RpcCall;
    use dcl_types::{CommsMessageType, RpcCalls, SceneResourceCounters, MAX_BINARY_MESSAGE_BYTES};

    use super::*;
    use crate::test_state::TestState;

    fn send_binary(state: &Rc<RefCell<TestState>>, request: proto::SendBinaryRequest) -> Reply {
        futures_lite::future::block_on(call(state.clone(), "SendBinary", &request.encode_to_vec()))
    }

    #[test]
    fn an_oversized_message_drops_only_itself_and_the_tick_still_receives() {
        let mut state = TestState::default();
        state.put(RpcCalls::default());
        state.put(SceneResourceCounters::default());
        let state = Rc::new(RefCell::new(state));
        let oversized = vec![0; MAX_BINARY_MESSAGE_BYTES + 1];

        send_binary(
            &state,
            proto::SendBinaryRequest {
                data: vec![vec![1], oversized.clone(), vec![2]],
                peer_data: vec![proto::PeerMessageData {
                    data: vec![oversized.clone(), vec![3]],
                    address: vec![],
                }],
            },
        )
        .unwrap();
        let calls = std::mem::take(&mut **state.borrow_mut().borrow_mut::<RpcCalls>());
        let mut sent = Vec::new();
        let mut bus = None;
        for call in calls {
            match call {
                RpcCall::SendMessageBus { data, .. } => sent.push(data),
                RpcCall::SubscribeBinaryBus { sender } => bus = Some(sender),
                _ => panic!("unexpected call"),
            }
        }
        let binary = CommsMessageType::Binary as u8;
        assert_eq!(sent, [vec![binary, 1], vec![binary, 2], vec![binary, 3]]);

        let sender = "0x1111111111111111111111111111111111111111";
        bus.expect("the tick subscribed to the bus")
            .send((sender.to_owned(), vec![4]))
            .unwrap();
        let reply = send_binary(
            &state,
            proto::SendBinaryRequest {
                data: vec![oversized],
                peer_data: vec![],
            },
        )
        .unwrap();
        let mut expected = vec![sender.len() as u8];
        expected.extend(sender.as_bytes());
        expected.push(4);
        assert_eq!(
            proto::SendBinaryResponse::decode(reply.as_slice())
                .unwrap()
                .data,
            [expected]
        );
    }

    #[test]
    fn messages_past_the_send_budget_drop_only_themselves_and_the_tick_still_receives() {
        let mut state = TestState::default();
        state.put(RpcCalls::default());
        state.put(SceneResourceCounters::default());
        let state = Rc::new(RefCell::new(state));
        let max = comms::MAX_SEND_MESSAGES_PER_TICK;

        send_binary(
            &state,
            proto::SendBinaryRequest {
                data: vec![vec![1]; max + 2],
                peer_data: vec![],
            },
        )
        .unwrap();
        let calls = std::mem::take(&mut **state.borrow_mut().borrow_mut::<RpcCalls>());
        let sent = calls
            .iter()
            .filter(|call| matches!(call, RpcCall::SendMessageBus { .. }))
            .count();
        assert_eq!(sent, max);
        assert!(calls
            .iter()
            .any(|call| matches!(call, RpcCall::SubscribeBinaryBus { .. })));
        assert_eq!(
            state
                .borrow()
                .borrow::<SceneResourceCounters>()
                .comms_msgs_dropped,
            2
        );
    }
}
