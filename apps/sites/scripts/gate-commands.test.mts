import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The three gates run as commands, the way `pnpm` runs them, on a copy of the scripts in a small tree. A gate
 * that scans nothing and exits 0 passes every rule test, so each one is run here on a tree it has to refuse.
 */
const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const GENERATED = path.join("apps", "sites", "src", "data", "lib", "catalyst", "generated-schemas");
const HAND = path.join("apps", "sites", "src", "data", "lib", "hand.ts");

const BINDING = "export type Place = { id: string, title: string, owner: string, };\n";
// Not what the generator writes for the binding: `owner` is a number here.
const STALE = `import { z } from "zod";\nexport const PlaceSchema = z.object({ id: z.string(), title: z.string(), owner: z.number() });\n`;
const HAND_WRITTEN = [
  `import { z } from "zod";`,
  "export const Probe = z.object({ n: z.number().nullish().transform((v) => v ?? 0) });",
  "export const Copy = z.object({ id: z.string(), title: z.string(), owner: z.string() });",
  "",
].join("\n");

let root = "";

/** A tree with the scripts, one ts-rs binding and one committed schema module that does not match it. */
function tree(name: string): string {
  const dir = path.join(root, name);
  const scripts = path.join(dir, "apps", "sites", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  for (const entry of fs.readdirSync(SCRIPTS)) {
    if (entry.endsWith(".mts") && !entry.endsWith(".test.mts")) fs.copyFileSync(path.join(SCRIPTS, entry), path.join(scripts, entry));
  }
  fs.symlinkSync(path.join(SCRIPTS, "..", "node_modules"), path.join(dir, "apps", "sites", "node_modules"));
  fs.mkdirSync(path.join(dir, "library", "catalyst-api", "places"), { recursive: true });
  fs.writeFileSync(path.join(dir, "library", "catalyst-api", "places", "Place.ts"), BINDING);
  fs.mkdirSync(path.join(dir, GENERATED), { recursive: true });
  fs.writeFileSync(path.join(dir, GENERATED, "places.ts"), STALE);
  return dir;
}

function run(dir: string, script: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const { status, stdout, stderr } = spawnSync(process.execPath, [path.join(dir, "apps", "sites", "scripts", script), ...args], {
    encoding: "utf8",
  });
  return { status, stdout, stderr };
}

beforeAll(() => {
  // The real path: where the temporary directory is behind a symbolic link, the tree is still named directly.
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "sites-gates-"));
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the gates as commands", () => {
  it("each refuses a tree that breaks its rule, with status 1 and the place", () => {
    const dir = tree("refused");
    fs.writeFileSync(path.join(dir, HAND), HAND_WRITTEN);

    const honesty = run(dir, "check-schema-honesty.mts", "--check");
    expect(honesty.stderr).toMatch(/hand\.ts:2 +\[fabricated-default\]/);
    expect(honesty.status).toBe(1);

    const dupes = run(dir, "check-schema-dupes.mts", "--check");
    expect(dupes.stderr).toMatch(/hand\.ts:3 +3 props, 100% of PlaceSchema/);
    expect(dupes.status).toBe(1);

    const generated = run(dir, "gen-zod-schemas.mts", "--check");
    expect(generated.stderr).toContain("src/data/lib/catalyst/generated-schemas/places.ts");
    expect(generated.status).toBe(1);
  });

  it("each passes the tree once the generator has written the module and the hand-written file is gone", () => {
    const dir = tree("passed");
    const written = run(dir, "gen-zod-schemas.mts");
    expect(written).toMatchObject({ status: 0, stderr: "" });
    expect(fs.readFileSync(path.join(dir, GENERATED, "places.ts"), "utf8")).toContain("owner: z.string()");

    expect(run(dir, "gen-zod-schemas.mts", "--check")).toMatchObject({
      status: 0,
      stdout: "gen-zod-schemas: 1 catalyst schema modules up to date\n",
    });
    expect(run(dir, "check-schema-honesty.mts", "--check")).toMatchObject({
      status: 0,
      stdout: "schema honesty: OK (0 reviewed exemptions)\n",
    });
    const dupes = run(dir, "check-schema-dupes.mts", "--check");
    expect(dupes.stdout).toMatch(/^check-schema-dupes: OK \(1 generated shapes indexed, 0 durable exception/);
    expect(dupes.status).toBe(0);
  });

  it("each still runs when the command names it through a symbolic link", () => {
    const dir = tree("linked-to");
    fs.writeFileSync(path.join(dir, HAND), HAND_WRITTEN);
    const link = path.join(root, "link");
    fs.symlinkSync(dir, link);
    for (const script of ["check-schema-honesty.mts", "check-schema-dupes.mts", "gen-zod-schemas.mts"]) {
      const result = run(link, script, "--check");
      expect(result.stderr, script).not.toBe("");
      expect(result.status, script).toBe(1);
    }
  });

  it("a file that does not parse ends each with status 1, the file and the line", () => {
    const dir = tree("unparsed");
    fs.writeFileSync(path.join(dir, HAND), "export const a = z.string();\nexport const = 2;\n");
    fs.writeFileSync(path.join(dir, "library", "catalyst-api", "places", "Place.ts"), "export type Place = ;\n");
    expect(run(dir, "check-schema-honesty.mts", "--check")).toMatchObject({
      status: 1,
      stderr: expect.stringMatching(/^schema honesty: .*hand\.ts:2: \S/),
    });
    expect(run(dir, "check-schema-dupes.mts", "--check")).toMatchObject({
      status: 1,
      stderr: expect.stringMatching(/^check-schema-dupes: .*hand\.ts:2: \S/),
    });
    expect(run(dir, "gen-zod-schemas.mts", "--check")).toMatchObject({
      status: 1,
      stderr: expect.stringMatching(/^gen-zod-schemas: .*Place\.ts:1: \S/),
    });
  });
});
