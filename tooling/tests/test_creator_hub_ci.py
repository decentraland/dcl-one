"""Creator Hub e2e selection: what a pull request's changes require, and when the label runs it."""
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('creator_hub_ci', ROOT / 'tooling/creator-hub-ci.py')
ci = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ci)

INSPECTOR = 'apps/creator-hub/packages/inspector/'
E2E = INSPECTOR + 'test/e2e/'
CH = 'apps/creator-hub/packages/creator-hub/'
HIERARCHY_TSX = INSPECTOR + 'src/components/Hierarchy/Hierarchy.tsx'
ALL_SPECS = sorted('test/e2e/' + path.name for path in (ROOT / E2E).glob('*.spec.ts'))


def selection(live=True):
    return {**ci.load_selection(), 'live': live}


def resolve(*changed, live=True):
    return ci.resolve(list(changed), selection(live), ci.e2e_importers())


PUSHED_AT = '2026-11-24T12:00:00Z'


def pull_request(*changed, labels=(), action='opened', labelled_at=None, event_at=PUSHED_AT, read_labels=None):
    return ci.plan('pull_request', action, list(changed), read_labels or (lambda: (list(labels), labelled_at)),
                   selection(), ci.e2e_importers(), event_at=event_at)


def unreadable_labels():
    raise subprocess.CalledProcessError(1, ['gh', 'api'])


def labels_never_read():
    raise AssertionError('the labels were read')


def tracked_files():
    return subprocess.check_output(['git', 'ls-files', '--cached', '--others', '--exclude-standard'], cwd=ROOT,
                                   text=True).splitlines()


def library_project(tsconfig, files=None):
    """The TypeScript files of `files` (the tracked ones by default) a project lists: its `files`, and the `include` and
    `exclude` it extends. TypeScript reads no other kind of file from an included folder."""
    config = json.loads(tsconfig.read_text())
    base_path = (tsconfig.parent / config['extends']).resolve()
    base = json.loads(base_path.read_text())

    def patterns(entries, directory):
        found = []
        for entry in entries:
            path = os.path.relpath((directory / entry).resolve(), ROOT)
            found.append(f'{path}/**' if (ROOT / path).is_dir() else path)
        return found

    listed = patterns(config.get('files', []), tsconfig.parent) + patterns(base['include'], base_path.parent)
    excluded = ['!' + pattern for pattern in patterns(base.get('exclude', []), base_path.parent)]
    sources = [path for path in (tracked_files() if files is None else files) if path.endswith(('.ts', '.tsx'))]
    return set(ci.paths.matching_paths(sources, listed + excluded))


def library_imports(sources, aliases):
    """The library TypeScript files `sources` import, directly or through other library files."""
    pending = [path for path in sources if not re.search(r'\.(test|spec)\.', path.name)]
    seen = set(pending)
    reached = set()
    while pending:
        source = pending.pop()
        for spec in re.findall(r"""(?:from|import)\s*\(?\s*['"]([^'"]+)['"]""", source.read_text()):
            alias = next((prefix for prefix in aliases if spec == prefix or spec.startswith(prefix)), None)
            if alias:
                base = aliases[alias] / spec[len(alias):]
            elif spec.startswith('.'):
                base = source.parent / spec
            else:
                continue
            found = next((candidate.resolve() for candidate in
                          (base, *(Path(f'{base}{suffix}') for suffix in
                                   ('.ts', '.tsx', '/index.ts', '/index.tsx')))
                          if candidate.is_file() and candidate.suffix in ('.ts', '.tsx')), None)
            if found and found not in seen and ROOT / 'library' in found.parents:
                seen.add(found)
                pending.append(found)
                reached.add((found.relative_to(ROOT).as_posix(), source.name))
    return reached


LIBRARY_ALIASES = {'@shop/': ROOT / 'library/shop', '@web-core/': ROOT / 'library/web-core',
                   '@catalyst-api/': ROOT / 'library/catalyst-api', '@dcl/one-ui': ROOT / 'library/ui/index.ts'}


# What the Inspector's build.js resolves by name to one library stylesheet.
LIBRARY_STYLESHEETS = {
    '@dcl/one-ui/foundations.css': ROOT / 'library/ui/foundations/foundations.css',
    '@dcl/one-ui/text-styles.module.css': ROOT / 'library/ui/foundations/typography/text-styles.module.css'}
