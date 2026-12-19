//! Chain indexing policies shared by writers. Callers own the lease,
//! transactional cursor, reorg rules and freshness requirements.

mod range;
mod scan;
pub mod schedule;

pub use range::ScanRange;
pub use scan::Budget;
