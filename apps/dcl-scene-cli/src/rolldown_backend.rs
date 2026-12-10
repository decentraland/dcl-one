use crate::esbuild::EsbuildOptions;
use crate::scene::Project;
use crate::ux::{TrySteps, UserError};
use anyhow::{Result, anyhow};
use rolldown::Bundler;
use rolldown::plugin::Plugin;
use rolldown_common::{
    BundlerOptions, BundlerTransformOptions, ChecksOptions, CodeSplittingMode, CommentsOptions,
    Either, InputItem, IsExternal, OutputFormat, Platform, RawMinifyOptions, ResolveOptions,
    SourceMapType, TsConfig,
};
use rolldown_utils::indexmap::FxIndexMap;
use rolldown_utils::pattern_filter::StringOrRegex;
use std::path::{Path, PathBuf};

/// Bundle to `opts.outfile`; the files the bundler loaded come back.
///
/// `export { Shape } from './shapes'`, where Shape is an interface, names
/// something that is gone once ./shapes is transpiled alone; only the type
/// checker knows it was a type. esbuild, which sdk-commands bundles with,
/// takes a name that is missing for a type when the file that asks for it is
/// TypeScript and exports the name again, and rolldown stops with
/// MISSING_EXPORT. The rule here is esbuild's ([`exported_again`]): a build
/// that stops on nothing but such names is run again with the missing names
/// exported as undefined, which is what a type is at run time. Any other
/// missing name stops the build: a name a file imports and uses, whatever a
/// `// @ts-ignore` or a declaration file told the type check, and a name a
/// JavaScript file exports again.
///
/// A value exported again from a module that does not have it passes this
/// rule as a type does. The type check reports it (TS2305); a build with
/// `--skip-type-check` says in one line which names it exported as undefined
/// ([`EsbuildOptions::unchecked`]), in every mode, and a build that checks
/// says it under `--verbose`.
///
/// When the second pass stops as well, its report is the error: the missing
/// names of the first are not what is left to fix. When the first pass stops
/// on something else too, the report leaves the exported-again names out.
pub async fn run(project: &Project, opts: &EsbuildOptions) -> Result<Vec<PathBuf>> {
    let first = match write(project, opts, false).await? {
        Ok(files) => return Ok(files),
        Err(report) => report,
    };
    let types = exported_again(&first);
    let report = if !first.is_empty() && types.iter().all(|is_type| *is_type) {
        match write(project, opts, true).await? {
            Ok(files) => return Ok(files),
            Err(second) if !second.is_empty() => second,
            Err(_) => first,
        }
    } else {
        let others = first.into_iter().zip(types);
        others
            .filter_map(|(each, is_type)| (!is_type).then_some(each))
            .collect()
    };
    let rendered: Vec<&str> = report.iter().map(|each| each.rendered.as_str()).collect();
    Err(UserError::new(
        "build failed \u{2014} rolldown reported errors",
        TrySteps::one("fix the errors above"),
    )
    .why(rendered.join("\n"))
    .into())
}

/// A name the shim pass exported as undefined, and the module it was asked of.
struct Shimmed {
    name: String,
    module: String,
}

/// The one line about the names a build exported as undefined, each once
/// with its module, at most [`SHIMMED_SHOWN`] of them. `unchecked`: no type
/// check ran, so the line also says what such a name can be besides a type.
fn shimmed_note(shimmed: Vec<Shimmed>, unchecked: bool) -> Option<String> {
    let names: std::collections::BTreeSet<String> = shimmed
        .into_iter()
        .map(|each| {
            let name = crate::ux::sanitize(&each.name);
            format!("{name} ({})", crate::ux::sanitize(&each.module))
        })
        .collect();
    if names.is_empty() {
        return None;
    }
    let more = names.len().saturating_sub(SHIMMED_SHOWN);
    let mut shown: Vec<String> = names.into_iter().take(SHIMMED_SHOWN).collect();
    if more > 0 {
        shown.push(format!("and {more} more"));
    }
    let names = shown.join(", ");
    Some(match unchecked {
        false => {
            format!(
                "exported as undefined, as a type exported again by name is at run time: {names}"
            )
        }
        true => format!(
            "exported as undefined: {names} \u{2014} a type exported again by name is undefined \
             at run time, and so is a value exported again from a module that does not have it; \
             the type check that tells them apart was skipped"
        ),
    })
}

