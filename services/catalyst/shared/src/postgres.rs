//! SQLx/PostgreSQL connection failures shared by Catalyst readers and writers.

/// Lost transport, exhausted/closed pool, or a PostgreSQL connection exception or shutdown.
pub fn connection_lost(error: &sqlx::Error) -> bool {
    match error {
        sqlx::Error::Io(_)
        | sqlx::Error::PoolTimedOut
        | sqlx::Error::PoolClosed
        | sqlx::Error::WorkerCrashed => true,
        sqlx::Error::Database(db) => db.code().is_some_and(|code| {
            code.starts_with("08") || matches!(code.as_ref(), "57P01" | "57P02" | "57P03")
        }),
        _ => false,
    }
}

/// Some workers also abandon a session on TLS negotiation or protocol faults.
pub fn session_lost(error: &sqlx::Error) -> bool {
    connection_lost(error) || matches!(error, sqlx::Error::Tls(_) | sqlx::Error::Protocol(_))
}

/// A write pass needs a new transaction on a writable server.
pub fn write_connection_unavailable(error: &sqlx::Error) -> bool {
    session_lost(error)
        || matches!(error, sqlx::Error::BeginFailed)
        || error
            .as_database_error()
            .and_then(|db| db.code())
            .is_some_and(|code| matches!(code.as_ref(), "53300" | "25006"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connection_classification_preserves_each_workers_retry_scope() {
        for (error, connection, session, writer) in [
            (sqlx::Error::PoolClosed, true, true, true),
            (
                sqlx::Error::Protocol("bad message".into()),
                false,
                true,
                true,
            ),
            (sqlx::Error::BeginFailed, false, false, true),
            (sqlx::Error::RowNotFound, false, false, false),
        ] {
            assert_eq!(connection_lost(&error), connection);
            assert_eq!(session_lost(&error), session);
            assert_eq!(write_connection_unavailable(&error), writer);
        }
    }
}
