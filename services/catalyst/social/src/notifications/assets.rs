//! Artwork served by every API replica, including nodes with social writes disabled.
use axum::{
    extract::Path,
    http::{StatusCode, header},
    response::IntoResponse,
};
use serde_json::Value;

use super::{DEFAULT_CDN_URL, cdn_asset};

macro_rules! pngs {
    ($($path:literal),+ $(,)?) => {
        &[$(($path, include_bytes!(concat!("assets/", $path)) as &[u8])),+]
    };
}

const ICONS: &[(&str, &[u8])] = pngs![
    "referral/referral-invited-user-accepted-icon.png",
    "streaming/streaming-notification.png",
];

const EMAIL: &[(&str, &[u8])] = pngs![
    "email/hero-credits.png",
    "email/credit-glyph.png",
    "email/logo.png",
    "email/top-bar.png",
    "email/social-discord.png",
    "email/social-github.png",
    "email/social-x.png",
    "email/social-instagram.png",
    "email/social-youtube.png",
    "email/social-tiktok.png",
    "email/social-linkedin.png",
    "email/seasonal-icon.png",
    "email/seasonal-banner.png",
];

pub(super) async fn get(Path(path): Path<String>) -> Result<impl IntoResponse, StatusCode> {
    let (_, bytes) = ICONS
        .iter()
        .chain(EMAIL)
        .find(|(name, _)| *name == path)
        .ok_or(StatusCode::NOT_FOUND)?;
    Ok((
        [
            (header::CONTENT_TYPE, "image/png"),
            (header::CACHE_CONTROL, "public, max-age=86400"),
        ],
        *bytes,
    ))
}

/// Icons the node no longer has. Credits notifications stored before they stopped carrying an icon still name the
/// old one, so they show none instead.
const RETIRED: &[&str] = &["credits/notification-icon.png"];

const ICON_HOSTS: [&str; 5] = [
    DEFAULT_CDN_URL,
    "https://assets-cdn.decentraland.org",
    "https://assets-cdn.decentraland.zone",
    "http://assets-cdn.decentraland.org",
    "http://assets-cdn.decentraland.zone",
];

/// Resolve only known icons in a copy of inbox or outbox metadata, and drop a retired one, also one stored under
/// this node's own `base`, which may be a folder of a known host. Other images (including reward art on the same
/// hosts) and navigation links keep their URLs.
pub(crate) fn resolve_icon(metadata: &mut Value, base: &str) {
    let Some(Value::String(image)) = metadata.get("image") else {
        return;
    };
    let under = |prefix: &str| image.strip_prefix(prefix)?.strip_prefix('/');
    let own = base.trim().trim_end_matches('/');
    let retired = ICON_HOSTS
        .into_iter()
        .chain([own])
        .filter_map(under)
        .any(|path| RETIRED.contains(&path));
    if retired {
        if let Some(fields) = metadata.as_object_mut() {
            fields.remove("image");
        }
        return;
    }
    let Some(path) = ICON_HOSTS.into_iter().find_map(under) else {
        return;
    };
    if ICONS.iter().any(|(name, _)| *name == path) {
        let resolved = cdn_asset(base, path);
        metadata["image"] = resolved.into();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn notification_artwork_only_projects_exact_icons() {
        for &(path, _) in ICONS {
            for prefix in ICON_HOSTS {
                let url = format!("{prefix}/{path}");
                let mut data = json!({"image":url, "url":url});
                resolve_icon(&mut data, "https://cdn.example.org/icons/");
                assert_eq!(
                    data,
                    json!({"image":format!("https://cdn.example.org/icons/{path}"), "url":url})
                );
            }
        }
        for mut data in [
            json!({"image":"https://assets-cdn.decentraland.org/streaming/streaming-notification.png?custom"}),
            json!({"image":"https://assets-cdn.decentraland.org/rewards/1.png"}),
            json!({"image":"https://assets-cdn.decentraland.org.example.com/streaming/streaming-notification.png"}),
            json!({"image":"https://assets-cdn.decentraland.org.example.com/credits/notification-icon.png"}),
            json!({"image":null}),
            json!({}),
            json!(null),
        ] {
            let original = data.clone();
            resolve_icon(&mut data, "https://node.example.org/notifications/assets");
            assert_eq!(data, original);
        }
    }

    #[test]
    fn a_retired_icon_leaves_the_notification_without_an_image() {
        let dropped = |image: &str, base: &str| {
            let mut data =
                json!({"image":image, "title":"Credits added to your account", "url":image});
            resolve_icon(&mut data, base);
            assert_eq!(data["url"], image, "the link stays");
            data.get("image").is_none()
        };
        for &path in RETIRED {
            assert!(
                !ICONS.iter().any(|(name, _)| *name == path),
                "{path} is still served"
            );
            // Stored under any known host, whatever base the node has now.
            for host in ICON_HOSTS {
                let image = cdn_asset(host, path);
                assert!(dropped(&image, "https://icons.example.org/n/"), "{image}");
            }
            // Stored under the node's own base: another host, or a folder of a known one.
            for base in [
                "https://icons.example.org/n/",
                " https://assets-cdn.decentraland.org/icons/ ",
                "/notifications/assets/custom",
            ] {
                let image = cdn_asset(base, path);
                assert!(dropped(&image, base), "{image}");
                let near_miss = format!("{image}?custom");
                assert!(!dropped(&near_miss, base), "{near_miss}");
                let deeper = cdn_asset(base, &format!("old/{path}"));
                assert!(!dropped(&deeper, base), "{deeper}");
            }
        }
    }

    #[tokio::test]
    async fn notification_artwork_is_public_png_only() {
        use axum::{
            body::{Body, to_bytes},
            http::Request,
        };
        use tower::ServiceExt;
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres:///unused")
            .unwrap();
        let state = super::super::State::new(
            pool,
            crate::rpc::profiles::Profiles::new(None),
            Default::default(),
            crate::http::Outbound::for_tests(),
            None,
        );
        let app = axum::Router::new().nest(
            "/notifications",
            crate::writes::guard(super::super::router(state.into()), false),
        );
        for &(path, bytes) in ICONS.iter().chain(EMAIL) {
            let response = app
                .clone()
                .oneshot(
                    Request::get(format!("{DEFAULT_CDN_URL}/{path}"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            assert_eq!(response.headers()[header::CONTENT_TYPE], "image/png");
            let body = to_bytes(response.into_body(), bytes.len()).await.unwrap();
            assert_eq!(body.as_ref(), bytes);
            image::load_from_memory_with_format(&body, image::ImageFormat::Png).unwrap();
        }
        let response = app
            .oneshot(
                Request::get("/notifications/assets/email/missing.png")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
}
