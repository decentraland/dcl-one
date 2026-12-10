use crate::esbuild::EsbuildOptions;
use crate::ux::{self, TrySteps, UserError};
use crate::workspace::Workspace;
use crate::{entrypoint, esbuild, prebuilt, scene::Project, split};
use anyhow::{Context, Result};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Instant;

#[derive(Clone)]
pub struct BuildOptions {
    /// Ignore package.json scripts.build and use the SDK pipeline.
    pub built_in: bool,
    pub dir: PathBuf,
    pub production: bool,
    pub ignore_composite: bool,
    pub custom_entry_point: bool,
    pub skip_type_check: bool,
    /// Built-in pipeline only: `None` builds in place; a deploy builds
    /// into [`RELEASE_OUT`] so the two profiles never clobber one file and a
    /// publish never rewrites the tree it just fingerprinted.
    pub out_root: Option<PathBuf>,
    /// No progress narration (a page-driven publish tells its own story);
    /// errors and warnings still print.
    pub quiet: bool,
    /// `--no-tsconfig-edit`: the scene's own tsconfig.json is never written
    /// nor spoken of ([`crate::tsconfig::prepare_and_say`]); the type check
    /// and the bundler get its settings as TypeScript 7 takes them all the
    /// same.
    pub no_tsconfig_edit: bool,
}

/// What a build is for, beside its [`BuildOptions`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum BuildMode {
    #[default]
    Plain,
    /// The type check also writes `.d.ts` files (`--emitDeclaration`).
    EmitDeclaration,
    /// A `start` build or a watcher's: `scripts.build`'s `--production` is
    /// not applied (upstream's `start` never reads the script), only its
    /// `--ignoreComposite` and `--customEntryPoint`.
    Preview,
}

/// The built-in release profile's artifact root, relative to the scene: where a deploy's
/// production bundle lands. Stale only when `--skip-build` skips the rebuild.
pub const RELEASE_OUT: &str = ".dcl-one/release";

pub fn plural(n: u64) -> &'static str {
    match n {
        1 => "",
        _ => "s",
    }
}

pub fn saved(what: &str, root: &Path, out: &Path, started: Instant) -> String {
    format!(
        "{what} saved {} ({})",
        ux::rel_to(root, out),
        ux::fmt_elapsed_tinted(started.elapsed(), "")
    )
}

pub struct Built {
    pub project: Project,
    pub outfile: PathBuf,
}

pub fn member_options(opts: &BuildOptions, project: &Project) -> BuildOptions {
    BuildOptions {
        dir: project.root.clone(),
        built_in: opts.built_in,
        production: opts.production,
        ignore_composite: opts.ignore_composite,
        custom_entry_point: opts.custom_entry_point,
        skip_type_check: opts.skip_type_check,
        out_root: opts
            .out_root
            .as_ref()
            .map(|_| project.root.join(RELEASE_OUT)),
        quiet: opts.quiet,
        no_tsconfig_edit: opts.no_tsconfig_edit,
    }
}

pub async fn build_workspace(ws: &Workspace, opts: &BuildOptions, mode: BuildMode) -> Result<()> {
    for (i, project) in ws.projects.iter().enumerate() {
        if let Some(header) = ws.member_header(i) {
            ux::note(header);
        }
        build_as(&member_options(opts, project), mode).await?;
    }
    Ok(())
}

/// What a build needs once the entrypoint is generated: computed once per
/// build, or once per watch session.
pub struct Staged {
    pub generated: entrypoint::Generated,
    pub prebuilt: Option<prebuilt::Prebuilt>,
    pub sdk_opts: EsbuildOptions,
    pub scene_opts: EsbuildOptions,
    pub loader: split::Loader,
}

/// Generate the entrypoint and the runtime-chunk entry under `.dcl-one/`, and
/// resolve where every artifact lands under `art_root`.
pub fn stage(project: &Project, opts: &BuildOptions, art_root: &Path) -> Result<Staged> {
    crate::init::restore_missing_node_modules(&project.root)?;
    let main = project.main_output()?;
    project.tsconfig()?;
    // Before the bundler and the type check read it: the bundler resolves
    // with the configuration the type check gets.
    let tsconfig = crate::tsconfig::prepare_and_say(&project.root, !opts.no_tsconfig_edit).config;
    let paths = split::ChunkPaths::of(&main);
    let generated = entrypoint::generate(project, opts.ignore_composite, opts.custom_entry_point)?;
    split::write_generated(project, &generated.dir, generated.has_scripts)?;
    split::write_marker(&generated.dir)?;
    let sdk_opts = sdk_chunk_options(
        project,
        &generated.dir,
        art_root.join(&paths.sdk),
        &tsconfig,
        opts.production,
    )?;
    let scene_opts = EsbuildOptions {
        production: opts.production,
        entrypoint: generated.entrypoint.clone(),
        outfile: art_root.join(&paths.scene),
        tsconfig,
        aliases: vec![],
        externals: split::scene_externals(project),
        unchecked: opts.skip_type_check,
    };
    let loader = split::Loader {
        outfile: art_root.join(&main),
        paths,
        smart_installed: false,
        max_composite_entity: generated.max_composite_entity,
        mp: entrypoint::authoritative_multiplayer(project),
        compact: opts.production,
    };
    Ok(Staged {
        generated,
        prebuilt: prebuilt::locate(project),
        sdk_opts,
        scene_opts,
        loader,
    })
}

