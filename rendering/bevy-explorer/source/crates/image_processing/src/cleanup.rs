use bevy::{
    asset::{io::AssetSourceId, AssetEvents, AssetPath},
    prelude::*,
    render::render_asset::RenderAssetUsages,
};

/// Drops `MAIN_WORLD` from loaded shared images so the renderer takes their pixels on upload.
/// CPU-only images and embedded screenshot references keep their usage.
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
    fn cleanup_skips_cpu_only_and_render_only_images_on_load_and_retry() {
        use bevy::asset::{AssetApp, AssetPlugin};

        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .init_asset::<Image>()
            .add_plugins(ImageCleanupPlugin);
        let cpu = RenderAssetUsages::MAIN_WORLD;
        let shared = cpu | RenderAssetUsages::RENDER_WORLD;
        let groups = [[cpu, shared, RenderAssetUsages::RENDER_WORLD]; 2].map(|group| {
            group.map(|usage| {
                let handle = app.world().resource::<Assets<Image>>().reserve_handle();
                app.world_mut()
                    .send_event(AssetEvent::LoadedWithDependencies { id: handle.id() });
                (handle, usage)
            })
        });
        let mut cursor = app
            .world()
            .resource::<Events<AssetEvent<Image>>>()
            .get_cursor();
        // Only the first group is available when the events arrive.
        for group in &groups {
            for (handle, usage) in group {
                app.world_mut().resource_mut::<Assets<Image>>().insert(
                    handle.id(),
                    Image {
                        asset_usage: *usage,
                        ..default()
                    },
                );
            }
            app.update();

            let [_, (shared, _), _] = group;
            let modified = cursor
                .read(app.world().resource::<Events<AssetEvent<Image>>>())
                .filter_map(|event| match event {
                    AssetEvent::Modified { id } => Some(*id),
                    _ => None,
                })
                .collect::<Vec<_>>();
            assert_eq!(modified, [shared.id()]);
        }

        let images = app.world().resource::<Assets<Image>>();
        for [(cpu_only, _), (shared, _), (render_only, _)] in groups {
            assert_eq!(images.get(&cpu_only).unwrap().asset_usage, cpu);
            assert_eq!(
                images.get(&shared).unwrap().asset_usage,
                RenderAssetUsages::RENDER_WORLD
            );
            assert_eq!(
                images.get(&render_only).unwrap().asset_usage,
                RenderAssetUsages::RENDER_WORLD
            );
        }
    }

    #[test]
    fn embedded_screenshot_keeps_its_cpu_copy_after_loading() {
        use bevy::asset::io::embedded::EmbeddedAssetRegistry;

        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
            ImagePlugin::default(),
            ImageCleanupPlugin,
        ));
        app.finish();
        app.cleanup();

        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbaImage::new(1, 1)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let path = "images/screenshots/reference.png";
        app.world()
            .resource::<EmbeddedAssetRegistry>()
            .insert_asset(path.into(), std::path::Path::new(path), png.into_inner());
        let handle: Handle<Image> = app
            .world()
            .resource::<AssetServer>()
            .load("embedded://images/screenshots/reference.png");
        let mut cursor = app
            .world()
            .resource::<Events<AssetEvent<Image>>>()
            .get_cursor();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            app.update();
            if cursor
                .read(app.world().resource::<Events<AssetEvent<Image>>>())
                .any(|event| event.is_loaded_with_dependencies(&handle))
            {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "screenshot did not load"
            );
            std::thread::yield_now();
        }
        // Allow cleanup to observe the load and process any next-frame retry.
        app.update();
        app.update();
        let images = app.world().resource::<Assets<Image>>();
        assert_eq!(
            images.get(&handle).unwrap().asset_usage,
            RenderAssetUsages::MAIN_WORLD | RenderAssetUsages::RENDER_WORLD
        );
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