STYLES = ('.css', '.scss', '.sass', '.less')
QUOTED = r"""'[^'\n]*'|"[^"\n]*"|`[^`]*`"""


def without_comments(path):
    comment = r'/\*.*?\*/' if path.suffix in STYLES else r'/\*.*?\*/|//[^\n]*'
    return re.sub(f'({QUOTED})|{comment}', lambda found: found[1] or ' ', path.read_text(), flags=re.DOTALL)


def one_ui_sources(name):
    """The files that define `name` for the public `@dcl/one-ui` entry: the one its named export points at, or the
    foundations files that export it. Empty for a name the entry takes from anywhere else, or renames: a change to the
    entry alone could then hand the Inspector another component."""
    ui = ROOT / 'library/ui'
    for names, target in re.findall(r"export (?:type )?\{([^}]*)\} from '\./([^']+)'", (ui / 'index.ts').read_text()):
        entries = [entry.split() for entry in names.split(',') if entry.strip()]
        if any(entry[-1] == name for entry in entries):
            if any(entry[-1] == name and 'as' in entry[:-1] for entry in entries):
                return []
            return [path for path in (ui / f'{target}{suffix}' for suffix in ('.ts', '.tsx', '/index.ts'))
                    if path.is_file()]
    exported = re.compile(rf'^export (?:(?:const|function|type|interface) {name}\b|(?:type )?\{{[^}}]*\b{name}\b)',
                          re.MULTILINE)
    return [path for path in (ui / 'foundations').rglob('*.ts*')
            if not re.search(r'\.(test|spec|figma)\.', path.name) and exported.search(path.read_text())]


def library_uses(source):
    """The library files `source`, a script or a stylesheet, takes in, and what it takes in a form this check cannot
    follow to a file."""
    text = without_comments(source)
    files, unknown = set(), set()
    if source.suffix in STYLES:
        target = r"""(?:('[^']*'|"[^"]*")|([^'"()\s;]+))"""
        specs = [quoted[1:-1] or bare for quoted, bare in re.findall(
            r'(?:@(?:import|use|forward)\s+(?:url\(\s*)?|\bfrom\s+|\burl\(\s*)' + target, text)]
        named = []
    else:
        named = re.findall(r"""\b(?:import|export)\s+(?:type\s+)?\{([^{}]*)\}\s*from\s*['"]@dcl/one-ui['"]""", text)
        for name in (re.sub(r'^type\s+', '', entry.strip()).split()[0] for names in named
                     for entry in names.split(',') if entry.strip()):
            found = one_ui_sources(name)
            files.update(found)
            if not found:
                unknown.add(name)
        specs = [quoted[1:-1] for quoted in re.findall(QUOTED, text)]
    if specs.count('@dcl/one-ui') > len(named):
        unknown.add('@dcl/one-ui other than by a list of names')
    for spec in specs:
        spec = spec.removeprefix('~')
        if spec in LIBRARY_STYLESHEETS:
            files.add(LIBRARY_STYLESHEETS[spec])
        elif spec.startswith(('@dcl/one-ui/', '@shop/', '@web-core/', '@catalyst-api/')):
            unknown.add(spec)
        elif re.match(r'\.\.?(/|$)', spec) or source.suffix in STYLES and ':' not in spec:
            base = Path(os.path.normpath(source.parent / spec.split('?')[0].split('#')[0]))
            if ROOT / 'library' in base.parents:
                found = next((path for path in (base, *(Path(f'{base}{suffix}') for suffix in
                                                        ('.ts', '.tsx', '/index.ts', '/index.tsx')))
                              if path.is_file()), None)
                files.update([found] if found else [])
                if not found and not base.is_dir():
                    unknown.add(base.relative_to(ROOT).as_posix())
    return files, unknown


def missing_release_paths(sources, change_path):
    """What `sources` take from the library, directly or through its files, that no path of `change_path` covers."""
    pending = [path for path in sources if not re.search(r'\.(test|spec)\.', path.name)]
    seen, missing = set(pending), set()
    while pending:
        files, unknown = library_uses(pending.pop())
        missing |= unknown
        for path in files - seen:
            seen.add(path)
            name = path.relative_to(ROOT).as_posix()
            if not any(name == listed or name.startswith(listed + '/') for listed in change_path):
                missing.add(name)
            elif path.suffix in ('.ts', '.tsx', *STYLES):
                pending.append(path)
    return missing


