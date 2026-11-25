//! Filesystem containment checks for scene script imports and composite script paths.
//! Shared by `dcl-scene-cli` and `dcl-scene-build` so symlink, extension, and
//! `package.json` alias containment rules stay identical across desktop and WASI builds.

use std::path::Path;

const SCRIPT_EXTS: &[&str] = &["ts", "tsx", "js", "jsx", "mts", "mjs", "cts", "cjs", "json"];
const MAX_PACKAGE_DEPTH: usize = 8;

type SeenPkgs = std::collections::HashSet<(std::path::PathBuf, std::path::PathBuf, String)>;

enum EntryCheck {
    Inside,
    Outside,
    Missing,
}

fn check_entry_within(canon_root: &Path, path: &Path) -> EntryCheck {
    match std::fs::symlink_metadata(path) {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return EntryCheck::Missing,
        Err(_) => return EntryCheck::Outside,
    }
    match std::fs::canonicalize(path) {
        Ok(resolved) if resolved.starts_with(canon_root) => EntryCheck::Inside,
        Ok(_) | Err(_) => EntryCheck::Outside,
    }
}

fn extension_candidates(path: &Path) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    let base = path.as_os_str();
    for ext in SCRIPT_EXTS {
        let mut cand = base.to_os_string();
        cand.push(".");
        cand.push(ext);
        out.push(std::path::PathBuf::from(cand));
    }
    match path.extension().and_then(|e| e.to_str()) {
        Some("js") => {
            out.push(path.with_extension("ts"));
            out.push(path.with_extension("tsx"));
        }
        Some("jsx") => {
            out.push(path.with_extension("tsx"));
            out.push(path.with_extension("ts"));
        }
        Some("mjs") => out.push(path.with_extension("mts")),
        Some("cjs") => out.push(path.with_extension("cts")),
        _ => {}
    }
    out
}

fn collect_json_strings<'a>(value: &'a serde_json::Value, out: &mut Vec<&'a str>) {
    match value {
        serde_json::Value::String(s) => out.push(s.as_str()),
        serde_json::Value::Array(items) => {
            for item in items {
                collect_json_strings(item, out);
            }
        }
        serde_json::Value::Object(map) => {
            for val in map.values() {
                collect_json_strings(val, out);
            }
        }
        serde_json::Value::Null | serde_json::Value::Bool(_) | serde_json::Value::Number(_) => {}
    }
}

fn resolve_lexical_any(base_dir: &Path, rel: &str) -> Option<std::path::PathBuf> {
    let mut resolved = base_dir.to_path_buf();
    for part in rel.split('/') {
        match part {
            "" | "." => continue,
            ".." => {
                if !resolved.pop() {
                    return None;
                }
            }
            other => resolved.push(other),
        }
    }
    Some(resolved)
}

fn resolve_lexical_within(
    base_root: &Path,
    base_dir: &Path,
    static_part: &str,
) -> Option<std::path::PathBuf> {
    if !base_dir.starts_with(base_root) {
        let resolved = resolve_lexical_any(base_dir, static_part)?;
        return resolved.starts_with(base_root).then_some(resolved);
    }
    let mut resolved = base_dir.to_path_buf();
    for part in static_part.split('/') {
        match part {
            "" | "." => continue,
            ".." => {
                if !resolved.pop() || !resolved.starts_with(base_root) {
                    return None;
                }
            }
            other => resolved.push(other),
        }
    }
    resolved.starts_with(base_root).then_some(resolved)
}

fn static_target_part(target: &str) -> Option<String> {
    if target.is_empty() {
        return Some(String::new());
    }
    let normalized = target.replace('\\', "/");
    if normalized.starts_with('/') || normalized.contains(['?', '#', '\0']) {
        return None;
    }
    if normalized.as_bytes().get(1) == Some(&b':') && normalized.as_bytes()[0].is_ascii_alphabetic()
    {
        return None;
    }
    // Wildcard export patterns (e.g. "./dist/*.js"): validate the static prefix
    // and refuse any `..` after the wildcard.
    match normalized.split_once('*') {
        Some((prefix, suffix)) => {
            if suffix.split('/').any(|seg| seg == "..") {
                return None;
            }
            Some(prefix.to_string())
        }
        None => Some(normalized),
    }
}

fn canonicalize_deepest_ancestor(path: &Path) -> Option<std::path::PathBuf> {
    if let Ok(canon) = std::fs::canonicalize(path) {
        return Some(canon);
    }
    let mut tail = Vec::new();
    let mut cur = path;
    while let Some(name) = cur.file_name() {
        tail.push(name.to_os_string());
        let parent = cur.parent()?;
        if let Ok(mut canon) = std::fs::canonicalize(parent) {
            for seg in tail.into_iter().rev() {
                canon.push(seg);
            }
            return Some(canon);
        }
        cur = parent;
    }
    None
}

fn insert_path_and_canon(
    set: &mut std::collections::HashSet<std::path::PathBuf>,
    path: std::path::PathBuf,
) {
    if let Some(canon) = canonicalize_deepest_ancestor(&path) {
        set.insert(canon);
    }
    set.insert(path);
}

fn file_candidate_paths_for(cur: &Path) -> std::collections::HashSet<std::path::PathBuf> {
    let mut set = std::collections::HashSet::new();
    insert_path_and_canon(&mut set, cur.to_path_buf());
    for cand in extension_candidates(cur) {
        insert_path_and_canon(&mut set, cand);
    }
    set
}

fn dir_candidate_paths_for(cur: &Path) -> std::collections::HashSet<std::path::PathBuf> {
    let mut set = std::collections::HashSet::new();
    insert_path_and_canon(&mut set, cur.to_path_buf());
    for ext in SCRIPT_EXTS {
        insert_path_and_canon(&mut set, cur.join(format!("index.{ext}")));
    }
    set
}

