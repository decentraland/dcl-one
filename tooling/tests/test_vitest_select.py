"""Tests for symbol-aware barrel-piercing Vitest test selection."""
import importlib.util
import io
import os
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]


def load_selector():
    spec = importlib.util.spec_from_file_location("vitest_select", ROOT / "tooling/vitest-select.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


VS = load_selector()


def write_tree(root, files):
    for rel, content in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")


class VitestSelectTests(unittest.TestCase):
    def test_pierces_pure_barrel_and_nested_export_star(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "library/ui/index.ts": (
                    "export * from './foundations'\n"
                    "export { Alpha } from './components/Alpha'\n"
                    "export * from './components/Beta'\n"
                ),
                "library/ui/foundations/index.ts": "export * from './icons'\n",
                "library/ui/foundations/icons/index.ts": (
                    "const registry = {};\n"
                    "export function Icon() { return registry; }\n"
                ),
                "library/ui/components/Alpha.tsx": "export function Alpha() { return 1; }\n",
                "library/ui/components/Beta.tsx": "export function Beta() { return 2; }\n",
                "library/ui/components/Alpha.test.tsx": "import { Alpha } from '../index'\n",
                "library/ui/components/Beta.test.tsx": "import { Beta } from '../index'\n",
                "library/ui/components/Icon.test.tsx": "import { Icon } from '@dcl/one-ui'\n",
                "apps/sites/src/useAlpha.test.tsx": "import { Alpha } from '@dcl/one-ui'\n",
                "apps/sites/src/useBeta.test.tsx": "import { Beta } from '@dcl/one-ui'\n",
                "apps/sites/src/useIcon.test.tsx": "import { Icon } from '@dcl/one-ui'\n",
                "apps/sites/src/wild.test.tsx": "import * as ui from '@dcl/one-ui'\n",
            })

            res_ui = VS.select_tests("ui", ["library/ui/components/Alpha.tsx"], (), root)
            self.assertEqual(res_ui["mode"], "selected")
            self.assertEqual(res_ui["tests"], ["components/Alpha.test.tsx"])

            res_sites = VS.select_tests("sites", ["library/ui/components/Alpha.tsx"], (), root)
            self.assertEqual(res_sites["mode"], "selected")
            self.assertEqual(res_sites["tests"], ["src/useAlpha.test.tsx", "src/wild.test.tsx"])

            # Editing the barrel itself selects every consumer of the barrel.
            res_barrel = VS.select_tests("ui", ["library/ui/index.ts"], (), root)
            self.assertEqual(res_barrel["mode"], "full")

    def test_non_pure_barrel_fails_open_to_all_barrel_importers(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "library/ui/index.ts": (
                    "console.log('side effect');\n"
                    "export { Alpha } from './components/Alpha'\n"
                    "export { Beta } from './components/Beta'\n"
                ),
                "library/ui/components/Alpha.tsx": "export function Alpha() { return 1; }\n",
                "library/ui/components/Beta.tsx": "export function Beta() { return 2; }\n",
                "library/ui/components/Alpha.test.tsx": "import { Alpha } from '../index'\n",
                "library/ui/components/Beta.test.tsx": "import { Beta } from '../index'\n",
                "library/ui/components/Other.test.tsx": "export const x = 1;\n",
                "library/ui/components/Other2.test.tsx": "export const y = 2;\n",
            })
            res = VS.select_tests("ui", ["library/ui/components/Alpha.tsx"], (), root)
            self.assertEqual(res["mode"], "selected")
            self.assertEqual(res["tests"], ["components/Alpha.test.tsx", "components/Beta.test.tsx"])

    def test_fail_open_guards(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "apps/sites/src/a.ts": "export const a = 1;\n",
                "apps/sites/src/a.test.ts": "import { a } from './a'\n",
            })
            self.assertEqual(VS.select_tests("sites", ["apps/sites/src/a.ts"], (), root, event="push")["mode"], "full")
            self.assertEqual(VS.select_tests("sites", ["apps/sites/src/a.ts"], (), root, full_label=True)["mode"], "full")
            self.assertEqual(VS.select_tests("sites", ["apps/sites/vitest.config.ts"], (), root)["mode"], "full")
            self.assertEqual(VS.select_tests("sites", ["apps/sites/src/a.ts"], ["apps/sites/src/a.ts"], root)["mode"], "full")
            self.assertEqual(VS.select_tests("sites", ["apps/sites/src/data.json"], (), root)["mode"], "full")
            # No frontend file names this backend path.
            self.assertEqual(VS.select_tests("sites", ["services/catalyst/src/lib.rs"], (), root)["mode"], "none")
            # Markdown in scope may be read by a test (the figma docs tests read SKILL.md).
            self.assertEqual(VS.select_tests("sites", ["apps/sites/README.md"], (), root)["mode"], "full")

    def test_global_inputs_outside_watched_folders_run_the_full_suite(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {"apps/sites/src/a.ts": "export const a = 1;\n"})
            for suite in ("sites", "play", "ui"):
                for path in ("flake.lock", "flake.nix", "tooling/vitest-select.py"):
                    self.assertEqual(VS.select_tests(suite, [path], (), root)["mode"], "full", (suite, path))
            for suite in ("sites", "play"):
                for path in ("tooling/dev-ci.py", ".github/workflows/development.yml"):
                    self.assertEqual(VS.select_tests(suite, [path], (), root)["mode"], "full", (suite, path))
            self.assertEqual(VS.select_tests("ui", [".github/workflows/ui-library.yml"], (), root)["mode"], "full")
            self.assertEqual(VS.select_tests("ui", [".github/workflows/ui-library-key-scan.yml"], (), root)["mode"], "full")
            self.assertEqual(VS.select_tests("ui", [".gitattributes"], (), root)["mode"], "full")
            self.assertEqual(VS.select_tests("sites", ["rendering/bevy-explorer/source/src/main.rs"], (), root)["mode"], "none")

    def test_suite_tests_follow_the_vitest_projects(self):
        sites = lambda rel: VS.is_suite_test("sites", rel)
        self.assertTrue(sites("apps/sites/src/a.test.ts"))
        self.assertTrue(sites("apps/sites/scripts/boundaries.test.ts"))
        self.assertTrue(sites("apps/sites/scripts/serve/upstream.test.mts"))
        self.assertTrue(sites("apps/sites/vite.config.test.ts"))
        self.assertFalse(sites("apps/sites/src/a.browser.test.ts"))
        self.assertFalse(sites("apps/sites/test/e2e/flow.test.ts"))
        self.assertFalse(sites("library/ui/components/A/A.test.tsx"))
        play = lambda rel: VS.is_suite_test("play", rel)
        self.assertTrue(play("apps/bevy-explorer/src/play/test/a.test.ts"))
        self.assertTrue(play("library/ui/apps/hud/test/hosted/a.test.tsx"))
        self.assertTrue(play("library/ui/apps/shop/checkout/lib/a.test.ts"))
        self.assertFalse(play("apps/bevy-explorer/src/play/test/browser/a.browser.test.ts"))
        self.assertFalse(play("library/ui/components/A/A.test.tsx"))
        ui = lambda rel: VS.is_suite_test("ui", rel)
        self.assertTrue(ui("library/ui/test/button-contrast.build.test.ts"))
        self.assertTrue(ui("library/ui/apps/hud/a.test.tsx"))
        self.assertTrue(ui("library/ui/figma/review/test/a.dom.test.tsx"))
        self.assertFalse(ui("library/ui/figma/review/test/a.test.ts"))
        self.assertFalse(ui("library/ui/apps/hud/test/hosted/a.test.tsx"))
        self.assertFalse(ui("library/ui/test/consumer/a.test.tsx"))
        self.assertFalse(ui("library/ui/apps/shop/checkout/a.test.ts"))

    def test_suite_test_globs_match_the_vitest_configs(self):
        # The globs are copied from each config; a config edit that changes them must change SUITES too.
        configs = {
            "sites": "apps/sites/vitest.config.ts",
            "play": "apps/bevy-explorer/src/play/vitest.config.ts",
            "ui": "library/ui/vitest.config.ts",
        }
        for suite, config in configs.items():
            text = (ROOT / config).read_text(encoding="utf-8")
            for includes, excludes, *project_dir in VS.SUITES[suite]["tests"]:
                for glob in (*includes, *excludes):
                    if glob in ("**/node_modules/**", "**/*.{test,spec}.?(c|m)[jt]s?(x)"):
                        continue  # Vitest defaults
                    self.assertTrue(f'"{glob}"' in text or f"'{glob}'" in text, (suite, glob))

    def test_vitest_config_globs_are_known_to_the_selector(self):
        # A new include or exclude in a config must reach SUITES, or its tests would never be selected.
        configs = {
            "sites": "apps/sites/vitest.config.ts",
            "play": "apps/bevy-explorer/src/play/vitest.config.ts",
            "ui": "library/ui/vitest.config.ts",
        }
        left_out = {
            # The browser projects, which `pnpm test` leaves out.
            "src/**/*.browser.test.ts",
            "test/**/*.browser.test.ts",
            # Benchmarks (`vitest bench`), not tests.
            "components/**/*.bench.ts",
            "apps/hud/**/*.bench.ts",
        }
        for suite, config in configs.items():
            text = (ROOT / config).read_text(encoding="utf-8")
            known = {glob for includes, excludes, *_ in VS.SUITES[suite]["tests"] for glob in (*includes, *excludes)}
            globs = [
                glob
                for array in re.findall(r"\b(?:include|exclude)\s*:\s*\[(.*?)\]", text, re.S)
                for glob in re.findall(r"""['"]([^'"]+)['"]""", array)
            ]
            self.assertTrue(globs, config)
            for glob in globs:
                self.assertTrue(glob in known or glob in left_out, (suite, glob))

    def test_tests_that_read_files_run_on_any_change_in_scope(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "library/ui/foundations/colors/colors.css": ":root { --a: red; }\n",
                "library/ui/apps/shop/Pay.module.css": ".a { color: red; }\n",
                "library/ui/apps/hud/test/rarityTokens.test.tsx": (
                    "import { readFileSync } from 'node:fs';\n"
                    "readFileSync(new URL('../../../foundations/colors/colors.css', import.meta.url));\n"
                ),
                "apps/sites/src/features/checkout/stylesheets.test.ts": (
                    "import { readFileSync } from 'node:fs';\n"
                    "readFileSync('../../../../../library/ui/apps/shop/Pay.module.css');\n"
                ),
                "apps/sites/src/other.test.ts": "export const x = 1;\n",
                "apps/sites/src/other2.test.ts": "export const y = 2;\n",
                "library/ui/components/A/A.test.tsx": "export const z = 1;\n",
                "library/ui/components/B/B.test.tsx": "export const z = 1;\n",
            })
            # No import edge reaches either test; they still run, in different folders from the change.
            res = VS.select_tests("ui", ["library/ui/foundations/colors/colors.css"], (), root)
            self.assertEqual(res["mode"], "selected")
            self.assertEqual(res["tests"], ["apps/hud/test/rarityTokens.test.tsx"])
            res = VS.select_tests("sites", ["library/ui/apps/shop/Pay.module.css"], (), root)
            self.assertEqual(res["mode"], "selected")
            self.assertEqual(res["tests"], ["src/features/checkout/stylesheets.test.ts"])

    def test_changed_paths_a_test_reads_outside_the_scope_run_the_full_suite(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "library/shop/model/money.test.ts": (
                    "import { readFileSync } from 'node:fs';\n"
                    "readFileSync(join(__dirname, '../../../services/catalyst/tests/fixtures/shop/rounding.json'));\n"
                ),
                "apps/sites/src/report.limits.test.ts": (
                    "import { readFileSync } from 'node:fs';\n"
                    "readFileSync(new URL('../../../services/catalyst/comms/src/gatekeeper/reports.rs', import.meta.url));\n"
                ),
                "apps/sites/src/fixture-helper.ts": (
                    "import { readFileSync } from 'node:fs';\n"
                    "export const load = () => readFileSync('services/catalyst/tests/fixtures/social/sample.json', 'utf8');\n"
                ),
                "apps/sites/src/report.ts": (
                    "// The node's limits (services/catalyst/comms/src/reports.rs) and docs/ui-components.md.\n"
                    "export const url = 'https://github.com/decentraland/dcl-one/blob/main/docs/development.md';\n"
                ),
                "apps/sites/src/notes.ts": "// Served by services/catalyst and services/catalyst/social.\nexport const b = 1;\n",
                "apps/sites/scripts/drive.test.mts": (
                    "import { redact } from '../../../rendering/bevy-explorer/source/harness/driver.mjs';\n"
                ),
            })
            full = lambda suite, path: VS.select_tests(suite, [path], (), root)["mode"]
            self.assertEqual(full("play", "services/catalyst/tests/fixtures/shop/rounding.json"), "full")
            self.assertEqual(full("sites", "services/catalyst/comms/src/gatekeeper/reports.rs"), "full")
            # A helper that reads a fixture tree outside scope fails open too.
            self.assertEqual(full("sites", "services/catalyst/tests/fixtures/social/sample.json"), "full")
            # An import of a file outside the scanned folders.
            self.assertEqual(full("sites", "rendering/bevy-explorer/source/harness/driver.mjs"), "full")
            # Comments and external GitHub URLs do not read files and do not force a full run.
            self.assertEqual(full("sites", "services/catalyst/comms/src/reports.rs"), "none")
            self.assertEqual(full("sites", "docs/ui-components.md"), "none")
            self.assertEqual(full("sites", "docs/development.md"), "none")
            # Prose naming a whole service does not cover every backend file.
            self.assertEqual(full("sites", "services/catalyst/social/src/lib.rs"), "none")
            self.assertEqual(full("sites", "services/catalyst/src/lib.rs"), "none")

    def test_only_the_suites_own_files_name_its_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "apps/sites/src/features/shop/detail/ItemDetail.tsx": "export const a = 1;\n",
                "apps/sites/src/routes/shop/shoptheme.test.ts": (
                    "import { readdirSync } from 'node:fs';\n"
                    "readdirSync(join(ROOT, 'apps/sites/src/features/shop'));\n"
                ),
                "apps/sites/src/other.test.ts": "export const a = 1;\n",
                "apps/sites/src/other2.test.ts": "export const a = 1;\n",
                "library/ui/components/A/A.test.tsx": "export const a = 1;\n",
            })
            # The Sites test names a Sites folder: an input of Sites, not of library/ui.
            self.assertEqual(VS.select_tests("ui", ["apps/sites/src/features/shop/detail/ItemDetail.tsx"], (), root)["mode"], "none")
            self.assertEqual(
                VS.select_tests("sites", ["apps/sites/src/features/shop/detail/ItemDetail.tsx"], (), root)["tests"],
                ["src/routes/shop/shoptheme.test.ts"],
            )

    def test_ui_build_tests_run_when_library_runtime_code_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "library/ui/components/Button/Button.tsx": "export function Button() { return 1; }\n",
                "library/ui/components/Button/Button.test.tsx": "import { Button } from './Button'\n",
                "library/ui/components/Other/Other.test.tsx": "export const a = 1;\n",
                "library/ui/components/Other/Other2.test.tsx": "export const a = 1;\n",
                "library/ui/components/Other/Other3.test.tsx": "export const a = 1;\n",
                "library/ui/test/production-browser.helpers.ts": "export const productionBrowser = (f: string) => f;\n",
                "library/ui/test/button-contrast.build.test.ts": (
                    "import { productionBrowser } from './production-browser.helpers'\n"
                    "const browser = productionBrowser('test/consumer/button-contrast.tsx')\n"
                ),
                "library/ui/test/foundations.build.test.ts": (
                    "import { readFile } from 'node:fs/promises'\n"
                    "await readFile('foundations/index.ts')\n"
                ),
                "library/ui/figma/src/generators/icons.ts": "export const icons = 1;\n",
                "library/ui/figma/src/generators/icons.test.ts": "import { icons } from './icons'\n",
            })
            res = VS.select_tests("ui", ["library/ui/components/Button/Button.tsx"], (), root)
            self.assertEqual(res["mode"], "selected")
            self.assertEqual(res["tests"], [
                "components/Button/Button.test.tsx",
                "test/button-contrast.build.test.ts",
                "test/foundations.build.test.ts",
            ])
            # Figma tooling alone never starts the Chromium build suites.
            res = VS.select_tests("ui", ["library/ui/figma/src/generators/icons.ts"], (), root)
            self.assertEqual(res["tests"], ["figma/src/generators/icons.test.ts"])

    def test_imports_resolve_as_each_vitest_config_maps_them(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "apps/sites/src/detail/itemdetail.css": ".a { color: red; }\n",
                "apps/sites/src/detail/itemdetail.stacking.test.ts": "import css from './itemdetail.css?raw'\n",
                "apps/sites/src/validation/ruleBook.worker.ts": "export const w = 1;\n",
                "apps/sites/src/validation/runner.test.ts": "import url from './ruleBook.worker?worker&url'\n",
                "apps/sites/src/other.test.ts": "export const x = 1;\n",
                "apps/sites/src/other2.test.ts": "export const x = 1;\n",
                "apps/sites/src/other3.test.ts": "export const x = 1;\n",
                "apps/sites/src/fonts.test.ts": "import '@dcl/one-ui/text-styles.module.css'\n",
                "apps/sites/src/hash.test.ts": "import { hashV1 } from '@dcl/hashing/node'\n",
                "library/hashing/src/node.ts": "export const hashV1 = 1;\n",
                "library/ui/foundations/typography/text-styles.module.css": ".a { color: red; }\n",
                "library/ui/apps/hud/test/host.ts": "export const host = 1;\n",
                "library/ui/apps/hud/Chat.tsx": "import { host } from '@hud-host'\nexport const Chat = host;\n",
                "library/ui/apps/hud/Chat.test.tsx": "import { Chat } from './Chat'\n",
                "library/ui/apps/hud/Other.test.tsx": "export const a = 1;\n",
                "library/ui/apps/hud/Other2.test.tsx": "export const a = 1;\n",
                "apps/bevy-explorer/src/play/host.ts": "export const host = 2;\n",
                "apps/bevy-explorer/src/play/other.test.ts": "export const a = 1;\n",
                "apps/bevy-explorer/src/play/other2.test.ts": "export const a = 1;\n",
            })
            sel = lambda suite, path: VS.select_tests(suite, [path], (), root)["tests"]
            self.assertEqual(sel("sites", "apps/sites/src/detail/itemdetail.css"), ["src/detail/itemdetail.stacking.test.ts"])
            self.assertEqual(sel("sites", "apps/sites/src/validation/ruleBook.worker.ts"), ["src/validation/runner.test.ts"])
            self.assertEqual(sel("sites", "library/ui/foundations/typography/text-styles.module.css"), ["src/fonts.test.ts"])
            self.assertEqual(sel("sites", "library/hashing/src/node.ts"), ["src/hash.test.ts"])
            # library/ui's hud project aliases its own test host; /play's config aliases play/host.ts.
            self.assertEqual(sel("ui", "library/ui/apps/hud/test/host.ts"), ["apps/hud/Chat.test.tsx"])
            self.assertEqual(sel("play", "apps/bevy-explorer/src/play/host.ts"), ["../../../../library/ui/apps/hud/Chat.test.tsx"])

    def test_unresolved_imports_fail_open_unless_allowed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "apps/sites/src/a.ts": "export const a = 1;\n",
                "apps/sites/src/a.test.ts": "import { a } from './a'\n",
                "apps/sites/src/b.test.ts": "export const b = 1;\n",
                "apps/sites/src/c.test.ts": "export const c = 1;\n",
                "apps/sites/src/routes/home.tsx": "import type { Route } from './+types/home'\nimport logo from './logo.svg'\nimport { z } from 'zod'\n",
            })
            self.assertEqual(VS.select_tests("sites", ["apps/sites/src/a.ts"], (), root)["mode"], "selected")
            write_tree(root, {"apps/sites/src/routes/new.tsx": "import { gone } from '@/lib/gone'\n"})
            res = VS.select_tests("sites", ["apps/sites/src/a.ts"], (), root)
            self.assertEqual(res["mode"], "full")
            self.assertIn("@/lib/gone", res["reason"])

    def test_dynamic_fs_tests_are_conservatively_included(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "apps/sites/src/auth.ts": "export const k = 'x';\n",
                "apps/bevy-explorer/src/play/test/shellSitesKeys.test.ts": (
                    "import { readFileSync } from 'node:fs';\n"
                    "readFileSync('../../../../apps/sites/src/auth.ts');\n"
                ),
                "apps/bevy-explorer/src/play/test/other.test.ts": "export const x = 1;\n",
                "apps/bevy-explorer/src/play/test/other2.test.ts": "export const y = 2;\n",
            })
            res = VS.select_tests("play", ["apps/sites/src/auth.ts"], (), root)
            self.assertEqual(res["mode"], "selected")
            self.assertEqual(res["tests"], ["test/shellSitesKeys.test.ts"])

    def test_lexical_comments_at_alias_and_export_type_star(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "library/ui/index.ts": (
                    "// Re-exported for consumers to import cleanly\n"
                    "export type * from './types'\n"
                    "export { Alpha } from './Alpha'\n"
                ),
                "library/ui/types.ts": "export interface FooProps { a: number }\n",
                "library/ui/Alpha.tsx": "export function Alpha() { return 1; }\n",
                "apps/sites/src/lib/helper.ts": (
                    "// vendored from webapp/src/*.tsx; keep header intact\n"
                    "import { Alpha } from '@dcl/one-ui'\n"
                    "/* later block comment */\n"
                    "export const run = () => Alpha();\n"
                ),
                "apps/sites/src/a.test.tsx": "import { run } from '@/lib/helper'\n",
                "apps/sites/src/b.test.tsx": "import { type FooProps } from '@dcl/one-ui'\n",
                "apps/sites/src/c.test.tsx": "export const unused = 1;\n",
            })
            res = VS.select_tests("sites", ["library/ui/Alpha.tsx"], (), root)
            self.assertEqual(res["mode"], "selected")
            self.assertEqual(res["tests"], ["src/a.test.tsx"])

    def test_transitive_fs_and_glob_helpers_mark_importing_tests_dynamic(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "apps/sites/src/routes/loader.ts": "export const pages = import.meta.glob('./*.tsx');\n",
                "apps/sites/src/test-helpers/fs.ts": (
                    "import { readFileSync } from 'node:fs';\n"
                    "export const readText = (p: string) => readFileSync(p, 'utf8');\n"
                ),
                "apps/sites/src/routes/loader.test.ts": "import { pages } from './loader';\nexport const p = pages;\n",
                "apps/sites/src/check.test.ts": "import { readText } from './test-helpers/fs';\nexport const r = readText;\n",
                "apps/sites/src/unrelated.ts": "export const u = 1;\n",
                "apps/sites/src/other1.test.ts": "export const a = 1;\n",
                "apps/sites/src/other2.test.ts": "export const b = 2;\n",
                "apps/sites/src/other3.test.ts": "export const c = 3;\n",
            })
            res = VS.select_tests("sites", ["apps/sites/src/unrelated.ts"], (), root)
            self.assertEqual(res["mode"], "selected")
            self.assertEqual(res["tests"], ["src/check.test.ts", "src/routes/loader.test.ts"])

    def test_figma_ledgers_are_ignored_in_sites_play_and_scoped_in_ui(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "library/ui/figma-mapping-manifest.json": "{}\n",
                "library/ui/port-verification.json": "{}\n",
                "library/ui/figma/port-verification.test.ts": "export const a = 1;\n",
                "library/ui/components/Button/Button.test.tsx": "export const b = 1;\n",
                "library/ui/test/consumer.build.test.ts": "export const c = 1;\n",
                "apps/sites/src/a.test.ts": "export const d = 1;\n",
                "apps/bevy-explorer/src/play/test/a.test.ts": "export const e = 1;\n",
            })
            for ledger in ("library/ui/figma-mapping-manifest.json", "library/ui/port-verification.json"):
                self.assertEqual(VS.select_tests("sites", [ledger], (), root)["mode"], "none")
                self.assertEqual(VS.select_tests("play", [ledger], (), root)["mode"], "none")
                res = VS.select_tests("ui", [ledger], (), root)
                self.assertEqual(res["mode"], "selected")
                self.assertEqual(res["tests"], ["figma/port-verification.test.ts"])

    def test_run_does_not_pass_pass_with_no_tests(self):
        src = (ROOT / "tooling/vitest-select.py").read_text(encoding="utf-8")
        self.assertNotIn("--passWithNoTests", src)

    def test_setup_transitive_imports_and_css_dependencies_are_followed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "apps/bevy-explorer/src/play/test/setup.ts": "import { reset } from '@hud/store';\nreset();\n",
                "library/ui/apps/hud/store.ts": "export const reset = () => {};\n",
                "apps/bevy-explorer/src/play/test/a.test.ts": "export const a = 1;\n",
                "apps/bevy-explorer/src/play/test/b.test.ts": "export const b = 2;\n",
                "library/ui/foundations/foundations.css": "@import './colors/colors.css';\n",
                "library/ui/foundations/colors/colors.css": ":root { --x: 1; }\n",
                "library/ui/foundations/typography/text-styles.module.css": ".title { font-size: 16px; }\n",
                "library/ui/components/Card/Card.module.css": (
                    ".card {\n"
                    "  composes: title from '@dcl/one-ui/text-styles.module.css';\n"
                    "}\n"
                ),
                "library/ui/components/Card/Card.tsx": "import s from './Card.module.css';\nexport const Card = () => s;\n",
                "library/ui/components/Card/Card.test.tsx": "import { Card } from './Card';\nexport const c = Card;\n",
                "library/ui/components/Other1/Other1.test.tsx": "export const a = 1;\n",
                "library/ui/components/Other2/Other2.test.tsx": "export const b = 2;\n",
                "library/ui/components/Dyn/Dyn.test.tsx": (
                    "export async function run(p: string) { return await import(/* @vite-ignore */ p); }\n"
                ),
                "library/ui/components/Leaf/Leaf.ts": "export const leaf = 1;\n",
            })
            # Editing a module imported by setup.ts fails open to full.
            self.assertEqual(VS.select_tests("play", ["library/ui/apps/hud/store.ts"], (), root)["mode"], "full")
            # Editing a CSS file @imported by global foundations.css fails open to full.
            self.assertEqual(VS.select_tests("ui", ["library/ui/foundations/colors/colors.css"], (), root)["mode"], "full")
            # CSS `composes ... from` selects components whose CSS module composes from the changed CSS.
            res = VS.select_tests("ui", ["library/ui/foundations/typography/text-styles.module.css"], (), root)
            self.assertEqual(res["mode"], "selected")
            self.assertIn("components/Card/Card.test.tsx", res["tests"])
            # Dynamic `import(variable)` marks the test as dynamic so any in-scope change runs it.
            res_dyn = VS.select_tests("ui", ["library/ui/components/Leaf/Leaf.ts"], (), root)
            self.assertEqual(res_dyn["mode"], "selected")
            self.assertIn("components/Dyn/Dyn.test.tsx", res_dyn["tests"])

    def test_comment_markers_inside_strings_do_not_hide_imports(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "apps/sites/src/Page.tsx": "export const Page = () => 1;\n",
                "apps/sites/src/a.ts": "export const a = 1;\n",
                "apps/sites/src/glob_str.test.ts": (
                    "const ALL = '/docs/*';\n"
                    "const load = () => import('./Page');\n"
                    "/** later doc comment */\n"
                    "export { ALL, load };\n"
                ),
                "apps/sites/src/url_str.test.ts": (
                    "const u = 'https://example.com'; import { a } from './a';\n"
                    "export { u, a };\n"
                ),
                "apps/sites/src/other1.test.ts": "export const x = 1;\n",
                "apps/sites/src/other2.test.ts": "export const y = 2;\n",
            })
            res_page = VS.select_tests("sites", ["apps/sites/src/Page.tsx"], (), root)
            self.assertEqual(res_page["mode"], "selected")
            self.assertEqual(res_page["tests"], ["src/glob_str.test.ts"])
            res_a = VS.select_tests("sites", ["apps/sites/src/a.ts"], (), root)
            self.assertEqual(res_a["mode"], "selected")
            self.assertEqual(res_a["tests"], ["src/url_str.test.ts"])

    def test_widened_fs_and_child_process_calls_mark_dynamic_without_game_spawn_noise(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "apps/sites/src/leaf.ts": "export const leaf = 1;\n",
                "apps/sites/src/exists.test.ts": "import { existsSync } from 'node:fs';\nexistsSync('x');\n",
                "apps/sites/src/proc.test.ts": "import { spawn } from 'node:child_process';\nspawn('ls');\n",
                "apps/sites/src/game.test.ts": "export const spawn = { x: 0, y: 0 };\n",
                "apps/sites/src/other1.test.ts": "export const a = 1;\n",
                "apps/sites/src/other2.test.ts": "export const b = 2;\n",
                "apps/sites/src/other3.test.ts": "export const c = 3;\n",
            })
            res = VS.select_tests("sites", ["apps/sites/src/leaf.ts"], (), root)
            self.assertEqual(res["mode"], "selected")
            self.assertEqual(res["tests"], ["src/exists.test.ts", "src/proc.test.ts"])

    def test_max_select_ratio_cutoff_and_git_changed_files_parsing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, {
                "apps/sites/src/shared.ts": "export const s = 1;\n",
                "apps/sites/src/t1.test.ts": "import { s } from './shared';\nexport const x = s;\n",
                "apps/sites/src/t2.test.ts": "import { s } from './shared';\nexport const x = s;\n",
                "apps/sites/src/t3.test.ts": "export const x = 1;\n",
            })
            # 2 of 3 tests (66.7% > 65%) falls back to full suite.
            res = VS.select_tests("sites", ["apps/sites/src/shared.ts"], (), root)
            self.assertEqual(res["mode"], "full")
            self.assertIn("65%", res["reason"])

        fake_diff = "M\0apps/sites/src/a.ts\0D\0apps/sites/src/old.ts\0A\0apps/sites/src/new.ts\0"
        with mock.patch.object(VS.subprocess, "check_output", return_value=fake_diff) as chk:
            changed, deleted = VS.git_changed_files(ROOT, "abc", "def")
        self.assertEqual(changed, ["apps/sites/src/a.ts", "apps/sites/src/old.ts", "apps/sites/src/new.ts"])
        self.assertEqual(deleted, ["apps/sites/src/old.ts"])
        self.assertIn("-z", chk.call_args[0][0])

    def test_main_label_fallback_and_modes(self):
        # CI_FULL_TESTS_LABEL=true runs full suite without invoking git diff.
        with (
            mock.patch.dict(os.environ, {"GITHUB_EVENT_NAME": "pull_request", "CI_FULL_TESTS_LABEL": "true"}, clear=False),
            mock.patch.object(sys, "argv", ["vitest-select.py", "run", "--suite", "sites", "--", "vitest", "run"]),
            mock.patch.object(VS, "git_changed_files") as git_mock,
            mock.patch.object(VS.subprocess, "call", return_value=0) as call_mock,
            mock.patch("sys.stdout", new=io.StringIO()),
        ):
            with self.assertRaises(SystemExit) as cm:
                VS.main()
            self.assertEqual(cm.exception.code, 0)
            git_mock.assert_not_called()
            call_mock.assert_called_once_with(["vitest", "run"])

        # mode=none skips running the child command altogether.
        with (
            mock.patch.dict(os.environ, {"GITHUB_EVENT_NAME": "pull_request", "CI_FULL_TESTS_LABEL": "false"}, clear=False),
            mock.patch.object(sys, "argv", ["vitest-select.py", "run", "--suite", "sites", "--", "vitest", "run"]),
            mock.patch.object(VS, "git_changed_files", return_value=(["docs/readme.txt"], [])),
            mock.patch.object(VS, "select_tests", return_value={"mode": "none", "reason": "none", "tests": []}),
            mock.patch.object(VS.subprocess, "call") as call_mock,
            mock.patch("sys.stdout", new=io.StringIO()),
        ):
            VS.main()
            call_mock.assert_not_called()

        # Exception during diff/selection falls back conservatively to the full suite.
        with (
            mock.patch.dict(os.environ, {"GITHUB_EVENT_NAME": "pull_request", "CI_FULL_TESTS_LABEL": "false"}, clear=False),
            mock.patch.object(sys, "argv", ["vitest-select.py", "run", "--suite", "sites", "--", "vitest", "run"]),
            mock.patch.object(VS, "git_changed_files", side_effect=RuntimeError("git failed")),
            mock.patch.object(VS.subprocess, "call", return_value=7) as call_mock,
            mock.patch("sys.stdout", new=io.StringIO()) as out,
        ):
            with self.assertRaises(SystemExit) as cm:
                VS.main()
            self.assertEqual(cm.exception.code, 7)
            call_mock.assert_called_once_with(["vitest", "run"])
            self.assertIn("conservative fallback", out.getvalue())

        # mode=selected appends test files directly without --passWithNoTests.
        with (
            mock.patch.dict(os.environ, {"GITHUB_EVENT_NAME": "pull_request", "CI_FULL_TESTS_LABEL": "false"}, clear=False),
            mock.patch.object(sys, "argv", ["vitest-select.py", "run", "--suite", "sites", "--", "vitest", "run"]),
            mock.patch.object(VS, "git_changed_files", return_value=(["apps/sites/src/a.ts"], [])),
            mock.patch.object(VS, "select_tests", return_value={"mode": "selected", "reason": "1", "tests": ["src/a.test.ts"]}),
            mock.patch.object(VS.subprocess, "call", return_value=0) as call_mock,
            mock.patch("sys.stdout", new=io.StringIO()),
        ):
            with self.assertRaises(SystemExit) as cm:
                VS.main()
            self.assertEqual(cm.exception.code, 0)
            call_mock.assert_called_once_with(["vitest", "run", "src/a.test.ts"])



