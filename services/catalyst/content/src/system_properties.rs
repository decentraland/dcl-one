//! Statements shared by writers of `content.system_properties`, the node's
//! key/value markers: the deleter repair's markers and the snapshot pass mark.
//! The sync frontier keeps its own statement, with its key in the SQL text.

/// Raises a numeric `content.system_properties` value (`$1` the key, `$2` the
/// value as text) and never lowers it: a writer holding an older value leaves
/// the newer one in place.
pub(crate) const RAISE_PROPERTY_SQL: &str =
    "INSERT INTO content.system_properties (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value =
         GREATEST(content.system_properties.value::bigint, EXCLUDED.value::bigint)::text";

/// The database clock's now in epoch ms, for a marker that must not depend on
/// the host clock of the process that writes it.
pub(crate) const DB_NOW_MS_SQL: &str = "SELECT (extract(epoch FROM now()) * 1000)::bigint";