class SelectionTest(unittest.TestCase):

    def test_an_inspector_stylesheet_requires_no_e2e(self):
        got = resolve(INSPECTOR + 'src/components/Hierarchy/Hierarchy.css')
        self.assertEqual((got.inspector, got.offline, got.live), (set(), False, False))

    def test_a_creator_hub_stylesheet_requires_the_offline_suite(self):
        got = resolve(CH + 'renderer/src/components/SignInCard/styles.css')
        self.assertEqual((got.inspector, got.offline, got.live), (set(), True, False))

    def test_unit_tests_and_docs_require_no_e2e(self):
        got = resolve(INSPECTOR + 'src/lib/sdk/engine.spec.ts', CH + 'renderer/src/lib/deploy.spec.ts',
                      'apps/creator-hub/docs/testing.md')
        self.assertEqual((got.inspector, got.offline, got.live), (set(), False, False))

    def test_inspector_source_requires_its_whole_suite_and_the_offline_suite_that_loads_it(self):
        for path in (HIERARCHY_TSX, 'apps/creator-hub/packages/asset-packs/src/definitions.ts'):
            with self.subTest(path=path):
                got = resolve(path)
                self.assertEqual((got.inspector, got.offline, got.live), (ci.ALL, True, False))

    def test_a_spec_runs_itself(self):
        self.assertEqual(resolve(E2E + 'Transform.spec.ts').inspector, {'test/e2e/Transform.spec.ts'})

    def test_a_page_object_runs_the_specs_that_import_it(self):
        self.assertEqual(
            resolve(E2E + 'pageObjects/Transform.ts').inspector,
            {'test/e2e/Transform.spec.ts', 'test/e2e/Terrain.spec.ts'},
        )

    def test_a_helper_runs_the_specs_that_reach_it_through_page_objects(self):
        got = resolve(E2E + 'utils/sleep.ts').inspector
        self.assertIn('test/e2e/Transform.spec.ts', got)
        self.assertIn('test/e2e/MobileHud.spec.ts', got)

    def test_the_shared_fixture_runs_the_whole_suite(self):
        self.assertEqual(resolve(E2E + 'fixtures.ts').inspector, set(ALL_SPECS))

    def test_an_e2e_file_no_spec_imports_runs_the_whole_suite(self):
        self.assertEqual(resolve(E2E + 'types.d.ts').inspector, ci.ALL)

    def test_bundle_inputs_run_the_whole_inspector_suite(self):
        for path in (INSPECTOR + 'build.js', INSPECTOR + 'package.json', 'apps/creator-hub/pnpm-lock.yaml'):
            with self.subTest(path=path):
                self.assertEqual(resolve(path).inspector, ci.ALL)

    def test_inspector_bundle_inputs_also_require_the_offline_suite(self):
        for path in (INSPECTOR + 'build.js', INSPECTOR + 'package.json', INSPECTOR + 'bevy-agent-realm.js'):
            with self.subTest(path=path):
                got = resolve(path)
                self.assertEqual((got.inspector, got.offline, got.live), (ci.ALL, True, False))

    def test_creator_hub_source_requires_only_the_offline_suite(self):
        got = resolve(CH + 'renderer/src/components/Home/Home.tsx')
        self.assertEqual((got.inspector, got.offline, got.live), (set(), True, False))

    def test_deployment_code_requires_the_live_and_offline_suites(self):
        for path in (CH + 'renderer/src/modules/store/deployment/slice.ts', CH + 'main/src/modules/cli.ts',
                     CH + 'e2e/pages/PublishModal.ts'):
            with self.subTest(path=path):
                got = resolve(path)
                self.assertEqual((got.inspector, got.offline, got.live), (set(), True, True))

    def test_with_live_off_deploy_changes_require_only_the_offline_suite(self):
        for path in (CH + 'renderer/src/modules/store/deployment/slice.ts', 'apps/creator-hub/pnpm-lock.yaml'):
            with self.subTest(path=path):
                got = resolve(path, live=False)
                self.assertEqual((got.offline, got.live), (True, False))

    def test_the_app_build_scripts_require_the_offline_suite(self):
        for path in ('apps/creator-hub/scripts/rolldown.js', 'apps/creator-hub/scripts/rolldown-env.js'):
            with self.subTest(path=path):
                got = resolve(path)
                self.assertEqual((got.creator_hub, got.offline), (True, True))

    def test_library_files_neither_bundle_reaches_require_no_e2e(self):
        for path in ('library/shop/checkout/chain/metatx.ts', 'library/shop/checkout/chain/contracts.ts',
                     'library/shop/cart/splitPlan.ts', 'library/shop/model/purchase.ts',
                     'library/web-core/catalyst/backpack.ts', 'library/web-core/auth/identity.ts'):
            with self.subTest(path=path):
                got = resolve(path)
                self.assertEqual((got.creator_hub, got.inspector, got.offline, got.live), (True, set(), False, False))

    def test_the_ui_foundations_the_inspector_bundles_require_its_suite(self):
        got = resolve('library/ui/foundations/index.ts')
        self.assertEqual((got.inspector, got.offline), (ci.ALL, True))

    def test_what_the_live_specs_run_on_requires_the_live_suite(self):
        for path in ('apps/creator-hub/patches/@dcl__sdk-commands@7.29.0.patch', CH + 'playwright.config.ts',
                     CH + 'e2e/fixtures.ts', CH + 'e2e/helpers/app.ts', CH + 'e2e/pages/EditorPage.ts',
                     CH + 'e2e/pages/ScenesPage.ts', CH + 'e2e/pages/Auth.ts', 'apps/creator-hub/pnpm-lock.yaml',
                     'apps/creator-hub/Makefile', '.github/workflows/creator-hub-e2e.yml'):
            with self.subTest(path=path):
                got = resolve(path)
                self.assertEqual((got.offline, got.live), (True, True))

    def test_a_component_shared_by_both_bundles_requires_both_suites(self):
        for path in (CH + 'renderer/src/atoms/Alert.tsx', 'library/ui/components/Tooltip/Tooltip.tsx',
                     'library/ui/components/Button/Button.tsx', 'library/ui/index.ts', 'library/shop/land/tiles.ts'):
            with self.subTest(path=path):
                got = resolve(path)
                self.assertEqual((got.inspector, got.offline), (ci.ALL, True))

    def test_the_shared_library_manifest_requires_both_suites(self):
        got = resolve('library/ui/package.json')
        self.assertEqual((got.inspector, got.offline), (ci.ALL, True))

    def test_outside_the_creator_hub_nothing_is_required(self):
        got = resolve('services/catalyst/src/main.rs', 'library/ui/apps/hud/index.ts')
        self.assertEqual((got.creator_hub, got.inspector, got.offline, got.live), (False, set(), False, False))

    def test_the_planner_and_its_inputs_count_as_creator_hub_changes(self):
        for path in ('tooling/creator-hub-ci.py', 'apps/creator-hub/e2e-selection.json',
                     '.github/workflows/creator-hub-e2e.yml', 'library/web-core/site.ts'):
            with self.subTest(path=path):
                self.assertTrue(resolve(path).creator_hub)


