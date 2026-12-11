use std::{
    env::current_dir,
    fmt::Display,
    fs::{create_dir_all, read_dir, read_to_string, remove_dir_all},
    io::Write,
    ops::Deref,
    path::{Path, PathBuf},
    process::{Command, Output},
    str::FromStr,
};

pub struct TestFolder(PathBuf);

impl TestFolder {
    pub fn new(scene_source: &Path) -> Result<Self, anyhow::Error> {
        let Output {
            status,
            stdout,
            stderr: _,
        } = Command::new("mktemp")
            .args(["-d", "-t", "js-sdk-command-preview-commands-XXXXXXXX"])
            .output()?;
        if !status.success() {
            anyhow::bail!("Failed to make temp dir.");
        }

        let output_string = String::from_utf8(stdout)?;
        let test_path = PathBuf::from_str(output_string.trim())?;

        copy_dir(scene_source, &test_path).inspect_err(|_| {
            let _ = remove_dir_all(&test_path);
        })?;

        let working_dir = test_path.join(scene_source);
        log::debug!("Creating assets folder at {}", working_dir.display());
        create_dir_all(working_dir.join("assets")).inspect_err(|_| {
            let _ = remove_dir_all(&test_path);
        })?;

        Ok(Self(working_dir))
    }

    pub fn touch_file(&self, file_path: &Path) -> Result<(), anyhow::Error> {
        let full_path = self.0.join(file_path);
        log::debug!("Touching file {}", full_path.display());
        std::fs::File::create_new(full_path)?;
        Ok(())
    }

    pub fn update_file(&self, file_path: &Path) -> Result<(), anyhow::Error> {
        let full_path = self.0.join(file_path);
        log::debug!("Touching file {}", full_path.display());
        let mut file = std::fs::OpenOptions::new()
            .create_new(false)
            .read(false)
            .append(true)
            .open(full_path)?;
        write!(&mut file, "a")?;
        Ok(())
    }

    pub fn remove_file(&self, file_path: &Path) -> Result<(), anyhow::Error> {
        let full_path = self.0.join(file_path);
        log::debug!("Removing file {}", full_path.display());
        std::fs::remove_file(full_path)?;
        Ok(())
    }
}

impl Display for TestFolder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0.display())
    }
}

impl Deref for TestFolder {
    type Target = Path;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl Drop for TestFolder {
    fn drop(&mut self) {
        if self.0.try_exists().is_ok_and(std::convert::identity) {
            remove_dir_all(&self.0).unwrap();
        }
    }
}

fn copy_dir(src: &Path, dst: &Path) -> Result<(), anyhow::Error> {
    let dir = read_dir(src)?;
    create_dir_all(dst.join(src))?;

    for entry in dir {
        let entry = entry?;
        let entry_path = entry.path();

        if entry_path.is_dir() {
            copy_dir(&entry_path, dst)?;
        } else {
            let dst = dst.join(&entry_path);
            if entry_path == Path::new("test_scene/package.json") {
                let js_sdk_toolchain_packages = current_dir()
                    .unwrap()
                    .parent()
                    .unwrap()
                    .parent()
                    .unwrap()
                    .join("library/js-sdk-toolchain/packages/@dcl")
                    .canonicalize()
                    .unwrap();

                let package = read_to_string(entry_path)
                    .unwrap()
                    .replace(
                        "{sdk}",
                        &format!("file:/{}/sdk", js_sdk_toolchain_packages.display()),
                    )
                    .replace(
                        "{sdk-commands}",
                        &format!("file:/{}/sdk-commands", js_sdk_toolchain_packages.display()),
                    )
                    .replace(
                        "{js-runtime}",
                        &format!("file:/{}/js-runtime", js_sdk_toolchain_packages.display()),
                    );

                std::fs::write(dst, package).unwrap();
            } else {
                std::fs::copy(&entry_path, dst).unwrap();
            }
        }
    }

    Ok(())
}