const SHIMMED_SHOWN: usize = 8;

/// One diagnostic of a pass that failed.
struct Reported {
    /// As rolldown renders it, for the error.
    rendered: String,
    /// For a MISSING_EXPORT, what was asked and where.
    missing: Option<Missing>,
}

/// A MISSING_EXPORT as the bundler gives it, not as it prints it: the file
/// that asks, the module that is asked, and where in the asking file the name
/// stands, in UTF-16 units from its start.
struct Missing {
    importer: String,
    exporter: String,
    at: usize,
}

/// What the asking file does with a name its module does not export.
struct Asked {
    /// The name as the module that is asked would export it.
    name: String,
    typescript: bool,
    /// The names under which the asking file exports it again.
    exported_as: Vec<String>,
}

/// For each diagnostic, whether esbuild would let it pass as a type: a
/// MISSING_EXPORT whose name the asking TypeScript file exports again
/// (`export { Shape } from './shapes'`, or an import and an `export { Shape }`),
/// or one that asks a module for a name that module exports again in that way.
/// The asking file is read with the parser the bundler uses.
fn exported_again(report: &[Reported]) -> Vec<bool> {
    let asked: Vec<Option<Asked>> = report
        .iter()
        .map(|each| each.missing.as_ref().and_then(asked))
        .collect();
    let mut passes = vec![false; report.len()];
    loop {
        let before = passes.clone();
        for (index, each) in report.iter().enumerate() {
            let (Some(missing), Some(ask)) = (&each.missing, &asked[index]) else {
                continue;
            };
            let direct = ask.typescript && !ask.exported_as.is_empty();
            let through =
                report
                    .iter()
                    .zip(&asked)
                    .zip(&before)
                    .any(|((other, theirs), passed)| {
                        *passed
                            && other
                                .missing
                                .as_ref()
                                .is_some_and(|m| m.importer == missing.exporter)
                            && theirs
                                .as_ref()
                                .is_some_and(|a| a.exported_as.contains(&ask.name))
                    });
            passes[index] = direct || through;
        }
        if passes == before {
            return passes;
        }
    }
}