class PlanTest(unittest.TestCase):

    def test_not_required_passes_the_status(self):
        out = pull_request(INSPECTOR + 'src/App.css')
        self.assertEqual((out['required'], out['run'], out['state']), ('false', 'false', 'success'))

    def test_required_without_the_label_leaves_the_status_pending_and_runs_nothing(self):
        out = pull_request(E2E + 'Transform.spec.ts')
        self.assertEqual((out['required'], out['run'], out['state']), ('true', 'false', 'pending'))
        self.assertIn('add label ci:creator-hub-e2e', out['description'])

    def test_the_label_runs_what_is_required(self):
        out = pull_request(E2E + 'Transform.spec.ts', labels=['ci:creator-hub-e2e'])
        self.assertEqual((out['run'], out['state'], out['inspector-specs']),
                         ('true', 'pending', 'test/e2e/Transform.spec.ts'))
        self.assertEqual((out['creator-hub-offline'], out['creator-hub-live']), ('false', 'false'))

    def test_the_label_runs_the_live_tier_for_a_deploy_change(self):
        out = pull_request(CH + 'renderer/src/modules/store/deployment/slice.ts', labels=['ci:creator-hub-e2e'])
        self.assertEqual((out['inspector'], out['creator-hub-offline'], out['creator-hub-live']),
                         ('false', 'true', 'true'))

    def test_the_label_keeps_the_live_tier_off_for_other_app_changes(self):
        out = pull_request(CH + 'renderer/src/components/Home/Home.tsx', labels=['ci:creator-hub-e2e'])
        self.assertEqual((out['creator-hub-offline'], out['creator-hub-live']), ('true', 'false'))

    def test_a_push_takes_off_a_label_added_before_it(self):
        out = pull_request(E2E + 'Transform.spec.ts', labels=['ci:creator-hub-e2e'], action='synchronize',
                           labelled_at='2026-11-24T11:59:00Z')
        self.assertEqual((out['run'], out['state'], out['remove-label']), ('false', 'pending', 'true'))

    def test_a_label_added_after_the_push_runs_even_before_the_run_reads_it(self):
        out = pull_request(E2E + 'Transform.spec.ts', labels=['ci:creator-hub-e2e'], action='synchronize',
                           labelled_at='2026-11-24T12:00:05Z')
        self.assertEqual((out['run'], out['remove-label']), ('true', 'false'))

    def test_a_label_added_in_the_same_second_as_the_push_comes_off(self):
        out = pull_request(E2E + 'Transform.spec.ts', labels=['ci:creator-hub-e2e'], action='synchronize',
                           labelled_at=PUSHED_AT)
        self.assertEqual((out['run'], out['remove-label']), ('false', 'true'))

    def test_a_label_with_no_known_time_comes_off_after_a_push(self):
        out = pull_request(E2E + 'Transform.spec.ts', labels=['ci:creator-hub-e2e'], action='synchronize')
        self.assertEqual((out['run'], out['remove-label']), ('false', 'true'))

    def test_reopening_takes_off_a_label_added_before_it(self):
        out = pull_request(E2E + 'Transform.spec.ts', labels=['ci:creator-hub-e2e'], action='reopened',
                           labelled_at='2026-11-24T11:59:00Z')
        self.assertEqual((out['run'], out['state'], out['remove-label']), ('false', 'pending', 'true'))

    def test_a_spec_name_unsafe_for_the_shell_runs_the_whole_suite(self):
        for name in ('test/e2e/a;b.spec.ts', 'test/e2e/a b.spec.ts', 'test/e2e/$(id).spec.ts'):
            with self.subTest(name=name):
                path = E2E + name.removeprefix('test/e2e/')
                out = ci.plan('pull_request', 'opened', [path], lambda: (['ci:creator-hub-e2e'], None),
                              selection(), {path: {name}})
                self.assertEqual((out['inspector'], out['inspector-specs']), ('true', ''))

    def test_no_output_carries_a_newline_from_a_file_name(self):
        path = E2E + 'a\nrun=true.spec.ts'
        out = pull_request(path, labels=['ci:creator-hub-e2e'])
        out.pop('rows')
        self.assertFalse([key for key, value in out.items() if '\n' in value])

    def test_the_whole_suite_passes_no_spec_filter(self):
        out = pull_request(INSPECTOR + 'build.js', labels=['ci:creator-hub-e2e'])
        self.assertEqual((out['inspector'], out['inspector-specs']), ('true', ''))

    def test_the_description_fits_a_commit_status(self):
        out = pull_request(INSPECTOR + 'build.js', CH + 'renderer/src/lib/deploy.ts')
        self.assertLessEqual(len(out['description']), 140)

    def test_main_runs_everything(self):
        for event in ('push', 'workflow_dispatch'):
            with self.subTest(event=event):
                out = ci.plan(event, '', [], labels_never_read, selection(), ci.e2e_importers())
                self.assertEqual((out['creator-hub'], out['run'], out['inspector'], out['inspector-specs'],
                                  out['creator-hub-offline'], out['creator-hub-live']),
                                 ('true', 'true', 'true', '', 'true', 'true'))

    def test_with_live_off_main_runs_every_suite_but_live(self):
        out = ci.plan('push', '', [], labels_never_read, selection(live=False), ci.e2e_importers())
        self.assertEqual((out['inspector'], out['creator-hub-offline'], out['creator-hub-live']),
                         ('true', 'true', 'false'))

    def test_outside_the_creator_hub_the_status_passes_without_reading_the_labels(self):
        out = pull_request('services/catalyst/src/main.rs', read_labels=labels_never_read)
        self.assertEqual((out['creator-hub'], out['state']), ('false', 'success'))

    def test_only_a_smart_item_change_runs_the_version_check(self):
        item = 'apps/creator-hub/packages/asset-packs/packs/smart_items/assets/bell/Bell.ts'
        for path, runs in ((item, 'true'), ('tooling/smart-item-version-check.py', 'true'),
                           ('apps/creator-hub/packages/asset-packs/src/types.ts', 'false'),
                           ('services/catalyst/src/main.rs', 'false')):
            with self.subTest(path=path):
                self.assertEqual(pull_request(path)['smart-items'], runs)

    def test_a_push_to_main_runs_the_version_check(self):
        for event, runs in (('push', 'true'), ('workflow_dispatch', 'false')):
            with self.subTest(event=event):
                out = ci.plan(event, '', [], labels_never_read, selection(), ci.e2e_importers())
                self.assertEqual(out['smart-items'], runs)

    def test_labels_the_api_cannot_read_count_as_no_label(self):
        out = pull_request(E2E + 'Transform.spec.ts', action='synchronize', read_labels=unreadable_labels)
        self.assertEqual((out['required'], out['run'], out['state'], out['remove-label']),
                         ('true', 'false', 'pending', 'false'))


