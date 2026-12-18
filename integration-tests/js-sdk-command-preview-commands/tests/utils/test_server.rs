use std::{
    net::TcpListener,
    process::{Output, Stdio},
};

use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
};

use crate::utils::TestFolder;

pub struct TestServer {
    process: Child,
    port: u16,
}

impl TestServer {
    pub async fn new(test_folder: &TestFolder) -> Result<Self, anyhow::Error> {
        let port = get_random_port()?;
        Self::install_sdk(test_folder).await?;

        let process = Command::new("npm")
            .args(["run", "start", "--", "--port", &port.to_string()])
            .current_dir(&**test_folder)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;

        let mut test_server = Self { process, port };

        let Some(stdout) = test_server.process.stdout.take() else {
            let _ = test_server.kill().await;
            anyhow::bail!("Could not take stdout of test server.");
        };

        tokio::spawn(async {
            log::debug!(target: "test_server", "Test server stdout.");
            let buf_reader = BufReader::new(stdout);
            let mut lines = buf_reader.lines();
            loop {
                let line = lines.next_line().await;
                match line {
                    Ok(Some(line)) => log::info!(target: "test_server", "{line}"),
                    Ok(None) => break,
                    Err(err) => log::error!(target: "test_server_err", "{err}"),
                }
            }
            log::debug!(target: "test_server", "Test server stdout worker ended.");
        });

        Ok(test_server)
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub async fn kill(mut self) {
        if let Err(err) = self.process.kill().await {
            log::error!("{err}");
        }
    }

    async fn install_sdk(test_folder: &TestFolder) -> Result<(), anyhow::Error> {
        let Output {
            status,
            stdout: _,
            stderr: _,
        } = Command::new("npm")
            .args(["install"])
            .current_dir(&**test_folder)
            .output()
            .await?;
        if !status.success() {
            anyhow::bail!("Failed to run npm install.");
        }
        Ok(())
    }
}

fn get_random_port() -> Result<u16, anyhow::Error> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let local_addr = listener.local_addr()?;
    Ok(local_addr.port())
}
