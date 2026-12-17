//! Only provider metadata is needed to end client playback. Keep the probe
//! in the session loop so cancellation also drops any outstanding request.
use std::collections::VecDeque;
use std::time::Duration;

use parking_lot::Mutex;
use tokio::sync::Semaphore;
use tokio::time::Instant;
use url::Url;

use super::super::{drive, ssrf, wire::ClientVideo};

const GRACE: Duration = Duration::from_secs(2);
const MAX_DURATION: Duration = Duration::from_secs(86400);
const MAX_BYTES: usize = 512 * 1024;
static PROBES: Semaphore = Semaphore::const_new(2);

struct Entry {
    url: String,
    length: Option<Duration>,
    checked: Instant,
}

#[derive(Default)]
pub(in crate::cast_presenter) struct Durations(Mutex<VecDeque<Entry>>);

impl Durations {
    pub(in crate::cast_presenter) fn record(&self, url: String, length: Option<Duration>) {
        let mut cache = self.0.lock();
        cache.retain(|entry| entry.url != url);
        if cache.len() >= 256 {
            cache.pop_front();
        }
        cache.push_back(Entry {
            url,
            length,
            checked: Instant::now(),
        });
    }

    async fn lookup(&self, video: ClientVideo) -> Option<Duration> {
        if let Some(entry) = self.0.lock().iter().find(|entry| {
            entry.url == video.url
                && (entry.length.is_some() || entry.checked.elapsed() < Duration::from_secs(60))
        }) {
            return entry.length;
        }
        let _permit = PROBES.acquire().await.ok()?;
        let length = tokio::time::timeout(Duration::from_secs(15), probe(&video))
            .await
            .ok()
            .flatten()
            .filter(|d| !d.is_zero() && *d <= MAX_DURATION);
        self.record(video.url, length);
        length
    }

    pub(super) async fn wait(&self, video: ClientVideo, position: Duration) {
        let start = Instant::now();
        let Some(length) = self.lookup(video).await else {
            return std::future::pending().await;
        };
        let remaining = length.saturating_sub(position + start.elapsed());
        tokio::time::sleep(remaining + GRACE).await;
    }
}