/// The SDK chunk (installed prebuilt, or bundled from source), the scene chunk,
/// then the optional smart-item chunk: true when the loader should name it.
/// Callers write the updated loader stub before removing any stale smart chunk
/// so no reader ever fetches a loader pointing at a deleted file.
pub async fn emit_chunks(
    project: &Project,
    staged: &Staged,
    art_root: &Path,
    steps: &mut ux::Steps,
) -> Result<bool> {
    let paths = &staged.loader.paths;
    let verified = match &staged.prebuilt {
        Some(chunks) => {
            let need = PrebuiltVerify {
                core: true,
                smart: staged.generated.editor_scene || staged.generated.has_scripts,
                archive: staged.generated.has_scripts,
            };
            let verified =
                prebuilt::verify_prebuilt_delta(project, chunks, PrebuiltVerify::default(), need)?;
            prebuilt::install(&chunks.core, &art_root.join(&paths.sdk))?;
            tracing::info!("prebuilt sdk chunk installed {}", paths.sdk);
            steps.done(format!("SDK chunk installed {} (prebuilt)", paths.sdk));
            verified
        }
        None => {
            let started = Instant::now();
            let opts = &staged.sdk_opts;
            let outcome = crate::sdk_cache::bundle(project, opts).await?;
            tracing::info!("sdk chunk {outcome:?} {}", opts.outfile.display());
            steps.done(match outcome {
                crate::sdk_cache::Outcome::Built => {
                    saved("SDK chunk", &project.root, &opts.outfile, started)
                }
                crate::sdk_cache::Outcome::Reused | crate::sdk_cache::Outcome::Restored => {
                    format!("SDK chunk reused {} (SDK unchanged)", paths.sdk)
                }
            });
            PrebuiltVerify::default()
        }
    };
    let started = Instant::now();
    let final_scene = art_root.join(&paths.scene);
    let staging = dcl_scene_authoring::StagedScene::new(&final_scene)?;
    let mut staged_scene_opts = staged.scene_opts.clone();
    staged_scene_opts.outfile = staging.path().to_path_buf();
    esbuild::bundle(project, &staged_scene_opts).await?;
    let smart = prepare_smart_chunk(
        project,
        staged.prebuilt.as_ref(),
        art_root,
        staging.path(),
        &paths.smart,
        prebuilt::SmartCheck {
            editor_scene: staged.generated.editor_scene,
            has_scripts: staged.generated.has_scripts,
            custom_entry: staged.generated.custom_entry,
        },
        verified,
    )?;
    staging.commit_with_sourcemap(&final_scene, !staged.scene_opts.production)?;
    tracing::info!("scene chunk saved {}", final_scene.display());
    steps.done(saved("Scene chunk", &project.root, &final_scene, started));
    Ok(smart)
}

pub async fn build(opts: &BuildOptions) -> Result<Built> {
    build_as(opts, BuildMode::Plain).await
}

pub async fn build_as(opts: &BuildOptions, mode: BuildMode) -> Result<Built> {
    let emit_declaration = mode == BuildMode::EmitDeclaration;
    let project = Project::load(&opts.dir)?;
    if let Some(script) = crate::build_script::selected(&project, opts)? {
        if emit_declaration {
            ux::note_absent(NO_DECLARATIONS_CUSTOM);
        }
        return crate::build_script::run(project, opts, &script).await;
    }
    let flags = crate::build_script::script_flags(&project.root);
    if !flags.ignored.is_empty() && !opts.quiet {
        ux::note(format!(
            "package.json scripts.build passes {} \u{2014} not supported by this build, ignored",
            flags.ignored.join(" ")
        ));
    }
    let opts = &flags.apply(opts, mode == BuildMode::Preview);
    let main = project.main_output()?;
    project.tsconfig()?;
    let art_root = opts
        .out_root
        .clone()
        .unwrap_or_else(|| project.root.clone());
    let outfile = art_root.join(&main);
    if let Some(parent) = outfile.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating {}", parent.display()))?;
    }
    let entity_names = if opts.ignore_composite {
        Default::default()
    } else {
        crate::entity_names::collect(&project.root)
    };
    let base_steps = if opts.skip_type_check { 4 } else { 5 };
    let mut steps = match opts.quiet {
        true => ux::Steps::silent(),
        false => ux::Steps::new(base_steps + usize::from(!entity_names.is_empty())),
    };

    let build_lock = acquire_build_lock(&project.root).await?;
    let mut staged = stage(&project, opts, &art_root)?;

    let entity_names_written = match opts.ignore_composite {
        true => Ok(None),
        false => crate::entity_names::write(&project.root, &entity_names),
    };

    struct AbortOnDrop<T>(Option<tokio::task::JoinHandle<T>>);
    impl<T> Drop for AbortOnDrop<T> {
        fn drop(&mut self) {
            if let Some(handle) = &self.0 {
                handle.abort();
            }
        }
    }

    let checking = match opts.skip_type_check {
        true => None,
        false => {
            let project = project.clone();
            Some(AbortOnDrop(Some(tokio::spawn(async move {
                let started = Instant::now();
                (
                    type_check_mode(&project, Reloaded::No, emit_declaration).await,
                    started.elapsed(),
                )
            }))))
        }
    };

    staged.loader.smart_installed = emit_chunks(&project, &staged, &art_root, &mut steps).await?;
    let stale_smart = (staged.prebuilt.is_some() && !staged.loader.smart_installed)
        .then(|| art_root.join(&staged.loader.paths.smart));
    dcl_scene_authoring::write_loader_then_cleanup(
        || staged.loader.write(),
        stale_smart.as_deref(),
    )?;
    let shown = ux::rel_to(&project.root, &outfile);
    steps.done(match staged.loader.smart_installed {
        true => format!("Loader stub saved {shown} (core + smart-item chunks)"),
        false => format!("Loader stub saved {shown}"),
    });

    match entity_names_written {
        Ok(Some(n)) => steps.done(format!(
            "{} regenerated ({n} name{})",
            dcl_scene_authoring::entity_names::OUTPUT_PATH,
            plural(n as u64)
        )),
        Ok(None) => {}
        Err(e) => ux::note(format!(
            "could not write {}: {e}",
            dcl_scene_authoring::entity_names::OUTPUT_PATH
        )),
    }

    let crdt_regen =
        crate::data_layer::regenerate_main_crdt(&project.root, opts.ignore_composite).await?;
    drop(build_lock);
    match crdt_regen {
        Some(crate::data_layer::CrdtRegen::Native(n)) => steps.done(format!(
            "main.crdt regenerated ({n} composite{})",
            plural(n)
        )),
        Some(crate::data_layer::CrdtRegen::NodeDataLayer) => {
            steps.done("main.crdt regenerated via the node data-layer")
        }
        None => steps.done("main.crdt skipped (no composite)"),
    }

    match checking {
        None => {
            if !opts.quiet {
                ux::note("type check skipped (--skip-type-check)");
            }
        }
        Some(mut guard) => {
            let progress = (!opts.quiet).then(|| ux::Slow::start("type checking"));
            let handle = guard.0.take();
            let Some(handle) = handle else {
                unreachable!("checking handle taken only once");
            };
            let (checked, took) = handle.await.map_err(|e| match e.try_into_panic() {
                Ok(panic) => std::panic::resume_unwind(panic),
                Err(e) => anyhow::anyhow!("type check task: {e}"),
            })?;
            if let Some(progress) = progress {
                progress.finish();
            }
            let checked = checked?;
            tracing::info!("type checking completed without errors");
            steps.done(check_line(checked, emit_declaration, took));
        }
    }

    Ok(Built { project, outfile })
}

const NO_DECLARATIONS_CUSTOM: &str = "--emitDeclaration writes no .d.ts files here: package.json scripts.build runs this build (--built-in uses the SDK pipeline, which writes them)";