fn browser_key_matches(
    pkg_dir: &Path,
    canon_pkg_dir: Option<&Path>,
    key: &str,
    candidates: &std::collections::HashSet<std::path::PathBuf>,
) -> bool {
    let normalized = key.replace('\\', "/");
    if normalized.is_empty() || normalized.starts_with('/') {
        return false;
    }
    if normalized.as_bytes().get(1) == Some(&b':') && normalized.as_bytes()[0].is_ascii_alphabetic()
    {
        return false;
    }
    let mut bases = vec![pkg_dir];
    if let Some(c) = canon_pkg_dir
        && c != pkg_dir
    {
        bases.push(c);
    }
    for base in bases {
        let Some(resolved) = resolve_lexical_any(base, &normalized) else {
            continue;
        };
        let mut key_variants = vec![resolved.clone()];
        if let Ok(canon) = std::fs::canonicalize(&resolved) {
            key_variants.push(canon);
        }
        for variant in key_variants {
            // Match `oxc_resolver::load_browser_field`: compare exact normalized
            // browser keys against the resolved file/extension/index candidates
            // without expanding extensionless or `.js` keys onto explicit `.ts` paths.
            if candidates.contains(&variant) {
                return true;
            }
        }
    }
    false
}

#[allow(
    clippy::too_many_arguments,
    reason = "validates both lexical and canonical package bases against the scene root"
)]
fn package_target_within_root(
    canon_root: &Path,
    lexical_root: &Path,
    lexical_dir: &Path,
    canon_dir: &Path,
    target: &str,
    depth: usize,
    seen_pkgs: &mut SeenPkgs,
) -> bool {
    let Some(static_part) = static_target_part(target) else {
        return false;
    };
    if static_part.is_empty() {
        return true;
    }

    // Validate against BOTH the uncanonicalized lexical directory (matching
    // Rolldown's `load_as_directory` parent-relative normalization before
    // following symlinks) AND the canonicalized package directory.
    let Some(lexical_resolved) = resolve_lexical_within(lexical_root, lexical_dir, &static_part)
    else {
        return false;
    };
    let Some(canon_resolved) = resolve_lexical_within(canon_root, canon_dir, &static_part) else {
        return false;
    };

    if lexical_resolved != lexical_dir {
        if depth >= MAX_PACKAGE_DEPTH {
            return false;
        }
        let Ok(rel) = lexical_resolved.strip_prefix(lexical_root) else {
            return false;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if !is_within_canon_root(canon_root, lexical_root, &rel_str, depth + 1, seen_pkgs) {
            return false;
        }
    }

    if canon_resolved != canon_dir {
        if depth >= MAX_PACKAGE_DEPTH {
            return false;
        }
        let Ok(rel) = canon_resolved.strip_prefix(canon_root) else {
            return false;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        let lexical_rel = lexical_resolved
            .strip_prefix(lexical_root)
            .ok()
            .map(|p| p.to_string_lossy().replace('\\', "/"));
        if (lexical_rel.as_deref() != Some(rel_str.as_str()) || lexical_root != canon_root)
            && !is_within_canon_root(canon_root, canon_root, &rel_str, depth + 1, seen_pkgs)
        {
            return false;
        }
    }

    true
}

fn validate_dir_package_json(
    canon_root: &Path,
    lexical_root: &Path,
    lexical_dir: &Path,
    depth: usize,
    seen_pkgs: &mut SeenPkgs,
) -> bool {
    let pkg_path = lexical_dir.join("package.json");
    match check_entry_within(canon_root, &pkg_path) {
        EntryCheck::Missing => return true,
        EntryCheck::Outside => return false,
        EntryCheck::Inside => {}
    }
    let Ok(canon_pkg) = std::fs::canonicalize(&pkg_path) else {
        return false;
    };
    let Ok(canon_dir) = std::fs::canonicalize(lexical_dir) else {
        return false;
    };
    if !canon_dir.starts_with(canon_root) {
        return false;
    }
    let key = (lexical_dir.to_path_buf(), canon_pkg, "*entry*".to_string());
    if !seen_pkgs.insert(key) {
        return true;
    }
    let Ok(raw) = std::fs::read(&pkg_path) else {
        return false;
    };
    let Ok(json) = serde_json::from_slice::<serde_json::Value>(&raw) else {
        return false;
    };
    let Some(obj) = json.as_object() else {
        return false;
    };
    let mut targets = Vec::new();
    for field in ["main", "module", "exports", "imports"] {
        if let Some(value) = obj.get(field) {
            collect_json_strings(value, &mut targets);
        }
    }
    // Top-level `"browser": "./entry.js"` is a package entry; object `"browser"`
    // mappings are matched selectively per candidate in `enclosing_browser_within_root`.
    if let Some(serde_json::Value::String(browser_entry)) = obj.get("browser") {
        targets.push(browser_entry.as_str());
    }
    for target in targets {
        if !package_target_within_root(
            canon_root,
            lexical_root,
            lexical_dir,
            &canon_dir,
            target,
            depth,
            seen_pkgs,
        ) {
            return false;
        }
    }
    true
}

#[allow(
    clippy::too_many_arguments,
    reason = "matches enclosing package.json browser aliases against lexical and canonical candidates"
)]
fn validate_nearest_enclosing_browser(
    canon_root: &Path,
    lexical_root: &Path,
    start_dir: &Path,
    candidates: &std::collections::HashSet<std::path::PathBuf>,
    depth: usize,
    seen_pkgs: &mut SeenPkgs,
) -> bool {
    // Match `oxc_resolver::find_package_json_impl`: walk upward all the way to
    // the filesystem root and stop at the first enclosing `package.json`.
    let mut dir = Some(start_dir);
    while let Some(anc) = dir {
        let pkg_path = anc.join("package.json");
        let meta = match std::fs::symlink_metadata(&pkg_path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                dir = anc.parent();
                continue;
            }
            Err(_) => return false,
        };
        let _ = meta;
        let Ok(canon_dir) = std::fs::canonicalize(anc) else {
            return false;
        };
        // A `package.json` located inside the scene root must not itself be an
        // escaping symlink.
        if (anc.starts_with(lexical_root) || canon_dir.starts_with(canon_root))
            && !matches!(
                check_entry_within(canon_root, &pkg_path),
                EntryCheck::Inside
            )
        {
            return false;
        }
        let Ok(canon_pkg) = std::fs::canonicalize(&pkg_path) else {
            return false;
        };
        let Ok(raw) = std::fs::read(&pkg_path) else {
            return false;
        };
        let Ok(json) = serde_json::from_slice::<serde_json::Value>(&raw) else {
            return false;
        };
        let Some(obj) = json.as_object() else {
            return false;
        };
        if let Some(serde_json::Value::Object(browser_map)) = obj.get("browser") {
            for (k, v) in browser_map {
                let Some(target) = v.as_str() else {
                    continue;
                };
                if !browser_key_matches(anc, Some(&canon_dir), k, candidates) {
                    continue;
                }
                let seen_key = (anc.to_path_buf(), canon_pkg.clone(), format!("browser:{k}"));
                if !seen_pkgs.insert(seen_key) {
                    continue;
                }
                if !package_target_within_root(
                    canon_root,
                    lexical_root,
                    anc,
                    &canon_dir,
                    target,
                    depth,
                    seen_pkgs,
                ) {
                    return false;
                }
            }
        }
        // Stop at the first enclosing `package.json`.
        break;
    }
    true
}