class RealRepoTests(unittest.TestCase):
    """The selector on this tree: one graph per suite, so the class stays within a few seconds."""

    @classmethod
    def setUpClass(cls):
        cls.graphs = {suite: VS.build_graph(ROOT, suite) for suite in ("sites", "ui")}

    def select(self, suite, path):
        return VS.select_tests(suite, [path], (), ROOT, graph=self.graphs[suite])

    def test_no_new_unresolved_imports(self):
        # Map a new alias in _alias_candidate, or allow a generated or textual import in UNRESOLVED_ALLOWED.
        for suite, graph in self.graphs.items():
            self.assertEqual(VS.unresolved_outside_allowlist(graph), [], suite)

    def test_barrel_is_pierced(self):
        # The HUD App reaches Sites only through /play (@play/mount), not through the library barrel.
        res = self.select("sites", "library/ui/apps/hud/App.tsx")
        self.assertEqual(res["mode"], "selected")
        self.assertLess(len(res["tests"]), res["total"] // 3)

    def test_dependents_are_selected(self):
        res = self.select("sites", "library/ui/components/ShopCard/ShopCard.tsx")
        self.assertEqual(res["mode"], "selected")
        self.assertLess(len(res["tests"]), res["total"] // 3)
        res = self.select("ui", "library/ui/components/ShopCard/ShopCard.tsx")
        self.assertEqual(res["mode"], "selected")
        self.assertIn("components/ShopCard/ShopCard.test.tsx", res["tests"])
        self.assertIn("test/consumer.build.test.ts", res["tests"])
        res = self.select("ui", "library/ui/components/Button/Button.module.css")
        self.assertEqual(res["mode"], "selected")
        self.assertIn("test/reduced-motion.test.ts", res["tests"])
        res = self.select("ui", "library/ui/apps/hud/test/host.ts")
        self.assertEqual(res["mode"], "selected")
        self.assertGreater(len(res["tests"]), 50)
        res = self.select("sites", "apps/sites/src/data/legal/nav.ts")
        self.assertIn("vite.config.test.ts", res["tests"])
        self.assertIn("scripts/boundaries.test.ts", res["tests"])

    def test_sites_and_play_never_reference_ignored_ui_ledgers(self):
        # Verify none of the ignored Figma ledger filenames are read or imported by Sites, /play,
        # or browser-shared library runtime code.
        runtime_roots = (
            "apps/sites/",
            "apps/bevy-explorer/src/play/",
            "library/shop/",
            "library/web-core/",
            "library/explorer-core/",
            "library/catalyst-api/",
            "library/hashing/",
            "library/ui/components/",
            "library/ui/apps/",
            "library/ui/foundations/",
        )
        all_files = self.graphs["sites"].all_files
        ledgers = sorted({p for s in ("sites", "play") for p in VS.SUITES[s]["ignore_files"]})
        basenames = [(p, p.rsplit("/", 1)[-1].encode("utf-8")) for p in ledgers]
        for f in all_files:
            if not f.endswith(VS.SCRIPT_EXTS) or not f.startswith(runtime_roots):
                continue
            data = (ROOT / f).read_bytes()
            for ledger, name in basenames:
                self.assertNotIn(name, data, (f, ledger))

    def test_config_aliases_are_known_to_the_selector(self):
        # Every workspace alias declared in Sites, /play or library/ui configs must be mapped by
        # _alias_candidate to the same repo path, or a new or retargeted alias would silently drop edges.
        external_package_aliases = {"three", "ws", "qrcode-generator", "@tanstack/react-query"}
        ui_vitest_text = (ROOT / "library/ui/vitest.config.ts").read_text(encoding="utf-8")
        # library/ui/vitest.config.ts must only source its aliases from gallery/hudBuild.ts (`hudAliases`).
        self.assertEqual(re.findall(r"\balias\s*:\s*([^\s,}]+)", ui_vitest_text), ["hudAliases"])

        def resolve_config_targets(rel, text):
            base = (ROOT / rel).parent
            vars_map = {}
            for name, expr in re.findall(r"const\s+(\w+)\s*=\s*([^\n;]+)", text):
                m_url = re.search(r"""new URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)""", expr)
                m_res = re.search(r"""path\.resolve\(\s*here\s*,\s*['"]([^'"]+)['"]\s*\)""", expr)
                m_join = re.search(r"""join\(\s*(\w+)\s*,\s*['"]([^'"]+)['"]\s*\)""", expr)
                if m_url:
                    vars_map[name] = (base / m_url.group(1)).resolve()
                elif m_res:
                    vars_map[name] = (base / m_res.group(1)).resolve()
                elif m_join and m_join.group(1) in vars_map:
                    vars_map[name] = (vars_map[m_join.group(1)] / m_join.group(2)).resolve()

            def eval_target(expr):
                expr = expr.strip()
                if expr in vars_map:
                    return vars_map[expr]
                m_at = re.fullmatch(r"""at\(\s*['"]([^'"]+)['"]\s*\)""", expr)
                if m_at:
                    return (base / m_at.group(1)).resolve()
                m_lib = re.fullmatch(r"""library\(\s*['"]([^'"]+)['"]\s*\)""", expr)
                if m_lib:
                    return (ROOT / "library" / m_lib.group(1)).resolve()
                m_res = re.fullmatch(r"""path\.resolve\(\s*here\s*,\s*['"]([^'"]+)['"]\s*\)""", expr)
                if m_res:
                    return (base / m_res.group(1)).resolve()
                m_join = re.fullmatch(r"""join\(\s*(\w+)\s*,\s*(.+)\)""", expr)
                if m_join and m_join.group(1) in vars_map:
                    parts = re.findall(r"""['"]([^'"]+)['"]""", m_join.group(2))
                    if parts:
                        return vars_map[m_join.group(1)].joinpath(*parts).resolve()
                m_tpl = re.fullmatch(r"""`\$\{(\w+)\}/`""", expr)
                if m_tpl and m_tpl.group(1) in vars_map:
                    return vars_map[m_tpl.group(1)]
                return None

            entries = {}
            for block in re.findall(r"(?:Object\.entries|hudAliases\s*=)\s*\(?\s*\{(.*?)\}", text, re.S):
                for key, expr in re.findall(r"""['"]([^'"]+)['"]\s*:\s*([^\n}]+)""", block):
                    entries[key] = eval_target(expr.rstrip(", "))
            for key, expr in re.findall(r"""\bfind\s*:\s*['"]([^'"]+)['"]\s*,\s*replacement\s*:\s*([^\n]+?)\s*\},?\s*$""", text, re.M):
                entries[key] = eval_target(expr.rstrip(", "))
            for rx, expr in re.findall(r"\bfind\s*:\s*/((?:\\.|[^/\n])+)/\s*,\s*replacement\s*:\s*([^\n]+?)\s*\},?\s*$", text, re.M):
                cleaned = rx.lstrip("^").rstrip("$").replace(r"\/", "/").replace(r"\.", ".")
                entries[cleaned] = eval_target(expr.rstrip(", "))
            return entries

        configs = [
            ("sites", "apps/sites/vite.config.ts"),
            ("play", "apps/bevy-explorer/src/play/vitest.config.ts"),
            ("ui", "library/ui/gallery/hudBuild.ts"),
        ]
        for suite, rel in configs:
            text = re.sub(r"(?m)^\s*//[^\n]*$", "", (ROOT / rel).read_text(encoding="utf-8"))
            entries = resolve_config_targets(rel, text)
            self.assertTrue(entries, rel)
            for alias, target in sorted(entries.items()):
                if alias in external_package_aliases:
                    continue
                if alias == "@":
                    probe = "@/x"
                elif alias == "@play":
                    probe = "@play/x"
                elif alias.endswith("/"):
                    probe = alias + "x"
                else:
                    probe = alias
                cand = VS._alias_candidate(probe, suite)
                self.assertIsNotNone(cand, (rel, alias))
                self.assertIsNotNone(target, f"could not parse alias target for {alias!r} in {rel}")
                expected = target.relative_to(ROOT.resolve()).as_posix()
                if probe.endswith("/x"):
                    expected = f"{expected}/x"
                self.assertEqual(cand, expected, (rel, suite, alias))

    def test_all_reached_files_are_in_suite_watch_dirs(self):
        # Every scanned file reachable from a suite's tests must sit under its watch_dirs so a
        # future runtime import cannot silently fall out of scope.
        graphs = {**self.graphs, "play": VS.build_graph(ROOT, "play")}
        for suite, graph in graphs.items():
            tests = [f for f in graph.all_files if VS.is_suite_test(suite, f)]
            vis, todo = set(tests), list(tests)
            while todo:
                u = todo.pop()
                for v in graph.fdep[u]:
                    if v not in vis:
                        vis.add(v)
                        todo.append(v)
            outside = sorted(f for f in vis if not VS._under(f, VS.SUITES[suite]["watch_dirs"]))
            self.assertEqual(outside, [], suite)

    def test_setup_css_and_dynamic_import_real_repo_guards(self):
        # Play's setup.ts imports profileStore -> editing it must fail open to full.
        play_graph = VS.build_graph(ROOT, "play")
        self.assertEqual(
            VS.select_tests("play", ["library/ui/apps/hud/features/session/profileStore.ts"], (), ROOT, graph=play_graph)["mode"],
            "full",
        )
        # foundations.css @imports colors.css -> editing colors.css must fail open to full.
        self.assertEqual(self.select("ui", "library/ui/foundations/colors/colors.css")["mode"], "full")
        # CSS `composes ... from '@dcl/one-ui/text-styles.module.css'` reaches CartItem.module.css -> CartItem.test.tsx.
        ui_graph = self.graphs["ui"]
        self.assertIn(
            "library/ui/components/CartItem/CartItem.module.css",
            ui_graph.rdep["library/ui/foundations/typography/text-styles.module.css"],
        )
        res_css = self.select("ui", "library/ui/foundations/typography/text-styles.module.css")
        self.assertTrue(
            res_css["mode"] == "full" or "components/CartItem/CartItem.test.tsx" in res_css["tests"],
            res_css,
        )
        # Dynamic `import(/* @vite-ignore */ resolverPath)` reaches CheckboxLabel.mapping.test.tsx.
        res_dyn = self.select("ui", "library/ui/figma/src/contract/resolve.ts")
        self.assertIn("components/CheckboxLabel/CheckboxLabel.mapping.test.tsx", res_dyn["tests"])

    def test_ui_workflow_stays_in_sync_with_package_test_script_and_scope(self):
        import json
        pkg = json.loads((ROOT / "library/ui/package.json").read_text(encoding="utf-8"))
        wf = (ROOT / ".github/workflows/ui-library.yml").read_text(encoding="utf-8")
        scan_wf = (ROOT / ".github/workflows/ui-library-key-scan.yml").read_text(encoding="utf-8")
        self.assertEqual(pkg["scripts"]["test"], "vitest run && tsx --test figma/review/test/*.test.ts")
        self.assertIn("tooling/vitest-select.py", wf.split("ui_changed=$changed")[0])
        self.assertIn("python3 ../../tooling/vitest-select.py run --suite ui -- pnpm exec vitest run", wf)
        self.assertIn("pnpm exec tsx --test figma/review/test/*.test.ts", wf)
        pathspec_re = r'--diff-merges=cc "\$range" -- ([^)\n]+)\)'
        self.assertEqual(
            re.findall(pathspec_re, scan_wf),
            re.findall(pathspec_re, wf),
        )


if __name__ == "__main__":
    unittest.main()
