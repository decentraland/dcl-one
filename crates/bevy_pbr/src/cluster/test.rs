use bevy_math::UVec2;

use crate::{ClusterConfig, Clusters};

fn test_cluster_tiling(config: ClusterConfig, screen_size: UVec2) -> Clusters {
    let dims = config.dimensions_for_screen_size(screen_size);

    // note: near & far do not affect tiling
    let mut clusters = Clusters::default();
    clusters.update(screen_size, dims);

    // check we cover the screen
    assert!(clusters.tile_size.x * clusters.dimensions.x >= screen_size.x);
    assert!(clusters.tile_size.y * clusters.dimensions.y >= screen_size.y);
    // check a smaller number of clusters would not cover the screen
    assert!(clusters.tile_size.x * (clusters.dimensions.x - 1) < screen_size.x);
    assert!(clusters.tile_size.y * (clusters.dimensions.y - 1) < screen_size.y);
    // check a smaller tile size would not cover the screen
    assert!((clusters.tile_size.x - 1) * clusters.dimensions.x < screen_size.x);
    assert!((clusters.tile_size.y - 1) * clusters.dimensions.y < screen_size.y);
    // check we don't have more clusters than pixels
    assert!(clusters.dimensions.x <= screen_size.x);
    assert!(clusters.dimensions.y <= screen_size.y);

    clusters
}

#[test]
// check tiling for small screen sizes
fn test_default_cluster_setup_small_screensizes() {
    for x in 1..100 {
        for y in 1..100 {
            let screen_size = UVec2::new(x, y);
            let clusters = test_cluster_tiling(ClusterConfig::default(), screen_size);
            assert!(clusters.dimensions.x * clusters.dimensions.y * clusters.dimensions.z <= 4096);
        }
    }
}

#[test]
// check tiling for long thin screen sizes
fn test_default_cluster_setup_small_x() {
    for x in 1..10 {
        for y in 1..5000 {
            let screen_size = UVec2::new(x, y);
            let clusters = test_cluster_tiling(ClusterConfig::default(), screen_size);
            assert!(clusters.dimensions.x * clusters.dimensions.y * clusters.dimensions.z <= 4096);

            let screen_size = UVec2::new(y, x);
            let clusters = test_cluster_tiling(ClusterConfig::default(), screen_size);
            assert!(clusters.dimensions.x * clusters.dimensions.y * clusters.dimensions.z <= 4096);
        }
    }
}

#[test]
fn cluster_bindings_restart_at_zero_when_reused() {
    use super::{
        BufferBindingType, ClusterableObjectCounts, ViewClusterBindings, ViewClusterBuffers,
    };
    for ty in [
        BufferBindingType::Uniform,
        BufferBindingType::Storage { read_only: true },
    ] {
        let mut bindings = ViewClusterBindings::new(ty);
        let counts = ClusterableObjectCounts {
            point_lights: 1,
            ..Default::default()
        };
        for i in [255, 1, 0] {
            bindings.clear();
            assert_eq!((bindings.n_indices(), bindings.n_offsets), (0, 0));
            bindings.push_offset_and_counts(0, &counts);
            bindings.push_index(i);
            assert_eq!((bindings.n_indices(), bindings.n_offsets), (1, 1));
            match &bindings.buffers {
                ViewClusterBuffers::Storage {
                    clusterable_object_index_lists,
                    cluster_offsets_and_counts,
                } => {
                    assert_eq!(clusterable_object_index_lists.get().data, [i as u32]);
                    assert_eq!(cluster_offsets_and_counts.get().data.len(), 1);
                }
                ViewClusterBuffers::Uniform {
                    clusterable_object_index_lists,
                    ..
                } => assert_eq!(clusterable_object_index_lists.get().data[0].x, i as u32),
            }
        }
    }
}
