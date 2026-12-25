//! The measuring machine: its system timer, and how busy its processor and graphics card are.

use std::process::Stdio;
use std::time::Duration;

use anyhow::Result;

use crate::casts::{u64_f64, usize_f64};

/// Asks the system for its finest timer for as long as this process runs, and says what it got.
///
/// Windows wakes a sleeping thread on a 15.6 ms grid unless a process asks for better, so a
/// server's 50 ms ticks come 46.9 or 62.5 ms apart, which no Linux server does. It also ignores the
/// request of a process with no window in view unless that process opts out.
pub fn precise_timer() -> String {
    system::precise_timer()
}

/// The share of the processor in use over `over`, percent; `None` where the system does not say.
pub async fn processor_busy(over: Duration) -> Option<f64> {
    let before = system::processor_times()?;
    tokio::time::sleep(over).await;
    let after = system::processor_times()?;
    busy_share(before, after)
}

/// Idle and total processor time so far, in one unit.
type Times = (u64, u64);

fn busy_share(before: Times, after: Times) -> Option<f64> {
    let total = after.1.checked_sub(before.1).filter(|total| *total > 0)?;
    let idle = after.0.saturating_sub(before.0).min(total);
    Some(100.0 * u64_f64(total - idle) / u64_f64(total))
}

/// The mean use of the graphics card over a few samples, percent, as `nvidia-smi` reports it;
/// `None` without that tool, or when it does not answer.
pub async fn graphics_busy() -> Option<f64> {
    let within = Duration::from_secs(20);
    tokio::time::timeout(within, graphics_samples())
        .await
        .ok()?
}

async fn graphics_samples() -> Option<f64> {
    let mut samples = Vec::new();
    for _ in 0..5 {
        let output = tokio::process::Command::new("nvidia-smi")
            .args([
                "--query-gpu=utilization.gpu",
                "--format=csv,noheader,nounits",
            ])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .output()
            .await
            .ok()?;
        samples.push(busiest(&String::from_utf8_lossy(&output.stdout))?);
        tokio::time::sleep(Duration::from_millis(600)).await;
    }
    Some(samples.iter().sum::<f64>() / usize_f64(samples.len()))
}

/// The highest of the percentages `text` lists, one a line for each card.
fn busiest(text: &str) -> Option<f64> {
    text.lines()
        .filter_map(|line| line.trim().parse::<f64>().ok())
        .max_by(f64::total_cmp)
}

/// Refuses a system the headed browser is not measured on.
pub fn ensure_headed_platform() -> Result<()> {
    anyhow::ensure!(
        cfg!(windows),
        "the headed web client is measured on Windows only; use --transport enet with headless \
         builds here"
    );
    Ok(())
}

#[cfg(windows)]
#[allow(
    unsafe_code,
    reason = "the timer and processor calls have no safe wrapper among the dependencies"
)]
mod system {
    use super::Times;

    #[repr(C)]
    struct PowerThrottling {
        version: u32,
        control_mask: u32,
        state_mask: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct FileTime {
        low: u32,
        high: u32,
    }

    #[link(name = "winmm")]
    unsafe extern "system" {
        fn timeBeginPeriod(period_ms: u32) -> u32;
    }

    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn NtQueryTimerResolution(coarsest: *mut u32, finest: *mut u32, now: *mut u32) -> i32;
        fn NtSetTimerResolution(wanted: u32, set: u8, now: *mut u32) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> isize;
        fn SetProcessInformation(
            process: isize,
            class: i32,
            information: *const core::ffi::c_void,
            size: u32,
        ) -> i32;
        fn GetSystemTimes(idle: *mut FileTime, kernel: *mut FileTime, user: *mut FileTime) -> i32;
    }

    const PROCESS_POWER_THROTTLING: i32 = 4;
    const IGNORE_TIMER_RESOLUTION: u32 = 0x4;
    const POWER_THROTTLING_BYTES: u32 = 12;

    pub fn precise_timer() -> String {
        // SAFETY: a call with a plain integer.
        let period = unsafe { timeBeginPeriod(1) };
        // the flag controlled and off: this process's timer request always counts
        let throttling = PowerThrottling {
            version: 1,
            control_mask: IGNORE_TIMER_RESOLUTION,
            state_mask: 0,
        };
        // SAFETY: the pseudo handle of this process, and a live structure of the size given.
        let kept = unsafe {
            SetProcessInformation(
                GetCurrentProcess(),
                PROCESS_POWER_THROTTLING,
                (&raw const throttling).cast(),
                POWER_THROTTLING_BYTES,
            )
        };
        let (mut coarsest, mut finest, mut now) = (0u32, 0u32, 0u32);
        // SAFETY: three live integers to write to.
        let asked = unsafe { NtQueryTimerResolution(&mut coarsest, &mut finest, &mut now) };
        // SAFETY: a plain request, and a live integer to write to.
        let set = unsafe { NtSetTimerResolution(finest, 1, &mut now) };
        let done = |ok: bool| if ok { "done" } else { "refused" };
        format!(
            "1 ms period {}, kept while hidden {}, finest resolution {}: {:.2} ms",
            done(period == 0),
            done(kept != 0),
            done(asked == 0 && set == 0),
            f64::from(now) / 10_000.0
        )
    }

    pub fn processor_times() -> Option<Times> {
        let (mut idle, mut kernel, mut user) = Default::default();
        // SAFETY: three live structures to write to.
        let answered = unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) };
        let ticks = |time: &FileTime| (u64::from(time.high) << 32) | u64::from(time.low);
        // the kernel's time counts the idle time in
        (answered != 0).then(|| (ticks(&idle), ticks(&kernel) + ticks(&user)))
    }

    const _: () = assert!(size_of::<PowerThrottling>() == POWER_THROTTLING_BYTES as usize);
}

#[cfg(not(windows))]
mod system {
    use super::Times;

    pub fn precise_timer() -> String {
        "the system's own".to_owned()
    }

    pub fn processor_times() -> Option<Times> {
        super::proc_stat(&std::fs::read_to_string("/proc/stat").ok()?)
    }
}

/// The idle and total time of the first line of Linux's `/proc/stat`.
#[cfg(any(test, not(windows)))]
fn proc_stat(text: &str) -> Option<Times> {
    let numbers: Vec<u64> = text
        .lines()
        .next()?
        .strip_prefix("cpu ")?
        .split_whitespace()
        // user, nice, system, idle, iowait, irq, softirq, steal; guest time is in user's already
        .take(8)
        .map(|number| number.parse().ok())
        .collect::<Option<_>>()?;
    Some((numbers.get(3)? + numbers.get(4)?, numbers.iter().sum()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_busy_share_is_what_was_not_idle() {
        assert_eq!(busy_share((100, 1000), (175, 1100)), Some(25.0));
        assert_eq!(busy_share((100, 1000), (100, 1000)), None);
    }

    #[test]
    fn linux_counts_waiting_for_disks_as_idle() {
        let text = "cpu  10 0 20 60 5 1 2 2 0 0\ncpu0 1 1 1 1 1 1 1 1 0 0\n";
        assert_eq!(proc_stat(text), Some((65, 100)));
        assert_eq!(proc_stat("intr 1 2"), None);
    }

    #[test]
    fn the_busiest_card_counts() {
        assert_eq!(busiest("7\n 31 \n"), Some(31.0));
        assert_eq!(busiest("[N/A]\n"), None);
    }

    #[test]
    fn the_timer_reports_what_it_got() {
        assert!(!precise_timer().contains("refused"), "{}", precise_timer());
    }
}
