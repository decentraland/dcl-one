//! Exercise the real process boundary without a graphics device or a database.

use std::fs;
use std::os::unix::fs::PermissionsExt;

use super::*;
use crate::profile_images::RawSettings;
use crate::shared::test_wait;

// Write files the worker accepts and record the actual process that handled each request.
const RENDERER: &str = r#"#!/bin/sh
set -eu
root=$(dirname "$DCL_PROFILE_DIR")
echo "$DCL_AVATAR_RENDER_TIMEOUT_MS" >> "$root/budgets"
case "$1" in
  --avatars) echo once >> "$root/runs"; exit 3 ;;
  --serve) test "$*" = "--serve --realm https://peer.test --content-server https://peer.test" ;;
  *) exit 2 ;;
esac
test "$HOME" = "$DCL_PROFILE_DIR"
test -d "$HOME"
while IFS= read -r line; do
  id=$(echo "$line" | sed 's/.*"id":"\([^"]*\)".*/\1/')
  path=$(echo "$line" | sed 's/.*"path":"\([^"]*\)".*/\1/')
  test -f "$path"
  dir=$(dirname "$path")
  echo "$$ $dir" >> "$root/runs"
  mode=$(cat "$root/mode")
  case "$mode" in
    noisy) dd if=/dev/zero bs=1024 count=256 >&2 2>/dev/null ;;
    closed) exec 0<&- ;;
    download) exit 4 ;;
    refused) exit 3 ;;
    crash) exit 101 ;;
    wrong) echo '@avatar_render stale 0'; continue ;;
    missing) echo "@avatar_render $id 0"; continue ;;
    hang) sleep 60; exit 1 ;;
  esac
  printf '\211PNG\r\n\032\n' > "$dir/0.png"
  dd if=/dev/zero bs=4096 count=1 2>/dev/null >> "$dir/0.png"
  printf '\000\000\000\000IEND\256B\140\202' >> "$dir/0.png"
  cp "$dir/0.png" "$dir/0_face.png"
  if test "$(cat "$root/mode")" = "late"; then echo drawn > "$root/drawn"; sleep 60; fi
  echo "log output"
  echo "@avatar_render $id 0"
  if test "$mode" = "closed"; then sleep 60; fi
done
"#;

struct Fixture {
    renderer: AvatarRenderer,
    root: Scratch,
}

impl Fixture {
    fn new(jobs: u64, batch: u64) -> Self {
        let root = std::env::temp_dir().join(format!("render test {}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).expect("create renderer fixture");
        let bin = root.join("avatar_render");
        fs::write(&bin, RENDERER).expect("write fake renderer");
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o700))
            .expect("make fake renderer executable");
        fs::write(root.join("mode"), "ok").expect("set initial mode");
        fs::write(root.join("runs"), "").expect("create run log");
        let cfg = RenderSettings::parse(&RawSettings {
            avatar_render_bin: bin.to_string_lossy().into_owned(),
            render_batch: batch,
            render_jobs_per_process: jobs,
            render_workdir: root.to_string_lossy().into_owned(),
            // The script is a real process: only a test about the limit sets a short one.
            render_timeout_seconds: test_wait::HANG_GUARD.as_secs(),
            ..Default::default()
        })
        .expect("parse renderer settings");
        Self {
            renderer: AvatarRenderer::new(cfg, "https://peer.test/content".into()),
            root: Scratch(root),
        }
    }

    fn runs(&self) -> String {
        fs::read_to_string(self.root.0.join("runs")).expect("read run log")
    }

    async fn draw(&self, mode: &str) -> Run {
        fs::write(self.root.0.join("mode"), mode).expect("set renderer mode");
        self.renderer
            .draw(vec![Entry {
                entity: mode.into(),
                avatar: json!({}),
            }])
            .await
    }

    fn scratch_is_clean(&self) {
        for dir in fs::read_dir(&self.root.0).expect("list scratch directory") {
            assert!(
                !dir.expect("read scratch entry")
                    .file_name()
                    .to_string_lossy()
                    .starts_with(WORKDIR_PREFIX)
            );
        }
    }
}

#[tokio::test]
async fn the_bevy_renderer_gets_the_workers_budget_for_each_batch() {
    let mut f = Fixture::new(1, 8);
    f.renderer.cfg.timeout_seconds = 120;
    let entries: Vec<_> = (0..8)
        .map(|index| Entry {
            entity: index.to_string(),
            avatar: json!({}),
        })
        .collect();
    for count in [1, 8] {
        f.renderer
            .run(&entries[..count], &f.root.0.join(count.to_string()))
            .await
            .unwrap();
    }
    assert_eq!(
        fs::read_to_string(f.root.0.join("budgets")).unwrap(),
        "119000\n224000\n"
    );

    let mut f = Fixture::new(2, 1);
    f.renderer.cfg.timeout_seconds = 5;
    // However slow the script starts, it does not reach that limit.
    tokio::time::pause();
    let _clock = test_wait::hold_paused_clock();
    for mode in ["first", "second"] {
        assert!(f.draw(mode).await.pictures.contains_key(mode));
    }
    assert_eq!(
        fs::read_to_string(f.root.0.join("budgets")).unwrap(),
        "4500\n"
    );
}