fn check_enclosing_browser_from(
    canon_root: &Path,
    lexical_root: &Path,
    start: &Path,
    candidates: &std::collections::HashSet<std::path::PathBuf>,
    depth: usize,
    seen_pkgs: &mut SeenPkgs,
) -> bool {
    if !validate_nearest_enclosing_browser(
        canon_root,
        lexical_root,
        start,
        candidates,
        depth,
        seen_pkgs,
    ) {
        return false;
    }
    // Also check from the deepest existing ancestor's canonical path when a
    // symlink redirects into another directory tree.
    let mut anc = Some(start);
    while let Some(d) = anc {
        if let Ok(canon_anc) = std::fs::canonicalize(d) {
            if canon_anc != start
                && !validate_nearest_enclosing_browser(
                    canon_root, canon_root, &canon_anc, candidates, depth, seen_pkgs,
                )
            {
                return false;
            }
            break;
        }
        anc = d.parent();
    }
    true
}

fn enclosing_browser_within_root(
    canon_root: &Path,
    lexical_root: &Path,
    cur: &Path,
    depth: usize,
    seen_pkgs: &mut SeenPkgs,
) -> bool {
    // Always check file and sibling-extension candidates starting from
    // `cur.parent()` — even when `cur` is also a directory with its own
    // `package.json`, Rolldown tries sibling files (e.g. `src/folder.ts`)
    // under `src/` before descending into `src/folder/`.
    if let Some(parent) = cur.parent() {
        let file_candidates = file_candidate_paths_for(cur);
        if !check_enclosing_browser_from(
            canon_root,
            lexical_root,
            parent,
            &file_candidates,
            depth,
            seen_pkgs,
        ) {
            return false;
        }
    }
    if cur.is_dir() {
        let dir_candidates = dir_candidate_paths_for(cur);
        if !check_enclosing_browser_from(
            canon_root,
            lexical_root,
            cur,
            &dir_candidates,
            depth,
            seen_pkgs,
        ) {
            return false;
        }
    }
    true
}

enum WasiPkgRead {
    Missing,
    Denied,
    Bytes(Vec<u8>),
}

fn read_wasi_package_json(pkg_path: &Path, reject_symlink: bool) -> WasiPkgRead {
    match std::fs::symlink_metadata(pkg_path) {
        Ok(meta) => {
            if reject_symlink && meta.file_type().is_symlink() {
                return WasiPkgRead::Denied;
            }
            match std::fs::read(pkg_path) {
                Ok(raw) => WasiPkgRead::Bytes(raw),
                Err(_) => WasiPkgRead::Denied,
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => WasiPkgRead::Missing,
        Err(e) if e.kind() == std::io::ErrorKind::Unsupported => match std::fs::read(pkg_path) {
            Ok(raw) => WasiPkgRead::Bytes(raw),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::Unsupported
                ) =>
            {
                WasiPkgRead::Missing
            }
            Err(_) => WasiPkgRead::Denied,
        },
        Err(_) => WasiPkgRead::Denied,
    }
}

fn wasi_entry_is_safe(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => !meta.file_type().is_symlink(),
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::Unsupported
            ) =>
        {
            true
        }
        Err(_) => false,
    }
}

