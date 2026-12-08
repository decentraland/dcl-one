use std::env;
use std::fs::{self, File};
use std::hash::{BuildHasher, Hasher};
use std::io::{BufWriter, Read, Write};
use std::path::Path;

#[allow(dead_code)]
#[path = "src/policy.rs"]
mod policy;

// The directory to scan for files.
const SOURCE_DIR: &str = "src/assets";
const LFS_POINTER_PREFIX: &[u8] = b"version https://git-lfs";

fn visit_dirs(
    writer: &mut BufWriter<File>,
    dir: &Path,
    base_dir: &Path,
    is_wasm32: bool,
    avatar_preview: bool,
) -> std::io::Result<()> {
    if dir.is_dir() {
        let mut entries: Vec<_> = fs::read_dir(dir)?.collect::<std::io::Result<_>>()?;
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            if path.is_dir() {
                visit_dirs(writer, &path, base_dir, is_wasm32, avatar_preview)?;
            } else if path.is_file() {
                let relative_path = path.strip_prefix(base_dir).unwrap();
                let relative_path = relative_path.to_string_lossy().replace('\\', "/");
                if !policy::embed_in_binary(&relative_path, is_wasm32, avatar_preview) {
                    continue;
                }
                // An LFS pointer would compile and be silently wrong at runtime.
                let mut head = Vec::new();
                File::open(&path)?
                    .take(LFS_POINTER_PREFIX.len() as u64)
                    .read_to_end(&mut head)?;
                if head == LFS_POINTER_PREFIX {
                    panic!(
                        "{SOURCE_DIR}/{relative_path} is a Git LFS pointer, not the file; the embedded assets stay in plain git"
                    );
                }
                let full_path = path.canonicalize()?;
                let full_path = full_path.to_string_lossy().replace('\\', "\\\\");

                writeln!(writer, "    embedded.insert_asset(PathBuf::from(\"crates/assets/src/assets/{relative_path}\"), Path::new(\"{relative_path}\"), include_bytes!(\"{full_path}\"));")?;
            }
        }
    }
    Ok(())
}

fn main() -> std::io::Result<()> {
    let source_path = Path::new(SOURCE_DIR);
    let is_wasm32 = env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("wasm32");
    let avatar_preview = env::var_os("CARGO_FEATURE_AVATAR_PREVIEW").is_some();

    let out_dir = env::var_os("OUT_DIR").unwrap();
    let dest_path = Path::new(&out_dir).join("generated_asset_embedding.rs");
    let mut writer = BufWriter::new(File::create(dest_path).unwrap());

    println!("cargo:rerun-if-changed={SOURCE_DIR}");
    println!("cargo:rerun-if-changed=src/policy.rs");

    writeln!(&mut writer, "use std::path::{{Path, PathBuf}};")?;
    writeln!(
        &mut writer,
        "pub fn embed_assets(embedded: &mut bevy::asset::io::embedded::EmbeddedAssetRegistry) {{"
    )?;

    visit_dirs(&mut writer, source_path, source_path, is_wasm32, avatar_preview)?;

    writeln!(&mut writer, "}}")?;

    // generate hash of shaders for the gpu cache
    let mut hasher = bevy_platform::hash::FixedHasher.build_hasher();

    let mut shader_paths = fs::read_dir("src/assets/shaders")?
        .map(|entry| entry.unwrap().path())
        .collect::<Vec<_>>();
    shader_paths.sort();

    for path in shader_paths {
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
