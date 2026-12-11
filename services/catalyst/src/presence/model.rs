//! The typed rows one pass collects. The sources hand them over as values
//! ([`super::sources`], read from the population view), so what remains of the
//! old parsing is the base-parcel pointer of a hot scene and the clamp of a
//! count to the column's `i32`.

#[derive(Debug, Clone, PartialEq)]
pub struct Peer {
    pub address: String,
    pub parcel_x: Option<i32>,
    pub parcel_y: Option<i32>,
    pub position_x: Option<f64>,
    pub position_y: Option<f64>,
    pub position_z: Option<f64>,
    pub last_ping: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Island {
    pub island_id: String,
    pub peer_count: i32,
    pub max_peers: Option<i32>,
    pub center_x: Option<f64>,
    pub center_y: Option<f64>,
    pub center_z: Option<f64>,
    pub radius: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct HotScene {
    pub scene_id: String,
    pub name: Option<String>,
    pub base_x: Option<i32>,
    pub base_y: Option<i32>,
    pub users_count: Option<i32>,
    pub parcel_count: i32,
    pub creator: Option<String>,
    pub description: Option<String>,
}

/// The `scene_occupancy.pointer` of a hot scene: its base parcel as `x,y`.
pub fn hot_scene_pointer(s: &HotScene) -> Option<String> {
    match (s.base_x, s.base_y) {
        (Some(x), Some(y)) => Some(format!("{x},{y}")),
        _ => None,
    }
}

pub fn clamp_i32(n: i64) -> i32 {
    i32::try_from(n).unwrap_or(i32::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scene(base: Option<(i32, i32)>) -> HotScene {
        HotScene {
            scene_id: "s".into(),
            name: None,
            base_x: base.map(|b| b.0),
            base_y: base.map(|b| b.1),
            users_count: None,
            parcel_count: 0,
            creator: None,
            description: None,
        }
    }

    #[test]
    fn hot_scene_pointer_is_the_base_parcel() {
        assert_eq!(
            hot_scene_pointer(&scene(Some((96, -132)))).as_deref(),
            Some("96,-132")
        );
        assert_eq!(hot_scene_pointer(&scene(None)), None);
    }
}
