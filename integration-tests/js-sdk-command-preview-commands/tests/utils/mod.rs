mod test_folder;
mod test_server;
mod test_websocket;

use std::sync::Once;

pub use {test_folder::*, test_server::*, test_websocket::*};

// Ensure the logger initializes exactly once across parallel tests
static INIT: Once = Once::new();

pub fn init_logger() {
    INIT.call_once(|| {
        env_logger::builder()
            .is_test(true) // Crucial for output capturing
            .try_init()
            .ok();
    });
}
