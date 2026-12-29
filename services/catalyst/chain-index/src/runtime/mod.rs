//! Chain indexing policies shared by writers. Callers own the lease,
//! transactional cursor, reorg rules and freshness requirements.

pub mod admission;
mod coverage;
mod ordered;
mod range;
pub mod routing;
mod scan;
pub mod schedule;
pub mod supervisor;
pub mod walker;

pub use range::{ScanRange, ScanWidth, Shortening};
pub use scan::Budget;