class SelectionFileTest(unittest.TestCase):

    def test_every_library_file_the_renderer_typechecks_requires_the_offline_suite(self):
        outside = sorted(path for path in library_project(ROOT / CH / 'renderer/tsconfig.library.json')
                         if not path.startswith('apps/creator-hub/'))
        self.assertTrue(outside)
        for path in outside:
            with self.subTest(path=path):
                got = resolve(path)
                self.assertEqual((got.creator_hub, got.offline), (True, True))

    def test_a_library_project_lists_only_the_typescript_of_an_included_folder(self):
        button = 'library/ui/components/Button/'
        listed = library_project(ROOT / CH / 'renderer/tsconfig.library.json',
                                 [button + name for name in ('Button.tsx', 'README.md', 'Button.module.css')])
        self.assertEqual(listed, {button + 'Button.tsx'})

    def test_every_library_file_the_renderer_imports_is_in_its_library_project(self):
        renderer = ROOT / CH / 'renderer'
        project = library_project(renderer / 'tsconfig.library.json')
        reached = library_imports((renderer / 'src').rglob('*.ts*'), LIBRARY_ALIASES)
        self.assertTrue(reached, 'no library file reached')
        for path, importer in sorted(reached):
            with self.subTest(imported=path, by=importer):
                self.assertIn(path, project)

    def test_every_library_file_the_inspector_imports_requires_its_whole_suite(self):
        inspector = ROOT / INSPECTOR
        reached = library_imports((inspector / 'src').rglob('*.ts*'), LIBRARY_ALIASES)
        self.assertIn('library/ui/index.ts', {path for path, _ in reached})
        for path, importer in sorted(reached):
            with self.subTest(imported=path, by=importer):
                got = resolve(path)
                self.assertEqual((got.inspector, got.offline), (ci.ALL, True))

    def test_the_inspector_release_paths_cover_what_it_uses_from_the_library(self):
        workflow = (ROOT / '.github/workflows/creator-hub-inspector.yml').read_text()
        change_path = re.search(r'^ +change_path: "([^"]+)"$', workflow, re.MULTILINE)[1].split()
        sources = [path for folder in (INSPECTOR + 'src', CH + 'renderer/src/atoms')
                   for path in (ROOT / folder).rglob('*') if path.suffix in ('.ts', '.tsx', *STYLES)]
        self.assertEqual(missing_release_paths(sources, change_path), set())
        for path in ('library/ui/foundations', 'library/ui/components/Tooltip'):
            with self.subTest(removed=path):
                self.assertTrue(missing_release_paths(sources, [kept for kept in change_path if kept != path]))

    def test_a_library_file_outside_the_inspector_release_paths_is_reported(self):
        release = ['library/ui/foundations', 'library/ui/components/Tooltip']
        button = 'library/ui/components/Button/Button.tsx'
        styles = 'library/ui/components/Button/Button.module.css'
        whole = '@dcl/one-ui other than by a list of names'
        read_text = Path.read_text
        for name, text, missing in (
                ('Source.tsx', "import { GeneralMenu, type TooltipProps, Tooltip as Tip } from '@dcl/one-ui';", None),
                ('Source.tsx', "// import { Button } from '@dcl/one-ui';", None),
                ('Source.tsx', "import {\n  GeneralMenu,\n  Button,\n} from '@dcl/one-ui';", button),
                ('Source.tsx', "export { /* editor */ Button as EditorButton } from '@dcl/one-ui';", button),
                ('Source.tsx', "import { SearchBar } from '@dcl/one-ui';", 'SearchBar'),
                ('Source.tsx', "import * as ui from '@dcl/one-ui';", whole),
                ('Source.tsx', "export * from '@dcl/one-ui';", whole),
                ('Source.tsx', "const button = import('@dcl/one-ui').then(ui => ui.Button);", whole),
                ('Source.tsx', "import { money } from '@shop/model/money';", '@shop/model/money'),
                ('source.css', "@import '@dcl/one-ui/foundations.css';", None),
                ('source.css', "/* @import 'LIBRARY/ui/components/Button/Button.module.css'; */", None),
                ('source.css', "@import 'LIBRARY/ui/components/Button/Button.module.css';", styles),
                ('source.css', "@import url(LIBRARY/ui/components/Button/Button.module.css);", styles),
                ('source.css', ".a { composes: root from 'LIBRARY/ui/components/Button/Button.module.css'; }", styles),
                ('source.css', "@import '@dcl/one-ui/other.css';", '@dcl/one-ui/other.css')):
            source = ROOT / INSPECTOR / 'src' / name
            text = text.replace('LIBRARY', os.path.relpath(ROOT / 'library', source.parent))
            with self.subTest(text=text), mock.patch.object(
                    Path, 'read_text', lambda path, *args, **kwargs:
                    text if path == source else read_text(path, *args, **kwargs)):
                self.assertEqual(missing_release_paths([source], release), {missing} if missing else set())

    def test_what_a_released_library_file_takes_in_is_followed(self):
        tooltip = ROOT / 'library/ui/components/Tooltip/Tooltip.tsx'
        button = 'library/ui/components/Button/Button.module.css'
        text = Path.read_text
        for name, added in (
                ('Tooltip.tsx', "\nimport '../Button/Button.module.css'"),
                ('Tooltip.module.css', "\n@import '../Button/Button.module.css';")):
            with self.subTest(name=name), mock.patch.object(
                    Path, 'read_text', lambda path, *args, **kwargs:
                    text(path, *args, **kwargs) + (added if path.name == name else '')):
                self.assertEqual(missing_release_paths([tooltip], ['library/ui/components/Tooltip']), {button})

    def test_a_name_the_public_entry_renames_is_reported(self):
        text = Path.read_text
        with mock.patch.object(Path, 'read_text', lambda path, *args, **kwargs: text(path, *args, **kwargs) + (
                "\nexport { GeneralEdit as GeneralMenu } from './foundations'\n"
                if path == ROOT / 'library/ui/index.ts' else '')):
            self.assertEqual(one_ui_sources('GeneralMenu'), [])
            self.assertTrue(one_ui_sources('GeneralAdd'))

    def test_every_file_the_live_specs_import_requires_the_live_suite(self):
        e2e = ROOT / CH / 'e2e'
        pending = [*(e2e / 'setup').rglob('*.ts'), *(spec for spec in (e2e / 'specs').glob('*.spec.ts')
                                                    if "'@live'" in spec.read_text())]
        self.assertTrue(pending)
        seen = set(pending)
        while pending:
            source = pending.pop()
            with self.subTest(file=source.relative_to(ROOT).as_posix()):
                got = resolve(source.relative_to(ROOT).as_posix())
                self.assertTrue(got.live)
            for spec in re.findall(r"""(?:from|import)\s*\(?\s*['"](\.[^'"]*)['"]""", source.read_text()):
                base = source.parent / spec
                found = next((candidate.resolve() for candidate in
                              (base, *(Path(f'{base}{suffix}') for suffix in ('.ts', '.tsx', '/index.ts')))
                              if candidate.is_file() and candidate.suffix in ('.ts', '.tsx')), None)
                if found and found not in seen:
                    seen.add(found)
                    pending.append(found)

    def test_the_push_filter_lists_exactly_the_creator_hub_paths(self):
        workflow = (ROOT / '.github/workflows/creator-hub-ci.yml').read_text()
        push = workflow.split('  push:\n', 1)[1].split('  pull_request:', 1)[0]
        listed = re.findall(r"^      - '([^']+)'$", push, re.MULTILINE)
        self.assertEqual(listed, ci.load_selection()['creator-hub'])

    def test_every_pattern_names_a_tracked_file(self):
        tracked = tracked_files()
        for name, patterns in ci.patterns(ci.load_selection()):
            for pattern in patterns:
                if pattern.startswith('!'):
                    continue
                with self.subTest(list=name, pattern=pattern):
                    self.assertTrue(ci.paths.matching_paths(tracked, [pattern]), pattern)


if __name__ == '__main__':
    unittest.main()
