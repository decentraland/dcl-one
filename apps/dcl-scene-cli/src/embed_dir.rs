//! Where the executables carried inside this binary are unpacked before they
//! are run.
//!
//! The system's temporary folder is shared by every account of a Linux
//! machine, and what is unpacked there is executed: a folder another account
//! made first, or can write to, would let it choose what this user runs. So
//! everything goes under one folder that is this user's alone, named with the
//! user id directly under the temporary folder, whose sticky bit keeps other
//! accounts from renaming it away. A folder of that name that is not ours to
//! trust is left alone and a fresh private one is used for this run.
//!
//! macOS and Windows give each user a temporary folder of their own.

use std::io;
use std::path::PathBuf;
use std::sync::OnceLock;

/// The folder embedded executables are unpacked under: the same one for
/// every run of this user, so a build unpacks once per machine.
pub fn root() -> io::Result<PathBuf> {
    static ROOT: OnceLock<Result<PathBuf, String>> = OnceLock::new();
    ROOT.get_or_init(|| private_root(&std::env::temp_dir()).map_err(|e| e.to_string()))
        .clone()
        .map_err(io::Error::other)
}

#[cfg(not(unix))]
fn private_root(temp: &std::path::Path) -> io::Result<PathBuf> {
    Ok(temp.to_path_buf())
}

#[cfg(unix)]
fn private_root(temp: &std::path::Path) -> io::Result<PathBuf> {
    let uid = current_uid();
    let ours = temp.join(format!("dcl-scene-cli-{uid}"));
    match claim(&ours, uid) {
        Ok(()) => Ok(ours),
        Err(why) => {
            use std::os::unix::fs::PermissionsExt;
            let fresh = tempfile::Builder::new()
                .prefix("dcl-scene-cli-")
                .permissions(std::fs::Permissions::from_mode(0o700))
                .tempdir_in(temp)?
                .keep();
            crate::ux::note_stderr(format!(
                "{} is not a folder only this user can write to ({why}): the built-in servers are \
                 unpacked into {} for this run",
                ours.display(),
                fresh.display()
            ));
            Ok(fresh)
        }
    }
}

#[cfg(unix)]
#[allow(unsafe_code, reason = "asks for the user id through libc")]
fn current_uid() -> u32 {
    // SAFETY: geteuid has no preconditions and cannot fail.
    unsafe { libc::geteuid() }
}

/// Makes `dir` as a folder only `uid` can enter, or takes one that already
/// is: a folder, not a link to one, owned by `uid`, that neither its group
/// nor anyone else can write to.
#[cfg(unix)]
fn claim(dir: &std::path::Path, uid: u32) -> io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    match std::fs::DirBuilder::new().mode(0o700).create(dir) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    let meta = std::fs::symlink_metadata(dir)?;
    if !meta.file_type().is_dir() {
        return Err(io::Error::other("it is not a folder"));
    }
    if meta.uid() != uid {
        return Err(io::Error::other("another user owns it"));
    }
    if meta.mode() & 0o022 != 0 {
        return Err(io::Error::other("other users can write to it"));
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    #[test]
    fn the_folder_is_made_for_this_user_alone_and_taken_again() {
        let temp = tempfile::tempdir().unwrap();
        let first = private_root(temp.path()).unwrap();
        assert_eq!(
            first,
            temp.path().join(format!("dcl-scene-cli-{}", current_uid()))
        );
        let meta = std::fs::metadata(&first).unwrap();
        assert_eq!(meta.mode() & 0o777, 0o700);
        assert_eq!(meta.uid(), current_uid());
        assert_eq!(private_root(temp.path()).unwrap(), first);
    }

    #[test]
    fn a_folder_others_can_write_to_or_a_link_is_not_used() {
        let temp = tempfile::tempdir().unwrap();
        let named = temp.path().join(format!("dcl-scene-cli-{}", current_uid()));

        std::fs::create_dir(&named).unwrap();
        std::fs::set_permissions(&named, std::fs::Permissions::from_mode(0o777)).unwrap();
        let fresh = private_root(temp.path()).unwrap();
        assert_ne!(fresh, named);
        assert_eq!(std::fs::metadata(&fresh).unwrap().mode() & 0o777, 0o700);
        assert_ne!(private_root(temp.path()).unwrap(), fresh, "fresh each time");

        std::fs::remove_dir(&named).unwrap();
        let elsewhere = temp.path().join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        std::os::unix::fs::symlink(&elsewhere, &named).unwrap();
        assert_ne!(private_root(temp.path()).unwrap(), named);
        assert!(std::fs::read_dir(&elsewhere).unwrap().next().is_none());
    }

    #[test]
    fn a_folder_of_another_user_is_not_used() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("theirs");
        std::fs::create_dir(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(claim(&dir, current_uid()).is_ok());
        assert!(claim(&dir, current_uid().wrapping_add(1)).is_err());
    }
}
