//! A loopback port for a listener that starts later in the test.
use tokio::net::{TcpListener, TcpSocket, TcpStream};

/// Until it is dropped, the system gives the port to nobody who asks for a free one, and
/// refuses connections to it unless a listener named it.
pub struct HeldPort {
    pub number: u16,
    _peer: TcpListener,
    /// Bound without a connection, macOS would drop connections instead of refusing them.
    _connection: TcpStream,
}

impl HeldPort {
    pub async fn new() -> Self {
        let peer = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let socket = TcpSocket::new_v4().unwrap();
        // The later listener shares the port.
        socket.set_reuseaddr(true).unwrap();
        #[cfg(unix)]
        socket.set_reuseport(true).unwrap();
        socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let connection = socket.connect(peer.local_addr().unwrap()).await.unwrap();
        Self {
            number: connection.local_addr().unwrap().port(),
            _peer: peer,
            _connection: connection,
        }
    }
}