/// Why `--emitDeclaration` writes nothing with these flags: the type check
/// writes the files, and neither a skipped check nor a watcher's does.
pub fn no_declarations(skip_type_check: bool, watch: bool) -> Option<&'static str> {
    match (skip_type_check, watch) {
        (true, _) => Some(
            "--emitDeclaration writes no .d.ts files with --skip-type-check: the type check writes them",
        ),
        (false, true) => Some(
            "--emitDeclaration writes no .d.ts files with --watch: run build --emitDeclaration once without it",
        ),
        (false, false) => None,
    }
}

fn check_line(checked: Checked, emit_declaration: bool, took: std::time::Duration) -> String {
    let what = match emit_declaration {
        true => "Type check passed, declarations emitted",
        false => "Type check passed",
    };
    match checked {
        Checked::Ran => format!("{what} ({})", ux::fmt_elapsed_tinted(took, "")),
        Checked::Unchanged => format!("{what} (unchanged since the last pass)"),
    }
}

/// `--single <glob>`: each matching `.ts`/`.tsx` under the project bundles to
/// a sibling `.js` after one type check of the whole project. The SDK stays a
/// `require`, as in the scene chunk, so a consuming scene bundles one SDK.
pub async fn build_single(
    opts: &BuildOptions,
    pattern: &str,
    emit_declaration: bool,
) -> Result<Vec<PathBuf>> {
    let project = Project::load(&opts.dir)?;
    project.tsconfig()?;
    let tsconfig = crate::tsconfig::prepare_and_say(&project.root, !opts.no_tsconfig_edit).config;
    let entries = single_entrypoints(&project.root, pattern)?;
    if entries.is_empty() {
        return Err(UserError::new(
            format!(
                "--single {pattern} matches no .ts or .tsx file under {}",
                project.root.display()
            ),
            TrySteps::one("quote the pattern so the shell leaves it alone: --single 'src/**/*.ts'")
                .and("patterns are relative to the project folder; .d.ts files never match"),
        )
        .into());
    }
    let mut steps = match opts.quiet {
        true => ux::Steps::silent(),
        false => ux::Steps::new(entries.len() + usize::from(!opts.skip_type_check)),
    };
    if !opts.skip_type_check {
        let started = Instant::now();
        let checked = type_check_mode(&project, Reloaded::No, emit_declaration).await?;
        steps.done(check_line(checked, emit_declaration, started.elapsed()));
    }
    let aliases = esbuild::resolve_aliases(&project)?;
    let externals = split::scene_externals(&project);
    let mut outfiles = Vec::with_capacity(entries.len());
    for (entrypoint, outfile) in single_outputs(&project.root, entries)? {
        let started = Instant::now();
        esbuild::bundle(
            &project,
            &EsbuildOptions {
                production: opts.production,
                entrypoint,
                outfile: outfile.clone(),
                tsconfig: tsconfig.clone(),
                aliases: aliases.clone(),
                externals: externals.clone(),
                unchecked: opts.skip_type_check,
            },
        )
        .await?;
        steps.done(saved("Bundle", &project.root, &outfile, started));
        outfiles.push(outfile);
    }
    Ok(outfiles)
}

/// Each source with the sibling `.js` it bundles to. Two sources that name
/// one output (`a.ts` and `a.tsx`) are refused before anything is written.
pub fn single_outputs(root: &Path, entries: Vec<PathBuf>) -> Result<Vec<(PathBuf, PathBuf)>> {
    let mut by_output = std::collections::HashMap::new();
    let mut pairs = Vec::with_capacity(entries.len());
    for entrypoint in entries {
        let outfile = entrypoint.with_extension("js");
        if let Some(other) = by_output.insert(outfile.clone(), entrypoint.clone()) {
            return Err(UserError::new(
                format!(
                    "{} and {} would both be written to {}",
                    ux::rel_to(root, &other),
                    ux::rel_to(root, &entrypoint),
                    ux::rel_to(root, &outfile)
                ),
                TrySteps::one("narrow the --single pattern to one of them, or rename one"),
            )
            .into());
        }
        pairs.push((entrypoint, outfile));
    }
    Ok(pairs)
}

/// The `.ts`/`.tsx` files under `root` (never `node_modules`, never `.d.ts`)
/// that `pattern` names, relative to `root`, sorted.
pub fn single_entrypoints(root: &Path, pattern: &str) -> Result<Vec<PathBuf>> {
    let invalid = |e: ignore::Error| {
        UserError::new(
            format!("--single {pattern} is not a valid glob ({e})"),
            TrySteps::one("example: --single 'src/**/*.ts'"),
        )
    };
    // The leading slash anchors the pattern at the project folder: without
    // it a pattern with no slash would match at any depth.
    let mut globs = ignore::overrides::OverrideBuilder::new(root);
    globs
        .add(&format!("/{}", pattern.trim_start_matches("./")))
        .map_err(invalid)?;
    let globs = globs.build().map_err(invalid)?;
    let mut found = Vec::new();
    for entry in ignore::WalkBuilder::new(root)
        .hidden(true)
        .filter_entry(|e| e.file_name() != "node_modules")
        .build()
        .flatten()
    {
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(root) else {
            continue;
        };
        let rel = rel.to_string_lossy().replace('\\', "/");
        let typescript = (rel.ends_with(".ts") || rel.ends_with(".tsx")) && !rel.ends_with(".d.ts");
        if typescript && globs.matched(entry.path(), false).is_whitelist() {
            found.push(entry.into_path());
        }
    }
    found.sort();
    Ok(found)
}

/// The source-path SDK chunk: one rolldown pass over everything installed. Only
/// reached when the scene has no prebuilt chunk.
pub fn sdk_chunk_options(
    project: &Project,
    generated_dir: &Path,
    outfile: PathBuf,
    tsconfig: &Path,
    production: bool,
) -> Result<EsbuildOptions> {
    let mut aliases = esbuild::resolve_aliases(project)?;
    aliases.push((
        "~sdk/all-composites".to_string(),
        generated_dir.join("composite-slot.js"),
    ));
    aliases.push((
        "~sdk/script-utils".to_string(),
        generated_dir.join("script-utils.js"),
    ));
    Ok(EsbuildOptions {
        production,
        entrypoint: generated_dir.join("sdk-runtime-entry.js"),
        outfile,
        tsconfig: tsconfig.to_path_buf(),
        aliases,
        externals: vec![],
        unchecked: false,
    })
}