fn asked(missing: &Missing) -> Option<Asked> {
    use oxc::ast::ast::{ImportDeclarationSpecifier, Statement};
    let path = Path::new(&missing.importer);
    let kind = oxc::span::SourceType::from_path(path).ok()?;
    let source = std::fs::read_to_string(path).ok()?;
    let at = u32::try_from(byte_offset(&source, missing.at)?).ok()?;
    let within = |span: oxc::span::Span| span.start <= at && at < span.end;
    let allocator = oxc::allocator::Allocator::default();
    let parsed = oxc::parser::Parser::new(&allocator, &source, kind).parse();
    let mut name = None;
    let mut local = None;
    let mut exported_as = Vec::new();
    for statement in &parsed.program.body {
        match statement {
            Statement::ExportFromDeclaration(export) => {
                for specifier in export.specifiers.iter().filter(|s| within(s.span)) {
                    name = Some(specifier.local.name().to_string());
                    exported_as.push(specifier.exported.name().to_string());
                }
            }
            Statement::ImportDeclaration(import) => {
                for specifier in import.specifiers.iter().flatten() {
                    match specifier {
                        ImportDeclarationSpecifier::ImportSpecifier(s) if within(s.span) => {
                            name = Some(s.imported.name().to_string());
                            local = Some(s.local.name.to_string());
                        }
                        ImportDeclarationSpecifier::ImportDefaultSpecifier(s) if within(s.span) => {
                            name = Some("default".to_string());
                            local = Some(s.local.name.to_string());
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    if let Some(local) = local {
        for statement in &parsed.program.body {
            if let Statement::ExportNamedDeclaration(export) = statement {
                let again = export.specifiers.iter();
                exported_as.extend(
                    again
                        .filter(|s| s.local.name() == local.as_str())
                        .map(|s| s.exported.name().to_string()),
                );
            }
        }
    }
    Some(Asked {
        name: name?,
        typescript: kind.is_typescript(),
        exported_as,
    })
}

/// The byte offset of the UTF-16 offset `at` of `source`.
fn byte_offset(source: &str, at: usize) -> Option<usize> {
    let mut units = 0;
    for (offset, c) in source.char_indices() {
        if units >= at {
            return (units == at).then_some(offset);
        }
        units += c.len_utf16();
    }
    None
}

/// One bundling pass. The inner error is the bundler's report, one
/// [`Reported`] per diagnostic; `shim` exports a missing name as undefined.
async fn write(
    project: &Project,
    opts: &EsbuildOptions,
    shim: bool,
) -> Result<std::result::Result<Vec<PathBuf>, Vec<Reported>>> {
    let plugins = if opts.entrypoint.file_name() == Some(std::ffi::OsStr::new("entrypoint.ts"))
        && opts
            .entrypoint
            .parent()
            .and_then(Path::file_name)
            .is_some_and(|name| name == ".dcl-one")
    {
        let boundary = ScriptBoundaryPlugin::new(opts.entrypoint.clone(), project.root.clone());
        if boundary.has_script_imports() {
            vec![ScriptBoundaryPlugin::new_shared(boundary)]
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };
    let mut bundler = Bundler::with_plugins(bundler_options(project, opts, shim)?, plugins)
        .map_err(|e| {
            anyhow::Error::from(
                UserError::new(
                    "the rolldown backend failed to initialize",
                    TrySteps::one("re-run with --verbose for the backend report"),
                )
                .why(format!("{e:?}")),
            )
        })?;
    let output = match bundler.write().await {
        Ok(output) => output,
        Err(e) => {
            return Ok(Err(e
                .into_vec()
                .iter()
                .map(|diagnostic| {
                    let shown = diagnostic.to_diagnostic();
                    let missing = diagnostic.kind().to_string() == "MISSING_EXPORT";
                    // Its own fields: the two files, and where the name stands.
                    let missing = missing.then(|| {
                        let (_, _, _, at) = shown.get_primary_location()?;
                        Some(Missing {
                            importer: diagnostic.id()?,
                            exporter: diagnostic.exporter()?,
                            at,
                        })
                    });
                    Reported {
                        rendered: shown.convert_to_string(false),
                        missing: missing.flatten(),
                    }
                })
                .collect()));
        }
    };
    let mut shimmed = Vec::new();
    for warning in &output.warnings {
        let kind = warning.kind().to_string();
        if kind == "INVALID_ANNOTATION" || kind == "IMPORT_IS_UNDEFINED" {
            continue;
        }
        // The pass that exports missing names as undefined reports each one:
        // that is what the pass is for, and one line names them all.
        if kind == "SHIMMED_EXPORT" {
            if let (Some(name), Some(module)) = (warning.binding(), warning.exporter()) {
                let module = crate::ux::rel_to(&project.root, Path::new(&module));
                shimmed.push(Shimmed { name, module });
            }
            continue;
        }
        // An import rolldown cannot resolve stays a bare `require` in the chunk, and the split
        // loader's require serves only `~system/*` and the registry: the scene throws "not in the
        // sdk runtime registry" the moment that module loads. Say so at build time, not only
        // under --verbose.
        if kind == "UNRESOLVED_IMPORT" {
            crate::ux::note(format!(
                "\u{26a0} {} \u{2014} the scene will throw when this module loads; check that package is fully installed in node_modules",
                crate::ux::sanitize(&warning.to_string())
            ));
            continue;
        }
        tracing::warn!("rolldown {kind}: {warning}");
    }
    // With no type check nothing else reports these names, so the line is
    // printed in every mode, a run with no narration included.
    if let Some(note) = shimmed_note(shimmed, opts.unchecked) {
        match opts.unchecked {
            true => crate::ux::note_unreported(note),
            false if crate::ux::verbose() => crate::ux::note(note),
            false => {}
        }
    }
    Ok(Ok(bundler
        .watch_files()
        .iter()
        .map(|file| PathBuf::from(file.as_str()))
        .collect()))
}

fn bundler_options(project: &Project, opts: &EsbuildOptions, shim: bool) -> Result<BundlerOptions> {
    Ok(BundlerOptions {
        input: Some(vec![InputItem {
            name: Some("index".into()),
            import: opts.entrypoint.display().to_string(),
        }]),
        cwd: Some(project.root.clone()),
        file: Some(opts.outfile.display().to_string()),
        code_splitting: Some(CodeSplittingMode::Bool(false)),
        // External specifiers (`~sdk/*`, `@dcl/*`, `~system/*`) only exist in the split
        // loader's `require` shim, never as native ESM modules on disk. With `false`, the
        // bundler writes each `import()` of one argument as a promise of `require()`: an
        // external specifier, and also a computed `import(expr)`, whose value the loader's
        // `require` then gets at run time. An `import()` with a second argument is not changed.
        dynamic_import_in_cjs: Some(false),
        format: Some(OutputFormat::Cjs),
        platform: Some(Platform::Browser),
        external: Some(externals(&opts.externals)?),
        shim_missing_exports: shim.then_some(true),
        define: Some(defines(opts.production)),
        resolve: Some(ResolveOptions {
            alias: Some(aliases(&opts.aliases)),
            ..Default::default()
        }),
        tsconfig: Some(TsConfig::Manual(opts.tsconfig.clone())),
        transform: Some(BundlerTransformOptions {
            target: Some(Either::Left("es2020".to_string())),
            ..Default::default()
        }),
        checks: Some(ChecksOptions {
            invalid_annotation: Some(false),
            import_is_undefined: Some(false),
            ..Default::default()
        }),
        minify: Some(RawMinifyOptions::Bool(opts.production)),
        // A minified bundle is not fed to another bundler or a coverage
        // tool, the only readers of `@__PURE__` and `istanbul ignore`.
        comments: Some(CommentsOptions {
            legal: true,
            annotation: !opts.production,
            jsdoc: !opts.production,
        }),
        sourcemap: if opts.production {
            None
        } else {
            Some(SourceMapType::Inline)
        },
        ..Default::default()
    })
}

fn aliases(list: &[(String, PathBuf)]) -> Vec<(String, Vec<Option<String>>)> {
    list.iter()
        .map(|(name, path)| (name.clone(), vec![Some(path.display().to_string())]))
        .collect()
}

fn externals(extra: &[String]) -> Result<IsExternal> {
    ["~system/*", "@dcl/inspector", "@dcl/inspector/*"]
        .into_iter()
        .chain(extra.iter().map(String::as_str))
        .map(external_pattern)
        .collect::<Result<Vec<_>>>()
        .map(IsExternal::StringOrRegex)
}

fn external_pattern(pattern: &str) -> Result<StringOrRegex> {
    if !pattern.contains('*') {
        return Ok(StringOrRegex::String(pattern.to_string()));
    }
    let mut rx = String::from("^");
    for c in pattern.chars() {
        match c {
            '*' => rx.push_str(".*"),
            c if "\\^$.|?+()[]{}".contains(c) => {
                rx.push('\\');
                rx.push(c);
            }
            c => rx.push(c),
        }
    }
    rx.push('$');
    StringOrRegex::new(rx, Some(&String::new()))
        .map_err(|e| anyhow!("external pattern {pattern}: {e}"))
}

fn defines(production: bool) -> FxIndexMap<String, String> {
    let (debug, env) = match production {
        true => ("false", "\"production\""),
        false => ("true", "\"development\""),
    };
    [
        ("document", "undefined"),
        ("window", "undefined"),
        ("DEBUG", debug),
        ("globalThis.DEBUG", debug),
        ("process.env.NODE_ENV", env),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect()
}

dcl_scene_authoring::define_script_boundary_plugin!(struct ScriptBoundaryPlugin);

#[cfg(test)]
mod tests {
    use super::*;

    /// A save with a syntax error must not cost the preview its scene: the bundle of the last
    /// build that passed stays on disk, byte for byte, until a build passes again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn failed_build_keeps_the_last_bundle() {
        let t = crate::scene::Tmp::new("rolldown-failed-build");
        t.write("tsconfig.json", "{}");
        t.write("src/index.ts", "export const scene = 'first'\n");
        let project = Project {
            root: t.0.clone(),
            scene_json: serde_json::json!({}),
        };
        let opts = EsbuildOptions {
            production: false,
            entrypoint: t.0.join("src/index.ts"),
            outfile: t.0.join("bin/index.js"),
            tsconfig: t.0.join("tsconfig.json"),
            aliases: Vec::new(),
            externals: Vec::new(),
            unchecked: false,
        };
        let bundle = || std::fs::read_to_string(&opts.outfile).unwrap();

        run(&project, &opts).await.unwrap();
        let last_good = bundle();
        assert!(last_good.contains("first"), "{last_good}");

        t.write("src/index.ts", "export const scene = (\n");
        assert!(run(&project, &opts).await.is_err());
        assert_eq!(bundle(), last_good);

        t.write("src/index.ts", "export const scene = 'second'\n");
        run(&project, &opts).await.unwrap();
        assert!(bundle().contains("second"));
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn script_boundary_plugin_blocks_escaping_script_imports() {
        let outside = crate::scene::Tmp::new("rolldown-boundary-outside");
        outside.write(
            "secret.ts",
            "export const leaked = 'OUTSIDE_SECRET'
",
        );

        let t = crate::scene::Tmp::new("rolldown-boundary-scene");
        t.write("tsconfig.json", "{}");
        t.write(
            "src/index.ts",
            "export function main() {}
",
        );
        std::fs::create_dir_all(t.0.join("src")).unwrap();
        std::os::unix::fs::symlink(outside.0.join("secret.ts"), t.0.join("src/escape.ts")).unwrap();
        let entry_path = t.0.join("src/index.ts");
        let escape_path = t.0.join("src/escape.ts");
        t.write(
            ".dcl-one/entrypoint.ts",
            format!(
                "import * as entrypoint from {}\nimport * as script_0 from {}\nexport {{ entrypoint, script_0 }}\n",
                serde_json::to_string(&entry_path.display().to_string()).unwrap(),
                serde_json::to_string(&escape_path.display().to_string()).unwrap(),
            ),
        );
        let project = Project {
            root: t.0.clone(),
            scene_json: serde_json::json!({}),
        };
        let opts = EsbuildOptions {
            production: true,
            entrypoint: t.0.join(".dcl-one/entrypoint.ts"),
            outfile: t.0.join("bin/scene.js"),
            tsconfig: t.0.join("tsconfig.json"),
            aliases: Vec::new(),
            externals: Vec::new(),
            unchecked: false,
        };
        let err = run(&project, &opts).await.unwrap_err();
        let debug = format!("{:?}", err.downcast_ref::<UserError>().expect("UserError"));
        assert!(
            debug.contains("resolved outside the scene directory"),
            "unexpected error: {debug}"
        );
        assert!(!opts.outfile.exists());
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn script_boundary_plugin_allows_symlinked_user_entry_index_ts() {
        let outside = crate::scene::Tmp::new("rolldown-boundary-entry-outside");
        outside.write(
            "shared-entry.ts",
            "export function main() { console.log('MONOREPO_ENTRY') }\n",
        );

        let t = crate::scene::Tmp::new("rolldown-boundary-entry-scene");
        t.write("tsconfig.json", "{}");
        std::fs::create_dir_all(t.0.join("src")).unwrap();
        std::os::unix::fs::symlink(outside.0.join("shared-entry.ts"), t.0.join("src/index.ts"))
            .unwrap();
        let entry_path = t.0.join("src/index.ts");
        t.write(
            ".dcl-one/entrypoint.ts",
            format!(
                "import * as entrypoint from {}\nexport {{ entrypoint }}\n",
                serde_json::to_string(&entry_path.display().to_string()).unwrap(),
            ),
        );
        let project = Project {
            root: t.0.clone(),
            scene_json: serde_json::json!({}),
        };
        let opts = EsbuildOptions {
            production: true,
            entrypoint: t.0.join(".dcl-one/entrypoint.ts"),
            outfile: t.0.join("bin/scene.js"),
            tsconfig: t.0.join("tsconfig.json"),
            aliases: Vec::new(),
            externals: Vec::new(),
            unchecked: false,
        };
        run(&project, &opts).await.unwrap();
        let bundle = std::fs::read_to_string(&opts.outfile).unwrap();
        assert!(bundle.contains("MONOREPO_ENTRY"), "{bundle}");
    }

    fn scene(name: &str) -> (crate::scene::Tmp, Project, EsbuildOptions) {
        let t = crate::scene::Tmp::new(name);
        t.write("tsconfig.json", "{}");
        let project = Project {
            root: t.0.clone(),
            scene_json: serde_json::json!({}),
        };
        let opts = EsbuildOptions {
            production: false,
            entrypoint: t.0.join("src/index.ts"),
            outfile: t.0.join("bin/index.js"),
            tsconfig: t.0.join("tsconfig.json"),
            aliases: Vec::new(),
            externals: Vec::new(),
            unchecked: false,
        };
        (t, project, opts)
    }

    const SHAPES: &str =
        "export interface Shape { sides: number }\nexport const square = { sides: 4 }\n";

    #[test]
    fn the_names_exported_as_undefined_make_one_line_each_once() {
        let shimmed = |names: &[&str]| -> Vec<Shimmed> {
            let each = names.iter().map(|name| Shimmed {
                name: name.to_string(),
                module: "src/shapes.ts".to_string(),
            });
            each.collect()
        };
        let note = shimmed_note(shimmed(&["Shape", "Edge", "Shape"]), false).unwrap();
        assert!(
            note.ends_with(": Edge (src/shapes.ts), Shape (src/shapes.ts)"),
            "{note}"
        );
        assert_eq!(shimmed_note(Vec::new(), false), None);
        assert_eq!(shimmed_note(Vec::new(), true), None);

        // With no type check the line says that a name in it can be a value
        // that is missing.
        let unchecked = shimmed_note(shimmed(&["Shape", "Edge", "Shape"]), true).unwrap();
        assert!(unchecked.contains(": Edge (src/shapes.ts), Shape (src/shapes.ts) "));
        assert!(unchecked.contains("type check"), "{unchecked}");
        assert_eq!(unchecked.lines().count(), 1);

        // A name is a string of the scene's: it cannot move the cursor or
        // start a line, and a long list is cut.
        let forged = shimmed_note(shimmed(&["a\u{1b}[2J\nError: b"]), true).unwrap();
        assert!(
            !forged.contains('\u{1b}') && !forged.contains('\n'),
            "{forged:?}"
        );
        let many: Vec<String> = (0..40).map(|n| format!("T{n:02}")).collect();
        let many: Vec<&str> = many.iter().map(String::as_str).collect();
        let cut = shimmed_note(shimmed(&many), false).unwrap();
        assert!(cut.contains("T07 (src/shapes.ts), and 32 more"), "{cut}");
        assert!(!cut.contains("T08"), "{cut}");
    }

    /// A library that re-exports its interfaces by name, without `type`,
    /// builds as it does with sdk-commands: the bundler's
    /// `[MISSING_EXPORT] "Shape" is not exported by ...` is not the last word.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_type_re_exported_by_name_does_not_stop_the_build() {
        let (t, project, opts) = scene("rolldown-type-re-export");
        t.write("src/shapes.ts", SHAPES);
        t.write("src/lib.ts", "export { Shape, square } from './shapes'\n");
        t.write(
            "src/index.ts",
            "import { Shape, square } from './lib'\nconst s: Shape = square\nexport const sides = s.sides\n",
        );
        run(&project, &opts).await.unwrap();
        let bundle = std::fs::read_to_string(&opts.outfile).unwrap();
        assert!(bundle.contains("sides: 4"), "{bundle}");

        // The other spelling: an import, then an export of the binding, under
        // another name too, after a line that is not ASCII.
        t.write(
            "src/lib.ts",
            "// \u{00e9}\u{1f600} shapes\nimport { Shape as Form, square } from './shapes'\nexport { Form as Shape, square }\n",
        );
        run(&project, &opts).await.unwrap();

        // A file that asks a module for a name that module exports again in
        // that way gets undefined too, whatever language it is written in.
        t.write("src/lib.ts", "export { Shape, square } from './shapes'\n");
        t.write("src/again.js", "export { Shape } from './lib'\n");
        t.write(
            "src/index.ts",
            "import { Shape } from './again'\nimport { square } from './lib'\nexport const sides = [square, Shape]\n",
        );
        run(&project, &opts).await.unwrap();

        // A JavaScript file that asks for a name that is not there is a mistake
        // no type check reports: it stops the build, as it does in esbuild.
        std::fs::remove_file(t.0.join("src/again.js")).unwrap();
        t.write("src/lib.ts", "export { square } from './shapes'\n");
        t.write("src/broken.js", "export { circle } from './shapes'\n");
        t.write(
            "src/index.ts",
            "import { square } from './lib'\nimport { circle } from './broken'\nexport const sides = [square, circle]\n",
        );
        let stopped = run(&project, &opts).await.unwrap_err();
        let rendered = crate::ux::render(&stopped, false, false);
        assert!(rendered.contains("[MISSING_EXPORT]"), "{rendered}");
        assert!(rendered.contains("circle"), "{rendered}");
    }

    /// The asking file is known by its path, whatever that path holds: a
    /// folder named with a colon reads as a line number in the printed frame.
    /// Windows refuses the name.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_asking_file_is_known_by_its_path_not_by_the_printed_frame() {
        let (t, project, opts) = scene("rolldown-type-re-export-colon");
        t.write("src/shapes.ts", SHAPES);
        t.write(
            "src/v1:beta/lib.ts",
            "export { Shape, square } from '../shapes'\n",
        );
        t.write(
            "src/index.ts",
            "import { Shape, square } from './v1:beta/lib'\nconst s: Shape = square\nexport const sides = s.sides\n",
        );
        run(&project, &opts).await.unwrap();
    }

    /// A name a TypeScript file imports and uses is a value, whatever the type
    /// check was told: the build stops on it, as it does in esbuild, and does
    /// not write the name as undefined.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_missing_name_that_is_not_exported_again_stops_the_build() {
        let (t, project, opts) = scene("rolldown-missing-value");
        t.write("src/shapes.ts", SHAPES);
        t.write("src/legacy.js", "export const present = 1\n");
        t.write(
            "src/legacy.d.ts",
            "export declare const present: number\nexport declare const absent: number\n",
        );
        t.write(
            "src/decl.ts",
            "export declare const ghost: number\nexport const real = 1\n",
        );
        let cases = [
            (
                "circle",
                "// @ts-ignore\nimport { circle } from './shapes'\nexport const out = [circle]\n",
            ),
            (
                "absent",
                "import { present, absent } from './legacy'\nexport const out = [present, absent]\n",
            ),
            (
                "ghost",
                "import { ghost, real } from './decl'\nexport const out = [real, ghost]\n",
            ),
            // One name exported again beside one that is used: the second stops it.
            (
                "circle",
                "import { Shape, circle } from './shapes'\nexport { Shape }\nexport const out = [circle]\n",
            ),
        ];
        for (name, index) in cases {
            t.write("src/index.ts", index);
            let _ = std::fs::remove_file(&opts.outfile);
            let stopped = run(&project, &opts).await.unwrap_err();
            let rendered = crate::ux::render(&stopped, false, false);
            assert!(rendered.contains("[MISSING_EXPORT]"), "{name}: {rendered}");
            assert!(
                rendered.contains(&format!("\"{name}\"")),
                "{name}: {rendered}"
            );
            assert!(!rendered.contains("\"Shape\""), "{name}: {rendered}");
            assert!(!opts.outfile.exists(), "{name}: nothing is written");
        }
    }

    /// A build that stops for another reason once the missing names are
    /// exported as undefined reports that reason, and not the names: they
    /// are not what is left to fix.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_second_pass_s_error_is_the_one_reported() {
        let (t, project, opts) = scene("rolldown-second-pass");
        t.write("src/shapes.ts", SHAPES);
        t.write("src/lib.ts", "export { Shape, square } from './shapes'\n");
        t.write(
            "src/index.ts",
            "import { square } from './lib'\nexport const sides = square.sides\n",
        );
        // The bundle cannot be written: its folder is a file. Only a pass
        // that links gets as far as writing.
        t.write("bin", "a file where the folder goes\n");
        let stopped = run(&project, &opts).await.unwrap_err();
        let rendered = crate::ux::render(&stopped, false, false);
        assert!(!rendered.contains("MISSING_EXPORT"), "{rendered}");
        assert!(!rendered.contains("Shape"), "{rendered}");
        let folder = t.0.join("bin").display().to_string();
        assert!(rendered.contains(&folder), "{rendered}");
    }

    /// A first pass that stops on something else too reports that, and leaves
    /// out the names a TypeScript file exports again: they do not stop a build.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_exported_again_names_are_left_out_of_another_error_s_report() {
        let (t, project, opts) = scene("rolldown-first-pass-other");
        t.write("src/shapes.ts", SHAPES);
        t.write("src/lib.ts", "export { Shape, square } from './shapes'\n");
        t.write(
            "src/index.ts",
            "// @ts-ignore\nimport { square, circle } from './lib'\nexport const sides = [square, circle]\n",
        );
        let stopped = run(&project, &opts).await.unwrap_err();
        let rendered = crate::ux::render(&stopped, false, false);
        assert!(rendered.contains("\"circle\""), "{rendered}");
        assert!(!rendered.contains("\"Shape\""), "{rendered}");
        assert_eq!(
            rendered.matches("[MISSING_EXPORT]").count(),
            1,
            "{rendered}"
        );
    }

    #[test]
    fn a_utf16_offset_is_found_in_bytes() {
        let source = "// \u{00e9}\u{1f600}\nimport";
        assert_eq!(byte_offset(source, 0), Some(0));
        // "// " is 3 units, e-acute 1, the emoji 2, the newline 1.
        assert_eq!(byte_offset(source, 7), Some(source.find("import").unwrap()));
        assert_eq!(byte_offset(source, 5), None, "inside the emoji");
        assert_eq!(byte_offset(source, 99), None);
    }
}