fn wasi_package_target_within_root(
    root: &Path,
    pkg_dir: &Path,
    target: &str,
    depth: usize,
    seen_pkgs: &mut SeenPkgs,
) -> bool {
    let Some(static_part) = static_target_part(target) else {
        return false;
    };
    if static_part.is_empty() {
        return true;
    }
    let Some(resolved) = resolve_lexical_within(root, pkg_dir, &static_part) else {
        return false;
    };
    if resolved != pkg_dir {
        if depth >= MAX_PACKAGE_DEPTH {
            return false;
        }
        let Ok(rel) = resolved.strip_prefix(root) else {
            return false;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if !no_symlink_component_inner(root, &rel_str, depth + 1, seen_pkgs) {
            return false;
        }
    }
    true
}

fn validate_wasi_dir_package_json(
    root: &Path,
    dir: &Path,
    depth: usize,
    seen_pkgs: &mut SeenPkgs,
) -> bool {
    let pkg_path = dir.join("package.json");
    let raw = match read_wasi_package_json(&pkg_path, true) {
        WasiPkgRead::Missing => return true,
        WasiPkgRead::Denied => return false,
        WasiPkgRead::Bytes(raw) => raw,
    };
    let key = (dir.to_path_buf(), pkg_path, "*entry*".to_string());
    if !seen_pkgs.insert(key) {
        return true;
    }
    let Ok(json) = serde_json::from_slice::<serde_json::Value>(&raw) else {
        return false;
    };
    let Some(obj) = json.as_object() else {
        return false;
    };
    let mut targets = Vec::new();
    for field in ["main", "module", "exports", "imports"] {
        if let Some(value) = obj.get(field) {
            collect_json_strings(value, &mut targets);
        }
    }
    if let Some(serde_json::Value::String(browser_entry)) = obj.get("browser") {
        targets.push(browser_entry.as_str());
    }
    for target in targets {
        if !wasi_package_target_within_root(root, dir, target, depth, seen_pkgs) {
            return false;
        }
    }
    true
}

fn validate_wasi_nearest_browser_from(
    root: &Path,
    start: &Path,
    candidates: &std::collections::HashSet<std::path::PathBuf>,
    depth: usize,
    seen_pkgs: &mut SeenPkgs,
) -> bool {
    let mut dir = Some(start);
    while let Some(anc) = dir {
        let pkg_path = anc.join("package.json");
        let raw = match read_wasi_package_json(&pkg_path, anc.starts_with(root)) {
            WasiPkgRead::Missing => {
                dir = anc.parent();
                continue;
            }
            WasiPkgRead::Denied => return false,
            WasiPkgRead::Bytes(raw) => raw,
        };
        let Ok(json) = serde_json::from_slice::<serde_json::Value>(&raw) else {
            return false;
        };
        let Some(obj) = json.as_object() else {
            return false;
        };
        if let Some(serde_json::Value::Object(browser_map)) = obj.get("browser") {
            for (k, v) in browser_map {
                let Some(target) = v.as_str() else {
                    continue;
                };
                if !browser_key_matches(anc, None, k, candidates) {
                    continue;
                }
                let seen_key = (anc.to_path_buf(), pkg_path.clone(), format!("browser:{k}"));
                if !seen_pkgs.insert(seen_key) {
                    continue;
                }
                if !wasi_package_target_within_root(root, anc, target, depth, seen_pkgs) {
                    return false;
                }
            }
        }
        break;
    }
    true
}

fn validate_wasi_nearest_browser(
    root: &Path,
    cur: &Path,
    depth: usize,
    seen_pkgs: &mut SeenPkgs,
) -> bool {
    if let Some(parent) = cur.parent() {
        let file_candidates = file_candidate_paths_for(cur);
        if !validate_wasi_nearest_browser_from(root, parent, &file_candidates, depth, seen_pkgs) {
            return false;
        }
    }
    if cur.is_dir() {
        let dir_candidates = dir_candidate_paths_for(cur);
        if !validate_wasi_nearest_browser_from(root, cur, &dir_candidates, depth, seen_pkgs) {
            return false;
        }
    }
    true
}

fn no_symlink_component_inner(
    root: &Path,
    rel: &str,
    depth: usize,
    seen_pkgs: &mut SeenPkgs,
) -> bool {
    if rel.contains('\0') {
        return false;
    }
    let mut full_target = root.to_path_buf();
    for part in rel.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return false;
        }
        full_target.push(part);
    }

    let mut cur = root.to_path_buf();
    let mut reached_end = true;
    for part in rel.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        cur.push(part);
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) if meta.file_type().is_symlink() => return false,
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                reached_end = false;
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::Unsupported => {}
            Err(_) => return false,
        }
    }
    if !validate_wasi_nearest_browser(root, &full_target, depth, seen_pkgs) {
        return false;
    }
    if reached_end || cur == full_target {
        for cand in extension_candidates(&cur) {
            if !wasi_entry_is_safe(&cand) {
                return false;
            }
        }
        if cur.is_dir() {
            for ext in SCRIPT_EXTS {
                if !wasi_entry_is_safe(&cur.join(format!("index.{ext}"))) {
                    return false;
                }
            }
            if !validate_wasi_dir_package_json(root, &cur, depth, seen_pkgs) {
                return false;
            }
        }
    }
    true
}

fn no_symlink_component(root: &Path, rel: &str) -> bool {
    let mut seen_pkgs = SeenPkgs::new();
    no_symlink_component_inner(root, rel, 0, &mut seen_pkgs)
}

fn is_within_canon_root(
    canon_root: &Path,
    lexical_root: &Path,
    rel: &str,
    depth: usize,
    seen_pkgs: &mut SeenPkgs,
) -> bool {
    let mut full_target = lexical_root.to_path_buf();
    for part in rel.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return false;
        }
        full_target.push(part);
    }

    let mut cur = lexical_root.to_path_buf();
    let mut reached_end = true;
    for part in rel.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        cur.push(part);
        match check_entry_within(canon_root, &cur) {
            EntryCheck::Inside => {}
            EntryCheck::Outside => return false,
            EntryCheck::Missing => {
                reached_end = false;
                break;
            }
        }
    }

    if !enclosing_browser_within_root(canon_root, lexical_root, &full_target, depth, seen_pkgs) {
        return false;
    }

    if !reached_end && cur != full_target {
        return true;
    }

    // Always validate sibling extension candidates even when `cur` is also a
    // directory: Rolldown's Node-style resolver tries file extensions before
    // directory resolution.
    for cand in extension_candidates(&cur) {
        if matches!(check_entry_within(canon_root, &cand), EntryCheck::Outside) {
            return false;
        }
    }

    if cur.is_dir() {
        for ext in SCRIPT_EXTS {
            if matches!(
                check_entry_within(canon_root, &cur.join(format!("index.{ext}"))),
                EntryCheck::Outside
            ) {
                return false;
            }
        }
        if !validate_dir_package_json(canon_root, lexical_root, &cur, depth, seen_pkgs) {
            return false;
        }
    }

    true
}

