//! Paths as a tsconfig file writes them, read without asking the file
//! system: every reader of a scene's tsconfig chain takes them the same way.

use std::path::{Path, PathBuf};

/// `path` without its `.` and `..` parts; the file system is not asked.
pub fn lexical(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => match out.components().next_back() {
                Some(Component::Normal(_)) => drop(out.pop()),
                Some(Component::RootDir | Component::Prefix(_)) => {}
                _ => out.push(part),
            },
            part => out.push(part),
        }
    }
    out
}

/// A path that names its folder by itself, on this system or with a leading
/// `/` or `\`: the compiler reads either slash as the root.
pub fn absolute(path: &str) -> bool {
    path.starts_with(['/', '\\']) || Path::new(path).is_absolute()
}

/// `path` with `/` between its parts.
pub fn posix(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dots_are_taken_out_without_the_file_system() {
        for (path, expected) in [
            ("/scene/./src/../lib", "/scene/lib"),
            ("/scene/../../up", "/up"),
            ("../a/./b/..", "../a"),
            ("a/../..", ".."),
        ] {
            assert_eq!(lexical(Path::new(path)), Path::new(expected), "{path}");
        }
        assert!(absolute("/scene") && !absolute("./scene") && !absolute("scene"));
        assert!(absolute("\\scene") && !absolute(".\\scene") && !absolute("a\\scene"));
        assert_eq!(posix(Path::new("a/b")), "a/b");
    }
}
