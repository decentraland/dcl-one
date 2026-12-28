//! Read-only history of deployment forwarding. No local write produces new records.
use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use chrono::NaiveDateTime;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgPool;

use super::SharedState;
use super::errors::json_error;

const LIST_DEFAULT: i64 = 100;
const LIST_MAX: i64 = 1000;

pub const STATUSES: [&str; 6] = [
    "queued",
    "sending",
    "accepted",
    "rejected",
    "failed",
    "superseded",
];

/// Static SQL identifiers supplied by the owner of each historical outbox.
pub struct Lane {
    pub table: &'static str,
    pub world_column: Option<&'static str>,
}

const CONTENT: Lane = Lane {
    table: "content.forward_outbox",
    world_column: None,
};

fn origin(target: &str) -> String {
    url::Url::parse(target)
        .map(|u| u.origin().ascii_serialization())
        .unwrap_or_else(|_| "(unparseable)".into())
}

mod status;
pub use status::*;