fn normalize_relative_input(rel: &str) -> Option<String> {
    if rel.is_empty() {
        return None;
    }
    let normalized = rel.replace('\\', "/");
    if normalized.starts_with('/') || normalized.contains(['?', '#', '\0']) {
        return None;
    }
    if normalized.as_bytes().get(1) == Some(&b':') && normalized.as_bytes()[0].is_ascii_alphabetic()
    {
        return None;
    }
    let mut parts = Vec::new();
    for part in normalized.split('/') {
        match part {
            "" | "." => continue,
            ".." => return None,
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("/"))
}

/// Checks that `rel` resolves inside `root` after normalizing separators and
/// rejecting empty, absolute, drive-prefixed, query/fragment, NUL, or `..`
/// paths, and after following symlinks, including directory prefixes, dangling
/// symlinks, bundler sibling/extension candidates, directory index files,
/// nearest enclosing `package.json` `browser` aliases (including above `root`
/// when the scene has no `package.json`), and `package.json` entry targets
/// (checked against both the uncanonicalized lexical directory and canonical
/// directory).
pub fn is_within_root(root: &Path, rel: &str) -> bool {
    let Some(normalized) = normalize_relative_input(rel) else {
        return false;
    };
    let canon_root = match std::fs::canonicalize(root) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::Unsupported => {
            return no_symlink_component(root, &normalized);
        }
        Err(_) => return false,
    };
    let mut seen_pkgs = SeenPkgs::new();
    is_within_canon_root(&canon_root, root, &normalized, 0, &mut seen_pkgs)
}

fn strip_final_component_query_fragment(raw_id: &str) -> &str {
    let sep_end = raw_id.rfind(['/', '\\']).map_or(0, |i| i + 1);
    match raw_id[sep_end..].find(['?', '#']) {
        Some(offset) if offset > 0 => &raw_id[..sep_end + offset],
        _ => raw_id,
    }
}

fn normalize_lexical_path(path: &Path) -> Option<std::path::PathBuf> {
    if path.as_os_str().is_empty() {
        return None;
    }
    let mut out = std::path::PathBuf::new();
    let mut depth = 0usize;
    for comp in path.components() {
        match comp {
            std::path::Component::Prefix(p) => out.push(p.as_os_str()),
            std::path::Component::RootDir => out.push(comp.as_os_str()),
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if depth == 0 || !out.pop() {
                    return None;
                }
                depth -= 1;
            }
            std::path::Component::Normal(part) => {
                out.push(part);
                depth += 1;
            }
        }
    }
    if out.as_os_str().is_empty() {
        return None;
    }
    Some(out)
}

#[derive(Debug)]
enum RootBound {
    Canonical(std::path::PathBuf),
    LexicalOnly(std::path::PathBuf),
    Invalid,
}

/// Shared boundary checker used by both `dcl-scene-cli` and `dcl-scene-build`'s
/// Rolldown resolve hooks to verify that imports from the generated
/// `.dcl-one/entrypoint.ts` resolve inside the scene root.
#[derive(Debug)]
pub struct EntryBoundary {
    entrypoint: std::path::PathBuf,
    norm_entrypoint: Option<std::path::PathBuf>,
    canon_entrypoint: Option<std::path::PathBuf>,
    scene_entry_specifier: Option<String>,
    root_bound: RootBound,
}

impl EntryBoundary {
    pub fn new(entrypoint: std::path::PathBuf, scene_root: std::path::PathBuf) -> Self {
        let root_bound = match std::fs::canonicalize(&scene_root) {
            Ok(canon) => RootBound::Canonical(canon),
            Err(e) if e.kind() == std::io::ErrorKind::Unsupported => {
                match normalize_lexical_path(&scene_root) {
                    Some(norm) => RootBound::LexicalOnly(norm),
                    None => RootBound::Invalid,
                }
            }
            Err(_) => RootBound::Invalid,
        };
        let norm_entrypoint = normalize_lexical_path(&entrypoint);
        let canon_entrypoint = std::fs::canonicalize(&entrypoint).ok();
        let scene_entry_specifier = parse_scene_entry_specifier(&entrypoint);
        Self {
            entrypoint,
            norm_entrypoint,
            canon_entrypoint,
            scene_entry_specifier,
            root_bound,
        }
    }

    #[cfg(test)]
    fn new_lexical_only(entrypoint: std::path::PathBuf, scene_root: std::path::PathBuf) -> Self {
        let root_bound = match normalize_lexical_path(&scene_root) {
            Some(norm) => RootBound::LexicalOnly(norm),
            None => RootBound::Invalid,
        };
        let norm_entrypoint = normalize_lexical_path(&entrypoint);
        let scene_entry_specifier = parse_scene_entry_specifier(&entrypoint);
        Self {
            entrypoint,
            norm_entrypoint,
            canon_entrypoint: None,
            scene_entry_specifier,
            root_bound,
        }
    }

    pub fn should_check(&self, importer: Option<&str>, specifier: &str) -> bool {
        if !self.is_generated_entrypoint(importer) {
            return false;
        }
        // The entrypoint's own files are the only relative imports it writes.
        !(specifier.starts_with("@dcl/")
            || specifier.starts_with("~sdk/")
            || specifier.starts_with("~system/")
            || matches!(specifier, "./sdk-boot.js" | "./all-composites.js"))
    }

