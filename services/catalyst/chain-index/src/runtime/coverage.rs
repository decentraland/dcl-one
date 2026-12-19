//! A returned prefix must advance from the requested start and fit the signed database cursor.

pub fn fits(started: bool, bounded: bool, storable: bool) -> bool {
    started && bounded && storable
}