/// Acquires the scene build lock off the tokio worker pool so contended builds
/// never stall async tasks.
pub(crate) async fn acquire_build_lock(root: &Path) -> Result<dcl_scene_authoring::BuildLock> {
    let root = root.to_path_buf();
    tokio::task::spawn_blocking(move || {
        dcl_scene_authoring::BuildLock::acquire_with_wait_notice(&root, || {
            ux::note_stderr("waiting for another build to finish\u{2026}");
        })
    })
    .await
    .context("joining scene build lock task")?
}

/// How much of the prebuilt contract the caller already verified during this
/// build pass, so [`prepare_smart_chunk`] avoids redundant disk reads.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct PrebuiltVerify {
    pub core: bool,
    pub smart: bool,
    pub archive: bool,
}

/// Verify prebuilt chunks and install the smart-item chunk when `scene_chunk`
/// needs it, without deleting any existing live `smart_rel` yet (callers write
/// the updated loader stub and remove any stale `smart_rel` only after
/// `scene.js` has been atomically renamed into place).
pub(crate) fn prepare_smart_chunk(
    project: &Project,
    prebuilt: Option<&prebuilt::Prebuilt>,
    art_root: &Path,
    scene_chunk: &Path,
    smart_rel: &str,
    check: prebuilt::SmartCheck,
    verified: PrebuiltVerify,
) -> Result<bool> {
    prepare_smart_chunk_with(
        project,
        prebuilt,
        art_root,
        scene_chunk,
        smart_rel,
        check,
        verified,
        prebuilt::install_if_changed,
    )
    .map(|(installed, _)| installed)
}

#[allow(
    clippy::too_many_arguments,
    reason = "internal helper shared by build and watch with explicit prebuilt verification state"
)]
pub(crate) fn prepare_smart_chunk_with(
    project: &Project,
    prebuilt: Option<&prebuilt::Prebuilt>,
    art_root: &Path,
    scene_chunk: &Path,
    smart_rel: &str,
    check: prebuilt::SmartCheck,
    verified: PrebuiltVerify,
    install_smart: impl FnOnce(&Path, &Path) -> Result<bool>,
) -> Result<(bool, PrebuiltVerify)> {
    let Some(chunks) = prebuilt else {
        if let split::AssetPacks::Lacks(missing) = split::asset_packs(project)
            && prebuilt::scene_needs_smart_chunk(scene_chunk, check)
        {
            return Err(split::asset_packs_needs(project, &missing).into());
        }
        return Ok((false, verified));
    };
    if !prebuilt::scene_needs_smart_chunk(scene_chunk, check) {
        let verified = prebuilt::verify_prebuilt_delta(
            project,
            chunks,
            verified,
            PrebuiltVerify {
                core: true,
                smart: false,
                archive: false,
            },
        )?;
        return Ok((false, verified));
    }
    let Some(smart) = &chunks.smart else {
        return Err(UserError::new(
            "this scene uses smart items but the vendored toolchain has no smart-item chunk",
            TrySteps::one(
                "re-install the vendored toolchain with dcl-scene-cli init --node-modules-only",
            ),
        )
        .why(format!(
            "{} does not exist",
            project
                .root
                .join("node_modules")
                .join(prebuilt::SMART_FILE)
                .display()
        ))
        .into());
    };
    let verified = prebuilt::verify_prebuilt_delta(
        project,
        chunks,
        verified,
        PrebuiltVerify {
            core: true,
            smart: true,
            archive: prebuilt::scene_runs_scripts(scene_chunk, check),
        },
    )?;
    if install_smart(smart, &art_root.join(smart_rel))? {
        tracing::info!("prebuilt smart-item chunk installed {smart_rel}");
    }
    Ok((true, verified))
}

/// Install the prebuilt smart-item chunk if this scene uses smart items, clear
/// a stale one if it no longer does, and say whether the loader should name it.
/// Only the prebuilt path has one: the source path bundles `@dcl/asset-packs`
/// into the single SDK chunk.
pub fn install_smart_chunk(
    project: &Project,
    prebuilt: Option<&prebuilt::Prebuilt>,
    art_root: &Path,
    scene_rel: &str,
    smart_rel: &str,
    check: prebuilt::SmartCheck,
) -> Result<bool> {
    let scene_chunk = art_root.join(scene_rel);
    let installed = prepare_smart_chunk(
        project,
        prebuilt,
        art_root,
        &scene_chunk,
        smart_rel,
        check,
        PrebuiltVerify::default(),
    )?;
    if prebuilt.is_some() && !installed {
        prebuilt::remove_stale_smart_chunk(art_root, smart_rel);
    }
    Ok(installed)
}

/// A type check that runs beside the watch loop rather than in front of it, so
/// a save reloads immediately. Only the newest edit matters, so starting one
/// aborts any still waiting. Each check spawns tsc with `kill_on_drop`, so the
/// abort reaches the process rather than orphaning it.
#[derive(Default)]
pub struct BackgroundCheck {
    running: Option<tokio::task::JoinHandle<()>>,
    /// Did the last COMPLETED check report errors? An aborted one proves
    /// nothing about the newer edit, so only a completed one writes it.
    failing: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl BackgroundCheck {
    pub fn restart(&mut self, project: Project) {
        self.abort();
        let failing = self.failing.clone();
        self.running = Some(tokio::spawn(async move {
            use std::sync::atomic::Ordering;
            let started = Instant::now();
            match type_check(&project, Reloaded::Yes).await {
                Ok(_) => {
                    let was_failing = failing.swap(false, Ordering::Relaxed);
                    ux::resolve(ux::Topic::Types);
                    if let Some(line) = pass_note(was_failing, started.elapsed()) {
                        match was_failing {
                            true => ux::note_good(line),
                            false => ux::note_arrow(line),
                        }
                    }
                }
                Err(e) => {
                    failing.store(true, Ordering::Relaxed);
                    ux::report_types(&e);
                }
            }
        }));
    }

    fn abort(&mut self) {
        if let Some(running) = self.running.take() {
            running.abort();
        }
    }
}

impl Drop for BackgroundCheck {
    fn drop(&mut self) {
        self.abort();
    }
}

/// Under a watcher the errors land a second AFTER the reload they describe,
/// which reads as "my edit was rejected" — so say outright that it was not.
const RELOADED: &str = " (changes DID take effect \u{2014} the scene already reloaded)";

/// The first step of a failed check that nothing but the scene's code explains.
const FIX_TYPE_ERRORS: &str = "fix the type errors above";

/// The steps of a failed check, in order. `cause` has the steps of what is
/// installed, when that explains the errors ([`crate::check_causes`]): they stand where
/// the step about the type errors would. `config` is one step per rejected
/// tsconfig setting ([`crate::typescript::config_steps`]) and one for the
/// other errors placed at the scene's tsconfig.json
/// ([`crate::typescript::other_config_step`]). A report of rejected settings
/// alone (`config_only`) has no type error in it, so those steps lead and no
/// step speaks of type errors.
fn failure_steps(
    reloaded: Reloaded,
    cause: Option<Vec<String>>,
    config: Vec<String>,
    config_only: bool,
) -> Vec<String> {
    let mut steps = match config_only && !config.is_empty() {
        true => config,
        false => {
            let first = match cause {
                Some(steps) => steps,
                None => vec![FIX_TYPE_ERRORS.to_string()],
            };
            [first, config].concat()
        }
    };
    if let Some(first) = steps.first_mut().filter(|_| reloaded == Reloaded::Yes) {
        first.push_str(RELOADED);
    }
    steps
}

/// The first line of a failed check: `what` (that the check failed, and how
/// many errors it has) and, after it, the cause when there is one. A reader of
/// the preview's problems still finds a failed type check by how it begins.
fn check_headline(what: String, cause: Option<&crate::check_causes::Cause>) -> String {
    match cause {
        Some(cause) => format!("{what}: {}", cause.what()),
        None => what,
    }
}

/// Offered once per process: under `start` it would otherwise repeat under
/// every save, padding the errors with advice already declined.
fn skip_type_check_hint() -> Option<&'static str> {
    static OFFERED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    match OFFERED.swap(true, std::sync::atomic::Ordering::Relaxed) {
        true => None,
        false => Some(
            "to preview while iterating, pass --skip-type-check (the bundle was already saved)",
        ),
    }
}