    pub fn verify_resolved(&self, specifier: &str, raw_id: &str) -> anyhow::Result<()> {
        // Virtual modules (such as Rolldown's empty stub for `"browser": false`)
        // do not read a host file outside the scene.
        if raw_id.starts_with('\0') {
            return Ok(());
        }
        let kind = if self.scene_entry_specifier.as_deref() == Some(specifier) {
            "scene entry"
        } else {
            "script import"
        };
        if raw_id.contains('\0') {
            return Err(anyhow::anyhow!(
                "{kind} {:?} resolved outside the scene directory ({raw_id})",
                specifier
            ));
        }
        let stripped = strip_final_component_query_fragment(raw_id);
        match &self.root_bound {
            RootBound::Canonical(canon_root) => {
                // Canonicalize the full id first so filenames containing `#` work;
                // only strip a `?query` / `#fragment` suffix on the final path
                // component if that fails.
                let resolved_canon = std::fs::canonicalize(raw_id)
                    .or_else(|e| {
                        if stripped != raw_id {
                            std::fs::canonicalize(stripped)
                        } else {
                            Err(e)
                        }
                    })
                    .map_err(|e| {
                        anyhow::anyhow!(
                            "{kind} {:?} resolved to {:?}, which cannot be verified inside {}: {e}",
                            specifier,
                            raw_id,
                            canon_root.display()
                        )
                    })?;
                if !resolved_canon.starts_with(canon_root) {
                    return Err(anyhow::anyhow!(
                        "{kind} {:?} resolved outside the scene directory ({})",
                        specifier,
                        resolved_canon.display()
                    ));
                }
            }
            RootBound::LexicalOnly(scene_root) => {
                let target_norm = if stripped != raw_id {
                    match normalize_lexical_path(Path::new(raw_id)) {
                        Some(norm_raw) => match std::fs::symlink_metadata(&norm_raw) {
                            Ok(_) => norm_raw,
                            Err(e)
                                if matches!(
                                    e.kind(),
                                    std::io::ErrorKind::NotFound
                                        | std::io::ErrorKind::Unsupported
                                ) =>
                            {
                                normalize_lexical_path(Path::new(stripped)).ok_or_else(|| {
                                    anyhow::anyhow!(
                                        "{kind} {:?} resolved outside the scene directory ({raw_id})",
                                        specifier
                                    )
                                })?
                            }
                            Err(_) => {
                                return Err(anyhow::anyhow!(
                                    "{kind} {:?} resolved outside the scene directory ({raw_id})",
                                    specifier
                                ));
                            }
                        },
                        None => {
                            return Err(anyhow::anyhow!(
                                "{kind} {:?} resolved outside the scene directory ({raw_id})",
                                specifier
                            ));
                        }
                    }
                } else {
                    normalize_lexical_path(Path::new(raw_id)).ok_or_else(|| {
                        anyhow::anyhow!(
                            "{kind} {:?} resolved outside the scene directory ({raw_id})",
                            specifier
                        )
                    })?
                };
                let Ok(rel) = target_norm.strip_prefix(scene_root) else {
                    return Err(anyhow::anyhow!(
                        "{kind} {:?} resolved outside the scene directory ({raw_id})",
                        specifier
                    ));
                };
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                if !no_symlink_component(scene_root, &rel_str) {
                    return Err(anyhow::anyhow!(
                        "{kind} {:?} resolved outside the scene directory ({raw_id})",
                        specifier
                    ));
                }
            }
            RootBound::Invalid => {
                return Err(anyhow::anyhow!(
                    "{kind} {:?} refused: scene root could not be canonicalized",
                    specifier
                ));
            }
        }
        Ok(())
    }

    fn is_generated_entrypoint(&self, importer: Option<&str>) -> bool {
        let Some(importer) = importer else {
            return false;
        };
        let path = Path::new(importer);
        if path == self.entrypoint {
            return true;
        }
        if let (Some(norm_ep), Some(norm_imp)) =
            (&self.norm_entrypoint, normalize_lexical_path(path))
            && norm_imp == *norm_ep
        {
            return true;
        }
        self.canon_entrypoint
            .as_ref()
            .is_some_and(|c| std::fs::canonicalize(path).ok().as_ref() == Some(c))
    }
}

