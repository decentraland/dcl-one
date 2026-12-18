use std::time::Duration;

use dcl_component::proto_components::sdk::development::{
    WsSceneMessage, ws_scene_message::Message as PreviewMessage,
};
use platform::{IntoClientRequest, WebSocketSplitStream};
use prost::Message;

pub struct TestWebsocket(WebSocketSplitStream);

impl TestWebsocket {
    pub async fn new(port: u16) -> Result<Self, anyhow::Error> {
        let mut attempts = 0;
        let request = format!("ws://127.0.0.1:{port}").into_client_request()?;
        loop {
            let websocket = match platform::websocket(request.clone()).await {
                Ok(websocket) => websocket,
                Err(err) => {
                    log::error!("{err}");
                    if attempts > 10 {
                        return Err(err);
                    } else {
                        attempts += 1;
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        continue;
                    }
                }
            };
            let (_, reader) = websocket.split();

            break Ok(Self(reader));
        }
    }

    pub async fn next_message(&mut self) -> Option<Result<PreviewMessage, anyhow::Error>> {
        loop {
            let next = self.0.next().await?;

            match next {
                Ok(message) => {
                    let data = message.into_data();
                    // Websocket still sends messages that are not protobuf messages
                    if &data == b"update" || data[0] == b'{' {
                        log::debug!("Non-protobuf message {}", String::from_utf8_lossy(&data));
                        continue;
                    }
                    let ws_message = match WsSceneMessage::decode(data.as_slice()) {
                        Ok(ws_message) => ws_message,
                        Err(err) => {
                            log::error!("{}", String::from_utf8_lossy(&data));
                            return Some(Err(anyhow::Error::msg(err)));
                        }
                    };
                    let Some(message) = ws_message.message else {
                        break Some(Err(anyhow::Error::msg("Failed to decode preview message")));
                    };
                    log::debug!("Protobuf message {:?}", message);
                    break Some(Ok(message));
                }
                Err(err) => break Some(Err(err)),
            }
        }
    }
}