/// What a passing check should say, or None to stay quiet. A recovery always
/// speaks, since nothing else retracts the errors still on screen.
fn pass_note(was_failing: bool, elapsed: std::time::Duration) -> Option<String> {
    pass_note_text(was_failing, elapsed, |d| {
        ux::fmt_elapsed_tinted(d, ux::RESTORE_DIM)
    })
}

/// The formatter is injected so the text can be asserted without a terminal.
fn pass_note_text(
    was_failing: bool,
    elapsed: std::time::Duration,
    fmt: impl Fn(std::time::Duration) -> String,
) -> Option<String> {
    let took = fmt(elapsed);
    match was_failing {
        true => Some(format!("type errors fixed ({took})")),
        false if ux::elapsed_is_notable(elapsed) => Some(format!("type check passed ({took})")),
        false => None,
    }
}

/// Whether the code this check covers is already running.
#[derive(Clone, Copy, PartialEq)]
pub enum Reloaded {
    Yes,
    No,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Checked {
    Ran,
    /// tsc did not run: see [`crate::check_stamp`].
    Unchanged,
}

pub async fn type_check(project: &Project, reloaded: Reloaded) -> Result<Checked> {
    type_check_mode(project, reloaded, false).await
}

/// `emit_declaration` swaps `--noEmit` for `--emitDeclarationOnly`, so the
/// pass also writes the `.d.ts` files tsconfig's declarationDir (or outDir)
/// names; the unchanged-stamp is not consulted then, the files are the point.
/// Nor is tsc's own build info: with it, tsc writes nothing for sources it
/// already emitted, also when the output is gone.
pub async fn type_check_mode(
    project: &Project,
    reloaded: Reloaded,
    emit_declaration: bool,
) -> Result<Checked> {
    // Off the runtime's workers: the first call of a user unpacks the
    // compiler.
    let tsc = tokio::task::spawn_blocking(crate::typescript::locate).await??;
    // What the compiler reads: the scene's tsconfig.json, or the effective
    // configuration of its chain when TypeScript 7 does not take the chain.
    let config = crate::tsconfig::config_file(&project.root);
    if !emit_declaration && crate::check_stamp::unchanged(project, &tsc, &config) {
        tracing::info!("type check skipped: nothing changed since the last pass");
        return Ok(Checked::Unchanged);
    }
    // None when the scene has no cache folder of its own to write to: the
    // compiler then keeps no build info, and no pass is recorded.
    let buildinfo = crate::check_stamp::build_info(&project.root);
    if let (true, Some(buildinfo)) = (emit_declaration, &buildinfo) {
        let _ = std::fs::remove_file(buildinfo);
    }
    let handed = ux::rel_to(&project.root, &config);
    let mut args: Vec<String> = ["-p", handed.as_str()]
        .into_iter()
        .chain(match emit_declaration {
            true => ["--declaration", "--emitDeclarationOnly"].iter().copied(),
            false => ["--noEmit"].iter().copied(),
        })
        .map(str::to_string)
        .collect();
    if let Some(buildinfo) = &buildinfo {
        args.extend(["--incremental", "--tsBuildInfoFile"].map(str::to_string));
        args.push(buildinfo.to_string_lossy().into_owned());
    }
    if !std::io::IsTerminal::is_terminal(&std::io::stderr()) {
        args.extend(["--pretty", "false"].map(str::to_string));
    }
    let command = |tsc: &Path| {
        let mut command = tokio::process::Command::new(tsc);
        command
            .args(&args)
            .current_dir(&project.root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        command
    };
    // A compiler the system refuses to start from the cache directory (one
    // mounted noexec) is started once more from the run's temporary folder.
    let elsewhere: crate::children::Elsewhere = crate::typescript::retry_in_temporary;
    // Kept while it runs: a way out of the process that drops nothing, as
    // the exit on a signal, stops it before the folder it may run from goes.
    let kept = &crate::children::COMPILERS;
    let (tsc, started) = crate::children::start(kept, false, tsc, command, Some(elsewhere)).await;
    let out = match started {
        Ok(started) => compiler_output(started).await,
        Err(e) => Err(e),
    }
    .map_err(|e| tsc_start_error(e, crate::private_cache::in_temporary(&tsc)))?;
    let report = tsc_report(
        &String::from_utf8_lossy(&out.stdout),
        &String::from_utf8_lossy(&out.stderr),
    );
    if !out.status.success() {
        crate::check_stamp::forget(&project.root);
        // A setting is the creator's to change in the scene's tsconfig.json:
        // an error the compiler places in the effective configuration is
        // reported at that file.
        let own = match config == crate::tsconfig::effective_file(&project.root) {
            true => crate::typescript::at_own_config(report.trim(), &handed, &project.root),
            false => report.trim().to_string(),
        };
        let body = own.as_str();
        let count = ts_error_count(body);
        let what = match count {
            0 => "type check failed".to_string(),
            n => format!("type check failed \u{2014} {n} error{}", plural(n as u64)),
        };
        let chain = crate::tsconfig::chain(&project.root);
        let mut config = crate::typescript::config_steps(body, &chain.files, &project.root);
        // A setting the effective configuration leaves out, rejected all the
        // same: the compiler did not get that configuration.
        if crate::typescript::rejects_a_neutral_setting(body) {
            config.extend(crate::tsconfig::not_effective(&project.root));
        }
        config.extend(crate::typescript::other_config_step(body));
        let config_only = crate::typescript::config_only(body);
        // What is installed can be the cause, and not the scene's code
        // ([`crate::check_causes`]): the headline then names it and its steps lead. A
        // report of rejected tsconfig settings alone has no such cause.
        let cause = match config_only {
            true => None,
            false => crate::check_causes::find(&project.root, body),
        };
        let what = check_headline(what, cause.as_ref());
        // Without one, the errors are the scene's to fix first; the SDK they
        // were checked against is named after that when it is the vendored one.
        if cause.is_none() && !config_only {
            config.extend(crate::check_causes::vendored_sdk_step(&project.root, body));
        }
        let cause = cause.map(|cause| cause.steps());
        let mut all = failure_steps(reloaded, cause, config, config_only).into_iter();
        let mut steps = TrySteps::one(all.next().unwrap_or_default());
        for step in all {
            steps = steps.and(step);
        }
        if let Some(hint) = skip_type_check_hint() {
            steps = steps.and(hint);
        }
        return Err(UserError::new(what, steps).why(body).into());
    }
    crate::check_stamp::record(project, &tsc, &config);
    Ok(Checked::Ran)
}

/// Everything `pipe` gives until it closes; nothing for a pipe that was not
/// opened.
async fn read_all(pipe: Option<impl tokio::io::AsyncRead + Unpin>) -> std::io::Result<Vec<u8>> {
    use tokio::io::AsyncReadExt;
    let mut bytes = Vec::new();
    if let Some(mut pipe) = pipe {
        pipe.read_to_end(&mut bytes).await?;
    }
    Ok(bytes)
}

/// What the compiler printed and how it ended. Dropping the future early (on
/// abort from `AbortOnDrop` or `BackgroundCheck::restart`) kills the compiler
/// process instead of leaving it orphaned in `COMPILERS`.
async fn compiler_output(
    started: crate::children::Started,
) -> std::io::Result<std::process::Output> {
    struct KillOnDrop(Option<tokio::sync::mpsc::UnboundedSender<()>>);
    impl Drop for KillOnDrop {
        fn drop(&mut self) {
            if let Some(kill) = self.0.take() {
                let _ = kill.send(());
            }
        }
    }
    let mut guard = KillOnDrop(Some(started.kill));
    let mut ended = started.ended;
    let (stdout, stderr) = tokio::try_join!(read_all(started.stdout), read_all(started.stderr))?;
    let status = ended
        .wait_for(Option::is_some)
        .await
        .ok()
        .and_then(|ended| *ended);
    guard.0 = None;
    let status = status
        .flatten()
        .ok_or_else(|| std::io::Error::other("the compiler ended without an exit status"))?;
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

/// The compiler did not start. `temporary` says that it was unpacked into
/// the temporary folder of this run ([`crate::private_cache`]): a system
/// that runs no program from its temp directory, as one mounted `noexec`,
/// refuses it there, and another directory is the way on.
fn tsc_start_error(e: std::io::Error, temporary: bool) -> anyhow::Error {
    let mut steps = TrySteps::one("to build without type checking, pass --skip-type-check");
    if temporary && e.kind() == std::io::ErrorKind::PermissionDenied {
        steps = steps.and(runnable_directory_step(cfg!(windows)));
    }
    UserError::new("could not start the embedded TypeScript compiler", steps)
        .caused_by(e)
        .into()
}

/// The step for a system that runs no program from the temporary folder, on
/// Windows or on the other systems: the variable of the cache directory,
/// then the one the system reads first for its temp directory.
fn runnable_directory_step(windows: bool) -> String {
    let cache = crate::private_cache::variable(windows);
    let temp = match windows {
        true => "TMP",
        false => "TMPDIR",
    };
    format!("set {cache} (or {temp}) to a directory that allows running programs")
}

/// stdout then stderr, with tsc's inverse-video highlight turned grey.
fn tsc_report(stdout: &str, stderr: &str) -> String {
    format!("{stdout}{stderr}").replace("\x1b[7m", "\x1b[90m")
}

/// How many `error TSnnnn` diagnostics a tsc report carries. Pretty output
/// colours "error" and " TS2339: " separately, so the count reads through the
/// colour codes.
fn ts_error_count(body: &str) -> usize {
    crate::start::ansi::strip(body).matches("error TS").count()
}

pub fn find_node() -> Option<PathBuf> {
    crate::exec_file::on_path("node")
}

/// `purpose` completes "node is required for _ but is not on PATH"; `without`
/// is the second try-step, naming the flag that skips the work needing node.
pub fn require_node(purpose: &str, without: &str) -> Result<PathBuf> {
    match find_node() {
        Some(p) => Ok(p),
        None => Err(UserError::new(
            format!("node is required for {purpose} but is not on PATH"),
            TrySteps::one("install Node.js or add it to PATH").and(without),
        )
        .into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn single_matches_typescript_from_the_project_folder() {
        let t = crate::scene::Tmp::new("build-single-glob");
        for rel in [
            "index.ts",
            "src/index.ts",
            "src/ui.tsx",
            "src/types.d.ts",
            "src/notes.md",
            "src/deep/util.ts",
            "node_modules/pkg/src/index.ts",
        ] {
            t.write(rel, "");
        }
        let found = |pattern: &str| -> Vec<String> {
            single_entrypoints(&t.0, pattern)
                .unwrap()
                .iter()
                .map(|p| p.strip_prefix(&t.0).unwrap().to_string_lossy().into_owned())
                .collect()
        };
        assert_eq!(found("src/index.ts"), ["src/index.ts"]);
        assert_eq!(found("./src/index.ts"), ["src/index.ts"]);
        assert_eq!(found("*.ts"), ["index.ts"], "no slash: this folder only");
        assert_eq!(found("src/*.ts"), ["src/index.ts"], "* stays in its folder");
        assert_eq!(found("src/*"), ["src/index.ts", "src/ui.tsx"]);
        assert_eq!(
            found("src/**/*.ts"),
            ["src/deep/util.ts", "src/index.ts"],
            "never a .d.ts"
        );
        assert_eq!(
            found("**/*.ts"),
            ["index.ts", "src/deep/util.ts", "src/index.ts"],
            "never node_modules"
        );
        assert!(found("lib/*.ts").is_empty());
        assert!(single_entrypoints(&t.0, "src/[").is_err());
    }

    #[test]
    fn single_sources_that_share_an_output_are_refused() {
        let root = Path::new("/scene");
        let at = |rel: &str| root.join(rel);
        let pairs = single_outputs(root, vec![at("src/a.ts"), at("src/b.tsx")]).unwrap();
        assert_eq!(pairs[0], (at("src/a.ts"), at("src/a.js")));
        assert_eq!(pairs[1], (at("src/b.tsx"), at("src/b.js")));
        let err = single_outputs(root, vec![at("src/a.ts"), at("src/a.tsx")]).unwrap_err();
        let shown = ux::render(&err, false, false);
        assert!(
            shown.contains("src/a.ts and src/a.tsx would both be written to src/a.js"),
            "{shown}"
        );
    }

    #[test]
    fn emit_declaration_says_when_it_writes_nothing() {
        assert!(no_declarations(false, false).is_none());
        assert!(
            no_declarations(true, false)
                .unwrap()
                .contains("--skip-type-check")
        );
        assert!(
            no_declarations(true, true)
                .unwrap()
                .contains("--skip-type-check")
        );
        assert!(no_declarations(false, true).unwrap().contains("--watch"));
    }

    #[test]
    fn the_error_count_reads_through_tsc_colour_codes() {
        let plain = "src/a.ts(1,1): error TS2339: x\nsrc/a.ts(2,1): error TS2551: y\n";
        assert_eq!(ts_error_count(plain), 2);
        let pretty = "\x1b[96msrc/a.ts\x1b[0m:\x1b[93m9\x1b[0m - \x1b[91merror\x1b[0m\x1b[90m TS2339: \x1b[0mx\n";
        assert_eq!(ts_error_count(pretty), 1);
        assert_eq!(ts_error_count("Found 0 errors"), 0);
    }

    #[tokio::test]
    async fn failed_smart_chunk_check_preserves_existing_scene_and_cleans_staging_dir() {
        let t = crate::scene::Tmp::new("build-staging");
        t.write(
            "scene.json",
            r#"{"ecs7":true,"runtimeVersion":"7","main":"bin/index.js","scene":{"base":"0,0","parcels":["0,0"]}}"#,
        );
        t.write("package.json", r#"{"name":"staging-test"}"#);
        t.write(
            "tsconfig.json",
            r#"{"compilerOptions":{"target":"ES2020"}}"#,
        );
        t.write("src/index.ts", "export function main() {}\n");
        t.write(
            "assets/scene/main.composite",
            r#"{"version":1,"components":[{"name":"asset-packs::Script","jsonSchema":{"type":"object"},"data":{"512":{"json":{"value":[{"path":"src/counter.ts","priority":0}]}}}}]}"#,
        );
        t.write("src/counter.ts", "export class Counter {}\n");
        t.write("bin/scene.js", "/* previous working scene */");
        t.write("bin/sdk-smart-items.js", "/* previous smart chunk */");

        // Install a base-style stale smart.js + complete core.js so core passes and smart fails.
        let project = Project::load(&t.0).unwrap();
        let core_keys = split::core_registry_keys(&project);
        let core_entries: String = core_keys
            .iter()
            .map(|k| format!("\"{k}\":function(){{}}"))
            .collect::<Vec<_>>()
            .join(",");
        t.write(
            "node_modules/@dcl/sdk/prebuilt/core.js",
            format!("var c={{{core_entries}}};module.exports=c;"),
        );
        t.write(
            "node_modules/@dcl/sdk/prebuilt/smart.js",
            r#"var s={"@dcl/asset-packs":function(){},"@dcl/asset-packs/dist/scene-entrypoint":function(){},"~sdk/script-utils":function(){}};module.exports=s;"#,
        );
        t.write(
            "node_modules/@dcl/sdk/prebuilt/registry.json",
            serde_json::to_string(&serde_json::json!({
                "core": core_keys,
                "smart": ["@dcl/asset-packs", "@dcl/asset-packs/dist/scene-entrypoint", "~sdk/script-utils"],
            }))
            .unwrap(),
        );

        let Err(err) = build(&BuildOptions {
            dir: t.0.clone(),
            production: true,
            skip_type_check: true,
            ignore_composite: false,
            custom_entry_point: false,
            built_in: true,
            out_root: None,
            quiet: true,
            no_tsconfig_edit: false,
        })
        .await
        else {
            panic!("expected stale smart chunk error");
        };
        let rendered = format!("{:?}", err.downcast_ref::<UserError>().unwrap());
        assert!(
            rendered.contains("dcl-scene-cli init --node-modules-only"),
            "expected refresh hint, got: {rendered}"
        );
        assert_eq!(
            std::fs::read_to_string(t.0.join("bin/scene.js")).unwrap(),
            "/* previous working scene */",
            "failed smart-chunk validation must preserve existing bin/scene.js"
        );
        assert_eq!(
            std::fs::read_to_string(t.0.join("bin/sdk-smart-items.js")).unwrap(),
            "/* previous smart chunk */",
            "failed smart-chunk validation must preserve existing bin/sdk-smart-items.js"
        );
        assert!(
            !t.0.join("bin/.scene.js.staging").exists(),
            "staging file must be cleaned up on failure"
        );

        // Removing the smart item (`ignore_composite: true`) replaces bin/scene.js and removes stale sdk-smart-items.js.
        build(&BuildOptions {
            dir: t.0.clone(),
            production: true,
            skip_type_check: true,
            ignore_composite: true,
            custom_entry_point: false,
            built_in: true,
            out_root: None,
            quiet: true,
            no_tsconfig_edit: false,
        })
        .await
        .unwrap();
        assert_ne!(
            std::fs::read_to_string(t.0.join("bin/scene.js")).unwrap(),
            "/* previous working scene */"
        );
        assert!(
            !t.0.join("bin/sdk-smart-items.js").exists(),
            "stale sdk-smart-items.js must be removed after scene.js is replaced"
        );
        assert!(
            !t.0.join("bin/.scene.js.staging").exists(),
            "staging file must be removed after commit"
        );

        // Root-level `main: "index.js"` in development mode keeps source-map paths inside scene root.
        t.write(
            "scene.json",
            r#"{"ecs7":true,"runtimeVersion":"7","main":"index.js","scene":{"base":"0,0","parcels":["0,0"]}}"#,
        );
        build(&BuildOptions {
            dir: t.0.clone(),
            production: false,
            skip_type_check: true,
            ignore_composite: true,
            custom_entry_point: false,
            built_in: true,
            out_root: None,
            quiet: true,
            no_tsconfig_edit: false,
        })
        .await
        .unwrap();
        let dev_scene = std::fs::read_to_string(t.0.join("scene.js")).unwrap();
        let map_b64 = dev_scene
            .split("sourceMappingURL=data:application/json;charset=utf-8;base64,")
            .nth(1)
            .expect("inline source map")
            .lines()
            .next()
            .unwrap();
        use base64::Engine as _;
        let map_bytes = base64::engine::general_purpose::STANDARD
            .decode(map_b64)
            .unwrap();
        let map_val: serde_json::Value = serde_json::from_slice(&map_bytes).unwrap();
        assert_eq!(
            map_val["file"], "scene.js",
            "dev inline source map must record the final scene.js filename: {map_val}"
        );
        let sources: Vec<&str> = map_val["sources"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(
            sources.contains(&"src/index.ts")
                && !sources.iter().any(|s| s.starts_with("../src/index.ts")),
            "root-level dev source map must keep accurate relative sources without escaping scene root: {map_val}"
        );
    }

    #[test]
    fn a_recovered_check_says_so_and_a_quick_pass_stays_quiet() {
        let note =
            |failing, ms| pass_note_text(failing, Duration::from_millis(ms), ux::fmt_elapsed);
        assert_eq!(
            note(true, 120),
            Some("type errors fixed (120 ms)".to_string())
        );
        assert_eq!(
            note(true, 3_000),
            Some("type errors fixed (3.00 sec)".to_string())
        );
        assert_eq!(note(false, 20), None);
        assert_eq!(
            note(false, 120),
            Some("type check passed (120 ms)".to_string())
        );
        assert_eq!(
            note(false, 3_000),
            Some("type check passed (3.00 sec)".to_string())
        );
    }

    /// A compiler that the system refuses to run from the temporary folder
    /// of the run, as a temp directory mounted `noexec` does: the error says
    /// to name another directory. Any other failure to start says what it
    /// said.
    #[test]
    fn a_compiler_refused_in_the_temporary_folder_names_another_directory() {
        use std::io::ErrorKind::{NotFound, PermissionDenied};
        let steps = |kind: std::io::ErrorKind, temporary: bool| {
            let rendered = ux::render(&tsc_start_error(kind.into(), temporary), false, false);
            let steps = rendered.lines().filter_map(|line| line.split_once("try: "));
            steps.map(|(_, step)| step.to_string()).collect::<Vec<_>>()
        };
        let skip = "to build without type checking, pass --skip-type-check";
        // Each system is told the variables it reads.
        let elsewhere = [
            "set LOCALAPPDATA (or TMP) to a directory that allows running programs",
            "set XDG_CACHE_HOME (or TMPDIR) to a directory that allows running programs",
        ];
        assert_eq!([true, false].map(runnable_directory_step), elsewhere);
        let elsewhere = elsewhere[usize::from(!cfg!(windows))];
        assert_eq!(steps(PermissionDenied, true), [skip, elsewhere]);
        assert_eq!(steps(PermissionDenied, false), [skip]);
        assert_eq!(steps(NotFound, true), [skip]);
    }

    #[test]
    fn the_skip_type_check_hint_is_offered_once() {
        assert!(skip_type_check_hint().is_some());
        assert!(skip_type_check_hint().is_none());
        assert!(skip_type_check_hint().is_none());
    }

    #[test]
    fn a_watched_failure_says_the_change_landed_anyway() {
        let steps = failure_steps(Reloaded::Yes, None, vec![], false);
        assert_eq!(steps.len(), 1);
        assert!(steps[0].starts_with("fix the type errors above (changes DID take effect"));
        assert_eq!(
            failure_steps(Reloaded::No, None, vec![], false),
            ["fix the type errors above"]
        );
    }

    /// A cause stands where the step about the type errors would, and after
    /// the count in the headline; a report of rejected settings alone takes
    /// none.
    #[test]
    fn a_cause_leads_the_steps_and_follows_the_headline() {
        let cause = || vec!["run npm install".to_string(), "then the rest".to_string()];
        let config = || vec!["remove charset".to_string()];
        assert_eq!(
            failure_steps(Reloaded::No, Some(cause()), config(), false),
            ["run npm install", "then the rest", "remove charset"]
        );
        let watched = failure_steps(Reloaded::Yes, Some(cause()), vec![], false);
        assert_eq!(watched[0], format!("run npm install{RELOADED}"));
        assert!(!watched.concat().contains(FIX_TYPE_ERRORS));
        assert_eq!(
            failure_steps(Reloaded::No, Some(cause()), config(), true),
            ["remove charset"]
        );
        let what = "type check failed \u{2014} 3 errors".to_string();
        let kind = crate::check_causes::Cause::NotInstalled {
            names: ["cannon".to_string()].into(),
            install: crate::check_causes::Install::of(Path::new("no-such-scene")),
        };
        let named = check_headline(what.clone(), Some(&kind));
        assert_eq!(named, format!("{what}: {}", kind.what()));
        assert_eq!(check_headline(what.clone(), None), what);
    }

    /// A report of rejected tsconfig settings alone has no type error in it:
    /// the edits of the config lead, and nothing speaks of type errors.
    #[test]
    fn a_failure_of_the_config_alone_leads_with_the_config_steps() {
        let removed = "tsconfig.json(8,5): error TS5102: Option 'outFile' has been removed. Please \
                       remove it from your configuration.\n";
        let unknown = "tsconfig.json(9,5): error TS5023: Unknown compiler option 'charset'.\n";
        let typed = "src/index.ts(3,7): error TS2322: Type 'string' is not assignable to type \
                     'number'.\n";
        let steps = |report: &str, reloaded| {
            let config = crate::typescript::config_steps(report, &[], Path::new(""));
            failure_steps(
                reloaded,
                None,
                config,
                crate::typescript::config_only(report),
            )
        };
        let remove = "remove outFile from tsconfig.json: TypeScript 7 removed it";
        let charset = "remove charset from tsconfig.json, or correct its name: TypeScript 7 has \
                       no option of that name";
        let both = format!("{removed}{unknown}");
        assert_eq!(steps(&both, Reloaded::No), [remove, charset]);
        let watched = steps(&both, Reloaded::Yes);
        assert_eq!(watched[0], format!("{remove}{RELOADED}"));
        assert_eq!(watched[1], charset);
        assert!(!watched.concat().contains("type errors"));

        // With a type error beside them, that one is still to fix, first.
        let mixed = format!("{removed}{typed}");
        assert_eq!(
            steps(&mixed, Reloaded::No),
            ["fix the type errors above", remove]
        );
        assert_eq!(steps(typed, Reloaded::No), ["fix the type errors above"]);
        // A failure with no error line (tsc crashed) is not a config failure.
        assert_eq!(steps("", Reloaded::No), ["fix the type errors above"]);
    }
}