#[tokio::test]
async fn only_single_avatar_batches_with_reuse_enabled_start_a_session() {
    assert_eq!(Fixture::new(u64::MAX, 1).renderer.cfg.jobs_per_process, 8);
    for (jobs, batch) in [(0, 1), (1, 1), (8, 2)] {
        let f = Fixture::new(jobs, batch);
        assert_eq!(f.renderer.cfg.effective_jobs_per_process(), 1);
        assert_eq!(f.draw("ok").await.fault, None);
        assert_eq!(f.runs(), "once\n");
    }
}

#[tokio::test]
async fn two_jobs_share_one_process_but_not_files_then_the_limit_and_idle_end_it() {
    let f = Fixture::new(2, 1);
    for mode in ["first", "second", "third"] {
        let run = f.draw(mode).await;
        assert!(run.pictures.contains_key(mode), "{run:?}");
        f.scratch_is_clean();
    }
    f.renderer.idle();
    assert!(f.renderer.spare.lock().is_none());
    assert!(f.draw("fourth").await.pictures.contains_key("fourth"));
    let runs = f.runs();
    let jobs: Vec<_> = runs
        .lines()
        .map(|line| line.split_once(' ').unwrap())
        .collect();
    assert_eq!(jobs.len(), 4);
    assert_eq!(jobs[0].0, jobs[1].0);
    assert_ne!(jobs[0].1, jobs[1].1);
    assert_ne!(jobs[1].0, jobs[2].0);
    assert_ne!(jobs[2].0, jobs[3].0);
}

#[tokio::test]
async fn a_failed_job_discards_the_process_and_never_reuses_a_previous_picture() {
    let f = Fixture::new(8, 1);
    for (mode, fault) in [
        ("download", Some(Fault::DownloadFailed)),
        ("refused", None),
        ("crash", Some(Fault::Crashed)),
        ("wrong", Some(Fault::Crashed)),
        ("missing", None),
    ] {
        assert!(f.draw("ok").await.pictures.contains_key("ok"));
        let run = f.draw(mode).await;
        assert_eq!(run.fault, fault, "{mode}: {run:?}");
        assert!(run.pictures.is_empty());
        assert!(f.renderer.spare.lock().is_none());
        f.scratch_is_clean();
    }
}

#[tokio::test]
async fn diagnostics_larger_than_a_pipe_do_not_block_the_reply() {
    let f = Fixture::new(8, 1);
    assert!(f.draw("noisy").await.pictures.contains_key("noisy"));
    assert!(f.draw("ok").await.pictures.contains_key("ok"));
    assert!(f.renderer.spare.lock().is_some());
}

#[tokio::test]
async fn a_closed_input_pipe_discards_the_session() {
    let f = Fixture::new(8, 1);
    assert!(f.draw("closed").await.pictures.contains_key("closed"));
    let run = f.draw("next").await;
    assert_eq!(run.fault, Some(Fault::Crashed));
    assert!(f.renderer.spare.lock().is_none());
}

#[tokio::test]
async fn a_dead_spare_is_replaced_before_the_next_draw() {
    let f = Fixture::new(8, 1);
    assert!(f.draw("first").await.pictures.contains_key("first"));
    let mut spare = f.renderer.spare.lock().take().unwrap();
    spare.stop().await;
    *f.renderer.spare.lock() = Some(spare);
    assert!(f.draw("next").await.pictures.contains_key("next"));
    let runs = f.runs();
    assert_ne!(
        runs.lines().next().unwrap().split_once(' ').unwrap().0,
        runs.lines().nth(1).unwrap().split_once(' ').unwrap().0
    );
}

#[tokio::test]
async fn a_timeout_still_keeps_both_finished_pictures() {
    let mut f = Fixture::new(8, 1);
    f.renderer.cfg.timeout_seconds = 1;
    let drawn = f.root.0.join("drawn");
    // The clock stands still while this thread waits, so the limit passes only after both pictures.
    tokio::time::pause();
    let written = tokio::task::spawn_blocking(move || test_wait::until_blocking(|| drawn.exists()));
    let run = f.draw("late").await;
    assert!(written.await.unwrap());
    assert!(run.error.unwrap().contains("timed out"));
    assert!(run.pictures.contains_key("late"));
    assert!(f.renderer.spare.lock().is_none());
    f.scratch_is_clean();
}

#[tokio::test]
async fn a_timeout_or_cancellation_cleans_the_work_directory_and_kills_the_renderer() {
    for cancel in [true, false] {
        let mut f = Fixture::new(8, 1);
        assert!(f.draw("ok").await.pictures.contains_key("ok"));
        if cancel {
            let started = async {
                while f.runs().lines().count() != 2 {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            };
            tokio::select! {
                () = started => {}
                run = f.draw("hang") => panic!("expected to cancel the job: {run:?}"),
            }
        } else {
            f.renderer.cfg.timeout_seconds = 1;
            let run = f.draw("hang").await;
            assert!(run.error.unwrap().contains("timed out"));
        }
        f.scratch_is_clean();
        assert!(f.renderer.spare.lock().is_none());
        let runs = f.runs();
        let pid = runs.split_whitespace().next().unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while Command::new("sh")
                .args(["-c", "kill -0 \"$1\"", "sh", pid])
                .stderr(Stdio::null())
                .status()
                .await
                .unwrap()
                .success()
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("renderer stopped");
    }
}