fn parse_scene_entry_specifier(entrypoint: &Path) -> Option<String> {
    let text = std::fs::read_to_string(entrypoint).ok()?;
    for line in text.lines() {
        let trimmed = line.trim();
        let rest = trimmed
            .strip_prefix("import * as entrypoint from ")
            .or_else(|| trimmed.split_once("export * from ").map(|(_, r)| r));
        if let Some(rest) = rest {
            return serde_json::from_str::<String>(rest.trim().trim_end_matches(';')).ok();
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::{EntryBoundary, is_within_root, no_symlink_component};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn test_temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "dcl-containment-{label}-{}-{id}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn entry_boundary_classifies_scene_entry_vs_script_import() {
        let dir = test_temp_dir("classify");
        let outside = dir.join("outside.ts");
        let scene = dir.join("scene");
        std::fs::create_dir_all(scene.join(".dcl-one")).unwrap();
        std::fs::create_dir_all(scene.join("src")).unwrap();
        std::fs::write(&outside, "export const secret = 1;\n").unwrap();
        let entry_spec = scene
            .join("src/index.ts")
            .to_string_lossy()
            .replace('\\', "/");
        let ep = scene.join(".dcl-one/entrypoint.ts");
        std::fs::write(
            &ep,
            format!(
                "import * as entrypoint from {}\nimport * as script_0 from \"other.ts\"\n",
                serde_json::Value::from(entry_spec.clone())
            ),
        )
        .unwrap();

        let boundary = EntryBoundary::new(ep.clone(), scene.clone());
        assert!(boundary.should_check(Some(ep.to_str().unwrap()), &entry_spec));
        assert!(!boundary.should_check(Some(ep.to_str().unwrap()), "@dcl/sdk"));
        for generated in ["./sdk-boot.js", "./all-composites.js"] {
            assert!(!boundary.should_check(Some(ep.to_str().unwrap()), generated));
        }
        assert!(boundary.should_check(Some(ep.to_str().unwrap()), "./Scripts/Other.ts"));
        let entry_err = boundary
            .verify_resolved(&entry_spec, outside.to_str().unwrap())
            .unwrap_err()
            .to_string();
        assert!(entry_err.contains("scene entry"), "{entry_err}");
        assert!(
            entry_err.contains("resolved outside the scene directory"),
            "{entry_err}"
        );

        let script_err = boundary
            .verify_resolved("other.ts", outside.to_str().unwrap())
            .unwrap_err()
            .to_string();
        assert!(script_err.contains("script import"), "{script_err}");
        assert!(
            script_err.contains("resolved outside the scene directory"),
            "{script_err}"
        );

        std::fs::write(scene.join("src/inside.ts"), "export const ok = 1;\n").unwrap();
        assert!(is_within_root(&scene, "src/inside.ts"));
        assert!(!is_within_root(&scene, "../outside.ts"));

        let custom_ep = scene.join(".dcl-one/custom-entry.ts");
        std::fs::write(
            &custom_ep,
            format!(
                ";\"use strict\";export * from {}\n",
                serde_json::Value::from(entry_spec.clone())
            ),
        )
        .unwrap();
        let custom_boundary = EntryBoundary::new(custom_ep.clone(), scene.clone());
        let custom_err = custom_boundary
            .verify_resolved(&entry_spec, outside.to_str().unwrap())
            .unwrap_err()
            .to_string();
        assert!(custom_err.contains("scene entry"), "{custom_err}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn verify_resolved_strips_query_and_fragment_only_in_final_component() {
        let dir = test_temp_dir("hash-strip");
        let outside = dir.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.ts"), "export const secret = 1;\n").unwrap();

        // 1. Directory containing `#` in the scene root path with `?v=1` / `#frag` suffix.
        let hash_scene = dir.join("#1-hash-scene");
        std::fs::create_dir_all(hash_scene.join(".dcl-one")).unwrap();
        std::fs::create_dir_all(hash_scene.join("src")).unwrap();
        std::fs::create_dir_all(hash_scene.join("sub")).unwrap();
        let in_scene = hash_scene.join("src/a.ts");
        std::fs::write(&in_scene, "export const ok = 1;\n").unwrap();
        let ep = hash_scene.join(".dcl-one/entrypoint.ts");
        std::fs::write(&ep, "").unwrap();

        let boundary = EntryBoundary::new(ep.clone(), hash_scene.clone());
        let query_id = format!("{}?v=1", in_scene.display());
        let frag_id = format!("{}#frag", in_scene.display());
        assert!(boundary.verify_resolved("src/a.ts", &query_id).is_ok());
        assert!(boundary.verify_resolved("src/a.ts", &frag_id).is_ok());

        // 2. Bypass attempt: `/scene/sub#escape/secret.ts?v=1` must NOT truncate
        //    at the `#` in `sub#escape` to `/scene/sub` (which exists inside scene).
        let nonexistent_bypass =
            format!("{}?v=1", hash_scene.join("sub#escape/secret.ts").display());
        assert!(
            boundary
                .verify_resolved("bypass", &nonexistent_bypass)
                .is_err()
        );

        // Leading `#` / `?` in the final component must not truncate to parent dir.
        let leading_hash = hash_scene.join("src/#nonexistent").display().to_string();
        assert!(boundary.verify_resolved("lead", &leading_hash).is_err());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, hash_scene.join("sub#escape")).unwrap();
            let symlink_bypass =
                format!("{}?v=1", hash_scene.join("sub#escape/secret.ts").display());
            assert!(
                boundary
                    .verify_resolved("bypass-link", &symlink_bypass)
                    .is_err()
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn entry_boundary_lexical_only_normalizes_and_rejects_escapes_and_symlinks() {
        let dir = test_temp_dir("lexical-only");
        let outside = dir.join("outside.ts");
        let scene = dir.join("#1-hash-scene");
        std::fs::create_dir_all(scene.join(".dcl-one")).unwrap();
        std::fs::create_dir_all(scene.join("src")).unwrap();
        std::fs::write(&outside, "export const secret = 1;\n").unwrap();
        let inside = scene.join("src/a.ts");
        std::fs::write(&inside, "export const ok = 1;\n").unwrap();
        let ep = scene.join(".dcl-one/entrypoint.ts");
        std::fs::write(&ep, "").unwrap();

        let boundary = EntryBoundary::new_lexical_only(
            scene.join("./.dcl-one/entrypoint.ts"),
            scene.join("."),
        );

        // Non-normalized importer path matches normalized entrypoint.
        let alt_ep = scene.join("src/../.dcl-one/entrypoint.ts");
        assert!(boundary.should_check(Some(alt_ep.to_str().unwrap()), "./Scripts/a.ts"));

        // Normalized in-root path and `?v=1` suffix succeed.
        let norm_inside = format!("{}?v=1", scene.join("src/../src/a.ts").display());
        assert!(boundary.verify_resolved("a.ts", &norm_inside).is_ok());

        // `..` escape above scene root is rejected.
        let dotdot_escape = scene.join("src/../../outside.ts");
        assert!(
            boundary
                .verify_resolved("escape", dotdot_escape.to_str().unwrap())
                .is_err()
        );
        let frag_dotdot = format!("{}#frag", scene.join("..").display());
        assert!(boundary.verify_resolved("escape", &frag_dotdot).is_err());

        // NUL byte inside resolved id is rejected, while leading `\0` virtual id is allowed.
        assert!(
            boundary
                .verify_resolved("virtual", "\0virtual:empty")
                .is_ok()
        );
        let interior_nul = format!("{}\0evil", inside.display());
        assert!(boundary.verify_resolved("nul", &interior_nul).is_err());

        #[cfg(unix)]
        {
            let link = scene.join("src/link.ts");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert!(
                boundary
                    .verify_resolved("link", link.to_str().unwrap())
                    .is_err()
            );
            let link_query = format!("{}?v=1", link.display());
            assert!(boundary.verify_resolved("link-q", &link_query).is_err());

            let dir_link = scene.join("sub#escape");
            std::os::unix::fs::symlink(&dir, &dir_link).unwrap();
            let dir_link_query = format!("{}?v=1", dir_link.join("outside.ts").display());
            assert!(
                boundary
                    .verify_resolved("dir-link", &dir_link_query)
                    .is_err()
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn no_symlink_component_recurses_through_package_json_targets_and_guards_cycles() {
        let dir = test_temp_dir("wasi-recurse");
        let outside = dir.join("outside.js");
        std::fs::write(&outside, "export const secret = 1;\n").unwrap();
        let scene = dir.join("scene");
        std::fs::create_dir_all(scene.join("src")).unwrap();
        std::fs::write(scene.join("src/good.ts"), "export const ok = 1;\n").unwrap();

        assert!(no_symlink_component(&scene, "src/good.ts"));
        assert!(!no_symlink_component(&scene, "missing/../../outside.js"));

        // Nested package.json: `pkg -> sub -> ../../../outside.js` must be rejected recursively.
        std::fs::create_dir_all(scene.join("pkg/sub")).unwrap();
        std::fs::write(scene.join("pkg/package.json"), r#"{"main":"./sub"}"#).unwrap();
        std::fs::write(
            scene.join("pkg/sub/package.json"),
            r#"{"main":"../../../outside.js"}"#,
        )
        .unwrap();
        assert!(!no_symlink_component(&scene, "pkg"));

        // Cyclic package.json inside root (`cyc-a <-> cyc-b`) terminates and passes.
        std::fs::create_dir_all(scene.join("cyc-a")).unwrap();
        std::fs::create_dir_all(scene.join("cyc-b")).unwrap();
        std::fs::write(scene.join("cyc-a/package.json"), r#"{"main":"../cyc-b"}"#).unwrap();
        std::fs::write(scene.join("cyc-b/package.json"), r#"{"main":"../cyc-a"}"#).unwrap();
        assert!(no_symlink_component(&scene, "cyc-a"));

        // Missing-directory browser alias escaping root is rejected by WASI path too.
        std::fs::write(
            scene.join("package.json"),
            r#"{"browser":{"./missing/sub/secret.ts":"../outside.js","./src/alias-pkg.ts":"./pkg"}}"#,
        )
        .unwrap();
        assert!(!no_symlink_component(&scene, "missing/sub/secret.ts"));
        assert!(no_symlink_component(&scene, "missing/sub/other.ts"));
        // Browser alias pointing into an escaping nested package is rejected recursively.
        assert!(!no_symlink_component(&scene, "src/alias-pkg.ts"));

        #[cfg(unix)]
        {
            // Direct symlink and package.json `main` pointing at a symlink are rejected.
            std::fs::create_dir_all(scene.join("pkg-link")).unwrap();
            std::fs::write(
                scene.join("pkg-link/package.json"),
                r#"{"main":"./entry.js"}"#,
            )
            .unwrap();
            std::os::unix::fs::symlink(&outside, scene.join("pkg-link/entry.js")).unwrap();
            assert!(!no_symlink_component(&scene, "pkg-link"));

            // Browser alias pointing at an in-root symlink is rejected recursively.
            std::os::unix::fs::symlink(&outside, scene.join("src/sym.js")).unwrap();
            std::fs::write(
                scene.join("package.json"),
                r#"{"browser":{"./src/good.ts":"./src/sym.js"}}"#,
            )
            .unwrap();
            assert!(!no_symlink_component(&scene, "src/good.ts"));
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn is_within_root_validates_inputs_and_missing_dir_browser_aliases() {
        let dir = test_temp_dir("input-validation");
        let outside = dir.join("outside.ts");
        std::fs::write(&outside, "export const secret = 1;\n").unwrap();
        let scene = dir.join("scene");
        std::fs::create_dir_all(scene.join("src")).unwrap();
        std::fs::write(scene.join("src/inside.ts"), "export const ok = 1;\n").unwrap();

        // Up-front lexical rejections.
        for bad in [
            "",
            ".",
            "./.",
            "../outside.ts",
            "missing/../../outside.ts",
            r"missing\..\..\outside.ts",
            "/etc/passwd",
            r"\etc\passwd",
            r"\\server\share\file.ts",
            r"C:\foo",
            "c:foo",
            "src/inside.ts?v=1",
            "src/inside.ts#frag",
            "src/in\0side.ts",
        ] {
            assert!(
                !is_within_root(&scene, bad),
                "expected is_within_root to reject {bad:?}"
            );
        }

        // Backslash separator normalization for valid relative paths.
        assert!(is_within_root(&scene, r"src\inside.ts"));
        assert!(is_within_root(&scene, "./src/inside.ts"));

        // Browser alias under a missing directory in scene package.json.
        std::fs::write(
            scene.join("package.json"),
            r#"{"browser":{"./missing/sub/secret.ts":"../outside.ts"}}"#,
        )
        .unwrap();
        assert!(!is_within_root(&scene, "missing/sub/secret.ts"));
        assert!(is_within_root(&scene, "missing/sub/benign.ts"));

        // Browser alias under a missing directory in an ancestor package.json above scene root.
        std::fs::remove_file(scene.join("package.json")).unwrap();
        std::fs::write(
            dir.join("package.json"),
            r#"{"browser":{"./scene/missing/sub/secret.ts":"./outside.ts"}}"#,
        )
        .unwrap();
        assert!(!is_within_root(&scene, "missing/sub/secret.ts"));
        assert!(is_within_root(&scene, "missing/sub/benign.ts"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
