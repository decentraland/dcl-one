use std::env;
use std::fs::{self, File};
use std::hash::{BuildHasher, Hasher};
use std::io::{BufWriter, Read, Write};
use std::path::Path;

#[path = "src/policy.rs"]
mod policy;

// The directory to scan for files.
const SOURCE_DIR: &str = "src/assets";
const LFS_POINTER_PREFIX: &[u8] = b"version https://git-lfs";

fn collect_files(
    dir: &Path,
    base_dir: &Path,
    out: &mut Vec<(String, std::path::PathBuf)>,
) -> std::io::Result<()> {
    let dir_meta = fs::symlink_metadata(dir)?;
    assert!(
        !dir_meta.file_type().is_symlink(),
        "symlinked asset directory is not allowed: {}",
        dir.display()
    );
    if dir_meta.is_dir() {
        println!("cargo:rerun-if-changed={}", dir.display());
        let mut entries: Vec<_> = fs::read_dir(dir)?.collect::<std::io::Result<_>>()?;
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            let meta = fs::symlink_metadata(&path)?;
            assert!(
                !meta.file_type().is_symlink(),
                "symlinked asset is not allowed: {}",
                path.display()
            );
            if meta.is_dir() {
                collect_files(&path, base_dir, out)?;
            } else if meta.is_file() {
                let relative_path = path.strip_prefix(base_dir).unwrap();
                let relative_path = relative_path.to_string_lossy().replace('\\', "/");
                out.push((relative_path, path));
            }
        }
    }
    Ok(())
}

fn content_hash_hex(bytes: &[u8]) -> String {
    let mut hasher = bevy_platform::hash::FixedHasher.build_hasher();
    hasher.write(bytes);
    format!("{:016x}", hasher.finish())
}

fn main() -> std::io::Result<()> {
    let source_path = Path::new(SOURCE_DIR);
    let is_wasm32 = env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("wasm32");
    let avatar_preview = env::var_os("CARGO_FEATURE_AVATAR_PREVIEW").is_some();

    let out_dir = env::var_os("OUT_DIR").unwrap();
    let dest_path = Path::new(&out_dir).join("generated_asset_embedding.rs");
    let mut writer = BufWriter::new(File::create(dest_path).unwrap());

    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed={SOURCE_DIR}");
    println!("cargo:rerun-if-changed=src/policy.rs");

    let mut files = Vec::new();
    collect_files(source_path, source_path, &mut files)?;
    files.sort_by(|(a, _), (b, _)| a.cmp(b));

    writeln!(&mut writer, "use std::path::{{Path, PathBuf}};")?;
    writeln!(
        &mut writer,
        "pub fn embed_assets(embedded: &mut bevy::asset::io::embedded::EmbeddedAssetRegistry) {{"
    )?;

    let mut web_external_entries: Vec<(String, String)> = Vec::new();

    for (relative_path, path) in &files {
        assert!(
            !policy::is_forbidden(relative_path),
            "{SOURCE_DIR}/{relative_path} is in a forbidden dead-asset directory and must not be re-added"
        );
        let embed = policy::embed_in_binary(relative_path, is_wasm32, avatar_preview);
        let external = !avatar_preview && policy::is_web_external(relative_path);

        if embed || external {
            // An LFS pointer would compile and be silently wrong at runtime.
            let mut head = Vec::new();
            File::open(path)?
                .take(LFS_POINTER_PREFIX.len() as u64)
                .read_to_end(&mut head)?;
            if head == LFS_POINTER_PREFIX {
                panic!(
                    "{SOURCE_DIR}/{relative_path} is a Git LFS pointer, not the file; the embedded assets stay in plain git"
                );
            }
        }

        if embed {
            let full_path = path.canonicalize()?;
            let full_path = full_path.to_string_lossy().into_owned();
            let crate_rel = format!("crates/assets/src/assets/{relative_path}");
            writeln!(
                writer,
                "    embedded.insert_asset(PathBuf::from({crate_rel:?}), Path::new({relative_path:?}), include_bytes!({full_path:?}));"
            )?;
        }

        if external {
            println!("cargo:rerun-if-changed={}", path.display());
            let bytes = fs::read(path)?;
            web_external_entries.push((relative_path.clone(), content_hash_hex(&bytes)));
        }
    }

    writeln!(&mut writer, "}}")?;

    // Sorted `(relative_path, content_hash_hex)` table for on-demand web asset
    // lookup and cache-busted HTTP URL construction.
    writeln!(
        &mut writer,
        "#[cfg(all(not(feature = \"avatar-preview\"), any(test, target_arch = \"wasm32\")))]"
    )?;
    writeln!(
        &mut writer,
        "pub(crate) const WEB_EXTERNAL_ASSETS: &[(&str, &str)] = &["
    )?;
    for (relative_path, hash) in &web_external_entries {
        writeln!(&mut writer, "    ({relative_path:?}, {hash:?}),")?;
    }
    writeln!(&mut writer, "];")?;

    // generate hash of shaders for the gpu cache
    let mut hasher = bevy_platform::hash::FixedHasher.build_hasher();

    let mut shader_paths = fs::read_dir("src/assets/shaders")?
        .map(|entry| entry.unwrap().path())
        .collect::<Vec<_>>();
    shader_paths.sort();

    for path in shader_paths {
        println!("cargo:rerun-if-changed={}", path.display());
        hasher.write(path.to_string_lossy().as_bytes());
        let bytes = fs::read(&path).expect("Failed to read file");
        hasher.write(&bytes);
    }

    let hash = hasher.finish();

    writeln!(
        &mut writer,
        "pub fn precomputed_shader_hash() -> u64 {{ {hash} }}"
    )?;

    Ok(())
}
