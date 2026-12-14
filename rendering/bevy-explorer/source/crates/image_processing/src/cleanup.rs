use bevy::{
    asset::{io::AssetSourceId, AssetEvents, AssetPath},
    prelude::*,
    render::render_asset::RenderAssetUsages,
};

/// Releases uploaded images' CPU copies independently of the image processing worker.
pub struct ImageCleanupPlugin;

impl Plugin for ImageCleanupPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(PostUpdate, clean_images.before(AssetEvents));
    }
}

fn clean_images(
    mut events: EventReader<AssetEvent<Image>>,
    mut images: ResMut<Assets<Image>>,
    mut retry: Local<Vec<AssetId<Image>>>,
    asset_server: Res<AssetServer>,
) {
    // CPU-only sources such as the sky strips still need their pixels. Only
    // request mutable access for shared images to avoid spurious Modified events.
    let shared = RenderAssetUsages::MAIN_WORLD | RenderAssetUsages::RENDER_WORLD;
    let mut release_if_present = |id: AssetId<Image>| {
        let Some(image) = images.get(id) else {
            return false;
        };
        if image.asset_usage.contains(shared)
            && !asset_server
                .get_path(id)
                .as_ref()
                .is_some_and(screenshot_reference)
        {
            images.get_mut(id).unwrap().asset_usage = RenderAssetUsages::RENDER_WORLD;
        }
        true
    };

    // A load event can precede insertion into Assets. Retry only on the next frame.
    for id in retry.drain(..) {
        release_if_present(id);
    }
    for event in events.read() {
        if let AssetEvent::LoadedWithDependencies { id } = event {
            if !release_if_present(*id) {
                retry.push(*id);
            }
        }
    }
}

fn screenshot_reference(path: &AssetPath<'_>) -> bool {
    // These images are compared on the CPU long after loading. Dropping MAIN_WORLD
    // leaves metadata in Assets<Image>, but the renderer takes their pixel buffers.
    matches!(path.source(), AssetSourceId::Name(source) if source.as_ref() == "embedded")
        && path.path().starts_with("images/screenshots")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleanup_preserves_cpu_only_images_and_releases_shared_images_even_after_retry() {
        use bevy::asset::{AssetApp, AssetPlugin};

        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .init_asset::<Image>()
            .add_plugins(ImageCleanupPlugin);
        let cpu = RenderAssetUsages::MAIN_WORLD;
        let shared = cpu | RenderAssetUsages::RENDER_WORLD;
        let groups = [[cpu, shared, RenderAssetUsages::RENDER_WORLD]; 2].map(|pair| {
            pair.map(|usage| {
                let handle = app.world().resource::<Assets<Image>>().reserve_handle();
                app.world_mut()
                    .send_event(AssetEvent::LoadedWithDependencies { id: handle.id() });
                (handle, usage)
            })
        });
        // Only the first group is available when the events arrive.
        for pair in &groups {
            for (handle, usage) in pair {
                app.world_mut().resource_mut::<Assets<Image>>().insert(
                    handle.id(),
                    Image {
                        asset_usage: *usage,
                        ..default()
                    },
                );
            }
            app.update();
        }

        let images = app.world().resource::<Assets<Image>>();
        for [(source, _), (shared, _), (render, _)] in groups {
            assert_eq!(
                images.get(&render).unwrap().asset_usage,
                RenderAssetUsages::RENDER_WORLD
            );
            assert_eq!(
                images.get(&source).unwrap().asset_usage,
                RenderAssetUsages::MAIN_WORLD
            );
            assert_eq!(
                images.get(&shared).unwrap().asset_usage,
                RenderAssetUsages::RENDER_WORLD
            );
        }
    }

    #[test]
    fn preserves_only_embedded_screenshot_references() {
        assert!(screenshot_reference(&AssetPath::parse(
            "embedded://images/screenshots/reference.png"
        )));
        for path in [
            "images/screenshots/reference.png",
            "embedded://images/screenshots-other/reference.png",
            "embedded://images/wearables/texture.png",
            "ipfs://images/screenshots/reference.png",
        ] {
            assert!(!screenshot_reference(&AssetPath::parse(path)), "{path}");
        }
    }
}
