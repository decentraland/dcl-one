//! One Bevy process, serving a single request at a time over stdin and stdout.

use std::io;
use std::path::Path;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

use super::{End, Group, RenderError};

pub(super) struct Session {
    _group: Group,
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    pub(super) completed: u64,
}

impl Session {
    pub(super) fn start(cmd: &mut Command) -> Result<Self, RenderError> {
        let mut child = cmd.spawn().map_err(|e| RenderError::Spawn(e.to_string()))?;
        Ok(Self {
            _group: Group(child.id()),
            stdin: child.stdin.take().expect("piped stdin"),
            stdout: BufReader::new(child.stdout.take().expect("piped stdout")),
            child,
            completed: 0,
        })
    }

    #[cfg(all(test, unix))]
    pub(super) async fn stop(&mut self) {
        self.child.kill().await.expect("kill idle renderer");
        self._group.0 = None;
    }

    pub(super) fn running(mut self) -> Option<Self> {
        matches!(self.child.try_wait(), Ok(None)).then_some(self)
    }

    /// The child only replies after writing both pictures. A failure exits with
    /// the same code as a one-shot run, including exit 4 for a failed download.
    pub(super) async fn draw(&mut self, payload: &Path) -> End {
        let id = uuid::Uuid::new_v4().to_string();
        let request = serde_json::json!({"id": id, "path": payload.to_string_lossy()});
        let line = format!("{request}\n");
        let reply = async {
            self.stdin.write_all(line.as_bytes()).await?;
            self.stdin.flush().await?;
            acknowledgement(&mut self.stdout, &id).await
        };
        tokio::pin!(reply);
        let mut stderr = self.child.stderr.take().expect("piped stderr");
        let mut tail = Vec::new();
        let mut chunk = [0; 2048];
        let mut reading = true;
        let mut answering = true;
        loop {
            tokio::select! {
                // Drain queued diagnostics before observing the exit code.
                biased;
                result = &mut reply, if answering => match result {
                    Ok(true) => {
                        self.child.stderr = Some(stderr);
                        self.completed += 1;
                        return End::Acknowledged;
                    }
                    // stdout closed. The exit code tells us whether to retry.
                    Ok(false) => answering = false,
                    Err(e) => return End::Broken(e.to_string()),
                },
                result = stderr.read(&mut chunk), if reading => match result {
                    Ok(0) | Err(_) => reading = false,
                    Ok(n) => {
                        tail.extend_from_slice(&chunk[..n]);
                        tail.drain(..tail.len().saturating_sub(chunk.len()));
                    }
                },
                result = self.child.wait() => return match result {
                    Ok(status) if !status.success() => End::Exited(status, super::tail_of(&tail, &[])),
                    Ok(_) => End::Broken("renderer exited without acknowledging the job".into()),
                    Err(e) => End::Broken(e.to_string()),
                },
            }
        }
    }
}

/// Ignore logs, including long lines, without buffering a whole line. Only
/// a complete reply at the beginning of a line can finish the current job.
async fn acknowledgement(
    stdout: &mut (impl tokio::io::AsyncBufRead + Unpin),
    id: &str,
) -> io::Result<bool> {
    let expected = format!("@avatar_render {id} 0\n");
    let mut line = Vec::new();
    let mut start = true;
    loop {
        line.clear();
        if (&mut *stdout)
            .take(4096)
            .read_until(b'\n', &mut line)
            .await?
            == 0
        {
            return Ok(false);
        }
        if start && line.starts_with(b"@avatar_render") {
            if line != expected.as_bytes() {
                return Err(io::Error::other("unexpected avatar renderer reply"));
            }
            return Ok(true);
        }
        start = line.ends_with(b"\n");
    }
}

#[cfg(test)]
mod tests {
    use super::acknowledgement;

    #[tokio::test]
    async fn only_a_complete_reply_to_this_request_counts() {
        for line in [
            "@avatar_render x 0\n",
            "@avatar_render a 1\n",
            "@avatar_render a 0",
        ] {
            assert!(acknowledgement(&mut line.as_bytes(), "a").await.is_err());
        }
        let log = format!("{}@avatar_render a 0\n", "x".repeat(4096));
        assert!(!acknowledgement(&mut log.as_bytes(), "a").await.unwrap());
        let reply = format!("{log}@avatar_render a 0\n");
        assert!(acknowledgement(&mut reply.as_bytes(), "a").await.unwrap());
    }
}
