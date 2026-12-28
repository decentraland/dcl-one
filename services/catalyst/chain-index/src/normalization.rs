//! State of the sorted log scan after processing the next pair.
//! Rejection is terminal, including when a later pair is identical.
pub const KEEP: u8 = 0;
pub const REPEAT: u8 = 1;
pub const REJECT: u8 = 2;

pub fn advance(rejected: bool, same_position: bool, identical: bool) -> u8 {
    if rejected || (same_position && !identical) {
        REJECT
    } else if identical {
        REPEAT
    } else {
        KEEP
    }
}
