//! Exercise real conversion and publication with local content-addressed inputs.
use super::*;
use serde_json::json;

#[test]
fn publishes_both_platforms_and_bevy_from_the_same_model() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap();
    let glb = std::fs::read(root.join("crate/abgen-wasm/test/fixtures/normal-quad.glb")).unwrap();
    let model = abgen::content_hash::hash_v1(&glb);
    let entity = serde_json::to_vec(&json!({
        "type": "scene",
        "content": [{"file":"model.glb", "hash":model}],
        "metadata": {"scene":{"parcels":["0,0"],"base":"0,0"}}
    }))
    .unwrap();
    let id = abgen::content_hash::hash_v1(&entity);
    let (content, _) = output::tests::serve(vec![
        (format!("/contents/{id}"), 200, entity),
        (format!("/contents/{model}"), 200, glb),
    ]);
    let (store, requests) = output::tests::serve(vec![("PUT /".into(), 200, vec![])]);
    let _store = output::tests::point_space_at(&store);
    let origin = format!("http://{content}");
    let mut cfg = tests::test_cfg();
    let scratch = std::env::temp_dir().join(format!("abgen-smoke-{}", std::process::id()));
    std::fs::create_dir(&scratch).unwrap();
    cfg.cache_dir = scratch.join("cache").to_string_lossy().into_owned();
    cfg.out_root = scratch.join("output");
    cfg.keep_output = true;
    cfg.bevy_enabled = true;
    let proxy = convert::make_proxy(&cfg, &origin);
    let event::Event::Direct(job) = event::parse_event(&json!({
        "entityId": id, "contentServerUrl": "https://content.example.org/content"
    }))
    .unwrap() else {
        panic!("expected a direct event")
    };
    let summary = convert_asset_bundles(&cfg, &proxy, &job, &origin).unwrap();
    assert_eq!(summary["exitCode"], 0, "{summary}");
    assert_eq!(summary["upload"]["uploaded"], true, "{summary}");
    let variants = bevy::follow_up(&cfg, &proxy, &id, false).unwrap();
    assert!(variants["built"].as_u64().unwrap_or(0) > 0, "{variants}");
    let requests = requests.lock().unwrap();
    for platform in ["windows", "mac"] {
        let path = cfg
            .out_root
            .join(&id)
            .join(format!("{platform}.manifest.json"));
        let manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(manifest["version"], cfg.version);
        assert_eq!(manifest["exitCode"], 0);
        let files = manifest["files"].as_array().unwrap();
        let file = files
            .iter()
            .filter_map(|v| v.as_str())
            .find(|f| f.ends_with(platform))
            .unwrap();
        let bundle = format!("PUT /{}/assets/{file}", cfg.version);
        let marker = format!("PUT /manifest/{id}_{platform}.json");
        let at = |key: &str| {
            requests
                .iter()
                .position(|r| r == key)
                .unwrap_or_else(|| panic!("missing {key} in {requests:?}"))
        };
        assert!(at(&bundle) < at(&marker));
    }
    assert!(
        requests.contains(&format!("PUT /bevy/manifest/{id}.json")),
        "{requests:?}"
    );
    std::fs::remove_dir_all(scratch).unwrap();
}