async fn body(mut response: reqwest::Response) -> Option<Vec<u8>> {
    if !response.status().is_success() {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > MAX_BYTES {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    Some(bytes)
}

async fn probe(video: &ClientVideo) -> Option<Duration> {
    if let Some(id) = &video.drive_id {
        for range in [
            format!("bytes=0-{}", MAX_BYTES - 1),
            format!("bytes=-{MAX_BYTES}"),
        ] {
            let response = drive::open(id, Some(range.parse().ok()?)).await?;
            let partial = response.status() == reqwest::StatusCode::PARTIAL_CONTENT;
            let bytes = body(response).await?;
            if bytes.starts_with(b"\x1a\x45\xdf\xa3") {
                return webm_duration(&bytes);
            }
            if let Some(length) = movie_duration(&bytes) {
                return Some(length);
            }
            if !partial {
                break;
            }
        }
        return None;
    }
    if let Some(id) = video.url.strip_prefix("https://www.youtube.com/watch?v=") {
        return tokio::time::timeout(Duration::from_secs(5), youtube(id))
            .await
            .ok()?;
    }
    let url = Url::parse(&video.url).ok()?;
    let text = playlist(&url).await?;
    if let Some(variant) = text
        .lines()
        .skip_while(|line| !line.starts_with("#EXT-X-STREAM-INF:"))
        .nth(1)
    {
        return hls_duration(&playlist(&url.join(variant).ok()?).await?);
    }
    hls_duration(&text)
}

// A bounded suffix can start inside mdat. Look for the first movie header
// inside a moov box, with the version-specific timescale and duration fields.
fn movie_duration(bytes: &[u8]) -> Option<Duration> {
    let i = bytes.windows(4).position(|w| w == b"moov")?;
    let header = bytes.get(i + 4..)?;
    if header.get(4..8)? != b"mvhd" {
        return None;
    }
    let u32_at = |i: usize| Some(u32::from_be_bytes(header.get(i..i + 4)?.try_into().ok()?));
    let (scale, ticks) = match header.get(8)? {
        0 if u32_at(0)? >= 28 => (u32_at(20)?, u64::from(u32_at(24)?)),
        1 if u32_at(0)? >= 40 => (
            u32_at(28)?,
            u64::from_be_bytes(header.get(32..40)?.try_into().ok()?),
        ),
        _ => return None,
    };
    let millis = ticks.checked_mul(1000)?.checked_div(u64::from(scale))?;
    Some(Duration::from_millis(millis))
}

// Skip whole EBML elements, never searching media payloads for a matching
// tag. Only the Segment may have unknown size or extend beyond the range.
fn element<'a>(input: &mut &'a [u8]) -> Option<(u64, &'a [u8])> {
    fn vint(input: &mut &[u8], id: bool) -> Option<u64> {
        let first = *input.first()?;
        let width = usize::try_from(first.leading_zeros()).ok()? + 1;
        if width > if id { 4 } else { 8 } {
            return None;
        }
        let (bytes, rest) = input.split_at_checked(width)?;
        *input = rest;
        let mut value = u64::from(if id {
            first
        } else {
            first & (0x7f >> (width - 1))
        });
        for byte in &bytes[1..] {
            value = (value << 8) | u64::from(*byte);
        }
        if !id && value == (1_u64 << (7 * width)) - 1 {
            return Some(u64::MAX);
        }
        Some(value)
    }
    let id = vint(input, true)?;
    let size = vint(input, false)?;
    let length = if id == 0x18538067 {
        usize::try_from(size).unwrap_or(usize::MAX).min(input.len())
    } else {
        usize::try_from(size).ok()?
    };
    let (data, rest) = input.split_at_checked(length)?;
    *input = rest;
    Some((id, data))
}

fn find_element(mut bytes: &[u8], wanted: u64) -> Option<&[u8]> {
    for _ in 0..128 {
        let (id, value) = element(&mut bytes)?;
        if id == wanted {
            return Some(value);
        }
    }
    None
}

fn webm_duration(mut bytes: &[u8]) -> Option<Duration> {
    let (0x1a45dfa3, header) = element(&mut bytes)? else {
        return None;
    };
    if find_element(header, 0x4282)? != b"webm" {
        return None;
    }
    let segment = find_element(bytes, 0x18538067)?;
    let mut info = find_element(segment, 0x1549a966)?;
    let mut scale = Duration::from_millis(1);
    let mut ticks = None;
    for _ in 0..128 {
        if info.is_empty() {
            return Duration::try_from_secs_f64(ticks? * scale.as_secs_f64())
                .ok()
                .filter(|d| !d.is_zero());
        }
        match element(&mut info)? {
            (0x2ad7b1, value) => {
                if !(1..=8).contains(&value.len()) {
                    return None;
                }
                let mut nanos = [0; 8];
                nanos[8 - value.len()..].copy_from_slice(value);
                scale = Duration::from_nanos(u64::from_be_bytes(nanos));
            }
            (0x4489, value) => {
                ticks = Some(match value.len() {
                    4 => f64::from(f32::from_be_bytes(value.try_into().ok()?)),
                    8 => f64::from_be_bytes(value.try_into().ok()?),
                    _ => return None,
                });
            }
            _ => {}
        }
    }
    None
}

async fn playlist(url: &Url) -> Option<String> {
    if url.origin().ascii_serialization() != "https://player.vimeo.com"
        || !url.username().is_empty()
        || url.password().is_some()
        || !url.path().ends_with(".m3u8")
    {
        return None;
    }
    let addresses = ssrf::resolve_public("player.vimeo.com").await.ok()?;
    let client = ssrf::pinned_client(url, &addresses, &ssrf::Guard::STRICT).ok()?;
    String::from_utf8(body(client.get(url.clone()).send().await.ok()?).await?).ok()
}

fn hls_duration(text: &str) -> Option<Duration> {
    if text.lines().next()? != "#EXTM3U" || !text.lines().any(|l| l == "#EXT-X-ENDLIST") {
        return None;
    }
    let mut total = Duration::ZERO;
    for value in text
        .lines()
        .filter_map(|line| line.strip_prefix("#EXTINF:"))
    {
        let seconds = value.split_once(',')?.0.parse().ok()?;
        total = total.checked_add(Duration::try_from_secs_f64(seconds).ok()?)?;
    }
    Some(total)
}

async fn youtube(id: &str) -> Option<Duration> {
    let (url, addresses) =
        ssrf::validate_url("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
            .await
            .ok()?;
    let client = ssrf::pinned_client(&url, &addresses, &ssrf::Guard::STRICT).ok()?;
    let agent = "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip";
    let request = serde_json::json!({
        "videoId": id,
        "contentCheckOk": true,
        "context": { "client": {
            "clientName": "ANDROID_VR", "clientVersion": "1.65.10",
            "deviceMake": "Oculus", "deviceModel": "Quest 3",
            "osName": "Android", "osVersion": "12L", "platform": "MOBILE",
            "hl": "en", "gl": "US", "utcOffsetMinutes": 0
        }}
    });
    let response = client
        .post(url)
        .header("User-Agent", agent)
        .header("X-YouTube-Client-Name", "28")
        .header("X-YouTube-Client-Version", "1.65.10")
        .header("Origin", "https://www.youtube.com")
        .header("Referer", "https://www.youtube.com/")
        .header("Accept-Language", "en-US,en;q=0.9")
        .json(&request)
        .send()
        .await
        .ok()?;
    player_duration(&serde_json::from_slice(&body(response).await?).ok()?)
}

fn player_duration(player: &serde_json::Value) -> Option<Duration> {
    let details = &player["videoDetails"];
    if player["playabilityStatus"]["status"] != "OK"
        || details["isLive"] == true
        || details["isLiveContent"] == true
    {
        return None;
    }
    Some(Duration::from_secs(
        details["lengthSeconds"].as_str()?.parse().ok()?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_movie_headers_from_either_end_of_a_range() {
        for (version, offset) in [(0, 20), (1, 28)] {
            let mut bytes = b"prefixmoov".to_vec();
            let mut header = [0_u8; 40];
            header[..4].copy_from_slice(&40_u32.to_be_bytes());
            header[4..8].copy_from_slice(b"mvhd");
            header[8] = version;
            header[offset..offset + 4].copy_from_slice(&1000_u32.to_be_bytes());
            let end = if version == 0 { 28 } else { 40 };
            header[end - 4..end].copy_from_slice(&2345_u32.to_be_bytes());
            bytes.extend_from_slice(&header[..end]);
            assert_eq!(movie_duration(&bytes), Some(Duration::from_millis(2345)));
            bytes.pop();
            assert_eq!(movie_duration(&bytes), None);
        }
    }

    #[test]
    fn webm_reads_segment_info_with_default_or_explicit_timestamp_scale() {
        let prefix = b"\x1a\x45\xdf\xa3\x87\x42\x82\x84webm\x18\x53\x80\x67";
        // An unknown-size Segment, a Void and an Info with a 32-bit Duration.
        let mut bytes = prefix.to_vec();
        bytes.extend_from_slice(b"\xff\xec\x80\x15\x49\xa9\x66\x87\x44\x89\x84");
        bytes.extend_from_slice(&2500_f32.to_be_bytes());
        assert_eq!(webm_duration(&bytes), Some(Duration::from_millis(2500)));
        for end in 0..bytes.len() {
            assert_eq!(webm_duration(&bytes[..end]), None);
        }
        // Segment extends beyond the prefix. TimestampScale follows Duration.
        let mut bytes = prefix.to_vec();
        bytes.extend_from_slice(b"\x41\x00\x15\x49\xa9\x66\x92\x44\x89\x88");
        let offset = bytes.len();
        bytes.extend_from_slice(&1250.5_f64.to_be_bytes());
        bytes.extend_from_slice(b"\x2a\xd7\xb1\x83\x1e\x84\x80");
        assert_eq!(webm_duration(&bytes), Some(Duration::from_millis(2501)));
        for invalid in [f64::NAN, f64::INFINITY, -1.0, 0.0] {
            bytes[offset..offset + 8].copy_from_slice(&invalid.to_be_bytes());
            assert_eq!(webm_duration(&bytes), None);
        }
    }

    #[test]
    fn only_finite_playlists_and_playable_recordings_have_an_end() {
        let list = "#EXTM3U\n#EXTINF:2.5,\na.ts\n#EXTINF:1,\nb.ts\n";
        assert_eq!(hls_duration(list), None);
        assert_eq!(
            hls_duration(&format!("{list}#EXT-X-ENDLIST")),
            Some(Duration::from_millis(3500))
        );
        let mut player = serde_json::json!({"playabilityStatus":{"status":"OK"},"videoDetails":{"lengthSeconds":"45"}});
        assert_eq!(player_duration(&player), Some(Duration::from_secs(45)));
        player["videoDetails"]["isLiveContent"] = true.into();
        assert_eq!(player_duration(&player), None);
    }
}
