//! Lexicographic order of consecutive log positions.

pub fn follows(later_block: bool, same_block: bool, later_index: bool) -> bool {
    later_block || (same_block && later_index)
}
